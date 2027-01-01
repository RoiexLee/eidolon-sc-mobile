// Local conversation turn orchestrator for standalone (serverless) mode.
//
// Coordinates timeline event/reach-out narrations (A1), dynamic occasion/last-contact/moments/
// letters & model-aware voice cues (A2), hidden true cycle & unwell events (A3), local own-key
// photo generation (A4), call hang-up vs text conversation ending (A5), optional Judge assessment,
// strict upstream hybrid memory retrieval, on-demand weather/schedule tool calling with automatic
// 400/422 fallback (A7), direct LLM streaming, SQLite persistence, usage metrics, service health
// tracking, background memory extraction, and background conversation titling on the 3rd user turn.

import type { AffinityStatus } from "@/lib/affinity";
import type { ConversationEvent, Look, Photo, TurnEvent } from "@/lib/api";
import type { FishAudioModel, LocalImage } from "@/lib/localOwnKeys";
import type { ReasoningEffort as FrontendReasoningEffort } from "@/lib/reasoningEffort";
import { stripDeliveryCues } from "@mobile/engine/conversation/deliveryCues";
import {
  answeringReachOuts,
  buildHistoryWithNarrations,
  type TimelineEntry,
  type TimelinePhoto,
} from "@mobile/engine/conversation/narrations";
import {
  buildFormatInstructions,
  formatReply,
  ReplyStreamParser,
  type ReplyParserEvent,
} from "@mobile/engine/conversation/replyFormat";
import { generateConversationTitle, TITLED_AT } from "@mobile/engine/conversation/titles";
import type { LocalStore, PromptTimelineEntry } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import {
  applyJudgedAffinityTurn,
  buildAffinityPromptLines,
  buildTurnJudgeQuestions,
  createCallHurtWindow,
  interpretAffinityJudgement,
  interpretRetrievalDecision,
  previewJudgedAffinityTurn,
  type AffinityJudgement,
  type CallHurtWindow,
  type Parting,
  type RetrievalNeed,
} from "@mobile/engine/enhancement/affinityJudge";
import { hasUsableEmbeddingConfig } from "@mobile/engine/enhancement/embedding";
import {
  askJudge,
  buildTurnState,
  getJudgeThresholds,
  type JudgeHistoryMessage,
} from "@mobile/engine/enhancement/judge";
import {
  extractMemoriesAfterTurn,
  getMemoryClearingsVersion,
  type MemoryHistoryMessage,
} from "@mobile/engine/enhancement/memory";
import { hasUsableRerankConfig } from "@mobile/engine/enhancement/rerank";
import {
  buildFtsMemoryQuery,
  buildMemoryQuery,
  formatMemoriesForPrompt,
  retrieveMemoriesForTurn,
} from "@mobile/engine/enhancement/retrieval";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { getAffinityStatus } from "@mobile/engine/gameplay/affinity";
import {
  createTrueHerDaysResolver,
  getTrueHerCycleState,
} from "@mobile/engine/gameplay/herCycle";
import { formatRecentLettersForPrompt } from "@mobile/engine/letters/letters";
import { streamLlmChat } from "@mobile/engine/llm/client";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmMessage,
  type LlmToolCall,
  type LlmToolDefinition,
  type LlmUsage,
  type LocalLlmSettings,
  type ReasoningEffort,
} from "@mobile/engine/llm/types";
import { formatRecentMomentsForPrompt } from "@mobile/engine/moments/moments";
import {
  buildPhotoPromptLines,
  PHOTO_JUDGE_QUESTIONS,
  readPhotoAsked,
} from "@mobile/engine/photos/photoPrompt";
import {
  attachPhotoToMessage,
  createPendingPhoto,
  dropPhoto,
  runPhotoGenerationTask,
} from "@mobile/engine/photos/photos";
import { buildSystemPrompt } from "@mobile/engine/prompt/builder";
import {
  getBundledCharacter,
  getPublicCatalog,
  listBundledCharacters,
} from "@mobile/engine/prompt/catalog";
import { effectiveTimeZone } from "@mobile/engine/prompt/producer";
import {
  fetchLocationWeather,
  fetchTokyoWeather,
  hasRealCoordinates,
  TOKYO_COORDS,
  type TokyoWeather,
} from "@mobile/engine/prompt/weather";
import { formatCharacterScheduleForPrompt } from "@mobile/engine/schedule/schedule";
import type { ServiceStatusTracker } from "@mobile/engine/serviceStatus";
import {
  formatStoryReferencesPrompt,
  hasStoriesForCharacter,
  RECALL_STORY_TOOL,
  recallStoryForCharacter,
  retrieveStoryReferencesForTurn,
} from "@mobile/engine/stories/storyCorpus";

export const MAX_INPUT_LENGTH = 2000;
const WEATHER_TIMEOUT_MS = 2500;
const HISTORY_MESSAGE_LIMIT = 40;
const MAX_TOOL_ROUNDS = 2;
const SAME_PLACE_KM = 30.0;

export const LOOK_UP_WEATHER_TOOL: LlmToolDefinition = {
  name: "look_up_weather",
  description:
    "看天气：看一眼手机上的天气，返回东京（你这边）和制作人那边今天的天气。" +
    "制作人问起天气、冷不冷、要不要带伞，或者话题真的需要知道今天的天气时使用；闲聊时不需要。",
  parameters: { type: "object", properties: {} },
};

export const LOOK_UP_SCHEDULE_TOOL: LlmToolDefinition = {
  name: "look_up_schedule",
  description:
    "看日程：看制作人给你排的这周和下周的安排（哪天、哪个时段、做什么、做完没有）。" +
    "制作人问起你的安排、忙不忙、哪天有空，或者话题真的需要知道你的安排时使用；闲聊时不需要。",
  parameters: { type: "object", properties: {} },
};

const ON_DEMAND_TOOLS: readonly LlmToolDefinition[] = [
  LOOK_UP_WEATHER_TOOL,
  LOOK_UP_SCHEDULE_TOOL,
];

const LOOK_UP_BOTH_HINT =
  "今天的天气和你这周、下周的日程，你要看一眼手机才知道：制作人问起或话题需要时用工具查，不要凭印象说。";

const LOOKED_UP_NOTE =
  "（这一轮不能再调用任何工具了，请现在就回答制作人。可以像看了一眼手机那样自然地说，不要提到工具或记录。）";

const WEATHER_NOT_SEEN = "现在看不到天气。不要编造天气，可以坦率地说没看到。";
const SCHEDULE_NO_JOBS = "这两周没有安排。";

const TOOL_NAME_TO_LOOK: Readonly<Record<string, Look>> = {
  [LOOK_UP_WEATHER_TOOL.name]: "weather",
  [LOOK_UP_SCHEDULE_TOOL.name]: "schedule",
  [RECALL_STORY_TOOL.name]: "story",
};

export type EngineTurnDoneEvent = Extract<TurnEvent, { type: "done" }> & {
  /** Set on `forCall` turns when affinity triggers her hanging up (`kind: "hung_up"`). */
  hungUp?: ConversationEvent | null;
  /** Distinguishes a cooldown hang-up (`"cooldown"`) from a regular hang-up (`"she_hung_up"`). */
  hungUpReason?: "she_hung_up" | "cooldown" | null;
  /** Internal flag marking whether a Judge model was configured for this turn (stripped before wire SSE). */
  judgeConfigured?: boolean;
};

export type EngineTurnEvent = Exclude<TurnEvent, { type: "done" }> | EngineTurnDoneEvent;

export interface LocalConversationEngineOptions {
  store: LocalStore;
  getSettings: () => LocalLlmSettings | null;
  getEnhancementKeys?: () => LocalEnhancementKeys | null;
  /** Optional provider returning a read-only local `stories.sqlite` handle when imported. */
  getStoryDatabase?: () => SqlDatabase | null;
  statusTracker?: ServiceStatusTracker;
  /** Enables background memory extraction after turns (defaults to true when enhancementKeys or statusTracker is wired). */
  enableMemoryExtraction?: boolean;
  registerAbort?: (controller: AbortController) => () => void;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface RunTurnOptions {
  signal?: AbortSignal;
  timeZone?: string;
  /** Whether this turn is part of a realtime local voice call. */
  forCall?: boolean;
  /** Per-call in-memory hurt/out-of-line window (isolates call turns from SQLite `affinity_hurts`). */
  callHurtWindow?: CallHurtWindow;
  /** Called once per completed reply segment with its voiced Japanese text (delivery cues intact) and Chinese subtitle. */
  onSegmentComplete?: (segment: number, voicedJa: string, segmentZh?: string) => void;
  /** Optional call-specific reasoning effort overriding `settings.chat.reasoningEffort`. */
  callReasoningEffort?: ReasoningEffort | FrontendReasoningEffort | null;
  /** Optional per-turn settings override (e.g. `body.own_keys.llm` from WebView `localStorage`). */
  settingsOverride?: LocalLlmSettings | null;
  /** Optional per-turn enhancement keys provider override. */
  getEnhancementKeys?: () => LocalEnhancementKeys | null;
  /** Optional per-turn service status tracker override. */
  statusTracker?: ServiceStatusTracker;
  /** Optional per-turn fetch implementation override. */
  fetchImpl?: typeof fetch;
  /** When true, awaits background memory extraction and photo generation after yielding `done` (useful in tests). */
  awaitBackground?: boolean;
  /** Optional per-turn override controlling background memory extraction. */
  extractMemories?: boolean;
  /** Optional user-supplied image generation config enabling local photo sending (A4). */
  imageConfig?: LocalImage | null;
  /** Optional active Fish Audio TTS model tailoring delivery cue instructions (A2). */
  ttsModel?: FishAudioModel | null;
  /** Whether to enable on-demand tools (`look_up_weather`, `look_up_schedule`, `recall_story`) for typed and call turns (defaults to `true`). */
  enableTools?: boolean;
  /** Optional callback invoked once an asynchronous background photo task settles (`ready` or `failed`). */
  onPhotoResult?: (photo: Photo) => void;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function formatLocalDay(date: Date, timeZone?: string): string {
  try {
    if (timeZone) {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(date);
    }
  } catch {
    // Fall back to UTC ISO date if `timeZone` is unrecognized by Intl.
  }
  return date.toISOString().slice(0, 10);
}

async function fetchWeatherWithTimeout(
  work: (signal: AbortSignal) => Promise<TokyoWeather | null>,
  parentSignal?: AbortSignal,
  timeoutMs = WEATHER_TIMEOUT_MS,
): Promise<TokyoWeather | null> {
  if (parentSignal?.aborted) return null;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await work(controller.signal);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

function hasUsableEndpoint(config: LlmEndpointConfig | null | undefined): config is LlmEndpointConfig {
  return Boolean(
    config &&
      config.apiKey.trim().length > 0 &&
      config.baseUrl.trim().length > 0 &&
      config.model.trim().length > 0,
  );
}

function hasUsableImageConfig(config: LocalImage | null | undefined): config is LocalImage {
  if (!config) return false;
  const hasKey = config.api_key.trim().length > 0;
  const hasModel = config.model.trim().length > 0;
  const hasUrl = config.base_url.trim().length > 0 || config.api_format === "novelai";
  return hasKey && hasModel && hasUrl;
}

function normalizeTimelinePhotoStatus(raw: string): TimelinePhoto["status"] {
  if (raw === "ready" || raw === "failed" || raw === "pending") {
    return raw;
  }
  return "pending";
}

function toNarrationTimeline(entries: readonly PromptTimelineEntry[]): TimelineEntry[] {
  return entries.map((entry) => {
    if (entry.kind === "event") {
      return {
        type: "event",
        id: entry.id,
        kind: entry.eventKind,
        created_at: entry.createdAt,
        gift_id: entry.giftId ?? null,
        gift_name: entry.giftName ?? null,
        liked: entry.liked,
        first_day: entry.firstDay ?? null,
        days_ago: entry.daysAgo ?? null,
      };
    }
    if (entry.kind === "reach_out") {
      return {
        type: "reach_out",
        id: entry.id,
        ja: entry.ja,
        zh: entry.zh,
        segments: entry.segments,
        raw_content: entry.rawContent,
        created_at: entry.createdAt,
      };
    }
    return {
      type: "message",
      id: entry.id,
      role: entry.role === "user" ? "user" : "character",
      text: entry.role === "user" ? entry.content : null,
      raw_content: entry.role === "assistant" ? entry.content : null,
      created_at: entry.createdAt,
      photo: entry.photo
        ? {
            tag: entry.photo.tag,
            status: normalizeTimelinePhotoStatus(entry.photo.status),
          }
        : null,
    };
  });
}

function extractPlainHistory(
  entries: readonly PromptTimelineEntry[],
  limit = HISTORY_MESSAGE_LIMIT,
): Array<{ role: "user" | "assistant"; content: string }> {
  const messages = entries
    .filter((e): e is Extract<PromptTimelineEntry, { kind: "message" }> => e.kind === "message")
    .map((m) => ({ role: m.role, content: m.content }));
  return messages.length > limit ? messages.slice(-limit) : messages;
}

function parseAssistantRaw(rawContent: string): { ja: string; zh: string } {
  const parser = new ReplyStreamParser();
  parser.feed(rawContent);
  parser.finish();
  const segments = parser.getSegments();
  if (segments.length > 0) {
    return {
      ja: segments
        .map((s) => s.ja)
        .filter(Boolean)
        .join("\n"),
      zh: segments
        .map((s) => s.zh)
        .filter(Boolean)
        .join("\n"),
    };
  }
  return {
    ja: stripDeliveryCues(rawContent).trim(),
    zh: "",
  };
}

function toJudgeHistory(
  priorHistory: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
): JudgeHistoryMessage[] {
  return priorHistory.map((item) => {
    if (item.role === "user") {
      return { role: "user", text: item.content };
    }
    const { ja } = parseAssistantRaw(item.content);
    return { role: "character", ja };
  });
}

function toMemoryHistory(
  priorHistory: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
): MemoryHistoryMessage[] {
  return priorHistory.map((item) => {
    if (item.role === "user") {
      return { role: "user", text: item.content };
    }
    const { ja, zh } = parseAssistantRaw(item.content);
    return { role: "character", ja, zh };
  });
}

function findPrevCharReply(
  priorHistory: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
): string | null {
  for (let i = priorHistory.length - 1; i >= 0; i -= 1) {
    if (priorHistory[i].role === "assistant") {
      const { ja, zh } = parseAssistantRaw(priorHistory[i].content);
      return ja || zh || null;
    }
  }
  return null;
}

function assembleMessages(
  systemMessages: readonly LlmMessage[],
  priorHistory: readonly LlmMessage[],
  currentUserText: string,
  extraDynamicBlocks?: readonly string[],
): LlmMessage[] {
  const historyMsgs: LlmMessage[] = priorHistory.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  const cleanExtras = (extraDynamicBlocks ?? [])
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  // Follow ADR-0020 prompt caching layout: stable system prefix (messages[0]) + conversation
  // history + per-turn dynamic system message (time/weather/schedule/affinity/moments/letters/
  // photos/memories) + current user utterance. Never mutates messages[0].
  if (
    systemMessages.length >= 2 &&
    systemMessages[systemMessages.length - 1].role === "system"
  ) {
    const prefix = systemMessages.slice(0, -1);
    const baseDynamic = systemMessages[systemMessages.length - 1];
    const dynamicContent =
      cleanExtras.length > 0
        ? [baseDynamic.content, ...cleanExtras].filter(Boolean).join("\n\n")
        : baseDynamic.content;
    const dynamic: LlmMessage = {
      ...baseDynamic,
      content: dynamicContent,
      cache: false,
    };
    return [...prefix, ...historyMsgs, dynamic, { role: "user", content: currentUserText }];
  }

  const tailDynamic: LlmMessage[] =
    cleanExtras.length > 0
      ? [{ role: "system", content: cleanExtras.join("\n\n"), cache: false }]
      : [];
  return [...systemMessages, ...historyMsgs, ...tailDynamic, { role: "user", content: currentUserText }];
}

function distanceKmToTokyo(latitude: number, longitude: number): number {
  const dy = (latitude - TOKYO_COORDS.latitude) * 111.2;
  const dx =
    (longitude - TOKYO_COORDS.longitude) *
    111.2 *
    Math.cos((TOKYO_COORDS.latitude * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

function formatLookedUpWeather(
  producerCity: { name: string; latitude: number; longitude: number } | null | undefined,
  tokyoWeather: TokyoWeather | null,
  producerWeather: TokyoWeather | null,
): string {
  const hasCoords = hasRealCoordinates(producerCity as never);
  const samePlace =
    hasCoords &&
    producerCity !== null &&
    producerCity !== undefined &&
    distanceKmToTokyo(producerCity.latitude, producerCity.longitude) <= SAME_PLACE_KM;

  const lines: string[] = [];
  if (tokyoWeather) {
    if (samePlace) {
      lines.push(`你和制作人都在东京一带，东京这会儿的天气：${tokyoWeather.summary}。`);
    } else {
      lines.push(`东京（你这边）这会儿的天气：${tokyoWeather.summary}。`);
    }
  }
  if (!samePlace && hasCoords && producerCity && producerWeather) {
    lines.push(`制作人那边（${producerCity.name}）这会儿的天气：${producerWeather.summary}。`);
  }
  return lines.length > 0 ? lines.join("\n") : WEATHER_NOT_SEEN;
}

function extractUnderWayScheduleBlock(
  store: LocalStore,
  characterId: string,
  timezone: string,
  now: Date,
): string | null {
  const full = formatCharacterScheduleForPrompt(store, characterId, timezone, now);
  if (!full) return null;
  const underWayLines = full.split("\n").filter((line) => line.startsWith("现在（"));
  return underWayLines.length > 0 ? underWayLines.join("\n") : null;
}

function mergeUsage(acc: LlmUsage | undefined, next: LlmUsage): LlmUsage {
  if (!acc) return { ...next };
  const merged: LlmUsage = {
    inputTokens: acc.inputTokens + next.inputTokens,
    outputTokens: acc.outputTokens + next.outputTokens,
  };
  if (acc.cachedInputTokens !== undefined || next.cachedInputTokens !== undefined) {
    merged.cachedInputTokens = (acc.cachedInputTokens ?? 0) + (next.cachedInputTokens ?? 0);
  }
  return merged;
}

function isToolsUnsupportedError(err: unknown): boolean {
  if (!(err instanceof LlmClientError)) return false;
  return err.httpStatus === 400 || err.httpStatus === 422;
}

export class LocalConversationEngine {
  private readonly store: LocalStore;
  private readonly getSettings: () => LocalLlmSettings | null;
  private readonly getEnhancementKeys?: () => LocalEnhancementKeys | null;
  private readonly getStoryDatabase?: () => SqlDatabase | null;
  private readonly statusTracker?: ServiceStatusTracker;
  private readonly enableMemoryExtraction: boolean;
  private readonly registerAbort?: (controller: AbortController) => () => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => Date;
  private readonly pendingTitles = new Map<string, Promise<void>>();
  private readonly pendingMemoryExtractions = new Set<Promise<void>>();
  private readonly pendingPhotoTasks = new Set<Promise<void>>();

  constructor(opts: LocalConversationEngineOptions) {
    this.store = opts.store;
    this.getSettings = opts.getSettings;
    this.getEnhancementKeys = opts.getEnhancementKeys;
    this.getStoryDatabase = opts.getStoryDatabase;
    this.statusTracker = opts.statusTracker;
    this.enableMemoryExtraction =
      opts.enableMemoryExtraction ?? Boolean(opts.getEnhancementKeys || opts.statusTracker);
    this.registerAbort = opts.registerAbort;
    this.fetchImpl = opts.fetchImpl;
    this.now = opts.now ?? (() => new Date());
  }

  /** Waits for any in-flight background title tasks to settle (useful in tests / shutdown). */
  async waitForPendingTitles(): Promise<void> {
    if (this.pendingTitles.size === 0) return;
    await Promise.allSettled(Array.from(this.pendingTitles.values()));
  }

  /** Waits for all in-flight background tasks (titles, memory extraction, photo generation) to settle. */
  async waitForPendingBackground(): Promise<void> {
    const tasks: Promise<void>[] = [
      ...Array.from(this.pendingTitles.values()),
      ...Array.from(this.pendingMemoryExtractions.values()),
      ...Array.from(this.pendingPhotoTasks.values()),
    ];
    if (tasks.length === 0) return;
    await Promise.allSettled(tasks);
  }

  async *runTurn(
    conversationId: string,
    text: string,
    opts?: RunTurnOptions,
  ): AsyncGenerator<EngineTurnEvent> {
    const trimmed = text.trim();
    if (!trimmed) {
      yield { type: "error", message: "没有收到要说的话。" };
      return;
    }
    if (trimmed.length > MAX_INPUT_LENGTH) {
      yield { type: "error", message: `这句话太长了，最多 ${MAX_INPUT_LENGTH} 字。` };
      return;
    }

    const settings = opts?.settingsOverride ?? this.getSettings();
    if (!settings?.chat?.apiKey?.trim()) {
      yield { type: "error", message: "请先在设置中填写大语言模型 API Key" };
      return;
    }
    if (!settings.chat.baseUrl.trim() || !settings.chat.model.trim()) {
      yield { type: "error", message: "请先在设置中完善模型接口地址与模型名称" };
      return;
    }

    const conversation = this.store.getConversation(conversationId);
    if (!conversation) {
      yield { type: "error", message: "对话不存在" };
      return;
    }
    if (conversation.ended) {
      yield { type: "error", message: "她已经结束了对话" };
      return;
    }

    const character = getBundledCharacter(conversation.character_id);
    if (!character) {
      yield { type: "error", message: "角色不存在" };
      return;
    }

    const effectiveFetch = opts?.fetchImpl ?? this.fetchImpl;
    const effectiveStatusTracker = opts?.statusTracker ?? this.statusTracker;
    const enhancementKeys = opts?.getEnhancementKeys?.() ?? this.getEnhancementKeys?.() ?? null;

    const profile = this.store.getProfile();
    const clearingsVersion = getMemoryClearingsVersion(this.store);
    const nowDate = this.now();
    const saidAt = nowDate.toISOString();
    const producerTimeZone = profile.timezone ?? opts?.timeZone ?? undefined;
    const resolvedTimeZone = effectiveTimeZone(profile, producerTimeZone);

    // A3: Hidden true cycle (ADR-0029) & historical resolver for warm-gift narrations.
    const trueCycle = getTrueHerCycleState(this.store, character.id, resolvedTimeZone, nowDate);
    const trueHerDays = createTrueHerDaysResolver(this.store, character.id);
    const herDays = trueCycle.daysKind;

    // A1: Build chronological timeline combining messages, conversation events, and reach-outs
    // BEFORE persisting this turn's user message so it is never duplicated.
    const rawTimeline = this.store.listConversationTimelineForPrompt(conversationId);
    const narrationTimeline = toNarrationTimeline(rawTimeline);
    const builtHistory = buildHistoryWithNarrations(narrationTimeline, resolvedTimeZone, {
      herDaysAt: trueHerDays,
      characterLikedGifts: character.liked_gifts,
    });
    const narratedHistory =
      builtHistory.history.length > HISTORY_MESSAGE_LIMIT
        ? builtHistory.history.slice(-HISTORY_MESSAGE_LIMIT)
        : builtHistory.history;
    const currentUserPromptText = `${builtHistory.pendingPrefix}${trimmed}`;

    // Plain message history + trailing unanswered reach-outs for Judge / Retrieval / Memory.
    const plainHistory = extractPlainHistory(rawTimeline, HISTORY_MESSAGE_LIMIT);
    const answering = answeringReachOuts(narrationTimeline).map((r) => ({
      role: "assistant" as const,
      content: r.raw_content || formatReply(r.segments),
    }));
    const judgeAndMemoryHistory = [...plainHistory, ...answering];

    const hasFailedPhoto = rawTimeline.some(
      (entry) => entry.kind === "message" && entry.photo?.status === "failed",
    );

    // A2: Occasion, last contact timestamp, recent moments & letters summaries, model-aware voice cues.
    const occasion = opts?.forCall ? "in_call" : "typing";
    const lastContact = opts?.forCall ? null : this.store.getLastContactAt(character.id);
    const formatInstructions = buildFormatInstructions(opts?.ttsModel);
    const recentMomentsBlock = formatRecentMomentsForPrompt(this.store, character.id, undefined, {
      timezone: resolvedTimeZone,
      now: nowDate,
    });
    const recentLettersBlock = formatRecentLettersForPrompt(this.store, character.id);

    // A4: Photo eligibility (requires valid user-supplied image config + character photo tags).
    const imageConfig = opts?.imageConfig ?? null;
    const imageAvailable =
      hasUsableImageConfig(imageConfig) &&
      Boolean(character.photo_tag?.trim() && character.photo_appearance?.trim());

    // A7 / ADR-0033: Enable on-demand tools (`recall_story`, `look_up_weather`, `look_up_schedule`)
    // uniformly for both typed turns and voice calls unless explicitly disabled.
    const useTools = opts?.enableTools !== false;

    // Only pre-fetch weather eagerly when tools are NOT active (`enableTools: false`).
    const eagerTokyoWeatherPromise = useTools
      ? Promise.resolve<TokyoWeather | null>(null)
      : fetchWeatherWithTimeout((sig) => fetchTokyoWeather(effectiveFetch, sig), opts?.signal);
    const eagerProducerWeatherPromise =
      useTools || !hasRealCoordinates(profile.city)
        ? Promise.resolve<TokyoWeather | null>(null)
        : fetchWeatherWithTimeout(
            (sig) =>
              fetchLocationWeather(
                profile.city!.latitude,
                profile.city!.longitude,
                effectiveFetch,
                sig,
              ),
            opts?.signal,
          );

    const storyDb = this.getStoryDatabase ? this.getStoryDatabase() : null;
    const hasCharacterStories = Boolean(
      storyDb && hasStoriesForCharacter(storyDb, character.id),
    );
    const hasUsableEmbeddingAndRerank =
      hasUsableEmbeddingConfig(enhancementKeys?.embedding) &&
      hasUsableRerankConfig(enhancementKeys?.rerank, enhancementKeys?.embedding?.apiKey);
    const includeJudgeRetrieval = hasUsableEmbeddingAndRerank || hasCharacterStories;

    // Kick off optional Judge assessment concurrently (batched: affinity + retrieval + photo).
    const judgeConfig = enhancementKeys?.judge;
    const hasJudge = Boolean(judgeConfig?.apiKey?.trim());
    const judgePromise: Promise<{
      affinityJudgement: AffinityJudgement | null;
      retrievalDecision: RetrievalNeed | null;
      photoAsked: boolean;
    }> = hasJudge
      ? (async () => {
          try {
            const turnState = buildTurnState(
              character.name,
              toJudgeHistory(judgeAndMemoryHistory),
              trimmed,
            );
            const questions = buildTurnJudgeQuestions({
              includeAffinity: true,
              herDays,
              includeRetrieval: includeJudgeRetrieval,
            });
            if (imageAvailable) {
              Object.assign(questions, PHOTO_JUDGE_QUESTIONS);
            }
            const answers = await askJudge(judgeConfig!, turnState, questions, {
              fetchImpl: effectiveFetch,
              statusTracker: effectiveStatusTracker,
              signal: opts?.signal,
            });
            const thresholds = getJudgeThresholds(judgeConfig);
            let affinityJudgement: AffinityJudgement | null = null;
            let retrievalDecision: RetrievalNeed | null = null;
            let photoAsked = false;
            try {
              affinityJudgement = interpretAffinityJudgement(answers, thresholds, herDays);
            } catch {
              affinityJudgement = null;
            }
            if (includeJudgeRetrieval) {
              try {
                retrievalDecision = interpretRetrievalDecision(answers, thresholds);
              } catch {
                retrievalDecision = null;
              }
            }
            if (imageAvailable) {
              try {
                photoAsked = readPhotoAsked(answers, thresholds);
              } catch {
                photoAsked = false;
              }
            }
            return { affinityJudgement, retrievalDecision, photoAsked };
          } catch {
            return { affinityJudgement: null, retrievalDecision: null, photoAsked: false };
          }
        })()
      : Promise.resolve({ affinityJudgement: null, retrievalDecision: null, photoAsked: false });

    // Emit the accepted user utterance immediately without persisting yet; matching upstream
    // `backend/src/eidolon/engine.py`, both user + character sides are recorded atomically only
    // after the turn succeeds so failures or aborts never leave orphan user messages in SQLite.
    yield { type: "user", text: trimmed };

    if (opts?.signal?.aborted) {
      return;
    }

    const [eagerTokyoWeather, eagerProducerWeather, judgeOutcome] = await Promise.all([
      eagerTokyoWeatherPromise,
      eagerProducerWeatherPromise,
      judgePromise,
    ]);

    if (opts?.signal?.aborted) {
      return;
    }

    const { affinityJudgement, retrievalDecision, photoAsked } = judgeOutcome;

    let preRecalledStoryBlock: string | null = null;
    if (storyDb && hasCharacterStories && retrievalDecision === "recall") {
      yield { type: "looking-up", what: ["story"] };
      try {
        preRecalledStoryBlock = await recallStoryForCharacter({
          db: storyDb,
          characterId: character.id,
          query: trimmed,
          asked: trimmed,
          embeddingConfig: enhancementKeys?.embedding,
          rerankConfig: enhancementKeys?.rerank,
          fetchImpl: effectiveFetch,
          signal: opts?.signal,
          statusTracker: effectiveStatusTracker,
        });
      } catch {
        preRecalledStoryBlock = null;
      }
      if (opts?.signal?.aborted) {
        return;
      }
    }

    // Strict upstream memory retrieval + optional story reference retrieval (`need === "references"`).
    const prevCharReply = findPrevCharReply(judgeAndMemoryHistory);
    const shouldRetrieveStoryRefs = Boolean(
      storyDb &&
        hasCharacterStories &&
        !preRecalledStoryBlock &&
        retrievalDecision === "references",
    );

    const [retrievedMemories, retrievedStoryRefs] = await Promise.all([
      retrieveMemoriesForTurn({
        store: this.store,
        userText: trimmed,
        prevCharReply,
        judgeDecision: retrievalDecision,
        embeddingConfig: enhancementKeys?.embedding,
        rerankConfig: enhancementKeys?.rerank,
        fetchImpl: effectiveFetch,
        signal: opts?.signal,
        statusTracker: effectiveStatusTracker,
      }),
      shouldRetrieveStoryRefs
        ? retrieveStoryReferencesForTurn({
            db: storyDb!,
            characterId: character.id,
            query: buildMemoryQuery(prevCharReply, trimmed),
            ftsQuery: buildFtsMemoryQuery(prevCharReply, trimmed),
            embeddingConfig: enhancementKeys?.embedding,
            rerankConfig: enhancementKeys?.rerank,
            fetchImpl: effectiveFetch,
            signal: opts?.signal,
            statusTracker: effectiveStatusTracker,
          }).catch(() => [])
        : Promise.resolve([]),
    ]);

    if (opts?.signal?.aborted) {
      return;
    }

    const storyReferencesBlock =
      retrievedStoryRefs.length > 0
        ? formatStoryReferencesPrompt(retrievedStoryRefs)
        : null;

    const memoriesBlock =
      retrievedMemories.length > 0
        ? formatMemoriesForPrompt(retrievedMemories, character.id, {
            timeZone: resolvedTimeZone,
          })
        : null;

    // Build affinity prompt lines (tier + judged turn feelings + warning/parting cues).
    const effectiveCallHurtWindow = opts?.forCall
      ? (opts.callHurtWindow ?? createCallHurtWindow())
      : undefined;
    let affinityLines: string[] | null = null;
    const currentAffinity = getAffinityStatus(this.store, character.id, nowDate);
    if (affinityJudgement) {
      const preview = previewJudgedAffinityTurn(this.store, {
        characterId: character.id,
        conversationId,
        judgement: affinityJudgement,
        herDays,
        now: nowDate,
        callHurtWindow: effectiveCallHurtWindow,
      });
      const partingKind: Parting = opts?.forCall ? "hangs_up" : "parts";
      const lines = buildAffinityPromptLines(currentAffinity.tier, affinityJudgement, {
        parting: preview.ends ? partingKind : null,
        warning: !preview.ends && preview.warns ? partingKind : null,
      });
      if (lines.length > 0) {
        affinityLines = lines;
      }
    } else if (currentAffinity.tier !== "trust") {
      const lines = buildAffinityPromptLines(currentAffinity.tier, null);
      if (lines.length > 0) {
        affinityLines = lines;
      }
    }

    // A4: Decide whether character is allowed to emit `<photo>` in this turn.
    const coldest = currentAffinity.tier === "cold";
    let allowPhotoTag = false;
    let photoPromptLines: string[];
    if (!imageAvailable) {
      photoPromptLines = buildPhotoPromptLines(false, { hasFailedPhoto });
    } else if (hasJudge) {
      photoPromptLines = buildPhotoPromptLines(true, {
        asked: photoAsked,
        coldest,
        hasFailedPhoto,
      });
      allowPhotoTag = photoAsked && !coldest;
    } else {
      // Without a Judge model, typed turns may send photos when the user asks naturally.
      const canSendWithoutJudge = !opts?.forCall;
      photoPromptLines = buildPhotoPromptLines(canSendWithoutJudge, {
        asked: canSendWithoutJudge,
        coldest,
        hasFailedPhoto,
      });
      allowPhotoTag = canSendWithoutJudge && !coldest;
    }

    const catalog = getPublicCatalog();
    const allCharacters = listBundledCharacters();

    const buildTurnMessages = (params: {
      tokyoWeather: TokyoWeather | null;
      producerWeather: TokyoWeather | null;
      scheduleBlock: string | null;
      withToolHint: boolean;
    }): LlmMessage[] => {
      const builtPrompt = buildSystemPrompt({
        character,
        world: catalog.world,
        allCharacters,
        producer: profile,
        now: nowDate,
        tokyoWeather: params.tokyoWeather,
        producerWeather: params.producerWeather,
        producerTimeZone,
        memoriesBlock,
        scheduleBlock: params.scheduleBlock,
        affinityLines,
        occasion,
        lastContact,
        cycleLines: trueCycle.cycleLines,
        formatInstructions,
        photoPromptLines,
      });
      const extraDynamic: string[] = [];
      if (preRecalledStoryBlock) {
        extraDynamic.push(preRecalledStoryBlock);
      } else if (storyReferencesBlock) {
        extraDynamic.push(storyReferencesBlock);
      }
      if (params.withToolHint) {
        extraDynamic.push(LOOK_UP_BOTH_HINT);
      }
      if (recentMomentsBlock) {
        extraDynamic.push(recentMomentsBlock);
      }
      if (recentLettersBlock) {
        extraDynamic.push(recentLettersBlock);
      }
      return assembleMessages(
        builtPrompt.messages,
        narratedHistory,
        currentUserPromptText,
        extraDynamic,
      );
    };

    const eagerScheduleBlock = useTools
      ? extractUnderWayScheduleBlock(this.store, character.id, resolvedTimeZone, nowDate)
      : formatCharacterScheduleForPrompt(this.store, character.id, resolvedTimeZone, nowDate);

    const chatConfig: LlmEndpointConfig =
      opts?.forCall && opts.callReasoningEffort !== undefined
        ? {
            ...settings.chat,
            reasoningEffort:
              opts.callReasoningEffort === "max"
                ? "xhigh"
                : opts.callReasoningEffort,
          }
        : settings.chat;

    let parser = new ReplyStreamParser();
    let voicedBySegment = new Map<number, string>();
    let completedSegments = new Set<number>();
    let usage: LlmUsage | undefined;
    const pendingPhotoState: {
      current: { id: string; tag: string; attached: boolean } | null;
    } = { current: null };
    let emittedVisibleOutput = false;

    const cleanupUnattachedPhoto = async (): Promise<void> => {
      const current = pendingPhotoState.current;
      if (current && !current.attached && !this.store.isClosed) {
        pendingPhotoState.current = null;
        await dropPhoto(this.store, current.id).catch(() => {});
      }
    };

    const handleParsedEvent = async (
      parsed: ReplyParserEvent,
    ): Promise<EngineTurnEvent | null> => {
      if (parsed.type === "speech-delta") {
        voicedBySegment.set(
          parsed.segment,
          (voicedBySegment.get(parsed.segment) ?? "") + parsed.text,
        );
        return null;
      }
      if (parsed.type === "segment-complete") {
        if (opts?.onSegmentComplete && !completedSegments.has(parsed.segment)) {
          completedSegments.add(parsed.segment);
          const voicedJa = voicedBySegment.get(parsed.segment) ?? "";
          const segZh = parser.getSegments()[parsed.segment]?.zh ?? "";
          opts.onSegmentComplete(parsed.segment, voicedJa, segZh);
        }
        return null;
      }
      if (parsed.type === "photo-tagged") {
        if (
          allowPhotoTag &&
          imageAvailable &&
          !pendingPhotoState.current &&
          !this.store.isClosed
        ) {
          const created = await createPendingPhoto(this.store, {
            conversationId,
            characterId: character.id,
            tag: parsed.tag,
            now: this.now(),
          });
          pendingPhotoState.current = { id: created.id, tag: parsed.tag, attached: false };
          emittedVisibleOutput = true;
          return { type: "photo", id: created.id, status: "pending" };
        }
        return null;
      }
      if (parsed.type === "delta") {
        emittedVisibleOutput = true;
        return {
          type: "delta",
          segment: parsed.segment,
          lang: parsed.lang,
          text: parsed.text,
        };
      }
      return null;
    };

    const activeTools: readonly LlmToolDefinition[] =
      storyDb && hasCharacterStories && !preRecalledStoryBlock
        ? [...ON_DEMAND_TOOLS, RECALL_STORY_TOOL]
        : ON_DEMAND_TOOLS;

    const executeToolCall = async (call: LlmToolCall): Promise<string> => {
      if (call.name === LOOK_UP_WEATHER_TOOL.name) {
        const [tw, pw] = await Promise.all([
          fetchWeatherWithTimeout((sig) => fetchTokyoWeather(effectiveFetch, sig), opts?.signal),
          hasRealCoordinates(profile.city)
            ? fetchWeatherWithTimeout(
                (sig) =>
                  fetchLocationWeather(
                    profile.city!.latitude,
                    profile.city!.longitude,
                    effectiveFetch,
                    sig,
                  ),
                opts?.signal,
              )
            : Promise.resolve(null),
        ]);
        return formatLookedUpWeather(profile.city, tw, pw);
      }
      if (call.name === LOOK_UP_SCHEDULE_TOOL.name) {
        return (
          formatCharacterScheduleForPrompt(this.store, character.id, resolvedTimeZone, nowDate) ??
          SCHEDULE_NO_JOBS
        );
      }
      if (call.name === RECALL_STORY_TOOL.name) {
        if (!storyDb || !hasCharacterStories) {
          return "当前尚未导入原作剧情库。不要编造经过，可以坦率地说细节记不太清了。";
        }
        const rawQuery =
          typeof call.arguments?.query === "string" ? call.arguments.query.trim() : trimmed;
        return recallStoryForCharacter({
          db: storyDb,
          characterId: character.id,
          query: rawQuery || trimmed,
          asked: rawQuery || trimmed,
          embeddingConfig: enhancementKeys?.embedding,
          rerankConfig: enhancementKeys?.rerank,
          fetchImpl: effectiveFetch,
          signal: opts?.signal,
          statusTracker: effectiveStatusTracker,
        });
      }
      return `没有 ${call.name} 这个工具。`;
    };

    const streamPlainFallback = async function* (
      fallbackMessages: LlmMessage[],
    ): AsyncGenerator<EngineTurnEvent> {
      for await (const event of streamLlmChat(chatConfig, {
        messages: fallbackMessages,
        signal: opts?.signal,
        fetchImpl: effectiveFetch,
      })) {
        if (opts?.signal?.aborted) {
          return;
        }
        if (event.type === "text") {
          for (const parsed of parser.feed(event.text)) {
            const turnEvent = await handleParsedEvent(parsed);
            if (turnEvent) yield turnEvent;
          }
        } else if (event.type === "usage") {
          usage = mergeUsage(usage, event.usage);
        }
      }
      for (const parsed of parser.finish()) {
        const turnEvent = await handleParsedEvent(parsed);
        if (turnEvent) yield turnEvent;
      }
    };

    try {
      if (!useTools) {
        const messages = buildTurnMessages({
          tokyoWeather: eagerTokyoWeather,
          producerWeather: eagerProducerWeather,
          scheduleBlock: eagerScheduleBlock,
          withToolHint: false,
        });
        yield* streamPlainFallback(messages);
      } else {
        const loopMessages: LlmMessage[] = buildTurnMessages({
          tokyoWeather: null,
          producerWeather: null,
          scheduleBlock: eagerScheduleBlock,
          withToolHint: true,
        });

        let fellBackWithoutTools = false;
        for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
          if (opts?.signal?.aborted) {
            break;
          }
          const forbidCalls = round === MAX_TOOL_ROUNDS;
          let roundText = "";
          const roundToolCalls: LlmToolCall[] = [];

          try {
            for await (const event of streamLlmChat(chatConfig, {
              messages: loopMessages,
              tools: activeTools,
              ...(forbidCalls ? { toolChoice: "none" as const } : {}),
              signal: opts?.signal,
              fetchImpl: effectiveFetch,
            })) {
              if (opts?.signal?.aborted) {
                break;
              }
              if (event.type === "text") {
                roundText += event.text;
                for (const parsed of parser.feed(event.text)) {
                  const turnEvent = await handleParsedEvent(parsed);
                  if (turnEvent) yield turnEvent;
                }
              } else if (event.type === "tool_call") {
                roundToolCalls.push(event.call);
              } else if (event.type === "usage") {
                usage = mergeUsage(usage, event.usage);
              }
            }
          } catch (roundErr) {
            // Auto-fallback when a relay/provider rejects `tools` with HTTP 400/422 before output.
            if (round === 0 && !emittedVisibleOutput && isToolsUnsupportedError(roundErr)) {
              fellBackWithoutTools = true;
              parser = new ReplyStreamParser();
              voicedBySegment = new Map<number, string>();
              completedSegments = new Set<number>();
              const [tw, pw] = await Promise.all([
                fetchWeatherWithTimeout(
                  (sig) => fetchTokyoWeather(effectiveFetch, sig),
                  opts?.signal,
                ),
                hasRealCoordinates(profile.city)
                  ? fetchWeatherWithTimeout(
                      (sig) =>
                        fetchLocationWeather(
                          profile.city!.latitude,
                          profile.city!.longitude,
                          effectiveFetch,
                          sig,
                        ),
                      opts?.signal,
                    )
                  : Promise.resolve(null),
              ]);
              if (opts?.signal?.aborted) break;
              const fallbackSchedule = formatCharacterScheduleForPrompt(
                this.store,
                character.id,
                resolvedTimeZone,
                nowDate,
              );
              const fallbackMessages = buildTurnMessages({
                tokyoWeather: tw,
                producerWeather: pw,
                scheduleBlock: fallbackSchedule,
                withToolHint: false,
              });
              yield* streamPlainFallback(fallbackMessages);
              break;
            }
            throw roundErr;
          }

          if (opts?.signal?.aborted) {
            break;
          }

          if (roundToolCalls.length === 0 || forbidCalls) {
            for (const parsed of parser.finish()) {
              const turnEvent = await handleParsedEvent(parsed);
              if (turnEvent) yield turnEvent;
            }
            break;
          }

          // Close any open text segment emitted before tool calls (matching upstream `engine.py:939`).
          if (roundText.trim().length > 0) {
            for (const parsed of parser.finish()) {
              const turnEvent = await handleParsedEvent(parsed);
              if (turnEvent) yield turnEvent;
            }
          }

          const looks: Look[] = [];
          for (const call of roundToolCalls) {
            const look = TOOL_NAME_TO_LOOK[call.name];
            if (look && !looks.includes(look)) {
              looks.push(look);
            }
          }
          if (looks.length > 0) {
            yield { type: "looking-up", what: looks };
          }

          loopMessages.push({
            role: "assistant",
            content: roundText,
            toolCalls: roundToolCalls,
          });

          const isLastToolRound = round + 1 === MAX_TOOL_ROUNDS;
          for (const call of roundToolCalls) {
            if (opts?.signal?.aborted) break;
            let toolOutput = await executeToolCall(call);
            if (isLastToolRound) {
              toolOutput = `${toolOutput}\n\n${LOOKED_UP_NOTE}`;
            }
            loopMessages.push({
              role: "tool",
              toolCallId: call.id,
              name: call.name,
              content: toolOutput,
            });
          }
        }

        void fellBackWithoutTools;
      }
    } catch (err) {
      await cleanupUnattachedPhoto();
      if (isAbortError(err, opts?.signal)) {
        return;
      }
      effectiveStatusTracker?.record("chat_llm", false, this.now());
      if (err instanceof LlmClientError) {
        yield { type: "error", message: err.message, code: err.code };
        return;
      }
      yield { type: "error", message: "角色暂时无法回复，请稍后再试。" };
      return;
    }

    if (opts?.signal?.aborted) {
      await cleanupUnattachedPhoto();
      return;
    }

    const segments = parser.getSegments().filter((s) => s.ja.length > 0 || s.zh.length > 0);
    if (segments.length === 0) {
      await cleanupUnattachedPhoto();
      effectiveStatusTracker?.record("chat_llm", false, this.now());
      yield { type: "error", message: "角色暂时无法回复，请稍后再试。" };
      return;
    }

    effectiveStatusTracker?.record("chat_llm", true, this.now());

    const ja = segments
      .map((s) => s.ja)
      .filter(Boolean)
      .join("\n");
    const zh = segments
      .map((s) => s.zh)
      .filter(Boolean)
      .join("\n");
    const rawContent = parser.getRawContent() || formatReply(parser.getRawSegments());

    if (opts?.signal?.aborted || this.store.isClosed) {
      await cleanupUnattachedPhoto();
      return;
    }

    // A3: Persist once-per-period `unwell` conversation event right before the user's message.
    let doneUnwell: ConversationEvent | null = null;
    if (
      trueCycle.daysKind === "period" &&
      trueCycle.firstDay &&
      !this.store.hasUnwellEventForFirstDay(conversationId, trueCycle.firstDay)
    ) {
      try {
        const unwellAtMs = Math.max(0, Date.parse(saidAt) - 1);
        doneUnwell = await this.store.appendConversationEvent(
          conversationId,
          "unwell",
          {
            first_day: trueCycle.firstDay,
            days_ago: trueCycle.daysAgo ?? 0,
          },
          new Date(unwellAtMs).toISOString(),
        );
      } catch {
        doneUnwell = null;
      }
    }

    const replyDate = this.now();
    const replyAt = replyDate.toISOString();
    const { replyMessage: message } = await this.store.appendTurnMessages(conversationId, {
      userText: trimmed,
      userCreatedAt: saidAt,
      reply: {
        ja,
        zh,
        segments,
        rawContent,
        createdAt: replyAt,
      },
    });

    let doneMessage = message;

    // A4: Attach pending photo to persisted reply and launch non-blocking background generation.
    let photoTask: Promise<void> | null = null;
    const attachedPhoto = pendingPhotoState.current;
    if (attachedPhoto && imageConfig && !this.store.isClosed) {
      try {
        await attachPhotoToMessage(this.store, attachedPhoto.id, message.id, replyDate);
        attachedPhoto.attached = true;
        doneMessage = {
          ...doneMessage,
          photo: { id: attachedPhoto.id, status: "pending", reason: null },
        };
        photoTask = this.schedulePhotoGeneration({
          photoId: attachedPhoto.id,
          config: imageConfig,
          character,
          tag: attachedPhoto.tag,
          fetchImpl: effectiveFetch,
          statusTracker: effectiveStatusTracker,
          onPhotoResult: opts?.onPhotoResult,
        });
      } catch {
        await cleanupUnattachedPhoto();
      }
    }

    if (opts?.signal?.aborted || this.store.isClosed) {
      return;
    }

    try {
      await this.store.recordTurnMetrics({
        day: formatLocalDay(nowDate, producerTimeZone),
        characterId: conversation.character_id,
        conversationId,
        providerId: settings.chat.providerId,
        model: settings.chat.model,
        purpose: "chat",
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        cachedInputTokens: usage?.cachedInputTokens,
      });
    } catch {
      // Usage metric recording must never disrupt a completed turn.
    }

    let doneAffinity: AffinityStatus | null = null;
    let doneEnded: ConversationEvent | null = null;
    let doneHungUp: ConversationEvent | null = null;
    let doneHungUpReason: "she_hung_up" | "cooldown" | null = null;

    if (affinityJudgement && !this.store.isClosed) {
      try {
        const judged = await applyJudgedAffinityTurn(this.store, {
          characterId: conversation.character_id,
          conversationId,
          judgement: affinityJudgement,
          herDays,
          now: replyDate,
          callHurtWindow: effectiveCallHurtWindow,
        });
        doneAffinity = judged.status;
        if (judged.change !== null || judged.ends) {
          const endedAtMs = Math.max(replyDate.getTime(), Date.parse(message.created_at) + 1);
          const endedAtIso = new Date(endedAtMs).toISOString();
          const persistedEvent = await this.store.enqueueWrite(() =>
            this.store.getDatabase().transaction(() => {
              const db = this.store.getDatabase();
              if (judged.change !== null) {
                db.run(`UPDATE messages SET affinity_json = ? WHERE id = ?`, [
                  JSON.stringify(judged.change),
                  message.id,
                ]);
              }
              if (judged.ends) {
                if (opts?.forCall) {
                  // A5: In a call, record `hung_up` without setting `conversations.ended = 1`.
                  db.run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, [
                    endedAtIso,
                    conversationId,
                  ]);
                  const evRes = db.run(
                    `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
                     VALUES (?, 'hung_up', '{}', ?)`,
                    [conversationId, endedAtIso],
                  );
                  return {
                    type: "event" as const,
                    id: evRes.lastInsertRowid,
                    kind: "hung_up" as const,
                    created_at: endedAtIso,
                    affinity: null,
                  } satisfies ConversationEvent;
                }
                db.run(`UPDATE conversations SET ended = 1, updated_at = ? WHERE id = ?`, [
                  endedAtIso,
                  conversationId,
                ]);
                const evRes = db.run(
                  `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
                   VALUES (?, 'ended', '{}', ?)`,
                  [conversationId, endedAtIso],
                );
                return {
                  type: "event" as const,
                  id: evRes.lastInsertRowid,
                  kind: "ended" as const,
                  created_at: endedAtIso,
                  affinity: null,
                } satisfies ConversationEvent;
              }
              return null;
            }),
          );
          if (judged.change !== null) {
            doneMessage = { ...doneMessage, affinity: judged.change };
          }
          if (persistedEvent) {
            if (opts?.forCall) {
              doneHungUp = persistedEvent;
              doneHungUpReason =
                judged.cooledDown || judged.endsFor === "cooldown"
                  ? "cooldown"
                  : "she_hung_up";
            } else {
              doneEnded = persistedEvent;
            }
          }
        }
      } catch {
        // Judged affinity persistence must never break delivery of a completed reply.
      }
    }

    // Kick off non-blocking background tasks BEFORE yielding `done` so even callers that break
    // out of the SSE loop immediately upon receiving `done` never drop title or memory tasks.
    let extractionTask: Promise<void> | null = null;
    if (!opts?.signal?.aborted && !this.store.isClosed) {
      const userCount = this.store.countUserMessages(conversationId);
      if (userCount >= TITLED_AT && conversation.title === null) {
        const titleConfig = hasUsableEndpoint(settings.background)
          ? settings.background
          : settings.chat;
        const titleHistory: Array<{ role: "user" | "assistant"; content: string }> = [
          ...plainHistory,
          { role: "user", content: trimmed },
          { role: "assistant", content: rawContent },
        ];
        this.scheduleTitleGeneration(
          conversationId,
          character.name,
          titleConfig,
          titleHistory,
          effectiveFetch,
          effectiveStatusTracker,
        );
      }

      const shouldExtractMemories =
        opts?.extractMemories ??
        (opts?.awaitBackground === true ? true : this.enableMemoryExtraction);
      if (shouldExtractMemories) {
        extractionTask = this.scheduleMemoryExtraction({
          characterId: character.id,
          characterName: character.name,
          conversationId,
          history: toMemoryHistory(judgeAndMemoryHistory),
          userText: trimmed,
          replyText: zh || ja,
          chatLlm: settings.chat,
          memoryLlm: hasUsableEndpoint(settings.background) ? settings.background : null,
          embeddingConfig: enhancementKeys?.embedding ?? null,
          clearingsVersion,
          timeZone: resolvedTimeZone,
          now: replyDate,
          fetchImpl: effectiveFetch,
          statusTracker: effectiveStatusTracker,
        });
      }
    }

    yield {
      type: "done",
      message: doneMessage,
      affinity: doneAffinity,
      judgeConfigured: hasJudge,
      ...(doneEnded ? { ended: doneEnded } : {}),
      ...(doneUnwell ? { unwell: doneUnwell } : {}),
      ...(doneHungUp ? { hungUp: doneHungUp, hungUpReason: doneHungUpReason } : {}),
    };

    if (opts?.awaitBackground) {
      const pending: Promise<void>[] = [];
      if (extractionTask) pending.push(extractionTask);
      if (photoTask) pending.push(photoTask);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }
    }
  }

  private schedulePhotoGeneration(params: {
    photoId: string;
    config: LocalImage;
    character: {
      id: string;
      name: string;
      photo_tag: string | null;
      photo_appearance: string | null;
    };
    tag: string;
    fetchImpl?: typeof fetch;
    statusTracker?: ServiceStatusTracker;
    onPhotoResult?: (photo: Photo) => void;
  }): Promise<void> {
    const controller = new AbortController();
    const unregister = this.registerAbort?.(controller);

    const run = async (): Promise<void> => {
      try {
        if (controller.signal.aborted || this.store.isClosed) return;
        const result = await runPhotoGenerationTask({
          store: this.store,
          photoId: params.photoId,
          config: params.config,
          character: params.character,
          tag: params.tag,
          ownKey: true,
          fetchImpl: params.fetchImpl,
          signal: controller.signal,
          statusTracker: params.statusTracker,
          now: this.now,
        });
        params.onPhotoResult?.(result);
      } catch {
        // Photo generation is strictly best-effort and never crashes the turn.
      } finally {
        unregister?.();
      }
    };

    const task = run();
    this.pendingPhotoTasks.add(task);
    void task.finally(() => {
      this.pendingPhotoTasks.delete(task);
    });
    return task;
  }

  private scheduleMemoryExtraction(params: {
    characterId: string;
    characterName: string;
    conversationId: string;
    history: MemoryHistoryMessage[];
    userText: string;
    replyText: string;
    chatLlm: LlmEndpointConfig;
    memoryLlm: LlmEndpointConfig | null;
    embeddingConfig: LocalEnhancementKeys["embedding"] | null;
    clearingsVersion: number;
    timeZone: string;
    now: Date;
    fetchImpl?: typeof fetch;
    statusTracker?: ServiceStatusTracker;
  }): Promise<void> {
    const controller = new AbortController();
    const unregister = this.registerAbort?.(controller);

    const run = async (): Promise<void> => {
      try {
        if (controller.signal.aborted || this.store.isClosed) return;
        await extractMemoriesAfterTurn({
          store: this.store,
          characterId: params.characterId,
          characterName: params.characterName,
          conversationId: params.conversationId,
          history: params.history,
          userText: params.userText,
          replyText: params.replyText,
          chatLlm: params.chatLlm,
          memoryLlm: params.memoryLlm,
          embeddingConfig: params.embeddingConfig,
          clearingsVersion: params.clearingsVersion,
          timeZone: params.timeZone,
          now: params.now,
          fetchImpl: params.fetchImpl,
          signal: controller.signal,
          statusTracker: params.statusTracker,
        });
      } catch {
        // Memory extraction is strictly best-effort and fails silently.
      } finally {
        unregister?.();
      }
    };

    const task = run();
    this.pendingMemoryExtractions.add(task);
    void task.finally(() => {
      this.pendingMemoryExtractions.delete(task);
    });
    return task;
  }

  private scheduleTitleGeneration(
    conversationId: string,
    characterName: string,
    config: LlmEndpointConfig,
    history: Array<{ role: "user" | "assistant"; content: string }>,
    fetchImpl?: typeof fetch,
    statusTracker?: ServiceStatusTracker,
  ): void {
    if (this.pendingTitles.has(conversationId)) return;

    const controller = new AbortController();
    const unregister = this.registerAbort?.(controller);

    const task = (async () => {
      try {
        if (controller.signal.aborted || this.store.isClosed) return;
        const latest = this.store.getConversation(conversationId);
        if (!latest || latest.title !== null) return;
        const title = await generateConversationTitle(
          config,
          characterName,
          history,
          fetchImpl ?? this.fetchImpl,
          controller.signal,
          statusTracker,
        );
        if (!title || controller.signal.aborted || this.store.isClosed) return;
        await this.store.updateConversationTitle(conversationId, title);
      } catch {
        // Title generation is strictly best-effort and fails silently.
      } finally {
        unregister?.();
        this.pendingTitles.delete(conversationId);
      }
    })();

    this.pendingTitles.set(conversationId, task);
  }
}
