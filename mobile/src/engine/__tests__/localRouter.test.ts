import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  Account,
  BarState,
  Character,
  Conversation,
  LatestConversation,
  LimitExemption,
  ListedConversation,
  Memory,
  Message,
  Moment,
  Photo,
  ProducerComment,
  Recorded,
  SavedProfile,
  SignInOptions,
  TurnEvent,
} from "@/lib/api";
import type { VisitEvent } from "@/lib/barVisit";
import type { Letter, LetterSummary } from "@/lib/letter";
import type { LLMOffer, LLMProvider } from "@/lib/llmProviders";
import type { LocalOwnKeys } from "@/lib/localOwnKeys";
import type { EffortHint } from "@/lib/reasoningEffort";
import type { OpenSchedule, Saved, Week } from "@/lib/schedule";
import type { ServiceStatus } from "@/lib/serviceStatus";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { adjustAffinity, readAffinityInTx } from "@mobile/engine/gameplay/affinity";
import {
  clearModelsDevMemoryCache,
  refreshModelsDevCache,
} from "@mobile/engine/llm/modelsDev";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import {
  completePhoto,
  createPendingPhoto,
} from "@mobile/engine/photos/photos";
import { clearWeatherCacheForTest } from "@mobile/engine/prompt/weather";
import {
  LocalRouter,
  type LocalNotificationChangeEvent,
} from "@mobile/engine/router/localRouter";
import { isLocalSseResponse, LOCAL_SSE_STREAM } from "@mobile/engine/router/sseSymbol";
import { createServiceStatusTracker } from "@mobile/engine/serviceStatus";

const encoder = new TextEncoder();

function makeSseResponse(textChunks: string[]): Response {
  const frames = [
    ...textChunks.map(
      (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    ),
    "data: [DONE]\n\n",
  ];
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < frames.length) {
        controller.enqueue(encoder.encode(frames[idx++]));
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

describe("LocalRouter", () => {
  let store: LocalStore;
  let settings: LocalLlmSettings | null;
  let activeAborts: Set<AbortController>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let router: LocalRouter;

  beforeEach(() => {
    clearWeatherCacheForTest();
    store = new LocalStore(openNodeSqlite(":memory:"));
    activeAborts = new Set();
    settings = {
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-local-test-key",
        model: "deepseek-chat",
      },
    };
    fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("geocoding-api.open-meteo.com")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                name: "东京",
                admin1: "东京都",
                country: "日本",
                latitude: 35.6895,
                longitude: 139.6917,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("api.bigdatacloud.net")) {
        return new Response(
          JSON.stringify({
            locality: "涩谷区",
            city: "东京",
            principalSubdivision: "东京都",
            countryName: "日本",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("api.open-meteo.com")) {
        return new Response(
          JSON.stringify({ current: { weather_code: 1, temperature_2m: 20 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/chat/completions")) {
        return makeSseResponse(["<ja>おはよう！</ja><zh>早上好！</zh>"]);
      }
      return new Response("Not Found", { status: 404 });
    });

    const registerAbort = (controller: AbortController) => {
      activeAborts.add(controller);
      return () => {
        activeAborts.delete(controller);
      };
    };

    const engine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      registerAbort,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    router = new LocalRouter({
      store,
      engine,
      getSettings: () => settings,
      registerAbort,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
  });

  afterEach(async () => {
    await store.close();
  });

  it("serves local account, exemption, memories, and 29 bundled characters", async () => {
    const accRes = await router.handle("/api/account");
    expect(accRes.status).toBe(200);
    const acc = (await accRes.json()) as Account;
    expect(acc).toEqual({
      id: "local",
      name: "制作人",
      sign_in_methods: [],
      is_admin: false,
      exempting_keys: ["llm"],
      reach_outs: true,
      cycles: true,
      moments: true,
      letters: true,
      sponsor_version: null,
      deployer_tts: false,
    });

    const exEmptyRes = await router.handle("/api/account/keys/exemption");
    expect(exEmptyRes.status).toBe(200);
    expect(await exEmptyRes.json()).toEqual({ turns: false, calls: false });

    const exLlmRes = await router.handle("/api/account/keys/exemption?own=llm");
    expect(exLlmRes.status).toBe(200);
    expect(await exLlmRes.json()).toEqual({ turns: true, calls: false });

    const exAllRes = await router.handle("/api/account/keys/exemption?own=llm,tts,stt");
    expect(exAllRes.status).toBe(200);
    expect(await exAllRes.json()).toEqual({ turns: true, calls: true });

    const charRes = await router.handle("/api/characters");
    expect(charRes.status).toBe(200);
    const characters = (await charRes.json()) as Character[];
    expect(characters).toHaveLength(29);
    expect(characters[0].id).toBeTruthy();
    expect(characters[0].name).toBeTruthy();

    const memList = await router.handle("/api/memories");
    expect(memList.status).toBe(200);
    expect(await memList.json()).toEqual([]);

    expect((await router.handle("/api/memories", { method: "DELETE" })).status).toBe(204);
    expect((await router.handle("/api/memories/42", { method: "DELETE" })).status).toBe(404);
  });

  it("manages conversation lifecycle, protects current conversation deletion with 409, and serves messages", async () => {
    const characters = (await (await router.handle("/api/characters")).json()) as Character[];
    const charId = characters[0].id;

    // Nonexistent character -> 404
    const badChar = await router.handle("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ character_id: "does-not-exist" }),
    });
    expect(badChar.status).toBe(404);

    // Create 1st conversation -> 201
    const c1Res = await router.handle("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ character_id: charId }),
    });
    expect(c1Res.status).toBe(201);
    const c1 = (await c1Res.json()) as Conversation;
    expect(c1.character_id).toBe(charId);

    // Deleting current conversation -> 409
    const delCurrent = await router.handle(`/api/conversations/${c1.id}`, { method: "DELETE" });
    expect(delCurrent.status).toBe(409);
    expect(await delCurrent.json()).toMatchObject({
      detail: "当前对话不能删除，请先开启新对话",
    });

    // Create 2nd conversation; now c1 can be deleted -> 204
    const c2Res = await router.handle("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ character_id: charId }),
    });
    const c2 = (await c2Res.json()) as Conversation;

    const listRes = await router.handle(`/api/conversations?character_id=${encodeURIComponent(charId)}`);
    const listed = (await listRes.json()) as ListedConversation[];
    expect(listed.map((c) => c.id)).toEqual([c2.id, c1.id]);

    const delOld = await router.handle(`/api/conversations/${c1.id}`, { method: "DELETE" });
    expect(delOld.status).toBe(204);

    // Deleting missing conversation -> 404
    expect((await router.handle("/api/conversations/missing", { method: "DELETE" })).status).toBe(404);

    // Messages of existing / missing conversation
    const msgsRes = await router.handle(`/api/conversations/${c2.id}/messages`);
    expect(msgsRes.status).toBe(200);
    expect(await msgsRes.json()).toEqual([]);

    expect((await router.handle("/api/conversations/missing/messages")).status).toBe(404);

    // Latest conversations
    const latestRes = await router.handle("/api/conversations/latest");
    expect(latestRes.status).toBe(200);
    const latest = (await latestRes.json()) as Array<{ conversation_id: string }>;
    expect(latest).toHaveLength(1);
    expect(latest[0].conversation_id).toBe(c2.id);
  });

  it("validates turns synchronously and streams via LOCAL_SSE_STREAM with abort cleanup", async () => {
    const characters = (await (await router.handle("/api/characters")).json()) as Character[];
    const conv = (await (
      await router.handle("/api/conversations", {
        method: "POST",
        body: JSON.stringify({ character_id: characters[0].id }),
      })
    ).json()) as Conversation;

    // Empty text -> 422
    const blankRes = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "   " }),
    });
    expect(blankRes.status).toBe(422);

    // Missing conversation -> 404
    const missingRes = await router.handle("/api/conversations/unknown/turns", {
      method: "POST",
      body: JSON.stringify({ text: "你好" }),
    });
    expect(missingRes.status).toBe(404);

    // Missing API key -> 422 + code: "own_key"
    const savedSettings = settings;
    settings = null;
    const noKeyRes = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "你好" }),
    });
    expect(noKeyRes.status).toBe(422);
    expect(await noKeyRes.json()).toEqual({
      detail: "请先在设置中填写大语言模型 API Key",
      code: "own_key",
    });
    settings = savedSettings;

    // Happy streaming turn via LOCAL_SSE_STREAM
    const turnRes = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-timezone": "Asia/Shanghai" },
      body: JSON.stringify({ text: "早安！" }),
    });
    expect(turnRes.status).toBe(200);
    expect(isLocalSseResponse<TurnEvent>(turnRes)).toBe(true);
    expect(activeAborts.size).toBe(1);

    const events: TurnEvent[] = [];
    for await (const ev of turnRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      events.push(ev);
    }

    expect(activeAborts.size).toBe(0);
    expect(events[0]).toEqual({ type: "user", text: "早安！" });
    expect(events[events.length - 1]?.type).toBe("done");

    // Calling abort() explicitly cleans up registered controller immediately.
    const turnRes2 = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "马上取消" }),
    });
    expect(activeAborts.size).toBe(1);
    turnRes2[LOCAL_SSE_STREAM]!.abort();
    expect(activeAborts.size).toBe(0);

    // Passing init.signal propagates abort to the internal controller and cleans up once stream exits.
    const external = new AbortController();
    const turnRes3 = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "外部取消" }),
      signal: external.signal,
    });
    expect(activeAborts.size).toBe(1);
    external.abort();
    const abortedEvents: TurnEvent[] = [];
    for await (const ev of turnRes3[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      abortedEvents.push(ev);
    }
    expect(activeAborts.size).toBe(0);
    expect(abortedEvents.some((e) => e.type === "done")).toBe(false);
  });

  it("handles profile CRUD and Open-Meteo / BigDataCloud city endpoints", async () => {
    const initial = (await (await router.handle("/api/profile")).json()) as SavedProfile;
    expect(initial.finds_cities).toBe(true);
    expect(initial.form_of_address).toBeNull();

    const saveRes = await router.handle("/api/profile", {
      method: "PUT",
      body: JSON.stringify({
        form_of_address: "制作人",
        gender: "male",
        timezone: "Asia/Shanghai",
        birthday: { month: 4, day: 25 },
        city: {
          name: "东京",
          adm2: "",
          adm1: "东京都",
          country: "日本",
          latitude: 35.6895,
          longitude: 139.6917,
        },
      }),
    });
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as SavedProfile;
    expect(saved.form_of_address).toBe("制作人");
    expect(saved.finds_cities).toBe(true);
    expect(saved.city?.name).toBe("东京");

    const citiesRes = await router.handle("/api/cities?q=%E4%B8%9C%E4%BA%AC");
    expect(citiesRes.status).toBe(200);
    expect(await citiesRes.json()).toEqual({
      cities: [
        {
          name: "东京",
          adm2: "",
          adm1: "东京都",
          country: "日本",
          latitude: 35.6895,
          longitude: 139.6917,
        },
      ],
    });

    const nearestRes = await router.handle("/api/cities/nearest?latitude=35.68&longitude=139.7");
    expect(nearestRes.status).toBe(200);
    // Returns Open-Meteo city representative coordinates (rounded to 2 decimals) instead of raw input coordinates
    expect(await nearestRes.json()).toEqual({
      city: {
        name: "涩谷区",
        adm2: "东京",
        adm1: "东京都",
        country: "日本",
        latitude: 35.69,
        longitude: 139.69,
      },
    });
  });

  it("checks LLM connection, lists models, maps upstream 401/403 to 422 own_key, and returns 404 for unsupported routes", async () => {
    const checkOk = await router.handle("/api/account/keys/llm/check", {
      method: "POST",
      body: JSON.stringify({
        protocol: "chat-completions",
        base_url: "https://api.deepseek.com/v1/",
        api_key: "sk-valid-key-1234",
        model: "deepseek-chat",
      }),
    });
    expect(checkOk.status).toBe(200);
    expect(await checkOk.json()).toMatchObject({
      base_url: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
    });

    const modelsRes = await router.handle("/api/account/keys/llm/models", {
      method: "POST",
      body: JSON.stringify({
        protocol: "openai",
        base_url: "https://api.deepseek.com/v1",
        api_key: "sk-valid-key-1234",
      }),
    });
    expect(modelsRes.status).toBe(200);
    expect(await modelsRes.json()).toEqual({
      models: ["deepseek-chat", "deepseek-reasoner"],
    });

    // Upstream 401 must map to 422 + code: "own_key" (never 401 which would trigger sign-out redirect).
    fetchMock.mockResolvedValueOnce(new Response("Invalid API Key", { status: 401 }));
    const checkFail = await router.handle("/api/account/keys/llm/check", {
      method: "POST",
      body: JSON.stringify({
        protocol: "openai",
        base_url: "https://api.deepseek.com/v1",
        api_key: "sk-bad-key-1234",
        model: "deepseek-chat",
      }),
    });
    expect(checkFail.status).toBe(422);
    expect(await checkFail.json()).toEqual({
      detail: "API Key 无效或权限不足，请检查设置",
      code: "own_key",
    });

    const barStateRes = await router.handle("/api/bar");
    expect(barStateRes.status).toBe(200);
    const barState = (await barStateRes.json()) as BarState;
    expect(barState.enabled).toBe(true);
    if (barState.enabled) {
      expect(barState.drinks).toHaveLength(28);
      expect(barState.reward_today).toBe(true);
    }

    const unsupported = await router.handle("/api/does-not-exist");
    expect(unsupported.status).toBe(404);
    expect(await unsupported.json()).toEqual({
      detail: "当前纯本地模式暂未开启此功能，可在设置中切换自托管服务器。",
    });
  });

  it("prioritizes body.own_keys.llm across chat-completions, responses, and anthropic protocols with reasoning_effort and extra_body", async () => {
    const characters = (await (await router.handle("/api/characters")).json()) as Character[];
    const conv = (await (
      await router.handle("/api/conversations", {
        method: "POST",
        body: JSON.stringify({ character_id: characters[0].id }),
      })
    ).json()) as Conversation;

    // Even when native settings are null, body.own_keys.llm works seamlessly.
    settings = null;

    // 1. chat-completions with reasoning_effort + extra_body (A7 no longer pre-fetches weather)
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};
    fetchMock.mockImplementationOnce(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedAuth = (init?.headers as Record<string, string>)?.authorization ?? "";
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return makeSseResponse(["<ja>やっほー！</ja><zh>呀吼！</zh>"]);
    });

    const chatRes = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "测试 chat-completions",
        own_keys: {
          llm: {
            protocol: "chat-completions",
            base_url: "https://relay.example.com/v1",
            api_key: "sk-web-own-chat",
            model: "qwen3-max",
            reasoning_effort: "high",
            extra_body: { enable_thinking: false, custom_flag: 1 },
          },
        },
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatEvents: TurnEvent[] = [];
    for await (const ev of chatRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      chatEvents.push(ev);
    }
    expect(chatEvents[chatEvents.length - 1]?.type).toBe("done");
    expect(capturedUrl).toBe("https://relay.example.com/v1/chat/completions");
    expect(capturedAuth).toBe("Bearer sk-web-own-chat");
    expect(capturedBody.model).toBe("qwen3-max");
    expect(capturedBody.reasoning_effort).toBe("high");
    expect(capturedBody.enable_thinking).toBe(false);
    expect(capturedBody.custom_flag).toBe(1);

    // 2. OpenAI responses protocol with reasoning_effort + extra_body
    const makeResponsesSse = (chunks: string[]) => {
      const frames = [
        ...chunks.map(
          (delta) =>
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`,
        ),
        `data: ${JSON.stringify({
          type: "response.completed",
          response: { usage: { input_tokens: 10, output_tokens: 5 } },
        })}\n\n`,
      ];
      let i = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (i < frames.length) controller.enqueue(encoder.encode(frames[i++]));
          else controller.close();
        },
      });
      return new Response(stream as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    fetchMock.mockImplementationOnce(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedAuth = (init?.headers as Record<string, string>)?.authorization ?? "";
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return makeResponsesSse(["<ja>ありがとう！</ja><zh>谢谢！</zh>"]);
    });

    const responsesRes = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "测试 responses",
        own_keys: {
          llm: {
            protocol: "responses",
            base_url: "https://api.openai.com/v1",
            api_key: "sk-web-responses",
            model: "gpt-5-mini",
            reasoning_effort: "medium",
            extra_body: { service_tier: "flex" },
          },
        },
      }),
    });
    expect(responsesRes.status).toBe(200);
    const respEvents: TurnEvent[] = [];
    for await (const ev of responsesRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      respEvents.push(ev);
    }
    expect(respEvents[respEvents.length - 1]?.type).toBe("done");
    expect(capturedUrl).toBe("https://api.openai.com/v1/responses");
    expect(capturedAuth).toBe("Bearer sk-web-responses");
    expect(capturedBody.model).toBe("gpt-5-mini");
    expect(capturedBody.store).toBe(false);
    expect(capturedBody.reasoning).toEqual({ effort: "medium" });
    expect(capturedBody.service_tier).toBe("flex");
    expect(typeof capturedBody.instructions).toBe("string");
    expect(Array.isArray(capturedBody.input)).toBe(true);

    // 3. Anthropic protocol with reasoning_effort + extra_body
    const makeAnthropicSse = (chunks: string[]) => {
      const frames = [
        ...chunks.map(
          (text) =>
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              delta: { type: "text_delta", text },
            })}\n\n`,
        ),
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ];
      let i = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (i < frames.length) controller.enqueue(encoder.encode(frames[i++]));
          else controller.close();
        },
      });
      return new Response(stream as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    let capturedAnthropicKey = "";
    fetchMock.mockImplementationOnce(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedAnthropicKey = (init?.headers as Record<string, string>)?.["x-api-key"] ?? "";
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return makeAnthropicSse(["<ja>お疲れ様！</ja><zh>辛苦了！</zh>"]);
    });

    const anthRes = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "测试 anthropic",
        own_keys: {
          llm: {
            protocol: "anthropic",
            base_url: "https://api.anthropic.com/v1",
            api_key: "sk-ant-web-key",
            model: "claude-sonnet-4-5",
            reasoning_effort: "low",
            extra_body: { top_k: 40 },
          },
        },
      }),
    });
    expect(anthRes.status).toBe(200);
    const anthEvents: TurnEvent[] = [];
    for await (const ev of anthRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      anthEvents.push(ev);
    }
    expect(anthEvents[anthEvents.length - 1]?.type).toBe("done");
    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages");
    expect(capturedAnthropicKey).toBe("sk-ant-web-key");
    expect(capturedBody.thinking).toEqual({ type: "adaptive", display: "omitted" });
    expect(capturedBody.output_config).toEqual({ effort: "low" });
    expect(capturedBody.top_k).toBe(40);

    // 4. Rejects disallowed extra_body keys and anthropic minimal effort with 422
    const badExtra = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "非法参数",
        own_keys: {
          llm: {
            protocol: "chat-completions",
            base_url: "https://api.openai.com/v1",
            api_key: "sk-web-1",
            model: "gpt-4.1",
            extra_body: { messages: [] },
          },
        },
      }),
    });
    expect(badExtra.status).toBe(422);

    const badAnthEffort = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "非法档位",
        own_keys: {
          llm: {
            protocol: "anthropic",
            base_url: "https://api.anthropic.com/v1",
            api_key: "sk-ant-1",
            model: "claude-sonnet-4-5",
            reasoning_effort: "minimal",
          },
        },
      }),
    });
    expect(badAnthEffort.status).toBe(422);

    // 5. Incomplete body.own_keys.llm falls back to this.getSettings()
    settings = {
      chat: {
        providerId: "deepseek",
        protocol: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-fallback-stored",
        model: "deepseek-chat",
      },
    };
    fetchMock.mockImplementationOnce(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedAuth = (init?.headers as Record<string, string>)?.authorization ?? "";
      return makeSseResponse(["<ja>ただいま！</ja><zh>我回来了！</zh>"]);
    });
    const fallbackRes = await router.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "回退测试",
        own_keys: { llm: { api_key: "", base_url: "https://x.test/v1", model: "m" } },
      }),
    });
    expect(fallbackRes.status).toBe(200);
    for await (const _ev of fallbackRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      // drain
    }
    expect(capturedUrl).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(capturedAuth).toBe("Bearer sk-fallback-stored");
  });

  it("serves upstream LLM picker, efforts, exemption, auth, moments, check stubs, and data-package endpoints", async () => {
    // 1. GET /api/account/keys/llm/providers
    const provRes = await router.handle("/api/account/keys/llm/providers");
    expect(provRes.status).toBe(200);
    const { providers } = (await provRes.json()) as { providers: LLMProvider[] };
    expect(providers.length).toBe(7); // excludes "custom"
    expect(providers.some((p) => p.id === "custom")).toBe(false);
    const deepseek = providers.find((p) => p.id === "deepseek");
    expect(deepseek).toEqual({
      id: "deepseek",
      name: "DeepSeek",
      protocol: "chat-completions",
      base_url: "https://api.deepseek.com/v1",
      base_urls: ["https://api.deepseek.com/v1"],
    });
    const anthropic = providers.find((p) => p.id === "anthropic");
    expect(anthropic?.protocol).toBe("anthropic");

    // 2. GET /api/account/keys/llm/providers/:id/models
    const dsModelsRes = await router.handle("/api/account/keys/llm/providers/deepseek/models");
    expect(dsModelsRes.status).toBe(200);
    const { models: dsModels } = (await dsModelsRes.json()) as { models: LLMOffer[] };
    expect(dsModels).toEqual([
      {
        model: "deepseek-chat",
        name: "DeepSeek Chat",
        protocol: "chat-completions",
        base_url: "https://api.deepseek.com/v1",
      },
      {
        model: "deepseek-reasoner",
        name: "DeepSeek Reasoner",
        protocol: "chat-completions",
        base_url: "https://api.deepseek.com/v1",
      },
    ]);

    const missingProvModels = await router.handle("/api/account/keys/llm/providers/unknown/models");
    expect(missingProvModels.status).toBe(200);
    expect(await missingProvModels.json()).toEqual({ models: [] });

    // 3. GET /api/account/keys/llm/efforts
    const claudeEffort = (await (
      await router.handle(
        "/api/account/keys/llm/efforts?protocol=anthropic&base_url=https%3A%2F%2Fapi.anthropic.com%2Fv1&model=claude-sonnet-4-5",
      )
    ).json()) as EffortHint | null;
    expect(claudeEffort).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinks: true,
      efforts: ["low", "medium", "high"],
      turns_off: "by_effort",
    });

    const gpt5Effort = (await (
      await router.handle(
        "/api/account/keys/llm/efforts?protocol=responses&base_url=https%3A%2F%2Fapi.openai.com%2Fv1&model=gpt-5-mini",
      )
    ).json()) as EffortHint | null;
    expect(gpt5Effort).toEqual({
      provider: "openai",
      model: "gpt-5-mini",
      thinks: true,
      efforts: ["minimal", "low", "medium", "high"],
      turns_off: null,
    });

    const unknownEffort = await router.handle(
      "/api/account/keys/llm/efforts?protocol=chat-completions&base_url=https%3A%2F%2Fmy.local%2Fv1&model=my-custom-model",
    );
    expect(unknownEffort.status).toBe(200);
    expect(await unknownEffort.json()).toBeNull();

    // 4. GET /api/account/keys/exemption query parsing
    const checkExemption = async (q: string) =>
      (await (await router.handle(`/api/account/keys/exemption${q}`)).json()) as LimitExemption;
    expect(await checkExemption("")).toEqual({ turns: false, calls: false });
    expect(await checkExemption("?own=")).toEqual({ turns: false, calls: false });
    expect(await checkExemption("?own=tts,stt")).toEqual({ turns: false, calls: false });
    expect(await checkExemption("?own=llm")).toEqual({ turns: true, calls: false });
    expect(await checkExemption("?own=llm,tts")).toEqual({ turns: true, calls: false });
    expect(await checkExemption("?own=llm,tts,stt")).toEqual({ turns: true, calls: true });

    // 5. Auth endpoints
    const authProv = await router.handle("/api/auth/providers");
    expect(authProv.status).toBe(200);
    expect((await authProv.json()) as SignInOptions).toEqual({
      providers: [],
      dev_login: false,
      contact: null,
    });
    expect((await router.handle("/api/auth/logout", { method: "POST" })).status).toBe(204);
    expect((await router.handle("/api/account/logout-everywhere", { method: "POST" })).status).toBe(
      204,
    );

    // 6. Moments enabled by default, toggleable via PUT /api/account/moments -> 409 when off
    const momentsOpenRes = await router.handle("/api/moments");
    expect(momentsOpenRes.status).toBe(200);
    expect(await momentsOpenRes.json()).toEqual({ moments: [], next_cursor: null });
    expect(await (await router.handle("/api/moments/unseen")).json()).toEqual({
      unseen: false,
      count: 0,
    });

    expect(
      (
        await router.handle("/api/account/moments", {
          method: "PUT",
          body: JSON.stringify({ on: false }),
        })
      ).status,
    ).toBe(204);
    const momentsOffRes = await router.handle("/api/moments");
    expect(momentsOffRes.status).toBe(409);
    expect(await (await router.handle("/api/moments/unseen")).json()).toEqual({
      unseen: false,
      count: 0,
    });
    expect(
      (
        await router.handle("/api/account/moments", {
          method: "PUT",
          body: JSON.stringify({ on: true }),
        })
      ).status,
    ).toBe(204);

    // 7. Memory LLM check validates real endpoint config; image check validates own key input
    const memCheckBad = await router.handle("/api/account/keys/memory-llm/check", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(memCheckBad.status).toBe(422);

    const memCheckOk = await router.handle("/api/account/keys/memory-llm/check", {
      method: "POST",
      body: JSON.stringify({
        protocol: "chat-completions",
        base_url: "https://api.deepseek.com/v1/",
        api_key: "sk-mem-key-1234",
        model: "deepseek-chat",
      }),
    });
    expect(memCheckOk.status).toBe(200);
    expect(await memCheckOk.json()).toMatchObject({
      base_url: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
    });

    const imgCheck = await router.handle("/api/account/keys/image/check", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(imgCheck.status).toBe(422);
    expect(await imgCheck.json()).toMatchObject({ code: "own_key" });

    // 8. Data package export-check, export, and import work end-to-end in standalone local mode
    const dpCheck = await router.handle(
      "/api/account/data-package/export-check?include=conversations,profile",
    );
    expect(dpCheck.status).toBe(204);

    const dpExport = await router.handle(
      "/api/account/data-package?include=conversations,profile",
    );
    expect(dpExport.status).toBe(200);
    expect(dpExport.headers.get("content-type")).toBe("application/zip");
    expect(dpExport.headers.get("content-disposition")).toContain("eidolon-data-package-");
    const zipBytes = new Uint8Array(await dpExport.arrayBuffer());
    expect(zipBytes[0]).toBe(0x50);
    expect(zipBytes[1]).toBe(0x4b);

    const dpImport = await router.handle(
      "/api/account/data-package?include=conversations,profile",
      {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: zipBytes as unknown as BodyInit,
      },
    );
    expect(dpImport.status).toBe(200);
    expect(await dpImport.json()).toMatchObject({
      conversations: 0,
      profile: false,
    });
  });

  it("maps character asset URLs through optional assetUrlMapper while defaulting to identity", async () => {
    const defaultChars = (await (await router.handle("/api/characters")).json()) as Character[];
    const sample = defaultChars.find(
      (c) => c.avatar_url && c.scsp_avatar_url && c.background_url,
    );
    expect(sample).toBeDefined();

    const mappedEngine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const mappedRouter = new LocalRouter({
      store,
      engine: mappedEngine,
      getSettings: () => settings,
      fetchImpl: fetchMock as unknown as typeof fetch,
      assetUrlMapper: (bundleUrl) =>
        bundleUrl ? `/bundled/${bundleUrl.replace(/^bundle:\/\//, "")}` : null,
    });

    const mappedChars = (await (
      await mappedRouter.handle("/api/characters")
    ).json()) as Character[];
    const mappedSample = mappedChars.find((c) => c.id === sample!.id)!;
    expect(mappedSample.avatar_url).toBe(
      `/bundled/${sample!.avatar_url!.replace(/^bundle:\/\//, "")}`,
    );
    expect(mappedSample.scsp_avatar_url).toBe(
      `/bundled/${sample!.scsp_avatar_url!.replace(/^bundle:\/\//, "")}`,
    );
    expect(mappedSample.background_url).toBe(
      `/bundled/${sample!.background_url!.replace(/^bundle:\/\//, "")}`,
    );
  });

  it("tracks real-time /api/service-status across configured services and call outcomes", async () => {
    const tracker = createServiceStatusTracker();
    let localEnhKeys: LocalEnhancementKeys = {};
    let localOwn: LocalOwnKeys = {};
    const fixedNow = new Date("2026-12-30T08:00:00.000Z");

    let failChat = false;
    const statusFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      if (target.endsWith("/chat/completions")) {
        if (failChat) return new Response("Server Error", { status: 500 });
        return makeSseResponse(["<ja>おはよう！</ja><zh>早上好！</zh>"]);
      }
      if (target === "https://api.fish.audio/v1/tts") {
        return new Response(new Uint8Array([0x49, 0x44, 0x33]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const stEngine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      getEnhancementKeys: () => localEnhKeys,
      statusTracker: tracker,
      enableMemoryExtraction: false,
      fetchImpl: statusFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });
    const stRouter = new LocalRouter({
      store,
      engine: stEngine,
      getSettings: () => settings,
      statusTracker: tracker,
      getEnhancementKeys: () => localEnhKeys,
      setEnhancementKeys: (next) => {
        localEnhKeys = next;
      },
      getOwnKeys: () => localOwn,
      fetchImpl: statusFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    // Default: always exposes chat_llm (idle) in a 30-minute window
    const s0 = (await (await stRouter.handle("/api/service-status")).json()) as ServiceStatus;
    expect(s0).toEqual({
      window_minutes: 30,
      services: [{ service: "chat_llm", status: "idle" }],
    });

    // Configuring memory_llm, tts, stt, judge, embedding, rerank adds them in canonical upstream order
    settings = {
      ...settings!,
      background: {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-mem",
        model: "gpt-4.1-mini",
      },
    };
    localOwn = {
      tts: { api_key: "fish-key" },
      stt: { api_key: "soniox-key", provider: "soniox" },
    };
    const syncRes = await stRouter.handle("/api/local/enhancement-keys", {
      method: "PUT",
      body: JSON.stringify({
        judge: { provider: "jev", apiKey: "jev-key", model: "typesafe/jev-1.16" },
        embedding: {
          provider: "siliconflow",
          apiKey: "sf-key",
          model: "Qwen/Qwen3-Embedding-0.6B",
        },
        rerank: {
          provider: "siliconflow",
          reuseEmbeddingKey: true,
          model: "Qwen/Qwen3-Reranker-0.6B",
        },
      }),
    });
    expect(syncRes.status).toBe(204);

    const sConfigured = (await (
      await stRouter.handle("/api/service-status")
    ).json()) as ServiceStatus;
    expect(sConfigured.services.map((s) => s.service)).toEqual([
      "chat_llm",
      "memory_llm",
      "tts",
      "stt",
      "judge",
      "embedding",
      "rerank",
    ]);
    expect(sConfigured.services.every((s) => s.status === "idle")).toBe(true);

    // Run a successful turn (without judge to isolate chat_llm), then a failed turn -> chat_llm becomes down
    localEnhKeys = {};
    const conv = (await (
      await stRouter.handle("/api/conversations", {
        method: "POST",
        body: JSON.stringify({ character_id: "mano" }),
      })
    ).json()) as Conversation;

    const okTurn = await stRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "早安" }),
    });
    let replyId = 0;
    for await (const ev of okTurn[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      if (ev.type === "done") replyId = ev.message.id;
    }
    const sAfterOk = (await (await stRouter.handle("/api/service-status")).json()) as ServiceStatus;
    expect(sAfterOk.services.find((s) => s.service === "chat_llm")?.status).toBe("ok");

    // Read-aloud records TTS success
    const ttsRes = await stRouter.handle(
      `/api/conversations/${conv.id}/messages/${replyId}/read-aloud`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(ttsRes.status).toBe(200);
    const sAfterTts = (await (
      await stRouter.handle("/api/service-status")
    ).json()) as ServiceStatus;
    expect(sAfterTts.services.find((s) => s.service === "tts")?.status).toBe("ok");

    // 1 ok + 1 fail = 50% error rate -> down
    failChat = true;
    const failTurn = await stRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "再来一句" }),
    });
    for await (const _ev of failTurn[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      // drain
    }
    const sAfterFail = (await (
      await stRouter.handle("/api/service-status")
    ).json()) as ServiceStatus;
    expect(sAfterFail.services.find((s) => s.service === "chat_llm")?.status).toBe("down");
  });

  it("integrates reach-outs switch, unseen badge in /latest, auto-clear on /messages, and reach-out read-aloud", async () => {
    const tracker = createServiceStatusTracker();
    const fixedNow = new Date("2026-12-30T04:00:00.000Z"); // 12:00 CST

    const roFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === "https://api.fish.audio/v1/tts") {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x09]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const roEngine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      statusTracker: tracker,
      enableMemoryExtraction: false,
      fetchImpl: roFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });
    const roRouter = new LocalRouter({
      store,
      engine: roEngine,
      getSettings: () => settings,
      statusTracker: tracker,
      getOwnKeys: () => ({ tts: { api_key: "fish-ro-key" } }),
      fetchImpl: roFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    // Account switch toggle
    expect(((await (await roRouter.handle("/api/account")).json()) as Account).reach_outs).toBe(
      true,
    );
    expect(
      (
        await roRouter.handle("/api/account/reach-outs", {
          method: "PUT",
          body: JSON.stringify({ on: "bad" }),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await roRouter.handle("/api/account/reach-outs", {
          method: "PUT",
          body: JSON.stringify({ on: false }),
        })
      ).status,
    ).toBe(204);
    expect(((await (await roRouter.handle("/api/account")).json()) as Account).reach_outs).toBe(
      false,
    );
    expect(
      (
        await roRouter.handle("/api/account/reach-outs", {
          method: "PUT",
          body: JSON.stringify({ on: true }),
        })
      ).status,
    ).toBe(204);

    // Create two conversations: hiori chatted later, mano has a newer unseen reach-out
    const manoConv = await store.createConversation("mano");
    const hioriConv = await store.createConversation("hiori");
    await store.appendTurnMessages(manoConv.id, {
      userText: "昨天辛苦啦",
      userCreatedAt: "2026-12-29T01:00:00.000Z",
      reply: {
        ja: "お疲れ様でした！",
        zh: "辛苦啦！",
        segments: [{ ja: "お疲れ様でした！", zh: "辛苦啦！" }],
        rawContent: "<ja>お疲れ様でした！</ja><zh>辛苦啦！</zh>",
        createdAt: "2026-12-29T01:01:00.000Z",
      },
    });
    await store.appendTurnMessages(hioriConv.id, {
      userText: "今天加油",
      userCreatedAt: "2026-12-30T01:00:00.000Z",
      reply: {
        ja: "はい、頑張ります。",
        zh: "好的，我会加油。",
        segments: [{ ja: "はい、頑張ります。", zh: "好的，我会加油。" }],
        rawContent: "<ja>はい、頑張ります。</ja><zh>好的，我会加油。</zh>",
        createdAt: "2026-12-30T01:01:00.000Z",
      },
    });

    // Insert an unseen reach-out for mano strictly after hiori's reply
    const roId = store.getDatabase().run(
      `INSERT INTO reach_outs (
         conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at
       ) VALUES (?, 'mano', '[happily] 今日は晴れてるよ！', '今天是晴天哦！', ?, ?, 0, ?)`,
      [
        manoConv.id,
        JSON.stringify([{ ja: "[happily] 今日は晴れてるよ！", zh: "今天是晴天哦！" }]),
        "<ja>[happily] 今日は晴れてるよ！</ja><zh>今天是晴天哦！</zh>",
        "2026-12-30T03:00:00.000Z",
      ],
    ).lastInsertRowid;

    // GET /api/conversations/latest surfaces unseen_reach_out, reach_out last_message (cues stripped), and sorts mano first
    const latest1 = (await (
      await roRouter.handle("/api/conversations/latest")
    ).json()) as LatestConversation[];
    expect(latest1[0].character_id).toBe("mano");
    expect(latest1[0].unseen_reach_out).toBe(true);
    expect(latest1[0].last_message).toEqual({
      role: "character",
      text: null,
      ja: "今日は晴れてるよ！",
      zh: "今天是晴天哦！",
      created_at: "2026-12-30T03:00:00.000Z",
      reach_out: true,
    });
    expect(latest1[1].character_id).toBe("hiori");
    expect(latest1[1].unseen_reach_out).toBe(false);

    // GET /api/conversations/:id/messages interleaves reach_out and automatically marks it seen
    const recorded = (await (
      await roRouter.handle(`/api/conversations/${manoConv.id}/messages`)
    ).json()) as Recorded[];
    expect(recorded).toHaveLength(3);
    expect(recorded[2]).toMatchObject({
      type: "reach_out",
      id: roId,
      ja: "今日は晴れてるよ！",
      zh: "今天是晴天哦！",
    });

    const latest2 = (await (
      await roRouter.handle("/api/conversations/latest")
    ).json()) as LatestConversation[];
    expect(latest2[0].unseen_reach_out).toBe(false);

    // POST /api/conversations/:id/reach-outs/:reachOutId/read-aloud synthesizes MP3 and records TTS status
    const missingRo = await roRouter.handle(
      `/api/conversations/${manoConv.id}/reach-outs/9999/read-aloud`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(missingRo.status).toBe(404);

    const roAudio = await roRouter.handle(
      `/api/conversations/${manoConv.id}/reach-outs/${roId}/read-aloud`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(roAudio.status).toBe(200);
    expect(roAudio.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await roAudio.arrayBuffer())).toEqual(
      new Uint8Array([0x49, 0x44, 0x33, 0x09]),
    );
    const statusSnap = (await (
      await roRouter.handle("/api/service-status")
    ).json()) as ServiceStatus;
    expect(statusSnap.services.find((s) => s.service === "tts")?.status).toBe("ok");
  });

  it("integrates /api/schedule, /api/schedule/weeks, placement saving, error codes, and on-demand schedule lookup", async () => {
    const fixedNow = new Date("2026-12-28T01:00:00.000Z"); // Monday 2026-12-28 09:00 CST (slot 0 = now)
    let capturedToolResult = "";
    let chatCallCount = 0;
    const schedFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      if (target.endsWith("/chat/completions")) {
        chatCallCount += 1;
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        if (chatCallCount === 1) {
          expect(body.tools?.some((t) => t.function?.name === "look_up_schedule")).toBe(true);
          const frames = [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_sched_1",
                        type: "function",
                        function: { name: "look_up_schedule", arguments: "{}" },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ finish_reason: "tool_calls" }] })}\n\n`,
            "data: [DONE]\n\n",
          ];
          let idx = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (idx < frames.length) controller.enqueue(encoder.encode(frames[idx++]));
              else controller.close();
            },
          });
          return new Response(stream as unknown as BodyInit, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        const toolMsg = body.messages.find((m) => m.role === "tool");
        capturedToolResult = toolMsg?.content ?? "";
        return makeSseResponse(["<ja>頑張ります！</ja><zh>我会加油的！</zh>"]);
      }
      return new Response("Not Found", { status: 404 });
    });

    const schedEngine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      enableMemoryExtraction: false,
      fetchImpl: schedFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });
    const schedRouter = new LocalRouter({
      store,
      engine: schedEngine,
      getSettings: () => settings,
      fetchImpl: schedFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    const openRes = await schedRouter.handle("/api/schedule", {
      headers: { "x-timezone": "Asia/Shanghai" },
    });
    expect(openRes.status).toBe(200);
    const open = (await openRes.json()) as OpenSchedule;
    expect(open.enabled).toBe(true);
    expect(open.this_week.id).toBe("2026-12-28");
    expect(open.this_week.published).toBe(true);
    expect(open.this_week.jobs.length).toBeGreaterThan(0);

    // Invalid Monday returns 404
    const badWeek = await schedRouter.handle("/api/schedule/weeks/2026-12-29", {
      method: "POST",
      headers: { "x-timezone": "Asia/Shanghai" },
      body: JSON.stringify({ placements: [] }),
    });
    expect(badWeek.status).toBe(404);

    // > 6 weeks span returns 400
    const tooMany = await schedRouter.handle(
      "/api/schedule/weeks?from=2026-10-05&to=2026-12-21",
      { headers: { "x-timezone": "Asia/Shanghai" } },
    );
    expect(tooMany.status).toBe(400);

    // Place a valid job on Tuesday (day=1) into a valid slot
    const job = open.this_week.jobs[0];
    const targetSlot =
      job.length === 3
        ? 0
        : job.slots
          ? (["morning", "afternoon", "evening"] as const).indexOf(job.slots[0])
          : 0;
    const saveRes = await schedRouter.handle(`/api/schedule/weeks/${open.this_week.id}`, {
      method: "POST",
      headers: { "x-timezone": "Asia/Shanghai" },
      body: JSON.stringify({
        placements: [{ job_id: job.id, day: 1, slot: targetSlot }],
      }),
    });
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as Saved;
    expect(saved.saved).toEqual([{ job_id: job.id, day: 1, slot: targetSlot }]);
    expect(saved.returned).toEqual([]);

    // Past weeks query works cleanly
    const pastRes = await schedRouter.handle(
      "/api/schedule/weeks?from=2026-12-14&to=2026-12-21",
      { headers: { "x-timezone": "Asia/Shanghai" } },
    );
    expect(pastRes.status).toBe(200);
    expect(((await pastRes.json()) as { weeks: Week[] }).weeks).toHaveLength(2);

    // Saved schedule is retrieved via on-demand `look_up_schedule` tool call during a turn
    const conv = await store.createConversation(job.character_id);
    const turnRes = await schedRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      headers: { "x-timezone": "Asia/Shanghai" },
      body: JSON.stringify({ text: "明天有工作哦" }),
    });
    const turnEvents: TurnEvent[] = [];
    for await (const ev of turnRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      turnEvents.push(ev);
    }
    expect(turnEvents.some((ev) => ev.type === "looking-up" && ev.what.includes("schedule"))).toBe(
      true,
    );
    expect(capturedToolResult).toContain("制作人给你排了这些工作");
    expect(capturedToolResult).toContain(job.name);
  });

  it("integrates enhancement /check routes, /api/local/enhancement-keys re-embed, Judge+strict retrieval, memory CRUD, and Judge conversation end", async () => {
    const tracker = createServiceStatusTracker();
    let enhKeys: LocalEnhancementKeys = {};
    const fixedNow = new Date("2026-12-30T06:00:00.000Z");

    let rerankShouldFail = false;
    let judgeMode: "happy_and_retrieve" | "out_of_line" | "fail" = "happy_and_retrieve";
    let capturedChatMessages: Array<{ role: string; content: string }> = [];
    const seenUrls: string[] = [];

    const fullFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      seenUrls.push(target);
      if (target.includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      if (target.endsWith("/systemone")) {
        const body = JSON.parse(String(init?.body)) as {
          questions: Record<string, unknown>;
        };
        if (judgeMode === "fail") {
          return new Response("Judge temporarily down", { status: 503 });
        }
        if ("check" in body.questions) {
          return new Response(JSON.stringify({ answers: { check: { noul: 0.99 } } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (judgeMode === "out_of_line") {
          return new Response(
            JSON.stringify({
              answers: {
                affinity: { probabilities: { "0": 0.95, "1": 0.05 } },
                out_of_line: { noul: 0.99 },
                manipulation: { noul: 0.01 },
                needs_retrieval: { noul: 0.01 },
                recall: { noul: 0.01 },
                about_producer: { noul: 0.01 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            answers: {
              affinity: { probabilities: { "0": 0, "1": 0, "2": 0.05, "3": 0.15, "4": 0.8 } },
              out_of_line: { noul: 0.01 },
              manipulation: { noul: 0.01 },
              needs_retrieval: { noul: 0.1 },
              recall: { noul: 0.05 },
              about_producer: { noul: 0.95 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/embeddings")) {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return new Response(
          JSON.stringify({
            data: body.input.map((_, i) => ({ index: i, embedding: [1, 0, 0] })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/rerank")) {
        if (rerankShouldFail) {
          return new Response("Rerank overloaded", { status: 503 });
        }
        const body = JSON.parse(String(init?.body)) as { documents: string[] };
        return new Response(
          JSON.stringify({
            results: body.documents.map((_, index) => ({
              index,
              relevance_score: 0.88,
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/chat/completions")) {
        const body = JSON.parse(String(init?.body)) as {
          stream?: boolean;
          messages: Array<{ role: string; content: string }>;
        };
        if (body.messages[0]?.content?.includes("记住关于制作人的事")) {
          // Background memory extraction call
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      memories: [{ text: "制作人养了一只叫小白的橘猫", supersedes: [] }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        capturedChatMessages = body.messages;
        return makeSseResponse(["<ja>小白ちゃん可愛いね！</ja><zh>小白好可爱呀！</zh>"]);
      }
      return new Response("Not Found", { status: 404 });
    });

    const fullEngine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      getEnhancementKeys: () => enhKeys,
      statusTracker: tracker,
      enableMemoryExtraction: true,
      fetchImpl: fullFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });
    const fullRouter = new LocalRouter({
      store,
      engine: fullEngine,
      getSettings: () => settings,
      statusTracker: tracker,
      getEnhancementKeys: () => enhKeys,
      setEnhancementKeys: (next) => {
        enhKeys = next;
      },
      fetchImpl: fullFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    // 1. Enhancement /check endpoints (compatible with both snake_case & camelCase)
    const judgeCheck = await fullRouter.handle("/api/account/keys/judge/check", {
      method: "POST",
      body: JSON.stringify({
        provider: "jev",
        api_key: "sk-jev-key",
        base_url: "https://openrouter.ai/api/v1/",
        model: "typesafe/jev-1.16",
      }),
    });
    expect(judgeCheck.status).toBe(200);
    expect(await judgeCheck.json()).toMatchObject({
      ok: true,
      base_url: "https://openrouter.ai/api/v1",
      model: "typesafe/jev-1.16",
    });

    const embCheck = await fullRouter.handle("/api/account/keys/embedding/check", {
      method: "POST",
      body: JSON.stringify({
        provider: "siliconflow",
        apiKey: "sk-sf-emb",
        model: "Qwen/Qwen3-Embedding-0.6B",
      }),
    });
    expect(embCheck.status).toBe(200);
    expect(await embCheck.json()).toMatchObject({
      ok: true,
      model: "Qwen/Qwen3-Embedding-0.6B",
      dimensions: 3,
    });

    const rerankCheck = await fullRouter.handle("/api/account/keys/rerank/check", {
      method: "POST",
      body: JSON.stringify({
        provider: "siliconflow",
        model: "Qwen/Qwen3-Reranker-0.6B",
        reuse_embedding_key: true,
        embedding_api_key: "sk-sf-emb",
      }),
    });
    expect(rerankCheck.status).toBe(200);
    expect(await rerankCheck.json()).toMatchObject({
      ok: true,
      model: "Qwen/Qwen3-Reranker-0.6B",
    });

    // Missing rerank key without embedding fallback -> 422
    const badRerank = await fullRouter.handle("/api/account/keys/rerank/check", {
      method: "POST",
      body: JSON.stringify({
        provider: "siliconflow",
        model: "Qwen/Qwen3-Reranker-0.6B",
        reuseEmbeddingKey: true,
      }),
    });
    expect(badRerank.status).toBe(422);

    // 2. Turn 1: background memory extraction persists a memory using chat_llm fallback
    const conv = await store.createConversation("mano");
    const t1 = await fullRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "我家养了一只叫小白的橘猫" }),
    });
    for await (const _ev of t1[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      // drain
    }
    await fullEngine.waitForPendingBackground();

    const memoriesAfterT1 = (await (
      await fullRouter.handle("/api/memories")
    ).json()) as Memory[];
    expect(memoriesAfterT1).toHaveLength(1);
    expect(memoriesAfterT1[0].text).toBe("制作人养了一只叫小白的橘猫");

    // 3. IRONCLAD RULE: Embedding configured WITHOUT Rerank -> NEVER injects memory into prompt
    await fullRouter.handle("/api/local/enhancement-keys", {
      method: "PUT",
      body: JSON.stringify({
        embedding: {
          provider: "siliconflow",
          apiKey: "sk-sf-emb",
          model: "Qwen/Qwen3-Embedding-0.6B",
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 20)); // allow background reembedAllMemories to finish

    const tNoRerank = await fullRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "小白今天在晒太阳" }),
    });
    for await (const _ev of tNoRerank[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      // drain
    }
    await fullEngine.waitForPendingBackground();
    const dynamicNoRerank = capturedChatMessages[capturedChatMessages.length - 2].content;
    expect(dynamicNoRerank).not.toContain("# 关于制作人的记忆");
    const staticPrefixBefore = capturedChatMessages[0].content;

    // 4. Configure Judge + Embedding + Rerank -> Rerank fails -> IRONCLAD fail-closed (no memory injected)
    await fullRouter.handle("/api/local/enhancement-keys", {
      method: "PUT",
      body: JSON.stringify({
        judge: { provider: "jev", apiKey: "sk-jev-key", model: "typesafe/jev-1.16" },
        embedding: {
          provider: "siliconflow",
          apiKey: "sk-sf-emb",
          model: "Qwen/Qwen3-Embedding-0.6B",
        },
        rerank: {
          provider: "siliconflow",
          reuseEmbeddingKey: true,
          model: "Qwen/Qwen3-Reranker-0.6B",
        },
      }),
    });

    rerankShouldFail = true;
    const tRerankFail = await fullRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "小白今天又睡懒觉了" }),
    });
    for await (const _ev of tRerankFail[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      // drain
    }
    await fullEngine.waitForPendingBackground();
    expect(capturedChatMessages[capturedChatMessages.length - 2].content).not.toContain(
      "# 关于制作人的记忆",
    );

    // 5. Rerank succeeds -> memory injected into dynamic system block while static prefix stays byte-identical (ADR-0020)!
    rerankShouldFail = false;
    const scoreBeforeHappy = readAffinityInTx(store.getDatabase(), "mano", fixedNow).score;
    const tFull = await fullRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "小白今天很粘人呢" }),
    });
    let fullDone: Extract<TurnEvent, { type: "done" }> | null = null;
    for await (const ev of tFull[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      if (ev.type === "done") fullDone = ev;
    }
    await fullEngine.waitForPendingBackground();
    expect(capturedChatMessages[0].content).toBe(staticPrefixBefore);
    const dynamicFull = capturedChatMessages[capturedChatMessages.length - 2].content;
    expect(dynamicFull).toContain("# 关于制作人的记忆");
    expect(dynamicFull).toContain("制作人养了一只叫小白的橘猫");
    expect(dynamicFull).toContain("让你很开心，觉得被在意");
    // Judge level 4 adds +0.2 (not +0.1 fallback, and no double-addition!)
    const scoreAfterHappy = readAffinityInTx(store.getDatabase(), "mano", fixedNow).score;
    expect(scoreAfterHappy - scoreBeforeHappy).toBeCloseTo(0.2, 6);
    expect(fullDone?.affinity?.tier).toBe("trust");

    // 6. Judge failure degrades gracefully without blocking conversation
    judgeMode = "fail";
    const tJudgeFail = await fullRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "判断挂了也能聊吗" }),
    });
    const judgeFailEvents: TurnEvent[] = [];
    for await (const ev of tJudgeFail[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      judgeFailEvents.push(ev);
    }
    await fullEngine.waitForPendingBackground();
    expect(judgeFailEvents.some((e) => e.type === "error")).toBe(false);
    expect(judgeFailEvents[judgeFailEvents.length - 1]?.type).toBe("done");

    // 7. Two out-of-line turns judged by Judge end the conversation and emit an `ended` event
    // Disable cycles so a randomly seeded true hidden cycle cannot lower the fed-up threshold to 1 turn.
    await fullRouter.handle("/api/account/cycles", {
      method: "PUT",
      body: JSON.stringify({ on: false }),
    });
    await adjustAffinity(store, "mano", 0, { now: fixedNow });
    judgeMode = "out_of_line";
    const tOol1 = await fullRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "越界发言一" }),
    });
    let ool1Done: Extract<TurnEvent, { type: "done" }> | null = null;
    for await (const ev of tOol1[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      if (ev.type === "done") ool1Done = ev;
    }
    await fullEngine.waitForPendingBackground();
    expect(ool1Done?.ended ?? null).toBeNull();

    const tOol2 = await fullRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "越界发言二" }),
    });
    let ool2Done: Extract<TurnEvent, { type: "done" }> | null = null;
    for await (const ev of tOol2[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      if (ev.type === "done") ool2Done = ev;
    }
    await fullEngine.waitForPendingBackground();
    expect(ool2Done?.ended).toMatchObject({ type: "event", kind: "ended" });
    expect(store.getConversation(conv.id)?.ended).toBe(true);

    // 8. Memory delete & clear endpoints
    const memId = memoriesAfterT1[0].id;
    expect(
      (await fullRouter.handle(`/api/memories/${memId}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(
      (await fullRouter.handle(`/api/memories/${memId}`, { method: "DELETE" })).status,
    ).toBe(404);
    expect(await (await fullRouter.handle("/api/memories")).json()).toEqual([]);
    expect((await fullRouter.handle("/api/memories", { method: "DELETE" })).status).toBe(204);

    // Verify all enhancement endpoints were exercised
    expect(seenUrls.some((u) => u.endsWith("/systemone"))).toBe(true);
    expect(seenUrls.some((u) => u.endsWith("/embeddings"))).toBe(true);
    expect(seenUrls.some((u) => u.endsWith("/rerank"))).toBe(true);
  });

  it("integrates A4 image check (OpenAI & NovelAI), photo status/image binary, message photo attachment, service-status image, and turn forwarding", async () => {
    const pngBytes = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAE0lEQVR4nGPkUbJggAEmOAsvBwAUxABu6v+piAAAAABJRU5ErkJggg==", "base64"));
    const pngB64 = Buffer.from(pngBytes).toString("base64");
    const naiZip = zipSync({ "image_0.png": pngBytes });
    const tracker = createServiceStatusTracker();

    let ownKeys: LocalOwnKeys = {
      image: {
        api_format: "openai",
        base_url: "https://api.cunzaijiang.cn/v1",
        api_key: "sk-img-test-key",
        model: "nai-diffusion-4-5-full",
      },
      tts: {
        api_key: "fish-key",
        model: "s3-pro",
      },
    };

    const imgFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === "https://api.cunzaijiang.cn/v1/images/generations") {
        const auth = (init?.headers as Record<string, string>)?.authorization ?? "";
        if (auth === "Bearer sk-bad-img") {
          return new Response("Invalid key", { status: 401 });
        }
        return new Response(JSON.stringify({ data: [{ b64_json: pngB64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target === "https://image.novelai.net/ai/generate-image") {
        return new Response(naiZip.slice(), {
          status: 200,
          headers: { "content-type": "application/x-zip-compressed" },
        });
      }
      if (target.endsWith("/chat/completions")) {
        return makeSseResponse(["<ja>はい、写真だよ！</ja><zh>给，照片哦！</zh>"]);
      }
      return new Response("Not Found", { status: 404 });
    });

    const imgEngine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      statusTracker: tracker,
      enableMemoryExtraction: false,
      fetchImpl: imgFetch as unknown as typeof fetch,
    });
    const runTurnSpy = vi.spyOn(imgEngine, "runTurn");

    const imgRouter = new LocalRouter({
      store,
      engine: imgEngine,
      getSettings: () => settings,
      statusTracker: tracker,
      getOwnKeys: () => ownKeys,
      fetchImpl: imgFetch as unknown as typeof fetch,
    });

    // 1. OpenAI-compatible relay image check
    const openaiCheck = await imgRouter.handle("/api/account/keys/image/check", {
      method: "POST",
      body: JSON.stringify({
        api_format: "openai",
        base_url: "https://api.cunzaijiang.cn/v1/",
        api_key: "sk-img-test-key",
        model: "nai-diffusion-4-5-full",
      }),
    });
    expect(openaiCheck.status).toBe(200);
    expect(await openaiCheck.json()).toEqual({
      base_url: "https://api.cunzaijiang.cn/v1",
      model: "nai-diffusion-4-5-full",
    });

    // 2. NovelAI ZIP image check with default base_url
    const naiCheck = await imgRouter.handle("/api/account/keys/image/check", {
      method: "POST",
      body: JSON.stringify({
        api_format: "novelai",
        base_url: "",
        api_key: "pst-novelai-key",
        model: "nai-diffusion-4-5-full",
      }),
    });
    expect(naiCheck.status).toBe(200);
    expect(await naiCheck.json()).toEqual({
      base_url: "https://image.novelai.net",
      model: "nai-diffusion-4-5-full",
    });

    // 3. Upstream 401 maps to 422 own_key (never 401)
    const badKeyCheck = await imgRouter.handle("/api/account/keys/image/check", {
      method: "POST",
      body: JSON.stringify({
        api_format: "openai",
        base_url: "https://api.cunzaijiang.cn/v1",
        api_key: "sk-bad-img",
        model: "nai-diffusion-4-5-full",
      }),
    });
    expect(badKeyCheck.status).toBe(422);
    expect(await badKeyCheck.json()).toMatchObject({ code: "own_key" });

    // 4. Service status exposes "image" when ownKeys.image is configured
    const statusRes = (await (
      await imgRouter.handle("/api/service-status")
    ).json()) as ServiceStatus;
    expect(statusRes.services.map((s) => s.service)).toContain("image");

    // 5. Turn forwards imageConfig & ttsModel into engine.runTurn
    const conv = await store.createConversation("mano");
    const turnRes = await imgRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "拍一张照片看看",
        own_keys: { image: ownKeys.image },
        read_aloud_model: "s3-pro",
      }),
    });
    expect(turnRes.status).toBe(200);
    let replyMsgId = 0;
    for await (const ev of turnRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      if (ev.type === "done") replyMsgId = ev.message.id;
    }
    expect(runTurnSpy).toHaveBeenCalledTimes(1);
    const passedOpts = runTurnSpy.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(passedOpts.imageConfig).toEqual(ownKeys.image);
    expect(passedOpts.ttsModel).toBe("s3-pro");

    // 6. Photo status, binary image with Cache-Control, and message attachment
    const pending = await createPendingPhoto(store, {
      conversationId: conv.id,
      messageId: replyMsgId,
      characterId: "mano",
      tag: "shot: selfie",
    });
    expect((await imgRouter.handle(`/api/photos/${pending.id}/image`)).status).toBe(404);
    expect((await imgRouter.handle("/api/photos/missing-photo")).status).toBe(404);

    await completePhoto(store, pending.id, pngBytes);
    const statusPhotoRes = await imgRouter.handle(`/api/photos/${pending.id}`);
    expect(statusPhotoRes.status).toBe(200);
    expect((await statusPhotoRes.json()) as Photo).toEqual({
      id: pending.id,
      status: "ready",
      reason: null,
    });

    const imageRes = await imgRouter.handle(`/api/photos/${pending.id}/image`);
    expect(imageRes.status).toBe(200);
    expect(imageRes.headers.get("content-type")).toBe("image/webp");
    expect(imageRes.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(Buffer.from(await imageRes.arrayBuffer()).subarray(8, 12).toString()).toBe("WEBP");

    const msgs = (await (
      await imgRouter.handle(`/api/conversations/${conv.id}/messages`)
    ).json()) as Recorded[];
    const replyMsg = msgs.find(
      (m): m is Message => !("type" in m) && m.id === replyMsgId,
    );
    expect(replyMsg?.photo).toEqual({
      id: pending.id,
      status: "ready",
      reason: null,
    });
  });

  it("integrates B1 letters CRUD, unread_letter badge in /latest, asset-source music, and Fish Audio voice synthesis", async () => {
    const fixedNow = new Date("2026-12-30T08:00:00.000Z");
    let assetSource: string | null = "https://cdn.example.com/eidolon";
    let ownKeys: LocalOwnKeys = { tts: { api_key: "fish-letter-key", model: "s3-pro-free" } };

    const letterFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === "https://api.fish.audio/v1/tts") {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x11]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const letterRouter = new LocalRouter({
      store,
      engine: new LocalConversationEngine({
        store,
        getSettings: () => settings,
        enableMemoryExtraction: false,
        fetchImpl: letterFetch as unknown as typeof fetch,
        now: () => fixedNow,
      }),
      getSettings: () => settings,
      getOwnKeys: () => ownKeys,
      getAssetSourceUrl: () => assetSource,
      setAssetSourceUrl: (u) => {
        assetSource = u;
      },
      fetchImpl: letterFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    const conv = await store.createConversation("mano");
    await store.createConversation("hiori");
    const letterId = store.getDatabase().run(
      `INSERT INTO letters (
         character_id, occasions_json, day, written_at,
         salutation, paragraphs_json, read_at, popped_at
       ) VALUES ('mano', '["close"]', '2026-12-30', '2026-12-30T07:00:00.000Z', ?, ?, NULL, NULL)`,
      [
        "[softly] プロデューサーさんへ",
        JSON.stringify([
          { ja: "[smiling] いつもありがとうございます。", zh: "一直都很感谢您。" },
          { ja: "これからもよろしくお願いします。", zh: "今后也请多多指教。" },
        ]),
      ],
    ).lastInsertRowid;

    // 1. /api/conversations/latest reflects unread_letter per character
    const latestBefore = (await (
      await letterRouter.handle("/api/conversations/latest")
    ).json()) as LatestConversation[];
    expect(latestBefore.find((c) => c.character_id === "mano")?.unread_letter).toBe(true);
    expect(latestBefore.find((c) => c.character_id === "hiori")?.unread_letter).toBe(false);

    // 2. GET /api/letters returns summaries
    const listRes = (await (await letterRouter.handle("/api/letters")).json()) as {
      letters: LetterSummary[];
    };
    expect(listRes.letters).toEqual([
      {
        id: letterId,
        character_id: "mano",
        occasions: ["close"],
        day: "2026-12-30",
        read: false,
        popped: false,
      },
    ]);

    // 3. GET /api/letters/:id strips cues, enables voice URLs & external music
    const detailRes = await letterRouter.handle(`/api/letters/${letterId}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as Letter;
    expect(detail.salutation).toBe("プロデューサーさんへ");
    expect(detail.paragraphs[0].ja).toBe("いつもありがとうございます。");
    expect(detail.voice).toEqual([
      `/api/letters/${letterId}/voice/0`,
      `/api/letters/${letterId}/voice/1`,
      `/api/letters/${letterId}/voice/2`,
    ]);
    expect(detail.music?.url).toContain("https://cdn.example.com/eidolon/letters/music/close");

    // 4. GET /api/letters/:id/voice/:block synthesizes audio/mpeg; out-of-range -> 404; missing key -> 422
    const voice0 = await letterRouter.handle(`/api/letters/${letterId}/voice/0`);
    expect(voice0.status).toBe(200);
    expect(voice0.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await voice0.arrayBuffer())).toEqual(
      new Uint8Array([0x49, 0x44, 0x33, 0x11]),
    );
    expect((await letterRouter.handle(`/api/letters/${letterId}/voice/9`)).status).toBe(404);

    ownKeys = {};
    const voiceNoKey = await letterRouter.handle(`/api/letters/${letterId}/voice/0`);
    expect(voiceNoKey.status).toBe(422);
    expect(await voiceNoKey.json()).toMatchObject({ code: "own_key" });

    // 5. PUT popped & read clear unread_letter; DELETE removes letter
    expect(
      (await letterRouter.handle(`/api/letters/${letterId}/popped`, { method: "PUT" })).status,
    ).toBe(204);
    expect(
      (await letterRouter.handle(`/api/letters/${letterId}/read`, { method: "PUT" })).status,
    ).toBe(204);
    expect((await letterRouter.handle("/api/letters/99999/read", { method: "PUT" })).status).toBe(
      404,
    );

    const latestAfterRead = (await (
      await letterRouter.handle("/api/conversations/latest")
    ).json()) as LatestConversation[];
    expect(latestAfterRead.find((c) => c.character_id === "mano")?.unread_letter).toBe(false);

    expect(
      (await letterRouter.handle(`/api/letters/${letterId}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect((await letterRouter.handle(`/api/letters/${letterId}`)).status).toBe(404);
    expect(conv.id).toBeTruthy();
  });

  it("integrates B3 moments switch, listing, unseen tracking, binary images, likes, comments, and C2 external asset source URL lighting up character.stand", async () => {
    const fixedNow = new Date("2026-12-30T08:00:00.000Z");
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04,
    ]);
    let savedAssetSource: string | null = null;

    const mcRouter = new LocalRouter({
      store,
      engine: new LocalConversationEngine({
        store,
        getSettings: () => null,
        enableMemoryExtraction: false,
        now: () => fixedNow,
      }),
      getSettings: () => null,
      getAssetSourceUrl: () => savedAssetSource,
      setAssetSourceUrl: (next) => {
        savedAssetSource = next;
      },
      now: () => fixedNow,
    });

    // --- C2: External asset source URL controls character.stand ---
    expect(await (await mcRouter.handle("/api/local/asset-source")).json()).toEqual({
      url: null,
    });
    const charsBefore = (await (
      await mcRouter.handle("/api/characters")
    ).json()) as Character[];
    const manoBefore = charsBefore.find((c) => c.id === "mano")!;
    expect(manoBefore.stand).toBeNull();

    // Public cleartext HTTP rejected with 422
    const badSource = await mcRouter.handle("/api/local/asset-source", {
      method: "PUT",
      body: JSON.stringify({ url: "http://public.example.com/assets" }),
    });
    expect(badSource.status).toBe(422);

    // Valid HTTPS URL normalized (trailing slash trimmed) and lights up character.stand
    const setSource = await mcRouter.handle("/api/local/asset-source", {
      method: "PUT",
      body: JSON.stringify({ url: "https://assets.example.com/stand-bucket/" }),
    });
    expect(setSource.status).toBe(204);
    expect(await (await mcRouter.handle("/api/local/asset-source")).json()).toEqual({
      url: "https://assets.example.com/stand-bucket",
    });

    const charsAfter = (await (
      await mcRouter.handle("/api/characters")
    ).json()) as Character[];
    const manoAfter = charsAfter.find((c) => c.id === "mano")!;
    expect(manoAfter.stand).not.toBeNull();
    expect(manoAfter.stand?.default_outfit.url).toContain(
      "https://assets.example.com/stand-bucket/spine/idols/",
    );
    expect(manoAfter.stand?.outfits_url).toBe(
      `https://assets.example.com/stand-bucket/outfits/${manoAfter.idol_id}.json`,
    );

    // Clearing restores null
    expect(
      (
        await mcRouter.handle("/api/local/asset-source", {
          method: "PUT",
          body: JSON.stringify({ url: null }),
        })
      ).status,
    ).toBe(204);
    const charsCleared = (await (
      await mcRouter.handle("/api/characters")
    ).json()) as Character[];
    expect(charsCleared.find((c) => c.id === "mano")?.stand).toBeNull();

    // --- B3: Moments timeline, image binary, likes, comments & switch ---
    const momentId = store.getDatabase().run(
      `INSERT INTO moments (
         character_id, ja, zh, segments_json, image_blob, image_mime,
         place_id, liked, seen, created_at
       ) VALUES ('mano', 'レッスン頑張ったよ！', '训练加油啦！', '{}', ?, 'image/png', NULL, 0, 0, ?)`,
      [pngBytes, "2026-12-30T07:30:00.000Z"],
    ).lastInsertRowid;

    expect(await (await mcRouter.handle("/api/moments/unseen")).json()).toEqual({
      unseen: true,
      count: 1,
    });

    const list1 = (await (await mcRouter.handle("/api/moments")).json()) as {
      moments: Moment[];
      next_cursor: number | null;
    };
    expect(list1.moments).toHaveLength(1);
    expect(list1.moments[0].id).toBe(momentId);
    expect(list1.moments[0].image).toBe(`/api/moments/${momentId}/image`);

    // Reading timeline marks moments seen
    expect(await (await mcRouter.handle("/api/moments/unseen")).json()).toEqual({
      unseen: false,
      count: 0,
    });

    // Moment binary image
    const mImg = await mcRouter.handle(`/api/moments/${momentId}/image`);
    expect(mImg.status).toBe(200);
    expect(mImg.headers.get("content-type")).toBe("image/png");
    expect(mImg.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(new Uint8Array(await mImg.arrayBuffer())).toEqual(pngBytes);
    expect((await mcRouter.handle("/api/moments/99999/image")).status).toBe(404);

    // Like & unlike
    expect((await mcRouter.handle(`/api/moments/${momentId}/like`, { method: "PUT" })).status).toBe(
      204,
    );
    const likedList = (await (await mcRouter.handle("/api/moments")).json()) as {
      moments: Moment[];
    };
    expect(likedList.moments[0].producer_liked).toBe(true);
    expect(
      (await mcRouter.handle(`/api/moments/${momentId}/like`, { method: "DELETE" })).status,
    ).toBe(204);

    // Comment validation (422), creation (200), duplicate (409), delete (204)
    expect(
      (
        await mcRouter.handle(`/api/moments/${momentId}/comment`, {
          method: "POST",
          body: JSON.stringify({ text: "   " }),
        })
      ).status,
    ).toBe(422);

    const commentRes = await mcRouter.handle(`/api/moments/${momentId}/comment`, {
      method: "POST",
      body: JSON.stringify({ text: "真乃辛苦啦！" }),
    });
    expect(commentRes.status).toBe(200);
    expect((await commentRes.json()) as ProducerComment).toEqual({
      text: "真乃辛苦啦！",
      commented_at: fixedNow.toISOString(),
    });

    expect(
      (
        await mcRouter.handle(`/api/moments/${momentId}/comment`, {
          method: "POST",
          body: JSON.stringify({ text: "再来一条" }),
        })
      ).status,
    ).toBe(409);

    expect(
      (await mcRouter.handle(`/api/moments/${momentId}/comment`, { method: "DELETE" })).status,
    ).toBe(204);

    // Switching moments off returns 409 on mutations/timeline and unseen: false
    expect(
      (
        await mcRouter.handle("/api/account/moments", {
          method: "PUT",
          body: JSON.stringify({ on: false }),
        })
      ).status,
    ).toBe(204);
    expect((await mcRouter.handle("/api/moments")).status).toBe(409);
    expect(
      (await mcRouter.handle(`/api/moments/${momentId}/like`, { method: "PUT" })).status,
    ).toBe(409);
    expect(await (await mcRouter.handle("/api/moments/unseen")).json()).toEqual({
      unseen: false,
      count: 0,
    });
  });

  it("integrates B4 models.dev dynamic providers, provider models, and thinking efforts routes", async () => {
    const fixedNow = new Date("2026-12-30T08:00:00.000Z");
    const mockModelsDevFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === "https://models.dev/api.json") {
        return new Response(
          JSON.stringify({
            acmeai: {
              name: "Acme AI",
              api: "https://api.acme-ai.example/v1",
              npm: "@ai-sdk/openai-compatible",
              models: {
                "acme-think-1": {
                  name: "Acme Think 1",
                  reasoning: true,
                  reasoning_options: [
                    { type: "effort", values: ["none", "low", "high"] },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    clearModelsDevMemoryCache(store);
    const refreshed = await refreshModelsDevCache(store, {
      fetchImpl: mockModelsDevFetch as unknown as typeof fetch,
      now: fixedNow,
      force: true,
    });
    expect(refreshed.ok).toBe(true);

    const dynRouter = new LocalRouter({
      store,
      engine: new LocalConversationEngine({
        store,
        getSettings: () => settings,
        enableMemoryExtraction: false,
        fetchImpl: mockModelsDevFetch as unknown as typeof fetch,
        now: () => fixedNow,
      }),
      getSettings: () => settings,
      fetchImpl: mockModelsDevFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    const provRes = (await (
      await dynRouter.handle("/api/account/keys/llm/providers")
    ).json()) as { providers: LLMProvider[] };
    expect(provRes.providers.some((p) => p.id === "acmeai")).toBe(true);
    expect(provRes.providers.some((p) => p.id === "deepseek")).toBe(true);

    const modelsRes = (await (
      await dynRouter.handle("/api/account/keys/llm/providers/acmeai/models")
    ).json()) as { models: LLMOffer[] };
    expect(modelsRes.models).toEqual([
      {
        model: "acme-think-1",
        name: "Acme Think 1",
        protocol: "chat-completions",
        base_url: "https://api.acme-ai.example/v1",
      },
    ]);

    const effortRes = (await (
      await dynRouter.handle(
        "/api/account/keys/llm/efforts?protocol=chat-completions&base_url=https%3A%2F%2Fapi.acme-ai.example%2Fv1&model=acme-think-1",
      )
    ).json()) as EffortHint | null;
    expect(effortRes).toEqual({
      provider: "acmeai",
      model: "acme-think-1",
      thinks: true,
      efforts: ["low", "high"],
      turns_off: "by_effort",
    });
  });

  it("integrates B2 VA-283 bar SSE visit lifecycle, serve error 422, retry, and leave 204/410", async () => {
    const fixedNow = new Date("2026-12-30T14:00:00.000Z");
    let failFirstVisitCall = false;
    const barFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/chat/completions")) {
        if (failFirstVisitCall) {
          return new Response("Upstream 500", { status: 500 });
        }
        return makeSseResponse([
          '<her emotion="happy"><ja>こんばんは、プロデューサーさん。</ja><zh>晚上好，制作人。</zh></her>',
          "<producer>欢迎光临，今天想喝点什么？</producer>",
          '<her emotion="calm" order="true"><ja>甘いのを一杯お願いします。</ja><zh>请给我来一杯甜的。</zh></her>',
        ]);
      }
      return new Response("Not Found", { status: 404 });
    });

    const barRouter = new LocalRouter({
      store,
      engine: new LocalConversationEngine({
        store,
        getSettings: () => settings,
        enableMemoryExtraction: false,
        fetchImpl: barFetch as unknown as typeof fetch,
        now: () => fixedNow,
      }),
      getSettings: () => settings,
      fetchImpl: barFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    // 1. GET /api/bar
    const barStatus = (await (await barRouter.handle("/api/bar")).json()) as BarState;
    expect(barStatus.enabled).toBe(true);
    if (!barStatus.enabled) throw new Error("expected bar enabled");
    expect(barStatus.drinks).toHaveLength(28);
    expect(barStatus.reward_today).toBe(true);

    // 2. POST /api/bar/visits streams SSE visit -> line* -> memo -> waiting
    const visitRes = await barRouter.handle("/api/bar/visits", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(visitRes.status).toBe(200);
    expect(isLocalSseResponse<VisitEvent>(visitRes)).toBe(true);

    const openEvents: VisitEvent[] = [];
    for await (const ev of visitRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<VisitEvent>) {
      openEvents.push(ev);
    }
    const visitEv = openEvents.find(
      (e): e is Extract<VisitEvent, { type: "visit" }> => e.type === "visit",
    );
    expect(visitEv?.visit_id).toBeTruthy();
    expect(openEvents.some((e) => e.type === "memo")).toBe(true);
    expect(openEvents[openEvents.length - 1]).toEqual({ type: "waiting" });

    // 3. Broken drink returns 422 broken_drink synchronously
    const brokenServe = await barRouter.handle(
      `/api/bar/visits/${encodeURIComponent(visitEv!.visit_id)}/serves`,
      {
        method: "POST",
        body: JSON.stringify({
          method: "mix",
          adelhyde: 9,
          bronson_extract: 9,
          powdered_delta: 9,
          flanergide: 0,
          karmotrine: 0,
          ice: false,
          aged: false,
        }),
      },
    );
    expect(brokenServe.status).toBe(422);
    expect(await brokenServe.json()).toMatchObject({ code: "broken_drink" });

    // 4. Retry while waiting returns 409 not_failed
    const badRetry = await barRouter.handle(
      `/api/bar/visits/${encodeURIComponent(visitEv!.visit_id)}/retry`,
      { method: "POST" },
    );
    expect(badRetry.status).toBe(409);
    expect(await badRetry.json()).toMatchObject({ code: "not_failed" });

    // 5. Valid bottle serve streams SSE
    const serveRes = await barRouter.handle(
      `/api/bar/visits/${encodeURIComponent(visitEv!.visit_id)}/serves`,
      {
        method: "POST",
        body: JSON.stringify({ method: "bottle", bottle: "mulan-tea" }),
      },
    );
    expect(serveRes.status).toBe(200);
    expect(isLocalSseResponse<VisitEvent>(serveRes)).toBe(true);
    const serveEvents: VisitEvent[] = [];
    for await (const ev of serveRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<VisitEvent>) {
      serveEvents.push(ev);
    }
    expect(serveEvents[0]).toMatchObject({ type: "line", speaker: "producer" });
    expect(
      serveEvents.some((e) => e.type === "waiting" || e.type === "done"),
    ).toBe(true);

    // 6. Failed visit -> retry succeeds -> DELETE leaves visit (204) and second DELETE returns 410
    failFirstVisitCall = true;
    const failRes = await barRouter.handle("/api/bar/visits", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(failRes.status).toBe(200);
    const failEvents: VisitEvent[] = [];
    for await (const ev of failRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<VisitEvent>) {
      failEvents.push(ev);
    }
    const failedVisitId = failEvents.find(
      (e): e is Extract<VisitEvent, { type: "visit" }> => e.type === "visit",
    )!.visit_id;
    expect(failEvents[failEvents.length - 1]?.type).toBe("failed");

    failFirstVisitCall = false;
    const retryRes = await barRouter.handle(
      `/api/bar/visits/${encodeURIComponent(failedVisitId)}/retry`,
      { method: "POST" },
    );
    expect(retryRes.status).toBe(200);
    expect(isLocalSseResponse<VisitEvent>(retryRes)).toBe(true);
    const retryEvents: VisitEvent[] = [];
    for await (const ev of retryRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<VisitEvent>) {
      retryEvents.push(ev);
    }
    expect(retryEvents[retryEvents.length - 1]).toEqual({ type: "waiting" });

    const delOk = await barRouter.handle(
      `/api/bar/visits/${encodeURIComponent(failedVisitId)}`,
      { method: "DELETE" },
    );
    expect(delOk.status).toBe(204);

    const delGone = await barRouter.handle(
      `/api/bar/visits/${encodeURIComponent(failedVisitId)}`,
      { method: "DELETE" },
    );
    expect(delGone.status).toBe(410);
    expect(await delGone.json()).toMatchObject({ code: "visit_gone" });
  });

  it("P1-04b: keeps affinity strictly unchanged at 50.0 (no +0.1 fallback) when configured Judge returns HTTP 500 on text turns", async () => {
    const fixedNow = new Date("2026-12-30T10:00:00.000Z");
    const enhancementKeys: LocalEnhancementKeys = {
      judge: {
        provider: "jev",
        apiKey: "sk-judge-500",
        baseUrl: "https://judge.example.com/v1",
        model: "typesafe/jev-1.16",
      },
    };

    const judgeFailFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/systemone")) {
        return new Response("Internal Server Error", { status: 500 });
      }
      if (target.endsWith("/chat/completions")) {
        return makeSseResponse(["<ja>おはよう！</ja><zh>早上好！</zh>"]);
      }
      return new Response("Not Found", { status: 404 });
    });

    const judgeEngine = new LocalConversationEngine({
      store,
      getSettings: () => settings,
      getEnhancementKeys: () => enhancementKeys,
      enableMemoryExtraction: false,
      fetchImpl: judgeFailFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    const judgeRouter = new LocalRouter({
      store,
      engine: judgeEngine,
      getSettings: () => settings,
      getEnhancementKeys: () => enhancementKeys,
      fetchImpl: judgeFailFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    const chars = (await (await judgeRouter.handle("/api/characters")).json()) as Character[];
    const charId = chars[0].id;
    const conv = (await (
      await judgeRouter.handle("/api/conversations", {
        method: "POST",
        body: JSON.stringify({ character_id: charId }),
      })
    ).json()) as Conversation;

    expect(readAffinityInTx(store.getDatabase(), charId, fixedNow).score).toBe(50.0);

    const turnRes = await judgeRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "早上好" }),
    });
    expect(turnRes.status).toBe(200);
    expect(isLocalSseResponse<TurnEvent>(turnRes)).toBe(true);

    const events: TurnEvent[] = [];
    for await (const ev of turnRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      events.push(ev);
    }

    const doneEv = events.find((e) => e.type === "done");
    expect(doneEv?.type).toBe("done");
    if (doneEv?.type === "done") {
      // Internal flag must never leak into wire SSE payload.
      expect("judgeConfigured" in doneEv).toBe(false);
      expect(doneEv.message.affinity).toBeNull();
      expect(doneEv.affinity).toEqual({ tier: "trust", cooldown_until: null });
    }

    // Affinity score must remain strictly 50.0 (never +0.1 fallback).
    expect(readAffinityInTx(store.getDatabase(), charId, fixedNow).score).toBe(50.0);
  });

  it("P2: triggers foreground permission prompts on enabling switches and silent notification revocation on disable, reach-out seen, letter read, and letter delete", async () => {
    const fixedNow = new Date("2026-12-30T08:00:00.000Z");
    const prefEvents: LocalNotificationChangeEvent[] = [];
    const localEvents: LocalNotificationChangeEvent[] = [];

    const notifRouter = new LocalRouter({
      store,
      engine: new LocalConversationEngine({
        store,
        getSettings: () => settings,
        enableMemoryExtraction: false,
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => fixedNow,
      }),
      getSettings: () => settings,
      onNotificationPrefsChanged: (ev) => {
        if (ev) prefEvents.push(ev);
      },
      onLocalNotificationsChanged: (ev) => {
        if (ev) localEvents.push(ev);
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => fixedNow,
    });

    // 1. Enabling switches in foreground allows prompting; disabling revokes silently.
    expect(
      (
        await notifRouter.handle("/api/account/reach-outs", {
          method: "PUT",
          body: JSON.stringify({ on: true }),
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await notifRouter.handle("/api/account/reach-outs", {
          method: "PUT",
          body: JSON.stringify({ on: false }),
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await notifRouter.handle("/api/account/moments", {
          method: "PUT",
          body: JSON.stringify({ on: true }),
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await notifRouter.handle("/api/account/cycles", {
          method: "PUT",
          body: JSON.stringify({ on: true }),
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await notifRouter.handle("/api/account/cycles", {
          method: "PUT",
          body: JSON.stringify({ on: false }),
        })
      ).status,
    ).toBe(204);

    expect(prefEvents).toEqual([
      { allowPrompt: true, reason: "reach_outs_toggle" },
      { allowPrompt: false, reason: "reach_outs_toggle" },
      { allowPrompt: true, reason: "moments_toggle" },
      { allowPrompt: true, reason: "cycles_toggle" },
      { allowPrompt: false, reason: "cycles_toggle" },
    ]);
    expect(localEvents).toEqual(prefEvents);

    // 2. Reading conversation messages with unseen reach-outs triggers silent revocation once.
    prefEvents.length = 0;
    localEvents.length = 0;
    const conv = await store.createConversation("mano");
    store.getDatabase().run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, seen, created_at)
       VALUES (?, 'mano', 'こんにちは', '你好呀', '[]', 0, '2026-12-30T07:30:00.000Z')`,
      [conv.id],
    );

    expect((await notifRouter.handle(`/api/conversations/${conv.id}/messages`)).status).toBe(200);
    expect(prefEvents).toEqual([
      {
        allowPrompt: false,
        reason: "reach_out_seen",
        characterId: "mano",
        kind: "reach_out",
      },
    ]);

    // Reading again when no unseen reach-outs remain must not redundantly reschedule notifications.
    expect((await notifRouter.handle(`/api/conversations/${conv.id}/messages`)).status).toBe(200);
    expect(prefEvents).toHaveLength(1);

    // 3. Marking a letter read or deleting it triggers silent notification revocation.
    prefEvents.length = 0;
    const letterId = store.getDatabase().run(
      `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
       VALUES ('hiori', '["close"]', '2026-12-30', '2026-12-30T07:00:00.000Z', 'プロデューサーへ', '[{"ja":"a","zh":"甲"}]', NULL, NULL)`,
    ).lastInsertRowid;

    expect(
      (await notifRouter.handle(`/api/letters/${letterId}/read`, { method: "PUT" })).status,
    ).toBe(204);
    expect(
      (await notifRouter.handle(`/api/letters/${letterId}`, { method: "DELETE" })).status,
    ).toBe(204);

    expect(prefEvents).toEqual([
      {
        allowPrompt: false,
        reason: "letter_read",
        characterId: "hiori",
        kind: "letter",
      },
      {
        allowPrompt: false,
        reason: "letter_deleted",
        characterId: "hiori",
        kind: "letter",
      },
    ]);
  });

  it("P2: aborts and drains in-flight background tasks before POST /api/account/delete wipes SQLite", async () => {
    const fixedNow = new Date("2026-12-30T04:00:00.000Z"); // 12:00 CST (daytime)
    let reachOutAborted = false;
    let markReachOutStarted!: () => void;
    const reachOutStarted = new Promise<void>((resolve) => {
      markReachOutStarted = resolve;
    });
    const externalAborts = new Set<AbortController>();
    const eventOrder: string[] = [];
    const notifEvents: LocalNotificationChangeEvent[] = [];

    const hangingFetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/chat/completions")) {
        markReachOutStarted();
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => {
            reachOutAborted = true;
            eventOrder.push("reach_out_aborted");
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (signal?.aborted) {
            onAbort();
          } else {
            signal?.addEventListener("abort", onAbort, { once: true });
          }
        });
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    });

    const registerAbort = (controller: AbortController) => {
      externalAborts.add(controller);
      return () => {
        externalAborts.delete(controller);
      };
    };

    const deleteRouter = new LocalRouter({
      store,
      engine: new LocalConversationEngine({
        store,
        getSettings: () => settings,
        enableMemoryExtraction: false,
        registerAbort,
        fetchImpl: hangingFetch as unknown as typeof fetch,
        now: () => fixedNow,
      }),
      getSettings: () => settings,
      registerAbort,
      onBeforeAccountDelete: () => {
        eventOrder.push("before_account_delete");
        for (const c of Array.from(externalAborts)) {
          c.abort();
        }
        externalAborts.clear();
      },
      onNotificationPrefsChanged: (ev) => {
        if (ev) notifEvents.push(ev);
      },
      fetchImpl: hangingFetch as unknown as typeof fetch,
      now: () => fixedNow,
    });

    // Seed a conversation with an old message (> 36h ago) so GET /latest starts a due reach-out LLM request.
    const conv = await store.createConversation("mano");
    await store.appendTurnMessages(conv.id, {
      userText: "前天聊得很开心",
      userCreatedAt: "2026-12-28T01:00:00.000Z",
      reply: {
        ja: "楽しかったです！",
        zh: "很开心！",
        segments: [{ ja: "楽しかったです！", zh: "很开心！" }],
        rawContent: "<ja>楽しかったです！</ja><zh>很开心！</zh>",
        createdAt: "2026-12-28T01:01:00.000Z",
      },
    });
    await store.saveProfile({
      form_of_address: "制作人",
      gender: null,
      timezone: "Asia/Shanghai",
      birthday: null,
      city: null,
    });

    // Trigger GET /api/conversations/latest -> kicks off background reach-out generation.
    const latestRes = await deleteRouter.handle("/api/conversations/latest");
    expect(latestRes.status).toBe(200);
    await reachOutStarted;
    expect(reachOutAborted).toBe(false);

    // Delete account while the background reach-out LLM call is still in flight.
    const deleteRes = await deleteRouter.handle("/api/account/delete", {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    });
    expect(deleteRes.status).toBe(204);

    // In-flight background task was aborted before wipe and left zero resurrected rows.
    expect(reachOutAborted).toBe(true);
    expect(eventOrder).toContain("reach_out_aborted");
    expect(eventOrder).toContain("before_account_delete");
    expect(
      store.getDatabase().get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM reach_outs`)?.cnt,
    ).toBe(0);
    expect(
      store.getDatabase().get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM conversations`)?.cnt,
    ).toBe(0);
    expect(
      store.getDatabase().get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM messages`)?.cnt,
    ).toBe(0);
    expect(notifEvents).toEqual([
      {
        allowPrompt: false,
        reason: "account_delete",
      },
    ]);
  });
});
