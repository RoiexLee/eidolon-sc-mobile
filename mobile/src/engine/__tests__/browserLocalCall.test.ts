import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";

import type { LocalOwnKeys } from "@/lib/localOwnKeys";
import { createServiceStatusTracker } from "@mobile/engine/serviceStatus";
import type { ConnectLocalSttOptions, LocalSttSession } from "@mobile/engine/voice/sttClient";

import {
  buildCallTurnOwnKeys,
  downsampleFloat32ToInt16Pcm,
  int16ToLittleEndianBytes,
  OrderedBrowserTtsQueue,
  PcmChunker,
  sampleRateForCallQuality,
  STT_CHUNK_BYTES,
  STT_TARGET_SAMPLE_RATE,
  TurnSegmentTracker,
  type PlaybackHandle,
} from "../../../web-shell/src/bridge/browserLocalCallCore";
import {
  createLocalSttWsProxy,
  LOCAL_STT_WS_PATH,
  NodeWebSocketAdapter,
} from "../../../web-shell/src/dev/localSttWsProxy";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe("downsampleFloat32ToInt16Pcm", () => {
  it("downsamples 48 kHz mono Float32 PCM to 16 kHz Int16 PCM accurately (3:1)", () => {
    const inputLength = 4800; // 100 ms @ 48 kHz
    const input = new Float32Array(inputLength);
    for (let i = 0; i < inputLength; i += 1) {
      // 400 Hz sine wave at 0.5 amplitude
      input[i] = 0.5 * Math.sin((2 * Math.PI * 400 * i) / 48000);
    }

    const out = downsampleFloat32ToInt16Pcm(input, 48000, STT_TARGET_SAMPLE_RATE);
    expect(out.length).toBe(1600);
    // Sample 0 is sin(0) = 0; sample 10 corresponds to source index 30 -> 400 * 30 / 48000 = 0.25 cycle (peak +0.5)
    expect(out[0]).toBe(0);
    expect(Math.abs(out[10] - Math.round(0.5 * 32767))).toBeLessThanOrEqual(2);
    // Sample 30 corresponds to 0.75 cycle (trough -0.5)
    expect(Math.abs(out[30] - Math.round(-0.5 * 32768))).toBeLessThanOrEqual(2);
  });

  it("downsamples 44.1 kHz to 16 kHz using linear interpolation", () => {
    const inputLength = 4410; // 100 ms @ 44.1 kHz
    const input = new Float32Array(inputLength);
    for (let i = 0; i < inputLength; i += 1) {
      input[i] = i / (inputLength - 1); // linear ramp 0..1
    }

    const out = downsampleFloat32ToInt16Pcm(input, 44100, 16000);
    expect(out.length).toBe(1600);
    expect(out[0]).toBe(0);
    // Midpoint should be close to +0.5
    expect(Math.abs(out[800] - Math.round(0.5 * 32767))).toBeLessThanOrEqual(25);
    // Tail should approach +1.0
    expect(out[1599]).toBeGreaterThan(32700);
  });

  it("passes through 16 kHz without resampling and clamps out-of-range / non-finite samples", () => {
    const input = new Float32Array([
      -2.5,
      -1.0,
      -0.5,
      0,
      0.5,
      1.0,
      3.7,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]);

    const out = downsampleFloat32ToInt16Pcm(input, 16000, 16000);
    expect(Array.from(out)).toEqual([
      -32768,
      -32768,
      -16384,
      0,
      16384,
      32767,
      32767,
      0,
      0,
      0,
    ]);
  });

  it("returns empty Int16Array for empty input or invalid sample rates", () => {
    expect(downsampleFloat32ToInt16Pcm(new Float32Array(0), 48000)).toHaveLength(0);
    expect(downsampleFloat32ToInt16Pcm(new Float32Array([0.1]), 0)).toHaveLength(0);
    expect(downsampleFloat32ToInt16Pcm(new Float32Array([0.1]), 48000, 0)).toHaveLength(0);
  });
});

describe("int16ToLittleEndianBytes & PcmChunker", () => {
  it("encodes signed 16-bit samples in little-endian byte order", () => {
    const bytes = int16ToLittleEndianBytes(new Int16Array([0x1234, -32768, -1, 0]));
    expect(Array.from(bytes)).toEqual([0x34, 0x12, 0x00, 0x80, 0xff, 0xff, 0x00, 0x00]);
  });

  it("buffers partial frames and emits exact 3200-byte packets across calls", () => {
    const chunker = new PcmChunker(STT_CHUNK_BYTES);

    // 1000 samples = 2000 bytes (< 3200) -> buffered
    const first = chunker.pushSamples(new Int16Array(1000).fill(100));
    expect(first).toHaveLength(0);
    expect(chunker.bufferedBytes).toBe(2000);

    // 2500 more samples = 5000 bytes -> total 7000 bytes -> 2 full chunks (6400 B) + 600 B remainder
    const second = chunker.pushSamples(new Int16Array(2500).fill(200));
    expect(second).toHaveLength(2);
    expect(second[0].byteLength).toBe(STT_CHUNK_BYTES);
    expect(second[1].byteLength).toBe(STT_CHUNK_BYTES);
    expect(chunker.bufferedBytes).toBe(600);

    // Verify boundary sample values inside first packet (first 1000 samples = 100, rest 600 = 200)
    const view = new DataView(second[0].buffer, second[0].byteOffset, second[0].byteLength);
    expect(view.getInt16(0, true)).toBe(100);
    expect(view.getInt16(999 * 2, true)).toBe(100);
    expect(view.getInt16(1000 * 2, true)).toBe(200);
    expect(view.getInt16(1599 * 2, true)).toBe(200);

    chunker.reset();
    expect(chunker.bufferedBytes).toBe(0);
  });
});

describe("OrderedBrowserTtsQueue", () => {
  it("prefetches concurrently and plays strictly in segment order even when responses arrive out of order", async () => {
    const d0 = createDeferred<string>();
    const d1 = createDeferred<string>();
    const d2 = createDeferred<string>();
    const deferreds = [d0, d1, d2];
    const requested: string[] = [];
    const events: string[] = [];
    const activePlaybacks: Array<{ label: string; finish: () => void; stop: ReturnType<typeof vi.fn> }> = [];

    const queue = new OrderedBrowserTtsQueue<string>({
      textOnly: false,
      synthesizeAndDecode: (text) => {
        const idx = requested.length;
        requested.push(text);
        return deferreds[idx].promise;
      },
      playBuffer: (label): PlaybackHandle => {
        events.push(`play:${label}`);
        const end = createDeferred<void>();
        const stop = vi.fn(() => end.resolve());
        activePlaybacks.push({ label, finish: () => end.resolve(), stop });
        return { stop, ended: end.promise };
      },
      onBotStartedSpeaking: () => events.push("bot-start"),
      onBotStoppedSpeaking: () => events.push("bot-stop"),
      onSegmentPlaying: (reply, segment) => events.push(`seg:${reply}:${segment}`),
    });

    queue.enqueueSegment(1, 0, "ゼロ");
    queue.enqueueSegment(1, 1, "イチ");
    queue.enqueueSegment(1, 2, "ニ");

    // All three TTS requests are launched in parallel immediately.
    expect(requested).toEqual(["ゼロ", "イチ", "ニ"]);

    // Complete out of order: seg 2, then seg 1 -> nothing plays while seg 0 is still pending.
    d2.resolve("buf2");
    d1.resolve("buf1");
    await flushMicrotasks();
    expect(events).toEqual([]);

    // Resolve seg 0 -> starts speaking and plays seg 0 first.
    d0.resolve("buf0");
    await flushMicrotasks();
    expect(events).toEqual(["bot-start", "seg:1:0", "play:buf0"]);

    // Finish seg 0 -> seamlessly chains to seg 1 without dropping bot-speaking state.
    activePlaybacks[0].finish();
    await flushMicrotasks();
    expect(events).toEqual(["bot-start", "seg:1:0", "play:buf0", "seg:1:1", "play:buf1"]);

    // Finish seg 1 -> chains to seg 2.
    activePlaybacks[1].finish();
    await flushMicrotasks();
    expect(events).toEqual([
      "bot-start",
      "seg:1:0",
      "play:buf0",
      "seg:1:1",
      "play:buf1",
      "seg:1:2",
      "play:buf2",
    ]);

    // Finish seg 2 -> emits bot-stopped-speaking and becomes idle.
    activePlaybacks[2].finish();
    await flushMicrotasks();
    expect(events).toEqual([
      "bot-start",
      "seg:1:0",
      "play:buf0",
      "seg:1:1",
      "play:buf1",
      "seg:1:2",
      "play:buf2",
      "bot-stop",
    ]);
    expect(queue.isIdle()).toBe(true);
  });

  it("advances past empty segments and textOnly mode without calling TTS or deadlocking", async () => {
    const events: string[] = [];
    const synthSpy = vi.fn(async (text: string) => `buf:${text}`);
    let finishBuf: (() => void) | null = null;

    const queue = new OrderedBrowserTtsQueue<string>({
      textOnly: false,
      synthesizeAndDecode: synthSpy,
      playBuffer: (label) => {
        events.push(`play:${label}`);
        const end = createDeferred<void>();
        finishBuf = () => end.resolve();
        return { stop: () => end.resolve(), ended: end.promise };
      },
      onBotStartedSpeaking: () => events.push("bot-start"),
      onBotStoppedSpeaking: () => events.push("bot-stop"),
      onSegmentPlaying: (reply, segment) => events.push(`seg:${reply}:${segment}`),
    });

    queue.enqueueSegment(1, 0, "   \n  ");
    queue.enqueueSegment(1, 1, "こんにちは");
    await flushMicrotasks();

    expect(synthSpy).toHaveBeenCalledTimes(1);
    expect(synthSpy).toHaveBeenCalledWith("こんにちは", expect.any(AbortSignal));
    expect(events).toEqual(["seg:1:0", "bot-start", "seg:1:1", "play:buf:こんにちは"]);

    finishBuf!();
    await flushMicrotasks();
    expect(events).toEqual(["seg:1:0", "bot-start", "seg:1:1", "play:buf:こんにちは", "bot-stop"]);

    // textOnly mode never requests TTS and advances every segment immediately.
    const textEvents: string[] = [];
    const textSynthSpy = vi.fn(async () => "never");
    const textQueue = new OrderedBrowserTtsQueue<string>({
      textOnly: true,
      synthesizeAndDecode: textSynthSpy,
      playBuffer: () => {
        throw new Error("should not play audio in textOnly mode");
      },
      onBotStartedSpeaking: () => textEvents.push("bot-start"),
      onBotStoppedSpeaking: () => textEvents.push("bot-stop"),
      onSegmentPlaying: (reply, segment) => textEvents.push(`seg:${reply}:${segment}`),
    });

    textQueue.enqueueSegment(2, 0, "おはよう");
    textQueue.enqueueSegment(2, 1, "元気？");
    await flushMicrotasks();

    expect(textSynthSpy).not.toHaveBeenCalled();
    expect(textEvents).toEqual(["seg:2:0", "seg:2:1"]);
    await expect(textQueue.waitForIdle(100)).resolves.toBeUndefined();
  });

  it("skips a failed middle segment silently and continues playing subsequent segments", async () => {
    const events: string[] = [];
    const errors: string[] = [];
    const ends: Array<() => void> = [];

    const queue = new OrderedBrowserTtsQueue<string>({
      textOnly: false,
      synthesizeAndDecode: async (text) => {
        if (text === "fail-me") {
          throw new Error("Fish Audio 502");
        }
        return `buf:${text}`;
      },
      playBuffer: (label) => {
        events.push(`play:${label}`);
        const end = createDeferred<void>();
        ends.push(() => end.resolve());
        return { stop: () => end.resolve(), ended: end.promise };
      },
      onBotStartedSpeaking: () => events.push("bot-start"),
      onBotStoppedSpeaking: () => events.push("bot-stop"),
      onSegmentPlaying: (reply, segment) => events.push(`seg:${reply}:${segment}`),
      onSegmentError: (err, reply, seg) => errors.push(`${reply}:${seg}:${err.message}`),
    });

    queue.enqueueSegment(1, 0, "first");
    queue.enqueueSegment(1, 1, "fail-me");
    queue.enqueueSegment(1, 2, "third");
    await flushMicrotasks();

    expect(events).toEqual(["bot-start", "seg:1:0", "play:buf:first"]);
    expect(errors).toEqual(["1:1:Fish Audio 502"]);

    // Ending seg 0 skips seg 1 (still notifying segment-playing) and plays seg 2 immediately.
    ends[0]();
    await flushMicrotasks();
    expect(events).toEqual([
      "bot-start",
      "seg:1:0",
      "play:buf:first",
      "seg:1:1",
      "seg:1:2",
      "play:buf:third",
    ]);

    ends[1]();
    await flushMicrotasks();
    expect(events).toEqual([
      "bot-start",
      "seg:1:0",
      "play:buf:first",
      "seg:1:1",
      "seg:1:2",
      "play:buf:third",
      "bot-stop",
    ]);
  });

  it("aborts in-flight TTS, stops active playback immediately on interrupt, and drops late responses", async () => {
    const d0 = createDeferred<string>();
    const d1 = createDeferred<string>();
    const signals: AbortSignal[] = [];
    const events: string[] = [];
    const stopSpy = vi.fn();

    const queue = new OrderedBrowserTtsQueue<string>({
      textOnly: false,
      synthesizeAndDecode: (text, signal) => {
        signals.push(signal);
        return text === "seg0" ? d0.promise : d1.promise;
      },
      playBuffer: (label) => {
        events.push(`play:${label}`);
        const end = createDeferred<void>();
        return {
          stop: () => {
            stopSpy();
            end.resolve();
          },
          ended: end.promise,
        };
      },
      onBotStartedSpeaking: () => events.push("bot-start"),
      onBotStoppedSpeaking: () => events.push("bot-stop"),
      onSegmentPlaying: (reply, segment) => events.push(`seg:${reply}:${segment}`),
    });

    queue.enqueueSegment(1, 0, "seg0");
    queue.enqueueSegment(1, 1, "seg1");
    d0.resolve("buf0");
    await flushMicrotasks();
    expect(events).toEqual(["bot-start", "seg:1:0", "play:buf0"]);
    expect(signals[1].aborted).toBe(false);

    // Barge-in interrupts playback and aborts seg 1's fetch immediately.
    queue.interrupt();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(signals[1].aborted).toBe(true);
    expect(events).toEqual(["bot-start", "seg:1:0", "play:buf0", "bot-stop"]);

    // Even if the stale seg 1 promise resolves late, it must be completely ignored.
    d1.resolve("stale-buf1");
    await flushMicrotasks();
    expect(events).toEqual(["bot-start", "seg:1:0", "play:buf0", "bot-stop"]);
  });

  it("stops audio and skips pending segments cleanly when switching to textOnly mid-reply", async () => {
    const d1 = createDeferred<string>();
    const events: string[] = [];
    const stopSpy = vi.fn();
    let seg1Signal: AbortSignal | null = null;

    const queue = new OrderedBrowserTtsQueue<string>({
      textOnly: false,
      synthesizeAndDecode: (text, signal) => {
        if (text === "seg0") return Promise.resolve("buf0");
        seg1Signal = signal;
        return d1.promise;
      },
      playBuffer: (label) => {
        events.push(`play:${label}`);
        const end = createDeferred<void>();
        return {
          stop: () => {
            stopSpy();
            end.resolve();
          },
          ended: end.promise,
        };
      },
      onBotStartedSpeaking: () => events.push("bot-start"),
      onBotStoppedSpeaking: () => events.push("bot-stop"),
      onSegmentPlaying: (reply, segment) => events.push(`seg:${reply}:${segment}`),
    });

    queue.enqueueSegment(1, 0, "seg0");
    queue.enqueueSegment(1, 1, "seg1");
    await flushMicrotasks();
    expect(events).toEqual(["bot-start", "seg:1:0", "play:buf0"]);

    queue.setTextOnly(true);
    await flushMicrotasks();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(seg1Signal!.aborted).toBe(true);
    expect(events).toEqual(["bot-start", "seg:1:0", "play:buf0", "bot-stop", "seg:1:1"]);
  });
});

describe("TurnSegmentTracker & protocol helpers", () => {
  it("dispatches each segment as soon as its Japanese finishes streaming and never duplicates on done", () => {
    const ready: Array<{ segment: number; ja: string }> = [];
    const tracker = new TurnSegmentTracker((segment, ja) => ready.push({ segment, ja }));

    tracker.feed({ type: "user", text: "你好" });
    tracker.feed({ type: "delta", segment: 0, lang: "ja", text: "プロデューサーさん、" });
    tracker.feed({ type: "delta", segment: 0, lang: "ja", text: "お疲れさま！" });
    expect(ready).toEqual([]);

    // First zh delta for segment 0 proves segment 0's ja is complete.
    tracker.feed({ type: "delta", segment: 0, lang: "zh", text: "制作人，辛苦啦！" });
    expect(ready).toEqual([{ segment: 0, ja: "プロデューサーさん、お疲れさま！" }]);

    // Segment 1 has ja, then segment 2 starts directly -> segment 1 flushes automatically.
    tracker.feed({ type: "delta", segment: 1, lang: "ja", text: "今日も楽しかったね。" });
    tracker.feed({ type: "delta", segment: 2, lang: "ja", text: "また明日！" });
    expect(ready).toEqual([
      { segment: 0, ja: "プロデューサーさん、お疲れさま！" },
      { segment: 1, ja: "今日も楽しかったね。" },
    ]);

    // Done flushes segment 2 without duplicating 0 or 1.
    tracker.feed({
      type: "done",
      message: {
        id: 1,
        role: "character",
        text: null,
        ja: "プロデューサーさん、お疲れさま！\n今日も楽しかったね。\nまた明日！",
        zh: "制作人，辛苦啦！",
        segments: [
          { ja: "プロデューサーさん、お疲れさま！", zh: "制作人，辛苦啦！" },
          { ja: "今日も楽しかったね。", zh: "" },
          { ja: "また明日！", zh: "" },
        ],
        created_at: "2026-01-01T00:00:00Z",
        affinity: null,
      },
      affinity: null,
    });
    expect(ready).toEqual([
      { segment: 0, ja: "プロデューサーさん、お疲れさま！" },
      { segment: 1, ja: "今日も楽しかったね。" },
      { segment: 2, ja: "また明日！" },
    ]);
  });

  it("supports explicit segment events preferring spoken > raw > ja", () => {
    const ready: Array<{ segment: number; ja: string }> = [];
    const tracker = new TurnSegmentTracker((segment, ja) => ready.push({ segment, ja }));

    tracker.feed({ type: "segment", index: 0, ja: "うん", spoken: "[softly] うん" });
    tracker.feed({ type: "segment", index: 1, ja: "ありがとう", raw: "<whisper>ありがとう</whisper>" });
    tracker.feed({ type: "segment", index: 2, ja: "またね" });

    expect(ready).toEqual([
      { segment: 0, ja: "[softly] うん" },
      { segment: 1, ja: "<whisper>ありがとう</whisper>" },
      { segment: 2, ja: "またね" },
    ]);
  });

  it("overrides llm.reasoning_effort with call_reasoning_effort without mutating source keys", () => {
    const ownKeys: LocalOwnKeys = {
      llm: {
        api_key: "sk-test",
        base_url: "https://api.openai.com/v1",
        model: "gpt-5.2",
        protocol: "responses",
        reasoning_effort: "high",
        call_reasoning_effort: "low",
      },
      stt: { api_key: "stt-key", provider: "soniox" },
      tts: { api_key: "tts-key", model: "s3-pro-free" },
    };

    const built = buildCallTurnOwnKeys(ownKeys);
    expect(built?.llm?.reasoning_effort).toBe("low");
    expect(ownKeys.llm?.reasoning_effort).toBe("high");
    // Voice keys should not leak into text turn own_keys payload.
    expect("stt" in (built ?? {})).toBe(false);
    expect("tts" in (built ?? {})).toBe(false);
  });

  it("maps call quality presets to expected Fish Audio sample rates", () => {
    expect(sampleRateForCallQuality("low")).toBe(32000);
    expect(sampleRateForCallQuality("standard")).toBe(32000);
    expect(sampleRateForCallQuality("high")).toBe(44100);
  });
});

describe("localSttWsProxy & NodeWebSocketAdapter", () => {
  it("ignores non-/__local_stt upgrade paths and proxies start/PCM/control/events with clean teardown", async () => {
    const statusTracker = createServiceStatusTracker();
    const receivedPcm: Uint8Array[] = [];
    const mutedStates: boolean[] = [];
    let finalized = false;
    let sessionClosed = false;
    let capturedOpts: ConnectLocalSttOptions | null = null;

    const proxy = createLocalSttWsProxy({
      statusTracker,
      connectStt: async (opts): Promise<LocalSttSession> => {
        capturedOpts = opts;
        return {
          sendPcm(bytes) {
            receivedPcm.push(new Uint8Array(bytes));
          },
          setMuted(m) {
            mutedStates.push(m);
          },
          finalize() {
            finalized = true;
          },
          async close() {
            sessionClosed = true;
          },
        };
      },
    });

    // Non-STT path (such as Vite HMR) must NEVER be intercepted.
    const fakeReq = { url: "/?token=vite-hmr" } as http.IncomingMessage;
    expect(proxy.handleUpgrade(fakeReq, {} as never, Buffer.alloc(0))).toBe(false);

    const server = http.createServer();
    server.on("upgrade", (req, socket, head) => {
      if (!proxy.handleUpgrade(req, socket, head)) {
        socket.destroy();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const receivedJson: Array<Record<string, unknown>> = [];
    const waitForMessage = (predicate: (msg: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for WS message")), 5000);
        const check = () => {
          const hit = receivedJson.find(predicate);
          if (hit) {
            clearTimeout(timer);
            resolve(hit);
          } else {
            setTimeout(check, 10);
          }
        };
        check();
      });

    // Use NodeWebSocketAdapter itself to connect, exercising its RN/browser-compatible API too.
    const client = new NodeWebSocketAdapter(`ws://127.0.0.1:${port}${LOCAL_STT_WS_PATH}`, undefined, {
      headers: { "x-test-probe": "1" },
    });

    await new Promise<void>((resolve, reject) => {
      client.onopen = () => resolve();
      client.onerror = (ev) => reject(new Error(ev.message ?? "ws error"));
    });

    client.onmessage = (ev) => {
      expect(typeof ev.data).toBe("string");
      receivedJson.push(JSON.parse(ev.data as string) as Record<string, unknown>);
    };

    client.send(
      JSON.stringify({
        type: "start",
        characterId: "mano",
        provider: "bailian",
        apiKey: "sk-test-stt",
        region: "beijing",
      }),
    );

    await waitForMessage((m) => m.type === "ready");
    expect(capturedOpts).not.toBeNull();
    expect(capturedOpts!.provider).toBe("bailian");
    expect(capturedOpts!.apiKey).toBe("sk-test-stt");
    expect(capturedOpts!.region).toBe("beijing");
    expect(capturedOpts!.hotWords.length).toBeGreaterThan(0);

    // Send PCM binary frame + control frames
    const pcm = new Uint8Array(STT_CHUNK_BYTES).fill(0x5a);
    client.send(pcm.buffer);
    client.send(JSON.stringify({ type: "mute", muted: true }));
    client.send(JSON.stringify({ type: "finalize" }));

    // Trigger upstream STT callbacks -> relayed back to browser as JSON
    capturedOpts!.callbacks.onSpeechStart();
    capturedOpts!.callbacks.onInterim("こんに");
    capturedOpts!.callbacks.onFinal("こんにちは");
    capturedOpts!.callbacks.onSpeechEnd();

    await waitForMessage((m) => m.type === "speech-end");
    expect(receivedJson).toEqual(
      expect.arrayContaining([
        { type: "ready" },
        { type: "speech-start" },
        { type: "interim", text: "こんに" },
        { type: "final", text: "こんにちは" },
        { type: "speech-end" },
      ]),
    );
    expect(receivedPcm.length).toBe(1);
    expect(receivedPcm[0].byteLength).toBe(STT_CHUNK_BYTES);
    expect(mutedStates).toEqual([true]);
    expect(finalized).toBe(true);

    // Status tracker recorded STT ok samples
    const status = statusTracker.snapshot(["stt"]);
    expect(status.services).toEqual([{ service: "stt", status: "ok" }]);

    // Disconnecting browser MUST clean up upstream session.
    client.close();
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = () => {
        if (sessionClosed) return resolve();
        if (Date.now() > deadline) return reject(new Error("session was not closed on disconnect"));
        setTimeout(poll, 15);
      };
      poll();
    });

    await proxy.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
