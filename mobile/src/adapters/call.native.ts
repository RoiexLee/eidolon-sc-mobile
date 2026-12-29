// React Native voice call implementation matching `../frontend/src/lib/call.ts` 100%.
//
// Redirected via Metro resolver (`@/lib/call`) so upstream call orchestration (`liveConversation.ts`)
// connects over WebRTC via `@pipecat-ai/client-js` + `@pipecat-ai/react-native-small-webrtc-transport`
// with:
// - `credentials: "omit"` & `cache: "no-store"` enforced on `/api/offer` signaling fetches
// - Immediate erasure of `requestData.own_keys` as soon as the call connects (or fails)
// - Single Android `microphone` foreground service via `@notifee/react-native`, stopped reliably on end
// - Network switch monitoring via `@react-native-community/netinfo`
// - Global audio arbitration (`audioCoordinator`) preventing 2 s teardown races across redials

import notifee, { AndroidForegroundServiceType, AndroidImportance } from "@notifee/react-native";
import { PipecatClient, TransportStartError } from "@pipecat-ai/client-js";
import { RNSmallWebRTCTransport } from "@pipecat-ai/react-native-small-webrtc-transport";
import NetInfo, { type NetInfoState } from "@react-native-community/netinfo";
import { AppState, Platform } from "react-native";

import {
  ApiError,
  apiHeaders,
  followRedirect,
  getCallSetup,
  json,
  type CallEvent,
} from "@/lib/api";
import { MicUnavailable } from "@/lib/callEnd";
import type { CallPreferences } from "@/lib/callPreferences";
import { callOwnKeys } from "@/lib/localOwnKeys";
import { acquireAudio, isGenerationCurrent } from "@mobile/adapters/audioCoordinator";
import {
  getCallSpeakerEnabled,
  RELEASE_AFTER_MS,
  RNMicrophone,
  setCallSpeakerEnabled,
  type MicInUse,
} from "@mobile/adapters/rnMicrophone";
import { getActiveServerOrigin } from "@mobile/runtime/storage";

export type { MicInUse };
export { getCallSpeakerEnabled, setCallSpeakerEnabled };

/** Pipecat's standard RTVI events, not server messages: her voice starts or stops playing
 * (stopping at once when she is interrupted), the user starts or stops speaking. */
export type Speaking = { type: (typeof SPEAKING)[number] };

export const SPEAKING = [
  "bot-started-speaking",
  "bot-stopped-speaking",
  "user-started-speaking",
  "user-stopped-speaking",
] as const;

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

const HANG_UP_GRACE_MS = 150;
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

async function startAndroidCallForegroundService(generation: number): Promise<void> {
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

async function stopAndroidCallForegroundService(generation: number): Promise<void> {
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

// Ensures Pipecat's internal `fetch()` calls to `/api/offer` (offer POST & ICE candidate PATCH)
// always carry `credentials: "omit"` and `cache: "no-store"` on both iOS and Android.
let originalGlobalFetch: typeof fetch | null = null;
const guardedOfferUrls = new Map<string, number>();

function extractFetchUrl(input: Parameters<typeof fetch>[0]): string | null {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (typeof input === "object" && input !== null && "url" in input && typeof input.url === "string") {
    return input.url;
  }
  return null;
}

function installOfferCredentialsGuard(offerUrl: string): () => void {
  guardedOfferUrls.set(offerUrl, (guardedOfferUrls.get(offerUrl) ?? 0) + 1);

  if (!originalGlobalFetch && typeof globalThis.fetch === "function") {
    const baseFetch = globalThis.fetch.bind(globalThis);
    originalGlobalFetch = globalThis.fetch;

    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const targetUrl = extractFetchUrl(input);
      if (targetUrl && guardedOfferUrls.has(targetUrl)) {
        const nextInit: RequestInit = {
          ...init,
          credentials: "omit",
          cache: "no-store",
        };
        return baseFetch(input, nextInit);
      }
      return baseFetch(input, init);
    }) as typeof fetch;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (guardedOfferUrls.get(offerUrl) ?? 1) - 1;
    if (count <= 0) {
      guardedOfferUrls.delete(offerUrl);
    } else {
      guardedOfferUrls.set(offerUrl, count);
    }
    if (guardedOfferUrls.size === 0 && originalGlobalFetch) {
      globalThis.fetch = originalGlobalFetch;
      originalGlobalFetch = null;
    }
  };
}

/** Connects a native WebRTC call, matching the exact signature and error contract of web `startCall`. */
export async function startCall(
  conversationId: string,
  preferences: CallPreferences,
  handlers: CallHandlers,
  userId: string,
): Promise<Call> {
  const { ownKeys, services } = callOwnKeys(userId);
  const { iceServers, maxCallSeconds, callExempt } = await getCallSetup(conversationId, services);

  const origin = getActiveServerOrigin();
  if (!origin) {
    throw new Error("未配置服务器地址，请先连接服务器");
  }
  const offerUrl = `${origin}/api/offer`;

  const audioGrant = await acquireAudio("call");
  if (!audioGrant) {
    throw new Error("无法获取通话音频会话，请稍后再试");
  }

  let microphone: RNMicrophone;
  try {
    microphone = await RNMicrophone.open(preferences.micId, { generation: audioGrant.generation });
  } catch (err) {
    audioGrant.release();
    throw err;
  }

  await startAndroidCallForegroundService(audioGrant.generation);
  handlers.onMicOpen();

  let hungUp = false;
  let cleaned = false;
  let client: PipecatClient | null = null;
  let unsubscribeNetInfo: (() => void) | null = null;
  const releaseOfferGuard = installOfferCredentialsGuard(offerUrl);

  const requestData: Record<string, unknown> = {
    conversation_id: conversationId,
    muted: preferences.muted,
    quality: preferences.quality,
  };
  if (ownKeys) requestData.own_keys = ownKeys;

  const wipeOwnKeys = () => {
    if ("own_keys" in requestData) {
      delete requestData.own_keys;
    }
  };

  const teardown = async (immediate: boolean) => {
    if (cleaned) return;
    cleaned = true;
    wipeOwnKeys();
    unsubscribeNetInfo?.();
    unsubscribeNetInfo = null;
    releaseOfferGuard();
    await stopAndroidCallForegroundService(audioGrant.generation);
    await microphone.disconnect({ immediate });
    if (immediate) {
      audioGrant.release();
    } else {
      setTimeout(() => {
        if (isGenerationCurrent(audioGrant.generation)) {
          audioGrant.release();
        }
      }, RELEASE_AFTER_MS);
    }
  };

  try {
    const transport = new RNSmallWebRTCTransport({
      iceServers,
      mediaManager: microphone as never,
    });
    microphone.onTrackChange = (track) => audioSender(transport).replaceTrack(track);
    microphone.onLost = handlers.onMicLost;

    // Monitor Wi-Fi <-> Cellular transitions and trigger ICE/peer reconnection when needed.
    let lastNetType: NetInfoState["type"] | null = null;
    let lastConnected: boolean | null = null;
    unsubscribeNetInfo = NetInfo.addEventListener((state: NetInfoState) => {
      if (hungUp || cleaned) return;
      const connected = Boolean(state.isConnected);
      const switched =
        lastNetType !== null &&
        connected &&
        (state.type !== lastNetType || lastConnected === false);
      lastNetType = state.type;
      lastConnected = connected;
      if (switched) {
        const reconnectable = transport as unknown as {
          attemptReconnection?: (recreatePeerConnection?: boolean) => Promise<void>;
        };
        void reconnectable.attemptReconnection?.(true);
      }
    });

    client = new PipecatClient({
      transport,
      enableMic: true,
      enableCam: false,
      callbacks: {
        onConnected: () => {
          // Wipe own_keys as soon as signaling succeeds, before any renegotiation can reuse requestData.
          wipeOwnKeys();
        },
        onServerMessage: (data: unknown) => handlers.onEvent(data as CallEvent),
        onBotStartedSpeaking: () => handlers.onEvent({ type: "bot-started-speaking" }),
        onBotStoppedSpeaking: () => handlers.onEvent({ type: "bot-stopped-speaking" }),
        onUserStartedSpeaking: () => handlers.onEvent({ type: "user-started-speaking" }),
        onUserStoppedSpeaking: () => handlers.onEvent({ type: "user-stopped-speaking" }),
        onUserTranscript: (data: { final: boolean; text: string }) =>
          handlers.onHearing(data.final ? "" : data.text),
        onTrackStarted: (track: MediaStreamTrack, participant?: { local?: boolean }) => {
          if (!participant?.local && track.kind === "audio") {
            handlers.onCharacterAudio(track);
          }
        },
        onDisconnected: () => {
          void teardown(false);
          if (!hungUp) handlers.onDropped();
        },
      },
    });

    await client.connect({
      webrtcRequestParams: {
        endpoint: offerUrl,
        headers: apiHeaders(),
        requestData: requestData as never,
      },
    });
    wipeOwnKeys();
  } catch (e) {
    hungUp = true;
    wipeOwnKeys();
    await client?.disconnect().catch(() => {});
    await teardown(true);
    throw await explain(e);
  }

  const connected = client;
  return {
    maxSeconds: maxCallSeconds,
    exempt: callExempt,
    sendText: (text) => connected.sendClientMessage("user-text", { text }),
    setTextOnly: (textOnly) => connected.sendClientMessage("mute", { muted: textOnly }),
    setMicEnabled: (enabled) => microphone.enableMic(enabled),
    mic: microphone.inUse,
    switchMic: (micId) => microphone.updateMic(micId),
    hangUp: async () => {
      hungUp = true;
      try {
        connected.sendClientMessage("hang-up", {});
        await new Promise((resolve) => setTimeout(resolve, HANG_UP_GRACE_MS));
      } catch {
        // The connection is gone already: there is no one left to tell.
      }
      await connected.disconnect().catch(() => {});
      await teardown(false);
    },
    leave: async () => {
      hungUp = true;
      await connected.disconnect().catch(() => {});
      await teardown(false);
    },
  };
}

function audioSender(transport: RNSmallWebRTCTransport): RTCRtpSender {
  const withTransceivers = transport as unknown as {
    getAudioTransceiver?: () => RTCRtpTransceiver;
  };
  if (!withTransceivers.getAudioTransceiver) {
    throw new Error("the transport cannot switch microphones");
  }
  return withTransceivers.getAudioTransceiver().sender;
}

function isResponseLike(value: unknown): value is Response {
  if (typeof Response !== "undefined" && value instanceof Response) return true;
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.ok === "boolean" &&
    typeof candidate.status === "number" &&
    typeof candidate.json === "function"
  );
}

/** Converts a failed call into a user-facing Error while preserving backend `ApiError`s. */
async function explain(e: unknown): Promise<Error> {
  if (e instanceof ApiError || e instanceof MicUnavailable) return e;
  if (e instanceof TransportStartError) {
    const cause = (e as Error & { cause?: unknown }).cause;
    if (isResponseLike(cause)) {
      followRedirect(cause);
      try {
        await json(cause);
      } catch (reason) {
        if (reason instanceof ApiError) return reason;
      }
    }
  }
  return new Error("无法接通，请稍后再试");
}
