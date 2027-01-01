import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AudioBuffer,
  AudioBufferQueueSourceNode,
  AudioBufferSourceNode,
  AudioContext,
  BiquadFilterNode,
  GainNode,
} from "react-native-audio-api";

vi.mock("expo/fetch", () => ({
  fetch: globalThis.fetch,
}));

vi.mock("expo-crypto", () => ({
  getRandomBytes: (size: number) => new Uint8Array(size).fill(0xab),
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => {}),
  deleteItemAsync: vi.fn(async () => {}),
}));

vi.mock("react-native-mmkv", () => ({
  createMMKV: vi.fn(() => ({
    getString: () => undefined,
    set: () => {},
    remove: () => false,
    getAllKeys: () => [],
    clearAll: () => {},
  })),
}));

vi.mock("react-native", () => ({
  AppState: { currentState: "active" },
  Platform: { OS: "ios", Version: 18 },
}));

vi.mock("@notifee/react-native", () => ({
  default: {
    registerForegroundService: vi.fn(),
    createChannel: vi.fn(async () => "channel"),
    displayNotification: vi.fn(async () => "notif"),
    stopForegroundService: vi.fn(async () => {}),
    cancelNotification: vi.fn(async () => {}),
  },
  AndroidForegroundServiceType: { FOREGROUND_SERVICE_TYPE_MICROPHONE: 128 },
  AndroidImportance: { LOW: 2 },
}));

vi.mock("@mobile/runtime/engineContainer", () => ({
  handleLocalApiRequest: vi.fn(),
  getLocalServiceStatusTracker: vi.fn(() => null),
  registerLocalAbort: vi.fn(() => () => {}),
}));

vi.mock("@mobile/runtime/storage", () => ({
  getAppMode: () => "local",
  getActiveServerOrigin: () => null,
  getActiveBearerToken: () => null,
}));

import type { CallEvent } from "@/lib/api";
import type { Rewarded } from "@/lib/rewards";
import { acquireAudio, resetAudioCoordinator } from "@mobile/adapters/audioCoordinator";
import {
  BARS,
  createNativeReadAloudController,
  KEPT,
  peaksOf,
  readAloudKey,
  type Said,
} from "@mobile/adapters/readAloud.native";
import type { PublicCatalog } from "@mobile/engine/catalogTypes";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import { tokenizeForFts } from "@mobile/engine/enhancement/memory";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { RECALL_STORY_TOOL } from "@mobile/engine/stories/storyCorpus";
import { readAffinityInTx } from "@mobile/engine/gameplay/affinity";
import { LlmClientError, type LocalLlmSettings } from "@mobile/engine/llm/types";
import { listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { clearWeatherCacheForTest } from "@mobile/engine/prompt/weather";
import { createServiceStatusTracker } from "@mobile/engine/serviceStatus";
import {
  buildPronunciationDictionary,
  checkFishAudioKey,
  FISH_CREDIT_URL,
  FISH_TTS_HTTP_URL,
  sampleRateForQuality,
  spokenByModel,
  synthesizeFishTts,
} from "@mobile/engine/voice/fishTts";
import { FISH_TTS_WS_URL } from "@mobile/engine/voice/fishWsTts";
import { decodeMsgPack, encodeMsgPack } from "@mobile/engine/voice/msgpack";
import {
  buildBailianVocabulary,
  buildHotWords,
  HOT_WORD_WEIGHT,
  LATIN_HOT_WORD_WEIGHT,
} from "@mobile/engine/voice/hotWords";
import {
  decideEmotionAndNod,
  judgeCallSegmentEmotion,
  startLocalCall,
} from "@mobile/engine/voice/localCall";
import { OrderedTtsPlayer } from "@mobile/engine/voice/orderedTtsPlayer";
import {
  BAILIAN_PACKET_BYTES,
  BAILIAN_REGION_URLS,
  BAILIAN_STT_MODEL,
  checkBailianSttKey,
  checkSonioxSttKey,
  connectLocalStt,
  SONIOX_MODELS_URL,
  SONIOX_STT_MODEL,
  SONIOX_WS_URL,
  type LocalSttCallbacks,
} from "@mobile/engine/voice/sttClient";

// --- Shared WebSocket mock ---

class MockWebSocket {
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readonly protocols: unknown;
  readonly options: { headers?: Record<string, string> } | undefined;
  readonly sent: Array<string | ArrayBuffer> = [];
  readyState = 0; // CONNECTING

  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;

  constructor(
    url: string,
    protocols?: unknown,
    options?: { headers?: Record<string, string> },
  ) {
    this.url = url;
    this.protocols = protocols;
    this.options = options;
    MockWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }

  emitError(message = "socket error"): void {
    this.onerror?.({ message });
  }
}

// --- Shared mock AudioContext helpers ---

function makeMockAudioBuffer(samples: Float32Array, duration: number, sampleRate = 24000): AudioBuffer {
  return {
    length: samples.length,
    duration,
    sampleRate,
    numberOfChannels: 1,
    getChannelData: () => samples,
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function makeMockQueueAudioContext(opts?: {
  decodeImpl?: (buf: ArrayBuffer) => Promise<AudioBuffer>;
}) {
  const filters: Array<{
    type: string;
    frequency: { value: number };
    Q: { value: number };
    connectedTo: unknown[];
    connect: (dest: unknown) => unknown;
  }> = [];

  const gainNode = {
    gain: { value: 1 },
    connectedTo: [] as unknown[],
    connect(dest: unknown) {
      this.connectedTo.push(dest);
      return dest;
    },
  };

  let nextBufferId = 1;
  const enqueued: Array<{ id: string; buffer: AudioBuffer }> = [];
  let clearCount = 0;
  let startCount = 0;
  let stopCount = 0;
  let onbufferended: ((ev: { bufferId: string; isLastBufferInQueue: boolean }) => void) | null = null;

  const queueSource = {
    connectedTo: [] as unknown[],
    connect(dest: unknown) {
      this.connectedTo.push(dest);
      return dest;
    },
    disconnect: vi.fn(),
    start() {
      startCount += 1;
    },
    stop() {
      stopCount += 1;
    },
    enqueueBuffer(buffer: AudioBuffer) {
      const id = String(nextBufferId++);
      enqueued.push({ id, buffer });
      return id;
    },
    clearBuffers() {
      clearCount += 1;
    },
    get onbufferended() {
      return onbufferended;
    },
    set onbufferended(cb) {
      onbufferended = cb;
    },
  };

  let state: "running" | "suspended" | "closed" = "running";
  const closeFn = vi.fn(async () => {
    state = "closed";
  });

  const context = {
    destination: { kind: "destination" },
    get state() {
      return state;
    },
    currentTime: 0,
    resume: vi.fn(async () => {
      state = "running";
    }),
    close: closeFn,
    createGain: () => gainNode as unknown as GainNode,
    createBufferQueueSource: () => queueSource as unknown as AudioBufferQueueSourceNode,
    createBiquadFilter: () => {
      const f = {
        type: "lowpass",
        frequency: { value: 0 },
        Q: { value: 0 },
        connectedTo: [] as unknown[],
        connect(dest: unknown) {
          this.connectedTo.push(dest);
          return dest;
        },
      };
      filters.push(f);
      return f as unknown as BiquadFilterNode;
    },
    decodeAudioData: vi.fn(async (raw: ArrayBuffer) => {
      if (opts?.decodeImpl) return opts.decodeImpl(raw);
      return makeMockAudioBuffer(new Float32Array([0.2, 0.4, 0.8, 0.1]), 1.5);
    }),
  } as unknown as AudioContext;

  return {
    context,
    filters,
    gainNode,
    enqueued,
    getClearCount: () => clearCount,
    getStartCount: () => startCount,
    getStopCount: () => stopCount,
    emitBufferEnded: (bufferId: string, isLastBufferInQueue = false) => {
      onbufferended?.({ bufferId, isLastBufferInQueue });
    },
    closeFn,
  };
}

// --- Tests ---

describe("fishTts", () => {
  it("keeps paired tags only for s3-pro-free / s3-pro / drama-3 and strips them for other models while preserving [cue]", () => {
    const sample =
      "[shyly] <whisper>内緒だよ</whisper> <emphasis>本当</emphasis><soft>ね</soft><fast>急いで</fast><slow>ゆっくり</slow><stress>ここ</stress><forceful>絶対</forceful>";

    expect(spokenByModel(sample, "s3-pro-free")).toBe(sample);
    expect(spokenByModel(sample, "s3-pro")).toBe(sample);
    expect(spokenByModel(sample, "drama-3")).toBe(sample);

    const stripped = "[shyly] 内緒だよ 本当ね急いでゆっくりここ絶対";
    expect(spokenByModel(sample, "s2.1-pro")).toBe(stripped);
    expect(spokenByModel(sample, "s2-pro")).toBe(stripped);
    expect(spokenByModel(sample, "s1")).toBe(stripped);
  });

  it("builds Fish Audio pronunciation_dictionary keeping only entries with phonemes", () => {
    expect(buildPronunciationDictionary([])).toEqual([]);
    expect(
      buildPronunciationDictionary([
        { written: "櫻木真乃", kana: "さくらぎ まの", phonemes: "sa0ku1ra1gi0ma1no0" },
        { written: "未填写音素", kana: "みていぎ", phonemes: "" },
        { written: "283プロ", kana: "つばさプロ", phonemes: "tsu0ba1sa0pu0ro0" },
      ]),
    ).toEqual([
      {
        items: [
          { key: "櫻木真乃", value: "sa0ku1ra1gi0ma1no0", case_sensitive: true },
          { key: "283プロ", value: "tsu0ba1sa0pu0ro0", case_sensitive: true },
        ],
      },
    ]);
  });

  it("maps call quality presets to expected sample rates", () => {
    expect(sampleRateForQuality("low")).toBe(32000);
    expect(sampleRateForQuality("standard")).toBe(32000);
    expect(sampleRateForQuality("high")).toBe(44100);
  });

  it("sends Fish Audio TTS requests with required headers, privacy flags, and maps 401/402/429 errors", async () => {
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]).buffer;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(FISH_TTS_HTTP_URL);
      expect(init?.method).toBe("POST");
      expect(init?.credentials).toBe("omit");
      expect(init?.cache).toBe("no-store");
      expect(init?.headers).toEqual({
        Authorization: "Bearer fish-secret-key",
        model: "s2.1-pro",
        "Content-Type": "application/json",
      });
      const parsed = JSON.parse(String(init?.body));
      expect(parsed).toEqual({
        text: "[shyly] おはよう",
        reference_id: "voice-mano",
        format: "mp3",
        sample_rate: 44100,
        mp3_bitrate: 128,
        latency: "normal",
        pronunciation_dictionary: [
          { items: [{ key: "真乃", value: "ma1no0", case_sensitive: true }] },
        ],
      });
      return new Response(mp3Bytes, { status: 200, headers: { "content-type": "audio/mpeg" } });
    });

    const audio = await synthesizeFishTts({
      apiKey: "fish-secret-key",
      model: "s2.1-pro",
      voiceId: "voice-mano",
      text: "[shyly] <whisper>おはよう</whisper>",
      sampleRate: 44100,
      latency: "normal",
      readings: [{ written: "真乃", kana: "まの", phonemes: "ma1no0" }],
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(new Uint8Array(audio)).toEqual(new Uint8Array(mp3Bytes));

    // 401 -> own_key (422)
    await expect(
      synthesizeFishTts({
        apiKey: "bad-key",
        voiceId: "v1",
        text: "こんにちは",
        fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 422, code: "own_key" });

    // 402 -> own_key (422) mentioning insufficient credit
    await expect(
      synthesizeFishTts({
        apiKey: "empty-key",
        voiceId: "v1",
        text: "こんにちは",
        fetchImpl: (async () => new Response("payment required", { status: 402 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: "own_key",
      message: expect.stringContaining("余额不足"),
    });

    // 429 -> rate_limit
    await expect(
      synthesizeFishTts({
        apiKey: "busy-key",
        voiceId: "v1",
        text: "こんにちは",
        fetchImpl: (async () => new Response("too many", { status: 429 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 429, code: "rate_limit" });
  });

  it("checks Fish Audio API credit and enforces positive balance only for paid models", async () => {
    const zeroCreditFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(FISH_CREDIT_URL);
      expect(init?.credentials).toBe("omit");
      expect(init?.cache).toBe("no-store");
      return new Response(JSON.stringify({ credit: "0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    // Free models pass with zero credit
    await expect(
      checkFishAudioKey("fish-key", "s3-pro-free", zeroCreditFetch as unknown as typeof fetch),
    ).resolves.toEqual({ ok: true });
    await expect(
      checkFishAudioKey("fish-key", "s2.1-pro-free", zeroCreditFetch as unknown as typeof fetch),
    ).resolves.toEqual({ ok: true });

    // Paid model rejected when credit <= 0
    await expect(
      checkFishAudioKey("fish-key", "s3-pro", zeroCreditFetch as unknown as typeof fetch),
    ).rejects.toMatchObject({ status: 422, code: "own_key" });

    // Paid model passes when credit > 0
    const fundedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ credit: "12.5" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      checkFishAudioKey("fish-key", "s3-pro", fundedFetch as unknown as typeof fetch),
    ).resolves.toEqual({ ok: true });
  });
});

describe("hotWords", () => {
  it("extracts ordered hot words excluding lone surnames, single chars, duplicates, and overlong terms", () => {
    const catalog = {
      generated_at: "2026-01-01T00:00:00Z",
      readings: [
        { written: "櫻木真乃", kana: "さくらぎ まの", phonemes: "sa0ku1ra1gi0ma1no0" },
        { written: "櫻木", kana: "さくらぎ", phonemes: "sa0ku1ra1gi0" }, // lone surname -> excluded
        { written: "真乃", kana: "まの", phonemes: "ma1no0" },
        { written: "巡", kana: "めぐる", phonemes: "me0gu1ru0" }, // single char -> excluded
        { written: "有栖川夏葉", kana: "ありすがわ なつは", phonemes: "a0ri1su1ga0wa0" },
        { written: "有栖川", kana: "ありすがわ", phonemes: "a0ri1su1ga0wa0" }, // 3-char surname -> excluded
        { written: "283プロ", kana: "つばさプロ", phonemes: "tsu0ba1sa0pu0ro0" },
        { written: "这是一段超过十五个字符限制的超长中文热词测试", kana: "", phonemes: "" },
        { written: "one two three four five six seven eight", kana: "", phonemes: "" },
      ],
      characters: [
        {
          id: "mano",
          name: "櫻木真乃",
          name_zh: "樱木真乃",
        },
        {
          id: "natsuha",
          name: "有栖川夏葉",
          name_zh: "有栖川夏叶",
        },
      ],
      world: {
        as_of: "2026-01-01",
        office: { name: "283プロ", staff: [] },
        units: [
          { name: "illumination STARS", members: ["櫻木真乃"] },
          { name: "L'Antica", members: [] },
          { name: "放課後クライマックスガールズ", members: ["有栖川夏葉"] },
        ],
      },
    } as unknown as PublicCatalog;

    const words = buildHotWords(catalog);
    expect(words).toEqual([
      "櫻木真乃",
      "真乃",
      "有栖川夏葉",
      "283プロ",
      "樱木真乃",
      "有栖川夏叶",
      "夏叶",
      "illumination STARS",
      "L'Antica",
      "放課後クライマックスガールズ",
    ]);
    expect(words).not.toContain("櫻木");
    expect(words).not.toContain("有栖川");
    expect(words).not.toContain("巡");
  });

  it("assigns weight 50 to first 50 ASCII Latin words and weight 4 to overflow, digits, and CJK words", () => {
    const latinWords = Array.from({ length: 55 }, (_, i) => `Unit${i + 1}`);
    const words = [...latinWords, "283", "櫻木真乃", "283プロ"];
    const vocab = buildBailianVocabulary(words);

    expect(vocab["Unit1"]).toBe(LATIN_HOT_WORD_WEIGHT);
    expect(vocab["Unit50"]).toBe(LATIN_HOT_WORD_WEIGHT);
    expect(vocab["Unit51"]).toBe(HOT_WORD_WEIGHT);
    expect(vocab["Unit55"]).toBe(HOT_WORD_WEIGHT);
    expect(vocab["283"]).toBe(HOT_WORD_WEIGHT);
    expect(vocab["櫻木真乃"]).toBe(HOT_WORD_WEIGHT);
    expect(vocab["283プロ"]).toBe(HOT_WORD_WEIGHT);
  });
});

describe("sttClient", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs Bailian DashScope protocol: run-task, 3200B PCM framing, 1s silence keepalive, heartbeat/punctuation filtering", async () => {
    const events: string[] = [];
    const connectPromise = connectLocalStt({
      provider: "bailian",
      apiKey: "sk-bailian-123",
      region: "beijing",
      hotWords: ["L'Antica", "真乃"],
      callbacks: {
        onInterim: (t) => events.push(`interim:${t}`),
        onFinal: (t) => events.push(`final:${t}`),
        onSpeechStart: () => events.push("speech-start"),
        onSpeechEnd: () => events.push("speech-end"),
        onError: (e) => events.push(`error:${e.message}`),
        onClose: () => events.push("close"),
      },
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe(BAILIAN_REGION_URLS.beijing);
    expect(ws.options?.headers).toEqual({ Authorization: "bearer sk-bailian-123" });

    ws.emitOpen();
    expect(ws.sent).toHaveLength(1);
    const runTask = JSON.parse(String(ws.sent[0]));
    expect(runTask.header.action).toBe("run-task");
    expect(runTask.payload.model).toBe(BAILIAN_STT_MODEL);
    expect(runTask.payload.parameters).toMatchObject({
      format: "pcm",
      sample_rate: 16000,
      vad_model: "near_meeting_16k",
      language_hints: ["zh", "ja"],
      heartbeat: true,
      vocabulary: { "L'Antica": 50, 真乃: 4 },
    });

    ws.emitMessage({ header: { event: "task-started", task_id: runTask.header.task_id } });
    const session = await connectPromise;

    // 1600B held + 2000B -> flushes 1 packet of 3200B, keeps 400B held
    session.sendPcm(new Uint8Array(1600).fill(7));
    expect(ws.sent).toHaveLength(1);
    session.sendPcm(new Uint8Array(2000).fill(9));
    expect(ws.sent).toHaveLength(2);
    expect((ws.sent[1] as ArrayBuffer).byteLength).toBe(BAILIAN_PACKET_BYTES);

    // Muting discards held audio; after 1s timer fires a 3200B zero-filled silence keepalive frame
    session.setMuted(true);
    session.sendPcm(new Uint8Array(3200).fill(5));
    expect(ws.sent).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(ws.sent).toHaveLength(3);
    const keepaliveBytes = new Uint8Array(ws.sent[2] as ArrayBuffer);
    expect(keepaliveBytes.byteLength).toBe(BAILIAN_PACKET_BYTES);
    expect(keepaliveBytes.every((b) => b === 0)).toBe(true);

    // Heartbeat and punctuation-only sentences are ignored
    ws.emitMessage({
      header: { event: "result-generated" },
      payload: { output: { sentence: { text: "heartbeat", heartbeat: true } } },
    });
    ws.emitMessage({
      header: { event: "result-generated" },
      payload: { output: { sentence: { text: "……。  ", sentence_end: true } } },
    });
    expect(events).toEqual([]);

    // Real interim -> final utterance
    ws.emitMessage({
      header: { event: "result-generated" },
      payload: { output: { sentence: { text: "你好", sentence_end: false } } },
    });
    ws.emitMessage({
      header: { event: "result-generated" },
      payload: { output: { sentence: { text: "你好真乃！", sentence_end: true } } },
    });
    expect(events).toEqual(["speech-start", "interim:你好", "final:你好真乃！", "speech-end"]);

    // Close sends finish-task and resolves cleanly upon task-finished
    const closePromise = session.close();
    const finishFrame = JSON.parse(String(ws.sent[ws.sent.length - 1]));
    expect(finishFrame.header.action).toBe("finish-task");
    ws.emitMessage({ header: { event: "task-finished" } });
    await closePromise;
    expect(events[events.length - 1]).toBe("close");
  });

  it("checkBailianSttKey falls back from beijing to singapore and finishes task immediately", async () => {
    const checkPromise = checkBailianSttKey(
      "sk-intl-key",
      undefined,
      MockWebSocket as unknown as typeof WebSocket,
    );

    // First attempt: beijing rejected
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toBe(BAILIAN_REGION_URLS.beijing);
    MockWebSocket.instances[0].emitError("401 Unauthorized");

    await Promise.resolve();
    await Promise.resolve();

    // Second attempt: singapore succeeds
    expect(MockWebSocket.instances).toHaveLength(2);
    const sgWs = MockWebSocket.instances[1];
    expect(sgWs.url).toBe(BAILIAN_REGION_URLS.singapore);
    sgWs.emitOpen();
    const runMsg = JSON.parse(String(sgWs.sent[0]));
    sgWs.emitMessage({ header: { event: "task-started", task_id: runMsg.header.task_id } });

    const res = await checkPromise;
    expect(res).toEqual({ region: "singapore" });
    const finishMsg = JSON.parse(String(sgWs.sent[1]));
    expect(finishMsg.header.action).toBe("finish-task");
    expect(sgWs.readyState).toBe(3);
  });

  it("runs Soniox protocol: initial config, 5s keepalive, finalBuffer + nonFinal assembly, <end>/<fin> finals, finalize()", async () => {
    const events: string[] = [];
    const connectPromise = connectLocalStt({
      provider: "soniox",
      apiKey: "soniox-secret",
      hotWords: ["noctchill", "浅仓透"],
      callbacks: {
        onInterim: (t) => events.push(`interim:${t}`),
        onFinal: (t) => events.push(`final:${t}`),
        onSpeechStart: () => events.push("speech-start"),
        onSpeechEnd: () => events.push("speech-end"),
        onError: (e) => events.push(`error:${e.message}`),
        onClose: () => events.push("close"),
      },
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });

    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe(SONIOX_WS_URL);
    ws.emitOpen();

    const session = await connectPromise;
    const initPayload = JSON.parse(String(ws.sent[0]));
    expect(initPayload).toMatchObject({
      api_key: "soniox-secret",
      model: SONIOX_STT_MODEL,
      enable_endpoint_detection: true,
      language_hints: ["zh", "ja"],
      context: { terms: ["noctchill", "浅仓透"] },
    });

    // 5s keepalive frame
    vi.advanceTimersByTime(5000);
    expect(JSON.parse(String(ws.sent[1]))).toEqual({ type: "keepalive" });

    // Interim assembly: final tokens + non-final tokens
    ws.emitMessage({
      tokens: [
        { text: "今天", is_final: true },
        { text: "天气", is_final: false },
      ],
    });
    ws.emitMessage({
      tokens: [
        { text: "真不错", is_final: true },
        { text: "<end>", is_final: true },
      ],
    });

    // Manual finalize() -> <fin>
    session.finalize();
    expect(JSON.parse(String(ws.sent[ws.sent.length - 1]))).toEqual({ type: "finalize" });

    ws.emitMessage({
      tokens: [
        { text: "晚安", is_final: true },
        { text: "<fin>", is_final: true },
      ],
    });

    expect(events).toEqual([
      "speech-start",
      "interim:今天天气",
      "final:今天真不错",
      "speech-end",
      "speech-start",
      "final:晚安",
      "speech-end",
    ]);

    await session.close();
    expect(ws.sent[ws.sent.length - 1]).toBe("");
  });

  it("checkSonioxSttKey queries /v1/models and maps 401 to own_key", async () => {
    const okFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(SONIOX_MODELS_URL);
      expect(init?.credentials).toBe("omit");
      expect(init?.cache).toBe("no-store");
      expect(init?.headers).toEqual({ Authorization: "Bearer soniox-ok" });
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    });

    await expect(
      checkSonioxSttKey("soniox-ok", okFetch as unknown as typeof fetch),
    ).resolves.toEqual({ ok: true });

    await expect(
      checkSonioxSttKey(
        "soniox-bad",
        (async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({ status: 422, code: "own_key" });
  });

  it("aborts Bailian handshake immediately on AbortSignal, closes WS, clears timers, and skips fallback regions", async () => {
    const callbacks = {
      onInterim: vi.fn(),
      onFinal: vi.fn(),
      onSpeechStart: vi.fn(),
      onSpeechEnd: vi.fn(),
      onError: vi.fn(),
      onClose: vi.fn(),
    };

    // Already-aborted signal rejects without opening any WebSocket
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      connectLocalStt({
        provider: "bailian",
        apiKey: "sk-bailian-abort",
        hotWords: [],
        callbacks,
        signal: preAborted.signal,
        WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(MockWebSocket.instances).toHaveLength(0);

    // Mid-handshake abort immediately closes the Beijing WS, clears its timer, and does not try Singapore
    const controller = new AbortController();
    const connectPromise = connectLocalStt({
      provider: "bailian",
      apiKey: "sk-bailian-abort",
      hotWords: [],
      callbacks,
      signal: controller.signal,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0];
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    await expect(connectPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(ws.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("aborts Soniox handshake immediately on AbortSignal, closes WS, and clears connect timer", async () => {
    const callbacks = {
      onInterim: vi.fn(),
      onFinal: vi.fn(),
      onSpeechStart: vi.fn(),
      onSpeechEnd: vi.fn(),
      onError: vi.fn(),
      onClose: vi.fn(),
    };

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      connectLocalStt({
        provider: "soniox",
        apiKey: "soniox-abort",
        hotWords: [],
        callbacks,
        signal: preAborted.signal,
        WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(MockWebSocket.instances).toHaveLength(0);

    const controller = new AbortController();
    const connectPromise = connectLocalStt({
      provider: "soniox",
      apiKey: "soniox-abort",
      hotWords: [],
      callbacks,
      signal: controller.signal,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0];
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    await expect(connectPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(ws.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("OrderedTtsPlayer", () => {
  it("enqueues decoded buffers strictly in segment order despite out-of-order network completion, applies phone texture & GainNode mute, and interrupts cleanly", async () => {
    let resolveSeg0!: (res: Response) => void;
    let resolveSeg1!: (res: Response) => void;
    const signals: AbortSignal[] = [];

    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      const body = JSON.parse(String(init?.body)) as { text: string };
      if (body.text.includes("一番目")) {
        return new Promise<Response>((resolve) => {
          resolveSeg0 = resolve;
        });
      }
      if (body.text.includes("二番目")) {
        return new Promise<Response>((resolve) => {
          resolveSeg1 = resolve;
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        });
      });
    });

    const mockAudio = makeMockQueueAudioContext({
      decodeImpl: async (raw) => {
        const tag = new Uint8Array(raw)[0];
        return makeMockAudioBuffer(new Float32Array([tag]), 1.0);
      },
    });

    const events: string[] = [];
    const player = new OrderedTtsPlayer({
      apiKey: "fish-key",
      voiceId: "voice-1",
      sampleRate: 24000,
      phoneTexture: true,
      textOnly: false,
      onSegmentPlaying: (reply, seg) => events.push(`playing:${reply}:${seg}`),
      onBotStartedSpeaking: () => events.push("bot-start"),
      onBotStoppedSpeaking: () => events.push("bot-stop"),
      onError: (err) => events.push(`error:${err.message}`),
      fetchImpl: fetchMock as unknown as typeof fetch,
      createAudioContext: () => mockAudio.context,
    });

    player.enqueueSegment(1, 0, "一番目");
    player.enqueueSegment(1, 1, "二番目");

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // 4-stage phone texture chain: highpass 300Hz x2 + lowpass 3400Hz x2, Q = Math.SQRT1_2
    expect(mockAudio.filters).toHaveLength(4);
    expect(mockAudio.filters.map((f) => [f.type, f.frequency.value, f.Q.value])).toEqual([
      ["highpass", 300, Math.SQRT1_2],
      ["highpass", 300, Math.SQRT1_2],
      ["lowpass", 3400, Math.SQRT1_2],
      ["lowpass", 3400, Math.SQRT1_2],
    ]);

    // Segment 1 resolves BEFORE Segment 0 -> must wait and NOT enqueue out of order
    resolveSeg1(new Response(new Uint8Array([2]).buffer, { status: 200 }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockAudio.enqueued).toHaveLength(0);

    // Segment 0 resolves -> both 0 and 1 enqueue strictly in order 0 -> 1
    resolveSeg0(new Response(new Uint8Array([1]).buffer, { status: 200 }));
    await vi.waitFor(() => {
      expect(mockAudio.enqueued).toHaveLength(2);
    });
    expect(mockAudio.enqueued[0].buffer.getChannelData(0)[0]).toBe(1);
    expect(mockAudio.enqueued[1].buffer.getChannelData(0)[0]).toBe(2);
    expect(events).toEqual(["bot-start", "playing:1:0"]);

    // Segment 0 ends -> segment 1 begins playing
    mockAudio.emitBufferEnded(mockAudio.enqueued[0].id, false);
    expect(events).toEqual(["bot-start", "playing:1:0", "playing:1:1"]);

    // Mute toggle adjusts GainNode immediately
    player.setTextOnly(true);
    expect(mockAudio.gainNode.gain.value).toBe(0);
    player.setTextOnly(false);
    expect(mockAudio.gainNode.gain.value).toBe(1);

    // Enqueue a pending segment 2 and interrupt -> aborts HTTP, clears queue, stops speaking
    player.enqueueSegment(1, 2, "三番目");
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    player.interrupt();
    expect(signals[2]?.aborted).toBe(true);
    expect(mockAudio.getClearCount()).toBe(1);
    expect(events).toEqual(["bot-start", "playing:1:0", "playing:1:1", "bot-stop"]);

    await player.dispose();
    expect(mockAudio.closeFn).toHaveBeenCalledTimes(1);
  });

  it("never deadlocks on empty Japanese segments, mid-reply textOnly skips, or single-segment TTS failures", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { text: string };
      if (body.text.includes("失敗")) {
        return new Response("upstream error", { status: 500 });
      }
      if (body.text.includes("二番目")) {
        return new Response(new Uint8Array([22]).buffer, { status: 200 });
      }
      if (body.text.includes("四番目")) {
        return new Response(new Uint8Array([44]).buffer, { status: 200 });
      }
      return new Response(new Uint8Array([99]).buffer, { status: 200 });
    });

    const mockAudio = makeMockQueueAudioContext({
      decodeImpl: async (raw) => {
        const tag = new Uint8Array(raw)[0];
        return makeMockAudioBuffer(new Float32Array([tag]), 1.0);
      },
    });

    const events: string[] = [];
    const player = new OrderedTtsPlayer({
      apiKey: "fish-key",
      voiceId: "voice-1",
      sampleRate: 24000,
      phoneTexture: false,
      textOnly: false,
      onSegmentPlaying: (reply, seg) => events.push(`playing:${reply}:${seg}`),
      onSegmentSkipped: (reply, seg) => events.push(`skipped:${reply}:${seg}`),
      onBotStartedSpeaking: () => events.push("bot-start"),
      onBotStoppedSpeaking: () => events.push("bot-stop"),
      onError: (err) => events.push(`error:${err.message}`),
      fetchImpl: fetchMock as unknown as typeof fetch,
      createAudioContext: () => mockAudio.context,
    });

    // Segment 0: empty Japanese -> explicitly skipped immediately without deadlock
    player.skipSegment(1, 0);
    // Segment 1: user toggled textOnly mid-reply -> explicitly skipped
    player.setTextOnly(true);
    player.skipSegment(1, 1);
    // Segment 2: user toggled voice back on -> plays normally
    player.setTextOnly(false);
    player.enqueueSegment(1, 2, "二番目");
    // Segment 3: Fish Audio returns 500 -> skipped after segment 2 finishes
    player.enqueueSegment(1, 3, "失敗する段");
    // Segment 4: succeeds and plays right after segment 2/3 without stalling
    player.enqueueSegment(1, 4, "四番目");

    await vi.waitFor(() => {
      expect(mockAudio.enqueued).toHaveLength(2);
    });

    expect(mockAudio.enqueued[0].buffer.getChannelData(0)[0]).toBe(22);
    expect(mockAudio.enqueued[1].buffer.getChannelData(0)[0]).toBe(44);
    const playbackEvents = events.filter((e) => !e.startsWith("error:"));
    const errorEvents = events.filter((e) => e.startsWith("error:"));
    expect(errorEvents).toHaveLength(1);
    expect(playbackEvents).toEqual([
      "skipped:1:0",
      "skipped:1:1",
      "bot-start",
      "playing:1:2",
    ]);

    // When segment 2 finishes, skipped segment 3 is surfaced before segment 4 starts playing
    mockAudio.emitBufferEnded(mockAudio.enqueued[0].id, false);
    expect(events.filter((e) => !e.startsWith("error:")).slice(-2)).toEqual([
      "skipped:1:3",
      "playing:1:4",
    ]);

    mockAudio.emitBufferEnded(mockAudio.enqueued[1].id, true);
    expect(events[events.length - 1]).toBe("bot-stop");

    await player.dispose();
  });
});

describe("LocalConversationEngine call extensions", () => {
  let store: LocalStore;
  let characterId: string;

  beforeEach(() => {
    clearWeatherCacheForTest();
    store = new LocalStore(openNodeSqlite(":memory:"));
    characterId = listBundledCharacters()[0].id;
  });

  afterEach(async () => {
    await store.close();
  });

  it("emits onSegmentComplete with voiced Japanese cues and overrides reasoning_effort when forCall is true", async () => {
    const conv = await store.createConversation(characterId);
    const settings: LocalLlmSettings = {
      chat: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-call",
        model: "gpt-5",
        reasoningEffort: "high",
      },
    };

    const capturedBodies: Array<Record<string, unknown>> = [];
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      capturedBodies.push(JSON.parse(String(init?.body)));
      const chunks = [
        "<ja>[shyly] <whisper>おはよう！</whisper></ja><zh>早上好！</zh>",
        "<ja>今日もよろしくね。</ja><zh>今天也请多关照。</zh>",
      ];
      const sse =
        chunks
          .map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`)
          .join("") + "data: [DONE]\n\n";
      return new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(encoder.encode(sse));
            ctrl.close();
          },
        }) as unknown as BodyInit,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const completed: Array<{ segment: number; voicedJa: string }> = [];
    for await (const _ev of engine.runTurn(conv.id, "早上好", {
      forCall: true,
      callReasoningEffort: "minimal",
      onSegmentComplete: (segment, voicedJa) => {
        completed.push({ segment, voicedJa });
      },
    })) {
      // consume
    }

    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0].reasoning_effort).toBe("minimal");
    expect(completed).toEqual([
      { segment: 0, voicedJa: "[shyly]<whisper>おはよう！</whisper>" },
      { segment: 1, voicedJa: "今日もよろしくね。" },
    ]);
  });

  it("unconditionally invokes onSegmentComplete even for empty Japanese segments so segment indices stay contiguous", async () => {
    const conv = await store.createConversation(characterId);
    const settings: LocalLlmSettings = {
      chat: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-call",
        model: "gpt-5",
      },
    };

    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      const sse =
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content:
                  "<ja></ja><zh>……（微微点头）</zh><ja>わかったよ。</ja><zh>我知道了。</zh>",
              },
            },
          ],
        })}\n\n` + "data: [DONE]\n\n";
      return new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(encoder.encode(sse));
            ctrl.close();
          },
        }) as unknown as BodyInit,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const completed: Array<{ segment: number; voicedJa: string }> = [];
    for await (const _ev of engine.runTurn(conv.id, "明白了吗", {
      forCall: true,
      onSegmentComplete: (segment, voicedJa) => {
        completed.push({ segment, voicedJa });
      },
    })) {
      // consume
    }

    expect(completed).toEqual([
      { segment: 0, voicedJa: "" },
      { segment: 1, voicedJa: "わかったよ。" },
    ]);
  });
});

describe("readAloud.native", () => {
  beforeEach(() => {
    resetAudioCoordinator();
  });

  afterEach(() => {
    resetAudioCoordinator();
  });

  it("computes 28-bar normalized RMS peaks matching frontend algorithm", () => {
    const silent = peaksOf(new Float32Array(280));
    expect(silent).toHaveLength(BARS);
    expect(silent.every((v) => v === 0.1)).toBe(true);

    const samples = new Float32Array(BARS * 10);
    // Bar 5 has amplitude 1.0, Bar 10 has amplitude 0.5, others 0
    for (let i = 50; i < 60; i++) samples[i] = 1.0;
    for (let i = 100; i < 110; i++) samples[i] = 0.5;
    const peaks = peaksOf(samples);
    expect(peaks).toHaveLength(BARS);
    expect(peaks[5]).toBeCloseTo(1.0, 5);
    expect(peaks[10]).toBeCloseTo(0.5, 5);
    expect(peaks[0]).toBe(0.1);
  });

  it("decodes, caches up to 30 entries (LRU), tracks playback position, and yields to incoming calls", async () => {
    let fakeTime = 0;
    let activeSourceEnded: (() => void) | null = null;
    const stopSpies: ReturnType<typeof vi.fn>[] = [];
    let ctxClosed = 0;

    const createContext = () => {
      let state: "running" | "suspended" | "closed" = "running";
      return {
        destination: {},
        get state() {
          return state;
        },
        get currentTime() {
          return fakeTime;
        },
        resume: vi.fn(async () => {
          state = "running";
        }),
        close: vi.fn(async () => {
          state = "closed";
          ctxClosed += 1;
        }),
        decodeAudioData: vi.fn(async () => {
          const samples = new Float32Array(280);
          samples.fill(0.5);
          return makeMockAudioBuffer(samples, 4.0);
        }),
        createBufferSource: vi.fn(() => {
          const stopSpy = vi.fn();
          stopSpies.push(stopSpy);
          const node = {
            buffer: null as AudioBuffer | null,
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: stopSpy,
            set onended(cb: (() => void) | null) {
              activeSourceEnded = cb;
            },
            get onended() {
              return activeSourceEnded;
            },
          };
          return node as unknown as AudioBufferSourceNode;
        }),
      } as unknown as AudioContext;
    };

    const voiceMock = vi.fn(async (_said: Said) => new Uint8Array([1, 2, 3, 4]).buffer);
    const controller = createNativeReadAloudController("local", {
      voice: voiceMock,
      createAudioContext: createContext,
      configureAudioSession: () => {},
    });

    const firstSaid: Said = { conversationId: "c1", kind: "reply", id: 1 };
    const firstKey = readAloudKey(firstSaid);
    controller.read(firstSaid);

    await vi.waitFor(() => {
      const st = controller.getState(firstKey);
      expect(st?.status).toBe("ready");
      if (st?.status === "ready") {
        expect(st.playing).toBe(true);
        expect(st.peaks).toHaveLength(BARS);
        expect(st.duration).toBe(4.0);
      }
    });

    // Advance context time -> getPosition reflects live progress
    fakeTime = 1.25;
    expect(controller.getPosition(firstKey)).toBeCloseTo(1.25, 3);

    // Pause keeps position; second playOrToggle resumes from cache without calling voiceMock again
    await controller.playOrToggle(firstSaid);
    expect(controller.getState(firstKey)).toMatchObject({ status: "ready", playing: false });
    expect(controller.getPosition(firstKey)).toBeCloseTo(1.25, 3);

    await controller.playOrToggle(firstSaid);
    expect(controller.getState(firstKey)).toMatchObject({ status: "ready", playing: true });
    expect(voiceMock).toHaveBeenCalledTimes(1);

    // Higher-priority call preempts read-aloud and closes AudioContext
    const callGrant = await acquireAudio("call");
    expect(callGrant).not.toBeNull();
    expect(controller.getState(firstKey)).toMatchObject({ status: "ready", playing: false });
    expect(ctxClosed).toBeGreaterThanOrEqual(1);
    callGrant!.release();

    // Fill cache past KEPT (30) -> oldest non-active entry evicted
    for (let id = 2; id <= KEPT + 2; id += 1) {
      const said: Said = { conversationId: "c1", kind: "reply", id };
      controller.read(said);
      await vi.waitFor(() => {
        expect(controller.getState(readAloudKey(said))?.status).toBe("ready");
      });
      controller.stop();
    }

    expect(controller.getState(firstKey)).toBeUndefined();
    expect(controller.getState(readAloudKey({ conversationId: "c1", kind: "reply", id: KEPT + 2 }))?.status).toBe(
      "ready",
    );

    controller.dispose();
  });

  it("does not recreate AudioContext after call preemption during TTS fetch and deactivates session only when grant is current", async () => {
    let resolveVoice!: (buf: ArrayBuffer) => void;
    const createContextSpy = vi.fn(() => {
      let state: "running" | "suspended" | "closed" = "running";
      return {
        destination: {},
        get state() {
          return state;
        },
        currentTime: 0,
        resume: vi.fn(async () => {
          state = "running";
        }),
        close: vi.fn(async () => {
          state = "closed";
        }),
        decodeAudioData: vi.fn(async () => makeMockAudioBuffer(new Float32Array(280).fill(0.5), 2.0)),
        createBufferSource: vi.fn(() => ({
          buffer: null as AudioBuffer | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          onended: null as (() => void) | null,
        })) as unknown as AudioContext["createBufferSource"],
      } as unknown as AudioContext;
    });
    const deactivateSpy = vi.fn();

    const controller = createNativeReadAloudController("local", {
      voice: () =>
        new Promise<ArrayBuffer>((resolve) => {
          resolveVoice = resolve;
        }),
      createAudioContext: createContextSpy,
      configureAudioSession: () => {},
      deactivateAudioSession: deactivateSpy,
    });

    const said: Said = { conversationId: "c1", kind: "reply", id: 99 };
    const key = readAloudKey(said);
    controller.read(said);
    expect(controller.getState(key)).toEqual({ status: "voicing" });

    // A call preempts while TTS audio is still being fetched
    const callGrant = await acquireAudio("call");
    expect(callGrant).not.toBeNull();

    // Audio arrives after preemption -> must NOT create an AudioContext and clears stale voicing
    resolveVoice(new Uint8Array([1, 2, 3, 4]).buffer);
    await Promise.resolve();
    await Promise.resolve();
    expect(createContextSpy).not.toHaveBeenCalled();
    expect(controller.getState(key)).toBeUndefined();
    expect(deactivateSpy).not.toHaveBeenCalled();

    callGrant!.release();

    // Normal playback stop deactivates audio session because grant is still current
    const controller2 = createNativeReadAloudController("local", {
      voice: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      createAudioContext: createContextSpy,
      configureAudioSession: () => {},
      deactivateAudioSession: deactivateSpy,
    });
    const said2: Said = { conversationId: "c1", kind: "reply", id: 100 };
    controller2.read(said2);
    await vi.waitFor(() => {
      expect(controller2.getState(readAloudKey(said2))).toMatchObject({
        status: "ready",
        playing: true,
      });
    });
    controller2.stop();
    expect(deactivateSpy).toHaveBeenCalledTimes(1);

    controller.dispose();
    controller2.dispose();
  });
});

describe("call module architecture, LocalStore assertOpen & LocalLlmStore preservation", () => {
  it("keeps localCall.ts and callPlatform.ts completely free of call.native.ts imports (zero cycle)", async () => {
    const mobileSrcRoot = path.resolve(__dirname, "../..");
    const localCallSrc = fs.readFileSync(
      path.join(mobileSrcRoot, "engine/voice/localCall.ts"),
      "utf8",
    );
    const callPlatformSrc = fs.readFileSync(
      path.join(mobileSrcRoot, "adapters/callPlatform.ts"),
      "utf8",
    );
    const callNativeImportRe = /(?:from\s+["'][^"']*call\.native["']|require\(\s*["'][^"']*call\.native["']\s*\))/;
    expect(localCallSrc).not.toMatch(callNativeImportRe);
    expect(localCallSrc).toContain("@mobile/adapters/callPlatform");
    expect(callPlatformSrc).not.toMatch(callNativeImportRe);

    // Verify callPlatform speaker isolation: active localSpeakerHandler handles toggles exclusively
    const callPlatform = await import("@mobile/adapters/callPlatform");
    const calls: boolean[] = [];
    const unregister = callPlatform.registerLocalSpeakerHandler((enabled) => {
      calls.push(enabled);
    });
    callPlatform.setCallSpeakerEnabled(false);
    expect(callPlatform.getCallSpeakerEnabled()).toBe(false);
    callPlatform.setCallSpeakerEnabled(true);
    expect(callPlatform.getCallSpeakerEnabled()).toBe(true);
    expect(calls).toEqual([false, true]);
    unregister();
    callPlatform.registerLocalSpeakerHandler(null);
  });

  it("throws LocalStore has been closed on all public sync read methods after close()", async () => {
    const closedStore = new LocalStore(openNodeSqlite(":memory:"));
    const conv = await closedStore.createConversation(listBundledCharacters()[0].id);
    await closedStore.close();

    expect(() => closedStore.listConversations(conv.character_id)).toThrow("LocalStore has been closed");
    expect(() => closedStore.listLatestConversations()).toThrow("LocalStore has been closed");
    expect(() => closedStore.getConversation(conv.id)).toThrow("LocalStore has been closed");
    expect(() => closedStore.listMessages(conv.id)).toThrow("LocalStore has been closed");
    expect(() => closedStore.listRawHistory(conv.id)).toThrow("LocalStore has been closed");
    expect(() => closedStore.countUserMessages(conv.id)).toThrow("LocalStore has been closed");
    expect(() => closedStore.getMessageForReadAloud(conv.id, 1)).toThrow("LocalStore has been closed");
    expect(() => closedStore.getLocalPref("cycles_enabled")).toThrow("LocalStore has been closed");
    expect(() => closedStore.getUsageSummary()).toThrow("LocalStore has been closed");
    expect(() => closedStore.enqueueWrite(() => {})).toThrow("LocalStore has been closed");
  });

  it("preserves call_reasoning_effort & extra_body on save and retains voiceOverrides/assetSourceUrl on clear", async () => {
    const actualStorage = await vi.importActual<typeof import("@mobile/runtime/storage")>(
      "@mobile/runtime/storage",
    );
    const data = new Map<string, string>();
    const vault = {
      getString: (k: string) => data.get(k),
      set: (k: string, v: string) => {
        data.set(k, v);
      },
      remove: (k: string) => {
        data.delete(k);
      },
      getAllKeys: () => Array.from(data.keys()),
    };
    const llmStore = actualStorage.createLocalLlmStore(() => vault);

    const compatKey = `local\x00eidolon.ownKeys.${actualStorage.LOCAL_USER_ID}`;
    vault.set(
      compatKey,
      JSON.stringify({
        llm: {
          protocol: "chat-completions",
          base_url: "https://old.example.com/v1",
          api_key: "sk-old",
          model: "old-model",
          call_reasoning_effort: "low",
          extra_body: { enable_thinking: false },
        },
        tts: { api_key: "fish-keep" },
      }),
    );

    llmStore.save({
      chat: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-new",
        model: "gpt-5",
        reasoningEffort: "medium",
      },
      assetSourceUrl: "https://cdn.example.com",
      voiceOverrides: { mano: "voice-custom-1" },
    });

    const synced = JSON.parse(vault.getString(compatKey) ?? "{}");
    expect(synced.llm).toEqual({
      protocol: "chat-completions",
      base_url: "https://api.openai.com/v1",
      api_key: "sk-new",
      model: "gpt-5",
      reasoning_effort: "medium",
      call_reasoning_effort: "low",
      extra_body: { enable_thinking: false },
    });
    expect(synced.tts).toEqual({ api_key: "fish-keep" });

    // Clear LLM credentials -> chat/background removed, but assetSourceUrl & voiceOverrides survive
    llmStore.clear();
    expect(llmStore.get()).toBeNull();
    expect(llmStore.hasKey()).toBe(false);
    const afterClearCompat = JSON.parse(vault.getString(compatKey) ?? "{}");
    expect(afterClearCompat).toEqual({ tts: { api_key: "fish-keep" } });

    // Saving a new chat config without re-specifying assetSourceUrl/voiceOverrides restores them
    llmStore.save({
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-rebound",
        model: "deepseek-chat",
      },
    });
    expect(llmStore.get()).toEqual({
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-rebound",
        model: "deepseek-chat",
      },
      assetSourceUrl: "https://cdn.example.com",
      voiceOverrides: { mano: "voice-custom-1" },
    });
  });
});

// Sanity check that LlmClientError stays instanceof Error
describe("LlmClientError sanity", () => {
  it("preserves status and code", () => {
    const err = new LlmClientError("bad key", 422, "own_key");
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(422);
    expect(err.code).toBe("own_key");
  });
});

describe("localCall emotion judging, status tracking, call session logging, rewards, and affinity hang-up", () => {
  beforeEach(() => {
    resetAudioCoordinator();
    clearWeatherCacheForTest();
  });

  afterEach(() => {
    resetAudioCoordinator();
  });

  it("maps all 7 canonical emotions and nod decisions respecting minProbability threshold", async () => {
    expect(
      decideEmotionAndNod(
        {
          emotion: { probabilities: { 平静: 0.1, 害羞: 0.82, 开心: 0.08 } },
          nod: { probabilities: { 同意: 0.76, 否定: 0.04, 都不是: 0.2 } },
        },
        0.5,
      ),
    ).toEqual({ emotion: "shy", nod: "yes" });

    // Below threshold falls back to calm / null
    expect(
      decideEmotionAndNod(
        {
          emotion: { probabilities: { 惊讶: 0.42, 思考: 0.35 } },
          nod: { probabilities: { 否定: 0.49, 都不是: 0.4 } },
        },
        0.5,
      ),
    ).toEqual({ emotion: "calm", nod: null });

    // Judge failure returns null silently without throwing
    const failRes = await judgeCallSegmentEmotion(
      {
        provider: "jev",
        apiKey: "sk-judge",
        baseUrl: "https://judge.example.com/v1",
        model: "typesafe/jev-1.16",
      },
      {
        characterName: "櫻木真乃",
        userSaid: "你好",
        before: [],
        segment: { ja: "おはよう", zh: "早安" },
      },
      { fetchImpl: (async () => new Response("err", { status: 500 })) as unknown as typeof fetch },
    );
    expect(failRes).toBeNull();
  });

  it("tracks STT/TTS health, emits concurrent emotion events, hangs up after parting speech, logs call with conversationId, and notifies call-time achievement rewards", async () => {
    const store = new LocalStore(openNodeSqlite(":memory:"));
    // Keep normal-day FED_UP_AT (12.0) deterministic so turn 1 warns and turn 2 hangs up.
    await store.setLocalPref("cycles_enabled", "0");
    const characterId = listBundledCharacters()[0].id;
    const conv = await store.createConversation(characterId);
    const statusTracker = createServiceStatusTracker();

    let fakeNowMs = Date.parse("2026-05-10T10:00:00.000Z");
    const encoder = new TextEncoder();
    const enhancementKeys: LocalEnhancementKeys = {
      judge: {
        provider: "jev",
        apiKey: "sk-judge-call",
        baseUrl: "https://judge.example.com/v1",
        model: "typesafe/jev-1.16",
      },
    };
    const llmSettings: LocalLlmSettings = {
      chat: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-chat-call",
        model: "gpt-4.1-mini",
      },
    };

    let judgeTurnCount = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      if (target.endsWith("/systemone")) {
        const body = JSON.parse(String(init?.body)) as { questions?: Record<string, unknown> };
        if (body.questions && "emotion" in body.questions) {
          return new Response(
            JSON.stringify({
              answers: {
                emotion: { probabilities: { 生气: 0.91, 平静: 0.09 } },
                nod: { probabilities: { 否定: 0.88, 都不是: 0.12 } },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        judgeTurnCount += 1;
        return new Response(
          JSON.stringify({
            answers: {
              affinity: { probabilities: { "0": 0.98, "1": 0.01, "2": 0.01, "3": 0.0, "4": 0.0 } },
              out_of_line: { noul: 0.99 },
              manipulation: { noul: 0.01 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.startsWith(FISH_TTS_HTTP_URL)) {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 1]).buffer, {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      if (target.endsWith("/chat/completions")) {
        const sse =
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content:
                    judgeTurnCount === 1
                      ? "<ja>ちょっとひどいよ…</ja><zh>有点过分哦……</zh>"
                      : "<ja>もう切るね。</ja><zh>我先挂电话了。</zh>",
                },
              },
            ],
          })}\n\n` + "data: [DONE]\n\n";
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(encoder.encode(sse));
              ctrl.close();
            },
          }) as unknown as BodyInit,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => llmSettings,
      getEnhancementKeys: () => enhancementKeys,
      statusTracker,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => new Date(fakeNowMs),
    });

    const mockAudio = makeMockQueueAudioContext();
    let sttCallbacks: LocalSttCallbacks | null = null;
    const mockAudioApi = {
      AudioManager: {
        requestRecordingPermissions: vi.fn(async () => "Granted"),
        setSystemOptions: vi.fn(),
        setAudioSessionActivity: vi.fn(async () => {}),
        setCommunicationDevice: vi.fn(async () => {}),
        setInputDevice: vi.fn(async () => {}),
      },
      AudioRecorder: class {
        onAudioReady() {
          return { status: "success" as const };
        }
        onError() {}
        clearOnAudioReady() {}
        clearOnError() {}
        async start() {
          return { status: "success" as const };
        }
        async stop() {}
      },
    } as unknown as typeof import("react-native-audio-api");

    const callEvents: CallEvent[] = [];
    const callRewards: Rewarded[] = [];
    let dropped = false;

    const call = await startLocalCall(
      conv.id,
      { muted: false, quality: "standard", phoneTexture: false, micId: "" },
      {
        onMicOpen: () => {},
        onEvent: (ev) => callEvents.push(ev),
        onHearing: () => {},
        onCharacterAudio: () => {},
        onDropped: () => {
          dropped = true;
        },
        onMicLost: () => {},
      },
      "local",
      undefined,
      {
        store,
        engine,
        llmSettings,
        ownKeys: {
          stt: { provider: "soniox", api_key: "soniox-key" },
          tts: { api_key: "fish-key", model: "s3-pro-free" },
        },
        getEnhancementKeys: () => enhancementKeys,
        statusTracker,
        audioApi: mockAudioApi,
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => fakeNowMs,
        hangUpStartGraceMs: 2000,
        hangUpMaxWaitMs: 5000,
        onCallRewarded: (r) => callRewards.push(r),
        connectStt: async (opts) => {
          sttCallbacks = opts.callbacks;
          return {
            sendPcm: () => {},
            setMuted: () => {},
            finalize: () => {},
            close: async () => {},
          };
        },
        createTtsPlayer: (opts) =>
          new OrderedTtsPlayer({
            ...opts,
            createAudioContext: () => mockAudio.context,
          }),
      },
    );

    expect(sttCallbacks).not.toBeNull();
    expect(statusTracker.snapshot(["stt"]).services).toEqual([{ service: "stt", status: "ok" }]);

    // Turn 1 (warning): emits emotion + plays TTS
    call.sendText("不太礼貌的话1");
    await vi.waitFor(() => {
      expect(mockAudio.enqueued).toHaveLength(1);
      expect(callEvents.some((e) => e.type === "emotion" && e.reply === 1)).toBe(true);
    });
    expect(callEvents).toContainEqual({
      type: "emotion",
      reply: 1,
      segment: 0,
      emotion: "angry",
      nod: "no",
    });
    expect(statusTracker.snapshot(["tts"]).services).toEqual([{ service: "tts", status: "ok" }]);
    mockAudio.emitBufferEnded(mockAudio.enqueued[0].id, true);

    // Advance call clock by 10 minutes (600s) to unlock `call_time` stage 1 achievement on hang-up.
    fakeNowMs += 600_000;

    // Turn 2 (triggers `hung_up`): must wait for her parting audio to finish before hanging up!
    call.sendText("不太礼貌的话2");
    await vi.waitFor(() => {
      expect(mockAudio.enqueued).toHaveLength(2);
      expect(callEvents.filter((e) => e.type === "done")).toHaveLength(2);
    });
    expect(dropped).toBe(false); // Still speaking her parting line!

    // Finish parting segment playback -> call automatically emits `ended(she_hung_up)`, logs session, notifies reward, and drops.
    mockAudio.emitBufferEnded(mockAudio.enqueued[1].id, true);
    await vi.waitFor(() => {
      expect(dropped).toBe(true);
    });

    const endedEv = callEvents.find((e) => e.type === "ended");
    expect(endedEv?.type).toBe("ended");
    if (endedEv?.type === "ended") {
      expect(endedEv.reason).toBe("she_hung_up");
      expect(endedEv.event?.kind).toBe("hung_up");
    }

    // Conversation itself remains open (`ended === false`), call log linked to `conversationId`, reward fired.
    expect(store.getConversation(conv.id)?.ended).toBe(false);
    // P1-04a: Call turns must never pollute SQLite `affinity_hurts`.
    const hurtCount = store
      .getDatabase()
      .get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM affinity_hurts WHERE conversation_id = ?`, [
        conv.id,
      ]);
    expect(hurtCount?.cnt).toBe(0);
    const loggedCalls = store.listCallsForConversation(conv.id);
    expect(loggedCalls).toHaveLength(1);
    expect(loggedCalls[0].duration_s).toBe(600);
    expect(callRewards).toHaveLength(1);
    expect(callRewards[0].achievements.some((a) => a.achievement === "call_time")).toBe(true);

    await store.close();
  });

  it("P1-05: enables Fish Audio WebSocket streaming pool by default in native calls (no deps.fetchImpl) and reports tts ok", async () => {
    class NativeFakeFishWs {
      static instances: NativeFakeFishWs[] = [];
      readonly url: string;
      readonly sentFrames: unknown[] = [];
      readyState = 0;
      binaryType = "arraybuffer";
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

      constructor(url: string) {
        this.url = url;
        NativeFakeFishWs.instances.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: Uint8Array | ArrayBuffer): void {
        const frame = decodeMsgPack(data) as { event?: string };
        this.sentFrames.push(frame);
        if (frame.event === "stop") {
          queueMicrotask(() => {
            this.onmessage?.({ data: encodeMsgPack({ event: "audio", audio: new Uint8Array(128) }) });
            this.onmessage?.({ data: encodeMsgPack({ event: "finish", reason: "stop" }) });
          });
        }
      }

      close(code = 1000, reason = ""): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const origWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = NativeFakeFishWs;

    const store = new LocalStore(openNodeSqlite(":memory:"));
    await store.setLocalPref("cycles_enabled", "0");
    const characterId = listBundledCharacters()[0].id;
    const conv = await store.createConversation(characterId);
    const statusTracker = createServiceStatusTracker();
    const encoder = new TextEncoder();

    const llmSettings: LocalLlmSettings = {
      chat: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-chat-ws-call",
        model: "gpt-4.1-mini",
      },
    };

    const httpTtsCalls: string[] = [];
    const engineFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.startsWith(FISH_TTS_HTTP_URL)) {
        httpTtsCalls.push(target);
        return new Response("unexpected HTTP TTS", { status: 500 });
      }
      if (target.includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      const sse =
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "<ja>おはよう！</ja><zh>早上好！</zh>" } }],
        })}\n\n` + "data: [DONE]\n\n";
      return new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(encoder.encode(sse));
            ctrl.close();
          },
        }) as unknown as BodyInit,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => llmSettings,
      statusTracker,
      enableMemoryExtraction: false,
      fetchImpl: engineFetch as unknown as typeof fetch,
    });

    const mockAudio = makeMockQueueAudioContext();
    (mockAudio.context as unknown as { createBuffer: unknown }).createBuffer = (
      channels: number,
      length: number,
      sampleRate: number,
    ) => {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (ch: number) => data[ch],
      } as unknown as AudioBuffer;
    };

    const mockAudioApi = {
      AudioManager: {
        requestRecordingPermissions: vi.fn(async () => "Granted"),
        setSystemOptions: vi.fn(),
        setAudioSessionActivity: vi.fn(async () => {}),
        setCommunicationDevice: vi.fn(async () => {}),
        setInputDevice: vi.fn(async () => {}),
      },
      AudioRecorder: class {
        onAudioReady() {
          return { status: "success" as const };
        }
        onError() {}
        clearOnAudioReady() {}
        clearOnError() {}
        async start() {
          return { status: "success" as const };
        }
        async stop() {}
      },
    } as unknown as typeof import("react-native-audio-api");

    let constructedPlayer: OrderedTtsPlayer | null = null;
    let passedTransport: string | undefined;

    try {
      const call = await startLocalCall(
        conv.id,
        { muted: false, quality: "standard", phoneTexture: false, micId: "" },
        {
          onMicOpen: () => {},
          onEvent: () => {},
          onHearing: () => {},
          onCharacterAudio: () => {},
          onDropped: () => {},
          onMicLost: () => {},
        },
        "local",
        undefined,
        {
          store,
          engine,
          llmSettings,
          ownKeys: {
            stt: { provider: "soniox", api_key: "soniox-key" },
            tts: { api_key: "fish-ws-key", model: "s3-pro-free" },
          },
          getEnhancementKeys: () => null,
          statusTracker,
          audioApi: mockAudioApi,
          // Intentionally omit `fetchImpl` to mirror native runtime call setup!
          connectStt: async () => ({
            sendPcm: () => {},
            setMuted: () => {},
            finalize: () => {},
            close: async () => {},
          }),
          createTtsPlayer: (opts) => {
            passedTransport = opts.transport;
            constructedPlayer = new OrderedTtsPlayer({
              ...opts,
              createAudioContext: () => mockAudio.context,
            });
            return constructedPlayer;
          },
        },
      );

      expect(passedTransport).toBe("ws");
      expect(constructedPlayer).not.toBeNull();
      expect(constructedPlayer!.usesWebSocket).toBe(true);

      call.sendText("早上好");
      await vi.waitFor(() => {
        expect(mockAudio.enqueued.length).toBeGreaterThanOrEqual(1);
        expect(statusTracker.snapshot(["tts"]).services).toEqual([{ service: "tts", status: "ok" }]);
      });

      expect(NativeFakeFishWs.instances.length).toBeGreaterThanOrEqual(1);
      expect(NativeFakeFishWs.instances[0].url).toBe(FISH_TTS_WS_URL);
      expect(httpTtsCalls).toHaveLength(0);

      await call.hangUp();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
      await store.close();
    }
  });

  it("P1-04b: keeps affinity strictly unchanged at 50.0 (no +0.1 fallback) when configured Judge returns HTTP 500 during a call", async () => {
    const store = new LocalStore(openNodeSqlite(":memory:"));
    await store.setLocalPref("cycles_enabled", "0");
    const characterId = listBundledCharacters()[0].id;
    const conv = await store.createConversation(characterId);
    const fixedNowMs = Date.parse("2026-05-10T10:00:00.000Z");
    const encoder = new TextEncoder();

    const enhancementKeys: LocalEnhancementKeys = {
      judge: {
        provider: "jev",
        apiKey: "sk-judge-500-call",
        baseUrl: "https://judge.example.com/v1",
        model: "typesafe/jev-1.16",
      },
    };
    const llmSettings: LocalLlmSettings = {
      chat: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-chat-call-500",
        model: "gpt-4.1-mini",
      },
    };

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      if (target.endsWith("/systemone")) {
        return new Response("Judge Unavailable", { status: 500 });
      }
      if (target.endsWith("/chat/completions")) {
        const sse =
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "<ja>こんにちは！</ja><zh>你好！</zh>" } }],
          })}\n\n` + "data: [DONE]\n\n";
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(encoder.encode(sse));
              ctrl.close();
            },
          }) as unknown as BodyInit,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => llmSettings,
      getEnhancementKeys: () => enhancementKeys,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => new Date(fixedNowMs),
    });

    const mockAudioApi = {
      AudioManager: {
        requestRecordingPermissions: vi.fn(async () => "Granted"),
        setSystemOptions: vi.fn(),
        setAudioSessionActivity: vi.fn(async () => {}),
        setCommunicationDevice: vi.fn(async () => {}),
        setInputDevice: vi.fn(async () => {}),
      },
      AudioRecorder: class {
        onAudioReady() {
          return { status: "success" as const };
        }
        onError() {}
        clearOnAudioReady() {}
        clearOnError() {}
        async start() {
          return { status: "success" as const };
        }
        async stop() {}
      },
    } as unknown as typeof import("react-native-audio-api");

    const callEvents: CallEvent[] = [];
    const call = await startLocalCall(
      conv.id,
      { muted: true, quality: "standard", phoneTexture: false, micId: "" },
      {
        onMicOpen: () => {},
        onEvent: (ev) => callEvents.push(ev),
        onHearing: () => {},
        onCharacterAudio: () => {},
        onDropped: () => {},
        onMicLost: () => {},
      },
      "local",
      undefined,
      {
        store,
        engine,
        llmSettings,
        ownKeys: {
          stt: { provider: "soniox", api_key: "soniox-key" },
        },
        getEnhancementKeys: () => enhancementKeys,
        audioApi: mockAudioApi,
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => fixedNowMs,
        connectStt: async () => ({
          sendPcm: () => {},
          setMuted: () => {},
          finalize: () => {},
          close: async () => {},
        }),
      },
    );

    expect(readAffinityInTx(store.getDatabase(), characterId, new Date(fixedNowMs)).score).toBe(50.0);

    call.sendText("你好呀");
    await vi.waitFor(() => {
      expect(callEvents.some((e) => e.type === "done")).toBe(true);
    });

    const doneEv = callEvents.find((e) => e.type === "done");
    expect(doneEv?.type).toBe("done");
    if (doneEv?.type === "done") {
      expect("judgeConfigured" in doneEv).toBe(false);
      expect(doneEv.message.affinity).toBeNull();
      expect(doneEv.affinity).toEqual({ tier: "trust", cooldown_until: null });
    }
    expect(readAffinityInTx(store.getDatabase(), characterId, new Date(fixedNowMs)).score).toBe(50.0);

    await call.hangUp();
    await store.close();
  });

  it("P1-06a + Bailian 4-asr: handles looking-up without disrupting TTS and feeds initial + per-turn dialogue context to Bailian STT", async () => {
    MockWebSocket.instances = [];
    const store = new LocalStore(openNodeSqlite(":memory:"));
    await store.setLocalPref("cycles_enabled", "0");
    const characterId = listBundledCharacters()[0].id;
    const conv = await store.createConversation(characterId);

    // Seed prior conversation history before starting the call.
    await store.appendTurnMessages(conv.id, {
      userText: "昨天排练辛苦啦",
      userCreatedAt: "2026-05-10T09:00:00.000Z",
      reply: {
        ja: "ありがとう！楽しかったよ。",
        zh: "谢谢！很开心哦。",
        segments: [{ ja: "ありがとう！楽しかったよ。", zh: "谢谢！很开心哦。" }],
        rawContent: "<ja>[happily] ありがとう！楽しかったよ。</ja><zh>谢谢！很开心哦。</zh>",
        createdAt: "2026-05-10T09:00:05.000Z",
      },
    });

    // Seed a minimal story DB for `recall_story` during the call (no Judge configured).
    const storyDb = openNodeSqlite(":memory:");
    storyDb.exec(`
      CREATE TABLE episodes (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        imported_from TEXT NOT NULL DEFAULT 'csv',
        imported_at TEXT NOT NULL
      );
      CREATE TABLE episode_cast (
        episode_id TEXT NOT NULL,
        character_id TEXT NOT NULL,
        PRIMARY KEY (episode_id, character_id)
      );
      CREATE TABLE episode_lines (
        episode_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        ja TEXT NOT NULL,
        zh TEXT NOT NULL,
        PRIMARY KEY (episode_id, seq)
      );
      CREATE TABLE episode_passages (
        episode_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        text TEXT NOT NULL,
        model TEXT NOT NULL,
        embedding BLOB NOT NULL,
        PRIMARY KEY (episode_id, seq)
      );
      CREATE VIRTUAL TABLE episode_passages_fts USING fts5(
        tokens,
        tokenize='unicode61 remove_diacritics 0',
        content=''
      );
    `);
    storyDb.run(
      `INSERT INTO episodes (id, category, source, title, imported_from, imported_at)
       VALUES ('ep_call_story', 'EVENT', '夏日合宿', '海边烟花', 'csv', '2026-01-01T00:00:00Z')`,
    );
    storyDb.run(`INSERT INTO episode_cast (episode_id, character_id) VALUES ('ep_call_story', ?)`, [
      characterId,
    ]);
    storyDb.run(
      `INSERT INTO episode_lines (episode_id, seq, speaker, ja, zh)
       VALUES ('ep_call_story', 0, '偶像', '海辺の花火、きれいだったね！', '海边的烟花真漂亮呀！')`,
    );
    const passageText = "夏日合宿 海边烟花 海辺の花火 きれいだったね";
    const passRow = storyDb.run(
      `INSERT INTO episode_passages (episode_id, seq, text, model, embedding)
       VALUES ('ep_call_story', 0, ?, '', X'')`,
      [passageText],
    );
    storyDb.run(`INSERT INTO episode_passages_fts (rowid, tokens) VALUES (?, ?)`, [
      passRow.lastInsertRowid,
      tokenizeForFts(passageText),
    ]);

    const encoder = new TextEncoder();
    let llmCall = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.startsWith(FISH_TTS_HTTP_URL)) {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 2]).buffer, {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      if (target.endsWith("/chat/completions")) {
        llmCall += 1;
        if (llmCall === 1) {
          const toolSse =
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_hanabi",
                        type: "function",
                        function: {
                          name: RECALL_STORY_TOOL.name,
                          arguments: JSON.stringify({ query: "海边烟花" }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n` + "data: [DONE]\n\n";
          return new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.enqueue(encoder.encode(toolSse));
                ctrl.close();
              },
            }) as unknown as BodyInit,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        const replySse =
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content:
                    "<ja>海辺の花火、覚えてるよ！</ja><zh>海边的烟花我记得哦！</zh>" +
                    "<ja>すごくきれいだったよね。</ja><zh>当时真的超级漂亮呢。</zh>",
                },
              },
            ],
          })}\n\n` + "data: [DONE]\n\n";
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(encoder.encode(replySse));
              ctrl.close();
            },
          }) as unknown as BodyInit,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const llmSettings: LocalLlmSettings = {
      chat: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-chat-bailian-call",
        model: "gpt-4.1-mini",
      },
    };
    const engine = new LocalConversationEngine({
      store,
      getSettings: () => llmSettings,
      getStoryDatabase: () => storyDb,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const mockAudio = makeMockQueueAudioContext();
    const mockAudioApi = {
      AudioManager: {
        requestRecordingPermissions: vi.fn(async () => "Granted"),
        setSystemOptions: vi.fn(),
        setAudioSessionActivity: vi.fn(async () => {}),
        setCommunicationDevice: vi.fn(async () => {}),
        setInputDevice: vi.fn(async () => {}),
      },
      AudioRecorder: class {
        onAudioReady() {
          return { status: "success" as const };
        }
        onError() {}
        clearOnAudioReady() {}
        clearOnError() {}
        async start() {
          return { status: "success" as const };
        }
        async stop() {}
      },
    } as unknown as typeof import("react-native-audio-api");

    class AutoStartBailianWs extends MockWebSocket {
      override send(data: string | ArrayBuffer): void {
        super.send(data);
        if (typeof data === "string") {
          const parsed = JSON.parse(data) as { header?: { action?: string; task_id?: string } };
          if (parsed.header?.action === "run-task") {
            queueMicrotask(() => {
              this.emitMessage({
                header: { event: "task-started", task_id: parsed.header?.task_id },
              });
            });
          } else if (parsed.header?.action === "finish-task") {
            queueMicrotask(() => {
              this.emitMessage({
                header: { event: "task-finished", task_id: parsed.header?.task_id },
              });
            });
          }
        }
      }
      constructor(
        url: string,
        protocols?: unknown,
        options?: { headers?: Record<string, string> },
      ) {
        super(url, protocols, options);
        queueMicrotask(() => this.emitOpen());
      }
    }

    const callEvents: CallEvent[] = [];
    try {
      const call = await startLocalCall(
        conv.id,
        { muted: false, quality: "standard", phoneTexture: false, micId: "" },
        {
          onMicOpen: () => {},
          onEvent: (ev) => callEvents.push(ev),
          onHearing: () => {},
          onCharacterAudio: () => {},
          onDropped: () => {},
          onMicLost: () => {},
        },
        "local",
        undefined,
        {
          store,
          engine,
          llmSettings,
          ownKeys: {
            stt: { provider: "bailian", api_key: "sk-bailian-ctx", region: "beijing" },
            tts: { api_key: "fish-key", model: "s3-pro-free" },
          },
          getEnhancementKeys: () => null,
          audioApi: mockAudioApi,
          fetchImpl: fetchMock as unknown as typeof fetch,
          connectStt: (opts) =>
            connectLocalStt({
              ...opts,
              WebSocketImpl: AutoStartBailianWs as unknown as typeof WebSocket,
            }),
          createTtsPlayer: (opts) =>
            new OrderedTtsPlayer({
              ...opts,
              createAudioContext: () => mockAudio.context,
            }),
        },
      );

      // Initial Bailian 4-asr run-task must carry prior conversation history as `input.context`.
      expect(MockWebSocket.instances).toHaveLength(1);
      const ws = MockWebSocket.instances[0];
      const runTask = JSON.parse(String(ws.sent[0]));
      expect(runTask.header.action).toBe("run-task");
      expect(runTask.payload.model).toBe("qwen-audio-4-asr-streaming");
      expect(runTask.payload.parameters.intermediate_result_enabled).toBe(true);
      expect(runTask.payload.input.context).toEqual([
        { role: "user", content: [{ type: "input_text", text: "昨天排练辛苦啦" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "谢谢！很开心哦。 ありがとう！楽しかったよ。" }],
        },
      ]);

      // Trigger a turn that invokes `recall_story` -> emits `looking-up`, plays both TTS segments,
      // and pushes the completed turn to Bailian via `continue-task`.
      call.sendText("还记得夏日合宿的海边烟花吗？");
      await vi.waitFor(() => {
        expect(mockAudio.enqueued).toHaveLength(2);
        expect(callEvents.some((e) => e.type === "done")).toBe(true);
      });

      expect(
        callEvents.some((e) => e.type === "looking-up" && e.what.join(",") === "story"),
      ).toBe(true);
      expect(callEvents.some((e) => e.type === "error")).toBe(false);

      const continueFrames = ws.sent
        .filter((f): f is string => typeof f === "string")
        .map((f) => JSON.parse(f) as { header: { action: string }; payload: { input?: { context?: unknown[] } } })
        .filter((f) => f.header.action === "continue-task");
      expect(continueFrames).toHaveLength(1);
      expect(continueFrames[0].payload.input?.context).toEqual([
        { role: "user", content: [{ type: "input_text", text: "昨天排练辛苦啦" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "谢谢！很开心哦。 ありがとう！楽しかったよ。" }],
        },
        { role: "user", content: [{ type: "input_text", text: "还记得夏日合宿的海边烟花吗？" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "海边的烟花我记得哦！ 当时真的超级漂亮呢。 海辺の花火、覚えてるよ！ すごくきれいだったよね。",
            },
          ],
        },
      ]);

      await call.hangUp();
    } finally {
      storyDb.close();
      await store.close();
    }
  });
});
