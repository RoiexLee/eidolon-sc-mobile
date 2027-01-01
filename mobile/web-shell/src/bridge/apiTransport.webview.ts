// WebView & desktop preview transport implementation matching `frontend/src/lib/apiTransport.ts`.
//
// - In desktop browser preview (`!isNativeWebView()`): sends same-origin `fetch(path, ...)`
//   directly to Vite's dev middleware (`LocalRouter` + SQLite + real SSE streaming).
// - In React Native WebView (`isNativeWebView()`): tunnels REST, binary, and real-time SSE
//   over `protocol.ts` (`api.request` / `api.abort` / `api.response` / `api.sse.*`).

import { detectTimezone } from "@/lib/timezone";

import { navigateTo } from "../shims/next-navigation";
import { waitForPendingOwnKeysSync } from "./ownKeysSync";
import {
  devLoginNative,
  getCachedRuntimeMode,
  getRuntimeMode,
  isNativeWebView,
  nextRequestId,
  onNativeMessage,
  postToNative,
  setCurrentUserId,
} from "./transportClient";

/** The status of a request from a user who has not yet agreed to the privacy policy and
 * terms of use. */
export const CONSENT_REQUIRED = 428;

const WEBVIEW_SSE_STREAM = Symbol("eidolon.webviewSseStream");

interface WebViewSsePayload<T = unknown> {
  stream: AsyncIterable<T>;
  abort: () => void;
}

type WebViewSseResponse<T = unknown> = Response & {
  [WEBVIEW_SSE_STREAM]?: WebViewSsePayload<T>;
};

/** The page a response sends the browser to before it can go on, if any. */
export function redirectFor(status: number): string | null {
  if (status === 401) return "/";
  if (status === CONSENT_REQUIRED) return "/consent";
  return null;
}

/** The headers every backend request carries: the time zone this device reports. */
export function apiHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set("x-timezone", detectTimezone());
  return headers;
}

/** Sends the SPA to the page a response says it must go to first, unless it is already there. */
export function followRedirect(res: Response): void {
  const to = redirectFor(res.status);
  if (!to) return;
  // In the Web Shell `/` redirects to `/conversations`, so 401 goes to `/login` to avoid a loop.
  const target = to === "/" ? "/login" : to;
  if (typeof window !== "undefined" && window.location.pathname !== target) {
    navigateTo(target, true);
  }
}

function pathnameOf(path: string): string {
  try {
    return new URL(path, "http://eidolon.local").pathname;
  } catch {
    return path.split("?")[0] ?? path;
  }
}

function isSseEndpoint(path: string, method: string): boolean {
  if (method === "DELETE") return false;
  const pathname = pathnameOf(path);
  return pathname.endsWith("/turns") || pathname.includes("/bar/visits");
}

function isBinaryEndpoint(path: string): boolean {
  const pathname = pathnameOf(path);
  if (
    pathname.endsWith("/read-aloud") ||
    pathname.endsWith("/image") ||
    pathname.includes("/data-package")
  ) {
    return true;
  }
  if (pathname.startsWith("/api/local/packs/files/")) {
    return /\.(?:png|jpe?g|webp|gif|ogg|m4a|mp3|wav)$/i.test(pathname);
  }
  return false;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function serializeBody(
  body: BodyInit | null | undefined,
): Promise<{ body: string | null; bodyBase64: string | null }> {
  if (body == null) return { body: null, bodyBase64: null };
  if (typeof body === "string") return { body, bodyBase64: null };
  if (body instanceof URLSearchParams) return { body: body.toString(), bodyBase64: null };
  if (body instanceof Blob) {
    const buf = await body.arrayBuffer();
    return { body: null, bodyBase64: bytesToBase64(new Uint8Array(buf)) };
  }
  if (body instanceof ArrayBuffer) {
    return { body: null, bodyBase64: bytesToBase64(new Uint8Array(body)) };
  }
  if (ArrayBuffer.isView(body)) {
    return {
      body: null,
      bodyBase64: bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)),
    };
  }
  return { body: String(body), bodyBase64: null };
}

function createAbortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

function buildResponse(
  status: number,
  headersRecord: Record<string, string>,
  bodyText?: string,
  bodyBase64?: string,
): Response {
  const headers = new Headers(headersRecord);
  if (isNullBodyStatus(status)) {
    return new Response(null, { status, headers });
  }
  if (bodyBase64 !== undefined) {
    return new Response(base64ToBytes(bodyBase64), { status, headers });
  }
  return new Response(bodyText ?? "", { status, headers });
}

function sniffAccountUserId(path: string, method: string, status: number, bodyText?: string): void {
  if (method !== "GET" || status !== 200 || pathnameOf(path) !== "/api/account" || !bodyText) return;
  try {
    const parsed = JSON.parse(bodyText) as { id?: unknown };
    if (typeof parsed?.id === "string" && parsed.id) {
      setCurrentUserId(parsed.id);
    }
  } catch {
    // Ignore malformed account payloads.
  }
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private ended = false;
  private failure: unknown = null;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  finish(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(err: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.failure !== null) {
          const err = this.failure;
          this.failure = null;
          return Promise.reject(err);
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
    };
  }
}

async function nativeApi(path: string, init: RequestInit): Promise<Response> {
  const signal = init.signal ?? undefined;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const method = (init.method ?? "GET").toUpperCase();
  const headers = apiHeaders(init.headers);
  const stream = isSseEndpoint(path, method);
  const binary = isBinaryEndpoint(path);
  const { body, bodyBase64 } = await serializeBody(init.body);
  if (signal?.aborted) {
    throw createAbortError();
  }

  // In native WebView remote mode, intercept `POST /api/auth/dev-login` and bridge through
  // `auth.devLogin` (`?client=mobile`) so the native host stores the Bearer token securely and
  // navigates via SPA instead of letting `window.location.assign("/conversations")` hit the virtual host.
  if (method === "POST" && pathnameOf(path) === "/api/auth/dev-login") {
    const modeSnapshot = getCachedRuntimeMode() ?? (await getRuntimeMode().catch(() => null));
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (modeSnapshot?.mode === "remote") {
      let username = "";
      let invite: string | undefined;
      if (typeof body === "string" && body.trim()) {
        try {
          const parsed = JSON.parse(body) as { name?: unknown; invite?: unknown };
          if (typeof parsed.name === "string") username = parsed.name.trim();
          if (typeof parsed.invite === "string" && parsed.invite.trim()) {
            invite = parsed.invite.trim();
          }
        } catch {
          // Malformed JSON body; native devLogin will reject empty username cleanly.
        }
      }
      const result = await devLoginNative(username, invite);
      if (signal?.aborted) {
        throw createAbortError();
      }
      if (result.ok) {
        navigateTo("/conversations", true);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ detail: result.error || "登录失败，请稍后再试" }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    }
  }

  const id = nextRequestId("api");

  if (!stream) {
    const res = await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        off();
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        postToNative({ type: "api.abort", id });
        reject(createAbortError());
      };

      const off = onNativeMessage((msg) => {
        if (settled) return;
        if (msg.type === "api.response" && msg.id === id) {
          settled = true;
          cleanup();
          sniffAccountUserId(path, method, msg.status, msg.bodyText);
          resolve(buildResponse(msg.status, msg.headers, msg.bodyText, msg.bodyBase64));
        } else if (msg.type === "api.error" && msg.id === id) {
          settled = true;
          cleanup();
          reject(new Error(msg.message));
        }
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      postToNative({
        type: "api.request",
        id,
        path,
        method,
        headers: headersToRecord(headers),
        body,
        ...(bodyBase64 !== null ? { bodyBase64 } : {}),
        stream: false,
        binary,
      });
    });

    followRedirect(res);
    return res;
  }

  // Streaming SSE request over the WebView bridge.
  const queue = new AsyncEventQueue<unknown>();
  let opened = false;
  let closed = false;

  return new Promise<Response>((resolve, reject) => {
    const cleanup = () => {
      if (closed) return;
      closed = true;
      off();
      signal?.removeEventListener("abort", onAbort);
    };

    const abortStream = () => {
      if (closed) return;
      cleanup();
      postToNative({ type: "api.abort", id });
      queue.finish();
    };

    const onAbort = () => {
      if (!opened) {
        cleanup();
        postToNative({ type: "api.abort", id });
        reject(createAbortError());
      } else {
        abortStream();
      }
    };

    const off = onNativeMessage((msg) => {
      if (closed) return;
      if (msg.type === "api.sse.open" && msg.id === id) {
        opened = true;
        const response = new Response(null, {
          status: msg.status,
          headers: new Headers(msg.headers),
        }) as WebViewSseResponse;
        response[WEBVIEW_SSE_STREAM] = {
          stream: queue,
          abort: abortStream,
        };
        followRedirect(response);
        resolve(response);
        return;
      }
      if (msg.type === "api.response" && msg.id === id) {
        // Non-streaming refusal (e.g. 409 cooldown / 422 own_key) returned before SSE opens.
        cleanup();
        queue.finish();
        const response = buildResponse(msg.status, msg.headers, msg.bodyText, msg.bodyBase64);
        followRedirect(response);
        resolve(response);
        return;
      }
      if (msg.type === "api.sse.event" && msg.id === id) {
        queue.push(msg.event);
        return;
      }
      if (msg.type === "api.sse.end" && msg.id === id) {
        cleanup();
        queue.finish();
        return;
      }
      if (msg.type === "api.error" && msg.id === id) {
        cleanup();
        const err = new Error(msg.message);
        if (!opened) {
          reject(err);
        } else {
          queue.fail(err);
        }
      }
    });

    signal?.addEventListener("abort", onAbort, { once: true });
    postToNative({
      type: "api.request",
      id,
      path,
      method,
      headers: headersToRecord(headers),
      body,
      ...(bodyBase64 !== null ? { bodyBase64 } : {}),
      stream: true,
      binary: false,
    });
  });
}

/** fetch() for the backend API: same-origin fetch in browser preview, bridge IPC in WebView. */
export async function api(path: string, init: RequestInit = {}): Promise<Response> {
  if (isNativeWebView()) {
    return nativeApi(path, init);
  }
  if (pathnameOf(path) === "/api/service-status") {
    await waitForPendingOwnKeysSync();
  }
  const res = await fetch(path, { ...init, headers: apiHeaders(init.headers) });
  if ((init.method ?? "GET").toUpperCase() === "GET" && res.ok && pathnameOf(path) === "/api/account") {
    void res
      .clone()
      .json()
      .then((account: { id?: unknown }) => {
        if (typeof account?.id === "string" && account.id) setCurrentUserId(account.id);
      })
      .catch(() => {});
  }
  followRedirect(res);
  return res;
}

function extractSseData(frame: string): string {
  return frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => (line.startsWith("data: ") ? line.slice(6) : line.slice(5)))
    .join("\n");
}

/** The server-sent events of a response, each as it arrives; failures are delegated to `onFailure`. */
export async function* readServerSentEvents<T>(
  res: Response,
  onFailure: (res: Response) => Promise<unknown>,
): AsyncGenerator<T> {
  const bridged = (res as WebViewSseResponse<T>)[WEBVIEW_SSE_STREAM];
  if (bridged) {
    if (!res.ok) {
      await onFailure(res);
      return;
    }
    const iterator = bridged.stream[Symbol.asyncIterator]();
    try {
      for (;;) {
        const step = await iterator.next();
        if (step.done) break;
        yield step.value;
      }
    } finally {
      bridged.abort();
      await iterator.return?.().catch(() => {});
    }
    return;
  }

  if (!res.ok || !res.body) {
    await onFailure(res);
    return;
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let completed = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      buffer += value;
      buffer = buffer.replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = extractSseData(frame);
        if (data) yield JSON.parse(data) as T;
      }
    }
    const trailing = extractSseData(buffer.trimEnd());
    if (trailing) yield JSON.parse(trailing) as T;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
