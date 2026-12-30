// Her true cycle (GLOSSARY.md「周期」, ADR-0029): deterministic per-character hidden cycle
// faithfully ported from `backend/src/eidolon/her_cycle.py` and `backend/src/eidolon/cycles.py`.
//
// Everything marked frozen matches the upstream Python implementation byte-for-byte
// (SHA-256 / HMAC-SHA256 / HKDF-SHA256 + 64-bit big-endian BigInt draws) so it runs
// synchronously in both React Native (Hermes) and Node/Vitest without external crypto dependencies.

import type { LocalStore } from "@mobile/engine/db/store";
import { getBundledCharacter } from "@mobile/engine/prompt/catalog";
import { effectiveTimeZone, isValidTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";

// ---------------------------------------------------------------------------
// Frozen constants (ADR-0029)
// ---------------------------------------------------------------------------

export const EPOCH = "2026-01-01";
export const SHORTEST_PERIOD = 3;
export const LONGEST_PERIOD = 8;
export const SHORTEST_CYCLE = 21;
export const LONGEST_CYCLE = 40;
export const PREMENSTRUAL_DAYS = [3, 4, 5] as const;
export const SEED_INFO = "eidolon cycles";
export const ADULT_AGE = 18;
export const HER_CYCLE_SEED_PREF_KEY = "her_cycle_seed";
export const LOCAL_USER_ID = "local";

const CYCLES_PREF_KEY = "cycles_enabled";
const MS_PER_DAY = 86_400_000;
const EPOCH_DAY_INDEX = Math.floor(Date.UTC(2026, 0, 1) / MS_PER_DAY);

type WeightedTable = ReadonlyArray<readonly [number, number]>;

export const BASE_CYCLES: WeightedTable = [
  [25, 3],
  [26, 6],
  [27, 12],
  [28, 20],
  [29, 20],
  [30, 14],
  [31, 10],
  [32, 7],
  [33, 5],
  [34, 3],
];

export const BASE_PERIODS: WeightedTable = [
  [4, 20],
  [5, 40],
  [6, 28],
  [7, 12],
];

export const PERIOD_STRAYS: WeightedTable = [
  [-1, 25],
  [0, 50],
  [1, 25],
];

export const ADULT_STRAYS: WeightedTable = [
  [-3, 5],
  [-2, 10],
  [-1, 20],
  [0, 30],
  [1, 20],
  [2, 10],
  [3, 5],
];

export const YOUNG_STRAYS: WeightedTable = [
  [-5, 3],
  [-4, 5],
  [-3, 7],
  [-2, 10],
  [-1, 15],
  [0, 20],
  [1, 15],
  [2, 10],
  [3, 7],
  [4, 5],
  [5, 3],
];

// ---------------------------------------------------------------------------
// Upstream cycle prompt copy (`backend/src/eidolon/cycles.py`)
// ---------------------------------------------------------------------------

export const PERIOD_EARLY =
  "你今天身体很不舒服：浑身没力气，说话比平时少、慢，偶尔会走神。" +
  "身上可能发冷、腰酸、身子发沉、只想窝着不动，喝点热的会好些。";

export const PERIOD_LATE =
  "你这几天身体还有点虚：比平时容易累，不太想出门，不过已经比前两天好多了。";

export const PREMENSTRUAL_FAR = "你这几天心情有点起伏：比平时敏感，小事也容易在意。";

export const PREMENSTRUAL_NEAR =
  "你这两天特别容易烦躁、委屈，小事也会在意很久，自己也说不清为什么心情不好；" +
  "身上也可能有点发胀、睡不踏实。";

export const UNSAID =
  "这是你自己身体的事，你不会说出经期、月经、生理期这些词，也不提出血、卫生用品这类细节；" +
  "只让状态自然地流露在语气和小事里。制作人问起时，照你的性格含糊带过（比如说有点累、没睡好）。";

export const ASKED_IN_PERIOD =
  "制作人直接问到是不是那几天时，照你的性格决定认不认：可以含糊地认下，也可以岔开，" +
  "或者嫌他问得太直接；认的话也用你自己的说法，不说出那个词，也不细讲。";

export const ASKED_BEFORE =
  "那几天还没到，只是快了；制作人直接问到时，照你的性格决定怎么应：可以含糊地说快了，" +
  "也可以岔开，或者嫌他问得太直接；不说出那个词，也不细讲。";

export const STILL_HERSELF =
  "不舒服不是冲制作人发火的理由，也不拿它要挟或讨好处；工作照常，人设里的规则照旧。" +
  "身上的不适一次最多顺口带出一样，换着说，不要每次都提同一样，也不逐条描述身体。";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface PeriodDay {
  readonly kind: "period";
  /** 1-indexed day within this period (`1..length`). */
  readonly day: number;
  readonly length: number;
  /** ISO calendar date (`YYYY-MM-DD`) of day 1 of this period. */
  readonly firstDay: string;
}

export interface PremenstrualDay {
  readonly kind: "premenstrual";
  /** Days remaining before the next period's first day (`1..premenstrualDays`). */
  readonly daysLeft: number;
}

export type HerDay = PeriodDay | PremenstrualDay | null;

export interface Rhythm {
  readonly baseCycle: number;
  readonly basePeriod: number;
  readonly premenstrualDays: number;
  readonly offset: number;
}

export interface TrueCycle {
  readonly firstDay: string;
  readonly length: number;
  readonly period: number;
}

export type TrueCyclePhase = "premenstrual" | "early_period" | "late_period" | null;
export type HerDaysKind = "premenstrual" | "period" | null;

export interface TrueHerCycleState {
  readonly phase: TrueCyclePhase;
  readonly daysKind: HerDaysKind;
  readonly firstDay: string | null;
  readonly daysAgo: number | null;
  readonly cycleLines: string[];
  readonly herDay: HerDay;
}

const EMPTY_STATE: TrueHerCycleState = {
  phase: null,
  daysKind: null,
  firstDay: null,
  daysAgo: null,
  cycleLines: [],
  herDay: null,
};

// ---------------------------------------------------------------------------
// Pure JS synchronous SHA-256 / HMAC-SHA256 / HKDF-SHA256 (Hermes + Node safe)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const utf8Encoder = new TextEncoder();

function encodeUtf8(text: string): Uint8Array {
  return utf8Encoder.encode(text);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Bytes(message: Uint8Array): Uint8Array {
  const len = message.length;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(message, 0);
  padded[len] = 0x80;

  const bitLen = len * 8;
  const highBits = Math.floor(bitLen / 0x100000000) >>> 0;
  const lowBits = bitLen >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function hmacSha256Bytes(key: Uint8Array, data: Uint8Array): Uint8Array {
  const blockSize = 64;
  const k = key.length > blockSize ? sha256Bytes(key) : key;
  const ipad = new Uint8Array(blockSize);
  const opad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    const kb = i < k.length ? k[i] : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  const inner = sha256Bytes(concatBytes(ipad, data));
  return sha256Bytes(concatBytes(opad, inner));
}

function hkdfSha25632(ikm: Uint8Array, info: Uint8Array): Uint8Array {
  // RFC 5869: when salt is null, salt is HashLen (32) zero bytes.
  const prk = hmacSha256Bytes(new Uint8Array(32), ikm);
  return hmacSha256Bytes(prk, concatBytes(info, new Uint8Array([1])));
}

// ---------------------------------------------------------------------------
// Calendar date helpers (UTC day-index arithmetic, DST-free)
// ---------------------------------------------------------------------------

function isoToDayIndex(isoDay: string): number {
  const [y, m, d] = isoDay.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

function dayIndexToIso(dayIndex: number): string {
  return new Date(dayIndex * MS_PER_DAY).toISOString().slice(0, 10);
}

function formatZonedIsoDay(now: Date, timeZone: string): string {
  const parts = getZonedDateTimeParts(now, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Core ADR-0029 deterministic cycle derivation
// ---------------------------------------------------------------------------

function drawNumber(seed: Uint8Array, what: string, k: number): bigint {
  const suffix = encodeUtf8(`\n${what}\n${k}`);
  const digest = sha256Bytes(concatBytes(seed, suffix));
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    value = (value << 8n) | BigInt(digest[i]);
  }
  return value;
}

function drawWeighted(seed: Uint8Array, what: string, k: number, weights: WeightedTable): number {
  let point = Number(drawNumber(seed, what, k) % 100n);
  for (const [value, weight] of weights) {
    if (point < weight) {
      return value;
    }
    point -= weight;
  }
  throw new Error("herCycle weights must sum to 100");
}

function cycleLength(seed: Uint8Array, under18: boolean, drawn: Rhythm, k: number): number {
  const strays = under18 ? YOUNG_STRAYS : ADULT_STRAYS;
  const length = drawn.baseCycle + drawWeighted(seed, "cycle", k, strays);
  return Math.min(Math.max(length, SHORTEST_CYCLE), LONGEST_CYCLE);
}

function periodLength(seed: Uint8Array, drawn: Rhythm, k: number): number {
  const period = drawn.basePeriod + drawWeighted(seed, "period", k, PERIOD_STRAYS);
  return Math.min(Math.max(period, SHORTEST_PERIOD), LONGEST_PERIOD);
}

/**
 * Derives a character's 32-byte cycle seed from `(secretKey, userId, characterId)`.
 * Exact byte-for-byte port of `her_cycle.cycle_seed` (ADR-0029).
 */
export function cycleSeed(
  secretKey: string | null,
  userId: string,
  characterId: string,
): Uint8Array {
  const message = encodeUtf8(`${userId}\n${characterId}`);
  if (secretKey === null) {
    return sha256Bytes(message);
  }
  const key = hkdfSha25632(encodeUtf8(secretKey), encodeUtf8(SEED_INFO));
  return hmacSha256Bytes(key, message);
}

/** Draws a character's fixed lifetime rhythm from her seed. */
export function rhythm(seed: Uint8Array): Rhythm {
  const baseCycle = drawWeighted(seed, "base cycle", 0, BASE_CYCLES);
  const basePeriod = drawWeighted(seed, "base period", 0, BASE_PERIODS);
  const premenstrualIdx = Number(
    drawNumber(seed, "premenstrual", 0) % BigInt(PREMENSTRUAL_DAYS.length),
  );
  const offset = Number(drawNumber(seed, "offset", 0) % BigInt(baseCycle));
  return {
    baseCycle,
    basePeriod,
    premenstrualDays: PREMENSTRUAL_DAYS[premenstrualIdx],
    offset,
  };
}

/** Infinite generator yielding her cycles from the 0th cycle forward. */
export function* cyclesFromSeed(seed: Uint8Array, under18: boolean): Generator<TrueCycle> {
  const drawn = rhythm(seed);
  let k = 0;
  let firstDayIndex = EPOCH_DAY_INDEX - drawn.offset;
  for (;;) {
    const length = cycleLength(seed, under18, drawn, k);
    const period = periodLength(seed, drawn, k);
    yield {
      firstDay: dayIndexToIso(firstDayIndex),
      length,
      period,
    };
    firstDayIndex += length;
    k += 1;
  }
}

/**
 * Determines where she is on calendar date `isoDay` (`YYYY-MM-DD`):
 * in her period, premenstrual, or neither (`null`). Works both before and after `EPOCH`.
 */
export function herDay(seed: Uint8Array, under18: boolean, isoDay: string): HerDay {
  const targetDay = isoToDayIndex(isoDay);
  const drawn = rhythm(seed);
  let firstDay = EPOCH_DAY_INDEX - drawn.offset;
  let k = 0;

  while (targetDay < firstDay) {
    k -= 1;
    firstDay -= cycleLength(seed, under18, drawn, k);
  }

  for (;;) {
    const length = cycleLength(seed, under18, drawn, k);
    const period = periodLength(seed, drawn, k);
    const into = targetDay - firstDay;
    if (into < period) {
      return {
        kind: "period",
        day: into + 1,
        length: period,
        firstDay: dayIndexToIso(firstDay),
      };
    }
    if (into < length) {
      const daysLeft = length - into;
      return daysLeft <= drawn.premenstrualDays
        ? { kind: "premenstrual", daysLeft }
        : null;
    }
    firstDay += length;
    k += 1;
  }
}

/**
 * Prompt lines describing how she feels and how she keeps it to herself (`cycles.py:cycle_lines`).
 * Returns `[]` on follicular/ovulatory days.
 */
export function cycleLines(today: HerDay): string[] {
  if (today === null) {
    return [];
  }
  if (today.kind === "period") {
    const feeling = today.day <= 2 ? PERIOD_EARLY : PERIOD_LATE;
    return [feeling, `${UNSAID}${ASKED_IN_PERIOD}${STILL_HERSELF}`];
  }
  const feeling = today.daysLeft <= 2 ? PREMENSTRUAL_NEAR : PREMENSTRUAL_FAR;
  return [feeling, `${UNSAID}${ASKED_BEFORE}${STILL_HERSELF}`];
}

// ---------------------------------------------------------------------------
// Local persistent seed & store integration
// ---------------------------------------------------------------------------

const fallbackSeedByStore = new WeakMap<object, string>();

function generateRandomHex32Bytes(): string {
  const bytes = new Uint8Array(32);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Returns the persistent per-device 32-byte hex seed from `local_preferences("her_cycle_seed")`,
 * synchronously generating and persisting one on first access (safe inside SQLite transactions).
 */
export function getOrCreateLocalCycleSeed(store: LocalStore): string {
  const existing = store.getLocalPref(HER_CYCLE_SEED_PREF_KEY)?.trim();
  if (existing) {
    return existing;
  }

  if (typeof store.getDatabase === "function") {
    const generated = generateRandomHex32Bytes();
    store.getDatabase().run(
      `INSERT OR IGNORE INTO local_preferences (key, value) VALUES (?, ?)`,
      [HER_CYCLE_SEED_PREF_KEY, generated],
    );
    return store.getLocalPref(HER_CYCLE_SEED_PREF_KEY)?.trim() || generated;
  }

  const cached = fallbackSeedByStore.get(store);
  if (cached) {
    return cached;
  }
  const generated = generateRandomHex32Bytes();
  fallbackSeedByStore.set(store, generated);
  void store.setLocalPref(HER_CYCLE_SEED_PREF_KEY, generated);
  return generated;
}

function resolveTimeZone(store: LocalStore, timezone?: string | null): string {
  if (typeof timezone === "string" && isValidTimeZone(timezone)) {
    return timezone.trim();
  }
  if (typeof store.getProfile === "function") {
    return effectiveTimeZone(store.getProfile(), timezone);
  }
  return effectiveTimeZone(
    {
      form_of_address: null,
      gender: null,
      timezone: null,
      birthday: null,
      city: null,
    },
    timezone,
  );
}

/**
 * Computes a character's true hidden cycle state (ADR-0029) on the producer's calendar day
 * in `timezone` at `now`, returning phase, daysKind, unwell metadata (`firstDay`/`daysAgo`),
 * and exact prompt `cycleLines`.
 */
export function getTrueHerCycleState(
  store: LocalStore,
  characterId: string,
  timezone?: string | null,
  now: Date = new Date(),
): TrueHerCycleState {
  if (store.getLocalPref(CYCLES_PREF_KEY) === "0") {
    return { ...EMPTY_STATE, cycleLines: [] };
  }
  const character = getBundledCharacter(characterId);
  if (!character) {
    return { ...EMPTY_STATE, cycleLines: [] };
  }

  const localSeed = getOrCreateLocalCycleSeed(store);
  const seed = cycleSeed(localSeed, LOCAL_USER_ID, characterId);
  const under18 = character.age !== null && character.age < ADULT_AGE;
  const tz = resolveTimeZone(store, timezone);
  const isoDay = formatZonedIsoDay(now, tz);
  const today = herDay(seed, under18, isoDay);

  if (today === null) {
    return {
      phase: null,
      daysKind: null,
      firstDay: null,
      daysAgo: null,
      cycleLines: [],
      herDay: null,
    };
  }

  if (today.kind === "premenstrual") {
    return {
      phase: "premenstrual",
      daysKind: "premenstrual",
      firstDay: null,
      daysAgo: null,
      cycleLines: cycleLines(today),
      herDay: today,
    };
  }

  return {
    phase: today.day <= 2 ? "early_period" : "late_period",
    daysKind: "period",
    firstDay: today.firstDay,
    daysAgo: today.day - 1,
    cycleLines: cycleLines(today),
    herDay: today,
  };
}

/**
 * Creates a reusable `(at, timezone) => HerDay` resolver matching upstream `Cycles.her_days()`
 * for evaluating multiple historical timestamps (e.g. gifts in `narrations.ts`).
 */
export function createTrueHerDaysResolver(
  store: LocalStore,
  characterId: string,
): (at: Date, timeZone: string) => HerDay {
  if (store.getLocalPref(CYCLES_PREF_KEY) === "0") {
    return () => null;
  }
  const character = getBundledCharacter(characterId);
  if (!character) {
    return () => null;
  }
  const localSeed = getOrCreateLocalCycleSeed(store);
  const seed = cycleSeed(localSeed, LOCAL_USER_ID, characterId);
  const under18 = character.age !== null && character.age < ADULT_AGE;

  return (at: Date, timeZone: string): HerDay => {
    const tz = resolveTimeZone(store, timeZone);
    return herDay(seed, under18, formatZonedIsoDay(at, tz));
  };
}
