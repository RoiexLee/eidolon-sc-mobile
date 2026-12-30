import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ProducerProfile } from "@/lib/api";
import type { FishAudioModel } from "@/lib/localOwnKeys";
import type { BundledGift } from "@mobile/engine/catalogTypes";
import {
  answeringReachOuts,
  buildHistoryWithNarrations,
  ENDED_NARRATION,
  HUNG_UP_NARRATION,
  narrations,
  RESPOND_TO_GIFTS,
  sinceLastTurnNarration,
  toldHer,
  WARMED,
  type TimelineEntry,
} from "@mobile/engine/conversation/narrations";
import {
  buildFormatInstructions,
  DIRECTED_FORMAT_INSTRUCTIONS,
  FORMAT_INSTRUCTIONS,
  formatReply,
  SILENT_FORMAT_INSTRUCTIONS,
} from "@mobile/engine/conversation/replyFormat";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  addCycleRecord,
  getCharacterHerDays,
  isCharacterInHerCycleDaysInTx,
  setCyclesEnabled,
} from "@mobile/engine/gameplay/cycles";
import {
  ASKED_BEFORE,
  ASKED_IN_PERIOD,
  createTrueHerDaysResolver,
  cycleLines,
  cycleSeed,
  cyclesFromSeed,
  EPOCH,
  getOrCreateLocalCycleSeed,
  getTrueHerCycleState,
  HER_CYCLE_SEED_PREF_KEY,
  herDay,
  LOCAL_USER_ID,
  PERIOD_EARLY,
  PERIOD_LATE,
  PREMENSTRUAL_FAR,
  PREMENSTRUAL_NEAR,
  rhythm,
  STILL_HERSELF,
  UNSAID,
} from "@mobile/engine/gameplay/herCycle";
import { buildSystemPrompt } from "@mobile/engine/prompt/builder";
import {
  getBundledCharacter,
  getPublicCatalog,
  listBundledCharacters,
} from "@mobile/engine/prompt/catalog";
import { buildProducerNowLines } from "@mobile/engine/prompt/producer";

function addIsoDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function periodsIn2026(seed: Uint8Array, under18: boolean): Array<[string, number]> {
  const found: Array<[string, number]> = [];
  let iso = "2026-01-01";
  while (iso.startsWith("2026-")) {
    const today = herDay(seed, under18, iso);
    if (today?.kind === "period" && today.day === 1) {
      found.push([iso.slice(5), today.length]);
    }
    iso = addIsoDays(iso, 1);
  }
  return found;
}

const TEST_PROFILE: ProducerProfile = {
  form_of_address: "制作人",
  gender: "male",
  timezone: "Asia/Shanghai",
  birthday: { month: 4, day: 25 },
  city: null,
};

describe("ADR-0029 hidden true cycle (`herCycle.ts` & `cycles.ts`)", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("matches upstream Python `her_cycle.py` frozen golden vectors byte-for-byte", () => {
    const keyed = cycleSeed("test-secret-key", "user-0", "mano");
    const plain = cycleSeed(null, "user-0", "mano");

    expect(rhythm(keyed)).toEqual({
      baseCycle: 29,
      basePeriod: 6,
      premenstrualDays: 5,
      offset: 27,
    });
    expect(rhythm(plain)).toEqual({
      baseCycle: 32,
      basePeriod: 6,
      premenstrualDays: 5,
      offset: 16,
    });

    expect(periodsIn2026(keyed, false)).toEqual([
      ["01-03", 7],
      ["02-02", 6],
      ["03-04", 5],
      ["04-01", 7],
      ["04-28", 7],
      ["05-27", 7],
      ["06-22", 6],
      ["07-24", 7],
      ["08-19", 5],
      ["09-18", 7],
      ["10-16", 6],
      ["11-14", 6],
      ["12-12", 5],
    ]);
    expect(periodsIn2026(plain, true)).toEqual([
      ["01-18", 6],
      ["02-21", 6],
      ["03-24", 6],
      ["04-25", 6],
      ["05-23", 5],
      ["06-25", 5],
      ["07-27", 5],
      ["08-25", 6],
      ["09-24", 6],
      ["10-31", 7],
      ["12-02", 6],
    ]);

    expect(herDay(keyed, false, "2026-10-11")).toEqual({ kind: "premenstrual", daysLeft: 5 });
    expect(herDay(keyed, false, "2026-10-18")).toEqual({
      kind: "period",
      day: 3,
      length: 6,
      firstDay: "2026-10-16",
    });
    expect(herDay(keyed, false, "2026-10-22")).toBeNull();
  });

  it("derives seamless contiguous cycles before and after EPOCH with order-independent determinism", () => {
    const seed = cycleSeed("stable-device-seed", LOCAL_USER_ID, "mano");
    const drawn = rhythm(seed);

    // Inspect generator output bounds
    const gen = cyclesFromSeed(seed, true);
    for (let i = 0; i < 30; i += 1) {
      const next = gen.next().value;
      expect(next).toBeDefined();
      expect(next!.length).toBeGreaterThanOrEqual(21);
      expect(next!.length).toBeLessThanOrEqual(40);
      expect(next!.period).toBeGreaterThanOrEqual(3);
      expect(next!.period).toBeLessThanOrEqual(8);
    }

    // Walk 600 days spanning before and after EPOCH
    const days: string[] = [];
    for (let offset = -200; offset < 400; offset += 1) {
      days.push(addIsoDays(EPOCH, offset));
    }

    const forward = days.map((d) => herDay(seed, true, d));
    const backward = [...days].reverse().map((d) => herDay(seed, true, d)).reverse();
    expect(forward).toEqual(backward);

    let prev = forward[0];
    for (let i = 1; i < forward.length; i += 1) {
      const cur = forward[i];
      if (cur?.kind === "period") {
        expect(cur.firstDay).toBe(addIsoDays(days[i], -(cur.day - 1)));
        if (cur.day === 1) {
          expect(prev === null || (prev.kind === "premenstrual" && prev.daysLeft === 1)).toBe(true);
        } else {
          expect(prev).toEqual({
            kind: "period",
            day: cur.day - 1,
            length: cur.length,
            firstDay: cur.firstDay,
          });
        }
      } else if (cur?.kind === "premenstrual") {
        expect(cur.daysLeft).toBeGreaterThanOrEqual(1);
        expect(cur.daysLeft).toBeLessThanOrEqual(drawn.premenstrualDays);
      }
      prev = cur;
    }
  });

  it("produces exact upstream `cycleLines` copy for all 5 phases", () => {
    const inPeriodRule = `${UNSAID}${ASKED_IN_PERIOD}${STILL_HERSELF}`;
    const beforeRule = `${UNSAID}${ASKED_BEFORE}${STILL_HERSELF}`;

    expect(cycleLines({ kind: "period", day: 1, length: 5, firstDay: "2026-10-01" })).toEqual([
      PERIOD_EARLY,
      inPeriodRule,
    ]);
    expect(cycleLines({ kind: "period", day: 2, length: 5, firstDay: "2026-10-01" })).toEqual([
      PERIOD_EARLY,
      inPeriodRule,
    ]);
    expect(cycleLines({ kind: "period", day: 3, length: 5, firstDay: "2026-10-01" })).toEqual([
      PERIOD_LATE,
      inPeriodRule,
    ]);
    expect(cycleLines({ kind: "premenstrual", daysLeft: 4 })).toEqual([
      PREMENSTRUAL_FAR,
      beforeRule,
    ]);
    expect(cycleLines({ kind: "premenstrual", daysLeft: 2 })).toEqual([
      PREMENSTRUAL_NEAR,
      beforeRule,
    ]);
    expect(cycleLines(null)).toEqual([]);
  });

  it("persists a 32-byte hex `her_cycle_seed`, computes `firstDay`/`daysAgo` for unwell, and respects cycles switch & timezone", async () => {
    // Initially absent, first call generates and persists 64-char hex seed
    expect(store.getLocalPref(HER_CYCLE_SEED_PREF_KEY)).toBeNull();
    const generatedSeed = getOrCreateLocalCycleSeed(store);
    expect(generatedSeed).toMatch(/^[0-9a-f]{64}$/);
    expect(store.getLocalPref(HER_CYCLE_SEED_PREF_KEY)).toBe(generatedSeed);
    expect(getOrCreateLocalCycleSeed(store)).toBe(generatedSeed);

    // Pin deterministic seed to test exact phase, firstDay, daysAgo, and timezone boundary
    await store.setLocalPref(HER_CYCLE_SEED_PREF_KEY, "pinned-test-seed");
    const manoSeed = cycleSeed("pinned-test-seed", LOCAL_USER_ID, "mano");

    // Find a day 1, day 3, premenstrual day, and neutral day for mano (age 16 -> under18 = true)
    let day1Iso: string | null = null;
    let day3Iso: string | null = null;
    let preIso: string | null = null;
    let neutralIso: string | null = null;
    for (let i = 0; i < 60; i += 1) {
      const iso = addIsoDays("2026-06-01", i);
      const hd = herDay(manoSeed, true, iso);
      if (hd?.kind === "period" && hd.day === 1 && !day1Iso) day1Iso = iso;
      if (hd?.kind === "period" && hd.day === 3 && !day3Iso) day3Iso = iso;
      if (hd?.kind === "premenstrual" && !preIso) preIso = iso;
      if (hd === null && !neutralIso) neutralIso = iso;
    }
    expect(day1Iso && day3Iso && preIso && neutralIso).toBeTruthy();

    const day1Date = new Date(`${day1Iso!}T04:00:00Z`); // 12:00 Asia/Shanghai on day1Iso
    const stateDay1 = getTrueHerCycleState(store, "mano", "Asia/Shanghai", day1Date);
    expect(stateDay1.phase).toBe("early_period");
    expect(stateDay1.daysKind).toBe("period");
    expect(stateDay1.firstDay).toBe(day1Iso);
    expect(stateDay1.daysAgo).toBe(0);
    expect(stateDay1.cycleLines[0]).toBe(PERIOD_EARLY);

    const day3Date = new Date(`${day3Iso!}T04:00:00Z`);
    const stateDay3 = getTrueHerCycleState(store, "mano", "Asia/Shanghai", day3Date);
    expect(stateDay3.phase).toBe("late_period");
    expect(stateDay3.daysKind).toBe("period");
    expect(stateDay3.firstDay).toBe(addIsoDays(day3Iso!, -2));
    expect(stateDay3.daysAgo).toBe(2);
    expect(stateDay3.cycleLines[0]).toBe(PERIOD_LATE);

    const preDate = new Date(`${preIso!}T04:00:00Z`);
    const statePre = getTrueHerCycleState(store, "mano", "Asia/Shanghai", preDate);
    expect(statePre.phase).toBe("premenstrual");
    expect(statePre.daysKind).toBe("premenstrual");
    expect(statePre.firstDay).toBeNull();
    expect(statePre.daysAgo).toBeNull();
    expect(statePre.cycleLines).toHaveLength(2);

    // Timezone boundary: 16:30 UTC on day before day1Iso is already day1Iso in Asia/Shanghai (00:30),
    // while still previous calendar day in UTC.
    const boundaryUtc = new Date(`${addIsoDays(day1Iso!, -1)}T16:30:00Z`);
    const shanghaiBoundary = getTrueHerCycleState(store, "mano", "Asia/Shanghai", boundaryUtc);
    const utcBoundary = getTrueHerCycleState(store, "mano", "UTC", boundaryUtc);
    expect(shanghaiBoundary.phase).toBe("early_period");
    expect(shanghaiBoundary.daysAgo).toBe(0);
    expect(utcBoundary.phase).not.toBe("early_period");

    // Cycles switch off silences true cycle state; turning back on restores exact state
    await setCyclesEnabled(store, false);
    expect(getTrueHerCycleState(store, "mano", "Asia/Shanghai", day1Date)).toMatchObject({
      phase: null,
      daysKind: null,
      firstDay: null,
      daysAgo: null,
      cycleLines: [],
    });
    expect(getCharacterHerDays(store, "mano", "Asia/Shanghai", day1Date)).toBeNull();
    expect(isCharacterInHerCycleDaysInTx(store, "mano", "Asia/Shanghai", day1Date)).toBe(false);

    await setCyclesEnabled(store, true);
    expect(getCharacterHerDays(store, "mano", "Asia/Shanghai", day1Date)).toBe("period");
    expect(isCharacterInHerCycleDaysInTx(store, "mano", "Asia/Shanghai", day1Date)).toBe(true);

    // Unknown character always returns null state
    expect(getTrueHerCycleState(store, "unknown-char", "Asia/Shanghai", day1Date).phase).toBeNull();
  });

  it("uses true hidden cycle (not manual user records) in `getCharacterHerDays` and `isCharacterInHerCycleDaysInTx`", async () => {
    await store.setLocalPref(HER_CYCLE_SEED_PREF_KEY, "manual-independence-seed");
    const manoSeed = cycleSeed("manual-independence-seed", LOCAL_USER_ID, "mano");

    let truePeriodIso: string | null = null;
    let trueNeutralIso: string | null = null;
    for (let i = 0; i < 60; i += 1) {
      const iso = addIsoDays("2026-08-01", i);
      const hd = herDay(manoSeed, true, iso);
      if (hd?.kind === "period" && !truePeriodIso) truePeriodIso = iso;
      if (hd === null && !trueNeutralIso) trueNeutralIso = iso;
    }
    expect(truePeriodIso && trueNeutralIso).toBeTruthy();

    // Even with zero manual records, true period day is detected
    const periodDate = new Date(`${truePeriodIso!}T04:00:00Z`);
    expect(getCharacterHerDays(store, "mano", "Asia/Shanghai", periodDate)).toBe("period");
    expect(isCharacterInHerCycleDaysInTx(store, "mano", "Asia/Shanghai", periodDate)).toBe(true);

    // Even if the user manually records a period on a true neutral day, true cycle stays null
    const neutralDate = new Date(`${trueNeutralIso!}T04:00:00Z`);
    await addCycleRecord(store, "mano", trueNeutralIso!, 5, "Asia/Shanghai", neutralDate);
    expect(getCharacterHerDays(store, "mano", "Asia/Shanghai", neutralDate)).toBeNull();
    expect(isCharacterInHerCycleDaysInTx(store, "mano", "Asia/Shanghai", neutralDate)).toBe(false);
  });
});

describe("Conversation narrations & answering reach-outs (`narrations.ts`)", () => {
  const giftCatalog: Record<string, BundledGift> = {
    cake: {
      id: "cake",
      name: "草莓蛋糕",
      category: "food",
      rarity: "uncommon",
      retired: false,
      warm: false,
      image_uri: null,
    },
    cocoa: {
      id: "cocoa",
      name: "热可可",
      category: "drink",
      rarity: "uncommon",
      retired: false,
      warm: true,
      image_uri: null,
    },
    tea: {
      id: "tea",
      name: "麦茶",
      category: "drink",
      rarity: "common",
      retired: false,
      warm: false,
      image_uri: null,
    },
  };

  it("injects gift narrations (liked + warmed) and appends `RESPOND_TO_GIFTS` once for multiple unanswered gifts", () => {
    const timeline: TimelineEntry[] = [
      {
        type: "event",
        id: 1,
        kind: "gift",
        gift_id: "cocoa",
        liked: true,
        created_at: "2026-10-16T04:00:00Z",
      },
      {
        type: "event",
        id: 2,
        kind: "gift",
        gift_id: "tea",
        liked: false,
        created_at: "2026-10-16T04:01:00Z",
      },
    ];

    const res = buildHistoryWithNarrations(timeline, "Asia/Shanghai", {
      giftCatalog,
      herDaysAt: () => "period",
    });

    expect(res.history).toEqual([]);
    expect(res.hasUnansweredGift).toBe(true);
    expect(res.pendingPrefix).toBe(
      `（制作人送给你一份热可可。这是你喜欢的东西。${WARMED}）\n` +
        `（制作人送给你一份麦茶。）\n` +
        `${RESPOND_TO_GIFTS}\n`,
    );
  });

  it("suppresses `WARMED` on neutral days or when cycles are switched off via `createTrueHerDaysResolver`", async () => {
    const store = new LocalStore(openNodeSqlite(":memory:"));
    try {
      await store.setLocalPref(HER_CYCLE_SEED_PREF_KEY, "warm-gift-resolver-seed");
      const manoSeed = cycleSeed("warm-gift-resolver-seed", LOCAL_USER_ID, "mano");
      let periodIso: string | null = null;
      for (let i = 0; i < 60; i += 1) {
        const iso = addIsoDays("2026-09-01", i);
        if (herDay(manoSeed, true, iso)?.kind === "period") {
          periodIso = iso;
          break;
        }
      }
      expect(periodIso).toBeTruthy();

      const timeline: TimelineEntry[] = [
        {
          type: "event",
          id: 1,
          kind: "gift",
          gift_id: "cocoa",
          created_at: `${periodIso!}T04:00:00Z`,
        },
      ];

      const onRes = buildHistoryWithNarrations(timeline, "Asia/Shanghai", {
        giftCatalog,
        herDaysAt: createTrueHerDaysResolver(store, "mano"),
      });
      expect(onRes.pendingPrefix).toContain(WARMED);

      await setCyclesEnabled(store, false);
      const offRes = buildHistoryWithNarrations(timeline, "Asia/Shanghai", {
        giftCatalog,
        herDaysAt: createTrueHerDaysResolver(store, "mano"),
      });
      expect(offRes.pendingPrefix).not.toContain(WARMED);
      expect(offRes.pendingPrefix).toBe(`（制作人送给你一份热可可。）\n${RESPOND_TO_GIFTS}\n`);
    } finally {
      await store.close();
    }
  });

  it("injects `hung_up`, `ended`, ignores `unwell`, and resets unanswered gift after reply or reach-out", () => {
    const timeline: TimelineEntry[] = [
      {
        type: "event",
        id: 1,
        kind: "unwell",
        first_day: "2026-10-16",
        days_ago: 0,
        created_at: "2026-10-16T03:59:59Z",
      },
      {
        type: "event",
        id: 2,
        kind: "gift",
        gift_id: "cake",
        liked: true,
        created_at: "2026-10-16T04:00:00Z",
      },
      {
        id: 10,
        role: "user",
        text: "尝尝看",
        created_at: "2026-10-16T04:01:00Z",
      },
      {
        id: 11,
        role: "character",
        text: null,
        segments: [{ ja: "ありがとう！", zh: "谢谢！" }],
        photo: { tag: "shot: selfie", status: "failed" },
        created_at: "2026-10-16T04:01:05Z",
      },
      {
        type: "event",
        id: 3,
        kind: "gift",
        gift_id: "tea",
        created_at: "2026-10-16T05:00:00Z",
      },
      {
        type: "reach_out",
        id: 20,
        ja: "プロデューサーさん！",
        zh: "制作人！",
        segments: [
          { ja: "[happily] プロデューサーさん！", zh: "制作人！" },
          { ja: "レッスン終わったよ", zh: "练习结束了哦" },
        ],
        created_at: "2026-10-16T05:30:00Z", // 14:30 in Asia/Tokyo
      },
      {
        type: "event",
        id: 4,
        kind: "hung_up",
        created_at: "2026-10-16T06:00:00Z",
      },
    ];

    expect(toldHer(timeline[0])).toBe(false);
    expect(toldHer(timeline[1])).toBe(true);

    const { history, pendingPrefix, hasUnansweredGift } = buildHistoryWithNarrations(
      timeline,
      "Asia/Tokyo",
      { giftCatalog },
    );

    expect(history).toEqual([
      {
        role: "user",
        content: "（制作人送给你一份草莓蛋糕。这是你喜欢的东西。）\n尝尝看",
      },
      {
        role: "assistant",
        content: '<photo status="failed">shot: selfie</photo><ja>ありがとう！</ja><zh>谢谢！</zh>',
      },
    ]);

    // Reach-out resets unanswered gift flag, so RESPOND_TO_GIFTS is not appended
    expect(hasUnansweredGift).toBe(false);
    expect(pendingPrefix).toBe(
      "（制作人送给你一份麦茶。）\n" +
        "（10月16日 14:30，你先给制作人发了：）<ja>[happily] プロデューサーさん！</ja><zh>制作人！</zh><ja>レッスン終わったよ</ja><zh>练习结束了哦</zh>\n" +
        `${HUNG_UP_NARRATION}\n`,
    );
    expect(pendingPrefix).not.toContain(RESPOND_TO_GIFTS);
    expect(pendingPrefix).not.toContain("unwell");

    // `_answering()` returns only reach-outs after the last message
    const answered = answeringReachOuts(timeline);
    expect(answered).toHaveLength(1);
    expect(answered[0]).toMatchObject({
      id: 20,
      role: "character",
      ja: "プロデューサーさん！",
      zh: "制作人！",
    });

    // `_since_last_turn()` omits RESPOND_TO_GIFTS even when a gift is after the last turn
    const trailingGiftTimeline: TimelineEntry[] = [
      ...timeline,
      { type: "event", id: 5, kind: "ended", created_at: "2026-10-16T06:05:00Z" },
    ];
    const narMap = narrations(trailingGiftTimeline, "Asia/Tokyo", { giftCatalog });
    expect(narMap.byUserMessageId.get(10)).toBe(
      "（制作人送给你一份草莓蛋糕。这是你喜欢的东西。）\n",
    );
    expect(sinceLastTurnNarration(trailingGiftTimeline, "Asia/Tokyo", { giftCatalog })).toContain(
      ENDED_NARRATION,
    );
  });
});

describe("Occasion, lastContact, dynamic format instructions & prompt builder", () => {
  it("formats `buildProducerNowLines` accurately across typing / in_call / apart and lastContact gaps", () => {
    const now = new Date("2026-04-25T06:30:00Z"); // 2026-04-25 14:30 Asia/Shanghai (producer birthday)

    const typingLines = buildProducerNowLines(
      TEST_PROFILE,
      now,
      "Asia/Shanghai",
      new Date("2026-04-25T06:00:00Z"),
      "typing",
    );
    expect(typingLines[1]).toContain("你们没有在打电话");
    expect(typingLines[2]).toBe("上次和制作人说话是 4月25日 14:00，隔了 30 分钟。");
    expect(typingLines[3]).toContain("先回应制作人说的话");

    const inCallLines = buildProducerNowLines(TEST_PROFILE, now, "Asia/Shanghai", null, "in_call");
    expect(inCallLines[1]).toBe("制作人正在和你打电话。");
    expect(inCallLines.join("\n")).not.toContain("没有在打电话");
    expect(inCallLines.join("\n")).not.toContain("上次和制作人说话");

    // Cross-year lastContact formatted with year prefix and day gap; apart omits chat mode line
    const apartLines = buildProducerNowLines(
      TEST_PROFILE,
      now,
      "Asia/Shanghai",
      "2025-12-31T15:00:00Z", // 2025-12-31 23:00 Asia/Shanghai
      "apart",
    );
    expect(apartLines).toHaveLength(3); // timeLine + lastContact + apart birthday
    expect(apartLines.join("\n")).not.toContain("文字");
    expect(apartLines.join("\n")).not.toContain("打电话");
    expect(apartLines[1]).toMatch(/^上次和制作人说话是 2025年12月31日 23:00，隔了 \d+ 天。$/);
    expect(apartLines[2]).toBe("今天是制作人的生日。今天还没祝福过的话，用你自己的方式祝福一次。");
  });

  it("dynamically switches `buildFormatInstructions` based on TTS model capabilities", () => {
    // No TTS -> silent concise instructions without voice cue syntax
    const silentNull = buildFormatInstructions(null);
    const silentUndef = buildFormatInstructions(undefined);
    expect(silentNull).toBe(SILENT_FORMAT_INSTRUCTIONS);
    expect(silentUndef).toBe(SILENT_FORMAT_INSTRUCTIONS);
    expect(silentNull).toContain("<ja>日语原文</ja><zh>中文字幕</zh>");
    expect(silentNull).not.toContain("日语原文会被念出来");
    expect(silentNull).not.toContain("<whisper>");
    expect(silentNull).not.toContain("[shyly]");

    // Paired-tag / director cue models
    for (const model of ["s3-pro", "s3-pro-free", "drama-3"] as FishAudioModel[]) {
      const instructions = buildFormatInstructions(model);
      expect(instructions).toBe(DIRECTED_FORMAT_INSTRUCTIONS);
      expect(instructions).toContain("<whisper>小声</whisper>");
      expect(instructions).toContain("<forceful>有力</forceful>");
      expect(instructions).toContain("不要超过十个英文单词");
    }

    // Standard single-bracket cue models
    for (const model of ["s2.1-pro", "s2.1-pro-free", "s2-pro", "s1"] as FishAudioModel[]) {
      const instructions = buildFormatInstructions(model);
      expect(instructions).toBe(FORMAT_INSTRUCTIONS);
      expect(instructions).toContain("不要超过四个英文单词");
      expect(instructions).not.toContain("<whisper>");
    }

    // formatReply supports optional photo tag & failed status
    expect(formatReply([{ ja: "はい", zh: "好的" }], "shot: selfie", true)).toBe(
      '<photo status="failed">shot: selfie</photo><ja>はい</ja><zh>好的</zh>',
    );
  });

  it("wires `occasion`, `lastContact`, `cycleLines`, `formatInstructions`, and `photoPromptLines` into `buildSystemPrompt` without breaking default output", () => {
    const catalog = getPublicCatalog();
    const allCharacters = listBundledCharacters();
    const mano = getBundledCharacter("mano")!;
    const now = new Date("2026-04-25T06:00:00Z");

    const baseline = buildSystemPrompt({
      character: mano,
      world: catalog.world,
      allCharacters,
      producer: TEST_PROFILE,
      now,
      producerTimeZone: "Asia/Shanghai",
    });

    const explicitDefault = buildSystemPrompt({
      character: mano,
      world: catalog.world,
      allCharacters,
      producer: TEST_PROFILE,
      now,
      producerTimeZone: "Asia/Shanghai",
      occasion: "typing",
      lastContact: null,
      cycleLines: [],
      formatInstructions: null,
      photoPromptLines: [],
    });

    // Default output remains byte-for-byte identical
    expect(explicitDefault.stableText).toBe(baseline.stableText);
    expect(explicitDefault.dynamicText).toBe(baseline.dynamicText);

    // Call mode + cycleLines + directed format + photoPromptLines + lastContact
    const cycle = cycleLines({ kind: "period", day: 1, length: 5, firstDay: "2026-04-25" });
    const inCall = buildSystemPrompt({
      character: mano,
      world: catalog.world,
      allCharacters,
      producer: TEST_PROFILE,
      now,
      producerTimeZone: "Asia/Shanghai",
      occasion: "in_call",
      lastContact: new Date(now.getTime() - 3 * 3_600_000),
      cycleLines: cycle,
      formatInstructions: buildFormatInstructions("s3-pro-free"),
      photoPromptLines: ["# 照片", "你发不了照片。"],
    });

    expect(inCall.stableText).toContain("<whisper>小声</whisper>");
    expect(inCall.stableText).not.toContain(PERIOD_EARLY);
    expect(inCall.dynamicText).toContain("制作人正在和你打电话。");
    expect(inCall.dynamicText).not.toContain("没有在打电话");
    expect(inCall.dynamicText).toContain("上次和制作人说话是 4月25日 11:00，隔了 3 小时。");

    const [nowSection, photoSection] = inCall.dynamicText.split("\n\n");
    expect(nowSection.startsWith("# 此刻\n")).toBe(true);
    expect(nowSection.endsWith(`\n${cycle[0]}\n${cycle[1]}`)).toBe(true);
    expect(photoSection).toBe("# 照片\n你发不了照片。");

    // Apart mode (reach-out) omits chat mode line and switches birthday notice
    const apart = buildSystemPrompt({
      character: mano,
      world: catalog.world,
      allCharacters,
      producer: TEST_PROFILE,
      now,
      producerTimeZone: "Asia/Shanghai",
      occasion: "apart",
      formatInstructions: buildFormatInstructions(null),
    });
    expect(apart.stableText).not.toContain("日语原文会被念出来");
    expect(apart.dynamicText).not.toContain("没有在打电话");
    expect(apart.dynamicText).not.toContain("正在和你打电话");
    expect(apart.dynamicText).toContain("今天还没祝福过的话，用你自己的方式祝福一次。");
  });
});
