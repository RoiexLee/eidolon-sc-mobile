// Helpers for intercepting upstream OAuth `<a href="/api/auth/{provider}/start...">` links
// inside the offline React Native WebView shell and routing them through native PKCE S256 OAuth.

import type { Provider } from "@/lib/signIn";

export interface ParsedOAuthStartHref {
  provider: Provider;
  invite?: string;
  link: boolean;
}

const OAUTH_START_PATH_RE = /^\/api\/auth\/(github|google)\/start\/?$/;
const OFFLINE_ORIGIN = "https://eidolon.local";

/**
 * Parses an upstream OAuth start href (relative or `https://eidolon.local/...`).
 * Returns `null` for any unrelated URL so normal navigation/links remain untouched.
 */
export function parseOAuthStartHref(
  rawHref: string | null | undefined,
): ParsedOAuthStartHref | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed, OFFLINE_ORIGIN);
  } catch {
    return null;
  }

  // Only intercept relative paths (resolved against OFFLINE_ORIGIN) or explicit offline-origin URLs.
  if (parsed.origin !== OFFLINE_ORIGIN) {
    return null;
  }

  const match = OAUTH_START_PATH_RE.exec(parsed.pathname);
  if (!match) return null;

  const provider = match[1] as Provider;
  const invite = parsed.searchParams.get("invite")?.trim() || undefined;
  const rawLink = parsed.searchParams.get("link");
  const link = rawLink === "1" || rawLink === "true";

  return {
    provider,
    ...(invite ? { invite } : {}),
    link,
  };
}
