// Concurrent-prefetch, strictly-ordered streaming TTS player backed by `react-native-audio-api`.
//
// Matches upstream `backend/src/eidolon/call.py:FishTTS`:
// - Streams raw PCM chunks over Fish Audio's live WebSocket (`wss://api.fish.audio/v1/tts/live`)
//   with a pre-warmed spare connection so speech starts as soon as the first audio chunk arrives.
// - Automatically falls back to HTTP MP3 synthesis (`synthesizeFishTts`) if the WebSocket handshake
//   fails before any audio chunk is delivered (or when `transport: "http"` / custom `fetchImpl` test
//   doubles are used).
// - Enqueues buffers strictly in ascending segment order (0, 1, 2, ...), emits `onSegmentPlaying`
//   once per segment, supports optional 4-stage phone-line bandpass filtering, instant GainNode
//   muting (`setTextOnly`), and <50 ms barge-in interruption (`interrupt`).

import type {
  AudioBuffer,
  AudioBufferQueueSourceNode,
  AudioContext,
  AudioNode,
  BiquadFilterNode,
  GainNode,
} from "react-native-audio-api";

function createDefaultAudioContext(opts: {
  sampleRate: number;
  androidOutputProfile?: "media" | "voiceCommunication";
}): AudioContext {
  // Lazy-require keeps Node/Vitest tests that inject `createAudioContext` free of native module init.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("react-native-audio-api") as typeof import("react-native-audio-api");
  return new mod.AudioContext(opts);
}

import {
  DEFAULT_FISH_AUDIO_MODEL,
  type FishAudioModel,
} from "@/lib/localOwnKeys";
import type { ReadingEntry } from "@mobile/engine/catalogTypes";
import { spokenByModel, synthesizeFishTts } from "@mobile/engine/voice/fishTts";
import {
  FishWsConnectionPool,
  normalizeFishPcmSampleRate,
} from "@mobile/engine/voice/fishWsTts";

const PHONE_BAND_LOW_HZ = 300;
const PHONE_BAND_HIGH_HZ = 3400;

export interface OrderedTtsPlayerCallbacks {
  onSegmentPlaying: (reply: number, segment: number) => void;
  onSegmentSkipped?: (reply: number, segment: number) => void;
  onBotStartedSpeaking: () => void;
  onBotStoppedSpeaking: () => void;
  onError: (err: Error) => void;
  /** Optional hook reporting each segment's synthesis outcome (WS or HTTP fallback) for service health tracking. */
  onSynthesisOutcome?: (ok: boolean) => void;
}

export interface OrderedTtsPlayerOptions extends OrderedTtsPlayerCallbacks {
  apiKey: string;
  model?: FishAudioModel;
  voiceId: string;
  sampleRate: number;
  readings?: readonly ReadingEntry[];
  phoneTexture: boolean;
  textOnly: boolean;
  /** Transport preference: `"auto"` uses live WebSocket streaming when available (falling back to HTTP). */
  transport?: "auto" | "ws" | "http";
  fetchImpl?: typeof fetch;
  webSocketImpl?: typeof WebSocket;
  /** Optional AudioContext factory for unit tests without native audio modules. */
  createAudioContext?: (opts: {
    sampleRate: number;
    androidOutputProfile?: "media" | "voiceCommunication";
  }) => AudioContext;
}

type PendingSegment =
  | {
      status: "streaming";
      abort: AbortController;
      chunks: AudioBuffer[];
      done: boolean;
      announced: boolean;
      enqueuedAny: boolean;
      pcmRemainder: Uint8Array | null;
    }
  | { status: "fetching"; abort: AbortController }
  | { status: "ready"; buffer: AudioBuffer }
  | { status: "skipped" };

type QueuedBufferMeta = {
  bufferId: string;
  reply: number;
  segment: number;
  announceOnPlay: boolean;
  trailingSkipped: Array<{ reply: number; segment: number }>;
};

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function buildPhoneTextureChain(context: AudioContext, input: AudioNode): AudioNode {
  const stages: Array<[BiquadFilterNode["type"], number]> = [
    ["highpass", PHONE_BAND_LOW_HZ],
    ["highpass", PHONE_BAND_LOW_HZ],
    ["lowpass", PHONE_BAND_HIGH_HZ],
    ["lowpass", PHONE_BAND_HIGH_HZ],
  ];
  let tail = input;
  for (const [type, frequency] of stages) {
    const filter = context.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = frequency;
    filter.Q.value = Math.SQRT1_2;
    tail.connect(filter);
    tail = filter;
  }
  return tail;
}

/** Converts mono 16-bit little-endian PCM bytes into an AudioBuffer on `context`. */
export function pcm16ToAudioBuffer(
  context: AudioContext,
  pcmBytes: Uint8Array,
  sampleRate: number,
  remainder: Uint8Array | null,
): { buffer: AudioBuffer | null; nextRemainder: Uint8Array | null } {
  let combined = pcmBytes;
  if (remainder && remainder.byteLength > 0) {
    combined = new Uint8Array(remainder.byteLength + pcmBytes.byteLength);
    combined.set(remainder, 0);
    combined.set(pcmBytes, remainder.byteLength);
  }
  const usableBytes = combined.byteLength - (combined.byteLength % 2);
  const nextRemainder =
    usableBytes < combined.byteLength ? combined.slice(usableBytes) : null;
  if (usableBytes === 0) {
    return { buffer: null, nextRemainder };
  }

  const frameCount = usableBytes / 2;
  const view = new DataView(combined.buffer, combined.byteOffset, usableBytes);
  const floats = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    floats[i] = view.getInt16(i * 2, true) / 32768;
  }

  const buffer = context.createBuffer(1, frameCount, sampleRate);
  buffer.getChannelData(0).set(floats);
  return { buffer, nextRemainder };
}

export class OrderedTtsPlayer {
  private readonly apiKey: string;
  private readonly model: FishAudioModel;
  private readonly voiceId: string;
  private readonly sampleRate: number;
  private readonly pcmSampleRate: 16000 | 24000 | 44100;
  private readonly readings?: readonly ReadingEntry[];
  private readonly phoneTexture: boolean;
  private readonly onSegmentPlaying: (reply: number, segment: number) => void;
  private readonly onSegmentSkipped?: (reply: number, segment: number) => void;
  private readonly onBotStartedSpeaking: () => void;
  private readonly onBotStoppedSpeaking: () => void;
  private readonly onError: (err: Error) => void;
  private readonly onSynthesisOutcome?: (ok: boolean) => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly useWebSocket: boolean;
  private readonly wsPool: FishWsConnectionPool | null;
  private readonly createAudioContext: NonNullable<OrderedTtsPlayerOptions["createAudioContext"]>;

  private context: AudioContext | null = null;
  private queueSource: AudioBufferQueueSourceNode | null = null;
  private gainNode: GainNode | null = null;

  private textOnly: boolean;
  private disposed = false;
  private generation = 0;
  private activeReply: number | null = null;
  private nextToEnqueue = 0;
  private readonly pending = new Map<number, PendingSegment>();
  private readonly playingQueue: QueuedBufferMeta[] = [];
  private botSpeaking = false;

  constructor(opts: OrderedTtsPlayerOptions) {
    this.apiKey = opts.apiKey;
    this.model = opts.model ?? DEFAULT_FISH_AUDIO_MODEL;
    this.voiceId = opts.voiceId;
    this.sampleRate = opts.sampleRate;
    this.pcmSampleRate = normalizeFishPcmSampleRate(opts.sampleRate);
    this.readings = opts.readings;
    this.phoneTexture = opts.phoneTexture;
    this.textOnly = opts.textOnly;
    this.onSegmentPlaying = opts.onSegmentPlaying;
    this.onSegmentSkipped = opts.onSegmentSkipped;
    this.onBotStartedSpeaking = opts.onBotStartedSpeaking;
    this.onBotStoppedSpeaking = opts.onBotStoppedSpeaking;
    this.onError = opts.onError;
    this.onSynthesisOutcome = opts.onSynthesisOutcome;
    this.fetchImpl = opts.fetchImpl;
    this.createAudioContext = opts.createAudioContext ?? createDefaultAudioContext;

    const transport = opts.transport ?? "auto";
    this.useWebSocket =
      transport === "ws"
        ? true
        : transport === "http"
          ? false
          : Boolean(opts.webSocketImpl) ||
            (!opts.fetchImpl && typeof globalThis.WebSocket === "function");

    this.wsPool = this.useWebSocket
      ? new FishWsConnectionPool({
          apiKey: this.apiKey,
          model: this.model,
          voiceId: this.voiceId,
          sampleRate: this.pcmSampleRate,
          latency: "balanced",
          readings: this.readings,
          webSocketImpl: opts.webSocketImpl,
        })
      : null;
  }

  /** Whether this player initialized the live Fish Audio WebSocket connection pool. */
  get usesWebSocket(): boolean {
    return this.wsPool !== null;
  }

  private ensureAudioGraph(): { context: AudioContext; queueSource: AudioBufferQueueSourceNode } {
    if (this.context && this.queueSource && this.gainNode) {
      return { context: this.context, queueSource: this.queueSource };
    }

    const context = this.createAudioContext({
      sampleRate: this.sampleRate,
      androidOutputProfile: "voiceCommunication",
    });
    const queueSource = context.createBufferQueueSource();
    const gainNode = context.createGain();
    gainNode.gain.value = this.textOnly ? 0 : 1;

    if (this.phoneTexture) {
      const filteredTail = buildPhoneTextureChain(context, queueSource);
      filteredTail.connect(gainNode);
    } else {
      queueSource.connect(gainNode);
    }
    gainNode.connect(context.destination);

    queueSource.onbufferended = (event) => {
      this.handleBufferEnded(event.bufferId);
    };
    queueSource.start();

    this.context = context;
    this.queueSource = queueSource;
    this.gainNode = gainNode;
    return { context, queueSource };
  }

  /**
   * Immediately kicks off Fish Audio synthesis for `(reply, segment)`, streaming PCM chunks
   * directly into `AudioBufferQueueSourceNode` in ascending segment order (0, 1, 2, ...).
   */
  enqueueSegment(reply: number, segment: number, voicedJa: string): void {
    if (this.disposed) return;

    if (this.activeReply !== reply) {
      this.abortPendingFetches();
      this.activeReply = reply;
      this.nextToEnqueue = 0;
    }

    if (segment < this.nextToEnqueue) {
      return;
    }

    const preparedText = spokenByModel(voicedJa, this.model).trim();
    if (!preparedText) {
      this.pending.set(segment, { status: "skipped" });
      this.flushReadySegments(reply, this.generation);
      return;
    }

    const { context } = this.ensureAudioGraph();
    const abort = new AbortController();
    const myGen = this.generation;

    if (this.wsPool && typeof context.createBuffer === "function") {
      const entry: Extract<PendingSegment, { status: "streaming" }> = {
        status: "streaming",
        abort,
        chunks: [],
        done: false,
        announced: false,
        enqueuedAny: false,
        pcmRemainder: null,
      };
      this.pending.set(segment, entry);

      void (async () => {
        let receivedAnyChunk = false;
        try {
          await this.wsPool!.synthesizeSegment(
            preparedText,
            (pcmBytes) => {
              if (this.disposed || myGen !== this.generation || this.activeReply !== reply) {
                return;
              }
              const { buffer, nextRemainder } = pcm16ToAudioBuffer(
                context,
                pcmBytes,
                this.pcmSampleRate,
                entry.pcmRemainder,
              );
              entry.pcmRemainder = nextRemainder;
              if (!buffer) return;
              receivedAnyChunk = true;
              entry.chunks.push(buffer);
              this.flushReadySegments(reply, myGen);
            },
            abort.signal,
          );

          if (this.disposed || myGen !== this.generation || this.activeReply !== reply) {
            return;
          }
          this.onSynthesisOutcome?.(true);
          entry.done = true;
          this.flushReadySegments(reply, myGen);
        } catch (err) {
          if (this.disposed || myGen !== this.generation || isAbortError(err, abort.signal)) {
            return;
          }
          // If WS failed before producing audio (and wasn't an explicit own_key refusal), transparently
          // fall back to HTTP MP3 synthesis so calls stay resilient against WS proxies or hiccups.
          const isOwnKeyError =
            err &&
            typeof err === "object" &&
            "code" in err &&
            (err as { code?: unknown }).code === "own_key";
          if (!receivedAnyChunk && !isOwnKeyError) {
            await this.synthesizeHttpFallback(context, reply, segment, preparedText, abort, myGen);
            return;
          }
          this.onSynthesisOutcome?.(false);
          if (this.activeReply === reply) {
            if (receivedAnyChunk) {
              entry.done = true;
            } else {
              this.pending.set(segment, { status: "skipped" });
            }
            this.flushReadySegments(reply, myGen);
          }
          this.onError(err instanceof Error ? err : new Error(String(err)));
        }
      })();
      return;
    }

    this.pending.set(segment, { status: "fetching", abort });
    void this.synthesizeHttpFallback(context, reply, segment, preparedText, abort, myGen);
  }

  private async synthesizeHttpFallback(
    context: AudioContext,
    reply: number,
    segment: number,
    preparedText: string,
    abort: AbortController,
    myGen: number,
  ): Promise<void> {
    let synthesized = false;
    try {
      const audioBytes = await synthesizeFishTts({
        apiKey: this.apiKey,
        model: this.model,
        voiceId: this.voiceId,
        text: preparedText,
        sampleRate: this.sampleRate,
        latency: "balanced",
        readings: this.readings,
        fetchImpl: this.fetchImpl,
        signal: abort.signal,
      });
      synthesized = true;
      if (!this.disposed && myGen === this.generation && !abort.signal.aborted) {
        this.onSynthesisOutcome?.(true);
      }

      if (this.disposed || myGen !== this.generation || this.activeReply !== reply) {
        return;
      }

      const decoded = await context.decodeAudioData(audioBytes);

      if (this.disposed || myGen !== this.generation || this.activeReply !== reply) {
        return;
      }

      this.pending.set(segment, { status: "ready", buffer: decoded });
      this.flushReadySegments(reply, myGen);
    } catch (err) {
      if (this.disposed || myGen !== this.generation || isAbortError(err, abort.signal)) {
        return;
      }
      if (!synthesized) {
        this.onSynthesisOutcome?.(false);
      }
      if (this.activeReply === reply) {
        this.pending.set(segment, { status: "skipped" });
        this.flushReadySegments(reply, myGen);
      }
      this.onError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Explicitly marks `(reply, segment)` as skipped so ordered segment flushing advances past it
   * without deadlocking subsequent segments (e.g. empty Japanese segments or `textOnly` mode).
   */
  skipSegment(reply: number, segment: number): void {
    if (this.disposed) return;

    if (this.activeReply !== reply) {
      this.abortPendingFetches();
      this.activeReply = reply;
      this.nextToEnqueue = 0;
    }

    if (segment < this.nextToEnqueue) {
      return;
    }

    const existing = this.pending.get(segment);
    if (existing && (existing.status === "fetching" || existing.status === "streaming")) {
      try {
        existing.abort.abort();
      } catch {
        // Ignore abort errors on already-settled controllers.
      }
    }

    this.pending.set(segment, { status: "skipped" });
    this.flushReadySegments(reply, this.generation);
  }

  /** Mutes or unmutes output immediately via `GainNode` without tearing down the audio graph. */
  setTextOnly(textOnly: boolean): void {
    this.textOnly = textOnly;
    if (this.gainNode) {
      this.gainNode.gain.value = textOnly ? 0 : 1;
    }
  }

  /**
   * Immediately interrupts playback (<50 ms): aborts all in-flight Fish Audio requests, drops any
   * pre-warmed spare socket, bumps playback generation so late responses are discarded, and clears
   * the native audio queue.
   */
  interrupt(): void {
    this.generation += 1;
    this.abortPendingFetches();
    this.wsPool?.dropSpare();
    this.activeReply = null;
    this.nextToEnqueue = 0;
    this.playingQueue.length = 0;

    if (this.queueSource) {
      try {
        this.queueSource.clearBuffers();
      } catch {
        // Ignore clear errors if the audio graph is shutting down.
      }
    }

    if (this.botSpeaking) {
      this.botSpeaking = false;
      if (!this.disposed) {
        this.onBotStoppedSpeaking();
      }
    }
  }

  /** Releases all native audio resources and closes the `AudioContext` idempotently. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.abortPendingFetches();
    this.wsPool?.dispose();
    this.activeReply = null;
    this.nextToEnqueue = 0;
    this.playingQueue.length = 0;
    this.botSpeaking = false;

    const src = this.queueSource;
    const ctx = this.context;
    this.queueSource = null;
    this.gainNode = null;
    this.context = null;

    if (src) {
      src.onbufferended = null;
      try {
        src.clearBuffers();
      } catch {
        // Ignore cleanup errors.
      }
      try {
        src.stop();
      } catch {
        // Ignore stop errors.
      }
      try {
        src.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }

    if (ctx && ctx.state !== "closed") {
      await ctx.close().catch(() => {});
    }
  }

  private abortPendingFetches(): void {
    for (const entry of this.pending.values()) {
      if (entry.status === "fetching" || entry.status === "streaming") {
        try {
          entry.abort.abort();
        } catch {
          // Ignore abort errors on already-settled controllers.
        }
      }
    }
    this.pending.clear();
  }

  private flushReadySegments(reply: number, gen: number): void {
    if (this.disposed || gen !== this.generation || this.activeReply !== reply) {
      return;
    }

    while (true) {
      const entry = this.pending.get(this.nextToEnqueue);
      if (!entry || entry.status === "fetching") {
        break;
      }

      const segIndex = this.nextToEnqueue;

      if (entry.status === "streaming") {
        while (entry.chunks.length > 0) {
          const chunk = entry.chunks.shift()!;
          const announceOnPlay = !entry.announced;
          entry.announced = true;
          entry.enqueuedAny = true;
          this.pushBufferToQueue(reply, segIndex, chunk, announceOnPlay);
        }
        if (!entry.done) {
          // Still receiving chunks for the head segment; wait before advancing `nextToEnqueue`.
          break;
        }
        this.pending.delete(segIndex);
        this.nextToEnqueue += 1;
        if (!entry.enqueuedAny) {
          this.recordSkippedSegment(reply, segIndex);
        }
        continue;
      }

      this.pending.delete(segIndex);
      this.nextToEnqueue += 1;

      if (entry.status === "ready") {
        this.pushBufferToQueue(reply, segIndex, entry.buffer, true);
      } else if (entry.status === "skipped") {
        this.recordSkippedSegment(reply, segIndex);
      }
    }
  }

  private recordSkippedSegment(reply: number, segIndex: number): void {
    if (this.playingQueue.length > 0) {
      this.playingQueue[this.playingQueue.length - 1].trailingSkipped.push({
        reply,
        segment: segIndex,
      });
    } else {
      this.onSegmentSkipped?.(reply, segIndex);
    }
  }

  private pushBufferToQueue(
    reply: number,
    segment: number,
    buffer: AudioBuffer,
    announceOnPlay: boolean,
  ): void {
    if (this.disposed || !this.context || !this.queueSource) return;

    if (this.context.state === "suspended") {
      void this.context.resume().catch(() => {});
    }

    const bufferId = this.queueSource.enqueueBuffer(buffer);
    const wasIdle = this.playingQueue.length === 0;
    this.playingQueue.push({
      bufferId,
      reply,
      segment,
      announceOnPlay,
      trailingSkipped: [],
    });

    if (wasIdle) {
      if (!this.botSpeaking) {
        this.botSpeaking = true;
        this.onBotStartedSpeaking();
      }
      if (announceOnPlay) {
        this.onSegmentPlaying(reply, segment);
      }
    }
  }

  private handleBufferEnded(bufferId: string): void {
    if (this.disposed || this.playingQueue.length === 0) return;

    const index = this.playingQueue.findIndex((item) => item.bufferId === bufferId);
    if (index === -1) {
      // Stale bufferEnded event from an earlier interrupted generation.
      return;
    }

    const wasHead = index === 0;
    const [ended] = this.playingQueue.splice(index, 1);

    if (wasHead && ended && ended.trailingSkipped.length > 0) {
      for (const skipped of ended.trailingSkipped) {
        if (this.disposed) return;
        this.onSegmentSkipped?.(skipped.reply, skipped.segment);
      }
    }

    if (this.playingQueue.length > 0) {
      if (wasHead) {
        const next = this.playingQueue[0];
        if (next.announceOnPlay) {
          this.onSegmentPlaying(next.reply, next.segment);
        }
      }
    } else if (this.botSpeaking) {
      this.botSpeaking = false;
      this.onBotStoppedSpeaking();
    }
  }
}
