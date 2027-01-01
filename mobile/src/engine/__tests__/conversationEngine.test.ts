import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TurnEvent } from "@/lib/api";
import {
  LocalConversationEngine,
  type EngineTurnEvent,
} from "@mobile/engine/conversation/engine";
import { RESPOND_TO_GIFTS } from "@mobile/engine/conversation/narrations";
import { generateConversationTitle } from "@mobile/engine/conversation/titles";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import { createCallHurtWindow } from "@mobile/engine/enhancement/affinityJudge";
import { tokenizeForFts } from "@mobile/engine/enhancement/memory";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { RECALL_STORY_TOOL } from "@mobile/engine/stories/storyCorpus";
import {
  getTrueHerCycleState,
  HER_CYCLE_SEED_PREF_KEY,
} from "@mobile/engine/gameplay/herCycle";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import { getPhotoImage, getPhotoStatus } from "@mobile/engine/photos/photos";
import { getBundledCharacter, listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { clearWeatherCacheForTest } from "@mobile/engine/prompt/weather";
import { ensureWeekJobs, localNowInZone, saveWeekPlacements } from "@mobile/engine/schedule/schedule";
import { createServiceStatusTracker } from "@mobile/engine/serviceStatus";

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

async function collectEvents(
  gen: AsyncGenerator<EngineTurnEvent>,
): Promise<EngineTurnEvent[]> {
  const out: EngineTurnEvent[] = [];
  for await (const ev of gen) {
    out.push(ev);
  }
  return out;
}

function makeToolCallSseResponse(
  calls: Array<{ id: string; name: string; arguments?: Record<string, unknown> }>,
): Response {
  const frames = calls.map(
    (c, index) =>
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index,
                  id: c.id,
                  type: "function",
                  function: {
                    name: c.name,
                    arguments: JSON.stringify(c.arguments ?? {}),
                  },
                },
              ],
            },
          },
        ],
      })}\n\n`,
  );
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

// Valid minimal 1x1 PNG header bytes (base64) for local image generation tests.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("LocalConversationEngine", () => {
  let store: LocalStore;
  let characterId: string;
  let settings: LocalLlmSettings | null;

  beforeEach(async () => {
    clearWeatherCacheForTest();
    store = new LocalStore(openNodeSqlite(":memory:"));
    // Keep non-cycle tests deterministic; A3 test explicitly enables cycles with a fixed seed.
    await store.setLocalPref("cycles_enabled", "0");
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

  it("A1: injects gift and reach-out narrations into pendingPrefix and historical turns", async () => {
    const conv = await store.createConversation(characterId);
    const char = getBundledCharacter(characterId)!;
    const likedGiftId = char.liked_gifts[0] ?? "flower_bouquet";

    // Insert a prior reach-out and a subsequent gift event before user's turn.
    await store.enqueueWrite(() => {
      store.getDatabase().run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
        [
          conv.id,
          characterId,
          "プロデューサーさん、今大丈夫？",
          "制作人，现在方便吗？",
          JSON.stringify([{ ja: "プロデューサーさん、今大丈夫？", zh: "制作人，现在方便吗？" }]),
          "<ja>プロデューサーさん、今大丈夫？</ja><zh>制作人，现在方便吗？</zh>",
          "2026-05-01T00:10:00.000Z",
        ],
      );
    });
    await store.appendConversationEvent(
      conv.id,
      "gift",
      { gift_id: likedGiftId, gift_name: "花束", liked: true },
      "2026-05-01T00:20:00.000Z",
    );

    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return makeOpenAiSseResponse(["<ja>ありがとう！</ja><zh>谢谢！</zh>"]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => new Date("2026-05-01T01:00:00.000Z"),
    });

    await collectEvents(
      engine.runTurn(conv.id, "送你一点小礼物", { timeZone: "Asia/Shanghai", enableTools: false }),
    );
    const firstMsgs = capturedBodies[0].messages as Array<{ role: string; content: string }>;
    const currentUser = firstMsgs[firstMsgs.length - 1];
    expect(currentUser.role).toBe("user");
    expect(currentUser.content).toContain("你先给制作人发了");
    expect(currentUser.content).toContain("制作人送给你一份");
    expect(currentUser.content).toContain("这是你喜欢的东西。");
    expect(currentUser.content).toContain(RESPOND_TO_GIFTS);
    expect(currentUser.content).toContain("送你一点小礼物");

    // On turn 2, the narration moves onto the historical user turn and no longer repeats RESPOND_TO_GIFTS.
    await collectEvents(
      engine.runTurn(conv.id, "喜欢就好", { timeZone: "Asia/Shanghai", enableTools: false }),
    );
    const secondMsgs = capturedBodies[1].messages as Array<{ role: string; content: string }>;
    expect(secondMsgs[1].content).toContain("制作人送给你一份");
    expect(secondMsgs[secondMsgs.length - 1].content).toBe("喜欢就好");
  });

  it("A2: passes occasion, lastContact, recent moments/letters in dynamic prompt without polluting cacheable messages[0], and adapts voice cue instructions by ttsModel", async () => {
    const conv = await store.createConversation(characterId);
    const now = new Date("2026-05-05T03:00:00.000Z");

    // Seed one recent moment and one written letter.
    await store.enqueueWrite(() => {
      const db = store.getDatabase();
      db.run(
        `INSERT INTO moments (character_id, ja, zh, segments_json, image_blob, image_mime, place_id, liked, seen, created_at)
         VALUES (?, ?, ?, '{}', NULL, NULL, NULL, 1, 1, ?)`,
        [characterId, "今日はいい天気だね！", "今天天气真好！", "2026-05-05T01:00:00.000Z"],
      );
      db.run(
        `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
        [
          characterId,
          JSON.stringify(["close"]),
          "2026-05-04",
          "2026-05-04T12:00:00.000Z",
          "プロデューサーさんへ",
          JSON.stringify([
            { ja: "いつもありがとう。", zh: "一直以来谢谢你。" },
            { ja: "これからもよろしくね。", zh: "今后也请多关照。" },
          ]),
        ],
      );
    });

    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return makeOpenAiSseResponse(["<ja>うん！</ja><zh>嗯！</zh>"]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => now,
    });

    // Directed TTS model (`s3-pro`) -> includes `<whisper>` in messages[0], recent moments/letters only in dynamic system message.
    await collectEvents(
      engine.runTurn(conv.id, "你好呀", {
        timeZone: "Asia/Shanghai",
        ttsModel: "s3-pro",
        enableTools: false,
      }),
    );
    const msgs1 = capturedBodies[0].messages as Array<{ role: string; content: string }>;
    expect(msgs1[0].content).toContain("<whisper>");
    expect(msgs1[0].content).not.toContain("你最近发的朋友圈");
    expect(msgs1[0].content).not.toContain("你写给制作人的信");
    const dynamic1 = msgs1[msgs1.length - 2].content;
    expect(dynamic1).toContain("你最近发的朋友圈");
    expect(dynamic1).toContain("今日はいい天気だね！");
    expect(dynamic1).toContain("你写给制作人的信");
    expect(dynamic1).toContain("プロデューサーさんへ");

    // Silent (no ttsModel) & `forCall: true` -> omits cue markup instructions and uses in-call occasion.
    await collectEvents(
      engine.runTurn(conv.id, "喂？听得到吗", {
        timeZone: "Asia/Shanghai",
        forCall: true,
      }),
    );
    const msgs2 = capturedBodies[1].messages as Array<{ role: string; content: string }>;
    expect(msgs2[0].content).not.toContain("[shyly]");
    const dynamic2 = msgs2[msgs2.length - 2].content;
    expect(dynamic2).toContain("制作人正在和你打电话。");
  });

  it("A3: injects hidden true cycleLines and persists unwell event once per period", async () => {
    await store.setLocalPref("cycles_enabled", "1");
    await store.setLocalPref(HER_CYCLE_SEED_PREF_KEY, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");

    // Find a date in 2026 where this character is in her true hidden period.
    let periodDate: Date | null = null;
    let periodFirstDay = "";
    for (let dayOffset = 0; dayOffset < 60; dayOffset += 1) {
      const candidate = new Date(Date.UTC(2026, 3, 1 + dayOffset, 4, 0, 0));
      const state = getTrueHerCycleState(store, characterId, "Asia/Shanghai", candidate);
      if (state.daysKind === "period" && state.firstDay) {
        periodDate = candidate;
        periodFirstDay = state.firstDay;
        break;
      }
    }
    expect(periodDate).not.toBeNull();

    const conv = await store.createConversation(characterId);
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return makeOpenAiSseResponse(["<ja>ちょっと疲れたかも…</ja><zh>可能有点累了……</zh>"]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => periodDate!,
    });

    const events1 = await collectEvents(
      engine.runTurn(conv.id, "今天还好吗", { timeZone: "Asia/Shanghai", enableTools: false }),
    );
    const dynamicPrompt = (
      capturedBodies[0].messages as Array<{ role: string; content: string }>
    )[1].content;
    expect(dynamicPrompt).toContain("这是你自己身体的事");

    const done1 = events1.find((e) => e.type === "done");
    expect(done1?.type).toBe("done");
    if (done1?.type === "done") {
      expect(done1.unwell?.kind).toBe("unwell");
      expect(done1.unwell?.first_day).toBe(periodFirstDay);
      expect(typeof done1.unwell?.days_ago).toBe("number");
    }

    // Second turn within the same period must NOT duplicate the `unwell` event.
    const events2 = await collectEvents(
      engine.runTurn(conv.id, "喝点热的吧", { timeZone: "Asia/Shanghai", enableTools: false }),
    );
    const done2 = events2.find((e) => e.type === "done");
    if (done2?.type === "done") {
      expect(done2.unwell).toBeUndefined();
    }
    const unwellCount = store
      .listMessages(conv.id)
      .filter((r) => "type" in r && r.type === "event" && r.kind === "unwell").length;
    expect(unwellCount).toBe(1);
  });

  it("A4: creates pending photo, attaches to message, generates image asynchronously, and reports image service status", async () => {
    const conv = await store.createConversation(characterId);
    const statusTracker = createServiceStatusTracker();

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/images/generations")) {
        return new Response(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.endsWith("/chat/completions")) {
        return makeOpenAiSseResponse([
          "<photo>\nshot: selfie\nframing: upper body\nplace: cafe, indoors, day\noutfit: white shirt\naction: smile\nnote: 咖啡店自拍\n</photo>",
          "<ja>はい、撮ったよ！</ja><zh>好，拍好啦！</zh>",
        ]);
      }
      return new Response("{}", { status: 404 });
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      statusTracker,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const photoResults: Array<{ id: string; status: string }> = [];
    const events = await collectEvents(
      engine.runTurn(conv.id, "发一张自拍吧", {
        imageConfig: {
          api_format: "openai",
          base_url: "https://img.example.com/v1",
          api_key: "sk-img-key",
          model: "nai-diffusion-4-5-full",
        },
        enableTools: false,
        awaitBackground: true,
        onPhotoResult: (p) => photoResults.push({ id: p.id, status: p.status }),
      }),
    );

    const photoEv = events.find((e) => e.type === "photo");
    expect(photoEv).toBeDefined();
    expect(photoEv?.type).toBe("photo");
    if (photoEv?.type === "photo") {
      expect(photoEv.status).toBe("pending");
      expect(getPhotoStatus(store, photoEv.id)).toEqual({
        id: photoEv.id,
        status: "ready",
        reason: null,
      });
      expect(getPhotoImage(store, photoEv.id)?.contentType).toBe("image/webp");
      expect(photoResults).toEqual([{ id: photoEv.id, status: "ready" }]);
    }

    const doneEv = events.find((e) => e.type === "done");
    if (doneEv?.type === "done") {
      expect(doneEv.message.photo?.id).toBe(photoEv?.type === "photo" ? photoEv.id : "");
    }
    expect(statusTracker.snapshot(["image"]).services).toEqual([
      { service: "image", status: "ok" },
    ]);
  });

  it("A5 + P1-04a: isolates call hurt window from text affinity_hurts, hangs up calls without ending conversation, and keeps subsequent neutral text turns open", async () => {
    const conv = await store.createConversation(characterId);
    const enhancementKeys: LocalEnhancementKeys = {
      judge: {
        provider: "jev",
        apiKey: "sk-judge-test",
        baseUrl: "https://judge.example.com/v1",
        model: "typesafe/jev-1.16",
      },
    };

    let judgeMode: "out_of_line" | "neutral" = "out_of_line";
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/systemone")) {
        return new Response(
          JSON.stringify({
            answers:
              judgeMode === "out_of_line"
                ? {
                    affinity: { probabilities: { "0": 0.99, "1": 0.0, "2": 0.0, "3": 0.0, "4": 0.0 } },
                    out_of_line: { noul: 0.99 },
                    manipulation: { noul: 0.01 },
                  }
                : {
                    affinity: { probabilities: { "0": 0.0, "1": 0.0, "2": 0.99, "3": 0.0, "4": 0.0 } },
                    out_of_line: { noul: 0.01 },
                    manipulation: { noul: 0.01 },
                  },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return makeOpenAiSseResponse(["<ja>もう切るね。</ja><zh>我先挂了。</zh>"]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      getEnhancementKeys: () => enhancementKeys,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const callWindow = createCallHurtWindow();

    // 1st out_of_line in call (warning only, doesn't hang up yet)
    await collectEvents(
      engine.runTurn(conv.id, "过分的话1", { forCall: true, callHurtWindow: callWindow }),
    );
    expect(store.getConversation(conv.id)?.ended).toBe(false);

    // 2nd out_of_line in same call -> triggers `hung_up` event while keeping conversation.ended === false
    const callEvents = await collectEvents(
      engine.runTurn(conv.id, "过分的话2", { forCall: true, callHurtWindow: callWindow }),
    );
    const callDone = callEvents.find((e) => e.type === "done");
    expect(callDone?.type).toBe("done");
    if (callDone?.type === "done") {
      expect(callDone.hungUp?.kind).toBe("hung_up");
      expect(callDone.hungUpReason).toBe("she_hung_up");
      expect(callDone.ended).toBeUndefined();
    }
    expect(store.getConversation(conv.id)?.ended).toBe(false);

    // Call turns must never pollute SQLite `affinity_hurts`.
    const hurtRowsAfterCall = store
      .getDatabase()
      .get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM affinity_hurts WHERE conversation_id = ?`, [
        conv.id,
      ]);
    expect(hurtRowsAfterCall?.cnt).toBe(0);

    // Neutral text turn right after call hang-up must NOT end the conversation!
    judgeMode = "neutral";
    const neutralTextEvents = await collectEvents(
      engine.runTurn(conv.id, "抱歉刚才失态了，聊聊今天的工作吧", { enableTools: false }),
    );
    const neutralTextDone = neutralTextEvents.find((e) => e.type === "done");
    expect(neutralTextDone?.type).toBe("done");
    if (neutralTextDone?.type === "done") {
      expect(neutralTextDone.ended).toBeUndefined();
      expect(neutralTextDone.hungUp).toBeUndefined();
    }
    expect(store.getConversation(conv.id)?.ended).toBe(false);

    // Two out_of_line text turns (counted purely in SQLite typed window) end the conversation.
    judgeMode = "out_of_line";
    const textWarnEvents = await collectEvents(
      engine.runTurn(conv.id, "文字过分的话1", { enableTools: false }),
    );
    const textWarnDone = textWarnEvents.find((e) => e.type === "done");
    if (textWarnDone?.type === "done") {
      expect(textWarnDone.ended).toBeUndefined();
    }
    expect(store.getConversation(conv.id)?.ended).toBe(false);

    const textEndEvents = await collectEvents(
      engine.runTurn(conv.id, "文字过分的话2", { enableTools: false }),
    );
    const textEndDone = textEndEvents.find((e) => e.type === "done");
    expect(textEndDone?.type).toBe("done");
    if (textEndDone?.type === "done") {
      expect(textEndDone.ended?.kind).toBe("ended");
      expect(textEndDone.hungUp).toBeUndefined();
    }
    expect(store.getConversation(conv.id)?.ended).toBe(true);
  });

  it("A7: executes on-demand look_up_weather & look_up_schedule tools, caps rounds at 2, and auto-falls back on HTTP 400", async () => {
    const conv = await store.createConversation(characterId);
    const now = new Date("2026-05-06T02:00:00.000Z"); // Wednesday 10:00 Asia/Shanghai
    const local = localNowInZone("Asia/Shanghai", now);
    const weekJobs = await ensureWeekJobs(store, local.week);
    const herJob = weekJobs.find((j) => j.character_id === characterId);
    if (herJob) {
      await saveWeekPlacements(
        store,
        local.week,
        [{ job_id: herJob.id, day: 5, slot: 0 }],
        "Asia/Shanghai",
        now,
      );
    }

    let chatCallIdx = 0;
    const chatBodies: Array<Record<string, unknown>> = [];
    let weatherHits = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        weatherHits += 1;
        return new Response(
          JSON.stringify({ current: { weather_code: 0, temperature_2m: 23 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/chat/completions")) {
        const body = JSON.parse(String(init?.body));
        chatBodies.push(body);
        chatCallIdx += 1;
        if (chatCallIdx === 1) {
          return makeToolCallSseResponse([
            { id: "call_w", name: "look_up_weather" },
            { id: "call_s", name: "look_up_schedule" },
          ]);
        }
        return makeOpenAiSseResponse([
          "<ja>東京は晴れで23度だよ！</ja><zh>东京现在是晴天23度哦！</zh>",
        ]);
      }
      return new Response("Not Found", { status: 404 });
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => now,
    });

    const events = await collectEvents(
      engine.runTurn(conv.id, "东京天气和这周排班怎么样？", { timeZone: "Asia/Shanghai" }),
    );
    expect(weatherHits).toBe(1);
    expect(events.some((e) => e.type === "looking-up" && e.what.join(",") === "weather,schedule")).toBe(
      true,
    );
    expect(chatBodies).toHaveLength(2);
    expect(Array.isArray(chatBodies[0].tools)).toBe(true);
    const secondMessages = chatBodies[1].messages as Array<{ role: string; content: string }>;
    const toolMessages = secondMessages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0].content).toContain("晴，23°C");

    // Test relay 400 fallback when tools are unsupported.
    clearWeatherCacheForTest();
    let fallbackStep = 0;
    const fallbackBodies: Array<Record<string, unknown>> = [];
    const fallbackFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({ current: { weather_code: 3, temperature_2m: 19 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body));
      fallbackBodies.push(body);
      fallbackStep += 1;
      if (fallbackStep === 1) {
        return new Response(
          JSON.stringify({ error: { message: "This relay does not support tools" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return makeOpenAiSseResponse(["<ja>ちゃんと聞こえてるよ</ja><zh>听得很清楚哦</zh>"]);
    });

    const fallbackEvents = await collectEvents(
      engine.runTurn(conv.id, "测试中转站回退", {
        timeZone: "Asia/Shanghai",
        fetchImpl: fallbackFetch as unknown as typeof fetch,
      }),
    );
    expect(fallbackEvents.some((e) => e.type === "error")).toBe(false);
    expect(fallbackEvents[fallbackEvents.length - 1]?.type).toBe("done");
    expect(fallbackBodies).toHaveLength(2);
    expect(Array.isArray(fallbackBodies[0].tools)).toBe(true);
    expect(fallbackBodies[1].tools).toBeUndefined();
    const fallbackSystemMessages = (
      fallbackBodies[1].messages as Array<{ role: string; content: string }>
    ).filter((m) => m.role === "system");
    const fallbackDynamic = fallbackSystemMessages[fallbackSystemMessages.length - 1]?.content;
    expect(fallbackDynamic).toContain("阴，19°C");
  });

  it("titles.ts reports memory_llm health to statusTracker on success and failure", async () => {
    const tracker = createServiceStatusTracker();
    const okFetch = vi.fn(async () => makeOpenAiSseResponse(["「一起排练」"]));
    const title = await generateConversationTitle(
      settings!.chat,
      "櫻木真乃",
      [{ role: "user", content: "去排练吧" }],
      okFetch as unknown as typeof fetch,
      undefined,
      tracker,
    );
    expect(title).toBe("一起排练");
    expect(tracker.snapshot(["memory_llm"]).services).toEqual([
      { service: "memory_llm", status: "ok" },
    ]);

    const failTracker = createServiceStatusTracker();
    const failFetch = vi.fn(async () => new Response("server down", { status: 500 }));
    const failed = await generateConversationTitle(
      settings!.chat,
      "櫻木真乃",
      [{ role: "user", content: "去排练吧" }],
      failFetch as unknown as typeof fetch,
      undefined,
      failTracker,
    );
    expect(failed).toBeNull();
    expect(failTracker.snapshot(["memory_llm"]).services).toEqual([
      { service: "memory_llm", status: "down" },
    ]);
  });

  it("A4 + Judge: gates photo generation on PHOTO_JUDGE_QUESTIONS probability", async () => {
    const conv = await store.createConversation(characterId);
    let judgePhotoProb = 0.05;
    let imageCalls = 0;

    const enhancementKeys: LocalEnhancementKeys = {
      judge: {
        provider: "jev",
        apiKey: "sk-judge-photo",
        baseUrl: "https://judge.example.com/v1",
        model: "typesafe/jev-1.16",
      },
    };

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/systemone")) {
        const body = JSON.parse(String(init?.body)) as { questions?: Record<string, unknown> };
        expect(body.questions && "photo" in body.questions).toBe(true);
        return new Response(
          JSON.stringify({
            answers: {
              affinity: { probabilities: { "0": 0, "1": 0, "2": 1, "3": 0, "4": 0 } },
              out_of_line: { noul: 0.01 },
              manipulation: { noul: 0.01 },
              photo: { noul: judgePhotoProb },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/images/generations")) {
        imageCalls += 1;
        return new Response(JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return makeOpenAiSseResponse([
        "<photo>\nshot: selfie\nframing: upper body\nplace: studio, indoors\noutfit: casual\naction: smile\nnote: 练习室自拍\n</photo>",
        "<ja>はい！</ja><zh>好的！</zh>",
      ]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      getEnhancementKeys: () => enhancementKeys,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const imageConfig = {
      api_format: "openai" as const,
      base_url: "https://img.example.com/v1",
      api_key: "sk-img",
      model: "nai-diffusion-4-5-full",
    };

    // Judge says not asked (0.05 < 0.5) -> photo tag silently stripped, zero image API calls
    const deniedEvents = await collectEvents(
      engine.runTurn(conv.id, "今天练舞累吗", {
        imageConfig,
        enableTools: false,
        awaitBackground: true,
      }),
    );
    expect(deniedEvents.some((e) => e.type === "photo")).toBe(false);
    expect(imageCalls).toBe(0);

    // Judge says asked (0.95 >= 0.5) -> photo created and generated
    judgePhotoProb = 0.95;
    const allowedEvents = await collectEvents(
      engine.runTurn(conv.id, "发张自拍给我看看吧", {
        imageConfig,
        enableTools: false,
        awaitBackground: true,
      }),
    );
    expect(allowedEvents.some((e) => e.type === "photo")).toBe(true);
    expect(imageCalls).toBe(1);
  });

  it("A7: caps tool-call loops at 2 rounds and sends tool_choice='none' on final round", async () => {
    const conv = await store.createConversation(characterId);
    const chatBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({ current: { weather_code: 0, temperature_2m: 20 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body));
      chatBodies.push(body);
      if (chatBodies.length <= 2) {
        return makeToolCallSseResponse([
          { id: `call_${chatBodies.length}`, name: "look_up_weather" },
        ]);
      }
      return makeOpenAiSseResponse(["<ja>見たよ、晴れだった！</ja><zh>看啦，是晴天！</zh>"]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const events = await collectEvents(engine.runTurn(conv.id, "帮我反复看下天气"));
    expect(chatBodies).toHaveLength(3);
    expect(chatBodies[0].tool_choice).toBeUndefined();
    expect(chatBodies[1].tool_choice).toBeUndefined();
    expect(chatBodies[2].tool_choice).toBe("none");
    expect(events[events.length - 1]?.type).toBe("done");
  });

  it("P1-06a: enables recall_story & on-demand tools during voice calls (forCall: true) even without Judge", async () => {
    const storyDb = openNodeSqlite(":memory:");
    try {
      storyDb.exec(`
        CREATE TABLE episodes (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          source TEXT NOT NULL,
          title TEXT NOT NULL,
          imported_from TEXT NOT NULL DEFAULT 'csv',
          imported_at TEXT NOT NULL
        );
        CREATE TABLE episode_cast (
          episode_id TEXT NOT NULL,
          character_id TEXT NOT NULL,
          PRIMARY KEY (episode_id, character_id)
        );
        CREATE TABLE episode_lines (
          episode_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          speaker TEXT NOT NULL,
          ja TEXT NOT NULL,
          zh TEXT NOT NULL,
          PRIMARY KEY (episode_id, seq)
        );
        CREATE TABLE episode_passages (
          episode_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          text TEXT NOT NULL,
          model TEXT NOT NULL,
          embedding BLOB NOT NULL,
          PRIMARY KEY (episode_id, seq)
        );
        CREATE VIRTUAL TABLE episode_passages_fts USING fts5(
          tokens,
          tokenize='unicode61 remove_diacritics 0',
          content=''
        );
      `);
      storyDb.run(
        `INSERT INTO episodes (id, category, source, title, imported_from, imported_at)
         VALUES (?, ?, ?, ?, 'csv', '2026-01-01T00:00:00Z')`,
        ["ep_wing_call_1", "WING", "W.I.N.G. 篇", "雨后天台的约定"],
      );
      storyDb.run(`INSERT INTO episode_cast (episode_id, character_id) VALUES (?, ?)`, [
        "ep_wing_call_1",
        characterId,
      ]);
      storyDb.run(
        `INSERT INTO episode_lines (episode_id, seq, speaker, ja, zh) VALUES (?, ?, ?, ?, ?)`,
        [
          "ep_wing_call_1",
          0,
          "偶像",
          "プロデューサーさん、屋上で一緒に見た虹、忘れません！",
          "制作人，在天台一起看到的彩虹，我不会忘记的！",
        ],
      );
      const passageText = "雨后天台的约定 屋上で一緒に見た虹 制作人 在天台一起看到的彩虹";
      const passRes = storyDb.run(
        `INSERT INTO episode_passages (episode_id, seq, text, model, embedding)
         VALUES (?, 0, ?, '', X'')`,
        ["ep_wing_call_1", passageText],
      );
      storyDb.run(
        `INSERT INTO episode_passages_fts (rowid, tokens) VALUES (?, ?)`,
        [passRes.lastInsertRowid, tokenizeForFts(passageText)],
      );

      const conv = await store.createConversation(characterId);
      const chatBodies: Array<Record<string, unknown>> = [];
      let weatherHits = 0;

      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target.includes("api.open-meteo.com")) {
          weatherHits += 1;
          return new Response("{}", { status: 500 });
        }
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        chatBodies.push(body);
        if (chatBodies.length === 1) {
          return makeToolCallSseResponse([
            {
              id: "call_story_in_call",
              name: RECALL_STORY_TOOL.name,
              arguments: { query: "天台 彩虹" },
            },
          ]);
        }
        return makeOpenAiSseResponse([
          "<ja>[happily] 屋上で見た虹のことだよね！</ja><zh>你是说在天台看到的彩虹对吧！</zh>",
          "<ja>あの約束、今でも覚えてるよ。</ja><zh>那个约定，我现在还记得哦。</zh>",
        ]);
      });

      const engine = new LocalConversationEngine({
        store,
        getSettings: () => settings,
        getStoryDatabase: () => storyDb,
        enableMemoryExtraction: false,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const completedSegments: Array<{ segment: number; voicedJa: string; segmentZh?: string }> = [];
      const events = await collectEvents(
        engine.runTurn(conv.id, "还记得那天我们在天台看彩虹的事吗？", {
          forCall: true,
          timeZone: "Asia/Shanghai",
          onSegmentComplete: (segment, voicedJa, segmentZh) => {
            completedSegments.push({ segment, voicedJa, segmentZh });
          },
        }),
      );

      // No eager Open-Meteo pre-fetch when tools are enabled in calls (ADR-0033).
      expect(weatherHits).toBe(0);
      expect(chatBodies).toHaveLength(2);
      const firstToolNames = (
        chatBodies[0].tools as Array<{ function?: { name?: string } }>
      ).map((t) => t.function?.name);
      expect(firstToolNames).toEqual(
        expect.arrayContaining(["look_up_weather", "look_up_schedule", "recall_story"]),
      );

      expect(
        events.some((e) => e.type === "looking-up" && e.what.join(",") === "story"),
      ).toBe(true);

      const secondMessages = chatBodies[1].messages as Array<{ role: string; content: string }>;
      const toolMsg = secondMessages.find((m) => m.role === "tool");
      expect(toolMsg?.content).toContain("雨后天台的约定");
      expect(toolMsg?.content).toContain("在天台一起看到的彩虹");

      expect(completedSegments).toEqual([
        {
          segment: 0,
          voicedJa: "[happily]屋上で見た虹のことだよね！",
          segmentZh: "你是说在天台看到的彩虹对吧！",
        },
        {
          segment: 1,
          voicedJa: "あの約束、今でも覚えてるよ。",
          segmentZh: "那个约定，我现在还记得哦。",
        },
      ]);

      const doneEv = events[events.length - 1];
      expect(doneEv?.type).toBe("done");
      if (doneEv?.type === "done") {
        expect(doneEv.message.zh).toContain("在天台看到的彩虹");
      }
    } finally {
      storyDb.close();
    }
  });

  it("ADR-0033 push-vs-pull: injects only the currently under-way job in tool mode and leaves the full two-week schedule to look_up_schedule", async () => {
    const conv = await store.createConversation(characterId);
    // Wednesday 2026-05-06 10:00 Asia/Shanghai -> day=2 (Wed), slot=0 (morning 6-12) is under way.
    const now = new Date("2026-05-06T02:00:00.000Z");
    const local = localNowInZone("Asia/Shanghai", now);
    const db = store.getDatabase();

    // Seed two deterministic placements for this character: one under way now (Wed morning), one future (Sat afternoon).
    const testJobs = [
      {
        id: `${local.week}-test-underway`,
        character_id: characterId,
        name: "声乐特训",
        note: "练高音呼吸",
        category: "practice",
        length: 1,
        slots: null,
      },
      {
        id: `${local.week}-test-future`,
        character_id: characterId,
        name: "电台访谈",
        note: "聊新单曲幕后",
        category: "appearance",
        length: 1,
        slots: null,
      },
    ];
    await store.enqueueWrite(() => {
      db.run(
        `INSERT OR REPLACE INTO schedule_weeks (week_id, published_at, jobs_json)
         VALUES (?, ?, ?)`,
        [local.week, "2026-05-03T16:00:00.000Z", JSON.stringify(testJobs)],
      );
      db.run(
        `INSERT INTO schedule_placements (week_id, job_id, day, slot, created_at, rewarded)
         VALUES (?, ?, 2, 0, ?, 0)`,
        [local.week, `${local.week}-test-underway`, "2026-05-04T00:00:00.000Z"],
      );
      db.run(
        `INSERT INTO schedule_placements (week_id, job_id, day, slot, created_at, rewarded)
         VALUES (?, ?, 5, 1, ?, 0)`,
        [local.week, `${local.week}-test-future`, "2026-05-04T00:00:00.000Z"],
      );
    });

    const chatBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      chatBodies.push(body);
      if (chatBodies.length === 1) {
        return makeToolCallSseResponse([{ id: "call_sched", name: "look_up_schedule" }]);
      }
      return makeOpenAiSseResponse([
        "<ja>土曜の午後にラジオがあるよ！</ja><zh>周六下午有电台访谈哦！</zh>",
      ]);
    });

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      enableMemoryExtraction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => now,
    });

    const events = await collectEvents(
      engine.runTurn(conv.id, "这周还有什么安排？", { forCall: true, timeZone: "Asia/Shanghai" }),
    );
    expect(events[events.length - 1]?.type).toBe("done");
    expect(chatBodies).toHaveLength(2);

    const firstSystemMsgs = (
      chatBodies[0].messages as Array<{ role: string; content: string }>
    ).filter((m) => m.role === "system");
    const dynamicPrompt = firstSystemMsgs[firstSystemMsgs.length - 1]?.content ?? "";
    // Under-way job IS pushed into `# 此刻` dynamic context.
    expect(dynamicPrompt).toContain("现在（上午 6–12 点）你正在声乐特训：练高音呼吸");
    // Future job and full two-week schedule header are NOT pre-injected.
    expect(dynamicPrompt).not.toContain("电台访谈");
    expect(dynamicPrompt).not.toContain("制作人给你排了这些工作");

    // Calling `look_up_schedule` returns the full schedule including the future job.
    const secondMsgs = chatBodies[1].messages as Array<{ role: string; content: string }>;
    const toolMsg = secondMsgs.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("制作人给你排了这些工作");
    expect(toolMsg?.content).toContain("电台访谈");
    expect(toolMsg?.content).toContain("声乐特训");
  });
});
