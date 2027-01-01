// WebView voice-call bridge matching `frontend/src/lib/call.ts` 1:1.
//
// - Inside React Native WebView: delegates calls to native `call.native.ts` (hardware AEC,
//   native WebRTC / LocalCall, foreground service) via `protocol.ts`.
// - In desktop browser preview: runs pure local direct realtime voice calls via
//   `browserLocalCall.ts` (browser AEC + `/__local_stt` WS proxy + `/api/local/dev-tts`).

import { ApiError, type CallEvent } from "@/lib/api";
import { MicUnavailable } from "@/lib/callEnd";
import type { CallPreferences } from "@/lib/callPreferences";
import { callOwnKeys } from "@/lib/localOwnKeys";
import type { MicInUse } from "@/lib/microphone";

import { startBrowserLocalCall } from "./browserLocalCall";
import { getCachedRuntimeMode, isNativeWebView, nextRequestId, onNativeMessage, postToNative } from "./transportClient";

export type { MicInUse };

export const SPEAKING = [
  "bot-started-speaking",
  "bot-stopped-speaking",
  "user-started-speaking",
  "user-stopped-speaking",
] as const;

export type Speaking = { type: (typeof SPEAKING)[number] };

export type CallHandlers = {
  onMicOpen: () => void;
  onEvent: (event: CallEvent) => void;
  onHearing: (text: string) => void;
  onCharacterAudio: (track: MediaStreamTrack) => void;
  onDropped: () => void;
  onMicLost: (now: MicInUse | null) => void;
};

export type Call = {
  maxSeconds: number | null;
  exempt: boolean;
  sendText: (text: string) => void;
  setTextOnly: (textOnly: boolean) => void;
  setMicEnabled: (enabled: boolean) => void;
  mic: MicInUse;
  switchMic: (micId: string) => Promise<MicInUse>;
  hangUp: () => Promise<void>;
  leave: () => Promise<void>;
};

const END_TIMEOUT_MS = 2500;
const SWITCH_MIC_TIMEOUT_MS = 8000;

export async function startCall(
  conversationId: string,
  preferences: CallPreferences,
  handlers: CallHandlers,
  userId: string,
): Promise<Call> {
  if (!isNativeWebView()) {
    return startBrowserLocalCall(conversationId, preferences, handlers, userId);
  }

  const { ownKeys } = callOwnKeys(userId);
  const startId = nextRequestId("call");

  let closed = false;
  let currentMic: MicInUse = { id: "", fellBack: false };
  let activeOff: (() => void) | null = null;

  const stopListening = () => {
    if (closed) return;
    closed = true;
    activeOff?.();
    activeOff = null;
  };

  const started = await new Promise<{
    maxSeconds: number | null;
    exempt: boolean;
    mic: { id: string; label: string };
  }>((resolve, reject) => {
    let settled = false;

    activeOff = onNativeMessage((msg) => {
      if (closed) return;
      switch (msg.type) {
        case "call.micOpen":
          handlers.onMicOpen();
          break;
        case "call.event":
          handlers.onEvent(msg.event);
          break;
        case "call.hearing":
          handlers.onHearing(msg.text);
          break;
        case "call.dropped":
          stopListening();
          if (!settled) {
            settled = true;
            reject(new Error("通话已断开"));
          } else {
            handlers.onDropped();
          }
          break;
        case "call.started":
          if (!settled && msg.id === startId) {
            settled = true;
            resolve({
              maxSeconds: msg.maxSeconds,
              exempt: msg.exempt,
              mic: msg.mic,
            });
          }
          break;
        case "call.startError":
          if (!settled && msg.id === startId) {
            settled = true;
            stopListening();
            if (msg.isMicUnavailable) {
              reject(new MicUnavailable(msg.message));
            } else if (typeof msg.status === "number") {
              reject(
                new ApiError(msg.message, msg.status, {
                  code: msg.code ?? null,
                  retryAt: msg.retryAt ?? null,
                }),
              );
            } else {
              reject(new Error(msg.message));
            }
          }
          break;
        default:
          break;
      }
    });

    postToNative({
      type: "call.start",
      serverOrigin: getCachedRuntimeMode()?.mode === "remote" ? getCachedRuntimeMode()?.serverUrl : null,
      id: startId,
      conversationId,
      preferences,
      userId,
      ownKeys: ownKeys ?? null,
    });
  });

  currentMic = { id: started.mic.id, fellBack: false };

  const endWith = (type: "call.hangUp" | "call.leave"): Promise<void> => {
    if (closed) return Promise.resolve();
    stopListening();
    const endId = nextRequestId("callend");
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        offDone();
        resolve();
      }, END_TIMEOUT_MS);
      const offDone = onNativeMessage((msg) => {
        if (msg.type === "call.done" && msg.id === endId) {
          clearTimeout(timer);
          offDone();
          resolve();
        }
      });
      postToNative({ type, id: endId });
    });
  };

  const switchMic = (micId: string): Promise<MicInUse> => {
    if (closed) {
      return Promise.reject(new MicUnavailable("the call is over"));
    }
    const switchId = nextRequestId("callmic");
    return new Promise<MicInUse>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new MicUnavailable("切换麦克风超时"));
      }, SWITCH_MIC_TIMEOUT_MS);
      const off = onNativeMessage((msg) => {
        if (msg.type === "call.dropped") {
          clearTimeout(timer);
          off();
          reject(new MicUnavailable("the call is over"));
          return;
        }
        if (msg.type === "call.micSwitched" && msg.id === switchId) {
          clearTimeout(timer);
          off();
          if (!msg.mic) {
            reject(new MicUnavailable(msg.error || "麦克风不可用"));
            return;
          }
          currentMic = {
            id: msg.mic.id,
            fellBack: Boolean(msg.mic.fellBack),
          };
          resolve(currentMic);
        }
      });
      postToNative({ type: "call.switchMic", id: switchId, micId });
    });
  };

  return {
    maxSeconds: started.maxSeconds,
    exempt: started.exempt,
    sendText: (text) => {
      if (!closed) postToNative({ type: "call.sendText", text });
    },
    setTextOnly: (textOnly) => {
      if (!closed) postToNative({ type: "call.setTextOnly", textOnly });
    },
    setMicEnabled: (enabled) => {
      if (!closed) postToNative({ type: "call.setMicEnabled", enabled });
    },
    get mic(): MicInUse {
      return currentMic;
    },
    switchMic,
    hangUp: () => endWith("call.hangUp"),
    leave: () => endWith("call.leave"),
  };
}
