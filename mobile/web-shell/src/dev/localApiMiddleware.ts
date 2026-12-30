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
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { findProviderPresetByBaseUrl } from "@mobile/engine/llm/presets";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmProtocol,
  type LocalLlmSettings,
  type ReasoningEffort,
} from "@mobile/engine/llm/types";
import { failStaleGeneratingPhotos } from "@mobile/engine/photos/photos";
import { getBundledCharacter, getPublicCatalog } from "@mobile/engine/prompt/catalog";
import { LocalRouter } from "@mobile/engine/router/localRouter";
import { isLocalSseResponse, LOCAL_SSE_STREAM } from "@mobile/engine/router/sseSymbol";
import { createServiceStatusTracker, type ServiceStatusTracker } from "@mobile/engine/serviceStatus";
import { synthesizeFishTts } from "@mobile/engine/voice/fishTts";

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
  store: LocalStore;
  statusTracker: ServiceStatusTracker;
  sttProxy: LocalSttWsProxy;
  getSettings: () => LocalLlmSettings | null;
  getOwnKeys: () => LocalOwnKeys;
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
    statusTracker,
    enableMemoryExtraction: true,
    registerAbort,
  });

  const sttProxy = createLocalSttWsProxy({ statusTracker });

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
    registerAbort,
    webSocketImpl: NodeWebSocketAdapter as unknown as typeof WebSocket,
  });

  return {
    router,
    store,
    statusTracker,
    sttProxy,
    getSettings,
    getOwnKeys,
    updateOwnKeysFromBody,
    replaceOwnKeys,
    async close() {
      for (const ctrl of Array.from(activeAborts)) {
        ctrl.abort();
      }
      activeAborts.clear();
      await sttProxy.close().catch(() => {});
      await engine.waitForPendingBackground().catch(() => {});
      await store.close().catch(() => {});
    },
  };
}

export function createDevLocalHandlers(options: { dbPath: string; bundledDir: string }) {
  const runtime = createRuntime(options.dbPath);
  const bundledRoot = path.resolve(options.bundledDir);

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
    close: runtime.close,
  };
}
