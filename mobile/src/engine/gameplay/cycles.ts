// Cycles tracking & LAPLACE-compatible prediction engine ported from
// `backend/src/eidolon/cycle_estimate.py` and `backend/src/eidolon/cycle_records.py`.

import type {
  CycleEstimate,
  CyclePeriod,
  CycleReason,
  CycleRecord,
  CyclesView,
  CycleToday,
  Her,
} from "@/lib/cycles";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { getBundledCharacter, listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { effectiveTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";

export const TYPICAL_CYCLE = 28;
export const TYPICAL_PERIOD = 5;
export const GAPS_WINDOW = 8;
export const SHORTEST_GAP = 15;
export const LONGEST_GAP = 60;
export const ANCHOR_MIN = 22;
export const ANCHOR_MAX = 38;
export const MISSED_TIMES = 1.6;
export const FOLDED_FROM = 45;
export const IRREGULAR_SPREAD = 7;
export const PERIODS_WINDOW = 6;
export const AHEAD_PERIODS = 3;
export const PREMENSTRUAL_DAYS = 5;
export const FEWEST_DAYS = 1;
export const MOST_DAYS = 10;

const REASONS_ORDER: readonly CycleReason[] = ["once", "irregular", "missed", "late"];
const CYCLES_PREF_KEY = "cycles_enabled";
const MS_PER_DAY = 86_400_000;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type CycleRefusalReason = "future" | "days" | "overlap";

export class CyclesOffError extends Error {
  constructor() {
    super("周期没有开");
    this.name = "CyclesOffError";
  }
}

export class CycleNotFoundError extends Error {
  constructor() {
    super("没有这条记录或这位角色");
    this.name = "CycleNotFoundError";
  }
}

export class CycleRefusedError extends Error {
  readonly reason: CycleRefusalReason;
  readonly overlapping: CycleRecord | null;

  constructor(reason: CycleRefusalReason, overlapping: CycleRecord | null = null) {
    let message: string;
    if (overlapping) {
      const [, m, d] = overlapping.first_day.split("-").map(Number);
      message = `和 ${m}月${d}日 那次重叠了，要改就编辑那一次`;
    } else if (reason === "future") {
      message = "不能记未来";
    } else {
      message = `天数应在 ${FEWEST_DAYS} 到 ${MOST_DAYS} 天之间`;
    }
    super(message);
    this.name = "CycleRefusedError";
    this.reason = reason;
    this.overlapping = overlapping;
  }
}

interface CycleRecordRow extends Record<string, unknown> {
  id: number;
  character_id: string;
  first_day: string;
  days: number;
  created_at: string;
}

/** Validates a strict `YYYY-MM-DD` calendar date string. */
export function isValidIsoDay(value: string): boolean {
  const match = ISO_DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function diffDays(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split("-").map(Number);
  const [ty, tm, td] = toIso.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / MS_PER_DAY);
}

function addDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeCycleStats(records: readonly CyclePeriod[]): {
  cycle: number;
  gaps: number[];
  reasons: Set<CycleReason>;
} {
  if (records.length === 1) {
    return { cycle: TYPICAL_CYCLE, gaps: [], reasons: new Set(["once"]) };
  }

  const reasons = new Set<CycleReason>();
  const allGaps: number[] = [];
  for (let i = 1; i < records.length; i += 1) {
    allGaps.push(diffDays(records[i - 1].first_day, records[i].first_day));
  }
  const recentDays = allGaps.slice(-GAPS_WINDOW);

  let gaps = recentDays.filter((g) => g >= SHORTEST_GAP && g <= LONGEST_GAP);
  if (gaps.length > 0) {
    const shortest = Math.min(...gaps);
    const anchor = Math.min(Math.max(shortest, ANCHOR_MIN), ANCHOR_MAX);
    gaps = gaps.filter((g) => g < anchor * MISSED_TIMES);
  }
  if (gaps.length < recentDays.length) {
    reasons.add("missed");
  }
  if (gaps.length >= 1 && gaps.length <= 2 && gaps.every((g) => g >= FOLDED_FROM)) {
    gaps = gaps.map((g) => g / Math.max(1, Math.round(g / TYPICAL_CYCLE)));
    reasons.add("missed");
  }
  if (gaps.length === 0) {
    return { cycle: TYPICAL_CYCLE, gaps: [], reasons };
  }
  if (Math.max(...gaps) - Math.min(...gaps) > IRREGULAR_SPREAD) {
    reasons.add("irregular");
  }
  return { cycle: roundHalfUp(median(gaps)), gaps, reasons };
}

function computeOffBy(records: readonly CyclePeriod[]): number | null {
  const diffs: number[] = [];
  for (let n = 1; n < records.length; n += 1) {
    const { cycle: estimated } = computeCycleStats(records.slice(0, n));
    const gap = diffDays(records[n - 1].first_day, records[n].first_day);
    if (gap >= SHORTEST_GAP && gap <= LONGEST_GAP && gap < estimated * MISSED_TIMES) {
      diffs.push(Math.abs(gap - estimated));
    }
  }
  if (diffs.length < 2) return null;
  const mean = diffs.reduce((acc, v) => acc + v, 0) / diffs.length;
  return Math.floor(mean * 10 + 0.5) / 10;
}

function computeTodayStatus(
  records: readonly CyclePeriod[],
  periods: readonly CyclePeriod[],
  today: string,
): CycleToday {
  for (const record of records) {
    const into = diffDays(record.first_day, today);
    if (into >= 0 && into < record.days) {
      return { kind: "recorded", day: into + 1 };
    }
  }
  for (const period of periods) {
    const into = diffDays(period.first_day, today);
    if (into >= 0 && into < period.days) {
      return { kind: "estimated" };
    }
    if (into >= -PREMENSTRUAL_DAYS && into < 0) {
      return { kind: "premenstrual" };
    }
  }
  return null;
}

/** Computes a cycle estimate from chronological user records on `today` (`YYYY-MM-DD`). */
export function estimateCycle(
  records: readonly CyclePeriod[],
  today: string,
): CycleEstimate | null {
  if (records.length === 0) return null;
  const sorted = [...records].sort((a, b) => a.first_day.localeCompare(b.first_day));
  const { cycle, gaps, reasons } = computeCycleStats(sorted);

  const period =
    gaps.length > 0
      ? roundHalfUp(median(sorted.slice(-PERIODS_WINDOW).map((r) => r.days)))
      : Math.max(sorted[sorted.length - 1].days, TYPICAL_PERIOD);

  const firstEstimated = addDays(sorted[sorted.length - 1].first_day, cycle);
  const periods: CyclePeriod[] = Array.from({ length: AHEAD_PERIODS }, (_, n) => ({
    first_day: addDays(firstEstimated, cycle * n),
    days: period,
  }));

  if (today > firstEstimated) {
    reasons.add("late");
  }

  return {
    cycle,
    period,
    reasons: REASONS_ORDER.filter((r) => reasons.has(r)),
    periods,
    off_by: computeOffBy(sorted),
    today: computeTodayStatus(sorted, periods, today),
  };
}

export function isCyclesEnabled(store: LocalStore): boolean {
  return store.getLocalPref(CYCLES_PREF_KEY) !== "0";
}

export async function setCyclesEnabled(store: LocalStore, on: boolean): Promise<void> {
  await store.setLocalPref(CYCLES_PREF_KEY, on ? "1" : "0");
}

function producerTodayIso(
  store: LocalStore,
  deviceTimeZone: string | null | undefined,
  now: Date,
): string {
  const tz = effectiveTimeZone(store.getProfile(), deviceTimeZone);
  const parts = getZonedDateTimeParts(now, tz);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function recordsOverlap(a: CyclePeriod, b: CyclePeriod): boolean {
  const aEnd = addDays(a.first_day, a.days);
  const bEnd = addDays(b.first_day, b.days);
  return a.first_day < bEnd && b.first_day < aEnd;
}

function readHerRecordsInTx(db: SqlDatabase, characterId: string): CycleRecord[] {
  const rows = db.all<CycleRecordRow>(
    `SELECT id, character_id, first_day, days, created_at
     FROM cycle_records
     WHERE character_id = ?
     ORDER BY first_day ASC, id ASC`,
    [characterId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    first_day: row.first_day,
    days: Number(row.days),
  }));
}

function buildHerView(db: SqlDatabase, characterId: string, today: string): Her {
  const records = readHerRecordsInTx(db, characterId);
  return {
    character_id: characterId,
    records,
    estimate: estimateCycle(records, today),
  };
}

function validateRecordInput(
  others: readonly CycleRecord[],
  firstDay: string,
  days: number,
  today: string,
): void {
  if (!isValidIsoDay(firstDay)) {
    throw new CycleRefusedError("future");
  }
  if (firstDay > today) {
    throw new CycleRefusedError("future");
  }
  if (!Number.isInteger(days) || days < FEWEST_DAYS || days > MOST_DAYS) {
    throw new CycleRefusedError("days");
  }
  const candidate: CyclePeriod = { first_day: firstDay, days };
  const overlapping = others.find((r) => recordsOverlap(r, candidate)) ?? null;
  if (overlapping) {
    throw new CycleRefusedError("overlap", overlapping);
  }
}

function parseRecordId(recordId: string): number {
  if (!/^\d+$/.test(recordId)) {
    throw new CycleNotFoundError();
  }
  const numeric = Number(recordId);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new CycleNotFoundError();
  }
  return numeric;
}

/** Returns `"period"` / `"premenstrual"` when the character is currently in her cycle days, else `null`. */
export function getCharacterHerDays(
  store: LocalStore,
  characterId: string,
  deviceTimeZone?: string | null,
  now: Date = new Date(),
): "period" | "premenstrual" | null {
  if (!isCyclesEnabled(store)) return null;
  const today = producerTodayIso(store, deviceTimeZone, now);
  const records = readHerRecordsInTx(store.getDatabase(), characterId);
  const est = estimateCycle(records, today);
  const status = est?.today;
  if (!status) return null;
  return status.kind === "premenstrual" ? "premenstrual" : "period";
}

/** Whether the character is currently in a recorded/estimated period or premenstrual window. */
export function isCharacterInHerCycleDaysInTx(
  store: LocalStore,
  characterId: string,
  deviceTimeZone?: string | null,
  now: Date = new Date(),
): boolean {
  return getCharacterHerDays(store, characterId, deviceTimeZone, now) !== null;
}

/** Returns `/api/cycles` payload: `{ enabled: false }` when switched off, else all idols' records. */
export function getCyclesView(
  store: LocalStore,
  deviceTimeZone?: string | null,
  now: Date = new Date(),
): CyclesView {
  if (!isCyclesEnabled(store)) {
    return { enabled: false };
  }
  const today = producerTodayIso(store, deviceTimeZone, now);
  const db = store.getDatabase();
  const characters = listBundledCharacters().map((c) => buildHerView(db, c.id, today));
  return {
    enabled: true,
    today,
    characters,
  };
}

/** Creates a new cycle record for `characterId` (`POST /api/cycles/:id/records`). */
export async function addCycleRecord(
  store: LocalStore,
  characterId: string,
  firstDay: string,
  days: number,
  deviceTimeZone?: string | null,
  now: Date = new Date(),
): Promise<Her> {
  if (!isCyclesEnabled(store)) {
    throw new CyclesOffError();
  }
  if (!getBundledCharacter(characterId)) {
    throw new CycleNotFoundError();
  }

  const today = producerTodayIso(store, deviceTimeZone, now);
  const nowIso = now.toISOString();

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const existing = readHerRecordsInTx(db, characterId);
      validateRecordInput(existing, firstDay, days, today);
      db.run(
        `INSERT INTO cycle_records (character_id, first_day, days, created_at)
         VALUES (?, ?, ?, ?)`,
        [characterId, firstDay, days, nowIso],
      );
      return buildHerView(db, characterId, today);
    }),
  );
}

/** Updates an existing cycle record (`PUT /api/cycles/records/:id`). */
export async function updateCycleRecord(
  store: LocalStore,
  recordId: string,
  firstDay: string,
  days: number,
  deviceTimeZone?: string | null,
  now: Date = new Date(),
): Promise<Her> {
  if (!isCyclesEnabled(store)) {
    throw new CyclesOffError();
  }
  const numericId = parseRecordId(recordId);
  const today = producerTodayIso(store, deviceTimeZone, now);

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const row = db.get<{ id: number; character_id: string }>(
        `SELECT id, character_id FROM cycle_records WHERE id = ?`,
        [numericId],
      );
      if (!row || !getBundledCharacter(row.character_id)) {
        throw new CycleNotFoundError();
      }
      const others = readHerRecordsInTx(db, row.character_id).filter(
        (r) => r.id !== String(numericId),
      );
      validateRecordInput(others, firstDay, days, today);
      db.run(
        `UPDATE cycle_records SET first_day = ?, days = ? WHERE id = ?`,
        [firstDay, days, numericId],
      );
      return buildHerView(db, row.character_id, today);
    }),
  );
}

/** Deletes a cycle record (`DELETE /api/cycles/records/:id`). */
export async function deleteCycleRecord(
  store: LocalStore,
  recordId: string,
  deviceTimeZone?: string | null,
  now: Date = new Date(),
): Promise<Her> {
  if (!isCyclesEnabled(store)) {
    throw new CyclesOffError();
  }
  const numericId = parseRecordId(recordId);
  const today = producerTodayIso(store, deviceTimeZone, now);

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const row = db.get<{ id: number; character_id: string }>(
        `SELECT id, character_id FROM cycle_records WHERE id = ?`,
        [numericId],
      );
      if (!row || !getBundledCharacter(row.character_id)) {
        throw new CycleNotFoundError();
      }
      db.run(`DELETE FROM cycle_records WHERE id = ?`, [numericId]);
      return buildHerView(db, row.character_id, today);
    }),
  );
}
