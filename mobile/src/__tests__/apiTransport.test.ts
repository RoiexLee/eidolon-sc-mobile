import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  expoFetch: vi.fn(),
  origin: "https://eidolon.example.com" as string | null,
  token: "test-bearer-token" as string | null,
}));

vi.mock("expo/fetch", () => ({
  fetch: hoisted.expoFetch,
}));

vi.mock("@mobile/runtime/storage", () => ({
  getActiveServerOrigin: () => hoisted.origin,
  getActiveBearerToken: () => hoisted.token,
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

  it("notifies registered auth navigator on 401 and 428 responses", () => {
    const nav = vi.fn();
    unregisterNav = registerAuthNavigator(nav);

    followRedirect(new Response(null, { status: 200 }));
    followRedirect(new Response(null, { status: 401 }));
    followRedirect(new Response(null, { status: 428 }));
    followRedirect(new Response(null, { status: 500 }));

    expect(nav.mock.calls).toEqual([[401], [428]]);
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
