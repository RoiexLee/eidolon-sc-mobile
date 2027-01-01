import { describe, expect, it } from "vitest";
import type { ConversationEvent, Message, ProducerProfile } from "@/lib/api";
import {
  getBundledBarConfig,
  getBundledBarLines,
  getBundledBarVisits,
  getBundledCharacter,
  getBundledDrink,
  getBundledLetterMusic,
  getBundledPhotoTags,
  getBundledPlace,
  getPublicCatalog,
  listBundledDrinks,
  listBundledLetterMusic,
  listBundledPlaces,
  toApiCharacter,
} from "../catalog";
import {
  APP_SCHEMA_VERSION,
  CURRENT_SCHEMA_VERSION,
  migrateUserDatabase,
  SchemaVersionTooNewError,
} from "../db/migrations";
import { openNodeSqlite } from "../db/nodeSqliteAdapter";
import { LocalStore } from "../db/store";
import { SerialWriteQueue } from "../db/writeQueue";

describe("SerialWriteQueue", () => {
  it("executes tasks strictly in FIFO order even with varying async delays", async () => {
    const queue = new SerialWriteQueue();
    const order: string[] = [];

    const p1 = queue.enqueue(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      order.push("first");
      return 1;
    });
    const p2 = queue.enqueue(() => {
      order.push("second");
      return 2;
    });
    const p3 = queue.enqueue(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("third");
      return 3;
    });

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([1, 2, 3]);
    expect(order).toEqual(["first", "second", "third"]);
  });

  it("does not stall subsequent tasks when one task throws synchronously or rejects", async () => {
    const queue = new SerialWriteQueue();
    const ran: string[] = [];

    const failSync = queue.enqueue(() => {
      ran.push("sync-fail");
      throw new Error("sync boom");
    });
    const failAsync = queue.enqueue(async () => {
      ran.push("async-fail");
      throw new Error("async boom");
    });
    const ok = queue.enqueue(() => {
      ran.push("recovered");
      return "ok";
    });

    await expect(failSync).rejects.toThrow("sync boom");
    await expect(failAsync).rejects.toThrow("async boom");
    await expect(ok).resolves.toBe("ok");
    await queue.flush();
    expect(ran).toEqual(["sync-fail", "async-fail", "recovered"]);
  });
});

describe("openNodeSqlite & migrations", () => {
  it("supports transactions, rollback on error, and nested savepoints", () => {
    const db = openNodeSqlite(":memory:");
    try {
      db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);");

      // Committed transaction
      const insertedId = db.transaction(() => {
        const res = db.run("INSERT INTO items (name) VALUES (?)", ["alpha"]);
        return res.lastInsertRowid;
      });
      expect(insertedId).toBe(1);

      // Rolled-back outer transaction
      expect(() =>
        db.transaction(() => {
          db.run("INSERT INTO items (name) VALUES (?)", ["beta-rolled-back"]);
          throw new Error("abort outer");
        }),
      ).toThrow("abort outer");

      // Nested savepoint rollback inside committed outer transaction
      db.transaction(() => {
        db.run("INSERT INTO items (name) VALUES (?)", ["gamma"]);
        expect(() =>
          db.transaction(() => {
            db.run("INSERT INTO items (name) VALUES (?)", ["delta-rolled-back"]);
            throw new Error("abort inner");
          }),
        ).toThrow("abort inner");
      });

      const rows = db.all<{ name: string }>("SELECT name FROM items ORDER BY id ASC");
      expect(rows.map((r) => r.name)).toEqual(["alpha", "gamma"]);
    } finally {
      db.close();
    }
  });

  it("migrates fresh database to latest schema idempotently and rejects newer versions", () => {
    const db = openNodeSqlite(":memory:");
    try {
      expect(CURRENT_SCHEMA_VERSION).toBe(6);
      expect(APP_SCHEMA_VERSION).toBe(6);

      migrateUserDatabase(db);
      const versionRow = db.get<{ user_version: number }>("PRAGMA user_version");
      expect(versionRow?.user_version).toBe(APP_SCHEMA_VERSION);

      // Idempotent second call
      migrateUserDatabase(db);

      const tables = db
        .all<{ name: string }>(
          `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%'
             AND name NOT LIKE 'memories_fts_%'
           ORDER BY name`,
        )
        .map((r) => r.name);

      const nonFtsTables = tables.filter((name) => name !== "memories_fts");
      expect(nonFtsTables).toEqual([
        "achievement_progress",
        "achievement_stages",
        "affinity_hurts",
        "bar_history",
        "bar_visits",
        "character_affinity",
        "conversation_events",
        "conversations",
        "cycle_records",
        "gift_history",
        "gift_inventory",
        "gift_wallet",
        "letters",
        "local_activity",
        "local_call_log",
        "local_preferences",
        "local_usage_ledger",
        "memories",
        "memory_vectors",
        "messages",
        "models_dev_cache",
        "moment_comments",
        "moments",
        "photos",
        "producer_profiles",
        "reach_out_schedules",
        "reach_outs",
        "schedule_placements",
        "schedule_weeks",
      ]);

      const callLogCols = db
        .all<{ name: string }>("PRAGMA table_info(local_call_log)")
        .map((c) => c.name);
      expect(callLogCols).toContain("conversation_id");

      // Reject newer schema version
      db.exec(`PRAGMA user_version = ${APP_SCHEMA_VERSION + 1};`);
      expect(() => migrateUserDatabase(db)).toThrow(SchemaVersionTooNewError);
    } finally {
      db.close();
    }
  });

  it("upgrades an existing v2 database losslessly to v3 and creates all new tables & indexes", () => {
    const db = openNodeSqlite(":memory:");
    try {
      // Simulate an existing v2 user database with data across v1 and v2 tables.
      db.exec(`
        CREATE TABLE producer_profiles (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          form_of_address TEXT,
          gender TEXT,
          timezone TEXT,
          birthday_month INTEGER,
          birthday_day INTEGER,
          city_json TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          character_id TEXT NOT NULL,
          title TEXT,
          ended INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'character')),
          text TEXT,
          ja TEXT,
          zh TEXT,
          segments_json TEXT NOT NULL DEFAULT '[]',
          raw_content TEXT,
          affinity_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE conversation_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE TABLE local_activity (
          day TEXT PRIMARY KEY,
          turns INTEGER NOT NULL DEFAULT 0,
          characters_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE local_usage_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT,
          character_id TEXT,
          provider_id TEXT NOT NULL,
          model TEXT NOT NULL,
          purpose TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE local_preferences (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE character_affinity (
          character_id TEXT PRIMARY KEY,
          score REAL NOT NULL DEFAULT 0,
          cooldown_until TEXT,
          gained_today REAL NOT NULL DEFAULT 0,
          gained_on TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE gift_wallet (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          draws INTEGER NOT NULL DEFAULT 3,
          reset_cards INTEGER NOT NULL DEFAULT 0,
          last_daily_day TEXT,
          rewarded_at TEXT
        );
        CREATE TABLE gift_inventory (
          gift_id TEXT PRIMARY KEY,
          count INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE gift_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          character_id TEXT NOT NULL,
          gift_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE achievement_progress (
          achievement TEXT NOT NULL,
          character_id TEXT NOT NULL,
          count REAL NOT NULL DEFAULT 0,
          last_day TEXT,
          PRIMARY KEY (achievement, character_id)
        );
        CREATE TABLE achievement_stages (
          achievement TEXT NOT NULL,
          character_id TEXT NOT NULL,
          stage INTEGER NOT NULL,
          unlocked_at TEXT NOT NULL,
          PRIMARY KEY (achievement, character_id, stage)
        );
        CREATE TABLE cycle_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          character_id TEXT NOT NULL,
          first_day TEXT NOT NULL,
          days INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE local_call_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          character_id TEXT NOT NULL,
          seconds INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        PRAGMA user_version = 2;
      `);

      db.run(
        `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
         VALUES ('conv-v2', 'mano', '旧对话', 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      );
      db.run(
        `INSERT INTO messages (conversation_id, role, text, segments_json, created_at)
         VALUES ('conv-v2', 'user', '保留这条记录', '[]', '2026-12-01T00:01:00.000Z')`,
      );
      db.run(
        `INSERT INTO character_affinity (character_id, score, updated_at)
         VALUES ('mano', 42.5, '2026-12-01T00:01:00.000Z')`,
      );
      db.run(`INSERT INTO local_preferences (key, value) VALUES ('cycles_enabled', '0')`);

      migrateUserDatabase(db);
      expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(
        APP_SCHEMA_VERSION,
      );

      // Idempotent re-run
      migrateUserDatabase(db);

      // All v2 rows preserved untouched
      expect(
        db.get<{ text: string }>("SELECT text FROM messages WHERE conversation_id = 'conv-v2'")?.text,
      ).toBe("保留这条记录");
      expect(
        db.get<{ score: number }>("SELECT score FROM character_affinity WHERE character_id = 'mano'")
          ?.score,
      ).toBe(42.5);
      expect(
        db.get<{ value: string }>("SELECT value FROM local_preferences WHERE key = 'cycles_enabled'")
          ?.value,
      ).toBe("0");

      // All v3 tables & indexes exist and accept inserts
      const indexes = db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .map((r) => r.name);
      for (const expectedIndex of [
        "idx_schedule_placements_week",
        "idx_reach_outs_conv_time",
        "idx_reach_outs_char_time",
        "idx_reach_outs_seen",
        "idx_memories_active",
        "idx_affinity_hurts_conv",
      ]) {
        expect(indexes).toContain(expectedIndex);
      }

      db.run(
        `INSERT INTO schedule_weeks (week_id, published_at, jobs_json)
         VALUES ('2026-12-28', '2026-12-28T00:00:00Z', '[]')`,
      );
      db.run(
        `INSERT INTO schedule_placements (week_id, job_id, day, slot, created_at)
         VALUES ('2026-12-28', 'vocal-lesson', 0, 0, '2026-12-28T01:00:00Z')`,
      );
      db.run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, created_at)
         VALUES ('conv-v2', 'mano', 'こんにちは', '你好', '[]', '2026-12-28T02:00:00Z')`,
      );
      db.run(
        `INSERT INTO reach_out_schedules (character_id, contact_at, due_at)
         VALUES ('mano', '2026-12-28T02:00:00Z', '2026-12-29T02:00:00Z')`,
      );
      const memRes = db.run(
        `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
         VALUES ('mano', 'conv-v2', '喜欢公园里的鸽子', '2026-12-28T03:00:00Z')`,
      );
      db.run(
        `INSERT INTO memory_vectors (memory_id, model, embedding)
         VALUES (?, 'Qwen/Qwen3-Embedding-0.6B', ?)`,
        [memRes.lastInsertRowid, new Uint8Array([1, 2, 3, 4])],
      );
      db.run(
        `INSERT INTO affinity_hurts (conversation_id, character_id, hurt, out_of_line, created_at)
         VALUES ('conv-v2', 'mano', 2.5, 1, '2026-12-28T04:00:00Z')`,
      );

      // If FTS5 is available in this SQLite build, verify memories_fts works end-to-end.
      const hasFts = db.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'",
      );
      if (hasFts) {
        db.run("INSERT INTO memories_fts (rowid, tokens) VALUES (?, ?)", [
          memRes.lastInsertRowid,
          "喜欢 欢公 公园",
        ]);
        const hits = db.all<{ rowid: number }>(
          "SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?",
          ["公园"],
        );
        expect(hits.map((h) => Number(h.rowid))).toEqual([memRes.lastInsertRowid]);
      }
    } finally {
      db.close();
    }
  });

  it("upgrades an existing v3 database losslessly to v4 and creates all new tables, columns & indexes", () => {
    const db = openNodeSqlite(":memory:");
    try {
      // Simulate an existing v3 user database before v4 migration (no conversation_id on local_call_log).
      db.exec(`
        CREATE TABLE producer_profiles (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          form_of_address TEXT,
          gender TEXT,
          timezone TEXT,
          birthday_month INTEGER,
          birthday_day INTEGER,
          city_json TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          character_id TEXT NOT NULL,
          title TEXT,
          ended INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'character')),
          text TEXT,
          ja TEXT,
          zh TEXT,
          segments_json TEXT NOT NULL DEFAULT '[]',
          raw_content TEXT,
          affinity_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE conversation_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE TABLE local_activity (
          day TEXT PRIMARY KEY,
          turns INTEGER NOT NULL DEFAULT 0,
          characters_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE local_usage_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT,
          character_id TEXT,
          provider_id TEXT NOT NULL,
          model TEXT NOT NULL,
          purpose TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE local_preferences (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE character_affinity (
          character_id TEXT PRIMARY KEY,
          score REAL NOT NULL DEFAULT 0,
          cooldown_until TEXT,
          gained_today REAL NOT NULL DEFAULT 0,
          gained_on TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE gift_wallet (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          draws INTEGER NOT NULL DEFAULT 3,
          reset_cards INTEGER NOT NULL DEFAULT 0,
          last_daily_day TEXT,
          rewarded_at TEXT
        );
        CREATE TABLE gift_inventory (
          gift_id TEXT PRIMARY KEY,
          count INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE gift_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          character_id TEXT NOT NULL,
          gift_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE achievement_progress (
          achievement TEXT NOT NULL,
          character_id TEXT NOT NULL,
          count REAL NOT NULL DEFAULT 0,
          last_day TEXT,
          PRIMARY KEY (achievement, character_id)
        );
        CREATE TABLE achievement_stages (
          achievement TEXT NOT NULL,
          character_id TEXT NOT NULL,
          stage INTEGER NOT NULL,
          unlocked_at TEXT NOT NULL,
          PRIMARY KEY (achievement, character_id, stage)
        );
        CREATE TABLE cycle_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          character_id TEXT NOT NULL,
          first_day TEXT NOT NULL,
          days INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE local_call_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          character_id TEXT NOT NULL,
          seconds INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE schedule_weeks (
          week_id TEXT PRIMARY KEY,
          published_at TEXT NOT NULL,
          jobs_json TEXT NOT NULL
        );
        CREATE TABLE schedule_placements (
          week_id TEXT NOT NULL,
          job_id TEXT NOT NULL,
          day INTEGER NOT NULL,
          slot INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          rewarded INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (week_id, job_id)
        );
        CREATE TABLE reach_outs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL,
          character_id TEXT NOT NULL,
          ja TEXT NOT NULL,
          zh TEXT NOT NULL,
          segments_json TEXT NOT NULL,
          raw_content TEXT,
          seen INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE reach_out_schedules (
          character_id TEXT PRIMARY KEY,
          contact_at TEXT NOT NULL,
          due_at TEXT NOT NULL
        );
        CREATE TABLE memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_character_id TEXT NOT NULL,
          conversation_id TEXT,
          text TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          superseded_by INTEGER
        );
        CREATE TABLE memory_vectors (
          memory_id INTEGER PRIMARY KEY,
          model TEXT NOT NULL,
          embedding BLOB NOT NULL
        );
        CREATE TABLE affinity_hurts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL,
          character_id TEXT NOT NULL,
          hurt REAL NOT NULL,
          out_of_line INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        PRAGMA user_version = 3;
      `);

      db.run(
        `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
         VALUES ('conv-v3', 'mano', 'v3对话', 0, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      );
      db.run(
        `INSERT INTO local_call_log (character_id, seconds, created_at)
         VALUES ('mano', 120, '2026-12-20T01:00:00.000Z')`,
      );
      db.run(
        `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
         VALUES ('mano', 'conv-v3', '制作人爱喝乌龙茶', '2026-12-20T02:00:00.000Z')`,
      );

      migrateUserDatabase(db);
      expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(
        APP_SCHEMA_VERSION,
      );

      // Idempotent second run must not fail when conversation_id already exists
      migrateUserDatabase(db);

      // Existing v3 rows are preserved untouched
      const legacyCall = db.get<{
        character_id: string;
        seconds: number;
        conversation_id: string | null;
      }>("SELECT character_id, seconds, conversation_id FROM local_call_log");
      expect(legacyCall).toEqual({
        character_id: "mano",
        seconds: 120,
        conversation_id: null,
      });
      expect(
        db.get<{ text: string }>("SELECT text FROM memories WHERE conversation_id = 'conv-v3'")
          ?.text,
      ).toBe("制作人爱喝乌龙茶");

      // All v4 & v5 indexes exist
      const indexes = db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .map((r) => r.name);
      for (const expectedIndex of [
        "idx_local_call_log_conv",
        "idx_photos_conv",
        "idx_photos_msg",
        "idx_letters_char_day",
        "idx_letters_written",
        "idx_bar_history_char",
        "idx_moments_created",
        "idx_moment_comments_moment",
      ]) {
        expect(indexes).toContain(expectedIndex);
      }

      // All v4/v5 tables accept valid inserts; v5 allows multiple letters per (character_id, day)
      db.run(
        `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, prompt, status, reason, image_blob, created_at, updated_at)
         VALUES ('p1', 'conv-v3', 1, 'mano', 'shot: selfie', '1girl, solo', 'ready', NULL, ?, '2026-12-30T00:00:00Z', '2026-12-30T00:00:05Z')`,
        [new Uint8Array([82, 73, 70, 70])],
      );
      db.run(
        `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
         VALUES ('mano', '["close"]', '2026-12-30', '2026-12-30T01:00:00Z', '制作人：', '[]', NULL, NULL)`,
      );
      db.run(
        `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json)
         VALUES ('mano', '["intimate"]', '2026-12-30', '2026-12-30T02:00:00Z', '第二封', '[]')`,
      );
      expect(
        db.get<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM letters WHERE character_id = 'mano' AND day = '2026-12-30'",
        )?.cnt,
      ).toBe(2);
      db.run(
        `INSERT INTO bar_visits (id, character_id, state_json, served_count, rewarded, created_at, updated_at)
         VALUES ('bv1', 'mano', '{}', 1, 0, '2026-12-30T03:00:00Z', '2026-12-30T03:05:00Z')`,
      );
      db.run(
        `INSERT INTO bar_history (character_id, date_key, created_at)
         VALUES ('mano', '2026-12-30', '2026-12-30T03:10:00Z')`,
      );
      const momentRes = db.run(
        `INSERT INTO moments (character_id, ja, zh, segments_json, image_blob, image_mime, place_id, liked, seen, created_at)
         VALUES ('mano', 'いい天気ですね', '天气真好呀', '[]', NULL, NULL, 'seiseki-iroha-sakura-park', 0, 0, '2026-12-30T04:00:00Z')`,
      );
      db.run(
        `INSERT INTO moment_comments (moment_id, role, text, ja, zh, created_at)
         VALUES (?, 'user', '确实很舒服', NULL, NULL, '2026-12-30T04:05:00Z')`,
        [momentRes.lastInsertRowid],
      );
      db.run(
        `INSERT INTO models_dev_cache (id, payload_json, fetched_at)
         VALUES (1, '{"providers":[]}', '2026-12-30T05:00:00Z')`,
      );
      expect(() =>
        db.run(
          `INSERT INTO models_dev_cache (id, payload_json, fetched_at)
           VALUES (2, '{}', '2026-12-30T05:00:00Z')`,
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("LocalStore", () => {
  it("reads default producer profile and persists updates accurately", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    try {
      expect(store.getProfile()).toEqual({
        form_of_address: null,
        gender: null,
        timezone: null,
        birthday: null,
        city: null,
      });

      const full: ProducerProfile = {
        form_of_address: "小P",
        gender: "female",
        timezone: "Asia/Tokyo",
        birthday: { month: 4, day: 25 },
        city: {
          name: "新宿区",
          adm2: "东京",
          adm1: "东京都",
          country: "日本",
          latitude: 35.6938,
          longitude: 139.7034,
        },
      };

      const saved = await store.saveProfile(full);
      expect(saved).toEqual(full);
      expect(store.getProfile()).toEqual(full);

      // Clear optional fields back to defaults
      const reset = await store.saveProfile({
        form_of_address: "   ",
        gender: null,
        timezone: "",
        birthday: null,
        city: null,
      });
      expect(reset).toEqual({
        form_of_address: null,
        gender: null,
        timezone: null,
        birthday: null,
        city: null,
      });
    } finally {
      await store.close();
    }
  });

  it("manages conversations, current-conversation deletion protection, and cascade cleanup", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    try {
      const c1 = await store.createConversation("mano");
      const c2 = await store.createConversation("mano");
      expect(c1.id).not.toBe(c2.id);

      await store.updateConversationTitle(c1.id, "公园里的初遇");
      await store.appendUserMessage(c1.id, "早上好真乃", "2026-12-30T01:00:00.000Z");
      await store.appendCharacterMessage(c1.id, {
        ja: "おはようございますっ",
        zh: "早上好！",
        segments: [{ ja: "おはようございますっ", zh: "早上好！" }],
        rawContent: "<ja>おはようございますっ</ja><zh>早上好！</zh>",
        createdAt: "2026-12-30T01:00:05.000Z",
      });

      const fetched = store.getConversation(c1.id);
      expect(fetched).toEqual({
        id: c1.id,
        character_id: "mano",
        created_at: c1.created_at,
        title: "公园里的初遇",
        ended: false,
      });
      expect(store.getConversation("does-not-exist")).toBeNull();

      // Newest conversation comes first
      const listed = store.listConversations("mano");
      expect(listed.map((c) => c.id)).toEqual([c2.id, c1.id]);
      expect(listed[0].last_message).toBeNull();
      expect(listed[1].title).toBe("公园里的初遇");
      expect(listed[1].last_message).toEqual({
        role: "character",
        text: null,
        ja: "おはようございますっ",
        zh: "早上好！",
        created_at: "2026-12-30T01:00:05.000Z",
      });

      // Cannot delete current (newest) conversation
      expect(await store.deleteConversation(c2.id)).toBe("is_current");
      expect(await store.deleteConversation("missing-id")).toBe("not_found");

      // Can delete historical conversation and cascade its messages
      expect(await store.deleteConversation(c1.id)).toBe("deleted");
      expect(store.getConversation(c1.id)).toBeNull();
      expect(store.listMessages(c1.id)).toEqual([]);
      expect(store.listConversations("mano").map((c) => c.id)).toEqual([c2.id]);
    } finally {
      await store.close();
    }
  });

  it("merges messages and events chronologically, counts user messages, and slices raw history", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    try {
      const conv = await store.createConversation("hiori");

      const u1 = await store.appendUserMessage(conv.id, "今天练习辛苦了", "2026-12-30T02:00:00.000Z");
      const a1 = await store.appendCharacterMessage(conv.id, {
        ja: "ありがとうございます、プロデューサー。",
        zh: "谢谢你，制作人。",
        segments: [{ ja: "ありがとうございます、プロデューサー。", zh: "谢谢你，制作人。" }],
        rawContent: "<ja>[gently] ありがとうございます、プロデューサー。</ja><zh>谢谢你，制作人。</zh>",
        createdAt: "2026-12-30T02:00:10.000Z",
      });

      // Insert a conversation event between turn 1 and turn 2
      db.run(
        `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
         VALUES (?, 'gift', ?, ?)`,
        [conv.id, JSON.stringify({ gift_id: "book", gift_name: "占卜书" }), "2026-12-30T02:05:00.000Z"],
      );

      const u2 = await store.appendUserMessage(conv.id, "送你一本书", "2026-12-30T02:06:00.000Z");
      // Empty rawContent should fall back to serializing segments
      await store.appendCharacterMessage(conv.id, {
        ja: "えっ、これを私に……？",
        zh: "诶，这个要送给我……？",
        segments: [{ ja: "えっ、これを私に……？", zh: "诶，这个要送给我……？" }],
        rawContent: "",
        createdAt: "2026-12-30T02:06:10.000Z",
      });

      expect(u1.affinity).toBeNull();
      expect(a1.affinity).toBeNull();
      expect(u2.role).toBe("user");
      expect(store.countUserMessages(conv.id)).toBe(2);

      const recorded = store.listMessages(conv.id);
      expect(recorded).toHaveLength(5);
      expect((recorded[0] as Message).role).toBe("user");
      expect((recorded[1] as Message).role).toBe("character");
      expect((recorded[2] as ConversationEvent).type).toBe("event");
      expect((recorded[2] as ConversationEvent).kind).toBe("gift");
      expect((recorded[2] as ConversationEvent).gift_name).toBe("占卜书");
      expect((recorded[3] as Message).text).toBe("送你一本书");

      const fullHistory = store.listRawHistory(conv.id);
      expect(fullHistory).toEqual([
        { role: "user", content: "今天练习辛苦了" },
        {
          role: "assistant",
          content: "<ja>[gently] ありがとうございます、プロデューサー。</ja><zh>谢谢你，制作人。</zh>",
        },
        { role: "user", content: "送你一本书" },
        {
          role: "assistant",
          content: "<ja>えっ、これを私に……？</ja><zh>诶，这个要送给我……？</zh>",
        },
      ]);

      // Respect limit and preserve chronological order
      expect(store.listRawHistory(conv.id, 2)).toEqual([
        { role: "user", content: "送你一本书" },
        {
          role: "assistant",
          content: "<ja>えっ、これを私に……？</ja><zh>诶，这个要送给我……？</zh>",
        },
      ]);
    } finally {
      await store.close();
    }
  });

  it("lists latest conversation per character ordered by most recent activity", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    try {
      const manoOld = await store.createConversation("mano");
      const manoNew = await store.createConversation("mano");
      const meguruConv = await store.createConversation("meguru");

      await store.appendUserMessage(manoOld.id, "旧对话", "2026-12-29T01:00:00.000Z");
      await store.appendUserMessage(meguruConv.id, "めぐる你好", "2026-12-30T03:00:00.000Z");
      await store.appendUserMessage(manoNew.id, "真乃最新消息", "2026-12-30T05:00:00.000Z");

      const latest = store.listLatestConversations();
      expect(latest).toHaveLength(2);
      expect(latest[0]).toMatchObject({
        character_id: "mano",
        conversation_id: manoNew.id,
        unseen_reach_out: false,
        unread_letter: false,
      });
      expect(latest[0].last_message).toMatchObject({
        role: "user",
        text: "真乃最新消息",
      });
      expect(latest[1]).toMatchObject({
        character_id: "meguru",
        conversation_id: meguruConv.id,
        unseen_reach_out: false,
        unread_letter: false,
      });
    } finally {
      await store.close();
    }
  });

  it("records turn metrics into activity and usage ledger and summarizes totals", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    try {
      const conv = await store.createConversation("mano");

      await store.recordTurnMetrics({
        day: "2026-12-30",
        characterId: "mano",
        conversationId: conv.id,
        providerId: "deepseek",
        model: "deepseek-chat",
        purpose: "chat",
        inputTokens: 1200,
        outputTokens: 180,
        cachedInputTokens: 900,
      });
      await store.recordTurnMetrics({
        day: "2026-12-30",
        characterId: "hiori",
        conversationId: conv.id,
        providerId: "deepseek",
        model: "deepseek-chat",
        purpose: "chat",
        inputTokens: 800,
        outputTokens: 120,
      });
      // Background title call logs tokens without adding an extra conversation turn
      await store.recordTurnMetrics({
        day: "2026-12-30",
        characterId: "mano",
        conversationId: conv.id,
        providerId: "deepseek",
        model: "deepseek-chat",
        purpose: "title",
        inputTokens: 200,
        outputTokens: 20,
      });

      expect(store.getUsageSummary()).toEqual({
        totalTurns: 2,
        totalInputTokens: 2200,
        totalOutputTokens: 320,
      });

      const activity = db.get<{ turns: number; characters_json: string }>(
        "SELECT turns, characters_json FROM local_activity WHERE day = ?",
        ["2026-12-30"],
      );
      expect(activity?.turns).toBe(2);
      expect(JSON.parse(activity?.characters_json ?? "[]")).toEqual(["mano", "hiori"]);
    } finally {
      await store.close();
    }
  });

  it("wipes all v1/v2/v3 tables and memories_fts cleanly in resetAllUserData()", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    try {
      await store.saveProfile({
        form_of_address: "制作人",
        gender: "male",
        timezone: "Asia/Shanghai",
        birthday: { month: 5, day: 1 },
        city: null,
      });
      const conv = await store.createConversation("mano");
      await store.appendUserMessage(conv.id, "你好");
      await store.recordCallSession("mano", 45);
      await store.setLocalPref("cycles_enabled", "0");

      db.run(
        `INSERT INTO character_affinity (character_id, score, updated_at)
         VALUES ('mano', 15, '2026-12-30T00:00:00Z')`,
      );
      db.run(
        `INSERT INTO schedule_weeks (week_id, published_at, jobs_json)
         VALUES ('2026-12-28', '2026-12-28T00:00:00Z', '[{"id":"vocal-lesson"}]')`,
      );
      db.run(
        `INSERT INTO schedule_placements (week_id, job_id, day, slot, created_at, rewarded)
         VALUES ('2026-12-28', 'vocal-lesson', 1, 0, '2026-12-28T01:00:00Z', 1)`,
      );
      db.run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, seen, created_at)
         VALUES (?, 'mano', 'おはよう', '早安', '[]', 0, '2026-12-30T01:00:00Z')`,
        [conv.id],
      );
      db.run(
        `INSERT INTO reach_out_schedules (character_id, contact_at, due_at)
         VALUES ('mano', '2026-12-30T01:00:00Z', '2026-12-31T01:00:00Z')`,
      );
      const mem = db.run(
        `INSERT INTO memories (source_character_id, conversation_id, text, created_at)
         VALUES ('mano', ?, '制作人喜欢喝黑咖啡', '2026-12-30T02:00:00Z')`,
        [conv.id],
      );
      db.run(
        `INSERT INTO memory_vectors (memory_id, model, embedding)
         VALUES (?, 'Qwen/Qwen3-Embedding-0.6B', ?)`,
        [mem.lastInsertRowid, new Uint8Array([0, 0, 128, 63])],
      );
      db.run(
        `INSERT INTO affinity_hurts (conversation_id, character_id, hurt, out_of_line, created_at)
         VALUES (?, 'mano', 1.5, 0, '2026-12-30T03:00:00Z')`,
        [conv.id],
      );
      db.run(
        `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, prompt, status, created_at, updated_at)
         VALUES ('photo-1', ?, 1, 'mano', 'shot: selfie', 'prompt', 'ready', '2026-12-30T03:10:00Z', '2026-12-30T03:10:05Z')`,
        [conv.id],
      );
      db.run(
        `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json)
         VALUES ('mano', '["intimate"]', '2026-12-30', '2026-12-30T03:20:00Z', '制作人：', '[]')`,
      );
      db.run(
        `INSERT INTO bar_visits (id, character_id, state_json, served_count, rewarded, created_at, updated_at)
         VALUES ('visit-1', 'mano', '{}', 2, 1, '2026-12-30T03:30:00Z', '2026-12-30T03:35:00Z')`,
      );
      db.run(
        `INSERT INTO bar_history (character_id, date_key, created_at)
         VALUES ('mano', '2026-12-30', '2026-12-30T03:36:00Z')`,
      );
      const mRes = db.run(
        `INSERT INTO moments (character_id, ja, zh, segments_json, created_at)
         VALUES ('mano', 'おはよう', '早安', '[]', '2026-12-30T03:40:00Z')`,
      );
      db.run(
        `INSERT INTO moment_comments (moment_id, role, text, created_at)
         VALUES (?, 'user', '早安！', '2026-12-30T03:45:00Z')`,
        [mRes.lastInsertRowid],
      );
      db.run(
        `INSERT INTO models_dev_cache (id, payload_json, fetched_at)
         VALUES (1, '{"ok":true}', '2026-12-30T03:50:00Z')`,
      );

      const hasFts = Boolean(
        db.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'",
        ),
      );
      if (hasFts) {
        db.run("INSERT INTO memories_fts (rowid, tokens) VALUES (?, ?)", [
          mem.lastInsertRowid,
          "黑咖 咖啡",
        ]);
      }

      await store.resetAllUserData();

      const tablesToVerifyEmpty = [
        "producer_profiles",
        "conversations",
        "messages",
        "conversation_events",
        "local_activity",
        "local_usage_ledger",
        "character_affinity",
        "gift_wallet",
        "gift_inventory",
        "gift_history",
        "achievement_progress",
        "achievement_stages",
        "cycle_records",
        "local_call_log",
        "schedule_weeks",
        "schedule_placements",
        "reach_outs",
        "reach_out_schedules",
        "memories",
        "memory_vectors",
        "affinity_hurts",
        "photos",
        "letters",
        "bar_visits",
        "bar_history",
        "moments",
        "moment_comments",
      ];
      for (const table of tablesToVerifyEmpty) {
        const row = db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table}`);
        expect(row?.cnt, `expected ${table} to be empty after resetAllUserData`).toBe(0);
      }

      // Public models.dev catalog cache must be preserved across user data resets
      const cacheRow = db.get<{ payload_json: string }>(
        "SELECT payload_json FROM models_dev_cache WHERE id = 1",
      );
      expect(cacheRow?.payload_json).toBe('{"ok":true}');

      if (hasFts) {
        const hits = db.all<{ rowid: number }>(
          "SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?",
          ["咖啡"],
        );
        expect(hits).toEqual([]);
      }

      // Default preferences restored
      expect(store.getLocalPref("cycles_enabled")).toBe("1");
      expect(store.getLocalPref("first_seen_at")).toBeTruthy();

      // Also succeeds cleanly if memories_fts does not exist (e.g. SQLite built without FTS5)
      db.exec("DROP TABLE IF EXISTS memories_fts;");
      await expect(store.resetAllUserData()).resolves.toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it("tracks conversation-linked calls, imported calls, last contact, and unwell deduplication", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    try {
      expect(store.getLastContactAt("mano")).toBeNull();

      const c1 = await store.createConversation("mano");
      const c2 = await store.createConversation("mano");

      await store.appendUserMessage(c1.id, "早上好", "2026-12-30T01:00:00.000Z");
      expect(store.getLastContactAt("mano")).toBe("2026-12-30T01:00:00.000Z");

      // Record a 90s call starting at 01:00:30 -> ends at 01:02:00 (later than the 01:00:00 message)
      await store.recordCallSession("mano", 90, "2026-12-30T01:00:30.000Z", c1.id);
      // Record a legacy call without conversationId
      await store.recordCallSession("mano", 15, "2026-12-30T00:30:00.000Z");
      // Import an earlier call on c1 (must not alter achievements, should appear in conversation call list)
      await store.insertImportedCallSession({
        characterId: "mano",
        conversationId: c1.id,
        connectedAt: "2026-12-29T23:00:00.000Z",
        durationS: 45.4,
      });

      expect(store.listCallsForConversation(c1.id)).toEqual([
        { connected_at: "2026-12-29T23:00:00.000Z", duration_s: 45 },
        { connected_at: "2026-12-30T01:00:30.000Z", duration_s: 90 },
      ]);
      expect(store.listCallsForConversation(c2.id)).toEqual([]);

      // Latest contact is the call end timestamp (01:00:30 + 90s = 01:02:00)
      expect(store.getLastContactAt("mano")).toBe("2026-12-30T01:02:00.000Z");
      // `before` filter picks the contact strictly prior to the cutoff
      expect(store.getLastContactAt("mano", "2026-12-30T01:01:00.000Z")).toBe(
        "2026-12-30T01:00:00.000Z",
      );

      // Unwell event deduplication per conversation & first_day
      expect(store.hasUnwellEventForFirstDay(c1.id, "2026-12-28")).toBe(false);
      await store.appendConversationEvent(
        c1.id,
        "unwell",
        { first_day: "2026-12-28", days_ago: 2 },
        "2026-12-30T02:00:00.000Z",
      );
      expect(store.hasUnwellEventForFirstDay(c1.id, "2026-12-28")).toBe(true);
      expect(store.hasUnwellEventForFirstDay(c1.id, "2026-12-29")).toBe(false);
      expect(store.hasUnwellEventForFirstDay(c2.id, "2026-12-28")).toBe(false);
    } finally {
      await store.close();
    }
  });

  it("merges messages, conversation events, reach-outs, and photos chronologically in listConversationTimelineForPrompt", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    try {
      const conv = await store.createConversation("mano");

      // Turn 1
      await store.appendUserMessage(conv.id, "今天天气不错", "2026-12-30T01:00:00.000Z");
      const reply1 = await store.appendCharacterMessage(conv.id, {
        ja: "はいっ、ぽかぽかしますね。",
        zh: "嗯，暖洋洋的呢。",
        segments: [{ ja: "はいっ、ぽかぽかしますね。", zh: "嗯，暖洋洋的呢。" }],
        rawContent: "<ja>はいっ、ぽかぽかしますね。</ja><zh>嗯，暖洋洋的呢。</zh>",
        createdAt: "2026-12-30T01:00:05.000Z",
      });
      db.run(
        `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, status, reason, created_at, updated_at)
         VALUES ('ph-1', ?, ?, 'mano', 'shot: selfie', 'ready', NULL, '2026-12-30T01:00:05.000Z', '2026-12-30T01:00:10.000Z')`,
        [conv.id, reply1.id],
      );

      // Gift event & reach-out at the same timestamp between turn 1 and turn 2 (event sorts before reach_out)
      await store.appendConversationEvent(
        conv.id,
        "gift",
        { gift_id: "black-tea", gift_name: "红茶", liked: true },
        "2026-12-30T02:00:00.000Z",
      );
      db.run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
         VALUES (?, 'mano', 'プロデューサーさん、今お時間ありますか？', '制作人，现在有空吗？', ?, ?, 0, '2026-12-30T02:00:00.000Z')`,
        [
          conv.id,
          JSON.stringify([
            { ja: "プロデューサーさん、今お時間ありますか？", zh: "制作人，现在有空吗？" },
          ]),
          "<ja>プロデューサーさん、今お時間ありますか？</ja><zh>制作人，现在有空吗？</zh>",
        ],
      );

      // Turn 2
      await store.appendUserMessage(conv.id, "刚忙完，怎么啦？", "2026-12-30T03:00:00.000Z");
      await store.appendCharacterMessage(conv.id, {
        ja: "紅茶ありがとうございますっ！",
        zh: "谢谢你的红茶！",
        segments: [{ ja: "紅茶ありがとうございますっ！", zh: "谢谢你的红茶！" }],
        rawContent: "<ja>紅茶ありがとうございますっ！</ja><zh>谢谢你的红茶！</zh>",
        createdAt: "2026-12-30T03:00:05.000Z",
      });

      // Trailing hung_up event after turn 2
      await store.appendConversationEvent(conv.id, "hung_up", {}, "2026-12-30T04:00:00.000Z");

      const full = store.listConversationTimelineForPrompt(conv.id);
      expect(full).toHaveLength(7);
      expect(full.map((e) => e.kind)).toEqual([
        "message",
        "message",
        "event",
        "reach_out",
        "message",
        "message",
        "event",
      ]);

      expect(full[1]).toMatchObject({
        kind: "message",
        role: "assistant",
        photo: { id: "ph-1", tag: "shot: selfie", status: "ready", reason: null },
      });
      expect(full[2]).toMatchObject({
        kind: "event",
        eventKind: "gift",
        giftId: "black-tea",
        giftName: "红茶",
        liked: true,
      });
      expect(full[3]).toMatchObject({
        kind: "reach_out",
        ja: "プロデューサーさん、今お時間ありますか？",
        zh: "制作人，现在有空吗？",
      });
      expect(full[6]).toMatchObject({
        kind: "event",
        eventKind: "hung_up",
      });

      // Limit returns the latest N entries preserving chronological order
      const sliced = store.listConversationTimelineForPrompt(conv.id, 3);
      expect(sliced.map((e) => e.kind)).toEqual(["message", "message", "event"]);
      expect(store.listConversationTimelineForPrompt(conv.id, 0)).toEqual([]);
    } finally {
      await store.close();
    }
  });
});

describe("Bundled v4 gameplay catalogs & stand URL builder", () => {
  it("exposes bundled places, drinks, bar config, letter music, and photo tags without leaking private keys", () => {
    const catalog = getPublicCatalog();
    const places = listBundledPlaces();
    const drinks = listBundledDrinks();
    const barLines = getBundledBarLines();
    const barVisits = getBundledBarVisits();
    const barConfig = getBundledBarConfig();
    const letterMusic = listBundledLetterMusic();
    const photoTags = getBundledPhotoTags();

    expect(places.length).toBeGreaterThanOrEqual(400);
    expect(getBundledPlace("seiseki-iroha-sakura-park")).toMatchObject({
      id: "seiseki-iroha-sakura-park",
      is_holy_site: true,
    });
    expect(drinks).toHaveLength(28);
    expect(getBundledDrink("sugar-rush")).toMatchObject({
      id: "sugar-rush",
      method: "mix",
      karmotrine: "optional",
    });
    expect(getBundledDrink("mulan-tea")).toMatchObject({
      id: "mulan-tea",
      method: "bottle",
      karmotrine: 0,
    });
    expect(barLines?.enjoy.length).toBeGreaterThanOrEqual(3);
    expect(barVisits?.reasons.length).toBeGreaterThanOrEqual(20);
    expect(barVisits?.topics.length).toBeGreaterThanOrEqual(10);
    expect(barConfig.drinks).toHaveLength(28);
    expect(letterMusic.length).toBeGreaterThanOrEqual(6);
    expect(getBundledLetterMusic("her_birthday")).toMatchObject({
      occasion: "her_birthday",
      climax: 64,
      loop: [3, 60],
    });
    expect(photoTags?.known.length).toBeGreaterThan(4000);
    expect(photoTags?.blocked.nudity.tags.length).toBeGreaterThan(0);

    // Character bar tastes & place_likes are bundled
    const mano = getBundledCharacter("mano")!;
    expect(mano.place_likes).toContain("park");
    expect(mano.bar_flavors).toEqual(["sweet"]);
    expect(mano.bar_favorites).toContain("sugar-rush");
    expect(mano.bar_tolerance).toBe("weak");

    // ADR-0008 guard: no `sources`, `source`, or `cv` property keys anywhere in publicCatalog
    const hasForbiddenKey = (node: unknown): boolean => {
      if (Array.isArray(node)) return node.some(hasForbiddenKey);
      if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (k === "sources" || k === "source" || k === "cv") return true;
          if (hasForbiddenKey(v)) return true;
        }
      }
      return false;
    };
    expect(hasForbiddenKey(catalog)).toBe(false);

    // Optional standAssetsUrl builds stand payload matching backend/src/eidolon/app.py:_stand
    expect(toApiCharacter(mano, catalog.world).stand).toBeNull();
    expect(toApiCharacter(mano, catalog.world, null).stand).toBeNull();
    expect(toApiCharacter(mano, catalog.world, "  ").stand).toBeNull();
    expect(toApiCharacter(mano, catalog.world, "http://localhost:9000/eidolon-stand/").stand).toEqual({
      default_outfit: {
        id: "stand/1030010010",
        url: "http://localhost:9000/eidolon-stand/spine/idols/stand/1030010010/",
      },
      outfits_url: "http://localhost:9000/eidolon-stand/outfits/1.json",
    });

    const hazuki = getBundledCharacter("hazuki");
    if (hazuki && hazuki.default_outfit === null) {
      expect(toApiCharacter(hazuki, catalog.world, "http://localhost:9000/eidolon-stand").stand).toBeNull();
    }
  });
});
