// Local weekly schedule engine ported from `backend/src/eidolon/schedule.py`
// and aligned with `frontend/src/lib/schedule.ts`.
//
// Manages deterministic 4-week idol rotation & job drawing, Beijing Monday 00:00 publication
// boundaries, per-slot placement validation, past-week readback, automatic +0.5 affinity
// settlement for completed placements, and prompt formatting for conversations.

import type {
  Job,
  JobCategory,
  OpenSchedule,
  Placement,
  Returned,
  Saved,
  SlotName,
  Week,
  When,
} from "@/lib/schedule";
import {
  getPublicCatalog,
  listBundledCharacters,
  listBundledJobs,
  type BundledJob,
} from "@mobile/engine/catalog";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { adjustAffinityInTx } from "@mobile/engine/gameplay/affinity";
import { effectiveTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";
import { isOfficeStaff } from "@mobile/engine/prompt/world";

export const FIRST_WEEK = "2026-01-05";
export const ROTATION = 4;
export const JOBS_EACH: readonly [number, number] = [2, 3];
export const LENGTH_IN_ALL: readonly [number, number] = [24, 27];
export const DRAW_TRIES = 100;
export const DAYS = 7;
export const PAST_AT_ONCE = 6;
export const SLOT_HOURS = 6;
export const JOB_DONE_AFFINITY_STEP = 0.5;

export const SLOTS: readonly SlotName[] = ["morning", "afternoon", "evening"] as const;
export const WORK_CATEGORIES: ReadonlySet<JobCategory> = new Set<JobCategory>([
  "practice",
  "appearance",
  "business",
]);
export const SLOT_NAMES: Readonly<Record<SlotName, string>> = {
  morning: "上午",
  afternoon: "下午",
  evening: "晚上",
};

// Placement refusal reasons matching `backend/src/eidolon/schedule.py` & `frontend/src/i18n/zh.ts`.
export const WHOLE_DAY_FROM_MORNING = "一整天的工作只能从上午排";
export const NO_ROOM_THAT_DAY = "当天排不下";
export const PAST = "已经过了";
export const UNDER_WAY = "正在进行";
export const TAKEN = "格子里有别的工作";
export const NOT_PUBLISHED = "这一周的工作还没有发布";
export const NOT_THIS_WEEK = "这项工作不在这一周";
export const ALREADY_SAVED = "这项工作已经保存过了";
export const INVALID_CELL = "时间格无效";

const BEIJING_UTC_OFFSET_HOURS = 8;
const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEKDAYS_ZH = ["一", "二", "三", "四", "五", "六", "日"] as const;
const DAYS_FROM_TODAY: Readonly<Record<number, string>> = {
  [-2]: "前天",
  [-1]: "昨天",
  [0]: "今天",
  [1]: "明天",
  [2]: "后天",
};

const HER_JOBS_HEADER =
  "制作人给你排了这些工作（日程定了就不会再变；制作人在对话里说取消或改期，你还是按日程上的来）：";
const UNDER_WAY_SUFFIX =
  "说话可以带着这个状态（抽空回、在休息），不用每句都提，说过就不再反复说。";
const ABOUT_HER_JOBS =
  "这些是你的制作人排的，你可以按你们的关系抱怨或期待；私人的安排也算他给你留出的时间。" +
  "做完的工作你可以自己说过程和感受（顺不顺、累不累、小插曲），" +
  "不要编后续的安排和结果（补拍、播出日期、因此接到的新工作、和别人的合作）。" +
  "只在相关的时候提起，不在开头就说；同一项在这段对话里说过就不再主动提。别的偶像的安排你不清楚。";

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleError";
  }
}

export class ScheduleHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ScheduleHttpError";
    this.status = status;
  }
}

export class TooManyWeeksError extends ScheduleHttpError {
  constructor() {
    super(400, `一次最多读 ${PAST_AT_ONCE} 周`);
    this.name = "TooManyWeeksError";
  }
}

export interface LocalScheduleNow {
  date: string;
  week: string;
  day: number;
  hour: number;
}

interface ScheduleWeekRow extends Record<string, unknown> {
  week_id: string;
  published_at: string;
  jobs_json: string;
}

interface SchedulePlacementRow extends Record<string, unknown> {
  week_id: string;
  job_id: string;
  day: number;
  slot: number;
  created_at: string;
  rewarded: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseIsoDate(ymd: string): { year: number; month: number; day: number } | null {
  const match = ISO_DATE_RE.exec(ymd);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function addIsoDays(ymd: string, deltaDays: number): string {
  const parsed = parseIsoDate(ymd);
  if (!parsed) {
    throw new ScheduleHttpError(400, `无效日期：${ymd}`);
  }
  return new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + deltaDays))
    .toISOString()
    .slice(0, 10);
}

function diffIsoDays(fromYmd: string, toYmd: string): number {
  const a = parseIsoDate(fromYmd);
  const b = parseIsoDate(toYmd);
  if (!a || !b) {
    throw new ScheduleHttpError(400, "无效日期");
  }
  const fromUtc = Date.UTC(a.year, a.month - 1, a.day);
  const toUtc = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((toUtc - fromUtc) / MS_PER_DAY);
}

/** Weekday index where 0 = Monday .. 6 = Sunday. */
function weekdayMondayZero(ymd: string): number {
  const parsed = parseIsoDate(ymd);
  if (!parsed) {
    throw new ScheduleHttpError(400, `无效日期：${ymd}`);
  }
  const sunZero = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay();
  return (sunZero + DAYS - 1) % DAYS;
}

function mondayOfIsoDate(ymd: string): string {
  return addIsoDays(ymd, -weekdayMondayZero(ymd));
}

function floorDivMod(dividend: number, divisor: number): [number, number] {
  const q = Math.floor(dividend / divisor);
  const r = dividend - q * divisor;
  return [q, r];
}

// ---------------------------------------------------------------------------
// Pure JS deterministic PRNG (cyrb128 seed hash + sfc32 generator)
// ---------------------------------------------------------------------------

function hashSeed128(seed: string): [number, number, number, number] {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < seed.length; i += 1) {
    const k = seed.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  return [(h1 ^ h2 ^ h3 ^ h4) >>> 0, (h2 ^ h1) >>> 0, (h3 ^ h1) >>> 0, (h4 ^ h1) >>> 0];
}

class DeterministicRng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(seed: string) {
    const [a, b, c, d] = hashSeed128(seed);
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    // Warm up state
    for (let i = 0; i < 12; i += 1) {
      this.nextUint32();
    }
  }

  nextUint32(): number {
    this.a >>>= 0;
    this.b >>>= 0;
    this.c >>>= 0;
    this.d >>>= 0;
    let t = (this.a + this.b) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.d = (this.d + 1) | 0;
    t = (t + this.d) | 0;
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }

  /** Unbiased integer in `[0, bound)`. */
  nextInt(bound: number): number {
    if (bound <= 1) return 0;
    const limit = Math.floor(0x1_0000_0000 / bound) * bound;
    let value = this.nextUint32();
    while (value >= limit) {
      value = this.nextUint32();
    }
    return value % bound;
  }

  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = this.nextInt(i + 1);
      const tmp = items[i];
      items[i] = items[j];
      items[j] = tmp;
    }
    return items;
  }
}

// ---------------------------------------------------------------------------
// Week calendar & Beijing publication boundary helpers
// ---------------------------------------------------------------------------

/** Returns the Monday (`YYYY-MM-DD`) of the week containing `date` in timezone `tz`. */
export function mondayOfWeek(date: Date, tz: string): string {
  const safeTz = effectiveTimeZone(
    {
      form_of_address: null,
      gender: null,
      timezone: null,
      birthday: null,
      city: null,
    },
    tz,
  );
  const parts = getZonedDateTimeParts(date, safeTz);
  const localDate = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
  return mondayOfIsoDate(localDate);
}

/** Whether `weekId` is a valid `YYYY-MM-DD` calendar date falling on a Monday. */
export function isValidMonday(weekId: string): boolean {
  if (typeof weekId !== "string") return false;
  if (parseIsoDate(weekId) === null) return false;
  return weekdayMondayZero(weekId) === 0;
}

/** UTC ISO timestamp of Beijing Monday 00:00:00 (`UTC+8`) for `weekId`. */
export function publishedAtForWeek(weekId: string): string {
  const parsed = parseIsoDate(weekId);
  if (!parsed) {
    throw new ScheduleHttpError(400, `无效周号：${weekId}`);
  }
  return new Date(
    Date.UTC(parsed.year, parsed.month - 1, parsed.day, -BEIJING_UTC_OFFSET_HOURS, 0, 0, 0),
  ).toISOString();
}

/** Returns the Monday `YYYY-MM-DD` 7 days after `weekId`. */
export function nextWeekStart(weekId: string): string {
  return addIsoDays(weekId, DAYS);
}

/** Resolves local date, week Monday, weekday (0 = Mon), and hour (0..23) in `tz`. */
export function localNowInZone(tz: string, now: Date): LocalScheduleNow {
  const parts = getZonedDateTimeParts(now, tz);
  const date = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
  const day = (parts.weekday + DAYS - 1) % DAYS;
  return {
    date,
    week: addIsoDays(date, -day),
    day,
    hour: parts.hour,
  };
}

/**
 * Whether `slot` (0..2) on `day` (0..6) of `weekId` is past, under way (`now`), or future,
 * matching `schedule.py:time_of` and `frontend/src/lib/schedule.ts:timeOf`.
 */
export function timeOfSlot(
  local: LocalScheduleNow,
  weekId: string,
  day: number,
  slot: number,
): When {
  if (weekId !== local.week) {
    return weekId < local.week ? "past" : "future";
  }
  if (day !== local.day) {
    return day < local.day ? "past" : "future";
  }
  if (local.hour < SLOT_HOURS) {
    return "future";
  }
  const current = Math.floor(local.hour / SLOT_HOURS) - 1;
  return slot < current ? "past" : slot === current ? "now" : "future";
}

/** Whether a placement's final slot is already in the past. */
export function isJobDone(
  local: LocalScheduleNow,
  weekId: string,
  day: number,
  slot: number,
  length: number,
): boolean {
  return timeOfSlot(local, weekId, day, slot + length - 1) === "past";
}

function joinedSlotNames(slots: readonly SlotName[]): string {
  const ordered = SLOTS.filter((s) => slots.includes(s)).map((s) => SLOT_NAMES[s]);
  if (ordered.length <= 1) return ordered[0] ?? "";
  return `${ordered.slice(0, -1).join("、")}和${ordered[ordered.length - 1]}`;
}

/**
 * Validates whether `job` can be placed starting at `(day, slot)`.
 * Returns the exact Chinese refusal reason string or `null` when allowed.
 */
export function whyNotPlacement(
  job: Job,
  day: number,
  slot: number,
  whenOf: (day: number, slot: number) => When,
  isTaken: (day: number, slot: number) => boolean,
): string | null {
  if (
    !Number.isInteger(day) ||
    day < 0 ||
    day >= DAYS ||
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot >= SLOTS.length
  ) {
    return INVALID_CELL;
  }
  if (slot + job.length > SLOTS.length) {
    return job.length === SLOTS.length ? WHOLE_DAY_FROM_MORNING : NO_ROOM_THAT_DAY;
  }
  for (let s = slot; s < slot + job.length; s += 1) {
    const when = whenOf(day, s);
    if (when === "past") return PAST;
    if (when === "now") return UNDER_WAY;
    if (job.slots !== null && !job.slots.includes(SLOTS[s])) {
      return `只能排在${joinedSlotNames(job.slots)}`;
    }
    if (isTaken(day, s)) {
      return TAKEN;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Deterministic 4-week rotation drawing & persistence
// ---------------------------------------------------------------------------

/** Returns idol character IDs in official idol order, excluding office staff (e.g. Hazuki). */
export function getEligibleIdolIds(): string[] {
  const world = getPublicCatalog().world;
  return listBundledCharacters()
    .filter((c) => !world || !isOfficeStaff(world, c.name))
    .map((c) => c.id);
}

function drawOnce(
  rng: DeterministicRng,
  idols: readonly string[],
  jobs: readonly BundledJob[],
): Array<[string, BundledJob]> | null {
  const left = [...jobs];
  rng.shuffle(left);
  const drawn: Array<[string, BundledJob]> = [];

  for (const idol of idols) {
    const workIdx = left.findIndex((j) => WORK_CATEGORIES.has(j.category));
    if (workIdx < 0) return null;
    const [work] = left.splice(workIdx, 1);
    const given: BundledJob[] = [work];

    const targetCount = JOBS_EACH[0] + rng.nextInt(JOBS_EACH[1] - JOBS_EACH[0] + 1);
    for (let k = 0; k < targetCount - 1; k += 1) {
      const hasPrivate = given.some((j) => j.category === "private");
      const moreIdx = left.findIndex((j) => !(hasPrivate && j.category === "private"));
      if (moreIdx < 0) return null;
      const [more] = left.splice(moreIdx, 1);
      given.push(more);
    }

    for (const item of given) {
      drawn.push([idol, item]);
    }
  }

  return drawn;
}

/**
 * Deterministically draws the jobs for Monday `weekId`:
 * - 4-week round rotation starting at `FIRST_WEEK` (`2026-01-05`), excluding office staff;
 * - Each of the week's idols gets 2–3 jobs (at least 1 work category, at most 1 private),
 *   no duplicate listed job within the week, total slot length within `24..27`.
 */
export function drawWeekJobs(
  weekId: string,
  idols: readonly string[] = getEligibleIdolIds(),
  jobs: readonly BundledJob[] = listBundledJobs(),
): Job[] {
  if (!isValidMonday(weekId)) {
    throw new ScheduleHttpError(400, `周号必须是周一日期：${weekId}`);
  }
  const weekOffset = Math.floor(diffIsoDays(FIRST_WEEK, weekId) / DAYS);
  const [roundNumber, group] = floorDivMod(weekOffset, ROTATION);

  const shuffled = [...idols];
  new DeterministicRng(`round ${roundNumber}`).shuffle(shuffled);
  const size = Math.floor(shuffled.length / ROTATION);
  const more = shuffled.length % ROTATION;
  const start = group * size + Math.min(group, more);
  const count = size + (group < more ? 1 : 0);
  const ofTheWeek = shuffled.slice(start, start + count);

  const drawing = new DeterministicRng(`week ${weekId}`);
  const [least, most] = LENGTH_IN_ALL;

  for (let attempt = 0; attempt < DRAW_TRIES; attempt += 1) {
    const drawn = drawOnce(drawing, ofTheWeek, jobs);
    if (!drawn) continue;
    const totalLength = drawn.reduce((acc, [, j]) => acc + j.length, 0);
    if (totalLength < least || totalLength > most) continue;

    const usedIds = new Set<string>();
    return drawn.map(([idolId, listed]) => {
      const baseId = `${weekId}-${listed.id}`;
      let id = baseId;
      let seq = 2;
      while (usedIds.has(id)) {
        id = `${baseId}-${seq}`;
        seq += 1;
      }
      usedIds.add(id);
      return {
        id,
        character_id: idolId,
        name: listed.name,
        note: listed.note,
        category: listed.category,
        length: listed.length,
        slots: listed.slots ? [...listed.slots] : null,
      };
    });
  }

  throw new ScheduleError(
    `工作清单抽不出 ${weekId} 这一周的工作：每位 ${JOBS_EACH[0]} 到 ${JOBS_EACH[1]} 项、` +
      `至少一项工作类、最多一项私人、总时长 ${least} 到 ${most} 段，试了 ${DRAW_TRIES} 次都不行`,
  );
}

function parseJobsJson(raw: string): Job[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed as Job[];
  } catch {
    return [];
  }
}

function readWeekJobsInTx(db: SqlDatabase, weekId: string): Job[] | null {
  const row = db.get<ScheduleWeekRow>(
    `SELECT week_id, published_at, jobs_json FROM schedule_weeks WHERE week_id = ?`,
    [weekId],
  );
  if (!row) return null;
  return parseJobsJson(row.jobs_json);
}

function ensureWeekJobsInTx(db: SqlDatabase, weekId: string): Job[] {
  const existing = readWeekJobsInTx(db, weekId);
  if (existing !== null) {
    return existing;
  }
  const drawn = drawWeekJobs(weekId);
  const pubAt = publishedAtForWeek(weekId);
  db.run(
    `INSERT OR IGNORE INTO schedule_weeks (week_id, published_at, jobs_json)
     VALUES (?, ?, ?)`,
    [weekId, pubAt, JSON.stringify(drawn)],
  );
  return readWeekJobsInTx(db, weekId) ?? drawn;
}

/** Ensures `weekId`'s jobs are drawn and persisted in `schedule_weeks`, returning the frozen list. */
export async function ensureWeekJobs(store: LocalStore, weekId: string): Promise<Job[]> {
  if (!isValidMonday(weekId)) {
    throw new ScheduleHttpError(400, `周号必须是周一日期：${weekId}`);
  }
  const existing = readWeekJobsInTx(store.getDatabase(), weekId);
  if (existing !== null) {
    return existing;
  }
  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => ensureWeekJobsInTx(store.getDatabase(), weekId)),
  );
}

function readPlacementsInTx(db: SqlDatabase, weekId: string): Placement[] {
  const rows = db.all<SchedulePlacementRow>(
    `SELECT week_id, job_id, day, slot, created_at, rewarded
     FROM schedule_placements
     WHERE week_id = ?
     ORDER BY day ASC, slot ASC`,
    [weekId],
  );
  return rows.map((r) => ({
    job_id: r.job_id,
    day: Number(r.day),
    slot: Number(r.slot),
  }));
}

function readFirstWeekInTx(db: SqlDatabase): string | null {
  const row = db.get<{ first_week: string | null }>(
    `SELECT MIN(week_id) AS first_week FROM schedule_placements`,
  );
  return row?.first_week ?? null;
}

function cellKey(day: number, slot: number): string {
  return `${day}:${slot}`;
}

function cellsOf(placement: Placement, length: number): string[] {
  const keys: string[] = [];
  for (let s = placement.slot; s < placement.slot + length; s += 1) {
    keys.push(cellKey(placement.day, s));
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Affinity settlement for completed placements
// ---------------------------------------------------------------------------

/**
 * Settles all completed (`isJobDone === true`) and unrewarded (`rewarded = 0`) placements:
 * grants `+0.5` affinity (bypassing daily turn cap and advancing cooldown thaw) and sets `rewarded = 1`.
 * Returns the number of newly settled placements.
 */
export async function settleCompletedPlacements(
  store: LocalStore,
  timezone: string,
  now: Date = new Date(),
): Promise<number> {
  const effectiveTz = effectiveTimeZone(store.getProfile(), timezone);
  const local = localNowInZone(effectiveTz, now);

  const db = store.getDatabase();
  const candidates = findUnrewardedDoneInTx(db, local);
  if (candidates.length === 0) {
    return 0;
  }

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const txDb = store.getDatabase();
      const pending = findUnrewardedDoneInTx(txDb, local);
      let settled = 0;
      for (const item of pending) {
        const res = txDb.run(
          `UPDATE schedule_placements
           SET rewarded = 1
           WHERE week_id = ? AND job_id = ? AND rewarded = 0`,
          [item.weekId, item.jobId],
        );
        if (res.changes > 0) {
          adjustAffinityInTx(txDb, item.characterId, JOB_DONE_AFFINITY_STEP, {
            now,
            respectDailyTurnCap: false,
          });
          settled += 1;
        }
      }
      return settled;
    }),
  );
}

function findUnrewardedDoneInTx(
  db: SqlDatabase,
  local: LocalScheduleNow,
): Array<{ weekId: string; jobId: string; characterId: string }> {
  const rows = db.all<SchedulePlacementRow>(
    `SELECT week_id, job_id, day, slot, created_at, rewarded
     FROM schedule_placements
     WHERE rewarded = 0
     ORDER BY week_id ASC, day ASC, slot ASC`,
  );
  if (rows.length === 0) return [];

  const jobsByWeek = new Map<string, Map<string, Job>>();
  const done: Array<{ weekId: string; jobId: string; characterId: string }> = [];

  for (const row of rows) {
    let weekMap = jobsByWeek.get(row.week_id);
    if (!weekMap) {
      const list = readWeekJobsInTx(db, row.week_id) ?? [];
      weekMap = new Map(list.map((j) => [j.id, j]));
      jobsByWeek.set(row.week_id, weekMap);
    }
    const job = weekMap.get(row.job_id);
    if (!job) continue;
    if (isJobDone(local, row.week_id, Number(row.day), Number(row.slot), job.length)) {
      done.push({
        weekId: row.week_id,
        jobId: row.job_id,
        characterId: job.character_id,
      });
    }
  }

  return done;
}

// ---------------------------------------------------------------------------
// Core Schedule API operations
// ---------------------------------------------------------------------------

/**
 * Reads the producer's open schedule (`GET /api/schedule`), settling completed jobs' affinity
 * and drawing published weeks on first access.
 */
export async function getOpenSchedule(
  store: LocalStore,
  timezone: string,
  now: Date = new Date(),
): Promise<OpenSchedule> {
  const effectiveTz = effectiveTimeZone(store.getProfile(), timezone);
  await settleCompletedPlacements(store, effectiveTz, now);

  const local = localNowInZone(effectiveTz, now);
  const thisWeekId = local.week;
  const nextWeekId = nextWeekStart(thisWeekId);

  const thisPubAt = publishedAtForWeek(thisWeekId);
  const thisPublished = now.getTime() >= Date.parse(thisPubAt);
  const thisJobs = thisPublished ? await ensureWeekJobs(store, thisWeekId) : [];

  const nextPubAt = publishedAtForWeek(nextWeekId);
  const nextPublished = now.getTime() >= Date.parse(nextPubAt);
  const nextJobs = nextPublished ? await ensureWeekJobs(store, nextWeekId) : [];

  const db = store.getDatabase();
  const thisWeek: Week = {
    id: thisWeekId,
    published: thisPublished,
    published_at: thisPubAt,
    jobs: thisJobs,
    placements: thisPublished ? readPlacementsInTx(db, thisWeekId) : [],
  };

  const nextWeek: Week | null = nextPublished
    ? {
        id: nextWeekId,
        published: true,
        published_at: nextPubAt,
        jobs: nextJobs,
        placements: readPlacementsInTx(db, nextWeekId),
      }
    : null;

  return {
    enabled: true,
    timezone: effectiveTz,
    this_week: thisWeek,
    next_week: nextWeek,
    first_week: readFirstWeekInTx(db),
  };
}

/**
 * Reads past schedule weeks (`GET /api/schedule/weeks?from=...&to=...`), strictly before
 * `this_week` and at most `PAST_AT_ONCE` weeks at a time. Read-only: never draws or settles.
 */
export async function getPastScheduleWeeks(
  store: LocalStore,
  fromMonday: string,
  toMonday: string,
  timezone: string,
  now: Date = new Date(),
): Promise<{ weeks: Week[] }> {
  if (!parseIsoDate(fromMonday) || !parseIsoDate(toMonday)) {
    throw new ScheduleHttpError(400, "日期格式无效，应为 YYYY-MM-DD");
  }
  const start = mondayOfIsoDate(fromMonday);
  const end = mondayOfIsoDate(toMonday);
  if (end < start) {
    return { weeks: [] };
  }
  const spanWeeks = Math.floor(diffIsoDays(start, end) / DAYS) + 1;
  if (spanWeeks > PAST_AT_ONCE) {
    throw new TooManyWeeksError();
  }

  const effectiveTz = effectiveTimeZone(store.getProfile(), timezone);
  const thisWeekId = localNowInZone(effectiveTz, now).week;
  const db = store.getDatabase();

  const weeks: Week[] = [];
  for (let week = start; week <= end && week < thisWeekId; week = nextWeekStart(week)) {
    const placements = readPlacementsInTx(db, week);
    const placedIds = new Set(placements.map((p) => p.job_id));
    const allJobs = placedIds.size > 0 ? (readWeekJobsInTx(db, week) ?? []) : [];
    const jobs = allJobs.filter((j) => placedIds.has(j.id));
    weeks.push({
      id: week,
      published: true,
      published_at: publishedAtForWeek(week),
      jobs,
      placements,
    });
  }

  return { weeks };
}

/**
 * Validates and saves placements into `weekId` (`POST /api/schedule/weeks/:week`) in a single
 * transaction. Accepted items are persisted; rejected items are returned with exact reasons.
 */
export async function saveWeekPlacements(
  store: LocalStore,
  weekId: string,
  placements: readonly Placement[],
  timezone: string,
  now: Date = new Date(),
): Promise<Saved> {
  if (!isValidMonday(weekId)) {
    throw new ScheduleHttpError(404, "没有这一周");
  }

  const effectiveTz = effectiveTimeZone(store.getProfile(), timezone);
  const local = localNowInZone(effectiveTz, now);
  const thisWeekId = local.week;
  const nextWeekId = nextWeekStart(thisWeekId);
  const pubAt = publishedAtForWeek(weekId);
  const published = now.getTime() >= Date.parse(pubAt);
  const isCurrentOrNext = weekId === thisWeekId || weekId === nextWeekId;
  const nowIso = now.toISOString();

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      let jobsList: Job[] = [];
      if (published) {
        jobsList = isCurrentOrNext
          ? ensureWeekJobsInTx(db, weekId)
          : (readWeekJobsInTx(db, weekId) ?? []);
      }
      const jobsById = new Map<string, Job>(jobsList.map((j) => [j.id, j]));

      const existing = readPlacementsInTx(db, weekId);
      const savedIds = new Set<string>(existing.map((p) => p.job_id));
      const taken = new Set<string>();
      for (const p of existing) {
        const job = jobsById.get(p.job_id);
        if (job) {
          for (const key of cellsOf(p, job.length)) {
            taken.add(key);
          }
        }
      }

      const saved: Placement[] = [];
      const returned: Returned[] = [];

      for (const raw of placements) {
        const p: Placement = {
          job_id: raw.job_id,
          day: raw.day,
          slot: raw.slot,
        };

        let reason: string | null;
        const job = jobsById.get(p.job_id);
        if (!published) {
          reason = NOT_PUBLISHED;
        } else if (!job) {
          reason = NOT_THIS_WEEK;
        } else if (savedIds.has(p.job_id)) {
          reason = ALREADY_SAVED;
        } else {
          reason = whyNotPlacement(
            job,
            p.day,
            p.slot,
            (d, s) => timeOfSlot(local, weekId, d, s),
            (d, s) => taken.has(cellKey(d, s)),
          );
        }

        if (reason !== null) {
          returned.push({ ...p, reason });
          continue;
        }

        db.run(
          `INSERT INTO schedule_placements (week_id, job_id, day, slot, created_at, rewarded)
           VALUES (?, ?, ?, ?, ?, 0)`,
          [weekId, p.job_id, p.day, p.slot, nowIso],
        );
        saved.push(p);
        savedIds.add(p.job_id);
        for (const key of cellsOf(p, job!.length)) {
          taken.add(key);
        }
      }

      return { saved, returned };
    }),
  );
}

// ---------------------------------------------------------------------------
// Prompt formatting for a character's saved schedule (this week + next week)
// ---------------------------------------------------------------------------

function formatDayNamed(local: LocalScheduleNow, weekId: string, day: number): string {
  const prefix = weekId > local.week ? "下周" : "周";
  const base = `${prefix}${WEEKDAYS_ZH[day]}`;
  const targetDate = addIsoDays(weekId, day);
  const diff = diffIsoDays(local.date, targetDate);
  const near = DAYS_FROM_TODAY[diff];
  return near ? `${base}（${near}）` : base;
}

function formatSlotsNamed(slot: number, length: number): string {
  if (length === SLOTS.length) return "一整天";
  const first = SLOT_NAMES[SLOTS[slot]];
  const last = SLOT_NAMES[SLOTS[slot + length - 1]];
  return length === 1 ? first : `${first}到${last}`;
}

function isUnderWay(
  local: LocalScheduleNow,
  weekId: string,
  day: number,
  slot: number,
  length: number,
): boolean {
  for (let s = slot; s < slot + length; s += 1) {
    if (timeOfSlot(local, weekId, day, s) === "now") {
      return true;
    }
  }
  return false;
}

/**
 * Formats a character's saved jobs for this week and next week into concise Chinese prompt lines,
 * matching `backend/src/eidolon/schedule.py:schedule_lines`. Returns `null` when she has none.
 */
export function formatCharacterScheduleForPrompt(
  store: LocalStore,
  characterId: string,
  timezone: string,
  now: Date = new Date(),
): string | null {
  const effectiveTz = effectiveTimeZone(store.getProfile(), timezone);
  const local = localNowInZone(effectiveTz, now);
  const thisWeekId = local.week;
  const nextWeekId = nextWeekStart(thisWeekId);

  const db = store.getDatabase();
  const weeksToCheck = [thisWeekId, nextWeekId];
  const herJobs: Array<{ job: Job; weekId: string; day: number; slot: number }> = [];

  for (const wId of weeksToCheck) {
    const placements = readPlacementsInTx(db, wId);
    if (placements.length === 0) continue;
    const jobsList = readWeekJobsInTx(db, wId);
    if (!jobsList || jobsList.length === 0) continue;
    const byId = new Map<string, Job>(jobsList.map((j) => [j.id, j]));

    for (const p of placements) {
      const job = byId.get(p.job_id);
      if (!job || job.character_id !== characterId) continue;
      herJobs.push({ job, weekId: wId, day: p.day, slot: p.slot });
    }
  }

  if (herJobs.length === 0) {
    return null;
  }

  const listedLines: string[] = [];
  const underWayLines: string[] = [];
  const currentSlot = Math.floor(local.hour / SLOT_HOURS) - 1;

  for (const entry of herJobs) {
    const { job, weekId, day, slot } = entry;
    if (isUnderWay(local, weekId, day, slot, job.length)) {
      const slotLabel = SLOT_NAMES[SLOTS[currentSlot]] ?? "现在";
      const startH = SLOT_HOURS * (currentSlot + 1);
      const endH = SLOT_HOURS * (currentSlot + 2);
      underWayLines.push(
        `现在（${slotLabel} ${startH}–${endH} 点）你正在${job.name}：${job.note}。${UNDER_WAY_SUFFIX}`,
      );
    } else {
      const doneTag = isJobDone(local, weekId, day, slot, job.length) ? "（做完了）" : "";
      listedLines.push(
        `${formatDayNamed(local, weekId, day)}${formatSlotsNamed(slot, job.length)}：` +
          `${job.name}——${job.note}${doneTag}`,
      );
    }
  }

  return [HER_JOBS_HEADER, ...listedLines, ...underWayLines, ABOUT_HER_JOBS].join("\n");
}
