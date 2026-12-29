import { describe, expect, it, vi } from "vitest";

vi.mock("expo-crypto", () => ({
  getRandomBytes: (size: number) => new Uint8Array(size).fill(0xab),
}));
vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => {}),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock("react-native-mmkv", () => ({
  createMMKV: vi.fn(),
}));

import {
  createScopedLocalStorage,
  StorageNotReadyError,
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
