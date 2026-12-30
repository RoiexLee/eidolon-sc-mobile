// React Native HTTP and SSE transport implementation matching `../frontend/src/lib/apiTransport.ts`.
//
// Redirected via Metro resolver (`@/lib/apiTransport`) so all 60+ shared domain endpoints in
// `../frontend/src/lib/api.ts` reuse their exact types and `ApiError` class while routing:
// - Local mode relative `/api/*` requests directly into the in-process `LocalRouter` (with
//   zero-copy `LOCAL_SSE_STREAM` passthrough and guaranteed `abort()` on consumer break).
// - Remote mode traffic through `expo/fetch` with Bearer auth, `credentials: "omit"`,
//   `cache: "no-store"`, and a pure-JS incremental UTF-8 SSE decoder.

import { fetch as expoFetch } from "expo/fetch";

import { detectTimezone } from "@/lib/timezone";
import {
  isLocalSseResponse,
  LOCAL_SSE_STREAM,
  type LocalSsePayload,
} from "@mobile/engine/router/sseSymbol";
import { handleLocalApiRequest } from "@mobile/runtime/engineContainer";
import {
  getActiveBearerToken,
  getActiveServerOrigin,
  getAppMode,
} from "@mobile/runtime/storage";
import { IncrementalUtf8Decoder } from "@mobile/runtime/utf8Stream";

/** The status of a request from a user who has not yet agreed to the privacy policy and
 * terms of use. */
export const CONSENT_REQUIRED = 428;

export type AuthRedirectStatus = 401 | typeof CONSENT_REQUIRED;
export type AuthNavigator = (status: AuthRedirectStatus) => void;

let authNavigator: AuthNavigator | null = null;

/** Registers the mobile navigation callback invoked when the backend responds with 401 or 428. */
export function registerAuthNavigator(handler: AuthNavigator | null): () => void {
  authNavigator = handler;
  return () => {
    if (authNavigator === handler) authNavigator = null;
  };
}

/** The route a response sends the client to before it can go on, if any. */
export function redirectFor(status: number): string | null {
  if (status === 401) return "/";
  if (status === CONSENT_REQUIRED) return "/consent";
  return null;
}

/** Headers attached to every backend API request: client time zone plus active Bearer token. */
export function apiHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set("x-timezone", detectTimezone());
  const token = getActiveBearerToken();
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }
  return headers;
}

/** Notifies the registered mobile navigator when a Remote response requires sign-in (401) or consent (428). */
export function followRedirect(res: Response): void {
  if (getAppMode() !== "remote") return;
  if (res.status === 401 || res.status === CONSENT_REQUIRED) {
    authNavigator?.(res.status);
  }
}

function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const origin = getActiveServerOrigin();
  if (!origin) {
    throw new Error("未配置服务器地址，请先连接服务器");
  }
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${origin}${normalizedPath}`;
}

function isSseRequest(url: string, method?: string): boolean {
  if ((method ?? "GET").toUpperCase() === "DELETE") return false;
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url.split("?")[0] ?? url;
  }
  return pathname.endsWith("/turns") || pathname.includes("/bar/visits");
}

/** Dual-mode API wrapper: dispatches relative paths to LocalRouter in Local mode, or Remote server via expo/fetch. */
export async function api(path: string, init: RequestInit = {}): Promise<Response> {
  if (getAppMode() === "local" && !/^https?:\/\//i.test(path)) {
    return (await handleLocalApiRequest(path, init)) as unknown as Response;
  }

  const url = resolveApiUrl(path);
  const headers = apiHeaders(init.headers);

  if (isSseRequest(url, init.method)) {
    if (!headers.has("accept")) headers.set("accept", "text/event-stream");
    if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
  }

  const requestInit: RequestInit = {
    ...init,
    headers,
    credentials: "omit",
    cache: "no-store",
  };

  const res = (await expoFetch(
    url,
    requestInit as Parameters<typeof expoFetch>[1],
  )) as unknown as Response;

  followRedirect(res);
  return res;
}

type ByteStreamReader = {
  read(): Promise<{ value?: Uint8Array; done: boolean }>;
  cancel?(reason?: unknown): Promise<void>;
  releaseLock?(): void;
};

type ReadableByteStream = {
  getReader(): ByteStreamReader;
};

function extractSseData(frame: string): string {
  return frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => (line.startsWith("data: ") ? line.slice(6) : line.slice(5)))
    .join("\n");
}

/**
 * Streams server-sent events either directly from an in-process `LOCAL_SSE_STREAM` response
 * or from `res.body.getReader()` using `IncrementalUtf8Decoder`.
 */
export async function* readServerSentEvents<T>(
  res: Response,
  onFailure: (res: Response) => Promise<unknown>,
): AsyncGenerator<T> {
  if (isLocalSseResponse<T>(res)) {
    if (!res.ok) {
      await onFailure(res as unknown as Response);
      return;
    }
    const { stream, abort } = res[LOCAL_SSE_STREAM] as LocalSsePayload<T>;
    const iterator = stream[Symbol.asyncIterator]();
    try {
      for (;;) {
        const step = await iterator.next();
        if (step.done) break;
        yield step.value;
      }
    } finally {
      // Abort the underlying stream FIRST so any pending `iterator.next()` awaiting network TTFT
      // settles immediately rather than blocking `iterator.return()`.
      try {
        abort();
      } catch {
        // Ignore abort cleanup errors.
      }
      try {
        await iterator.return?.();
      } catch {
        // Ignore iterator teardown errors.
      }
    }
    return;
  }

  const body = res.body as unknown as ReadableByteStream | null | undefined;
  if (!res.ok || !body || typeof body.getReader !== "function") {
    await onFailure(res);
    return;
  }

  const reader = body.getReader();
  const decoder = new IncrementalUtf8Decoder();
  let buffer = "";
  let completed = false;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        completed = true;
        buffer += decoder.decode(new Uint8Array(0), true);
        break;
      }
      if (value && value.byteLength > 0) {
        buffer += decoder.decode(value, false);
      }

      buffer = buffer.replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = extractSseData(frame);
        if (data) yield JSON.parse(data) as T;
      }
    }

    buffer = buffer.replace(/\r\n/g, "\n");
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = extractSseData(frame);
      if (data) yield JSON.parse(data) as T;
    }

    const trailing = extractSseData(buffer.trimEnd());
    if (trailing) yield JSON.parse(trailing) as T;
  } finally {
    if (!completed) {
      await reader.cancel?.().catch(() => {});
    }
    reader.releaseLock?.();
  }
}
