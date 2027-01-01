// Bidirectional bridge client aligned 1:1 with `mobile/src/bridge/protocol.ts`.
// Automatically detects React Native WebView vs desktop browser preview mode.

import {
  NATIVE_BRIDGE_CALLBACK,
  type LocalEnhancementKeys,
  type LocalPackImportResult,
  type LocalPackKind,
  type NativeToWebMessage,
  type RuntimeModeKind,
  type RuntimeModeSnapshot,
  type WebToNativeMessage,
} from "@mobile/bridge/protocol";

export type {
  LocalEnhancementKeys,
  NativeToWebMessage,
  RuntimeModeKind,
  RuntimeModeSnapshot,
  WebToNativeMessage,
};

interface ReactNativeWebViewHandle {
  postMessage(message: string): void;
}

type NativeMessageListener = (msg: NativeToWebMessage) => void;
type RuntimeModeListener = (snapshot: RuntimeModeSnapshot) => void;
type UserIdListener = (userId: string) => void;

const listeners = new Set<NativeMessageListener>();
const runtimeModeListeners = new Set<RuntimeModeListener>();
const userIdListeners = new Set<UserIdListener>();
const assetCache = new Map<string, string | null>();
const inflightAssets = new Map<string, Promise<string | null>>();
const oggCache = new Map<string, string | null>();
const inflightOgg = new Map<string, Promise<string | null>>();
const pendingAccountDeleteIds = new Set<string>();

const LOCAL_ENHANCEMENT_KEYS_STORAGE_KEY = "eidolon.enhancementKeys.local";
const LOCAL_ASSET_SOURCE_STORAGE_KEY = "eidolon.assetSourceUrl.local";

function clearLocalAccountExtrasInStorage(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(LOCAL_ENHANCEMENT_KEYS_STORAGE_KEY);
    localStorage.removeItem(LOCAL_ASSET_SOURCE_STORAGE_KEY);
  } catch {
    // Ignore storage access errors in restricted webviews.
  }
}

let reqSeq = 0;
let bridgeInstalled = false;
let currentUserId = "local";
let cachedRuntimeMode: RuntimeModeSnapshot | null = null;

function getRNWebView(): ReactNativeWebViewHandle | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { ReactNativeWebView?: ReactNativeWebViewHandle }).ReactNativeWebView;
  return candidate && typeof candidate.postMessage === "function" ? candidate : null;
}

/** Whether the shell is currently hosted inside React Native WebView. */
export function isNativeWebView(): boolean {
  return getRNWebView() !== null;
}

export function nextRequestId(prefix = "req"): string {
  reqSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${reqSeq}`;
}

export function getCurrentUserId(): string {
  return currentUserId;
}

export function setCurrentUserId(userId: string): void {
  const trimmed = userId?.trim();
  if (!trimmed || trimmed === currentUserId) return;
  currentUserId = trimmed;
  for (const listener of Array.from(userIdListeners)) {
    try {
      listener(currentUserId);
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function onCurrentUserIdChange(listener: UserIdListener): () => void {
  userIdListeners.add(listener);
  return () => {
    userIdListeners.delete(listener);
  };
}

export function getCachedRuntimeMode(): RuntimeModeSnapshot | null {
  return cachedRuntimeMode;
}

export function subscribeRuntimeMode(listener: RuntimeModeListener): () => void {
  ensureBridgeInstalled();
  runtimeModeListeners.add(listener);
  return () => {
    runtimeModeListeners.delete(listener);
  };
}

function updateCachedRuntimeMode(next: RuntimeModeSnapshot): void {
  const prev = cachedRuntimeMode;
  cachedRuntimeMode = next;
  const switchedContext =
    prev !== null && (prev.mode !== next.mode || prev.serverUrl !== next.serverUrl);
  if (next.mode === "local") {
    setCurrentUserId("local");
  } else if (switchedContext) {
    // Wait for the new remote server's `/api/account` before syncing any remote ownKeys.
    setCurrentUserId("local");
  }
  for (const listener of Array.from(runtimeModeListeners)) {
    try {
      listener(next);
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function dispatchNativeMessage(raw: unknown): void {
  let msg: unknown = raw;
  if (typeof raw === "string") {
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
  }
  if (!msg || typeof msg !== "object" || typeof (msg as { type?: unknown }).type !== "string") {
    return;
  }
  const typed = msg as NativeToWebMessage;
  if (typed.type === "runtime.mode") {
    updateCachedRuntimeMode({ mode: typed.mode, serverUrl: typed.serverUrl });
  } else if (typed.type === "api.response" && pendingAccountDeleteIds.delete(typed.id)) {
    if (typed.status === 204 && typed.localAccountDeleted) {
      clearLocalAccountExtrasInStorage();
    }
  } else if (typed.type === "api.error") {
    pendingAccountDeleteIds.delete(typed.id);
  }
  for (const listener of Array.from(listeners)) {
    try {
      listener(typed);
    } catch {
      // Isolate individual subscriber errors so other listeners still receive messages.
    }
  }
}

/** Registers the global callback invoked by React Native's `injectJavaScript`. Safe to call multiple times. */
export function ensureBridgeInstalled(): void {
  if (bridgeInstalled || typeof window === "undefined") return;
  bridgeInstalled = true;
  (window as unknown as Record<string, unknown>)[NATIVE_BRIDGE_CALLBACK] = (msg: unknown) => {
    dispatchNativeMessage(msg);
  };
}

/** Sends a structured message to the React Native host. Returns false when not inside WebView. */
export function postToNative(msg: WebToNativeMessage): boolean {
  ensureBridgeInstalled();
  const webview = getRNWebView();
  if (!webview) return false;
  if (
    msg.type === "api.request" &&
    msg.method.toUpperCase() === "POST" &&
    (msg.path.split("?")[0] ?? msg.path) === "/api/account/delete"
  ) {
    pendingAccountDeleteIds.add(msg.id);
  } else if (msg.type === "api.abort") {
    pendingAccountDeleteIds.delete(msg.id);
  }
  webview.postMessage(JSON.stringify(msg));
  return true;
}

/** Subscribes to all incoming messages from the React Native host. */
export function onNativeMessage(listener: NativeMessageListener): () => void {
  ensureBridgeInstalled();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Subscribes to incoming messages matching a specific `type`. */
export function onNativeMessageType<T extends NativeToWebMessage["type"]>(
  type: T,
  listener: (msg: Extract<NativeToWebMessage, { type: T }>) => void,
): () => void {
  return onNativeMessage((msg) => {
    if (msg.type === type) {
      listener(msg as Extract<NativeToWebMessage, { type: T }>);
    }
  });
}

/** Queries the current runtime mode (local vs remote) from the native host. */
export function getRuntimeMode(): Promise<RuntimeModeSnapshot> {
  if (!isNativeWebView()) {
    return Promise.resolve({ mode: "local", serverUrl: null });
  }
  const id = nextRequestId("mode");
  return new Promise<RuntimeModeSnapshot>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("获取运行模式超时"));
    }, 8000);
    const off = onNativeMessage((msg) => {
      if (msg.type === "runtime.mode" && msg.id === id) {
        clearTimeout(timer);
        off();
        resolve({ mode: msg.mode, serverUrl: msg.serverUrl });
      } else if (msg.type === "api.error" && msg.id === id) {
        clearTimeout(timer);
        off();
        reject(new Error(msg.message));
      }
    });
    postToNative({ type: "runtime.getMode", id });
  });
}

/** Updates the runtime mode (local vs remote server URL) on the native host. */
export function setRuntimeMode(
  mode: RuntimeModeKind,
  serverUrl?: string | null,
): Promise<RuntimeModeSnapshot> {
  if (!isNativeWebView()) {
    return Promise.resolve({ mode, serverUrl: serverUrl ?? null });
  }
  const id = nextRequestId("setmode");
  return new Promise<RuntimeModeSnapshot>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("切换运行模式超时"));
    }, 10000);
    const off = onNativeMessage((msg) => {
      if (msg.type === "runtime.mode" && msg.id === id) {
        clearTimeout(timer);
        off();
        resolve({ mode: msg.mode, serverUrl: msg.serverUrl });
      } else if (msg.type === "api.error" && msg.id === id) {
        clearTimeout(timer);
        off();
        reject(new Error(msg.message));
      }
    });
    postToNative({ type: "runtime.setMode", id, mode, serverUrl: serverUrl ?? null });
  });
}

/** Resolves a `bundle://...` asset into a data URI via the native host, with in-memory memoization. */
export function readBundledAsset(bundleUrl: string): Promise<string | null> {
  if (!isNativeWebView()) {
    if (bundleUrl.startsWith("bundle://")) {
      return Promise.resolve(`/bundled/${bundleUrl.slice("bundle://".length)}`);
    }
    return Promise.resolve(bundleUrl);
  }
  if (assetCache.has(bundleUrl)) {
    return Promise.resolve(assetCache.get(bundleUrl) ?? null);
  }
  const pending = inflightAssets.get(bundleUrl);
  if (pending) return pending;

  const id = nextRequestId("asset");
  const promise = new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => {
      off();
      inflightAssets.delete(bundleUrl);
      resolve(null);
    }, 10000);
    const off = onNativeMessageType("asset.data", (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      off();
      inflightAssets.delete(bundleUrl);
      assetCache.set(bundleUrl, msg.dataUri);
      resolve(msg.dataUri);
    });
    postToNative({ type: "asset.read", id, bundleUrl });
  });

  inflightAssets.set(bundleUrl, promise);
  return promise;
}

/** Starts native PKCE S256 system-browser OAuth against the active self-hosted server. */
export function startNativeOAuth(
  provider: "github" | "google",
  invite?: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!isNativeWebView()) {
    return Promise.resolve({ ok: false, error: "Not inside native WebView" });
  }
  const id = nextRequestId("oauth");
  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve({ ok: false, error: "登录超时，请重试" });
    }, 300_000);
    const off = onNativeMessageType("auth.result", (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      off();
      resolve({ ok: msg.ok, ...(msg.error ? { error: msg.error } : {}) });
    });
    postToNative({
      type: "auth.startOAuth",
      id,
      provider,
      ...(invite ? { invite } : {}),
    });
  });
}

/** Signs in with a development username on the active self-hosted server via native Bearer auth. */
export function devLoginNative(
  username: string,
  invite?: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!isNativeWebView()) {
    return Promise.resolve({ ok: false, error: "Not inside native WebView" });
  }
  const id = nextRequestId("devlogin");
  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve({ ok: false, error: "登录超时，请重试" });
    }, 30_000);
    const off = onNativeMessageType("auth.result", (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      off();
      resolve({ ok: msg.ok, ...(msg.error ? { error: msg.error } : {}) });
    });
    postToNative({
      type: "auth.devLogin",
      id,
      username,
      ...(invite ? { invite } : {}),
    });
  });
}

/** Opens an external URL in the native browser when running inside WebView. */
export function openNativeUrl(url: string): boolean {
  return postToNative({ type: "native.openUrl", url });
}

/** Shares a base64-encoded image through the native share sheet. */
export function shareNativeImage(filename: string, base64: string): boolean {
  return postToNative({ type: "native.shareImage", filename, base64 });
}

/** Syncs optional local enhancement keys (`judge` / `embedding` / `rerank`) to the native vault. */
export function syncEnhancementKeys(keys: LocalEnhancementKeys): boolean {
  return postToNative({ type: "enhancementKeys.sync", keys });
}

/** Syncs optional external static asset source URL to the native vault. */
export function syncAssetSourceUrl(url: string | null): boolean {
  return postToNative({ type: "assetSource.sync", url });
}

/** Triggers a native download & system share/save flow for a binary API endpoint inside WebView. */
export function saveNativeDownload(
  path: string,
  filename?: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!isNativeWebView()) {
    return Promise.resolve({ ok: false, error: "Not inside native WebView" });
  }
  const id = nextRequestId("dl");
  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve({ ok: false, error: "导出数据包超时" });
    }, 60_000);
    const off = onNativeMessageType("native.downloadResult", (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      off();
      resolve({ ok: msg.ok, ...(msg.error ? { error: msg.error } : {}) });
    });
    postToNative({
      type: "native.saveDownload",
      id,
      path,
      ...(filename ? { filename } : {}),
    });
  });
}

/**
 * Transcodes an Ogg Vorbis audio URL to a `data:audio/wav;base64,...` URI via native
 * `react-native-audio-api` (used on iOS WKWebView where native Ogg Vorbis playback is missing).
 */
export function transcodeNativeOgg(url: string): Promise<string | null> {
  if (!isNativeWebView()) {
    return Promise.resolve(null);
  }
  const trimmed = url.trim();
  if (!trimmed) return Promise.resolve(null);
  if (oggCache.has(trimmed)) {
    return Promise.resolve(oggCache.get(trimmed) ?? null);
  }
  const pending = inflightOgg.get(trimmed);
  if (pending) return pending;

  const id = nextRequestId("ogg");
  const promise = new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => {
      off();
      inflightOgg.delete(trimmed);
      resolve(null);
    }, 30_000);
    const off = onNativeMessageType("audio.transcoded", (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      off();
      inflightOgg.delete(trimmed);
      if (msg.dataUri) {
        oggCache.set(trimmed, msg.dataUri);
      }
      resolve(msg.dataUri);
    });
    postToNative({ type: "audio.transcodeOgg", id, url: trimmed });
  });

  inflightOgg.set(trimmed, promise);
  return promise;
}

/**
 * Opens the native OS file picker (`expo-file-system` `File.pickFileAsync`) and installs
 * a local `.zip` or `.sqlite` pack directly on disk without tunneling bytes over WebView IPC.
 */
export function pickAndImportNativePack(opts?: {
  kind?: LocalPackKind;
  onProgress?: (percent: number, phase: "picking" | "installing", detail?: string) => void;
}): Promise<{ canceled: true } | { canceled: false; result: LocalPackImportResult }> {
  if (!isNativeWebView()) {
    return Promise.reject(new Error("Not inside native WebView"));
  }
  const id = nextRequestId("pack");
  return new Promise((resolve, reject) => {
    const offProgress = onNativeMessageType("packs.importProgress", (msg) => {
      if (msg.id !== id) return;
      opts?.onProgress?.(msg.percent, msg.phase, msg.detail);
    });
    const offResult = onNativeMessageType("packs.importResult", (msg) => {
      if (msg.id !== id) return;
      offProgress();
      offResult();
      if (!msg.ok) {
        reject(new Error(msg.error || "导入素材包失败"));
        return;
      }
      if (msg.canceled || !msg.result) {
        resolve({ canceled: true });
        return;
      }
      resolve({ canceled: false, result: msg.result });
    });
    postToNative({
      type: "packs.pickAndImport",
      id,
      ...(opts?.kind ? { kind: opts.kind } : {}),
    });
  });
}
