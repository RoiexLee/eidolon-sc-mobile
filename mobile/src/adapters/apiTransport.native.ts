// React Native HTTP and SSE transport implementation matching `../frontend/src/lib/apiTransport.ts`.
//
// Redirected via Metro resolver (`@/lib/apiTransport`) so all 60+ shared domain endpoints in
// `../frontend/src/lib/api.ts` reuse their exact types and `ApiError` class while routing traffic
// through `expo/fetch` with Bearer auth, `credentials: "omit"`, `cache: "no-store"`, and a pure-JS
// incremental UTF-8 SSE decoder (no `TextDecoderStream` dependency in Hermes).

import { fetch as expoFetch } from "expo/fetch";

import { detectTimezone } from "@/lib/timezone";
import { getActiveBearerToken, getActiveServerOrigin } from "@mobile/runtime/storage";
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

/** Notifies the registered mobile navigator when a response requires sign-in (401) or consent (428). */
export function followRedirect(res: Response): void {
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

/** Mobile backend fetch wrapper with origin resolution, Bearer auth, no cookies/cache, and SSE headers. */
export async function api(path: string, init: RequestInit = {}): Promise<Response> {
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

/** Streams server-sent events from `res.body.getReader()` using `IncrementalUtf8Decoder`. */
export async function* readServerSentEvents<T>(
  res: Response,
  onFailure: (res: Response) => Promise<unknown>,
): AsyncGenerator<T> {
  const body = res.body as unknown as ReadableByteStream | null | undefined;
  if (!res.ok || !body || typeof body.getReader !== "function") {
    await onFailure(res);
    return;
  }

  const reader = body.getReader();
  const decoder = new IncrementalUtf8Decoder();
  let buffer = "";

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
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
    reader.releaseLock?.();
  }
}
