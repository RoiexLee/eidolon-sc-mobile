// Local conversation turn orchestrator for standalone (serverless) mode.
//
// Coordinates prompt assembly, silent best-effort Tokyo/producer weather lookup, direct LLM
// streaming, structured `<ja>/<zh>` parsing, SQLite persistence, usage metrics, and background
// conversation titling on the 3rd user turn.

import type { TurnEvent } from "@/lib/api";
import type { ReasoningEffort as FrontendReasoningEffort } from "@/lib/reasoningEffort";
import {
  formatReply,
  ReplyStreamParser,
  type ReplyParserEvent,
} from "@mobile/engine/conversation/replyFormat";
import { generateConversationTitle, TITLED_AT } from "@mobile/engine/conversation/titles";
import type { LocalStore } from "@mobile/engine/db/store";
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
import {
  fetchLocationWeather,
  fetchTokyoWeather,
  hasRealCoordinates,
  type TokyoWeather,
} from "@mobile/engine/prompt/weather";

export const MAX_INPUT_LENGTH = 2000;
const WEATHER_TIMEOUT_MS = 2500;
const HISTORY_MESSAGE_LIMIT = 40;

export interface LocalConversationEngineOptions {
  store: LocalStore;
  getSettings: () => LocalLlmSettings | null;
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
  // per-turn dynamic system message (time/weather) + current user utterance.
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
  private readonly registerAbort?: (controller: AbortController) => () => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => Date;
  private readonly pendingTitles = new Map<string, Promise<void>>();

  constructor(opts: LocalConversationEngineOptions) {
    this.store = opts.store;
    this.getSettings = opts.getSettings;
    this.registerAbort = opts.registerAbort;
    this.fetchImpl = opts.fetchImpl;
    this.now = opts.now ?? (() => new Date());
  }

  /** Waits for any in-flight background title tasks to settle (useful in tests / shutdown). */
  async waitForPendingTitles(): Promise<void> {
    if (this.pendingTitles.size === 0) return;
    await Promise.allSettled(Array.from(this.pendingTitles.values()));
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

    const profile = this.store.getProfile();
    // Read prior history BEFORE persisting this turn's user message so it is never duplicated.
    const priorHistory = this.store.listRawHistory(conversationId, HISTORY_MESSAGE_LIMIT);
    const nowDate = this.now();
    const saidAt = nowDate.toISOString();

    // Start non-blocking weather lookups immediately while recording the user utterance.
    const tokyoWeatherPromise = fetchWeatherWithTimeout(
      (sig) => fetchTokyoWeather(this.fetchImpl, sig),
      opts?.signal,
    );
    const producerWeatherPromise = hasRealCoordinates(profile.city)
      ? fetchWeatherWithTimeout(
          (sig) =>
            fetchLocationWeather(
              profile.city!.latitude,
              profile.city!.longitude,
              this.fetchImpl,
              sig,
            ),
          opts?.signal,
        )
      : Promise.resolve(null);

    // Emit the accepted user utterance immediately without persisting yet; matching upstream
    // `backend/src/eidolon/engine.py`, both user + character sides are recorded atomically only
    // after the turn succeeds so failures or aborts never leave orphan user messages in SQLite.
    yield { type: "user", text: trimmed };

    if (opts?.signal?.aborted) {
      return;
    }

    const [tokyoWeather, producerWeather] = await Promise.all([
      tokyoWeatherPromise,
      producerWeatherPromise,
    ]);

    if (opts?.signal?.aborted) {
      return;
    }

    const catalog = getPublicCatalog();
    const allCharacters = listBundledCharacters();
    const producerTimeZone = profile.timezone ?? opts?.timeZone ?? undefined;

    const builtPrompt = buildSystemPrompt({
      character,
      world: catalog.world,
      allCharacters,
      producer: profile,
      now: nowDate,
      tokyoWeather,
      producerWeather,
      producerTimeZone,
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
        fetchImpl: this.fetchImpl,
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
      yield { type: "error", message: "角色暂时无法回复，请稍后再试。" };
      return;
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

    if (opts?.signal?.aborted || this.store.isClosed) {
      return;
    }

    const replyAt = this.now().toISOString();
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

    yield {
      type: "done",
      message,
      affinity: null,
    };

    if (opts?.signal?.aborted || this.store.isClosed) {
      return;
    }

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
      this.scheduleTitleGeneration(conversationId, character.name, titleConfig, titleHistory);
    }
  }

  private scheduleTitleGeneration(
    conversationId: string,
    characterName: string,
    config: LlmEndpointConfig,
    history: Array<{ role: "user" | "assistant"; content: string }>,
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
          this.fetchImpl,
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
