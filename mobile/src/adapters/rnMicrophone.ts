// React Native microphone media manager for `@pipecat-ai/react-native-small-webrtc-transport`.
//
// Avoids `@daily-co/react-native-daily-js` completely by wrapping `@daily-co/react-native-webrtc`'s
// `mediaDevices.getUserMedia({ audio: true, video: false })` directly, implementing the Pipecat
// `MediaManager` contract and coordinating speaker/earpiece routing via `InCallManager`.

import {
  mediaDevices,
  type MediaStream as RNMediaStream,
  type MediaStreamTrack as RNMediaStreamTrack,
} from "@daily-co/react-native-webrtc";
import { PermissionsAndroid, Platform } from "react-native";
import InCallManager from "react-native-incall-manager";

import { MicUnavailable } from "@/lib/callEnd";
import { isGenerationCurrent } from "@mobile/adapters/audioCoordinator";

/** The microphone a call is using (matches `../frontend/src/lib/microphone.ts`). */
export type MicInUse = {
  /** The device asked for and opened; empty for the system default. */
  id: string;
  /** The device asked for is not there, so the system default is used instead. */
  fellBack: boolean;
};

export type AudioOutputRoute = "speaker" | "earpiece";

/** Matches web `RELEASE_AFTER_MS`: keeps the call audio route alive long enough for the 1.6 s
 * hang-up tone to finish without being clipped when returning to normal media audio. */
export const RELEASE_AFTER_MS = 2000;

type TrackCallback = (track: MediaStreamTrack, type: string) => void;

let speakerEnabled = true;

/** Switches active call playback between loudspeaker (`true`) and earpiece (`false`). */
export function setCallSpeakerEnabled(enabled: boolean): void {
  speakerEnabled = enabled;
  try {
    InCallManager.setForceSpeakerphoneOn(enabled);
  } catch {
    // No active call session yet; the preference will be applied when InCallManager starts.
  }
}

export function getCallSpeakerEnabled(): boolean {
  return speakerEnabled;
}

async function ensureAndroidMicPermission(): Promise<void> {
  if (Platform.OS !== "android") return;
  const granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
  if (granted) return;
  const status = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
  if (status !== PermissionsAndroid.RESULTS.GRANTED) {
    throw new MicUnavailable("microphone permission denied");
  }
}

async function openAudioStream(micId: string): Promise<{ stream: RNMediaStream; inUse: MicInUse }> {
  await ensureAndroidMicPermission();
  try {
    const stream = (await mediaDevices.getUserMedia({
      audio: true,
      video: false,
    })) as RNMediaStream;
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) {
      stream.getTracks().forEach((t: RNMediaStreamTrack) => t.stop());
      throw new MicUnavailable("no audio track returned by getUserMedia");
    }
    return {
      stream,
      inUse: { id: "", fellBack: micId !== "" },
    };
  } catch (err) {
    if (err instanceof MicUnavailable) throw err;
    throw new MicUnavailable(err instanceof Error ? err.message : String(err));
  }
}

function tryCloneMutedHold(stream: RNMediaStream): RNMediaStreamTrack | undefined {
  const audioTrack = stream.getAudioTracks()[0] as unknown as
    | (RNMediaStreamTrack & { clone?: () => RNMediaStreamTrack })
    | undefined;
  if (!audioTrack || typeof audioTrack.clone !== "function") return undefined;
  try {
    const cloned = audioTrack.clone();
    (cloned as { enabled: boolean }).enabled = false;
    return cloned;
  } catch {
    return undefined;
  }
}

export type RNMicrophoneOptions = {
  generation: number;
  speaker?: boolean;
};

export class RNMicrophone {
  /** Sends a replacement track to the transport sender; set by `call.native.ts`. */
  onTrackChange: ((track: MediaStreamTrack) => Promise<void>) | null = null;
  /** Invoked if the active microphone disappears mid-call. */
  onLost: ((now: MicInUse | null) => void) | null = null;

  private disconnected = false;
  private switching: Promise<unknown> = Promise.resolve();
  private hold: RNMediaStreamTrack | undefined;
  private onTrackStartedCb: TrackCallback | null = null;
  private onTrackStoppedCb: TrackCallback | null = null;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor(
    private stream: RNMediaStream,
    private used: MicInUse,
    private readonly generation: number,
  ) {
    this.hold = tryCloneMutedHold(stream);
  }

  /** Opens the native microphone stream and configures `InCallManager` for call audio. */
  static async open(micId: string, options: RNMicrophoneOptions): Promise<RNMicrophone> {
    if (typeof options.speaker === "boolean") {
      speakerEnabled = options.speaker;
    }

    const { stream, inUse } = await openAudioStream(micId);

    try {
      InCallManager.start({ media: "audio" });
      InCallManager.setKeepScreenOn(true);
      InCallManager.setForceSpeakerphoneOn(speakerEnabled);
    } catch {
      // Do not fail call setup if InCallManager routing is unavailable on a simulator/device.
    }

    return new RNMicrophone(stream, inUse, options.generation);
  }

  get inUse(): MicInUse {
    return this.used;
  }

  get isSpeakerEnabled(): boolean {
    return speakerEnabled;
  }

  setSpeakerEnabled(enabled: boolean): void {
    setCallSpeakerEnabled(enabled);
  }

  setAudioRoute(route: AudioOutputRoute): void {
    setCallSpeakerEnabled(route === "speaker");
  }

  private get rawTrack(): RNMediaStreamTrack | undefined {
    return this.stream.getAudioTracks()[0];
  }

  private get track(): MediaStreamTrack | undefined {
    return this.rawTrack as unknown as MediaStreamTrack | undefined;
  }

  /** Re-opens the native audio input and swaps the sender track without renegotiation. */
  updateMic(micId: string): Promise<MicInUse> {
    const switched = this.switching.then(() => this.switchTo(micId));
    this.switching = switched.catch(() => {});
    return switched;
  }

  private async switchTo(micId: string): Promise<MicInUse> {
    if (this.disconnected) throw new MicUnavailable("the call is over");
    const { stream, inUse } = await openAudioStream(micId);
    const nextTrack = stream.getAudioTracks()[0];
    const drop = (reason: string) => {
      stream.getTracks().forEach((t: RNMediaStreamTrack) => t.stop());
      return new MicUnavailable(reason);
    };

    if (this.disconnected || !nextTrack) throw drop("the call is over");
    nextTrack.enabled = this.isMicEnabled;

    const compatTrack = nextTrack as unknown as MediaStreamTrack;
    try {
      await this.onTrackChange?.(compatTrack);
    } catch (err) {
      throw drop(err instanceof Error ? err.message : String(err));
    }

    if (this.disconnected) throw drop("the call is over");
    nextTrack.enabled = this.isMicEnabled;

    const oldStream = this.stream;
    const oldHold = this.hold;
    const oldTrack = this.track;
    this.stream = stream;
    this.hold = tryCloneMutedHold(stream);
    this.used = inUse;

    oldStream.getTracks().forEach((t: RNMediaStreamTrack) => t.stop());
    oldHold?.stop();
    if (oldTrack) this.onTrackStoppedCb?.(oldTrack, "audio");
    this.onTrackStartedCb?.(compatTrack, "audio");

    return inUse;
  }

  // --- Pipecat `MediaManager` contract ---

  registerTrackCallbacks(onTrackStarted?: TrackCallback, onTrackStopped?: TrackCallback): void {
    this.onTrackStartedCb = onTrackStarted ?? null;
    this.onTrackStoppedCb = onTrackStopped ?? null;
  }

  setClientOptions(_options?: unknown): void {}

  get mediaSupport(): {
    userAudio: boolean;
    userVideo: boolean;
    screenAudio: boolean;
    screenVideo: boolean;
  } {
    return {
      userAudio: true,
      userVideo: false,
      screenAudio: false,
      screenVideo: false,
    };
  }

  get supportsScreenShare(): boolean {
    return false;
  }

  async initialize(): Promise<void> {}

  async connect(): Promise<void> {
    if (this.track) {
      this.onTrackStartedCb?.(this.track, "audio");
    }
  }

  async disconnect(opts?: { immediate?: boolean }): Promise<void> {
    if (this.disconnected) return;
    this.disconnected = true;

    const oldTrack = this.track;
    this.stream.getTracks().forEach((t: RNMediaStreamTrack) => t.stop());
    if (oldTrack) this.onTrackStoppedCb?.(oldTrack, "audio");

    const finalizeAudioSession = () => {
      this.releaseTimer = null;
      this.hold?.stop();
      this.hold = undefined;

      // Guard against stopping a newer call's InCallManager session when redialing within 2 s.
      if (!isGenerationCurrent(this.generation)) return;

      try {
        InCallManager.setKeepScreenOn(false);
        InCallManager.stop();
      } catch {
        // Ignore teardown failures on devices without InCallManager support.
      }
    };

    if (opts?.immediate) {
      if (this.releaseTimer) clearTimeout(this.releaseTimer);
      finalizeAudioSession();
    } else {
      this.releaseTimer = setTimeout(finalizeAudioSession, RELEASE_AFTER_MS);
    }
  }

  tracks(): { local: { audio?: MediaStreamTrack } } {
    return { local: { audio: this.track } };
  }

  get isMicEnabled(): boolean {
    return this.rawTrack?.enabled ?? false;
  }

  enableMic(enable: boolean): void {
    if (this.rawTrack) {
      this.rawTrack.enabled = enable;
    }
  }

  get isCamEnabled(): boolean {
    return false;
  }

  enableCam(_enable?: boolean): void {}

  get isSharingScreen(): boolean {
    return false;
  }

  enableScreenShare(_enable?: boolean): void {}

  async getAllMics(): Promise<MediaDeviceInfo[]> {
    return listMicrophones();
  }

  async getAllCams(): Promise<MediaDeviceInfo[]> {
    return [];
  }

  async getAllSpeakers(): Promise<MediaDeviceInfo[]> {
    return [];
  }

  updateCam(_camId?: string): void {}

  updateSpeaker(speakerId: string): void {
    if (speakerId === "speaker") setCallSpeakerEnabled(true);
    else if (speakerId === "earpiece") setCallSpeakerEnabled(false);
  }

  get selectedMic(): Record<string, never> {
    return {};
  }

  get selectedCam(): Record<string, never> {
    return {};
  }

  get selectedSpeaker(): Record<string, never> {
    return {};
  }
}

/** Lists available audio input devices if exposed by the native WebRTC module. */
export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  if (typeof mediaDevices.enumerateDevices !== "function") return [];
  try {
    const devices = (await mediaDevices.enumerateDevices()) as unknown as MediaDeviceInfo[];
    return devices.filter((d) => d.kind === "audioinput");
  } catch {
    return [];
  }
}
