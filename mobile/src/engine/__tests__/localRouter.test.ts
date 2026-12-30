import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  Account,
  Character,
  Conversation,
  LatestConversation,
  LimitExemption,
  ListedConversation,
  Memory,
  Recorded,
  SavedProfile,
  SignInOptions,
  TurnEvent,
} from "@/lib/api";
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
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import { clearWeatherCacheForTest } from "@mobile/engine/prompt/weather";
import { LocalRouter } from "@mobile/engine/router/localRouter";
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
      moments: null,
      letters: false,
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
    expect(await nearestRes.json()).toEqual({
      city: {
        name: "涩谷区",
        adm2: "东京",
        adm1: "东京都",
        country: "日本",
        latitude: 35.68,
        longitude: 139.7,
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

    const barDisabled = await router.handle("/api/bar");
    expect(barDisabled.status).toBe(200);
    expect(await barDisabled.json()).toEqual({ enabled: false });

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

    // 1. chat-completions with reasoning_effort + extra_body
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};
    fetchMock.mockImplementationOnce(async (url: string | URL | Request) => {
      if (String(url).includes("api.open-meteo.com")) {
        return new Response(JSON.stringify({ current: { weather_code: 1, temperature_2m: 20 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });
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

    // 6. Moments 409 contract (triggers silent redirect to /conversations)
    const momentsRes = await router.handle("/api/moments");
    expect(momentsRes.status).toBe(409);
    expect(await momentsRes.json()).toEqual({ detail: "朋友圈在当前模式未开启" });
    expect((await router.handle("/api/moments/unseen")).status).toBe(409);

    // 7. Memory LLM check validates real endpoint config; image check returns clear 422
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
    expect(((await imgCheck.json()) as { detail: string }).detail).toContain("纯本地模式");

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

  it("integrates /api/schedule, /api/schedule/weeks, placement saving, error codes, and prompt injection", async () => {
    const fixedNow = new Date("2026-12-28T01:00:00.000Z"); // Monday 2026-12-28 09:00 CST (slot 0 = now)
    let capturedSystemDynamic = "";
    const schedFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("api.open-meteo.com")) {
        return new Response("{}", { status: 500 });
      }
      if (target.endsWith("/chat/completions")) {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        capturedSystemDynamic = body.messages[body.messages.length - 2].content;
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

    // Saved schedule is automatically injected into her conversation turn dynamic context
    const conv = await store.createConversation(job.character_id);
    const turnRes = await schedRouter.handle(`/api/conversations/${conv.id}/turns`, {
      method: "POST",
      headers: { "x-timezone": "Asia/Shanghai" },
      body: JSON.stringify({ text: "明天有工作哦" }),
    });
    for await (const _ev of turnRes[LOCAL_SSE_STREAM]!.stream as AsyncIterable<TurnEvent>) {
      // drain
    }
    expect(capturedSystemDynamic).toContain("制作人给你排了这些工作");
    expect(capturedSystemDynamic).toContain(job.name);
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
});
