// Minimal DOM/WebRTC/WebAudio global type shims for shared upstream `../frontend/src/lib/*`
// modules compiled under React Native (`lib: ["ES2022"]`, without `dom` lib).
//
// Declared as mergeable interfaces wherever possible so React Native / Expo / WebRTC
// ambient declarations never collide under `tsc --noEmit` with `strict: true`.

export {};

declare global {
  type HeadersInit = Headers | [string, string][] | Record<string, string>;
  type BodyInit = BodyInit_;

  interface RequestInit {
    cache?: "default" | "no-store" | "reload" | "no-cache" | "force-cache" | "only-if-cached";
    credentials?: "omit" | "same-origin" | "include";
    keepalive?: boolean;
  }

  interface URLConstructor {
    createObjectURL(obj: Blob): string;
    revokeObjectURL(url: string): void;
  }

  interface MediaStreamTrack {
    readonly id: string;
    readonly kind: string;
    readonly label: string;
    enabled: boolean;
    readonly muted?: boolean;
    readonly readyState: "live" | "ended";
    stop(): void;
    clone(): MediaStreamTrack;
    addEventListener?(type: string, listener: (...args: unknown[]) => void): void;
    removeEventListener?(type: string, listener: (...args: unknown[]) => void): void;
  }

  interface MediaStream {
    readonly id: string;
    getTracks(): MediaStreamTrack[];
    getAudioTracks(): MediaStreamTrack[];
    getVideoTracks(): MediaStreamTrack[];
    addTrack?(track: MediaStreamTrack): void;
    removeTrack?(track: MediaStreamTrack): void;
  }

  interface MediaDeviceInfo {
    readonly deviceId: string;
    readonly groupId: string;
    readonly kind: string;
    readonly label: string;
    toJSON?(): unknown;
  }

  interface RTCIceServer {
    urls: string | string[];
    username?: string;
    credential?: string;
  }

  interface RTCRtpSender {
    readonly track: MediaStreamTrack | null;
    replaceTrack(withTrack: MediaStreamTrack | null): Promise<void>;
  }

  interface RTCRtpTransceiver {
    readonly mid?: string | null;
    readonly sender: RTCRtpSender;
  }

  interface Storage {
    readonly length: number;
    clear(): void;
    getItem(key: string): string | null;
    key(index: number): string | null;
    removeItem(key: string): void;
    setItem(key: string, value: string): void;
  }

  var localStorage: Storage;

  interface Event {
    readonly type: string;
  }

  var Event: {
    prototype: Event;
    new (type: string, eventInitDict?: { bubbles?: boolean; cancelable?: boolean; composed?: boolean }): Event;
  };

  interface StorageEvent extends Event {
    readonly key: string | null;
    readonly newValue: string | null;
    readonly oldValue: string | null;
    readonly storageArea: Storage | null;
    readonly url: string;
  }

  interface DOMException extends Error {
    readonly name: string;
    readonly message: string;
  }

  interface Window {
    addEventListener(type: string, listener: (event: Event) => void): void;
    removeEventListener(type: string, listener: (event: Event) => void): void;
    dispatchEvent(event: Event): boolean;
    localStorage: Storage;
    location?: {
      pathname: string;
      assign(url: string): void;
    };
  }

  var window: Window;

  // Minimal Web Audio / HTMLAudioElement shims for `../frontend/src/lib/readAloud.ts`, which is
  // pulled into the type graph via `import type { Said } from "@/lib/readAloud"` in `api.ts`.
  interface AudioBuffer {
    readonly duration: number;
    getChannelData(channel: number): Float32Array;
  }

  interface OfflineAudioContext {
    decodeAudioData(audioData: ArrayBuffer): Promise<AudioBuffer>;
  }

  var OfflineAudioContext: {
    prototype: OfflineAudioContext;
    new (numberOfChannels: number, length: number, sampleRate: number): OfflineAudioContext;
  };

  interface HTMLAudioElement {
    src: string;
    currentTime: number;
    muted: boolean;
    srcObject?: MediaStream | null;
    play(): Promise<void>;
    pause(): void;
    addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void;
    removeEventListener(type: string, listener: () => void): void;
  }

  var Audio: {
    new (src?: string): HTMLAudioElement;
  };
}
