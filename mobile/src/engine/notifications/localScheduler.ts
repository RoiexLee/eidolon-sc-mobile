// Pure local notification planner & pre-generation coordinator for standalone serverless mode.
//
// Designs zero-APNs, SideStore-compatible local trigger notifications:
// - While the app is active or transitioning to background, inspects enabled switches
//   (`reach_outs`, `moments`, `letters`) and pre-generates at most 1 due reach-out/letter
//   using existing single-flight engines.
// - Schedules OS-managed timestamp triggers (`@notifee/react-native` TriggerType.TIMESTAMP)
//   for unseen reach-outs/letters with producer-timezone quiet hours (22:00–08:00 deferred
//   to next morning 08:00–10:00) and a hard cap so notifications never spam the user.

import type { LocalStore } from "@mobile/engine/db/store";
import { listLetters, maybeTriggerLocalLetter } from "@mobile/engine/letters/letters";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import { isMomentsEnabled, maybeTriggerLocalMoment } from "@mobile/engine/moments/moments";
import { getBundledCharacter } from "@mobile/engine/prompt/catalog";
import { DEFAULT_TIMEZONE, effectiveTimeZone } from "@mobile/engine/prompt/producer";
import {
  isNightInZone,
  isReachOutsEnabled,
  maybeTriggerLocalReachOut,
  MORNING_WINDOW_MS,
  morningAfterInZone,
  REACH_OUT_WINDOW_MS,
} from "@mobile/engine/reachOuts/reachOuts";

export const LOCAL_NOTIFICATION_ID_PREFIX = "eidolon-local-";
export const MAX_SCHEDULED_LOCAL_NOTIFICATIONS = 2;
/** Minimum delay before a scheduled background notification fires (avoid notifying immediately upon switch-out). */
export const DEFAULT_MIN_LEAD_MS = 15 * 60 * 1000;
/** Minimum gap between two scheduled local notifications. */
export const MIN_NOTIFICATION_GAP_MS = 90 * 60 * 1000;
const MAX_BODY_CHARS = 72;

export type LocalNotificationKind = "reach_out" | "letter" | "moment";

export interface ScheduledLocalNotification {
  id: string;
  kind: LocalNotificationKind;
  characterId: string;
  title: string;
  body: string;
  fireAtMs: number;
  route: string;
}

interface UnseenReachOutRow extends Record<string, unknown> {
  id: number;
  character_id: string;
  zh: string;
  ja: string;
  created_at: string;
}

function truncatePreview(raw: string, maxChars = MAX_BODY_CHARS): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function stableJitterFraction(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 0xffffffff;
}

/**
 * Computes a respectful fire timestamp in producer's timezone:
 * - At least `now + leadMs`
 * - If that lands inside quiet hours (`22:00 <= local < 08:00`), defers to next morning
 *   between `08:00` and `10:00` using deterministic per-item jitter.
 */
export function resolveRespectfulFireTimeMs(
  now: Date,
  timezone: string,
  seed: string,
  leadMs = DEFAULT_MIN_LEAD_MS,
): number {
  const candidate = new Date(now.getTime() + Math.max(60_000, leadMs));
  if (!isNightInZone(candidate, timezone)) {
    return candidate.getTime();
  }
  const morning = morningAfterInZone(candidate, timezone);
  const jitter = Math.floor(stableJitterFraction(seed) * MORNING_WINDOW_MS);
  return Math.max(candidate.getTime(), morning.getTime() + jitter);
}

export interface PlanLocalNotificationsOptions {
  now?: Date;
  timezone?: string;
  minLeadMs?: number;
  maxNotifications?: number;
}

/**
 * Pure planner inspecting SQLite for unseen reach-outs and unread letters to build up to
 * `maxNotifications` (default 2) respectful local trigger notifications.
 */
export function planLocalNotificationTriggers(
  store: LocalStore,
  opts?: PlanLocalNotificationsOptions,
): ScheduledLocalNotification[] {
  const now = opts?.now ?? new Date();
  const profile = store.getProfile();
  const timezone = effectiveTimeZone(profile, opts?.timezone ?? DEFAULT_TIMEZONE);
  const minLeadMs = opts?.minLeadMs ?? DEFAULT_MIN_LEAD_MS;
  const maxCount = Math.max(0, opts?.maxNotifications ?? MAX_SCHEDULED_LOCAL_NOTIFICATIONS);
  if (maxCount === 0) return [];

  const planned: ScheduledLocalNotification[] = [];
  const usedCharacterIds = new Set<string>();
  let nextEarliestMs = now.getTime() + Math.max(60_000, minLeadMs);

  const scheduleTimestamp = (seed: string): number => {
    const baseMs = Math.max(
      nextEarliestMs,
      resolveRespectfulFireTimeMs(now, timezone, seed, minLeadMs),
    );
    const adjusted = isNightInZone(new Date(baseMs), timezone)
      ? resolveRespectfulFireTimeMs(new Date(baseMs), timezone, `${seed}:morning`, 60_000)
      : baseMs;
    nextEarliestMs = adjusted + MIN_NOTIFICATION_GAP_MS;
    return adjusted;
  };

  // 1. Unseen proactive reach-outs (only when reach_outs switch is ON).
  if (isReachOutsEnabled(store)) {
    const cutoffIso = new Date(now.getTime() - REACH_OUT_WINDOW_MS).toISOString();
    const db = store.getDatabase();
    const unseen = db.all<UnseenReachOutRow>(
      `SELECT id, character_id, zh, ja, created_at
       FROM reach_outs
       WHERE seen = 0 AND created_at >= ?
       ORDER BY created_at DESC
       LIMIT 6`,
      [cutoffIso],
    );
    for (const row of unseen) {
      if (planned.length >= maxCount) break;
      if (usedCharacterIds.has(row.character_id)) continue;
      const char = getBundledCharacter(row.character_id);
      if (!char) continue;
      const preview = truncatePreview(row.zh || row.ja || "给你发来了一条新消息");
      const id = `${LOCAL_NOTIFICATION_ID_PREFIX}reachout-${row.character_id}-${row.id}`;
      planned.push({
        id,
        kind: "reach_out",
        characterId: row.character_id,
        title: char.name,
        body: preview,
        fireAtMs: scheduleTimestamp(id),
        route: `/conversation/${encodeURIComponent(row.character_id)}`,
      });
      usedCharacterIds.add(row.character_id);
    }
  }

  // 2. Unread letters (always available unless already filled quota).
  if (planned.length < maxCount) {
    const { letters } = listLetters(store);
    for (const letter of letters) {
      if (planned.length >= maxCount) break;
      if (letter.read) continue;
      if (usedCharacterIds.has(letter.character_id)) continue;
      const char = getBundledCharacter(letter.character_id);
      if (!char) continue;
      const id = `${LOCAL_NOTIFICATION_ID_PREFIX}letter-${letter.id}`;
      planned.push({
        id,
        kind: "letter",
        characterId: letter.character_id,
        title: `${char.name} 给你写了一封信`,
        body: "有空的时候打开看看吧。",
        fireAtMs: scheduleTimestamp(id),
        route: `/conversation/${encodeURIComponent(letter.character_id)}`,
      });
      usedCharacterIds.add(letter.character_id);
    }
  }

  return planned;
}

export interface PregenerateAndPlanOptions extends PlanLocalNotificationsOptions {
  store: LocalStore;
  settings: LocalLlmSettings | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Foreground/pre-background coordinator:
 * 1. When LLM settings exist, gently checks if a due reach-out, letter, or moment is ready
 *    and pre-generates at most one pending item per cycle (zero duplicate spam).
 * 2. Returns the refreshed list of respectful local trigger notifications to schedule with OS.
 */
export async function pregenerateAndPlanLocalNotifications(
  opts: PregenerateAndPlanOptions,
): Promise<ScheduledLocalNotification[]> {
  const now = opts.now ?? new Date();
  const profile = opts.store.getProfile();
  const timezone = effectiveTimeZone(profile, opts.timezone ?? DEFAULT_TIMEZONE);

  if (opts.settings) {
    let generatedAny = false;
    if (isReachOutsEnabled(opts.store)) {
      try {
        const ro = await maybeTriggerLocalReachOut({
          store: opts.store,
          settings: opts.settings,
          timezone,
          now,
          fetchImpl: opts.fetchImpl,
          signal: opts.signal,
        });
        if (ro) generatedAny = true;
      } catch {
        // Non-fatal: still plan any already-stored unseen items.
      }
    }

    if (!generatedAny) {
      try {
        const letter = await maybeTriggerLocalLetter({
          store: opts.store,
          settings: opts.settings,
          timezone,
          now,
          fetchImpl: opts.fetchImpl,
          signal: opts.signal,
        });
        if (letter) generatedAny = true;
      } catch {
        // Non-fatal.
      }
    }

    if (!generatedAny && isMomentsEnabled(opts.store)) {
      try {
        await maybeTriggerLocalMoment({
          store: opts.store,
          settings: opts.settings,
          timezone,
          now,
          fetchImpl: opts.fetchImpl,
          signal: opts.signal,
        });
      } catch {
        // Non-fatal.
      }
    }
  }

  return planLocalNotificationTriggers(opts.store, {
    now,
    timezone,
    minLeadMs: opts.minLeadMs,
    maxNotifications: opts.maxNotifications,
  });
}
