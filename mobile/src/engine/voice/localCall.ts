// Pure local direct realtime voice call engine (serverless):
//
//   AudioRecorder (16 kHz hardware AEC/NS) -> Bailian / Soniox WS STT
//     -> LocalConversationEngine.runTurn (direct LLM SSE)
//     -> OrderedTtsPlayer (concurrent Fish Audio HTTP TTS + AudioBufferQueueSourceNode)
//
// Shares the same SQLite database (`engineContainer`) with text chat, enforces global audio
// focus arbitration (`audioCoordinator`), manages the Android microphone foreground service,
// reports STT/TTS health to `ServiceStatusTracker`, runs non-blocking per-segment emotion & nod
// judging when a judge model is configured, hangs up cleanly after her parting line when affinity
// ends a call, persists call sessions with `conversationId`, and notifies newly unlocked call-time
// achievement rewards.

import { Platform } from "react-native";
import type { AudioRecorder as RNAudioRecorder } from "react-native-audio-api";

import { ApiError, type CallEvent, type ConversationEvent } from "@/lib/api";
import { MicUnavailable } from "@/lib/callEnd";
import type { CallPreferences } from "@/lib/callPreferences";
import { DEFAULT_FISH_AUDIO_MODEL, localOwnKeys, type LocalOwnKeys } from "@/lib/localOwnKeys";
import type { CompletedCharacter, Rewarded, UnlockedStage } from "@/lib/rewards";
import type { Emotion, Nod } from "@/lib/standAnimations";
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
import type { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import type { LocalStore } from "@mobile/engine/db/store";
import {
  askJudge,
  getJudgeThresholds,
  JudgeError,
  type JudgeAnswers,
  type JudgeChoiceQuestion,
} from "@mobile/engine/enhancement/judge";
import type { LocalEnhancementKeys, LocalJudgeConfig } from "@mobile/engine/enhancement/types";
import {
  ALL_CHARACTERS_ACHIEVEMENTS,
  COMPLETE_RESET_CARDS,
  PER_CHARACTER_ACHIEVEMENTS,
  recordAchievementProgressInTx,
} from "@mobile/engine/gameplay/achievements";
import { applyTurnAffinityInTx, getAffinityStatus } from "@mobile/engine/gameplay/affinity";
import { LlmClientError, type LocalLlmSettings } from "@mobile/engine/llm/types";
import { getBundledCharacter, getPublicCatalog } from "@mobile/engine/prompt/catalog";
import type { ServiceStatusTracker } from "@mobile/engine/serviceStatus";
import { sampleRateForQuality } from "@mobile/engine/voice/fishTts";
import { buildHotWords } from "@mobile/engine/voice/hotWords";
import {
  OrderedTtsPlayer,
  type OrderedTtsPlayerOptions,
} from "@mobile/engine/voice/orderedTtsPlayer";
import {
  connectLocalStt,
  STT_SAMPLE_RATE,
  type ConnectLocalSttOptions,
  type LocalSttSession,
} from "@mobile/engine/voice/sttClient";
import {
  getLocalServiceStatusTracker,
  getOrCreateLocalEngine,
  getOrCreateLocalStore,
  registerLocalAbort,
} from "@mobile/runtime/engineContainer";
import { getLocalEnhancementKeys, getLocalLlmSettings } from "@mobile/runtime/storage";

const CAPTURE_BUFFER_FRAMES = 1600; // 100 ms @ 16 kHz mono
const EMOTION_JUDGE_TIMEOUT_MS = 5_000;
const SHE_HANG_UP_START_GRACE_MS = 5_000;
const SHE_HANG_UP_MAX_WAIT_MS = 30_000;

// ---------------------------------------------------------------------------
// Call segment emotion & nod judging (`backend/src/eidolon/emotion.py`)
// ---------------------------------------------------------------------------

export type NodKind = Nod["kind"];

export interface SaidSegment {
  readonly ja: string;
  readonly zh: string;
}

export interface EmotionDecision {
  readonly emotion: Emotion;
  readonly nod: NodKind | null;
}

const EMOTION_OPTIONS: Readonly<Record<string, readonly [Emotion, string]>> = {
  平静: ["calm", "普通地回应、打招呼、交代或确认事情，没有明显情绪"],
  开心: ["happy", "高兴、兴奋、感激、期待"],
  害羞: ["shy", "难为情、脸红、被夸或被说到心事时的不好意思"],
  惊讶: ["surprised", "吃惊、意外、慌张"],
  难过: ["sad", "伤心、失落、寂寞、担心、不甘心"],
  生气: ["angry", "不满、责怪、赌气、不能原谅"],
  思考: ["thinking", "在想、犹豫、斟酌措辞"],
};

const NOD_OPTIONS: Readonly<Record<string, readonly [NodKind | null, string]>> = {
  同意: ["yes", "肯定、答应、附和制作人的话，会点头"],
  否定: ["no", "否认、拒绝、不同意制作人的话，会摇头"],
  都不是: [null, "既不是同意也不是否定，例如陈述、提问、打招呼、说自己的事"],
};

const EMOTION_SCENE =
  "角色扮演的通话中，角色是《偶像大师 闪耀色彩》283 事务所的偶像（或事务员），正在和制作人通话。" +
  "`这一段台词` 是她此刻说出口的日语，方括号里的英文和 <whisper> 这类成对的标签是给配音的语气提示；" +
  "`这一段的中文字幕` 是这段台词的意思。";

export const CALL_EMOTION_QUESTION: JudgeChoiceQuestion = {
  type: "choice",
  instructions: `${EMOTION_SCENE}说这一段时，她脸上最主要的情绪是哪一种？`,
  criteria: Object.fromEntries(
    Object.entries(EMOTION_OPTIONS).map(([name, [, desc]]) => [name, desc]),
  ),
};

export const CALL_NOD_QUESTION: JudgeChoiceQuestion = {
  type: "choice",
  instructions: `${EMOTION_SCENE}说这一段时，她是在对制作人的话表示同意，表示否定，还是都不是？`,
  criteria: Object.fromEntries(
    Object.entries(NOD_OPTIONS).map(([name, [, desc]]) => [name, desc]),
  ),
};

function readChoiceProbabilities<T>(
  answers: JudgeAnswers,
  key: string,
  options: Readonly<Record<string, readonly [T, string]>>,
): Map<T, number> {
  const probs = answers?.[key]?.probabilities;
  if (!probs || typeof probs !== "object" || Array.isArray(probs)) {
    throw new JudgeError(`判断模型对 ${key} 的回答无法解析`);
  }
  const out = new Map<T, number>();
  for (const [label, rawProb] of Object.entries(probs)) {
    if (!Object.prototype.hasOwnProperty.call(options, label)) continue;
    const p = Number(rawProb);
    if (Number.isFinite(p)) {
      out.set(options[label][0], p);
    }
  }
  if (out.size === 0) {
    throw new JudgeError(`判断模型对 ${key} 的回答里没有任何选项`);
  }
  return out;
}

function likeliestOption<T>(
  probabilities: Map<T, number>,
  minProbability: number,
  otherwise: T,
): T {
  let bestKey: T = otherwise;
  let bestProb = -Infinity;
  for (const [key, prob] of probabilities.entries()) {
    if (prob > bestProb) {
      bestProb = prob;
      bestKey = key;
    }
  }
  return bestProb >= minProbability ? bestKey : otherwise;
}

/**
 * Decides the segment's emotion (7 canonical values) and nod (`"yes" | "no" | null`)
 * from raw judge answers, falling back to `"calm"` / `null` below `minProbability`
 * (matching `backend/src/eidolon/emotion.py:decide`).
 */
export function decideEmotionAndNod(
  answers: JudgeAnswers,
  minProbability: number,
): EmotionDecision {
  const emotions = readChoiceProbabilities(answers, "emotion", EMOTION_OPTIONS);
  const nods = readChoiceProbabilities(answers, "nod", NOD_OPTIONS);
  return {
    emotion: likeliestOption(emotions, minProbability, "calm"),
    nod: likeliestOption(nods, minProbability, null),
  };
}

/**
 * Runs one non-blocking emotion + nod judge call for a single completed call reply segment.
 * Returns `null` on timeout or any judge failure so voice playback is never disrupted.
 */
export async function judgeCallSegmentEmotion(
  judgeConfig: LocalJudgeConfig,
  input: {
    characterName: string;
    userSaid: string;
    before: readonly SaidSegment[];
    segment: SaidSegment;
  },
  opts?: {
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    statusTracker?: Pick<ServiceStatusTracker, "record">;
  },
): Promise<EmotionDecision | null> {
  try {
    const beforeLines = input.before.map((s) => `${s.ja}（${s.zh}）`);
    const answers = await askJudge(
      judgeConfig,
      {
        角色: input.characterName,
        制作人这句话: input.userSaid,
        这条回复前面几段: beforeLines.length > 0 ? beforeLines : "（这是回复的第一段）",
        这一段台词: input.segment.ja,
        这一段的中文字幕: input.segment.zh,
      },
      {
        emotion: CALL_EMOTION_QUESTION,
        nod: CALL_NOD_QUESTION,
      },
      {
        fetchImpl: opts?.fetchImpl,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs ?? EMOTION_JUDGE_TIMEOUT_MS,
        statusTracker: opts?.statusTracker,
      },
    );
    const minProbability = getJudgeThresholds(judgeConfig).emotion;
    return decideEmotionAndNod(answers, minProbability);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Call-time achievement unlock detection helper
// ---------------------------------------------------------------------------

interface AchievementSnapshot {
  unlockedKeys: Set<string>;
  hadComplete: boolean;
}

function stageDrawsLookup(achievementId: string, stageNum: number): number {
  const defs = [...PER_CHARACTER_ACHIEVEMENTS, ...ALL_CHARACTERS_ACHIEVEMENTS];
  const def = defs.find((d) => d.id === achievementId);
  return def?.stages[stageNum - 1]?.draws ?? stageNum;
}

function captureAchievementSnapshot(store: LocalStore, characterId: string): AchievementSnapshot {
  const db = store.getDatabase();
  const rows = db.all<{ achievement: string; character_id: string; stage: number }>(
    `SELECT achievement, character_id, stage FROM achievement_stages`,
  );
  const unlockedKeys = new Set<string>(
    rows.map((r) => `${r.achievement}\0${r.character_id}\0${r.stage}`),
  );
  const completeRow = db.get<{ found: number }>(
    `SELECT 1 AS found FROM achievement_progress WHERE achievement = 'complete' AND character_id = ?`,
    [characterId],
  );
  return { unlockedKeys, hadComplete: completeRow !== null };
}

function diffUnlockedAchievements(
  store: LocalStore,
  characterId: string,
  before: AchievementSnapshot,
  rewardedAt: string,
): Rewarded | null {
  const db = store.getDatabase();
  const rows = db.all<{ achievement: string; character_id: string; stage: number }>(
    `SELECT achievement, character_id, stage FROM achievement_stages`,
  );
  const newlyUnlocked: UnlockedStage[] = [];
  let draws = 0;

  for (const row of rows) {
    const key = `${row.achievement}\0${row.character_id}\0${row.stage}`;
    if (!before.unlockedKeys.has(key)) {
      const stageNum = Number(row.stage);
      const stageDraws = stageDrawsLookup(row.achievement, stageNum);
      draws += stageDraws;
      newlyUnlocked.push({
        achievement: row.achievement,
        character_id: row.character_id || null,
        stage: stageNum,
        draws: stageDraws,
      });
    }
  }

  const completed: CompletedCharacter[] = [];
  let resetCards = 0;
  if (!before.hadComplete) {
    const completeRow = db.get<{ found: number }>(
      `SELECT 1 AS found FROM achievement_progress WHERE achievement = 'complete' AND character_id = ?`,
      [characterId],
    );
    if (completeRow !== null) {
      resetCards += COMPLETE_RESET_CARDS;
      completed.push({ character_id: characterId, reset_cards: COMPLETE_RESET_CARDS });
    }
  }

  if (newlyUnlocked.length === 0 && completed.length === 0) {
    return null;
  }

  return {
    draws,
    reset_cards: resetCards,
    achievements: newlyUnlocked,
    completed,
    rewarded_at: rewardedAt,
  };
}

// ---------------------------------------------------------------------------
// Dependency injection surface (optional, primarily for deterministic tests)
// ---------------------------------------------------------------------------

export interface LocalCallDependencies {
  store?: LocalStore;
  engine?: LocalConversationEngine;
  llmSettings?: LocalLlmSettings | null;
  ownKeys?: LocalOwnKeys;
  getEnhancementKeys?: () => LocalEnhancementKeys | null;
  statusTracker?: ServiceStatusTracker | null;
  connectStt?: (opts: ConnectLocalSttOptions) => Promise<LocalSttSession>;
  createTtsPlayer?: (opts: OrderedTtsPlayerOptions) => OrderedTtsPlayer;
  audioApi?: typeof import("react-native-audio-api");
  fetchImpl?: typeof fetch;
  registerAbort?: (controller: AbortController) => () => void;
  now?: () => number;
  hangUpStartGraceMs?: number;
  hangUpMaxWaitMs?: number;
  /** Optional callback notified when call duration unlocks achievement rewards on hang-up. */
  onCallRewarded?: (rewarded: Rewarded) => void;
}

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

function resolveDefaultStatusTracker(): ServiceStatusTracker | null {
  try {
    return typeof getLocalServiceStatusTracker === "function"
      ? getLocalServiceStatusTracker()
      : null;
  } catch {
    return null;
  }
}

function resolveDefaultEnhancementKeys(): LocalEnhancementKeys | null {
  try {
    return typeof getLocalEnhancementKeys === "function"
      ? getLocalEnhancementKeys()
      : null;
  } catch {
    return null;
  }
}

function registerCallAbort(
  controller: AbortController,
  override?: (controller: AbortController) => () => void,
): () => void {
  if (override) return override(controller);
  try {
    return typeof registerLocalAbort === "function" ? registerLocalAbort(controller) : () => {};
  } catch {
    return () => {};
  }
}

async function resolveCallTtsFetch(fetchImpl?: typeof fetch): Promise<typeof fetch> {
  if (fetchImpl) return fetchImpl;
  try {
    const mod = await import("expo/fetch");
    if (typeof mod.fetch === "function") {
      return mod.fetch as unknown as typeof fetch;
    }
  } catch {
    // Fallback to global fetch in Node / Vitest when Expo native modules are unavailable.
  }
  return globalThis.fetch;
}

/** Starts a standalone on-device realtime voice call with direct STT + LLM + Fish Audio TTS. */
export async function startLocalCall(
  conversationId: string,
  preferences: CallPreferences,
  handlers: CallHandlers,
  userId: string,
  signal?: AbortSignal,
  deps?: LocalCallDependencies,
): Promise<Call> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const nowMs = deps?.now ?? (() => Date.now());
  const statusTracker =
    deps?.statusTracker !== undefined ? deps.statusTracker : resolveDefaultStatusTracker();
  const readEnhancementKeys = deps?.getEnhancementKeys ?? resolveDefaultEnhancementKeys;
  const connectSttFn = deps?.connectStt ?? connectLocalStt;
  const createTtsPlayerFn =
    deps?.createTtsPlayer ?? ((opts: OrderedTtsPlayerOptions) => new OrderedTtsPlayer(opts));

  // 1. Validate required API keys before acquiring hardware or audio focus.
  const ownKeys = deps?.ownKeys ?? localOwnKeys(userId);
  const llmSettings = deps?.llmSettings !== undefined ? deps.llmSettings : getLocalLlmSettings();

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
  const store = deps?.store ?? (await getOrCreateLocalStore());
  const engine = deps?.engine ?? (await getOrCreateLocalEngine());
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

  const affinityStatus = getAffinityStatus(store, character.id, new Date(nowMs()));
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
  const audioApi = deps?.audioApi ?? loadAudioApi();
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
  let pendingSheHangUp = false;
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
  let botSpeaking = false;

  // Tracks playback progress for the current reply so she hangs up cleanly right after her parting line finishes.
  let activePlaybackReply = 0;
  let expectedVoicedSegments = new Set<number>();
  let settledVoicedSegments = new Set<number>();
  let playbackIdleWaiter: (() => void) | null = null;

  let micInUse: MicInUse = { id: "", fellBack: false };

  const notifyPlaybackProgress = (): void => {
    if (!playbackIdleWaiter) return;
    if (
      !botSpeaking &&
      (expectedVoicedSegments.size === 0 ||
        settledVoicedSegments.size >= expectedVoicedSegments.size)
    ) {
      const resolve = playbackIdleWaiter;
      playbackIdleWaiter = null;
      resolve();
    }
  };

  const waitForReplyPlaybackToFinish = async (replyId: number): Promise<void> => {
    if (hungUp || cleaned) return;
    if (textOnly || !ttsPlayer) return;
    if (activePlaybackReply !== replyId) return;

    if (
      !botSpeaking &&
      (expectedVoicedSegments.size === 0 ||
        settledVoicedSegments.size >= expectedVoicedSegments.size)
    ) {
      return;
    }

    const startGraceMs = deps?.hangUpStartGraceMs ?? SHE_HANG_UP_START_GRACE_MS;
    const maxWaitMs = deps?.hangUpMaxWaitMs ?? SHE_HANG_UP_MAX_WAIT_MS;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(maxTimer);
        clearTimeout(startTimer);
        if (playbackIdleWaiter === done) {
          playbackIdleWaiter = null;
        }
        resolve();
      };
      playbackIdleWaiter = done;

      const maxTimer = setTimeout(done, maxWaitMs);
      const startTimer = setTimeout(() => {
        if (!botSpeaking && settledVoicedSegments.size === 0) {
          done();
        }
      }, startGraceMs);

      notifyPlaybackProgress();
    });
  };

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

  const notifyCallRewarded = (rewarded: Rewarded): void => {
    try {
      deps?.onCallRewarded?.(rewarded);
    } catch {
      // Ignore user callback errors during call teardown.
    }
    try {
      const extHandlers = handlers as CallHandlers & {
        onRewarded?: (rewarded: Rewarded) => void;
      };
      extHandlers.onRewarded?.(rewarded);
    } catch {
      // Ignore handler callback errors during call teardown.
    }
    try {
      if (typeof window !== "undefined" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("eidolon:call-rewarded", { detail: rewarded }));
      }
    } catch {
      // Ignore in non-DOM environments.
    }
  };

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;

    if (playbackIdleWaiter) {
      const resolve = playbackIdleWaiter;
      playbackIdleWaiter = null;
      resolve();
    }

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
      const startedAtMs = connectedAt;
      const elapsedSeconds = Math.max(0, Math.floor((nowMs() - startedAtMs) / 1000));
      const connectedAtIso = new Date(startedAtMs).toISOString();
      connectedAt = null;
      if (elapsedSeconds > 0 && !store.isClosed) {
        try {
          const beforeAchievements = captureAchievementSnapshot(store, character.id);
          await store.recordCallSession(
            character.id,
            elapsedSeconds,
            connectedAtIso,
            conversationId,
          );
          const unlocked = diffUnlockedAchievements(
            store,
            character.id,
            beforeAchievements,
            connectedAtIso,
          );
          if (unlocked) {
            notifyCallRewarded(unlocked);
          }
        } catch {
          // Call session logging must never break call teardown.
        }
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

  const finishWithSheHangUp = async (
    replyId: number,
    reason: "she_hung_up" | "cooldown",
    hungUpEvent: ConversationEvent | null,
    cooldownUntil: string | null,
  ): Promise<void> => {
    if (hungUp || cleaned) return;
    await waitForReplyPlaybackToFinish(replyId);
    if (hungUp || cleaned) return;
    hungUp = true;
    handlers.onEvent({
      type: "ended",
      reason,
      message: "",
      counts: false,
      ...(cooldownUntil ? { cooldown_until: cooldownUntil } : {}),
      ...(hungUpEvent ? { event: hungUpEvent } : {}),
    });
    await cleanup();
    handlers.onDropped();
  };

  const dispatchTurn = async (rawText: string): Promise<void> => {
    const trimmed = rawText.trim();
    if (!trimmed || hungUp || cleaned || pendingSheHangUp) return;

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
    const unregisterAbort = registerCallAbort(controller, deps?.registerAbort);
    const myReply = ++replyCounter;
    activePlaybackReply = myReply;
    expectedVoicedSegments = new Set<number>();
    settledVoicedSegments = new Set<number>();

    const timeZone = detectTimezone();
    const currentOwnKeys = deps?.ownKeys ?? localOwnKeys(userId);
    const callReasoningEffort = currentOwnKeys.llm?.call_reasoning_effort;
    const activeTtsModel =
      !textOnly && hasTtsKey ? (ttsKey!.model ?? DEFAULT_FISH_AUDIO_MODEL) : null;
    const priorSegments: SaidSegment[] = [];

    let scheduledHangUp: {
      reason: "she_hung_up" | "cooldown";
      event: ConversationEvent | null;
      cooldownUntil: string | null;
    } | null = null;

    try {
      for await (const event of engine.runTurn(conversationId, trimmed, {
        signal: controller.signal,
        timeZone,
        forCall: true,
        callReasoningEffort,
        ttsModel: activeTtsModel,
        imageConfig: currentOwnKeys.image ?? null,
        statusTracker: statusTracker ?? undefined,
        getEnhancementKeys: readEnhancementKeys,
        fetchImpl: deps?.fetchImpl,
        onPhotoResult: (photo) => {
          if (hungUp || cleaned || photo.status === "pending") return;
          handlers.onEvent({
            type: "photo",
            reply: myReply,
            id: photo.id,
            status: photo.status,
            reason: photo.reason,
          });
        },
        onSegmentComplete: (segment, voicedJa, segmentZh = "") => {
          if (controller.signal.aborted || hungUp || cleaned) return;

          // Non-blocking concurrent emotion & nod judging when user configured a Judge model.
          const judgeConfig = readEnhancementKeys()?.judge;
          if (judgeConfig?.apiKey?.trim()) {
            const beforeSnapshot = [...priorSegments];
            const currentSeg: SaidSegment = { ja: voicedJa, zh: segmentZh };
            void judgeCallSegmentEmotion(
              judgeConfig,
              {
                characterName: character.name,
                userSaid: trimmed,
                before: beforeSnapshot,
                segment: currentSeg,
              },
              {
                fetchImpl: deps?.fetchImpl,
                signal: controller.signal,
                statusTracker: statusTracker ?? undefined,
              },
            )
              .then((decision) => {
                if (!decision || controller.signal.aborted || hungUp || cleaned) return;
                handlers.onEvent({
                  type: "emotion",
                  reply: myReply,
                  segment,
                  emotion: decision.emotion,
                  nod: decision.nod,
                });
              })
              .catch(() => {
                // Never affect voice smoothness if emotion judging fails.
              });
          }
          priorSegments.push({ ja: voicedJa, zh: segmentZh });

          if (textOnly || !voicedJa.trim()) {
            ttsPlayer?.skipSegment(myReply, segment);
            emitSegmentPlaying(myReply, segment);
            return;
          }
          if (!ttsPlayer) {
            emitSegmentPlaying(myReply, segment);
            return;
          }
          expectedVoicedSegments.add(segment);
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
          const { hungUp: hungUpEvent, hungUpReason, ...publicDone } = event;
          let doneEvent: CallEvent = publicDone;
          if (!store.isClosed) {
            try {
              const turnNow = new Date(nowMs());
              if (publicDone.affinity !== null) {
                const rewarded = await store.enqueueWrite(() =>
                  store.getDatabase().transaction(() =>
                    recordAchievementProgressInTx(store.getDatabase(), {
                      characterId: character.id,
                      now: turnNow,
                      turns: 1,
                      tier: publicDone.affinity!.tier,
                    }),
                  ),
                );
                doneEvent = {
                  ...publicDone,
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
                        publicDone.message.id,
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
                  ...publicDone,
                  message: {
                    ...publicDone.message,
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

          const finalCooldownUntil =
            doneEvent.type === "done" ? (doneEvent.affinity?.cooldown_until ?? null) : null;
          if (hungUpEvent || finalCooldownUntil !== null) {
            pendingSheHangUp = true;
            scheduledHangUp = {
              reason:
                hungUpReason ?? (finalCooldownUntil !== null ? "cooldown" : "she_hung_up"),
              event: hungUpEvent ?? null,
              cooldownUntil: finalCooldownUntil,
            };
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

    if (scheduledHangUp && !hungUp && !cleaned) {
      void finishWithSheHangUp(
        myReply,
        scheduledHangUp.reason,
        scheduledHangUp.event,
        scheduledHangUp.cooldownUntil,
      );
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

    // 5. Connect realtime STT (Bailian or Soniox) and report service health.
    try {
      sttSession = await connectSttFn({
        provider: sttKey!.provider,
        apiKey: sttKey!.api_key,
        region: sttKey!.region ?? null,
        hotWords,
        signal,
        callbacks: {
          onInterim: (text) => {
            if (!hungUp && !cleaned && !pendingSheHangUp) {
              handlers.onHearing(text);
            }
          },
          onFinal: (text) => {
            if (hungUp || cleaned || pendingSheHangUp) return;
            statusTracker?.record("stt", true);
            handlers.onHearing("");
            void dispatchTurn(text);
          },
          onSpeechStart: () => {
            if (hungUp || cleaned || !micEnabled || pendingSheHangUp) return;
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
            statusTracker?.record("stt", false);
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
      statusTracker?.record("stt", true);
    } catch (sttErr) {
      if (!isAbortError(sttErr) && !signal?.aborted) {
        statusTracker?.record("stt", false);
      }
      throw sttErr;
    }

    if (signal?.aborted || !audioGrant.isCurrent()) {
      throw createAbortError();
    }

    // 6. Initialize OrderedTtsPlayer when Fish Audio key & voiceId are available,
    //    wrapping `fetchImpl` so every Fish Audio synthesis outcome updates `statusTracker("tts")`.
    if (hasTtsKey && voiceId) {
      const baseTtsFetch = await resolveCallTtsFetch(deps?.fetchImpl);
      const trackedTtsFetch: typeof fetch = async (input, init) => {
        try {
          const res = await baseTtsFetch(input, init);
          statusTracker?.record("tts", res.ok);
          return res;
        } catch (err) {
          if (!isAbortError(err) && !init?.signal?.aborted) {
            statusTracker?.record("tts", false);
          }
          throw err;
        }
      };

      ttsPlayer = createTtsPlayerFn({
        apiKey: ttsKey!.api_key,
        model: ttsKey!.model ?? DEFAULT_FISH_AUDIO_MODEL,
        voiceId,
        sampleRate: sampleRateForQuality(preferences.quality),
        readings,
        phoneTexture: preferences.phoneTexture,
        textOnly: preferences.muted,
        fetchImpl: trackedTtsFetch,
        onSegmentPlaying: (reply, segment) => {
          if (reply === activePlaybackReply && expectedVoicedSegments.has(segment)) {
            settledVoicedSegments.add(segment);
          }
          emitSegmentPlaying(reply, segment);
        },
        onSegmentSkipped: (reply, segment) => {
          if (reply === activePlaybackReply && expectedVoicedSegments.has(segment)) {
            settledVoicedSegments.add(segment);
          }
          emitSegmentPlaying(reply, segment);
          notifyPlaybackProgress();
        },
        onBotStartedSpeaking: () => {
          botSpeaking = true;
          if (!hungUp && !cleaned) {
            handlers.onEvent({ type: "bot-started-speaking" });
          }
        },
        onBotStoppedSpeaking: () => {
          botSpeaking = false;
          if (!hungUp && !cleaned) {
            handlers.onEvent({ type: "bot-stopped-speaking" });
          }
          notifyPlaybackProgress();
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

    connectedAt = nowMs();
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
      if (hungUp || cleaned || pendingSheHangUp) return;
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
