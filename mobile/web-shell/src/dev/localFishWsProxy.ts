// Vite dev-only local WebSocket proxy for Fish Audio live streaming TTS (`/__local_tts_ws`).
//
// Bridges browser voice calls to `FishWsConnectionPool` (`wss://api.fish.audio/v1/tts/live`)
// via `NodeWebSocketAdapter` (which automatically honors `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`)
// so desktop browser preview gets the same low-latency streaming PCM playback and pre-warmed spare
// connection pool as native mobile and upstream Pipecat.

import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

import type NodeWebSocket from "ws";

import {
  DEFAULT_FISH_AUDIO_MODEL,
  FISH_AUDIO_MODELS,
  type FishAudioModel,
  type LocalOwnKeys,
} from "@/lib/localOwnKeys";
import { LlmClientError, type LocalLlmSettings } from "@mobile/engine/llm/types";
import { getBundledCharacter, getPublicCatalog } from "@mobile/engine/prompt/catalog";
import type { ServiceStatusTracker } from "@mobile/engine/serviceStatus";
import {
  FishWsConnectionPool,
  normalizeFishPcmSampleRate,
} from "@mobile/engine/voice/fishWsTts";

import { NodeWebSocketAdapter } from "./localSttWsProxy";

const require = createRequire(import.meta.url);
const WsModule = require("ws") as typeof NodeWebSocket;

export const LOCAL_TTS_WS_PATH = "/__local_tts_ws";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, known: readonly T[]): value is T {
  return typeof value === "string" && (known as readonly string[]).includes(value);
}

function rawDataToUtf8(data: NodeWebSocket.Data): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export interface LocalFishWsProxy {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  close(): Promise<void>;
}

export function createLocalFishWsProxy(options: {
  statusTracker: ServiceStatusTracker;
  getSettings: () => LocalLlmSettings | null;
  getOwnKeys: () => LocalOwnKeys;
  webSocketImpl?: typeof WebSocket;
}): LocalFishWsProxy {
  const {
    statusTracker,
    getSettings,
    getOwnKeys,
    webSocketImpl = NodeWebSocketAdapter as unknown as typeof WebSocket,
  } = options;
  const wss = new WsModule.Server({ noServer: true });
  const activeCleanups = new Set<() => Promise<void>>();

  const sendJson = (ws: NodeWebSocket, payload: Record<string, unknown>): void => {
    if (ws.readyState !== WsModule.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore write failures on disconnecting sockets.
    }
  };

  wss.on("connection", (clientWs: NodeWebSocket) => {
    let closed = false;
    let pool: FishWsConnectionPool | null = null;
    let poolKey = "";
    let activeAbort: AbortController | null = null;

    const cleanup = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      activeCleanups.delete(cleanup);
      if (activeAbort) {
        try {
          activeAbort.abort();
        } catch {
          // Ignore abort errors.
        }
        activeAbort = null;
      }
      if (pool) {
        pool.dispose();
        pool = null;
      }
      if (clientWs.readyState === WsModule.OPEN || clientWs.readyState === WsModule.CONNECTING) {
        try {
          clientWs.close();
        } catch {
          clientWs.terminate();
        }
      }
    };

    activeCleanups.add(cleanup);

    const handleSynthesize = async (msg: Record<string, unknown>): Promise<void> => {
      if (closed) return;
      const reqId = typeof msg.id === "string" ? msg.id : "";
      const characterId = typeof msg.character_id === "string" ? msg.character_id.trim() : "";
      const text = typeof msg.text === "string" ? msg.text.trim() : "";

      if (!characterId || !text) {
        sendJson(clientWs, {
          type: "error",
          id: reqId,
          message: !characterId ? "缺少 character_id" : "没有可合成的语音内容",
          code: "upstream",
        });
        return;
      }

      const character = getBundledCharacter(characterId);
      const voiceId =
        getSettings()?.voiceOverrides?.[characterId]?.trim() ||
        character?.voice_id?.trim() ||
        "";
      if (!character || !voiceId) {
        sendJson(clientWs, {
          type: "error",
          id: reqId,
          message: "她还没有配置音色，暂时无法合成语音",
          code: "own_key",
        });
        return;
      }

      const ttsBody = isRecord(msg.tts) ? msg.tts : null;
      const savedTts = getOwnKeys().tts;
      const apiKey =
        (typeof ttsBody?.api_key === "string" ? ttsBody.api_key.trim() : "") ||
        savedTts?.api_key?.trim() ||
        "";
      if (!apiKey) {
        sendJson(clientWs, {
          type: "error",
          id: reqId,
          message: "请先在「设置 → 自带密钥」填写 Fish Audio 密钥",
          code: "own_key",
        });
        return;
      }

      const rawModel = ttsBody?.model ?? savedTts?.model;
      const model: FishAudioModel = isOneOf(rawModel, FISH_AUDIO_MODELS)
        ? rawModel
        : DEFAULT_FISH_AUDIO_MODEL;
      const sampleRate = normalizeFishPcmSampleRate(Number(msg.sample_rate));
      const latency = msg.latency === "normal" ? "normal" : "balanced";

      const nextPoolKey = `${apiKey}\0${model}\0${voiceId}\0${sampleRate}\0${latency}`;
      if (!pool || poolKey !== nextPoolKey) {
        pool?.dispose();
        pool = new FishWsConnectionPool({
          apiKey,
          model,
          voiceId,
          sampleRate,
          latency,
          readings: getPublicCatalog().readings,
          webSocketImpl,
        });
        poolKey = nextPoolKey;
      }

      const abort = new AbortController();
      activeAbort = abort;

      try {
        await pool.synthesizeSegment(
          text,
          (pcmChunk) => {
            if (closed || abort.signal.aborted || clientWs.readyState !== WsModule.OPEN) return;
            try {
              clientWs.send(Buffer.from(pcmChunk.buffer, pcmChunk.byteOffset, pcmChunk.byteLength));
            } catch {
              // Ignore broken pipe while closing.
            }
          },
          abort.signal,
        );
        if (closed || abort.signal.aborted) return;
        statusTracker.record("tts", true);
        sendJson(clientWs, { type: "done", id: reqId, sample_rate: sampleRate });
      } catch (err) {
        if (closed || abort.signal.aborted) return;
        statusTracker.record("tts", false);
        const message =
          err instanceof Error ? err.message : "Fish Audio 实时语音合成失败";
        const code = err instanceof LlmClientError ? err.code : "upstream";
        sendJson(clientWs, { type: "error", id: reqId, message, code });
      } finally {
        if (activeAbort === abort) {
          activeAbort = null;
        }
      }
    };

    clientWs.on("message", (data: NodeWebSocket.Data, isBinary?: boolean) => {
      if (closed || isBinary) return;
      let parsed: Record<string, unknown> | null = null;
      try {
        const candidate = JSON.parse(rawDataToUtf8(data)) as unknown;
        if (isRecord(candidate)) parsed = candidate;
      } catch {
        return;
      }
      if (!parsed || typeof parsed.type !== "string") return;

      if (parsed.type === "synthesize") {
        void handleSynthesize(parsed);
      } else if (parsed.type === "abort") {
        if (activeAbort) {
          try {
            activeAbort.abort();
          } catch {
            // Ignore abort errors.
          }
          activeAbort = null;
        }
        pool?.dropSpare();
      } else if (parsed.type === "close") {
        void cleanup();
      }
    });

    clientWs.on("close", () => {
      void cleanup();
    });
    clientWs.on("error", () => {
      void cleanup();
    });
  });

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const reqUrl = req.url ?? "";
    let pathname = "";
    try {
      pathname = new URL(reqUrl, "http://127.0.0.1").pathname;
    } catch {
      return false;
    }
    if (pathname !== LOCAL_TTS_WS_PATH) {
      return false;
    }
    wss.handleUpgrade(req, socket as Socket, head, (ws: NodeWebSocket) => {
      wss.emit("connection", ws, req);
    });
    return true;
  };

  const close = async (): Promise<void> => {
    const pending = Array.from(activeCleanups).map((fn) => fn().catch(() => {}));
    await Promise.allSettled(pending);
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  };

  return { handleUpgrade, close };
}
