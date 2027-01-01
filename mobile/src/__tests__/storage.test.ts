import { beforeEach, describe, expect, it, vi } from "vitest";

type MockMmkvInstance = {
  getString(key: string): string | undefined;
  set(key: string, value: string): void;
  remove(key: string): boolean;
  getAllKeys(): string[];
  clearAll(): void;
};

const mockState = vi.hoisted(() => {
  const mmkvStores = new Map<string, Map<string, string>>();
  const keychain = new Map<string, string>();
  const getOrCreateStore = (id: string): MockMmkvInstance => {
    let map = mmkvStores.get(id);
    if (!map) {
      map = new Map<string, string>();
      mmkvStores.set(id, map);
    }
    return {
      getString: (key: string) => map!.get(key),
      set: (key: string, value: string) => {
        map!.set(key, value);
      },
      remove: (key: string) => map!.delete(key),
      getAllKeys: () => Array.from(map!.keys()),
      clearAll: () => {
        map!.clear();
      },
    };
  };
  return { mmkvStores, keychain, getOrCreateStore };
});

vi.mock("expo-crypto", () => ({
  getRandomBytes: (size: number) => new Uint8Array(size).fill(0xab),
}));
vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: vi.fn(async (key: string) => mockState.keychain.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    mockState.keychain.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    mockState.keychain.delete(key);
  }),
}));
vi.mock("react-native-mmkv", () => ({
  createMMKV: vi.fn((opts: { id: string; encryptionKey?: string }) =>
    mockState.getOrCreateStore(opts.id),
  ),
}));

import { localOwnKeys } from "@/lib/localOwnKeys";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import {
  bootstrapMobileStorage,
  clearLocalEnhancementKeys,
  clearLocalLlmSettings,
  createLocalAssetSourceUrlStore,
  createLocalEnhancementKeysStore,
  createLocalLlmStore,
  createScopedLocalStorage,
  getAppMode,
  getBootState,
  getLocalAssetSourceUrl,
  getLocalEnhancementKeys,
  getLocalLlmSettings,
  hasLocalLlmKey,
  LOCAL_ASSET_SOURCE_URL_VAULT_KEY,
  LOCAL_ENHANCEMENT_KEYS_VAULT_KEY,
  LOCAL_SCOPE_ID,
  LOCAL_USER_ID,
  saveLocalLlmSettings,
  setActiveServerOrigin,
  setAppMode,
  setLocalAssetSourceUrl,
  setLocalEnhancementKeys,
  StorageNotReadyError,
  syncWebOwnKeysToNativeStorage,
  syncWebOwnKeysToVault,
  validateLocalAssetSourceUrl,
  type StorageBackend,
} from "@mobile/runtime/storage";

function createMemoryBackend(): StorageBackend & { dump(): Record<string, string> } {
  const data = new Map<string, string>();
  return {
    getString: (key) => data.get(key),
    set: (key, value) => {
      data.set(key, value);
    },
    remove: (key) => {
      data.delete(key);
    },
    getAllKeys: () => Array.from(data.keys()),
    dump: () => Object.fromEntries(data.entries()),
  };
}

describe("createScopedLocalStorage", () => {
  it("throws StorageNotReadyError before Boot Gate initializes origin and backends", () => {
    const plain = createMemoryBackend();
    const vault = createMemoryBackend();

    const noOrigin = createScopedLocalStorage(() => null, () => plain, () => vault);
    expect(() => noOrigin.getItem("k")).toThrow(StorageNotReadyError);
    expect(() => noOrigin.setItem("k", "v")).toThrow(StorageNotReadyError);
    expect(() => noOrigin.removeItem("k")).toThrow(StorageNotReadyError);
    expect(() => noOrigin.clear()).toThrow(StorageNotReadyError);
    expect(() => noOrigin.length).toThrow(StorageNotReadyError);
    expect(() => noOrigin.key(0)).toThrow(StorageNotReadyError);

    const noPlain = createScopedLocalStorage(() => "https://a.example.com", () => null, () => vault);
    expect(() => noPlain.getItem("k")).toThrow(StorageNotReadyError);

    const noVault = createScopedLocalStorage(() => "https://a.example.com", () => plain, () => null);
    expect(() => noVault.setItem("eidolon.ownKeys.u1", "{}")).toThrow(StorageNotReadyError);
  });

  it("isolates keys cleanly across server origins", () => {
    const plain = createMemoryBackend();
    const vault = createMemoryBackend();
    let origin = "https://server-a.example.com";

    const storage = createScopedLocalStorage(() => origin, () => plain, () => vault);

    storage.setItem("eidolon.callPreferences", '{"quality":"high"}');
    storage.setItem("eidolon.ownKeys.u1", '{"tts":{"api_key":"secret-a"}}');
    expect(storage.length).toBe(2);

    // Switch to server B: server A's keys must be invisible.
    origin = "https://server-b.example.com";
    expect(storage.length).toBe(0);
    expect(storage.getItem("eidolon.callPreferences")).toBeNull();
    expect(storage.getItem("eidolon.ownKeys.u1")).toBeNull();

    storage.setItem("eidolon.callPreferences", '{"quality":"low"}');
    storage.setItem("eidolon.ownKeys.u1", '{"tts":{"api_key":"secret-b"}}');
    expect(storage.length).toBe(2);

    // Clearing server B must leave server A intact.
    storage.clear();
    expect(storage.length).toBe(0);

    origin = "https://server-a.example.com";
    expect(storage.length).toBe(2);
    expect(storage.getItem("eidolon.callPreferences")).toBe('{"quality":"high"}');
    expect(storage.getItem("eidolon.ownKeys.u1")).toBe('{"tts":{"api_key":"secret-a"}}');
  });

  it("isolates LOCAL_SCOPE_ID cleanly from any Remote server origin", () => {
    const plain = createMemoryBackend();
    const vault = createMemoryBackend();
    let scope = LOCAL_SCOPE_ID;

    const storage = createScopedLocalStorage(() => scope, () => plain, () => vault);

    storage.setItem("eidolon.appearance.local", '{"scspAvatars":true}');
    storage.setItem("eidolon.ownKeys.local", '{"llm":{"api_key":"sk-local"}}');
    expect(storage.length).toBe(2);
    expect(plain.getAllKeys()[0]).toBe("local\x00eidolon.appearance.local");
    expect(vault.getAllKeys()[0]).toBe("local\x00eidolon.ownKeys.local");

    scope = "https://eidolon.example.com";
    expect(storage.length).toBe(0);
    expect(storage.getItem("eidolon.appearance.local")).toBeNull();
    expect(storage.getItem("eidolon.ownKeys.local")).toBeNull();

    storage.setItem("eidolon.appearance.local", '{"scspAvatars":false}');
    storage.setItem("eidolon.ownKeys.local", '{"llm":{"api_key":"sk-remote"}}');
    expect(storage.length).toBe(2);

    // Clearing remote scope leaves local scope untouched.
    storage.clear();
    expect(storage.length).toBe(0);

    scope = LOCAL_SCOPE_ID;
    expect(storage.length).toBe(2);
    expect(storage.getItem("eidolon.appearance.local")).toBe('{"scspAvatars":true}');
    expect(storage.getItem("eidolon.ownKeys.local")).toBe('{"llm":{"api_key":"sk-local"}}');
  });

  it("routes eidolon.ownKeys.* strictly to the encrypted vault backend and everything else to plain", () => {
    const plain = createMemoryBackend();
    const vault = createMemoryBackend();
    const storage = createScopedLocalStorage(
      () => "https://server-a.example.com",
      () => plain,
      () => vault,
    );

    storage.setItem("eidolon.ownKeys.u1", '{"llm":{"api_key":"sk-secret"}}');
    storage.setItem("eidolon.appearance.u1", '{"scspAvatars":true}');

    expect(plain.getAllKeys()).toHaveLength(1);
    expect(vault.getAllKeys()).toHaveLength(1);
    expect(plain.getAllKeys()[0]).toContain("eidolon.appearance.u1");
    expect(vault.getAllKeys()[0]).toContain("eidolon.ownKeys.u1");

    expect(storage.getItem("eidolon.ownKeys.u1")).toBe('{"llm":{"api_key":"sk-secret"}}');
    expect(storage.getItem("eidolon.appearance.u1")).toBe('{"scspAvatars":true}');

    storage.removeItem("eidolon.ownKeys.u1");
    expect(vault.getAllKeys()).toHaveLength(0);
    expect(plain.getAllKeys()).toHaveLength(1);
  });

  it("preserves deterministic reverse length/key(i) pruning as used by schedule.ts", () => {
    const plain = createMemoryBackend();
    const vault = createMemoryBackend();
    let origin = "https://server-a.example.com";
    const storage = createScopedLocalStorage(() => origin, () => plain, () => vault);

    // Seed another server first to confirm cross-server keys are untouched.
    origin = "https://server-b.example.com";
    storage.setItem("eidolon.scheduleDrafts.u1.2026-03-02", '[{"job_id":"b-old","day":0,"slot":0}]');

    // Switch back to server A and populate mixed plain + vault keys.
    origin = "https://server-a.example.com";
    storage.setItem("eidolon.scheduleDrafts.u1.2026-03-02", '[{"job_id":"old-1","day":0,"slot":0}]');
    storage.setItem("eidolon.scheduleDrafts.u1.2026-03-09", '[{"job_id":"old-2","day":1,"slot":1}]');
    storage.setItem("eidolon.scheduleDrafts.u1.2026-03-16", '[{"job_id":"keep-1","day":2,"slot":2}]');
    storage.setItem("eidolon.scheduleDrafts.u1.2026-03-23", '[{"job_id":"keep-2","day":3,"slot":0}]');
    storage.setItem("eidolon.scheduleDrafts.u2.2026-03-02", '[{"job_id":"u2-keep","day":0,"slot":0}]');
    storage.setItem("eidolon.ownKeys.u1", '{"tts":{"api_key":"secret"}}');

    const prefix = "eidolon.scheduleDrafts.u1.";
    const wanted = new Set([
      "eidolon.scheduleDrafts.u1.2026-03-16",
      "eidolon.scheduleDrafts.u1.2026-03-23",
    ]);

    // Exact loop pattern from `frontend/src/lib/schedule.ts` `readDrafts`.
    for (let i = storage.length - 1; i >= 0; i--) {
      const k = storage.key(i);
      if (k?.startsWith(prefix) && !wanted.has(k)) {
        storage.removeItem(k);
      }
    }

    expect(storage.getItem("eidolon.scheduleDrafts.u1.2026-03-02")).toBeNull();
    expect(storage.getItem("eidolon.scheduleDrafts.u1.2026-03-09")).toBeNull();
    expect(storage.getItem("eidolon.scheduleDrafts.u1.2026-03-16")).not.toBeNull();
    expect(storage.getItem("eidolon.scheduleDrafts.u1.2026-03-23")).not.toBeNull();
    expect(storage.getItem("eidolon.scheduleDrafts.u2.2026-03-02")).not.toBeNull();
    expect(storage.getItem("eidolon.ownKeys.u1")).toBe('{"tts":{"api_key":"secret"}}');
    expect(storage.key(-1)).toBeNull();
    expect(storage.key(storage.length)).toBeNull();

    // Server B's draft must still be untouched.
    origin = "https://server-b.example.com";
    expect(storage.getItem("eidolon.scheduleDrafts.u1.2026-03-02")).not.toBeNull();
  });
});

describe("createLocalLlmStore (Vault isolation & upstream sync)", () => {
  it("stores LocalLlmSettings strictly inside the Vault and syncs upstream eidolon.ownKeys.local", () => {
    const plain = createMemoryBackend();
    const vault = createMemoryBackend();
    const localStorageShim = createScopedLocalStorage(
      () => LOCAL_SCOPE_ID,
      () => plain,
      () => vault,
    );
    const llmStore = createLocalLlmStore(() => vault);

    expect(llmStore.get()).toBeNull();
    expect(llmStore.hasKey()).toBe(false);

    // Pre-seed a sibling TTS key inside upstream ownKeys to ensure it is preserved.
    localStorageShim.setItem(`eidolon.ownKeys.${LOCAL_USER_ID}`, JSON.stringify({
      tts: { api_key: "fish-key-123" },
    }));

    const sample: LocalLlmSettings = {
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-deepseek-secret",
        model: "deepseek-chat",
        reasoningEffort: "medium",
      },
      background: {
        providerId: "anthropic",
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant-bg",
        model: "claude-haiku-4-5",
      },
      assetSourceUrl: "https://assets.example.com",
    };

    llmStore.save(sample);

    // Nothing ever hits plain MMKV.
    expect(plain.getAllKeys()).toHaveLength(0);
    expect(llmStore.hasKey()).toBe(true);
    expect(llmStore.get()).toEqual(sample);

    // Upstream compatible key exists in Vault via scoped localStorage.
    const compatRaw = localStorageShim.getItem(`eidolon.ownKeys.${LOCAL_USER_ID}`);
    expect(compatRaw).not.toBeNull();
    const compat = JSON.parse(compatRaw!);
    expect(compat).toEqual({
      tts: { api_key: "fish-key-123" },
      llm: {
        protocol: "chat-completions",
        base_url: "https://api.deepseek.com/v1",
        api_key: "sk-deepseek-secret",
        model: "deepseek-chat",
        reasoning_effort: "medium",
      },
      memory_llm: {
        protocol: "anthropic",
        base_url: "https://api.anthropic.com",
        api_key: "sk-ant-bg",
        model: "claude-haiku-4-5",
      },
    });

    // Clearing removes mobile key and llm/memory_llm while keeping sibling tts key intact.
    llmStore.clear();
    expect(llmStore.get()).toBeNull();
    expect(llmStore.hasKey()).toBe(false);
    const afterClear = JSON.parse(localStorageShim.getItem(`eidolon.ownKeys.${LOCAL_USER_ID}`)!);
    expect(afterClear).toEqual({ tts: { api_key: "fish-key-123" } });
  });

  it("throws StorageNotReadyError when saving or clearing before Vault is ready", () => {
    const unready = createLocalLlmStore(() => null);
    expect(unready.get()).toBeNull();
    expect(unready.hasKey()).toBe(false);
    expect(() =>
      unready.save({
        chat: {
          providerId: "openai",
          protocol: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test",
          model: "gpt-4o",
        },
      }),
    ).toThrow(StorageNotReadyError);
    expect(() => unready.clear()).toThrow(StorageNotReadyError);
  });
});

describe("bootstrapMobileStorage & dual-mode lifecycle", () => {
  beforeEach(() => {
    mockState.mmkvStores.clear();
    mockState.keychain.clear();
  });

  it("defaults fresh installs to local mode and persists LocalLlmSettings in encrypted vault only", async () => {
    const state = await bootstrapMobileStorage();
    expect(state.ready).toBe(true);
    expect(state.appMode).toBe("local");
    expect(state.hasLocalLlmKey).toBe(false);
    expect(getAppMode()).toBe("local");
    expect(hasLocalLlmKey()).toBe(false);

    // Local mode localStorage works without any activeOrigin configured.
    globalThis.localStorage.setItem("eidolon.pref", "local-val");
    expect(globalThis.localStorage.getItem("eidolon.pref")).toBe("local-val");

    saveLocalLlmSettings({
      chat: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-live-secret",
        model: "gpt-4.1",
      },
    });
    expect(hasLocalLlmKey()).toBe(true);
    expect(getBootState().hasLocalLlmKey).toBe(true);
    expect(getLocalLlmSettings()?.chat.apiKey).toBe("sk-live-secret");

    // Plain MMKV store must never contain the API key.
    const plainValues = Array.from(mockState.mmkvStores.get("eidolon-prefs")?.values() ?? []);
    expect(plainValues.some((v) => v.includes("sk-live-secret"))).toBe(false);

    clearLocalLlmSettings();
    expect(hasLocalLlmKey()).toBe(false);
  });

  it("auto-migrates v0.1 users with an existing activeOrigin to remote mode and supports mode switching", async () => {
    // Simulate a v0.1 install: install_id + active_origin present, no app_mode stored yet.
    const prefs = mockState.getOrCreateStore("eidolon-prefs");
    prefs.set("__eidolon_install_id__", "legacy-install-1");
    prefs.set("__eidolon_active_origin__", "https://selfhosted.example.com");

    const state = await bootstrapMobileStorage();
    expect(state.appMode).toBe("remote");
    expect(state.activeOrigin).toBe("https://selfhosted.example.com");
    expect(prefs.getString("__eidolon_app_mode__")).toBe("remote");

    globalThis.localStorage.setItem("eidolon.flag", "from-remote");
    expect(globalThis.localStorage.getItem("eidolon.flag")).toBe("from-remote");

    // Switching to local mode isolates localStorage immediately and persists the preference.
    setAppMode("local");
    expect(getAppMode()).toBe("local");
    expect(prefs.getString("__eidolon_app_mode__")).toBe("local");
    expect(globalThis.localStorage.getItem("eidolon.flag")).toBeNull();

    globalThis.localStorage.setItem("eidolon.flag", "from-local");
    setAppMode("remote");
    expect(globalThis.localStorage.getItem("eidolon.flag")).toBe("from-remote");
  });

  it("losslessly syncs WebView LocalOwnKeys (llm, tts, stt) to encrypted Vault and clears removed keys without losing unrelated native settings", async () => {
    await bootstrapMobileStorage();

    // Pre-seed native-only settings that WebView does not own.
    saveLocalLlmSettings({
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-old-chat",
        model: "deepseek-chat",
      },
      assetSourceUrl: "https://cdn.example.com/assets",
      voiceOverrides: { mano: "voice-mano-orig" },
    });

    // 1. Sync full WebView ownKeys: responses LLM + Fish Audio TTS (+ voice_ids) + Bailian STT with region.
    await syncWebOwnKeysToNativeStorage({
      llm: {
        protocol: "responses",
        base_url: "https://api.openai.com/v1",
        api_key: "sk-openai-web",
        model: "gpt-5-mini",
        reasoning_effort: "medium",
        call_reasoning_effort: "low",
        extra_body: { service_tier: "flex" },
      },
      tts: {
        api_key: "fish-web-key-999",
        model: "s3-pro",
        voice_ids: { hiori: "voice-hiori-web" },
      },
      stt: {
        api_key: "sk-bailian-key-888",
        provider: "bailian",
        region: "singapore",
      },
    });

    // Native `getLocalLlmSettings()` immediately reflects new LLM + preserved unrelated fields + merged voice_ids.
    expect(hasLocalLlmKey()).toBe(true);
    expect(getLocalLlmSettings()).toEqual({
      chat: {
        providerId: "openai",
        protocol: "responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-openai-web",
        model: "gpt-5-mini",
        reasoningEffort: "medium",
        extraBody: { service_tier: "flex" },
      },
      assetSourceUrl: "https://cdn.example.com/assets",
      voiceOverrides: {
        mano: "voice-mano-orig",
        hiori: "voice-hiori-web",
      },
    });

    // Upstream `localOwnKeys("local")` (read by `localCall.ts` and `readAloud.native.ts`) immediately sees all keys.
    expect(localOwnKeys(LOCAL_USER_ID)).toEqual({
      llm: {
        protocol: "responses",
        base_url: "https://api.openai.com/v1",
        api_key: "sk-openai-web",
        model: "gpt-5-mini",
        reasoning_effort: "medium",
        call_reasoning_effort: "low",
        extra_body: { service_tier: "flex" },
      },
      tts: {
        api_key: "fish-web-key-999",
        model: "s3-pro",
      },
      stt: {
        api_key: "sk-bailian-key-888",
        provider: "bailian",
        region: "singapore",
      },
    });

    // Plain MMKV store must never leak any synced secret.
    const plainValues = Array.from(mockState.mmkvStores.get("eidolon-prefs")?.values() ?? []);
    expect(
      plainValues.some(
        (v) =>
          v.includes("sk-openai-web") ||
          v.includes("fish-web-key-999") ||
          v.includes("sk-bailian-key-888"),
      ),
    ).toBe(false);

    // 2. Removing tts & switching stt to soniox clears tts and strips bailian region while keeping llm & native prefs.
    await syncWebOwnKeysToNativeStorage({
      llm: {
        protocol: "anthropic",
        base_url: "https://api.anthropic.com/v1",
        api_key: "sk-ant-web",
        model: "claude-sonnet-4-5",
      },
      stt: {
        api_key: "soniox-key-777",
        provider: "soniox",
      },
    });

    expect(localOwnKeys(LOCAL_USER_ID)).toEqual({
      llm: {
        protocol: "anthropic",
        base_url: "https://api.anthropic.com/v1",
        api_key: "sk-ant-web",
        model: "claude-sonnet-4-5",
      },
      stt: {
        api_key: "soniox-key-777",
        provider: "soniox",
      },
    });
    expect(getLocalLlmSettings()).toEqual({
      chat: {
        providerId: "anthropic",
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant-web",
        model: "claude-sonnet-4-5",
      },
      assetSourceUrl: "https://cdn.example.com/assets",
      voiceOverrides: {
        mano: "voice-mano-orig",
        hiori: "voice-hiori-web",
      },
    });

    // 3. Clearing all ownKeys clears LLM/STT while preserving assetSourceUrl & voiceOverrides in native Vault.
    await syncWebOwnKeysToNativeStorage({});
    expect(hasLocalLlmKey()).toBe(false);
    expect(getLocalLlmSettings()).toBeNull();
    expect(localOwnKeys(LOCAL_USER_ID)).toEqual({});

    // Re-adding an LLM key later still preserves previously saved assetSourceUrl & voiceOverrides.
    await syncWebOwnKeysToNativeStorage({
      llm: {
        protocol: "chat-completions",
        base_url: "https://api.deepseek.com/v1",
        api_key: "sk-ds-restored",
        model: "deepseek-chat",
      },
    });
    expect(getLocalLlmSettings()).toEqual({
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-ds-restored",
        model: "deepseek-chat",
      },
      assetSourceUrl: "https://cdn.example.com/assets",
      voiceOverrides: {
        mano: "voice-mano-orig",
        hiori: "voice-hiori-web",
      },
    });

    // Throws StorageNotReadyError when vault is null.
    expect(() => syncWebOwnKeysToVault(null, {})).toThrow(StorageNotReadyError);
  });

  it("persists LocalEnhancementKeys in dedicated encrypted Vault key isolated from ownKeys and localStorage clears", async () => {
    await bootstrapMobileStorage();

    // Empty before configuration
    expect(getLocalEnhancementKeys()).toEqual({});

    const sampleKeys: LocalEnhancementKeys = {
      judge: {
        provider: "bailian",
        apiKey: "sk-judge-secret",
        workspaceId: "ws-123",
        region: "singapore",
        model: "qwen3-max",
      },
      embedding: {
        provider: "siliconflow",
        apiKey: "sk-embed-secret",
        model: "Qwen/Qwen3-Embedding-0.6B",
        dimensions: 1024,
      },
      rerank: {
        provider: "siliconflow",
        reuseEmbeddingKey: true,
        model: "Qwen/Qwen3-Reranker-0.6B",
      },
    };

    setLocalEnhancementKeys(sampleKeys);
    expect(getLocalEnhancementKeys()).toEqual(sampleKeys);

    // Stored strictly in encrypted Vault under dedicated key, never in plain MMKV
    const vaultMap = mockState.mmkvStores.get("eidolon-own-keys");
    expect(vaultMap?.has(LOCAL_ENHANCEMENT_KEYS_VAULT_KEY)).toBe(true);
    const plainValues = Array.from(mockState.mmkvStores.get("eidolon-prefs")?.values() ?? []);
    expect(
      plainValues.some((v) => v.includes("sk-judge-secret") || v.includes("sk-embed-secret")),
    ).toBe(false);

    // Save ownKeys, then clear ownKeys & clear localStorage -> enhancement keys remain untouched
    saveLocalLlmSettings({
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-chat-only",
        model: "deepseek-chat",
      },
    });
    clearLocalLlmSettings();
    await syncWebOwnKeysToNativeStorage({});
    globalThis.localStorage.clear();
    expect(getLocalEnhancementKeys()).toEqual(sampleKeys);

    // Conversely, clearing enhancement keys must not disturb ownKeys
    saveLocalLlmSettings({
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-chat-kept",
        model: "deepseek-chat",
      },
    });
    clearLocalEnhancementKeys();
    expect(getLocalEnhancementKeys()).toEqual({});
    expect(getLocalLlmSettings()?.chat.apiKey).toBe("sk-chat-kept");

    // Setting an empty object removes the key cleanly
    setLocalEnhancementKeys({
      judge: { provider: "gemini", apiKey: "sk-gem", model: "gemini-2.5-flash" },
    });
    expect(getLocalEnhancementKeys().judge?.provider).toBe("gemini");
    setLocalEnhancementKeys({});
    expect(getLocalEnhancementKeys()).toEqual({});
    expect(vaultMap?.has(LOCAL_ENHANCEMENT_KEYS_VAULT_KEY)).toBe(false);

    // Pure store throws StorageNotReadyError when vault is null
    const unready = createLocalEnhancementKeysStore(() => null);
    expect(unready.get()).toEqual({});
    expect(() => unready.set(sampleKeys)).toThrow(StorageNotReadyError);
    expect(() => unready.clear()).toThrow(StorageNotReadyError);
  });

  it("persists local external assetSourceUrl with path prefixes in Vault and rejects invalid URLs", async () => {
    await bootstrapMobileStorage();

    expect(getLocalAssetSourceUrl()).toBeNull();

    // Preserves path prefix and strips trailing slash for localhost, LAN, Tailscale, host.docker.internal, and HTTPS.
    await setLocalAssetSourceUrl("http://localhost:9000/eidolon-stand/");
    expect(getLocalAssetSourceUrl()).toBe("http://localhost:9000/eidolon-stand");

    // Stored strictly in encrypted Vault under eidolon.assetSourceUrl.local, never in plain MMKV.
    const vaultMap = mockState.mmkvStores.get("eidolon-own-keys");
    expect(vaultMap?.get(LOCAL_ASSET_SOURCE_URL_VAULT_KEY)).toBe(
      "http://localhost:9000/eidolon-stand",
    );
    const plainValues = Array.from(mockState.mmkvStores.get("eidolon-prefs")?.values() ?? []);
    expect(plainValues.some((v) => v.includes("eidolon-stand"))).toBe(false);

    await setLocalAssetSourceUrl("http://host.docker.internal:9000/eidolon-stand");
    expect(getLocalAssetSourceUrl()).toBe("http://host.docker.internal:9000/eidolon-stand");

    await setLocalAssetSourceUrl("http://192.168.1.25:9000/bucket/prefix///");
    expect(getLocalAssetSourceUrl()).toBe("http://192.168.1.25:9000/bucket/prefix");

    await setLocalAssetSourceUrl("http://100.64.2.3:9000/stands");
    expect(getLocalAssetSourceUrl()).toBe("http://100.64.2.3:9000/stands");

    await setLocalAssetSourceUrl("https://cdn.example.com/eidolon-stand/");
    expect(getLocalAssetSourceUrl()).toBe("https://cdn.example.com/eidolon-stand");

    await setLocalAssetSourceUrl("cdn.example.com/assets/");
    expect(getLocalAssetSourceUrl()).toBe("https://cdn.example.com/assets");

    // Rejects public cleartext HTTP and unsafe schemes without clobbering the saved value.
    await expect(setLocalAssetSourceUrl("http://example.com/eidolon-stand")).rejects.toThrow(
      /HTTPS/,
    );
    await expect(setLocalAssetSourceUrl("javascript:alert(1)")).rejects.toThrow();
    await expect(setLocalAssetSourceUrl("file:///etc/passwd")).rejects.toThrow();
    await expect(setLocalAssetSourceUrl("ftp://example.com/stand")).rejects.toThrow();
    expect(getLocalAssetSourceUrl()).toBe("https://cdn.example.com/assets");

    // Validation helper checks directly.
    expect(validateLocalAssetSourceUrl("http://localhost:9000/eidolon-stand/")).toEqual({
      ok: true,
      url: "http://localhost:9000/eidolon-stand",
    });
    expect(validateLocalAssetSourceUrl("http://example.com/stand").ok).toBe(false);

    // Independent from localStorage.clear() and ownKeys / enhancementKeys clears.
    globalThis.localStorage.clear();
    clearLocalEnhancementKeys();
    expect(getLocalAssetSourceUrl()).toBe("https://cdn.example.com/assets");

    // Clearing via null or blank string removes the Vault entry cleanly.
    await setLocalAssetSourceUrl(null);
    expect(getLocalAssetSourceUrl()).toBeNull();
    expect(vaultMap?.has(LOCAL_ASSET_SOURCE_URL_VAULT_KEY)).toBe(false);

    await setLocalAssetSourceUrl("https://assets.example.com/v1");
    await setLocalAssetSourceUrl("   ");
    expect(getLocalAssetSourceUrl()).toBeNull();

    // Pure store throws StorageNotReadyError when vault is null.
    const unready = createLocalAssetSourceUrlStore(() => null);
    expect(unready.get()).toBeNull();
    expect(() => unready.set("https://assets.example.com")).toThrow(StorageNotReadyError);
    expect(() => unready.clear()).toThrow(StorageNotReadyError);
  });

  it("strictly isolates local and remote ownKeys by mode, serverOrigin, and userId without cross-overwrite (P1-03)", async () => {
    await bootstrapMobileStorage();

    // 1. Seed local mode keys + native settings
    saveLocalLlmSettings({
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-local-chat-keep",
        model: "deepseek-chat",
      },
      assetSourceUrl: "https://cdn.local.example.com",
      voiceOverrides: { mano: "voice-local-mano" },
    });
    await syncWebOwnKeysToNativeStorage(
      {
        llm: {
          protocol: "chat-completions",
          base_url: "https://api.deepseek.com/v1",
          api_key: "sk-local-chat-keep",
          model: "deepseek-chat",
        },
        tts: { api_key: "fish-local-keep", model: "s3-pro-free" },
      },
      { userId: LOCAL_USER_ID, mode: "local", serverOrigin: null },
    );

    // Local mode ignores any stray remote userId sync
    await syncWebOwnKeysToNativeStorage(
      { tts: { api_key: "fish-stray-remote" } },
      { userId: "user-alpha", mode: "local", serverOrigin: null },
    );
    expect(localOwnKeys(LOCAL_USER_ID).tts?.api_key).toBe("fish-local-keep");

    // 2. Switch to Remote Server A and sync two distinct remote accounts
    await setActiveServerOrigin("https://server-a.example.com");
    setAppMode("remote");

    await syncWebOwnKeysToNativeStorage(
      {
        tts: { api_key: "fish-remote-alpha", model: "s3-pro" },
        stt: { api_key: "soniox-remote-alpha", provider: "soniox" },
      },
      {
        userId: "user-alpha",
        mode: "remote",
        serverOrigin: "https://server-a.example.com",
      },
    );

    await syncWebOwnKeysToNativeStorage(
      {
        tts: { api_key: "fish-remote-beta", model: "s2-pro" },
      },
      {
        userId: "user-beta",
        mode: "remote",
        serverOrigin: "https://server-a.example.com",
      },
    );

    // Remote mode ignores any stray `userId: "local"` sync and never touches local Vault
    await syncWebOwnKeysToNativeStorage(
      { tts: { api_key: "fish-bad-overwrite" } },
      {
        userId: LOCAL_USER_ID,
        mode: "remote",
        serverOrigin: "https://server-a.example.com",
      },
    );

    // Native remote callers (`call.native.ts` / `readAloud.native.ts`) read the exact remote user's keys
    expect(localOwnKeys("user-alpha")).toEqual({
      tts: { api_key: "fish-remote-alpha", model: "s3-pro" },
      stt: { api_key: "soniox-remote-alpha", provider: "soniox" },
    });
    expect(localOwnKeys("user-beta")).toEqual({
      tts: { api_key: "fish-remote-beta", model: "s2-pro" },
    });
    expect(localOwnKeys(LOCAL_USER_ID)).toEqual({});

    // Local Vault LLM settings & assetSourceUrl / voiceOverrides remain 100% untouched
    expect(getLocalLlmSettings()).toEqual({
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-local-chat-keep",
        model: "deepseek-chat",
      },
      assetSourceUrl: "https://cdn.local.example.com",
      voiceOverrides: { mano: "voice-local-mano" },
    });

    // 3. Switch to Remote Server B with the SAME userId ("user-alpha"): isolated by originNamespace
    await setActiveServerOrigin("https://server-b.example.com");
    expect(localOwnKeys("user-alpha")).toEqual({});

    await syncWebOwnKeysToNativeStorage(
      { tts: { api_key: "fish-server-b-alpha" } },
      {
        userId: "user-alpha",
        mode: "remote",
        serverOrigin: "https://server-b.example.com",
      },
    );
    expect(localOwnKeys("user-alpha")).toEqual({
      tts: { api_key: "fish-server-b-alpha" },
    });

    // Clearing Server B's user-alpha does not affect Server A or Local
    await syncWebOwnKeysToNativeStorage(
      {},
      {
        userId: "user-alpha",
        mode: "remote",
        serverOrigin: "https://server-b.example.com",
      },
    );
    expect(localOwnKeys("user-alpha")).toEqual({});

    await setActiveServerOrigin("https://server-a.example.com");
    expect(localOwnKeys("user-alpha").tts?.api_key).toBe("fish-remote-alpha");

    // 4. Switch back to Local mode: original local keys are completely intact
    setAppMode("local");
    expect(localOwnKeys(LOCAL_USER_ID)).toEqual({
      llm: {
        protocol: "chat-completions",
        base_url: "https://api.deepseek.com/v1",
        api_key: "sk-local-chat-keep",
        model: "deepseek-chat",
      },
      tts: { api_key: "fish-local-keep", model: "s3-pro-free" },
    });

    // Plain MMKV never leaks any remote or local secret
    const plainValues = Array.from(mockState.mmkvStores.get("eidolon-prefs")?.values() ?? []);
    expect(
      plainValues.some(
        (v) =>
          v.includes("fish-remote-alpha") ||
          v.includes("soniox-remote-alpha") ||
          v.includes("sk-local-chat-keep"),
      ),
    ).toBe(false);
  });
});
