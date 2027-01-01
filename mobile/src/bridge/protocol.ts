// Shared message protocol between the embedded upstream WebView shell and the React Native host.
// Both `mobile/web-shell` and `mobile/src/bridge/host.ts` import from this single source of truth.

import type { CallEvent } from "@/lib/api";
import type { CallPreferences } from "@/lib/callPreferences";
import type { LocalOwnKeys } from "@/lib/localOwnKeys";
import type { ReadAloudState, Said } from "@/lib/readAloud";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import type {
  LocalPackImportResult,
  LocalPackKind,
} from "@mobile/engine/localPacks/packTypes";

export type { LocalEnhancementKeys, LocalPackImportResult, LocalPackKind };

export type RuntimeModeKind = "local" | "remote";

export interface RuntimeModeSnapshot {
  mode: RuntimeModeKind;
  serverUrl: string | null;
}

/** Messages sent from the WebView (upstream React UI) to the React Native host. */
export type WebToNativeMessage =
  | {
      type: "api.request";
      id: string;
      path: string;
      method: string;
      headers: Record<string, string>;
      body?: string | null;
      bodyBase64?: string | null;
      stream?: boolean;
      binary?: boolean;
    }
  | {
      type: "api.abort";
      id: string;
    }
  | {
      type: "call.start";
      serverOrigin?: string | null;
      id: string;
      conversationId: string;
      preferences: CallPreferences;
      userId: string;
      ownKeys?: LocalOwnKeys | null;
    }
  | {
      type: "call.sendText";
      text: string;
    }
  | {
      type: "call.setTextOnly";
      textOnly: boolean;
    }
  | {
      type: "call.setMicEnabled";
      enabled: boolean;
    }
  | {
      type: "call.switchMic";
      id: string;
      micId: string;
    }
  | {
      type: "call.hangUp";
      id: string;
    }
  | {
      type: "call.leave";
      id: string;
    }
  | {
      type: "readAloud.read";
      said: Said;
      userId: string;
    }
  | {
      type: "readAloud.toggle";
      key: string;
    }
  | {
      type: "readAloud.stop";
    }
  | {
      type: "readAloud.forget";
      conversationId: string;
    }
  | {
      type: "ownKeys.sync";
      serverOrigin?: string | null;
      userId: string;
      ownKeys: LocalOwnKeys;
    }
  | {
      type: "enhancementKeys.sync";
      keys: LocalEnhancementKeys;
    }
  | {
      type: "assetSource.sync";
      url: string | null;
    }
  | {
      type: "runtime.getMode";
      id: string;
    }
  | {
      type: "runtime.setMode";
      id: string;
      mode: RuntimeModeKind;
      serverUrl?: string | null;
    }
  | {
      type: "asset.read";
      id: string;
      bundleUrl: string;
    }
  | {
      type: "native.openUrl";
      url: string;
    }
  | {
      type: "native.shareImage";
      filename: string;
      base64: string;
    }
  | {
      type: "native.saveDownload";
      id: string;
      path: string;
      filename?: string;
    }
  | {
      type: "audio.transcodeOgg";
      id: string;
      url: string;
    }
  | {
      type: "packs.pickAndImport";
      id: string;
      kind?: LocalPackKind;
    }
  | {
      type: "auth.startOAuth";
      id: string;
      provider: "github" | "google";
      invite?: string;
    }
  | {
      type: "auth.devLogin";
      id: string;
      username: string;
      invite?: string;
    };

/** Messages sent from the React Native host back to the WebView. */
export type NativeToWebMessage =
  | {
      type: "api.response";
      localAccountDeleted?: boolean;
      id: string;
      status: number;
      headers: Record<string, string>;
      bodyText?: string;
      bodyBase64?: string;
    }
  | {
      type: "api.sse.open";
      id: string;
      status: number;
      headers: Record<string, string>;
    }
  | {
      type: "api.sse.event";
      id: string;
      event: unknown;
    }
  | {
      type: "api.sse.end";
      id: string;
    }
  | {
      type: "api.error";
      id: string;
      message: string;
    }
  | {
      type: "call.started";
      id: string;
      maxSeconds: number | null;
      exempt: boolean;
      mic: { id: string; label: string };
    }
  | {
      type: "call.startError";
      id: string;
      message: string;
      status?: number;
      code?: string;
      retryAt?: string | null;
      isMicUnavailable?: boolean;
    }
  | {
      type: "call.micOpen";
    }
  | {
      type: "call.event";
      event: CallEvent;
    }
  | {
      type: "call.hearing";
      text: string;
    }
  | {
      type: "call.dropped";
    }
  | {
      type: "call.micSwitched";
      id: string;
      mic: { id: string; label: string; fellBack?: boolean } | null;
      error?: string;
    }
  | {
      type: "call.done";
      id: string;
    }
  | {
      type: "readAloud.state";
      key: string;
      state: ReadAloudState | null;
      position: number;
    }
  | {
      type: "runtime.mode";
      id: string;
      mode: RuntimeModeKind;
      serverUrl: string | null;
    }
  | {
      type: "asset.data";
      id: string;
      dataUri: string | null;
    }
  | {
      type: "native.downloadResult";
      id: string;
      ok: boolean;
      error?: string;
    }
  | {
      type: "audio.transcoded";
      id: string;
      dataUri: string | null;
      error?: string;
    }
  | {
      type: "native.navigate";
      path: string;
    }
  | {
      type: "packs.importProgress";
      id: string;
      percent: number;
      phase: "picking" | "installing";
      detail?: string;
    }
  | {
      type: "packs.importResult";
      id: string;
      ok: boolean;
      canceled?: boolean;
      result?: LocalPackImportResult;
      error?: string;
    }
  | {
      type: "auth.result";
      id: string;
      ok: boolean;
      error?: string;
    };

export const NATIVE_BRIDGE_CALLBACK = "__EIDOLON_ON_NATIVE_MESSAGE__";
