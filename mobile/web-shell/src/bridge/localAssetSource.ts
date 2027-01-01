// Persistent storage and backend synchronization for the optional standalone-local
// external static asset source URL (Spine stands, bar audio, letter music).

import { api } from "@/lib/api";
import { validateServerOrigin } from "@mobile/runtime/serverOrigin";

import { isNativeWebView, syncAssetSourceUrl } from "./transportClient";

export const LOCAL_ASSET_SOURCE_STORAGE_KEY = "eidolon.assetSourceUrl.local";

export type AssetSourceCheckResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

/**
 * Validates and normalizes an external static asset source URL using `validateServerOrigin`
 * (allowing HTTPS and loopback / LAN / Tailscale / `host.docker.internal` / `.local` HTTP),
 * preserving path prefixes such as `http://localhost:9000/eidolon-stand`.
 */
export function validateLocalAssetSourceUrl(raw: string): AssetSourceCheckResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "请输入资源源地址" };
  }
  const checked = validateServerOrigin(trimmed);
  if (!checked.ok) {
    return { ok: false, reason: checked.reason };
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, reason: "资源源地址格式无效" };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${checked.origin}${cleanPath}` };
}

/** Reads and validates `eidolon.assetSourceUrl.local` from localStorage. */
export function readLocalAssetSourceUrl(): string | null {
  if (typeof localStorage === "undefined") return null;
  let raw: string | null;
  try {
    raw = localStorage.getItem(LOCAL_ASSET_SOURCE_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  const checked = validateLocalAssetSourceUrl(raw);
  return checked.ok ? checked.url : null;
}

/** Saves or clears `eidolon.assetSourceUrl.local` in localStorage, returning the normalized URL. */
export function saveLocalAssetSourceUrl(raw: string | null): string | null {
  if (raw === null || !raw.trim()) {
    clearLocalAssetSourceUrl();
    return null;
  }
  const checked = validateLocalAssetSourceUrl(raw);
  if (!checked.ok) {
    throw new Error(checked.reason);
  }
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LOCAL_ASSET_SOURCE_STORAGE_KEY, checked.url);
    } catch {
      // Ignore storage write errors in restricted browsing modes.
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("eidolon:asset-source-changed"));
  }
  return checked.url;
}

/** Removes `eidolon.assetSourceUrl.local` from localStorage. */
export function clearLocalAssetSourceUrl(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(LOCAL_ASSET_SOURCE_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors in restricted browsing modes.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("eidolon:asset-source-changed"));
  }
}

/**
 * Syncs the optional external asset source URL to both the native Vault (`assetSource.sync`)
 * and the local router (`PUT /api/local/asset-source`, tolerating 404).
 */
export async function pushAssetSourceUrlToBackend(url: string | null): Promise<void> {
  let normalized: string | null = null;
  if (url && url.trim()) {
    const checked = validateLocalAssetSourceUrl(url);
    if (!checked.ok) {
      throw new Error(checked.reason);
    }
    normalized = checked.url;
  }

  if (isNativeWebView()) {
    syncAssetSourceUrl(normalized);
  }

  try {
    const res = await api("/api/local/asset-source", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: normalized }),
    });
    if (res.status === 404 || res.ok) return;
  } catch {
    // Ignore transport/network errors when local engine endpoint is unavailable.
  }
}
