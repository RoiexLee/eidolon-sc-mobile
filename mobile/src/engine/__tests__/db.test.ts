import { describe, expect, it } from "vitest";
import type { ConversationEvent, Message, ProducerProfile } from "@/lib/api";
import {
  APP_SCHEMA_VERSION,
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

  it("migrates fresh database to v1 idempotently and rejects schemas newer than APP_SCHEMA_VERSION", () => {
    const db = openNodeSqlite(":memory:");
    try {
      migrateUserDatabase(db);
      const versionRow = db.get<{ user_version: number }>("PRAGMA user_version");
      expect(versionRow?.user_version).toBe(APP_SCHEMA_VERSION);

      // Idempotent second call
      migrateUserDatabase(db);

      const tables = db
        .all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map((r) => r.name);
      expect(tables).toEqual([
        "achievement_progress",
        "achievement_stages",
        "character_affinity",
        "conversation_events",
        "conversations",
        "cycle_records",
        "gift_history",
        "gift_inventory",
        "gift_wallet",
        "local_activity",
        "local_call_log",
        "local_preferences",
        "local_usage_ledger",
        "messages",
        "producer_profiles",
      ]);

      // Reject newer schema version
      db.exec(`PRAGMA user_version = ${APP_SCHEMA_VERSION + 1};`);
      expect(() => migrateUserDatabase(db)).toThrow(SchemaVersionTooNewError);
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
});
