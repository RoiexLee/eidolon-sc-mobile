// Pure local direct realtime voice call engine (serverless):
//
//   AudioRecorder (16 kHz hardware AEC/NS) -> Bailian / Soniox WS STT
//     -> LocalConversationEngine.runTurn (direct LLM SSE)
//     -> OrderedTtsPlayer (concurrent Fish Audio HTTP TTS + AudioBufferQueueSourceNode)
//
// Shares the same SQLite database (`engineContainer`) with text chat, enforces global audio
// focus arbitration (`audioCoordinator`), manages the Android microphone foreground service,
// and cleans up all native audio/network resources idempotently on hangUp / leave / drop.

import { Platform } from "react-native";
import type { AudioRecorder as RNAudioRecorder } from "react-native-audio-api";

import { ApiError, type CallEvent } from "@/lib/api";
import { MicUnavailable } from "@/lib/callEnd";
import type { CallPreferences } from "@/lib/callPreferences";
import { DEFAULT_FISH_AUDIO_MODEL, localOwnKeys } from "@/lib/localOwnKeys";
import { detectTimezone } from "@/lib/timezone";
import { acquireAudio } from "@mobile/adapters/audioCoordinator";
import {
  getCallSpeakerEnabled,
  registerLocalSpeakerHandler,
  startAndroidCallForegroundService,
  stopAndroidCallForegroundService,
  type Call,
  type CallHandlers,
  type MicInUse,
} from "@mobile/adapters/callPlatform";
import { recordAchievementProgressInTx } from "@mobile/engine/gameplay/achievements";
import { applyTurnAffinityInTx, getAffinityStatus } from "@mobile/engine/gameplay/affinity";
import { LlmClientError } from "@mobile/engine/llm/types";
import { getBundledCharacter, getPublicCatalog } from "@mobile/engine/prompt/catalog";
import { sampleRateForQuality } from "@mobile/engine/voice/fishTts";
import { buildHotWords } from "@mobile/engine/voice/hotWords";
import { OrderedTtsPlayer } from "@mobile/engine/voice/orderedTtsPlayer";
import {
  connectLocalStt,
  STT_SAMPLE_RATE,
  type LocalSttSession,
} from "@mobile/engine/voice/sttClient";
import {
  getOrCreateLocalEngine,
  getOrCreateLocalStore,
  registerLocalAbort,
} from "@mobile/runtime/engineContainer";
import { getLocalLlmSettings } from "@mobile/runtime/storage";

const CAPTURE_BUFFER_FRAMES = 1600; // 100 ms @ 16 kHz mono

function loadAudioApi(): typeof import("react-native-audio-api") {
  // Lazy-require keeps Node/Vitest environments free of native AudioAPIModule side effects.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("react-native-audio-api") as typeof import("react-native-audio-api");
}

/** Resamples mono Float32 samples to `targetSampleRate` via linear interpolation when device
 * capture hardware ignores the requested 16 kHz sample rate. */
function resampleMonoFloat32(
  input: Float32Array,
  frameCount: number,
  inputRate: number,
  targetRate: number,
): Float32Array {
  if (!inputRate || inputRate === targetRate || frameCount <= 0) {
    return frameCount === input.length ? input : input.subarray(0, frameCount);
  }
  const outLength = Math.max(1, Math.round((frameCount * targetRate) / inputRate));
  const out = new Float32Array(outLength);
  const ratio = inputRate / targetRate;
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const left = Math.floor(srcPos);
    const right = Math.min(frameCount - 1, left + 1);
    const frac = srcPos - left;
    out[i] = input[left] * (1 - frac) + input[right] * frac;
  }
  return out;
}

/** Converts normalized mono Float32 PCM (`[-1, 1]`) into packed 16-bit little-endian PCM bytes. */
function float32ToInt16Le(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(i * 2, int16, true);
  }
  return bytes;
}

function createAbortError(): Error {
  return Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err && typeof err === "object" && "name" in err && (err as { name?: unknown }).name === "AbortError",
  );
}

function isLegacyAndroid(): boolean {
  return (
    Platform.OS === "android" &&
    typeof Platform.Version === "number" &&
    Platform.Version < 31
  );
}

type InCallManagerLike = {
  start?: (opts?: { media?: string }) => void;
  stop?: () => void;
  setForceSpeakerphoneOn?: (flag: boolean | null) => void;
};

function loadLegacyInCallManager(): InCallManagerLike | null {
  try {
    // Lazy-require keeps InCallManager completely untouched on iOS and Android API 31+.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("react-native-incall-manager") as
      | InCallManagerLike
      | { default?: InCallManagerLike };
    if (mod && typeof mod === "object" && "default" in mod && mod.default) {
      return mod.default;
    }
    return (mod as InCallManagerLike) ?? null;
  } catch {
    return null;
  }
}

function toCallStartError(err: unknown): Error {
  if (err instanceof ApiError || err instanceof MicUnavailable || isAbortError(err)) {
    return err instanceof Error ? err : createAbortError();
  }
  if (err instanceof LlmClientError) {
    return new ApiError(err.message, err.status, { code: err.code });
  }
  if (err instanceof Error) return err;
  return new Error(String(err));
}

function applyCallSystemAudioOptions(
  audioApi: typeof import("react-native-audio-api"),
  speakerEnabled: boolean,
): void {
  try {
    if (Platform.OS === "ios") {
      audioApi.AudioManager.setSystemOptions({
        ios: {
          category: "playAndRecord",
          mode: "voiceChat",
          options: speakerEnabled
            ? ["defaultToSpeaker", "allowBluetoothHFP"]
            : ["allowBluetoothHFP"],
          notifyOthersOnDeactivation: true,
        },
      });
      return;
    }
    if (Platform.OS === "android" && !isLegacyAndroid()) {
      audioApi.AudioManager.setSystemOptions({
        android: {
          mode: "inCommunication",
          communicationDevice: speakerEnabled ? "speaker" : "earpiece",
        },
      });
    }
  } catch {
    // Ignore platform option failures on unsupported emulators/devices.
  }
}

/** Starts a standalone on-device realtime voice call with direct STT + LLM + Fish Audio TTS. */
export async function startLocalCall(
  conversationId: string,
  preferences: CallPreferences,
  handlers: CallHandlers,
  userId: string,
  signal?: AbortSignal,
): Promise<Call> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  // 1. Validate required API keys before acquiring hardware or audio focus.
  const ownKeys = localOwnKeys(userId);
  const llmSettings = getLocalLlmSettings();

  if (
    !llmSettings?.chat?.apiKey?.trim() ||
    !llmSettings.chat.baseUrl.trim() ||
    !llmSettings.chat.model.trim()
  ) {
    throw new ApiError("请先在「设置 → 自带密钥」填写大语言模型 API Key", 422, {
      code: "own_key",
    });
  }

  const sttKey = ownKeys.stt;
  const ttsKey = ownKeys.tts;
  const hasSttKey = Boolean(sttKey?.api_key?.trim());
  const hasTtsKey = Boolean(ttsKey?.api_key?.trim());

  if (!hasSttKey) {
    throw new ApiError(
      "纯本地语音通话需要在「设置 → 自带密钥」填写语音识别（阿里云百炼或 Soniox）与语音合成（Fish Audio）密钥",
      422,
      { code: "own_key" },
    );
  }
  if (!preferences.muted && !hasTtsKey) {
    throw new ApiError(
      "纯本地语音通话需要在「设置 → 自带密钥」填写语音合成（Fish Audio）密钥，或先开启「只看文字」模式",
      422,
      { code: "own_key" },
    );
  }

  // 2. Validate conversation and character on the shared local SQLite store.
  const store = await getOrCreateLocalStore();
  const engine = await getOrCreateLocalEngine();
  const conversation = store.getConversation(conversationId);
  if (!conversation) {
    throw new ApiError("对话不存在", 404);
  }
  if (conversation.ended) {
    throw new ApiError("她已经结束了对话", 409);
  }

  const character = getBundledCharacter(conversation.character_id);
  if (!character) {
    throw new ApiError("角色不存在", 404);
  }

  const affinityStatus = getAffinityStatus(store, character.id);
  if (affinityStatus.cooldown_until !== null) {
    throw new ApiError("她现在不想说话", 409, {
      cooldownUntil: affinityStatus.cooldown_until,
    });
  }

  const voiceId =
    llmSettings.voiceOverrides?.[character.id]?.trim() || character.voice_id?.trim() || "";
  if (!preferences.muted && !voiceId) {
    throw new ApiError("她还没有配置音色，请开启「只看文字」或在设置中为她指定音色 ID", 422, {
      code: "own_key",
    });
  }

  // 3. Request microphone permission via `react-native-audio-api`.
  const audioApi = loadAudioApi();
  const permission = await audioApi.AudioManager.requestRecordingPermissions();
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (permission !== "Granted") {
    throw new MicUnavailable("denied");
  }

  // 4. Acquire global call audio focus before starting platform audio/network work.
  const audioGrant = await acquireAudio("call");
  if (!audioGrant) {
    throw new Error("无法获取通话音频会话，请稍后再试");
  }
  if (signal?.aborted || !audioGrant.isCurrent()) {
    audioGrant.release();
    throw createAbortError();
  }

  const catalog = getPublicCatalog();
  const hotWords = buildHotWords(catalog);
  const readings = catalog.readings ?? [];

  let hungUp = false;
  let cleaned = false;
  let micEnabled = true;
  let textOnly = preferences.muted;
  let replyCounter = 0;
  let activeTurnAbort: AbortController | null = null;
  let sttSession: LocalSttSession | null = null;
  let recorder: RNAudioRecorder | null = null;
  let ttsPlayer: OrderedTtsPlayer | null = null;
  let unregisterSpeaker: (() => void) | null = null;
  let connectedAt: number | null = null;
  let appliedSpeaker: boolean | null = null;
  let legacyInCallStarted = false;
  let lastEmittedSegment: { reply: number; segment: number } | null = null;

  let micInUse: MicInUse = { id: "", fellBack: false };

  const emitSegmentPlaying = (reply: number, segment: number): void => {
    if (hungUp || cleaned) return;
    if (
      lastEmittedSegment &&
      lastEmittedSegment.reply === reply &&
      lastEmittedSegment.segment === segment
    ) {
      return;
    }
    lastEmittedSegment = { reply, segment };
    handlers.onEvent({ type: "segment-playing", reply, segment });
  };

  const applySpeakerRoute = (enabled: boolean, initial = false): void => {
    if (!initial && appliedSpeaker === enabled) {
      return;
    }
    appliedSpeaker = enabled;

    if (isLegacyAndroid()) {
      const inCall = loadLegacyInCallManager();
      if (inCall) {
        try {
          if (initial && !legacyInCallStarted) {
            inCall.start?.({ media: "audio" });
            legacyInCallStarted = true;
          }
          inCall.setForceSpeakerphoneOn?.(enabled);
        } catch {
          // Ignore legacy InCallManager routing errors.
        }
      }
      return;
    }

    applyCallSystemAudioOptions(audioApi, enabled);
    if (Platform.OS === "android" && !initial) {
      void audioApi.AudioManager.setCommunicationDevice(enabled ? "speaker" : "earpiece").catch(
        () => {},
      );
    }
  };

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;

    if (audioGrant.isCurrent()) {
      unregisterSpeaker?.();
      unregisterSpeaker = null;
      registerLocalSpeakerHandler(null);
    } else {
      unregisterSpeaker = null;
    }

    if (activeTurnAbort) {
      try {
        activeTurnAbort.abort();
      } catch {
        // Ignore abort errors on settled controller.
      }
      activeTurnAbort = null;
    }

    const activeRecorder = recorder;
    recorder = null;
    if (activeRecorder) {
      try {
        activeRecorder.clearOnAudioReady();
        activeRecorder.clearOnError();
      } catch {
        // Ignore listener teardown errors.
      }
      await activeRecorder.stop().catch(() => {});
    }

    const activeStt = sttSession;
    sttSession = null;
    if (activeStt) {
      await activeStt.close().catch(() => {});
    }

    const activeTts = ttsPlayer;
    ttsPlayer = null;
    if (activeTts) {
      await activeTts.dispose().catch(() => {});
    }

    await stopAndroidCallForegroundService(audioGrant.generation).catch(() => {});
    if (audioGrant.isCurrent()) {
      if (legacyInCallStarted) {
        legacyInCallStarted = false;
        try {
          loadLegacyInCallManager()?.stop?.();
        } catch {
          // Ignore legacy InCallManager teardown failures.
        }
      }
      registerLocalSpeakerHandler(null);
      await audioApi.AudioManager.setAudioSessionActivity(false).catch(() => {});
    }
    audioGrant.release();

    if (connectedAt !== null) {
      const elapsedSeconds = Math.max(0, Math.floor((Date.now() - connectedAt) / 1000));
      connectedAt = null;
      if (elapsedSeconds > 0 && !store.isClosed) {
        await store.recordCallSession(character.id, elapsedSeconds).catch(() => {});
      }
    }
  };

  const failAndDrop = (reason: "own_key" | "dropped", message: string) => {
    if (hungUp || cleaned) return;
    hungUp = true;
    handlers.onEvent({
      type: "ended",
      reason,
      message,
      counts: false,
    });
    void cleanup().finally(() => {
      handlers.onDropped();
    });
  };

  const dispatchTurn = async (rawText: string): Promise<void> => {
    const trimmed = rawText.trim();
    if (!trimmed || hungUp || cleaned) return;

    // Barge-in / supersede any in-flight turn and TTS output.
    if (activeTurnAbort) {
      try {
        activeTurnAbort.abort();
      } catch {
        // Ignore.
      }
      activeTurnAbort = null;
    }
    ttsPlayer?.interrupt();

    const controller = new AbortController();
    activeTurnAbort = controller;
    const unregisterAbort = registerLocalAbort(controller);
    const myReply = ++replyCounter;
    const timeZone = detectTimezone();
    const callReasoningEffort = localOwnKeys(userId).llm?.call_reasoning_effort;

    try {
      for await (const event of engine.runTurn(conversationId, trimmed, {
        signal: controller.signal,
        timeZone,
        forCall: true,
        callReasoningEffort,
        onSegmentComplete: (segment, voicedJa) => {
          if (controller.signal.aborted || hungUp || cleaned) return;
          if (textOnly || !voicedJa.trim()) {
            ttsPlayer?.skipSegment(myReply, segment);
            emitSegmentPlaying(myReply, segment);
            return;
          }
          if (!ttsPlayer) {
            emitSegmentPlaying(myReply, segment);
            return;
          }
          ttsPlayer.enqueueSegment(myReply, segment, voicedJa);
        },
      })) {
        if (controller.signal.aborted || hungUp || cleaned) {
          break;
        }
        if (event.type === "user") {
          handlers.onEvent({ type: "user", text: event.text, reply: myReply });
        } else if (event.type === "photo") {
          handlers.onEvent({ ...event, reply: myReply });
        } else if (event.type === "done") {
          let doneEvent: CallEvent = event;
          if (!store.isClosed) {
            try {
              const turnNow = new Date();
              if (event.affinity !== null) {
                const rewarded = await store.enqueueWrite(() =>
                  store.getDatabase().transaction(() =>
                    recordAchievementProgressInTx(store.getDatabase(), {
                      characterId: character.id,
                      now: turnNow,
                      turns: 1,
                      tier: event.affinity!.tier,
                    }),
                  ),
                );
                doneEvent = {
                  ...event,
                  rewarded,
                };
              } else {
                const outcome = await store.enqueueWrite(() =>
                  store.getDatabase().transaction(() => {
                    const db = store.getDatabase();
                    const { change, status } = applyTurnAffinityInTx(
                      db,
                      character.id,
                      turnNow,
                    );
                    if (change) {
                      db.run(`UPDATE messages SET affinity_json = ? WHERE id = ?`, [
                        JSON.stringify(change),
                        event.message.id,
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
                doneEvent = {
                  ...event,
                  message: {
                    ...event.message,
                    affinity: outcome.change,
                  },
                  affinity: {
                    tier: outcome.status.tier,
                    cooldown_until: outcome.status.cooldown_until,
                  },
                  rewarded: outcome.rewarded,
                };
              }
            } catch {
              // Gameplay progression must never break delivery of a completed call turn.
            }
          }
          if (!hungUp && !cleaned) {
            handlers.onEvent(doneEvent);
          }
        } else if (event.type === "error") {
          if (event.code === "own_key") {
            failAndDrop("own_key", event.message);
            break;
          }
          handlers.onEvent(event);
        } else {
          handlers.onEvent(event);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted && !hungUp && !cleaned) {
        const message = err instanceof Error ? err.message : "角色暂时无法回复，请稍后再试。";
        handlers.onEvent({ type: "error", message });
      }
    } finally {
      unregisterAbort();
      if (activeTurnAbort === controller) {
        activeTurnAbort = null;
      }
    }
  };

  try {
    // 4b. Start Android foreground service and configure call audio session.
    await startAndroidCallForegroundService(audioGrant.generation);
    if (signal?.aborted || !audioGrant.isCurrent()) {
      throw createAbortError();
    }

    applySpeakerRoute(getCallSpeakerEnabled(), true);
    await audioApi.AudioManager.setAudioSessionActivity(true).catch(() => {});
    if (signal?.aborted || !audioGrant.isCurrent()) {
      throw createAbortError();
    }

    // 5. Connect realtime STT (Bailian or Soniox).
    sttSession = await connectLocalStt({
      provider: sttKey!.provider,
      apiKey: sttKey!.api_key,
      region: sttKey!.region ?? null,
      hotWords,
      signal,
      callbacks: {
        onInterim: (text) => {
          if (!hungUp && !cleaned) {
            handlers.onHearing(text);
          }
        },
        onFinal: (text) => {
          if (hungUp || cleaned) return;
          handlers.onHearing("");
          void dispatchTurn(text);
        },
        onSpeechStart: () => {
          if (hungUp || cleaned || !micEnabled) return;
          if (activeTurnAbort) {
            try {
              activeTurnAbort.abort();
            } catch {
              // Ignore.
            }
            activeTurnAbort = null;
          }
          ttsPlayer?.interrupt();
          handlers.onEvent({ type: "user-started-speaking" });
        },
        onSpeechEnd: () => {
          if (!hungUp && !cleaned) {
            handlers.onEvent({ type: "user-stopped-speaking" });
          }
        },
        onError: (err) => {
          const isOwnKey = err instanceof LlmClientError && err.code === "own_key";
          failAndDrop(isOwnKey ? "own_key" : "dropped", err.message);
        },
        onClose: () => {
          if (hungUp || cleaned) return;
          hungUp = true;
          void cleanup().finally(() => {
            handlers.onDropped();
          });
        },
      },
    });
    if (signal?.aborted || !audioGrant.isCurrent()) {
      throw createAbortError();
    }

    // 6. Initialize OrderedTtsPlayer when Fish Audio key & voiceId are available.
    if (hasTtsKey && voiceId) {
      ttsPlayer = new OrderedTtsPlayer({
        apiKey: ttsKey!.api_key,
        model: ttsKey!.model ?? DEFAULT_FISH_AUDIO_MODEL,
        voiceId,
        sampleRate: sampleRateForQuality(preferences.quality),
        readings,
        phoneTexture: preferences.phoneTexture,
        textOnly: preferences.muted,
        onSegmentPlaying: (reply, segment) => {
          emitSegmentPlaying(reply, segment);
        },
        onSegmentSkipped: (reply, segment) => {
          emitSegmentPlaying(reply, segment);
        },
        onBotStartedSpeaking: () => {
          if (!hungUp && !cleaned) {
            handlers.onEvent({ type: "bot-started-speaking" });
          }
        },
        onBotStoppedSpeaking: () => {
          if (!hungUp && !cleaned) {
            handlers.onEvent({ type: "bot-stopped-speaking" });
          }
        },
        onError: (err) => {
          if (hungUp || cleaned) return;
          if (err instanceof LlmClientError && err.code === "own_key") {
            failAndDrop("own_key", err.message);
            return;
          }
          handlers.onEvent({ type: "error", message: err.message });
        },
      });
    }

    // 7. Apply requested input device if provided (falling back gracefully to system default).
    if (preferences.micId) {
      try {
        await audioApi.AudioManager.setInputDevice(preferences.micId);
        micInUse = { id: preferences.micId, fellBack: false };
      } catch {
        micInUse = { id: "", fellBack: true };
      }
      if (signal?.aborted || !audioGrant.isCurrent()) {
        throw createAbortError();
      }
    }

    // 8. Start hardware-AEC AudioRecorder streaming 16 kHz mono Int16LE PCM into STT.
    recorder = new audioApi.AudioRecorder({
      iosVoiceProcessing: true,
      androidInputPreset: "voiceCommunication",
    });

    const readyResult = recorder.onAudioReady(
      {
        sampleRate: STT_SAMPLE_RATE,
        bufferLength: CAPTURE_BUFFER_FRAMES,
        channelCount: 1,
      },
      (event) => {
        if (hungUp || cleaned || !micEnabled || !sttSession) return;
        const channel = event.buffer.getChannelData(0);
        const frameCount = Math.min(event.numFrames, channel.length);
        if (frameCount <= 0) return;
        const normalized = resampleMonoFloat32(
          channel,
          frameCount,
          event.buffer.sampleRate,
          STT_SAMPLE_RATE,
        );
        sttSession.sendPcm(float32ToInt16Le(normalized));
      },
    );
    if (readyResult.status === "error") {
      throw new MicUnavailable(readyResult.message);
    }

    recorder.onError((err) => {
      if (!hungUp && !cleaned) {
        handlers.onEvent({
          type: "error",
          message: err.message || "麦克风录音出现异常",
        });
      }
    });

    const startRes = await recorder.start();
    if (signal?.aborted || !audioGrant.isCurrent()) {
      throw createAbortError();
    }
    if (startRes.status === "error") {
      throw new MicUnavailable(startRes.message);
    }

    unregisterSpeaker = registerLocalSpeakerHandler((enabled) => {
      if (hungUp || cleaned) return;
      applySpeakerRoute(enabled);
    });

    connectedAt = Date.now();
    handlers.onMicOpen();
  } catch (err) {
    hungUp = true;
    await cleanup();
    throw toCallStartError(err);
  }

  return {
    maxSeconds: null,
    exempt: true,
    sendText: (text: string) => {
      if (hungUp || cleaned) return;
      void dispatchTurn(text);
    },
    setTextOnly: (nextTextOnly: boolean) => {
      textOnly = nextTextOnly;
      if (!nextTextOnly && !ttsPlayer) {
        handlers.onEvent({
          type: "error",
          message: hasTtsKey
            ? "她还没有配置音色，暂时无法播放语音"
            : "未填写 Fish Audio 语音合成密钥，请先在「设置 → 自带密钥」配置",
          code: "own_key",
        });
        return;
      }
      ttsPlayer?.setTextOnly(nextTextOnly);
    },
    setMicEnabled: (enabled: boolean) => {
      micEnabled = enabled;
      sttSession?.setMuted(!enabled);
    },
    mic: micInUse,
    switchMic: async (micId: string) => {
      if (hungUp || cleaned) {
        throw new MicUnavailable("the call is over");
      }
      try {
        await audioApi.AudioManager.setInputDevice(micId || "default");
        micInUse = { id: micId, fellBack: false };
        return micInUse;
      } catch (err) {
        throw new MicUnavailable(err instanceof Error ? err.message : String(err));
      }
    },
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
