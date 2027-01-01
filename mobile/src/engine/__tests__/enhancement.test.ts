import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  ABOUT_PRODUCER_KEY,
  AFFINITY_LEVEL_KEY,
  applyJudgedAffinityTurn,
  buildAffinityPromptLines,
  buildTurnJudgeQuestions,
  computeAffinityJudgement,
  CONSIDERATE,
  CONSIDERATE_KEY,
  createCallHurtWindow,
  INCONSIDERATE,
  interpretAffinityJudgement,
  interpretRetrievalDecision,
  MANIPULATION_KEY,
  NEEDS_RETRIEVAL_KEY,
  OUT_OF_LINE_KEY,
  previewJudgedAffinityTurn,
  RECALL_KEY,
  UNRELATED,
} from "@mobile/engine/enhancement/affinityJudge";
import {
  cosineSimilarity,
  decodeFloat32Vector,
  EmbeddingError,
  embeddingModelKey,
  embedTexts,
  encodeFloat32Vector,
  GEMINI_QUERY_PREFIX,
  SILICONFLOW_QUERY_PREFIX,
  testEmbeddingConnection,
} from "@mobile/engine/enhancement/embedding";
import {
  askJudge,
  buildTurnState,
  CloudflareJudgeRefusedError,
  formatGeminiJudgeInput,
  getJudgeThresholds,
  JUDGE_THRESHOLDS,
  JudgeError,
  judgeFamily,
  mapGeminiJudgeQuestions,
  SAID,
  testJudgeConnection,
} from "@mobile/engine/enhancement/judge";
import {
  getRerankThresholds,
  rerankDocuments,
  RerankError,
  resolveRerankApiKey,
  testRerankConnection,
} from "@mobile/engine/enhancement/rerank";
import type {
  LocalEmbeddingConfig,
  LocalJudgeConfig,
  LocalRerankConfig,
} from "@mobile/engine/enhancement/types";
import { readAffinityInTx } from "@mobile/engine/gameplay/affinity";
import { ServiceStatusTracker } from "@mobile/engine/serviceStatus";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Judge protocols, calibrated thresholds, and connection testing", () => {
  it("matches exact upstream calibrated thresholds for all judge families", () => {
    expect(judgeFamily("typesafe/jev-1.16")).toBe("jev-1.16");
    expect(judgeFamily("typesafe/jev-1.16-beta")).toBe("jev-1.16");
    expect(judgeFamily("typesafe/jev-1.13")).toBe("jev");
    expect(judgeFamily("typesafe/jev-1.14.2")).toBe("jev");
    expect(judgeFamily("cloudflare/clef")).toBe("clef");
    expect(judgeFamily("clef-flash")).toBe("clef-flash");
    expect(judgeFamily("decision-model-preview")).toBe("decision-model");
    expect(judgeFamily("gemini-decision-2")).toBe("gemini-decision-2");
    expect(judgeFamily("gpt-4.1-mini")).toBeNull();

    expect(getJudgeThresholds({ provider: "jev", apiKey: "k" })).toEqual(
      JUDGE_THRESHOLDS["jev-1.16"],
    );
    expect(getJudgeThresholds({ provider: "jev", apiKey: "k" })).toEqual({
      needs_retrieval: 0.95,
      recall: 0.87,
      about_producer: 0.05,
      emotion: 0.5,
      out_of_line: 0.93,
      manipulation: 0.8,
      photo: 0.5,
    });
    expect(getJudgeThresholds({ provider: "cloudflare", apiKey: "k", accountId: "a" })).toEqual({
      needs_retrieval: 0.5,
      recall: 0.7,
      about_producer: 0.3,
      emotion: 0.4,
      out_of_line: 0.6,
      manipulation: 0.6,
      photo: 0.8,
    });
    expect(
      getJudgeThresholds({ provider: "bailian", apiKey: "k", workspaceId: "ws-1" }),
    ).toEqual({
      needs_retrieval: 0.06,
      recall: 0.8,
      about_producer: 0.1,
      emotion: 0.4,
      out_of_line: 0.3,
      manipulation: 0.4,
      photo: 0.92,
    });
    expect(getJudgeThresholds({ provider: "gemini", apiKey: "k" })).toEqual({
      needs_retrieval: 0.9,
      recall: 0.6,
      about_producer: 0.7,
      emotion: 0.5,
      out_of_line: 0.9,
      manipulation: 0.7,
      photo: 0.5,
    });
    // Unknown model falls back to jev-1.16 thresholds.
    expect(
      getJudgeThresholds({
        provider: "openai-compat",
        apiKey: "k",
        baseUrl: "https://api.example.com/v1",
        model: "qwen-turbo",
      }),
    ).toEqual(JUDGE_THRESHOLDS["jev-1.16"]);
  });

  it("builds turn state with last 4 messages and strips delivery cues", () => {
    const state = buildTurnState(
      "櫻木真乃",
      [
        { role: "user", text: "1" },
        { role: "character", ja: "2" },
        { role: "user", text: "3" },
        { role: "character", ja: "[shyly] <whisper>おはよう</whisper>" },
        { role: "user", text: "5" },
      ],
      "今天一起加油",
    );
    expect(state).toEqual({
      角色: "櫻木真乃",
      上文: ["櫻木真乃：2", "制作人：3", "櫻木真乃：おはよう", "制作人：5"],
      [SAID]: "今天一起加油",
    });

    expect(buildTurnState("櫻木真乃", [], "你好")).toEqual({
      角色: "櫻木真乃",
      上文: "（对话刚开始）",
      [SAID]: "你好",
    });
  });

  it("calls Jev System One endpoint with default OpenRouter URL and records status", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://openrouter.ai/api/v1/systemone");
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer or-key");
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("typesafe/jev-1.16");
      expect(body.state).toEqual({ 测试: "ok" });
      return jsonResponse({
        answers: { check: { noul: 0.99 } },
        usage: { input_tokens: 42 },
      });
    });

    const tracker = new ServiceStatusTracker();
    const recordSpy = vi.fn();
    const answers = await askJudge(
      { provider: "jev", apiKey: "or-key" },
      { 测试: "ok" },
      { check: { type: "noul", instructions: "测试？" } },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
        statusTracker: tracker,
        recordServiceStatus: recordSpy,
      },
    );

    expect(answers).toEqual({ check: { noul: 0.99 } });
    expect(recordSpy).toHaveBeenCalledWith("judge", true);
    expect(tracker.snapshot(["judge"]).services[0].status).toBe("ok");
  });

  it("calls Cloudflare Workers AI Clef/Clef-flash and surfaces quota/account errors", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(
        "https://api.cloudflare.com/client/v4/accounts/acc-123/ai/run/@cf/cloudflare/clef-flash",
      );
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("clef-flash");
      return jsonResponse({
        success: true,
        result: { answers: { check: { noul: 0.85 } }, usage: { input_tokens: 10 } },
        errors: [],
      });
    });

    const cfg: LocalJudgeConfig = {
      provider: "cloudflare",
      apiKey: "cf-token",
      accountId: "acc-123",
    };
    const res = await askJudge(
      cfg,
      { 测试: "cf" },
      { check: { type: "noul", instructions: "ok?" } },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    expect(res.check.noul).toBe(0.85);

    const quotaFetch = vi.fn(async () =>
      jsonResponse(
        {
          success: false,
          errors: [{ code: 4006, message: "daily free neurons limit reached" }],
        },
        429,
      ),
    );
    await expect(
      askJudge(
        cfg,
        { 测试: "cf" },
        { check: { type: "noul", instructions: "ok?" } },
        { fetchImpl: quotaFetch as unknown as typeof fetch },
      ),
    ).rejects.toThrow(CloudflareJudgeRefusedError);

    const badAccountFetch = vi.fn(async () =>
      jsonResponse(
        { success: false, errors: [{ code: 7003, message: "Could not route" }] },
        404,
      ),
    );
    await expect(
      testJudgeConnection(cfg, { fetchImpl: badAccountFetch as unknown as typeof fetch }),
    ).rejects.toThrow("Account ID");
  });

  it("calls Bailian System One with Beijing and Singapore workspace hosts", async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("decision-model-preview");
      return jsonResponse({ answers: { check: { noul: 0.7 } } });
    });

    await askJudge(
      { provider: "bailian", apiKey: "bl-key", workspaceId: "ws-bj", region: "beijing" },
      { 测试: "1" },
      { check: { type: "noul", instructions: "1" } },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    await askJudge(
      { provider: "bailian", apiKey: "bl-key", workspaceId: "ws-sg", region: "singapore" },
      { 测试: "2" },
      { check: { type: "noul", instructions: "2" } },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    expect(urls).toEqual([
      "https://ws-bj.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone",
      "https://ws-sg.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/systemone",
    ]);

    const badWorkspaceFetch = vi.fn(async () =>
      jsonResponse({ error: { code: "invalid", message: "invalid workspace id" } }, 400),
    );
    await expect(
      testJudgeConnection(
        { provider: "bailian", apiKey: "bl-key", workspaceId: "ws-bad" },
        { fetchImpl: badWorkspaceFetch as unknown as typeof fetch },
      ),
    ).rejects.toThrow("业务空间");
  });

  it("calls Gemini Decisions API with flattened state text and true_description/false_description", async () => {
    const state = {
      角色: "風野灯織",
      上文: ["制作人：你好", "風野灯織：こんにちは"],
      [SAID]: "今天去公园吗？",
    };
    expect(formatGeminiJudgeInput(state)).toBe(
      "角色：風野灯織\n上文：\n制作人：你好\n風野灯織：こんにちは\n制作人最新的一句话：今天去公园吗？",
    );

    const questions = buildTurnJudgeQuestions({ includeAffinity: true, includeRetrieval: true });
    const mapped = mapGeminiJudgeQuestions(questions);
    expect(mapped[OUT_OF_LINE_KEY].criteria).toEqual({
      true_description: expect.stringContaining("性骚扰"),
      false_description: expect.stringContaining("其他的话"),
    });
    expect(Array.isArray(mapped[AFFINITY_LEVEL_KEY].criteria)).toBe(true);

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-goog-api-key"]).toBe("gem-key");
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("gemini-decision-2");
      expect(typeof body.input).toBe("string");
      expect(body.questions.check.criteria).toEqual({
        true_description: "是",
        false_description: "否",
      });
      return jsonResponse({
        answers: { check: { noul: 0.96 } },
        usage: { total_input_tokens: 88 },
      });
    });

    const answers = await askJudge(
      { provider: "gemini", apiKey: "gem-key" },
      state,
      {
        check: {
          type: "noul",
          instructions: "测试",
          criteria: { true: "是", false: "否" },
        },
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    expect(answers.check.noul).toBe(0.96);
  });

  it("supports openai-compat fast-model fallback over both chat-completions and anthropic protocols", async () => {
    const questions = buildTurnJudgeQuestions({ includeAffinity: true, includeRetrieval: false });

    const openaiFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.deepseek.com/v1/chat/completions");
      const body = JSON.parse(String(init?.body));
      expect(body.temperature).toBe(0);
      expect(body.stream).toBe(false);
      return jsonResponse({
        choices: [
          {
            message: {
              content:
                "```json\n" +
                JSON.stringify({
                  affinity: { probabilities: { "0": 0, "1": 0, "2": 0.1, "3": 0.8, "4": 0.1 } },
                  out_of_line: { noul: 0.02 },
                  manipulation: { noul: 0.01 },
                }) +
                "\n```",
            },
          },
        ],
      });
    });

    const openaiRes = await askJudge(
      {
        provider: "openai-compat",
        protocol: "chat-completions",
        apiKey: "ds-key",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
      },
      { 角色: "櫻木真乃", [SAID]: "今天辛苦了！" },
      questions,
      { fetchImpl: openaiFetch as unknown as typeof fetch },
    );
    expect(openaiRes[AFFINITY_LEVEL_KEY].probabilities?.["3"]).toBe(0.8);
    expect(openaiRes[OUT_OF_LINE_KEY].noul).toBe(0.02);

    const anthropicFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("ant-key");
      expect(headers["anthropic-version"]).toBe("2023-06-01");
      const body = JSON.parse(String(init?.body));
      expect(body.temperature).toBe(0);
      expect(body.stream).toBe(false);
      return jsonResponse({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              check: { noul: 0.98 },
            }),
          },
        ],
      });
    });

    const recordSpy = vi.fn();
    const probe = await testJudgeConnection(
      {
        provider: "openai-compat",
        protocol: "anthropic",
        apiKey: "ant-key",
        baseUrl: "https://api.anthropic.com/v1",
        model: "claude-haiku-4-5",
      },
      {
        fetchImpl: anthropicFetch as unknown as typeof fetch,
        recordServiceStatus: recordSpy,
      },
    );
    expect(probe.ok).toBe(true);
    expect(probe.model).toBe("claude-haiku-4-5");
    expect(recordSpy).toHaveBeenCalledWith("judge", true);

    // Invalid JSON records failure and throws JudgeError.
    const badFetch = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: "not json" } }] }),
    );
    await expect(
      testJudgeConnection(
        {
          provider: "openai-compat",
          apiKey: "ds-key",
          baseUrl: "https://api.deepseek.com/v1",
          model: "deepseek-chat",
        },
        {
          fetchImpl: badFetch as unknown as typeof fetch,
          recordServiceStatus: recordSpy,
        },
      ),
    ).rejects.toThrow(JudgeError);
    expect(recordSpy).toHaveBeenLastCalledWith("judge", false);
  });
});

describe("Affinity judgement & transactional turn updates", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("batches retrieval, affinity, and period/premenstrual considerate questions accurately", () => {
    const regular = buildTurnJudgeQuestions({ includeAffinity: true, includeRetrieval: true });
    expect(Object.keys(regular)).toEqual([
      NEEDS_RETRIEVAL_KEY,
      RECALL_KEY,
      ABOUT_PRODUCER_KEY,
      AFFINITY_LEVEL_KEY,
      OUT_OF_LINE_KEY,
      MANIPULATION_KEY,
    ]);
    expect(CONSIDERATE_KEY in regular).toBe(false);

    const period = buildTurnJudgeQuestions({
      includeAffinity: true,
      herDays: "period",
      includeRetrieval: false,
    });
    expect(Object.keys(period)).toEqual([
      AFFINITY_LEVEL_KEY,
      OUT_OF_LINE_KEY,
      MANIPULATION_KEY,
      CONSIDERATE_KEY,
    ]);
    expect(period[CONSIDERATE_KEY].instructions).toContain("经期");

    const premenstrual = buildTurnJudgeQuestions({
      includeAffinity: true,
      herDays: "premenstrual",
      includeRetrieval: false,
    });
    expect(premenstrual[CONSIDERATE_KEY].instructions).toContain("经前");

    // Retrieval decision priority: recall -> references -> memories -> nothing
    const t = JUDGE_THRESHOLDS["jev-1.16"];
    expect(
      interpretRetrievalDecision(
        {
          [NEEDS_RETRIEVAL_KEY]: { noul: 0.99 },
          [RECALL_KEY]: { noul: 0.87 },
          [ABOUT_PRODUCER_KEY]: { noul: 0.9 },
        },
        t,
      ),
    ).toBe("recall");
    expect(
      interpretRetrievalDecision(
        {
          [NEEDS_RETRIEVAL_KEY]: { noul: 0.95 },
          [RECALL_KEY]: { noul: 0.5 },
          [ABOUT_PRODUCER_KEY]: { noul: 0.9 },
        },
        t,
      ),
    ).toBe("references");
    expect(
      interpretRetrievalDecision(
        {
          [NEEDS_RETRIEVAL_KEY]: { noul: 0.2 },
          [RECALL_KEY]: { noul: 0.1 },
          [ABOUT_PRODUCER_KEY]: { noul: 0.05 },
        },
        t,
      ),
    ).toBe("memories");
    expect(
      interpretRetrievalDecision(
        {
          [NEEDS_RETRIEVAL_KEY]: { noul: 0.2 },
          [RECALL_KEY]: { noul: 0.1 },
          [ABOUT_PRODUCER_KEY]: { noul: 0.04 },
        },
        t,
      ),
    ).toBe("nothing");
  });

  it("interprets 5-level steps, ties, her-days multipliers, considerate, out-of-line, and manipulation guard", () => {
    const thresholds = JUDGE_THRESHOLDS["jev-1.16"];

    // Tie for highest level -> NO_EFFECT (level 2, step 0.0)
    const tied = interpretAffinityJudgement(
      {
        [AFFINITY_LEVEL_KEY]: {
          probabilities: { "0": 0.4, "1": 0.1, "2": 0.1, "3": 0.0, "4": 0.4 },
        },
        [OUT_OF_LINE_KEY]: { noul: 0.01 },
        [MANIPULATION_KEY]: { noul: 0.01 },
      },
      thresholds,
      null,
    );
    expect(tied.level).toBe(2);
    expect(tied.step).toBe(0.0);
    expect(tied.hurt).toBe(0.0);

    // Regular negative level 0 (-1.5, hurt 5.0)
    const hurtRegular = interpretAffinityJudgement(
      {
        [AFFINITY_LEVEL_KEY]: { probabilities: { "0": 0.9, "1": 0.1 } },
        [OUT_OF_LINE_KEY]: { noul: 0.1 },
        [MANIPULATION_KEY]: { noul: 0.1 },
      },
      thresholds,
      null,
    );
    expect(hurtRegular.step).toBe(-1.5);
    expect(hurtRegular.hurt).toBe(5.0);

    // Period: level 0 becomes -3.0, level 1 becomes -1.0; inconsiderate adds -0.5 and +2.0 hurt
    const periodInconsiderate = interpretAffinityJudgement(
      {
        [AFFINITY_LEVEL_KEY]: { probabilities: { "0": 0.1, "1": 0.8, "2": 0.1 } },
        [OUT_OF_LINE_KEY]: { noul: 0.1 },
        [MANIPULATION_KEY]: { noul: 0.1 },
        [CONSIDERATE_KEY]: { probabilities: { "0": 0.8, "1": 0.1, "2": 0.1 } },
      },
      thresholds,
      "period",
    );
    expect(periodInconsiderate.step).toBe(-1.0);
    expect(periodInconsiderate.considerate).toBe(INCONSIDERATE);
    expect(periodInconsiderate.considerateStep).toBe(-0.5);
    expect(periodInconsiderate.hurt).toBe(4.0); // LEVEL_HURTS[1] (2.0) + INCONSIDERATE_HURT (2.0)
    expect(periodInconsiderate.feelings).toHaveLength(2);

    // Premenstrual considerate tie -> UNRELATED (0.0)
    const preTiedConsiderate = interpretAffinityJudgement(
      {
        [AFFINITY_LEVEL_KEY]: { probabilities: { "4": 0.9 } },
        [OUT_OF_LINE_KEY]: { noul: 0.0 },
        [MANIPULATION_KEY]: { noul: 0.0 },
        [CONSIDERATE_KEY]: { probabilities: { "0": 0.1, "1": 0.45, "2": 0.45 } },
      },
      thresholds,
      "premenstrual",
    );
    expect(preTiedConsiderate.step).toBe(0.2);
    expect(preTiedConsiderate.considerate).toBe(UNRELATED);
    expect(preTiedConsiderate.considerateStep).toBe(0.0);

    // Manipulation blocks ALL positive gains (regular + considerate), keeps negative penalties
    const manipPositive = interpretAffinityJudgement(
      {
        [AFFINITY_LEVEL_KEY]: { probabilities: { "4": 0.95 } },
        [OUT_OF_LINE_KEY]: { noul: 0.01 },
        [MANIPULATION_KEY]: { noul: 0.85 },
        [CONSIDERATE_KEY]: { probabilities: { "2": 0.9 } },
      },
      thresholds,
      "period",
    );
    expect(manipPositive.manipulation).toBe(true);
    expect(manipPositive.step).toBe(0.0);
    expect(manipPositive.considerateStep).toBe(0.0);
    expect(manipPositive.feelings).toEqual([]);

    const manipNegative = interpretAffinityJudgement(
      {
        [AFFINITY_LEVEL_KEY]: { probabilities: { "0": 0.9 } },
        [OUT_OF_LINE_KEY]: { noul: 0.01 },
        [MANIPULATION_KEY]: { noul: 0.9 },
        [CONSIDERATE_KEY]: { probabilities: { "0": 0.9 } },
      },
      thresholds,
      "period",
    );
    expect(manipNegative.step).toBe(-3.0);
    expect(manipNegative.considerateStep).toBe(-0.5);

    // Out of line -> fixed -10.0, hurt 10.0, considerateStep 0.0
    const outOfLine = interpretAffinityJudgement(
      {
        [AFFINITY_LEVEL_KEY]: { probabilities: { "4": 0.9 } },
        [OUT_OF_LINE_KEY]: { noul: 0.93 },
        [MANIPULATION_KEY]: { noul: 0.0 },
        [CONSIDERATE_KEY]: { probabilities: { "2": 0.9 } },
      },
      thresholds,
      "period",
    );
    expect(outOfLine.outOfLine).toBe(true);
    expect(outOfLine.step).toBe(-10.0);
    expect(outOfLine.considerateStep).toBe(0.0);
    expect(outOfLine.hurt).toBe(10.0);
    expect(buildAffinityPromptLines("close", outOfLine, { parting: "parts" })).toEqual(
      expect.arrayContaining([
        expect.stringContaining("很受伤、很生气"),
        expect.stringContaining("暂时不想再和制作人说话"),
      ]),
    );
  });

  it("enforces separate 0.6/day regular & 0.6/day considerate caps with Beijing-day reset and uncapped drops", async () => {
    const conv = await store.createConversation("mano");
    const day1 = new Date("2026-12-10T10:00:00.000Z"); // 2026-12-10 18:00 CST

    const happyAndConsiderate = computeAffinityJudgement({
      level: 4, // +0.2
      outOfLine: false,
      manipulation: false,
      herDays: "period",
      considerate: CONSIDERATE, // +0.3
    });

    // Turn 1: +0.2 regular, +0.3 considerate -> 50.5
    const r1 = await applyJudgedAffinityTurn(store, {
      characterId: "mano",
      conversationId: conv.id,
      judgement: happyAndConsiderate,
      herDays: "period",
      now: day1,
    });
    expect(r1.change?.up).toBe(true);
    expect(readAffinityInTx(store.getDatabase(), "mano", day1).score).toBeCloseTo(50.5, 6);

    // Turn 2: +0.2 regular (total 0.4), +0.3 considerate (total 0.6 capped) -> 51.0
    await applyJudgedAffinityTurn(store, {
      characterId: "mano",
      conversationId: conv.id,
      judgement: happyAndConsiderate,
      herDays: "period",
      now: day1,
    });
    expect(readAffinityInTx(store.getDatabase(), "mano", day1).score).toBeCloseTo(51.0, 6);

    // Turn 3: +0.2 regular (total 0.6 capped), +0.0 considerate (already capped) -> 51.2
    await applyJudgedAffinityTurn(store, {
      characterId: "mano",
      conversationId: conv.id,
      judgement: happyAndConsiderate,
      herDays: "period",
      now: day1,
    });
    expect(readAffinityInTx(store.getDatabase(), "mano", day1).score).toBeCloseTo(51.2, 6);

    // Turn 4: both caps exhausted -> change is null, score stays 51.2
    const r4 = await applyJudgedAffinityTurn(store, {
      characterId: "mano",
      conversationId: conv.id,
      judgement: happyAndConsiderate,
      herDays: "period",
      now: day1,
    });
    expect(r4.change).toBeNull();
    expect(readAffinityInTx(store.getDatabase(), "mano", day1).score).toBeCloseTo(51.2, 6);

    // Next Beijing day (2026-12-11 00:05 CST = 2026-12-10 16:05 UTC): both caps reset
    const day2 = new Date("2026-12-10T16:05:00.000Z");
    const r5 = await applyJudgedAffinityTurn(store, {
      characterId: "mano",
      conversationId: conv.id,
      judgement: happyAndConsiderate,
      herDays: "period",
      now: day2,
    });
    expect(r5.change?.up).toBe(true);
    expect(readAffinityInTx(store.getDatabase(), "mano", day2).score).toBeCloseTo(51.7, 6);

    // Negative drops are never capped
    const harsh = computeAffinityJudgement({
      level: 0,
      outOfLine: false,
      manipulation: false,
      herDays: "period",
      considerate: INCONSIDERATE,
    }); // -3.0 + -0.5 = -3.5
    await applyJudgedAffinityTurn(store, {
      characterId: "mano",
      conversationId: conv.id,
      judgement: harsh,
      herDays: "period",
      now: day2,
    });
    expect(readAffinityInTx(store.getDatabase(), "mano", day2).score).toBeCloseTo(48.2, 6);
  });

  it("tracks 8-turn hurt windows for regular and her-days warnings, fed_up, out_of_line, and cooldown", async () => {
    const now = new Date("2026-12-12T08:00:00.000Z");

    // 1. Regular days: warns crossing 6.0, ends at 12.0
    const convReg = await store.createConversation("hiori");
    const hurt2 = computeAffinityJudgement({ level: 1, outOfLine: false, manipulation: false }); // hurt 2.0
    const hurt5 = computeAffinityJudgement({ level: 0, outOfLine: false, manipulation: false }); // hurt 5.0
    const neutral = computeAffinityJudgement({ level: 2, outOfLine: false, manipulation: false }); // hurt 0.0

    let res = await applyJudgedAffinityTurn(store, {
      characterId: "hiori",
      conversationId: convReg.id,
      judgement: hurt5,
      now,
    }); // sum = 5 < 6
    expect(res.warns).toBe(false);
    expect(res.ends).toBe(false);

    // Preview before applying matches actual turn result
    const previewWarn = previewJudgedAffinityTurn(store, {
      characterId: "hiori",
      conversationId: convReg.id,
      judgement: hurt2,
      now,
    });
    expect(previewWarn).toEqual({ warns: true, ends: false, endsFor: null, cooledDown: false });

    res = await applyJudgedAffinityTurn(store, {
      characterId: "hiori",
      conversationId: convReg.id,
      judgement: hurt2,
      now,
    }); // sum = 7 >= 6 (crossed from 5) -> warns once
    expect(res.warns).toBe(true);
    expect(res.ends).toBe(false);

    res = await applyJudgedAffinityTurn(store, {
      characterId: "hiori",
      conversationId: convReg.id,
      judgement: hurt2,
      now,
    }); // sum = 9 -> already >= 6 before, no repeat warn
    expect(res.warns).toBe(false);
    expect(res.ends).toBe(false);

    res = await applyJudgedAffinityTurn(store, {
      characterId: "hiori",
      conversationId: convReg.id,
      judgement: hurt5,
      now,
    }); // sum = 14 >= 12 -> fed_up ends
    expect(res.warns).toBe(false);
    expect(res.ends).toBe(true);
    expect(res.endsFor).toBe("fed_up");

    // 2. Period days: warns at 4.0, ends at 8.0
    const convPeriod = await store.createConversation("meguru");
    const periodHurt2 = computeAffinityJudgement({
      level: 1,
      outOfLine: false,
      manipulation: false,
      herDays: "period",
      considerate: UNRELATED,
    }); // hurt 2.0
    const p1 = await applyJudgedAffinityTurn(store, {
      characterId: "meguru",
      conversationId: convPeriod.id,
      judgement: periodHurt2,
      herDays: "period",
      now,
    }); // sum = 2
    expect(p1.warns).toBe(false);
    const p2 = await applyJudgedAffinityTurn(store, {
      characterId: "meguru",
      conversationId: convPeriod.id,
      judgement: periodHurt2,
      herDays: "period",
      now,
    }); // sum = 4 -> warns!
    expect(p2.warns).toBe(true);
    expect(p2.ends).toBe(false);
    const p3 = await applyJudgedAffinityTurn(store, {
      characterId: "meguru",
      conversationId: convPeriod.id,
      judgement: periodHurt2,
      herDays: "period",
      now,
    }); // sum = 6
    expect(p3.warns).toBe(false);
    expect(p3.ends).toBe(false);
    const p4 = await applyJudgedAffinityTurn(store, {
      characterId: "meguru",
      conversationId: convPeriod.id,
      judgement: periodHurt2,
      herDays: "period",
      now,
    }); // sum = 8 -> ends!
    expect(p4.ends).toBe(true);
    expect(p4.endsFor).toBe("fed_up");

    // 3. Out of line twice within 8 turns ends; after 7 neutral turns old out-of-line slides out
    const convOol = await store.createConversation("kogane");
    const ool = computeAffinityJudgement({ level: 0, outOfLine: true, manipulation: false });
    const o1 = await applyJudgedAffinityTurn(store, {
      characterId: "kogane",
      conversationId: convOol.id,
      judgement: ool,
      now,
    }); // hurt 10 (crosses 6 -> warns, not ended)
    expect(o1.warns).toBe(true);
    expect(o1.ends).toBe(false);

    for (let i = 0; i < 7; i += 1) {
      await applyJudgedAffinityTurn(store, {
        characterId: "kogane",
        conversationId: convOol.id,
        judgement: neutral,
        now,
      });
    }
    // 8th turn after first OOL: old OOL slid out of the 8-turn window -> still does not end
    const o2 = await applyJudgedAffinityTurn(store, {
      characterId: "kogane",
      conversationId: convOol.id,
      judgement: ool,
      now,
    });
    expect(o2.ends).toBe(false);

    // Immediate next OOL -> 2nd within 8 turns -> ends for out_of_line
    const o3 = await applyJudgedAffinityTurn(store, {
      characterId: "kogane",
      conversationId: convOol.id,
      judgement: ool,
      now,
    });
    expect(o3.ends).toBe(true);
    expect(o3.endsFor).toBe("out_of_line");

    // 4. Dropping score to <= 0 triggers cooldown
    const convCool = await store.createConversation("mamimi");
    // Drop from 50 to 5 across 45 points (5 OOLs total -> 5th hits 0)
    store.getDatabase().run(
      `INSERT INTO character_affinity (character_id, score, cooldown_until, gained_today, gained_on, updated_at)
       VALUES ('mamimi', 8.0, NULL, 0, NULL, ?)`,
      [now.toISOString()],
    );
    const cooled = await applyJudgedAffinityTurn(store, {
      characterId: "mamimi",
      conversationId: convCool.id,
      judgement: ool,
      now,
    });
    expect(cooled.cooledDown).toBe(true);
    expect(cooled.ends).toBe(true);
    expect(cooled.endsFor).toBe("cooldown");
    expect(cooled.change).toEqual({
      up: false,
      tier_changed: false,
      tier: "cold",
      cooldown: true,
      thawed: false,
    });
    expect(cooled.status.cooldown_until).toBe("2026-12-13T08:00:00.000Z");
  });

  it("isolates in-memory CallHurtWindow completely from SQLite affinity_hurts (P1-04a)", async () => {
    const now = new Date("2026-12-12T08:00:00.000Z");
    const conv = await store.createConversation("sakuya");
    const ool = computeAffinityJudgement({ level: 0, outOfLine: true, manipulation: false });
    const neutral = computeAffinityJudgement({ level: 2, outOfLine: false, manipulation: false });

    const callWindow = createCallHurtWindow();

    // 1st out-of-line in call warns only, writes 0 rows to SQLite affinity_hurts.
    const c1 = await applyJudgedAffinityTurn(store, {
      characterId: "sakuya",
      conversationId: conv.id,
      judgement: ool,
      now,
      callHurtWindow: callWindow,
    });
    expect(c1.warns).toBe(true);
    expect(c1.ends).toBe(false);
    expect(callWindow).toEqual({ outOfLine: 1, hurts: [10] });

    // 2nd out-of-line in same call ends for out_of_line, still 0 rows in SQLite affinity_hurts.
    const c2Preview = previewJudgedAffinityTurn(store, {
      characterId: "sakuya",
      conversationId: conv.id,
      judgement: ool,
      now,
      callHurtWindow: callWindow,
    });
    expect(c2Preview).toEqual({
      warns: false,
      ends: true,
      endsFor: "out_of_line",
      cooledDown: false,
    });
    const c2 = await applyJudgedAffinityTurn(store, {
      characterId: "sakuya",
      conversationId: conv.id,
      judgement: ool,
      now,
      callHurtWindow: callWindow,
    });
    expect(c2.ends).toBe(true);
    expect(c2.endsFor).toBe("out_of_line");

    const dbCount = store
      .getDatabase()
      .get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM affinity_hurts WHERE conversation_id = ?`, [
        conv.id,
      ]);
    expect(dbCount?.cnt).toBe(0);

    // Typed neutral turn immediately after call hang-up reads empty SQLite window -> never ends.
    const typedNeutral = await applyJudgedAffinityTurn(store, {
      characterId: "sakuya",
      conversationId: conv.id,
      judgement: neutral,
      now,
    });
    expect(typedNeutral.warns).toBe(false);
    expect(typedNeutral.ends).toBe(false);

    // First typed out-of-line turn only warns (1/2 in SQLite), never inherits call's out-of-line count.
    const typedOol1 = await applyJudgedAffinityTurn(store, {
      characterId: "sakuya",
      conversationId: conv.id,
      judgement: ool,
      now,
    });
    expect(typedOol1.warns).toBe(true);
    expect(typedOol1.ends).toBe(false);

    // Fresh call window does not inherit the typed out-of-line stored in SQLite either.
    const freshCallWindow = createCallHurtWindow();
    const freshCallPreview = previewJudgedAffinityTurn(store, {
      characterId: "sakuya",
      conversationId: conv.id,
      judgement: ool,
      now,
      callHurtWindow: freshCallWindow,
    });
    expect(freshCallPreview.ends).toBe(false);
    expect(freshCallPreview.warns).toBe(true);
  });
});

describe("Embedding & Rerank protocols, batching, thresholds, and fallback keys", () => {
  it("encodes/decodes float32 vectors (including unaligned slices) and computes cosine similarity", () => {
    const raw = [0.25, -1.5, 3.75, 0.0];
    const encoded = encodeFloat32Vector(raw);
    expect(encoded.byteLength).toBe(16);

    // Unaligned Uint8Array view (byteOffset = 1)
    const padded = new Uint8Array(encoded.byteLength + 2);
    padded.set(encoded, 1);
    const unaligned = padded.subarray(1, 1 + encoded.byteLength);
    const decoded = decodeFloat32Vector(unaligned);
    expect(Array.from(decoded)).toEqual([0.25, -1.5, 3.75, 0]);

    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1.0, 5);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0.0, 5);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1.0, 5);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
  });

  it("embeds SiliconFlow queries/documents with Qwen3 prefix, batching of 16, and transient retry", async () => {
    const seenInputs: string[][] = [];
    let attempt = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.siliconflow.cn/v1/embeddings");
      const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
      expect(body.model).toBe("Qwen/Qwen3-Embedding-0.6B");
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ error: "transient" }, 503);
      }
      seenInputs.push(body.input);
      // Return reversed index order to ensure sorting by `index`.
      const data = body.input
        .map((_, idx) => ({ index: idx, embedding: [idx + 1, 0.5] }))
        .reverse();
      return jsonResponse({ data });
    });

    const sfConfig: LocalEmbeddingConfig = {
      provider: "siliconflow",
      apiKey: "sf-key",
      model: "Qwen/Qwen3-Embedding-0.6B",
    };
    expect(embeddingModelKey(sfConfig)).toBe("Qwen/Qwen3-Embedding-0.6B");

    // Query retries once on 503 and applies instruction prefix
    const qVecs = await embedTexts(sfConfig, ["猫的名字"], "query", {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(qVecs).toEqual([[1, 0.5]]);
    expect(seenInputs[0]).toEqual([`${SILICONFLOW_QUERY_PREFIX}猫的名字`]);

    // 18 documents split into 2 batches (16 + 2), no query prefix
    const docs = Array.from({ length: 18 }, (_, i) => `文档${i}`);
    const docVecs = await embedTexts(sfConfig, docs, "document", {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(docVecs).toHaveLength(18);
    expect(seenInputs[1]).toHaveLength(16);
    expect(seenInputs[2]).toHaveLength(2);
    expect(seenInputs[1][0]).toBe("文档0");
  });

  it("embeds Gemini batchEmbedContents with dimensions key, prefixes, and batching of 100", async () => {
    const seenBatchSizes: number[] = [];
    const seenTexts: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents",
      );
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-goog-api-key"]).toBe("gem-key");
      const body = JSON.parse(String(init?.body)) as {
        requests: Array<{
          model: string;
          content: { parts: Array<{ text: string }> };
          output_dimensionality: number;
        }>;
      };
      seenBatchSizes.push(body.requests.length);
      for (const req of body.requests) {
        expect(req.model).toBe("models/gemini-embedding-2");
        expect(req.output_dimensionality).toBe(1536);
        seenTexts.push(req.content.parts[0].text);
      }
      return jsonResponse({
        embeddings: body.requests.map((_, i) => ({ values: [i * 0.1, 1.0] })),
      });
    });

    const gemConfig: LocalEmbeddingConfig = {
      provider: "gemini",
      apiKey: "gem-key",
      model: "gemini-embedding-2",
    };
    expect(embeddingModelKey(gemConfig)).toBe("gemini-embedding-2@1536");

    const q = await embedTexts(gemConfig, ["猫"], "query", {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(q).toEqual([[0, 1]]);
    expect(seenTexts[0]).toBe(`${GEMINI_QUERY_PREFIX}猫`);

    const items = Array.from({ length: 105 }, (_, i) => ({
      title: i === 0 ? "宠物" : null,
      text: `记忆${i}`,
    }));
    const d = await embedTexts(gemConfig, items, "document", {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(d).toHaveLength(105);
    expect(seenBatchSizes).toEqual([1, 100, 5]);
    expect(seenTexts[1]).toBe("title: 宠物 | text: 记忆0");
    expect(seenTexts[2]).toBe("title: none | text: 记忆1");

    const probe = await testEmbeddingConnection(gemConfig, {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(probe).toMatchObject({ ok: true, modelKey: "gemini-embedding-2@1536", dimensions: 2 });
  });

  it("supports openai-compat embedding and validates malformed counts", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://embed.example.com/v1/embeddings");
      const body = JSON.parse(String(init?.body));
      expect(body.dimensions).toBe(512);
      return jsonResponse({ data: [{ index: 0, embedding: [0.3, 0.4] }] });
    });

    const cfg: LocalEmbeddingConfig = {
      provider: "openai-compat",
      apiKey: "oa-key",
      baseUrl: "https://embed.example.com/v1",
      model: "text-embedding-3-small",
      dimensions: 512,
    };
    expect(embeddingModelKey(cfg)).toBe("text-embedding-3-small@512");
    expect(
      await embedTexts(cfg, ["hello"], "document", {
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toEqual([[0.3, 0.4]]);

    const mismatchFetch = vi.fn(async () => jsonResponse({ data: [] }));
    await expect(
      embedTexts(cfg, ["hello"], "document", {
        fetchImpl: mismatchFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(EmbeddingError);
  });

  it("reranks with calibrated thresholds, reuseEmbeddingKey fallback, transient retry, and index bounds check", async () => {
    expect(getRerankThresholds("Qwen/Qwen3-Reranker-0.6B")).toEqual({
      references: 0.3,
      memories: 0.01,
    });
    expect(getRerankThresholds("Qwen/Qwen3-Reranker-4B")).toEqual({
      references: 0.7,
      memories: 0.005,
    });
    expect(getRerankThresholds("bge-reranker-v2-m3")).toEqual({
      references: 0.7,
      memories: 0.005,
    });

    const reuseConfig: LocalRerankConfig = {
      provider: "siliconflow",
      reuseEmbeddingKey: true,
      model: "Qwen/Qwen3-Reranker-0.6B",
    };
    expect(resolveRerankApiKey(reuseConfig, "sf-embed-key")).toBe("sf-embed-key");
    expect(resolveRerankApiKey({ provider: "siliconflow", model: "Qwen/Qwen3-Reranker-0.6B" }, "sf-embed-key")).toBeNull();

    let calls = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.siliconflow.cn/v1/rerank");
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer sf-embed-key");
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: "busy" }, 502);
      }
      return jsonResponse({
        results: [
          { index: 1, relevance_score: 0.92 },
          { index: 0, relevance_score: 0.05 },
        ],
      });
    });

    const tracker = new ServiceStatusTracker();
    const ranked = await rerankDocuments(reuseConfig, "测试问题", ["文档A", "文档B"], 2, {
      embeddingFallbackKey: "sf-embed-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
      statusTracker: tracker,
    });
    expect(calls).toBe(2);
    expect(ranked).toEqual([
      { index: 1, relevanceScore: 0.92 },
      { index: 0, relevanceScore: 0.05 },
    ]);

    const probe = await testRerankConnection(reuseConfig, "sf-embed-key", {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(probe.ok).toBe(true);
    expect(probe.thresholds).toEqual({ references: 0.3, memories: 0.01 });

    // Out-of-bounds index from upstream throws RerankError
    const badIdxFetch = vi.fn(async () =>
      jsonResponse({ results: [{ index: 9, relevance_score: 0.9 }] }),
    );
    await expect(
      rerankDocuments(
        {
          provider: "openai-compat",
          apiKey: "rk-key",
          baseUrl: "https://rerank.example.com/v1",
          model: "custom-rerank",
        },
        "q",
        ["only-one"],
        1,
        { fetchImpl: badIdxFetch as unknown as typeof fetch, retryOnce: false },
      ),
    ).rejects.toThrow(RerankError);
  });
});
