// Native bundled-asset resolver turning `bundle://...` (and offline `/gifts/...`, `/reset-card/...`,
// `/sounds/...`, `/bar/img/...`, `/bar/fonts/...`) into cached `data:<mime>;base64,...` URIs for the
// embedded WebView with zero local HTTP ports.

import { Asset } from "expo-asset";
import { File } from "expo-file-system";

import { getPublicCatalog } from "@mobile/engine/prompt/catalog";
import type { AssetUrlMapper } from "@mobile/engine/router/localRouter";
import { BUNDLED_ASSET_MODULES } from "@mobile/generated/publicAssetMap";

const OFFLINE_ORIGIN = "https://eidolon.local";
const WARM_BATCH_SIZE = 10;

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const dataUriCache = new Map<string, string>();
const inflightReads = new Map<string, Promise<string | null>>();
let avatarWarmPromise: Promise<void> | null = null;

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;

    out += BASE64_CHARS[b0 >> 2];
    out += BASE64_CHARS[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += has1 ? BASE64_CHARS[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += has2 ? BASE64_CHARS[b2 & 0x3f] : "=";
  }
  return out;
}

function mimeTypeForUri(bundleUrl: string): string {
  const clean = bundleUrl.split("?")[0] ?? bundleUrl;
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = clean.slice(dot).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function rewriteOfflineSound(bundleUrl: string): string {
  if (bundleUrl === "bundle://sounds/connect.ogg") {
    return "bundle://sounds/connect.mp3";
  }
  return bundleUrl;
}

/** Normalizes `bundle://...`, `/gifts/...`, `/reset-card/...`, `/sounds/...`, `/bar/img/...`, and `/bar/fonts/...` into a canonical `bundle://` key. */
export function normalizeBundleUrl(raw: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;

  if (value.startsWith("bundle://")) {
    const rel = value.slice("bundle://".length).replace(/^\/+/, "");
    return rel ? rewriteOfflineSound(`bundle://${rel}`) : null;
  }

  if (value.startsWith(`${OFFLINE_ORIGIN}/`)) {
    value = value.slice(OFFLINE_ORIGIN.length);
  }

  const withoutQuery = value.split("?")[0] ?? value;
  if (
    withoutQuery.startsWith("/gifts/") ||
    withoutQuery.startsWith("/reset-card/") ||
    withoutQuery.startsWith("/sounds/") ||
    withoutQuery.startsWith("/bar/img/") ||
    withoutQuery.startsWith("/bar/fonts/")
  ) {
    return rewriteOfflineSound(`bundle://${withoutQuery.slice(1)}`);
  }

  return null;
}

function lookupModuleId(bundleUrl: string): number | undefined {
  if (Object.prototype.hasOwnProperty.call(BUNDLED_ASSET_MODULES, bundleUrl)) {
    return BUNDLED_ASSET_MODULES[bundleUrl];
  }
  return undefined;
}

async function readModuleBase64(moduleId: number): Promise<string | null> {
  const asset = Asset.fromModule(moduleId);
  if (!asset.localUri) {
    await asset.downloadAsync();
  }
  const uri = asset.localUri ?? asset.uri;
  if (!uri) return null;

  if (/^https?:\/\//i.test(uri)) {
    const res = await fetch(uri);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    return bytesToBase64(new Uint8Array(buf));
  }

  const file = new File(uri);
  return file.base64();
}

/**
 * Resolves a bundled asset (`bundle://...`, `/gifts/...`, `/reset-card/...`, `/sounds/...`)
 * into an in-memory cached `data:<mime>;base64,...` URI. Returns `null` if unknown or unreadable.
 */
export async function resolveAssetDataUri(bundleUrl: string): Promise<string | null> {
  const normalized = normalizeBundleUrl(bundleUrl);
  if (!normalized) return null;

  const cached = dataUriCache.get(normalized);
  if (cached !== undefined) return cached;

  const moduleId = lookupModuleId(normalized);
  if (moduleId === undefined) return null;

  const pending = inflightReads.get(normalized);
  if (pending) return pending;

  const promise = (async () => {
    try {
      const base64 = await readModuleBase64(moduleId);
      if (!base64) return null;
      const dataUri = `data:${mimeTypeForUri(normalized)};base64,${base64}`;
      dataUriCache.set(normalized, dataUri);
      return dataUri;
    } catch {
      return null;
    } finally {
      inflightReads.delete(normalized);
    }
  })();

  inflightReads.set(normalized, promise);
  return promise;
}

/**
 * Pre-warms all 29 standard avatars and 29 SCSP avatars (~700 KB total) into memory so
 * `GET /api/characters` returns instant synchronous `data:` URIs on first paint while large
 * `backgrounds/` stay lazy via `asset.read`.
 */
export async function warmAvatarDataUris(): Promise<void> {
  if (avatarWarmPromise) return avatarWarmPromise;

  avatarWarmPromise = (async () => {
    const catalog = getPublicCatalog();
    const uris: string[] = [];
    for (const char of catalog.characters) {
      if (char.avatar_uri) uris.push(char.avatar_uri);
      if (char.scsp_avatar_uri) uris.push(char.scsp_avatar_uri);
    }

    for (let i = 0; i < uris.length; i += WARM_BATCH_SIZE) {
      const batch = uris.slice(i, i + WARM_BATCH_SIZE);
      await Promise.all(batch.map((uri) => resolveAssetDataUri(uri)));
    }
  })();

  try {
    await avatarWarmPromise;
  } catch {
    avatarWarmPromise = null;
  }
}

/**
 * Returns a synchronous `AssetUrlMapper` for `setLocalAssetUrlMapper`:
 * - Pre-warmed avatars (`avatars/*`, `scsp_avatars/*`) -> cached `data:image/jpeg;base64,...`
 * - Large `backgrounds/*` -> left as `bundle://backgrounds/...` for on-demand `asset.read`
 */
export function getCachedAssetUrlMapper(): AssetUrlMapper {
  return (bundleUrl: string | null): string | null => {
    if (!bundleUrl) return null;
    if (bundleUrl.startsWith("bundle://backgrounds/")) {
      return bundleUrl;
    }
    const normalized = normalizeBundleUrl(bundleUrl);
    if (!normalized) return bundleUrl;
    return dataUriCache.get(normalized) ?? bundleUrl;
  };
}

/** Clears cached data URIs (primarily for unit tests). */
export function clearAssetResolverCache(): void {
  dataUriCache.clear();
  inflightReads.clear();
  avatarWarmPromise = null;
}
