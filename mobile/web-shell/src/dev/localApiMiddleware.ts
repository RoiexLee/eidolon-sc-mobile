// Vite dev-only Node middleware bridging `/api/*` straight into the real local engine
// (`NodeSqliteAdapter` + `LocalStore` + `LocalConversationEngine` + `LocalRouter`)
// and serving `/bundled/*` directly from `mobile/assets/bundled/`.

import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import {
  BAILIAN_REGIONS,
  DEFAULT_FISH_AUDIO_MODEL,
  FISH_AUDIO_MODELS,
  IMAGE_FORMATS,
  LLM_PROTOCOLS,
  STT_PROVIDERS,
  type FishAudioModel,
  type LocalOwnKeys,
} from "@/lib/localOwnKeys";
import { REASONING_EFFORTS } from "@/lib/reasoningEffort";
import {
  LocalConversationEngine,
  MAX_INPUT_LENGTH,
} from "@mobile/engine/conversation/engine";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  createCallHurtWindow,
  type CallHurtWindow,
} from "@mobile/engine/enhancement/affinityJudge";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { recordAchievementProgressInTx } from "@mobile/engine/gameplay/achievements";
import { applyTurnAffinityInTx, getAffinityStatus } from "@mobile/engine/gameplay/affinity";
import { findProviderPresetByBaseUrl } from "@mobile/engine/llm/presets";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmProtocol,
  type LocalLlmSettings,
  type ReasoningEffort,
} from "@mobile/engine/llm/types";
import { createNodeLocalPackStore } from "@mobile/engine/localPacks/nodePackStore";
import { failStaleGeneratingPhotos } from "@mobile/engine/photos/photos";
import { getBundledCharacter, getPublicCatalog } from "@mobile/engine/prompt/catalog";
import { LocalRouter } from "@mobile/engine/router/localRouter";
import { isLocalSseResponse, LOCAL_SSE_STREAM } from "@mobile/engine/router/sseSymbol";
import { createServiceStatusTracker, type ServiceStatusTracker } from "@mobile/engine/serviceStatus";
import {
  judgeCallSegmentEmotion,
  type SaidSegment,
} from "@mobile/engine/voice/callEmotion";
import { synthesizeFishTts } from "@mobile/engine/voice/fishTts";

import {
  createLocalFishWsProxy,
  type LocalFishWsProxy,
} from "./localFishWsProxy";
import {
  createLocalSttWsProxy,
  NodeWebSocketAdapter,
  type LocalSttWsProxy,
} from "./localSttWsProxy";

const DEV_ENHANCEMENT_KEYS_PREF = "dev_enhancement_keys";
const DEV_OWN_KEYS_PREF = "dev_own_keys";
const DEV_ASSET_SOURCE_URL_PREF = "dev_asset_source_url";

interface DevRuntime {
  router: LocalRouter;
  engine: LocalConversationEngine;
  store: LocalStore;
  statusTracker: ServiceStatusTracker;
  sttProxy: LocalSttWsProxy;
  ttsProxy: LocalFishWsProxy;
  getSettings: () => LocalLlmSettings | null;
  getOwnKeys: () => LocalOwnKeys;
  getEnhancementKeys: () => LocalEnhancementKeys;
  updateOwnKeysFromBody: (bodyText: string | undefined) => Promise<void>;
  replaceOwnKeys: (incoming: Record<string, unknown>) => Promise<void>;
  close: () => Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, known: readonly T[]): value is T {
  return typeof value === "string" && (known as readonly string[]).includes(value);
}

function normalizeProtocol(raw: unknown): LlmProtocol {
  if (raw === "anthropic") return "anthropic";
  if (raw === "responses") return "responses";
  return "openai";
}

function toEndpointConfig(raw: unknown): LlmEndpointConfig | null {
  if (!isRecord(raw)) return null;
  const apiKey = typeof raw.api_key === "string" ? raw.api_key.trim() : "";
  const baseUrl = typeof raw.base_url === "string" ? raw.base_url.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!apiKey || !baseUrl || !model) return null;
  const protocol = normalizeProtocol(raw.protocol);
  const effort = isOneOf(raw.reasoning_effort, REASONING_EFFORTS)
    ? (raw.reasoning_effort as ReasoningEffort)
    : null;
  const preset = findProviderPresetByBaseUrl(baseUrl);
  return {
    providerId: preset?.id ?? "custom",
    protocol,
    baseUrl,
    apiKey,
    model,
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(isRecord(raw.extra_body) ? { extraBody: raw.extra_body } : {}),
  };
}

function readEnvDefaultSettings(): LocalLlmSettings | null {
  const apiKey = (process.env.EIDOLON_LLM_API_KEY || process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return null;
  const baseUrl = (process.env.EIDOLON_LLM_BASE_URL || "https://api.openai.com/v1").trim();
  const model = (process.env.EIDOLON_LLM_MODEL || "gpt-4.1-mini").trim();
  const protocol = normalizeProtocol(process.env.EIDOLON_LLM_PROTOCOL);
  return {
    chat: {
      providerId: "env",
      protocol,
      baseUrl,
      apiKey,
      model,
    },
  };
}

function mergeOwnKeys(prev: LocalOwnKeys, incoming: Record<string, unknown>): LocalOwnKeys {
  const next: LocalOwnKeys = { ...prev };

  if (isRecord(incoming.llm)) {
    const raw = incoming.llm;
    if (
      typeof raw.api_key === "string" &&
      raw.api_key.trim() &&
      typeof raw.base_url === "string" &&
      raw.base_url.trim() &&
      typeof raw.model === "string" &&
      raw.model.trim() &&
      isOneOf(raw.protocol, LLM_PROTOCOLS)
    ) {
      next.llm = {
        api_key: raw.api_key.trim(),
        base_url: raw.base_url.trim(),
        model: raw.model.trim(),
        protocol: raw.protocol,
        ...(isOneOf(raw.reasoning_effort, REASONING_EFFORTS)
          ? { reasoning_effort: raw.reasoning_effort }
          : {}),
        ...(isOneOf(raw.call_reasoning_effort, REASONING_EFFORTS)
          ? { call_reasoning_effort: raw.call_reasoning_effort }
          : {}),
        ...(isRecord(raw.extra_body) ? { extra_body: raw.extra_body } : {}),
      };
    }
  }

  if (isRecord(incoming.memory_llm)) {
    const raw = incoming.memory_llm;
    if (
      typeof raw.api_key === "string" &&
      raw.api_key.trim() &&
      typeof raw.base_url === "string" &&
      raw.base_url.trim() &&
      typeof raw.model === "string" &&
      raw.model.trim() &&
      isOneOf(raw.protocol, LLM_PROTOCOLS)
    ) {
      next.memory_llm = {
        api_key: raw.api_key.trim(),
        base_url: raw.base_url.trim(),
        model: raw.model.trim(),
        protocol: raw.protocol,
        ...(isOneOf(raw.reasoning_effort, REASONING_EFFORTS)
          ? { reasoning_effort: raw.reasoning_effort }
          : {}),
        ...(isRecord(raw.extra_body) ? { extra_body: raw.extra_body } : {}),
      };
    }
  } else if ("memory_llm" in incoming && incoming.memory_llm === null) {
    delete next.memory_llm;
  }

  if (isRecord(incoming.tts) && typeof incoming.tts.api_key === "string" && incoming.tts.api_key.trim()) {
    next.tts = {
      api_key: incoming.tts.api_key.trim(),
      ...(isOneOf(incoming.tts.model, FISH_AUDIO_MODELS) ? { model: incoming.tts.model } : {}),
    };
  }

  if (
    isRecord(incoming.stt) &&
    typeof incoming.stt.api_key === "string" &&
    incoming.stt.api_key.trim() &&
    isOneOf(incoming.stt.provider, STT_PROVIDERS)
  ) {
    next.stt = {
      api_key: incoming.stt.api_key.trim(),
      provider: incoming.stt.provider,
      ...(incoming.stt.provider === "bailian" && isOneOf(incoming.stt.region, BAILIAN_REGIONS)
        ? { region: incoming.stt.region }
        : {}),
    };
  }

  if (
    isRecord(incoming.image) &&
    isOneOf(incoming.image.api_format, IMAGE_FORMATS) &&
    typeof incoming.image.base_url === "string" &&
    incoming.image.base_url.trim() &&
    typeof incoming.image.api_key === "string" &&
    incoming.image.api_key.trim() &&
    typeof incoming.image.model === "string" &&
    incoming.image.model.trim()
  ) {
    next.image = {
      api_format: incoming.image.api_format,
      base_url: incoming.image.base_url.trim(),
      api_key: incoming.image.api_key.trim(),
      model: incoming.image.model.trim(),
    };
  }

  return next;
}

function ownKeysToSettings(
  ownKeys: LocalOwnKeys,
  fallback: LocalLlmSettings | null,
): LocalLlmSettings | null {
  const chat = toEndpointConfig(ownKeys.llm);
  if (!chat) return fallback;
  const background = toEndpointConfig(ownKeys.memory_llm);
  return { chat, background };
}

function readStoredJson<T>(store: LocalStore, key: string, fallback: T): T {
  const raw = store.getLocalPref(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Rewrites `bundle://...` asset URIs in JSON responses into `/bundled/...` so browser preview
 * loads avatars, SCSP avatars, backgrounds, and signatures directly from `mobile/assets/bundled/`.
 */
function rewriteBundleUris(text: string): string {
  return text.replace(/"bundle:\/\/([^"]+)"/g, '"/bundled/$1"');
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function createRuntime(dbPath: string): DevRuntime {
  const db = openNodeSqlite(dbPath);
  const store = new LocalStore(db);
  const packStore = createNodeLocalPackStore(path.join(path.dirname(dbPath), ".dev-packs"));
  void failStaleGeneratingPhotos(store).catch(() => {});
  const statusTracker = createServiceStatusTracker();
  const envDefaults = readEnvDefaultSettings();

  let cachedOwnKeys: LocalOwnKeys = readStoredJson<LocalOwnKeys>(store, DEV_OWN_KEYS_PREF, {});
  let cachedSettings: LocalLlmSettings | null = ownKeysToSettings(cachedOwnKeys, envDefaults);
  let cachedEnhancementKeys: LocalEnhancementKeys = readStoredJson<LocalEnhancementKeys>(
    store,
    DEV_ENHANCEMENT_KEYS_PREF,
    {},
  );
  let cachedAssetSourceUrl: string | null =
    store.getLocalPref(DEV_ASSET_SOURCE_URL_PREF)?.trim() || null;

  const activeAborts = new Set<AbortController>();
  const registerAbort = (controller: AbortController) => {
    activeAborts.add(controller);
    return () => activeAborts.delete(controller);
  };

  const getSettings = () => cachedSettings;
  const getOwnKeys = () => cachedOwnKeys;
  const getEnhancementKeys = () => cachedEnhancementKeys;
  const setEnhancementKeys = async (keys: LocalEnhancementKeys) => {
    cachedEnhancementKeys = keys;
    await store.setLocalPref(DEV_ENHANCEMENT_KEYS_PREF, JSON.stringify(keys));
  };
  const getAssetSourceUrl = () => cachedAssetSourceUrl;
  const setAssetSourceUrl = async (url: string | null) => {
    cachedAssetSourceUrl = url;
    await store.setLocalPref(DEV_ASSET_SOURCE_URL_PREF, url ?? "");
  };

  const updateOwnKeysFromBody = async (bodyText: string | undefined) => {
    if (!bodyText) return;
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      if (!isRecord(parsed.own_keys)) return;
      cachedOwnKeys = mergeOwnKeys(cachedOwnKeys, parsed.own_keys);
      cachedSettings = ownKeysToSettings(cachedOwnKeys, envDefaults);
      await store.setLocalPref(DEV_OWN_KEYS_PREF, JSON.stringify(cachedOwnKeys));
    } catch {
      // Non-JSON body; ignore.
    }
  };

  const replaceOwnKeys = async (incoming: Record<string, unknown>) => {
    cachedOwnKeys = mergeOwnKeys({}, incoming);
    cachedSettings = ownKeysToSettings(cachedOwnKeys, envDefaults);
    await store.setLocalPref(DEV_OWN_KEYS_PREF, JSON.stringify(cachedOwnKeys));
  };

  const engine = new LocalConversationEngine({
    store,
    getSettings,
    getEnhancementKeys,
    getStoryDatabase: () => packStore.getStoryDatabase(),
    statusTracker,
    enableMemoryExtraction: true,
    registerAbort,
  });

  const sttProxy = createLocalSttWsProxy({ statusTracker });
  const ttsProxy = createLocalFishWsProxy({
    statusTracker,
    getSettings,
    getOwnKeys,
  });

  const router = new LocalRouter({
    store,
    engine,
    getSettings,
    statusTracker,
    getEnhancementKeys,
    setEnhancementKeys,
    getOwnKeys,
    getAssetSourceUrl,
    setAssetSourceUrl,
    localPackProvider: packStore,
    registerAbort,
    webSocketImpl: NodeWebSocketAdapter as unknown as typeof WebSocket,
  });

  return {
    router,
    engine,
    store,
    statusTracker,
    sttProxy,
    ttsProxy,
    getSettings,
    getOwnKeys,
    getEnhancementKeys,
    updateOwnKeysFromBody,
    replaceOwnKeys,
    async close() {
      for (const ctrl of Array.from(activeAborts)) {
        ctrl.abort();
      }
      activeAborts.clear();
      await Promise.allSettled([sttProxy.close(), ttsProxy.close()]);
      await engine.waitForPendingBackground().catch(() => {});
      packStore.close();
      await store.close().catch(() => {});
    },
  };
}

export function createDevLocalHandlers(options: { dbPath: string; bundledDir: string }) {
  const runtime = createRuntime(options.dbPath);
  const bundledRoot = path.resolve(options.bundledDir);
  const CALL_WINDOW_IDLE_TTL_MS = 30 * 60 * 1000;
  const callHurtWindows = new Map<
    string,
    { window: CallHurtWindow; lastReply: number; updatedAt: number }
  >();

  const getOrCreateCallHurtWindow = (
    key: string,
    replyNumber: number,
    hasExplicitSession: boolean,
  ): CallHurtWindow => {
    const nowMs = Date.now();
    for (const [k, entry] of callHurtWindows.entries()) {
      if (nowMs - entry.updatedAt > CALL_WINDOW_IDLE_TTL_MS) {
        callHurtWindows.delete(k);
      }
    }
    const existing = callHurtWindows.get(key);
    const shouldReset =
      !existing ||
      (!hasExplicitSession && (replyNumber <= 1 || replyNumber <= existing.lastReply));
    if (shouldReset) {
      const fresh = createCallHurtWindow();
      callHurtWindows.set(key, { window: fresh, lastReply: replyNumber, updatedAt: nowMs });
      return fresh;
    }
    existing.lastReply = replyNumber;
    existing.updatedAt = nowMs;
    return existing.window;
  };

  const handleBundled = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): void => {
    const reqUrl = req.url ?? "";
    if (!reqUrl.startsWith("/bundled/")) {
      next();
      return;
    }

    const pathname = new URL(reqUrl, "http://127.0.0.1").pathname;
    const rel = decodeURIComponent(pathname.slice("/bundled/".length));
    const resolved = path.resolve(bundledRoot, rel);
    if (!resolved.startsWith(bundledRoot + path.sep) && resolved !== bundledRoot) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    res.statusCode = 200;
    res.setHeader("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=3600");
    fs.createReadStream(resolved).pipe(res);
  };

  const sendJsonError = (
    res: ServerResponse,
    status: number,
    detail: string,
    code?: string | null,
  ): void => {
    if (res.headersSent || res.writableEnded) return;
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(code ? { detail, code } : { detail }));
  };

  const handleDevTts = async (
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> => {
    const raw = await readRequestBody(req);
    let parsed: Record<string, unknown> | null = null;
    try {
      const candidate = JSON.parse(raw.toString("utf8")) as unknown;
      if (isRecord(candidate)) parsed = candidate;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      sendJsonError(res, 422, "请求体格式无效");
      return;
    }

    const characterId =
      typeof parsed.character_id === "string" ? parsed.character_id.trim() : "";
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    if (!characterId) {
      sendJsonError(res, 422, "缺少 character_id");
      return;
    }
    if (!text) {
      sendJsonError(res, 422, "没有可合成的语音内容");
      return;
    }

    const character = getBundledCharacter(characterId);
    if (!character) {
      sendJsonError(res, 404, "角色不存在");
      return;
    }

    const voiceId =
      runtime.getSettings()?.voiceOverrides?.[characterId]?.trim() ||
      character.voice_id?.trim() ||
      "";
    if (!voiceId) {
      sendJsonError(res, 422, "她还没有配置音色，暂时无法合成语音", "own_key");
      return;
    }

    const ttsBody = isRecord(parsed.tts) ? parsed.tts : null;
    const savedTts = runtime.getOwnKeys().tts;
    const apiKey =
      (typeof ttsBody?.api_key === "string" ? ttsBody.api_key.trim() : "") ||
      savedTts?.api_key?.trim() ||
      "";
    if (!apiKey) {
      sendJsonError(res, 422, "请先在「设置 → 自带密钥」填写 Fish Audio 密钥", "own_key");
      return;
    }

    const rawModel = ttsBody?.model ?? savedTts?.model;
    const model: FishAudioModel = isOneOf(rawModel, FISH_AUDIO_MODELS)
      ? rawModel
      : DEFAULT_FISH_AUDIO_MODEL;
    const rawSampleRate = Number(parsed.sample_rate);
    const sampleRate =
      Number.isFinite(rawSampleRate) && rawSampleRate >= 44100 ? 44100 : 32000;
    const latency = parsed.latency === "normal" ? "normal" : "balanced";

    try {
      const audio = await synthesizeFishTts({
        apiKey,
        model,
        voiceId,
        text,
        sampleRate,
        latency,
        readings: getPublicCatalog().readings,
        signal,
      });
      if (signal.aborted || res.writableEnded || res.destroyed) return;
      runtime.statusTracker.record("tts", true);
      res.statusCode = 200;
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "no-store");
      res.end(Buffer.from(audio));
    } catch (err) {
      if (signal.aborted || res.writableEnded || res.destroyed) return;
      runtime.statusTracker.record("tts", false);
      if (err instanceof LlmClientError) {
        sendJsonError(res, err.status, err.message, err.code);
        return;
      }
      sendJsonError(
        res,
        502,
        err instanceof Error ? err.message : "没能合成语音，请检查 Fish Audio 密钥或网络后再试",
        "upstream",
      );
    }
  };

  const handleCallTurn = async (
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> => {
    const raw = await readRequestBody(req);
    const bodyText = raw.toString("utf8");
    let parsed: Record<string, unknown> | null = null;
    try {
      const candidate = JSON.parse(bodyText) as unknown;
      if (isRecord(candidate)) parsed = candidate;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      sendJsonError(res, 422, "请求体格式无效");
      return;
    }

    await runtime.updateOwnKeysFromBody(bodyText);

    const conversationId =
      typeof parsed.conversation_id === "string" ? parsed.conversation_id.trim() : "";
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    const replyNumber =
      typeof parsed.reply === "number" && Number.isInteger(parsed.reply) && parsed.reply > 0
        ? parsed.reply
        : 1;

    if (!conversationId) {
      sendJsonError(res, 422, "缺少 conversation_id");
      return;
    }
    if (!text) {
      sendJsonError(res, 422, "没有收到要说的话。");
      return;
    }
    if (text.length > MAX_INPUT_LENGTH) {
      sendJsonError(res, 422, `这句话太长了，最多 ${MAX_INPUT_LENGTH} 字。`);
      return;
    }

    const conversation = runtime.store.getConversation(conversationId);
    if (!conversation) {
      sendJsonError(res, 404, "对话不存在");
      return;
    }
    if (conversation.ended) {
      sendJsonError(res, 409, "她已经结束了对话", "conversation_ended");
      return;
    }

    const character = getBundledCharacter(conversation.character_id);
    if (!character) {
      sendJsonError(res, 404, "角色不存在");
      return;
    }

    const currentAffinity = getAffinityStatus(runtime.store, character.id, new Date());
    if (currentAffinity.cooldown_until !== null) {
      if (!res.headersSent && !res.writableEnded) {
        res.statusCode = 409;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            detail: "她现在不太想说话",
            cooldown_until: currentAffinity.cooldown_until,
          }),
        );
      }
      return;
    }

    const ownKeysRecord = isRecord(parsed.own_keys) ? parsed.own_keys : null;
    const savedOwn = runtime.getOwnKeys();
    const effectiveSettings = ownKeysToSettings(
      mergeOwnKeys(savedOwn, ownKeysRecord ?? {}),
      runtime.getSettings(),
    );
    if (
      !effectiveSettings?.chat?.apiKey?.trim() ||
      !effectiveSettings.chat.baseUrl.trim() ||
      !effectiveSettings.chat.model.trim()
    ) {
      sendJsonError(res, 422, "请先在「设置 → 自带密钥」填写大语言模型 API Key", "own_key");
      return;
    }

    const rawCallEffort = isRecord(ownKeysRecord?.llm)
      ? ownKeysRecord.llm.call_reasoning_effort
      : savedOwn.llm?.call_reasoning_effort;
    const callReasoningEffort = isOneOf(rawCallEffort, REASONING_EFFORTS)
      ? (rawCallEffort as ReasoningEffort)
      : null;

    const mergedOwn = mergeOwnKeys(savedOwn, ownKeysRecord ?? {});
    const imageConfig = mergedOwn.image ?? null;
    const rawReadAloudModel = parsed.read_aloud_model;
    const ttsModel: FishAudioModel | null = isOneOf(rawReadAloudModel, FISH_AUDIO_MODELS)
      ? rawReadAloudModel
      : mergedOwn.tts?.model ?? (mergedOwn.tts?.api_key ? DEFAULT_FISH_AUDIO_MODEL : null);

    const timeZoneHeader = req.headers["x-timezone"];
    const timeZone = Array.isArray(timeZoneHeader) ? timeZoneHeader[0] : timeZoneHeader;

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const writeSse = (payload: unknown): void => {
      if (signal.aborted || res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const completedSegments: SaidSegment[] = [];
    const emotionTasks: Promise<void>[] = [];
    const judgeConfig = runtime.getEnhancementKeys()?.judge ?? null;
    const explicitSessionId =
      typeof parsed.call_session_id === "string" && parsed.call_session_id.trim()
        ? parsed.call_session_id.trim()
        : null;
    const callWindowKey = explicitSessionId
      ? `session:${explicitSessionId}`
      : `conv:${conversationId}`;
    const callHurtWindow = getOrCreateCallHurtWindow(
      callWindowKey,
      replyNumber,
      explicitSessionId !== null,
    );

    try {
      for await (const event of runtime.engine.runTurn(conversationId, text, {
        signal,
        timeZone,
        forCall: true,
        callHurtWindow,
        callReasoningEffort,
        settingsOverride: effectiveSettings,
        statusTracker: runtime.statusTracker,
        getEnhancementKeys: runtime.getEnhancementKeys,
        imageConfig,
        ttsModel,
        onSegmentComplete: (segIndex, voicedJa, segZh) => {
          writeSse({
            type: "segment",
            reply: replyNumber,
            segment: segIndex,
            spoken: voicedJa,
            ja: voicedJa,
            zh: segZh ?? "",
          });

          const beforeSnapshot = completedSegments.slice();
          const currentSeg: SaidSegment = { ja: voicedJa, zh: segZh ?? "" };
          completedSegments.push(currentSeg);

          if (judgeConfig?.apiKey?.trim()) {
            const task = judgeCallSegmentEmotion(
              judgeConfig,
              {
                characterName: character.name,
                userSaid: text,
                before: beforeSnapshot,
                segment: currentSeg,
              },
              {
                signal,
                statusTracker: runtime.statusTracker,
              },
            )
              .then((decision) => {
                if (!decision || signal.aborted) return;
                writeSse({
                  type: "emotion",
                  reply: replyNumber,
                  segment: segIndex,
                  emotion: decision.emotion,
                  nod: decision.nod ? { kind: decision.nod } : null,
                });
              })
              .catch(() => {});
            emotionTasks.push(task);
          }
        },
      })) {
        if (signal.aborted || res.writableEnded || res.destroyed) break;

        if (event.type === "looking-up") {
          writeSse(event);
          continue;
        }

        if (event.type === "done") {
          const { hungUp, hungUpReason, judgeConfigured, ...wireDone } = event;
          let finalDone = wireDone;
          if (!runtime.store.isClosed) {
            try {
              const turnNow = new Date();
              if (wireDone.affinity !== null) {
                const rewarded = await runtime.store.enqueueWrite(() =>
                  runtime.store.getDatabase().transaction(() =>
                    recordAchievementProgressInTx(runtime.store.getDatabase(), {
                      characterId: character.id,
                      now: turnNow,
                      turns: 1,
                      tier: wireDone.affinity!.tier,
                    }),
                  ),
                );
                finalDone = { ...wireDone, rewarded };
              } else if (judgeConfigured) {
                const outcome = await runtime.store.enqueueWrite(() =>
                  runtime.store.getDatabase().transaction(() => {
                    const status = getAffinityStatus(runtime.store, character.id, turnNow);
                    const rewarded = recordAchievementProgressInTx(runtime.store.getDatabase(), {
                      characterId: character.id,
                      now: turnNow,
                      turns: 1,
                      tier: status.tier,
                    });
                    return { status, rewarded };
                  }),
                );
                finalDone = {
                  ...wireDone,
                  affinity: {
                    tier: outcome.status.tier,
                    cooldown_until: outcome.status.cooldown_until,
                  },
                  rewarded: outcome.rewarded,
                };
              } else {
                const outcome = await runtime.store.enqueueWrite(() =>
                  runtime.store.getDatabase().transaction(() => {
                    const db = runtime.store.getDatabase();
                    const { change, status } = applyTurnAffinityInTx(db, character.id, turnNow);
                    if (change) {
                      db.run(`UPDATE messages SET affinity_json = ? WHERE id = ?`, [
                        JSON.stringify(change),
                        wireDone.message.id,
                      ]);
                    }
                    const rewarded = recordAchievementProgressInTx(db, {
                      characterId: character.id,
                      now: turnNow,
                      turns: 1,
                      tier: status.tier,
                    });
                    return { change, status, rewarded };
                  }),
                );
                finalDone = {
                  ...wireDone,
                  message: { ...wireDone.message, affinity: outcome.change },
                  affinity: {
                    tier: outcome.status.tier,
                    cooldown_until: outcome.status.cooldown_until,
                  },
                  rewarded: outcome.rewarded,
                };
              }
            } catch {
              // Keep base done payload if achievement progression fails.
            }
          }

          // Give fast emotion judgements a brief grace window to arrive before closing SSE.
          if (emotionTasks.length > 0 && !signal.aborted) {
            await Promise.race([
              Promise.allSettled(emotionTasks),
              new Promise<void>((resolve) => setTimeout(resolve, 1500)),
            ]);
          }

          writeSse(finalDone);
          if (hungUp) {
            callHurtWindows.delete(callWindowKey);
            writeSse({
              type: "call-hang-up",
              reason: hungUpReason ?? (finalDone.affinity?.cooldown_until ? "cooldown" : "she_hung_up"),
              event: hungUp,
              cooldown_until: finalDone.affinity?.cooldown_until ?? null,
            });
          }
          continue;
        }

        writeSse(event);
      }
    } catch (err) {
      if (!signal.aborted) {
        writeSse({
          type: "error",
          message: err instanceof Error ? err.message : "角色暂时无法回复，请稍后再试。",
        });
      }
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  };

  const handleCallRecord = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const raw = await readRequestBody(req);
    let parsed: Record<string, unknown> | null = null;
    try {
      const candidate = JSON.parse(raw.toString("utf8")) as unknown;
      if (isRecord(candidate)) parsed = candidate;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      sendJsonError(res, 422, "请求体格式无效");
      return;
    }

    const characterId =
      typeof parsed.character_id === "string" ? parsed.character_id.trim() : "";
    const conversationId =
      typeof parsed.conversation_id === "string" ? parsed.conversation_id.trim() : null;
    const elapsedSeconds = Math.max(0, Math.round(Number(parsed.elapsed_seconds) || 0));
    const startedAt =
      typeof parsed.started_at === "string" && parsed.started_at.trim()
        ? parsed.started_at.trim()
        : new Date().toISOString();

    if (!characterId || !getBundledCharacter(characterId)) {
      sendJsonError(res, 404, "角色不存在");
      return;
    }

    if (conversationId) {
      callHurtWindows.delete(`conv:${conversationId}`);
    }
    if (typeof parsed.call_session_id === "string" && parsed.call_session_id.trim()) {
      callHurtWindows.delete(`session:${parsed.call_session_id.trim()}`);
    }

    if (elapsedSeconds > 0 && !runtime.store.isClosed) {
      await runtime.store.recordCallSession(
        characterId,
        elapsedSeconds,
        startedAt,
        conversationId,
      );
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: true }));
  };

  const handleApi = async (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): Promise<void> => {
    const reqUrl = req.url ?? "";
    if (!reqUrl.startsWith("/api/") && reqUrl !== "/api") {
      next();
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const pathname = new URL(reqUrl, "http://127.0.0.1").pathname;
    const controller = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.on("close", onClientClose);

    try {
      if (pathname === "/api/local/own-keys" && method === "PUT") {
        const raw = await readRequestBody(req);
        let parsed: Record<string, unknown> | null = null;
        try {
          const candidate = JSON.parse(raw.toString("utf8")) as unknown;
          if (isRecord(candidate)) parsed = candidate;
        } catch {
          parsed = null;
        }
        if (!parsed) {
          sendJsonError(res, 422, "请求体格式无效");
          return;
        }
        const incoming = isRecord(parsed.own_keys) ? parsed.own_keys : parsed;
        await runtime.replaceOwnKeys(incoming);
        res.statusCode = 204;
        res.end();
        return;
      }
      if (pathname === "/api/local/dev-tts" && method === "POST") {
        await handleDevTts(req, res, controller.signal);
        return;
      }
      if (pathname === "/api/local/call/turn" && method === "POST") {
        await handleCallTurn(req, res, controller.signal);
        return;
      }
      if (pathname === "/api/local/call/record" && method === "POST") {
        await handleCallRecord(req, res);
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
        else if (Array.isArray(value)) headers.set(key, value.join(", "));
      }

      let requestBody: BodyInit | undefined;
      if (method !== "GET" && method !== "HEAD") {
        const raw = await readRequestBody(req);
        if (raw.length > 0) {
          const contentType = (headers.get("content-type") ?? "").toLowerCase();
          if (
            contentType.includes("application/zip") ||
            contentType.includes("application/octet-stream")
          ) {
            const bytes = new Uint8Array(raw.byteLength);
            bytes.set(raw);
            requestBody = bytes;
          } else {
            const bodyText = raw.toString("utf8");
            requestBody = bodyText;
            await runtime.updateOwnKeysFromBody(bodyText);
          }
        }
      }

      const localRes = await runtime.router.handle(reqUrl, {
        method,
        headers,
        body: requestBody,
        signal: controller.signal,
      });

      if (isLocalSseResponse(localRes)) {
        res.statusCode = localRes.status;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        const { stream, abort } = localRes[LOCAL_SSE_STREAM];

        const onClientDisconnect = () => {
          if (!res.writableEnded) abort();
        };
        res.on("close", onClientDisconnect);
        try {
          for await (const event of stream) {
            if (res.writableEnded || res.destroyed) break;
            res.write(`data: ${JSON.stringify(event)}\n\n`);
          }
        } finally {
          res.off("close", onClientDisconnect);
          abort();
          if (!res.writableEnded) res.end();
        }
        return;
      }

      res.statusCode = localRes.status;
      localRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      if (localRes.status === 204 || localRes.status === 205 || localRes.status === 304) {
        res.end();
        return;
      }

      const contentType = (localRes.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        const text = await localRes.text();
        res.end(rewriteBundleUris(text));
        return;
      }

      if (contentType.startsWith("text/")) {
        res.end(await localRes.text());
        return;
      }

      // Binary payloads (image/*, audio/*, application/zip, etc.) bypass rewriteBundleUris verbatim.
      const buf = Buffer.from(await localRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            detail: err instanceof Error ? err.message : "本地开发中间件内部错误",
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      res.off("close", onClientClose);
    }
  };

  return {
    handleBundled,
    handleApi,
    handleSttUpgrade: runtime.sttProxy.handleUpgrade,
    handleTtsUpgrade: runtime.ttsProxy.handleUpgrade,
    close: async () => {
      callHurtWindows.clear();
      await runtime.close();
    },
  };
}
