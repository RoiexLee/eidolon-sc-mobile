import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Account, Character, Conversation, ListedConversation, SavedProfile, TurnEvent } from "@/lib/api";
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

    const exRes = await router.handle("/api/account/keys/exemption");
    expect(exRes.status).toBe(200);
    expect(await exRes.json()).toEqual({ turns: true, calls: false });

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
});
