import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import { adjustAffinity } from "@mobile/engine/gameplay/affinity";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";
import {
  computeDueTime,
  countReachOutsToday,
  DEFAULT_REACH_OUTS_PER_DAY,
  getLatestReachOutForConversation,
  getReachOutById,
  hasUnseenReachOut,
  isNightInZone,
  isReachOutsEnabled,
  listReachOutsForConversation,
  markConversationReachOutsSeen,
  maybeTriggerLocalReachOut,
  pickDueReachOutCandidate,
  REACH_OUT_INTERVALS_HOURS,
  REACH_OUT_RULES,
  setReachOutsEnabled,
  toApiReachOut,
  WANTS_TO_REACH_OUT,
} from "@mobile/engine/reachOuts/reachOuts";

const encoder = new TextEncoder();

function makeSettings(): LocalLlmSettings {
  return {
    chat: {
      providerId: "openai",
      protocol: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test-key-12345678",
      model: "gpt-test",
    },
  };
}

function makeSseResponse(chunks: string[]): Response {
  const frames = [
    ...chunks.map(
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

async function seedConversationWithTurn(
  store: LocalStore,
  characterId: string,
  contactAtIso: string,
): Promise<string> {
  const conv = await store.createConversation(characterId);
  await store.appendTurnMessages(conv.id, {
    userText: "今天练习辛苦啦",
    userCreatedAt: contactAtIso,
    reply: {
      ja: "ありがとうございます、プロデューサーさん！",
      zh: "谢谢你，制作人！",
      segments: [
        { ja: "ありがとうございます、プロデューサーさん！", zh: "谢谢你，制作人！" },
      ],
      rawContent:
        "<ja>ありがとうございます、プロデューサーさん！</ja><zh>谢谢你，制作人！</zh>",
      createdAt: contactAtIso,
    },
  });
  return conv.id;
}

describe("Reach-outs engine — switch, storage & seen state", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("defaults reach_outs_enabled to true and toggles cleanly", async () => {
    expect(isReachOutsEnabled(store)).toBe(true);
    await setReachOutsEnabled(store, false);
    expect(isReachOutsEnabled(store)).toBe(false);
    await setReachOutsEnabled(store, true);
    expect(isReachOutsEnabled(store)).toBe(true);
  });

  it("reads reach-outs in chronological order, supports getReachOutById, and clears unseen badges", async () => {
    const conv = await store.createConversation("mano");
    const db = store.getDatabase();

    db.run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
       VALUES (?, 'mano', 'おはよう', '早安', ?, '<ja>[happily] おはよう</ja><zh>早安</zh>', 0, '2026-05-01T01:00:00.000Z')`,
      [conv.id, JSON.stringify([{ ja: "おはよう", zh: "早安" }])],
    );
    db.run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
       VALUES (?, 'mano', '元気？', '还好吗？', ?, '<ja>元気？</ja><zh>还好吗？</zh>', 0, '2026-05-02T01:00:00.000Z')`,
      [conv.id, JSON.stringify([{ ja: "元気？", zh: "还好吗？" }])],
    );

    const list = listReachOutsForConversation(store, conv.id);
    expect(list).toHaveLength(2);
    expect(list[0].ja).toBe("おはよう");
    expect(list[1].ja).toBe("元気？");
    expect(hasUnseenReachOut(store, conv.id)).toBe(true);

    const fetched = getReachOutById(store, conv.id, list[0].id);
    expect(fetched).not.toBeNull();
    expect(fetched!.raw_content).toBe("<ja>[happily] おはよう</ja><zh>早安</zh>");
    expect(getReachOutById(store, "other-conv", list[0].id)).toBeNull();

    const latest = getLatestReachOutForConversation(store, conv.id);
    expect(latest?.id).toBe(list[1].id);
    expect(toApiReachOut(fetched!).type).toBe("reach_out");

    // Partial mark seen up to first reach-out keeps unseen badge true
    await markConversationReachOutsSeen(store, conv.id, list[0].id);
    expect(hasUnseenReachOut(store, conv.id)).toBe(true);
    expect(getReachOutById(store, conv.id, list[0].id)?.seen).toBe(true);
    expect(getReachOutById(store, conv.id, list[1].id)?.seen).toBe(false);

    // Full mark seen clears red dot
    await markConversationReachOutsSeen(store, conv.id);
    expect(hasUnseenReachOut(store, conv.id)).toBe(false);
  });
});

describe("Reach-outs engine — tier cooldowns, quiet hours, daily cap & candidate selection", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("computes tier intervals strictly within [3–6h], [8–16h], [20–36h] and defers quiet hours (22:00–08:00) to 08:00–10:00", () => {
    const tz = "Asia/Shanghai";

    // Contact at 08:00 Beijing -> intimate due is 11:00–14:00 (strictly daytime)
    const morningContact = new Date("2026-05-10T08:00:00+08:00");
    for (let s = 0; s < 30; s += 1) {
      const due = computeDueTime("mano", "intimate", morningContact, tz, s);
      const diffHours = (due.getTime() - morningContact.getTime()) / 3_600_000;
      expect(diffHours).toBeGreaterThanOrEqual(REACH_OUT_INTERVALS_HOURS.intimate[0]);
      expect(diffHours).toBeLessThan(REACH_OUT_INTERVALS_HOURS.intimate[1]);
      expect(isNightInZone(due, tz)).toBe(false);
    }

    // Contact at 05:00 Beijing -> close (+8–16h = 13:00–21:00, strictly daytime)
    const dawnContact = new Date("2026-05-10T05:00:00+08:00");
    for (let s = 0; s < 30; s += 1) {
      const due = computeDueTime("hiori", "close", dawnContact, tz, s);
      const diffHours = (due.getTime() - dawnContact.getTime()) / 3_600_000;
      expect(diffHours).toBeGreaterThanOrEqual(REACH_OUT_INTERVALS_HOURS.close[0]);
      expect(diffHours).toBeLessThan(REACH_OUT_INTERVALS_HOURS.close[1]);
    }

    // Contact at 20:00 Beijing with intimate (+3–6h = 23:00–02:00 -> quiet hours!)
    // Must ALWAYS defer to next morning 08:00–10:00 Beijing (2026-05-11)
    const eveningContact = new Date("2026-05-10T20:00:00+08:00");
    for (let s = 0; s < 30; s += 1) {
      const due = computeDueTime("meguru", "intimate", eveningContact, tz, s);
      const parts = getZonedDateTimeParts(due, tz);
      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(5);
      expect(parts.day).toBe(11);
      expect(parts.hour).toBeGreaterThanOrEqual(8);
      expect(parts.hour).toBeLessThan(10);
    }

    // Contact at 20:00 Beijing with trust (+20–36h): some land next day 16:00–21:59, others land 22:00–07:59 -> deferred to 08:00–10:00
    for (let s = 0; s < 30; s += 1) {
      const due = computeDueTime("kogane", "trust", eveningContact, tz, s);
      expect(isNightInZone(due, tz)).toBe(false);
      const diffHours = (due.getTime() - eveningContact.getTime()) / 3_600_000;
      expect(diffHours).toBeGreaterThanOrEqual(REACH_OUT_INTERVALS_HOURS.trust[0]);
    }

    // Deterministic for same seed
    expect(
      computeDueTime("mano", "intimate", eveningContact, tz, "fixed").toISOString(),
    ).toBe(computeDueTime("mano", "intimate", eveningContact, tz, "fixed").toISOString());
  });

  it("filters out cold/distant/cooling, >7d expired, already-reached-out, ended, and empty conversations", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T09:00:00+08:00";
    const now = new Date("2026-05-12T12:00:00+08:00"); // 51 hours later (well past trust max 36h)

    // 1. Empty conversation (no turns) -> excluded
    await store.createConversation("mano");

    // 2. Distant character (score = 25 at `now`) -> excluded
    await seedConversationWithTurn(store, "hiori", contactAt);
    await adjustAffinity(store, "hiori", -25, { now }); // 50 -> 25 (distant)

    // 2b. Cold non-cooling character (score = 15 at `now`) -> excluded
    await seedConversationWithTurn(store, "kiriko", contactAt);
    await adjustAffinity(store, "kiriko", -35, { now }); // 50 -> 15 (cold, not cooling)

    // 3. Cold + cooling character (score = 0 at `now`) -> excluded
    await seedConversationWithTurn(store, "meguru", contactAt);
    await adjustAffinity(store, "meguru", -50, { now }); // hits 0 -> cooling at `now`

    // 4. Ended conversation -> excluded
    const endedId = await seedConversationWithTurn(store, "kogane", contactAt);
    await store.appendConversationEvent(endedId, "ended", {}, contactAt);

    // 5. Over 7-day window -> excluded
    await seedConversationWithTurn(store, "mamimi", "2026-05-01T09:00:00+08:00");

    // 6. Already reached out since last contact -> excluded
    const reachedId = await seedConversationWithTurn(store, "sakuya", contactAt);
    store.getDatabase().run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
       VALUES (?, 'sakuya', 'hi', '嗨', '[]', NULL, 0, '2026-05-11T15:00:00+08:00')`,
      [reachedId],
    );

    expect(pickDueReachOutCandidate(store, tz, now)).toBeNull();

    // 7. Add an eligible trust character (default score 50) -> picked!
    const okId = await seedConversationWithTurn(store, "yuika", contactAt);
    const picked = pickDueReachOutCandidate(store, tz, now);
    expect(picked).not.toBeNull();
    expect(picked!.characterId).toBe("yuika");
    expect(picked!.conversationId).toBe(okId);
    expect(picked!.tier).toBe("trust");

    // Disabled switch -> returns null
    await setReachOutsEnabled(store, false);
    expect(pickDueReachOutCandidate(store, tz, now)).toBeNull();
  });

  it("picks the earliest due candidate across multiple eligible characters", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";

    // mano is intimate (3–6h -> due 11:00–14:00), hiori is close (8–16h -> due 16:00–00:00)
    await seedConversationWithTurn(store, "mano", contactAt);
    await seedConversationWithTurn(store, "hiori", contactAt);
    await adjustAffinity(store, "mano", 40, { now: new Date(contactAt) }); // 50 -> 90 (intimate)
    await adjustAffinity(store, "hiori", 20, { now: new Date(contactAt) }); // 50 -> 70 (close)

    const later = new Date("2026-05-11T15:00:00+08:00");
    const candidate = pickDueReachOutCandidate(store, tz, later);
    expect(candidate?.characterId).toBe("mano");
    expect(candidate?.tier).toBe("intimate");
  });

  it("defers a daytime-due candidate when checked during quiet hours (22:00–08:00) to next morning 08:00–10:00", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";
    await seedConversationWithTurn(store, "mano", contactAt);
    await adjustAffinity(store, "mano", 40, { now: new Date(contactAt) }); // intimate: due ~11:00–14:00

    // Checked at 23:00 (night quiet hours): must return null and persist deferred morning due_at
    const nightCheck = new Date("2026-05-10T23:00:00+08:00");
    expect(pickDueReachOutCandidate(store, tz, nightCheck)).toBeNull();

    const row = store
      .getDatabase()
      .get<{ due_at: string }>(
        `SELECT due_at FROM reach_out_schedules WHERE character_id = 'mano'`,
      );
    expect(row).not.toBeNull();
    const deferredParts = getZonedDateTimeParts(new Date(row!.due_at), tz);
    expect(deferredParts.day).toBe(11);
    expect(deferredParts.hour).toBeGreaterThanOrEqual(8);
    expect(deferredParts.hour).toBeLessThan(10);

    // At 07:55 next morning: still quiet hours -> null
    expect(
      pickDueReachOutCandidate(store, tz, new Date("2026-05-11T07:55:00+08:00")),
    ).toBeNull();

    // At 10:05 next morning: past deferred morning window -> triggered!
    const morningCandidate = pickDueReachOutCandidate(
      store,
      tz,
      new Date("2026-05-11T10:05:00+08:00"),
    );
    expect(morningCandidate?.characterId).toBe("mano");
  });

  it("enforces the global daily cap (DEFAULT_REACH_OUTS_PER_DAY = 3) per producer local day", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";
    const nowDay1 = new Date("2026-05-11T15:00:00+08:00");

    // Seed 4 eligible characters
    const ids = ["mano", "hiori", "meguru", "kogane"];
    const convs: Record<string, string> = {};
    for (const id of ids) {
      convs[id] = await seedConversationWithTurn(store, id, contactAt);
      await adjustAffinity(store, id, 40, { now: new Date(contactAt) });
    }

    // Record 3 reach-outs today for mano, hiori, meguru
    const db = store.getDatabase();
    for (const id of ["mano", "hiori", "meguru"]) {
      db.run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
         VALUES (?, ?, 'こんにちは', '你好', '[]', NULL, 0, ?)`,
        [convs[id], id, new Date("2026-05-11T10:00:00+08:00").toISOString()],
      );
    }

    expect(DEFAULT_REACH_OUTS_PER_DAY).toBe(3);
    expect(countReachOutsToday(store, tz, nowDay1)).toBe(3);

    // 4th character (kogane) is blocked by daily global cap on May 11
    expect(pickDueReachOutCandidate(store, tz, nowDay1)).toBeNull();

    // Next producer day (May 12 09:00 Beijing) resets daily quota -> kogane is picked!
    const nowDay2 = new Date("2026-05-12T09:00:00+08:00");
    expect(countReachOutsToday(store, tz, nowDay2)).toBe(0);
    expect(pickDueReachOutCandidate(store, tz, nowDay2)?.characterId).toBe("kogane");
  });
});

describe("Reach-outs engine — maybeTriggerLocalReachOut generation, single-flight & race safety", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("generates and persists a reach-out with proper prompt, updates conversation timestamp, and invokes callbacks", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";
    const now = new Date("2026-05-10T15:00:00+08:00");
    const convId = await seedConversationWithTurn(store, "mano", contactAt);
    await adjustAffinity(store, "mano", 40, { now: new Date(contactAt) });

    let capturedBody: { messages?: Array<{ role: string; content: string }> } | null = null;
    const fetchMock: typeof fetch = vi.fn(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return makeSseResponse([
        "<ja>[happily] プロデューサーさん、さっきレッスンが終わったよ！</ja>",
        "<zh>制作人，刚才训练结束了哦！</zh>",
        "<ja>今日、少しだけ時間あるかな？</ja>",
        "<zh>今天稍微有点时间吗？</zh>",
      ]);
    });

    const serviceStatusCalls: Array<[string, boolean]> = [];
    const generated: number[] = [];

    const record = await maybeTriggerLocalReachOut({
      store,
      settings: makeSettings(),
      timezone: tz,
      now,
      fetchImpl: fetchMock,
      recordServiceStatus: (svc, ok) => serviceStatusCalls.push([svc, ok]),
      onGenerated: (r) => {
        generated.push(r.id);
      },
    });

    expect(record).not.toBeNull();
    expect(record!.conversation_id).toBe(convId);
    expect(record!.character_id).toBe("mano");
    expect(record!.seen).toBe(false);
    expect(record!.segments).toHaveLength(2);
    // Display ja has delivery cue stripped, raw_content keeps `[happily]` for TTS
    expect(record!.ja).toBe("プロデューサーさん、さっきレッスンが終わったよ！\n今日、少しだけ時間あるかな？");
    expect(record!.zh).toBe("制作人，刚才训练结束了哦！\n今天稍微有点时间吗？");
    expect(record!.raw_content).toContain("[happily]");
    expect(hasUnseenReachOut(store, convId)).toBe(true);
    expect(generated).toEqual([record!.id]);
    expect(serviceStatusCalls).toEqual([["chat_llm", true]]);

    // Verify prompt payload contains REACH_OUT_RULES and pseudo-user prompt
    const sentMessages = capturedBody!.messages!;
    expect(sentMessages[sentMessages.length - 1]).toEqual({
      role: "user",
      content: WANTS_TO_REACH_OUT,
    });
    const dynamicSys = sentMessages[sentMessages.length - 2];
    expect(dynamicSys.role).toBe("system");
    expect(dynamicSys.content).toContain(REACH_OUT_RULES);

    // Conversation updated_at was bumped
    const updatedRow = store
      .getDatabase()
      .get<{ updated_at: string }>(`SELECT updated_at FROM conversations WHERE id = ?`, [convId]);
    expect(updatedRow?.updated_at).toBe(now.toISOString());

    // Opening conversation messages and clearing unseen badge works
    await markConversationReachOutsSeen(store, convId);
    expect(hasUnseenReachOut(store, convId)).toBe(false);
  });

  it("prevents concurrent re-entry via single-flight lock", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";
    const now = new Date("2026-05-10T15:00:00+08:00");
    await seedConversationWithTurn(store, "mano", contactAt);
    await adjustAffinity(store, "mano", 40, { now: new Date(contactAt) });

    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const fetchMock: typeof fetch = vi.fn(async () => {
      await gate;
      return makeSseResponse(["<ja>やっほー</ja><zh>呀吼</zh>"]);
    });

    const firstPromise = maybeTriggerLocalReachOut({
      store,
      settings: makeSettings(),
      timezone: tz,
      now,
      fetchImpl: fetchMock,
    });
    const secondPromise = maybeTriggerLocalReachOut({
      store,
      settings: makeSettings(),
      timezone: tz,
      now,
      fetchImpl: fetchMock,
    });

    // Second concurrent call exits immediately with null
    expect(await secondPromise).toBeNull();
    releaseFetch();
    const first = await firstPromise;
    expect(first).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("discards generated reach-out on race when user sends a new message mid-flight", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";
    const now = new Date("2026-05-10T15:00:00+08:00");
    const convId = await seedConversationWithTurn(store, "mano", contactAt);
    await adjustAffinity(store, "mano", 40, { now: new Date(contactAt) });

    const fetchMock: typeof fetch = vi.fn(async () => {
      // Simulate user sending a new message while reach-out LLM request is in flight!
      await store.appendUserMessage(convId, "真乃我来啦", "2026-05-10T14:59:55+08:00");
      return makeSseResponse(["<ja>おつかれさま</ja><zh>辛苦啦</zh>"]);
    });

    const onGenerated = vi.fn();
    const res = await maybeTriggerLocalReachOut({
      store,
      settings: makeSettings(),
      timezone: tz,
      now,
      fetchImpl: fetchMock,
      onGenerated,
    });

    expect(res).toBeNull();
    expect(onGenerated).not.toHaveBeenCalled();
    expect(listReachOutsForConversation(store, convId)).toEqual([]);
  });

  it("defers due_at forward when LLM fails or returns empty reply", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";
    const now = new Date("2026-05-10T15:00:00+08:00");
    const convId = await seedConversationWithTurn(store, "mano", contactAt);
    await adjustAffinity(store, "mano", 40, { now: new Date(contactAt) });

    const statusEvents: Array<[string, boolean]> = [];
    const failingFetch: typeof fetch = vi.fn(async () => {
      throw new Error("network down");
    });

    const res = await maybeTriggerLocalReachOut({
      store,
      settings: makeSettings(),
      timezone: tz,
      now,
      fetchImpl: failingFetch,
      recordServiceStatus: (svc, ok) => statusEvents.push([svc, ok]),
    });

    expect(res).toBeNull();
    expect(statusEvents).toEqual([["chat_llm", false]]);
    expect(listReachOutsForConversation(store, convId)).toEqual([]);

    const scheduleRow = store
      .getDatabase()
      .get<{ due_at: string }>(
        `SELECT due_at FROM reach_out_schedules WHERE character_id = 'mano'`,
      );
    expect(scheduleRow).not.toBeNull();
    // Deferred at least intimate min (3h) beyond `now`
    expect(Date.parse(scheduleRow!.due_at)).toBeGreaterThanOrEqual(
      now.getTime() + 3 * 3_600_000,
    );
    // Immediate retry at `now` picks nothing because due_at was pushed forward
    expect(pickDueReachOutCandidate(store, tz, now)).toBeNull();
  });

  it("also defers due_at forward when LLM returns an empty reply", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";
    const now = new Date("2026-05-10T15:00:00+08:00");
    const convId = await seedConversationWithTurn(store, "hiori", contactAt);
    await adjustAffinity(store, "hiori", 40, { now: new Date(contactAt) });

    const statusEvents: Array<[string, boolean]> = [];
    const emptyFetch: typeof fetch = vi.fn(async () => makeSseResponse(["   "]));

    const res = await maybeTriggerLocalReachOut({
      store,
      settings: makeSettings(),
      timezone: tz,
      now,
      fetchImpl: emptyFetch,
      recordServiceStatus: (svc, ok) => statusEvents.push([svc, ok]),
    });

    expect(res).toBeNull();
    expect(statusEvents).toEqual([["chat_llm", false]]);
    expect(listReachOutsForConversation(store, convId)).toEqual([]);
    expect(pickDueReachOutCandidate(store, tz, now)).toBeNull();
  });

  it("treats gifts as non-contact while a newer call session updates last_contact", async () => {
    const tz = "Asia/Shanghai";
    const contactAt = "2026-05-10T08:00:00+08:00";
    const convId = await seedConversationWithTurn(store, "mano", contactAt);
    await adjustAffinity(store, "mano", 40, { now: new Date(contactAt) }); // intimate: 3–6h

    // Gift event at 14:30 does NOT reset last_contact -> still due at 15:00
    await store.appendConversationEvent(
      convId,
      "gift",
      { gift_id: "flower", gift_name: "花束" },
      "2026-05-10T14:30:00+08:00",
    );
    const now = new Date("2026-05-10T15:00:00+08:00");
    expect(pickDueReachOutCandidate(store, tz, now)?.characterId).toBe("mano");

    // Recording a call ending at 14:40 updates last_contact -> intimate cooldown (3–6h) not due at 15:00
    await store.recordCallSession("mano", 120, "2026-05-10T14:40:00+08:00");
    expect(pickDueReachOutCandidate(store, tz, now)).toBeNull();
  });
});
