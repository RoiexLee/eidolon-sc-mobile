// Unified media source resolver supporting bundled public assets (`bundle://`),
// local filesystem files (`file://`), external URLs, and authenticated Remote server media.

import { PUBLIC_ASSET_MAP } from "@mobile/generated/publicAssetMap";
import { getActiveBearerToken, getActiveServerOrigin, getAppMode } from "@mobile/runtime/storage";

export type ResolvedMediaSource = number | { uri: string; headers?: Record<string, string> };

function lookupBundledAsset(url: string): number | undefined {
  if (Object.prototype.hasOwnProperty.call(PUBLIC_ASSET_MAP, url)) {
    return PUBLIC_ASSET_MAP[url];
  }
  const rel = url.slice("bundle://".length);
  if (Object.prototype.hasOwnProperty.call(PUBLIC_ASSET_MAP, rel)) {
    return PUBLIC_ASSET_MAP[rel];
  }
  return undefined;
}

/**
 * Resolves a character/message media URL into a React Native / `expo-image` source:
 * - `bundle://...` -> static Metro `require()` resource ID from `PUBLIC_ASSET_MAP`
 * - `file://...` -> `{ uri }`
 * - `http(s)://...` -> `{ uri }` (attaching Bearer token only for same-origin Remote `/api/` paths)
 * - Relative `/...` -> resolved against `activeOrigin` only in Remote mode
 */
export function resolveMediaSource(url: string | null | undefined): ResolvedMediaSource | undefined {
  if (!url) return undefined;

  if (url.startsWith("bundle://")) {
    return lookupBundledAsset(url);
  }

  if (url.startsWith("/gifts/")) {
    const bundledGift = lookupBundledAsset(`bundle://${url.slice(1)}`);
    if (bundledGift !== undefined) return bundledGift;
  }

  if (url.startsWith("file://")) {
    return { uri: url };
  }

  const mode = getAppMode();
  const origin = getActiveServerOrigin();
  const token = getActiveBearerToken();

  if (/^https?:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (
      mode === "remote" &&
      origin &&
      parsed.origin === origin &&
      parsed.pathname.startsWith("/api/") &&
      token
    ) {
      return { uri: url, headers: { Authorization: `Bearer ${token}` } };
    }
    return { uri: url };
  }

  if (mode !== "remote" || !origin) {
    return undefined;
  }

  const path = url.startsWith("/") ? url : `/${url}`;
  const uri = `${origin}${path}`;
  if (path.startsWith("/api/") && token) {
    return { uri, headers: { Authorization: `Bearer ${token}` } };
  }
  return { uri };
}

/** Disables disk/memory caching for Bearer-authenticated private media so tokens/private images do not leak. */
export function mediaCachePolicy(
  source: ResolvedMediaSource | undefined,
): "none" | "memory-disk" {
  if (typeof source === "object" && source !== null && source.headers) {
    return "none";
  }
  return "memory-disk";
}
