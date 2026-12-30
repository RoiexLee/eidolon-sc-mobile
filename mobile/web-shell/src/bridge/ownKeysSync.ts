// Synchronizes browser-stored `eidolon.ownKeys.<userId>` changes to the React Native host
// so native LocalRouter / LocalCall / ReadAloud always hold up-to-date user keys.

import { localOwnKeys, subscribeOwnKeys } from "@/lib/localOwnKeys";

import { isNativeWebView, postToNative } from "./transportClient";

const STORAGE_PREFIX = "eidolon.ownKeys.";
const PROBE_KEY = `${STORAGE_PREFIX}probe`;

let installed = false;
const lastSentByUser = new Map<string, string>();

function extractUserId(key: string): string | null {
  if (!key.startsWith(STORAGE_PREFIX) || key === PROBE_KEY) return null;
  const userId = key.slice(STORAGE_PREFIX.length);
  return userId ? userId : null;
}

function sendOwnKeysForUser(userId: string): void {
  if (!isNativeWebView()) return;
  const ownKeys = localOwnKeys(userId);
  const serialized = JSON.stringify(ownKeys);
  if (lastSentByUser.get(userId) === serialized) return;
  lastSentByUser.set(userId, serialized);
  postToNative({ type: "ownKeys.sync", userId, ownKeys });
}

/** Scans localStorage for all stored `eidolon.ownKeys.*` entries and syncs each to native. */
export function syncAllStoredOwnKeys(): void {
  if (!isNativeWebView() || typeof localStorage === "undefined") return;
  try {
    const seen = new Set<string>();
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      const userId = extractUserId(key);
      if (userId) seen.add(userId);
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
 * so any modification to `eidolon.ownKeys.*` immediately posts `ownKeys.sync` to native.
 */
export function installOwnKeysSync(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  if (!isNativeWebView()) return;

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
