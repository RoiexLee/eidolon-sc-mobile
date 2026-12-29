import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TransportStartError } from "@pipecat-ai/client-js";

const mockState = vi.hoisted(() => {
  const pcs: FakePeerConnection[] = [];

  class FakeDataChannel {
    readyState = "connecting";
    listeners = new Map<string, Array<(evt: unknown) => void>>();
    addEventListener(type: string, cb: (evt: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    send = vi.fn();
    close = vi.fn(() => {
      this.readyState = "closed";
    });
  }

  class FakePeerConnection {
    iceConnectionState = "new";
    iceGatheringState = "complete";
    signalingState = "stable";
    localDescription: { sdp: string; type: string } | null = null;
    remoteDescription: unknown = null;
    transceivers: Array<{
      kind: string;
      sender: { track: { stop: ReturnType<typeof vi.fn> } | null; replaceTrack: ReturnType<typeof vi.fn>; getStats: ReturnType<typeof vi.fn> };
      receiver: { getStats: ReturnType<typeof vi.fn> };
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    closed = false;

    constructor() {
      pcs.push(this);
    }
    addEventListener = vi.fn();
    removeEventListener = vi.fn();
    addTransceiver = vi.fn((kind: string) => {
      const t = {
        kind,
        sender: {
          track: null as { stop: ReturnType<typeof vi.fn> } | null,
          replaceTrack: vi.fn(async (track: { stop: ReturnType<typeof vi.fn> } | null) => {
            t.sender.track = track;
          }),
          getStats: vi.fn(async () => new Map()),
        },
        receiver: { getStats: vi.fn(async () => new Map()) },
        stop: vi.fn(),
      };
      this.transceivers.push(t);
      return t;
    });
    getTransceivers = () => this.transceivers;
    getSenders = () => this.transceivers.map((t) => t.sender);
    createDataChannel = vi.fn(() => new FakeDataChannel());
    createOffer = vi.fn(async () => ({ sdp: "v=0-offer", type: "offer" }));
    setLocalDescription = vi.fn(async (desc: { sdp: string; type: string }) => {
      this.localDescription = desc;
    });
    setRemoteDescription = vi.fn(async (desc: unknown) => {
      this.remoteDescription = desc;
    });
    close = vi.fn(() => {
      this.closed = true;
    });
  }

  return { pcs, FakePeerConnection };
});

vi.mock("react-native", () => ({}));
vi.mock("@daily-co/react-native-webrtc", () => ({
  RTCPeerConnection: mockState.FakePeerConnection,
}));

// Import the patched ESM transport directly (inlined by Vitest so mocks intercept WebRTC).
import { readFileSync } from "node:fs";
import path from "node:path";
import type { RNSmallWebRTCTransport as RNSmallWebRTCTransportType } from "@pipecat-ai/react-native-small-webrtc-transport";
// @ts-expect-error -- deep ESM path has no separate .d.ts; typed via package export above.
import { RNSmallWebRTCTransport as PatchedTransport } from "@pipecat-ai/react-native-small-webrtc-transport/lib/module/transport.js";

const RNSmallWebRTCTransport = PatchedTransport as typeof RNSmallWebRTCTransportType;

function makeMediaManager() {
  const micTrack = { stop: vi.fn(), enabled: true };
  return {
    micTrack,
    isMicEnabled: true,
    isCamEnabled: false,
    isSharingScreen: false,
    supportsScreenShare: false,
    setClientOptions: vi.fn(),
    initialize: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    tracks: () => ({ local: { audio: micTrack } }),
  };
}

interface TransportInternals {
  pc_id: string | null;
  _candidateQueue: unknown[];
  startNewPeerConnection(recreate?: boolean): Promise<void>;
  sendIceCandidate(candidate: unknown): Promise<void>;
  attemptReconnection(recreate?: boolean): Promise<void>;
  handleReconnectionCompleted(): void;
  stop(): Promise<void>;
}

function internalsOf(transport: RNSmallWebRTCTransportType): TransportInternals {
  return transport as unknown as TransportInternals;
}

describe("RNSmallWebRTCTransport 1.9.0 patch invariants", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    mockState.pcs.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("preserves Headers through negotiate (no cloneDeep stripping) and wipes own_keys on 200 answer", async () => {
    const fetchMock = vi.fn(async (input: string | Request | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      expect(req.headers.get("authorization")).toBe("Bearer token-123");
      expect(req.headers.get("x-timezone")).toBe("Asia/Shanghai");
      return new Response(
        JSON.stringify({ pc_id: "pc-abc", sdp: "v=0-answer", type: "answer" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const mm = makeMediaManager();
    const requestData: Record<string, unknown> = {
      conversation_id: "conv-1",
      own_keys: { llm: "sk-secret" },
    };
    const transport = new RNSmallWebRTCTransport({
      iceServers: [],
      mediaManager: mm as never,
      webrtcRequestParams: {
        endpoint: "https://eidolon.example.com/api/offer",
        headers: new Headers({
          authorization: "Bearer token-123",
          "x-timezone": "Asia/Shanghai",
        }),
        requestData: requestData as never,
      },
    });
    transport.initialize({ callbacks: {} } as never, vi.fn());
    const t = internalsOf(transport);

    await t.startNewPeerConnection();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(t.pc_id).toBe("pc-abc");
    expect("own_keys" in requestData).toBe(false);

    // ICE candidate PATCH must carry credentials: "omit", cache: "no-store", and Bearer header.
    const patchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    globalThis.fetch = patchMock as unknown as typeof fetch;
    await t.sendIceCandidate({
      candidate: "candidate:1",
      sdpMid: "0",
      sdpMLineIndex: 0,
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(patchMock).toHaveBeenCalledTimes(1);
    const [, patchInit] = patchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(patchInit.method).toBe("PATCH");
    expect(patchInit.credentials).toBe("omit");
    expect(patchInit.cache).toBe("no-store");
    const patchHeaders = new Headers(patchInit.headers);
    expect(patchHeaders.get("authorization")).toBe("Bearer token-123");

    await t.stop();
  });

  it("throws TransportStartError with Response cause on initial 409 and never schedules blind reconnects", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ detail: "通话已在进行中", code: "already_in_call" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const mm = makeMediaManager();
    const transport = new RNSmallWebRTCTransport({
      iceServers: [],
      mediaManager: mm as never,
      webrtcRequestParams: {
        endpoint: "https://eidolon.example.com/api/offer",
        headers: new Headers({ authorization: "Bearer token-123" }),
      },
    });
    transport.initialize({ callbacks: {} } as never, vi.fn());
    const t = internalsOf(transport);

    let caught: unknown;
    try {
      await t.startNewPeerConnection();
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(TransportStartError);
    const cause = (caught as Error & { cause?: Response }).cause;
    expect(cause?.status).toBe(409);

    // Advance well past 2s reconnect delay and verify zero retries occurred.
    await vi.advanceTimersByTimeAsync(15000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps shared mic track alive across PC recreation and stops immediately on 404 reconnect", async () => {
    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({ pc_id: "pc-1", sdp: "v=0-answer-1", type: "answer" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (callCount === 2) {
        return new Response(
          JSON.stringify({ pc_id: "pc-1", sdp: "v=0-answer-2", type: "answer" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ detail: "session gone" }), { status: 404 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onDisconnected = vi.fn();
    const mm = makeMediaManager();
    const transport = new RNSmallWebRTCTransport({
      iceServers: [],
      mediaManager: mm as never,
      webrtcRequestParams: {
        endpoint: "https://eidolon.example.com/api/offer",
        headers: new Headers({ authorization: "Bearer token-123" }),
      },
    });
    transport.initialize({ callbacks: { onDisconnected } } as never, vi.fn());
    const t = internalsOf(transport);

    await t.startNewPeerConnection();
    // Queue a stale candidate before recreating PC; it must be cleared.
    t._candidateQueue.push({ stale: true });

    await t.attemptReconnection(true);
    // Shared microphone track must NOT be stopped when closing the replaced PC.
    expect(mm.micTrack.stop).not.toHaveBeenCalled();
    expect(mockState.pcs).toHaveLength(2);
    expect(mockState.pcs[0].closed).toBe(true);

    // Simulate reconnection completed then a subsequent 404 during reconnect -> immediate stop.
    t.handleReconnectionCompleted();
    await t.attemptReconnection(true);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    const observer = (transport as unknown as { audioLevelObserver?: { captureAudioLevelsInterval: unknown } })
      .audioLevelObserver;
    expect(observer?.captureAudioLevelsInterval).toBeNull();

    await vi.advanceTimersByTimeAsync(15000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("applies identical security and reliability fixes to both ESM and CJS builds", () => {
    const pkgDir = path.resolve(
      __dirname,
      "../../node_modules/@pipecat-ai/react-native-small-webrtc-transport/lib",
    );
    for (const rel of ["module/transport.js", "commonjs/transport.js"]) {
      const src = readFileSync(path.join(pkgDir, rel), "utf8");
      expect(src).toContain("credentials: 'omit'");
      expect(src).toContain("cache: 'no-store'");
      expect(src).toContain("delete this._webrtcRequest.requestData.own_keys");
      expect(src).toContain("this.closePeerConnection(oldPC, false)");
      expect(src).toContain("this.audioLevelObserver.stop()");
      expect(src).toContain("maxReconnectDurationMs = 10000");
    }
  });
});
