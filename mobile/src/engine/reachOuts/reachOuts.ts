// Local proactive reach-outs engine ported from `backend/src/eidolon/reach_outs.py`
// and `backend/src/eidolon/engine.py:ConversationEngine.reach_out`.
//
// Handles per-user enable switch, reach-out storage & read-state tracking, tier-based cooldown
// scheduling with producer-timezone night quiet hours (22:00–08:00 -> next morning 08:00–10:00),
// daily global cap (default 3/day), single-flight generation lock, and race-safe persistence.

import type { Tier } from "@/lib/affinity";
import type { ReachOut, Segment } from "@/lib/api";
import type { StatusService } from "@/lib/serviceStatus";
import { getBundledCharacter, getPublicCatalog, listBundledCharacters } from "@mobile/engine/catalog";
import { stripDeliveryCues } from "@mobile/engine/conversation/deliveryCues";
import { formatReply, ReplyStreamParser } from "@mobile/engine/conversation/replyFormat";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { readAffinityInTx } from "@mobile/engine/gameplay/affinity";
import { streamLlmChat } from "@mobile/engine/llm/client";
import type { LlmMessage, LocalLlmSettings } from "@mobile/engine/llm/types";
import { buildSystemPrompt } from "@mobile/engine/prompt/builder";
import { DEFAULT_TIMEZONE, effectiveTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";
import { formatCharacterScheduleForPrompt } from "@mobile/engine/schedule/schedule";

export const REACH_OUTS_PREF_KEY = "reach_outs_enabled";
export const REACH_OUT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_REACH_OUTS_PER_DAY = 3;
export const PLACES = 1000;
export const NIGHT_START_HOUR = 22;
export const NIGHT_END_HOUR = 8;
export const MORNING_WINDOW_MS = 2 * 60 * 60 * 1000;
const MS_PER_HOUR = 60 * 60 * 1000;
const HISTORY_MESSAGE_LIMIT = 40;

export type ReachOutTier = "intimate" | "close" | "trust";

/** Delay range `[minHours, maxHours]` after last contact by affinity tier. */
export const REACH_OUT_INTERVALS_HOURS: Readonly<Record<ReachOutTier, readonly [number, number]>> =
  {
    intimate: [3, 6],
    close: [8, 16],
    trust: [20, 36],
  };

export const REACH_OUT_RULES = `# 先开口
制作人这会儿没在和你说话，你想先给他发几句。
- 由头你自己挑：先接着你们最近聊过的事，或者他最近的近况；其次是你这周的工作（如果有）；再其次才是现在的时间、他的生日。
- 别人的生日、节假日、往年今天的演出不拿来当由头；组合伙伴的生日可以顺口提一句。
- 不要只发一句空的问候，比如「早安」「在吗」「想你了」，要有具体想说的事。
- 写一到两段。
- 别和你前几次先开口时用一样的开头、一样的由头。
- 说到你自己那边：日程里有的就说日程里的；没有的话只说练习、拍摄、事务所的工作这类平常的事，或者世界设定里快到的 live 和新歌，已经过去的只当回忆说，先对照现在的年份；不要编具体的剧情，也不要说别的偶像做了什么。
- 不发照片，也不说要给他发照片、要给他打电话。
- 让他好接话，但不必用问句结尾。`;

export const WANTS_TO_REACH_OUT = "（制作人这会儿没在和你说话。你想先给他发几句。）";

const TIER_PROMPT_HINTS: Readonly<Partial<Record<ReachOutTier, string>>> = {
  close:
    "你现在和制作人比平时更近：更放松，更愿意说心里话，更主动关心对方，玩笑也多一些。请按你自己的性格和口吻表现出来。\n" +
    "偶尔可以轻轻带一句想念，隔得久了也可以嗔怪制作人好久没来找你。" +
    "撒娇也要照你的人设，不要变得不像你；上一次主动找制作人或回复时已经抱怨过，这次就别再抱怨。" +
    "不要说难过得哭了，不要让制作人保证常来，也不要拿什么要挟。",
  intimate:
    "你现在非常信赖制作人：会说出平时不轻易说的心事，流露出对对方的依赖，对制作人的事格外上心。请按你自己的性格和口吻表现出来。\n" +
    "可以明着撒娇：说想制作人、一直在等，隔得久了也可以嗔怪对方好久没来。" +
    "撒娇也要照你的人设，不要变得不像你；上一次主动找制作人或回复时已经抱怨过，这次就别再抱怨。" +
    "不要说难过得哭了，不要让制作人保证常来，也不要拿什么要挟。",
};

export interface ReachOutRecord {
  id: number;
  conversation_id: string;
  character_id: string;
  ja: string;
  zh: string;
  segments: Segment[];
  raw_content: string | null;
  seen: boolean;
  created_at: string;
}

export interface DueReachOutCandidate {
  conversationId: string;
  characterId: string;
  tier: ReachOutTier;
  contactAt: string;
  dueAt: string;
  timezone: string;
}

export interface MaybeTriggerLocalReachOutOptions {
  store: LocalStore;
  settings: LocalLlmSettings | null;
  timezone: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  recordServiceStatus?: (service: StatusService, ok: boolean, now?: Date) => void;
  onGenerated?: (reachOut: ReachOutRecord) => void | Promise<void>;
  signal?: AbortSignal;
  /** Optional guard reporting whether a turn or call is currently active in `conversationId`. */
  isBusy?: (conversationId: string) => boolean;
  /** Maximum reach-outs allowed per producer local calendar day (default `3`). */
  maxPerDay?: number;
}

interface ReachOutRow extends Record<string, unknown> {
  id: number;
  conversation_id: string;
  character_id: string;
  ja: string;
  zh: string;
  segments_json: string;
  raw_content: string | null;
  seen: number;
  created_at: string;
}

interface ConversationSummaryRow extends Record<string, unknown> {
  id: string;
  character_id: string;
  ended: number;
  created_at: string;
}

interface ReachOutScheduleRow extends Record<string, unknown> {
  character_id: string;
  contact_at: string;
  due_at: string;
}

/** Per-store single-flight lock preventing concurrent trigger overlap. */
const inFlightStores = new WeakSet<LocalStore>();

// ---------------------------------------------------------------------------
// Deterministic PRNG helper for schedule placement & retry jitter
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

function drawPlacesPair(seed: string): [number, number] {
  let [a, b, c, d] = hashSeed128(seed);
  const next = (): number => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return t >>> 0;
  };
  for (let i = 0; i < 8; i += 1) {
    next();
  }
  return [(next() % PLACES) / PLACES, (next() % PLACES) / PLACES];
}

// ---------------------------------------------------------------------------
// Timezone & quiet-hours helpers
// ---------------------------------------------------------------------------

function safeTimezone(tz?: string | null): string {
  return effectiveTimeZone(
    {
      form_of_address: null,
      gender: null,
      timezone: null,
      birthday: null,
      city: null,
    },
    tz ?? DEFAULT_TIMEZONE,
  );
}

/**
 * Converts a wall-clock date/time in `timeZone` to the corresponding UTC `Date`,
 * accurately handling DST offsets via fixed-point refinement.
 */
function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const targetWallUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetWallUtc;
  for (let i = 0; i < 3; i += 1) {
    const parts = getZonedDateTimeParts(new Date(guess), timeZone);
    const actualWallUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      0,
      0,
    );
    const delta = actualWallUtc - targetWallUtc;
    if (delta === 0) break;
    guess -= delta;
  }
  return new Date(guess);
}

function addCalendarDay(year: number, month: number, day: number, delta: number): {
  year: number;
  month: number;
  day: number;
} {
  const dt = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

/** Whether `at` falls in the producer's quiet hours (`22:00 <= local < 08:00`). */
export function isNightInZone(at: Date, timezone: string): boolean {
  const tz = safeTimezone(timezone);
  const parts = getZonedDateTimeParts(at, tz);
  return parts.hour >= NIGHT_START_HOUR || parts.hour < NIGHT_END_HOUR;
}

/** Returns `08:00` local time after the night containing `at` ends. */
export function morningAfterInZone(at: Date, timezone: string): Date {
  const tz = safeTimezone(timezone);
  const parts = getZonedDateTimeParts(at, tz);
  const targetDay =
    parts.hour < NIGHT_END_HOUR
      ? { year: parts.year, month: parts.month, day: parts.day }
      : addCalendarDay(parts.year, parts.month, parts.day, 1);
  return zonedWallTimeToUtc(targetDay.year, targetDay.month, targetDay.day, NIGHT_END_HOUR, 0, tz);
}

function startOfLocalDayUtc(at: Date, timezone: string): Date {
  const tz = safeTimezone(timezone);
  const parts = getZonedDateTimeParts(at, tz);
  return zonedWallTimeToUtc(parts.year, parts.month, parts.day, 0, 0, tz);
}

function startOfNextLocalDayUtc(at: Date, timezone: string): Date {
  const tz = safeTimezone(timezone);
  const parts = getZonedDateTimeParts(at, tz);
  const next = addCalendarDay(parts.year, parts.month, parts.day, 1);
  return zonedWallTimeToUtc(next.year, next.month, next.day, 0, 0, tz);
}

// ---------------------------------------------------------------------------
// Storage & switch helpers
// ---------------------------------------------------------------------------

function parseSegmentsJson(raw: string | null | undefined): Segment[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: Segment[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        out.push({
          ja: typeof rec.ja === "string" ? rec.ja : "",
          zh: typeof rec.zh === "string" ? rec.zh : "",
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function mapReachOutRow(row: ReachOutRow): ReachOutRecord {
  return {
    id: Number(row.id),
    conversation_id: row.conversation_id,
    character_id: row.character_id,
    ja: row.ja,
    zh: row.zh,
    segments: parseSegmentsJson(row.segments_json),
    raw_content: row.raw_content ?? null,
    seen: Boolean(row.seen),
    created_at: row.created_at,
  };
}

/** Converts a stored `ReachOutRecord` into the frontend `ReachOut` wire shape (cues stripped). */
export function toApiReachOut(record: ReachOutRecord): ReachOut {
  return {
    type: "reach_out",
    id: record.id,
    ja: stripDeliveryCues(record.ja),
    zh: stripDeliveryCues(record.zh),
    segments: record.segments.map((s) => ({
      ja: stripDeliveryCues(s.ja),
      zh: stripDeliveryCues(s.zh),
    })),
    created_at: record.created_at,
  };
}

/** Whether proactive local reach-outs are enabled (defaults to `true`). */
export function isReachOutsEnabled(store: LocalStore): boolean {
  const pref = store.getLocalPref(REACH_OUTS_PREF_KEY);
  return pref !== "0" && pref !== "false";
}

/** Persists the user's proactive reach-outs switch in `local_preferences`. */
export async function setReachOutsEnabled(store: LocalStore, on: boolean): Promise<void> {
  await store.setLocalPref(REACH_OUTS_PREF_KEY, on ? "1" : "0");
}

/** Lists all reach-outs recorded in `conversationId` in ascending chronological order. */
export function listReachOutsForConversation(
  store: LocalStore,
  conversationId: string,
): ReachOutRecord[] {
  const rows = store.getDatabase().all<ReachOutRow>(
    `SELECT id, conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at
     FROM reach_outs
     WHERE conversation_id = ?
     ORDER BY created_at ASC, id ASC`,
    [conversationId],
  );
  return rows.map(mapReachOutRow);
}

/** Fetches a single reach-out by `(conversationId, reachOutId)` (for read-aloud TTS). */
export function getReachOutById(
  store: LocalStore,
  conversationId: string,
  reachOutId: number,
): ReachOutRecord | null {
  const row = store.getDatabase().get<ReachOutRow>(
    `SELECT id, conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at
     FROM reach_outs
     WHERE id = ? AND conversation_id = ?`,
    [reachOutId, conversationId],
  );
  return row ? mapReachOutRow(row) : null;
}

/** Marks unseen reach-outs in `conversationId` as seen (optionally up to `upToId`). */
export async function markConversationReachOutsSeen(
  store: LocalStore,
  conversationId: string,
  upToId?: number,
): Promise<void> {
  const db = store.getDatabase();
  const hasAny =
    upToId !== undefined
      ? db.get<{ found: number }>(
          `SELECT 1 AS found FROM reach_outs
           WHERE conversation_id = ? AND id <= ? AND seen = 0 LIMIT 1`,
          [conversationId, upToId],
        )
      : db.get<{ found: number }>(
          `SELECT 1 AS found FROM reach_outs
           WHERE conversation_id = ? AND seen = 0 LIMIT 1`,
          [conversationId],
        );
  if (!hasAny) return;

  await store.enqueueWrite(() => {
    if (upToId !== undefined) {
      store.getDatabase().run(
        `UPDATE reach_outs SET seen = 1
         WHERE conversation_id = ? AND id <= ? AND seen = 0`,
        [conversationId, upToId],
      );
    } else {
      store.getDatabase().run(
        `UPDATE reach_outs SET seen = 1
         WHERE conversation_id = ? AND seen = 0`,
        [conversationId],
      );
    }
  });
}

/** Whether `conversationId` currently has any unseen reach-out (red dot badge). */
export function hasUnseenReachOut(store: LocalStore, conversationId: string): boolean {
  const row = store.getDatabase().get<{ found: number }>(
    `SELECT 1 AS found FROM reach_outs WHERE conversation_id = ? AND seen = 0 LIMIT 1`,
    [conversationId],
  );
  return row !== null;
}

/** Returns the most recent reach-out in `conversationId`, or `null` if none exists. */
export function getLatestReachOutForConversation(
  store: LocalStore,
  conversationId: string,
): ReachOutRecord | null {
  const row = store.getDatabase().get<ReachOutRow>(
    `SELECT id, conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at
     FROM reach_outs
     WHERE conversation_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [conversationId],
  );
  return row ? mapReachOutRow(row) : null;
}

// ---------------------------------------------------------------------------
// Scheduling, quiet hours & candidate selection
// ---------------------------------------------------------------------------

function toReachOutTier(tier: Tier): ReachOutTier | null {
  if (tier === "intimate" || tier === "close" || tier === "trust") {
    return tier;
  }
  return null;
}

/**
 * Computes when `characterId` in `tier` is due to reach out after `contactAt`, applying
 * producer-timezone quiet hours (`22:00–08:00` deferred to `08:00 + [0, 2h)`).
 */
export function computeDueTime(
  characterId: string,
  tier: ReachOutTier,
  contactAt: Date | string,
  timezone: string,
  seed?: number | string,
): Date {
  const contactDate = contactAt instanceof Date ? contactAt : new Date(contactAt);
  const tz = safeTimezone(timezone);
  const [lowHours, highHours] = REACH_OUT_INTERVALS_HOURS[tier];
  const seedKey =
    seed !== undefined
      ? `seed:${String(seed)}:${characterId}:${contactDate.toISOString()}`
      : `${characterId}:${contactDate.toISOString()}`;
  const [place, morningPlace] = drawPlacesPair(seedKey);

  const delayMs = (lowHours + (highHours - lowHours) * place) * MS_PER_HOUR;
  let due = new Date(contactDate.getTime() + delayMs);

  if (isNightInZone(due, tz)) {
    const morning = morningAfterInZone(due, tz);
    due = new Date(morning.getTime() + Math.floor(MORNING_WINDOW_MS * morningPlace));
  }
  return due;
}

/** Counts how many reach-outs have been generated across all characters on the producer's local day. */
export function countReachOutsToday(
  store: LocalStore,
  timezone: string,
  now: Date = new Date(),
): number {
  return countReachOutsTodayInTx(store.getDatabase(), timezone, now);
}

function countReachOutsTodayInTx(db: SqlDatabase, timezone: string, now: Date): number {
  const dayStartMs = startOfLocalDayUtc(now, timezone).getTime();
  const nextDayStartMs = startOfNextLocalDayUtc(now, timezone).getTime();
  const rows = db.all<{ created_at: string }>(`SELECT created_at FROM reach_outs`);
  let count = 0;
  for (const row of rows) {
    const ts = Date.parse(row.created_at);
    if (!Number.isNaN(ts) && ts >= dayStartMs && ts < nextDayStartMs) {
      count += 1;
    }
  }
  return count;
}

function isConversationEndedInTx(db: SqlDatabase, conv: ConversationSummaryRow): boolean {
  if (Boolean(conv.ended)) return true;
  const ev = db.get<{ found: number }>(
    `SELECT 1 AS found FROM conversation_events
     WHERE conversation_id = ? AND kind = 'ended' LIMIT 1`,
    [conv.id],
  );
  return ev !== null;
}

function readConversationContactInTx(
  db: SqlDatabase,
  conversationId: string,
  characterId: string,
): { hasTurns: boolean; lastContactMs: number | null; lastContactIso: string | null } {
  const msgRow = db.get<{ last_turn: string | null }>(
    `SELECT MAX(created_at) AS last_turn FROM messages WHERE conversation_id = ?`,
    [conversationId],
  );
  const lastTurn = msgRow?.last_turn ?? null;
  if (!lastTurn) {
    return { hasTurns: false, lastContactMs: null, lastContactIso: null };
  }

  let bestMs = Date.parse(lastTurn);
  let bestIso = lastTurn;
  if (Number.isNaN(bestMs)) {
    return { hasTurns: false, lastContactMs: null, lastContactIso: null };
  }

  // A call recorded strictly after the latest message in the current conversation counts as contact.
  const calls = db.all<{ created_at: string }>(
    `SELECT created_at FROM local_call_log WHERE character_id = ?`,
    [characterId],
  );
  for (const call of calls) {
    const callMs = Date.parse(call.created_at);
    if (!Number.isNaN(callMs) && callMs > bestMs) {
      bestMs = callMs;
      bestIso = call.created_at;
    }
  }

  return { hasTurns: true, lastContactMs: bestMs, lastContactIso: bestIso };
}

function readLatestReachOutTimeInTx(db: SqlDatabase, conversationId: string): number | null {
  const row = db.get<{ latest: string | null }>(
    `SELECT MAX(created_at) AS latest FROM reach_outs WHERE conversation_id = ?`,
    [conversationId],
  );
  if (!row?.latest) return null;
  const ms = Date.parse(row.latest);
  return Number.isNaN(ms) ? null : ms;
}

function listCurrentConversationsInTx(db: SqlDatabase): ConversationSummaryRow[] {
  const rows = db.all<ConversationSummaryRow>(
    `SELECT id, character_id, ended, created_at
     FROM conversations
     ORDER BY created_at DESC, rowid DESC`,
  );
  const newestByChar = new Map<string, ConversationSummaryRow>();
  for (const row of rows) {
    if (!newestByChar.has(row.character_id)) {
      newestByChar.set(row.character_id, row);
    }
  }
  return Array.from(newestByChar.values());
}

/**
 * Scans all eligible active conversations and picks the earliest due candidate whose
 * reach-out timer has elapsed outside quiet hours and within the daily global limit.
 */
export function pickDueReachOutCandidate(
  store: LocalStore,
  timezone: string,
  now: Date = new Date(),
  maxPerDay: number = DEFAULT_REACH_OUTS_PER_DAY,
): DueReachOutCandidate | null {
  if (!isReachOutsEnabled(store)) {
    return null;
  }

  const effectiveTz = effectiveTimeZone(store.getProfile(), timezone);
  const db = store.getDatabase();

  if (countReachOutsTodayInTx(db, effectiveTz, now) >= maxPerDay) {
    return null;
  }

  const nowMs = now.getTime();
  const nowIsNight = isNightInZone(now, effectiveTz);
  const currentConvs = listCurrentConversationsInTx(db);
  const dueCandidates: Array<DueReachOutCandidate & { dueMs: number }> = [];

  for (const conv of currentConvs) {
    if (!getBundledCharacter(conv.character_id)) continue;
    if (isConversationEndedInTx(db, conv)) continue;

    const contact = readConversationContactInTx(db, conv.id, conv.character_id);
    if (!contact.hasTurns || contact.lastContactMs === null || contact.lastContactIso === null) {
      continue;
    }

    if (nowMs - contact.lastContactMs > REACH_OUT_WINDOW_MS) {
      continue;
    }

    const latestReachOutMs = readLatestReachOutTimeInTx(db, conv.id);
    if (latestReachOutMs !== null && latestReachOutMs >= contact.lastContactMs) {
      continue;
    }

    const affinity = readAffinityInTx(db, conv.character_id, now);
    if (affinity.cooling || affinity.cooldown_until !== null) {
      continue;
    }
    const tier = toReachOutTier(affinity.tier);
    if (tier === null) {
      continue;
    }

    const contactIso = new Date(contact.lastContactMs).toISOString();
    const existing = db.get<ReachOutScheduleRow>(
      `SELECT character_id, contact_at, due_at
       FROM reach_out_schedules
       WHERE character_id = ?`,
      [conv.character_id],
    );

    let dueDate: Date;
    if (!existing || existing.contact_at !== contactIso) {
      dueDate = computeDueTime(conv.character_id, tier, contactIso, effectiveTz);
      db.run(
        `INSERT OR REPLACE INTO reach_out_schedules (character_id, contact_at, due_at)
         VALUES (?, ?, ?)`,
        [conv.character_id, contactIso, dueDate.toISOString()],
      );
    } else {
      const parsed = Date.parse(existing.due_at);
      if (Number.isNaN(parsed)) {
        dueDate = computeDueTime(conv.character_id, tier, contactIso, effectiveTz);
        db.run(
          `INSERT OR REPLACE INTO reach_out_schedules (character_id, contact_at, due_at)
           VALUES (?, ?, ?)`,
          [conv.character_id, contactIso, dueDate.toISOString()],
        );
      } else {
        dueDate = new Date(parsed);
      }
    }

    // If due fell into quiet hours, or it came due while currently in quiet hours, defer to 08:00–10:00.
    const dueIsNight = isNightInZone(dueDate, effectiveTz);
    if (dueIsNight || (dueDate.getTime() <= nowMs && nowIsNight)) {
      const nightRef = dueIsNight ? dueDate : now;
      const [, morningPlace] = drawPlacesPair(
        `morning:${conv.character_id}:${contactIso}:${nightRef.toISOString().slice(0, 10)}`,
      );
      const deferred = new Date(
        morningAfterInZone(nightRef, effectiveTz).getTime() +
          Math.floor(MORNING_WINDOW_MS * morningPlace),
      );
      db.run(
        `INSERT OR REPLACE INTO reach_out_schedules (character_id, contact_at, due_at)
         VALUES (?, ?, ?)`,
        [conv.character_id, contactIso, deferred.toISOString()],
      );
      continue;
    }

    if (nowMs < dueDate.getTime()) {
      continue;
    }

    dueCandidates.push({
      conversationId: conv.id,
      characterId: conv.character_id,
      tier,
      contactAt: contactIso,
      dueAt: dueDate.toISOString(),
      timezone: effectiveTz,
      dueMs: dueDate.getTime(),
    });
  }

  if (dueCandidates.length === 0) {
    return null;
  }

  dueCandidates.sort((a, b) => a.dueMs - b.dueMs || a.characterId.localeCompare(b.characterId));
  const best = dueCandidates[0];
  return {
    conversationId: best.conversationId,
    characterId: best.characterId,
    tier: best.tier,
    contactAt: best.contactAt,
    dueAt: best.dueAt,
    timezone: best.timezone,
  };
}

// ---------------------------------------------------------------------------
// Silent reach-out generation with single-flight lock & race check
// ---------------------------------------------------------------------------

function buildReachOutPromptMessages(
  store: LocalStore,
  candidate: DueReachOutCandidate,
  now: Date,
): LlmMessage[] | null {
  const character = getBundledCharacter(candidate.characterId);
  if (!character) return null;

  const catalog = getPublicCatalog();
  const allCharacters = listBundledCharacters();
  const profile = store.getProfile();
  const built = buildSystemPrompt({
    character,
    world: catalog.world,
    allCharacters,
    producer: profile,
    now,
    producerTimeZone: candidate.timezone,
  });

  const priorHistory: LlmMessage[] = store
    .listRawHistory(candidate.conversationId, HISTORY_MESSAGE_LIMIT)
    .map((m) => ({ role: m.role, content: m.content }));

  const dynamicSections: string[] = [built.dynamicText];
  const contactMs = Date.parse(candidate.contactAt);
  if (!Number.isNaN(contactMs)) {
    const gapHours = Math.max(1, Math.floor((now.getTime() - contactMs) / MS_PER_HOUR));
    const gapLabel = gapHours >= 48 ? `${Math.floor(gapHours / 24)} 天` : `${gapHours} 小时`;
    dynamicSections.push(`上次和制作人联系大约是 ${gapLabel} 前。`);
  }
  const tierHint = TIER_PROMPT_HINTS[candidate.tier];
  if (tierHint) {
    dynamicSections.push(tierHint);
  }
  const schedulePrompt = formatCharacterScheduleForPrompt(
    store,
    candidate.characterId,
    candidate.timezone,
    now,
  );
  if (schedulePrompt) {
    dynamicSections.push(schedulePrompt);
  }
  dynamicSections.push(REACH_OUT_RULES);

  const prefix = built.messages.length >= 2 ? built.messages.slice(0, -1) : built.messages;
  return [
    ...prefix,
    ...priorHistory,
    { role: "system", content: dynamicSections.join("\n\n"), cache: false },
    { role: "user", content: WANTS_TO_REACH_OUT },
  ];
}

async function deferReachOutAfterFailure(
  store: LocalStore,
  candidate: DueReachOutCandidate,
  now: Date,
): Promise<void> {
  if (store.isClosed) return;
  const nextDue = computeDueTime(
    candidate.characterId,
    candidate.tier,
    now,
    candidate.timezone,
    `retry:${now.toISOString()}`,
  );
  await store.enqueueWrite(() => {
    store.getDatabase().run(
      `INSERT OR REPLACE INTO reach_out_schedules (character_id, contact_at, due_at)
       VALUES (?, ?, ?)`,
      [candidate.characterId, candidate.contactAt, nextDue.toISOString()],
    );
  });
}

/**
 * Silently checks for a due proactive reach-out candidate and, if one qualifies, generates
 * and persists a single reach-out message using the configured local chat LLM.
 *
 * Protected by a per-store single-flight lock and an atomic pre-write race check so
 * concurrent triggers or newly arrived user turns never produce duplicate/stale reach-outs.
 */
export async function maybeTriggerLocalReachOut(
  opts: MaybeTriggerLocalReachOutOptions,
): Promise<ReachOutRecord | null> {
  const { store, settings, timezone, fetchImpl, recordServiceStatus, onGenerated, signal, isBusy } =
    opts;
  const maxPerDay = opts.maxPerDay ?? DEFAULT_REACH_OUTS_PER_DAY;
  const currentNow = opts.now ?? new Date();

  if (store.isClosed || signal?.aborted) {
    return null;
  }
  if (
    !settings?.chat?.apiKey?.trim() ||
    !settings.chat.baseUrl.trim() ||
    !settings.chat.model.trim()
  ) {
    return null;
  }
  if (!isReachOutsEnabled(store)) {
    return null;
  }
  if (inFlightStores.has(store)) {
    return null;
  }

  inFlightStores.add(store);
  try {
    const candidate = pickDueReachOutCandidate(store, timezone, currentNow, maxPerDay);
    if (!candidate) {
      return null;
    }
    if (isBusy?.(candidate.conversationId)) {
      return null;
    }

    const messages = buildReachOutPromptMessages(store, candidate, currentNow);
    if (!messages) {
      return null;
    }

    const parser = new ReplyStreamParser();
    try {
      for await (const event of streamLlmChat(settings.chat, {
        messages,
        fetchImpl,
        signal,
      })) {
        if (signal?.aborted || store.isClosed) {
          return null;
        }
        if (event.type === "text") {
          parser.feed(event.text);
        }
      }
      parser.finish();
    } catch {
      recordServiceStatus?.("chat_llm", false, currentNow);
      await deferReachOutAfterFailure(store, candidate, currentNow).catch(() => {});
      return null;
    }

    const segments = parser.getSegments().filter((s) => s.ja.length > 0 || s.zh.length > 0);
    if (segments.length === 0) {
      recordServiceStatus?.("chat_llm", false, currentNow);
      await deferReachOutAfterFailure(store, candidate, currentNow).catch(() => {});
      return null;
    }

    recordServiceStatus?.("chat_llm", true, currentNow);

    if (signal?.aborted || store.isClosed || isBusy?.(candidate.conversationId)) {
      return null;
    }

    const ja = segments
      .map((s) => s.ja)
      .filter(Boolean)
      .join("\n");
    const zh = segments
      .map((s) => s.zh)
      .filter(Boolean)
      .join("\n");
    const rawContent = parser.getRawContent() || formatReply(parser.getRawSegments());
    const createdAt = opts.now ? opts.now.toISOString() : new Date().toISOString();
    const segmentsJson = JSON.stringify(segments);

    // Atomic race re-verification & insertion.
    const inserted = await store.enqueueWrite(() =>
      store.getDatabase().transaction(() => {
        const txDb = store.getDatabase();
        if (!isReachOutsEnabled(store)) return null;
        if (isBusy?.(candidate.conversationId)) return null;

        const newest = txDb.get<ConversationSummaryRow>(
          `SELECT id, character_id, ended, created_at
           FROM conversations
           WHERE character_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
          [candidate.characterId],
        );
        if (!newest || newest.id !== candidate.conversationId) {
          return null;
        }
        if (isConversationEndedInTx(txDb, newest)) {
          return null;
        }

        const latestContact = readConversationContactInTx(
          txDb,
          newest.id,
          newest.character_id,
        );
        if (!latestContact.hasTurns || latestContact.lastContactMs === null) {
          return null;
        }
        if (new Date(latestContact.lastContactMs).toISOString() !== candidate.contactAt) {
          return null;
        }

        const latestReachOutMs = readLatestReachOutTimeInTx(txDb, newest.id);
        if (latestReachOutMs !== null && latestReachOutMs >= latestContact.lastContactMs) {
          return null;
        }

        if (countReachOutsTodayInTx(txDb, candidate.timezone, currentNow) >= maxPerDay) {
          return null;
        }

        const res = txDb.run(
          `INSERT INTO reach_outs (
             conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          [
            candidate.conversationId,
            candidate.characterId,
            ja,
            zh,
            segmentsJson,
            rawContent,
            createdAt,
          ],
        );
        txDb.run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, [
          createdAt,
          candidate.conversationId,
        ]);

        return {
          id: res.lastInsertRowid,
          conversation_id: candidate.conversationId,
          character_id: candidate.characterId,
          ja,
          zh,
          segments,
          raw_content: rawContent,
          seen: false,
          created_at: createdAt,
        } satisfies ReachOutRecord;
      }),
    );

    if (inserted && onGenerated) {
      try {
        await onGenerated(inserted);
      } catch {
        // Notification callback failures never roll back a persisted reach-out.
      }
    }

    return inserted;
  } finally {
    inFlightStores.delete(store);
  }
}
