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

import { PipecatClient, TransportStartError } from "@pipecat-ai/client-js";
import { RNSmallWebRTCTransport } from "@pipecat-ai/react-native-small-webrtc-transport";
import NetInfo, { type NetInfoState } from "@react-native-community/netinfo";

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
  registerAndroidCallForegroundService,
  registerLocalSpeakerHandler,
  setCallSpeakerEnabled,
  startAndroidCallForegroundService,
  stopAndroidCallForegroundService,
  type Call,
  type CallHandlers,
  type MicInUse,
} from "@mobile/adapters/callPlatform";
import { SPEAKING, type Speaking } from "@mobile/adapters/callTypes";
import { RELEASE_AFTER_MS, RNMicrophone } from "@mobile/adapters/rnMicrophone";
import { startLocalCall } from "@mobile/engine/voice/localCall";
import { getActiveServerOrigin, getAppMode } from "@mobile/runtime/storage";

export {
  getCallSpeakerEnabled,
  registerAndroidCallForegroundService,
  registerLocalSpeakerHandler,
  setCallSpeakerEnabled,
  SPEAKING,
  startAndroidCallForegroundService,
  stopAndroidCallForegroundService,
};
export type { Call, CallHandlers, MicInUse, Speaking };

const HANG_UP_GRACE_MS = 150;

function createAbortError(): Error {
  return Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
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

/** Connects a native voice call (local direct engine in Local mode, WebRTC in Remote mode). */
export async function startCall(
  conversationId: string,
  preferences: CallPreferences,
  handlers: CallHandlers,
  userId: string,
  signal?: AbortSignal,
): Promise<Call> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  if (getAppMode() === "local") {
    return startLocalCall(conversationId, preferences, handlers, userId, signal);
  }

  const { ownKeys, services } = callOwnKeys(userId);
  const { iceServers, maxCallSeconds, callExempt } = await getCallSetup(conversationId, services);
  if (signal?.aborted) {
    throw createAbortError();
  }

  const origin = getActiveServerOrigin();
  if (!origin) {
    throw new Error("未配置服务器地址，请先连接服务器");
  }
  const offerUrl = `${origin}/api/offer`;

  const audioGrant = await acquireAudio("call");
  if (!audioGrant) {
    throw new Error("无法获取通话音频会话，请稍后再试");
  }
  if (signal?.aborted || !audioGrant.isCurrent()) {
    audioGrant.release();
    throw createAbortError();
  }

  let microphone: RNMicrophone;
  try {
    microphone = await RNMicrophone.open(preferences.micId, {
      generation: audioGrant.generation,
      speaker: getCallSpeakerEnabled(),
    });
  } catch (err) {
    audioGrant.release();
    throw err;
  }

  if (signal?.aborted || !audioGrant.isCurrent()) {
    await microphone.disconnect({ immediate: true }).catch(() => {});
    audioGrant.release();
    throw createAbortError();
  }

  await startAndroidCallForegroundService(audioGrant.generation);
  if (signal?.aborted || !audioGrant.isCurrent()) {
    await stopAndroidCallForegroundService(audioGrant.generation).catch(() => {});
    await microphone.disconnect({ immediate: true }).catch(() => {});
    audioGrant.release();
    throw createAbortError();
  }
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

    const connectPromise = client.connect({
      webrtcRequestParams: {
        endpoint: offerUrl,
        headers: apiHeaders(),
        requestData: requestData as never,
      },
    });
    if (signal) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          reject(createAbortError());
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        connectPromise.then(
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } else {
      await connectPromise;
    }
    wipeOwnKeys();
    if (signal?.aborted || !audioGrant.isCurrent()) {
      throw createAbortError();
    }
  } catch (e) {
    hungUp = true;
    wipeOwnKeys();
    await client?.disconnect().catch(() => {});
    await teardown(true);
    if (isAbortError(e, signal)) {
      throw e instanceof Error ? e : createAbortError();
    }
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
