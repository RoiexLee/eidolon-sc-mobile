// Per-character and global achievements engine ported from `backend/src/eidolon/achievements.py`
// and `backend/src/eidolon/happenings.py`.
//
// Tracks progress in `achievement_progress`, unlocks ordered stages once in `achievement_stages`,
// credits stage draw rewards (stage n -> n draws, uncapped) and per-character completion reset cards
// (1 card once per character) into `gift_wallet` within the same SQLite transaction.

import type {
  Achievement,
  AchievementStage,
  Complete,
  HerAchievements,
} from "@/lib/achievements";
import type { Tier } from "@/lib/affinity";
import type { CompletedCharacter, Rewarded, UnlockedStage } from "@/lib/rewards";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import {
  beijingDayOf,
  diffIsoDays,
  DRAWS_PER_DAY,
  INITIAL_LOCAL_DRAWS,
  MAX_DRAWS,
} from "@mobile/engine/gameplay/affinity";

interface StageDef {
  readonly goal: number;
  readonly draws: number;
}

interface AchievementDef {
  readonly id: string;
  readonly stages: readonly StageDef[];
}

function makeStages(...goals: number[]): readonly StageDef[] {
  return goals.map((goal, idx) => ({ goal, draws: idx + 1 }));
}

export const TIERS_REACHED: readonly Tier[] = ["close", "intimate"] as const;

export const PER_CHARACTER_ACHIEVEMENTS: readonly AchievementDef[] = [
  { id: "turns", stages: makeStages(10, 100, 300, 1000, 3000) },
  { id: "call_time", stages: makeStages(10 * 60, 60 * 60, 5 * 60 * 60, 20 * 60 * 60) },
  { id: "gifts", stages: makeStages(1, 10, 30, 100) },
  { id: "tier", stages: makeStages(1, 2) },
] as const;

export const ALL_CHARACTERS_ACHIEVEMENTS: readonly AchievementDef[] = [
  { id: "characters", stages: makeStages(3, 10, 29) },
  { id: "intimate_characters", stages: makeStages(1, 3, 10) },
  { id: "days", stages: makeStages(7, 30, 100, 365) },
  { id: "draws", stages: makeStages(10, 50, 200, 500) },
] as const;

export const COMPLETE_RESET_CARDS = 1;
const ALL_SCOPE = "";
const COMPLETE_KEY = "complete";

interface WalletRow extends Record<string, unknown> {
  draws: number;
  reset_cards: number;
  last_daily_day: string | null;
  rewarded_at: string | null;
}

interface ProgressRow extends Record<string, unknown> {
  achievement: string;
  character_id: string;
  count: number;
}

interface StageRow extends Record<string, unknown> {
  achievement: string;
  stage: number;
  unlocked_at: string;
}

export interface WalletSnapshot {
  draws: number;
  reset_cards: number;
  last_daily_day: string | null;
  rewarded_at: string | null;
}

/**
 * Ensures the singleton `gift_wallet` row exists (with 3 starter draws on first init)
 * and credits any pending Beijing-midnight daily draws up to `MAX_DRAWS` (7) without
 * clamping reward draws already above `MAX_DRAWS`.
 */
export function ensureGiftWalletInTx(db: SqlDatabase, now: Date): WalletSnapshot {
  const today = beijingDayOf(now);
  const existing = db.get<WalletRow>(
    `SELECT draws, reset_cards, last_daily_day, rewarded_at
     FROM gift_wallet
     WHERE id = 1`,
  );

  if (!existing) {
    db.run(
      `INSERT INTO gift_wallet (id, draws, reset_cards, last_daily_day, rewarded_at)
       VALUES (1, ?, 0, ?, NULL)`,
      [INITIAL_LOCAL_DRAWS, today],
    );
    return {
      draws: INITIAL_LOCAL_DRAWS,
      reset_cards: 0,
      last_daily_day: today,
      rewarded_at: null,
    };
  }

  let draws = Number(existing.draws);
  const reset_cards = Number(existing.reset_cards);
  const lastDay = existing.last_daily_day;
  const rewarded_at = existing.rewarded_at ?? null;

  if (!lastDay || today > lastDay) {
    const elapsedDays = lastDay ? Math.max(0, diffIsoDays(lastDay, today)) : 1;
    const due = elapsedDays * DRAWS_PER_DAY;
    const nextDraws = Math.max(draws, Math.min(draws + due, MAX_DRAWS));
    db.run(
      `UPDATE gift_wallet SET draws = ?, last_daily_day = ? WHERE id = 1`,
      [nextDraws, today],
    );
    draws = nextDraws;
    return { draws, reset_cards, last_daily_day: today, rewarded_at };
  }

  return { draws, reset_cards, last_daily_day: lastDay, rewarded_at };
}

function tierForRank(rank: number): Tier | null {
  if (rank <= 0 || rank > TIERS_REACHED.length) return null;
  return TIERS_REACHED[rank - 1];
}

function rankForTier(tier: Tier | null | undefined): number {
  if (!tier) return 0;
  const idx = TIERS_REACHED.indexOf(tier);
  return idx >= 0 ? idx + 1 : 0;
}

function readAllProgressCounts(db: SqlDatabase): Map<string, number> {
  const rows = db.all<ProgressRow>(
    `SELECT achievement, character_id, count FROM achievement_progress`,
  );
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(`${row.achievement}\0${row.character_id}`, Number(row.count));
  }
  return counts;
}

function progressKey(achievement: string, characterId: string): string {
  return `${achievement}\0${characterId}`;
}

function countOfGlobalAchievement(counts: Map<string, number>, achievementId: string): number {
  if (achievementId === "characters") {
    let total = 0;
    for (const [key, count] of counts.entries()) {
      const [ach, charId] = key.split("\0");
      if (ach === "turns" && charId !== ALL_SCOPE && count >= 1) {
        total += 1;
      }
    }
    return total;
  }
  if (achievementId === "intimate_characters") {
    const intimateRank = TIERS_REACHED.indexOf("intimate") + 1;
    let total = 0;
    for (const [key, count] of counts.entries()) {
      const [ach, charId] = key.split("\0");
      if (ach === "tier" && charId !== ALL_SCOPE && count >= intimateRank) {
        total += 1;
      }
    }
    return total;
  }
  return counts.get(progressKey(achievementId, ALL_SCOPE)) ?? 0;
}

function readUnlockedMap(
  db: SqlDatabase,
  characterId: string,
): Map<string, Map<number, string>> {
  const rows = db.all<StageRow>(
    `SELECT achievement, stage, unlocked_at
     FROM achievement_stages
     WHERE character_id = ?`,
    [characterId],
  );
  const unlocked = new Map<string, Map<number, string>>();
  for (const row of rows) {
    let byStage = unlocked.get(row.achievement);
    if (!byStage) {
      byStage = new Map<number, string>();
      unlocked.set(row.achievement, byStage);
    }
    byStage.set(Number(row.stage), row.unlocked_at);
  }
  return unlocked;
}

function isCharacterComplete(unlocked: Map<string, Map<number, string>>): boolean {
  for (const def of PER_CHARACTER_ACHIEVEMENTS) {
    const byStage = unlocked.get(def.id);
    if (!byStage) return false;
    for (let n = 1; n <= def.stages.length; n += 1) {
      if (!byStage.has(n)) return false;
    }
  }
  return true;
}

function formatAchievement(
  def: AchievementDef,
  rawProgress: number,
  unlockedByStage: Map<number, string> | undefined,
): Achievement {
  const isTier = def.id === "tier";
  const intProgress = Math.floor(rawProgress);
  const stages: AchievementStage[] = def.stages.map((s, idx) => {
    const stageNum = idx + 1;
    return {
      goal: isTier ? (tierForRank(s.goal) ?? "close") : s.goal,
      draws: s.draws,
      unlocked_at: unlockedByStage?.get(stageNum) ?? null,
    };
  });
  return {
    id: def.id,
    progress: isTier ? tierForRank(intProgress) : intProgress,
    stages,
  };
}

export interface RecordAchievementInput {
  characterId: string | null;
  now?: Date;
  turns?: number;
  gifts?: number;
  callTime?: number;
  draws?: number;
  tier?: Tier | null;
}

/**
 * Records progress increments inside an active SQLite transaction, unlocks any newly reached
 * per-character or global stages, awards stage draws and character completion reset cards into
 * `gift_wallet`, and returns the resulting `Rewarded` payload (or `null` if nothing new unlocked).
 */
export function recordAchievementProgressInTx(
  db: SqlDatabase,
  input: RecordAchievementInput,
): Rewarded | null {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const today = beijingDayOf(now);
  const characterId = input.characterId;

  const increments: Array<[string, string | null, number]> = [
    ["turns", characterId, input.turns ?? 0],
    ["gifts", characterId, input.gifts ?? 0],
    ["call_time", characterId, input.callTime ?? 0],
    ["draws", ALL_SCOPE, input.draws ?? 0],
  ];

  for (const [achievement, charScope, delta] of increments) {
    if (delta > 0 && charScope !== null) {
      db.run(
        `INSERT INTO achievement_progress (achievement, character_id, count, last_day)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(achievement, character_id) DO UPDATE SET
           count = count + excluded.count`,
        [achievement, charScope, delta],
      );
    }
  }

  const tierRank = rankForTier(input.tier);
  if (tierRank > 0 && characterId !== null) {
    db.run(
      `INSERT INTO achievement_progress (achievement, character_id, count, last_day)
       VALUES ('tier', ?, ?, NULL)
       ON CONFLICT(achievement, character_id) DO UPDATE SET
         count = MAX(count, excluded.count)`,
      [characterId, tierRank],
    );
  }

  if ((input.turns ?? 0) > 0 || (input.gifts ?? 0) > 0) {
    db.run(
      `INSERT INTO achievement_progress (achievement, character_id, count, last_day)
       VALUES ('days', ?, 1, ?)
       ON CONFLICT(achievement, character_id) DO UPDATE SET
         count = count + 1,
         last_day = excluded.last_day
       WHERE last_day IS NULL OR last_day < excluded.last_day`,
      [ALL_SCOPE, today],
    );
  }

  const counts = readAllProgressCounts(db);
  const candidates: Array<[AchievementDef, string, number]> = [];
  if (characterId !== null) {
    for (const def of PER_CHARACTER_ACHIEVEMENTS) {
      candidates.push([def, characterId, counts.get(progressKey(def.id, characterId)) ?? 0]);
    }
  }
  for (const def of ALL_CHARACTERS_ACHIEVEMENTS) {
    candidates.push([def, ALL_SCOPE, countOfGlobalAchievement(counts, def.id)]);
  }

  const unlockedStages: UnlockedStage[] = [];
  let totalRewardDraws = 0;

  for (const [def, scope, progress] of candidates) {
    for (let idx = 0; idx < def.stages.length; idx += 1) {
      const stage = def.stages[idx];
      if (progress < stage.goal) continue;
      const stageNum = idx + 1;
      const res = db.run(
        `INSERT OR IGNORE INTO achievement_stages (achievement, character_id, stage, unlocked_at)
         VALUES (?, ?, ?, ?)`,
        [def.id, scope, stageNum, nowIso],
      );
      if (res.changes > 0) {
        totalRewardDraws += stage.draws;
        unlockedStages.push({
          achievement: def.id,
          character_id: scope || null,
          stage: stageNum,
          draws: stage.draws,
        });
      }
    }
  }

  const completedChars: CompletedCharacter[] = [];
  let totalRewardResetCards = 0;

  if (characterId !== null) {
    const herUnlocked = readUnlockedMap(db, characterId);
    if (isCharacterComplete(herUnlocked)) {
      const res = db.run(
        `INSERT OR IGNORE INTO achievement_progress (achievement, character_id, count, last_day)
         VALUES (?, ?, ?, NULL)`,
        [COMPLETE_KEY, characterId, COMPLETE_RESET_CARDS],
      );
      if (res.changes > 0) {
        totalRewardResetCards += COMPLETE_RESET_CARDS;
        completedChars.push({
          character_id: characterId,
          reset_cards: COMPLETE_RESET_CARDS,
        });
      }
    }
  }

  if (unlockedStages.length === 0 && completedChars.length === 0) {
    return null;
  }

  ensureGiftWalletInTx(db, now);
  db.run(
    `UPDATE gift_wallet
     SET draws = draws + ?,
         reset_cards = reset_cards + ?,
         rewarded_at = ?
     WHERE id = 1`,
    [totalRewardDraws, totalRewardResetCards, nowIso],
  );

  return {
    draws: totalRewardDraws,
    reset_cards: totalRewardResetCards,
    achievements: unlockedStages,
    completed: completedChars,
    rewarded_at: nowIso,
  };
}

/** Records achievement progress atomically via `store.enqueueWrite`. */
export async function recordAchievementProgress(
  store: LocalStore,
  input: RecordAchievementInput,
): Promise<Rewarded | null> {
  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() =>
      recordAchievementProgressInTx(store.getDatabase(), input),
    ),
  );
}

/** Reads a character's 4 achievements and completion status (`GET /api/characters/:id/achievements`). */
export function getHerAchievements(
  store: LocalStore,
  characterId: string,
): HerAchievements {
  const db = store.getDatabase();
  const counts = readAllProgressCounts(db);
  const unlocked = readUnlockedMap(db, characterId);

  const achievements = PER_CHARACTER_ACHIEVEMENTS.map((def) =>
    formatAchievement(
      def,
      counts.get(progressKey(def.id, characterId)) ?? 0,
      unlocked.get(def.id),
    ),
  );

  let completedAt: string | null = null;
  if (isCharacterComplete(unlocked)) {
    for (const def of PER_CHARACTER_ACHIEVEMENTS) {
      const byStage = unlocked.get(def.id);
      if (!byStage) continue;
      for (let n = 1; n <= def.stages.length; n += 1) {
        const at = byStage.get(n);
        if (at && (completedAt === null || Date.parse(at) > Date.parse(completedAt))) {
          completedAt = at;
        }
      }
    }
  }

  const alreadyGranted = counts.has(progressKey(COMPLETE_KEY, characterId));
  const complete: Complete = {
    completed_at: completedAt,
    reset_cards: alreadyGranted ? 0 : COMPLETE_RESET_CARDS,
  };

  return { achievements, complete };
}

/** Reads the 4 global achievements (`GET /api/gifts`'s `achievements` field). */
export function getAllAchievements(store: LocalStore): Achievement[] {
  return getAllAchievementsInTx(store.getDatabase());
}

export function getAllAchievementsInTx(db: SqlDatabase): Achievement[] {
  const counts = readAllProgressCounts(db);
  const unlocked = readUnlockedMap(db, ALL_SCOPE);
  return ALL_CHARACTERS_ACHIEVEMENTS.map((def) =>
    formatAchievement(
      def,
      countOfGlobalAchievement(counts, def.id),
      unlocked.get(def.id),
    ),
  );
}

/** Returns total unlocked stage count and completed character count for `/api/stats`. */
export function getAchievementsTally(store: LocalStore): {
  stages: number;
  complete: number;
} {
  const db = store.getDatabase();
  const stageRow = db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM achievement_stages`,
  );
  const stages = Number(stageRow?.count ?? 0);

  const charRows = db.all<{ character_id: string }>(
    `SELECT DISTINCT character_id FROM achievement_stages WHERE character_id != ?`,
    [ALL_SCOPE],
  );
  let complete = 0;
  for (const row of charRows) {
    if (isCharacterComplete(readUnlockedMap(db, row.character_id))) {
      complete += 1;
    }
  }
  return { stages, complete };
}
