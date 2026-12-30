import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ServedBody } from "@/lib/barMixer";
import type { VisitEvent } from "@/lib/barVisit";
import {
  BAR_DRUNK_AT,
  BAR_FAILED_MESSAGE,
  BAR_RIGHT_WITH_NO_BEST_STEP,
  BAR_SERVED_AFFINITY_STEPS,
  BarStreamParser,
  BrokenDrinkError,
  NotFailedError,
  NotWaitingError,
  VisitGoneError,
  formatOrderMemo,
  getBarStatus,
  hasBestForOrder,
  isCharacterDrunk,
  judgeBarServing,
  leaveBarVisit,
  matchServedDrink,
  namesRightly,
  retryBarTurn,
  serveBarDrink,
  startBarVisit,
  type BarOrder,
} from "@mobile/engine/bar/bar";
import {
  getBundledCharacter,
  getBundledDrink,
  listBundledCharacters,
  listBundledDrinks,
} from "@mobile/engine/catalog";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import { ensureGiftWalletInTx } from "@mobile/engine/gameplay/achievements";
import { MAX_DRAWS, readAffinityInTx } from "@mobile/engine/gameplay/affinity";
import {
  MODELS_DEV_TTL_MS,
  clearModelsDevMemoryCache,
  describeDynamicEffortHint,
  listDynamicLlmProviders,
  listDynamicProviderModels,
  parseModelsDevPayload,
  readModelsDevCache,
  refreshModelsDevCache,
} from "@mobile/engine/llm/modelsDev";
import type { LlmEndpointConfig } from "@mobile/engine/llm/types";

const TEST_LLM_CONFIG: LlmEndpointConfig = {
  providerId: "deepseek",
  protocol: "openai",
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "sk-test-bar-key-123456",
  model: "deepseek-chat",
};

function makeOpenAiSseResponse(chunks: string[]): Response {
  const payload =
    chunks
      .map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      .join("") + "data: [DONE]\n\n";
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeSequenceFetch(
  handlers: Array<() => Promise<Response> | Response>,
): { fetchImpl: typeof fetch; calls: number } {
  let index = 0;
  const state = { calls: 0 };
  const fetchImpl: typeof fetch = async () => {
    state.calls += 1;
    const handler = handlers[Math.min(index, handlers.length - 1)];
    index += 1;
    return handler();
  };
  return {
    fetchImpl,
    get calls() {
      return state.calls;
    },
  };
}

async function collectEvents(gen: AsyncGenerator<VisitEvent>): Promise<VisitEvent[]> {
  const events: VisitEvent[] = [];
  for await (const ev of gen) {
    events.push(ev);
  }
  return events;
}

/** Deterministic RNG that returns values from `seq`, falling back to `0`. */
function fixedRng(seq: number[]): (bound: number) => number {
  let idx = 0;
  return (bound: number) => {
    if (bound <= 1) return 0;
    const raw = idx < seq.length ? seq[idx] : 0;
    idx += 1;
    return ((raw % bound) + bound) % bound;
  };
}

const SAMPLE_MODELS_DEV_RAW = {
  openai: {
    name: "OpenAI",
    npm: "@ai-sdk/openai",
    models: {
      "gpt-5.2": {
        name: "GPT-5.2",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["none", "low", "medium", "high", "xhigh"] },
        ],
      },
      "gpt-4.1": {
        name: "GPT-4.1",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        reasoning: false,
        provider: { shape: "completions" },
      },
      "text-embedding-3-large": {
        name: "Embedding Large",
        tool_call: false,
        modalities: { input: ["text"], output: ["embedding"] },
      },
      "gpt-legacy": {
        name: "Legacy GPT",
        status: "deprecated",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
      },
    },
  },
  anthropic: {
    name: "Anthropic",
    npm: "@ai-sdk/anthropic",
    models: {
      "claude-opus-4-6": {
        name: "Claude Opus 4.6",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["low", "medium", "high", "max"] },
          { type: "toggle" },
        ],
      },
    },
  },
  google: {
    name: "Google",
    npm: "@ai-sdk/google",
    models: {
      "gemini-2.5-flash": {
        name: "Gemini 2.5 Flash",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["none", "low", "medium", "high"] },
        ],
      },
    },
  },
  deepseek: {
    name: "DeepSeek",
    npm: "@ai-sdk/openai-compatible",
    api: "https://api.deepseek.com/v1",
    models: {
      "deepseek-chat": {
        name: "DeepSeek V3",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        reasoning: false,
      },
      "deepseek-reasoner": {
        name: "DeepSeek R1",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        reasoning: true,
        reasoning_options: [{ type: "toggle" }],
      },
    },
  },
  zhipuai: {
    name: "Zhipu AI",
    npm: "@ai-sdk/openai-compatible",
    api: "https://open.bigmodel.cn/api/paas/v4",
    models: {
      "glm-4.5": {
        name: "GLM-4.5",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        reasoning: true,
        reasoning_options: [{ type: "toggle" }],
      },
    },
  },
  openrouter: {
    name: "OpenRouter",
    npm: "@ai-sdk/openai-compatible",
    api: "https://openrouter.ai/api/v1",
    models: {
      "anthropic/claude-opus-4-6": {
        name: "Anthropic: Claude Opus 4.6",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
        reasoning: false, // Ignored because models.dev openrouter thinking is skipped
      },
    },
  },
  bedrock: {
    name: "Amazon Bedrock",
    npm: "@ai-sdk/amazon-bedrock",
    api: "https://bedrock-runtime.us-east-1.amazonaws.com",
    models: {
      "anthropic.claude": {
        name: "Bedrock Claude",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
      },
    },
  },
  "azure-template": {
    name: "Azure Template",
    npm: "@ai-sdk/openai-compatible",
    api: "https://${AZURE_RESOURCE_NAME}.openai.azure.com/v1",
    models: {
      "gpt-x": {
        name: "GPT-X",
        tool_call: true,
        modalities: { input: ["text"], output: ["text"] },
      },
    },
  },
  "local-ollama": {
    name: "Localhost Ollama",
    npm: "@ai-sdk/openai-compatible",
    api: "http://localhost:11434/v1",
    models: {
      llama: { name: "Llama", tool_call: true },
    },
  },
};

// ===========================================================================
// Part A: VA-283 Bar Engine
// ===========================================================================

describe("VA-283 Bar engine — status, catalog matching, judging & sobriety", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("1. getBarStatus returns enabled state with 28 formatted drinks and daily reward flag", async () => {
    const now = new Date("2026-06-15T12:00:00.000Z"); // Beijing 2026-06-15 20:00
    const before = getBarStatus(store, now);
    expect(before.enabled).toBe(true);
    if (!before.enabled) throw new Error("expected bar enabled");

    expect(before.drinks).toHaveLength(28);
    expect(before.reward_today).toBe(true);

    const sugarRush = before.drinks.find((d) => d.id === "sugar-rush");
    expect(sugarRush).toBeDefined();
    expect(sugarRush?.method).toBe("mix");
    expect("name_ja" in (sugarRush as Record<string, unknown>)).toBe(false);
    expect("description" in (sugarRush as Record<string, unknown>)).toBe(false);

    const absinthe = before.drinks.find((d) => d.id === "absinthe");
    expect(absinthe).toBeDefined();
    expect(absinthe?.method).toBe("bottle");
    if (absinthe?.method === "bottle") {
      expect(absinthe.description.length).toBeGreaterThan(0);
      expect(absinthe.karmotrine).toBe(6);
    }

    // After recording a completed visit today in bar_history, reward_today flips to false
    await store.enqueueWrite(() => {
      store.getDatabase().run(
        `INSERT INTO bar_history (character_id, date_key, created_at) VALUES (?, ?, ?)`,
        ["mano", "2026-06-15", now.toISOString()],
      );
    });
    const afterSameDay = getBarStatus(store, now);
    expect(afterSameDay.enabled && afterSameDay.reward_today).toBe(false);

    // Next Beijing day becomes rewardable again
    const nextDay = new Date("2026-06-15T16:05:00.000Z"); // Beijing 2026-06-16 00:05
    const afterNextDay = getBarStatus(store, nextDay);
    expect(afterNextDay.enabled && afterNextDay.reward_today).toBe(true);
  });

  it("2. matchServedDrink matches regular, doubled big, optional karmotrine, bottled, and rejects broken drinks", () => {
    const drinks = listBundledDrinks();
    const sugarRush = getBundledDrink("sugar-rush")!;
    expect(sugarRush.method).toBe("mix");

    // Regular Sugar Rush without alcohol (karmotrine optional = 0)
    const srZero = matchServedDrink(
      {
        method: "mix",
        adelhyde: 2,
        bronson_extract: 0,
        powdered_delta: 1,
        flanergide: 0,
        karmotrine: 0,
        ice: false,
        aged: false,
      },
      drinks,
    );
    expect(srZero).toMatchObject({
      drink: { id: "sugar-rush" },
      big: false,
      karmotrine: 0,
      alcoholic: false,
    });

    // Doubled Sugar Rush with 3 karmotrine
    const srBig = matchServedDrink(
      {
        method: "mix",
        adelhyde: 4,
        bronson_extract: 0,
        powdered_delta: 2,
        flanergide: 0,
        karmotrine: 3,
        ice: false,
        aged: false,
      },
      drinks,
    );
    expect(srBig).toMatchObject({
      drink: { id: "sugar-rush" },
      big: true,
      karmotrine: 3,
      alcoholic: true,
    });

    // Already-big drink (marsblast) matches 1x but cannot be doubled
    const marsblast = getBundledDrink("marsblast")!;
    if (marsblast.method === "bottle") throw new Error("expected mixed");
    const mars1x = matchServedDrink(
      {
        method: marsblast.method,
        adelhyde: marsblast.adelhyde,
        bronson_extract: marsblast.bronson_extract,
        powdered_delta: marsblast.powdered_delta,
        flanergide: marsblast.flanergide,
        karmotrine: typeof marsblast.karmotrine === "number" ? marsblast.karmotrine : 0,
        ice: marsblast.ice,
        aged: marsblast.aged,
      },
      drinks,
    );
    expect(mars1x).toMatchObject({ drink: { id: "marsblast" }, big: false });

    const mars2x = matchServedDrink(
      {
        method: marsblast.method,
        adelhyde: marsblast.adelhyde * 2,
        bronson_extract: marsblast.bronson_extract * 2,
        powdered_delta: marsblast.powdered_delta * 2,
        flanergide: marsblast.flanergide * 2,
        karmotrine: typeof marsblast.karmotrine === "number" ? marsblast.karmotrine * 2 : 0,
        ice: marsblast.ice,
        aged: marsblast.aged,
      },
      drinks,
    );
    expect(mars2x).toBeNull();

    // Bottled drink
    const absinthe = matchServedDrink({ method: "bottle", bottle: "absinthe" }, drinks);
    expect(absinthe).toMatchObject({
      drink: { id: "absinthe" },
      big: false,
      karmotrine: 6,
      alcoholic: true,
    });

    // Broken cases: wrong ice, >20 parts, unknown bottle, mixed recipe passed as bottle
    expect(
      matchServedDrink(
        {
          method: "mix",
          adelhyde: 2,
          bronson_extract: 0,
          powdered_delta: 1,
          flanergide: 0,
          karmotrine: 0,
          ice: true,
          aged: false,
        },
        drinks,
      ),
    ).toBeNull();
    expect(
      matchServedDrink(
        {
          method: "mix",
          adelhyde: 15,
          bronson_extract: 0,
          powdered_delta: 1,
          flanergide: 0,
          karmotrine: 5,
          ice: false,
          aged: false,
        },
        drinks,
      ),
    ).toBeNull();
    expect(matchServedDrink({ method: "bottle", bottle: "sugar-rush" }, drinks)).toBeNull();
    expect(matchServedDrink({ method: "bottle", bottle: "nonexistent" }, drinks)).toBeNull();
  });

  it("3. judgeBarServing, hasBestForOrder & isCharacterDrunk honor flavors, favorites, disliked, alcohol & tolerance", () => {
    const drinks = listBundledDrinks();
    const characterWithDislike = listBundledCharacters().find(
      (c) => c.bar_disliked_flavor !== null && c.bar_favorites && c.bar_favorites.length > 0,
    )!;
    const favDrink = getBundledDrink(characterWithDislike.bar_favorites![0])!;
    const dislikedDrink = drinks.find((d) => d.flavor === characterWithDislike.bar_disliked_flavor)!;
    const sugarRush = getBundledDrink("sugar-rush")!;

    // 1) Order by name: exact drink -> right (never best, hasBestForOrder is false)
    const nameOrder: BarOrder = { target: favDrink, phrasing: "name", said: [], usual: [] };
    expect(hasBestForOrder(nameOrder, characterWithDislike, drinks)).toBe(false);
    expect(
      judgeBarServing(
        nameOrder,
        { drink: favDrink, big: false, karmotrine: 0, alcoholic: false },
        characterWithDislike,
      ),
    ).toMatchObject({ tier: "right", wrong: null });

    // 2) Order by name_big: big -> best, small -> right (hasBestForOrder is true)
    const nameBigOrder: BarOrder = { target: sugarRush, phrasing: "name_big", said: [], usual: [] };
    const mano = getBundledCharacter("mano")!;
    expect(hasBestForOrder(nameBigOrder, mano, drinks)).toBe(true);
    expect(
      judgeBarServing(
        nameBigOrder,
        { drink: sugarRush, big: true, karmotrine: 0, alcoholic: false },
        mano,
      ),
    ).toMatchObject({ tier: "best", wrong: null });
    expect(
      judgeBarServing(
        nameBigOrder,
        { drink: sugarRush, big: false, karmotrine: 0, alcoholic: false },
        mano,
      ),
    ).toMatchObject({ tier: "right", wrong: null });

    // 3) Order by flavor: favorite drink of that flavor -> best, disliked drink -> wrong("disliked")
    const flavorOrder: BarOrder = {
      target: favDrink,
      phrasing: "flavor",
      said: ["flavor"],
      usual: [],
    };
    expect(hasBestForOrder(flavorOrder, characterWithDislike, drinks)).toBe(true);
    expect(
      judgeBarServing(
        flavorOrder,
        { drink: favDrink, big: false, karmotrine: 0, alcoholic: false },
        characterWithDislike,
      ),
    ).toMatchObject({ tier: "best", wrong: null });
    expect(
      judgeBarServing(
        flavorOrder,
        { drink: dislikedDrink, big: false, karmotrine: 0, alcoholic: false },
        characterWithDislike,
      ),
    ).toMatchObject({ tier: "wrong", wrong: "disliked" });

    // 4) Requested no_alcohol but served alcoholic -> wrong("alcohol")
    const noAlcOrder: BarOrder = {
      target: sugarRush,
      phrasing: "name",
      said: ["no_alcohol"],
      usual: [],
    };
    expect(
      judgeBarServing(
        noAlcOrder,
        { drink: sugarRush, big: false, karmotrine: 2, alcoholic: true },
        mano,
      ),
    ).toMatchObject({ tier: "wrong", wrong: "alcohol" });

    // 5) Drunk thresholds: weak = 8
    expect(mano.bar_tolerance).toBe("weak");
    expect(BAR_DRUNK_AT.weak).toBe(8);
    expect(
      isCharacterDrunk(mano, [{ served: { drink: sugarRush, big: false, karmotrine: 7, alcoholic: true } }]),
    ).toBe(false);
    expect(
      isCharacterDrunk(mano, [
        { served: { drink: sugarRush, big: false, karmotrine: 4, alcoholic: true } },
        { served: { drink: sugarRush, big: false, karmotrine: 4, alcoholic: true } },
      ]),
    ).toBe(true);
  });

  it("4. BarStreamParser, namesRightly & formatOrderMemo match upstream parsing and naming rules", () => {
    const parser = new BarStreamParser();
    const part1 = parser.feed('<her emotion="happy"><ja>こんばんは！</ja><zh>晚上好！');
    expect(part1).toHaveLength(0);

    const part2 = parser.feed(
      '</zh></her>\n<producer>いらっしゃいませ</producer>\n<producer>欢迎光临，今天辛苦了。</producer>\n' +
        '<her emotion="unknown_mood" order="true"><ja>シュガーラッシュをお願い。</ja><zh>请给我一杯 Sugar Rush。</zh></her>',
    );
    const tail = parser.finish();
    const all = [...part2, ...tail];

    // Japanese-only producer line is filtered out; unknown emotion falls back to "calm"
    expect(all).toHaveLength(3);
    expect(all[0]).toMatchObject({ speaker: "her", emotion: "happy", ja: "こんばんは！", zh: "晚上好！", order: false });
    expect(all[1]).toMatchObject({ speaker: "producer", zh: "欢迎光临，今天辛苦了。" });
    expect(all[2]).toMatchObject({
      speaker: "her",
      emotion: "calm",
      order: true,
      ja: "シュガーラッシュをお願い。",
      zh: "请给我一杯 Sugar Rush。",
    });

    const drinks = listBundledDrinks();
    const sugarRush = getBundledDrink("sugar-rush")!;

    const namingOrder: BarOrder = { target: sugarRush, phrasing: "name", said: [], usual: [] };
    expect(namesRightly(namingOrder, [all[2]], drinks)).toBe(true);
    expect(formatOrderMemo(namingOrder, all[2].zh)).toBe("她要 Sugar Rush。");

    const flavorOrder: BarOrder = {
      target: sugarRush,
      phrasing: "flavor",
      said: ["flavor", "no_alcohol"],
      usual: [],
    };
    // Naming a drink when phrasing is "flavor" is rejected by namesRightly
    expect(namesRightly(flavorOrder, [all[2]], drinks)).toBe(false);
    expect(
      namesRightly(
        flavorOrder,
        [{ speaker: "her", emotion: "calm", ja: "甘くてノンアルコールのがいいな。", zh: "想喝甜的、不要酒精的。", order: true }],
        drinks,
      ),
    ).toBe(true);
    expect(formatOrderMemo(flavorOrder, "")).toBe("她要甜的，不要酒精。");
  });
});

describe("VA-283 Bar engine — full SSE lifecycle, retry, leave & settlement", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("5. completes full startBarVisit -> serveBarDrink -> done reward flow and suppresses second daily reward", async () => {
    const now = new Date("2026-07-10T12:00:00.000Z"); // Beijing 2026-07-10 20:00
    const drinks = listBundledDrinks();
    const mano = getBundledCharacter("mano")!;
    const sugarRush = getBundledDrink("sugar-rush")!;

    // Single-character pool so guest is deterministic; rng=0 draws:
    // reason idx 0, topic idx 0, cups=1 (roll 0 < 20), bucket=favorite (roll 0), drink=sugar-rush (idx 0),
    // phrasing=name (roll 0), no_alcohol roll=50 (>=40 so false)
    const openingRng = fixedRng([0, 0, 0, 0, 0, 0, 50]);

    const mockFetch = makeSequenceFetch([
      () =>
        makeOpenAiSseResponse([
          '<her emotion="happy"><ja>プロデューサーさん、こんばんは！</ja><zh>制作人，晚上好！</zh></her>\n',
          "<producer>晚上好，今天辛苦了。</producer>\n",
          '<her emotion="calm" order="true"><ja>シュガーラッシュをお願いします。</ja><zh>请给我一杯 Sugar Rush。</zh></her>',
        ]),
      () =>
        makeOpenAiSseResponse([
          '<her emotion="happy"><ja>わぁ、おいしいです！</ja><zh>哇，好好喝！</zh></her>\n',
          "<producer>合你口味就好。</producer>\n",
          '<her emotion="shy"><ja>また来ますね、おやすみなさい。</ja><zh>我下次还会再来的，晚安。</zh></her>',
        ]),
    ]);

    const startEvents = await collectEvents(
      startBarVisit({
        store,
        now,
        llmConfig: TEST_LLM_CONFIG,
        fetchImpl: mockFetch.fetchImpl,
        randomInt: openingRng,
        characters: [mano],
        drinks,
      }),
    );

    expect(startEvents[0]).toMatchObject({ type: "visit", character_id: "mano" });
    const visitId = (startEvents[0] as Extract<VisitEvent, { type: "visit" }>).visit_id;
    expect(startEvents.some((e) => e.type === "line" && e.speaker === "her" && e.order === true)).toBe(true);
    expect(startEvents[startEvents.length - 2]).toEqual({ type: "memo", text: "她要 Sugar Rush。" });
    expect(startEvents[startEvents.length - 1]).toEqual({ type: "waiting" });

    // Record baseline affinity & wallet draws before serving
    const affinityBefore = readAffinityInTx(store.getDatabase(), "mano", now).score;
    const walletBefore = await store.runWriteTransaction((db) => ensureGiftWalletInTx(db, now));

    // Serve Sugar Rush (mix, 2 adelhyde, 1 powdered_delta, 0 karmotrine)
    const servedBody: ServedBody = {
      method: "mix",
      adelhyde: sugarRush.method === "bottle" ? 0 : sugarRush.adelhyde,
      bronson_extract: 0,
      powdered_delta: sugarRush.method === "bottle" ? 0 : sugarRush.powdered_delta,
      flanergide: 0,
      karmotrine: 0,
      ice: false,
      aged: false,
    };

    // Note: serveBarDrink omits llmConfig to verify in-memory visit key reuse!
    const serveEvents = await collectEvents(
      serveBarDrink({
        store,
        visitId,
        served: servedBody,
        now,
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0]),
        characters: [mano],
        drinks,
      }),
    );

    expect(serveEvents[0]).toMatchObject({ type: "line", speaker: "producer" });
    const doneEvent = serveEvents[serveEvents.length - 1];
    expect(doneEvent).toEqual({
      type: "done",
      rewarded: { draws: 1, affinity_up: true },
    });

    // Verify SQLite side effects: affinity +0.5 (name order has no best -> BAR_RIGHT_WITH_NO_BEST_STEP),
    // wallet draws +1 with rewarded_at set, bar_history logged, getBarStatus.reward_today === false
    const affinityAfter = readAffinityInTx(store.getDatabase(), "mano", now).score;
    expect(affinityAfter).toBeCloseTo(affinityBefore + BAR_RIGHT_WITH_NO_BEST_STEP, 6);

    const walletAfter = store.getDatabase().get<{ draws: number; rewarded_at: string | null }>(
      `SELECT draws, rewarded_at FROM gift_wallet WHERE id = 1`,
    );
    expect(walletAfter?.draws).toBe(walletBefore.draws + 1);
    expect(walletAfter?.rewarded_at).toBe(now.toISOString());

    const historyRows = store.getDatabase().all<{ character_id: string; date_key: string }>(
      `SELECT character_id, date_key FROM bar_history`,
    );
    expect(historyRows).toEqual([{ character_id: "mano", date_key: "2026-07-10" }]);
    expect(getBarStatus(store, now)).toMatchObject({ enabled: true, reward_today: false });

    // Second visit on the same day avoids recently visited character when other characters exist
    // and grants `rewarded: null`.
    const hiori = getBundledCharacter("hiori")!;
    const secondFetch = makeSequenceFetch([
      () =>
        makeOpenAiSseResponse([
          '<her emotion="calm"><ja>こんばんは、プロデューサー。</ja><zh>晚上好，制作人。</zh></her>\n',
          '<her emotion="calm" order="true"><ja>シュガーラッシュをください。</ja><zh>请给我一杯 Sugar Rush。</zh></her>',
        ]),
      () =>
        makeOpenAiSseResponse([
          '<her emotion="happy"><ja>ありがとう、また来ます。</ja><zh>谢谢，我下次再来。</zh></her>',
        ]),
    ]);

    const secondStart = await collectEvents(
      startBarVisit({
        store,
        now,
        llmConfig: TEST_LLM_CONFIG,
        fetchImpl: secondFetch.fetchImpl,
        randomInt: fixedRng([0, 0, 0, 0, 0, 0, 50]),
        characters: [mano, hiori],
        drinks,
      }),
    );
    // Avoided `mano` (who is in bar_history) -> picked `hiori`
    expect(secondStart[0]).toMatchObject({ type: "visit", character_id: "hiori" });
    const secondVisitId = (secondStart[0] as Extract<VisitEvent, { type: "visit" }>).visit_id;

    const secondServe = await collectEvents(
      serveBarDrink({
        store,
        visitId: secondVisitId,
        served: { method: "bottle", bottle: "absinthe" },
        now,
        fetchImpl: secondFetch.fetchImpl,
        randomInt: fixedRng([0]),
        characters: [mano, hiori],
        drinks,
      }),
    );
    expect(secondServe[secondServe.length - 1]).toEqual({ type: "done", rewarded: null });
    // Wallet draws did not increase a second time today
    const walletSecond = store.getDatabase().get<{ draws: number }>(
      `SELECT draws FROM gift_wallet WHERE id = 1`,
    );
    expect(walletSecond?.draws).toBe(walletAfter?.draws);
  });

  it("6. rejects broken drinks with BrokenDrinkError(422) without losing visit state, and enforces NotWaiting / NotFailed", async () => {
    const now = new Date("2026-07-11T12:00:00.000Z");
    const mano = getBundledCharacter("mano")!;
    const mockFetch = makeSequenceFetch([
      () =>
        makeOpenAiSseResponse([
          '<her emotion="calm" order="true"><ja>シュガーラッシュをお願い。</ja><zh>来一杯 Sugar Rush。</zh></her>',
        ]),
      () =>
        makeOpenAiSseResponse([
          '<her emotion="happy"><ja>ごちそうさまでした。</ja><zh>多谢款待。</zh></her>',
        ]),
    ]);

    const startEvents = await collectEvents(
      startBarVisit({
        store,
        now,
        llmConfig: TEST_LLM_CONFIG,
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0, 0, 0, 0, 0, 0, 50]),
        characters: [mano],
      }),
    );
    const visitId = (startEvents[0] as Extract<VisitEvent, { type: "visit" }>).visit_id;

    // Retrying while waiting is refused with 409 NotFailedError
    expect(() =>
      retryBarTurn({ store, visitId, now, llmConfig: TEST_LLM_CONFIG }),
    ).toThrow(NotFailedError);

    // Serving a broken mixture throws BrokenDrinkError(422, "broken_drink") synchronously
    let caught: unknown;
    try {
      serveBarDrink({
        store,
        visitId,
        now,
        served: {
          method: "mix",
          adelhyde: 9,
          bronson_extract: 9,
          powdered_delta: 0,
          flanergide: 0,
          karmotrine: 0,
          ice: false,
          aged: false,
        },
        characters: [mano],
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BrokenDrinkError);
    expect((caught as BrokenDrinkError).status).toBe(422);
    expect((caught as BrokenDrinkError).code).toBe("broken_drink");

    // Visit is still intact and waiting — serving a valid bottle succeeds
    const doneEvents = await collectEvents(
      serveBarDrink({
        store,
        visitId,
        now,
        served: { method: "bottle", bottle: "absinthe" },
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0]),
        characters: [mano],
      }),
    );
    expect(doneEvents[doneEvents.length - 1]).toMatchObject({ type: "done" });
  });

  it("7. retryBarTurn recovers after an LLM failure without losing visit or drawn order", async () => {
    const now = new Date("2026-07-12T12:00:00.000Z");
    const mano = getBundledCharacter("mano")!;

    const failingFetch = makeSequenceFetch([
      () => new Response("upstream error", { status: 500 }),
      () => new Response("upstream error", { status: 500 }),
    ]);

    const failedEvents = await collectEvents(
      startBarVisit({
        store,
        now,
        llmConfig: TEST_LLM_CONFIG,
        fetchImpl: failingFetch.fetchImpl,
        randomInt: fixedRng([0, 0, 0, 0, 0, 0, 50]),
        characters: [mano],
      }),
    );

    expect(failedEvents[0]).toMatchObject({ type: "visit", character_id: "mano" });
    const visitId = (failedEvents[0] as Extract<VisitEvent, { type: "visit" }>).visit_id;
    expect(failedEvents.some((e) => e.type === "retrying")).toBe(true);
    expect(failedEvents[failedEvents.length - 1]).toMatchObject({ type: "failed" });
    expect(failingFetch.calls).toBe(2);

    // Serving while failed throws NotWaitingError(409)
    expect(() =>
      serveBarDrink({
        store,
        visitId,
        now,
        served: { method: "bottle", bottle: "absinthe" },
        characters: [mano],
      }),
    ).toThrow(NotWaitingError);

    // Now retry with a healthy mock LLM
    const recoverFetch = makeSequenceFetch([
      () =>
        makeOpenAiSseResponse([
          '<her emotion="happy"><ja>こんばんは！</ja><zh>晚上好！</zh></her>\n',
          '<her emotion="calm" order="true"><ja>シュガーラッシュをお願い。</ja><zh>来一杯 Sugar Rush。</zh></her>',
        ]),
    ]);

    const retriedEvents = await collectEvents(
      retryBarTurn({
        store,
        visitId,
        now,
        fetchImpl: recoverFetch.fetchImpl,
        randomInt: fixedRng([0]),
        characters: [mano],
      }),
    );

    expect(retriedEvents[0]).toMatchObject({ type: "line", speaker: "her", zh: "晚上好！" });
    expect(retriedEvents[retriedEvents.length - 2]).toEqual({ type: "memo", text: "她要 Sugar Rush。" });
    expect(retriedEvents[retriedEvents.length - 1]).toEqual({ type: "waiting" });
  });

  it("8. handles drunk early farewell, fixed-order fallback, fixed-farewell fallback & MAX_DRAWS cap", async () => {
    const now = new Date("2026-07-13T12:00:00.000Z");
    const mano = getBundledCharacter("mano")!;

    // Pre-fill wallet to MAX_DRAWS (7) so bar reward does not exceed cap
    await store.runWriteTransaction((db) => {
      ensureGiftWalletInTx(db, now);
      db.run(`UPDATE gift_wallet SET draws = ? WHERE id = 1`, [MAX_DRAWS]);
    });

    // cups roll = 90 -> 3 cups planned, but we will serve 8 parts of karmotrine (mano weak=8 -> drunk after cup 1!)
    // Also opening LLM violates naming rule on both initial call & rewrite -> falls back to fixed order line!
    // Farewell LLM fails both attempts -> falls back to fixed farewell lines and still finishes cleanly!
    const mockFetch = makeSequenceFetch([
      // Opening attempt 1: omits drink name even though phrasing is "name"
      () =>
        makeOpenAiSseResponse([
          '<her emotion="calm" order="true"><ja>何か甘いものをください。</ja><zh>随便来点甜的吧。</zh></her>',
        ]),
      // Rewrite attempt: still omits drink name -> triggers fixed_order fallback!
      () =>
        makeOpenAiSseResponse([
          '<her emotion="calm" order="true"><ja>やっぱり甘いのがいいな。</ja><zh>果然还是想要甜的。</zh></her>',
        ]),
      // Farewell attempt 1 fails
      () => new Response("down", { status: 503 }),
      // Farewell attempt 2 fails -> triggers fixed_farewell fallback!
      () => new Response("down", { status: 503 }),
    ]);

    const startEvents = await collectEvents(
      startBarVisit({
        store,
        now,
        llmConfig: TEST_LLM_CONFIG,
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0, 0, 90, 0, 0, 0, 50]),
        characters: [mano],
      }),
    );
    const visitId = (startEvents[0] as Extract<VisitEvent, { type: "visit" }>).visit_id;
    const orderLine = startEvents.find(
      (e) => e.type === "line" && e.speaker === "her" && e.order === true,
    );
    expect(orderLine).toBeDefined();
    if (orderLine && orderLine.type === "line" && orderLine.speaker === "her") {
      expect(orderLine.zh).toContain("Sugar Rush");
    }

    // Serve Sugar Rush with 8 karmotrine -> matches Sugar Rush (optional karmotrine) AND leaves mano drunk!
    const farewellEvents = await collectEvents(
      serveBarDrink({
        store,
        visitId,
        now,
        served: {
          method: "mix",
          adelhyde: 2,
          bronson_extract: 0,
          powdered_delta: 1,
          flanergide: 0,
          karmotrine: 8,
          ice: false,
          aged: false,
        },
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0]),
        characters: [mano],
      }),
    );

    // Did not ask for cup 2; fell back to fixed reaction + drunk farewell and completed
    expect(farewellEvents.some((e) => e.type === "waiting")).toBe(false);
    expect(farewellEvents.some((e) => e.type === "retrying")).toBe(true);
    expect(farewellEvents.filter((e) => e.type === "line" && e.speaker === "her")).toHaveLength(2);
    expect(farewellEvents[farewellEvents.length - 1]).toEqual({
      type: "done",
      rewarded: { draws: 0, affinity_up: true },
    });

    const walletRow = store.getDatabase().get<{ draws: number }>(
      `SELECT draws FROM gift_wallet WHERE id = 1`,
    );
    expect(walletRow?.draws).toBe(MAX_DRAWS);
    expect(BAR_FAILED_MESSAGE.length).toBeGreaterThan(0);
    expect(BAR_SERVED_AFFINITY_STEPS.wrong).toBe(0.1);
  });

  it("9. leaveBarVisit cleans up active session and subsequent operations throw VisitGoneError(410)", async () => {
    const now = new Date("2026-07-14T12:00:00.000Z");
    const mano = getBundledCharacter("mano")!;
    const mockFetch = makeSequenceFetch([
      () =>
        makeOpenAiSseResponse([
          '<her emotion="calm" order="true"><ja>シュガーラッシュをお願い。</ja><zh>请给我一杯 Sugar Rush。</zh></her>',
        ]),
    ]);

    const startEvents = await collectEvents(
      startBarVisit({
        store,
        now,
        llmConfig: TEST_LLM_CONFIG,
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0, 0, 0, 0, 0, 0, 50]),
        characters: [mano],
      }),
    );
    const visitId = (startEvents[0] as Extract<VisitEvent, { type: "visit" }>).visit_id;

    await leaveBarVisit(store, visitId, now);

    // Row removed from bar_visits
    const row = store.getDatabase().get<{ id: string }>(`SELECT id FROM bar_visits WHERE id = ?`, [
      visitId,
    ]);
    expect(row).toBeNull();

    // Leaving again or serving throws VisitGoneError (410)
    await expect(leaveBarVisit(store, visitId, now)).rejects.toThrow(VisitGoneError);
    expect(() =>
      serveBarDrink({
        store,
        visitId,
        now,
        served: { method: "bottle", bottle: "absinthe" },
      }),
    ).toThrow(VisitGoneError);
  });

  it("9b. supports multi-cup visits (cup 1 -> next order waiting -> cup 2 -> averaged affinity done) and 30m idle expiry", async () => {
    const t0 = new Date("2026-07-15T12:00:00.000Z");
    const mano = getBundledCharacter("mano")!;
    const sugarRush = getBundledDrink("sugar-rush")!;
    const drinks = listBundledDrinks();

    // cups roll=30 -> 2 cups; order 1: favorite bucket -> sugar-rush, phrasing="name" (right w/o best -> +0.5)
    // order 2: favorite bucket -> mulan-tea (since sugar-rush already ordered), phrasing="name" -> we serve wrong drink (absinthe, wrong -> +0.1)
    // Expected averaged affinity step = (0.5 + 0.1) / 2 = 0.3
    const mockFetch = makeSequenceFetch([
      () =>
        makeOpenAiSseResponse([
          '<her emotion="happy"><ja>こんばんは！</ja><zh>晚上好！</zh></her>\n',
          '<her emotion="calm" order="true"><ja>シュガーラッシュをお願い。</ja><zh>请给我一杯 Sugar Rush。</zh></her>',
        ]),
      () =>
        makeOpenAiSseResponse([
          '<her emotion="happy"><ja>おいしいです！</ja><zh>真好喝！</zh></her>\n',
          '<her emotion="calm" order="true"><ja>ムーランティーをお願いします。</ja><zh>请给我一杯 Mulan Tea。</zh></her>',
        ]),
      () =>
        makeOpenAiSseResponse([
          '<her emotion="surprised"><ja>あれ、思っていたのと違うかも……</ja><zh>咦，好像和想的不太一样……</zh></her>\n',
          '<her emotion="calm"><ja>そろそろ帰りますね。</ja><zh>那我差不多该回去了。</zh></her>',
        ]),
    ]);

    const affinityBefore = readAffinityInTx(store.getDatabase(), "mano", t0).score;

    const startEvents = await collectEvents(
      startBarVisit({
        store,
        now: t0,
        llmConfig: TEST_LLM_CONFIG,
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0, 0, 30, 0, 0, 0, 50]),
        characters: [mano],
        drinks,
      }),
    );
    const visitId = (startEvents[0] as Extract<VisitEvent, { type: "visit" }>).visit_id;
    expect(startEvents[startEvents.length - 1]).toEqual({ type: "waiting" });

    // Serve cup 1 correctly (Sugar Rush, 0 karmotrine) -> transitions to cup 2 waiting
    const cup1Events = await collectEvents(
      serveBarDrink({
        store,
        visitId,
        now: t0,
        served: {
          method: "mix",
          adelhyde: sugarRush.method === "bottle" ? 0 : sugarRush.adelhyde,
          bronson_extract: 0,
          powdered_delta: sugarRush.method === "bottle" ? 0 : sugarRush.powdered_delta,
          flanergide: 0,
          karmotrine: 0,
          ice: false,
          aged: false,
        },
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0, 0, 0, 0, 50]),
        characters: [mano],
        drinks,
      }),
    );
    expect(cup1Events[0]).toMatchObject({ type: "line", speaker: "producer" });
    expect(cup1Events[cup1Events.length - 2]).toEqual({ type: "memo", text: "她要 Mulan Tea。" });
    expect(cup1Events[cup1Events.length - 1]).toEqual({ type: "waiting" });

    // Serve cup 2 wrongly (absinthe, 6 karmotrine < 8 so not drunk) -> finishes visit with averaged affinity
    const cup2Events = await collectEvents(
      serveBarDrink({
        store,
        visitId,
        now: t0,
        served: { method: "bottle", bottle: "absinthe" },
        fetchImpl: mockFetch.fetchImpl,
        randomInt: fixedRng([0]),
        characters: [mano],
        drinks,
      }),
    );
    expect(cup2Events[cup2Events.length - 1]).toEqual({
      type: "done",
      rewarded: { draws: 1, affinity_up: true },
    });

    const affinityAfter = readAffinityInTx(store.getDatabase(), "mano", t0).score;
    const expectedAvg = (BAR_RIGHT_WITH_NO_BEST_STEP + BAR_SERVED_AFFINITY_STEPS.wrong) / 2;
    expect(affinityAfter).toBeCloseTo(affinityBefore + expectedAvg, 6);

    // Idle expiry (>30 min untouched): throws VisitGoneError(410)
    const idleStart = await collectEvents(
      startBarVisit({
        store,
        now: t0,
        llmConfig: TEST_LLM_CONFIG,
        fetchImpl: makeSequenceFetch([
          () =>
            makeOpenAiSseResponse([
              '<her emotion="calm" order="true"><ja>シュガーラッシュをお願い。</ja><zh>请给我一杯 Sugar Rush。</zh></her>',
            ]),
        ]).fetchImpl,
        randomInt: fixedRng([0, 0, 0, 0, 0, 0, 50]),
        characters: [mano],
        drinks,
      }),
    );
    const idleVisitId = (idleStart[0] as Extract<VisitEvent, { type: "visit" }>).visit_id;
    const after31Min = new Date(t0.getTime() + 31 * 60 * 1000);
    expect(() =>
      serveBarDrink({
        store,
        visitId: idleVisitId,
        now: after31Min,
        served: { method: "bottle", bottle: "absinthe" },
        characters: [mano],
      }),
    ).toThrow(VisitGoneError);
  });
});

// ===========================================================================
// Part B: models.dev Dynamic Model Catalog
// ===========================================================================

describe("models.dev dynamic catalog — parsing, SQLite 24h cache, offline fallback & EffortHint", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    clearModelsDevMemoryCache(store);
    await store.close();
  });

  it("10. parseModelsDevPayload filters unsupported SDKs, deprecated/non-tool/non-text models & invalid URLs", () => {
    const snapshot = parseModelsDevPayload(SAMPLE_MODELS_DEV_RAW);
    const providerIds = snapshot.providers.map((p) => p.id);

    expect(providerIds).toContain("openai");
    expect(providerIds).toContain("anthropic");
    expect(providerIds).toContain("google");
    expect(providerIds).toContain("deepseek");
    expect(providerIds).toContain("zhipuai");
    expect(providerIds).toContain("openrouter");

    // Excluded: Bedrock native SDK, Azure placeholder URL, localhost HTTP
    expect(providerIds).not.toContain("bedrock");
    expect(providerIds).not.toContain("azure-template");
    expect(providerIds).not.toContain("local-ollama");

    // OpenAI: gpt-5.2 uses responses, gpt-4.1 overrides shape -> chat-completions; embedding & legacy filtered out
    const openaiOffers = snapshot.offers.openai;
    expect(openaiOffers.map((o) => o.model)).toEqual(["gpt-4.1", "gpt-5.2"]);
    expect(openaiOffers.find((o) => o.model === "gpt-5.2")?.protocol).toBe("responses");
    expect(openaiOffers.find((o) => o.model === "gpt-4.1")?.protocol).toBe("chat-completions");

    // Google uses BASE_URLS OpenAI-compatible endpoint
    const googleProvider = snapshot.providers.find((p) => p.id === "google");
    expect(googleProvider?.protocol).toBe("chat-completions");
    expect(googleProvider?.base_url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai",
    );

    // OpenRouter copy of thinking is skipped per ADR-0027 / price_catalog.py
    expect(snapshot.thinking.openrouter).toBeUndefined();
    expect(snapshot.thinking.anthropic?.["claude-opus-4-6"]).toEqual({
      thinks: true,
      efforts: ["low", "medium", "high", "max"],
      switch: true,
    });
  });

  it("11. cold start & offline fallback immediately return 7 built-in presets without throwing", () => {
    const failingFetch = vi.fn(async () => {
      throw new Error("network unreachable");
    }) as unknown as typeof fetch;

    const providers = listDynamicLlmProviders(store, {
      fetchImpl: failingFetch,
      autoRefresh: true,
    });

    // Returns the 7 non-custom built-in presets immediately
    expect(providers).toHaveLength(7);
    expect(providers.map((p) => p.id)).toEqual(
      expect.arrayContaining([
        "deepseek",
        "openai",
        "anthropic",
        "gemini",
        "openrouter",
        "siliconflow",
        "dashscope",
      ]),
    );
    // Upstream protocol normalized (`openai` -> `chat-completions`)
    expect(providers.find((p) => p.id === "deepseek")?.protocol).toBe("chat-completions");
    expect(providers.find((p) => p.id === "anthropic")?.protocol).toBe("anthropic");

    // Models also fall back offline
    const siliconModels = listDynamicProviderModels(store, "siliconflow", { autoRefresh: false });
    expect(siliconModels.length).toBeGreaterThan(0);
    expect(siliconModels[0].base_url).toBe("https://api.siliconflow.cn/v1");
  });

  it("12. refreshes into SQLite models_dev_cache, merges domestic + global providers, and honors 24h TTL", async () => {
    const t0 = new Date("2026-08-01T00:00:00.000Z");
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(SAMPLE_MODELS_DEV_RAW), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ) as unknown as typeof fetch;

    const first = await refreshModelsDevCache(store, { fetchImpl: fetchMock, now: t0 });
    expect(first.ok).toBe(true);
    expect(first.updated).toBe(true);
    expect(first.providerCount).toBe(6);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Clear in-memory layer to verify cold SQLite read
    clearModelsDevMemoryCache(store);
    const persisted = readModelsDevCache(store);
    expect(persisted?.fetchedAt).toBe(t0.toISOString());

    // Merged providers include models.dev global entries (e.g. zhipuai) AND missing domestic presets
    // (siliconflow, dashscope), without duplicating deepseek/openai/anthropic/google/openrouter
    const merged = listDynamicLlmProviders(store, { now: t0, autoRefresh: false });
    const ids = merged.map((p) => p.id);
    expect(ids).toContain("zhipuai");
    expect(ids).toContain("siliconflow");
    expect(ids).toContain("dashscope");
    expect(ids).toContain("deepseek");
    expect(ids.filter((id) => id === "deepseek")).toHaveLength(1);
    // `gemini` shares Google's base URL, so it is not duplicated beside `google`
    expect(ids).toContain("google");
    expect(ids).not.toContain("gemini");

    // Asking for models by preset alias `gemini` resolves via shared base_url to Google's offers
    const geminiOffers = listDynamicProviderModels(store, "gemini", { now: t0, autoRefresh: false });
    expect(geminiOffers.map((o) => o.model)).toContain("gemini-2.5-flash");

    // Within 24h TTL: refreshModelsDevCache skips network call
    const t12h = new Date(t0.getTime() + 12 * 60 * 60 * 1000);
    const skipped = await refreshModelsDevCache(store, { fetchImpl: fetchMock, now: t12h });
    expect(skipped.ok).toBe(true);
    expect(skipped.updated).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past 24h TTL: refreshModelsDevCache fetches again
    const t25h = new Date(t0.getTime() + MODELS_DEV_TTL_MS + 60_000);
    const refreshed = await refreshModelsDevCache(store, { fetchImpl: fetchMock, now: t25h });
    expect(refreshed.ok).toBe(true);
    expect(refreshed.updated).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("13. silently handles timeout & HTTP errors while preserving previously cached SQLite data", async () => {
    const t0 = new Date("2026-08-02T00:00:00.000Z");
    const okFetch = vi.fn(
      async () => new Response(JSON.stringify(SAMPLE_MODELS_DEV_RAW), { status: 200 }),
    ) as unknown as typeof fetch;
    await refreshModelsDevCache(store, { fetchImpl: okFetch, now: t0 });

    // Timeout fetch (never resolves until aborted by timeoutMs)
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });

    const timedOut = await refreshModelsDevCache(store, {
      fetchImpl: hangingFetch,
      timeoutMs: 25,
      force: true,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.updated).toBe(false);

    // HTTP 500 error also fails silently
    const serverErrFetch: typeof fetch = async () => new Response("err", { status: 500 });
    const errored = await refreshModelsDevCache(store, {
      fetchImpl: serverErrFetch,
      force: true,
    });
    expect(errored.ok).toBe(false);
    expect(errored.error).toBe("HTTP 500");

    // Original cache remains intact
    clearModelsDevMemoryCache(store);
    const stillThere = listDynamicProviderModels(store, "zhipuai", { autoRefresh: false });
    expect(stillThere.map((m) => m.model)).toEqual(["glm-4.5"]);
  });

  it("14. describeDynamicEffortHint prefers exact/loosened models.dev metadata and falls back to heuristics", async () => {
    // Offline: heuristic fallback works for known model families
    expect(
      describeDynamicEffortHint(
        store,
        "chat-completions",
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "qwen3-235b-a22b",
        { autoRefresh: false },
      ),
    ).toEqual({
      provider: "dashscope",
      model: "qwen3-235b-a22b",
      thinks: true,
      efforts: [],
      turns_off: "by_switch",
    });
    expect(
      describeDynamicEffortHint(
        store,
        "chat-completions",
        "https://relay.example.com/v1",
        "unknown-custom-model-999",
        { autoRefresh: false },
      ),
    ).toBeNull();

    // Populate models.dev cache
    const okFetch: typeof fetch = async () =>
      new Response(JSON.stringify(SAMPLE_MODELS_DEV_RAW), { status: 200 });
    await refreshModelsDevCache(store, { fetchImpl: okFetch });

    // Exact OpenAI gpt-5.2: strips "none" from efforts and marks turns_off = "by_effort"
    expect(
      describeDynamicEffortHint(store, "responses", "https://api.openai.com/v1", "gpt-5.2", {
        autoRefresh: false,
      }),
    ).toEqual({
      provider: "openai",
      model: "gpt-5.2",
      thinks: true,
      efforts: ["low", "medium", "high", "xhigh"],
      turns_off: "by_effort",
    });

    // Anthropic toggle maps to `by_effort` on anthropic protocol, `by_switch` on chat-completions,
    // and loosely matches dot/dash + vendor prefix + :tag via relay/OpenRouter!
    expect(
      describeDynamicEffortHint(
        store,
        "anthropic",
        "https://api.anthropic.com/v1",
        "claude-opus-4.6",
        { autoRefresh: false },
      ),
    ).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-6",
      thinks: true,
      efforts: ["low", "medium", "high", "max"],
      turns_off: "by_effort",
    });

    expect(
      describeDynamicEffortHint(
        store,
        "chat-completions",
        "https://openrouter.ai/api/v1",
        "anthropic/claude-opus-4.6:thinking",
        { autoRefresh: false },
      ),
    ).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-6",
      thinks: true,
      efforts: ["low", "medium", "high", "max"],
      turns_off: "by_switch",
    });

    // Exact non-heuristic provider from models.dev (Zhipu GLM-4.5)
    expect(
      describeDynamicEffortHint(
        store,
        "chat-completions",
        "https://open.bigmodel.cn/api/paas/v4",
        "glm-4.5",
        { autoRefresh: false },
      ),
    ).toEqual({
      provider: "zhipuai",
      model: "glm-4.5",
      thinks: true,
      efforts: [],
      turns_off: "by_switch",
    });
  });
});
