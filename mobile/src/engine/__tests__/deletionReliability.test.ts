import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  APP_SCHEMA_VERSION,
  migrateUserDatabase,
} from "@mobile/engine/db/migrations";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore, MEMORY_CLEARINGS_PREF_KEY } from "@mobile/engine/db/store";
import { encodeFloat32Vector } from "@mobile/engine/enhancement/embedding";
import {
  clearAllMemories,
  extractMemoriesAfterTurn,
  getMemoryClearingsVersion,
  hasMemoriesFtsTable,
  listMemories,
} from "@mobile/engine/enhancement/memory";
import type { LocalEmbeddingConfig } from "@mobile/engine/enhancement/types";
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
    usage: { prompt_tokens: 80, completion_tokens: 24 },
  });
}

const CHAT_LLM: LlmEndpointConfig = {
  providerId: "deepseek",
  protocol: "openai",
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "sk-chat",
  model: "deepseek-chat",
};

const SF_EMBEDDING: LocalEmbeddingConfig = {
  provider: "siliconflow",
  apiKey: "sf-key",
  model: "Qwen/Qwen3-Embedding-0.6B",
};

describe("P0-03a: deleteConversation cleans up all conversation-scoped data and unlinks memories", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("v6 purges only legacy orphans and removes precise coordinates, including after v5", async () => {
    const db = store.getDatabase();
    const active = await store.createConversation("mano");
    await store.saveProfile({ ...store.getProfile(), city: {
      name: "Sample", country: "", adm1: "", adm2: "", latitude: -12.3456789, longitude: 98.7654321,
    } });
    for (const id of ["deleted", active.id]) {
      db.run("INSERT INTO photos (id,conversation_id,character_id,tag,status,image_blob,created_at,updated_at) VALUES (?,?,'mano','test','ready',?,'t','t')",
        [id, id, new Uint8Array([1])]);
      db.run("INSERT INTO memories (source_character_id,conversation_id,text,created_at) VALUES ('mano',?,?,'t')", [id, id]);
      db.run("INSERT INTO local_call_log (character_id,conversation_id,seconds,created_at) VALUES ('mano',?,60,'t')", [id]);
    }
    db.run("INSERT INTO local_call_log (character_id,conversation_id,seconds,created_at) VALUES ('mano',NULL,30,'t')");
    db.exec("PRAGMA user_version = 5");
    migrateUserDatabase(db);
    expect(db.all("SELECT id FROM photos")).toEqual([{ id: active.id }]);
    expect(db.all("SELECT conversation_id FROM memories ORDER BY id")).toEqual([
      { conversation_id: null }, { conversation_id: active.id },
    ]);
    expect(db.all("SELECT conversation_id FROM local_call_log ORDER BY id")).toEqual([
      { conversation_id: active.id }, { conversation_id: null },
    ]);
    expect(store.getProfile().city).toMatchObject({ name: "Sample", latitude: -12.3, longitude: 98.8 });
  });

  it("removes photos (with blobs), local_call_log, reach_outs, affinity_hurts, messages, and events while preserving memories with NULL conversation_id", async () => {
    const db = store.getDatabase();
    const oldConv = await store.createConversation("mano");
    const curConv = await store.createConversation("mano");
    const otherConv = await store.createConversation("hiori");

    // Seed messages and events for both old and current conversations.
    const oldMsg = await store.appendUserMessage(oldConv.id, "旧对话消息", "2026-12-20T01:00:00Z");
    const curMsg = await store.appendUserMessage(curConv.id, "当前对话消息", "2026-12-25T01:00:00Z");
    await store.appendConversationEvent(oldConv.id, "gift", { gift_id: "tea" }, "2026-12-20T01:05:00Z");
    await store.appendConversationEvent(curConv.id, "gift", { gift_id: "cake" }, "2026-12-25T01:05:00Z");

    // Photos with binary image_blob
    db.run(
      `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, prompt, status, reason, image_blob, created_at, updated_at)
       VALUES (?, ?, ?, 'mano', 'shot: selfie', '1girl', 'ready', NULL, ?, '2026-12-20T01:01:00Z', '2026-12-20T01:01:05Z')`,
      ["photo-old", oldConv.id, oldMsg.id, new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4])],
    );
    db.run(
      `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, prompt, status, reason, image_blob, created_at, updated_at)
       VALUES (?, ?, ?, 'mano', 'shot: portrait', '1girl', 'ready', NULL, ?, '2026-12-25T01:01:00Z', '2026-12-25T01:01:05Z')`,
      ["photo-cur", curConv.id, curMsg.id, new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
    );

    // Call logs linked to conversations (plus one legacy NULL-conversation call)
    await store.recordCallSession("mano", 120, "2026-12-20T02:00:00Z", oldConv.id);
    await store.recordCallSession("mano", 60, "2026-12-25T02:00:00Z", curConv.id);
    await store.recordCallSession("mano", 30, "2026-12-19T02:00:00Z", null);

    // Unseen reach_outs
    db.run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, seen, created_at)
       VALUES (?, 'mano', 'お元気ですか？', '你好吗？', '[]', 0, '2026-12-20T03:00:00Z')`,
      [oldConv.id],
    );
    db.run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, seen, created_at)
       VALUES (?, 'mano', '今時間ありますか？', '现在有空吗？', '[]', 0, '2026-12-25T03:00:00Z')`,
      [curConv.id],
    );

    // Affinity hurts
    db.run(
      `INSERT INTO affinity_hurts (conversation_id, character_id, hurt, out_of_line, created_at)
       VALUES (?, 'mano', 5.0, 0, '2026-12-20T04:00:00Z')`,
      [oldConv.id],
    );
    db.run(
      `INSERT INTO affinity_hurts (conversation_id, character_id, hurt, out_of_line, created_at)
       VALUES (?, 'mano', 2.0, 0, '2026-12-25T04:00:00Z')`,
      [curConv.id],
    );

    // Memories sourced from oldConv, curConv, and otherConv
    const oldMemId = db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
       VALUES ('mano', ?, '制作人喜欢散步', '2026-12-20T05:00:00Z')`,
      [oldConv.id],
    ).lastInsertRowid;
    const curMemId = db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
       VALUES ('mano', ?, '制作人爱喝红茶', '2026-12-25T05:00:00Z')`,
      [curConv.id],
    ).lastInsertRowid;
    const otherMemId = db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
       VALUES ('hiori', ?, '制作人会看占卜', '2026-12-25T06:00:00Z')`,
      [otherConv.id],
    ).lastInsertRowid;
    db.run(
      `INSERT INTO memory_vectors (memory_id, model, embedding) VALUES (?, 'test-model', ?)`,
      [oldMemId, encodeFloat32Vector([1, 0, 0, 0])],
    );

    // Deleting current conversation is still rejected and leaves everything untouched
    expect(await store.deleteConversation(curConv.id)).toBe("is_current");

    // Delete historical conversation
    expect(await store.deleteConversation(oldConv.id)).toBe("deleted");

    // All oldConv-scoped rows are gone
    expect(store.getConversation(oldConv.id)).toBeNull();
    expect(
      db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?`, [
        oldConv.id,
      ])?.cnt,
    ).toBe(0);
    expect(
      db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM conversation_events WHERE conversation_id = ?`,
        [oldConv.id],
      )?.cnt,
    ).toBe(0);
    expect(
      db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM photos WHERE conversation_id = ?`, [
        oldConv.id,
      ])?.cnt,
    ).toBe(0);
    expect(
      db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM local_call_log WHERE conversation_id = ?`,
        [oldConv.id],
      )?.cnt,
    ).toBe(0);
    expect(
      db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM reach_outs WHERE conversation_id = ?`, [
        oldConv.id,
      ])?.cnt,
    ).toBe(0);
    expect(
      db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM affinity_hurts WHERE conversation_id = ?`,
        [oldConv.id],
      )?.cnt,
    ).toBe(0);

    // Shared memory from oldConv survives with conversation_id = NULL (no dangling reference)
    const oldMemRow = db.get<{
      id: number;
      conversation_id: string | null;
      text: string;
      source_character_id: string;
    }>(`SELECT id, conversation_id, text, source_character_id FROM memories WHERE id = ?`, [
      oldMemId,
    ]);
    expect(oldMemRow).toEqual({
      id: oldMemId,
      conversation_id: null,
      text: "制作人喜欢散步",
      source_character_id: "mano",
    });
    expect(
      db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM memory_vectors WHERE memory_id = ?`, [
        oldMemId,
      ])?.cnt,
    ).toBe(1);

    // Current conversation, legacy NULL call, and other character data remain intact
    expect(
      db.get<{ id: string; image_blob: Uint8Array }>(
        `SELECT id, image_blob FROM photos WHERE conversation_id = ?`,
        [curConv.id],
      )?.id,
    ).toBe("photo-cur");
    expect(store.listCallsForConversation(curConv.id)).toHaveLength(1);
    expect(
      db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM local_call_log WHERE conversation_id IS NULL`)
        ?.cnt,
    ).toBe(1);
    expect(
      db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM reach_outs WHERE conversation_id = ?`, [
        curConv.id,
      ])?.cnt,
    ).toBe(1);
    expect(
      db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM affinity_hurts WHERE conversation_id = ?`,
        [curConv.id],
      )?.cnt,
    ).toBe(1);
    expect(
      db.get<{ conversation_id: string | null }>(
        `SELECT conversation_id FROM memories WHERE id = ?`,
        [curMemId],
      )?.conversation_id,
    ).toBe(curConv.id);
    expect(
      db.get<{ conversation_id: string | null }>(
        `SELECT conversation_id FROM memories WHERE id = ?`,
        [otherMemId],
      )?.conversation_id,
    ).toBe(otherConv.id);
  });
});

describe("P0-03b: resetAllUserData preserves and advances monotonic memory_clearings", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("blocks in-flight memory extraction started at expectedClearings === 0 when resetAllUserData() runs before writeback", async () => {
    const db = store.getDatabase();
    const conv = await store.createConversation("mano");

    // Fresh database starts with no memory_clearings row (version 0).
    expect(store.getLocalPref(MEMORY_CLEARINGS_PREF_KEY)).toBeNull();
    expect(getMemoryClearingsVersion(store)).toBe(0);

    let resolveLlm!: (res: Response) => void;
    let markLlmStarted!: () => void;
    const llmStarted = new Promise<void>((resolve) => {
      markLlmStarted = resolve;
    });
    let embedCalls = 0;

    const fetchMock = vi.fn((url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/chat/completions")) {
        markLlmStarted();
        return new Promise<Response>((resolve) => {
          resolveLlm = resolve;
        });
      }
      if (target.endsWith("/embeddings")) {
        embedCalls += 1;
        return Promise.resolve(
          jsonResponse({ data: [{ index: 0, embedding: [0.5, 0.5, 0.5, 0.5] }] }),
        );
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    });

    const extractPromise = extractMemoriesAfterTurn({
      store,
      characterId: "mano",
      conversationId: conv.id,
      history: [],
      userText: "我养了一只叫小白的布偶猫",
      replyText: "わあ、可愛いですね！",
      chatLlm: CHAT_LLM,
      embeddingConfig: SF_EMBEDDING,
      clearingsVersion: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await llmStarted;

    // User executes "Delete All Data" while the background extraction is still in flight.
    await store.resetAllUserData();

    // memory_clearings must advance from 0 -> 1 rather than being wiped back to 0.
    expect(store.getLocalPref(MEMORY_CLEARINGS_PREF_KEY)).toBe("1");
    expect(getMemoryClearingsVersion(store)).toBe(1);

    // Delayed LLM response arrives now.
    resolveLlm(
      makeChatCompletionResponse(
        JSON.stringify({
          memories: [{ text: "制作人养了一只叫小白的布偶猫", supersedes: [] }],
        }),
      ),
    );

    const result = await extractPromise;
    expect(result).toEqual({
      added: [],
      revived: [],
      skippedByClear: true,
      parseFailed: false,
    });
    expect(embedCalls).toBe(0);
    expect(listMemories(store)).toEqual([]);
    expect(db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM memories`)?.cnt).toBe(0);
    expect(db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM memory_vectors`)?.cnt).toBe(0);
    if (hasMemoriesFtsTable(db)) {
      const ftsHits = db.all<{ rowid: number }>(
        `SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?`,
        ['"布偶" OR "小白"'],
      );
      expect(ftsHits).toEqual([]);
    }
  });

  it("also blocks second-stage vector writeback if resetAllUserData() runs while embedding new memories", async () => {
    const db = store.getDatabase();
    const conv = await store.createConversation("mano");

    let resolveEmbed!: (res: Response) => void;
    let markEmbedStarted!: () => void;
    const embedStarted = new Promise<void>((resolve) => {
      markEmbedStarted = resolve;
    });

    const fetchMock = vi.fn((url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/chat/completions")) {
        return Promise.resolve(
          makeChatCompletionResponse(
            JSON.stringify({
              memories: [{ text: "制作人每天早上跑步", supersedes: [] }],
            }),
          ),
        );
      }
      if (target.endsWith("/embeddings")) {
        markEmbedStarted();
        return new Promise<Response>((resolve) => {
          resolveEmbed = resolve;
        });
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    });

    const extractPromise = extractMemoriesAfterTurn({
      store,
      characterId: "mano",
      conversationId: conv.id,
      history: [],
      userText: "我每天早上都去跑步",
      replyText: "すごいですね！",
      chatLlm: CHAT_LLM,
      embeddingConfig: SF_EMBEDDING,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await embedStarted;
    await store.resetAllUserData();
    expect(getMemoryClearingsVersion(store)).toBe(1);

    resolveEmbed(jsonResponse({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }));
    await extractPromise;

    expect(db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM memories`)?.cnt).toBe(0);
    expect(db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM memory_vectors`)?.cnt).toBe(0);
  });

  it("keeps memory_clearings strictly monotonic across resetAllUserData(), clearAllMemories(), pref wipes, and reopen", async () => {
    const db = store.getDatabase();
    expect(getMemoryClearingsVersion(store)).toBe(0);

    await store.resetAllUserData();
    expect(store.getLocalPref(MEMORY_CLEARINGS_PREF_KEY)).toBe("1");
    expect(getMemoryClearingsVersion(store)).toBe(1);

    await clearAllMemories(store);
    expect(store.getLocalPref(MEMORY_CLEARINGS_PREF_KEY)).toBe("2");
    expect(getMemoryClearingsVersion(store)).toBe(2);

    await store.resetAllUserData();
    expect(store.getLocalPref(MEMORY_CLEARINGS_PREF_KEY)).toBe("3");
    expect(getMemoryClearingsVersion(store)).toBe(3);

    // Even if the DB row is externally deleted, the in-memory floor prevents regressing below 3.
    db.run(`DELETE FROM local_preferences WHERE key = ?`, [MEMORY_CLEARINGS_PREF_KEY]);
    await store.resetAllUserData();
    expect(store.getLocalPref(MEMORY_CLEARINGS_PREF_KEY)).toBe("4");
    expect(getMemoryClearingsVersion(store)).toBe(4);

    db.run(`DELETE FROM local_preferences WHERE key = ?`, [MEMORY_CLEARINGS_PREF_KEY]);
    await clearAllMemories(store);
    expect(store.getLocalPref(MEMORY_CLEARINGS_PREF_KEY)).toBe("5");
    expect(getMemoryClearingsVersion(store)).toBe(5);

    // A freshly opened LocalStore on the same database hydrates its floor from SQLite.
    const reopened = new LocalStore(db);
    expect(reopened.getMemoryClearingsFloor()).toBe(5);
    expect(getMemoryClearingsVersion(reopened)).toBe(5);
    await reopened.resetAllUserData();
    expect(reopened.getLocalPref(MEMORY_CLEARINGS_PREF_KEY)).toBe("6");
    expect(getMemoryClearingsVersion(reopened)).toBe(6);
  });
});

describe("Schema v4 -> v5 migration: letters table rebuild without UNIQUE(character_id, day)", () => {
  it("preserves existing v4 letters losslessly, adds non-unique indexes, and allows multiple letters on the same (character_id, day)", () => {
    const db = openNodeSqlite(":memory:");
    try {
      // Simulate a v4 database with the legacy UNIQUE(character_id, day) constraint on `letters`.
      db.exec(`
        CREATE TABLE local_preferences (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE letters (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          character_id TEXT NOT NULL,
          occasions_json TEXT NOT NULL,
          day TEXT NOT NULL,
          written_at TEXT NOT NULL,
          salutation TEXT NOT NULL,
          paragraphs_json TEXT NOT NULL,
          read_at TEXT,
          popped_at TEXT,
          UNIQUE(character_id, day)
        );
        CREATE INDEX idx_letters_written ON letters (written_at DESC);
        PRAGMA user_version = 4;
      `);

      db.run(
        `INSERT INTO letters (id, character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
         VALUES (5, 'mano', '["close"]', '2026-05-10', '2026-05-10T08:00:00Z', 'プロデューサーさんへ', '[{"ja":"a","zh":"甲"}]', '2026-05-10T09:00:00Z', '2026-05-10T08:30:00Z')`,
      );
      db.run(
        `INSERT INTO letters (id, character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
         VALUES (12, 'hiori', '["anniversary"]', '2026-05-10', '2026-05-10T10:00:00Z', 'プロデューサーへ', '[{"ja":"b","zh":"乙"}]', NULL, NULL)`,
      );

      // Confirm v4 indeed rejected a second letter for the same character & day before migration.
      expect(() =>
        db.run(
          `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json)
           VALUES ('mano', '["intimate"]', '2026-05-10', '2026-05-10T12:00:00Z', '第二封', '[]')`,
        ),
      ).toThrow();

      // Run migration to v5 (and verify idempotency on repeat call).
      migrateUserDatabase(db);
      expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(
        APP_SCHEMA_VERSION,
      );
      expect(APP_SCHEMA_VERSION).toBe(6);
      migrateUserDatabase(db);

      // Existing rows & IDs are preserved untouched.
      const migrated = db.all<{
        id: number;
        character_id: string;
        occasions_json: string;
        day: string;
        written_at: string;
        salutation: string;
        paragraphs_json: string;
        read_at: string | null;
        popped_at: string | null;
      }>(`SELECT * FROM letters ORDER BY id ASC`);
      expect(migrated).toEqual([
        {
          id: 5,
          character_id: "mano",
          occasions_json: '["close"]',
          day: "2026-05-10",
          written_at: "2026-05-10T08:00:00Z",
          salutation: "プロデューサーさんへ",
          paragraphs_json: '[{"ja":"a","zh":"甲"}]',
          read_at: "2026-05-10T09:00:00Z",
          popped_at: "2026-05-10T08:30:00Z",
        },
        {
          id: 12,
          character_id: "hiori",
          occasions_json: '["anniversary"]',
          day: "2026-05-10",
          written_at: "2026-05-10T10:00:00Z",
          salutation: "プロデューサーへ",
          paragraphs_json: '[{"ja":"b","zh":"乙"}]',
          read_at: null,
          popped_at: null,
        },
      ]);

      // Verify schema indexes and absence of UNIQUE constraint.
      const indexes = db
        .all<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'letters'`,
        )
        .map((r) => r.name);
      expect(indexes).toContain("idx_letters_char_day");
      expect(indexes).toContain("idx_letters_written");
      expect(indexes.some((name) => name.startsWith("sqlite_autoindex_letters"))).toBe(false);

      // Same character & same day with a different written_at now inserts cleanly.
      const inserted = db.run(
        `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
         VALUES ('mano', '["intimate"]', '2026-05-10', '2026-05-10T18:00:00Z', 'プロデューサーさんへ（二通目）', '[{"ja":"c","zh":"丙"}]', NULL, NULL)`,
      );
      expect(inserted.lastInsertRowid).toBeGreaterThan(12);

      const manoSameDay = db.all<{ id: number; written_at: string; occasions_json: string }>(
        `SELECT id, written_at, occasions_json FROM letters
         WHERE character_id = 'mano' AND day = '2026-05-10'
         ORDER BY written_at ASC`,
      );
      expect(manoSameDay).toEqual([
        { id: 5, written_at: "2026-05-10T08:00:00Z", occasions_json: '["close"]' },
        {
          id: inserted.lastInsertRowid,
          written_at: "2026-05-10T18:00:00Z",
          occasions_json: '["intimate"]',
        },
      ]);
    } finally {
      db.close();
    }
  });
});
