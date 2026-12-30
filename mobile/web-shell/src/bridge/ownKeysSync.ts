// Synchronizes browser-stored `eidolon.ownKeys.<userId>` changes to either the React Native host
// (inside WebView) or Vite's local dev engine (`PUT /api/local/own-keys` in browser preview) so
// LocalRouter (`/api/service-status`, letters TTS, moments image gen), LocalCall, and ReadAloud
// always hold up-to-date user keys.

import { localOwnKeys, subscribeOwnKeys } from "@/lib/localOwnKeys";

import { isNativeWebView, postToNative } from "./transportClient";

const STORAGE_PREFIX = "eidolon.ownKeys.";
const PROBE_KEY = `${STORAGE_PREFIX}probe`;

let installed = false;
const lastSentByUser = new Map<string, string>();
let pendingBrowserSync: Promise<void> | null = null;

/** Awaits any in-flight browser preview `PUT /api/local/own-keys` sync (no-op in native WebView). */
export function waitForPendingOwnKeysSync(): Promise<void> {
  return pendingBrowserSync ?? Promise.resolve();
}

function extractUserId(key: string): string | null {
  if (!key.startsWith(STORAGE_PREFIX) || key === PROBE_KEY) return null;
  const userId = key.slice(STORAGE_PREFIX.length);
  return userId ? userId : null;
}

function sendOwnKeysForUser(userId: string): void {
  const ownKeys = localOwnKeys(userId);
  const serialized = JSON.stringify(ownKeys);
  if (lastSentByUser.get(userId) === serialized) return;
  lastSentByUser.set(userId, serialized);

  if (isNativeWebView()) {
    postToNative({ type: "ownKeys.sync", userId, ownKeys });
    return;
  }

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

/** Scans localStorage for all stored `eidolon.ownKeys.*` entries and syncs each to the active backend. */
export function syncAllStoredOwnKeys(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const seen = new Set<string>();
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      const userId = extractUserId(key);
      if (userId) seen.add(userId);
    }
    if (!isNativeWebView() && !seen.has("local")) {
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
 * Installs hooks on `Storage.prototype.setItem` / `removeItem` and `subscribeOwnKeys`
 * so any modification to `eidolon.ownKeys.*` immediately syncs to native or browser dev backend.
 */
export function installOwnKeysSync(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  try {
    const proto = Storage.prototype;
    const origSetItem = proto.setItem;
    const origRemoveItem = proto.removeItem;

    proto.setItem = function patchedSetItem(this: Storage, key: string, value: string): void {
      origSetItem.call(this, key, value);
      if (this === window.localStorage) {
        const userId = extractUserId(key);
        if (userId) sendOwnKeysForUser(userId);
      }
    };

    proto.removeItem = function patchedRemoveItem(this: Storage, key: string): void {
      origRemoveItem.call(this, key);
      if (this === window.localStorage) {
        const userId = extractUserId(key);
        if (userId) {
          lastSentByUser.delete(userId);
          sendOwnKeysForUser(userId);
        }
      }
    };
  } catch {
    // Fallback to event-based sync if Storage.prototype is non-writable.
  }

  subscribeOwnKeys(() => {
    syncAllStoredOwnKeys();
  });

  syncAllStoredOwnKeys();
}
