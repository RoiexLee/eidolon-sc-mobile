import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  Account,
  Character,
  Conversation,
  LimitExemption,
  ListedConversation,
  SavedProfile,
  SignInOptions,
  TurnEvent,
} from "@/lib/api";
import type { LLMOffer, LLMProvider } from "@/lib/llmProviders";
import type { EffortHint } from "@/lib/reasoningEffort";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import { clearWeatherCacheForTest } from "@mobile/engine/prompt/weather";
import { LocalRouter } from "@mobile/engine/router/localRouter";
import { isLocalSseResponse, LOCAL_SSE_STREAM } from "@mobile/engine/router/sseSymbol";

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
      reach_outs: null,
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
    expect((await router.handle("/api/memories/42", { method: "DELETE" })).status).toBe(204);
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

    // 7. Unsupported own-key checks return clear 422 instead of 404
    const memCheck = await router.handle("/api/account/keys/memory-llm/check", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(memCheck.status).toBe(422);
    expect(((await memCheck.json()) as { detail: string }).detail).toContain("纯本地模式");

    const imgCheck = await router.handle("/api/account/keys/image/check", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(imgCheck.status).toBe(422);
    expect(((await imgCheck.json()) as { detail: string }).detail).toContain("纯本地模式");

    // 8. Data package export-check returns clear 422 instead of 404
    const dpCheck = await router.handle(
      "/api/account/data-package/export-check?include=conversations,profile",
    );
    expect(dpCheck.status).toBe(422);
    expect(((await dpCheck.json()) as { detail: string }).detail).toContain("纯本地模式");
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
});
