import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import type { ScheduledLocalNotification } from "@mobile/engine/notifications/localScheduler";

const hoisted = vi.hoisted(() => ({
  llmSettings: null as LocalLlmSettings | null,
  syncScheduledLocalNotifications: vi.fn(async () => {}),
  cancelAllScheduledLocalNotifications: vi.fn(async () => {}),
  cancelLocalNotificationsForCharacter: vi.fn(async () => {}),
  ensureLocalNotificationPermission: vi.fn(async () => true),
  pregenerateAndPlanLocalNotifications: vi.fn<
    (opts: { signal?: AbortSignal }) => Promise<ScheduledLocalNotification[]>
  >(),
}));

vi.mock("@mobile/engine/db/expoSqliteAdapter", () => ({
  openExpoSqlite: () => openNodeSqlite(":memory:"),
}));

vi.mock("@mobile/adapters/localPacks.native", () => ({
  createNativeLocalPackStore: () => ({
    getStatus: () => ({
      stand: { installed: false, fileCount: 0, totalBytes: 0, installedAt: null },
      audio: { installed: false, fileCount: 0, totalBytes: 0, installedAt: null, letterMusicCount: 0 },
      stories: { installed: false, fileCount: 0, totalBytes: 0, installedAt: null },
    }),
    getStoryDatabase: () => null,
    hasFile: () => false,
    readFile: async () => null,
    startUpload: async () => {
      throw new Error("not implemented");
    },
    appendUploadChunk: async () => {},
    commitUpload: async () => {
      throw new Error("not implemented");
    },
    abortUpload: async () => {},
    removePack: async () => {
      throw new Error("not implemented");
    },
    pickAndImportFromDevice: async () => ({ canceled: true as const }),
    close: () => {},
  }),
}));

vi.mock("@mobile/adapters/localNotifications.native", () => ({
  syncScheduledLocalNotifications: hoisted.syncScheduledLocalNotifications,
  cancelAllScheduledLocalNotifications: hoisted.cancelAllScheduledLocalNotifications,
  cancelLocalNotificationsForCharacter: hoisted.cancelLocalNotificationsForCharacter,
  ensureLocalNotificationPermission: hoisted.ensureLocalNotificationPermission,
}));

vi.mock("@mobile/engine/notifications/localScheduler", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@mobile/engine/notifications/localScheduler")
  >();
  return {
    ...actual,
    pregenerateAndPlanLocalNotifications: hoisted.pregenerateAndPlanLocalNotifications,
  };
});

vi.mock("@mobile/runtime/storage", () => ({
  LOCAL_USER_ID: "local",
  getLocalLlmSettings: () => hoisted.llmSettings,
  getLocalEnhancementKeys: () => null,
  setLocalEnhancementKeys: () => {},
  getLocalAssetSourceUrl: () => null,
  setLocalAssetSourceUrl: () => {},
  setAppMode: () => {},
}));

import {
  disposeLocalEngine,
  getOrCreateLocalStore,
  handleLocalApiRequest,
  registerLocalAbort,
  syncLocalNotificationsOnBackground,
  syncLocalNotificationsOnForeground,
} from "@mobile/runtime/engineContainer";

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("engineContainer local notification timing & pre-delete abort wiring", () => {
  beforeEach(async () => {
    await disposeLocalEngine();
    vi.clearAllMocks();
    hoisted.llmSettings = null;
    hoisted.pregenerateAndPlanLocalNotifications.mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await disposeLocalEngine();
  });

  it("syncLocalNotificationsOnBackground defaults to allowPrompt=false and bounds pre-generation with a timeout", async () => {
    vi.useFakeTimers();
    const store = await getOrCreateLocalStore();
    const conv = await store.createConversation("mano");
    store.getDatabase().run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, seen, created_at)
       VALUES (?, 'mano', 'おはよう', '早安', '[]', 0, ?)`,
      [conv.id, new Date().toISOString()],
    );

    let capturedSignal: AbortSignal | undefined;
    hoisted.pregenerateAndPlanLocalNotifications.mockImplementation(({ signal }) => {
      capturedSignal = signal;
      return new Promise(() => {
        // Never resolves: simulates stalled LLM request while app is backgrounding.
      });
    });

    const bgPromise = syncLocalNotificationsOnBackground({
      pregenerate: true,
      pregenerateTimeoutMs: 500,
    });
    await vi.advanceTimersByTimeAsync(500);
    await bgPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(hoisted.syncScheduledLocalNotifications).toHaveBeenCalledTimes(1);
    const [plans, opts] = hoisted.syncScheduledLocalNotifications.mock.calls[0] as unknown as [
      ScheduledLocalNotification[],
      { allowPrompt?: boolean },
    ];
    expect(plans).toHaveLength(1);
    expect(plans[0].characterId).toBe("mano");
    expect(opts).toEqual({ allowPrompt: false });
  });

  it("syncLocalNotificationsOnForeground revokes stale silently by default and only prompts when explicitly allowed", async () => {
    await syncLocalNotificationsOnForeground();
    expect(hoisted.cancelAllScheduledLocalNotifications).toHaveBeenCalledTimes(1);
    expect(hoisted.ensureLocalNotificationPermission).not.toHaveBeenCalled();

    vi.clearAllMocks();
    await syncLocalNotificationsOnForeground({ allowPrompt: true });
    expect(hoisted.cancelAllScheduledLocalNotifications).toHaveBeenCalledTimes(1);
    expect(hoisted.ensureLocalNotificationPermission).toHaveBeenCalledWith(true);
  });

  it("wires switch toggles, reach-out read revocation, and pre-delete abort cleanup through handleLocalApiRequest", async () => {
    const store = await getOrCreateLocalStore();

    // 1. Enabling reach-outs in foreground with zero pending items still prompts gently once.
    const onRes = await handleLocalApiRequest("/api/account/reach-outs", {
      method: "PUT",
      body: JSON.stringify({ on: true }),
    });
    expect(onRes.status).toBe(204);
    await flushMicrotasks();
    expect(hoisted.ensureLocalNotificationPermission).toHaveBeenCalledWith(true);

    // 2. Opening a conversation with an unseen reach-out revokes that character's reach-out notification silently.
    vi.clearAllMocks();
    const conv = await store.createConversation("mano");
    store.getDatabase().run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, seen, created_at)
       VALUES (?, 'mano', 'こんにちは', '你好', '[]', 0, ?)`,
      [conv.id, new Date().toISOString()],
    );

    const msgsRes = await handleLocalApiRequest(`/api/conversations/${conv.id}/messages`);
    expect(msgsRes.status).toBe(200);
    await flushMicrotasks();
    expect(hoisted.cancelLocalNotificationsForCharacter).toHaveBeenCalledWith("mano", "reach_out");
    expect(hoisted.ensureLocalNotificationPermission).not.toHaveBeenCalled();

    // 3. POST /api/account/delete aborts registered container background controllers and cancels all notifications.
    vi.clearAllMocks();
    const bgController = new AbortController();
    const unregister = registerLocalAbort(bgController);
    try {
      const delRes = await handleLocalApiRequest("/api/account/delete", {
        method: "POST",
        body: JSON.stringify({ confirm: true }),
      });
      expect(delRes.status).toBe(204);
      expect(bgController.signal.aborted).toBe(true);
      await flushMicrotasks();
      expect(hoisted.cancelAllScheduledLocalNotifications).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });
});
