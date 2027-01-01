// Synchronizes browser-stored `eidolon.ownKeys.<userId>` changes to either the React Native host
// (inside WebView) or Vite's local dev engine (`PUT /api/local/own-keys` in browser preview) so
// LocalRouter (`/api/service-status`, letters TTS, moments image gen), LocalCall, and ReadAloud
// always hold up-to-date user keys without ever leaking across Local <-> Remote modes or accounts.

import { localOwnKeys, subscribeOwnKeys } from "@/lib/localOwnKeys";

import {
  getCachedRuntimeMode,
  getCurrentUserId,
  getRuntimeMode,
  isNativeWebView,
  onCurrentUserIdChange,
  postToNative,
  subscribeRuntimeMode,
  type RuntimeModeKind,
  type RuntimeModeSnapshot,
} from "./transportClient";

const STORAGE_PREFIX = "eidolon.ownKeys.";
const PROBE_KEY = `${STORAGE_PREFIX}probe`;

let installed = false;
const lastSentByUser = new Map<string, string>();
let pendingBrowserSync: Promise<void> | null = null;
let knownNativeMode: RuntimeModeKind | null = null;
let knownNativeServerUrl: string | null = null;
let modeRefreshInFlight: Promise<void> | null = null;

/** Awaits any in-flight browser preview `PUT /api/local/own-keys` sync (no-op in native WebView). */
export function waitForPendingOwnKeysSync(): Promise<void> {
  return pendingBrowserSync ?? Promise.resolve();
}

/**
 * Pure filter deciding whether `userId`'s ownKeys may be synced to native storage in `mode`:
 * - `local` mode: only `"local"`.
 * - `remote` mode: only the active authenticated remote `activeUserId` (never `"local"`).
 */
export function shouldSyncOwnKeysForUser(
  userId: string,
  mode: RuntimeModeKind,
  activeUserId: string,
): boolean {
  const cleanUser = userId.trim();
  if (!cleanUser) return false;
  if (mode === "local") {
    return cleanUser === "local";
  }
  const cleanActive = activeUserId.trim();
  return Boolean(cleanActive) && cleanActive !== "local" && cleanUser === cleanActive;
}

function extractUserId(key: string): string | null {
  if (!key.startsWith(STORAGE_PREFIX) || key === PROBE_KEY) return null;
  const userId = key.slice(STORAGE_PREFIX.length);
  return userId ? userId : null;
}

// All self-hosted servers share the offline WebView origin. Never guess which
// server owns a pre-upgrade unscoped key. Users can re-enter it for that server.
function physicalKey(storage: Storage, key: string): string | null {
  if (storage !== window.localStorage || !isNativeWebView()) return key;
  const user = extractUserId(key);
  if (!user) return key;
  const snapshot = getCachedRuntimeMode();
  if (snapshot?.mode === "local" && user === "local") return key;
  if (snapshot?.mode !== "remote" || !snapshot.serverUrl || user === "local") return null;
  return `eidolon.remoteOwnKeys.${encodeURIComponent(snapshot.serverUrl)}:${user}`;
}

function applyNativeRuntimeMode(snapshot: RuntimeModeSnapshot): void {
  const changed =
    knownNativeMode !== snapshot.mode || knownNativeServerUrl !== snapshot.serverUrl;
  knownNativeMode = snapshot.mode;
  knownNativeServerUrl = snapshot.serverUrl;
  if (changed) {
    lastSentByUser.clear();
    // A namespace switch changes the effective keys without writing to Storage.
    window.dispatchEvent(new Event("eidolon.ownKeys.changed"));
  }
  syncAllStoredOwnKeys();
}

function ensureNativeRuntimeMode(): RuntimeModeKind | null {
  if (knownNativeMode !== null) return knownNativeMode;
  const cached = getCachedRuntimeMode();
  if (cached) {
    knownNativeMode = cached.mode;
    knownNativeServerUrl = cached.serverUrl;
    return knownNativeMode;
  }
  if (!modeRefreshInFlight) {
    modeRefreshInFlight = getRuntimeMode()
      // The runtime subscription applies the reply synchronously. Do not
      // reapply a stale snapshot here if another mode already arrived.
      .then(() => {}, () => {})
      .finally(() => {
        modeRefreshInFlight = null;
      });
  }
  return null;
}

function sendOwnKeysForUser(userId: string): void {
  if (isNativeWebView()) {
    const mode = ensureNativeRuntimeMode();
    if (!mode) return;
    if (!shouldSyncOwnKeysForUser(userId, mode, getCurrentUserId())) {
      return;
    }

    const ownKeys = localOwnKeys(userId);
    const serialized = JSON.stringify(ownKeys);
    if (lastSentByUser.get(userId) === serialized) return;
    lastSentByUser.set(userId, serialized);
    postToNative({
      type: "ownKeys.sync", userId, ownKeys,
      ...(mode === "remote" ? { serverOrigin: knownNativeServerUrl } : {}),
    });
    return;
  }

  const ownKeys = localOwnKeys(userId);
  const serialized = JSON.stringify(ownKeys);
  if (lastSentByUser.get(userId) === serialized) return;
  lastSentByUser.set(userId, serialized);

  // Desktop browser preview: sync `local` user's own keys to Vite dev middleware so
  // `/api/service-status`, read-aloud, letters, and image flows see tts/stt/image/memory_llm.
  if (userId === "local" && typeof fetch === "function") {
    const syncTask = fetch("/api/local/own-keys", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ own_keys: ownKeys }),
    })
      .then(() => {})
      .catch(() => {
        // Allow retry on next sync if the dev server was restarting.
        if (lastSentByUser.get(userId) === serialized) {
          lastSentByUser.delete(userId);
        }
      })
      .finally(() => {
        if (pendingBrowserSync === syncTask) {
          pendingBrowserSync = null;
        }
      });
    pendingBrowserSync = syncTask;
  }
}

/**
 * Syncs stored `eidolon.ownKeys.<userId>` for the active mode & user only:
 * - Native WebView `local` mode: only `"local"` (when present in localStorage).
 * - Native WebView `remote` mode: only the active remote `currentUserId` (skipping `"local"` and other accounts).
 * - Desktop browser preview: syncs `"local"` to Vite dev middleware.
 */
export function syncAllStoredOwnKeys(): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (isNativeWebView()) {
      const mode = ensureNativeRuntimeMode();
      if (!mode) return;
      const targetUserId = mode === "local" ? "local" : getCurrentUserId();
      if (!shouldSyncOwnKeysForUser(targetUserId, mode, getCurrentUserId())) {
        return;
      }
      if (localStorage.getItem(`${STORAGE_PREFIX}${targetUserId}`) !== null) {
        sendOwnKeysForUser(targetUserId);
      }
      return;
    }

    const seen = new Set<string>();
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      const userId = extractUserId(key);
      if (userId) seen.add(userId);
    }
    if (!seen.has("local")) {
      seen.add("local");
    }
    for (const userId of seen) {
      sendOwnKeysForUser(userId);
    }
  } catch {
    // Ignore storage access errors in restricted webviews.
  }
}

/**
 * Installs hooks on `Storage.prototype.setItem` / `removeItem`, `subscribeOwnKeys`,
 * runtime mode changes, and remote userId updates so modifications to the active
 * account's `eidolon.ownKeys.*` immediately sync to native or browser dev backend.
 */
export function installOwnKeysSync(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  try {
    const proto = Storage.prototype;
    const origGetItem = proto.getItem;
    const origSetItem = proto.setItem;
    const origRemoveItem = proto.removeItem;

    proto.getItem = function scopedGetItem(this: Storage, key: string): string | null {
      const scoped = physicalKey(this, key);
      return scoped === null ? null : origGetItem.call(this, scoped);
    };

    proto.setItem = function patchedSetItem(this: Storage, key: string, value: string): void {
      const scoped = physicalKey(this, key);
      if (scoped === null) throw new Error("请等待运行模式加载完成后再保存密钥");
      origSetItem.call(this, scoped, value);
      if (this === window.localStorage) {
        const userId = extractUserId(key);
        if (userId) sendOwnKeysForUser(userId);
      }
    };

    proto.removeItem = function patchedRemoveItem(this: Storage, key: string): void {
      const scoped = physicalKey(this, key);
      if (scoped === null) return;
      origRemoveItem.call(this, scoped);
      if (this === window.localStorage) {
        const userId = extractUserId(key);
        if (userId) {
          lastSentByUser.delete(userId);
          sendOwnKeysForUser(userId);
        }
      }
    };
  } catch {
    // The desktop preview has no remote mode. Never run a shared remote vault.
    if (isNativeWebView()) throw new Error("当前 WebView 不支持隔离自带密钥");
  }

  subscribeOwnKeys(() => {
    syncAllStoredOwnKeys();
  });

  if (isNativeWebView()) {
    subscribeRuntimeMode((snapshot) => {
      applyNativeRuntimeMode(snapshot);
    });
    onCurrentUserIdChange(() => {
      syncAllStoredOwnKeys();
    });
    ensureNativeRuntimeMode();
  }

  syncAllStoredOwnKeys();
}

/** Resets internal module state (used by unit tests). */
export function resetOwnKeysSyncStateForTests(): void {
  lastSentByUser.clear();
  knownNativeMode = null;
  knownNativeServerUrl = null;
  modeRefreshInFlight = null;
}
