// React Native read-aloud seam (`@/lib/readAloud`).
//
// Keeps the exact domain types and key helpers expected by `../frontend/src/lib/api.ts` without
// pulling browser-only `<audio>` / `OfflineAudioContext` / DOM `Blob([ArrayBuffer])` code into
// the React Native bundle or `tsc --noEmit` graph. Full `react-native-audio-api` playback plugs
// into this module in Stage 2.

import type { Failure } from "@/lib/failure";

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
