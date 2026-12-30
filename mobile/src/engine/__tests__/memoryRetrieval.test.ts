import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Memory } from "@/lib/api";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  decodeFloat32Vector,
  encodeFloat32Vector,
} from "@mobile/engine/enhancement/embedding";
import {
  buildFtsMatchQuery,
  clearAllMemories,
  deleteMemory,
  extractMemoriesAfterTurn,
  getMemoryClearingsVersion,
  hasMemoriesFtsTable,
  listActiveMemories,
  listMemories,
  parseExtractedMemories,
  queryTokensForFts,
  reembedAllMemories,
  tokenizeForFts,
} from "@mobile/engine/enhancement/memory";
import {
  buildMemoryQuery,
  formatMemoriesForPrompt,
  retrieveMemoriesForTurn,
  rrfFuseWeighted,
} from "@mobile/engine/enhancement/retrieval";
import type {
  LocalEmbeddingConfig,
  LocalRerankConfig,
} from "@mobile/engine/enhancement/types";
import type { LlmEndpointConfig } from "@mobile/engine/llm/types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeChatCompletionResponse(content: string): Response {
  return jsonResponse({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 100, completion_tokens: 30 },
  });
}

const CHAT_LLM: LlmEndpointConfig = {
  providerId: "deepseek",
  protocol: "openai",
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "sk-chat",
  model: "deepseek-chat",
};

const MEMORY_LLM: LlmEndpointConfig = {
  providerId: "openai",
  protocol: "openai",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "sk-memory",
  model: "gpt-4.1-mini",
};

const SF_EMBEDDING: LocalEmbeddingConfig = {
  provider: "siliconflow",
  apiKey: "sf-key",
  model: "Qwen/Qwen3-Embedding-0.6B",
};

const SF_RERANK_REUSE: LocalRerankConfig = {
  provider: "siliconflow",
  reuseEmbeddingKey: true,
  model: "Qwen/Qwen3-Reranker-0.6B",
};

const SF_RERANK_4B: LocalRerankConfig = {
  provider: "siliconflow",
  apiKey: "sf-rerank-key",
  model: "Qwen/Qwen3-Reranker-4B",
};

describe("FTS5 tokenization & weighted RRF helpers", () => {
  it("tokenizes CJK 2-grams, keeps <=2-char runs, lowercases ASCII words, and strips stopwords on query", () => {
    expect(tokenizeForFts("真乃喜欢W.I.N.G.的L'Antica舞台")).toBe(
      "真乃 乃喜 喜欢 w i n g 的 l antica 舞台",
    );
    expect(tokenizeForFts("猫")).toBe("猫");
    expect(tokenizeForFts("ＡＢＣ１２３")).toBe("abc123");

    const qTokens = queryTokensForFts("制作人的是什么小白猫和小白猫");
    expect(qTokens).not.toContain("的");
    expect(qTokens).not.toContain("什么");
    expect(qTokens).toContain("小白");
    expect(qTokens.filter((t) => t === "小白")).toHaveLength(1);

    expect(buildFtsMatchQuery("的 了 呢")).toBeNull();
    expect(buildFtsMatchQuery("什么，怎么？")).toBeNull();
    expect(buildFtsMatchQuery("小白猫")).toBe('"小白" OR "白猫"');
  });

  it("computes weighted RRF with k=15, vector=1.0 and fts=0.9", () => {
    const fused = rrfFuseWeighted(
      [
        ["a", "b", "c"],
        ["c", "b", "d"],
      ],
      (x) => x,
      { k: 15, weights: [1.0, 0.9], limit: 3 },
    );
    // b: 1/17 + 0.9/17 = 1.9/17 ≈ 0.11176
    // c: 1/18 + 0.9/16 = 0.05556 + 0.05625 = 0.11181 -> c slightly ahead of b!
    expect(fused.map((f) => f.item)).toEqual(["c", "b", "a"]);
  });

  it("parses extracted memory JSON with 5-item cap, 200-char limit, deduplication, and integer supersedes", () => {
    const longText = "制作人" + "很".repeat(250);
    const parsed = parseExtractedMemories(
      `前后杂音 ${JSON.stringify({
        memories: [
          { text: "  制作人养了一只猫  ", supersedes: [1, 1, "bad", 2.5, 2] },
          { text: "制作人养了一只猫", supersedes: [3] }, // duplicate text skipped
          { text: longText, supersedes: [] },
          "纯字符串记忆",
          { text: "   ", supersedes: [] },
          { text: "记忆4", supersedes: [] },
          { text: "记忆5", supersedes: [] },
          { text: "记忆6（超出上限）", supersedes: [] },
        ],
      })} 尾音`,
    );
    expect(parsed).toHaveLength(5);
    expect(parsed![0]).toEqual({ text: "制作人养了一只猫", supersedes: [1, 2] });
    expect(parsed![1].text.length).toBe(200);
    expect(parsed![2]).toEqual({ text: "纯字符串记忆", supersedes: [] });
    expect(parseExtractedMemories("not json at all")).toBeNull();
  });
});

describe("Memory extraction, supersedes, deletion relink, clear race guard, and re-embedding", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("extracts memories using memoryLlm (or fallback chatLlm), handles supersedes, revival, and delete relinking", async () => {
    const conv = await store.createConversation("mano");
    const seenUrls: string[] = [];
    const seenPrompts: string[] = [];
    const replies = [
      JSON.stringify({
        memories: [{ text: "制作人养了一只猫", supersedes: [] }],
      }),
      JSON.stringify({
        memories: [{ text: "制作人养了一只叫小白的猫", supersedes: [1] }],
      }),
      JSON.stringify({
        memories: [{ text: "制作人养了一只叫小白的橘猫", supersedes: [1] }],
      }),
      // Duplicate active memory (skipped) + reviving an older superseded memory
      JSON.stringify({
        memories: [
          { text: "制作人养了一只叫小白的橘猫", supersedes: [] },
          { text: "制作人养了一只猫", supersedes: [1] },
        ],
      }),
    ];
    let replyIdx = 0;

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      seenUrls.push(target);
      if (target.endsWith("/chat/completions")) {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        seenPrompts.push(body.messages[1].content);
        return makeChatCompletionResponse(replies[replyIdx++]);
      }
      if (target.endsWith("/embeddings")) {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return jsonResponse({
          data: body.input.map((_, i) => ({ index: i, embedding: [1, 0, 0, 0] })),
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    // Turn 1: no memoryLlm -> reuses chatLlm (DeepSeek)
    const r1 = await extractMemoriesAfterTurn({
      store,
      characterId: "mano",
      conversationId: conv.id,
      history: [{ role: "user", text: "之前聊过宠物" }],
      userText: "我家里养了一只猫",
      replyText: "わあ、素敵ですね！",
      chatLlm: CHAT_LLM,
      embeddingConfig: SF_EMBEDDING,
      timeZone: "Asia/Shanghai",
      now: new Date("2026-12-20T04:00:00.000Z"),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(r1.added).toHaveLength(1);
    expect(seenUrls[0]).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(seenPrompts[0]).toContain("今天是 2026年12月20日（制作人所在时区）。");
    expect(seenPrompts[0]).toContain("（还没有）");

    // Turn 2: dedicated memoryLlm used -> supersedes #1 (A -> B)
    const r2 = await extractMemoriesAfterTurn({
      store,
      characterId: "mano",
      conversationId: conv.id,
      history: [],
      userText: "它叫小白",
      replyText: "小白というお名前なんですね！",
      chatLlm: CHAT_LLM,
      memoryLlm: MEMORY_LLM,
      embeddingConfig: SF_EMBEDDING,
      now: new Date("2026-12-21T04:00:00.000Z"),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(seenUrls).toContain("https://api.openai.com/v1/chat/completions");
    expect(seenPrompts[1]).toContain("1. 制作人养了一只猫");
    expect(r2.added).toHaveLength(1);

    const listedAfter2 = listMemories(store);
    expect(listedAfter2).toHaveLength(2);
    // Newest first
    expect(listedAfter2[0]).toMatchObject({
      text: "制作人养了一只叫小白的猫",
      source_character_id: "mano",
      source_character_name: "櫻木真乃",
      superseded: false,
    });
    expect(listedAfter2[1]).toMatchObject({
      text: "制作人养了一只猫",
      superseded: true,
    });

    // Turn 3: B -> C (chain: A superseded_by B, B superseded_by C)
    const r3 = await extractMemoriesAfterTurn({
      store,
      characterId: "hiori",
      conversationId: conv.id,
      history: [],
      userText: "小白是橘猫",
      replyText: "茶トラなんですね。",
      chatLlm: CHAT_LLM,
      memoryLlm: MEMORY_LLM,
      now: new Date("2026-12-22T04:00:00.000Z"),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(r3.added).toHaveLength(1);
    const [memC, memB, memA] = listMemories(store);
    expect(memC.superseded).toBe(false);
    expect(memB.superseded).toBe(true);
    expect(memA.superseded).toBe(true);

    // Delete middle memory B: A's superseded_by relinks to C (so A stays superseded!)
    expect(await deleteMemory(store, memB.id)).toBe(true);
    expect(await deleteMemory(store, 999999)).toBe(false);
    const afterDelB = listMemories(store);
    expect(afterDelB.map((m) => [m.id, m.superseded])).toEqual([
      [memC.id, false],
      [memA.id, true],
    ]);

    // Turn 4: duplicate C skipped; previously superseded A revived & supersedes C
    const r4 = await extractMemoriesAfterTurn({
      store,
      characterId: "mano",
      conversationId: conv.id,
      history: [],
      userText: "其实还是只记我养猫就好",
      replyText: "はい！",
      chatLlm: CHAT_LLM,
      now: new Date("2026-12-23T04:00:00.000Z"),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(r4.added).toEqual([]);
    expect(r4.revived.map((m) => m.id)).toEqual([memA.id]);
    expect(listActiveMemories(store).map((m) => m.id)).toEqual([memA.id]);

    // Delete active A: C (superseded_by A) is restored to active!
    expect(await deleteMemory(store, memA.id)).toBe(true);
    expect(listActiveMemories(store).map((m) => m.id)).toEqual([memC.id]);
    // Verify vector & FTS for deleted A are cleaned up
    expect(
      store
        .getDatabase()
        .get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM memory_vectors WHERE memory_id = ?`, [
          memA.id,
        ])?.cnt,
    ).toBe(0);
    if (hasMemoriesFtsTable(store.getDatabase())) {
      const ftsHits = store
        .getDatabase()
        .all<{ rowid: number }>(
          `SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?`,
          ['"橘猫"'],
        );
      expect(ftsHits.map((r) => Number(r.rowid))).toEqual([memC.id]);
    }
  });

  it("prevents stale in-flight extraction from writing back after clearAllMemories()", async () => {
    const conv = await store.createConversation("mano");

    // Seed an existing memory so clearAllMemories has data to wipe
    store.getDatabase().run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
       VALUES ('mano', ?, '旧记忆', '2026-12-20T00:00:00.000Z')`,
      [conv.id],
    );
    expect(getMemoryClearingsVersion(store)).toBe(0);

    let resolveLlm!: (res: Response) => void;
    let resolveStarted!: () => void;
    const llmStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });

    const fetchMock = vi.fn(() => {
      resolveStarted();
      return new Promise<Response>((resolve) => {
        resolveLlm = resolve;
      });
    });

    const extractPromise = extractMemoriesAfterTurn({
      store,
      characterId: "mano",
      conversationId: conv.id,
      history: [],
      userText: "我喜欢喝手冲咖啡",
      replyText: "素敵ですね！",
      chatLlm: CHAT_LLM,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await llmStarted;
    // User clears all memories while background LLM request is still in flight
    await clearAllMemories(store);
    expect(getMemoryClearingsVersion(store)).toBe(1);
    expect(listMemories(store)).toEqual([]);

    // In-flight extraction now finishes
    resolveLlm(
      makeChatCompletionResponse(
        JSON.stringify({ memories: [{ text: "制作人喜欢喝手冲咖啡", supersedes: [] }] }),
      ),
    );
    const result = await extractPromise;
    expect(result.skippedByClear).toBe(true);
    expect(result.added).toEqual([]);
    expect(listMemories(store)).toEqual([]);
  });

  it("re-embeds all active memories when embedding model changes", async () => {
    const db = store.getDatabase();
    const m1 = db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
       VALUES ('mano', NULL, '制作人喜欢猫', '2026-12-20T00:00:00.000Z')`,
    ).lastInsertRowid;
    const m2 = db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
       VALUES ('hiori', NULL, '制作人住东京', '2026-12-20T00:01:00.000Z')`,
    ).lastInsertRowid;
    // Old model vector for m1; m2 has no vector at all
    db.run(
      `INSERT INTO memory_vectors (memory_id, model, embedding) VALUES (?, ?, ?)`,
      [m1, "Qwen/Qwen3-Embedding-0.6B", encodeFloat32Vector([1, 0])],
    );

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        embeddings: [{ values: [0.1, 0.2, 0.3] }, { values: [0.4, 0.5, 0.6] }],
      }),
    );

    const progressCalls: Array<[number, number]> = [];
    const count = await reembedAllMemories(
      store,
      { provider: "gemini", apiKey: "gem-key", model: "gemini-embedding-2", dimensions: 1536 },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
        onProgress: (done, total) => progressCalls.push([done, total]),
      },
    );

    expect(count).toBe(2);
    expect(progressCalls).toEqual([[2, 2]]);
    const rows = db.all<{ memory_id: number; model: string; embedding: Uint8Array }>(
      `SELECT memory_id, model, embedding FROM memory_vectors ORDER BY memory_id ASC`,
    );
    expect(rows.map((r) => [Number(r.memory_id), r.model])).toEqual([
      [m1, "gemini-embedding-2@1536"],
      [m2, "gemini-embedding-2@1536"],
    ]);
    expect(Array.from(decodeFloat32Vector(rows[0].embedding)).map((n) => Number(n.toFixed(2)))).toEqual([
      0.1, 0.2, 0.3,
    ]);
  });
});

describe("Strict upstream memory retrieval pipeline & prompt formatting", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  function seedMemory(
    text: string,
    vector: number[],
    sourceCharacterId = "mano",
    createdAt = "2026-12-20T04:00:00.000Z",
    model = "Qwen/Qwen3-Embedding-0.6B",
  ): number {
    const db = store.getDatabase();
    const id = db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
       VALUES (?, NULL, ?, ?)`,
      [sourceCharacterId, text, createdAt],
    ).lastInsertRowid;
    db.run(
      `INSERT INTO memory_vectors (memory_id, model, embedding) VALUES (?, ?, ?)`,
      [id, model, encodeFloat32Vector(vector)],
    );
    if (hasMemoriesFtsTable(db)) {
      db.run(`INSERT INTO memories_fts (rowid, tokens) VALUES (?, ?)`, [
        id,
        tokenizeForFts(text),
      ]);
    }
    return id;
  }

  it("IRONCLAD RULE: returns [] with zero network calls when Embedding or Rerank is missing, or judgeDecision === 'nothing'", async () => {
    seedMemory("制作人养了一只叫小白的猫", [1, 0, 0]);
    const fetchMock = vi.fn(async () => {
      throw new Error("should never make any network request");
    });

    // Missing both
    expect(
      await retrieveMemoriesForTurn({
        store,
        userText: "小白今天很乖",
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toEqual([]);

    // Embedding configured, Rerank missing -> MUST return [] with zero requests!
    expect(
      await retrieveMemoriesForTurn({
        store,
        userText: "小白今天很乖",
        embeddingConfig: SF_EMBEDDING,
        rerankConfig: null,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toEqual([]);

    // Rerank configured without apiKey and reuseEmbeddingKey=false -> MUST return []
    expect(
      await retrieveMemoriesForTurn({
        store,
        userText: "小白今天很乖",
        embeddingConfig: SF_EMBEDDING,
        rerankConfig: {
          provider: "siliconflow",
          reuseEmbeddingKey: false,
          model: "Qwen/Qwen3-Reranker-0.6B",
        },
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toEqual([]);

    // Both configured, but judgeDecision === "nothing" -> MUST return [] with zero requests
    expect(
      await retrieveMemoriesForTurn({
        store,
        userText: "早上好",
        judgeDecision: "nothing",
        embeddingConfig: SF_EMBEDDING,
        rerankConfig: SF_RERANK_REUSE,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toEqual([]);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("IRONCLAD RULE: returns [] when Rerank throws (never injects unthresholded candidates)", async () => {
    seedMemory("制作人养了一只叫小白的猫", [1, 0, 0]);
    seedMemory("制作人喜欢喝黑咖啡", [0, 1, 0]);

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/embeddings")) {
        return jsonResponse({ data: [{ index: 0, embedding: [1, 0, 0] }] });
      }
      if (target.endsWith("/rerank")) {
        return jsonResponse({ error: "rerank service unavailable" }, 500);
      }
      return new Response("Not Found", { status: 404 });
    });

    const found = await retrieveMemoriesForTurn({
      store,
      userText: "小白今天很乖",
      judgeDecision: "memories",
      embeddingConfig: SF_EMBEDDING,
      rerankConfig: SF_RERANK_REUSE,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(found).toEqual([]);
    // Rerank was attempted (and retried once on 500), then strictly failed closed to []
    const rerankCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/rerank"));
    expect(rerankCalls).toHaveLength(2);
  });

  it("runs hybrid vector+FTS5 RRF retrieval, applies calibrated Rerank thresholds, caps at 3, and includes prevCharReply in query", async () => {
    seedMemory("制作人养了一只叫小白的猫", [0.99, 0.01, 0], "mano");
    seedMemory("制作人周末会带小白去公园散步", [0.95, 0.05, 0], "hiori");
    seedMemory("制作人给小白买了新猫粮", [0.9, 0.1, 0], "meguru");
    seedMemory("制作人喜欢给小白拍照片", [0.85, 0.15, 0], "kogane");
    seedMemory("制作人上周去了大阪出差", [0.01, 0.99, 0], "mano");

    let seenRerankQuery = "";
    let seenRerankDocs: string[] = [];

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/embeddings")) {
        return jsonResponse({ data: [{ index: 0, embedding: [1, 0, 0] }] });
      }
      if (target.endsWith("/rerank")) {
        const body = JSON.parse(String(init?.body)) as { query: string; documents: string[] };
        seenRerankQuery = body.query;
        seenRerankDocs = body.documents;
        // Assign scores: 4 above 0.01 threshold (capped to top 3), 1 below threshold (0.008)
        const scores: Record<string, number> = {
          制作人养了一只叫小白的猫: 0.95,
          制作人周末会带小白去公园散步: 0.62,
          制作人给小白买了新猫粮: 0.08,
          制作人喜欢给小白拍照片: 0.02,
          制作人上周去了大阪出差: 0.008, // below 0.6B threshold 0.01, above 4B threshold 0.005
        };
        return jsonResponse({
          results: body.documents.map((doc, index) => ({
            index,
            relevance_score: scores[doc] ?? 0.0001,
          })),
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const found06b = await retrieveMemoriesForTurn({
      store,
      prevCharReply: "[gently] 最近家里的小白还好吗？",
      userText: "它今天精神很好！",
      judgeDecision: "memories",
      embeddingConfig: SF_EMBEDDING,
      rerankConfig: SF_RERANK_REUSE,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(seenRerankQuery).toBe("最近家里的小白还好吗？\n它今天精神很好！");
    expect(buildMemoryQuery("[shyly] 早上好", "你好")).toBe("早上好\n你好");
    expect(seenRerankDocs.length).toBe(5);
    expect(found06b).toHaveLength(3);
    expect(found06b.map((m) => m.text)).toEqual([
      "制作人养了一只叫小白的猫",
      "制作人周末会带小白去公园散步",
      "制作人给小白买了新猫粮",
    ]);

    // Verify 0.01 threshold drops 0.008 on 0.6B, whereas 4B (threshold 0.005) keeps 0.008
    const fetchSingle = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/embeddings")) {
        return jsonResponse({ data: [{ index: 0, embedding: [0, 1, 0] }] });
      }
      if (target.endsWith("/rerank")) {
        const body = JSON.parse(String(init?.body)) as { documents: string[] };
        return jsonResponse({
          results: body.documents.map((doc, index) => ({
            index,
            relevance_score: doc === "制作人上周去了大阪出差" ? 0.008 : 0.001,
          })),
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const filteredOutOn06B = await retrieveMemoriesForTurn({
      store,
      userText: "大阪天气不错",
      embeddingConfig: SF_EMBEDDING,
      rerankConfig: SF_RERANK_REUSE,
      fetchImpl: fetchSingle as unknown as typeof fetch,
    });
    expect(filteredOutOn06B).toEqual([]);

    const keptOn4B = await retrieveMemoriesForTurn({
      store,
      userText: "大阪天气不错",
      embeddingConfig: SF_EMBEDDING,
      rerankConfig: SF_RERANK_4B,
      fetchImpl: fetchSingle as unknown as typeof fetch,
    });
    expect(keptOn4B.map((m) => m.text)).toEqual(["制作人上周去了大阪出差"]);
  });

  it("auto-reembeds missing/stale vectors before vector+FTS5 RRF retrieval", async () => {
    const db = store.getDatabase();
    // Insert a memory without any vector (only FTS5 tokens)
    const id = db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
       VALUES ('mano', NULL, '制作人下周要去札幌看雪', '2026-12-25T04:00:00.000Z')`,
    ).lastInsertRowid;
    if (hasMemoriesFtsTable(db)) {
      db.run(`INSERT INTO memories_fts (rowid, tokens) VALUES (?, ?)`, [
        id,
        tokenizeForFts("制作人下周要去札幌看雪"),
      ]);
    }

    let embedCalls = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/embeddings")) {
        embedCalls += 1;
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return jsonResponse({
          data: body.input.map((_, i) => ({ index: i, embedding: [0.8, 0.6, 0] })),
        });
      }
      if (target.endsWith("/rerank")) {
        return jsonResponse({ results: [{ index: 0, relevance_score: 0.91 }] });
      }
      return new Response("Not Found", { status: 404 });
    });

    const found = await retrieveMemoriesForTurn({
      store,
      userText: "札幌的天气怎么样",
      judgeDecision: "memories",
      embeddingConfig: SF_EMBEDDING,
      rerankConfig: SF_RERANK_REUSE,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // 1st embed call re-embeds missing doc vector; 2nd embeds query
    expect(embedCalls).toBe(2);
    expect(found).toHaveLength(1);
    expect(found[0].text).toBe("制作人下周要去札幌看雪");
    const storedVec = db.get<{ model: string }>(
      `SELECT model FROM memory_vectors WHERE memory_id = ?`,
      [id],
    );
    expect(storedVec?.model).toBe("Qwen/Qwen3-Embedding-0.6B");
  });

  it("formats same-character memories directly and cross-character memories as hearsay", () => {
    expect(formatMemoriesForPrompt([], "mano")).toBeNull();

    const memories: Memory[] = [
      {
        id: 1,
        text: "制作人养了一只叫小白的猫",
        source_character_id: "mano",
        source_character_name: "櫻木真乃",
        created_at: "2026-12-20T04:00:00.000Z",
        superseded: false,
      },
      {
        id: 2,
        text: "制作人喜欢喝黑咖啡",
        source_character_id: "hiori",
        source_character_name: "風野灯織",
        created_at: "2026-12-21T04:00:00.000Z",
        superseded: false,
      },
      {
        id: 3,
        text: "制作人计划去北海道旅行",
        source_character_id: "removed_idol",
        source_character_name: null,
        created_at: "2026-12-22T04:00:00.000Z",
        superseded: false,
      },
    ];

    const prompt = formatMemoriesForPrompt(memories, "mano", { timeZone: "Asia/Shanghai" });
    expect(prompt).not.toBeNull();
    expect(prompt).toContain("# 关于制作人的记忆");
    expect(prompt).toContain("- 制作人养了一只叫小白的猫（2026年12月20日，制作人对你说的）");
    expect(prompt).toContain(
      "- 制作人喜欢喝黑咖啡（2026年12月21日，制作人对風野灯織说的，你是听風野灯織说的：提起时要用转述的口吻，例如「听風野灯織说……」，不要说成是制作人亲口告诉你的）",
    );
    expect(prompt).toContain(
      "- 制作人计划去北海道旅行（2026年12月22日，制作人对事务所的另一位偶像说的，你是听事务所的另一位偶像说的：提起时要用转述的口吻，例如「听事务所的另一位偶像说……」，不要说成是制作人亲口告诉你的）",
    );
  });
});
