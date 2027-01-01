// React Native message host implementing all 20 `WebToNativeMessage` handlers defined in
// `mobile/src/bridge/protocol.ts`, bridging the embedded WebView UI to:
// - In-process `LocalRouter` (SQLite + direct LLM/TTS) or Remote `apiTransport.native.ts`
// - Native hardware-AEC voice calls (`call.native.ts`)
// - Native `react-native-audio-api` read-aloud (`readAloud.native.ts`)
// - Encrypted MMKV/SecureStore own-keys vault & runtime mode switching (`storage.ts`)
// - Offline bundled assets (`assetResolver.ts`), external URL opening, and image sharing

import { Directory, File, Paths } from "expo-file-system";
import { Linking, Platform, Share } from "react-native";

import { ApiError } from "@/lib/api";
import { MicUnavailable } from "@/lib/callEnd";
import type { CallPreferences } from "@/lib/callPreferences";
import {
  api as defaultRemoteApi,
  readServerSentEvents as defaultReadServerSentEvents,
} from "@mobile/adapters/apiTransport.native";
import { startCall as defaultStartCall, type Call, type CallHandlers } from "@mobile/adapters/call.native";
import {
  devLoginMobile as defaultDevLoginMobile,
  startMobileOAuth as defaultStartMobileOAuth,
} from "@mobile/adapters/mobileApi";
import {
  createNativeReadAloudController as defaultCreateReadAloudController,
  readAloudKey,
  type NativeReadAloudController,
} from "@mobile/adapters/readAloud.native";
import { isLocalSseResponse, LOCAL_SSE_STREAM, type LocalTransportResponse } from "@mobile/engine/router/sseSymbol";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { fetchAndTranscodeOggUrlToDataUri as defaultTranscodeOggToDataUri } from "@mobile/engine/voice/oggDecode";
import {
  handleLocalApiRequest as defaultHandleLocalApiRequest,
  pickAndImportLocalPackNative as defaultPickAndImportLocalPackNative,
  switchAppModeWithReset as defaultSwitchAppModeWithReset,
} from "@mobile/runtime/engineContainer";
import { validateServerOrigin as defaultValidateServerOrigin } from "@mobile/runtime/serverOrigin";
import {
  clearLocalEnhancementKeys as defaultClearLocalEnhancementKeys,
  getActiveServerOrigin as defaultGetActiveServerOrigin,
  getAppMode as defaultGetAppMode,
  setActiveBearerToken as defaultSetActiveBearerToken,
  setActiveServerOrigin as defaultSetActiveServerOrigin,
  setLocalAssetSourceUrl as defaultSetLocalAssetSourceUrl,
  setLocalEnhancementKeys as defaultSetLocalEnhancementKeys,
  syncWebOwnKeysToNativeStorage as defaultSyncWebOwnKeysToNativeStorage,
  type AppMode,
  type SyncableWebOwnKeys,
  type SyncWebOwnKeysOptions,
} from "@mobile/runtime/storage";

import { resolveAssetDataUri as defaultResolveAssetDataUri } from "./assetResolver";
import type { NativeToWebMessage, WebToNativeMessage } from "./protocol";

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;

    out += BASE64_CHARS[b0 >> 2];
    out += BASE64_CHARS[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += has1 ? BASE64_CHARS[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += has2 ? BASE64_CHARS[b2 & 0x3f] : "=";
  }
  return out;
}

function base64ToBytes(input: string): Uint8Array {
  const stripped = input.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const cleanLen = stripped.length;
  if (cleanLen === 0) return new Uint8Array(0);

  let padding = 0;
  if (stripped.endsWith("==")) padding = 2;
  else if (stripped.endsWith("=")) padding = 1;

  const byteLen = Math.max(0, Math.floor((cleanLen * 3) / 4) - padding);
  const out = new Uint8Array(byteLen);

  let outIdx = 0;
  for (let i = 0; i < cleanLen; i += 4) {
    const c0 = stripped.charCodeAt(i);
    const c1 = stripped.charCodeAt(i + 1);
    const c2 = stripped.charCodeAt(i + 2);
    const c3 = stripped.charCodeAt(i + 3);

    const v0 = c0 < 128 ? BASE64_LOOKUP[c0] : 255;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1] : 255;
    const v2 = c2 < 128 ? BASE64_LOOKUP[c2] : 255;
    const v3 = c3 < 128 ? BASE64_LOOKUP[c3] : 255;

    if (v0 === 255 || v1 === 255) break;

    const triple = (v0 << 18) | (v1 << 12) | ((v2 === 255 ? 0 : v2) << 6) | (v3 === 255 ? 0 : v3);
    if (outIdx < byteLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (v2 !== 255 && outIdx < byteLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (v3 !== 255 && outIdx < byteLen) out[outIdx++] = triple & 0xff;
  }
  return out.subarray(0, outIdx);
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err && typeof err === "object" && "name" in err && (err as { name?: unknown }).name === "AbortError",
  );
}

function isBinaryContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith("audio/") ||
    lower.startsWith("image/") ||
    lower.startsWith("video/") ||
    lower.includes("application/octet-stream") ||
    lower.includes("application/zip")
  );
}

function isTextOrJsonContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.includes("application/json") ||
    lower.includes("+json") ||
    lower.startsWith("text/")
  );
}

function sanitizeImageFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  const name = cleaned || `eidolon-share-${Date.now()}.png`;
  return /\.(png|jpe?g|webp)$/i.test(name) ? name : `${name}.png`;
}

function sanitizeDownloadFilename(raw: string | null | undefined, fallback: string): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned || fallback;
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(header);
  if (starMatch) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, ""));
    } catch {
      return starMatch[1].trim().replace(/^"|"$/g, "");
    }
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header);
  if (plainMatch) {
    return (plainMatch[1] ?? plainMatch[2] ?? "").trim();
  }
  return null;
}

function isSafeDownloadPath(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return trimmed.startsWith("/") && !trimmed.startsWith("//");
}

function pathnameOf(path: string): string {
  try {
    return new URL(path, "http://eidolon.local").pathname;
  } catch {
    return path.split("?")[0] ?? path;
  }
}

export interface PickedDirectoryLike {
  createFile(
    name: string,
    mimeType: string | null,
  ): {
    write(content: Uint8Array): Promise<void>;
  };
}

export type PickDirectoryFn = () => Promise<PickedDirectoryLike | null | undefined>;

function isPickerCancelledError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code =
    "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code.toLowerCase()
      : "";
  const message =
    "message" in err && typeof (err as { message?: unknown }).message === "string"
      ? (err as { message: string }).message.toLowerCase()
      : "";
  return code.includes("cancel") || message.includes("cancel");
}

async function saveFileViaAndroidSaf(
  safeName: string,
  mimeType: string,
  bytes: Uint8Array,
  pickDirectory: PickDirectoryFn,
): Promise<void> {
  let dir: PickedDirectoryLike | null | undefined;
  try {
    dir = await pickDirectory();
  } catch (err) {
    if (isPickerCancelledError(err)) return;
    throw err;
  }
  if (!dir) return;
  const target = dir.createFile(safeName, mimeType);
  await target.write(bytes);
}

async function defaultSaveDownloadFile(
  filename: string,
  bytes: Uint8Array,
  pickDirectory: PickDirectoryFn = () => Directory.pickDirectoryAsync(),
): Promise<void> {
  const safeName = sanitizeDownloadFilename(filename, `eidolon-data-package-${Date.now()}.zip`);

  if (Platform.OS === "ios") {
    const file = new File(Paths.cache, safeName);
    file.create({ intermediates: true, overwrite: true });
    await file.write(bytes);
    await Share.share({ url: file.uri, title: safeName });
    return;
  }

  await saveFileViaAndroidSaf(safeName, "application/zip", bytes, pickDirectory);
}

/** Validates that a URL uses an explicit `http:` or `https:` scheme before opening externally. */
export function parseSafeExternalUrl(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  return parsed.toString();
}

async function defaultOpenUrl(url: string): Promise<void> {
  await Linking.openURL(url);
}

function imageMimeTypeForFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/png";
}

async function defaultShareImage(
  filename: string,
  base64: string,
  pickDirectory: PickDirectoryFn = () => Directory.pickDirectoryAsync(),
): Promise<void> {
  const bytes = base64ToBytes(base64);
  if (bytes.byteLength === 0) return;

  const safeName = sanitizeImageFilename(filename);
  const mimeType = imageMimeTypeForFilename(safeName);

  if (Platform.OS === "ios") {
    const file = new File(Paths.cache, safeName);
    file.create({ intermediates: true, overwrite: true });
    await file.write(bytes);
    await Share.share({ url: file.uri, title: safeName });
    return;
  }

  const file = new File(Paths.cache, safeName);
  file.create({ intermediates: true, overwrite: true });
  await file.write(bytes);

  try {
    if (await file.canPreview({ mimeType })) {
      await file.preview({ mimeType, title: safeName });
      return;
    }
  } catch {
    // Fall back to Android SAF directory picker when direct preview intent is unavailable.
  }

  await saveFileViaAndroidSaf(safeName, mimeType, bytes, pickDirectory);
}

export interface NativeBridgeHostDeps {
  send: (msg: NativeToWebMessage) => void;
  getAppMode?: () => AppMode;
  getActiveServerOrigin?: () => string | null;
  setActiveServerOrigin?: (origin: string) => Promise<void>;
  setActiveBearerToken?: (token: string | null) => Promise<void>;
  startMobileOAuth?: typeof defaultStartMobileOAuth;
  devLoginMobile?: typeof defaultDevLoginMobile;
  switchAppModeWithReset?: (mode: AppMode) => Promise<void>;
  validateServerOrigin?: typeof defaultValidateServerOrigin;
  handleLocalApiRequest?: (path: string, init?: RequestInit) => Promise<LocalTransportResponse>;
  remoteApi?: (path: string, init?: RequestInit) => Promise<Response>;
  readServerSentEvents?: typeof defaultReadServerSentEvents;
  startCall?: (
    conversationId: string,
    preferences: CallPreferences,
    handlers: CallHandlers,
    userId: string,
    signal?: AbortSignal,
  ) => Promise<Call>;
  createReadAloudController?: (userId: string) => NativeReadAloudController;
  syncWebOwnKeysToNativeStorage?: (
    ownKeys: SyncableWebOwnKeys,
    opts?: SyncWebOwnKeysOptions,
  ) => Promise<void>;
  setLocalEnhancementKeys?: (keys: LocalEnhancementKeys) => void | Promise<void>;
  clearLocalEnhancementKeys?: () => void | Promise<void>;
  setLocalAssetSourceUrl?: (url: string | null) => void | Promise<void>;
  resolveAssetDataUri?: (bundleUrl: string) => Promise<string | null>;
  openUrl?: (url: string) => Promise<void>;
  pickDirectory?: PickDirectoryFn;
  shareImage?: (filename: string, base64: string) => Promise<void>;
  saveDownloadFile?: (filename: string, bytes: Uint8Array) => Promise<void>;
  transcodeOggToDataUri?: (url: string) => Promise<string | null>;
  pickAndImportLocalPackNative?: typeof defaultPickAndImportLocalPackNative;
}

export interface NativeBridgeHost {
  handleMessage(raw: string | WebToNativeMessage): void;
  reset(): void;
  dispose(): void;
}

interface InflightRequest {
  controller: AbortController;
  cancelSse?: () => void;
}

export function createNativeBridgeHost(deps: NativeBridgeHostDeps): NativeBridgeHost {
  const sendRaw = deps.send;
  const getAppMode = deps.getAppMode ?? defaultGetAppMode;
  const getActiveServerOrigin = deps.getActiveServerOrigin ?? defaultGetActiveServerOrigin;
  const setActiveServerOrigin = deps.setActiveServerOrigin ?? defaultSetActiveServerOrigin;
  const setActiveBearerToken = deps.setActiveBearerToken ?? defaultSetActiveBearerToken;
  const startMobileOAuth = deps.startMobileOAuth ?? defaultStartMobileOAuth;
  const devLoginMobile = deps.devLoginMobile ?? defaultDevLoginMobile;
  const switchAppModeWithReset = deps.switchAppModeWithReset ?? defaultSwitchAppModeWithReset;
  const validateServerOrigin = deps.validateServerOrigin ?? defaultValidateServerOrigin;
  const handleLocalApiRequest = deps.handleLocalApiRequest ?? defaultHandleLocalApiRequest;
  const remoteApi = deps.remoteApi ?? defaultRemoteApi;
  const readServerSentEvents = deps.readServerSentEvents ?? defaultReadServerSentEvents;
  const startCall = deps.startCall ?? defaultStartCall;
  const createReadAloudController =
    deps.createReadAloudController ?? defaultCreateReadAloudController;
  const syncWebOwnKeysToNativeStorage =
    deps.syncWebOwnKeysToNativeStorage ?? defaultSyncWebOwnKeysToNativeStorage;
  const setLocalEnhancementKeys =
    deps.setLocalEnhancementKeys ?? defaultSetLocalEnhancementKeys;
  const clearLocalEnhancementKeys =
    deps.clearLocalEnhancementKeys ?? defaultClearLocalEnhancementKeys;
  const setLocalAssetSourceUrl =
    deps.setLocalAssetSourceUrl ?? defaultSetLocalAssetSourceUrl;
  const resolveAssetDataUri = deps.resolveAssetDataUri ?? defaultResolveAssetDataUri;
  const openUrl = deps.openUrl ?? defaultOpenUrl;
  const pickDirectory: PickDirectoryFn =
    deps.pickDirectory ?? (() => Directory.pickDirectoryAsync());
  const shareImage =
    deps.shareImage ??
    ((filename: string, base64: string) => defaultShareImage(filename, base64, pickDirectory));
  const saveDownloadFile =
    deps.saveDownloadFile ??
    ((filename: string, bytes: Uint8Array) =>
      defaultSaveDownloadFile(filename, bytes, pickDirectory));
  const transcodeOggToDataUri = deps.transcodeOggToDataUri ?? defaultTranscodeOggToDataUri;
  const pickAndImportLocalPack =
    deps.pickAndImportLocalPackNative ?? defaultPickAndImportLocalPackNative;

  let disposed = false;
  let authEpoch = 0;
  const persistLogin = async (origin: string, epoch: number, token: string) => {
    const stale = () => disposed || epoch !== authEpoch ||
      getAppMode() !== "remote" || getActiveServerOrigin() !== origin;
    if (stale()) throw new Error("登录环境已更改，请重新登录");
    await setActiveBearerToken(token);
    if (stale()) throw new Error("登录环境已更改，请重新登录");
  };

  const inflight = new Map<string, InflightRequest>();

  let activeCall: Call | null = null;
  let callStartAbort: AbortController | null = null;
  let activeCallSessionId = 0;

  let readAloudController: NativeReadAloudController | null = null;
  let readAloudUserId: string | null = null;
  let unsubscribeReadAloud: (() => void) | null = null;
  const trackedReadAloudKeys = new Set<string>();
  const lastReadAloudSnapshots = new Map<string, string>();

  const send = (msg: NativeToWebMessage) => {
    if (disposed) return;
    try {
      sendRaw(msg);
    } catch {
      // Ignore send errors when WebView is tearing down.
    }
  };

  const abortAllInflightRequests = () => {
    authEpoch += 1;
    for (const [id, entry] of Array.from(inflight.entries())) {
      inflight.delete(id);
      try {
        entry.cancelSse?.();
      } catch {
        // Ignore stream cancellation errors.
      }
      try {
        entry.controller.abort();
      } catch {
        // Ignore abort errors.
      }
    }
  };

  const pushReadAloudDiffs = () => {
    const controller = readAloudController;
    if (!controller) return;
    for (const key of Array.from(trackedReadAloudKeys)) {
      const state = controller.getState(key) ?? null;
      const position = state ? controller.getPosition(key) : 0;
      const signature = JSON.stringify(state);
      if (lastReadAloudSnapshots.get(key) === signature) {
        continue;
      }
      if (state === null) {
        trackedReadAloudKeys.delete(key);
        lastReadAloudSnapshots.delete(key);
      } else {
        lastReadAloudSnapshots.set(key, signature);
      }
      send({
        type: "readAloud.state",
        key,
        state,
        position,
      });
    }
  };

  const ensureReadAloudController = (userId: string): NativeReadAloudController => {
    const normalizedUser = userId.trim() || "local";
    if (readAloudController && readAloudUserId === normalizedUser) {
      return readAloudController;
    }
    unsubscribeReadAloud?.();
    unsubscribeReadAloud = null;
    readAloudController?.dispose();
    trackedReadAloudKeys.clear();
    lastReadAloudSnapshots.clear();

    readAloudUserId = normalizedUser;
    readAloudController = createReadAloudController(normalizedUser);
    unsubscribeReadAloud = readAloudController.subscribe(pushReadAloudDiffs);
    return readAloudController;
  };

  const handleApiRequest = async (
    msg: Extract<WebToNativeMessage, { type: "api.request" }>,
  ): Promise<void> => {
    const controller = new AbortController();
    const entry: InflightRequest = { controller };
    inflight.set(msg.id, entry);

    const requestInit: RequestInit = {
      method: msg.method,
      headers: msg.headers,
      signal: controller.signal,
    };
    if (msg.method !== "GET" && msg.method !== "HEAD") {
      if (typeof msg.bodyBase64 === "string") {
        requestInit.body = base64ToBytes(msg.bodyBase64) as unknown as BodyInit;
      } else if (msg.body !== undefined && msg.body !== null) {
        requestInit.body = msg.body;
      }
    }

    let sseOpened = false;
    try {
      const useLocal = getAppMode() === "local" && !/^https?:\/\//i.test(msg.path);
      const res = useLocal
        ? await handleLocalApiRequest(msg.path, requestInit)
        : await remoteApi(msg.path, requestInit);

      if (controller.signal.aborted || disposed) {
        return;
      }

      const headersRecord = headersToRecord(res.headers);

      // 1. Local in-process SSE stream (`LOCAL_SSE_STREAM`).
      if (isLocalSseResponse<unknown>(res)) {
        const { stream, abort } = res[LOCAL_SSE_STREAM];
        entry.cancelSse = abort;
        sseOpened = true;
        send({
          type: "api.sse.open",
          id: msg.id,
          status: res.status,
          headers: headersRecord,
        });

        const iterator = stream[Symbol.asyncIterator]();
        try {
          for (;;) {
            if (controller.signal.aborted || disposed) break;
            const step = await iterator.next();
            if (step.done) break;
            if (controller.signal.aborted || disposed) break;
            send({ type: "api.sse.event", id: msg.id, event: step.value });
          }
        } finally {
          try {
            abort();
          } catch {
            // Ignore stream abort errors.
          }
          await iterator.return?.().catch(() => {});
        }
        if (!controller.signal.aborted && !disposed) {
          send({ type: "api.sse.end", id: msg.id });
        }
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";

      // 2. Remote HTTP SSE stream.
      if (msg.stream && res.ok && contentType.toLowerCase().includes("text/event-stream")) {
        sseOpened = true;
        send({
          type: "api.sse.open",
          id: msg.id,
          status: res.status,
          headers: headersRecord,
        });

        const generator = readServerSentEvents<unknown>(res as Response, async () => {});
        entry.cancelSse = () => {
          void generator.return(undefined).catch(() => {});
        };

        try {
          for await (const event of generator) {
            if (controller.signal.aborted || disposed) break;
            send({ type: "api.sse.event", id: msg.id, event });
          }
        } finally {
          await generator.return(undefined).catch(() => {});
        }
        if (!controller.signal.aborted && !disposed) {
          send({ type: "api.sse.end", id: msg.id });
        }
        return;
      }

      // 3. Standard response (204/205/304, binary base64, or text/JSON).
      if (isNullBodyStatus(res.status)) {
        const reqPath = pathnameOf(msg.path);
        const reqMethod = msg.method.toUpperCase();
        const localAccountDeleted = useLocal && res.status === 204 &&
          reqMethod === "POST" && reqPath === "/api/account/delete";
        if (localAccountDeleted) {
          try {
            await Promise.resolve(clearLocalEnhancementKeys());
          } catch {
            // Ignore cleanup errors if storage is not ready.
          }
          try {
            await Promise.resolve(setLocalAssetSourceUrl(null));
          } catch {
            // Ignore cleanup errors if storage is not ready.
          }
        }
        if (
          !useLocal &&
          res.status === 204 &&
          reqMethod === "POST" &&
          (reqPath === "/api/auth/logout" ||
            reqPath === "/api/account/logout-everywhere" ||
            reqPath === "/api/account/delete")
        ) {
          try {
            authEpoch += 1;
            await setActiveBearerToken(null);
          } catch {
            // Ignore token clear errors if no active origin is set.
          }
        }
        send({
          type: "api.response",
          id: msg.id,
          status: res.status,
          headers: headersRecord,
          ...(localAccountDeleted ? { localAccountDeleted } : {}),
        });
        return;
      }

      const treatAsBinary =
        !isTextOrJsonContentType(contentType) &&
        (msg.binary === true || isBinaryContentType(contentType));

      if (treatAsBinary) {
        const buf = await res.arrayBuffer();
        if (controller.signal.aborted || disposed) return;
        send({
          type: "api.response",
          id: msg.id,
          status: res.status,
          headers: headersRecord,
          bodyBase64: bytesToBase64(new Uint8Array(buf)),
        });
        return;
      }

      const bodyText = await res.text();
      if (controller.signal.aborted || disposed) return;
      send({
        type: "api.response",
        id: msg.id,
        status: res.status,
        headers: headersRecord,
        bodyText,
      });
    } catch (err) {
      if (controller.signal.aborted || disposed || isAbortError(err)) {
        return;
      }
      const message = err instanceof Error ? err.message : "网络请求失败";
      if (sseOpened) {
        send({ type: "api.error", id: msg.id, message });
      } else {
        send({ type: "api.error", id: msg.id, message });
      }
    } finally {
      if (inflight.get(msg.id) === entry) {
        inflight.delete(msg.id);
      }
    }
  };

  const handleSaveDownload = async (
    msg: Extract<WebToNativeMessage, { type: "native.saveDownload" }>,
  ): Promise<void> => {
    if (!isSafeDownloadPath(msg.path)) {
      send({
        type: "native.downloadResult",
        id: msg.id,
        ok: false,
        error: "无效的下载路径",
      });
      return;
    }

    const controller = new AbortController();
    const entry: InflightRequest = { controller };
    inflight.set(msg.id, entry);

    try {
      const requestInit: RequestInit = {
        method: "GET",
        signal: controller.signal,
      };
      const useLocal = getAppMode() === "local";
      const res = useLocal
        ? await handleLocalApiRequest(msg.path, requestInit)
        : await remoteApi(msg.path, requestInit);

      if (controller.signal.aborted || disposed) {
        return;
      }

      if (!res.ok) {
        let error = `导出失败（${res.status}）`;
        try {
          const text = await res.text();
          const parsed = JSON.parse(text) as { detail?: unknown };
          if (typeof parsed?.detail === "string" && parsed.detail.trim()) {
            error = parsed.detail.trim();
          }
        } catch {
          // Keep default status error message.
        }
        send({ type: "native.downloadResult", id: msg.id, ok: false, error });
        return;
      }

      const buf = await res.arrayBuffer();
      if (controller.signal.aborted || disposed) {
        return;
      }
      const bytes = new Uint8Array(buf);
      const headerFilename = parseContentDispositionFilename(
        res.headers.get("content-disposition"),
      );
      const fallbackName = `eidolon-data-package-${new Date().toISOString().slice(0, 10)}.zip`;
      const filename = sanitizeDownloadFilename(
        headerFilename || msg.filename,
        fallbackName,
      );

      await saveDownloadFile(filename, bytes);
      if (disposed) return;
      send({ type: "native.downloadResult", id: msg.id, ok: true });
    } catch (err) {
      if (controller.signal.aborted || disposed || isAbortError(err)) {
        return;
      }
      send({
        type: "native.downloadResult",
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : "导出数据包失败",
      });
    } finally {
      if (inflight.get(msg.id) === entry) {
        inflight.delete(msg.id);
      }
    }
  };

  const handleCallStart = async (
    msg: Extract<WebToNativeMessage, { type: "call.start" }>,
  ): Promise<void> => {
    const callMode = getAppMode();
    const callOrigin = callMode === "remote" ? getActiveServerOrigin() : null;
    activeCallSessionId += 1;
    const sessionId = activeCallSessionId;

    callStartAbort?.abort();
    const startAbort = new AbortController();
    callStartAbort = startAbort;

    if (activeCall) {
      const prev = activeCall;
      activeCall = null;
      await prev.leave().catch(() => {});
    }

    if (startAbort.signal.aborted || disposed || sessionId !== activeCallSessionId) {
      return;
    }

    try {
      const assertCallContext = () => {
        if (getAppMode() !== callMode || (callMode === "remote" && getActiveServerOrigin() !== callOrigin) ||
            (msg.ownKeys && (msg.serverOrigin ?? null) !== callOrigin)) {
          throw new Error("服务器已切换，请重新拨打");
        }
      };
      assertCallContext();
      if (msg.ownKeys) {
        await syncWebOwnKeysToNativeStorage(msg.ownKeys, {
          userId: msg.userId,
          mode: getAppMode(),
          serverOrigin: getActiveServerOrigin(),
        });
      }
      if (startAbort.signal.aborted || disposed || sessionId !== activeCallSessionId) {
        return;
      }

      assertCallContext();
      const isCurrentSession = () => !disposed && sessionId === activeCallSessionId;

      const call = await startCall(
        msg.conversationId,
        msg.preferences,
        {
          onMicOpen: () => {
            if (isCurrentSession()) send({ type: "call.micOpen" });
          },
          onEvent: (event) => {
            if (isCurrentSession()) send({ type: "call.event", event });
          },
          onHearing: (text) => {
            if (isCurrentSession()) send({ type: "call.hearing", text });
          },
          onCharacterAudio: () => {
            // Character audio is rendered natively by the RN audio pipeline.
          },
          onDropped: () => {
            if (!isCurrentSession()) return;
            activeCall = null;
            send({ type: "call.dropped" });
          },
          onMicLost: () => {
            // Native microphone management handles fallback automatically.
          },
        },
        msg.userId,
        startAbort.signal,
      );

      if (!isCurrentSession() || startAbort.signal.aborted) {
        await call.leave().catch(() => {});
        return;
      }

      activeCall = call;
      send({
        type: "call.started",
        id: msg.id,
        maxSeconds: call.maxSeconds,
        exempt: call.exempt,
        mic: {
          id: call.mic?.id ?? "",
          label: "",
        },
      });
    } catch (err) {
      if (disposed || sessionId !== activeCallSessionId || isAbortError(err)) {
        return;
      }
      if (err instanceof MicUnavailable) {
        send({
          type: "call.startError",
          id: msg.id,
          message: err.message,
          isMicUnavailable: true,
        });
        return;
      }
      if (err instanceof ApiError) {
        send({
          type: "call.startError",
          id: msg.id,
          message: err.message,
          status: err.status,
          code: err.code ?? undefined,
          retryAt: err.retryAt ?? null,
        });
        return;
      }
      send({
        type: "call.startError",
        id: msg.id,
        message: err instanceof Error ? err.message : "无法接通，请稍后再试",
      });
    } finally {
      if (callStartAbort === startAbort) {
        callStartAbort = null;
      }
    }
  };

  const handleCallSwitchMic = async (
    msg: Extract<WebToNativeMessage, { type: "call.switchMic" }>,
  ): Promise<void> => {
    const current = activeCall;
    const sessionId = activeCallSessionId;
    if (!current) {
      send({
        type: "call.micSwitched",
        id: msg.id,
        mic: null,
        error: "the call is over",
      });
      return;
    }
    try {
      const nextMic = await current.switchMic(msg.micId);
      if (disposed) return;
      if (sessionId !== activeCallSessionId || activeCall !== current) {
        send({
          type: "call.micSwitched",
          id: msg.id,
          mic: null,
          error: "the call is over",
        });
        return;
      }
      send({
        type: "call.micSwitched",
        id: msg.id,
        mic: {
          id: nextMic.id,
          label: "",
          fellBack: nextMic.fellBack,
        },
      });
    } catch (err) {
      if (disposed) return;
      send({
        type: "call.micSwitched",
        id: msg.id,
        mic: null,
        error: err instanceof Error ? err.message : "麦克风不可用",
      });
    }
  };

  const handleAuthStartOAuth = async (
    msg: Extract<WebToNativeMessage, { type: "auth.startOAuth" }>,
  ): Promise<void> => {
    const serverOrigin = getActiveServerOrigin();
    const epoch = ++authEpoch;
    if (!serverOrigin || getAppMode() !== "remote") {
      send({
        type: "auth.result",
        id: msg.id,
        ok: false,
        error: "未配置服务器地址，请先连接服务器",
      });
      return;
    }
    try {
      const result = await startMobileOAuth(
        serverOrigin,
        msg.provider,
        msg.invite ? { invite: msg.invite } : undefined,
      );
      if (disposed) return;
      if (!result.ok) {
        send({
          type: "auth.result",
          id: msg.id,
          ok: false,
          error: result.error ?? (result.cancelled ? "cancelled" : "登录失败"),
        });
        return;
      }
      await persistLogin(serverOrigin, epoch, result.token);
      if (disposed) return;
      send({ type: "auth.result", id: msg.id, ok: true });
    } catch (err) {
      if (disposed) return;
      send({
        type: "auth.result",
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : "登录失败，请稍后再试",
      });
    }
  };

  const handleAuthDevLogin = async (
    msg: Extract<WebToNativeMessage, { type: "auth.devLogin" }>,
  ): Promise<void> => {
    const serverOrigin = getActiveServerOrigin();
    const epoch = ++authEpoch;
    if (!serverOrigin || getAppMode() !== "remote") {
      send({
        type: "auth.result",
        id: msg.id,
        ok: false,
        error: "未配置服务器地址，请先连接服务器",
      });
      return;
    }
    const username = msg.username.trim();
    if (!username) {
      send({
        type: "auth.result",
        id: msg.id,
        ok: false,
        error: "请输入用户名",
      });
      return;
    }
    try {
      const token = await devLoginMobile(serverOrigin, username);
      if (disposed) return;
      await persistLogin(serverOrigin, epoch, token);
      if (disposed) return;
      send({ type: "auth.result", id: msg.id, ok: true });
    } catch (err) {
      if (disposed) return;
      send({
        type: "auth.result",
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : "登录失败，请稍后再试",
      });
    }
  };

  const handleCallEnd = async (id: string, kind: "hangUp" | "leave"): Promise<void> => {
    activeCallSessionId += 1;
    callStartAbort?.abort();
    callStartAbort = null;

    const current = activeCall;
    activeCall = null;
    if (current) {
      try {
        if (kind === "hangUp") {
          await current.hangUp();
        } else {
          await current.leave();
        }
      } catch {
        // Ignore teardown failures during hangup/leave.
      }
    }
    send({ type: "call.done", id });
  };

  const handleRuntimeSetMode = async (
    msg: Extract<WebToNativeMessage, { type: "runtime.setMode" }>,
  ): Promise<void> => {
    if (msg.mode === "remote") {
      const checked = validateServerOrigin(msg.serverUrl ?? "");
      if (!checked.ok) {
        send({ type: "api.error", id: msg.id, message: checked.reason });
        return;
      }
      abortAllInflightRequests();
      try {
        await setActiveServerOrigin(checked.origin);
        await switchAppModeWithReset("remote");
        send({
          type: "runtime.mode",
          id: msg.id,
          mode: "remote",
          serverUrl: checked.origin,
        });
      } catch (err) {
        send({
          type: "api.error",
          id: msg.id,
          message: err instanceof Error ? err.message : "切换远程模式失败",
        });
      }
      return;
    }

    abortAllInflightRequests();
    try {
      await switchAppModeWithReset("local");
      send({
        type: "runtime.mode",
        id: msg.id,
        mode: "local",
        serverUrl: getActiveServerOrigin(),
      });
    } catch (err) {
      send({
        type: "api.error",
        id: msg.id,
        message: err instanceof Error ? err.message : "切换本地模式失败",
      });
    }
  };

  const dispatch = (msg: WebToNativeMessage): void => {
    switch (msg.type) {
      case "api.request":
        void handleApiRequest(msg);
        return;

      case "api.abort": {
        const entry = inflight.get(msg.id);
        if (entry) {
          inflight.delete(msg.id);
          try {
            entry.cancelSse?.();
          } catch {
            // Ignore cancel errors.
          }
          try {
            entry.controller.abort();
          } catch {
            // Ignore abort errors.
          }
        }
        return;
      }

      case "call.start":
        void handleCallStart(msg);
        return;

      case "call.sendText":
        activeCall?.sendText(msg.text);
        return;

      case "call.setTextOnly":
        activeCall?.setTextOnly(msg.textOnly);
        return;

      case "call.setMicEnabled":
        activeCall?.setMicEnabled(msg.enabled);
        return;

      case "call.switchMic":
        void handleCallSwitchMic(msg);
        return;

      case "call.hangUp":
        void handleCallEnd(msg.id, "hangUp");
        return;

      case "call.leave":
        void handleCallEnd(msg.id, "leave");
        return;

      case "readAloud.read": {
        const controller = ensureReadAloudController(msg.userId);
        trackedReadAloudKeys.add(readAloudKey(msg.said));
        controller.read(msg.said);
        pushReadAloudDiffs();
        return;
      }

      case "readAloud.toggle": {
        const controller = readAloudController;
        if (!controller) return;
        trackedReadAloudKeys.add(msg.key);
        controller.toggle(msg.key);
        pushReadAloudDiffs();
        return;
      }

      case "readAloud.stop":
        readAloudController?.stop();
        pushReadAloudDiffs();
        return;

      case "readAloud.forget":
        readAloudController?.forget(msg.conversationId);
        pushReadAloudDiffs();
        return;

      case "ownKeys.sync":
        if ((msg.serverOrigin ?? null) !== (getAppMode() === "remote" ? getActiveServerOrigin() : null)) return;
        void syncWebOwnKeysToNativeStorage(msg.ownKeys, {
          userId: msg.userId,
          mode: getAppMode(),
          serverOrigin: getActiveServerOrigin(),
        }).catch(() => {});
        return;

      case "enhancementKeys.sync":
        try {
          void Promise.resolve(setLocalEnhancementKeys(msg.keys)).catch(() => {});
        } catch {
          // Ignore sync errors if storage is not ready yet.
        }
        return;

      case "assetSource.sync":
        try {
          void Promise.resolve(setLocalAssetSourceUrl(msg.url)).catch(() => {});
        } catch {
          // Ignore sync errors if storage is not ready or URL is invalid.
        }
        return;

      case "runtime.getMode":
        send({
          type: "runtime.mode",
          id: msg.id,
          mode: getAppMode(),
          serverUrl: getActiveServerOrigin(),
        });
        return;

      case "runtime.setMode":
        void handleRuntimeSetMode(msg);
        return;

      case "asset.read":
        void resolveAssetDataUri(msg.bundleUrl)
          .catch(() => null)
          .then((dataUri) => {
            send({ type: "asset.data", id: msg.id, dataUri });
          });
        return;

      case "native.openUrl": {
        const safeUrl = parseSafeExternalUrl(msg.url);
        if (safeUrl) {
          void openUrl(safeUrl).catch(() => {});
        }
        return;
      }

      case "native.shareImage":
        void shareImage(msg.filename, msg.base64).catch(() => {});
        return;

      case "native.saveDownload":
        void handleSaveDownload(msg);
        return;

      case "audio.transcodeOgg":
        void transcodeOggToDataUri(msg.url)
          .then((dataUri) => {
            send({ type: "audio.transcoded", id: msg.id, dataUri });
          })
          .catch((err: unknown) => {
            send({
              type: "audio.transcoded",
              id: msg.id,
              dataUri: null,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;

      case "packs.pickAndImport":
        void pickAndImportLocalPack({
          kind: msg.kind,
          onProgress: (percent, phase, detail) => {
            send({
              type: "packs.importProgress",
              id: msg.id,
              percent,
              phase,
              detail,
            });
          },
        })
          .then((outcome) => {
            if (outcome.canceled) {
              send({ type: "packs.importResult", id: msg.id, ok: true, canceled: true });
            } else {
              send({
                type: "packs.importResult",
                id: msg.id,
                ok: true,
                canceled: false,
                result: outcome.result,
              });
            }
          })
          .catch((err: unknown) => {
            send({
              type: "packs.importResult",
              id: msg.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;

      case "auth.startOAuth":
        void handleAuthStartOAuth(msg);
        return;

      case "auth.devLogin":
        void handleAuthDevLogin(msg);
        return;
    }
  };

  const cleanupActiveSessions = (): void => {
    abortAllInflightRequests();

    activeCallSessionId += 1;
    callStartAbort?.abort();
    callStartAbort = null;
    const call = activeCall;
    activeCall = null;
    if (call) {
      void call.leave().catch(() => {});
    }

    unsubscribeReadAloud?.();
    unsubscribeReadAloud = null;
    readAloudController?.dispose();
    readAloudController = null;
    readAloudUserId = null;
    trackedReadAloudKeys.clear();
    lastReadAloudSnapshots.clear();
  };

  return {
    handleMessage(raw: string | WebToNativeMessage): void {
      if (disposed) return;
      let parsed: unknown = raw;
      if (typeof raw === "string") {
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof (parsed as { type?: unknown }).type !== "string"
      ) {
        return;
      }
      dispatch(parsed as WebToNativeMessage);
    },

    reset(): void {
      if (disposed) return;
      cleanupActiveSessions();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      cleanupActiveSessions();
    },
  };
}
