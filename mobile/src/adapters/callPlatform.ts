// Shared native call platform primitives (types, Android microphone foreground service,
// and unified speaker/earpiece routing) extracted out of `call.native.ts` so `localCall.ts`
// never imports `call.native.ts` (eliminating the require cycle and avoiding eager loading of
// Pipecat / WebRTC native modules in pure local voice calls).

import notifee, { AndroidForegroundServiceType, AndroidImportance } from "@notifee/react-native";
import { AppState, Platform } from "react-native";

import type { CallEvent } from "@/lib/api";
import { isGenerationCurrent } from "@mobile/adapters/audioCoordinator";
import type { MicInUse } from "@mobile/adapters/rnMicrophone";

export type { MicInUse };

export type CallHandlers = {
  /** The microphone is open, the call still dialing. On phones opening it puts the system into
   * call audio, which cuts off whatever is playing for a moment; sounds started from now on are
   * not cut off by it. */
  onMicOpen: () => void;
  onEvent: (event: CallEvent) => void;
  /** What the user is saying so far; empty once the utterance is complete. */
  onHearing: (text: string) => void;
  /** The character's speech, to play. */
  onCharacterAudio: (track: MediaStreamTrack) => void;
  /** The call ended without the user hanging up. */
  onDropped: () => void;
  /** The microphone in use was unplugged; the call goes on with the system default in its
   * place, or with no microphone (null) if none could be opened. */
  onMicLost: (now: MicInUse | null) => void;
};

/** A call that has connected: the character can hear and speak (GLOSSARY.md「接通」). */
export type Call = {
  /** How long the call may last, in seconds; null for no limit. */
  maxSeconds: number | null;
  /** On the user's own keys alone, so it does not count towards the hourly limit. */
  exempt: boolean;
  /** Say something by typing it; the character answers in the call. */
  sendText: (text: string) => void;
  /** Whether the character's replies are voiced (GLOSSARY.md「只看文字」). */
  setTextOnly: (textOnly: boolean) => void;
  /** Turn the microphone's track on or off (GLOSSARY.md「麦克风静音」). */
  setMicEnabled: (enabled: boolean) => void;
  /** The microphone the call connected with. */
  mic: MicInUse;
  /** Send from another microphone without interrupting the call, muted if it was.
   * Fails with MicUnavailable, keeping the one in use, if it cannot be opened. */
  switchMic: (micId: string) => Promise<MicInUse>;
  /** The user hangs up: the backend is told so, for the call's activity record (GLOSSARY
   * 「运行记录」), just before the connection closes. */
  hangUp: () => Promise<void>;
  /** The page is left: the connection just closes. */
  leave: () => Promise<void>;
};

let speakerEnabled = true;
let localSpeakerHandler: ((enabled: boolean) => void) | null = null;

/**
 * Registers or clears the active local call's speaker/earpiece routing callback.
 * Passing `null` clears any active handler immediately; passing a function returns a
 * targeted unregister closure that only clears if that same handler is still active.
 */
export function registerLocalSpeakerHandler(
  handler: ((enabled: boolean) => void) | null,
): () => void {
  localSpeakerHandler = handler;
  if (!handler) {
    return () => {};
  }
  return () => {
    if (localSpeakerHandler === handler) {
      localSpeakerHandler = null;
    }
  };
}

export function getCallSpeakerEnabled(): boolean {
  return speakerEnabled;
}

/**
 * Switches call playback between loudspeaker (`true`) and earpiece (`false`).
 * When a pure local call is active (`localSpeakerHandler !== null`), delegates strictly to
 * `localSpeakerHandler` without touching `InCallManager.setForceSpeakerphoneOn` so the two
 * native audio frameworks never contend for system audio focus.
 */
export function setCallSpeakerEnabled(enabled: boolean): void {
  speakerEnabled = enabled;
  if (localSpeakerHandler) {
    localSpeakerHandler(enabled);
    return;
  }
  try {
    // Lazy-require keeps WebRTC / InCallManager out of local-only call imports.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rnMic = require("./rnMicrophone") as {
      setCallSpeakerEnabled?: (flag: boolean) => void;
    };
    rnMic.setCallSpeakerEnabled?.(enabled);
  } catch {
    // Ignore when native WebRTC / InCallManager modules are unavailable.
  }
}

const CALL_CHANNEL_ID = "eidolon-active-call";
const CALL_FGS_NOTIFICATION_ID = "eidolon-call-fgs";

let fgsHandlerRegistered = false;
let resolveActiveFgsTask: (() => void) | null = null;
let activeFgsGeneration: number | null = null;

/** Registers the Notifee foreground service runner once at app startup (safe to call repeatedly). */
export function registerAndroidCallForegroundService(): void {
  if (Platform.OS !== "android" || fgsHandlerRegistered) return;
  fgsHandlerRegistered = true;
  notifee.registerForegroundService(() => {
    return new Promise<void>((resolve) => {
      resolveActiveFgsTask?.();
      resolveActiveFgsTask = resolve;
    });
  });
}

export async function startAndroidCallForegroundService(generation: number): Promise<void> {
  if (Platform.OS !== "android") return;
  // Android 14+ forbids starting a `microphone` FGS from the background.
  if (AppState.currentState !== "active") return;
  if (activeFgsGeneration === generation) return;

  registerAndroidCallForegroundService();
  try {
    await notifee.createChannel({
      id: CALL_CHANNEL_ID,
      name: "语音通话",
      importance: AndroidImportance.LOW,
    });
    await notifee.displayNotification({
      id: CALL_FGS_NOTIFICATION_ID,
      title: "正在语音通话",
      body: "返回应用可查看通话界面",
      android: {
        channelId: CALL_CHANNEL_ID,
        asForegroundService: true,
        ongoing: true,
        foregroundServiceTypes: [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_MICROPHONE],
      },
    });
    activeFgsGeneration = generation;
  } catch {
    // Do not abort an active foreground call if notification permissions/FGS start are restricted.
  }
}

export async function stopAndroidCallForegroundService(generation: number): Promise<void> {
  if (Platform.OS !== "android") return;
  if (activeFgsGeneration !== generation || !isGenerationCurrent(generation)) return;

  activeFgsGeneration = null;
  const resolveTask = resolveActiveFgsTask;
  resolveActiveFgsTask = null;
  resolveTask?.();

  try {
    await notifee.stopForegroundService();
  } catch {
    // Ignore when already stopped.
  }
  try {
    await notifee.cancelNotification(CALL_FGS_NOTIFICATION_ID);
  } catch {
    // Ignore when already cleared.
  }
}
