// Pure, DOM-free resampling, PCM chunking, turn segment tracking, and ordered TTS playback queue
// shared by `browserLocalCall.ts` and Node/Vitest unit tests (`browserLocalCall.test.ts`).

import type { Segment } from "@/lib/api";
import type { Quality } from "@/lib/callPreferences";
import type { LocalOwnKeys } from "@/lib/localOwnKeys";

export const STT_TARGET_SAMPLE_RATE = 16000;
/** 100 ms of 16 kHz 16-bit mono PCM (1600 samples * 2 bytes). */
export const STT_CHUNK_BYTES = 3200;

export const ENDED_DRAIN_TIMEOUT_MS = 15_000;

/**
 * Linearly resamples mono Float32 PCM (`[-1, 1]`) from `inputSampleRate` to `targetSampleRate`
 * (default 16 kHz) and quantizes to clamped 16-bit signed integers.
 */
export function downsampleFloat32ToInt16Pcm(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = STT_TARGET_SAMPLE_RATE,
): Int16Array {
  if (input.length === 0 || inputSampleRate <= 0 || targetSampleRate <= 0) {
    return new Int16Array(0);
  }

  const toInt16 = (sample: number): number => {
    if (!Number.isFinite(sample)) return 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    const scaled = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    return Math.max(-32768, Math.min(32767, scaled));
  };

  if (inputSampleRate === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      out[i] = toInt16(input[i]);
    }
    return out;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(outLength);
  const lastIndex = input.length - 1;

  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const left = Math.min(lastIndex, Math.floor(srcPos));
    const right = Math.min(lastIndex, left + 1);
    const frac = srcPos - left;
    const interpolated = input[left] * (1 - frac) + input[right] * frac;
    out[i] = toInt16(interpolated);
  }
  return out;
}

/** Serializes signed 16-bit PCM samples into little-endian bytes (`pcm_s16le`). */
export function int16ToLittleEndianBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i], true);
  }
  return bytes;
}

/** Accumulates PCM frames and emits exact fixed-size byte chunks (default 3200 B = 100 ms @ 16 kHz). */
export class PcmChunker {
  private readonly chunkBytes: number;
  private buffered: Uint8Array = new Uint8Array(0);

  constructor(chunkBytes = STT_CHUNK_BYTES) {
    if (!Number.isInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes % 2 !== 0) {
      throw new RangeError(`chunkBytes must be a positive even integer, got ${chunkBytes}`);
    }
    this.chunkBytes = chunkBytes;
  }

  pushSamples(samples: Int16Array): Uint8Array[] {
    if (samples.length === 0) return [];
    return this.pushBytes(int16ToLittleEndianBytes(samples));
  }

  pushBytes(bytes: Uint8Array): Uint8Array[] {
    if (bytes.byteLength === 0) return [];

    let combined: Uint8Array;
    if (this.buffered.byteLength === 0) {
      combined = bytes;
    } else {
      combined = new Uint8Array(this.buffered.byteLength + bytes.byteLength);
      combined.set(this.buffered, 0);
      combined.set(bytes, this.buffered.byteLength);
    }

    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (combined.byteLength - offset >= this.chunkBytes) {
      chunks.push(combined.slice(offset, offset + this.chunkBytes));
      offset += this.chunkBytes;
    }

    this.buffered = offset < combined.byteLength ? combined.slice(offset) : new Uint8Array(0);
    return chunks;
  }

  reset(): void {
    this.buffered = new Uint8Array(0);
  }

  get bufferedBytes(): number {
    return this.buffered.byteLength;
  }
}

/** Maps call quality presets to Fish Audio MP3-supported sample rates (32000 or 44100 Hz). */
export function sampleRateForCallQuality(quality: Quality): number {
  switch (quality) {
    case "high":
      return 44100;
    case "low":
    case "standard":
    default:
      return 32000;
  }
}

/** Maps call quality presets to Fish Audio live WebSocket PCM sample rates (`call.py:_SAMPLE_RATES`). */
export function pcmSampleRateForCallQuality(quality: Quality): 16000 | 24000 | 44100 {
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

export interface AudioBufferLike {
  getChannelData(channel: number): Float32Array;
}

export interface AudioBufferFactory<TBuffer extends AudioBufferLike = AudioBufferLike> {
  createBuffer(numberOfChannels: number, length: number, sampleRate: number): TBuffer;
}

/** Decodes mono 16-bit signed little-endian PCM chunks into an `AudioBuffer`. */
export function pcmInt16ChunksToAudioBuffer<TBuffer extends AudioBufferLike>(
  ctx: AudioBufferFactory<TBuffer>,
  chunks: readonly Uint8Array[],
  sampleRate: number,
): TBuffer {
  let totalBytes = 0;
  for (const chunk of chunks) {
    totalBytes += chunk.byteLength;
  }
  const usableBytes = totalBytes - (totalBytes % 2);
  const frameCount = Math.max(1, usableBytes / 2);
  const merged = new Uint8Array(usableBytes);
  let offset = 0;
  for (const chunk of chunks) {
    const remaining = usableBytes - offset;
    if (remaining <= 0) break;
    const take = Math.min(chunk.byteLength, remaining);
    merged.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  const view = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
  const buffer = ctx.createBuffer(1, frameCount, sampleRate);
  const channel = buffer.getChannelData(0);
  const samples = usableBytes / 2;
  for (let i = 0; i < samples; i += 1) {
    channel[i] = view.getInt16(i * 2, true) / 32768;
  }
  return buffer;
}

/**
 * Builds the `own_keys` payload for a voice call turn, overriding `llm.reasoning_effort` with
 * `call_reasoning_effort` when the user configured a dedicated call thinking effort.
 */
export function buildCallTurnOwnKeys(
  ownKeys: LocalOwnKeys | undefined,
): Pick<LocalOwnKeys, "llm" | "memory_llm" | "image"> | undefined {
  if (!ownKeys) return undefined;
  const { llm, memory_llm, image } = ownKeys;
  if (!llm && !image) return undefined;

  const effectiveLlm = llm
    ? llm.call_reasoning_effort !== undefined
      ? { ...llm, reasoning_effort: llm.call_reasoning_effort }
      : { ...llm }
    : undefined;

  return {
    ...(effectiveLlm ? { llm: effectiveLlm, ...(memory_llm ? { memory_llm } : {}) } : {}),
    ...(image ? { image } : {}),
  };
}

/** Minimal event union consumed by `TurnSegmentTracker` (compatible with upstream `TurnEvent`). */
export type TrackableTurnEvent =
  | { type: "delta"; segment: number; lang: "ja" | "zh"; text: string }
  | { type: "done"; message: { segments: Segment[]; [key: string]: unknown }; [key: string]: unknown }
  | {
      type: "segment";
      index?: number;
      segment?: number;
      ja?: string;
      zh?: string;
      raw?: string;
      spoken?: string;
    }
  | { type: string; [key: string]: unknown };

/**
 * Tracks streaming turn events (`delta`, optional `segment`, and `done`) and fires `onSegmentReady`
 * exactly once per segment in ascending order as soon as its Japanese text is complete so TTS
 * synthesis starts immediately without waiting for the whole turn to finish.
 */
export class TurnSegmentTracker {
  private readonly jaBySegment = new Map<number, string>();
  private readonly dispatched = new Set<number>();
  private maxSeenSegment = -1;

  constructor(private readonly onSegmentReady: (segment: number, spokenJa: string) => void) {}

  feed(event: TrackableTurnEvent): void {
    if (event.type === "segment") {
      const segEvent = event as Extract<TrackableTurnEvent, { type: "segment" }>;
      const idx =
        typeof segEvent.segment === "number"
          ? segEvent.segment
          : typeof segEvent.index === "number"
            ? segEvent.index
            : this.maxSeenSegment + 1;
      const text =
        (typeof segEvent.spoken === "string" && segEvent.spoken) ||
        (typeof segEvent.raw === "string" && segEvent.raw) ||
        (typeof segEvent.ja === "string" && segEvent.ja) ||
        "";
      this.jaBySegment.set(idx, text);
      if (idx > this.maxSeenSegment) this.maxSeenSegment = idx;
      this.flushUpTo(idx);
      return;
    }

    if (event.type === "delta" && "segment" in event && "lang" in event && "text" in event) {
      const delta = event as Extract<TrackableTurnEvent, { type: "delta" }>;
      if (delta.segment > this.maxSeenSegment) {
        if (this.maxSeenSegment >= 0) {
          this.flushUpTo(delta.segment - 1);
        }
        this.maxSeenSegment = delta.segment;
      }
      if (delta.lang === "ja") {
        this.jaBySegment.set(
          delta.segment,
          (this.jaBySegment.get(delta.segment) ?? "") + delta.text,
        );
      } else if (delta.lang === "zh") {
        // `<zh>` begins only after the segment's `<ja>` tag has closed.
        this.flushUpTo(delta.segment);
      }
      return;
    }

    if (event.type === "done" && "message" in event) {
      const done = event as Extract<TrackableTurnEvent, { type: "done" }>;
      const segments = done.message.segments;
      for (let i = 0; i < segments.length; i += 1) {
        if (!this.jaBySegment.has(i) || !this.jaBySegment.get(i)) {
          this.jaBySegment.set(i, segments[i]?.ja ?? "");
        }
      }
      const last = Math.max(this.maxSeenSegment, segments.length - 1);
      if (last >= 0) {
        this.flushUpTo(last);
      }
    }
  }

  private flushUpTo(inclusiveSegment: number): void {
    for (let i = 0; i <= inclusiveSegment; i += 1) {
      if (this.dispatched.has(i)) continue;
      this.dispatched.add(i);
      this.onSegmentReady(i, this.jaBySegment.get(i) ?? "");
    }
  }
}

export interface PlaybackHandle {
  stop(): void;
  readonly ended: Promise<void>;
}

export interface OrderedBrowserTtsQueueOptions<TBuffer = unknown> {
  textOnly: boolean;
  synthesizeAndDecode: (text: string, signal: AbortSignal) => Promise<TBuffer>;
  playBuffer: (buffer: TBuffer) => PlaybackHandle;
  onBotStartedSpeaking: () => void;
  onBotStoppedSpeaking: () => void;
  onSegmentPlaying: (reply: number, segment: number) => void;
  onSegmentError?: (err: Error, reply: number, segment: number) => void;
}

type QueueEntry<TBuffer> =
  | { status: "fetching"; abort: AbortController }
  | { status: "ready"; buffer: TBuffer }
  | { status: "skipped" };

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
}

/**
 * Concurrent-prefetch, strictly ordered playback queue for browser voice calls.
 *
 * - Prefetches TTS + decodes audio buffers concurrently as segments arrive.
 * - Plays decoded buffers strictly in segment order (0, 1, 2, ...).
 * - Empty segments, `textOnly` mode, or failed TTS segments skip silently and still emit
 *   `onSegmentPlaying` in order so subtitles and playback never deadlock.
 * - `interrupt()` immediately aborts in-flight requests, stops active playback, and discards
 *   stale responses via generation bumping.
 */
export class OrderedBrowserTtsQueue<TBuffer = unknown> {
  private readonly synthesizeAndDecode: (text: string, signal: AbortSignal) => Promise<TBuffer>;
  private readonly playBuffer: (buffer: TBuffer) => PlaybackHandle;
  private readonly onBotStartedSpeaking: () => void;
  private readonly onBotStoppedSpeaking: () => void;
  private readonly onSegmentPlaying: (reply: number, segment: number) => void;
  private readonly onSegmentError?: (err: Error, reply: number, segment: number) => void;

  private textOnly: boolean;
  private disposed = false;
  private generation = 0;
  private activeReply: number | null = null;
  private nextToPlay = 0;
  private readonly entries = new Map<number, QueueEntry<TBuffer>>();
  private currentPlayback: PlaybackHandle | null = null;
  private isPlayingCurrent = false;
  private botSpeaking = false;
  private readonly idleResolvers = new Set<() => void>();

  constructor(opts: OrderedBrowserTtsQueueOptions<TBuffer>) {
    this.textOnly = opts.textOnly;
    this.synthesizeAndDecode = opts.synthesizeAndDecode;
    this.playBuffer = opts.playBuffer;
    this.onBotStartedSpeaking = opts.onBotStartedSpeaking;
    this.onBotStoppedSpeaking = opts.onBotStoppedSpeaking;
    this.onSegmentPlaying = opts.onSegmentPlaying;
    this.onSegmentError = opts.onSegmentError;
  }

  enqueueSegment(reply: number, segment: number, text: string): void {
    if (this.disposed) return;

    if (this.activeReply !== reply) {
      this.resetPlaybackState(false);
      this.activeReply = reply;
      this.nextToPlay = 0;
    }

    if (segment < this.nextToPlay || this.entries.has(segment)) {
      return;
    }

    const trimmed = text.trim();
    if (this.textOnly || !trimmed) {
      this.entries.set(segment, { status: "skipped" });
      this.drain(reply, this.generation);
      return;
    }

    const abort = new AbortController();
    const myGen = this.generation;
    this.entries.set(segment, { status: "fetching", abort });

    void (async () => {
      try {
        const buffer = await this.synthesizeAndDecode(trimmed, abort.signal);
        if (this.disposed || myGen !== this.generation || this.activeReply !== reply) {
          return;
        }
        if (this.textOnly) {
          this.entries.set(segment, { status: "skipped" });
        } else {
          this.entries.set(segment, { status: "ready", buffer });
        }
        this.drain(reply, myGen);
      } catch (err) {
        if (this.disposed || myGen !== this.generation || isAbortError(err, abort.signal)) {
          return;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        this.onSegmentError?.(error, reply, segment);
        if (this.activeReply === reply) {
          this.entries.set(segment, { status: "skipped" });
          this.drain(reply, myGen);
        }
      }
    })();
  }

  setTextOnly(nextTextOnly: boolean): void {
    this.textOnly = nextTextOnly;
    if (!nextTextOnly || this.disposed) return;

    const playback = this.currentPlayback;
    this.currentPlayback = null;
    this.isPlayingCurrent = false;
    if (playback) {
      try {
        playback.stop();
      } catch {
        // Ignore stop failures.
      }
    }
    if (this.botSpeaking) {
      this.botSpeaking = false;
      this.onBotStoppedSpeaking();
    }

    for (const [seg, entry] of this.entries.entries()) {
      if (entry.status === "fetching") {
        try {
          entry.abort.abort();
        } catch {
          // Ignore abort errors.
        }
      }
      this.entries.set(seg, { status: "skipped" });
    }

    if (this.activeReply !== null) {
      this.drain(this.activeReply, this.generation);
    }
    this.notifyIdleIfQuiescent();
  }

  interrupt(): void {
    this.resetPlaybackState(!this.disposed);
  }

  isIdle(): boolean {
    return !this.isPlayingCurrent && this.entries.size === 0;
  }

  waitForIdle(timeoutMs = ENDED_DRAIN_TIMEOUT_MS): Promise<void> {
    if (this.disposed || this.isIdle()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        if (timer !== null) clearTimeout(timer);
        this.idleResolvers.delete(done);
        resolve();
      };
      const timer = timeoutMs > 0 ? setTimeout(done, timeoutMs) : null;
      this.idleResolvers.add(done);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resetPlaybackState(false);
    this.notifyIdleIfQuiescent();
  }

  private resetPlaybackState(emitStopped: boolean): void {
    this.generation += 1;
    for (const entry of this.entries.values()) {
      if (entry.status === "fetching") {
        try {
          entry.abort.abort();
        } catch {
          // Ignore abort errors.
        }
      }
    }
    this.entries.clear();

    const playback = this.currentPlayback;
    this.currentPlayback = null;
    this.isPlayingCurrent = false;
    if (playback) {
      try {
        playback.stop();
      } catch {
        // Ignore stop errors.
      }
    }

    this.activeReply = null;
    this.nextToPlay = 0;

    if (this.botSpeaking) {
      this.botSpeaking = false;
      if (emitStopped) {
        this.onBotStoppedSpeaking();
      }
    }
    this.notifyIdleIfQuiescent();
  }

  private drain(reply: number, gen: number): void {
    if (
      this.disposed ||
      gen !== this.generation ||
      this.activeReply !== reply ||
      this.isPlayingCurrent
    ) {
      return;
    }

    while (true) {
      const entry = this.entries.get(this.nextToPlay);
      if (!entry || entry.status === "fetching") {
        break;
      }

      const segIndex = this.nextToPlay;
      this.entries.delete(segIndex);
      this.nextToPlay += 1;

      if (entry.status === "skipped" || this.textOnly) {
        this.onSegmentPlaying(reply, segIndex);
        continue;
      }

      this.isPlayingCurrent = true;
      if (!this.botSpeaking) {
        this.botSpeaking = true;
        this.onBotStartedSpeaking();
      }
      this.onSegmentPlaying(reply, segIndex);

      let handle: PlaybackHandle;
      try {
        handle = this.playBuffer(entry.buffer);
      } catch {
        this.isPlayingCurrent = false;
        continue;
      }

      this.currentPlayback = handle;
      void handle.ended.finally(() => {
        if (this.disposed || gen !== this.generation || this.currentPlayback !== handle) {
          return;
        }
        this.currentPlayback = null;
        this.isPlayingCurrent = false;
        this.drain(reply, gen);
        if (!this.isPlayingCurrent && this.botSpeaking) {
          this.botSpeaking = false;
          this.onBotStoppedSpeaking();
        }
        this.notifyIdleIfQuiescent();
      });
      return;
    }

    if (!this.isPlayingCurrent && this.botSpeaking && this.entries.size === 0) {
      this.botSpeaking = false;
      this.onBotStoppedSpeaking();
    }
    this.notifyIdleIfQuiescent();
  }

  private notifyIdleIfQuiescent(): void {
    if (!this.disposed && !this.isIdle()) return;
    if (this.idleResolvers.size === 0) return;
    const resolvers = Array.from(this.idleResolvers);
    this.idleResolvers.clear();
    for (const resolve of resolvers) {
      resolve();
    }
  }
}
