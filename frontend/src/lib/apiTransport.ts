// Low-level HTTP and SSE transport seam for `@/lib/api`.
//
// Kept separate from `api.ts` with zero circular imports so the mobile app (React Native)
// can replace only this module via Metro resolver while reusing all 60+ domain endpoints
// and the single `ApiError` class in `api.ts` verbatim.

import { detectTimezone } from "@/lib/timezone";

/** The status of a request from a user who has not yet agreed to the privacy policy and
 * terms of use. */
export const CONSENT_REQUIRED = 428;

/** The page a response sends the browser to before it can go on, if any: the landing page,
 * to sign in there, when it is not signed in; agreeing to the terms when the user has not yet. */
export function redirectFor(status: number): string | null {
  if (status === 401) return "/";
  if (status === CONSENT_REQUIRED) return "/consent";
  return null;
}

/** The headers every backend request carries besides the session cookie: the time zone
 * this browser reports. */
export function apiHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set("x-timezone", detectTimezone());
  return headers;
}

/** Sends the browser to the page a response says it must go to first, unless it is there. */
export function followRedirect(res: Response): void {
  const to = redirectFor(res.status);
  if (to && window.location.pathname !== to) window.location.assign(to);
}

/** fetch() for the backend API, which every request from the browser goes through: it carries
 * the time zone header, and sends the browser on when it has to sign in, or agree to the terms,
 * first. Read the response with `json` or `expectNoContent` for the backend's reason on failure. */
export async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(path, { ...init, headers: apiHeaders(init.headers) });
  followRedirect(res);
  return res;
}

/** The server-sent events of a response, each as it arrives; failures are delegated to `onFailure`. */
export async function* readServerSentEvents<T>(
  res: Response,
  onFailure: (res: Response) => Promise<unknown>,
): AsyncGenerator<T> {
  if (!res.ok || !res.body) {
    await onFailure(res);
    return;
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let end;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6))
        .join("\n");
      if (data) yield JSON.parse(data) as T;
    }
  }
}
