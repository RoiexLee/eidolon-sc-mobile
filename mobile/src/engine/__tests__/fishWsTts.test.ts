import { describe, expect, it, vi } from "vitest";
import type { AudioBuffer, AudioContext } from "react-native-audio-api";

import {
  FISH_TTS_WS_URL,
  FishWsConnectionPool,
  normalizeFishPcmSampleRate,
  pcmSampleRateForQuality,
} from "@mobile/engine/voice/fishWsTts";
import { decodeMsgPack, encodeMsgPack } from "@mobile/engine/voice/msgpack";
import {
  clearOggTranscodeCacheForTest,
  encodeAudioBufferToWav,
  fetchAndTranscodeOggUrlToDataUri,
  isAllowedOggSourceUrl,
} from "@mobile/engine/voice/oggDecode";
import { OrderedTtsPlayer, pcm16ToAudioBuffer } from "@mobile/engine/voice/orderedTtsPlayer";

class FakeFishWs {
  static instances: FakeFishWs[] = [];
  static nextBehavior: ((ws: FakeFishWs) => void) | null = null;

  readonly url: string;
  readonly options?: { headers?: Record<string, string> };
  readonly sentFrames: unknown[] = [];
  readyState = 0;
  binaryType = "arraybuffer";

  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(
    url: string,
    _protocols?: string | string[] | null,
    options?: { headers?: Record<string, string> },
  ) {
    this.url = url;
    this.options = options;
    FakeFishWs.instances.push(this);
    const behavior = FakeFishWs.nextBehavior;
    queueMicrotask(() => {
      if (behavior) {
        behavior(this);
      } else {
        this.open();
      }
    });
  }

  open(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.onopen?.({});
  }

  send(data: Uint8Array | ArrayBuffer): void {
    const decoded = decodeMsgPack(data);
    this.sentFrames.push(decoded);
  }

  emitMsgPack(obj: unknown): void {
    this.onmessage?.({ data: encodeMsgPack(obj) });
  }

  emitError(message: string): void {
    this.onerror?.({ message });
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function makeFakeStreamingAudioContext() {
  let nextBufId = 1;
  let onbufferended: ((ev: { bufferId: string }) => void) | null = null;
  const enqueued: Array<{ id: string; length: number; sampleRate: number }> = [];

  const queueSource = {
    set onbufferended(cb: ((ev: { bufferId: string }) => void) | null) {
      onbufferended = cb;
    },
    get onbufferended() {
      return onbufferended;
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    clearBuffers: vi.fn(),
    enqueueBuffer: vi.fn((buf: AudioBuffer) => {
      const id = `buf_${nextBufId++}`;
      enqueued.push({ id, length: buf.length, sampleRate: buf.sampleRate });
      return id;
    }),
  };

  const gainNode = {
    gain: { value: 1 },
    connect: vi.fn(),
    disconnect: vi.fn(),
  };

  const context = {
    state: "running",
    destination: {},
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    createGain: () => gainNode,
    createBufferQueueSource: () => queueSource,
    createBiquadFilter: () => ({
      type: "lowpass",
      frequency: { value: 0 },
      Q: { value: 0 },
      connect: vi.fn((d: unknown) => d),
    }),
    createBuffer: (channels: number, length: number, sampleRate: number) => {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (ch: number) => data[ch],
      } as unknown as AudioBuffer;
    },
    decodeAudioData: vi.fn(async () => {
      const arr = new Float32Array(120);
      return {
        numberOfChannels: 1,
        length: 120,
        sampleRate: 24000,
        duration: 120 / 24000,
        getChannelData: () => arr,
      } as unknown as AudioBuffer;
    }),
  } as unknown as AudioContext;

  return {
    context,
    enqueued,
    emitEnded(bufferId: string) {
      onbufferended?.({ bufferId });
    },
  };
}

describe("msgpack", () => {
  it("round-trips Fish Audio live WebSocket control and binary audio frames", () => {
    const sample = {
      event: "start",
      request: {
        text: "",
        reference_id: "a1150f3d14ac46fb8ea59c7803cd8357",
        format: "pcm",
        sample_rate: 24000,
        latency: "balanced",
        pronunciation_dictionary: [
          { items: [{ key: "櫻木真乃", value: "sa0ku1ra1gi0ma1no0", case_sensitive: true }] },
        ],
      },
      negative: -12345,
      floatVal: 3.14159,
      empty: null,
      flag: false,
      audio: new Uint8Array([0x01, 0x02, 0xff, 0x80]),
    };

    const encoded = encodeMsgPack(sample);
    const decoded = decodeMsgPack(encoded) as Record<string, unknown>;
    expect(decoded.event).toBe("start");
    expect(decoded.negative).toBe(-12345);
    expect(decoded.floatVal).toBeCloseTo(3.14159, 5);
    expect(decoded.empty).toBeNull();
    expect(decoded.flag).toBe(false);
    expect(Array.from(decoded.audio as Uint8Array)).toEqual([0x01, 0x02, 0xff, 0x80]);
    expect(decoded.request).toEqual(sample.request);
  });
});

describe("FishWsConnectionPool", () => {
  it("maps call quality to Fish Audio PCM sample rates", () => {
    expect(pcmSampleRateForQuality("low")).toBe(16000);
    expect(pcmSampleRateForQuality("standard")).toBe(24000);
    expect(pcmSampleRateForQuality("high")).toBe(44100);
    expect(normalizeFishPcmSampleRate(32000)).toBe(24000);
    expect(normalizeFishPcmSampleRate(44100)).toBe(44100);
  });

  it("streams PCM chunks, strips paired tags for s2.1-pro-free, and pre-warms a spare socket", async () => {
    FakeFishWs.instances = [];
    FakeFishWs.nextBehavior = null;

    const pool = new FishWsConnectionPool({
      apiKey: "fish-test-key",
      model: "s2.1-pro-free",
      voiceId: "voice-mano",
      sampleRate: 24000,
      readings: [{ written: "真乃", kana: "まの", phonemes: "ma1no0" }],
      webSocketImpl: FakeFishWs as unknown as typeof WebSocket,
    });

    const received: number[] = [];
    const runPromise = pool.synthesizeSegment(
      "[shyly] <whisper>おはよう</whisper>",
      (chunk) => {
        received.push(chunk.byteLength);
      },
    );

    // Wait for socket creation & open
    await new Promise((r) => setTimeout(r, 10));
    expect(FakeFishWs.instances.length).toBeGreaterThanOrEqual(1);
    const primary = FakeFishWs.instances[0];
    expect(primary.url).toBe(FISH_TTS_WS_URL);
    expect(primary.options?.headers).toEqual({
      Authorization: "Bearer fish-test-key",
      model: "s2.1-pro-free",
    });

    // Verify msgpack frames sent (`start`, `text`, `flush`, `stop`)
    expect(primary.sentFrames).toHaveLength(4);
    expect((primary.sentFrames[0] as { event: string; request: Record<string, unknown> }).event).toBe("start");
    expect((primary.sentFrames[1] as { event: string; text: string })).toEqual({
      event: "text",
      text: "[shyly] おはよう",
    });

    // Spare socket was pre-warmed automatically
    expect(FakeFishWs.instances.length).toBe(2);

    // Emit two streaming PCM frames + finish
    primary.emitMsgPack({ event: "audio", audio: new Uint8Array(64) });
    primary.emitMsgPack({ event: "audio", audio: new Uint8Array(96) });
    primary.emitMsgPack({ event: "finish", reason: "stop" });

    const result = await runPromise;
    expect(result.totalBytes).toBe(160);
    expect(received).toEqual([64, 96]);

    pool.dispose();
  });
});

describe("OrderedTtsPlayer WebSocket streaming & HTTP fallback", () => {
  it("streams multi-chunk PCM audio, reports onSynthesisOutcome(true) once, and emits onSegmentPlaying once per segment", async () => {
    FakeFishWs.instances = [];
    FakeFishWs.nextBehavior = null;

    const audio = makeFakeStreamingAudioContext();
    const playing: Array<[number, number]> = [];
    const outcomes: boolean[] = [];
    const started = vi.fn();
    const stopped = vi.fn();
    const onError = vi.fn();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));

    const player = new OrderedTtsPlayer({
      apiKey: "fish-key",
      model: "s2.1-pro-free",
      voiceId: "voice-1",
      sampleRate: 24000,
      phoneTexture: false,
      textOnly: false,
      transport: "ws",
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketImpl: FakeFishWs as unknown as typeof WebSocket,
      createAudioContext: () => audio.context,
      onSegmentPlaying: (r, s) => playing.push([r, s]),
      onBotStartedSpeaking: started,
      onBotStoppedSpeaking: stopped,
      onError,
      onSynthesisOutcome: (ok) => outcomes.push(ok),
    });

    expect(player.usesWebSocket).toBe(true);
    player.enqueueSegment(1, 0, "おはよう");
    await new Promise((r) => setTimeout(r, 15));

    const ws = FakeFishWs.instances[0];
    // 2 PCM chunks (100 samples each = 200 bytes)
    ws.emitMsgPack({ event: "audio", audio: new Uint8Array(200) });
    ws.emitMsgPack({ event: "audio", audio: new Uint8Array(200) });
    ws.emitMsgPack({ event: "finish", reason: "stop" });

    await new Promise((r) => setTimeout(r, 15));
    expect(onError).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcomes).toEqual([true]);
    expect(audio.enqueued).toHaveLength(2);
    expect(started).toHaveBeenCalledTimes(1);
    expect(playing).toEqual([[1, 0]]);

    // End first chunk -> second chunk plays without re-emitting segment-playing
    audio.emitEnded(audio.enqueued[0].id);
    expect(playing).toEqual([[1, 0]]);
    expect(stopped).not.toHaveBeenCalled();

    // End second chunk -> bot stops speaking
    audio.emitEnded(audio.enqueued[1].id);
    expect(stopped).toHaveBeenCalledTimes(1);

    await player.dispose();
  });

  it("transparently falls back to HTTP TTS if WS fails before first audio chunk and reports outcome once", async () => {
    FakeFishWs.instances = [];
    FakeFishWs.nextBehavior = (ws) => {
      ws.emitError("ws connect refused");
    };

    const audio = makeFakeStreamingAudioContext();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200 }));
    const playing: Array<[number, number]> = [];
    const outcomes: boolean[] = [];
    const onError = vi.fn();

    const player = new OrderedTtsPlayer({
      apiKey: "fish-key",
      model: "s2.1-pro-free",
      voiceId: "voice-1",
      sampleRate: 24000,
      phoneTexture: false,
      textOnly: false,
      transport: "ws",
      webSocketImpl: FakeFishWs as unknown as typeof WebSocket,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createAudioContext: () => audio.context,
      onSegmentPlaying: (r, s) => playing.push([r, s]),
      onBotStartedSpeaking: vi.fn(),
      onBotStoppedSpeaking: vi.fn(),
      onError,
      onSynthesisOutcome: (ok) => outcomes.push(ok),
    });

    player.enqueueSegment(1, 0, "こんにちは");
    await new Promise((r) => setTimeout(r, 30));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(outcomes).toEqual([true]);
    expect(playing).toEqual([[1, 0]]);

    FakeFishWs.nextBehavior = null;
    await player.dispose();
  });

  it("respects transport='http' even with webSocketImpl and reports WS own_key failures as false without HTTP fallback", async () => {
    FakeFishWs.instances = [];
    FakeFishWs.nextBehavior = (ws) => {
      ws.emitError("401 Unauthorized");
    };

    const audio = makeFakeStreamingAudioContext();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200 }));
    const httpPlayer = new OrderedTtsPlayer({
      apiKey: "fish-key",
      voiceId: "voice-1",
      sampleRate: 24000,
      phoneTexture: false,
      textOnly: false,
      transport: "http",
      webSocketImpl: FakeFishWs as unknown as typeof WebSocket,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createAudioContext: () => audio.context,
      onSegmentPlaying: vi.fn(),
      onBotStartedSpeaking: vi.fn(),
      onBotStoppedSpeaking: vi.fn(),
      onError: vi.fn(),
    });
    expect(httpPlayer.usesWebSocket).toBe(false);
    await httpPlayer.dispose();

    const outcomes: boolean[] = [];
    const onError = vi.fn();
    const wsAuthFailPlayer = new OrderedTtsPlayer({
      apiKey: "fish-bad-key",
      voiceId: "voice-1",
      sampleRate: 24000,
      phoneTexture: false,
      textOnly: false,
      transport: "ws",
      webSocketImpl: FakeFishWs as unknown as typeof WebSocket,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createAudioContext: () => audio.context,
      onSegmentPlaying: vi.fn(),
      onBotStartedSpeaking: vi.fn(),
      onBotStoppedSpeaking: vi.fn(),
      onError,
      onSynthesisOutcome: (ok) => outcomes.push(ok),
    });

    wsAuthFailPlayer.enqueueSegment(1, 0, "テスト");
    await new Promise((r) => setTimeout(r, 30));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcomes).toEqual([false]);
    expect(onError).toHaveBeenCalledTimes(1);

    FakeFishWs.nextBehavior = null;
    await wsAuthFailPlayer.dispose();
  });

  it("handles odd-byte PCM chunk boundaries cleanly", () => {
    const audio = makeFakeStreamingAudioContext();
    const first = pcm16ToAudioBuffer(audio.context, new Uint8Array([0x00, 0x40, 0x00]), 24000, null);
    expect(first.buffer?.length).toBe(1);
    expect(first.nextRemainder?.byteLength).toBe(1);

    const second = pcm16ToAudioBuffer(audio.context, new Uint8Array([0x40]), 24000, first.nextRemainder);
    expect(second.buffer?.length).toBe(1);
    expect(second.nextRemainder).toBeNull();
  });
});

describe("oggDecode (iOS bar audio fallback)", () => {
  it("encodes stereo Float32 channels into a valid 16-bit PCM WAV header", () => {
    const left = new Float32Array([0, 0.5, -0.5, 1]);
    const right = new Float32Array([0, -0.5, 0.5, -1]);
    const wav = encodeAudioBufferToWav([left, right], 44100);

    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe("WAVE");
    expect(String.fromCharCode(...wav.subarray(36, 40))).toBe("data");
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(view.getUint16(22, true)).toBe(2); // 2 channels
    expect(view.getUint32(24, true)).toBe(44100);
    expect(view.getUint32(40, true)).toBe(16); // 4 frames * 2 ch * 2 bytes
    expect(wav.byteLength).toBe(44 + 16);
  });

  it("rejects non-HTTP(S) URLs and caches transcoded WAV data URIs", async () => {
    clearOggTranscodeCacheForTest();
    expect(isAllowedOggSourceUrl("https://cdn.example.com/bar/sfx/pour.ogg")).toBe(true);
    expect(isAllowedOggSourceUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedOggSourceUrl("file:///etc/passwd")).toBe(false);

    const fetchMock = vi.fn(async () => new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), { status: 200 }));
    const decoder = vi.fn(async () => ({
      sampleRate: 22050,
      channels: [new Float32Array([0.1, -0.1])],
    }));

    const uri1 = await fetchAndTranscodeOggUrlToDataUri("http://192.168.1.5:9000/bar/sfx/pour.ogg", {
      fetchImpl: fetchMock as unknown as typeof fetch,
      decoder,
    });
    expect(uri1?.startsWith("data:audio/wav;base64,")).toBe(true);

    // Second call hits cache with zero extra fetch/decode
    const uri2 = await fetchAndTranscodeOggUrlToDataUri("http://192.168.1.5:9000/bar/sfx/pour.ogg", {
      fetchImpl: fetchMock as unknown as typeof fetch,
      decoder,
    });
    expect(uri2).toBe(uri1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decoder).toHaveBeenCalledTimes(1);
  });
});
