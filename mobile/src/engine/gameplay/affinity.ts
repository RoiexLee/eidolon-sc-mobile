// Local affinity state machine ported from `backend/src/eidolon/affinity.py`.
//
// Stores each character's numeric score in [0, 100] (defaulting to NORMAL = 50, in `trust`),
// applies passive recovery below NORMAL (10 points / day, thawing from cooldown at THAW = 10),
// gentle positive gain per text turn capped per Beijing day, rarity+liked gift boosts, and
// reset cards that restore every character below `trust` back to NORMAL.

import type { AffinityChange, AffinityStatus, Tier } from "@/lib/affinity";
import type { Rarity } from "@/lib/gifts";
import type { TierGroup } from "@/lib/stats";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { listBundledCharacters } from "@mobile/engine/prompt/catalog";

export const TIER_THRESHOLDS: ReadonlyArray<readonly [Tier, number]> = [
  ["cold", 0],
  ["distant", 20],
  ["trust", 40],
  ["close", 65],
  ["intimate", 85],
];

export const BELOW_TRUST: ReadonlySet<Tier> = new Set<Tier>(["cold", "distant"]);

/** Default starting score (middle of `trust`) and passive recovery ceiling. */
export const NORMAL_AFFINITY = 50.0;
/** Cooldown thaw threshold (still in `cold`, but able to converse again). */
export const THAW_AFFINITY = 10.0;
/** Passive recovery rate below `NORMAL_AFFINITY`, in points per 24h. */
export const RECOVERY_PER_DAY = 10.0;
export const LOWEST_AFFINITY = 0.0;
export const HIGHEST_AFFINITY = 100.0;

/** Maximum daily turn affinity gain (Beijing calendar day). */
export const GAINS_PER_DAY = 0.6;
/** Gentle positive affinity gain per completed text turn in standalone local mode. */
export const LOCAL_TURN_GAIN = 0.1;

export const GIFT_STEPS: Readonly<Record<Rarity, number>> = {
  common: 0.3,
  uncommon: 0.5,
  rare: 0.7,
};
export const LIKED_GIFT_STEP = 0.3;
export const WARM_GIFT_STEP = 0.3;
export const COOLDOWN_GIFT_STEP = 3.0;

export const DRAWS_PER_DAY = 2;
export const MAX_DRAWS = 7;
/** Standalone local mode welcomes users with 3 initial experience draws on first open. */
export const INITIAL_LOCAL_DRAWS = 3;

export const DRAW_ODDS: ReadonlyArray<readonly [Rarity | "reset_card", number]> = [
  ["reset_card", 1],
  ["common", 69],
  ["uncommon", 25],
  ["rare", 5],
];

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;

interface AffinityRow extends Record<string, unknown> {
  character_id: string;
  score: number;
  cooldown_until: string | null;
  gained_today: number;
  gained_on: string | null;
  updated_at: string;
}

export interface ResolvedAffinity {
  score: number;
  tier: Tier;
  cooling: boolean;
  cooldown_until: string | null;
  gainedToday: number;
  gainedOn: string | null;
}

/** Calendar day (`YYYY-MM-DD`) in Beijing time (UTC+8, no DST). */
export function beijingDayOf(now: Date): string {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Next Beijing midnight (`00:00:00+08:00`) strictly after `now`, returned as a UTC `Date`. */
export function nextBeijingMidnight(now: Date): Date {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  return new Date(Date.UTC(y, m, d + 1, -8, 0, 0, 0));
}

/** Calendar day difference (`toYmd - fromYmd`) between two `YYYY-MM-DD` strings. */
export function diffIsoDays(fromYmd: string, toYmd: string): number {
  const [fy, fm, fd] = fromYmd.split("-").map(Number);
  const [ty, tm, td] = toYmd.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / MS_PER_DAY);
}

/** Maps a raw numeric score to its affinity tier without rounding. */
export function tierOf(score: number): Tier {
  let found: Tier = "cold";
  for (const [tier, threshold] of TIER_THRESHOLDS) {
    if (score >= threshold) {
      found = tier;
    }
  }
  return found;
}

function clampScore(value: number): number {
  return Math.min(HIGHEST_AFFINITY, Math.max(LOWEST_AFFINITY, value));
}

function limitDailyGain(step: number, remaining: number): number {
  if (step <= 0) return step;
  const cleanRemaining = Math.max(Math.round(remaining * 1e9) / 1e9, 0);
  return Math.min(step, cleanRemaining);
}

function cooldownUntilFor(score: number, cooling: boolean, now: Date): string | null {
  if (!cooling) return null;
  const daysLeft = Math.max(0, (THAW_AFFINITY - score) / RECOVERY_PER_DAY);
  return new Date(now.getTime() + daysLeft * MS_PER_DAY).toISOString();
}

/** Reads and recovers a character's affinity as of `now` inside an open SQLite connection. */
export function readAffinityInTx(
  db: SqlDatabase,
  characterId: string,
  now: Date = new Date(),
): ResolvedAffinity {
  const row = db.get<AffinityRow>(
    `SELECT character_id, score, cooldown_until, gained_today, gained_on, updated_at
     FROM character_affinity
     WHERE character_id = ?`,
    [characterId],
  );

  if (!row) {
    return {
      score: NORMAL_AFFINITY,
      tier: tierOf(NORMAL_AFFINITY),
      cooling: false,
      cooldown_until: null,
      gainedToday: 0,
      gainedOn: null,
    };
  }

  let score = Number(row.score);
  const updatedMs = Date.parse(row.updated_at);
  if (score < NORMAL_AFFINITY && !Number.isNaN(updatedMs)) {
    const elapsedDays = Math.max(0, (now.getTime() - updatedMs) / MS_PER_DAY);
    score = Math.min(NORMAL_AFFINITY, score + RECOVERY_PER_DAY * elapsedDays);
  }

  const hadCooldown = row.cooldown_until !== null;
  const cooling = hadCooldown && score < THAW_AFFINITY;
  const cooldown_until = cooldownUntilFor(score, cooling, now);

  return {
    score,
    tier: tierOf(score),
    cooling,
    cooldown_until,
    gainedToday: Number(row.gained_today ?? 0),
    gainedOn: row.gained_on ?? null,
  };
}

/** Returns public affinity status (`tier` + `cooldown_until`) for a character. */
export function getAffinityStatus(
  store: LocalStore,
  characterId: string,
  now: Date = new Date(),
): AffinityStatus {
  const resolved = readAffinityInTx(store.getDatabase(), characterId, now);
  return {
    tier: resolved.tier,
    cooldown_until: resolved.cooldown_until,
  };
}

function writeAffinityInTx(
  db: SqlDatabase,
  characterId: string,
  score: number,
  cooldownUntil: string | null,
  gainedToday: number,
  gainedOn: string | null,
  nowIso: string,
): void {
  db.run(
    `INSERT INTO character_affinity (
       character_id, score, cooldown_until, gained_today, gained_on, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(character_id) DO UPDATE SET
       score = excluded.score,
       cooldown_until = excluded.cooldown_until,
       gained_today = excluded.gained_today,
       gained_on = excluded.gained_on,
       updated_at = excluded.updated_at`,
    [characterId, score, cooldownUntil, gainedToday, gainedOn, nowIso],
  );
}

export interface AdjustAffinityOptions {
  now?: Date;
  /** Enforce the Beijing daily turn cap (`GAINS_PER_DAY`) for positive deltas. */
  respectDailyTurnCap?: boolean;
  /** Suppress change cue while still in cooldown (gift behavior from `affinity.py`). */
  giftMode?: boolean;
}

/**
 * Adjusts a character's affinity inside an active transaction, returning both the UI change
 * capsule (if any) and the resulting status.
 */
export function adjustAffinityInTx(
  db: SqlDatabase,
  characterId: string,
  delta: number,
  opts: AdjustAffinityOptions = {},
): { change: AffinityChange | null; status: AffinityStatus & { cooling: boolean } } {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const today = beijingDayOf(now);
  const before = readAffinityInTx(db, characterId, now);

  let effectiveDelta = delta;
  let nextGainedToday = before.gainedOn === today ? before.gainedToday : 0;
  let nextGainedOn = before.gainedOn === today ? before.gainedOn : null;

  if (opts.respectDailyTurnCap) {
    effectiveDelta = limitDailyGain(delta, GAINS_PER_DAY - nextGainedToday);
    nextGainedOn = today;
  }

  const nextScore = clampScore(before.score + effectiveDelta);
  const beganCooldown = !before.cooling && nextScore <= LOWEST_AFFINITY;
  const stillCooling = (before.cooling || beganCooldown) && nextScore < THAW_AFFINITY;
  const thawed = before.cooling && !stillCooling;
  const nextTier = tierOf(nextScore);
  const nextCooldownUntil = cooldownUntilFor(nextScore, stillCooling, now);

  if (opts.respectDailyTurnCap) {
    const rose = Math.max(nextScore - before.score, 0);
    nextGainedToday += rose;
  }

  writeAffinityInTx(
    db,
    characterId,
    nextScore,
    nextCooldownUntil,
    nextGainedToday,
    nextGainedOn,
    nowIso,
  );

  let change: AffinityChange | null = null;
  if (opts.giftMode) {
    if (thawed || (!stillCooling && nextScore !== before.score)) {
      change = {
        up: true,
        tier_changed: nextTier !== before.tier,
        tier: nextTier,
        cooldown: false,
        thawed,
      };
    }
  } else if (nextScore !== before.score || thawed || beganCooldown) {
    change = {
      up: nextScore > before.score || thawed,
      tier_changed: nextTier !== before.tier,
      tier: nextTier,
      cooldown: beganCooldown,
      thawed,
    };
  }

  return {
    change,
    status: {
      tier: nextTier,
      cooldown_until: nextCooldownUntil,
      cooling: stillCooling,
    },
  };
}

/** Adjusts a character's affinity atomically via `store.enqueueWrite`. */
export async function adjustAffinity(
  store: LocalStore,
  characterId: string,
  delta: number,
  opts: AdjustAffinityOptions = {},
): Promise<{ change: AffinityChange | null; status: AffinityStatus }> {
  const result = await store.enqueueWrite(() =>
    store.getDatabase().transaction(() =>
      adjustAffinityInTx(store.getDatabase(), characterId, delta, opts),
    ),
  );
  return {
    change: result.change,
    status: {
      tier: result.status.tier,
      cooldown_until: result.status.cooldown_until,
    },
  };
}

/** Applies gentle natural affinity growth at the end of a completed text turn. */
export function applyTurnAffinityInTx(
  db: SqlDatabase,
  characterId: string,
  now: Date = new Date(),
): { change: AffinityChange | null; status: AffinityStatus & { cooling: boolean } } {
  return adjustAffinityInTx(db, characterId, LOCAL_TURN_GAIN, {
    now,
    respectDailyTurnCap: true,
  });
}

/** Applies gift affinity boost (rarity + liked + optional warm-in-her-days, or cooldown thaw step). */
export function receiveGiftAffinityInTx(
  db: SqlDatabase,
  characterId: string,
  rarity: Rarity,
  liked: boolean,
  warmed: boolean,
  now: Date = new Date(),
): { change: AffinityChange | null; status: AffinityStatus & { cooling: boolean } } {
  const current = readAffinityInTx(db, characterId, now);
  const step = current.cooling
    ? COOLDOWN_GIFT_STEP
    : GIFT_STEPS[rarity] + (liked ? LIKED_GIFT_STEP : 0) + (warmed ? WARM_GIFT_STEP : 0);

  return adjustAffinityInTx(db, characterId, step, {
    now,
    respectDailyTurnCap: false,
    giftMode: true,
  });
}

/** Restores every character currently below `trust` back to `NORMAL_AFFINITY`, clearing cooldowns. */
export function resetLowAffinitiesInTx(
  db: SqlDatabase,
  characterIds: readonly string[],
  now: Date = new Date(),
): string[] {
  const nowIso = now.toISOString();
  const broughtBack: string[] = [];

  for (const characterId of characterIds) {
    const resolved = readAffinityInTx(db, characterId, now);
    if (BELOW_TRUST.has(resolved.tier)) {
      writeAffinityInTx(
        db,
        characterId,
        NORMAL_AFFINITY,
        null,
        resolved.gainedToday,
        resolved.gainedOn,
        nowIso,
      );
      broughtBack.push(characterId);
    }
  }

  return broughtBack;
}

/** Restores every character below `trust` (in idol order) back to `NORMAL_AFFINITY`. */
export async function resetLowAffinities(
  store: LocalStore,
  characterIds?: readonly string[],
  now: Date = new Date(),
): Promise<string[]> {
  const ids = characterIds ?? listBundledCharacters().map((c) => c.id);
  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() =>
      resetLowAffinitiesInTx(store.getDatabase(), ids, now),
    ),
  );
}

/** Groups characters into the 5 tiers from `cold` to `intimate`, preserving idol order. */
export function getAffinityTierGroups(
  store: LocalStore,
  characterIds: readonly string[],
  now: Date = new Date(),
): TierGroup[] {
  const db = store.getDatabase();
  const groups = new Map<Tier, string[]>();
  for (const [tier] of TIER_THRESHOLDS) {
    groups.set(tier, []);
  }
  for (const characterId of characterIds) {
    const { tier } = readAffinityInTx(db, characterId, now);
    groups.get(tier)!.push(characterId);
  }
  return TIER_THRESHOLDS.map(([tier]) => ({
    tier,
    characters: groups.get(tier)!,
  }));
}
