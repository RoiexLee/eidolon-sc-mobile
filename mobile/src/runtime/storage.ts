// Boot-gated dual-instance MMKV storage backing `globalThis.localStorage` + SecureStore tokens.
//
// Security & SideStore resilience invariants:
// 1. All `expo-secure-store` items use `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` so background
//    locked calls never hit `errSecInteractionNotAllowed`, and active tokens live in memory.
// 2. An unencrypted `install_id` detects fresh install / uninstall-reinstall on iOS (where
//    Keychain survives uninstall) and wipes stale Keychain items before starting.
// 3. `eidolon.ownKeys.*` routes transparently to an AES-encrypted MMKV instance whose key lives
//    in Keychain/Keystore. If SideStore re-signing with a different Apple ID or backup restore
//    causes key/file mismatch, the corrupted vault is deleted and recreated with a user notice
//    instead of entering a permanent startup crash loop.
// 4. Every logical key is namespaced by `originNamespace(serverOrigin) + "\0" + logicalKey`;
//    `length` and `key(i)` return sorted, unprefixed keys for the active server only, keeping
//    `schedule.ts` reverse-index cleanup deterministic and isolated across servers.

import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { createMMKV, type MMKV } from "react-native-mmkv";

import { originNamespace } from "./serverOrigin";

const KEYCHAIN_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const INSTALL_ID_KEY = "__eidolon_install_id__";
const ACTIVE_ORIGIN_KEY = "__eidolon_active_origin__";
const SAVED_ORIGINS_KEY = "__eidolon_saved_origins__";
const VAULT_MASTER_KEY_ITEM = "eidolon_mmkv_vault_key_v1";
const VAULT_SENTINEL_KEY = "__eidolon_vault_ok__";
const VAULT_SENTINEL_VAL = "1";
const OWN_KEYS_PREFIX = "eidolon.ownKeys.";
const SEP = "\x00";

export class StorageNotReadyError extends Error {
  constructor() {
    super("Mobile storage accessed before Boot Gate completed");
    this.name = "StorageNotReadyError";
  }
}

export type StorageBackend = {
  getString(key: string): string | undefined;
  set(key: string, value: string): void;
  remove(key: string): void;
  getAllKeys(): string[];
};

export type BootState = {
  ready: boolean;
  activeOrigin: string | null;
  savedOrigins: string[];
  activeToken: string | null;
  vaultWasReset: boolean;
};

let plainStore: StorageBackend | null = null;
let vaultStore: StorageBackend | null = null;
let activeOrigin: string | null = null;
let activeToken: string | null = null;
let vaultWasReset = false;

function tokenItemKey(origin: string): string {
  return `eidolon_bearer_${originNamespace(origin)}`;
}

function isOwnKey(logicalKey: string): boolean {
  return logicalKey.startsWith(OWN_KEYS_PREFIX);
}

function scopedKey(origin: string, logicalKey: string): string {
  return `${originNamespace(origin)}${SEP}${logicalKey}`;
}

function generateHexKey(bytes = 16): string {
  const arr = Crypto.getRandomBytes(bytes);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function openVault(encryptionKey: string): MMKV {
  return createMMKV({ id: "eidolon-own-keys", encryptionKey });
}

function tryVerifyVault(vault: MMKV): boolean {
  try {
    const marker = vault.getString(VAULT_SENTINEL_KEY);
    if (marker === VAULT_SENTINEL_VAL) return true;
    // Brand-new empty vault: write sentinel and read back.
    if (vault.getAllKeys().length === 0) {
      vault.set(VAULT_SENTINEL_KEY, VAULT_SENTINEL_VAL);
      return vault.getString(VAULT_SENTINEL_KEY) === VAULT_SENTINEL_VAL;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Pure localStorage shim builder (exported separately so unit tests can exercise it with
 * in-memory backends without touching native MMKV).
 */
export function createScopedLocalStorage(
  getOrigin: () => string | null,
  getPlain: () => StorageBackend | null,
  getVault: () => StorageBackend | null,
): Storage {
  function requireReady(): { origin: string; plain: StorageBackend; vault: StorageBackend } {
    const plain = getPlain();
    const vault = getVault();
    const origin = getOrigin();
    if (!plain || !vault || !origin) throw new StorageNotReadyError();
    return { origin, plain, vault };
  }

  function sortedLogicalKeys(): string[] {
    const { origin, plain, vault } = requireReady();
    const prefix = `${originNamespace(origin)}${SEP}`;
    const seen = new Set<string>();
    for (const store of [plain, vault]) {
      for (const full of store.getAllKeys()) {
        if (full.startsWith(prefix)) {
          seen.add(full.slice(prefix.length));
        }
      }
    }
    return Array.from(seen).sort();
  }

  return {
    get length(): number {
      return sortedLogicalKeys().length;
    },
    key(index: number): string | null {
      const keys = sortedLogicalKeys();
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    getItem(logicalKey: string): string | null {
      const { origin, plain, vault } = requireReady();
      const target = isOwnKey(logicalKey) ? vault : plain;
      return target.getString(scopedKey(origin, logicalKey)) ?? null;
    },
    setItem(logicalKey: string, value: string): void {
      const { origin, plain, vault } = requireReady();
      const target = isOwnKey(logicalKey) ? vault : plain;
      target.set(scopedKey(origin, logicalKey), String(value));
    },
    removeItem(logicalKey: string): void {
      const { origin, plain, vault } = requireReady();
      const target = isOwnKey(logicalKey) ? vault : plain;
      target.remove(scopedKey(origin, logicalKey));
    },
    clear(): void {
      const { origin, plain, vault } = requireReady();
      const prefix = `${originNamespace(origin)}${SEP}`;
      for (const store of [plain, vault]) {
        for (const full of store.getAllKeys()) {
          if (full.startsWith(prefix)) store.remove(full);
        }
      }
    },
  };
}

function wrapMMKV(mmkv: MMKV): StorageBackend {
  return {
    getString: (k) => mmkv.getString(k),
    set: (k, v) => mmkv.set(k, v),
    remove: (k) => {
      mmkv.remove(k);
    },
    getAllKeys: () => mmkv.getAllKeys(),
  };
}

/**
 * Runs once inside the Splash Boot Gate before mounting any route or importing stateful UI.
 */
export async function bootstrapMobileStorage(): Promise<BootState> {
  const plain = createMMKV({ id: "eidolon-prefs" });
  plainStore = wrapMMKV(plain);

  // Detect fresh install / iOS uninstall-reinstall where stale Keychain entries survive.
  const existingInstall = plain.getString(INSTALL_ID_KEY);
  const isFreshInstall = !existingInstall;
  if (isFreshInstall) {
    await SecureStore.deleteItemAsync(VAULT_MASTER_KEY_ITEM, KEYCHAIN_OPTIONS).catch(() => {});
    plain.set(INSTALL_ID_KEY, generateHexKey(16));
  }

  let masterKey = await SecureStore.getItemAsync(VAULT_MASTER_KEY_ITEM, KEYCHAIN_OPTIONS);
  let vault: MMKV | null = null;

  if (masterKey) {
    try {
      const candidate = openVault(masterKey);
      if (tryVerifyVault(candidate)) {
        vault = candidate;
      } else {
        candidate.clearAll();
      }
    } catch {
      vault = null;
    }
  }

  if (!vault) {
    // Keychain lost master key (e.g. SideStore Apple ID switch / backup restore) or vault corrupt.
    if (!isFreshInstall) {
      vaultWasReset = true;
    }
    masterKey = generateHexKey(16);
    await SecureStore.setItemAsync(VAULT_MASTER_KEY_ITEM, masterKey, KEYCHAIN_OPTIONS);
    const recreated = openVault(masterKey);
    recreated.clearAll();
    recreated.set(VAULT_SENTINEL_KEY, VAULT_SENTINEL_VAL);
    vault = recreated;
  }

  vaultStore = wrapMMKV(vault);
  activeOrigin = plain.getString(ACTIVE_ORIGIN_KEY) ?? null;

  if (activeOrigin) {
    activeToken = await SecureStore.getItemAsync(tokenItemKey(activeOrigin), KEYCHAIN_OPTIONS);
  } else {
    activeToken = null;
  }

  (globalThis as unknown as { localStorage: Storage }).localStorage = createScopedLocalStorage(
    () => activeOrigin,
    () => plainStore,
    () => vaultStore,
  );

  return getBootState();
}

export function getBootState(): BootState {
  const savedRaw = plainStore?.getString(SAVED_ORIGINS_KEY);
  let savedOrigins: string[] = [];
  if (savedRaw) {
    try {
      const parsed = JSON.parse(savedRaw);
      if (Array.isArray(parsed)) savedOrigins = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      savedOrigins = [];
    }
  }
  return {
    ready: Boolean(plainStore && vaultStore),
    activeOrigin,
    savedOrigins,
    activeToken,
    vaultWasReset,
  };
}

export function getActiveServerOrigin(): string | null {
  return activeOrigin;
}

export function getActiveBearerToken(): string | null {
  return activeToken;
}

export async function setActiveServerOrigin(origin: string): Promise<void> {
  if (!plainStore) throw new StorageNotReadyError();
  activeOrigin = origin;
  plainStore.set(ACTIVE_ORIGIN_KEY, origin);
  const current = getBootState().savedOrigins;
  if (!current.includes(origin)) {
    plainStore.set(SAVED_ORIGINS_KEY, JSON.stringify([origin, ...current].slice(0, 10)));
  }
  activeToken = await SecureStore.getItemAsync(tokenItemKey(origin), KEYCHAIN_OPTIONS);
}

export async function setActiveBearerToken(token: string | null): Promise<void> {
  if (!activeOrigin) throw new StorageNotReadyError();
  activeToken = token;
  if (token) {
    await SecureStore.setItemAsync(tokenItemKey(activeOrigin), token, KEYCHAIN_OPTIONS);
  } else {
    await SecureStore.deleteItemAsync(tokenItemKey(activeOrigin), KEYCHAIN_OPTIONS).catch(() => {});
  }
}

export function acknowledgeVaultResetNotice(): void {
  vaultWasReset = false;
}
