// Unified realtime streaming STT client for standalone local voice calls:
// - Alibaba Cloud Model Studio (DashScope `qwen-audio-3.1-asr-flash-streaming`, Beijing / Singapore)
// - Soniox Realtime WebSocket (`stt-rt-v5`)
//
// Also provides zero-cost API key verification (`checkBailianSttKey`, `checkSonioxSttKey`).

import type { BailianRegion, SttProvider } from "@/lib/localOwnKeys";
import { LlmClientError } from "@mobile/engine/llm/types";
import { buildBailianVocabulary } from "@mobile/engine/voice/hotWords";

export const BAILIAN_REGION_URLS: Record<BailianRegion, string> = {
  beijing: "wss://dashscope.aliyuncs.com/api-ws/v1/inference",
  singapore: "wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference",
};

const BAILIAN_REGION_LABELS: Record<BailianRegion, string> = {
  beijing: "北京",
  singapore: "新加坡",
};

export const BAILIAN_STT_MODEL = "qwen-audio-3.1-asr-flash-streaming";
export const SONIOX_WS_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
export const SONIOX_MODELS_URL = "https://api.soniox.com/v1/models";
export const SONIOX_STT_MODEL = "stt-rt-v5";

export const STT_SAMPLE_RATE = 16000;
/** 100 ms of 16 kHz 16-bit mono PCM (3200 bytes), matching `backend/src/eidolon/bailian.py`. */
export const BAILIAN_PACKET_BYTES = (STT_SAMPLE_RATE * 2) / 10;
const BAILIAN_KEEPALIVE_MS = 1000;
const BAILIAN_START_TIMEOUT_MS = 10_000;
const BAILIAN_FINISH_TIMEOUT_MS = 3_000;
const BAILIAN_CHECK_TIMEOUT_MS = 15_000;

const SONIOX_KEEPALIVE_MS = 5000;
const SONIOX_CONNECT_TIMEOUT_MS = 10_000;
const SONIOX_CHECK_TIMEOUT_MS = 15_000;

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

export interface LocalSttCallbacks {
  onInterim(text: string): void;
  onFinal(text: string): void;
  onSpeechStart(): void;
  onSpeechEnd(): void;
  onError(err: Error): void;
  onClose(): void;
}

export interface LocalSttSession {
  sendPcm(int16Bytes: Uint8Array): void;
  setMuted(muted: boolean): void;
  finalize(): void;
  close(): Promise<void>;
}

export interface ConnectLocalSttOptions {
  provider: SttProvider;
  apiKey: string;
  region?: BailianRegion | null;
  hotWords: readonly string[];
  callbacks: LocalSttCallbacks;
  signal?: AbortSignal;
  WebSocketImpl?: typeof WebSocket;
}

/** React Native WebSocket accepts a 3rd options object containing custom handshake headers. */
type RNWebSocketConstructor = new (
  url: string,
  protocols?: string | string[] | null,
  options?: { headers?: Record<string, string> },
) => WebSocket;

function hasWords(text: string): boolean {
  return WORD_CHAR_RE.test(text);
}

function maskKey(message: string, apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return message.slice(0, 300);
  return message.split(trimmed).join("***").slice(0, 300);
}

function generateTaskId(): string {
  let hex = "";
  for (let i = 0; i < 32; i += 1) {
    hex += Math.floor(Math.random() * 16).toString(16);
  }
  return hex;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function parseJsonMessage(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "string") return null;
  try {
    const parsed = JSON.parse(data) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatBailianFailure(header: Record<string, unknown>, apiKey: string): string {
  const code = typeof header.error_code === "string" ? header.error_code : "";
  const msg = typeof header.error_message === "string" ? header.error_message : "";
  const combined = code && msg ? `${code}：${msg}` : code || msg || "未知错误";
  return maskKey(combined, apiKey);
}

function buildBailianRunTask(taskId: string, hotWords: readonly string[]): string {
  const parameters: Record<string, unknown> = {
    format: "pcm",
    sample_rate: STT_SAMPLE_RATE,
    vad_model: "near_meeting_16k",
    language_hints: ["zh", "ja"],
    heartbeat: true,
  };
  if (hotWords.length > 0) {
    const vocabulary = buildBailianVocabulary(hotWords);
    if (Object.keys(vocabulary).length > 0) {
      parameters.vocabulary = vocabulary;
    }
  }
  return JSON.stringify({
    header: { action: "run-task", task_id: taskId, streaming: "duplex" },
    payload: {
      task_group: "audio",
      task: "asr",
      function: "recognition",
      model: BAILIAN_STT_MODEL,
      parameters,
      input: {},
    },
  });
}

function buildBailianFinishTask(taskId: string): string {
  return JSON.stringify({
    header: { action: "finish-task", task_id: taskId, streaming: "duplex" },
    payload: { input: {} },
  });
}

async function resolveFetch(fetchImpl?: typeof fetch): Promise<typeof fetch> {
  if (fetchImpl) return fetchImpl;
  try {
    const mod = await import("expo/fetch");
    if (typeof mod.fetch === "function") {
      return mod.fetch as unknown as typeof fetch;
    }
  } catch {
    // Fallback to global fetch in Node / Vitest.
  }
  return globalThis.fetch;
}

function createAbortError(): Error {
  return Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function openBailianTaskOnRegion(
  WsCtor: RNWebSocketConstructor,
  apiKey: string,
  region: BailianRegion,
  hotWords: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ws: WebSocket; taskId: string; region: BailianRegion }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
      return;
    }

    const taskId = generateTaskId();
    let settled = false;
    let ws: WebSocket;

    try {
      ws = new WsCtor(BAILIAN_REGION_URLS[region], undefined, {
        headers: { Authorization: `bearer ${apiKey}` },
      });
    } catch (err) {
      reject(
        new LlmClientError(
          `无法连接阿里云百炼（${BAILIAN_REGION_LABELS[region]}）：${maskKey(
            err instanceof Error ? err.message : String(err),
            apiKey,
          )}`,
          502,
          "network",
        ),
      );
      return;
    }

    const cleanupStartup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupStartup();
      try {
        ws.close();
      } catch {
        // Ignore close failures on half-open sockets.
      }
      reject(err);
    };

    const onAbort = () => {
      fail(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(
        new LlmClientError(
          `连接阿里云百炼（${BAILIAN_REGION_LABELS[region]}）超时`,
          504,
          "network",
        ),
      );
    }, timeoutMs);

    ws.onopen = () => {
      try {
        ws.send(buildBailianRunTask(taskId, hotWords));
      } catch (err) {
        fail(
          new LlmClientError(
            `发送阿里云百炼任务失败：${maskKey(
              err instanceof Error ? err.message : String(err),
              apiKey,
            )}`,
            502,
            "network",
          ),
        );
      }
    };

    ws.onmessage = (event) => {
      const payload = parseJsonMessage(event.data);
      const header =
        payload && typeof payload.header === "object" && payload.header !== null
          ? (payload.header as Record<string, unknown>)
          : null;
      const evName = header?.event;
      if (evName === "task-started") {
        if (settled) return;
        settled = true;
        cleanupStartup();
        resolve({ ws, taskId, region });
      } else if (evName === "task-failed") {
        const reason = formatBailianFailure(header ?? {}, apiKey);
        fail(
          new LlmClientError(
            `阿里云百炼启动不了 ${BAILIAN_STT_MODEL} 识别任务（${reason}）`,
            422,
            "own_key",
          ),
        );
      }
    };

    ws.onerror = (ev) => {
      const message =
        ev && typeof ev === "object" && "message" in ev && typeof (ev as { message?: unknown }).message === "string"
          ? maskKey((ev as { message: string }).message, apiKey)
          : "";
      fail(
        new LlmClientError(
          message
            ? `阿里云百炼（${BAILIAN_REGION_LABELS[region]}）拒绝了连接：${message}`
            : `阿里云百炼（${BAILIAN_REGION_LABELS[region]}）连接失败，请检查密钥与地域`,
          422,
          "own_key",
        ),
      );
    };

    ws.onclose = (ev) => {
      const code = ev && typeof ev === "object" && "code" in ev ? (ev as { code?: number }).code : undefined;
      fail(
        new LlmClientError(
          code
            ? `阿里云百炼（${BAILIAN_REGION_LABELS[region]}）关闭了连接（${code}），请检查密钥`
            : `阿里云百炼（${BAILIAN_REGION_LABELS[region]}）关闭了连接，请检查密钥`,
          422,
          "own_key",
        ),
      );
    };
  });
}

async function connectBailianStt(opts: ConnectLocalSttOptions): Promise<LocalSttSession> {
  if (opts.signal?.aborted) {
    throw createAbortError();
  }
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new LlmClientError("请先在「设置 → 自带密钥」填写阿里云百炼 API Key", 422, "own_key");
  }
  const WsCtor = (opts.WebSocketImpl ?? WebSocket) as unknown as RNWebSocketConstructor;
  const regions: BailianRegion[] = opts.region ? [opts.region] : ["beijing", "singapore"];

  let started: { ws: WebSocket; taskId: string; region: BailianRegion } | null = null;
  let lastError: Error | null = null;
  for (const region of regions) {
    if (opts.signal?.aborted) {
      throw createAbortError();
    }
    try {
      started = await openBailianTaskOnRegion(
        WsCtor,
        apiKey,
        region,
        opts.hotWords,
        BAILIAN_START_TIMEOUT_MS,
        opts.signal,
      );
      break;
    } catch (err) {
      if (isAbortError(err, opts.signal)) {
        throw err instanceof Error ? err : createAbortError();
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (!started) {
    throw lastError ?? new LlmClientError("无法连接阿里云百炼语音识别", 422, "own_key");
  }

  if (opts.signal?.aborted) {
    try {
      started.ws.close();
    } catch {
      // Ignore close errors.
    }
    throw createAbortError();
  }

  const { ws, taskId } = started;
  const { callbacks } = opts;

  let closing = false;
  let closed = false;
  let closeNotified = false;
  let finishSent = false;
  let muted = false;
  let speaking = false;
  let held: Uint8Array = new Uint8Array(0);
  let lastSentAt = Date.now();
  let resolveFinished: (() => void) | null = null;
  const finishedPromise = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const notifyCloseOnce = () => {
    if (closeNotified) return;
    closeNotified = true;
    callbacks.onClose();
  };

  const endUtterance = () => {
    if (!speaking) return;
    speaking = false;
    callbacks.onSpeechEnd();
  };

  const sendPacket = (packet: Uint8Array) => {
    if (closing || closed || finishSent || ws.readyState !== 1) return;
    try {
      ws.send(toArrayBuffer(packet));
      lastSentAt = Date.now();
    } catch {
      // Errors will be surfaced via ws.onerror / ws.onclose.
    }
  };

  // DashScope terminates tasks silent for 23s; send 100 ms (3200 B) of zero-padded PCM every 1.0 s.
  const keepaliveTimer = setInterval(() => {
    if (closing || closed || finishSent || ws.readyState !== 1) return;
    if (Date.now() - lastSentAt < BAILIAN_KEEPALIVE_MS - 50) return;
    const packet = new Uint8Array(BAILIAN_PACKET_BYTES);
    if (held.byteLength > 0) {
      const len = Math.min(held.byteLength, BAILIAN_PACKET_BYTES);
      packet.set(held.subarray(0, len), 0);
      held = held.byteLength > len ? held.subarray(len) : new Uint8Array(0);
    }
    sendPacket(packet);
  }, BAILIAN_KEEPALIVE_MS);

  ws.onmessage = (event) => {
    if (closed) return;
    const data = parseJsonMessage(event.data);
    if (!data) return;
    const header =
      typeof data.header === "object" && data.header !== null
        ? (data.header as Record<string, unknown>)
        : {};
    const evName = header.event;

    if (evName === "task-finished") {
      endUtterance();
      resolveFinished?.();
      return;
    }

    if (evName === "task-failed") {
      endUtterance();
      resolveFinished?.();
      if (!closing) {
        callbacks.onError(
          new LlmClientError(
            `阿里云百炼识别任务失败：${formatBailianFailure(header, apiKey)}`,
            422,
            "own_key",
          ),
        );
      }
      return;
    }

    if (closing) return;

    if (evName === "result-generated") {
      const payload =
        typeof data.payload === "object" && data.payload !== null
          ? (data.payload as Record<string, unknown>)
          : null;
      const output =
        payload && typeof payload.output === "object" && payload.output !== null
          ? (payload.output as Record<string, unknown>)
          : null;
      const sentence =
        output && typeof output.sentence === "object" && output.sentence !== null
          ? (output.sentence as Record<string, unknown>)
          : null;
      if (!sentence) return;
      if (sentence.heartbeat === true) return;

      const text = typeof sentence.text === "string" ? sentence.text : "";
      const isEnd = sentence.sentence_end === true;

      if (isEnd) {
        if (hasWords(text)) {
          if (!speaking) {
            speaking = true;
            callbacks.onSpeechStart();
          }
          callbacks.onFinal(text);
        }
        endUtterance();
      } else if (hasWords(text)) {
        if (!speaking) {
          speaking = true;
          callbacks.onSpeechStart();
        }
        callbacks.onInterim(text);
      }
    }
  };

  ws.onerror = () => {
    if (closing || closed) {
      resolveFinished?.();
      return;
    }
    endUtterance();
    resolveFinished?.();
    callbacks.onError(new LlmClientError("阿里云百炼语音识别连接异常中断", 502, "network"));
  };

  ws.onclose = () => {
    clearInterval(keepaliveTimer);
    endUtterance();
    resolveFinished?.();
    notifyCloseOnce();
  };

  const flushAndFinishTask = () => {
    if (finishSent || ws.readyState !== 1) return;
    finishSent = true;
    clearInterval(keepaliveTimer);
    try {
      if (held.byteLength > 0) {
        ws.send(toArrayBuffer(held));
        held = new Uint8Array(0);
      }
      ws.send(buildBailianFinishTask(taskId));
    } catch {
      resolveFinished?.();
    }
  };

  return {
    sendPcm(int16Bytes: Uint8Array): void {
      if (closing || closed || finishSent || muted || int16Bytes.byteLength === 0) return;
      held = concatBytes(held, int16Bytes);
      while (held.byteLength >= BAILIAN_PACKET_BYTES) {
        const packet = held.subarray(0, BAILIAN_PACKET_BYTES);
        held = held.subarray(BAILIAN_PACKET_BYTES);
        sendPacket(packet);
      }
    },
    setMuted(nextMuted: boolean): void {
      muted = nextMuted;
      if (muted) {
        held = new Uint8Array(0);
      }
    },
    finalize(): void {
      if (closing || closed) return;
      flushAndFinishTask();
    },
    async close(): Promise<void> {
      if (closing || closed) return;
      closing = true;
      clearInterval(keepaliveTimer);
      if (ws.readyState === 1) {
        flushAndFinishTask();
        let waitTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          finishedPromise,
          new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, BAILIAN_FINISH_TIMEOUT_MS);
          }),
        ]);
        if (waitTimer) clearTimeout(waitTimer);
      }
      closed = true;
      try {
        ws.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
      endUtterance();
      notifyCloseOnce();
    },
  };
}

function connectSonioxStt(opts: ConnectLocalSttOptions): Promise<LocalSttSession> {
  if (opts.signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    return Promise.reject(
      new LlmClientError("请先在「设置 → 自带密钥」填写 Soniox API Key", 422, "own_key"),
    );
  }

  const WsCtor = opts.WebSocketImpl ?? WebSocket;
  const { callbacks, signal } = opts;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    let opened = false;
    let settled = false;
    let closed = false;
    let closeNotified = false;
    let muted = false;
    let speaking = false;
    let finalBuffer = "";
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let ws: WebSocket;

    try {
      ws = new WsCtor(SONIOX_WS_URL);
    } catch (err) {
      reject(
        new LlmClientError(
          `无法连接 Soniox：${maskKey(err instanceof Error ? err.message : String(err), apiKey)}`,
          502,
          "network",
        ),
      );
      return;
    }

    const cleanupHandshake = () => {
      clearTimeout(connectTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const failHandshake = (err: Error) => {
      if (settled || opened) return;
      settled = true;
      closed = true;
      cleanupHandshake();
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
      reject(err);
    };

    const onAbort = () => {
      failHandshake(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const connectTimer = setTimeout(() => {
      failHandshake(new LlmClientError("连接 Soniox 语音识别超时，请检查网络", 504, "network"));
    }, SONIOX_CONNECT_TIMEOUT_MS);

    const notifyCloseOnce = () => {
      if (closeNotified) return;
      closeNotified = true;
      callbacks.onClose();
    };

    const endUtterance = () => {
      if (!speaking) return;
      speaking = false;
      callbacks.onSpeechEnd();
    };

    const startUtterance = () => {
      if (speaking) return;
      speaking = true;
      callbacks.onSpeechStart();
    };

    const session: LocalSttSession = {
      sendPcm(int16Bytes: Uint8Array): void {
        if (closed || muted || ws.readyState !== 1 || int16Bytes.byteLength === 0) return;
        try {
          ws.send(toArrayBuffer(int16Bytes));
        } catch {
          // Handled via ws.onerror / ws.onclose.
        }
      },
      setMuted(nextMuted: boolean): void {
        muted = nextMuted;
      },
      finalize(): void {
        if (closed || ws.readyState !== 1) return;
        try {
          ws.send(JSON.stringify({ type: "finalize" }));
        } catch {
          // Ignore send errors on closing socket.
        }
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        cleanupHandshake();
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        if (ws.readyState === 1) {
          try {
            ws.send("");
          } catch {
            // Ignore EOS send error.
          }
        }
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
        endUtterance();
        notifyCloseOnce();
      },
    };

    ws.onopen = () => {
      if (closed || settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      cleanupHandshake();

      const startConfig: Record<string, unknown> = {
        api_key: apiKey,
        model: SONIOX_STT_MODEL,
        audio_format: "pcm_s16le",
        sample_rate: STT_SAMPLE_RATE,
        num_channels: 1,
        enable_endpoint_detection: true,
        language_hints: ["zh", "ja"],
      };
      if (opts.hotWords.length > 0) {
        startConfig.context = { terms: [...opts.hotWords] };
      }

      try {
        ws.send(JSON.stringify(startConfig));
      } catch (err) {
        failHandshake(
          new LlmClientError(
            `发送 Soniox 初始化配置失败：${maskKey(
              err instanceof Error ? err.message : String(err),
              apiKey,
            )}`,
            502,
            "network",
          ),
        );
        return;
      }

      keepaliveTimer = setInterval(() => {
        if (closed || ws.readyState !== 1) return;
        try {
          ws.send(JSON.stringify({ type: "keepalive" }));
        } catch {
          // Ignore keepalive failure; socket close will notify.
        }
      }, SONIOX_KEEPALIVE_MS);

      opened = true;
      settled = true;
      resolve(session);
    };

    ws.onmessage = (event) => {
      if (closed) return;
      const msg = parseJsonMessage(event.data);
      if (!msg) return;

      const errCode = msg.error_code;
      const errMessage = typeof msg.error_message === "string" ? msg.error_message : "";
      if (errCode !== undefined || errMessage) {
        const numericCode = typeof errCode === "number" ? errCode : Number(errCode);
        const detail = maskKey(errMessage || String(errCode), apiKey);
        const err =
          numericCode === 401 || numericCode === 402 || numericCode === 403
            ? new LlmClientError(`Soniox 密钥无效或额度不足：${detail}`, 422, "own_key")
            : numericCode === 429
              ? new LlmClientError(`Soniox 触发限流：${detail}`, 429, "rate_limit")
              : new LlmClientError(`Soniox 语音识别出错：${detail}`, 502, "upstream");
        endUtterance();
        callbacks.onError(err);
        return;
      }

      if (Array.isArray(msg.tokens)) {
        let nonFinal = "";
        for (const rawToken of msg.tokens) {
          if (!rawToken || typeof rawToken !== "object") continue;
          const token = rawToken as { text?: unknown; is_final?: unknown };
          const text = typeof token.text === "string" ? token.text : "";
          if (!text) continue;

          if (text === "<end>" || text === "<fin>") {
            const committed = finalBuffer.trim();
            finalBuffer = "";
            nonFinal = "";
            if (hasWords(committed)) {
              startUtterance();
              callbacks.onFinal(committed);
            }
            endUtterance();
            continue;
          }

          if (token.is_final === true) {
            finalBuffer += text;
          } else {
            nonFinal += text;
          }
        }

        const combined = (finalBuffer + nonFinal).trim();
        if (hasWords(combined)) {
          startUtterance();
          callbacks.onInterim(combined);
        }
      }

      if (msg.finished === true) {
        if (hasWords(finalBuffer)) {
          startUtterance();
          callbacks.onFinal(finalBuffer.trim());
        }
        finalBuffer = "";
        endUtterance();
      }
    };

    ws.onerror = () => {
      cleanupHandshake();
      if (!opened) {
        failHandshake(new LlmClientError("无法连接 Soniox 语音识别，请检查网络或密钥", 502, "network"));
        return;
      }
      if (closed) return;
      endUtterance();
      callbacks.onError(new LlmClientError("Soniox 语音识别连接异常中断", 502, "network"));
    };

    ws.onclose = () => {
      cleanupHandshake();
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (!opened) {
        failHandshake(new LlmClientError("Soniox 语音识别连接已关闭，请检查密钥", 422, "own_key"));
        return;
      }
      endUtterance();
      notifyCloseOnce();
    };
  });
}

/** Opens a unified local realtime streaming STT session (Alibaba Cloud Bailian or Soniox). */
export async function connectLocalStt(opts: ConnectLocalSttOptions): Promise<LocalSttSession> {
  if (opts.provider === "bailian") {
    return connectBailianStt(opts);
  }
  return connectSonioxStt(opts);
}

/**
 * Probes an Alibaba Cloud Model Studio (Bailian) API key by trying Beijing then Singapore:
 * sends `run-task`, waits for `task-started`, and immediately sends `finish-task` without audio
 * (zero credit spent). Returns the working region within a 15 s total timeout.
 */
export async function checkBailianSttKey(
  apiKey: string,
  signal?: AbortSignal,
  WebSocketImpl?: typeof WebSocket,
): Promise<{ region: "beijing" | "singapore" }> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new LlmClientError("请先填写阿里云百炼 API Key", 422, "own_key");
  }

  const WsCtor = (WebSocketImpl ?? WebSocket) as unknown as RNWebSocketConstructor;
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const deadline = Date.now() + BAILIAN_CHECK_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, BAILIAN_CHECK_TIMEOUT_MS);

  const regions: BailianRegion[] = ["beijing", "singapore"];
  let lastError: Error | null = null;

  try {
    for (const region of regions) {
      const remaining = Math.max(1000, deadline - Date.now());
      try {
        const { ws, taskId } = await openBailianTaskOnRegion(
          WsCtor,
          trimmedKey,
          region,
          [],
          remaining,
          controller.signal,
        );
        try {
          if (ws.readyState === 1) {
            ws.send(buildBailianFinishTask(taskId));
          }
        } catch {
          // Key already verified; finishing cleanly is best-effort.
        }
        try {
          ws.close();
        } catch {
          // Ignore close error.
        }
        return { region };
      } catch (err) {
        if (timedOut) {
          throw new LlmClientError("校验阿里云百炼密钥超时，请检查网络", 504, "network");
        }
        if (isAbortError(err, signal)) throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }

  throw (
    lastError ??
    new LlmClientError("key 无效，北京、新加坡地域都不接受，请检查阿里云百炼密钥", 422, "own_key")
  );
}

/** Validates a Soniox API key at zero cost via `GET https://api.soniox.com/v1/models`. */
export async function checkSonioxSttKey(
  apiKey: string,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<{ ok: true }> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new LlmClientError("请先填写 Soniox API Key", 422, "own_key");
  }

  const fetchFn = await resolveFetch(fetchImpl);
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, SONIOX_CHECK_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetchFn(SONIOX_MODELS_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${trimmedKey}`,
      },
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new LlmClientError("校验 Soniox 密钥超时，请检查网络", 504, "network");
    }
    if (isAbortError(err, signal)) throw err;
    throw new LlmClientError("无法连接到 Soniox，请检查网络", 502, "network");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) {
      throw new LlmClientError("Soniox 密钥无效或权限不足，请检查设置", 422, "own_key");
    }
    if (res.status === 429) {
      throw new LlmClientError("Soniox 触发限流，请稍后再试", 429, "rate_limit");
    }
    const detail = maskKey(errText.trim(), trimmedKey);
    if (res.status >= 400 && res.status < 500) {
      throw new LlmClientError(
        detail ? `Soniox 拒绝了请求（${res.status}）：${detail}` : `Soniox 拒绝了请求（${res.status}）`,
        422,
        "own_key",
      );
    }
    throw new LlmClientError(
      detail ? `Soniox 服务暂时不可用（${res.status}）：${detail}` : `Soniox 服务暂时不可用（${res.status}）`,
      502,
      "upstream",
    );
  }

  return { ok: true };
}
