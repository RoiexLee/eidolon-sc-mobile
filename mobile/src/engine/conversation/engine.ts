// Local conversation turn orchestrator for standalone (serverless) mode.
//
// Coordinates optional Judge assessment, strict upstream hybrid memory retrieval, weekly schedule
// & affinity prompt injection, silent best-effort Tokyo/producer weather lookup, direct LLM
// streaming, structured `<ja>/<zh>` parsing, SQLite persistence, usage metrics, service health
// tracking, background memory extraction, and background conversation titling on the 3rd user turn.

import type { AffinityStatus } from "@/lib/affinity";
import type { ConversationEvent, TurnEvent } from "@/lib/api";
import type { ReasoningEffort as FrontendReasoningEffort } from "@/lib/reasoningEffort";
import { stripDeliveryCues } from "@mobile/engine/conversation/deliveryCues";
import {
  formatReply,
  ReplyStreamParser,
  type ReplyParserEvent,
} from "@mobile/engine/conversation/replyFormat";
import { generateConversationTitle, TITLED_AT } from "@mobile/engine/conversation/titles";
import type { LocalStore } from "@mobile/engine/db/store";
import {
  applyJudgedAffinityTurn,
  buildAffinityPromptLines,
  buildTurnJudgeQuestions,
  interpretAffinityJudgement,
  interpretRetrievalDecision,
  previewJudgedAffinityTurn,
  type AffinityJudgement,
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
  formatMemoriesForPrompt,
  retrieveMemoriesForTurn,
} from "@mobile/engine/enhancement/retrieval";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { getAffinityStatus } from "@mobile/engine/gameplay/affinity";
import { getCharacterHerDays } from "@mobile/engine/gameplay/cycles";
import { streamLlmChat } from "@mobile/engine/llm/client";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmMessage,
  type LlmUsage,
  type LocalLlmSettings,
  type ReasoningEffort,
} from "@mobile/engine/llm/types";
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
  type TokyoWeather,
} from "@mobile/engine/prompt/weather";
import { formatCharacterScheduleForPrompt } from "@mobile/engine/schedule/schedule";
import type { ServiceStatusTracker } from "@mobile/engine/serviceStatus";

export const MAX_INPUT_LENGTH = 2000;
const WEATHER_TIMEOUT_MS = 2500;
const HISTORY_MESSAGE_LIMIT = 40;

export interface LocalConversationEngineOptions {
  store: LocalStore;
  getSettings: () => LocalLlmSettings | null;
  getEnhancementKeys?: () => LocalEnhancementKeys | null;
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
  /** Called once per completed reply segment with its voiced Japanese text (delivery cues intact). */
  onSegmentComplete?: (segment: number, voicedJa: string) => void;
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
  /** When true, awaits background memory extraction after yielding `done` (useful in tests). */
  awaitBackground?: boolean;
  /** Optional per-turn override controlling background memory extraction. */
  extractMemories?: boolean;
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
  priorHistory: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
  currentUserText: string,
): LlmMessage[] {
  const historyMsgs: LlmMessage[] = priorHistory.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  // Follow ADR-0020 prompt caching layout: stable system prefix + conversation history +
  // per-turn dynamic system message (time/weather/schedule/affinity/memories) + current user utterance.
  if (
    systemMessages.length >= 2 &&
    systemMessages[systemMessages.length - 1].role === "system"
  ) {
    const prefix = systemMessages.slice(0, -1);
    const dynamic = systemMessages[systemMessages.length - 1];
    return [...prefix, ...historyMsgs, dynamic, { role: "user", content: currentUserText }];
  }

  return [...systemMessages, ...historyMsgs, { role: "user", content: currentUserText }];
}

export class LocalConversationEngine {
  private readonly store: LocalStore;
  private readonly getSettings: () => LocalLlmSettings | null;
  private readonly getEnhancementKeys?: () => LocalEnhancementKeys | null;
  private readonly statusTracker?: ServiceStatusTracker;
  private readonly enableMemoryExtraction: boolean;
  private readonly registerAbort?: (controller: AbortController) => () => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => Date;
  private readonly pendingTitles = new Map<string, Promise<void>>();
  private readonly pendingMemoryExtractions = new Set<Promise<void>>();

  constructor(opts: LocalConversationEngineOptions) {
    this.store = opts.store;
    this.getSettings = opts.getSettings;
    this.getEnhancementKeys = opts.getEnhancementKeys;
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

  /** Waits for all in-flight background tasks (title generation + memory extraction) to settle. */
  async waitForPendingBackground(): Promise<void> {
    const tasks: Promise<void>[] = [
      ...Array.from(this.pendingTitles.values()),
      ...Array.from(this.pendingMemoryExtractions.values()),
    ];
    if (tasks.length === 0) return;
    await Promise.allSettled(tasks);
  }

  async *runTurn(
    conversationId: string,
    text: string,
    opts?: RunTurnOptions,
  ): AsyncGenerator<TurnEvent> {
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
    // Read prior history BEFORE persisting this turn's user message so it is never duplicated.
    const priorHistory = this.store.listRawHistory(conversationId, HISTORY_MESSAGE_LIMIT);
    const clearingsVersion = getMemoryClearingsVersion(this.store);
    const nowDate = this.now();
    const saidAt = nowDate.toISOString();
    const producerTimeZone = profile.timezone ?? opts?.timeZone ?? undefined;
    const resolvedTimeZone = effectiveTimeZone(profile, producerTimeZone);

    // Start non-blocking weather lookups immediately while recording the user utterance.
    const tokyoWeatherPromise = fetchWeatherWithTimeout(
      (sig) => fetchTokyoWeather(effectiveFetch, sig),
      opts?.signal,
    );
    const producerWeatherPromise = hasRealCoordinates(profile.city)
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
      : Promise.resolve(null);

    // Compute her cycle state and check whether strict upstream retrieval (Embedding + Rerank) is ready.
    const herDays = getCharacterHerDays(this.store, character.id, producerTimeZone, nowDate);
    const hasUsableEmbeddingAndRerank =
      hasUsableEmbeddingConfig(enhancementKeys?.embedding) &&
      hasUsableRerankConfig(enhancementKeys?.rerank, enhancementKeys?.embedding?.apiKey);

    // Kick off optional Judge assessment concurrently with weather lookups; never blocks chat on failure.
    const judgeConfig = enhancementKeys?.judge;
    const judgePromise: Promise<{
      affinityJudgement: AffinityJudgement | null;
      retrievalDecision: RetrievalNeed | null;
    }> = judgeConfig?.apiKey?.trim()
      ? (async () => {
          try {
            const turnState = buildTurnState(
              character.name,
              toJudgeHistory(priorHistory),
              trimmed,
            );
            const questions = buildTurnJudgeQuestions({
              includeAffinity: true,
              herDays,
              includeRetrieval: hasUsableEmbeddingAndRerank,
            });
            const answers = await askJudge(judgeConfig, turnState, questions, {
              fetchImpl: effectiveFetch,
              statusTracker: effectiveStatusTracker,
              signal: opts?.signal,
            });
            const thresholds = getJudgeThresholds(judgeConfig);
            let affinityJudgement: AffinityJudgement | null = null;
            let retrievalDecision: RetrievalNeed | null = null;
            try {
              affinityJudgement = interpretAffinityJudgement(answers, thresholds, herDays);
            } catch {
              affinityJudgement = null;
            }
            if (hasUsableEmbeddingAndRerank) {
              try {
                retrievalDecision = interpretRetrievalDecision(answers, thresholds);
              } catch {
                retrievalDecision = null;
              }
            }
            return { affinityJudgement, retrievalDecision };
          } catch {
            return { affinityJudgement: null, retrievalDecision: null };
          }
        })()
      : Promise.resolve({ affinityJudgement: null, retrievalDecision: null });

    // Emit the accepted user utterance immediately without persisting yet; matching upstream
    // `backend/src/eidolon/engine.py`, both user + character sides are recorded atomically only
    // after the turn succeeds so failures or aborts never leave orphan user messages in SQLite.
    yield { type: "user", text: trimmed };

    if (opts?.signal?.aborted) {
      return;
    }

    const [tokyoWeather, producerWeather, judgeOutcome] = await Promise.all([
      tokyoWeatherPromise,
      producerWeatherPromise,
      judgePromise,
    ]);

    if (opts?.signal?.aborted) {
      return;
    }

    const { affinityJudgement, retrievalDecision } = judgeOutcome;

    // Strict upstream memory retrieval: returns [] with zero requests unless BOTH Embedding & Rerank
    // are configured, and strictly fails closed ([]) if Rerank fails or Judge returned "nothing".
    const retrievedMemories = await retrieveMemoriesForTurn({
      store: this.store,
      userText: trimmed,
      prevCharReply: findPrevCharReply(priorHistory),
      judgeDecision: retrievalDecision,
      embeddingConfig: enhancementKeys?.embedding,
      rerankConfig: enhancementKeys?.rerank,
      fetchImpl: effectiveFetch,
      signal: opts?.signal,
      statusTracker: effectiveStatusTracker,
    });

    if (opts?.signal?.aborted) {
      return;
    }

    const memoriesBlock =
      retrievedMemories.length > 0
        ? formatMemoriesForPrompt(retrievedMemories, character.id, {
            timeZone: resolvedTimeZone,
          })
        : null;

    // Build affinity prompt lines (tier + judged turn feelings + warning/parting cues).
    let affinityLines: string[] | null = null;
    const currentAffinity = getAffinityStatus(this.store, character.id, nowDate);
    if (affinityJudgement) {
      const preview = previewJudgedAffinityTurn(this.store, {
        characterId: character.id,
        conversationId,
        judgement: affinityJudgement,
        herDays,
        now: nowDate,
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

    // Format character's saved weekly schedule when present.
    const scheduleBlock = formatCharacterScheduleForPrompt(
      this.store,
      character.id,
      resolvedTimeZone,
      nowDate,
    );

    const catalog = getPublicCatalog();
    const allCharacters = listBundledCharacters();

    const builtPrompt = buildSystemPrompt({
      character,
      world: catalog.world,
      allCharacters,
      producer: profile,
      now: nowDate,
      tokyoWeather,
      producerWeather,
      producerTimeZone,
      memoriesBlock,
      scheduleBlock,
      affinityLines,
    });

    const messages = assembleMessages(builtPrompt.messages, priorHistory, trimmed);
    const parser = new ReplyStreamParser();
    const voicedBySegment = new Map<number, string>();
    const completedSegments = new Set<number>();
    let usage: LlmUsage | undefined;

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

    const handleParsedEvent = (parsed: ReplyParserEvent): TurnEvent | null => {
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
          opts.onSegmentComplete(parsed.segment, voicedJa);
        }
        return null;
      }
      if (parsed.type === "delta") {
        return {
          type: "delta",
          segment: parsed.segment,
          lang: parsed.lang,
          text: parsed.text,
        };
      }
      return null;
    };

    try {
      for await (const event of streamLlmChat(chatConfig, {
        messages,
        signal: opts?.signal,
        fetchImpl: effectiveFetch,
      })) {
        if (opts?.signal?.aborted) {
          return;
        }
        if (event.type === "text") {
          for (const parsed of parser.feed(event.text)) {
            const turnEvent = handleParsedEvent(parsed);
            if (turnEvent) yield turnEvent;
          }
        } else if (event.type === "usage") {
          usage = event.usage;
        }
      }

      for (const parsed of parser.finish()) {
        const turnEvent = handleParsedEvent(parsed);
        if (turnEvent) yield turnEvent;
      }
    } catch (err) {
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
      return;
    }

    const segments = parser.getSegments().filter((s) => s.ja.length > 0 || s.zh.length > 0);
    if (segments.length === 0) {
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
      return;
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

    let doneMessage = message;
    let doneAffinity: AffinityStatus | null = null;
    let doneEnded: ConversationEvent | null = null;

    if (affinityJudgement && !this.store.isClosed) {
      try {
        const judged = await applyJudgedAffinityTurn(this.store, {
          characterId: conversation.character_id,
          conversationId,
          judgement: affinityJudgement,
          herDays,
          now: replyDate,
        });
        doneAffinity = judged.status;
        if (judged.change !== null || judged.ends) {
          const endedAtMs = Math.max(replyDate.getTime(), Date.parse(message.created_at) + 1);
          const endedAtIso = new Date(endedAtMs).toISOString();
          const persistedEnded = await this.store.enqueueWrite(() =>
            this.store.getDatabase().transaction(() => {
              const db = this.store.getDatabase();
              if (judged.change !== null) {
                db.run(`UPDATE messages SET affinity_json = ? WHERE id = ?`, [
                  JSON.stringify(judged.change),
                  message.id,
                ]);
              }
              if (judged.ends) {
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
            doneMessage = { ...message, affinity: judged.change };
          }
          doneEnded = persistedEnded;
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
          ...priorHistory,
          { role: "user", content: trimmed },
          { role: "assistant", content: rawContent },
        ];
        this.scheduleTitleGeneration(
          conversationId,
          character.name,
          titleConfig,
          titleHistory,
          effectiveFetch,
        );
      }

      const shouldExtractMemories =
        opts?.extractMemories ?? (opts?.awaitBackground === true ? true : this.enableMemoryExtraction);
      if (shouldExtractMemories) {
        extractionTask = this.scheduleMemoryExtraction({
          characterId: character.id,
          characterName: character.name,
          conversationId,
          history: toMemoryHistory(priorHistory),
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
      ...(doneEnded ? { ended: doneEnded } : {}),
    };

    if (opts?.awaitBackground && extractionTask) {
      await extractionTask;
    }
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
