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
// 4. Every logical key is namespaced by `scopePrefix(scope) + "\0" + logicalKey` (either `"local"`
//    for standalone Local mode or `originNamespace(serverOrigin)` for Remote mode); `length` and
//    `key(i)` return sorted, unprefixed keys for the active scope only, keeping `schedule.ts`
//    reverse-index cleanup deterministic and isolated across modes and servers.

import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { createMMKV, type MMKV } from "react-native-mmkv";

import {
  BAILIAN_REGIONS,
  FISH_AUDIO_MODELS,
  IMAGE_FORMATS,
  LLM_PROTOCOLS,
  STT_PROVIDERS,
  type LocalOwnKeys,
  type LocalTtsKey,
} from "@/lib/localOwnKeys";
import { REASONING_EFFORTS } from "@/lib/reasoningEffort";
import {
  EMBEDDING_PROVIDERS,
  JUDGE_BAILIAN_REGIONS,
  JUDGE_OPENAI_PROTOCOLS,
  JUDGE_PROVIDERS,
  RERANK_PROVIDERS,
  type LocalEmbeddingConfig,
  type LocalEnhancementKeys,
  type LocalJudgeConfig,
  type LocalRerankConfig,
} from "@mobile/engine/enhancement/types";
import { findProviderPresetByBaseUrl } from "@mobile/engine/llm/presets";
import type {
  LlmEndpointConfig,
  LlmProtocol,
  LocalLlmSettings,
  ReasoningEffort,
} from "@mobile/engine/llm/types";
import { originNamespace, validateServerOrigin } from "./serverOrigin";

export type AppMode = "local" | "remote";

export const LOCAL_USER_ID = "local";
export const LOCAL_SCOPE_ID = "__eidolon_local__";

const KEYCHAIN_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const INSTALL_ID_KEY = "__eidolon_install_id__";
const APP_MODE_KEY = "__eidolon_app_mode__";
const ACTIVE_ORIGIN_KEY = "__eidolon_active_origin__";
const SAVED_ORIGINS_KEY = "__eidolon_saved_origins__";
const VAULT_MASTER_KEY_ITEM = "eidolon_mmkv_vault_key_v1";
const VAULT_SENTINEL_KEY = "__eidolon_vault_ok__";
const VAULT_SENTINEL_VAL = "1";
const OWN_KEYS_PREFIX = "eidolon.ownKeys.";
const LOCAL_LLM_MOBILE_KEY = `${OWN_KEYS_PREFIX}${LOCAL_USER_ID}.mobile`;
const LOCAL_OWN_KEYS_COMPAT_KEY = `${OWN_KEYS_PREFIX}${LOCAL_USER_ID}`;
export const LOCAL_ENHANCEMENT_KEYS_VAULT_KEY = "eidolon.enhancementKeys.local";
export const LOCAL_ASSET_SOURCE_URL_VAULT_KEY = "eidolon.assetSourceUrl.local";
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
  appMode: AppMode;
  hasLocalLlmKey: boolean;
  activeOrigin: string | null;
  savedOrigins: string[];
  activeToken: string | null;
  vaultWasReset: boolean;
};

let plainStore: StorageBackend | null = null;
let vaultStore: StorageBackend | null = null;
let appMode: AppMode = "local";
let activeOrigin: string | null = null;
let activeToken: string | null = null;
let vaultWasReset = false;

function tokenItemKey(origin: string): string {
  return `eidolon_bearer_${originNamespace(origin)}`;
}

function isOwnKey(logicalKey: string): boolean {
  return logicalKey.startsWith(OWN_KEYS_PREFIX);
}

/** Stable namespace tag for a scope. `"local"` never collides with 16-hex-char `originNamespace`. */
function scopePrefix(scope: string): string {
  return scope === LOCAL_SCOPE_ID ? "local" : originNamespace(scope);
}

function scopedKey(scope: string, logicalKey: string): string {
  return `${scopePrefix(scope)}${SEP}${logicalKey}`;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, known: readonly T[]): value is T {
  return typeof value === "string" && (known as readonly string[]).includes(value);
}

function isValidEndpoint(value: unknown): value is LlmEndpointConfig {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.providerId === "string" &&
    (value.protocol === "openai" ||
      value.protocol === "responses" ||
      value.protocol === "anthropic") &&
    typeof value.baseUrl === "string" &&
    typeof value.apiKey === "string" &&
    typeof value.model === "string"
  );
}

function toUpstreamModel(endpoint: LlmEndpointConfig): Record<string, unknown> {
  const protocol =
    endpoint.protocol === "anthropic"
      ? "anthropic"
      : endpoint.protocol === "responses"
        ? "responses"
        : "chat-completions";
  const out: Record<string, unknown> = {
    protocol,
    base_url: endpoint.baseUrl,
    api_key: endpoint.apiKey,
    model: endpoint.model,
  };
  if (endpoint.reasoningEffort) {
    out.reasoning_effort = endpoint.reasoningEffort;
  }
  if (endpoint.extraBody && isPlainRecord(endpoint.extraBody)) {
    out.extra_body = endpoint.extraBody;
  }
  return out;
}

function toMobileProtocol(protocol: unknown): LlmProtocol {
  if (protocol === "anthropic") return "anthropic";
  if (protocol === "responses") return "responses";
  return "openai";
}

function normalizeExtraBodyRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? { ...value } : undefined;
}

export type SyncableWebOwnKeys = Omit<LocalOwnKeys, "tts"> & {
  tts?: LocalTtsKey & { voice_ids?: Record<string, string> };
};

export type SyncWebOwnKeysOptions = {
  userId?: string;
  mode?: AppMode;
  serverOrigin?: string | null;
};

function sanitizeVoiceOverrides(value: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && v.trim()) {
      clean[k] = v.trim();
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function readJsonRecord(vault: StorageBackend, key: string): Record<string, unknown> | null {
  const raw = vault.getString(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildMobileEndpointFromWebModel(
  raw: unknown,
  prevEndpoint: LlmEndpointConfig | null | undefined,
): LlmEndpointConfig | null {
  if (!isPlainRecord(raw)) return null;
  const apiKey = typeof raw.api_key === "string" ? raw.api_key.trim() : "";
  const baseUrl = typeof raw.base_url === "string" ? raw.base_url.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!apiKey || !baseUrl || !model) return null;

  const preset = findProviderPresetByBaseUrl(baseUrl);
  const normalizedBase = baseUrl.replace(/\/+$/, "").toLowerCase();
  const prevBase = prevEndpoint?.baseUrl?.trim().replace(/\/+$/, "").toLowerCase();
  const providerId =
    preset?.id ?? (prevBase === normalizedBase && prevEndpoint?.providerId ? prevEndpoint.providerId : "custom");

  const endpoint: LlmEndpointConfig = {
    providerId,
    protocol: toMobileProtocol(raw.protocol),
    baseUrl,
    apiKey,
    model,
  };
  if (isOneOf(raw.reasoning_effort, REASONING_EFFORTS)) {
    endpoint.reasoningEffort = raw.reasoning_effort as ReasoningEffort;
  }
  const extraBody = normalizeExtraBodyRecord(raw.extra_body);
  if (extraBody) {
    endpoint.extraBody = extraBody;
  }
  return endpoint;
}

function buildSanitizedCompatOwnKeys(
  prevCompat: Record<string, unknown>,
  ownKeys: SyncableWebOwnKeys,
): { nextCompat: Record<string, unknown>; hasLlm: boolean } {
  const nextCompat: Record<string, unknown> = { ...prevCompat };

  const rawLlm = ownKeys.llm;
  const hasLlm = Boolean(
    isPlainRecord(rawLlm) &&
      typeof rawLlm.api_key === "string" &&
      rawLlm.api_key.trim() &&
      typeof rawLlm.base_url === "string" &&
      rawLlm.base_url.trim() &&
      typeof rawLlm.model === "string" &&
      rawLlm.model.trim() &&
      isOneOf(rawLlm.protocol, LLM_PROTOCOLS),
  );

  if (hasLlm && rawLlm) {
    const cleanLlm: Record<string, unknown> = {
      api_key: rawLlm.api_key.trim(),
      base_url: rawLlm.base_url.trim(),
      model: rawLlm.model.trim(),
      protocol: rawLlm.protocol,
    };
    if (isOneOf(rawLlm.reasoning_effort, REASONING_EFFORTS)) {
      cleanLlm.reasoning_effort = rawLlm.reasoning_effort;
    }
    if (isOneOf(rawLlm.call_reasoning_effort, REASONING_EFFORTS)) {
      cleanLlm.call_reasoning_effort = rawLlm.call_reasoning_effort;
    }
    const extraBody = normalizeExtraBodyRecord(rawLlm.extra_body);
    if (extraBody) {
      cleanLlm.extra_body = extraBody;
    }
    nextCompat.llm = cleanLlm;

    const rawMem = ownKeys.memory_llm;
    if (
      isPlainRecord(rawMem) &&
      typeof rawMem.api_key === "string" &&
      rawMem.api_key.trim() &&
      typeof rawMem.base_url === "string" &&
      rawMem.base_url.trim() &&
      typeof rawMem.model === "string" &&
      rawMem.model.trim() &&
      isOneOf(rawMem.protocol, LLM_PROTOCOLS)
    ) {
      const cleanMem: Record<string, unknown> = {
        api_key: rawMem.api_key.trim(),
        base_url: rawMem.base_url.trim(),
        model: rawMem.model.trim(),
        protocol: rawMem.protocol,
      };
      if (isOneOf(rawMem.reasoning_effort, REASONING_EFFORTS)) {
        cleanMem.reasoning_effort = rawMem.reasoning_effort;
      }
      const memExtra = normalizeExtraBodyRecord(rawMem.extra_body);
      if (memExtra) {
        cleanMem.extra_body = memExtra;
      }
      nextCompat.memory_llm = cleanMem;
    } else {
      delete nextCompat.memory_llm;
    }
  } else {
    delete nextCompat.llm;
    delete nextCompat.memory_llm;
  }

  const rawTts = ownKeys.tts;
  if (isPlainRecord(rawTts) && typeof rawTts.api_key === "string" && rawTts.api_key.trim()) {
    const cleanTts: Record<string, unknown> = { api_key: rawTts.api_key.trim() };
    if (isOneOf(rawTts.model, FISH_AUDIO_MODELS)) {
      cleanTts.model = rawTts.model;
    }
    nextCompat.tts = cleanTts;
  } else {
    delete nextCompat.tts;
  }

  const rawStt = ownKeys.stt;
  if (
    isPlainRecord(rawStt) &&
    typeof rawStt.api_key === "string" &&
    rawStt.api_key.trim() &&
    isOneOf(rawStt.provider, STT_PROVIDERS)
  ) {
    const cleanStt: Record<string, unknown> = {
      api_key: rawStt.api_key.trim(),
      provider: rawStt.provider,
    };
    if (rawStt.provider === "bailian" && isOneOf(rawStt.region, BAILIAN_REGIONS)) {
      cleanStt.region = rawStt.region;
    }
    nextCompat.stt = cleanStt;
  } else {
    delete nextCompat.stt;
  }

  const rawImage = ownKeys.image;
  if (
    isPlainRecord(rawImage) &&
    isOneOf(rawImage.api_format, IMAGE_FORMATS) &&
    typeof rawImage.base_url === "string" &&
    rawImage.base_url.trim() &&
    typeof rawImage.api_key === "string" &&
    rawImage.api_key.trim() &&
    typeof rawImage.model === "string" &&
    rawImage.model.trim()
  ) {
    nextCompat.image = {
      api_format: rawImage.api_format,
      base_url: rawImage.base_url.trim(),
      api_key: rawImage.api_key.trim(),
      model: rawImage.model.trim(),
    };
  } else {
    delete nextCompat.image;
  }

  return { nextCompat, hasLlm };
}

/**
 * Pure vault synchronization helper (exported for unit tests without native MMKV).
 * Strictly scopes synced WebView `LocalOwnKeys` by runtime mode + userId:
 * - `mode === "local"` (with omitted or `"local"` userId): writes both upstream-compatible
 *   `eidolon.ownKeys.local` and native `LocalLlmSettings` (`eidolon.ownKeys.local.mobile`) under
 *   `LOCAL_SCOPE_ID`, preserving unrelated native settings (`assetSourceUrl`, `voiceOverrides`).
 * - `mode === "remote"` (with a valid `serverOrigin` and non-`"local"` `userId`): writes ONLY
 *   `eidolon.ownKeys.<userId>` inside the `originNamespace(serverOrigin)` namespace so native
 *   remote calls (`call.native.ts`) and read-aloud (`readAloud.native.ts`) read the right keys
 *   without ever touching `LOCAL_SCOPE_ID`.
 * - Mismatched `(mode, userId)` pairs are ignored to prevent cross-mode overwriting.
 */
export function syncWebOwnKeysToVault(
  vault: StorageBackend | null,
  ownKeys: SyncableWebOwnKeys,
  opts?: SyncWebOwnKeysOptions,
): void {
  if (!vault) throw new StorageNotReadyError();

  const mode: AppMode = opts?.mode ?? "local";
  const rawUserId = typeof opts?.userId === "string" ? opts.userId.trim() : "";

  if (mode === "remote") {
    const serverOrigin =
      typeof opts?.serverOrigin === "string" ? opts.serverOrigin.trim() : "";
    if (!serverOrigin || !rawUserId || rawUserId === LOCAL_USER_ID) {
      return;
    }
    const remoteCompatPhysicalKey = scopedKey(serverOrigin, `${OWN_KEYS_PREFIX}${rawUserId}`);
    const prevRemote = readJsonRecord(vault, remoteCompatPhysicalKey) ?? {};
    const { nextCompat } = buildSanitizedCompatOwnKeys(prevRemote, ownKeys);
    if (Object.keys(nextCompat).length > 0) {
      vault.set(remoteCompatPhysicalKey, JSON.stringify(nextCompat));
    } else {
      vault.remove(remoteCompatPhysicalKey);
    }
    return;
  }

  // Local mode: reject any non-local userId to prevent remote keys from clobbering LOCAL_SCOPE_ID.
  if (rawUserId && rawUserId !== LOCAL_USER_ID) {
    return;
  }

  const mobilePhysicalKey = scopedKey(LOCAL_SCOPE_ID, LOCAL_LLM_MOBILE_KEY);
  const compatPhysicalKey = scopedKey(LOCAL_SCOPE_ID, LOCAL_OWN_KEYS_COMPAT_KEY);

  // 1. Update upstream-compatible `eidolon.ownKeys.local` (read immediately by `localCall.ts`,
  //    `readAloud.native.ts`, and `localRouter.ts` via `localOwnKeys("local")`).
  const prevCompat = readJsonRecord(vault, compatPhysicalKey) ?? {};
  const { nextCompat, hasLlm } = buildSanitizedCompatOwnKeys(prevCompat, ownKeys);

  if (Object.keys(nextCompat).length > 0) {
    vault.set(compatPhysicalKey, JSON.stringify(nextCompat));
  } else {
    vault.remove(compatPhysicalKey);
  }

  // 2. Update native `LocalLlmSettings` (`eidolon.ownKeys.local.mobile`) while preserving
  //    existing unrelated fields (`assetSourceUrl`, `voiceOverrides`, etc.).
  const prevMobile = readJsonRecord(vault, mobilePhysicalKey) ?? {};
  const nextMobile: Record<string, unknown> = { ...prevMobile };
  const prevChat = isValidEndpoint(prevMobile.chat) ? prevMobile.chat : null;
  const prevBg = isValidEndpoint(prevMobile.background) ? prevMobile.background : null;

  const rawLlm = ownKeys.llm;
  const nextChat = hasLlm ? buildMobileEndpointFromWebModel(rawLlm, prevChat) : null;
  if (nextChat) {
    nextMobile.chat = nextChat;
    const nextBg = buildMobileEndpointFromWebModel(ownKeys.memory_llm, prevBg);
    if (nextBg) {
      nextMobile.background = nextBg;
    } else {
      delete nextMobile.background;
    }
  } else {
    delete nextMobile.chat;
    delete nextMobile.background;
  }

  const rawTts = ownKeys.tts;
  if (isPlainRecord(rawTts) && isPlainRecord(rawTts.voice_ids)) {
    const existingOverrides = sanitizeVoiceOverrides(prevMobile.voiceOverrides) ?? {};
    const mergedOverrides: Record<string, string> = { ...existingOverrides };
    for (const [charId, voiceId] of Object.entries(rawTts.voice_ids)) {
      if (typeof voiceId === "string" && voiceId.trim()) {
        mergedOverrides[charId] = voiceId.trim();
      } else if (voiceId === "" || voiceId === null) {
        delete mergedOverrides[charId];
      }
    }
    if (Object.keys(mergedOverrides).length > 0) {
      nextMobile.voiceOverrides = mergedOverrides;
    } else {
      delete nextMobile.voiceOverrides;
    }
  }

  if (Object.keys(nextMobile).length > 0) {
    vault.set(mobilePhysicalKey, JSON.stringify(nextMobile));
  } else {
    vault.remove(mobilePhysicalKey);
  }
}

export type LocalLlmStore = {
  get(): LocalLlmSettings | null;
  save(settings: LocalLlmSettings): void;
  clear(): void;
  hasKey(): boolean;
};

/**
 * Pure vault-backed Local LLM config store (exported for unit tests without native MMKV).
 * Stores both the full mobile config (`eidolon.ownKeys.local.mobile`) and an upstream-compatible
 * projection (`eidolon.ownKeys.local`) strictly inside the encrypted Vault backend.
 */
export function createLocalLlmStore(getVault: () => StorageBackend | null): LocalLlmStore {
  const mobilePhysicalKey = scopedKey(LOCAL_SCOPE_ID, LOCAL_LLM_MOBILE_KEY);
  const compatPhysicalKey = scopedKey(LOCAL_SCOPE_ID, LOCAL_OWN_KEYS_COMPAT_KEY);

  function readRawMobileRecord(vault: StorageBackend): Record<string, unknown> | null {
    const raw = vault.getString(mobilePhysicalKey);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }

  function extractCleanVoiceOverrides(value: unknown): Record<string, string> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string") clean[k] = v;
    }
    return Object.keys(clean).length > 0 ? clean : undefined;
  }

  function get(): LocalLlmSettings | null {
    const vault = getVault();
    if (!vault) return null;
    const rec = readRawMobileRecord(vault);
    if (!rec || !isValidEndpoint(rec.chat)) return null;

    const result: LocalLlmSettings = { chat: rec.chat };
    if (rec.background && isValidEndpoint(rec.background)) {
      result.background = rec.background;
    } else if (rec.background === null) {
      result.background = null;
    }
    if (typeof rec.assetSourceUrl === "string" || rec.assetSourceUrl === null) {
      result.assetSourceUrl = rec.assetSourceUrl;
    }
    if (
      typeof rec.voiceOverrides === "object" &&
      rec.voiceOverrides !== null &&
      !Array.isArray(rec.voiceOverrides)
    ) {
      const cleanOverrides: Record<string, string> = {};
      for (const [k, v] of Object.entries(rec.voiceOverrides as Record<string, unknown>)) {
        if (typeof v === "string") cleanOverrides[k] = v;
      }
      result.voiceOverrides = cleanOverrides;
    }
    return result;
  }

  function save(settings: LocalLlmSettings): void {
    const vault = getVault();
    if (!vault) throw new StorageNotReadyError();

    // Preserve standalone `assetSourceUrl` / `voiceOverrides` kept across LLM key clears
    // whenever the caller omits those optional fields.
    const prevMobile = readRawMobileRecord(vault);
    const toStore: LocalLlmSettings = { ...settings };
    if (
      toStore.assetSourceUrl === undefined &&
      prevMobile &&
      typeof prevMobile.assetSourceUrl === "string"
    ) {
      toStore.assetSourceUrl = prevMobile.assetSourceUrl;
    }
    if (toStore.voiceOverrides === undefined && prevMobile) {
      const keptOverrides = extractCleanVoiceOverrides(prevMobile.voiceOverrides);
      if (keptOverrides) {
        toStore.voiceOverrides = keptOverrides;
      }
    }
    vault.set(mobilePhysicalKey, JSON.stringify(toStore));

    // Sync upstream-compatible `eidolon.ownKeys.local` entry in the same encrypted Vault,
    // preserving sibling keys (`tts`, `stt`, `image`) as well as `call_reasoning_effort` and
    // `extra_body` on `llm` (and `extra_body` on `memory_llm`).
    let existingCompat: Record<string, unknown> = {};
    const prevRaw = vault.getString(compatPhysicalKey);
    if (prevRaw) {
      try {
        const parsed = JSON.parse(prevRaw) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          existingCompat = { ...(parsed as Record<string, unknown>) };
        }
      } catch {
        existingCompat = {};
      }
    }

    const prevLlm =
      typeof existingCompat.llm === "object" &&
      existingCompat.llm !== null &&
      !Array.isArray(existingCompat.llm)
        ? (existingCompat.llm as Record<string, unknown>)
        : null;
    const nextLlm = toUpstreamModel(toStore.chat);
    if (prevLlm) {
      if (prevLlm.call_reasoning_effort !== undefined) {
        nextLlm.call_reasoning_effort = prevLlm.call_reasoning_effort;
      }
      if (nextLlm.extra_body === undefined && prevLlm.extra_body !== undefined) {
        nextLlm.extra_body = prevLlm.extra_body;
      }
    }
    existingCompat.llm = nextLlm;

    if (
      toStore.background &&
      toStore.background.apiKey.trim() &&
      toStore.background.baseUrl.trim() &&
      toStore.background.model.trim()
    ) {
      const prevMemoryLlm =
        typeof existingCompat.memory_llm === "object" &&
        existingCompat.memory_llm !== null &&
        !Array.isArray(existingCompat.memory_llm)
          ? (existingCompat.memory_llm as Record<string, unknown>)
          : null;
      const nextMemoryLlm = toUpstreamModel(toStore.background);
      if (nextMemoryLlm.extra_body === undefined && prevMemoryLlm?.extra_body !== undefined) {
        nextMemoryLlm.extra_body = prevMemoryLlm.extra_body;
      }
      existingCompat.memory_llm = nextMemoryLlm;
    } else {
      delete existingCompat.memory_llm;
    }
    vault.set(compatPhysicalKey, JSON.stringify(existingCompat));
  }

  function clear(): void {
    const vault = getVault();
    if (!vault) throw new StorageNotReadyError();

    // Only clear `chat` and `background`; keep standalone `voiceOverrides` / `assetSourceUrl`
    // intact if configured so clearing LLM credentials never evaporates unrelated settings.
    const prevMobile = readRawMobileRecord(vault);
    const preserved: Record<string, unknown> = {};
    if (prevMobile) {
      if (typeof prevMobile.assetSourceUrl === "string" && prevMobile.assetSourceUrl.trim()) {
        preserved.assetSourceUrl = prevMobile.assetSourceUrl;
      }
      const keptOverrides = extractCleanVoiceOverrides(prevMobile.voiceOverrides);
      if (keptOverrides) {
        preserved.voiceOverrides = keptOverrides;
      }
    }
    if (Object.keys(preserved).length > 0) {
      vault.set(mobilePhysicalKey, JSON.stringify(preserved));
    } else {
      vault.remove(mobilePhysicalKey);
    }

    const prevRaw = vault.getString(compatPhysicalKey);
    if (prevRaw) {
      try {
        const parsed = JSON.parse(prevRaw) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const next = { ...(parsed as Record<string, unknown>) };
          delete next.llm;
          delete next.memory_llm;
          if (Object.keys(next).length > 0) {
            vault.set(compatPhysicalKey, JSON.stringify(next));
          } else {
            vault.remove(compatPhysicalKey);
          }
          return;
        }
      } catch {
        // Fall through to full remove.
      }
      vault.remove(compatPhysicalKey);
    }
  }

  function hasKey(): boolean {
    const settings = get();
    return Boolean(
      settings &&
        settings.chat.apiKey.trim().length > 0 &&
        settings.chat.baseUrl.trim().length > 0 &&
        settings.chat.model.trim().length > 0,
    );
  }

  return { get, save, clear, hasKey };
}

const moduleLocalLlmStore = createLocalLlmStore(() => vaultStore);

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeJudgeConfig(raw: unknown): LocalJudgeConfig | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (!isOneOf(raw.provider, JUDGE_PROVIDERS)) return undefined;
  const apiKey = trimNonEmpty(raw.apiKey);
  if (!apiKey) return undefined;

  const out: LocalJudgeConfig = {
    provider: raw.provider,
    apiKey,
  };
  const baseUrl = trimNonEmpty(raw.baseUrl);
  if (baseUrl) out.baseUrl = baseUrl;
  const model = trimNonEmpty(raw.model);
  if (model) out.model = model;
  const accountId = trimNonEmpty(raw.accountId);
  if (accountId) out.accountId = accountId;
  const workspaceId = trimNonEmpty(raw.workspaceId);
  if (workspaceId) out.workspaceId = workspaceId;
  if (isOneOf(raw.region, JUDGE_BAILIAN_REGIONS)) out.region = raw.region;
  if (isOneOf(raw.protocol, JUDGE_OPENAI_PROTOCOLS)) out.protocol = raw.protocol;
  return out;
}

function sanitizeEmbeddingConfig(raw: unknown): LocalEmbeddingConfig | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (!isOneOf(raw.provider, EMBEDDING_PROVIDERS)) return undefined;
  const apiKey = trimNonEmpty(raw.apiKey);
  const model = trimNonEmpty(raw.model);
  if (!apiKey || !model) return undefined;

  const out: LocalEmbeddingConfig = {
    provider: raw.provider,
    apiKey,
    model,
  };
  const baseUrl = trimNonEmpty(raw.baseUrl);
  if (baseUrl) out.baseUrl = baseUrl;
  if (
    typeof raw.dimensions === "number" &&
    Number.isInteger(raw.dimensions) &&
    raw.dimensions > 0
  ) {
    out.dimensions = raw.dimensions;
  }
  return out;
}

function sanitizeRerankConfig(raw: unknown): LocalRerankConfig | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (!isOneOf(raw.provider, RERANK_PROVIDERS)) return undefined;
  const model = trimNonEmpty(raw.model);
  if (!model) return undefined;

  const reuseEmbeddingKey = raw.reuseEmbeddingKey === true;
  const apiKey = trimNonEmpty(raw.apiKey);
  if (!reuseEmbeddingKey && !apiKey) return undefined;

  const out: LocalRerankConfig = {
    provider: raw.provider,
    model,
  };
  if (apiKey) out.apiKey = apiKey;
  if (typeof raw.reuseEmbeddingKey === "boolean") {
    out.reuseEmbeddingKey = raw.reuseEmbeddingKey;
  }
  const baseUrl = trimNonEmpty(raw.baseUrl);
  if (baseUrl) out.baseUrl = baseUrl;
  return out;
}

function sanitizeEnhancementKeys(raw: unknown): LocalEnhancementKeys {
  if (!isPlainRecord(raw)) return {};
  const out: LocalEnhancementKeys = {};
  const judge = sanitizeJudgeConfig(raw.judge);
  if (judge) out.judge = judge;
  const embedding = sanitizeEmbeddingConfig(raw.embedding);
  if (embedding) out.embedding = embedding;
  const rerank = sanitizeRerankConfig(raw.rerank);
  if (rerank) out.rerank = rerank;
  return out;
}

export type LocalEnhancementKeysStore = {
  get(): LocalEnhancementKeys;
  set(keys: LocalEnhancementKeys): void;
  clear(): void;
};

/**
 * Pure vault-backed store for local enhancement credentials (`judge` / `embedding` / `rerank`).
 * Uses a dedicated Vault key (`eidolon.enhancementKeys.local`) isolated from `eidolon.ownKeys.*`
 * and scoped `localStorage` clears so neither side can accidentally overwrite the other.
 */
export function createLocalEnhancementKeysStore(
  getVault: () => StorageBackend | null,
): LocalEnhancementKeysStore {
  function get(): LocalEnhancementKeys {
    const vault = getVault();
    if (!vault) return {};
    const parsed = readJsonRecord(vault, LOCAL_ENHANCEMENT_KEYS_VAULT_KEY);
    return parsed ? sanitizeEnhancementKeys(parsed) : {};
  }

  function set(keys: LocalEnhancementKeys): void {
    const vault = getVault();
    if (!vault) throw new StorageNotReadyError();
    const clean = sanitizeEnhancementKeys(keys);
    if (Object.keys(clean).length === 0) {
      vault.remove(LOCAL_ENHANCEMENT_KEYS_VAULT_KEY);
      return;
    }
    vault.set(LOCAL_ENHANCEMENT_KEYS_VAULT_KEY, JSON.stringify(clean));
  }

  function clear(): void {
    const vault = getVault();
    if (!vault) throw new StorageNotReadyError();
    vault.remove(LOCAL_ENHANCEMENT_KEYS_VAULT_KEY);
  }

  return { get, set, clear };
}

const moduleLocalEnhancementKeysStore = createLocalEnhancementKeysStore(() => vaultStore);

export type AssetSourceUrlCheckResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

/**
 * Validates and normalizes an optional external static asset source URL using `validateServerOrigin`
 * (allowing HTTPS plus loopback / LAN / Tailscale / `host.docker.internal` / `.local` HTTP), while
 * preserving any path prefix such as `http://localhost:9000/eidolon-stand`.
 */
export function validateLocalAssetSourceUrl(input: string): AssetSourceUrlCheckResult {
  const trimmed = input.trim();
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

export type LocalAssetSourceUrlStore = {
  get(): string | null;
  set(url: string | null): void;
  clear(): void;
};

/**
 * Pure vault-backed store for the optional external static asset source URL
 * (`eidolon.assetSourceUrl.local`), isolated from `eidolon.ownKeys.*` and scoped `localStorage`.
 */
export function createLocalAssetSourceUrlStore(
  getVault: () => StorageBackend | null,
): LocalAssetSourceUrlStore {
  function get(): string | null {
    const vault = getVault();
    if (!vault) return null;
    const raw = vault.getString(LOCAL_ASSET_SOURCE_URL_VAULT_KEY);
    if (!raw) return null;
    const checked = validateLocalAssetSourceUrl(raw);
    return checked.ok ? checked.url : null;
  }

  function set(url: string | null): void {
    const vault = getVault();
    if (!vault) throw new StorageNotReadyError();
    if (url === null || !url.trim()) {
      vault.remove(LOCAL_ASSET_SOURCE_URL_VAULT_KEY);
      return;
    }
    const checked = validateLocalAssetSourceUrl(url);
    if (!checked.ok) {
      throw new Error(checked.reason);
    }
    vault.set(LOCAL_ASSET_SOURCE_URL_VAULT_KEY, checked.url);
  }

  function clear(): void {
    const vault = getVault();
    if (!vault) throw new StorageNotReadyError();
    vault.remove(LOCAL_ASSET_SOURCE_URL_VAULT_KEY);
  }

  return { get, set, clear };
}

const moduleLocalAssetSourceUrlStore = createLocalAssetSourceUrlStore(() => vaultStore);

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
    const prefix = `${scopePrefix(origin)}${SEP}`;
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
      const prefix = `${scopePrefix(origin)}${SEP}`;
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

  // Determine runtime mode: explicit preference > v0.1 remote upgrade > fresh local standalone.
  const savedMode = plain.getString(APP_MODE_KEY);
  if (savedMode === "local" || savedMode === "remote") {
    appMode = savedMode;
  } else if (activeOrigin) {
    appMode = "remote";
    plain.set(APP_MODE_KEY, "remote");
  } else {
    appMode = "local";
    plain.set(APP_MODE_KEY, "local");
  }

  if (activeOrigin) {
    activeToken = await SecureStore.getItemAsync(tokenItemKey(activeOrigin), KEYCHAIN_OPTIONS);
  } else {
    activeToken = null;
  }

  (globalThis as unknown as { localStorage: Storage }).localStorage = createScopedLocalStorage(
    () => (appMode === "local" ? LOCAL_SCOPE_ID : activeOrigin),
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
    appMode,
    hasLocalLlmKey: moduleLocalLlmStore.hasKey(),
    activeOrigin,
    savedOrigins,
    activeToken,
    vaultWasReset,
  };
}

export function getAppMode(): AppMode {
  return appMode;
}

export function setAppMode(mode: AppMode): void {
  if (!plainStore) throw new StorageNotReadyError();
  appMode = mode;
  plainStore.set(APP_MODE_KEY, mode);
}

export function getLocalLlmSettings(): LocalLlmSettings | null {
  return moduleLocalLlmStore.get();
}

export function saveLocalLlmSettings(settings: LocalLlmSettings): void {
  moduleLocalLlmStore.save(settings);
}

export function clearLocalLlmSettings(): void {
  moduleLocalLlmStore.clear();
}

export function getLocalEnhancementKeys(): LocalEnhancementKeys {
  return moduleLocalEnhancementKeysStore.get();
}

export function setLocalEnhancementKeys(keys: LocalEnhancementKeys): void {
  moduleLocalEnhancementKeysStore.set(keys);
}

export function clearLocalEnhancementKeys(): void {
  moduleLocalEnhancementKeysStore.clear();
}

export function getLocalAssetSourceUrl(): string | null {
  return moduleLocalAssetSourceUrlStore.get();
}

export async function setLocalAssetSourceUrl(url: string | null): Promise<void> {
  moduleLocalAssetSourceUrlStore.set(url);
}

/**
 * Synchronizes WebView-stored `LocalOwnKeys` (`llm`, `tts`, `stt`, `memory_llm`, `image`) into
 * the native encrypted Vault scoped strictly by runtime mode & userId so local and remote
 * credentials stay completely isolated while native voice calls (`localCall.ts` / `call.native.ts`),
 * read-aloud (`readAloud.native.ts`), and local turns immediately pick up the latest keys.
 */
export async function syncWebOwnKeysToNativeStorage(
  ownKeys: SyncableWebOwnKeys,
  opts?: SyncWebOwnKeysOptions,
): Promise<void> {
  syncWebOwnKeysToVault(vaultStore, ownKeys, {
    userId: opts?.userId,
    mode: opts?.mode ?? appMode,
    serverOrigin: opts?.serverOrigin !== undefined ? opts.serverOrigin : activeOrigin,
  });
}

export function hasLocalLlmKey(): boolean {
  return moduleLocalLlmStore.hasKey();
}

export function getActiveServerOrigin(): string | null {
  return activeOrigin;
}

export function getActiveBearerToken(): string | null {
  return activeToken;
}

let tokenRevision = 0;

export async function setActiveServerOrigin(origin: string): Promise<void> {
  if (!plainStore) throw new StorageNotReadyError();
  const revision = ++tokenRevision;
  activeToken = null;
  activeOrigin = origin;
  plainStore.set(ACTIVE_ORIGIN_KEY, origin);
  const current = getBootState().savedOrigins;
  if (!current.includes(origin)) {
    plainStore.set(SAVED_ORIGINS_KEY, JSON.stringify([origin, ...current].slice(0, 10)));
  }
  const token = await SecureStore.getItemAsync(tokenItemKey(origin), KEYCHAIN_OPTIONS);
  if (revision === tokenRevision && activeOrigin === origin) activeToken = token;
}

export async function setActiveBearerToken(token: string | null): Promise<void> {
  if (!activeOrigin) throw new StorageNotReadyError();
  tokenRevision += 1;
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
