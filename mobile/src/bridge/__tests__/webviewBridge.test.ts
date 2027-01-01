import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));
vi.mock("expo/fetch", () => ({
  fetch: vi.fn(),
}));
vi.mock("@mobile/adapters/apiTransport.native", () => ({
  CONSENT_REQUIRED: 428,
  api: vi.fn(),
  apiHeaders: vi.fn(() => new Headers()),
  followRedirect: vi.fn(),
  readServerSentEvents: vi.fn(),
  redirectFor: vi.fn(() => null),
}));
vi.mock("@mobile/adapters/call.native", () => ({
  startCall: vi.fn(),
}));
vi.mock("@mobile/adapters/readAloud.native", () => ({
  createNativeReadAloudController: vi.fn(),
  readAloudKey: vi.fn(),
}));
vi.mock("../../../web-shell/src/bridge/browserLocalCall", () => ({
  startBrowserLocalCall: vi.fn(),
}));

import type { CallPreferences } from "@/lib/callPreferences";
import {
  NATIVE_BRIDGE_CALLBACK,
  type NativeToWebMessage,
  type WebToNativeMessage,
} from "@mobile/bridge/protocol";

function webShellModulePath(rel: string): string {
  return path.resolve(__dirname, "../../../web-shell/src", rel);
}

class MemoryStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

type ListenerFn = (event: unknown) => void;

function installFakeWebViewEnv() {
  const posted: WebToNativeMessage[] = [];
  class TestStorage extends MemoryStorage {}
  vi.stubGlobal("Storage", TestStorage);
  const storage = new TestStorage();
  const listeners = new Map<string, Set<ListenerFn>>();

  let currentUrl = new URL("https://eidolon.local/login");
  const history = {
    state: null as unknown,
    pushState: vi.fn((_data: unknown, _unused: string, url?: string | URL | null) => {
      if (url != null) currentUrl = new URL(String(url), "https://eidolon.local");
    }),
    replaceState: vi.fn((_data: unknown, _unused: string, url?: string | URL | null) => {
      if (url != null) currentUrl = new URL(String(url), "https://eidolon.local");
    }),
    back: vi.fn(),
    forward: vi.fn(),
  };

  const fakeWindow: Record<string, unknown> = {
    localStorage: storage,
    history,
    get location() {
      return {
        protocol: currentUrl.protocol,
        origin: currentUrl.origin,
        pathname: currentUrl.pathname,
        search: currentUrl.search,
        hash: currentUrl.hash,
        href: currentUrl.href,
      };
    },
    ReactNativeWebView: {
      postMessage(raw: string) {
        posted.push(JSON.parse(raw) as WebToNativeMessage);
      },
    },
    addEventListener(type: string, cb: ListenerFn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: ListenerFn) {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent(event: { type: string }) {
      for (const cb of Array.from(listeners.get(event.type) ?? [])) {
        cb(event);
      }
      return true;
    },
  };

  (globalThis as unknown as { window: unknown; localStorage: unknown }).window = fakeWindow;
  (globalThis as unknown as { localStorage: unknown }).localStorage = storage;

  const emitNative = (msg: NativeToWebMessage) => {
    const fn = fakeWindow[NATIVE_BRIDGE_CALLBACK];
    if (typeof fn === "function") {
      (fn as (payload: NativeToWebMessage) => void)(msg);
    }
  };

  return { posted, storage, history, emitNative, getPathname: () => currentUrl.pathname };
}

describe("WebView shell bridge modules (P0-02, P1-03, P1-06b)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as unknown as { window?: unknown }).window;
    delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
  });

  it("parses upstream OAuth start links and rejects external or unrelated URLs (P0-02)", async () => {
    const signInMod = (await import(webShellModulePath("shims/signIn.ts"))) as {
      parseOAuthStartHref: (raw: string | null | undefined) => unknown;
    };

    expect(signInMod.parseOAuthStartHref("/api/auth/github/start")).toEqual({
      provider: "github",
      link: false,
    });
    expect(signInMod.parseOAuthStartHref("/api/auth/google/start?invite=CODE99")).toEqual({
      provider: "google",
      invite: "CODE99",
      link: false,
    });
    expect(
      signInMod.parseOAuthStartHref("https://eidolon.local/api/auth/github/start?link=1"),
    ).toEqual({
      provider: "github",
      link: true,
    });
    expect(
      signInMod.parseOAuthStartHref("https://evil.example.com/api/auth/github/start"),
    ).toBeNull();
    expect(signInMod.parseOAuthStartHref("/api/auth/apple/start")).toBeNull();
    expect(signInMod.parseOAuthStartHref("/conversations")).toBeNull();
  });

  it("syncs only the active mode & user ownKeys from WebView to native host (P1-03)", async () => {
    const env = installFakeWebViewEnv();
    env.storage.setItem(
      "eidolon.ownKeys.local",
      JSON.stringify({ tts: { api_key: "fish-local-1" } }),
    );
    env.storage.setItem(
      "eidolon.ownKeys.user-alpha",
      JSON.stringify({ tts: { api_key: "fish-alpha-1" } }),
    );
    env.storage.setItem(
      "eidolon.ownKeys.user-beta",
      JSON.stringify({ tts: { api_key: "fish-beta-1" } }),
    );

    const transport = (await import(webShellModulePath("bridge/transportClient.ts"))) as {
      ensureBridgeInstalled: () => void;
      setCurrentUserId: (id: string) => void;
    };
    const ownKeysSync = (await import(webShellModulePath("bridge/ownKeysSync.ts"))) as {
      installOwnKeysSync: () => void;
      resetOwnKeysSyncStateForTests: () => void;
    };
    ownKeysSync.resetOwnKeysSyncStateForTests();

    transport.ensureBridgeInstalled();
    const onKeysChanged = vi.fn();
    window.addEventListener("eidolon.ownKeys.changed", onKeysChanged);
    ownKeysSync.installOwnKeysSync();
    expect(env.storage.getItem("eidolon.ownKeys.local")).toBeNull();

    // First queries runtime mode instead of blindly flooding all accounts.
    const modeReq = env.posted.find((m) => m.type === "runtime.getMode");
    expect(modeReq).toBeDefined();
    expect(env.posted.filter((m) => m.type === "ownKeys.sync")).toHaveLength(0);

    // 1. Host replies: local mode -> only "local" is synced.
    env.emitNative({
      type: "runtime.mode",
      id: modeReq!.id,
      mode: "local",
      serverUrl: null,
    });
    await new Promise((r) => setTimeout(r, 5));

    expect(onKeysChanged).toHaveBeenCalledTimes(1);
    expect(env.storage.getItem("eidolon.ownKeys.local")).toContain("fish-local-1");
    env.emitNative({ type: "runtime.mode", id: "same", mode: "local", serverUrl: null });
    expect(onKeysChanged).toHaveBeenCalledTimes(1);
    const localSyncs = env.posted.filter((m) => m.type === "ownKeys.sync");
    expect(localSyncs).toEqual([
      {
        type: "ownKeys.sync",
        userId: "local",
        ownKeys: { tts: { api_key: "fish-local-1" } },
      },
    ]);

    // 2. Host switches to remote mode: before `/api/account` sets remote userId, nothing is synced.
    env.posted.length = 0;
    env.emitNative({
      type: "runtime.mode",
      id: "sw_remote",
      mode: "remote",
      serverUrl: "https://selfhosted.example.com",
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(env.posted.filter((m) => m.type === "ownKeys.sync")).toHaveLength(0);

    expect(onKeysChanged).toHaveBeenCalledTimes(2);
    // 3. Remote `/api/account` identifies "user-alpha" -> ONLY "user-alpha" is synced (skipping "local" & "user-beta").
    transport.setCurrentUserId("user-alpha");
    await new Promise((r) => setTimeout(r, 5));

    expect(env.storage.getItem("eidolon.ownKeys.user-alpha")).toBeNull();
    env.storage.setItem("eidolon.ownKeys.user-alpha", JSON.stringify({ tts: { api_key: "fish-alpha-1" } }));
    const remoteSyncs = env.posted.filter((m) => m.type === "ownKeys.sync");
    expect(remoteSyncs).toEqual([
      {
        type: "ownKeys.sync",
        serverOrigin: "https://selfhosted.example.com",
        userId: "user-alpha",
        ownKeys: { tts: { api_key: "fish-alpha-1" } },
      },
    ]);
    env.emitNative({ type: "runtime.mode", id: "other", mode: "remote", serverUrl: "https://other.example.com" });
    transport.setCurrentUserId("user-alpha");
    expect(env.storage.getItem("eidolon.ownKeys.user-alpha")).toBeNull();
    expect(env.posted.filter(m => m.type === "ownKeys.sync")).toHaveLength(1);
    env.emitNative({ type: "runtime.mode", id: "back", mode: "remote", serverUrl: "https://selfhosted.example.com" });
    transport.setCurrentUserId("user-alpha");
    expect(env.storage.getItem("eidolon.ownKeys.user-alpha")).toContain("fish-alpha-1");
    expect(onKeysChanged).toHaveBeenCalledTimes(4);
  });

  it("only removes local extras on host-confirmed local deletion", async () => {
    const env = installFakeWebViewEnv();
    const { postToNative } = await import("../../../web-shell/src/bridge/transportClient");
    const key = "eidolon.assetSourceUrl.local";
    env.storage.setItem(key, "https://example.com");
    for (const id of ["remote", "local"]) {
      postToNative({ type: "api.request", id, path: "/api/account/delete", method: "POST", headers: {} });
      env.emitNative({ type: "api.response", id, status: 204, headers: {}, localAccountDeleted: id === "local" });
      expect(env.storage.getItem(key)).toBe(id === "local" ? null : "https://example.com");
    }
  });

  it("bridges call.switchMic over WebView IPC and rejects with MicUnavailable on failure (P1-06b)", async () => {
    const env = installFakeWebViewEnv();
    const { MicUnavailable } = await import("@/lib/callEnd");
    const callMod = (await import(webShellModulePath("bridge/call.webview.ts"))) as {
      startCall: (
        conversationId: string,
        preferences: CallPreferences,
        handlers: Record<string, unknown>,
        userId: string,
      ) => Promise<{
        mic: { id: string; fellBack: boolean };
        switchMic: (micId: string) => Promise<{ id: string; fellBack: boolean }>;
      }>;
    };

    const startPromise = callMod.startCall(
      "conv_1",
      { muted: false, quality: "high", micId: "", phoneTexture: false },
      {
        onMicOpen: vi.fn(),
        onEvent: vi.fn(),
        onHearing: vi.fn(),
        onCharacterAudio: vi.fn(),
        onDropped: vi.fn(),
        onMicLost: vi.fn(),
      },
      "local",
    );

    const startMsg = env.posted.find((m) => m.type === "call.start");
    expect(startMsg).toBeDefined();
    env.emitNative({
      type: "call.started",
      id: startMsg!.id,
      maxSeconds: null,
      exempt: true,
      mic: { id: "default", label: "" },
    });

    const call = await startPromise;
    expect(call.mic).toEqual({ id: "default", fellBack: false });

    // Switch mic success updates call.mic and resolves real MicInUse.
    const switchPromise = call.switchMic("usb-mic-2");
    const switchMsg = env.posted.find((m) => m.type === "call.switchMic");
    expect(switchMsg).toEqual(
      expect.objectContaining({ type: "call.switchMic", micId: "usb-mic-2" }),
    );
    env.emitNative({
      type: "call.micSwitched",
      id: switchMsg!.id,
      mic: { id: "usb-mic-2", label: "USB Mic", fellBack: false },
    });

    const nextMic = await switchPromise;
    expect(nextMic).toEqual({ id: "usb-mic-2", fellBack: false });
    expect(call.mic).toEqual({ id: "usb-mic-2", fellBack: false });

    // Switch mic failure rejects with MicUnavailable while preserving previous call.mic.
    env.posted.length = 0;
    const failPromise = call.switchMic("bad-mic");
    const failMsg = env.posted.find((m) => m.type === "call.switchMic");
    expect(failMsg).toBeDefined();
    env.emitNative({
      type: "call.micSwitched",
      id: failMsg!.id,
      mic: null,
      error: "麦克风不可用",
    });

    await expect(failPromise).rejects.toBeInstanceOf(MicUnavailable);
    expect(call.mic).toEqual({ id: "usb-mic-2", fellBack: false });
  });

  it("intercepts remote POST /api/auth/dev-login in apiTransport.webview and navigates via SPA (P0-02)", async () => {
    const env = installFakeWebViewEnv();
    const transport = (await import(webShellModulePath("bridge/transportClient.ts"))) as {
      ensureBridgeInstalled: () => void;
    };
    const apiMod = (await import(webShellModulePath("bridge/apiTransport.webview.ts"))) as {
      api: (path: string, init?: RequestInit) => Promise<Response>;
    };

    transport.ensureBridgeInstalled();
    // Seed cached runtime mode as remote.
    env.emitNative({
      type: "runtime.mode",
      id: "init_remote",
      mode: "remote",
      serverUrl: "https://selfhosted.example.com",
    });

    const resPromise = apiMod.api("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "alice" }),
    });

    await new Promise((r) => setTimeout(r, 5));
    const devLoginMsg = env.posted.find((m) => m.type === "auth.devLogin");
    expect(devLoginMsg).toEqual(
      expect.objectContaining({ type: "auth.devLogin", username: "alice" }),
    );
    expect(env.posted.find((m) => m.type === "api.request")).toBeUndefined();

    env.emitNative({ type: "auth.result", id: devLoginMsg!.id, ok: true });
    const res = await resPromise;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(env.getPathname()).toBe("/conversations");

    // Failed dev-login returns 400 with detail and does not navigate away from /login.
    env.posted.length = 0;
    env.history.replaceState(null, "", "/login");
    const failPromise = apiMod.api("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "blocked" }),
    });
    await new Promise((r) => setTimeout(r, 5));
    const failMsg = env.posted.find((m) => m.type === "auth.devLogin");
    expect(failMsg).toBeDefined();
    env.emitNative({ type: "auth.result", id: failMsg!.id, ok: false, error: "开发登录已关闭" });

    const failRes = await failPromise;
    expect(failRes.status).toBe(400);
    expect(await failRes.json()).toEqual({ detail: "开发登录已关闭" });
    expect(env.getPathname()).toBe("/login");
  });

  it("classifies Option A mobile primary tabs vs secondary subpages and syncs root dataset attributes", async () => {
    const g = globalThis as Record<string, unknown>;
    const dataset: Record<string, string | undefined> = {};
    g.document = { documentElement: { dataset } };

    const mod = (await import(webShellModulePath("shims/mobileViewport.ts"))) as {
      classifyMobileRoute: (pathname: string) => { isSubpage: boolean; isConversation: boolean };
      applyMobileRouteAttributes: (pathname: string) => { isSubpage: boolean; isConversation: boolean };
    };

    // Primary 4 top-level tabs show bottom dock.
    for (const tabPath of ["/conversations", "/moments", "/play", "/settings", "/settings/"]) {
      expect(mod.classifyMobileRoute(tabPath)).toEqual({ isSubpage: false, isConversation: false });
    }

    // Conversation detail is a secondary subpage + conversation.
    expect(mod.classifyMobileRoute("/conversation/mano")).toEqual({
      isSubpage: true,
      isConversation: true,
    });
    expect(mod.classifyMobileRoute("/conversation/rinze?c=hist-1")).toEqual({
      isSubpage: true,
      isConversation: true,
    });

    // Settings & Play subpages are secondary subpages (non-conversation).
    for (const subPath of [
      "/settings/profile",
      "/settings/own-keys",
      "/settings/assets",
      "/settings/sign-in",
      "/play/gifts",
      "/play/achievements",
      "/play/calendar",
      "/play/cycles",
      "/play/bar",
    ]) {
      expect(mod.classifyMobileRoute(subPath)).toEqual({
        isSubpage: true,
        isConversation: false,
      });
    }

    // Out-of-shell standalone pages are not marked as shell subpages.
    for (const standalonePath of ["/login", "/consent", "/privacy", "/terms", "/about", "/about/mobile"]) {
      expect(mod.classifyMobileRoute(standalonePath)).toEqual({
        isSubpage: false,
        isConversation: false,
      });
    }

    // Root <html> dataset synchronization.
    mod.applyMobileRouteAttributes("/conversation/mano");
    expect(dataset.mobileSubpage).toBe("1");
    expect(dataset.mobileInConversation).toBe("1");

    mod.applyMobileRouteAttributes("/settings/own-keys");
    expect(dataset.mobileSubpage).toBe("1");
    expect(dataset.mobileInConversation).toBeUndefined();

    mod.applyMobileRouteAttributes("/conversations");
    expect(dataset.mobileSubpage).toBeUndefined();
    expect(dataset.mobileInConversation).toBeUndefined();
  });

  it("locks outer window scroll and keeps pinned message viewport at bottom on keyboard resize", async () => {
    const g = globalThis as Record<string, unknown>;
    const docListeners = new Map<string, Set<(event: unknown) => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const vvListeners = new Map<string, Set<() => void>>();

    class FakeHTMLElement {
      scrollHeight = 1200;
      clientHeight = 600;
      scrollTop = 600;
      constructor(private readonly slot: string) {}
      getAttribute(name: string) {
        return name === "data-slot" ? this.slot : null;
      }
    }

    const viewport = new FakeHTMLElement("message-scroller-viewport");
    const scrollToCalls: Array<[number, number]> = [];

    const fakeDoc = {
      documentElement: { scrollTop: 48, dataset: {} as Record<string, string | undefined> },
      body: {},
      querySelector: (selector: string) =>
        selector === '[data-slot="message-scroller-viewport"]' ? viewport : null,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    const fakeWin = {
      innerHeight: 844,
      scrollY: 48,
      scrollTo: (x: number, y: number) => {
        scrollToCalls.push([x, y]);
        fakeWin.scrollY = y;
        fakeDoc.documentElement.scrollTop = y;
      },
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
      visualViewport: {
        addEventListener: (type: string, fn: () => void) => {
          if (!vvListeners.has(type)) vvListeners.set(type, new Set());
          vvListeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: () => void) => {
          vvListeners.get(type)?.delete(fn);
        },
      },
    };

    const origHTMLElement = g.HTMLElement;
    const origRAF = g.requestAnimationFrame;
    const origCancelRAF = g.cancelAnimationFrame;

    g.HTMLElement = FakeHTMLElement;
    g.document = fakeDoc;
    g.window = fakeWin;
    g.requestAnimationFrame = (cb: () => void) => {
      cb();
      return 1;
    };
    g.cancelAnimationFrame = () => {};

    try {
      const mod = (await import(webShellModulePath("shims/mobileViewport.ts"))) as {
        installMobileViewportShim: () => () => void;
      };
      const cleanup = mod.installMobileViewportShim();

      // Simulate keyboard shrinking height from 844 -> 500 while pinned to bottom.
      fakeWin.innerHeight = 500;
      viewport.clientHeight = 260;
      for (const fn of winListeners.get("resize") ?? []) fn();

      expect(scrollToCalls).toContainEqual([0, 0]);
      expect(viewport.scrollTop).toBe(1200);

      // Simulate user scrolling up into message history (distance > 96px): next resize must not snap back down.
      viewport.scrollTop = 200;
      for (const fn of docListeners.get("scroll") ?? []) fn({ target: viewport });

      fakeWin.innerHeight = 460;
      viewport.clientHeight = 220;
      for (const fn of winListeners.get("resize") ?? []) fn();
      expect(viewport.scrollTop).toBe(200);

      cleanup();
      expect(docListeners.get("scroll")?.size ?? 0).toBe(0);
      expect(winListeners.get("resize")?.size ?? 0).toBe(0);
    } finally {
      if (origHTMLElement === undefined) delete g.HTMLElement;
      else g.HTMLElement = origHTMLElement;
      if (origRAF === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = origRAF;
      if (origCancelRAF === undefined) delete g.cancelAnimationFrame;
      else g.cancelAnimationFrame = origCancelRAF;
    }
  });
});
