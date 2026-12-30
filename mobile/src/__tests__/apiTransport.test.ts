import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  expoFetch: vi.fn(),
  handleLocalApiRequest: vi.fn(),
  mode: "remote" as "local" | "remote",
  origin: "https://eidolon.example.com" as string | null,
  token: "test-bearer-token" as string | null,
}));

vi.mock("expo/fetch", () => ({
  fetch: hoisted.expoFetch,
}));

vi.mock("@mobile/runtime/storage", () => ({
  getAppMode: () => hoisted.mode,
  getActiveServerOrigin: () => hoisted.origin,
  getActiveBearerToken: () => hoisted.token,
}));

vi.mock("@mobile/runtime/engineContainer", () => ({
  handleLocalApiRequest: hoisted.handleLocalApiRequest,
}));

import {
  api,
  apiHeaders,
  CONSENT_REQUIRED,
  followRedirect,
  readServerSentEvents,
  redirectFor,
  registerAuthNavigator,
} from "@mobile/adapters/apiTransport.native";
import { LOCAL_SSE_STREAM, type LocalTransportResponse } from "@mobile/engine/router/sseSymbol";

const encoder = new TextEncoder();

function makeChunkedSseResponse(chunks: Uint8Array[], status = 200): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream as unknown as BodyInit, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("apiTransport.native", () => {
  let unregisterNav: (() => void) | null = null;

  beforeEach(() => {
    hoisted.expoFetch.mockReset();
    hoisted.handleLocalApiRequest.mockReset();
    hoisted.mode = "remote";
    hoisted.origin = "https://eidolon.example.com";
    hoisted.token = "test-bearer-token";
  });

  afterEach(() => {
    unregisterNav?.();
    unregisterNav = null;
  });

  it("matches upstream CONSENT_REQUIRED and redirectFor contract", () => {
    expect(CONSENT_REQUIRED).toBe(428);
    expect(redirectFor(401)).toBe("/");
    expect(redirectFor(428)).toBe("/consent");
    expect(redirectFor(200)).toBeNull();
    expect(redirectFor(500)).toBeNull();
  });

  it("injects x-timezone and Bearer token in apiHeaders only when token is present", () => {
    const withToken = apiHeaders({ "content-type": "application/json" });
    expect(withToken.get("x-timezone")).toBeTruthy();
    expect(withToken.get("authorization")).toBe("Bearer test-bearer-token");
    expect(withToken.get("content-type")).toBe("application/json");

    hoisted.token = null;
    const withoutToken = apiHeaders();
    expect(withoutToken.get("x-timezone")).toBeTruthy();
    expect(withoutToken.get("authorization")).toBeNull();
  });

  it("notifies registered auth navigator on 401 and 428 responses in remote mode only", () => {
    const nav = vi.fn();
    unregisterNav = registerAuthNavigator(nav);

    followRedirect(new Response(null, { status: 200 }));
    followRedirect(new Response(null, { status: 401 }));
    followRedirect(new Response(null, { status: 428 }));
    followRedirect(new Response(null, { status: 500 }));

    expect(nav.mock.calls).toEqual([[401], [428]]);

    // Local mode must never invoke authNavigator on 401 / 428.
    nav.mockClear();
    hoisted.mode = "local";
    followRedirect(new Response(null, { status: 401 }));
    followRedirect(new Response(null, { status: 428 }));
    expect(nav).not.toHaveBeenCalled();
  });

  it("resolves active server origin, enforces omit/no-store, and adds SSE headers for /turns and /bar/visits", async () => {
    hoisted.expoFetch.mockResolvedValue(new Response("{}", { status: 200 }));

    await api("/api/conversations/c1/turns", { method: "POST", body: "{}" });
    expect(hoisted.expoFetch).toHaveBeenCalledTimes(1);
    const [turnsUrl, turnsInit] = hoisted.expoFetch.mock.calls[0] as [string, RequestInit];
    expect(turnsUrl).toBe("https://eidolon.example.com/api/conversations/c1/turns");
    expect(turnsInit.credentials).toBe("omit");
    expect(turnsInit.cache).toBe("no-store");
    const turnsHeaders = turnsInit.headers as Headers;
    expect(turnsHeaders.get("authorization")).toBe("Bearer test-bearer-token");
    expect(turnsHeaders.get("accept")).toBe("text/event-stream");
    expect(turnsHeaders.get("accept-encoding")).toBe("identity");

    await api("/api/bar/visits", { method: "POST", body: "{}" });
    const [barUrl, barInit] = hoisted.expoFetch.mock.calls[1] as [string, RequestInit];
    expect(barUrl).toBe("https://eidolon.example.com/api/bar/visits");
    const barHeaders = barInit.headers as Headers;
    expect(barHeaders.get("accept")).toBe("text/event-stream");
    expect(barHeaders.get("accept-encoding")).toBe("identity");

    await api("/api/account");
    const [accUrl, accInit] = hoisted.expoFetch.mock.calls[2] as [string, RequestInit];
    expect(accUrl).toBe("https://eidolon.example.com/api/account");
    const accHeaders = accInit.headers as Headers;
    expect(accHeaders.get("accept")).toBeNull();
    expect(accHeaders.get("accept-encoding")).toBeNull();
  });

  it("routes relative /api/* paths directly to LocalRouter in local mode without activeOrigin or authNavigator", async () => {
    hoisted.mode = "local";
    hoisted.origin = null;
    const nav = vi.fn();
    unregisterNav = registerAuthNavigator(nav);

    const localRes: LocalTransportResponse = {
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ detail: "API Key 无效", code: "own_key" }),
      text: async () => '{"detail":"API Key 无效","code":"own_key"}',
      arrayBuffer: async () => new ArrayBuffer(0),
    };
    hoisted.handleLocalApiRequest.mockResolvedValue(localRes);

    const res = await api("/api/characters", { method: "GET" });
    expect(res).toBe(localRes);
    expect(hoisted.handleLocalApiRequest).toHaveBeenCalledWith("/api/characters", { method: "GET" });
    expect(hoisted.expoFetch).not.toHaveBeenCalled();
    expect(nav).not.toHaveBeenCalled();
  });

  it("streams in-process LOCAL_SSE_STREAM events and calls abort() + iterator.return() on early break", async () => {
    const abort = vi.fn();
    const iteratorReturn = vi.fn(async () => ({ value: undefined, done: true as const }));

    let idx = 0;
    const items = [
      { type: "user", text: "你好" },
      { type: "delta", segment: 0, lang: "ja", text: "こんにちは" },
      { type: "done", text: "end" },
    ];

    const stream: AsyncIterable<(typeof items)[number]> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (idx < items.length) {
              return { value: items[idx++], done: false };
            }
            return { value: undefined, done: true };
          },
          return: iteratorReturn,
        };
      },
    };

    const localSseRes: LocalTransportResponse = {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers({ "content-type": "text/event-stream" }),
      json: async () => ({}),
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
      [LOCAL_SSE_STREAM]: { stream, abort },
    };

    const onFailure = vi.fn(async () => {});
    const received: unknown[] = [];

    for await (const ev of readServerSentEvents(localSseRes as unknown as Response, onFailure)) {
      received.push(ev);
      if (received.length === 1) break;
    }

    expect(onFailure).not.toHaveBeenCalled();
    expect(received).toEqual([{ type: "user", text: "你好" }]);
    expect(iteratorReturn).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("delegates non-ok LOCAL_SSE_STREAM response to onFailure without iterating", async () => {
    const abort = vi.fn();
    const iterSpy = vi.fn();
    const localErrRes: LocalTransportResponse = {
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ detail: "密钥错误", code: "own_key" }),
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
      [LOCAL_SSE_STREAM]: {
        stream: {
          [Symbol.asyncIterator]: iterSpy,
        },
        abort,
      },
    };

    const onFailure = vi.fn(async () => {});
    const received: unknown[] = [];
    for await (const ev of readServerSentEvents(localErrRes as unknown as Response, onFailure)) {
      received.push(ev);
    }
    expect(received).toEqual([]);
    expect(onFailure).toHaveBeenCalledWith(localErrRes);
    expect(iterSpy).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });

  it("parses multi-chunk UTF-8 Chinese/Japanese/emoji SSE frames split mid-codepoint", async () => {
    const payload = [
      `data: ${JSON.stringify({ type: "delta", segment: 0, lang: "ja", text: "おはよう🌸" })}\n\n`,
      `data: ${JSON.stringify({ type: "delta", segment: 0, lang: "zh", text: "早上好，制作人！" })}\n\n`,
      `data: ${JSON.stringify({ type: "done", text: "完成🎉" })}\n\n`,
    ].join("");

    const raw = encoder.encode(payload);
    // Split aggressively into 2-byte chunks so every 3-byte CJK and 4-byte emoji spans chunks.
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < raw.length; i += 2) {
      chunks.push(raw.subarray(i, i + 2));
    }

    const res = makeChunkedSseResponse(chunks, 200);
    const onFailure = vi.fn(async () => {});
    const events: unknown[] = [];

    for await (const ev of readServerSentEvents(res, onFailure)) {
      events.push(ev);
    }

    expect(onFailure).not.toHaveBeenCalled();
    expect(events).toEqual([
      { type: "delta", segment: 0, lang: "ja", text: "おはよう🌸" },
      { type: "delta", segment: 0, lang: "zh", text: "早上好，制作人！" },
      { type: "done", text: "完成🎉" },
    ]);
  });

  it("cancels and releases reader on early break from a Remote SSE stream", async () => {
    const cancel = vi.fn(async () => {});
    const releaseLock = vi.fn();
    let reads = 0;
    const fakeRes = {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            reads += 1;
            if (reads === 1) {
              return {
                value: encoder.encode(
                  `data: ${JSON.stringify({ n: 1 })}\n\ndata: ${JSON.stringify({ n: 2 })}\n\n`,
                ),
                done: false,
              };
            }
            return { value: undefined, done: true };
          },
          cancel,
          releaseLock,
        }),
      },
    } as unknown as Response;

    const onFailure = vi.fn(async () => {});
    const received: unknown[] = [];
    for await (const ev of readServerSentEvents(fakeRes, onFailure)) {
      received.push(ev);
      break;
    }

    expect(received).toEqual([{ n: 1 }]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it("delegates non-2xx responses and null bodies to onFailure without yielding", async () => {
    const failedRes = new Response(JSON.stringify({ detail: "限额用完" }), { status: 429 });
    const onFailure = vi.fn(async (res: Response) => {
      throw new Error(`HTTP ${res.status}`);
    });

    const consume = async () => {
      const items: unknown[] = [];
      for await (const ev of readServerSentEvents(failedRes, onFailure)) {
        items.push(ev);
      }
      return items;
    };

    await expect(consume()).rejects.toThrow("HTTP 429");
    expect(onFailure).toHaveBeenCalledWith(failedRes);

    const emptyBodyRes = new Response(null, { status: 200 });
    const onEmptyFailure = vi.fn(async () => {});
    const items: unknown[] = [];
    for await (const ev of readServerSentEvents(emptyBodyRes, onEmptyFailure)) {
      items.push(ev);
    }
    expect(items).toEqual([]);
    expect(onEmptyFailure).toHaveBeenCalledWith(emptyBodyRes);
  });
});
