import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HerAchievements } from "@/lib/achievements";
import type { AffinityStatus } from "@/lib/affinity";
import type { Account, BarState, Conversation, TurnEvent } from "@/lib/api";
import type { Holiday } from "@/lib/calendar";
import type { CyclesView, Her } from "@/lib/cycles";
import type { DrawResult, GiftInfo, GiftState, Given } from "@/lib/gifts";
import type { Stats } from "@/lib/stats";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { importLocalDataPackage } from "@mobile/engine/dataPackage/dataPackage";
import { APP_SCHEMA_VERSION, migrateUserDatabase } from "@mobile/engine/db/migrations";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  getAllAchievements,
  getHerAchievements,
  recordAchievementProgress,
} from "@mobile/engine/gameplay/achievements";
import {
  adjustAffinity,
  getAffinityStatus,
  resetLowAffinities,
  tierOf,
} from "@mobile/engine/gameplay/affinity";
import { estimateCycle } from "@mobile/engine/gameplay/cycles";
import {
  drawGifts,
  getGiftCatalogInfo,
  getGiftsState,
  giveGift,
  NoDrawsError,
  NoOneToResetError,
  NoResetCardsError,
  useResetCard,
} from "@mobile/engine/gameplay/gifts";
import { computeLocalStats } from "@mobile/engine/gameplay/stats";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import { getBundledCharacter, listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { clearWeatherCacheForTest } from "@mobile/engine/prompt/weather";
import { LocalRouter } from "@mobile/engine/router/localRouter";
import { isLocalSseResponse, LOCAL_SSE_STREAM } from "@mobile/engine/router/sseSymbol";

const encoder = new TextEncoder();

function makeSseResponse(textChunks: string[]): Response {
  const frames = [
    ...textChunks.map(
      (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    ),
    "data: [DONE]\n\n",
  ];
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < frames.length) {
        controller.enqueue(encoder.encode(frames[idx++]));
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream as unknown as BodyInit, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Database v1 -> v2 migration", () => {
  it("upgrades an existing v1 database losslessly and initializes v2 defaults", () => {
    const db = openNodeSqlite(":memory:");
    try {
      // Simulate an existing v1 schema with persisted user data.
      db.exec(`
        CREATE TABLE producer_profiles (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          form_of_address TEXT,
          gender TEXT,
          timezone TEXT,
          birthday_month INTEGER,
          birthday_day INTEGER,
          city_json TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          character_id TEXT NOT NULL,
          title TEXT,
          ended INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'character')),
          text TEXT,
          ja TEXT,
          zh TEXT,
          segments_json TEXT NOT NULL DEFAULT '[]',
          raw_content TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE conversation_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE TABLE local_activity (
          day TEXT PRIMARY KEY,
          turns INTEGER NOT NULL DEFAULT 0,
          characters_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE local_usage_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT,
          character_id TEXT,
          provider_id TEXT NOT NULL,
          model TEXT NOT NULL,
          purpose TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        PRAGMA user_version = 1;
      `);

      db.run(
        `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
         VALUES ('conv-v1', 'mano', '初遇', 0, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
      );
      db.run(
        `INSERT INTO messages (conversation_id, role, text, segments_json, created_at)
         VALUES ('conv-v1', 'user', '你好真乃', '[]', '2026-10-01T00:01:00.000Z')`,
      );

      migrateUserDatabase(db);
      expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(
        APP_SCHEMA_VERSION,
      );
      expect(APP_SCHEMA_VERSION).toBeGreaterThanOrEqual(2);

      // Idempotent second call
      migrateUserDatabase(db);

      // Existing v1 data remains intact
      const existingMsg = db.get<{ text: string }>(
        `SELECT text FROM messages WHERE conversation_id = 'conv-v1'`,
      );
      expect(existingMsg?.text).toBe("你好真乃");

      // New v2 tables & messages.affinity_json exist
      const tables = db
        .all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map((r) => r.name);
      for (const expected of [
        "local_preferences",
        "character_affinity",
        "gift_wallet",
        "gift_inventory",
        "gift_history",
        "achievement_progress",
        "achievement_stages",
        "cycle_records",
        "local_call_log",
      ]) {
        expect(tables).toContain(expected);
      }

      const msgCols = db.all<{ name: string }>("PRAGMA table_info(messages)").map((c) => c.name);
      expect(msgCols).toContain("affinity_json");

      const pref = db.get<{ value: string }>(
        "SELECT value FROM local_preferences WHERE key = 'cycles_enabled'",
      );
      expect(pref?.value).toBe("1");
    } finally {
      db.close();
    }
  });
});

describe("Affinity, Gifts, Achievements & Reset Cards", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("handles 5 affinity tiers, cooldown recovery, daily turn caps, and resetLowAffinities", async () => {
    expect(tierOf(0)).toBe("cold");
    expect(tierOf(19.99)).toBe("cold");
    expect(tierOf(20)).toBe("distant");
    expect(tierOf(40)).toBe("trust");
    expect(tierOf(65)).toBe("close");
    expect(tierOf(85)).toBe("intimate");

    const t0 = new Date("2026-12-01T00:00:00.000Z");
    expect(getAffinityStatus(store, "mano", t0)).toEqual({
      tier: "trust",
      cooldown_until: null,
    });

    // Drop mano to 0 -> begins cooldown (24h to thaw at 10)
    const cooled = await adjustAffinity(store, "mano", -50, { now: t0 });
    expect(cooled.change).toEqual({
      up: false,
      tier_changed: true,
      tier: "cold",
      cooldown: true,
      thawed: false,
    });
    expect(cooled.status.tier).toBe("cold");
    expect(cooled.status.cooldown_until).toBe("2026-12-02T00:00:00.000Z");

    // Halfway through cooldown (12h later): recovered to 5, still cooling
    const t12h = new Date("2026-12-01T12:00:00.000Z");
    const halfway = getAffinityStatus(store, "mano", t12h);
    expect(halfway.tier).toBe("cold");
    expect(halfway.cooldown_until).toBe("2026-12-02T00:00:00.000Z");

    // After 24h: recovered to 10 (THAW) -> cooldown ends, still in cold
    const t24h = new Date("2026-12-02T00:00:00.000Z");
    expect(getAffinityStatus(store, "mano", t24h)).toEqual({
      tier: "cold",
      cooldown_until: null,
    });

    // After 5 days total: recovered to NORMAL (50, trust) and caps there
    const t5d = new Date("2026-12-06T00:00:00.000Z");
    expect(getAffinityStatus(store, "mano", t5d)).toEqual({
      tier: "trust",
      cooldown_until: null,
    });

    // Daily turn cap: 6 turns of +0.1 succeed, 7th returns null change, next Beijing day resumes
    const day1 = new Date("2026-12-10T10:00:00.000Z");
    for (let i = 0; i < 6; i++) {
      const res = await adjustAffinity(store, "hiori", 0.1, {
        now: day1,
        respectDailyTurnCap: true,
      });
      expect(res.change).not.toBeNull();
    }
    const capped = await adjustAffinity(store, "hiori", 0.1, {
      now: day1,
      respectDailyTurnCap: true,
    });
    expect(capped.change).toBeNull();

    // Next Beijing day (2026-12-11 00:01 CST = 2026-12-10 16:01 UTC)
    const day2 = new Date("2026-12-10T16:01:00.000Z");
    const resumed = await adjustAffinity(store, "hiori", 0.1, {
      now: day2,
      respectDailyTurnCap: true,
    });
    expect(resumed.change).not.toBeNull();

    // resetLowAffinities restores only characters below trust (cold/distant)
    await adjustAffinity(store, "mano", -30, { now: day2 }); // distant (20)
    await adjustAffinity(store, "meguru", +20, { now: day2 }); // close (70)
    const resetIds = await resetLowAffinities(store, ["mano", "hiori", "meguru"], day2);
    expect(resetIds).toEqual(["mano"]);
    expect(getAffinityStatus(store, "mano", day2).tier).toBe("trust");
    expect(getAffinityStatus(store, "meguru", day2).tier).toBe("close");
  });

  it("initializes 3 starter draws, refills daily at Beijing midnight up to 7, draws gifts/reset cards, gives gifts, and unlocks achievements", async () => {
    const catalog = getGiftCatalogInfo();
    expect(catalog.length).toBe(20);
    expect("warm" in catalog[0]).toBe(false);

    const day1 = new Date("2026-12-01T02:00:00.000Z"); // 2026-12-01 10:00 CST
    const state1 = await getGiftsState(store, undefined, day1);
    expect(state1.open).toBe(true);
    expect(state1.draws).toBe(3);
    expect(state1.max_draws).toBe(7);
    expect(state1.reset_cards).toBe(0);
    expect(state1.backpack).toEqual([]);
    expect(state1.characters.length).toBe(29);
    expect(state1.next_draw_at).toBe("2026-12-01T16:00:00.000Z"); // Next Beijing midnight

    // Deterministic draw sequence: roll=0 -> reset_card, roll=10/0 -> common[0], roll=96/0 -> rare[0]
    const rolls = [0, 10, 0, 96, 0];
    let rIdx = 0;
    const drawAllRes = await drawGifts(store, true, {
      now: day1,
      randomInt: (max) => rolls[rIdx++] % max,
    });
    expect(drawAllRes.drawn).toHaveLength(3);
    expect(drawAllRes.drawn[0]).toEqual({ kind: "reset_card" });
    expect(drawAllRes.drawn[1].kind).toBe("gift");
    expect(drawAllRes.drawn[2].kind).toBe("gift");
    expect(drawAllRes.draws).toBe(0);
    expect(drawAllRes.rewarded).toBeNull();

    // Drawing with 0 chances throws NoDrawsError
    await expect(drawGifts(store, false, { now: day1 })).rejects.toThrow(NoDrawsError);

    // Using reset card when nobody is below trust throws NoOneToResetError without consuming the card
    await expect(useResetCard(store, { now: day1 })).rejects.toThrow(NoOneToResetError);
    const afterFailedReset = await getGiftsState(store, undefined, day1);
    expect(afterFailedReset.reset_cards).toBe(1);

    // Cool down mano, then spend reset card -> mano restored and card consumed
    await adjustAffinity(store, "mano", -50, { now: day1 });
    const resetRes = await useResetCard(store, { now: day1 });
    expect(resetRes).toEqual({ brought_back: ["mano"], reset_cards: 0 });
    expect(getAffinityStatus(store, "mano", day1)).toEqual({
      tier: "trust",
      cooldown_until: null,
    });
    await expect(useResetCard(store, { now: day1 })).rejects.toThrow(NoResetCardsError);

    // 10 days later: daily draws cap at 7
    const day11 = new Date("2026-12-11T02:00:00.000Z");
    const refilled = await getGiftsState(store, undefined, day11);
    expect(refilled.draws).toBe(7);

    // Draw all 7 -> total draws = 10 -> unlocks global `draws` stage 1 (+1 draw reward!)
    const draw7 = await drawGifts(store, true, {
      now: day11,
      randomInt: () => 5, // always common
    });
    expect(draw7.drawn).toHaveLength(7);
    expect(draw7.rewarded).not.toBeNull();
    expect(draw7.rewarded!.draws).toBe(1);
    expect(draw7.rewarded!.achievements).toEqual([
      { achievement: "draws", character_id: null, stage: 1, draws: 1 },
    ]);
    // Returned `draws` includes the newly rewarded draw!
    expect(draw7.draws).toBe(1);

    // Give one gift to mano -> creates conversation + gift event + unlocks `gifts` stage 1 (+1 draw)
    const afterDraws = await getGiftsState(store, undefined, day11);
    const giftId = afterDraws.backpack[0].gift_id;
    const given = await giveGift(store, "mano", giftId, { now: day11 });
    expect(given.conversation_id).toBeTruthy();
    expect(given.change).toEqual({
      up: true,
      tier_changed: false,
      tier: "trust",
      cooldown: false,
      thawed: false,
    });
    expect(given.affinity).toEqual({
      tier: "trust",
      cooldown_until: null,
      cooling: false,
    });
    expect(given.rewarded).not.toBeNull();
    expect(given.rewarded!.achievements).toEqual([
      { achievement: "gifts", character_id: "mano", stage: 1, draws: 1 },
    ]);

    // Verify gift event is persisted in the conversation with affinity capsule
    const messages = store.listMessages(given.conversation_id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "event",
      kind: "gift",
      gift_id: giftId,
      affinity: given.change,
    });

    // Reward draws above MAX_DRAWS (7) are preserved across midnight refill
    // Grant 8 more draws via wallet update or achievements:
    store.getDatabase().run("UPDATE gift_wallet SET draws = 9 WHERE id = 1");
    const day12 = new Date("2026-12-12T02:00:00.000Z");
    const state12 = await getGiftsState(store, undefined, day12);
    expect(state12.draws).toBe(9);
  });

  it("unlocks per-character completion reset card once and tracks global & call_time achievements", async () => {
    const now = new Date("2026-12-15T04:00:00.000Z");

    // Log a 600s call via store.recordCallSession -> unlocks call_time stage 1
    await store.recordCallSession("mano", 600, now.toISOString());
    let herAch = getHerAchievements(store, "mano");
    const callAch = herAch.achievements.find((a) => a.id === "call_time")!;
    expect(callAch.progress).toBe(600);
    expect(callAch.stages[0].unlocked_at).toBe(now.toISOString());
    expect(callAch.stages[1].unlocked_at).toBeNull();

    // Complete all 4 per-character achievements for mano
    const completionReward = await recordAchievementProgress(store, {
      characterId: "mano",
      now,
      turns: 3000,
      callTime: 72000,
      gifts: 100,
      tier: "intimate",
    });
    expect(completionReward).not.toBeNull();
    expect(completionReward!.completed).toEqual([{ character_id: "mano", reset_cards: 1 }]);
    expect(completionReward!.reset_cards).toBe(1);
    // Global `intimate_characters` stage 1 (goal=1) also unlocked!
    expect(
      completionReward!.achievements.some(
        (u) => u.achievement === "intimate_characters" && u.character_id === null && u.stage === 1,
      ),
    ).toBe(true);

    herAch = getHerAchievements(store, "mano");
    expect(herAch.complete.completed_at).toBe(now.toISOString());
    expect(herAch.complete.reset_cards).toBe(0); // already granted once

    // Subsequent progress does not re-award completion reset card
    const second = await recordAchievementProgress(store, {
      characterId: "mano",
      now,
      turns: 5,
    });
    expect(second).toBeNull();

    // Talk with 2 more characters -> `characters` stage 1 (goal=3) unlocks
    await recordAchievementProgress(store, { characterId: "hiori", now, turns: 1 });
    const thirdCharReward = await recordAchievementProgress(store, {
      characterId: "meguru",
      now,
      turns: 1,
    });
    expect(thirdCharReward?.achievements).toEqual([
      { achievement: "characters", character_id: null, stage: 1, draws: 1 },
    ]);

    const globalAch = getAllAchievements(store);
    expect(globalAch.find((a) => a.id === "characters")?.progress).toBe(3);
    expect(globalAch.find((a) => a.id === "intimate_characters")?.progress).toBe(1);
    expect(globalAch.find((a) => a.id === "days")?.progress).toBe(1);
  });
});

describe("Cycle estimation algorithm", () => {
  it("estimates single-record typical cycle, multi-record median, off_by, and today statuses", () => {
    // Single record: 28-day default cycle, `once` reason, today on day 3 of recorded period
    const single = estimateCycle([{ first_day: "2026-12-01", days: 5 }], "2026-12-03");
    expect(single).toEqual({
      cycle: 28,
      period: 5,
      reasons: ["once"],
      periods: [
        { first_day: "2026-12-29", days: 5 },
        { first_day: "2027-01-26", days: 5 },
        { first_day: "2027-02-23", days: 5 },
      ],
      off_by: null,
      today: { kind: "recorded", day: 3 },
    });

    // Premenstrual window (within 5 days before estimated period)
    const pre = estimateCycle([{ first_day: "2026-12-01", days: 5 }], "2026-12-25");
    expect(pre?.today).toEqual({ kind: "premenstrual" });

    // Multi-record regular 30-day cycle -> no fade reasons, exact off_by after 3 records
    const regular = estimateCycle(
      [
        { first_day: "2026-09-01", days: 5 },
        { first_day: "2026-10-01", days: 6 },
        { first_day: "2026-10-31", days: 5 },
        { first_day: "2026-11-30", days: 5 },
      ],
      "2026-12-30",
    );
    expect(regular?.cycle).toBe(30);
    expect(regular?.period).toBe(5);
    expect(regular?.reasons).toEqual([]);
    expect(regular?.off_by).toBe(0.7); // |30-28|=2, |30-30|=0, |30-30|=0 -> mean 0.666 -> 0.7
    expect(regular?.today).toEqual({ kind: "estimated" });

    // Late when today passes first estimated day
    const late = estimateCycle(
      [
        { first_day: "2026-10-01", days: 5 },
        { first_day: "2026-10-29", days: 5 },
      ],
      "2026-12-05",
    );
    expect(late?.reasons).toContain("late");
  });
});

describe("LocalRouter end-to-end gameplay, stats, holidays, read-aloud & key checks", () => {
  let store: LocalStore;
  let fixedNow: Date;
  let settings: LocalLlmSettings | null;
  let fetchMock: ReturnType<typeof vi.fn>;
  let router: LocalRouter;

  beforeEach(() => {
    clearWeatherCacheForTest();
    fixedNow = new Date("2026-12-30T06:00:00.000Z"); // 2026-12-30 14:00 CST
    store = new LocalStore(openNodeSqlite(":memory:"));
    settings = {
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-local-test-key",
        model: "deepseek-chat",
      },
    };

    fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({ current: { weather_code: 1, temperature_2m: 20 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/chat/completions")) {
        return makeSseResponse([
          "<ja>[shyly] おはようございますっ！</ja><zh>早上好！</zh>",
        ]);
      }
      if (target === "https://api.fish.audio/v1/tts") {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      if (target === "https://api.fish.audio/wallet/self/api-credit") {
        return new Response(JSON.stringify({ credit: "10.00" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target === "https://api.soniox.com/v1/models") {
        return new Response(JSON.stringify({ models: [{ id: "stt-rt-v5" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => fixedNow,
    });

    router = new LocalRouter({
      store,
      engine,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => fixedNow,
    });
  });

  afterEach(async () => {
    await store.close();
  });

  it("serves dynamic account cycles switch, graceful empty endpoints, and Japan holidays", async () => {
    const acc1 = (await (await router.handle("/api/account")).json()) as Account;
    expect(acc1.cycles).toBe(true);
    expect(acc1.moments).toBe(true);
    expect(acc1.letters).toBe(true);
    expect(acc1.exempting_keys).toEqual(["llm"]);

    const turnOff = await router.handle("/api/account/cycles", {
      method: "PUT",
      body: JSON.stringify({ on: false }),
    });
    expect(turnOff.status).toBe(204);

    const acc2 = (await (await router.handle("/api/account")).json()) as Account;
    expect(acc2.cycles).toBe(false);

    const cyclesOff = (await (await router.handle("/api/cycles")).json()) as CyclesView;
    expect(cyclesOff).toEqual({ enabled: false });

    // Writing a cycle record while cycles are off -> 409
    const addWhileOff = await router.handle("/api/cycles/mano/records", {
      method: "POST",
      body: JSON.stringify({ first_day: "2026-12-01", days: 5 }),
    });
    expect(addWhileOff.status).toBe(409);

    // Re-enable cycles
    await router.handle("/api/account/cycles", {
      method: "PUT",
      body: JSON.stringify({ on: true }),
    });

    // Japan holidays for 2026
    const holRes = await router.handle("/api/calendar/holidays?year=2026");
    expect(holRes.status).toBe(200);
    const holidays = (await holRes.json()) as Holiday[];
    expect(holidays.length).toBeGreaterThanOrEqual(16);
    expect(holidays).toContainEqual({ date: "2026-01-01", name: "元日" });
    expect(holidays).toContainEqual({ date: "2026-05-05", name: "こどもの日" });
    // 2026-09-21 敬老の日, 2026-09-22 国民の休日, 2026-09-23 秋分の日
    expect(holidays).toContainEqual({ date: "2026-09-22", name: "国民の休日" });

    // Invalid year returns []
    expect(await (await router.handle("/api/calendar/holidays?year=abc")).json()).toEqual([]);

    // Local service-status, schedule, bar, letters, and moments are now enabled
    expect(await (await router.handle("/api/service-status")).json()).toEqual({
      window_minutes: 30,
      services: [{ service: "chat_llm", status: "idle" }],
    });
    expect(await (await router.handle("/api/announcements")).json()).toEqual([]);
    const schedule = (await (await router.handle("/api/schedule")).json()) as { enabled: boolean };
    expect(schedule.enabled).toBe(true);
    const bar = (await (await router.handle("/api/bar")).json()) as BarState;
    expect(bar.enabled).toBe(true);
    if (bar.enabled) {
      expect(bar.drinks).toHaveLength(28);
      expect(bar.reward_today).toBe(true);
    }
    expect(await (await router.handle("/api/letters")).json()).toEqual({ letters: [] });
  });

  it("supports full cycles CRUD & validation errors over HTTP routes", async () => {
    const initial = (await (await router.handle("/api/cycles")).json()) as CyclesView;
    expect(initial.enabled).toBe(true);
    if (!initial.enabled) throw new Error("expected enabled");
    expect(initial.today).toBe("2026-12-30");
    expect(initial.characters).toHaveLength(29);

    // Future date rejected with 422 reason: "future"
    const futureRes = await router.handle("/api/cycles/mano/records", {
      method: "POST",
      body: JSON.stringify({ first_day: "2026-12-31", days: 5 }),
    });
    expect(futureRes.status).toBe(422);
    expect(await futureRes.json()).toMatchObject({ reason: "future" });

    // Out-of-bounds days rejected with 422 reason: "days"
    const badDaysRes = await router.handle("/api/cycles/mano/records", {
      method: "POST",
      body: JSON.stringify({ first_day: "2026-12-01", days: 11 }),
    });
    expect(badDaysRes.status).toBe(422);
    expect(await badDaysRes.json()).toMatchObject({ reason: "days" });

    // Add valid record
    const addRes = await router.handle("/api/cycles/mano/records", {
      method: "POST",
      body: JSON.stringify({ first_day: "2026-12-01", days: 5 }),
    });
    expect(addRes.status).toBe(200);
    const her1 = (await addRes.json()) as Her;
    expect(her1.records).toHaveLength(1);
    expect(her1.estimate?.cycle).toBe(28);
    expect(her1.estimate?.today).toEqual({ kind: "estimated" });

    // Overlapping record rejected with 422 reason: "overlap"
    const overlapRes = await router.handle("/api/cycles/mano/records", {
      method: "POST",
      body: JSON.stringify({ first_day: "2026-12-04", days: 4 }),
    });
    expect(overlapRes.status).toBe(422);
    expect(await overlapRes.json()).toMatchObject({
      reason: "overlap",
      overlapping: her1.records[0],
    });

    // Update record
    const recId = her1.records[0].id;
    const putRes = await router.handle(`/api/cycles/records/${recId}`, {
      method: "PUT",
      body: JSON.stringify({ first_day: "2026-11-28", days: 6 }),
    });
    expect(putRes.status).toBe(200);
    const her2 = (await putRes.json()) as Her;
    expect(her2.records[0]).toEqual({ id: recId, first_day: "2026-11-28", days: 6 });

    // Delete record
    const delRes = await router.handle(`/api/cycles/records/${recId}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    const her3 = (await delRes.json()) as Her;
    expect(her3.records).toEqual([]);
    expect(her3.estimate).toBeNull();
  });

  it("integrates turns with affinity, achievements, read-aloud TTS proxy, key checks, stats, and full reset", async () => {
    const conv = (await (
      await router.handle("/api/conversations", {
        method: "POST",
        body: JSON.stringify({ character_id: "mano" }),
      })
    ).json()) as Conversation;

    // Take 10 turns -> 1st turn shows positive affinity cue; 10th unlocks `turns` stage 1
    let lastDone: Extract<TurnEvent, { type: "done" }> | null = null;
    for (let i = 0; i < 10; i++) {
      const turnRes = await router.handle(`/api/conversations/${conv.id}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-timezone": "Asia/Shanghai" },
        body: JSON.stringify({ text: `第 ${i + 1} 句话` }),
      });
      expect(turnRes.status).toBe(200);
      expect(isLocalSseResponse<TurnEvent>(turnRes)).toBe(true);
      for await (const ev of turnRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
        if (ev.type === "done") lastDone = ev;
      }
    }

    expect(lastDone).not.toBeNull();
    expect(lastDone!.affinity).toEqual({ tier: "trust", cooldown_until: null });
    expect(lastDone!.rewarded).not.toBeNull();
    expect(lastDone!.rewarded!.achievements).toEqual([
      { achievement: "turns", character_id: "mano", stage: 1, draws: 1 },
    ]);

    // Character affinity & achievements endpoints match
    const affRes = (await (
      await router.handle("/api/characters/mano/affinity")
    ).json()) as AffinityStatus;
    expect(affRes).toEqual({ tier: "trust", cooldown_until: null });

    const achRes = (await (
      await router.handle("/api/characters/mano/achievements")
    ).json()) as HerAchievements;
    expect(achRes.achievements[0].id).toBe("turns");
    expect(achRes.achievements[0].progress).toBe(10);
    expect(achRes.achievements[0].stages[0].unlocked_at).not.toBeNull();

    // Read-aloud: missing TTS key -> 422 code "own_key"
    const replyMsgId = lastDone!.message.id;
    const noTtsKey = await router.handle(
      `/api/conversations/${conv.id}/messages/${replyMsgId}/read-aloud`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(noTtsKey.status).toBe(422);
    expect(await noTtsKey.json()).toEqual({
      detail: "请先在「设置 → 自带密钥」填写 Fish Audio 语音合成密钥",
      code: "own_key",
    });

    // Read-aloud: with TTS key -> 200 audio/mpeg binary ArrayBuffer
    const ttsOk = await router.handle(
      `/api/conversations/${conv.id}/messages/${replyMsgId}/read-aloud`,
      {
        method: "POST",
        body: JSON.stringify({
          own_keys: { tts: { api_key: "fish-test-secret-key", model: "s3-pro-free" } },
        }),
      },
    );
    expect(ttsOk.status).toBe(200);
    expect(ttsOk.headers.get("content-type")).toBe("audio/mpeg");
    const audioBuf = await ttsOk.arrayBuffer();
    expect(new Uint8Array(audioBuf)).toEqual(new Uint8Array([0x49, 0x44, 0x33, 0x04]));

    // TTS & Soniox STT key checks
    const ttsCheck = await router.handle("/api/account/keys/tts/check", {
      method: "POST",
      body: JSON.stringify({ api_key: "fish-test-secret-key", model: "s3-pro-free" }),
    });
    expect(ttsCheck.status).toBe(200);
    expect(await ttsCheck.json()).toEqual({});

    const sonioxCheck = await router.handle("/api/account/keys/stt/check", {
      method: "POST",
      body: JSON.stringify({ api_key: "soniox-test-secret-key", provider: "soniox" }),
    });
    expect(sonioxCheck.status).toBe(200);
    expect(await sonioxCheck.json()).toEqual({ region: null });

    // Bailian STT key check with mocked WebSocket accepting Singapore region
    class MockBailianWs {
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      private readonly url: string;
      constructor(url: string) {
        this.url = url;
        queueMicrotask(() => {
          if (this.url.includes("dashscope-intl")) {
            this.onopen?.();
          } else {
            this.onclose?.({ code: 4001 });
          }
        });
      }
      send(raw: string) {
        const parsed = JSON.parse(raw) as { header?: { action?: string } };
        if (parsed.header?.action === "run-task") {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({ header: { event: "task-started" } }),
            });
          });
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    const bailianRouter = new LocalRouter({
      store,
      engine: new LocalConversationEngine({
        store,
        getSettings: () => settings,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketImpl: MockBailianWs as unknown as typeof WebSocket,
      now: () => fixedNow,
    });
    const bailianCheck = await bailianRouter.handle("/api/account/keys/stt/check", {
      method: "POST",
      body: JSON.stringify({ api_key: "sk-bailian-test-key", provider: "bailian" }),
    });
    expect(bailianCheck.status).toBe(200);
    expect(await bailianCheck.json()).toEqual({ region: "singapore" });

    // Gifts via HTTP + call session -> verify Stats aggregation
    const giftsState = (await (await router.handle("/api/gifts")).json()) as GiftState;
    expect(giftsState.draws).toBe(4); // 3 starter + 1 from turns stage 1
    const drawRes = (await (
      await router.handle("/api/gifts/draws", {
        method: "POST",
        body: JSON.stringify({ all: true }),
      })
    ).json()) as DrawResult;
    expect(drawRes.drawn).toHaveLength(4);

    // Ensure a known liked gift of mano is in inventory and give it via HTTP
    const mano = getBundledCharacter("mano")!;
    const likedGiftId = mano.liked_gifts[0];
    store.getDatabase().run(
      `INSERT INTO gift_inventory (gift_id, count) VALUES (?, 2)
       ON CONFLICT(gift_id) DO UPDATE SET count = count + 2`,
      [likedGiftId],
    );
    const giveRes = (await (
      await router.handle("/api/characters/mano/gifts", {
        method: "POST",
        body: JSON.stringify({ gift_id: likedGiftId }),
      })
    ).json()) as Given;
    expect(giveRes.conversation_id).toBe(conv.id);

    await store.recordCallSession("mano", 185, fixedNow.toISOString());
    // Add an older call 45 days ago to verify `30d` vs `all` filtering
    await store.recordCallSession("hiori", 300, "2026-11-10T06:00:00.000Z");

    const stats30d = (await (
      await router.handle("/api/stats?range=30d", {
        headers: { "x-timezone": "Asia/Shanghai" },
      })
    ).json()) as Stats;
    const statsAll = computeLocalStats(store, "all", "Asia/Shanghai", fixedNow);

    expect(stats30d.range.span).toBe("30d");
    expect(stats30d.range.turns).toBe(10);
    expect(stats30d.range.calls).toEqual({ count: 1, seconds: 185 });
    expect(statsAll.range.calls).toEqual({ count: 2, seconds: 485 });
    expect(stats30d.range.gifts).toEqual({
      given: 1,
      liked: 1,
      most: { character_id: "mano", given: 1 },
    });
    expect(stats30d.visits).toEqual({ current: 1, longest: 1 });
    expect(stats30d.all_hours).toHaveLength(24);
    expect(stats30d.all_hours[14]).toBe(11); // 10 turns + 1 gift at 14:00 CST
    // 2026-12-30 is Wednesday -> weekdayMondayZero = 2 -> 52*7 + 3 = 367 cells
    expect(stats30d.heatmap.counts).toHaveLength(367);
    expect(stats30d.heatmap.counts[stats30d.heatmap.counts.length - 1]).toBe(11);
    // All 29 characters grouped across 5 tiers
    expect(stats30d.affinity).toHaveLength(5);
    const totalGrouped = stats30d.affinity!.reduce((sum, g) => sum + g.characters.length, 0);
    expect(totalGrouped).toBe(listBundledCharacters().length);
    expect(stats30d.achievements!.stages).toBeGreaterThanOrEqual(2);

    // Account deletion requires confirm: true and wipes all local user tables
    const unconfirmed = await router.handle("/api/account/delete", {
      method: "POST",
      body: JSON.stringify({ confirm: false }),
    });
    expect(unconfirmed.status).toBe(422);

    const confirmed = await router.handle("/api/account/delete", {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    });
    expect(confirmed.status).toBe(204);

    expect(store.listLatestConversations()).toEqual([]);
    const statsAfterWipe = (await (await router.handle("/api/stats?range=all")).json()) as Stats;
    expect(statsAfterWipe.range.turns).toBe(0);
    expect(statsAfterWipe.range.calls).toEqual({ count: 0, seconds: 0 });
    expect(statsAfterWipe.range.gifts?.given).toBe(0);
    expect(statsAfterWipe.achievements).toEqual({ stages: 0, complete: 0 });
  });

  it("enforces cooldown refusal on turns, opens a fresh conversation for gifts after ended chat, and covers catalog/resets/401 key errors", async () => {
    // Catalog via HTTP
    const catalogRes = await router.handle("/api/gifts/catalog");
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as GiftInfo[];
    expect(catalog).toHaveLength(20);

    // Cooldown blocks text turns with 409 + cooldown_until
    const conv1 = (await (
      await router.handle("/api/conversations", {
        method: "POST",
        body: JSON.stringify({ character_id: "mano" }),
      })
    ).json()) as Conversation;
    await adjustAffinity(store, "mano", -50, { now: fixedNow });

    const cooledTurn = await router.handle(`/api/conversations/${conv1.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "真乃还在生气吗" }),
    });
    expect(cooledTurn.status).toBe(409);
    const cooledBody = (await cooledTurn.json()) as { cooldown_until: string | null };
    expect(cooledBody.cooldown_until).toBeTruthy();

    // Reset card via HTTP restores mano from cooldown
    store.getDatabase().run(
      `INSERT INTO gift_wallet (id, draws, reset_cards, last_daily_day, rewarded_at)
       VALUES (1, 3, 1, '2026-12-30', NULL)
       ON CONFLICT(id) DO UPDATE SET reset_cards = 1`,
    );
    const resetHttp = await router.handle("/api/gifts/resets", { method: "POST" });
    expect(resetHttp.status).toBe(200);
    expect(await resetHttp.json()).toEqual({ brought_back: ["mano"], reset_cards: 0 });

    // No reset cards left -> 409
    const resetAgain = await router.handle("/api/gifts/resets", { method: "POST" });
    expect(resetAgain.status).toBe(409);

    // Giving a gift when current conversation is ended opens a new active conversation
    await store.appendConversationEvent(conv1.id, "ended", {}, fixedNow.toISOString());
    const giftId = catalog[0].id;
    store.getDatabase().run(
      `INSERT INTO gift_inventory (gift_id, count) VALUES (?, 1)
       ON CONFLICT(gift_id) DO UPDATE SET count = 1`,
      [giftId],
    );
    const givenAfterEnd = (await (
      await router.handle("/api/characters/mano/gifts", {
        method: "POST",
        body: JSON.stringify({ gift_id: giftId }),
      })
    ).json()) as Given;
    expect(givenAfterEnd.conversation_id).not.toBe(conv1.id);
    expect(store.listMessages(givenAfterEnd.conversation_id)).toHaveLength(1);

    // Fish Audio 401 on TTS check maps to 422 own_key (never 401)
    fetchMock.mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));
    const badTts = await router.handle("/api/account/keys/tts/check", {
      method: "POST",
      body: JSON.stringify({ api_key: "fish-bad-key", model: "s3-pro-free" }),
    });
    expect(badTts.status).toBe(422);
    expect(await badTts.json()).toMatchObject({ code: "own_key" });
  });

  it("aligns computeLocalStats with upstream: counts imported package gift events and excludes deleted conversations' gifts & calls", async () => {
    const mano = getBundledCharacter("mano")!;
    const hiori = getBundledCharacter("hiori")!;
    const manoLikedGift = mano.liked_gifts[0];
    const catalog = getGiftCatalogInfo();
    const manoUnlikedGift = catalog.find((g) => !mano.liked_gifts.includes(g.id))!.id;

    // 1. Import a historical conversation containing 2 gift events (1 liked, 1 unliked) + 1 call
    //    Notice: dataPackage import writes `conversation_events` & `local_call_log`, NOT `gift_history`.
    const pkgBytes = zipSync({
      "manifest.json": [
        strToU8(
          JSON.stringify({
            format: 5,
            exported_at: "2026-12-20T06:00:00.000000+00:00",
            categories: ["conversations"],
            counts: { conversations: 1 },
          }),
        ),
        { level: 0 },
      ],
      "data.json": [
        strToU8(
          JSON.stringify({
            conversations: [
              {
                id: "imported_hiori_conv",
                character_id: hiori.id,
                character_name: hiori.name,
                created_at: "2026-12-10T04:00:00.000000+00:00",
                title: "导入的历史对话",
                messages: [
                  {
                    role: "user",
                    text: "早安灯织",
                    ja: null,
                    zh: null,
                    segments: [],
                    created_at: "2026-12-10T04:01:00.000000+00:00",
                    affinity: null,
                    hurt: null,
                    out_of_line: null,
                  },
                ],
                events: [
                  {
                    kind: "gift",
                    created_at: "2026-12-10T04:05:00.000000+00:00",
                    affinity: null,
                    gift_id: hiori.liked_gifts[0],
                    liked: true,
                    first_day: null,
                    days_ago: null,
                  },
                  {
                    kind: "gift",
                    created_at: "2026-12-10T04:06:00.000000+00:00",
                    affinity: null,
                    gift_id: manoUnlikedGift,
                    liked: false,
                    first_day: null,
                    days_ago: null,
                  },
                ],
                calls: [
                  {
                    connected_at: "2026-12-10T05:00:00.000000+00:00",
                    duration_s: 210,
                  },
                ],
                reach_outs: [],
              },
            ],
          }),
        ),
        { level: 6 },
      ],
    });

    await importLocalDataPackage(store, pkgBytes, ["conversations"], {
      deviceTimeZone: "Asia/Shanghai",
      now: fixedNow,
    });

    // Confirm gift_history is still empty yet imported gift events are counted in stats!
    expect(store.getDatabase().all(`SELECT * FROM gift_history`)).toHaveLength(0);
    const statsImported = computeLocalStats(store, "all", "Asia/Shanghai", fixedNow);
    expect(statsImported.range.turns).toBe(1);
    expect(statsImported.range.gifts).toEqual({
      given: 2,
      liked: 1,
      most: { character_id: hiori.id, given: 2 },
    });
    expect(statsImported.range.calls).toEqual({ count: 1, seconds: 210 });
    expect(statsImported.range.characters.find((c) => c.character_id === hiori.id)).toMatchObject({
      turns: 1,
      call_seconds: 210,
    });

    // 2. Seed two local conversations for mano: oldConv (with message, gift via giveGift, and call)
    //    and curConv (with message and call), plus a legacy NULL-conversation call.
    const oldConv = await store.createConversation(mano.id);
    await store.appendUserMessage(oldConv.id, "旧对话消息", "2026-12-20T04:00:00.000Z");
    store.getDatabase().run(
      `INSERT INTO gift_inventory (gift_id, count) VALUES (?, 2)
       ON CONFLICT(gift_id) DO UPDATE SET count = count + 2`,
      [manoLikedGift],
    );
    await giveGift(store, mano.id, manoLikedGift, {
      deviceTimeZone: "Asia/Shanghai",
      now: new Date("2026-12-20T04:05:00.000Z"),
    });
    await store.recordCallSession(mano.id, 150, "2026-12-20T05:00:00.000Z", oldConv.id);

    // Create a newer current conversation for mano so oldConv becomes deletable
    const curConv = await store.createConversation(mano.id);
    store.getDatabase().run(
      `UPDATE conversations SET created_at = '2026-12-28T04:00:00.000Z', updated_at = '2026-12-28T04:00:00.000Z' WHERE id = ?`,
      [curConv.id],
    );
    store.getDatabase().run(
      `UPDATE conversations SET created_at = '2026-12-20T04:00:00.000Z', updated_at = '2026-12-20T04:05:00.000Z' WHERE id = ?`,
      [oldConv.id],
    );
    await store.appendUserMessage(curConv.id, "当前对话消息", "2026-12-28T04:00:00.000Z");
    await store.recordCallSession(mano.id, 90, "2026-12-28T05:00:00.000Z", curConv.id);
    // Legacy call without conversation_id (v2/v3 compatibility)
    await store.recordCallSession(mano.id, 40, "2026-12-22T05:00:00.000Z", null);
    // Orphan call pointing to a nonexistent conversation id must be excluded by EXISTS guard
    store.getDatabase().run(
      `INSERT INTO local_call_log (character_id, conversation_id, seconds, created_at)
       VALUES (?, 'ghost_deleted_conv_id', 999, '2026-12-21T05:00:00.000Z')`,
      [mano.id],
    );

    const beforeDelete = computeLocalStats(store, "all", "Asia/Shanghai", fixedNow);
    expect(beforeDelete.range.turns).toBe(3); // hiori(1) + oldConv(1) + curConv(1)
    expect(beforeDelete.range.gifts).toEqual({
      given: 3, // hiori(2) + oldConv(1)
      liked: 2, // hiori(1) + oldConv(1)
      most: { character_id: hiori.id, given: 2 },
    });
    // Excludes 999s orphan call; keeps hiori(210) + oldConv(150) + curConv(90) + legacyNull(40) = 490
    expect(beforeDelete.range.calls).toEqual({ count: 4, seconds: 490 });

    // Delete oldConv -> its message, gift event, and call disappear from stats even though gift_history still has the old row
    expect(await store.deleteConversation(oldConv.id)).toBe("deleted");
    expect(store.getDatabase().all(`SELECT * FROM gift_history`)).toHaveLength(1);

    const afterDelete = computeLocalStats(store, "all", "Asia/Shanghai", fixedNow);
    expect(afterDelete.range.turns).toBe(2); // hiori(1) + curConv(1)
    expect(afterDelete.range.gifts).toEqual({
      given: 2, // only hiori's 2 imported gifts remain; mano's deleted conv gift is gone!
      liked: 1,
      most: { character_id: hiori.id, given: 2 },
    });
    // hiori(210) + curConv(90) + legacyNull(40) = 340
    expect(afterDelete.range.calls).toEqual({ count: 3, seconds: 340 });
    expect(afterDelete.range.characters.find((c) => c.character_id === mano.id)).toMatchObject({
      turns: 1,
      call_seconds: 130,
    });
  });
});
