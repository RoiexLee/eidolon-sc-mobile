// Fish Audio live WebSocket streaming TTS client faithfully matching upstream
// `backend/src/eidolon/call.py:FishTTS` (`wss://api.fish.audio/v1/tts/live`).
//
// Each segment uses a Fish Audio WebSocket session sending msgpack frames:
//   start (reference_id, format="pcm", sample_rate, latency, pronunciation_dictionary)
//   -> text (spokenByModel) -> flush -> stop
// and streams raw 16-bit mono signed little-endian PCM chunks back immediately via `onPcmChunk`
// while pre-warming the next spare connection (`FishWsConnectionPool`) so consecutive segments
// have zero handshake pause.

import type { Quality } from "@/lib/callPreferences";
import { DEFAULT_FISH_AUDIO_MODEL, type FishAudioModel } from "@/lib/localOwnKeys";
import type { ReadingEntry } from "@mobile/engine/catalogTypes";
import { LlmClientError } from "@mobile/engine/llm/types";
import {
  buildPronunciationDictionary,
  spokenByModel,
  type PronunciationDictionaryGroup,
} from "@mobile/engine/voice/fishTts";
import { decodeMsgPack, encodeMsgPack } from "@mobile/engine/voice/msgpack";

export const FISH_TTS_WS_URL = "wss://api.fish.audio/v1/tts/live";
export const FISH_WS_CONNECT_TIMEOUT_MS = 10_000;
export const FISH_WS_FINISH_TIMEOUT_MS = 10_000;

/** Upstream `call.py:_SAMPLE_RATES` for Fish Audio live PCM sessions. */
export function pcmSampleRateForQuality(quality: Quality): 16000 | 24000 | 44100 {
  switch (quality) {
    case "low":
      return 16000;
    case "high":
      return 44100;
    case "standard":
    default:
      return 24000;
  }
}

export function normalizeFishPcmSampleRate(sampleRate?: number | null): 16000 | 24000 | 44100 {
  if (typeof sampleRate === "number" && Number.isFinite(sampleRate)) {
    if (sampleRate >= 44100) return 44100;
    if (sampleRate <= 16000) return 16000;
  }
  return 24000;
}

/** React Native & NodeWebSocketAdapter compatible 3-arg WebSocket constructor. */
type AuthedWebSocketConstructor = new (
  url: string,
  protocols?: string | string[] | null,
  options?: { headers?: Record<string, string> },
) => WebSocket;

interface SocketLike {
  readonly readyState: number;
  binaryType?: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

const WS_OPEN = 1;

function createAbortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function maskKey(text: string, apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return text.slice(0, 300);
  return text.split(trimmed).join("***").slice(0, 300);
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export interface FishWsTtsConfig {
  apiKey: string;
  model?: FishAudioModel;
  voiceId: string;
  sampleRate?: number;
  latency?: "normal" | "balanced";
  readings?: readonly ReadingEntry[];
  webSocketImpl?: typeof WebSocket;
  connectTimeoutMs?: number;
  finishTimeoutMs?: number;
}

export interface FishWsStreamSegmentOptions extends FishWsTtsConfig {
  text: string;
  onPcmChunk: (pcmBytes: Uint8Array) => void;
  signal?: AbortSignal;
}

function buildStartPayload(
  voiceId: string,
  sampleRate: number,
  latency: "normal" | "balanced",
  dictionary: PronunciationDictionaryGroup[],
): Record<string, unknown> {
  const request: Record<string, unknown> = {
    text: "",
    reference_id: voiceId,
    format: "pcm",
    sample_rate: normalizeFishPcmSampleRate(sampleRate),
    latency,
  };
  if (dictionary.length > 0) {
    request.pronunciation_dictionary = dictionary;
  }
  return { event: "start", request };
}

function openFishWsSocket(
  apiKey: string,
  model: FishAudioModel,
  webSocketImpl?: typeof WebSocket,
  timeoutMs = FISH_WS_CONNECT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<SocketLike> {
  const Ctor = (webSocketImpl ?? globalThis.WebSocket) as unknown as
    | AuthedWebSocketConstructor
    | undefined;
  if (!Ctor) {
    return Promise.reject(
      new LlmClientError("当前环境不支持 WebSocket 语音合成", 502, "upstream"),
    );
  }
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise<SocketLike>((resolve, reject) => {
    let settled = false;
    let socket: SocketLike;
    try {
      socket = new Ctor(FISH_TTS_WS_URL, null, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          model,
        },
      }) as unknown as SocketLike;
      if ("binaryType" in socket) {
        socket.binaryType = "arraybuffer";
      }
    } catch (err) {
      reject(
        new LlmClientError(
          maskKey(err instanceof Error ? err.message : String(err), apiKey),
          502,
          "network",
        ),
      );
      return;
    }

    const cleanupListeners = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      socket.onopen = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Ignore close errors.
      }
      reject(err);
    };

    const onAbort = () => fail(createAbortError());
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new LlmClientError("连接 Fish Audio 实时语音超时", 504, "network"));
    }, timeoutMs);

    socket.onopen = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(socket);
    };

    socket.onerror = (ev: unknown) => {
      const msg =
        ev && typeof ev === "object" && "message" in ev && typeof (ev as { message?: unknown }).message === "string"
          ? (ev as { message: string }).message
          : "无法连接到 Fish Audio 实时语音服务";
      const isAuthError = /401|403|402/.test(msg);
      fail(
        new LlmClientError(
          maskKey(msg, apiKey),
          isAuthError ? 422 : 502,
          isAuthError ? "own_key" : "network",
        ),
      );
    };

    socket.onclose = (ev) => {
      const reason = ev?.reason ? maskKey(String(ev.reason), apiKey) : "";
      fail(
        new LlmClientError(
          reason || "Fish Audio 实时语音连接提前关闭",
          ev?.code === 1008 || /401|402|403/.test(reason) ? 422 : 502,
          ev?.code === 1008 || /401|402|403/.test(reason) ? "own_key" : "upstream",
        ),
      );
    };
  });
}

async function runSessionOnSocket(
  socket: SocketLike,
  opts: {
    apiKey: string;
    model: FishAudioModel;
    voiceId: string;
    sampleRate: number;
    latency: "normal" | "balanced";
    dictionary: PronunciationDictionaryGroup[];
    text: string;
    finishTimeoutMs: number;
    onPcmChunk: (pcmBytes: Uint8Array) => void;
    signal?: AbortSignal;
  },
): Promise<{ totalBytes: number }> {
  if (opts.signal?.aborted) {
    try {
      socket.close();
    } catch {
      // Ignore close errors.
    }
    throw createAbortError();
  }

  return new Promise<{ totalBytes: number }>((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;

    const cleanup = () => {
      clearTimeout(finishTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Ignore close errors.
      }
    };

    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (totalBytes === 0) {
        reject(new LlmClientError("Fish Audio 实时语音没有返回音频", 502, "upstream"));
      } else {
        resolve({ totalBytes });
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => fail(createAbortError());
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    let finishTimer = setTimeout(() => {
      if (totalBytes > 0) {
        done();
      } else {
        fail(new LlmClientError("Fish Audio 实时语音响应超时", 504, "upstream"));
      }
    }, opts.finishTimeoutMs);

    const resetFinishTimer = () => {
      clearTimeout(finishTimer);
      finishTimer = setTimeout(() => {
        if (totalBytes > 0) {
          done();
        } else {
          fail(new LlmClientError("Fish Audio 实时语音响应超时", 504, "upstream"));
        }
      }, opts.finishTimeoutMs);
    };

    socket.onmessage = (ev) => {
      if (settled) return;
      const raw = toUint8Array(ev.data);
      if (!raw || raw.byteLength === 0) return;

      let decoded: unknown;
      try {
        decoded = decodeMsgPack(raw);
      } catch {
        return;
      }
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return;
      const msg = decoded as Record<string, unknown>;
      const event = msg.event;

      if (event === "audio") {
        const audio = toUint8Array(msg.audio);
        if (audio && audio.byteLength > 0) {
          totalBytes += audio.byteLength;
          resetFinishTimer();
          opts.onPcmChunk(audio);
        }
        return;
      }

      if (event === "finish") {
        const reason = typeof msg.reason === "string" ? msg.reason : "";
        if (reason === "error") {
          const message =
            typeof msg.message === "string" && msg.message.trim()
              ? maskKey(msg.message.trim(), opts.apiKey)
              : "Fish Audio 实时语音合成失败";
          const isOwnKey = /401|402|403|credit|insufficient|unauthorized/i.test(message);
          fail(new LlmClientError(message, isOwnKey ? 422 : 502, isOwnKey ? "own_key" : "upstream"));
          return;
        }
        done();
      }
    };

    socket.onerror = (ev: unknown) => {
      const msg =
        ev && typeof ev === "object" && "message" in ev && typeof (ev as { message?: unknown }).message === "string"
          ? maskKey((ev as { message: string }).message, opts.apiKey)
          : "Fish Audio 实时语音连接中断";
      fail(new LlmClientError(msg, 502, "network"));
    };

    socket.onclose = (ev) => {
      if (settled) return;
      if (totalBytes > 0) {
        done();
        return;
      }
      const reason = ev?.reason ? maskKey(String(ev.reason), opts.apiKey) : "";
      const isOwnKey = ev?.code === 1008 || /401|402|403|credit/i.test(reason);
      fail(
        new LlmClientError(
          reason || "Fish Audio 实时语音连接关闭且未返回音频",
          isOwnKey ? 422 : 502,
          isOwnKey ? "own_key" : "upstream",
        ),
      );
    };

    try {
      socket.send(
        encodeMsgPack(
          buildStartPayload(opts.voiceId, opts.sampleRate, opts.latency, opts.dictionary),
        ),
      );
      socket.send(encodeMsgPack({ event: "text", text: opts.text }));
      socket.send(encodeMsgPack({ event: "flush" }));
      socket.send(encodeMsgPack({ event: "stop" }));
    } catch (err) {
      fail(
        new LlmClientError(
          maskKey(err instanceof Error ? err.message : String(err), opts.apiKey),
          502,
          "network",
        ),
      );
    }
  });
}

/**
 * Maintains one pre-warmed spare Fish Audio WebSocket connection (`_spare`, matching
 * `backend/src/eidolon/call.py:FishTTS`) so consecutive call segments start streaming with
 * zero TLS/WebSocket handshake delay, and drops spares immediately on interruption.
 */
export class FishWsConnectionPool {
  private readonly apiKey: string;
  private readonly model: FishAudioModel;
  private readonly voiceId: string;
  private readonly sampleRate: 16000 | 24000 | 44100;
  private readonly latency: "normal" | "balanced";
  private readonly dictionary: PronunciationDictionaryGroup[];
  private readonly webSocketImpl?: typeof WebSocket;
  private readonly connectTimeoutMs: number;
  private readonly finishTimeoutMs: number;

  private sparePromise: Promise<SocketLike | null> | null = null;
  private spareAbort: AbortController | null = null;
  private spareSocket: SocketLike | null = null;
  private disposed = false;

  constructor(config: FishWsTtsConfig) {
    this.apiKey = config.apiKey.trim();
    this.model = config.model ?? DEFAULT_FISH_AUDIO_MODEL;
    this.voiceId = config.voiceId.trim();
    this.sampleRate = normalizeFishPcmSampleRate(config.sampleRate);
    this.latency = config.latency ?? "balanced";
    this.dictionary = config.readings ? buildPronunciationDictionary(config.readings) : [];
    this.webSocketImpl = config.webSocketImpl;
    this.connectTimeoutMs = config.connectTimeoutMs ?? FISH_WS_CONNECT_TIMEOUT_MS;
    this.finishTimeoutMs = config.finishTimeoutMs ?? FISH_WS_FINISH_TIMEOUT_MS;
  }

  get pcmSampleRate(): 16000 | 24000 | 44100 {
    return this.sampleRate;
  }

  /** Pre-opens a spare connection in the background so the next segment starts immediately. */
  warmSpare(): void {
    if (this.disposed || !this.apiKey || !this.voiceId) return;
    if (this.spareSocket && this.spareSocket.readyState === WS_OPEN) return;
    if (this.sparePromise) return;

    const abort = new AbortController();
    this.spareAbort = abort;
    const opening = openFishWsSocket(
      this.apiKey,
      this.model,
      this.webSocketImpl,
      this.connectTimeoutMs,
      abort.signal,
    )
      .then((sock) => {
        if (this.disposed || abort.signal.aborted || this.sparePromise !== opening) {
          try {
            sock.close();
          } catch {
            // Ignore close errors.
          }
          return null;
        }
        this.spareSocket = sock;
        sock.onclose = () => {
          if (this.spareSocket === sock) {
            this.spareSocket = null;
          }
        };
        sock.onerror = () => {
          if (this.spareSocket === sock) {
            this.spareSocket = null;
          }
        };
        return sock;
      })
      .catch(() => null)
      .finally(() => {
        if (this.sparePromise === opening) {
          this.sparePromise = null;
          this.spareAbort = null;
        }
      });

    this.sparePromise = opening;
  }

  /** Drops any warmed or in-flight spare connection (called on barge-in interruption or dispose). */
  dropSpare(): void {
    if (this.spareAbort) {
      try {
        this.spareAbort.abort();
      } catch {
        // Ignore abort errors.
      }
      this.spareAbort = null;
    }
    this.sparePromise = null;
    if (this.spareSocket) {
      const sock = this.spareSocket;
      this.spareSocket = null;
      sock.onclose = null;
      sock.onerror = null;
      try {
        sock.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  /** Streams one Japanese segment over Fish Audio live WebSocket, pre-warming the next spare. */
  async synthesizeSegment(
    rawText: string,
    onPcmChunk: (pcmBytes: Uint8Array) => void,
    signal?: AbortSignal,
  ): Promise<{ totalBytes: number }> {
    if (this.disposed) {
      throw createAbortError();
    }
    if (!this.apiKey) {
      throw new LlmClientError("请先在「设置 → 自带密钥」填写 Fish Audio 密钥", 422, "own_key");
    }
    if (!this.voiceId) {
      throw new LlmClientError("她还没有配置音色，暂时无法合成语音", 422, "own_key");
    }

    const preparedText = spokenByModel(rawText, this.model).trim();
    if (!preparedText) {
      throw new LlmClientError("没有可合成的语音内容", 422, "upstream");
    }

    let socket = await this.takeSpareOrOpen(signal);
    // Start warming the next connection right away while this segment streams.
    this.warmSpare();

    if (socket.readyState !== WS_OPEN) {
      socket = await openFishWsSocket(
        this.apiKey,
        this.model,
        this.webSocketImpl,
        this.connectTimeoutMs,
        signal,
      );
    }

    return runSessionOnSocket(socket, {
      apiKey: this.apiKey,
      model: this.model,
      voiceId: this.voiceId,
      sampleRate: this.sampleRate,
      latency: this.latency,
      dictionary: this.dictionary,
      text: preparedText,
      finishTimeoutMs: this.finishTimeoutMs,
      onPcmChunk,
      signal,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.dropSpare();
  }

  private async takeSpareOrOpen(signal?: AbortSignal): Promise<SocketLike> {
    if (this.spareSocket) {
      const sock = this.spareSocket;
      this.spareSocket = null;
      sock.onclose = null;
      sock.onerror = null;
      if (sock.readyState === WS_OPEN) {
        return sock;
      }
      try {
        sock.close();
      } catch {
        // Ignore stale socket close errors.
      }
    }

    if (this.sparePromise) {
      const pending = this.sparePromise;
      const sock = await pending;
      if (sock && this.spareSocket === sock) {
        this.spareSocket = null;
      }
      if (sock && sock.readyState === WS_OPEN && !signal?.aborted) {
        sock.onclose = null;
        sock.onerror = null;
        return sock;
      }
    }

    return openFishWsSocket(
      this.apiKey,
      this.model,
      this.webSocketImpl,
      this.connectTimeoutMs,
      signal,
    );
  }
}

/** One-shot helper for streaming a single segment over Fish Audio live WebSocket. */
export async function synthesizeFishWsStream(
  opts: FishWsStreamSegmentOptions,
): Promise<{ totalBytes: number }> {
  const pool = new FishWsConnectionPool(opts);
  try {
    return await pool.synthesizeSegment(opts.text, opts.onPcmChunk, opts.signal);
  } finally {
    pool.dispose();
  }
}
