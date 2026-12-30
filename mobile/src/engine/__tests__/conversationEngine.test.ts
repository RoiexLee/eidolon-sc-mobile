import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TurnEvent } from "@/lib/api";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import { listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { clearWeatherCacheForTest } from "@mobile/engine/prompt/weather";

const encoder = new TextEncoder();

function makeOpenAiSseResponse(
  chunks: string[],
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_cache_hit_tokens?: number },
): Response {
  const frames = chunks.map(
    (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
  );
  if (usage) {
    frames.push(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
  }
  frames.push("data: [DONE]\n\n");

  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(encoder.encode(frames[i++]));
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream as unknown as BodyInit, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collectEvents(gen: AsyncGenerator<TurnEvent>): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const ev of gen) {
    out.push(ev);
  }
  return out;
}

describe("LocalConversationEngine", () => {
  let store: LocalStore;
  let characterId: string;
  let settings: LocalLlmSettings | null;

  beforeEach(() => {
    clearWeatherCacheForTest();
    store = new LocalStore(openNodeSqlite(":memory:"));
    characterId = listBundledCharacters()[0].id;
    settings = {
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-chat-test-1234",
        model: "deepseek-chat",
      },
    };
  });

  afterEach(async () => {
    await store.close();
  });

  it("streams a full turn, strips delivery cues, persists messages & metrics, and keeps ADR-0020 prompt layout", async () => {
    const conv = await store.createConversation(characterId);
    const capturedBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({ current: { weather_code: 0, temperature_2m: 22.4 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/chat/completions")) {
        capturedBodies.push(JSON.parse(String(init?.body)));
        return makeOpenAiSseResponse(
          [
            "<ja>[happily] おはよう、",
            "プロデューサーさん！</ja><zh>早上好，",
            "制作人！</zh>",
          ],
          { prompt_tokens: 300, completion_tokens: 45, prompt_cache_hit_tokens: 180 },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => new Date("2026-05-01T01:00:00.000Z"),
    });

    const events = await collectEvents(
      engine.runTurn(conv.id, "  早安！  ", { timeZone: "Asia/Shanghai" }),
    );

    expect(events[0]).toEqual({ type: "user", text: "早安！" });
    const deltas = events.filter((e) => e.type === "delta");
    const jaDelta = deltas
      .filter((d) => d.lang === "ja")
      .map((d) => d.text)
      .join("");
    const zhDelta = deltas
      .filter((d) => d.lang === "zh")
      .map((d) => d.text)
      .join("");
    expect(jaDelta).toBe("おはよう、プロデューサーさん！");
    expect(zhDelta).toBe("早上好，制作人！");

    const doneEvent = events[events.length - 1];
    expect(doneEvent.type).toBe("done");
    if (doneEvent.type === "done") {
      expect(doneEvent.affinity).toBeNull();
      expect(doneEvent.message.role).toBe("character");
      expect(doneEvent.message.ja).toBe("おはよう、プロデューサーさん！");
      expect(doneEvent.message.zh).toBe("早上好，制作人！");
      expect(doneEvent.message.segments).toEqual([
        { ja: "おはよう、プロデューサーさん！", zh: "早上好，制作人！" },
      ]);
    }

    // Stored messages & metrics
    const stored = store.listMessages(conv.id);
    expect(stored).toHaveLength(2);
    expect(store.getUsageSummary()).toEqual({
      totalTurns: 1,
      totalInputTokens: 300,
      totalOutputTokens: 45,
    });

    // Run a 2nd turn to confirm history sits between stable system prompt and dynamic system prompt.
    await collectEvents(engine.runTurn(conv.id, "今天安排是什么？"));
    expect(capturedBodies).toHaveLength(2);
    const secondMessages = capturedBodies[1].messages as Array<{ role: string; content: string }>;
    expect(secondMessages[0].role).toBe("system"); // stable prefix
    expect(secondMessages[1]).toEqual({ role: "user", content: "早安！" });
    expect(secondMessages[2].role).toBe("assistant");
    expect(secondMessages[3].role).toBe("system"); // dynamic per-turn `# 此刻`
    expect(secondMessages[4]).toEqual({ role: "user", content: "今天安排是什么？" });
  });

  it("ignores weather failures silently without blocking the conversation", async () => {
    const conv = await store.createConversation(characterId);
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("api.open-meteo.com")) {
        throw new Error("Network unreachable");
      }
      return makeOpenAiSseResponse(["<ja>大丈夫だよ</ja><zh>没关系哦</zh>"]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const events = await collectEvents(engine.runTurn(conv.id, "外面下雨了吗"));
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events[events.length - 1]?.type).toBe("done");
  });

  it("automatically generates and stores conversation title on the 3rd user turn using background model", async () => {
    settings = {
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-chat-1234",
        model: "deepseek-chat",
      },
      background: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-bg-5678",
        model: "gpt-4.1-mini",
      },
    };

    const conv = await store.createConversation(characterId);
    const registered: AbortController[] = [];
    const unregistered: AbortController[] = [];

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      if (target.includes("api.openai.com")) {
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe("gpt-4.1-mini");
        return makeOpenAiSseResponse(["标题：「排练后的甜品约定」！"]);
      }
      return makeOpenAiSseResponse(["<ja>うん！</ja><zh>嗯！</zh>"]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      registerAbort: (ctrl) => {
        registered.push(ctrl);
        return () => unregistered.push(ctrl);
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await collectEvents(engine.runTurn(conv.id, "第一句"));
    expect(store.getConversation(conv.id)?.title).toBeNull();
    await collectEvents(engine.runTurn(conv.id, "第二句"));
    expect(store.getConversation(conv.id)?.title).toBeNull();
    await collectEvents(engine.runTurn(conv.id, "排练完一起吃甜品吧"));

    await engine.waitForPendingTitles();
    expect(store.getConversation(conv.id)?.title).toBe("排练后的甜品约定");
    expect(registered).toHaveLength(1);
    expect(unregistered).toHaveLength(1);
  });

  it("yields a single error event on LLM auth failure and rejects missing config or blank text", async () => {
    const conv = await store.createConversation(characterId);

    const fetch401 = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("api.open-meteo.com")) return new Response("{}", { status: 500 });
      return new Response("Unauthorized", { status: 401 });
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetch401 as unknown as typeof fetch,
    });

    const blankEvents = await collectEvents(engine.runTurn(conv.id, "   "));
    expect(blankEvents).toEqual([{ type: "error", message: "没有收到要说的话。" }]);

    const authEvents = await collectEvents(engine.runTurn(conv.id, "你好"));
    expect(authEvents.filter((e) => e.type === "error")).toEqual([
      { type: "error", message: "API Key 无效或权限不足，请检查设置", code: "own_key" },
    ]);
    // Failed turn must leave zero orphan user messages in SQLite (matching upstream engine.py).
    expect(store.listMessages(conv.id)).toHaveLength(0);
  });

  it("skips Open-Meteo location weather lookup for manually entered (0, 0) cities", async () => {
    await store.saveProfile({
      form_of_address: null,
      gender: null,
      timezone: "Asia/Shanghai",
      birthday: null,
      city: {
        name: "自定义城市",
        adm2: "自定义城市",
        adm1: "",
        country: "",
        latitude: 0,
        longitude: 0,
      },
    });
    const conv = await store.createConversation(characterId);
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({ current: { weather_code: 0, temperature_2m: 20 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return makeOpenAiSseResponse(["<ja>わかった</ja><zh>知道了</zh>"]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const events = await collectEvents(engine.runTurn(conv.id, "今天怎么样"));
    expect(events[events.length - 1]?.type).toBe("done");
    expect(requestedUrls.some((u) => u.includes("latitude=0&longitude=0"))).toBe(false);
  });

  it("exits cleanly without yielding error or persisting dirty empty reply when aborted mid-stream", async () => {
    const conv = await store.createConversation(characterId);
    const controller = new AbortController();

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("api.open-meteo.com")) return new Response("{}", { status: 500 });
      let step = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(streamCtrl) {
          if (step === 0) {
            step += 1;
            streamCtrl.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "<ja>えっと" } }] })}\n\n`,
              ),
            );
            return;
          }
          // Abort while waiting for the next chunk.
          controller.abort();
          streamCtrl.error(
            Object.assign(new Error("The operation was aborted."), { name: "AbortError" }),
          );
        },
      });
      expect(init?.signal).toBe(controller.signal);
      return new Response(stream as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const events = await collectEvents(
      engine.runTurn(conv.id, "你好", { signal: controller.signal }),
    );
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.some((e) => e.type === "done")).toBe(false);
    expect(store.listMessages(conv.id)).toHaveLength(0); // aborted turn leaves no orphan user message
  });
});
