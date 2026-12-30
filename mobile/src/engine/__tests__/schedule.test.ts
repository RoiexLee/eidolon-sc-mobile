import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Job, Placement } from "@/lib/schedule";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  adjustAffinity,
  applyTurnAffinityInTx,
  GAINS_PER_DAY,
  getAffinityStatus,
  readAffinityInTx,
} from "@mobile/engine/gameplay/affinity";
import {
  ALREADY_SAVED,
  drawWeekJobs,
  ensureWeekJobs,
  FIRST_WEEK,
  formatCharacterScheduleForPrompt,
  getEligibleIdolIds,
  getOpenSchedule,
  getPastScheduleWeeks,
  isValidMonday,
  JOB_DONE_AFFINITY_STEP,
  LENGTH_IN_ALL,
  mondayOfWeek,
  nextWeekStart,
  NO_ROOM_THAT_DAY,
  NOT_PUBLISHED,
  NOT_THIS_WEEK,
  PAST,
  PAST_AT_ONCE,
  publishedAtForWeek,
  saveWeekPlacements,
  ScheduleHttpError,
  settleCompletedPlacements,
  TAKEN,
  TooManyWeeksError,
  UNDER_WAY,
  WHOLE_DAY_FROM_MORNING,
  WORK_CATEGORIES,
} from "@mobile/engine/schedule/schedule";

describe("Schedule engine — week calendar & Beijing publication boundaries", () => {
  it("computes mondayOfWeek, isValidMonday, publishedAtForWeek, and nextWeekStart accurately", () => {
    expect(isValidMonday("2026-01-05")).toBe(true);
    expect(isValidMonday("2026-01-06")).toBe(false);
    expect(isValidMonday("2026-01-04")).toBe(false);
    expect(isValidMonday("2026-02-30")).toBe(false);
    expect(isValidMonday("not-a-date")).toBe(false);

    // 2026-01-05 00:00:00+08:00 === 2026-01-04T16:00:00.000Z
    expect(publishedAtForWeek("2026-01-05")).toBe("2026-01-04T16:00:00.000Z");
    expect(nextWeekStart("2026-01-05")).toBe("2026-01-12");
    expect(nextWeekStart("2026-12-28")).toBe("2027-01-04");

    // Boundary instant: 2026-01-04T16:00:00.000Z
    // - Asia/Shanghai: 2026-01-05 00:00 (Monday) -> week 2026-01-05
    // - Asia/Tokyo:    2026-01-05 01:00 (Monday) -> week 2026-01-05
    // - America/Los_Angeles: 2026-01-04 08:00 (Sunday) -> week 2025-12-29
    const boundary = new Date("2026-01-04T16:00:00.000Z");
    expect(mondayOfWeek(boundary, "Asia/Shanghai")).toBe("2026-01-05");
    expect(mondayOfWeek(boundary, "Asia/Tokyo")).toBe("2026-01-05");
    expect(mondayOfWeek(boundary, "America/Los_Angeles")).toBe("2025-12-29");
  });

  it("rotates all 28 idols (excluding office staff) deterministically every 4 weeks with valid job constraints", () => {
    const eligible = getEligibleIdolIds();
    expect(eligible).toHaveLength(28);
    expect(eligible).not.toContain("hazuki");

    // Check 4 consecutive rounds (16 weeks)
    let cursor = FIRST_WEEK;
    for (let round = 0; round < 4; round += 1) {
      const seenInRound = new Set<string>();
      for (let w = 0; w < 4; w += 1) {
        const weekJobs = drawWeekJobs(cursor);
        // Deterministic repeat draw matches byte-for-byte
        expect(drawWeekJobs(cursor)).toEqual(weekJobs);

        // Unique Job.id within the week prefixed with `${weekId}-`
        const jobIds = new Set<string>();
        const byIdol = new Map<string, Job[]>();
        let totalLength = 0;
        for (const job of weekJobs) {
          expect(job.id.startsWith(`${cursor}-`)).toBe(true);
          expect(jobIds.has(job.id)).toBe(false);
          jobIds.add(job.id);
          totalLength += job.length;
          const list = byIdol.get(job.character_id) ?? [];
          list.push(job);
          byIdol.set(job.character_id, list);
        }

        expect(totalLength).toBeGreaterThanOrEqual(LENGTH_IN_ALL[0]);
        expect(totalLength).toBeLessThanOrEqual(LENGTH_IN_ALL[1]);
        expect(byIdol.size).toBe(7);

        for (const [idolId, jobs] of byIdol.entries()) {
          expect(idolId).not.toBe("hazuki");
          expect(seenInRound.has(idolId)).toBe(false);
          seenInRound.add(idolId);

          expect(jobs.length).toBeGreaterThanOrEqual(2);
          expect(jobs.length).toBeLessThanOrEqual(3);
          const workCount = jobs.filter((j) => WORK_CATEGORIES.has(j.category)).length;
          const privateCount = jobs.filter((j) => j.category === "private").length;
          expect(workCount).toBeGreaterThanOrEqual(1);
          expect(privateCount).toBeLessThanOrEqual(1);
        }

        cursor = nextWeekStart(cursor);
      }

      // Every single idol appears exactly once per 4-week round
      expect(seenInRound.size).toBe(28);
      expect(Array.from(seenInRound).sort()).toEqual([...eligible].sort());
    }
  });
});

describe("Schedule engine — persistence, open schedule, validation, past weeks & affinity", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("persists drawn jobs in schedule_weeks and keeps them frozen on subsequent reads", async () => {
    const first = await ensureWeekJobs(store, "2026-01-05");
    expect(first.length).toBeGreaterThan(0);

    // Mutate persisted JSON to prove subsequent calls read from SQLite rather than redrawing
    const frozen: Job[] = [
      {
        id: "2026-01-05-custom",
        character_id: "mano",
        name: "冻结测试工作",
        note: "确认不会重抽",
        category: "practice",
        length: 1,
        slots: null,
      },
    ];
    store
      .getDatabase()
      .run(`UPDATE schedule_weeks SET jobs_json = ? WHERE week_id = ?`, [
        JSON.stringify(frozen),
        "2026-01-05",
      ]);

    const second = await ensureWeekJobs(store, "2026-01-05");
    expect(second).toEqual(frozen);
  });

  it("respects timezone-relative Beijing Monday 00:00 publication windows in getOpenSchedule", async () => {
    // 2026-01-04T15:30:00.000Z:
    // - Tokyo: 2026-01-05 00:30 (Monday, BEFORE Beijing Monday 00:00) -> this_week NOT published yet!
    const tokyoEarlyMonday = new Date("2026-01-04T15:30:00.000Z");
    const tokyoView = await getOpenSchedule(store, "Asia/Tokyo", tokyoEarlyMonday);
    expect(tokyoView.timezone).toBe("Asia/Tokyo");
    expect(tokyoView.this_week.id).toBe("2026-01-05");
    expect(tokyoView.this_week.published).toBe(false);
    expect(tokyoView.this_week.jobs).toEqual([]);
    expect(tokyoView.this_week.placements).toEqual([]);
    expect(tokyoView.next_week).toBeNull();
    expect(tokyoView.first_week).toBeNull();

    // 2026-01-04T17:00:00.000Z:
    // - Los Angeles: 2026-01-04 09:00 (Sunday, AFTER Beijing Monday 00:00) -> next_week IS published!
    const laSundayMorning = new Date("2026-01-04T17:00:00.000Z");
    const laView = await getOpenSchedule(store, "America/Los_Angeles", laSundayMorning);
    expect(laView.timezone).toBe("America/Los_Angeles");
    expect(laView.this_week.id).toBe("2025-12-29");
    expect(laView.this_week.published).toBe(true);
    expect(laView.this_week.jobs.length).toBeGreaterThan(0);
    expect(laView.next_week).not.toBeNull();
    expect(laView.next_week!.id).toBe("2026-01-05");
    expect(laView.next_week!.published).toBe(true);
    expect(laView.next_week!.jobs.length).toBeGreaterThan(0);

    // - Beijing at 2026-01-04T17:00:00.000Z is already Monday 01:00 -> this_week is 2026-01-05, next_week is null
    const bjMonday = await getOpenSchedule(store, "Asia/Shanghai", laSundayMorning);
    expect(bjMonday.this_week.id).toBe("2026-01-05");
    expect(bjMonday.this_week.published).toBe(true);
    expect(bjMonday.next_week).toBeNull();
  });

  it("validates placements strictly: slot limits, past/under-way, conflicts, duplicates, and unpublished weeks", async () => {
    const weekId = "2026-01-05";
    const pubAt = publishedAtForWeek(weekId);
    const customJobs: Job[] = [
      {
        id: `${weekId}-one`,
        character_id: "mano",
        name: "声乐练习",
        note: "练发声",
        category: "practice",
        length: 1,
        slots: null,
      },
      {
        id: `${weekId}-two`,
        character_id: "hiori",
        name: "杂志拍摄",
        note: "外景棚拍",
        category: "appearance",
        length: 2,
        slots: ["afternoon", "evening"],
      },
      {
        id: `${weekId}-whole`,
        character_id: "meguru",
        name: "外景综艺",
        note: "一整天录影",
        category: "appearance",
        length: 3,
        slots: null,
      },
      {
        id: `${weekId}-eve`,
        character_id: "mano",
        name: "夜间电台",
        note: "晚上直播",
        category: "appearance",
        length: 1,
        slots: ["evening"],
      },
    ];
    store.getDatabase().run(
      `INSERT INTO schedule_weeks (week_id, published_at, jobs_json) VALUES (?, ?, ?)`,
      [weekId, pubAt, JSON.stringify(customJobs)],
    );

    // Invalid weekId throws 404 ScheduleHttpError
    await expect(
      saveWeekPlacements(store, "2026-01-06", [], "Asia/Shanghai", new Date("2026-01-06T06:00:00+08:00")),
    ).rejects.toMatchObject({ status: 404 });

    // Unpublished week returns NOT_PUBLISHED without drawing
    const beforePub = await saveWeekPlacements(
      store,
      "2026-01-12",
      [{ job_id: "2026-01-12-anything", day: 0, slot: 0 }],
      "Asia/Shanghai",
      new Date("2026-01-06T10:00:00+08:00"),
    );
    expect(beforePub.saved).toEqual([]);
    expect(beforePub.returned).toEqual([
      { job_id: "2026-01-12-anything", day: 0, slot: 0, reason: NOT_PUBLISHED },
    ]);
    expect(
      store
        .getDatabase()
        .get(`SELECT week_id FROM schedule_weeks WHERE week_id = '2026-01-12'`),
    ).toBeNull();

    // Now: Tuesday 2026-01-06 14:00 Beijing time (day=1, slot 0 past, slot 1 now/under-way, slot 2 future)
    const tuesdayAfternoon = new Date("2026-01-06T14:00:00+08:00");
    const batch: Placement[] = [
      // Past slot (Tuesday morning) -> PAST
      { job_id: `${weekId}-one`, day: 1, slot: 0 },
      // Under-way slot (Tuesday afternoon) -> UNDER_WAY
      { job_id: `${weekId}-one`, day: 1, slot: 1 },
      // Whole day placed in afternoon -> WHOLE_DAY_FROM_MORNING
      { job_id: `${weekId}-whole`, day: 2, slot: 1 },
      // Length 2 placed in evening -> NO_ROOM_THAT_DAY
      { job_id: `${weekId}-two`, day: 2, slot: 2 },
      // Restricted slots (afternoon/evening) placed starting morning -> 只能排在下午和晚上
      { job_id: `${weekId}-two`, day: 2, slot: 0 },
      // Unknown job id -> NOT_THIS_WEEK
      { job_id: `${weekId}-missing`, day: 3, slot: 0 },
      // Valid: whole day on Wednesday morning (occupies day=2, slots 0,1,2)
      { job_id: `${weekId}-whole`, day: 2, slot: 0 },
      // Conflicts with just-saved whole day on Wednesday evening -> TAKEN
      { job_id: `${weekId}-eve`, day: 2, slot: 2 },
      // Valid: eve on Tuesday evening (future)
      { job_id: `${weekId}-eve`, day: 1, slot: 2 },
      // Duplicate job in same batch -> ALREADY_SAVED
      { job_id: `${weekId}-eve`, day: 3, slot: 2 },
      // Valid: length-2 restricted job on Thursday afternoon+evening
      { job_id: `${weekId}-two`, day: 3, slot: 1 },
    ];

    const result = await saveWeekPlacements(store, weekId, batch, "Asia/Shanghai", tuesdayAfternoon);
    expect(result.saved).toEqual([
      { job_id: `${weekId}-whole`, day: 2, slot: 0 },
      { job_id: `${weekId}-eve`, day: 1, slot: 2 },
      { job_id: `${weekId}-two`, day: 3, slot: 1 },
    ]);
    expect(result.returned).toEqual([
      { job_id: `${weekId}-one`, day: 1, slot: 0, reason: PAST },
      { job_id: `${weekId}-one`, day: 1, slot: 1, reason: UNDER_WAY },
      { job_id: `${weekId}-whole`, day: 2, slot: 1, reason: WHOLE_DAY_FROM_MORNING },
      { job_id: `${weekId}-two`, day: 2, slot: 2, reason: NO_ROOM_THAT_DAY },
      { job_id: `${weekId}-two`, day: 2, slot: 0, reason: "只能排在下午和晚上" },
      { job_id: `${weekId}-missing`, day: 3, slot: 0, reason: NOT_THIS_WEEK },
      { job_id: `${weekId}-eve`, day: 2, slot: 2, reason: TAKEN },
      { job_id: `${weekId}-eve`, day: 3, slot: 2, reason: ALREADY_SAVED },
    ]);

    // Subsequent save attempt colliding with already persisted slot (day=3, slot=2) -> TAKEN
    const secondSave = await saveWeekPlacements(
      store,
      weekId,
      [{ job_id: `${weekId}-one`, day: 3, slot: 2 }],
      "Asia/Shanghai",
      tuesdayAfternoon,
    );
    expect(secondSave.saved).toEqual([]);
    expect(secondSave.returned).toEqual([
      { job_id: `${weekId}-one`, day: 3, slot: 2, reason: TAKEN },
    ]);

    // Before 06:00 on the same day, all 3 slots of today are still future and allowed
    const earlyMorning = new Date("2026-01-09T04:30:00+08:00"); // Friday 04:30 (day=4)
    const fridayMorning = await saveWeekPlacements(
      store,
      weekId,
      [{ job_id: `${weekId}-one`, day: 4, slot: 0 }],
      "Asia/Shanghai",
      earlyMorning,
    );
    expect(fridayMorning.saved).toEqual([{ job_id: `${weekId}-one`, day: 4, slot: 0 }]);
    expect(fridayMorning.returned).toEqual([]);
  });

  it("settles completed placements (+0.5 affinity bypassing daily cap & advancing cooldown thaw) exactly once", async () => {
    const weekId = "2026-01-05";
    const pubAt = publishedAtForWeek(weekId);
    const jobs: Job[] = [
      {
        id: `${weekId}-mano-1`,
        character_id: "mano",
        name: "声乐练习",
        note: "练气",
        category: "practice",
        length: 1,
        slots: null,
      },
      {
        id: `${weekId}-hiori-1`,
        character_id: "hiori",
        name: "舞蹈练习",
        note: "排练新曲",
        category: "practice",
        length: 2,
        slots: null,
      },
    ];
    store.getDatabase().run(
      `INSERT INTO schedule_weeks (week_id, published_at, jobs_json) VALUES (?, ?, ?)`,
      [weekId, pubAt, JSON.stringify(jobs)],
    );

    const mondayDawn = new Date("2026-01-05T05:00:00+08:00");
    // Place mano on Monday morning (ends 12:00) and hiori on Monday afternoon+evening (ends 24:00)
    await saveWeekPlacements(
      store,
      weekId,
      [
        { job_id: `${weekId}-mano-1`, day: 0, slot: 0 },
        { job_id: `${weekId}-hiori-1`, day: 0, slot: 1 },
      ],
      "Asia/Shanghai",
      mondayDawn,
    );

    // Max out mano's daily turn affinity cap (0.6/day) on 2026-01-05
    const mondayNoonPlus = new Date("2026-01-05T12:30:00+08:00");
    for (let i = 0; i < 8; i += 1) {
      applyTurnAffinityInTx(store.getDatabase(), "mano", mondayNoonPlus);
    }
    const manoBefore = readAffinityInTx(store.getDatabase(), "mano", mondayNoonPlus);
    expect(manoBefore.gainedToday).toBeCloseTo(GAINS_PER_DAY, 5);
    const manoScoreBefore = manoBefore.score;

    // Put hiori into cooldown right at mondayNoonPlus near thaw threshold (score = 9.6 < 10.0)
    await adjustAffinity(store, "hiori", -50, { now: mondayNoonPlus }); // hits 0 -> enters cooldown
    await adjustAffinity(store, "hiori", 9.6, { now: mondayNoonPlus });
    const hioriBefore = readAffinityInTx(store.getDatabase(), "hiori", mondayNoonPlus);
    expect(hioriBefore.score).toBeCloseTo(9.6, 5);
    expect(hioriBefore.cooling).toBe(true);
    expect(hioriBefore.cooldown_until).not.toBeNull();

    // At Monday 12:30: mano's morning job is DONE; hiori's afternoon+evening job is UNDER WAY
    const viewAtNoon = await getOpenSchedule(store, "Asia/Shanghai", mondayNoonPlus);
    expect(viewAtNoon.first_week).toBe(weekId);

    const manoAfterFirst = readAffinityInTx(store.getDatabase(), "mano", mondayNoonPlus);
    expect(manoAfterFirst.score).toBeCloseTo(manoScoreBefore + JOB_DONE_AFFINITY_STEP, 5);
    // Still cooling for hiori because her job hasn't finished yet
    expect(getAffinityStatus(store, "hiori", mondayNoonPlus).cooldown_until).not.toBeNull();

    // Calling settle again at the same time must be idempotent (0 newly settled)
    const repeatSettled = await settleCompletedPlacements(store, "Asia/Shanghai", mondayNoonPlus);
    expect(repeatSettled).toBe(0);
    expect(readAffinityInTx(store.getDatabase(), "mano", mondayNoonPlus).score).toBeCloseTo(
      manoScoreBefore + JOB_DONE_AFFINITY_STEP,
      5,
    );

    // Next morning Tuesday 00:05: hiori's job is now DONE -> +0.5 pushes score past THAW (10.0) and thaws cooldown!
    const tuesdayMidnight = new Date("2026-01-06T00:05:00+08:00");
    // Reset hiori score right before midnight to 9.6 while cooling so passive recovery alone wouldn't thaw it
    store.getDatabase().run(
      `UPDATE character_affinity SET score = 9.6, cooldown_until = ?, updated_at = ? WHERE character_id = 'hiori'`,
      [new Date(tuesdayMidnight.getTime() + 3_600_000).toISOString(), tuesdayMidnight.toISOString()],
    );

    const settledNextDay = await settleCompletedPlacements(store, "Asia/Shanghai", tuesdayMidnight);
    expect(settledNextDay).toBe(1);
    const hioriAfter = readAffinityInTx(store.getDatabase(), "hiori", tuesdayMidnight);
    expect(hioriAfter.score).toBeCloseTo(10.1, 5);
    expect(hioriAfter.cooling).toBe(false);
    expect(hioriAfter.cooldown_until).toBeNull();
  });

  it("reads past weeks read-only with only saved jobs and enforces PAST_AT_ONCE = 6 limit", async () => {
    const w1 = "2026-01-05";
    const w2 = "2026-01-12";
    const w1Jobs = await ensureWeekJobs(store, w1);
    await saveWeekPlacements(
      store,
      w1,
      [{ job_id: w1Jobs[0].id, day: 0, slot: 0 }],
      "Asia/Shanghai",
      new Date("2026-01-05T05:00:00+08:00"),
    );

    // Now in week 2026-01-19: w1 and w2 are past, 2026-01-19 is this_week
    const nowInW3 = new Date("2026-01-20T10:00:00+08:00");
    const past = await getPastScheduleWeeks(store, w1, "2026-01-19", "Asia/Shanghai", nowInW3);

    // Strictly before this_week (2026-01-19 excluded)
    expect(past.weeks.map((w) => w.id)).toEqual([w1, w2]);
    // w1 includes ONLY the 1 saved job, not all ~17 drawn jobs
    expect(past.weeks[0].placements).toEqual([{ job_id: w1Jobs[0].id, day: 0, slot: 0 }]);
    expect(past.weeks[0].jobs).toEqual([w1Jobs[0]]);
    // w2 was never drawn and has no placements; read-only must NOT draw w2
    expect(past.weeks[1].placements).toEqual([]);
    expect(past.weeks[1].jobs).toEqual([]);
    expect(
      store.getDatabase().get(`SELECT week_id FROM schedule_weeks WHERE week_id = ?`, [w2]),
    ).toBeNull();

    // Asking for 7 weeks (> PAST_AT_ONCE = 6) throws 400 TooManyWeeksError
    await expect(
      getPastScheduleWeeks(
        store,
        "2025-12-01",
        "2026-01-12",
        "Asia/Shanghai",
        nowInW3,
      ),
    ).rejects.toThrow(TooManyWeeksError);
    try {
      await getPastScheduleWeeks(store, "2025-12-01", "2026-01-12", "Asia/Shanghai", nowInW3);
    } catch (err) {
      expect(err).toBeInstanceOf(ScheduleHttpError);
      expect((err as ScheduleHttpError).status).toBe(400);
      expect(PAST_AT_ONCE).toBe(6);
    }

    // Invalid date throws 400
    await expect(
      getPastScheduleWeeks(store, "2026-99-99", w1, "Asia/Shanghai", nowInW3),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("formats character's saved this-week and next-week schedule for prompt injection", async () => {
    const thisWeek = "2026-01-05";
    const nextWeek = "2026-01-12";
    store.getDatabase().run(
      `INSERT INTO schedule_weeks (week_id, published_at, jobs_json) VALUES (?, ?, ?)`,
      [
        thisWeek,
        publishedAtForWeek(thisWeek),
        JSON.stringify([
          {
            id: `${thisWeek}-done`,
            character_id: "mano",
            name: "晨练",
            note: "练发声",
            category: "practice",
            length: 1,
            slots: null,
          },
          {
            id: `${thisWeek}-now`,
            character_id: "mano",
            name: "杂志采访",
            note: "聊聊新单曲",
            category: "appearance",
            length: 1,
            slots: null,
          },
          {
            id: `${thisWeek}-other`,
            character_id: "hiori",
            name: "别家工作",
            note: "不应出现在真乃提示词里",
            category: "business",
            length: 1,
            slots: null,
          },
        ] satisfies Job[]),
      ],
    );
    store.getDatabase().run(
      `INSERT INTO schedule_weeks (week_id, published_at, jobs_json) VALUES (?, ?, ?)`,
      [
        nextWeek,
        publishedAtForWeek(nextWeek),
        JSON.stringify([
          {
            id: `${nextWeek}-future`,
            character_id: "mano",
            name: "外景拍摄",
            note: "拍一整天外景",
            category: "appearance",
            length: 3,
            slots: null,
          },
        ] satisfies Job[]),
      ],
    );

    // Before saving anything -> null
    const nowWedAfternoon = new Date("2026-01-07T14:00:00+08:00");
    expect(formatCharacterScheduleForPrompt(store, "mano", "Asia/Shanghai", nowWedAfternoon)).toBeNull();

    // Insert placements for this week (Tue morning = done, Wed afternoon = under way, Thu morning = hiori)
    // and next week (Mon whole day = mano)
    const db = store.getDatabase();
    db.run(
      `INSERT INTO schedule_placements (week_id, job_id, day, slot, created_at, rewarded) VALUES
       (?, ?, 1, 0, '2026-01-05T00:00:00Z', 0),
       (?, ?, 2, 1, '2026-01-05T00:00:00Z', 0),
       (?, ?, 3, 0, '2026-01-05T00:00:00Z', 0),
       (?, ?, 0, 0, '2026-01-05T00:00:00Z', 0)`,
      [thisWeek, `${thisWeek}-done`, thisWeek, `${thisWeek}-now`, thisWeek, `${thisWeek}-other`, nextWeek, `${nextWeek}-future`],
    );

    const prompt = formatCharacterScheduleForPrompt(store, "mano", "Asia/Shanghai", nowWedAfternoon);
    expect(prompt).not.toBeNull();
    expect(prompt!).toContain("周二（昨天）上午：晨练——练发声（做完了）");
    expect(prompt!).toContain("现在（下午 12–18 点）你正在杂志采访：聊聊新单曲。");
    expect(prompt!).toContain("下周一全天".replace("全天", "一整天") + "：外景拍摄——拍一整天外景");
    expect(prompt!).not.toContain("别家工作");
  });
});
