// Pure local direct realtime voice call driver for desktop browser preview (`!isNativeWebView()`).
//
// Pipeline:
//   Microphone (`@/lib/microphone`, browser AEC/NS/AGC)
//     -> AudioWorklet (Blob URL, fallback ScriptProcessorNode) -> 16 kHz Int16LE PCM (3200 B chunks)
//     -> Vite dev WS proxy (`/__local_stt`) -> Bailian / Soniox realtime STT
//     -> `POST /api/conversations/:id/turns` (SSE via `readServerSentEvents`)
//     -> Concurrent prefetch `POST /api/local/dev-tts` -> Ordered AudioBufferSourceNode playback
//     -> Direct Web Audio output (`playbackCtx.destination`, with optional 300-3400 Hz phone-line
//        filter chain matching `CharacterVoice` so browser autoplay never mutes her voice).

import {
  ApiError,
  api,
  json,
  type CallEvent,
  type Character,
  type ConversationEvent,
  type LatestConversation,
  type ListedConversation,
  type TurnEvent,
} from "@/lib/api";
import { readServerSentEvents } from "@/lib/apiTransport";
import type { CallPreferences } from "@/lib/callPreferences";
import {
  callOwnKeys,
  localOwnKeys,
  readAloudModel,
  turnOwnKeys,
} from "@/lib/localOwnKeys";
import { Microphone, type MicInUse } from "@/lib/microphone";

import {
  buildCallTurnOwnKeys,
  downsampleFloat32ToInt16Pcm,
  ENDED_DRAIN_TIMEOUT_MS,
  isAbortError,
  OrderedBrowserTtsQueue,
  PcmChunker,
  pcmInt16ChunksToAudioBuffer,
  pcmSampleRateForCallQuality,
  sampleRateForCallQuality,
  STT_CHUNK_BYTES,
  STT_TARGET_SAMPLE_RATE,
  TurnSegmentTracker,
  type TrackableTurnEvent,
} from "./browserLocalCallCore";
import type { Call, CallHandlers } from "./call.webview";

export * from "./browserLocalCallCore";

const STT_HANDSHAKE_TIMEOUT_MS = 15_000;

interface SttProxyMessage {
  type: string;
  text?: string;
  message?: string;
  code?: string;
}

type TurnStreamEvent =
  | TurnEvent
  | CallEvent
  | Extract<TrackableTurnEvent, { type: "segment" }>
  | {
      type: "call-hang-up";
      reason: "she_hung_up" | "cooldown";
      event: ConversationEvent;
      cooldown_until?: string | null;
    };

const CAPTURE_WORKLET_CODE = `
class LocalPcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel && channel.length > 0) {
      const copy = new Float32Array(channel.length);
      copy.set(channel);
      this.port.postMessage(copy.buffer, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor("local-pcm-capture", LocalPcmCaptureProcessor);
`;

const PHONE_BAND = { low: 300, high: 3400 } as const;

/** Builds the same 24 dB/oct 300-3400 Hz phone-line filter + compressor chain as `CharacterVoice`. */
function buildPhoneLineOutput(
  ctx: AudioContext,
  destination: AudioNode,
): { input: AudioNode; nodes: AudioNode[] } {
  const edges: [BiquadFilterType, number][] = [
    ["highpass", PHONE_BAND.low],
    ["highpass", PHONE_BAND.low],
    ["lowpass", PHONE_BAND.high],
    ["lowpass", PHONE_BAND.high],
  ];
  const nodes: AudioNode[] = [];
  let prev: AudioNode | null = null;
  let first: AudioNode | null = null;

  for (const [type, frequency] of edges) {
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = frequency;
    filter.Q.value = Math.SQRT1_2;
    nodes.push(filter);
    if (!first) first = filter;
    if (prev) prev.connect(filter);
    prev = filter;
  }

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -24;
  compressor.knee.value = 12;
  compressor.ratio.value = 3;
  compressor.attack.value = 0.005;
  compressor.release.value = 0.2;
  nodes.push(compressor);
  prev!.connect(compressor);
  compressor.connect(destination);

  return { input: first!, nodes };
}

function createBrowserAudioContext(): AudioContext {
  const win = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = win.AudioContext ?? win.webkitAudioContext;
  if (!Ctor) {
    throw new Error("当前浏览器不支持 Web Audio API");
  }
  return new Ctor();
}

async function resolveConversationCharacterId(conversationId: string): Promise<string> {
  try {
    const latest = await json<LatestConversation[]>(await api("/api/conversations/latest"));
    const match = latest.find((item) => item.conversation_id === conversationId);
    if (match?.character_id) {
      return match.character_id;
    }
  } catch {
    // Fall through to character-scoped lookup.
  }

  const candidateIds: string[] = [];
  if (typeof window !== "undefined") {
    const pathMatch = /^\/conversations\/([^/?#]+)/.exec(window.location.pathname);
    if (pathMatch) {
      try {
        candidateIds.push(decodeURIComponent(pathMatch[1]));
      } catch {
        candidateIds.push(pathMatch[1]);
      }
    }
  }

  const seen = new Set<string>();
  const probeCharacter = async (characterId: string): Promise<string | null> => {
    if (!characterId || seen.has(characterId)) return null;
    seen.add(characterId);
    try {
      const list = await json<ListedConversation[]>(
        await api(`/api/conversations?character_id=${encodeURIComponent(characterId)}`),
      );
      if (list.some((conv) => conv.id === conversationId)) {
        return characterId;
      }
    } catch {
      // Ignore individual character lookup errors.
    }
    return null;
  };

  for (const id of candidateIds) {
    const found = await probeCharacter(id);
    if (found) return found;
  }

  try {
    const characters = await json<Character[]>(await api("/api/characters"));
    for (const character of characters) {
      const found = await probeCharacter(character.id);
      if (found) return found;
    }
  } catch {
    // Ignore catalog lookup error.
  }

  throw new ApiError("找不到当前对话对应的角色", 404);
}

/**
 * Starts a pure local realtime voice call in desktop browser preview (`http://localhost:*`),
 * matching `frontend/src/lib/call.ts`'s `Call` & `CallHandlers` contract 1:1.
 */
export async function startBrowserLocalCall(
  conversationId: string,
  preferences: CallPreferences,
  handlers: CallHandlers,
  userId: string,
): Promise<Call> {
  // 1. Validate required own keys before requesting microphone or opening sockets.
  const { ownKeys } = callOwnKeys(userId);
  if (
    !ownKeys?.llm?.api_key?.trim() ||
    !ownKeys.llm.base_url.trim() ||
    !ownKeys.llm.model.trim()
  ) {
    throw new ApiError("请先在「设置 → 自带密钥」填写对话模型（LLM）API Key", 422, {
      code: "own_key",
    });
  }

  const sttKey = ownKeys.stt;
  if (!sttKey?.api_key?.trim()) {
    throw new ApiError("纯本地通话需要先在「设置 → 自带密钥」填写语音识别（STT）API Key", 422, {
      code: "own_key",
    });
  }

  const initialTtsKey = ownKeys.tts;
  if (!preferences.muted && !initialTtsKey?.api_key?.trim()) {
    throw new ApiError(
      "纯本地通话需要先在「设置 → 自带密钥」填写语音合成（Fish Audio）API Key，或开启「只看文字」",
      422,
      { code: "own_key" },
    );
  }

  // Create playback AudioContext synchronously inside the user's click gesture so autoplay policy
  // never leaves it suspended after async setup awaits.
  let playbackCtx: AudioContext | null = null;
  try {
    playbackCtx = createBrowserAudioContext();
    if (playbackCtx.state === "suspended") {
      void playbackCtx.resume().catch(() => {});
    }
  } catch {
    playbackCtx = null;
  }

  // 2. Resolve conversation's character and verify she is not cooling down.
  const characterId = await resolveConversationCharacterId(conversationId);
  try {
    const affinity = await json<{ cooldown_until?: string | null }>(
      await api(`/api/characters/${encodeURIComponent(characterId)}/affinity`),
    );
    if (typeof affinity?.cooldown_until === "string" && affinity.cooldown_until) {
      throw new ApiError("她现在不想说话", 409, { cooldownUntil: affinity.cooldown_until });
    }
  } catch (err) {
    if (err instanceof ApiError && err.cooldownUntil !== null) {
      if (playbackCtx && playbackCtx.state !== "closed") {
        void playbackCtx.close().catch(() => {});
      }
      throw err;
    }
  }

  // 3. Open browser microphone (reuses upstream AEC/NS/AGC + device switching + unplug handling).
  let microphone: Microphone;
  try {
    microphone = await Microphone.open(preferences.micId);
  } catch (err) {
    if (playbackCtx && playbackCtx.state !== "closed") {
      void playbackCtx.close().catch(() => {});
    }
    throw err;
  }
  handlers.onMicOpen();

  let closed = false;
  let hungUp = false;
  let micEnabled = true;
  let textOnly = preferences.muted;
  let replyCounter = 0;
  let connectedAtMs: number | null = null;
  let callRecorded = false;
  let activeTurnAbort: AbortController | null = null;
  let sttWs: WebSocket | null = null;
  let captureCtx: AudioContext | null = null;
  let captureSource: MediaStreamAudioSourceNode | null = null;
  let captureProcessor: AudioNode | null = null;
  let captureSilentGain: GainNode | null = null;
  let outputGain: GainNode | null = null;
  let outputFilterNodes: AudioNode[] = [];
  let ttsQueue: OrderedBrowserTtsQueue<AudioBuffer> | null = null;
  const chunker = new PcmChunker(STT_CHUNK_BYTES);

  const recordCallIfConnected = (): void => {
    if (callRecorded || connectedAtMs === null) return;
    callRecorded = true;
    const elapsedSeconds = Math.max(0, Math.round((Date.now() - connectedAtMs) / 1000));
    if (elapsedSeconds < 1) return;
    const startedAt = new Date(connectedAtMs).toISOString();
    void api("/api/local/call/record", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversation_id: conversationId,
        character_id: characterId,
        elapsed_seconds: elapsedSeconds,
        started_at: startedAt,
      }),
      keepalive: true,
    }).catch(() => {});
  };

  const cleanup = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    recordCallIfConnected();

    if (activeTurnAbort) {
      try {
        activeTurnAbort.abort();
      } catch {
        // Ignore abort errors.
      }
      activeTurnAbort = null;
    }

    const activeQueue = ttsQueue;
    ttsQueue = null;
    activeQueue?.dispose();

    const ws = sttWs;
    sttWs = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "close" }));
        }
      } catch {
        // Ignore close message send failure.
      }
      try {
        ws.close();
      } catch {
        // Ignore socket close failure.
      }
    }

    if (captureSource) {
      try {
        captureSource.disconnect();
      } catch {
        // Ignore disconnect error.
      }
      captureSource = null;
    }
    if (captureProcessor) {
      try {
        if ("port" in captureProcessor) {
          (captureProcessor as AudioWorkletNode).port.onmessage = null;
        }
        if ("onaudioprocess" in captureProcessor) {
          (captureProcessor as ScriptProcessorNode).onaudioprocess = null;
        }
        captureProcessor.disconnect();
      } catch {
        // Ignore processor disconnect error.
      }
      captureProcessor = null;
    }
    if (captureSilentGain) {
      try {
        captureSilentGain.disconnect();
      } catch {
        // Ignore gain disconnect error.
      }
      captureSilentGain = null;
    }
    if (captureCtx) {
      const ctx = captureCtx;
      captureCtx = null;
      if (ctx.state !== "closed") {
        await ctx.close().catch(() => {});
      }
    }

    if (outputFilterNodes.length > 0) {
      for (const node of outputFilterNodes) {
        try {
          node.disconnect();
        } catch {
          // Ignore filter disconnect errors.
        }
      }
      outputFilterNodes = [];
    }
    if (outputGain) {
      try {
        outputGain.disconnect();
      } catch {
        // Ignore output gain disconnect error.
      }
      outputGain = null;
    }
    if (playbackCtx) {
      const ctx = playbackCtx;
      playbackCtx = null;
      if (ctx.state !== "closed") {
        await ctx.close().catch(() => {});
      }
    }

    microphone.onTrackChange = null;
    microphone.onLost = null;
    await microphone.disconnect().catch(() => {});
  };

  const failAndDrop = (
    reason: "own_key" | "dropped" | "she_hung_up" | "cooldown",
    message: string,
    cooldownUntil?: string | null,
    event?: ConversationEvent | null,
  ) => {
    if (hungUp || closed) return;
    hungUp = true;
    handlers.onEvent({
      type: "ended",
      reason,
      message,
      counts: false,
      ...(event ? { event } : {}),
      ...(cooldownUntil ? { cooldown_until: cooldownUntil } : {}),
    });
    void cleanup().finally(() => {
      handlers.onDropped();
    });
  };

  const interruptTurnAndPlayback = () => {
    if (activeTurnAbort) {
      try {
        activeTurnAbort.abort();
      } catch {
        // Ignore abort errors.
      }
      activeTurnAbort = null;
    }
    ttsQueue?.interrupt();
  };

  const dispatchTurn = async (rawText: string): Promise<void> => {
    const trimmed = rawText.trim();
    if (!trimmed || hungUp || closed) return;

    handlers.onHearing("");
    interruptTurnAndPlayback();

    const controller = new AbortController();
    activeTurnAbort = controller;
    const myReply = ++replyCounter;
    const latestKeys = localOwnKeys(userId);
    const turnKeys = buildCallTurnOwnKeys(latestKeys) ?? turnOwnKeys(userId);

    const tracker = new TurnSegmentTracker((segIndex, spokenJa) => {
      if (controller.signal.aborted || hungUp || closed) return;
      ttsQueue?.enqueueSegment(myReply, segIndex, spokenJa);
    });

    try {
      const res = await api("/api/local/call/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversation_id: conversationId,
          text: trimmed,
          reply: myReply,
          own_keys: turnKeys,
          read_aloud_model: readAloudModel(userId),
        }),
        signal: controller.signal,
      });

      for await (const rawEvent of readServerSentEvents<TurnStreamEvent>(res, json)) {
        if (controller.signal.aborted || hungUp || closed) break;

        tracker.feed(rawEvent as TrackableTurnEvent);

        if (rawEvent.type === "segment") {
          continue;
        }
        if (rawEvent.type === "call-hang-up") {
          await ttsQueue?.waitForIdle(ENDED_DRAIN_TIMEOUT_MS);
          if (!hungUp && !closed) {
            failAndDrop(
              rawEvent.reason,
              "",
              rawEvent.cooldown_until ?? null,
              rawEvent.event,
            );
          }
          break;
        }
        if (rawEvent.type === "user") {
          handlers.onEvent({ type: "user", text: rawEvent.text, reply: myReply });
          continue;
        }
        if (rawEvent.type === "photo") {
          handlers.onEvent({ ...rawEvent, reply: myReply });
          continue;
        }
        if (rawEvent.type === "error") {
          if (rawEvent.code === "own_key") {
            failAndDrop("own_key", rawEvent.message);
            break;
          }
          handlers.onEvent(rawEvent);
          continue;
        }
        if (rawEvent.type === "done") {
          handlers.onEvent(rawEvent);
          if (rawEvent.ended) {
            await ttsQueue?.waitForIdle(ENDED_DRAIN_TIMEOUT_MS);
            if (!hungUp && !closed) {
              const cooldownUntil = rawEvent.affinity?.cooldown_until ?? null;
              failAndDrop(
                cooldownUntil ? "cooldown" : "she_hung_up",
                "",
                cooldownUntil,
                rawEvent.ended,
              );
            }
          }
          continue;
        }
        handlers.onEvent(rawEvent as CallEvent);
      }
    } catch (err) {
      if (controller.signal.aborted || hungUp || closed || isAbortError(err, controller.signal)) {
        return;
      }
      if (err instanceof ApiError) {
        if (err.cooldownUntil !== null) {
          failAndDrop("cooldown", err.message, err.cooldownUntil);
          return;
        }
        if (err.code === "own_key") {
          failAndDrop("own_key", err.message);
          return;
        }
        handlers.onEvent({ type: "error", message: err.message });
        return;
      }
      handlers.onEvent({
        type: "error",
        message: err instanceof Error ? err.message : "角色暂时无法回复，请稍后再试。",
      });
    } finally {
      if (activeTurnAbort === controller) {
        activeTurnAbort = null;
      }
    }
  };

  try {
    // 4. Connect to Vite's local realtime STT WebSocket proxy and wait for `ready`.
    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProtocol}//${window.location.host}/__local_stt`;

    const ws = await new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(wsUrl);
      sttWs = socket;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new ApiError("连接本地语音识别代理超时，请确认开发服务器正常运行", 504));
      }, STT_HANDSHAKE_TIMEOUT_MS);

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      socket.onopen = () => {
        try {
          socket.send(
            JSON.stringify({
              type: "start",
              characterId,
              provider: sttKey.provider,
              apiKey: sttKey.api_key,
              region: sttKey.region ?? null,
            }),
          );
        } catch (err) {
          finishReject(
            new ApiError(
              err instanceof Error ? err.message : "无法初始化本地语音识别会话",
              502,
            ),
          );
        }
      };

      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let msg: SttProxyMessage;
        try {
          msg = JSON.parse(event.data) as SttProxyMessage;
        } catch {
          return;
        }
        if (msg.type === "ready") {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(socket);
        } else if (msg.type === "error") {
          finishReject(
            new ApiError(msg.message || "语音识别连接失败", msg.code === "own_key" ? 422 : 502, {
              code: msg.code ?? null,
            }),
          );
        } else if (msg.type === "closed") {
          finishReject(
            new ApiError("语音识别连接提前关闭，请检查密钥与网络", 422, { code: "own_key" }),
          );
        }
      };

      socket.onerror = () => {
        finishReject(new ApiError("无法连接到本地语音识别代理（/__local_stt）", 502));
      };

      socket.onclose = () => {
        finishReject(new ApiError("语音识别连接在就绪前关闭", 502));
      };
    });

    // 5. Wire ongoing STT callbacks after handshake completes.
    ws.onmessage = (event) => {
      if (closed || hungUp || typeof event.data !== "string") return;
      let msg: SttProxyMessage;
      try {
        msg = JSON.parse(event.data) as SttProxyMessage;
      } catch {
        return;
      }
      switch (msg.type) {
        case "speech-start":
          if (!micEnabled) return;
          interruptTurnAndPlayback();
          handlers.onEvent({ type: "user-started-speaking" });
          break;
        case "interim":
          if (typeof msg.text === "string") {
            handlers.onHearing(msg.text);
          }
          break;
        case "speech-end":
          handlers.onEvent({ type: "user-stopped-speaking" });
          break;
        case "final":
          if (typeof msg.text === "string" && msg.text.trim()) {
            void dispatchTurn(msg.text);
          }
          break;
        case "error":
          failAndDrop(
            msg.code === "own_key" ? "own_key" : "dropped",
            msg.message || "语音识别连接异常",
          );
          break;
        case "closed":
          if (!hungUp && !closed) {
            hungUp = true;
            void cleanup().finally(() => {
              handlers.onDropped();
            });
          }
          break;
        default:
          break;
      }
    };

    ws.onerror = () => {
      failAndDrop("dropped", "语音识别连接异常中断");
    };

    ws.onclose = () => {
      if (!hungUp && !closed) {
        hungUp = true;
        void cleanup().finally(() => {
          handlers.onDropped();
        });
      }
    };

    // 6. Initialize direct playback AudioContext graph (bypassing MediaStreamDestination -> <audio>
    //    autoplay traps in desktop browsers, while preserving optional phone-line texture).
    playbackCtx ??= createBrowserAudioContext();
    if (playbackCtx.state === "suspended") {
      await playbackCtx.resume().catch(() => {});
    }
    const activePlaybackCtx = playbackCtx;
    outputGain = activePlaybackCtx.createGain();
    outputGain.gain.value = textOnly ? 0 : 1;
    outputGain.connect(activePlaybackCtx.destination);

    let playbackTarget: AudioNode = outputGain;
    if (preferences.phoneTexture) {
      const phone = buildPhoneLineOutput(activePlaybackCtx, outputGain);
      outputFilterNodes = phone.nodes;
      playbackTarget = phone.input;
    }

    const activePlaybackTarget = playbackTarget;
    const ttsSampleRate = sampleRateForCallQuality(preferences.quality);
    const ttsPcmSampleRate = pcmSampleRateForCallQuality(preferences.quality);
    const ttsWsUrl = `${wsProtocol}//${window.location.host}/__local_tts_ws`;

    const synthesizeViaWsProxy = (
      text: string,
      tts: { api_key: string; model?: string },
      signal: AbortSignal,
    ): Promise<AudioBuffer> =>
      new Promise<AudioBuffer>((resolve, reject) => {
        if (signal.aborted) {
          reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
          return;
        }
        let settled = false;
        const chunks: Uint8Array[] = [];
        const ws = new WebSocket(ttsWsUrl);
        ws.binaryType = "arraybuffer";

        const doneCleanup = () => {
          signal.removeEventListener("abort", onAbort);
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "close" }));
            }
            ws.close();
          } catch {
            // Ignore close failures.
          }
        };

        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          doneCleanup();
          reject(err);
        };

        const onAbort = () => {
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "abort" }));
            }
          } catch {
            // Ignore abort send failure.
          }
          finishReject(
            Object.assign(new Error("The operation was aborted."), { name: "AbortError" }),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });

        ws.onopen = () => {
          if (settled) return;
          try {
            ws.send(
              JSON.stringify({
                type: "synthesize",
                character_id: characterId,
                text,
                tts,
                sample_rate: ttsPcmSampleRate,
                latency: "balanced",
              }),
            );
          } catch (err) {
            finishReject(err instanceof Error ? err : new Error(String(err)));
          }
        };

        ws.onmessage = (ev) => {
          if (settled) return;
          if (ev.data instanceof ArrayBuffer) {
            if (ev.data.byteLength > 0) {
              chunks.push(new Uint8Array(ev.data));
            }
            return;
          }
          if (typeof ev.data !== "string") return;
          let msg: { type?: string; message?: string; code?: string; sample_rate?: number };
          try {
            msg = JSON.parse(ev.data) as typeof msg;
          } catch {
            return;
          }
          if (msg.type === "done") {
            if (chunks.length === 0) {
              finishReject(new Error("Fish Audio 实时语音未返回音频"));
              return;
            }
            settled = true;
            doneCleanup();
            const rate =
              typeof msg.sample_rate === "number" && msg.sample_rate > 0
                ? msg.sample_rate
                : ttsPcmSampleRate;
            resolve(pcmInt16ChunksToAudioBuffer(activePlaybackCtx, chunks, rate));
          } else if (msg.type === "error") {
            finishReject(
              new ApiError(
                msg.message || "Fish Audio 实时语音合成失败",
                msg.code === "own_key" ? 422 : 502,
                { code: msg.code ?? null },
              ),
            );
          }
        };

        ws.onerror = () => finishReject(new Error("本地流式 TTS 代理连接失败"));
        ws.onclose = () => {
          if (!settled) {
            finishReject(new Error("本地流式 TTS 代理连接提前关闭"));
          }
        };
      });

    ttsQueue = new OrderedBrowserTtsQueue<AudioBuffer>({
      textOnly,
      synthesizeAndDecode: async (text, signal) => {
        const currentTts = localOwnKeys(userId).tts ?? initialTtsKey;
        if (!currentTts?.api_key?.trim()) {
          throw new ApiError("未填写 Fish Audio 语音合成密钥", 422, { code: "own_key" });
        }
        const ttsPayload = {
          api_key: currentTts.api_key,
          ...(currentTts.model ? { model: currentTts.model } : {}),
        };
        try {
          return await synthesizeViaWsProxy(text, ttsPayload, signal);
        } catch (wsErr) {
          if (isAbortError(wsErr, signal)) throw wsErr;
          if (wsErr instanceof ApiError && wsErr.code === "own_key") throw wsErr;
          // Transparently fall back to HTTP MP3 synthesis if WS proxy is unavailable.
        }
        const res = await api("/api/local/dev-tts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            character_id: characterId,
            text,
            tts: ttsPayload,
            sample_rate: ttsSampleRate,
            latency: "balanced",
          }),
          signal,
        });
        if (!res.ok) {
          await json(res);
        }
        const audioBytes = await res.arrayBuffer();
        if (signal.aborted) {
          throw Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
        }
        return activePlaybackCtx.decodeAudioData(audioBytes.slice(0));
      },
      playBuffer: (buffer) => {
        if (activePlaybackCtx.state === "suspended") {
          void activePlaybackCtx.resume().catch(() => {});
        }
        const source = activePlaybackCtx.createBufferSource();
        source.buffer = buffer;
        source.connect(activePlaybackTarget);

        let done = false;
        let resolveEnded: (() => void) | null = null;
        const ended = new Promise<void>((resolve) => {
          resolveEnded = resolve;
        });

        const finish = () => {
          if (done) return;
          done = true;
          source.onended = null;
          try {
            source.disconnect();
          } catch {
            // Ignore disconnect errors.
          }
          resolveEnded?.();
        };

        source.onended = finish;
        source.start(0);

        return {
          stop() {
            if (done) return;
            try {
              source.stop(0);
            } catch {
              // Ignore stop errors if source already ended.
            }
            finish();
          },
          ended,
        };
      },
      onBotStartedSpeaking: () => {
        if (!hungUp && !closed) {
          handlers.onEvent({ type: "bot-started-speaking" });
        }
      },
      onBotStoppedSpeaking: () => {
        if (!hungUp && !closed) {
          handlers.onEvent({ type: "bot-stopped-speaking" });
        }
      },
      onSegmentPlaying: (reply, segment) => {
        if (!hungUp && !closed) {
          handlers.onEvent({ type: "segment-playing", reply, segment });
        }
      },
      onSegmentError: (err) => {
        if (hungUp || closed) return;
        if (err instanceof ApiError && err.code === "own_key") {
          handlers.onEvent({
            type: "error",
            message: err.message,
            code: "own_key",
          });
          return;
        }
        handlers.onEvent({
          type: "error",
          message: err.message || "语音合成失败，请检查 Fish Audio 模型或网络状态",
        });
      },
    });

    // 7. Wire microphone capture -> 16 kHz mono Int16LE PCM -> 3200 B packets -> STT WS.
    captureCtx = createBrowserAudioContext();
    if (captureCtx.state === "suspended") {
      await captureCtx.resume().catch(() => {});
    }

    const activeCaptureCtx = captureCtx;
    const onFloat32Frame = (samples: Float32Array) => {
      if (closed || hungUp || !micEnabled || !sttWs || sttWs.readyState !== WebSocket.OPEN) {
        return;
      }
      const resampled = downsampleFloat32ToInt16Pcm(
        samples,
        activeCaptureCtx.sampleRate,
        STT_TARGET_SAMPLE_RATE,
      );
      const packets = chunker.pushSamples(resampled);
      for (const packet of packets) {
        if (sttWs && sttWs.readyState === WebSocket.OPEN) {
          sttWs.send(packet);
        }
      }
    };

    captureSilentGain = activeCaptureCtx.createGain();
    captureSilentGain.gain.value = 0;
    captureSilentGain.connect(activeCaptureCtx.destination);

    let processorNode: AudioNode | null = null;
    if (activeCaptureCtx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      const workletBlob = new Blob([CAPTURE_WORKLET_CODE], {
        type: "application/javascript",
      });
      const workletUrl = URL.createObjectURL(workletBlob);
      try {
        await activeCaptureCtx.audioWorklet.addModule(workletUrl);
        const worklet = new AudioWorkletNode(activeCaptureCtx, "local-pcm-capture", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        worklet.port.onmessage = (event: MessageEvent) => {
          if (event.data instanceof ArrayBuffer) {
            onFloat32Frame(new Float32Array(event.data));
          }
        };
        processorNode = worklet;
      } catch {
        processorNode = null;
      } finally {
        URL.revokeObjectURL(workletUrl);
      }
    }

    if (!processorNode) {
      const scriptNode = activeCaptureCtx.createScriptProcessor(4096, 1, 1);
      scriptNode.onaudioprocess = (event: AudioProcessingEvent) => {
        const inputData = event.inputBuffer.getChannelData(0);
        if (inputData && inputData.length > 0) {
          onFloat32Frame(inputData);
        }
      };
      processorNode = scriptNode;
    }

    captureProcessor = processorNode;
    captureProcessor.connect(captureSilentGain);

    const attachMicTrack = (track: MediaStreamTrack | undefined) => {
      if (captureSource) {
        try {
          captureSource.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        captureSource = null;
      }
      chunker.reset();
      if (!track || !captureProcessor) return;
      captureSource = activeCaptureCtx.createMediaStreamSource(new MediaStream([track]));
      captureSource.connect(captureProcessor);
    };

    attachMicTrack(microphone.tracks().local.audio);
    microphone.onTrackChange = async (nextTrack) => {
      if (closed) return;
      attachMicTrack(nextTrack);
    };
    microphone.onLost = handlers.onMicLost;
    connectedAtMs = Date.now();
  } catch (err) {
    hungUp = true;
    await cleanup();
    throw err;
  }

  return {
    maxSeconds: null,
    exempt: true,
    sendText: (text: string) => {
      if (hungUp || closed) return;
      void dispatchTurn(text);
    },
    setTextOnly: (nextTextOnly: boolean) => {
      textOnly = nextTextOnly;
      if (outputGain) {
        outputGain.gain.value = nextTextOnly ? 0 : 1;
      }
      const hasTts = Boolean((localOwnKeys(userId).tts ?? initialTtsKey)?.api_key?.trim());
      if (!nextTextOnly && !hasTts) {
        handlers.onEvent({
          type: "error",
          message: "未填写 Fish Audio 语音合成密钥，请先在「设置 → 自带密钥」配置",
          code: "own_key",
        });
        return;
      }
      ttsQueue?.setTextOnly(nextTextOnly);
    },
    setMicEnabled: (enabled: boolean) => {
      micEnabled = enabled;
      microphone.enableMic(enabled);
      if (!enabled) {
        chunker.reset();
      }
      if (sttWs && sttWs.readyState === WebSocket.OPEN) {
        try {
          sttWs.send(JSON.stringify({ type: "mute", muted: !enabled }));
        } catch {
          // Ignore mute notification error.
        }
      }
    },
    mic: microphone.inUse,
    switchMic: (micId: string): Promise<MicInUse> => microphone.updateMic(micId),
    hangUp: async () => {
      hungUp = true;
      await cleanup();
    },
    leave: async () => {
      hungUp = true;
      await cleanup();
    },
  };
}
