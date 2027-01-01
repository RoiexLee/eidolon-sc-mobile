import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notifeeHoisted = vi.hoisted(() => ({
  getNotificationSettings: vi.fn(),
  requestPermission: vi.fn(),
  createChannel: vi.fn(),
  getTriggerNotifications: vi.fn(),
  getDisplayedNotifications: vi.fn(),
  cancelTriggerNotifications: vi.fn(),
  cancelDisplayedNotifications: vi.fn(),
  createTriggerNotification: vi.fn(),
  getInitialNotification: vi.fn(),
  onForegroundEvent: vi.fn(() => () => {}),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("@notifee/react-native", () => ({
  default: {
    getNotificationSettings: notifeeHoisted.getNotificationSettings,
    requestPermission: notifeeHoisted.requestPermission,
    createChannel: notifeeHoisted.createChannel,
    getTriggerNotifications: notifeeHoisted.getTriggerNotifications,
    getDisplayedNotifications: notifeeHoisted.getDisplayedNotifications,
    cancelTriggerNotifications: notifeeHoisted.cancelTriggerNotifications,
    cancelDisplayedNotifications: notifeeHoisted.cancelDisplayedNotifications,
    createTriggerNotification: notifeeHoisted.createTriggerNotification,
    getInitialNotification: notifeeHoisted.getInitialNotification,
    onForegroundEvent: notifeeHoisted.onForegroundEvent,
  },
  AndroidImportance: { DEFAULT: 3 },
  AuthorizationStatus: {
    NOT_DETERMINED: -1,
    DENIED: 0,
    AUTHORIZED: 1,
    PROVISIONAL: 2,
  },
  EventType: { PRESS: 1 },
  TriggerType: { TIMESTAMP: 0 },
}));

import {
  cancelAllScheduledLocalNotifications,
  cancelLocalNotificationsByIds,
  cancelLocalNotificationsForCharacter,
  ensureLocalNotificationPermission,
  resetLocalNotificationAdapterStateForTest,
  syncScheduledLocalNotifications,
} from "@mobile/adapters/localNotifications.native";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  DEFAULT_MIN_LEAD_MS,
  LOCAL_NOTIFICATION_ID_PREFIX,
  MIN_NOTIFICATION_GAP_MS,
  planLocalNotificationTriggers,
  resolveRespectfulFireTimeMs,
  type ScheduledLocalNotification,
} from "@mobile/engine/notifications/localScheduler";
import { setReachOutsEnabled } from "@mobile/engine/reachOuts/reachOuts";

describe("localScheduler respectful offline trigger planning", () => {
  it("keeps daytime triggers near lead time and defers quiet-hours (22:00–08:00) to next morning 08:00–10:00", () => {
    // 14:00 Asia/Shanghai (daytime)
    const daytime = new Date("2026-05-10T06:00:00.000Z");
    const dayFire = resolveRespectfulFireTimeMs(daytime, "Asia/Shanghai", "seed-day");
    expect(dayFire).toBe(daytime.getTime() + DEFAULT_MIN_LEAD_MS);

    // 23:30 Asia/Shanghai (quiet hours) -> must shift to 2026-05-11 08:00..10:00 Asia/Shanghai (00:00..02:00Z)
    const night = new Date("2026-05-10T15:30:00.000Z");
    const nightFire = resolveRespectfulFireTimeMs(night, "Asia/Shanghai", "seed-night");
    const morningStart = Date.parse("2026-05-11T00:00:00.000Z");
    const morningEnd = Date.parse("2026-05-11T02:00:00.000Z");
    expect(nightFire).toBeGreaterThanOrEqual(morningStart);
    expect(nightFire).toBeLessThanOrEqual(morningEnd);
  });

  it("plans capped deduplicated triggers for unseen reach-outs and unread letters, respecting toggles", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);

    try {
      await store.saveProfile({
        form_of_address: "制作人",
        gender: null,
        timezone: "Asia/Shanghai",
        birthday: null,
        city: null,
      });

      const convMano = await store.createConversation("mano");
      const convRinze = await store.createConversation("rinze");
      const now = new Date("2026-05-10T04:00:00.000Z"); // 12:00 Asia/Shanghai

      // Insert two unseen reach-outs (one for mano, one for rinze) and one unread letter for hiori.
      db.run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
         VALUES (?, ?, ?, ?, '[]', NULL, 0, ?)`,
        [convMano.id, "mano", "こんにちは！", "制作人，今天天气真好呢！", "2026-05-10T03:50:00.000Z"],
      );
      db.run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
         VALUES (?, ?, ?, ?, '[]', NULL, 0, ?)`,
        [convRinze.id, "rinze", "あの……", "那个……制作人大人，凛世折了一只千纸鹤。", "2026-05-10T03:55:00.000Z"],
      );
      db.run(
        `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
         VALUES (?, '["close"]', '2026-05-10', '2026-05-10T03:00:00.000Z', 'プロデューサーへ', '[{"ja":"ありがとう","zh":"谢谢你"}]', NULL, NULL)`,
        ["hiori"],
      );

      // Reach-outs enabled -> capped at 2 items with >= 90 min spacing.
      await setReachOutsEnabled(store, true);
      const plansOn = planLocalNotificationTriggers(store, { now });
      expect(plansOn).toHaveLength(2);
      expect(plansOn[0].kind).toBe("reach_out");
      expect(plansOn[0].characterId).toBe("rinze");
      expect(plansOn[0].route).toBe("/conversation/rinze");
      expect(plansOn[1].characterId).toBe("mano");
      expect(plansOn[1].fireAtMs - plansOn[0].fireAtMs).toBeGreaterThanOrEqual(
        MIN_NOTIFICATION_GAP_MS,
      );

      // Disabling reach-outs removes all reach-out triggers and leaves only unread letter.
      await setReachOutsEnabled(store, false);
      const plansOff = planLocalNotificationTriggers(store, { now });
      expect(plansOff).toHaveLength(1);
      expect(plansOff[0].kind).toBe("letter");
      expect(plansOff[0].characterId).toBe("hiori");
      expect(plansOff[0].route).toBe("/conversation/hiori");
    } finally {
      await store.close();
    }
  });
});

describe("localNotifications.native adapter permissions & tray cleanup", () => {
  beforeEach(() => {
    resetLocalNotificationAdapterStateForTest();
    vi.clearAllMocks();
    notifeeHoisted.getNotificationSettings.mockResolvedValue({ authorizationStatus: 1 });
    notifeeHoisted.requestPermission.mockResolvedValue({ authorizationStatus: 1 });
    notifeeHoisted.createChannel.mockResolvedValue("eidolon-local-reminders");
    notifeeHoisted.getTriggerNotifications.mockResolvedValue([]);
    notifeeHoisted.getDisplayedNotifications.mockResolvedValue([]);
    notifeeHoisted.cancelTriggerNotifications.mockResolvedValue(undefined);
    notifeeHoisted.cancelDisplayedNotifications.mockResolvedValue(undefined);
    notifeeHoisted.createTriggerNotification.mockResolvedValue("ok");
  });

  afterEach(() => {
    resetLocalNotificationAdapterStateForTest();
  });

  it("defaults to silent permission check (no prompt) and prompts at most once when explicitly allowed", async () => {
    notifeeHoisted.getNotificationSettings.mockResolvedValue({ authorizationStatus: -1 });
    notifeeHoisted.requestPermission.mockResolvedValue({ authorizationStatus: 0 });

    // Default / allowPrompt: false must never prompt OS dialog.
    expect(await ensureLocalNotificationPermission()).toBe(false);
    expect(await ensureLocalNotificationPermission(false)).toBe(false);
    expect(notifeeHoisted.requestPermission).not.toHaveBeenCalled();

    // Foreground explicit prompt asks once per session, then does not re-prompt.
    expect(await ensureLocalNotificationPermission(true)).toBe(false);
    expect(await ensureLocalNotificationPermission(true)).toBe(false);
    expect(notifeeHoisted.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("revokes both stale trigger notifications and already-displayed tray notifications on sync", async () => {
    const keepPlan: ScheduledLocalNotification = {
      id: `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-rinze-2`,
      kind: "reach_out",
      characterId: "rinze",
      title: "杜野凛世",
      body: "那个……",
      fireAtMs: Date.now() + 20 * 60_000,
      route: "/conversation/rinze",
    };

    notifeeHoisted.getTriggerNotifications.mockResolvedValue([
      { notification: { id: `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1` } },
      { notification: { id: keepPlan.id } },
      { notification: { id: "third-party-notif-99" } },
    ]);
    // Simulate a reach-out that already fired and now sits only in the notification tray.
    notifeeHoisted.getDisplayedNotifications.mockResolvedValue([
      {
        id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-7`,
        notification: {
          id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-7`,
          data: { kind: "letter", characterId: "hiori" },
        },
      },
      {
        id: "third-party-displayed-1",
        notification: { id: "third-party-displayed-1" },
      },
    ]);

    await syncScheduledLocalNotifications([keepPlan]);

    expect(notifeeHoisted.cancelTriggerNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1`,
    ]);
    expect(notifeeHoisted.cancelDisplayedNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1`,
      `${LOCAL_NOTIFICATION_ID_PREFIX}letter-7`,
    ]);
    expect(notifeeHoisted.createTriggerNotification).toHaveBeenCalledTimes(1);
    expect(notifeeHoisted.requestPermission).not.toHaveBeenCalled();
  });

  it("clears both pending triggers and displayed eidolon-local-* tray notifications when plans become empty", async () => {
    notifeeHoisted.getTriggerNotifications.mockResolvedValue([
      { notification: { id: `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1` } },
      { notification: { id: "other-app-trigger" } },
    ]);
    notifeeHoisted.getDisplayedNotifications.mockResolvedValue([
      { notification: { id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-3` } },
      { id: "other-app-displayed", notification: { id: "other-app-displayed" } },
    ]);

    await syncScheduledLocalNotifications([]);

    expect(notifeeHoisted.cancelTriggerNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1`,
    ]);
    expect(notifeeHoisted.cancelDisplayedNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1`,
      `${LOCAL_NOTIFICATION_ID_PREFIX}letter-3`,
    ]);
    expect(notifeeHoisted.requestPermission).not.toHaveBeenCalled();
    expect(notifeeHoisted.createTriggerNotification).not.toHaveBeenCalled();
  });

  it("supports targeted cancellation by IDs and by character/kind across triggers and displayed tray", async () => {
    await cancelLocalNotificationsByIds([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1`,
      "",
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1`,
    ]);
    expect(notifeeHoisted.cancelTriggerNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1`,
    ]);
    expect(notifeeHoisted.cancelDisplayedNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-1`,
    ]);

    vi.clearAllMocks();
    notifeeHoisted.getTriggerNotifications.mockResolvedValue([
      {
        notification: {
          id: `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-10`,
          data: { characterId: "mano", kind: "reach_out", route: "/conversation/mano" },
        },
      },
      {
        notification: {
          id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-22`,
          data: { characterId: "mano", kind: "letter", route: "/conversation/mano" },
        },
      },
      {
        notification: {
          id: `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-hiori-11`,
          data: { characterId: "hiori", kind: "reach_out", route: "/conversation/hiori" },
        },
      },
    ]);
    notifeeHoisted.getDisplayedNotifications.mockResolvedValue([
      {
        id: `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-9`,
        notification: {
          id: `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-9`,
        },
      },
      {
        id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-21`,
        notification: {
          id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-21`,
          data: { characterId: "mano", kind: "letter" },
        },
      },
    ]);

    // Narrowed to mano + reach_out: cancels only mano's reach-out trigger & displayed tray items.
    await cancelLocalNotificationsForCharacter("mano", "reach_out");
    expect(notifeeHoisted.cancelTriggerNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-10`,
    ]);
    expect(notifeeHoisted.cancelDisplayedNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-10`,
      `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-mano-9`,
    ]);

    // Narrowed to mano + letter: matches letter via data.characterId.
    vi.clearAllMocks();
    notifeeHoisted.getTriggerNotifications.mockResolvedValue([
      {
        notification: {
          id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-22`,
          data: { characterId: "mano", kind: "letter", route: "/conversation/mano" },
        },
      },
    ]);
    notifeeHoisted.getDisplayedNotifications.mockResolvedValue([
      {
        id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-21`,
        notification: {
          id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-21`,
          data: { characterId: "mano", kind: "letter" },
        },
      },
    ]);

    await cancelLocalNotificationsForCharacter("mano", "letter");
    expect(notifeeHoisted.cancelTriggerNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}letter-22`,
    ]);
    expect(notifeeHoisted.cancelDisplayedNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}letter-22`,
      `${LOCAL_NOTIFICATION_ID_PREFIX}letter-21`,
    ]);

    // cancelAllScheduledLocalNotifications clears both pending and displayed eidolon-local-* items.
    vi.clearAllMocks();
    notifeeHoisted.getTriggerNotifications.mockResolvedValue([]);
    notifeeHoisted.getDisplayedNotifications.mockResolvedValue([
      { id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-99`, notification: { id: `${LOCAL_NOTIFICATION_ID_PREFIX}letter-99` } },
      { id: "unrelated-1", notification: { id: "unrelated-1" } },
    ]);
    await cancelAllScheduledLocalNotifications();
    expect(notifeeHoisted.cancelTriggerNotifications).not.toHaveBeenCalled();
    expect(notifeeHoisted.cancelDisplayedNotifications).toHaveBeenCalledWith([
      `${LOCAL_NOTIFICATION_ID_PREFIX}letter-99`,
    ]);
  });
});
