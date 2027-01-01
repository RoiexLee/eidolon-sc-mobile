import { describe, expect, it, vi } from "vitest";

const rnMocks = vi.hoisted(() => ({
  platformOS: "ios" as "ios" | "android",
  shareSpy: vi.fn(async () => ({ action: "sharedAction" })),
  openUrlSpy: vi.fn(async () => {}),
  canPreviewResult: false,
  previewSpy: vi.fn(async () => {}),
  writtenCacheFiles: [] as Array<{ uri: string; bytes: Uint8Array }>,
}));

vi.mock("react-native", () => ({
  Linking: { openURL: rnMocks.openUrlSpy },
  Platform: {
    get OS() {
      return rnMocks.platformOS;
    },
  },
  Share: { share: rnMocks.shareSpy },
}));
vi.mock("expo-file-system", () => ({
  Directory: {
    pickDirectoryAsync: vi.fn(async () => null),
  },
  File: class MockFile {
    uri: string;
    constructor(base: string, name: string) {
      this.uri = `file://${base}/${name}`;
    }
    create() {}
    async write(bytes: Uint8Array) {
      rnMocks.writtenCacheFiles.push({ uri: this.uri, bytes });
    }
    async canPreview() {
      return rnMocks.canPreviewResult;
    }
    async preview() {
      await rnMocks.previewSpy();
    }
  },
  Paths: { cache: "/tmp" },
}));
vi.mock("@mobile/adapters/apiTransport.native", () => ({
  api: vi.fn(),
  readServerSentEvents: vi.fn(),
}));
vi.mock("@mobile/adapters/call.native", () => ({
  startCall: vi.fn(),
}));
vi.mock("@mobile/adapters/mobileApi", () => ({
  startMobileOAuth: vi.fn(),
  devLoginMobile: vi.fn(),
}));
vi.mock("@mobile/adapters/readAloud.native", () => ({
  createNativeReadAloudController: vi.fn(),
  readAloudKey: (said: { conversationId: string; kind: string; id: number }) =>
    `${said.conversationId}/${said.kind}/${said.id}`,
}));
vi.mock("@mobile/runtime/engineContainer", () => ({
  handleLocalApiRequest: vi.fn(),
  pickAndImportLocalPackNative: vi.fn(),
  switchAppModeWithReset: vi.fn(),
}));
vi.mock("@mobile/runtime/storage", () => ({
  clearLocalEnhancementKeys: vi.fn(),
  getAppMode: vi.fn(() => "local"),
  getActiveServerOrigin: vi.fn(() => null),
  setActiveBearerToken: vi.fn(async () => {}),
  setActiveServerOrigin: vi.fn(),
  setLocalAssetSourceUrl: vi.fn(),
  setLocalEnhancementKeys: vi.fn(),
  syncWebOwnKeysToNativeStorage: vi.fn(),
}));
vi.mock("@mobile/bridge/assetResolver", () => ({
  resolveAssetDataUri: vi.fn(async () => null),
}));

import { ApiError, type CallEvent } from "@/lib/api";
import { MicUnavailable } from "@/lib/callEnd";
import type { Call, CallHandlers } from "@mobile/adapters/callPlatform";
import type { NativeReadAloudController, ReadAloudState } from "@mobile/adapters/readAloud.native";
import { createNativeBridgeHost, parseSafeExternalUrl } from "@mobile/bridge/host";
import type { NativeToWebMessage } from "@mobile/bridge/protocol";
import { LOCAL_SSE_STREAM, type LocalTransportResponse } from "@mobile/engine/router/sseSymbol";
import type { AppMode } from "@mobile/runtime/storage";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

function makeJsonResponse(status: number, body: unknown): LocalTransportResponse {
  const serialized = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
    async json() {
      return JSON.parse(serialized);
    },
    async text() {
      return serialized;
    },
    async arrayBuffer() {
      return new TextEncoder().encode(serialized).buffer;
    },
  };
}

function makeBinaryResponse(bytes: Uint8Array, contentType = "audio/mpeg"): LocalTransportResponse {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers({ "content-type": contentType }),
    async json() {
      throw new Error("binary");
    },
    async text() {
      return "";
    },
    async arrayBuffer() {
      return bytes.slice().buffer;
    },
  };
}

function makeNoContentResponse(): LocalTransportResponse {
  return {
    ok: true,
    status: 204,
    statusText: "No Content",
    headers: new Headers(),
    async json() {
      return null;
    },
    async text() {
      return "";
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

describe("NativeBridgeHost", () => {
  it("handles JSON, 204, and binary api.request messages", async () => {
    const sent: NativeToWebMessage[] = [];
    const handleLocalApiRequest = vi.fn(async (path: string) => {
      if (path === "/api/account") return makeJsonResponse(200, { id: "local", name: "制作人" });
      if (path === "/api/auth/logout") return makeNoContentResponse();
      if (path === "/api/conversations/c1/messages/1/read-aloud") {
        return makeBinaryResponse(new Uint8Array([0x49, 0x44, 0x33]), "audio/mpeg");
      }
      return makeJsonResponse(404, { detail: "not found" });
    });

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "local",
      handleLocalApiRequest,
    });

    host.handleMessage({
      type: "api.request",
      id: "req_json",
      path: "/api/account",
      method: "GET",
      headers: { "x-timezone": "Asia/Shanghai" },
    });
    host.handleMessage({
      type: "api.request",
      id: "req_204",
      path: "/api/auth/logout",
      method: "POST",
      headers: {},
    });
    host.handleMessage({
      type: "api.request",
      id: "req_bin",
      path: "/api/conversations/c1/messages/1/read-aloud",
      method: "POST",
      headers: {},
      binary: true,
    });

    await flushMicrotasks();

    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "api.response",
        id: "req_json",
        status: 200,
        bodyText: JSON.stringify({ id: "local", name: "制作人" }),
      }),
    );
    expect(sent).toContainEqual({
      type: "api.response",
      id: "req_204",
      status: 204,
      headers: {},
    });
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "api.response",
        id: "req_bin",
        status: 200,
        bodyBase64: "SUQz",
      }),
    );

    host.dispose();
  });

  it("streams local SSE events and supports mid-stream api.abort", async () => {
    const sent: NativeToWebMessage[] = [];
    let aborted = false;
    let releaseSecondEvent: (() => void) | null = null;

    const handleLocalApiRequest = vi.fn(async () => {
      async function* stream() {
        yield { type: "delta", text: "おはよう" };
        await new Promise<void>((resolve) => {
          releaseSecondEvent = resolve;
        });
        if (!aborted) {
          yield { type: "done", message: { id: 1 } };
        }
      }

      const res: LocalTransportResponse = {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "content-type": "text/event-stream; charset=utf-8" }),
        async json() {
          throw new Error("sse");
        },
        async text() {
          return "";
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
        [LOCAL_SSE_STREAM]: {
          stream: stream(),
          abort: () => {
            aborted = true;
            releaseSecondEvent?.();
          },
        },
      };
      return res;
    });

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "local",
      handleLocalApiRequest,
    });

    host.handleMessage({
      type: "api.request",
      id: "sse_1",
      path: "/api/conversations/c1/turns",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "早安" }),
      stream: true,
    });

    await flushMicrotasks();
    expect(sent).toEqual([
      expect.objectContaining({ type: "api.sse.open", id: "sse_1", status: 200 }),
      { type: "api.sse.event", id: "sse_1", event: { type: "delta", text: "おはよう" } },
    ]);

    host.handleMessage({ type: "api.abort", id: "sse_1" });
    await flushMicrotasks();

    expect(aborted).toBe(true);
    expect(sent.find((m) => m.type === "api.sse.end")).toBeUndefined();
    expect(sent.filter((m) => m.type === "api.sse.event")).toHaveLength(1);

    host.dispose();
  });

  it("delivers full SSE lifecycle (open -> events -> end) and non-stream error refusals", async () => {
    const sent: NativeToWebMessage[] = [];
    let callCount = 0;

    const handleLocalApiRequest = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        async function* stream() {
          yield { type: "delta", text: "hi" };
          yield { type: "done", message: { id: 2 } };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Headers({ "content-type": "text/event-stream" }),
          async json() {
            throw new Error("sse");
          },
          async text() {
            return "";
          },
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
          [LOCAL_SSE_STREAM]: { stream: stream(), abort: () => {} },
        } satisfies LocalTransportResponse;
      }
      return makeJsonResponse(422, { detail: "请先填写 API Key", code: "own_key" });
    });

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "local",
      handleLocalApiRequest,
    });

    host.handleMessage({
      type: "api.request",
      id: "sse_ok",
      path: "/api/conversations/c1/turns",
      method: "POST",
      headers: {},
      body: JSON.stringify({ text: "hello" }),
      stream: true,
    });
    host.handleMessage({
      type: "api.request",
      id: "sse_err",
      path: "/api/conversations/c1/turns",
      method: "POST",
      headers: {},
      body: JSON.stringify({ text: "hello" }),
      stream: true,
    });

    await flushMicrotasks();

    expect(sent).toContainEqual(expect.objectContaining({ type: "api.sse.open", id: "sse_ok" }));
    expect(sent).toContainEqual({ type: "api.sse.event", id: "sse_ok", event: { type: "delta", text: "hi" } });
    expect(sent).toContainEqual({ type: "api.sse.event", id: "sse_ok", event: { type: "done", message: { id: 2 } } });
    expect(sent).toContainEqual({ type: "api.sse.end", id: "sse_ok" });
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "api.response",
        id: "sse_err",
        status: 422,
        bodyText: JSON.stringify({ detail: "请先填写 API Key", code: "own_key" }),
      }),
    );

    host.dispose();
  });

  it("handles ownKeys.sync and runtime.getMode / runtime.setMode (rejecting invalid URLs and aborting inflight)", async () => {
    const sent: NativeToWebMessage[] = [];
    let currentMode: AppMode = "local";
    let currentOrigin: string | null = null;
    const syncOwnKeys = vi.fn(async () => {});
    const setOrigin = vi.fn(async (origin: string) => {
      currentOrigin = origin;
    });
    const switchMode = vi.fn(async (next: AppMode) => {
      currentMode = next;
    });

    let inflightAborted = false;
    const handleLocalApiRequest = vi.fn(
      (_path: string, init?: RequestInit) =>
        new Promise<LocalTransportResponse>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            inflightAborted = true;
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        }),
    );

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => currentMode,
      getActiveServerOrigin: () => currentOrigin,
      setActiveServerOrigin: setOrigin,
      switchAppModeWithReset: switchMode,
      syncWebOwnKeysToNativeStorage: syncOwnKeys,
      handleLocalApiRequest,
    });

    const ownKeysPayload = {
      llm: {
        protocol: "chat-completions" as const,
        base_url: "https://api.openai.com/v1",
        api_key: "sk-test",
        model: "gpt-4.1-mini",
      },
    };
    host.handleMessage({ type: "ownKeys.sync", userId: "local", ownKeys: ownKeysPayload });
    host.handleMessage({ type: "runtime.getMode", id: "m0" });

    // Start an in-flight request that should be aborted upon valid mode switch.
    host.handleMessage({
      type: "api.request",
      id: "hang_1",
      path: "/api/conversations/latest",
      method: "GET",
      headers: {},
    });

    // Reject public cleartext HTTP and javascript: URLs without touching mode.
    host.handleMessage({
      type: "runtime.setMode",
      id: "m_bad_http",
      mode: "remote",
      serverUrl: "http://example.com",
    });
    host.handleMessage({
      type: "runtime.setMode",
      id: "m_bad_js",
      mode: "remote",
      serverUrl: "javascript:alert(1)",
    });

    await flushMicrotasks();
    expect(syncOwnKeys).toHaveBeenCalledWith(ownKeysPayload, {
      userId: "local",
      mode: "local",
      serverOrigin: null,
    });
    expect(sent).toContainEqual({ type: "runtime.mode", id: "m0", mode: "local", serverUrl: null });
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "api.error",
        id: "m_bad_http",
        message: expect.stringContaining("HTTPS"),
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "api.error",
        id: "m_bad_js",
      }),
    );
    expect(inflightAborted).toBe(false);

    // Valid HTTPS server URL succeeds and aborts the in-flight request.
    host.handleMessage({
      type: "runtime.setMode",
      id: "m_ok",
      mode: "remote",
      serverUrl: "https://eidolon.example.com/some/path",
    });
    await flushMicrotasks();

    expect(inflightAborted).toBe(true);
    expect(setOrigin).toHaveBeenCalledWith("https://eidolon.example.com");
    expect(switchMode).toHaveBeenCalledWith("remote");
    expect(sent).toContainEqual({
      type: "runtime.mode",
      id: "m_ok",
      mode: "remote",
      serverUrl: "https://eidolon.example.com",
    });

    host.dispose();
  });

  it("bridges call.start (syncing ownKeys first), live call events, controls, hangUp, and start errors", async () => {
    const sent: NativeToWebMessage[] = [];
    const order: string[] = [];
    let capturedHandlers: CallHandlers | null = null;

    const sendTextSpy = vi.fn();
    const setTextOnlySpy = vi.fn();
    const setMicEnabledSpy = vi.fn();
    const hangUpSpy = vi.fn(async () => {});
    const leaveSpy = vi.fn(async () => {});

    const syncOwnKeys = vi.fn(async () => {
      order.push("syncOwnKeys");
    });

    const startCall = vi.fn(async (convId: string, _prefs, handlers: CallHandlers): Promise<Call> => {
      order.push(`startCall:${convId}`);
      if (convId === "fail_mic") throw new MicUnavailable("麦克风不可用");
      if (convId === "fail_api") {
        throw new ApiError("次数已用完", 429, { code: "rate_limit", retryAt: "2026-12-30T10:00:00Z" });
      }
      capturedHandlers = handlers;
      handlers.onMicOpen();
      return {
        maxSeconds: 600,
        exempt: true,
        mic: { id: "default-mic", fellBack: false },
        sendText: sendTextSpy,
        setTextOnly: setTextOnlySpy,
        setMicEnabled: setMicEnabledSpy,
        switchMic: async () => ({ id: "default-mic", fellBack: false }),
        hangUp: hangUpSpy,
        leave: leaveSpy,
      };
    });

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      syncWebOwnKeysToNativeStorage: syncOwnKeys,
      startCall,
    });

    host.handleMessage({
      type: "call.start",
      id: "call_1",
      conversationId: "conv_mano",
      preferences: { muted: false, quality: "high", micId: "", phoneTexture: false },
      userId: "local",
      ownKeys: { tts: { api_key: "fish-key" } },
    });

    await flushMicrotasks();

    expect(order).toEqual(["syncOwnKeys", "startCall:conv_mano"]);
    expect(sent).toContainEqual({ type: "call.micOpen" });
    expect(sent).toContainEqual({
      type: "call.started",
      id: "call_1",
      maxSeconds: 600,
      exempt: true,
      mic: { id: "default-mic", label: "" },
    });

    // Forward live events & controls
    const sampleEvent: CallEvent = { type: "bot-started-speaking" };
    capturedHandlers!.onEvent(sampleEvent);
    capturedHandlers!.onHearing("こんにちは");
    host.handleMessage({ type: "call.sendText", text: "你好" });
    host.handleMessage({ type: "call.setTextOnly", textOnly: true });
    host.handleMessage({ type: "call.setMicEnabled", enabled: false });

    expect(sent).toContainEqual({ type: "call.event", event: sampleEvent });
    expect(sent).toContainEqual({ type: "call.hearing", text: "こんにちは" });
    expect(sendTextSpy).toHaveBeenCalledWith("你好");
    expect(setTextOnlySpy).toHaveBeenCalledWith(true);
    expect(setMicEnabledSpy).toHaveBeenCalledWith(false);

    // Hang up returns call.done
    host.handleMessage({ type: "call.hangUp", id: "end_1" });
    await flushMicrotasks();
    expect(hangUpSpy).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual({ type: "call.done", id: "end_1" });

    // Error propagation for MicUnavailable & ApiError
    host.handleMessage({
      type: "call.start",
      id: "call_mic_err",
      conversationId: "fail_mic",
      preferences: { muted: false, quality: "high", micId: "", phoneTexture: false },
      userId: "local",
    });
    await flushMicrotasks();
    expect(sent).toContainEqual({
      type: "call.startError",
      id: "call_mic_err",
      message: "麦克风不可用",
      isMicUnavailable: true,
    });

    host.handleMessage({
      type: "call.start",
      id: "call_api_err",
      conversationId: "fail_api",
      preferences: { muted: false, quality: "high", micId: "", phoneTexture: false },
      userId: "local",
    });
    await flushMicrotasks();
    expect(sent).toContainEqual({
      type: "call.startError",
      id: "call_api_err",
      message: "次数已用完",
      status: 429,
      code: "rate_limit",
      retryAt: "2026-12-30T10:00:00Z",
    });

    host.dispose();
  });

  it("pushes readAloud.state updates, resolves assets, and blocks unsafe URL schemes", async () => {
    const sent: NativeToWebMessage[] = [];
    const openUrlSpy = vi.fn(async () => {});
    const resolveAsset = vi.fn(async (url: string) =>
      url === "bundle://gifts/cake.webp" ? "data:image/webp;base64,AAAA" : null,
    );

    const states = new Map<string, ReadAloudState>();
    const listeners = new Set<() => void>();
    const emit = () => listeners.forEach((l) => l());
    const disposeReadAloud = vi.fn();

    const fakeReadAloud: NativeReadAloudController = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getState: (k) => states.get(k),
      state: (k) => states.get(k),
      getPosition: () => 1.5,
      position: () => 1.5,
      playOrToggle: async () => {},
      read: (said) => {
        states.set(`${said.conversationId}/${said.kind}/${said.id}`, {
          status: "ready",
          peaks: [0.5],
          duration: 3,
          playing: true,
        });
        emit();
      },
      toggle: (key) => {
        const cur = states.get(key);
        if (cur?.status === "ready") {
          states.set(key, { ...cur, playing: !cur.playing });
          emit();
        }
      },
      stop: () => {
        for (const [k, v] of states.entries()) {
          if (v.status === "ready") states.set(k, { ...v, playing: false });
        }
        emit();
      },
      forget: (convId) => {
        for (const k of Array.from(states.keys())) {
          if (k.startsWith(`${convId}/`)) states.delete(k);
        }
        emit();
      },
      dispose: disposeReadAloud,
    };

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      createReadAloudController: () => fakeReadAloud,
      resolveAssetDataUri: resolveAsset,
      openUrl: openUrlSpy,
    });

    host.handleMessage({
      type: "readAloud.read",
      said: { conversationId: "c1", kind: "reply", id: 7 },
      userId: "local",
    });
    host.handleMessage({ type: "readAloud.toggle", key: "c1/reply/7" });
    host.handleMessage({ type: "readAloud.forget", conversationId: "c1" });

    host.handleMessage({ type: "asset.read", id: "a1", bundleUrl: "bundle://gifts/cake.webp" });
    host.handleMessage({ type: "asset.read", id: "a2", bundleUrl: "bundle://missing.png" });

    // native.openUrl scheme filtering
    host.handleMessage({ type: "native.openUrl", url: "https://github.com/example/repo" });
    host.handleMessage({ type: "native.openUrl", url: "http://192.168.1.10:3000" });
    host.handleMessage({ type: "native.openUrl", url: "javascript:alert(1)" });
    host.handleMessage({ type: "native.openUrl", url: "file:///etc/passwd" });
    host.handleMessage({ type: "native.openUrl", url: "data:text/html,<script>alert(1)</script>" });

    await flushMicrotasks();

    expect(sent).toContainEqual({
      type: "readAloud.state",
      key: "c1/reply/7",
      state: { status: "ready", peaks: [0.5], duration: 3, playing: true },
      position: 1.5,
    });
    expect(sent).toContainEqual({
      type: "readAloud.state",
      key: "c1/reply/7",
      state: { status: "ready", peaks: [0.5], duration: 3, playing: false },
      position: 1.5,
    });
    expect(sent).toContainEqual({
      type: "readAloud.state",
      key: "c1/reply/7",
      state: null,
      position: 0,
    });

    expect(sent).toContainEqual({
      type: "asset.data",
      id: "a1",
      dataUri: "data:image/webp;base64,AAAA",
    });
    expect(sent).toContainEqual({
      type: "asset.data",
      id: "a2",
      dataUri: null,
    });

    expect(openUrlSpy).toHaveBeenCalledTimes(2);
    expect(openUrlSpy).toHaveBeenNthCalledWith(1, "https://github.com/example/repo");
    expect(openUrlSpy).toHaveBeenNthCalledWith(2, "http://192.168.1.10:3000/");

    expect(parseSafeExternalUrl("javascript:void(0)")).toBeNull();
    expect(parseSafeExternalUrl("file:///tmp/a")).toBeNull();
    expect(parseSafeExternalUrl("https://eidolon.example.com")).toBe("https://eidolon.example.com/");

    host.dispose();
    expect(disposeReadAloud).toHaveBeenCalledTimes(1);
  });

  it("forwards enhancementKeys.sync messages to setLocalEnhancementKeys", async () => {
    const sent: NativeToWebMessage[] = [];
    const setEnhancementKeys = vi.fn();

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      setLocalEnhancementKeys: setEnhancementKeys,
    });

    const payload = {
      judge: {
        provider: "cloudflare" as const,
        apiKey: "cf-token",
        accountId: "acc-1",
        model: "@cf/meta/llama-3.1-8b-instruct",
      },
      embedding: {
        provider: "gemini" as const,
        apiKey: "gm-token",
        model: "gemini-embedding-2",
        dimensions: 1536,
      },
    };

    host.handleMessage({ type: "enhancementKeys.sync", keys: payload });
    await flushMicrotasks();

    expect(setEnhancementKeys).toHaveBeenCalledTimes(1);
    expect(setEnhancementKeys).toHaveBeenCalledWith(payload);

    host.dispose();
  });

  it("decodes bodyBase64 into Uint8Array on api.request and handles native.saveDownload", async () => {
    const sent: NativeToWebMessage[] = [];
    let receivedBody: unknown = null;
    const savedDownloads: Array<{ filename: string; bytes: Uint8Array }> = [];

    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]);
    const handleLocalApiRequest = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/account/data-package") && init?.method === "POST") {
        receivedBody = init.body;
        return makeJsonResponse(200, { conversations: 1, profile: true });
      }
      if (path === "/api/account/data-package?include=profile" && init?.method === "GET") {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Headers({
            "content-type": "application/zip",
            "content-disposition": 'attachment; filename="eidolon-data-package-2026-10-19.zip"',
          }),
          async json() {
            throw new Error("binary");
          },
          async text() {
            return "";
          },
          async arrayBuffer() {
            return zipBytes.slice().buffer;
          },
        } satisfies LocalTransportResponse;
      }
      if (path === "/api/account/data-package?include=bad") {
        return makeJsonResponse(422, { detail: "没有这一类：bad" });
      }
      return makeJsonResponse(404, { detail: "not found" });
    });

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "local",
      handleLocalApiRequest,
      saveDownloadFile: async (filename, bytes) => {
        savedDownloads.push({ filename, bytes });
      },
    });

    // 1. POST api.request with bodyBase64 ("UEsDBAI=" = [0x50, 0x4b, 0x03, 0x04, 0x02])
    host.handleMessage({
      type: "api.request",
      id: "req_import_zip",
      path: "/api/account/data-package?include=profile",
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: null,
      bodyBase64: "UEsDBAI=",
      binary: false,
    });

    // 2. native.saveDownload success
    host.handleMessage({
      type: "native.saveDownload",
      id: "dl_ok",
      path: "/api/account/data-package?include=profile",
    });

    // 3. native.saveDownload server refusal & unsafe path refusal
    host.handleMessage({
      type: "native.saveDownload",
      id: "dl_err",
      path: "/api/account/data-package?include=bad",
    });
    host.handleMessage({
      type: "native.saveDownload",
      id: "dl_unsafe",
      path: "javascript:alert(1)",
    });

    await flushMicrotasks();

    expect(receivedBody).toBeInstanceOf(Uint8Array);
    expect(Array.from(receivedBody as Uint8Array)).toEqual([0x50, 0x4b, 0x03, 0x04, 0x02]);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "api.response",
        id: "req_import_zip",
        status: 200,
      }),
    );

    expect(savedDownloads).toHaveLength(1);
    expect(savedDownloads[0].filename).toBe("eidolon-data-package-2026-10-19.zip");
    expect(Array.from(savedDownloads[0].bytes)).toEqual(Array.from(zipBytes));

    expect(sent).toContainEqual({ type: "native.downloadResult", id: "dl_ok", ok: true });
    expect(sent).toContainEqual({
      type: "native.downloadResult",
      id: "dl_err",
      ok: false,
      error: "没有这一类：bad",
    });
    expect(sent).toContainEqual({
      type: "native.downloadResult",
      id: "dl_unsafe",
      ok: false,
      error: "无效的下载路径",
    });

    host.dispose();
  });

  it("forwards assetSource.sync messages to setLocalAssetSourceUrl", async () => {
    const sent: NativeToWebMessage[] = [];
    const setAssetSource = vi.fn(async () => {});

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      setLocalAssetSourceUrl: setAssetSource,
    });

    host.handleMessage({
      type: "assetSource.sync",
      url: "http://localhost:9000/eidolon-stand",
    });
    host.handleMessage({
      type: "assetSource.sync",
      url: null,
    });

    await flushMicrotasks();

    expect(setAssetSource).toHaveBeenCalledTimes(2);
    expect(setAssetSource).toHaveBeenNthCalledWith(1, "http://localhost:9000/eidolon-stand");
    expect(setAssetSource).toHaveBeenNthCalledWith(2, null);

    host.dispose();
  });

  it("clears local enhancement keys and assetSourceUrl after local POST /api/account/delete returns 204", async () => {
    const sent: NativeToWebMessage[] = [];
    const clearEnhancementKeys = vi.fn();
    const setAssetSource = vi.fn(async () => {});

    const handleLocalApiRequest = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/account/delete" && init?.method === "POST") {
        const parsed = typeof init.body === "string" ? JSON.parse(init.body) : null;
        if (parsed?.confirm === true) return makeNoContentResponse();
        return makeJsonResponse(422, { detail: "需要确认" });
      }
      return makeJsonResponse(404, { detail: "not found" });
    });

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "local",
      handleLocalApiRequest,
      clearLocalEnhancementKeys: clearEnhancementKeys,
      setLocalAssetSourceUrl: setAssetSource,
    });

    // Rejected delete (422) must NOT clear local keys.
    host.handleMessage({
      type: "api.request",
      id: "del_refused",
      path: "/api/account/delete",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: false }),
    });
    await flushMicrotasks();

    expect(clearEnhancementKeys).not.toHaveBeenCalled();
    expect(setAssetSource).not.toHaveBeenCalled();
    expect(sent).toContainEqual(
      expect.objectContaining({ type: "api.response", id: "del_refused", status: 422 }),
    );

    // Confirmed delete (204) clears both enhancement keys and external asset source URL.
    host.handleMessage({
      type: "api.request",
      id: "del_ok",
      path: "/api/account/delete",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    await flushMicrotasks();

    expect(clearEnhancementKeys).toHaveBeenCalledTimes(1);
    expect(setAssetSource).toHaveBeenCalledTimes(1);
    expect(setAssetSource).toHaveBeenCalledWith(null);
    expect(sent).toContainEqual({
      type: "api.response",
      id: "del_ok",
      localAccountDeleted: true,
      status: 204,
      headers: {},
    });

    host.dispose();
  });

  it("does not clear local enhancement keys when remote POST /api/account/delete returns 204", async () => {
    const sent: NativeToWebMessage[] = [];
    const clearEnhancementKeys = vi.fn();
    const setAssetSource = vi.fn(async () => {});
    const remoteApi = vi.fn(async () => new Response(null, { status: 204 }));

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "remote",
      remoteApi,
      clearLocalEnhancementKeys: clearEnhancementKeys,
      setLocalAssetSourceUrl: setAssetSource,
    });

    host.handleMessage({
      type: "api.request",
      id: "remote_del",
      path: "/api/account/delete",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    await flushMicrotasks();

    expect(clearEnhancementKeys).not.toHaveBeenCalled();
    expect(setAssetSource).not.toHaveBeenCalled();
    expect(sent).toContainEqual({
      type: "api.response",
      id: "remote_del",
      status: 204,
      headers: {},
    });

    host.dispose();
  });

  it("resets inflight requests via host.reset() while remaining usable for subsequent messages", async () => {
    const sent: NativeToWebMessage[] = [];
    let aborted = false;

    const handleLocalApiRequest = vi.fn((path: string, init?: RequestInit) => {
      if (path === "/api/slow") {
        return new Promise<LocalTransportResponse>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        });
      }
      return Promise.resolve(makeJsonResponse(200, { ok: true }));
    });

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "local",
      handleLocalApiRequest,
    });

    host.handleMessage({
      type: "api.request",
      id: "slow_1",
      path: "/api/slow",
      method: "GET",
      headers: {},
    });
    host.reset();

    host.handleMessage({
      type: "api.request",
      id: "after_reset",
      path: "/api/account",
      method: "GET",
      headers: {},
    });
    await flushMicrotasks();

    expect(aborted).toBe(true);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "api.response",
        id: "after_reset",
        status: 200,
      }),
    );

    host.dispose();
  });

  it("handles audio.transcodeOgg requests for iOS bar audio fallback", async () => {
    const sent: NativeToWebMessage[] = [];
    const transcodeOgg = vi.fn(async (url: string) =>
      url.endsWith("pour.ogg") ? "data:audio/wav;base64,UklGRg==" : null,
    );

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "local",
      transcodeOggToDataUri: transcodeOgg,
    });

    host.handleMessage({
      type: "audio.transcodeOgg",
      id: "ogg_ok",
      url: "https://cdn.example.com/bar/sfx/pour.ogg",
    });
    host.handleMessage({
      type: "audio.transcodeOgg",
      id: "ogg_miss",
      url: "https://cdn.example.com/bar/sfx/missing.ogg",
    });
    await flushMicrotasks();

    expect(transcodeOgg).toHaveBeenCalledTimes(2);
    expect(sent).toContainEqual({
      type: "audio.transcoded",
      id: "ogg_ok",
      dataUri: "data:audio/wav;base64,UklGRg==",
    });
    expect(sent).toContainEqual({
      type: "audio.transcoded",
      id: "ogg_miss",
      dataUri: null,
    });

    host.dispose();
  });

  it("bridges packs.pickAndImport progress and result messages", async () => {
    const sent: NativeToWebMessage[] = [];
    const pickMock = vi.fn(
      async (opts?: {
        onProgress?: (percent: number, phase: "picking" | "installing", detail?: string) => void;
      }) => {
        opts?.onProgress?.(45, "installing", "正在解压 45%…");
        return {
          canceled: false as const,
          result: {
            kind: "stories" as const,
            installedKinds: ["stories" as const],
            status: {
              stand: {
                installed: false,
                fileCount: 0,
                totalBytes: 0,
                characterIds: [],
                idolIds: [],
                outfitCount: 0,
                updatedAt: null,
              },
              audio: {
                installed: false,
                fileCount: 0,
                totalBytes: 0,
                barTrackCount: 0,
                barSfxCount: 0,
                letterMusicCount: 0,
                hasM4a: false,
                updatedAt: null,
              },
              stories: {
                installed: true,
                episodeCount: 8114,
                characterCount: 29,
                totalBytes: 194000000,
                hasVectors: true,
                vectorModel: "Qwen3-Embedding-0.6B",
                updatedAt: "2027-01-01T00:00:00Z",
              },
            },
          },
        };
      },
    );

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "local",
      pickAndImportLocalPackNative: pickMock,
    });

    host.handleMessage({ type: "packs.pickAndImport", id: "pack_1" });
    await flushMicrotasks();

    expect(pickMock).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual({
      type: "packs.importProgress",
      id: "pack_1",
      percent: 45,
      phase: "installing",
      detail: "正在解压 45%…",
    });
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "packs.importResult",
        id: "pack_1",
        ok: true,
        canceled: false,
      }),
    );

    host.dispose();
  });

  it("saves real ZIP bytes via Android SAF Directory.pickDirectoryAsync without calling Share.share (P1-02)", async () => {
    const prevOS = rnMocks.platformOS;
    rnMocks.platformOS = "android";
    rnMocks.shareSpy.mockClear();
    rnMocks.canPreviewResult = false;
    rnMocks.writtenCacheFiles.length = 0;

    try {
      const sent: NativeToWebMessage[] = [];
      const createdFiles: Array<{ name: string; mimeType: string | null; bytes: Uint8Array }> = [];
      const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

      const pickDirectory = vi.fn(async () => ({
        createFile(name: string, mimeType: string | null) {
          return {
            async write(bytes: Uint8Array) {
              createdFiles.push({ name, mimeType, bytes });
            },
          };
        },
      }));

      const handleLocalApiRequest = vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({
          "content-type": "application/zip",
          "content-disposition": 'attachment; filename="eidolon-data-package-2027-01-01.zip"',
        }),
        async json() {
          throw new Error("binary");
        },
        async text() {
          return "";
        },
        async arrayBuffer() {
          return zipBytes.slice().buffer;
        },
      }) satisfies LocalTransportResponse);

      const host = createNativeBridgeHost({
        send: (m) => sent.push(m),
        getAppMode: () => "local",
        handleLocalApiRequest,
        pickDirectory,
      });

      host.handleMessage({
        type: "native.saveDownload",
        id: "dl_android",
        path: "/api/account/data-package?include=profile",
      });
      await flushMicrotasks();

      expect(pickDirectory).toHaveBeenCalledTimes(1);
      expect(rnMocks.shareSpy).not.toHaveBeenCalled();
      expect(createdFiles).toHaveLength(1);
      expect(createdFiles[0].name).toBe("eidolon-data-package-2027-01-01.zip");
      expect(createdFiles[0].mimeType).toBe("application/zip");
      expect(Array.from(createdFiles[0].bytes)).toEqual(Array.from(zipBytes));
      expect(sent).toContainEqual({ type: "native.downloadResult", id: "dl_android", ok: true });

      // User cancelling SAF picker (both returning null and throwing PickerCancelledException) resolves quietly.
      pickDirectory.mockResolvedValueOnce(null as never);
      host.handleMessage({
        type: "native.saveDownload",
        id: "dl_cancel_null",
        path: "/api/account/data-package?include=profile",
      });

      pickDirectory.mockRejectedValueOnce(
        new Error("The file picker was cancelled by the user"),
      );
      host.handleMessage({
        type: "native.saveDownload",
        id: "dl_cancel_throw",
        path: "/api/account/data-package?include=profile",
      });
      await flushMicrotasks();

      expect(createdFiles).toHaveLength(1);
      expect(rnMocks.shareSpy).not.toHaveBeenCalled();
      expect(sent).toContainEqual({ type: "native.downloadResult", id: "dl_cancel_null", ok: true });
      expect(sent).toContainEqual({
        type: "native.downloadResult",
        id: "dl_cancel_throw",
        ok: true,
      });

      // Android native.shareImage falls back to SAF image/png save instead of text-only Share.share when preview is unavailable.
      host.handleMessage({
        type: "native.shareImage",
        filename: "stats-card.png",
        base64: "iVBORw0KGgo=",
      });
      await flushMicrotasks();

      expect(rnMocks.shareSpy).not.toHaveBeenCalled();
      expect(createdFiles).toHaveLength(2);
      expect(createdFiles[1].name).toBe("stats-card.png");
      expect(createdFiles[1].mimeType).toBe("image/png");
      expect(Array.from(createdFiles[1].bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      host.dispose();
    } finally {
      rnMocks.platformOS = prevOS;
    }
  });

  it("drops a delayed OAuth result even if the user switches away and back", async () => {
    let resolve!: (result: { ok: true; token: string }) => void;
    const result = new Promise<{ ok: true; token: string }>(done => { resolve = done; });
    const save = vi.fn(async () => {});
    const host = createNativeBridgeHost({
      send: vi.fn(), getAppMode: () => "remote",
      getActiveServerOrigin: () => "https://a.example.com",
      setActiveServerOrigin: async () => {}, switchAppModeWithReset: async () => {},
      startMobileOAuth: () => result, setActiveBearerToken: save,
    });
    host.handleMessage({ type: "auth.startOAuth", id: "old", provider: "github" });
    host.handleMessage({ type: "runtime.setMode", id: "switch", mode: "remote", serverUrl: "https://b.example.com" });
    resolve({ ok: true, token: "stale" });
    await flushMicrotasks();
    expect(save).not.toHaveBeenCalled();
    host.dispose();
  });

  it("bridges auth.startOAuth and auth.devLogin to mobileApi and persists Bearer tokens (P0-02)", async () => {
    const sent: NativeToWebMessage[] = [];
    let activeOrigin: string | null = "https://selfhosted.example.com";
    const setToken = vi.fn(async (_token: string | null) => {});
    const startOAuth = vi.fn(async () => ({ ok: true as const, token: "bearer-oauth-123" }));
    const devLogin = vi.fn(async () => "bearer-dev-456");

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "remote",
      getActiveServerOrigin: () => activeOrigin,
      setActiveBearerToken: setToken,
      startMobileOAuth: startOAuth,
      devLoginMobile: devLogin,
    });

    // 1. OAuth success with invite code
    host.handleMessage({
      type: "auth.startOAuth",
      id: "oauth_ok",
      provider: "github",
      invite: "INVITE42",
    });
    await flushMicrotasks();

    expect(startOAuth).toHaveBeenCalledWith("https://selfhosted.example.com", "github", {
      invite: "INVITE42",
    });
    expect(setToken).toHaveBeenCalledWith("bearer-oauth-123");
    expect(sent).toContainEqual({ type: "auth.result", id: "oauth_ok", ok: true });

    // 2. OAuth cancelled & refused
    startOAuth.mockResolvedValueOnce({ ok: false, cancelled: true, error: null } as never);
    host.handleMessage({ type: "auth.startOAuth", id: "oauth_cancel", provider: "google" });

    startOAuth.mockResolvedValueOnce({
      ok: false,
      cancelled: false,
      error: "not_invited",
    } as never);
    host.handleMessage({ type: "auth.startOAuth", id: "oauth_refused", provider: "google" });
    await flushMicrotasks();

    expect(setToken).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual({
      type: "auth.result",
      id: "oauth_cancel",
      ok: false,
      error: "cancelled",
    });
    expect(sent).toContainEqual({
      type: "auth.result",
      id: "oauth_refused",
      ok: false,
      error: "not_invited",
    });

    // 3. DevLogin success & failure
    host.handleMessage({ type: "auth.devLogin", id: "dev_ok", username: "producer-a" });
    await flushMicrotasks();

    expect(devLogin).toHaveBeenCalledWith("https://selfhosted.example.com", "producer-a");
    expect(setToken).toHaveBeenCalledWith("bearer-dev-456");
    expect(sent).toContainEqual({ type: "auth.result", id: "dev_ok", ok: true });

    devLogin.mockRejectedValueOnce(new Error("开发登录已关闭"));
    host.handleMessage({ type: "auth.devLogin", id: "dev_fail", username: "producer-b" });
    await flushMicrotasks();

    expect(sent).toContainEqual({
      type: "auth.result",
      id: "dev_fail",
      ok: false,
      error: "开发登录已关闭",
    });

    // 4. Missing serverOrigin returns clean failure without invoking mobileApi
    activeOrigin = null;
    host.handleMessage({ type: "auth.startOAuth", id: "oauth_no_origin", provider: "github" });
    host.handleMessage({ type: "auth.devLogin", id: "dev_no_origin", username: "producer-c" });
    await flushMicrotasks();

    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "auth.result",
        id: "oauth_no_origin",
        ok: false,
        error: expect.stringContaining("服务器地址"),
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "auth.result",
        id: "dev_no_origin",
        ok: false,
        error: expect.stringContaining("服务器地址"),
      }),
    );

    host.dispose();
  });

  it("passes runtime mode, serverOrigin, and userId into ownKeys sync on ownKeys.sync and call.start (P1-03)", async () => {
    const sent: NativeToWebMessage[] = [];
    const syncOwnKeys = vi.fn(async () => {});
    const startCall = vi.fn(async (): Promise<Call> => ({
      maxSeconds: 300,
      exempt: false,
      mic: { id: "mic-1", fellBack: false },
      sendText: vi.fn(),
      setTextOnly: vi.fn(),
      setMicEnabled: vi.fn(),
      switchMic: vi.fn(async () => ({ id: "mic-1", fellBack: false })),
      hangUp: vi.fn(async () => {}),
      leave: vi.fn(async () => {}),
    }));

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      getAppMode: () => "remote",
      getActiveServerOrigin: () => "https://server-a.example.com",
      syncWebOwnKeysToNativeStorage: syncOwnKeys,
      startCall,
    });

    host.handleMessage({
      type: "ownKeys.sync",
      serverOrigin: "https://server-a.example.com",
      userId: "user-remote-1",
      ownKeys: { tts: { api_key: "fish-remote-1" } },
    });
    host.handleMessage({
      type: "call.start",
      serverOrigin: "https://server-a.example.com",
      id: "remote_call_1",
      conversationId: "conv_1",
      preferences: { muted: false, quality: "high", micId: "", phoneTexture: false },
      userId: "user-remote-1",
      ownKeys: { stt: { api_key: "soniox-remote-1", provider: "soniox" } },
    });
    await flushMicrotasks();

    expect(syncOwnKeys).toHaveBeenNthCalledWith(
      1,
      { tts: { api_key: "fish-remote-1" } },
      { userId: "user-remote-1", mode: "remote", serverOrigin: "https://server-a.example.com" },
    );
    expect(syncOwnKeys).toHaveBeenNthCalledWith(
      2,
      { stt: { api_key: "soniox-remote-1", provider: "soniox" } },
      { userId: "user-remote-1", mode: "remote", serverOrigin: "https://server-a.example.com" },
    );

    host.dispose();
  });

  it("forwards call.switchMic to activeCall.switchMic and returns call.micSwitched (P1-06b)", async () => {
    const sent: NativeToWebMessage[] = [];
    const switchMicSpy = vi.fn(async (micId: string) => {
      if (micId === "broken-mic") {
        throw new MicUnavailable("无法打开所选麦克风");
      }
      return { id: micId, fellBack: micId === "missing-mic" };
    });

    const startCall = vi.fn(async (): Promise<Call> => ({
      maxSeconds: null,
      exempt: true,
      mic: { id: "default", fellBack: false },
      sendText: vi.fn(),
      setTextOnly: vi.fn(),
      setMicEnabled: vi.fn(),
      switchMic: switchMicSpy,
      hangUp: vi.fn(async () => {}),
      leave: vi.fn(async () => {}),
    }));

    const host = createNativeBridgeHost({
      send: (m) => sent.push(m),
      startCall,
    });

    // No active call yet -> returns null mic + error
    host.handleMessage({ type: "call.switchMic", id: "sw_idle", micId: "bt-1" });
    await flushMicrotasks();
    expect(sent).toContainEqual({
      type: "call.micSwitched",
      id: "sw_idle",
      mic: null,
      error: "the call is over",
    });

    // Start call and switch mic successfully
    host.handleMessage({
      type: "call.start",
      id: "call_sw",
      conversationId: "conv_sw",
      preferences: { muted: false, quality: "high", micId: "", phoneTexture: false },
      userId: "local",
    });
    await flushMicrotasks();

    host.handleMessage({ type: "call.switchMic", id: "sw_ok", micId: "bt-headset" });
    host.handleMessage({ type: "call.switchMic", id: "sw_fail", micId: "broken-mic" });
    await flushMicrotasks();

    expect(switchMicSpy).toHaveBeenNthCalledWith(1, "bt-headset");
    expect(switchMicSpy).toHaveBeenNthCalledWith(2, "broken-mic");
    expect(sent).toContainEqual({
      type: "call.micSwitched",
      id: "sw_ok",
      mic: { id: "bt-headset", label: "", fellBack: false },
    });
    expect(sent).toContainEqual({
      type: "call.micSwitched",
      id: "sw_fail",
      mic: null,
      error: "无法打开所选麦克风",
    });

    host.dispose();
  });
});
