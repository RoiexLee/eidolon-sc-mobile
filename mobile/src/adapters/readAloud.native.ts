// React Native read-aloud implementation (`@/lib/readAloud`).
//
// Keeps all domain types and key helpers expected by `../frontend/src/lib/api.ts`, adds the
// 28-bar waveform analyzer (`peaksOf`), and provides a full `react-native-audio-api`-backed
// native read-aloud controller with:
// - Dual-mode audio synthesis via `@/lib/api`'s `readAloud(said, userId)` (Local -> Fish Audio, Remote -> server)
// - In-memory LRU cache of up to `KEPT` (30) decoded `AudioBuffer`s
// - Pause/resume + live playback position tracking (`getPosition(key)`)
// - Global audio focus arbitration (`audioCoordinator`): calls automatically preempt and release AudioContext
// - iOS `category: "playback"` audio session so playback respects user media expectations

import type {
  AudioBuffer,
  AudioBufferSourceNode,
  AudioContext,
} from "react-native-audio-api";

import { ApiError, readAloud } from "@/lib/api";
import { toFailure, type Failure } from "@/lib/failure";
import {
  acquireAudio,
  registerAudioContextReleaseHook,
  type AudioGrant,
} from "@mobile/adapters/audioCoordinator";

export const KEPT = 30;
export const BARS = 28;

export type Said = { conversationId: string; kind: "reply" | "reach_out"; id: number };

export type ReadAloudState =
  | { status: "voicing" }
  | { status: "ready"; peaks: number[]; duration: number; playing: boolean }
  | { status: "failed"; failure: Failure; retryAt: string | null };

export interface Player {
  unlock(): void;
  play(url: string, from: number): Promise<void>;
  pause(): void;
  position(): number;
  onEnded(listener: () => void): void;
}

export type ReadAloudPorts = {
  voice: (said: Said) => Promise<ArrayBuffer>;
  decode: (audio: ArrayBuffer) => Promise<{ peaks: number[]; duration: number }>;
  player: Player;
  keep: (audio: ArrayBuffer) => string;
  release: (url: string) => void;
};

export function readAloudKey(said: Said): string {
  return `${said.conversationId}/${said.kind}/${said.id}`;
}

export function saidOf(conversationId: string, entryKey: string): Said | null {
  const match = /^([mr])(\d+)$/.exec(entryKey);
  if (!match) return null;
  return { conversationId, kind: match[1] === "m" ? "reply" : "reach_out", id: Number(match[2]) };
}

/**
 * Computes `bars` (default 28) normalized RMS waveform peaks from decoded PCM samples:
 * loudest bar is 1.0, silent floor is 0.1. Matches `frontend/src/lib/readAloud.ts` 1:1.
 */
export function peaksOf(samples: Float32Array, bars = BARS): number[] {
  const size = Math.max(1, Math.floor(samples.length / bars));
  const levels = Array.from({ length: bars }, (_, bar) => {
    let sum = 0;
    const start = bar * size;
    const end = Math.min(samples.length, start + size);
    for (let i = start; i < end; i++) sum += samples[i] * samples[i];
    return end > start ? Math.sqrt(sum / (end - start)) : 0;
  });
  const loudest = Math.max(...levels);
  return levels.map((level) => (loudest > 0 ? Math.max(0.1, level / loudest) : 0.1));
}

export interface NativeReadAloudController {
  subscribe(listener: () => void): () => void;
  getState(key: string): ReadAloudState | undefined;
  state(key: string): ReadAloudState | undefined;
  getPosition(key: string): number;
  position(key: string): number;
  playOrToggle(said: Said): Promise<void>;
  read(said: Said): void;
  toggle(key: string): void;
  stop(): void;
  forget(conversationId: string): void;
  dispose(): void;
}

export interface NativeReadAloudTestDeps {
  voice?: (said: Said) => Promise<ArrayBuffer>;
  createAudioContext?: () => AudioContext;
  configureAudioSession?: () => void | Promise<void>;
  deactivateAudioSession?: () => void | Promise<void>;
}

type KeptEntry = {
  state: ReadAloudState;
  said: Said;
  buffer: AudioBuffer | null;
  position: number;
};

let cachedAudioApi: typeof import("react-native-audio-api") | null | undefined;

function getAudioApi(): typeof import("react-native-audio-api") | null {
  if (cachedAudioApi !== undefined) return cachedAudioApi;
  try {
    // Lazy-require avoids loading native AudioAPIModule when Node/Vitest imports pure helpers.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedAudioApi = require("react-native-audio-api") as typeof import("react-native-audio-api");
  } catch {
    cachedAudioApi = null;
  }
  return cachedAudioApi;
}

function defaultCreateAudioContext(): AudioContext {
  const mod = getAudioApi();
  if (!mod) {
    throw new Error("react-native-audio-api is unavailable");
  }
  return new mod.AudioContext();
}

async function defaultConfigurePlaybackSession(): Promise<void> {
  try {
    const mod = getAudioApi();
    if (!mod) return;
    mod.AudioManager.setSystemOptions({
      ios: {
        category: "playback",
        mode: "default",
        notifyOthersOnDeactivation: true,
      },
    });
    await mod.AudioManager.setAudioSessionActivity(true).catch(() => {});
  } catch {
    // Ignore session configuration failures on unsupported environments.
  }
}

async function defaultDeactivatePlaybackSession(): Promise<void> {
  try {
    const mod = getAudioApi();
    if (!mod) return;
    await mod.AudioManager?.setAudioSessionActivity?.(false).catch(() => {});
  } catch {
    // Ignore session deactivation failures on unsupported environments.
  }
}

/**
 * Creates a React Native read-aloud controller backed by `react-native-audio-api`:
 * fetches MP3 audio via `readAloud(said, userId)`, decodes into an in-memory LRU cache (30 items),
 * computes 28-bar peaks, tracks playback position, and yields gracefully whenever a call starts.
 */
export function createNativeReadAloudController(
  userId: string,
  deps?: NativeReadAloudTestDeps,
): NativeReadAloudController {
  const voiceFn = deps?.voice ?? ((said: Said) => readAloud(said, userId));
  const createAudioContext = deps?.createAudioContext ?? defaultCreateAudioContext;
  const configureAudioSession = deps?.configureAudioSession ?? defaultConfigurePlaybackSession;
  const deactivateAudioSession = deps?.deactivateAudioSession ?? defaultDeactivatePlaybackSession;

  const releaseGrantAndSession = (grant: AudioGrant | null) => {
    if (!grant) return;
    if (grant.isCurrent()) {
      void Promise.resolve(deactivateAudioSession()).catch(() => {});
    }
    grant.release();
  };

  const kept = new Map<string, KeptEntry>();
  const listeners = new Set<() => void>();

  let context: AudioContext | null = null;
  let activeSource: AudioBufferSourceNode | null = null;
  let activeKey: string | null = null;
  let activeGrant: AudioGrant | null = null;
  let wanted: string | null = null;
  let playStartContextTime = 0;
  let playStartOffset = 0;
  let disposed = false;

  const notify = () => {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Isolate individual UI listener errors.
      }
    }
  };

  const ensureContext = (): AudioContext => {
    if (!context || context.state === "closed") {
      context = createAudioContext();
    }
    return context;
  };

  const setEntryState = (key: string, nextState: ReadAloudState) => {
    const entry = kept.get(key);
    if (!entry) return;
    entry.state = nextState;
    notify();
  };

  const touch = (key: string) => {
    const entry = kept.get(key);
    if (!entry) return;
    kept.delete(key);
    kept.set(key, entry);
  };

  const putEntry = (key: string, entry: KeptEntry) => {
    kept.set(key, entry);
    for (const [oldKey, oldEntry] of Array.from(kept.entries())) {
      if (kept.size <= KEPT) break;
      if (
        oldKey === key ||
        oldKey === wanted ||
        oldKey === activeKey ||
        oldEntry.state.status === "voicing"
      ) {
        continue;
      }
      oldEntry.buffer = null;
      kept.delete(oldKey);
    }
    notify();
  };

  const getPosition = (key: string): number => {
    const entry = kept.get(key);
    if (!entry) return 0;
    if (
      activeKey === key &&
      entry.state.status === "ready" &&
      entry.state.playing &&
      context &&
      context.state !== "closed"
    ) {
      const elapsed = Math.max(0, context.currentTime - playStartContextTime);
      return Math.min(entry.state.duration, playStartOffset + elapsed);
    }
    return entry.position;
  };

  const stopPlayback = (clearWanted = true) => {
    if (clearWanted) {
      wanted = null;
    }

    const key = activeKey;
    const src = activeSource;
    const grant = activeGrant;

    if (key) {
      const entry = kept.get(key);
      if (entry) {
        entry.position = getPosition(key);
      }
    }

    activeKey = null;
    activeSource = null;
    activeGrant = null;

    if (src) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Ignore stop errors if source already ended.
      }
      try {
        src.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }

    releaseGrantAndSession(grant);

    if (key) {
      const entry = kept.get(key);
      if (entry?.state.status === "ready" && entry.state.playing) {
        setEntryState(key, { ...entry.state, playing: false });
      }
    }
  };

  const closeContextForPreempt = async (): Promise<void> => {
    stopPlayback(true);
    const ctx = context;
    context = null;
    if (ctx && ctx.state !== "closed") {
      await ctx.close().catch(() => {});
    }
  };

  const unregisterReleaseHook = registerAudioContextReleaseHook(closeContextForPreempt);

  const startPlayback = async (key: string): Promise<void> => {
    if (disposed) return;
    const entry = kept.get(key);
    if (!entry?.buffer || entry.state.status !== "ready") return;

    if (activeKey !== null) {
      stopPlayback(false);
    }
    wanted = key;
    touch(key);

    const grant = await acquireAudio("readAloud", () => stopPlayback(true));
    if (!grant) {
      // Blocked by a higher-priority active voice call.
      if (wanted === key) wanted = null;
      if (entry.state.status === "ready" && entry.state.playing) {
        setEntryState(key, { ...entry.state, playing: false });
      }
      return;
    }

    if (disposed || wanted !== key || !kept.has(key)) {
      releaseGrantAndSession(grant);
      return;
    }

    try {
      await configureAudioSession();
      const ctx = ensureContext();
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      if (disposed || wanted !== key || !entry.buffer) {
        releaseGrantAndSession(grant);
        return;
      }

      const source = ctx.createBufferSource();
      source.buffer = entry.buffer;
      source.connect(ctx.destination);

      const duration = entry.buffer.duration;
      const offset =
        entry.position > 0 && entry.position < Math.max(0, duration - 0.02)
          ? entry.position
          : 0;
      entry.position = offset;

      activeSource = source;
      activeKey = key;
      activeGrant = grant;
      playStartContextTime = ctx.currentTime;
      playStartOffset = offset;

      source.onended = () => {
        if (activeSource !== source) return;
        activeSource = null;
        activeKey = null;
        const finishedGrant = activeGrant;
        activeGrant = null;
        if (wanted === key) wanted = null;
        releaseGrantAndSession(finishedGrant);

        const current = kept.get(key);
        if (current?.state.status === "ready") {
          current.position = 0;
          setEntryState(key, { ...current.state, playing: false });
        }
      };

      setEntryState(key, { ...entry.state, playing: true });
      source.start(0, offset);
    } catch {
      if (activeGrant === grant) activeGrant = null;
      releaseGrantAndSession(grant);
      if (activeKey === key) {
        activeKey = null;
        activeSource = null;
      }
      if (wanted === key) wanted = null;
      const current = kept.get(key);
      if (current?.state.status === "ready") {
        setEntryState(key, { ...current.state, playing: false });
      }
    }
  };

  const voiceAndDecode = async (key: string, said: Said): Promise<void> => {
    let audio: ArrayBuffer;
    try {
      audio = await voiceFn(said);
    } catch (err) {
      const retryAt = err instanceof ApiError ? err.retryAt : null;
      if (kept.has(key)) {
        setEntryState(key, { status: "failed", failure: toFailure(err), retryAt });
      }
      if (wanted === key) wanted = null;
      return;
    }

    // Abandon decoding if disposed or preempted/cancelled while synthesizing (wanted !== key)
    // so we never create a fresh AudioContext during an active voice call.
    if (disposed || wanted !== key || !kept.has(key)) {
      const stale = kept.get(key);
      if (!disposed && stale?.state.status === "voicing") {
        kept.delete(key);
        notify();
      }
      return;
    }

    let buffer: AudioBuffer;
    try {
      const ctx = ensureContext();
      buffer = await ctx.decodeAudioData(audio.slice(0));
    } catch (err) {
      if (kept.has(key)) {
        setEntryState(key, { status: "failed", failure: toFailure(err), retryAt: null });
      }
      if (wanted === key) wanted = null;
      return;
    }

    const entry = kept.get(key);
    if (disposed || !entry) return;

    const peaks =
      buffer.numberOfChannels > 0 && buffer.length > 0
        ? peaksOf(buffer.getChannelData(0), BARS)
        : Array.from({ length: BARS }, () => 0.1);

    entry.buffer = buffer;
    setEntryState(key, {
      status: "ready",
      peaks,
      duration: buffer.duration,
      playing: false,
    });

    if (wanted === key) {
      void startPlayback(key);
    }
  };

  const playOrToggle = async (said: Said): Promise<void> => {
    if (disposed) return;
    const key = readAloudKey(said);
    const existing = kept.get(key);
    if (existing?.state.status === "ready" && existing.buffer) {
      if (existing.state.playing) {
        stopPlayback(true);
        return;
      }
      await startPlayback(key);
      return;
    }
    stopPlayback(true);
    wanted = key;
    if (existing?.state.status === "voicing") {
      return;
    }
    putEntry(key, {
      state: { status: "voicing" },
      said,
      buffer: null,
      position: 0,
    });
    await voiceAndDecode(key, said);
  };

  const read = (said: Said): void => {
    if (disposed) return;
    const key = readAloudKey(said);
    const existing = kept.get(key);
    if (existing?.state.status === "ready" && existing.buffer) {
      existing.position = 0;
      void startPlayback(key);
      return;
    }
    stopPlayback(true);
    wanted = key;
    if (existing?.state.status === "voicing") {
      return;
    }
    putEntry(key, {
      state: { status: "voicing" },
      said,
      buffer: null,
      position: 0,
    });
    void voiceAndDecode(key, said);
  };

  const toggle = (key: string): void => {
    if (disposed) return;
    const entry = kept.get(key);
    if (entry?.state.status !== "ready") return;
    if (entry.state.playing) {
      stopPlayback(true);
      return;
    }
    void startPlayback(key);
  };

  const forget = (conversationId: string): void => {
    let changed = false;
    for (const [key, entry] of Array.from(kept.entries())) {
      if (entry.said.conversationId !== conversationId) continue;
      if (activeKey === key || wanted === key) {
        stopPlayback(true);
      }
      entry.buffer = null;
      kept.delete(key);
      changed = true;
    }
    if (changed) notify();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregisterReleaseHook();
    stopPlayback(true);
    const ctx = context;
    context = null;
    if (ctx && ctx.state !== "closed") {
      void ctx.close().catch(() => {});
    }
    for (const entry of kept.values()) {
      entry.buffer = null;
    }
    kept.clear();
    listeners.clear();
  };

  const getState = (key: string): ReadAloudState | undefined => kept.get(key)?.state;

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState,
    state: getState,
    getPosition,
    position: getPosition,
    playOrToggle,
    read,
    toggle,
    stop: () => stopPlayback(true),
    forget,
    dispose,
  };
}
