// Pure conversation event & proactive reach-out narration builder, faithfully ported from
// `backend/src/eidolon/engine.py:narrations()`, `_since_last_turn()`, and `_answering()`.

import type { EventKind, Segment } from "@/lib/api";
import type { BundledGift } from "@mobile/engine/catalogTypes";
import { formatReply } from "@mobile/engine/conversation/replyFormat";
import type { HerDay, HerDaysKind } from "@mobile/engine/gameplay/herCycle";
import type { LlmMessage } from "@mobile/engine/llm/types";
import { getPublicCatalog } from "@mobile/engine/prompt/catalog";
import { DEFAULT_TIMEZONE, isValidTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";

export const RESPOND_TO_GIFTS =
  "（先回应制作人说的话，再在合适的时候用你自己的方式回应收到的礼物，一次就够。）";

export const WARMED = "这几天你不太舒服，收到暖的东西，你心里很暖。";

export const HUNG_UP_NARRATION = "（你挂断了制作人的电话。）";

export const ENDED_NARRATION = "（你结束了和制作人的对话。）";

export interface TimelinePhoto {
  readonly tag?: string | null;
  readonly status?: "pending" | "ready" | "failed";
}

export interface TimelineMessage {
  readonly type?: "message";
  readonly id: number;
  readonly role: "user" | "character";
  readonly text: string | null;
  readonly ja?: string | null;
  readonly zh?: string | null;
  readonly segments?: readonly Segment[];
  readonly raw_content?: string | null;
  readonly created_at: string;
  readonly photo?: TimelinePhoto | null;
}

export interface TimelineEvent {
  readonly type: "event";
  readonly id: number;
  readonly kind: EventKind;
  readonly created_at: string;
  readonly gift_id?: string | null;
  readonly gift_name?: string | null;
  readonly liked?: boolean;
  readonly warmed?: boolean;
  readonly first_day?: string | null;
  readonly days_ago?: number | null;
}

export interface TimelineReachOut {
  readonly type: "reach_out";
  readonly id: number;
  readonly ja: string;
  readonly zh: string;
  readonly segments: readonly Segment[];
  readonly raw_content?: string | null;
  readonly created_at: string;
}

export type TimelineEntry = TimelineMessage | TimelineEvent | TimelineReachOut;

export type HerDaysAtFn = (at: Date, timeZone: string) => HerDay | HerDaysKind;

export interface BuildNarrationsOptions {
  /** Optional gift catalog override; defaults to `getPublicCatalog().gifts`. */
  giftCatalog?: ReadonlyMap<string, BundledGift> | Readonly<Record<string, BundledGift>>;
  /** Optional resolver indicating whether she was in her true cycle days when a gift was given. */
  herDaysAt?: HerDaysAtFn | null;
  /** Optional fallback list of gift IDs the character likes when an event omits `liked`. */
  characterLikedGifts?: readonly string[];
  /** Whether to append `RESPOND_TO_GIFTS` when unanswered gifts remain (default `true`). */
  includeRespondToGifts?: boolean;
}

export interface NarrationsResult {
  readonly byUserMessageId: Map<number, string>;
  readonly pendingPrefix: string;
  readonly hasUnansweredGift: boolean;
}

export interface HistoryWithNarrationsResult {
  readonly history: LlmMessage[];
  readonly pendingPrefix: string;
  readonly hasUnansweredGift: boolean;
}

export interface AnsweringReachOutMessage {
  readonly id: number;
  readonly role: "character";
  readonly text: null;
  readonly ja: string;
  readonly zh: string;
  readonly segments: Segment[];
  readonly raw_content: string | null;
  readonly created_at: string;
}

export function isTimelineEvent(entry: TimelineEntry): entry is TimelineEvent {
  return entry.type === "event";
}

export function isTimelineReachOut(entry: TimelineEntry): entry is TimelineReachOut {
  return entry.type === "reach_out";
}

export function isTimelineMessage(entry: TimelineEntry): entry is TimelineMessage {
  return entry.type !== "event" && entry.type !== "reach_out";
}

/**
 * Whether she is told of `entry` in her prompts (`store.py:told_her`).
 * Her `unwell` events are for the user alone; she knows how she feels from `cycleLines`.
 */
export function toldHer(entry: TimelineEntry): boolean {
  return !(isTimelineEvent(entry) && entry.kind === "unwell");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function safeTimeZone(timeZone: string): string {
  return isValidTimeZone(timeZone) ? timeZone.trim() : DEFAULT_TIMEZONE;
}

function resolveGift(
  giftId: string | null | undefined,
  catalogOption?: BuildNarrationsOptions["giftCatalog"],
): BundledGift | undefined {
  if (!giftId) return undefined;
  if (catalogOption instanceof Map) {
    return catalogOption.get(giftId);
  }
  if (catalogOption) {
    return (catalogOption as Readonly<Record<string, BundledGift>>)[giftId];
  }
  const bundled = getPublicCatalog().gifts ?? [];
  return bundled.find((g) => g.id === giftId);
}

function formatEventNarration(
  event: TimelineEvent,
  timeZone: string,
  options?: BuildNarrationsOptions,
): string {
  if (event.kind === "hung_up") {
    return HUNG_UP_NARRATION;
  }
  if (event.kind === "ended") {
    return ENDED_NARRATION;
  }
  const gift = resolveGift(event.gift_id, options?.giftCatalog);
  const giftName = gift?.name ?? event.gift_name ?? event.gift_id ?? "礼物";
  const liked =
    typeof event.liked === "boolean"
      ? event.liked
      : Boolean(event.gift_id && options?.characterLikedGifts?.includes(event.gift_id));

  let isWarmed = false;
  if (typeof event.warmed === "boolean") {
    isWarmed = event.warmed;
  } else if (gift?.warm && options?.herDaysAt) {
    const givenAt = new Date(event.created_at);
    if (!Number.isNaN(givenAt.getTime())) {
      isWarmed = options.herDaysAt(givenAt, timeZone) !== null;
    }
  }

  const likedText = liked ? "这是你喜欢的东西。" : "";
  const warmedText = isWarmed ? WARMED : "";
  return `（制作人送给你一份${giftName}。${likedText}${warmedText}）`;
}

function formatReachOutSaid(reachOut: TimelineReachOut): string {
  if (reachOut.raw_content && reachOut.raw_content.length > 0) {
    return reachOut.raw_content;
  }
  if (reachOut.segments.length > 0) {
    return formatReply(reachOut.segments);
  }
  return `<ja>${reachOut.ja}</ja><zh>${reachOut.zh}</zh>`;
}

function formatReachOutNarration(reachOut: TimelineReachOut, timeZone: string): string {
  const at = new Date(reachOut.created_at);
  const said = formatReachOutSaid(reachOut);
  if (Number.isNaN(at.getTime())) {
    return `（你先给制作人发了：）${said}`;
  }
  const parts = getZonedDateTimeParts(at, safeTimeZone(timeZone));
  return `（${parts.month}月${parts.day}日 ${pad2(parts.hour)}:${pad2(parts.minute)}，你先给制作人发了：）${said}`;
}

function formatNarrationLine(
  entry: TimelineEvent | TimelineReachOut,
  timeZone: string,
  options?: BuildNarrationsOptions,
): string {
  if (isTimelineReachOut(entry)) {
    return `${formatReachOutNarration(entry, timeZone)}\n`;
  }
  return `${formatEventNarration(entry, timeZone, options)}\n`;
}

function computeNarrationsInternal(
  timeline: readonly TimelineEntry[],
  timeZone: string,
  options?: BuildNarrationsOptions,
): {
  byEntryIndex: Map<number, string>;
  byUserMessageId: Map<number, string>;
  pendingPrefix: string;
  hasUnansweredGift: boolean;
} {
  const tz = safeTimeZone(timeZone);
  const byEntryIndex = new Map<number, string>();
  const byUserMessageId = new Map<number, string>();
  let lines: string[] = [];
  let unanswered = false;

  for (let i = 0; i < timeline.length; i += 1) {
    const entry = timeline[i];
    if (!toldHer(entry)) {
      continue;
    }
    if (!isTimelineMessage(entry)) {
      lines.push(formatNarrationLine(entry, tz, options));
      if (isTimelineReachOut(entry)) {
        // Reaching out counts as having responded to any earlier gifts (engine.py:narrations).
        unanswered = false;
      } else if (entry.kind === "gift") {
        unanswered = true;
      }
    } else if (entry.role === "character") {
      unanswered = false;
    } else if (lines.length > 0) {
      const prefix = lines.join("");
      byEntryIndex.set(i, prefix);
      byUserMessageId.set(entry.id, prefix);
      lines = [];
    }
  }

  const includeRespondToGifts = options?.includeRespondToGifts ?? true;
  if (unanswered && includeRespondToGifts) {
    lines.push(`${RESPOND_TO_GIFTS}\n`);
  }

  return {
    byEntryIndex,
    byUserMessageId,
    pendingPrefix: lines.join(""),
    hasUnansweredGift: unanswered,
  };
}

/**
 * Maps conversation events and proactive reach-outs in `timeline` to narration prefixes
 * placed before the next user utterance (`byUserMessageId`) or before the current turn
 * (`pendingPrefix`), faithfully porting `backend/src/eidolon/engine.py:narrations()`.
 */
export function narrations(
  timeline: readonly TimelineEntry[],
  timeZone: string,
  options?: BuildNarrationsOptions,
): NarrationsResult {
  const { byUserMessageId, pendingPrefix, hasUnansweredGift } = computeNarrationsInternal(
    timeline,
    timeZone,
    options,
  );
  return { byUserMessageId, pendingPrefix, hasUnansweredGift };
}

/**
 * Formats narration lines for events and reach-outs occurring after the last message in `timeline`
 * (without `RESPOND_TO_GIFTS`), faithfully porting `backend/src/eidolon/engine.py:_since_last_turn()`.
 */
export function sinceLastTurnNarration(
  timeline: readonly TimelineEntry[],
  timeZone: string,
  options?: BuildNarrationsOptions,
): string {
  const tz = safeTimeZone(timeZone);
  let lines: string[] = [];
  for (const entry of timeline) {
    if (isTimelineMessage(entry)) {
      lines = [];
    } else if (toldHer(entry)) {
      lines.push(formatNarrationLine(entry, tz, options));
    }
  }
  return lines.join("");
}

/**
 * Returns her reach-outs occurring after the last message in `timeline` formatted as character
 * replies so Judge / Retrieval / Memory read them as her latest words
 * (`backend/src/eidolon/engine.py:_answering()`).
 */
export function answeringReachOuts(
  timeline: readonly TimelineEntry[],
): AnsweringReachOutMessage[] {
  let said: AnsweringReachOutMessage[] = [];
  for (const entry of timeline) {
    if (isTimelineMessage(entry)) {
      said = [];
    } else if (isTimelineReachOut(entry)) {
      said.push({
        id: entry.id,
        role: "character",
        text: null,
        ja: entry.ja,
        zh: entry.zh,
        segments: entry.segments.map((s) => ({ ja: s.ja, zh: s.zh })),
        raw_content: entry.raw_content ?? null,
        created_at: entry.created_at,
      });
    }
  }
  return said;
}

function formatCharacterMessageContent(message: TimelineMessage): string {
  const photoTag = message.photo?.tag ?? null;
  const photoFailed = message.photo?.status === "failed";
  if (message.raw_content && message.raw_content.length > 0) {
    if (photoTag != null && !message.raw_content.trimStart().startsWith("<photo")) {
      const marked = photoFailed ? ' status="failed"' : "";
      return `<photo${marked}>${photoTag}</photo>${message.raw_content}`;
    }
    return message.raw_content;
  }
  if (message.segments && message.segments.length > 0) {
    return formatReply(message.segments, photoTag, photoFailed);
  }
  if (message.ja || message.zh) {
    return formatReply([{ ja: message.ja ?? "", zh: message.zh ?? "" }], photoTag, photoFailed);
  }
  return "";
}

/**
 * Converts a chronological conversation `timeline` (messages + events + reach-outs) into
 * LLM-ready `history` messages with event/reach-out narrations injected before each subsequent
 * user message, plus `pendingPrefix` for the incoming user utterance and `hasUnansweredGift`.
 */
export function buildHistoryWithNarrations(
  timeline: readonly TimelineEntry[],
  timeZone: string,
  options?: BuildNarrationsOptions,
): HistoryWithNarrationsResult {
  const { byEntryIndex, pendingPrefix, hasUnansweredGift } = computeNarrationsInternal(
    timeline,
    timeZone,
    options,
  );

  const history: LlmMessage[] = [];
  for (let i = 0; i < timeline.length; i += 1) {
    const entry = timeline[i];
    if (!isTimelineMessage(entry)) {
      continue;
    }
    if (entry.role === "user") {
      const prefix = byEntryIndex.get(i) ?? "";
      history.push({
        role: "user",
        content: `${prefix}${entry.text ?? ""}`,
      });
    } else {
      history.push({
        role: "assistant",
        content: formatCharacterMessageContent(entry),
      });
    }
  }

  return {
    history,
    pendingPrefix,
    hasUnansweredGift,
  };
}
