import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";

import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import {
  cosineSimilarity,
  encodeFloat32Vector,
} from "@mobile/engine/enhancement/embedding";
import { tokenizeForFts } from "@mobile/engine/enhancement/memory";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import { createNodeLocalPackStore } from "@mobile/engine/localPacks/nodePackStore";
import {
  classifyPackFile,
  LOCAL_PACK_FILES_PREFIX,
  normalizePackRelPath,
  unwrapBucketRelPath,
} from "@mobile/engine/localPacks/packTypes";
import { LocalRouter } from "@mobile/engine/router/localRouter";
import {
  inspectStoryDatabase,
  RECALL_STORY_TOOL,
  recallStoryForCharacter,
  searchStoryPassagesByVector,
} from "@mobile/engine/stories/storyCorpus";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSampleStoriesSqlite(filePath: string): Uint8Array {
  const db = openNodeSqlite(filePath);
  try {
    db.exec(`
      CREATE TABLE episodes (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        imported_from TEXT NOT NULL DEFAULT 'csv',
        imported_at TEXT NOT NULL
      );
      CREATE TABLE episode_cast (
        episode_id TEXT NOT NULL,
        character_id TEXT NOT NULL,
        PRIMARY KEY (episode_id, character_id)
      );
      CREATE TABLE episode_lines (
        episode_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        ja TEXT NOT NULL,
        zh TEXT NOT NULL,
        PRIMARY KEY (episode_id, seq)
      );
      CREATE TABLE episode_passages (
        episode_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        text TEXT NOT NULL,
        model TEXT NOT NULL,
        embedding BLOB NOT NULL,
        PRIMARY KEY (episode_id, seq)
      );
      CREATE VIRTUAL TABLE episode_passages_fts USING fts5(
        tokens,
        tokenize='unicode61 remove_diacritics 0',
        content=''
      );
    `);

    db.run(
      `INSERT INTO episodes (id, category, source, title, imported_from, imported_at)
       VALUES (?, ?, ?, ?, 'csv', '2026-01-01T00:00:00Z')`,
      ["ep_mano_wing_1", "WING", "W.I.N.G. 篇", "迈向决赛的约定"],
    );
    db.run(
      `INSERT INTO episodes (id, category, source, title, imported_from, imported_at)
       VALUES (?, ?, ?, ?, 'csv', '2026-01-01T00:00:00Z')`,
      ["ep_mano_wing_2", "WING", "W.I.N.G. 篇", "闪耀的舞台"],
    );
    db.run(`INSERT INTO episode_cast (episode_id, character_id) VALUES (?, ?)`, [
      "ep_mano_wing_1",
      "mano",
    ]);
    db.run(`INSERT INTO episode_cast (episode_id, character_id) VALUES (?, ?)`, [
      "ep_mano_wing_2",
      "mano",
    ]);

    db.run(
      `INSERT INTO episode_lines (episode_id, seq, speaker, ja, zh) VALUES (?, ?, ?, ?, ?)`,
      [
        "ep_mano_wing_1",
        0,
        "真乃",
        "プロデューサーさん、W.I.N.G. 決勝のステージ、一緒に頑張りましょう！",
        "制作人，W.I.N.G. 决赛的舞台，我们一起加油吧！",
      ],
    );
    db.run(
      `INSERT INTO episode_lines (episode_id, seq, speaker, ja, zh) VALUES (?, ?, ?, ?, ?)`,
      [
        "ep_mano_wing_1",
        1,
        "真乃",
        "鳩さんも応援してくれてる気がします……ふふっ",
        "感觉小鸽子也在为我们加油呢……呵呵",
      ],
    );

    const passage =
      "W.I.N.G. 篇「迈向决赛的约定」\n真乃：プロデューサーさん、W.I.N.G. 決勝のステージ、一緒に頑張りましょう！（制作人，W.I.N.G. 决赛的舞台，我们一起加油吧！）";
    const info = db.run(
      `INSERT INTO episode_passages (episode_id, seq, text, model, embedding) VALUES (?, ?, ?, '', ?)`,
      ["ep_mano_wing_1", 0, passage, new Uint8Array(0)],
    );
    db.run(`INSERT INTO episode_passages_fts (rowid, tokens) VALUES (?, ?)`, [
      info.lastInsertRowid,
      tokenizeForFts(passage),
    ]);
  } finally {
    db.close();
  }
  return new Uint8Array(fs.readFileSync(filePath));
}

function makeSseResponse(chunks: string[]): Response {
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("packTypes path security & bucket classification", () => {
  it("rejects traversal, drive letters, and OS junk while unwrapping top-level folders", () => {
    expect(normalizePackRelPath("../etc/passwd")).toBeNull();
    expect(normalizePackRelPath("C:\\windows\\system.ini")).toBeNull();
    expect(normalizePackRelPath("__MACOSX/outfits/1.json")).toBeNull();
    expect(normalizePackRelPath("outfits/._1.json")).toBeNull();
    expect(unwrapBucketRelPath("eidolon-stand-pack/outfits/1.json")).toBe("outfits/1.json");
    expect(unwrapBucketRelPath("audio-pack/bar/music/01.m4a")).toBe("bar/music/01.m4a");
    expect(classifyPackFile("outfits/1.json")).toBe("stand");
    expect(classifyPackFile("bar/manifest.json")).toBe("audio");
    expect(classifyPackFile("letters/music/close.m4a")).toBe("audio");
    expect(classifyPackFile("random/other.txt")).toBeNull();
  });
});

describe("LocalRouter local packs upload, serving, character stand priority & removal", () => {
  it("imports stand, audio, and story packs via chunked upload and serves files cleanly", async () => {
    const root = makeTempDir("eidolon-packs-");
    const packStore = createNodeLocalPackStore(path.join(root, "packs"));
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);
    const engine = new LocalConversationEngine({
      store,
      getSettings: () => null,
      getStoryDatabase: () => packStore.getStoryDatabase(),
    });
    const router = new LocalRouter({
      store,
      engine,
      getSettings: () => null,
      localPackProvider: packStore,
      getAssetSourceUrl: () => "https://cdn.example.com/bucket",
    });

    try {
      // 1. Create a mini stand + audio zip with mano (idol_id = 1) + bar audio + letter music.
      const encoder = new TextEncoder();
      const zipBytes = zipSync({
        "wrapped/outfits/1.json": encoder.encode(
          JSON.stringify([{ id: "1040010010", name: "默认", url: "spine/idols/1040010010/" }]),
        ),
        "wrapped/spine/idols/1040010010/data.json": encoder.encode('{"skeleton":{}}'),
        "wrapped/spine/idols/1040010010/data.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        "wrapped/bar/manifest.json": encoder.encode(
          JSON.stringify({ tracks: [1], sfx: ["ice"] }),
        ),
        "wrapped/bar/music/01.m4a": new Uint8Array([0x00, 0x00, 0x00, 0x18]),
        "wrapped/bar/sfx/ice.m4a": new Uint8Array([0x00, 0x00, 0x00, 0x18]),
        "wrapped/letters/music/close.m4a": new Uint8Array([0x00, 0x00, 0x00, 0x18]),
      });

      const startRes = await router.handle("/api/local/packs/upload/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: "bundle.zip", total_bytes: zipBytes.byteLength }),
      });
      expect(startRes.status).toBe(200);
      const { upload_id: uploadId } = (await startRes.json()) as { upload_id: string };

      const mid = Math.ceil(zipBytes.byteLength / 2);
      const c1 = await router.handle(`/api/local/packs/upload/${uploadId}/chunk`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: zipBytes.subarray(0, mid),
      });
      expect(c1.status).toBe(204);
      const c2 = await router.handle(`/api/local/packs/upload/${uploadId}/chunk`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: zipBytes.subarray(mid),
      });
      expect(c2.status).toBe(204);

      const commitRes = await router.handle(`/api/local/packs/upload/${uploadId}/commit`, {
        method: "POST",
      });
      expect(commitRes.status).toBe(200);
      const committed = (await commitRes.json()) as {
        installedKinds: string[];
        status: {
          stand: { installed: boolean; idolIds: number[]; outfitCount: number };
          audio: { installed: boolean; barTrackCount: number; letterMusicCount: number; hasM4a: boolean };
        };
      };
      expect(committed.installedKinds.sort()).toEqual(["audio", "stand"]);
      expect(committed.status.stand.installed).toBe(true);
      expect(committed.status.stand.idolIds).toEqual([1]);
      expect(committed.status.stand.outfitCount).toBe(1);
      expect(committed.status.audio.installed).toBe(true);
      expect(committed.status.audio.barTrackCount).toBe(1);
      expect(committed.status.audio.letterMusicCount).toBe(1);
      expect(committed.status.audio.hasM4a).toBe(true);

      // 2. Verify GET /api/characters routes mano to local pack while others fall back to external URL.
      const charsRes = await router.handle("/api/characters", { method: "GET" });
      const chars = (await charsRes.json()) as Array<{
        id: string;
        stand: { outfits_url: string } | null;
      }>;
      const mano = chars.find((c) => c.id === "mano");
      const hiori = chars.find((c) => c.id === "hiori");
      expect(mano?.stand?.outfits_url).toBe(`${LOCAL_PACK_FILES_PREFIX}/outfits/1.json`);
      expect(hiori?.stand?.outfits_url).toBe("https://cdn.example.com/bucket/outfits/2.json");

      // 3. Verify static pack file serving + traversal rejection.
      const outfitRes = await router.handle("/api/local/packs/files/outfits/1.json", {
        method: "GET",
      });
      expect(outfitRes.status).toBe(200);
      expect(await outfitRes.text()).toContain("1040010010");

      const badRes = await router.handle("/api/local/packs/files/../../etc/passwd", {
        method: "GET",
      });
      expect(badRes.status).toBe(404);

      // 4. Import a stories.sqlite pack and inspect status.
      const storyFile = path.join(root, "src-stories.sqlite");
      const storyBytes = createSampleStoriesSqlite(storyFile);
      const sStart = await router.handle("/api/local/packs/upload/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: "eidolon-stories.sqlite", total_bytes: storyBytes.byteLength }),
      });
      const { upload_id: sUploadId } = (await sStart.json()) as { upload_id: string };
      await router.handle(`/api/local/packs/upload/${sUploadId}/chunk`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: storyBytes,
      });
      const sCommit = await router.handle(`/api/local/packs/upload/${sUploadId}/commit`, {
        method: "POST",
      });
      expect(sCommit.status).toBe(200);
      const sStatus = (await (await router.handle("/api/local/packs")).json()) as {
        stories: { installed: boolean; episodeCount: number; characterCount: number };
      };
      expect(sStatus.stories.installed).toBe(true);
      expect(sStatus.stories.episodeCount).toBe(2);
      expect(sStatus.stories.characterCount).toBe(1);

      // 5. Remove stand pack and confirm fallback restores external URL.
      const delRes = await router.handle("/api/local/packs/stand", { method: "DELETE" });
      expect(delRes.status).toBe(200);
      const charsAfter = (await (await router.handle("/api/characters")).json()) as Array<{
        id: string;
        stand: { outfits_url: string } | null;
      }>;
      expect(charsAfter.find((c) => c.id === "mano")?.stand?.outfits_url).toBe(
        "https://cdn.example.com/bucket/outfits/1.json",
      );
    } finally {
      packStore.close();
      await store.close();
    }
  });
});

describe("storyCorpus & LocalConversationEngine recall_story tool", () => {
  it("inspects and recalls episodes in upstream prompt format and fires looking-up: ['story']", async () => {
    const root = makeTempDir("eidolon-story-");
    const storyFile = path.join(root, "stories.sqlite");
    createSampleStoriesSqlite(storyFile);
    const storyDb = openNodeSqlite(storyFile);
    const userDb = openNodeSqlite(":memory:");
    const store = new LocalStore(userDb);

    try {
      const inspection = inspectStoryDatabase(storyDb);
      expect(inspection.valid).toBe(true);
      expect(inspection.episodeCount).toBe(2);
      expect(inspection.hasFts).toBe(true);

      const recalled = await recallStoryForCharacter({
        db: storyDb,
        characterId: "mano",
        query: "W.I.N.G. 决赛",
      });
      expect(recalled).toContain("# 回顾剧情：W.I.N.G. 决赛");
      expect(recalled).toContain("## WING / W.I.N.G. 篇 /「迈向决赛的约定」");
      expect(recalled).toContain("「迈向决赛的约定」「闪耀的舞台」");
      expect(recalled).toContain("W.I.N.G. 決勝のステージ");

      // Drive LocalConversationEngine with a mocked OpenAI-compat endpoint that invokes `recall_story`.
      const settings: LocalLlmSettings = {
        chat: {
          providerId: "openai",
          protocol: "openai",
          baseUrl: "https://mock.llm.local/v1",
          apiKey: "test-key",
          model: "gpt-test",
        },
      };

      const capturedRequests: Array<{ tools?: Array<{ function?: { name?: string } }>; messages?: unknown[] }> = [];
      let callIndex = 0;
      const mockFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          tools?: Array<{ function?: { name?: string } }>;
          messages?: unknown[];
        };
        capturedRequests.push(body);
        callIndex += 1;

        if (callIndex === 1) {
          return makeSseResponse([
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_story_1",
                        type: "function",
                        function: {
                          name: RECALL_STORY_TOOL.name,
                          arguments: JSON.stringify({ query: "W.I.N.G. 决赛" }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
            "data: [DONE]\n\n",
          ]);
        }

        return makeSseResponse([
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: "<ja>あの決勝のステージ、今でも覚えています！</ja><zh>那次决赛的舞台，我现在都记得呢！</zh>",
                },
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      };

      const conv = await store.createConversation("mano");
      const engine = new LocalConversationEngine({
        store,
        getSettings: () => settings,
        getStoryDatabase: () => storyDb,
        fetchImpl: mockFetch,
        enableMemoryExtraction: false,
      });

      const events: Array<{ type: string; what?: string[] }> = [];
      for await (const ev of engine.runTurn(conv.id, "还记得 W.I.N.G. 决赛那次吗？")) {
        events.push(ev as { type: string; what?: string[] });
      }

      // First request must expose `recall_story` in tools.
      const toolNames = (capturedRequests[0]?.tools ?? []).map((t) => t.function?.name);
      expect(toolNames).toContain(RECALL_STORY_TOOL.name);

      // Engine must emit upstream `{ type: "looking-up", what: ["story"] }` event.
      expect(events.some((e) => e.type === "looking-up" && e.what?.includes("story"))).toBe(true);
      expect(events.some((e) => e.type === "done")).toBe(true);

      // Second LLM request must include the recalled episode inside the tool message.
      const secondMessages = (capturedRequests[1]?.messages ?? []) as Array<{
        role?: string;
        content?: string;
      }>;
      const toolMsg = secondMessages.find((m) => m.role === "tool");
      expect(toolMsg?.content).toContain("迈向决赛的约定");
    } finally {
      storyDb.close();
      await store.close();
    }
  });

  it("retrieves story references via bare upstream model name + rerank when judge returns 'references'", async () => {
    const root = makeTempDir("eidolon-story-refs-");
    const storyFile = path.join(root, "stories-vec.sqlite");
    createSampleStoriesSqlite(storyFile);
    const storyDb = openNodeSqlite(storyFile);
    // Attach an upstream bare-name vector (`Qwen3-Embedding-0.6B`) to passage 0.
    storyDb.run(
      `UPDATE episode_passages SET model = ?, embedding = ? WHERE episode_id = ? AND seq = 0`,
      ["Qwen3-Embedding-0.6B", encodeFloat32Vector([1, 0, 0, 0]), "ep_mano_wing_1"],
    );

    const userDb = openNodeSqlite(":memory:");
    const store = new LocalStore(userDb);
    try {
      const settings: LocalLlmSettings = {
        chat: {
          providerId: "openai",
          protocol: "openai",
          baseUrl: "https://mock.llm.local/v1",
          apiKey: "test-key",
          model: "gpt-test",
        },
      };
      const enhancementKeys: LocalEnhancementKeys = {
        judge: {
          provider: "jev",
          baseUrl: "https://mock.judge.local/v1",
          apiKey: "judge-key",
          model: "jev-test",
        },
        embedding: {
          provider: "siliconflow",
          baseUrl: "https://mock.embed.local/v1",
          apiKey: "sf-key",
          model: "Qwen/Qwen3-Embedding-0.6B",
        },
        rerank: {
          provider: "siliconflow",
          baseUrl: "https://mock.rerank.local/v1",
          apiKey: "sf-key",
          model: "BAAI/bge-reranker-v2-m3",
        },
      };

      let embeddedQueryCalled = false;
      let capturedChatMessages: Array<{ role?: string; content?: string }> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://mock.judge.local")) {
          return new Response(
            JSON.stringify({
              answers: {
                needs_retrieval: { noul: 0.95 },
                recall: { noul: 0.1 },
                about_producer: { noul: 0.05 },
                warm: { noul: 0.1 },
                grateful: { noul: 0.1 },
                hurt: { noul: 0.01 },
                hostile: { noul: 0.01 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("https://mock.embed.local")) {
          embeddedQueryCalled = true;
          return new Response(
            JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("https://mock.rerank.local")) {
          return new Response(
            JSON.stringify({ results: [{ index: 0, relevance_score: 0.92 }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ role?: string; content?: string }>;
        };
        capturedChatMessages = body.messages ?? [];
        return makeSseResponse([
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: "<ja>はい、あの舞台のことですね！</ja><zh>嗯，是说那个舞台的事呢！</zh>",
                },
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      };

      const conv = await store.createConversation("mano");
      const engine = new LocalConversationEngine({
        store,
        getSettings: () => settings,
        getEnhancementKeys: () => enhancementKeys,
        getStoryDatabase: () => storyDb,
        fetchImpl: mockFetch,
        enableMemoryExtraction: false,
      });

      const events: Array<{ type: string }> = [];
      for await (const ev of engine.runTurn(conv.id, "真乃平时也会想起那次大舞台吗？")) {
        events.push(ev);
      }

      expect(embeddedQueryCalled).toBe(true);
      expect(events.some((e) => e.type === "done")).toBe(true);
      const dynamicSystem = capturedChatMessages
        .filter((m) => m.role === "system")
        .map((m) => m.content ?? "")
        .join("\n");
      expect(dynamicSystem).toContain("# 回忆与资料");
      expect(dynamicSystem).toContain("## 剧情");
      expect(dynamicSystem).toContain("迈向决赛的约定");
    } finally {
      storyDb.close();
      await store.close();
    }
  });

  it("caches normalized Float32 story vectors per (db, characterId, model), matches cosineSimilarity, enforces 4-character LRU, and isolates across SqlDatabase instances", () => {
    const createVectorDb = (seedTextPrefix: string): SqlDatabase => {
      const db = openNodeSqlite(":memory:");
      db.exec(`
        CREATE TABLE episodes (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          source TEXT NOT NULL,
          title TEXT NOT NULL,
          imported_from TEXT NOT NULL DEFAULT 'csv',
          imported_at TEXT NOT NULL
        );
        CREATE TABLE episode_cast (
          episode_id TEXT NOT NULL,
          character_id TEXT NOT NULL,
          PRIMARY KEY (episode_id, character_id)
        );
        CREATE TABLE episode_lines (
          episode_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          speaker TEXT NOT NULL,
          ja TEXT NOT NULL,
          zh TEXT NOT NULL,
          PRIMARY KEY (episode_id, seq)
        );
        CREATE TABLE episode_passages (
          episode_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          text TEXT NOT NULL,
          model TEXT NOT NULL,
          embedding BLOB NOT NULL,
          PRIMARY KEY (episode_id, seq)
        );
      `);

      const characters = ["mano", "hiori", "meguru", "kogane", "mamimi"];
      for (const ch of characters) {
        const epId = `ep_${ch}`;
        db.run(
          `INSERT INTO episodes (id, category, source, title, imported_from, imported_at)
           VALUES (?, 'WING', 'W.I.N.G.', ?, 'csv', '2026-01-01T00:00:00Z')`,
          [epId, `${ch} story`],
        );
        db.run(`INSERT INTO episode_cast (episode_id, character_id) VALUES (?, ?)`, [epId, ch]);
      }

      const manoPassages: Array<{ seq: number; text: string; vec: number[] }> = [
        { seq: 0, text: `${seedTextPrefix}: best match`, vec: [3.0, 4.0, 0.0, 0.0] },
        { seq: 1, text: `${seedTextPrefix}: second match`, vec: [1.0, 2.0, 1.0, 0.0] },
        { seq: 2, text: `${seedTextPrefix}: orthogonal`, vec: [0.0, 0.0, 0.0, 5.0] },
        { seq: 3, text: `${seedTextPrefix}: opposite`, vec: [-2.0, -3.0, 0.0, 0.0] },
        { seq: 4, text: `${seedTextPrefix}: zero vec`, vec: [0.0, 0.0, 0.0, 0.0] },
      ];
      for (const p of manoPassages) {
        db.run(
          `INSERT INTO episode_passages (episode_id, seq, text, model, embedding)
           VALUES ('ep_mano', ?, ?, 'Qwen3-Embedding-0.6B', ?)`,
          [p.seq, p.text, encodeFloat32Vector(p.vec)],
        );
      }
      // Wrong dimension row & NaN row should be skipped safely.
      db.run(
        `INSERT INTO episode_passages (episode_id, seq, text, model, embedding)
         VALUES ('ep_mano', 99, 'wrong dim', 'Qwen3-Embedding-0.6B', ?)`,
        [encodeFloat32Vector([1, 0])],
      );
      db.run(
        `INSERT INTO episode_passages (episode_id, seq, text, model, embedding)
         VALUES ('ep_mano', 100, 'nan vec', 'Qwen3-Embedding-0.6B', ?)`,
        [encodeFloat32Vector([Number.NaN, 1, 0, 0])],
      );

      for (const ch of ["hiori", "meguru", "kogane", "mamimi"]) {
        db.run(
          `INSERT INTO episode_passages (episode_id, seq, text, model, embedding)
           VALUES (?, 0, ?, 'Qwen3-Embedding-0.6B', ?)`,
          [`ep_${ch}`, `${seedTextPrefix}: ${ch} passage`, encodeFloat32Vector([1, 1, 0, 0])],
        );
      }
      return db;
    };

    const wrapTrackingDb = (inner: SqlDatabase) => {
      const queries: string[] = [];
      const tracked: SqlDatabase = {
        exec: (sql) => inner.exec(sql),
        run: (sql, params) => inner.run(sql, params),
        get: (sql, params) => inner.get(sql, params),
        all: (sql, params) => {
          queries.push(sql);
          return inner.all(sql, params);
        },
        transaction: (fn) => inner.transaction(fn),
        close: () => inner.close(),
      };
      return { tracked, queries };
    };

    const rawDb1 = createVectorDb("db1");
    const rawDb2 = createVectorDb("db2");
    const { tracked: db1, queries: queries1 } = wrapTrackingDb(rawDb1);
    const { tracked: db2, queries: queries2 } = wrapTrackingDb(rawDb2);

    try {
      const queryVec = [0.6, 0.8, 0.0, 0.0];
      const modelKeys = ["Qwen/Qwen3-Embedding-0.6B", "Qwen3-Embedding-0.6B"];

      // 1. First search loads embeddings WITHOUT selecting p.text, then fetches text only for Top-K.
      const hits1 = searchStoryPassagesByVector(db1, queryVec, modelKeys, "mano", 3);
      expect(hits1).toHaveLength(3);

      const embeddingQueries1 = queries1.filter((q) => q.includes("p.embedding"));
      expect(embeddingQueries1).toHaveLength(1);
      expect(embeddingQueries1[0]).not.toContain("p.text");

      // Compare ordering and scores against direct cosineSimilarity calculation.
      const expectedScores = [
        { seq: 0, score: cosineSimilarity(queryVec, [3.0, 4.0, 0.0, 0.0]) },
        { seq: 1, score: cosineSimilarity(queryVec, [1.0, 2.0, 1.0, 0.0]) },
        { seq: 2, score: cosineSimilarity(queryVec, [0.0, 0.0, 0.0, 5.0]) },
      ];
      expect(hits1.map((h) => h.seq)).toEqual(expectedScores.map((e) => e.seq));
      expect(hits1.map((h) => h.text)).toEqual([
        "db1: best match",
        "db1: second match",
        "db1: orthogonal",
      ]);
      for (let i = 0; i < expectedScores.length; i += 1) {
        expect(hits1[i].score).toBeCloseTo(expectedScores[i].score, 5);
      }

      // 2. Second search for the same character hits memory cache (0 embedding SQL queries).
      const beforeSecond = queries1.length;
      const hits2 = searchStoryPassagesByVector(
        db1,
        [0.0, 0.0, 0.0, 2.0],
        ["Qwen3-Embedding-0.6B", "Qwen/Qwen3-Embedding-0.6B"], // reversed order still hits cache
        "mano",
        2,
      );
      const secondQueries = queries1.slice(beforeSecond);
      expect(secondQueries.filter((q) => q.includes("p.embedding"))).toHaveLength(0);
      expect(secondQueries).toHaveLength(1); // single Top-K text fetch
      expect(hits2[0].seq).toBe(2);
      expect(hits2[0].text).toBe("db1: orthogonal");
      expect(hits2[0].score).toBeCloseTo(1.0, 5);

      // 3. LRU capacity = 4 per SqlDatabase: load hiori, meguru, kogane; touch mano; load mamimi -> evicts hiori.
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "hiori", 1);
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "meguru", 1);
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "kogane", 1);
      // Touch mano so hiori becomes the LRU entry.
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "mano", 1);
      // Insert 5th character (mamimi) -> evicts hiori.
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "mamimi", 1);

      const countEmbedQueries = () => queries1.filter((q) => q.includes("p.embedding")).length;
      const embedsBeforeCheck = countEmbedQueries();
      // mano, meguru, kogane, mamimi must all be cache hits.
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "mano", 1);
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "meguru", 1);
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "kogane", 1);
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "mamimi", 1);
      expect(countEmbedQueries()).toBe(embedsBeforeCheck);

      // hiori was evicted so querying it reloads from SQLite once.
      searchStoryPassagesByVector(db1, queryVec, modelKeys, "hiori", 1);
      expect(countEmbedQueries()).toBe(embedsBeforeCheck + 1);

      // 4. Separate SqlDatabase instance has an isolated cache (zero cross-DB pollution).
      const db2Hits = searchStoryPassagesByVector(db2, queryVec, modelKeys, "mano", 1);
      expect(queries2.filter((q) => q.includes("p.embedding"))).toHaveLength(1);
      expect(db2Hits[0].text).toBe("db2: best match");
    } finally {
      db1.close();
      db2.close();
    }
  });
});
