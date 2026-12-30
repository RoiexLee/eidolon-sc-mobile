// WebView & browser read-aloud implementation matching `frontend/src/lib/readAloud.ts` 1:1.
//
// - In React Native WebView: proxies `ReadAloud` actions over `protocol.ts` (`readAloud.*`)
//   to native `readAloud.native.ts` (`react-native-audio-api` + global audio coordinator).
// - In desktop browser preview: runs the full upstream `<audio>` + Web Audio waveform decoder
//   directly against Vite's local API middleware.

import { copy } from "@/i18n";
import { ApiError } from "@/lib/api";
import { toFailure, type Failure } from "@/lib/failure";

import {
  getCurrentUserId,
  isNativeWebView,
  onNativeMessageType,
  postToNative,
} from "./transportClient";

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

type Kept = { state: ReadAloudState; said: Said; url: string | null; position: number };

type NativeEntry = {
  state: ReadAloudState;
  basePosition: number;
  updatedAt: number;
};

export function readAloudKey(said: Said): string {
  return `${said.conversationId}/${said.kind}/${said.id}`;
}

export function saidOf(conversationId: string, entryKey: string): Said | null {
  const match = /^([mr])(\d+)$/.exec(entryKey);
  if (!match) return null;
  return { conversationId, kind: match[1] === "m" ? "reply" : "reach_out", id: Number(match[2]) };
}

export class ReadAloud {
  private readonly kept = new Map<string, Kept>();
  private readonly nativeEntries = new Map<string, NativeEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly nativeMode: boolean;
  private wanted: string | null = null;

  constructor(private readonly ports: ReadAloudPorts) {
    this.nativeMode = isNativeWebView();

    if (this.nativeMode) {
      onNativeMessageType("readAloud.state", (msg) => {
        if (msg.state === null) {
          this.nativeEntries.delete(msg.key);
        } else {
          this.nativeEntries.set(msg.key, {
            state: msg.state,
            basePosition: Number.isFinite(msg.position) ? msg.position : 0,
            updatedAt: performance.now(),
          });
        }
        this.changed();
      });
      return;
    }

    ports.player.onEnded(() => {
      const key = this.wanted;
      const kept = key ? this.kept.get(key) : undefined;
      if (!key || kept?.state.status !== "ready") return;
      kept.position = 0;
      this.wanted = null;
      this.set(key, { ...kept.state, playing: false });
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  state(key: string): ReadAloudState | undefined {
    if (this.nativeMode) {
      return this.nativeEntries.get(key)?.state;
    }
    return this.kept.get(key)?.state;
  }

  position(key: string): number {
    if (this.nativeMode) {
      const entry = this.nativeEntries.get(key);
      if (!entry) return 0;
      if (entry.state.status === "ready" && entry.state.playing) {
        const elapsed = Math.max(0, (performance.now() - entry.updatedAt) / 1000);
        return Math.min(entry.state.duration, entry.basePosition + elapsed);
      }
      return entry.basePosition;
    }
    const kept = this.kept.get(key);
    if (!kept) return 0;
    return this.wanted === key && kept.state.status === "ready" && kept.state.playing
      ? this.ports.player.position()
      : kept.position;
  }

  read(said: Said): void {
    if (this.nativeMode) {
      const key = readAloudKey(said);
      const existing = this.nativeEntries.get(key);
      if (!existing || existing.state.status !== "ready") {
        this.nativeEntries.set(key, {
          state: { status: "voicing" },
          basePosition: 0,
          updatedAt: performance.now(),
        });
        this.changed();
      }
      postToNative({ type: "readAloud.read", said, userId: getCurrentUserId() });
      return;
    }

    this.ports.player.unlock();
    const key = readAloudKey(said);
    const kept = this.kept.get(key);
    if (kept?.state.status === "ready") {
      kept.position = 0;
      this.start(key);
      return;
    }
    this.stop();
    this.wanted = key;
    if (kept?.state.status === "voicing") return;
    this.put(key, { state: { status: "voicing" }, said, url: null, position: 0 });
    void this.voice(key, said);
  }

  toggle(key: string): void {
    if (this.nativeMode) {
      postToNative({ type: "readAloud.toggle", key });
      return;
    }
    const kept = this.kept.get(key);
    if (kept?.state.status !== "ready") return;
    if (kept.state.playing) {
      this.stop();
      return;
    }
    this.ports.player.unlock();
    this.start(key);
  }

  stop(): void {
    if (this.nativeMode) {
      postToNative({ type: "readAloud.stop" });
      return;
    }
    const key = this.wanted;
    this.wanted = null;
    const kept = key ? this.kept.get(key) : undefined;
    if (!key || kept?.state.status !== "ready" || !kept.state.playing) return;
    kept.position = this.ports.player.position();
    this.ports.player.pause();
    this.set(key, { ...kept.state, playing: false });
  }

  forget(conversationId: string): void {
    if (this.nativeMode) {
      const prefix = `${conversationId}/`;
      let removed = false;
      for (const key of Array.from(this.nativeEntries.keys())) {
        if (key.startsWith(prefix)) {
          this.nativeEntries.delete(key);
          removed = true;
        }
      }
      if (removed) this.changed();
      postToNative({ type: "readAloud.forget", conversationId });
      return;
    }

    for (const [key, kept] of [...this.kept]) {
      if (kept.said.conversationId !== conversationId) continue;
      if (this.wanted === key) this.stop();
      this.drop(key);
    }
    this.changed();
  }

  private async voice(key: string, said: Said): Promise<void> {
    let audio: ArrayBuffer;
    try {
      audio = await this.ports.voice(said);
    } catch (e) {
      const retryAt = e instanceof ApiError ? e.retryAt : null;
      if (this.kept.has(key)) this.set(key, { status: "failed", failure: toFailure(e), retryAt });
      if (this.wanted === key) this.wanted = null;
      return;
    }
    const shape = await this.ports.decode(audio).catch(() => ({ peaks: flat(), duration: 0 }));
    const kept = this.kept.get(key);
    if (!kept) return;
    kept.url = this.ports.keep(audio);
    this.set(key, { status: "ready", ...shape, playing: false });
    if (this.wanted === key) this.start(key);
  }

  private start(key: string): void {
    const kept = this.kept.get(key);
    if (!kept?.url || kept.state.status !== "ready") return;
    if (this.wanted !== key) this.stop();
    this.wanted = key;
    this.touch(key);
    this.set(key, { ...kept.state, playing: true });
    this.ports.player.play(kept.url, kept.position).catch(() => {
      const now = this.kept.get(key);
      if (this.wanted === key) this.wanted = null;
      if (now?.state.status === "ready") this.set(key, { ...now.state, playing: false });
    });
  }

  private put(key: string, kept: Kept): void {
    this.kept.set(key, kept);
    for (const [old, item] of this.kept) {
      if (this.kept.size <= KEPT) break;
      if (old === key || old === this.wanted || item.state.status === "voicing") continue;
      this.drop(old);
    }
    this.changed();
  }

  private touch(key: string): void {
    const kept = this.kept.get(key);
    if (!kept) return;
    this.kept.delete(key);
    this.kept.set(key, kept);
  }

  private drop(key: string): void {
    const kept = this.kept.get(key);
    if (kept?.url) this.ports.release(kept.url);
    this.kept.delete(key);
  }

  private set(key: string, state: ReadAloudState): void {
    const kept = this.kept.get(key);
    if (!kept) return;
    kept.state = state;
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

export function readAloudsUsedUpText(retryAt: string, timeZone: string): string {
  const at = new Date(Math.ceil(Date.parse(retryAt) / 60_000) * 60_000);
  const time = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(at);
  return copy.conversation.readAloud.usedUp(time);
}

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

function flat(): number[] {
  return Array.from({ length: BARS }, () => 0.5);
}

export async function decodeVoiced(audio: ArrayBuffer): Promise<{ peaks: number[]; duration: number }> {
  const context = new OfflineAudioContext(1, 1, 44100);
  const buffer = await context.decodeAudioData(audio.slice(0));
  return { peaks: peaksOf(buffer.getChannelData(0)), duration: buffer.duration };
}

function silence(): Blob {
  const header = new DataView(new ArrayBuffer(44));
  const text = (at: number, s: string) =>
    [...s].forEach((c, i) => header.setUint8(at + i, c.charCodeAt(0)));
  const samples = 8;
  text(0, "RIFF");
  header.setUint32(4, 36 + samples, true);
  text(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, 8000, true);
  header.setUint32(28, 8000, true);
  header.setUint16(32, 1, true);
  header.setUint16(34, 8, true);
  text(36, "data");
  header.setUint32(40, samples, true);
  return new Blob([header.buffer, new Uint8Array(samples).fill(128)], { type: "audio/wav" });
}

export function elementPlayer(): Player {
  let element: HTMLAudioElement | null = null;
  let isUnlocked = false;
  let current: string | null = null;
  let seek: (() => void) | null = null;
  const ended: (() => void)[] = [];
  const audio = () => {
    if (!element) {
      element = new Audio();
      element.addEventListener("ended", () => ended.forEach((listener) => listener()));
    }
    return element;
  };
  return {
    unlock() {
      if (isUnlocked) return;
      isUnlocked = true;
      const player = audio();
      player.src = URL.createObjectURL(silence());
      current = null;
      void player.play().catch(() => {});
    },
    async play(url, from) {
      const player = audio();
      if (current !== url) {
        if (seek) player.removeEventListener("loadedmetadata", seek);
        seek = null;
        player.src = url;
        current = url;
        if (from > 0) {
          const at = (seek = () => {
            player.currentTime = from;
            if (seek === at) seek = null;
          });
          player.addEventListener("loadedmetadata", at, { once: true });
        }
      } else {
        player.currentTime = from;
      }
      await player.play();
    },
    pause() {
      element?.pause();
    },
    position() {
      return element?.currentTime ?? 0;
    },
    onEnded(listener) {
      ended.push(listener);
    },
  };
}
