import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { strToU8, unzipSync, zipSync, zlibSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/apiTransport", () => ({
  CONSENT_REQUIRED: 428,
  api: vi.fn(),
  apiHeaders: () => new Headers(),
  followRedirect: vi.fn(),
  readServerSentEvents: vi.fn(),
  redirectFor: () => null,
}));

import { ApiError, type DataPackageImported } from "@/lib/api";
import { importSummary, packageFailure, readManifest } from "@/lib/dataPackage";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import {
  DATA_PACKAGE_CATEGORIES,
  DATA_PACKAGE_FORMAT,
  DataPackageHttpError,
  exportLocalDataPackage,
  importLocalDataPackage,
  MAX_PACKAGE_BYTES,
  parseIncludeParam,
} from "@mobile/engine/dataPackage/dataPackage";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import type { LocalEnhancementKeys } from "@mobile/engine/enhancement/types";
import { detectImageMime } from "@mobile/engine/photos/imageGeneration";
import { encodeRgbaToVp8lWebp, isValidWebpBytes } from "@mobile/engine/photos/webpCodec";
import { LocalRouter } from "@mobile/engine/router/localRouter";

const UPSTREAM_PYTHON = "D:/project/eidolon-sc/backend/.venv/Scripts/python.exe";
const UPSTREAM_BACKEND_SRC = "D:/project/eidolon-sc/backend/src";
const HAS_UPSTREAM_PYTHON = existsSync(UPSTREAM_PYTHON) && existsSync(UPSTREAM_BACKEND_SRC);

function toBlob(bytes: Uint8Array): Blob {
  return new Blob([bytes.slice() as unknown as Blob]);
}

function makeZip(entries: Record<string, [Uint8Array | string, number]>): Uint8Array {
  const input: Record<string, [Uint8Array, { level: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 }]> = {};
  for (const [name, [payload, level]] of Object.entries(entries)) {
    const bytes = typeof payload === "string" ? strToU8(payload) : payload;
    input[name] = [bytes, { level: level as 0 | 6 }];
  }
  return zipSync(input);
}

function makePackageZip(
  manifest: Record<string, unknown>,
  data: Record<string, unknown>,
  extra: Record<string, [Uint8Array | string, number]> = {},
): Uint8Array {
  return makeZip({
    "manifest.json": [JSON.stringify(manifest, null, 2), 0],
    ...extra,
    "data.json": [JSON.stringify(data, null, 2), 6],
  });
}

// Genuine RFC 9649 VP8L 2x2 WebP image accepted by upstream Pillow
async function fakeWebpBytes(): Promise<Uint8Array> {
  return await encodeRgbaToVp8lWebp(
    new Uint8Array([
      240, 80, 120, 255, 60, 200, 140, 255,
      90, 110, 230, 255, 255, 220, 40, 255,
    ]),
    2,
    2,
  );
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.byteLength; i += 1) {
    crc ^= out[i];
    for (let b = 0; b < 8; b += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  dv.setUint32(8 + data.byteLength, (crc ^ 0xffffffff) >>> 0, false);
  return out;
}

/** Builds a valid 2x2 RGBA PNG to verify legacy DB PNG -> true WebP export transcoding. */
function makeValidPngBytes(): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array([0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]);
  const rawScanlines = new Uint8Array([
    0, 255, 0, 0, 255, 0, 255, 0, 200,
    0, 0, 0, 255, 128, 250, 240, 10, 255,
  ]);
  const parts = [
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", zlibSync(rawScanlines)),
    makePngChunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** Real 4x4 Baseline JPEG (4:2:0) for legacy DB JPEG -> true WebP export verification. */
function makeValidJpegBytes(): Uint8Array {
  return new Uint8Array(
    Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD339l7/gnF+yj/AMKd03/igfX+NfRf9miiivdwE5/UqevRfofccEcT8S/6n4D/AG2t/Bp/8vJ/yr+8f//Z",
      "base64",
    ),
  );
}

const BASE_MANIFEST = {
  format: 5,
  exported_at: "2026-10-19T08:00:00.000000+00:00",
  categories: ["profile"],
  counts: { profile: 1 },
};

const BASE_PROFILE = {
  form_of_address: "小林",
  gender: "female",
  timezone: "Asia/Tokyo",
  birthday_month: 2,
  birthday_day: 29,
};

function createRouterHarness(
  store: LocalStore,
  opts?: {
    now?: () => Date;
    getEnhancementKeys?: () => LocalEnhancementKeys | null;
    fetchImpl?: typeof fetch;
  },
): LocalRouter {
  const engine = new LocalConversationEngine({
    store,
    getSettings: () => null,
    getEnhancementKeys: opts?.getEnhancementKeys,
    enableMemoryExtraction: false,
    fetchImpl: opts?.fetchImpl,
    now: opts?.now,
  });
  return new LocalRouter({
    store,
    engine,
    getSettings: () => null,
    getEnhancementKeys: opts?.getEnhancementKeys,
    fetchImpl: opts?.fetchImpl,
    now: opts?.now,
  });
}

describe("local dataPackage engine (FORMAT 1-5)", () => {
  let sourceStore: LocalStore;
  let targetStore: LocalStore;

  beforeEach(() => {
    sourceStore = new LocalStore(openNodeSqlite(":memory:"));
    targetStore = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await sourceStore.close();
    await targetStore.close();
  });

  it("validates include parameter ordering, deduplication, unknown categories, and photos-without-conversations", () => {
    expect(parseIncludeParam(null)).toEqual([]);
    expect(parseIncludeParam("")).toEqual([]);
    expect(parseIncludeParam("letters, profile, conversations, profile")).toEqual([
      "conversations",
      "profile",
      "letters",
    ]);
    expect(parseIncludeParam("photos,conversations")).toEqual(["conversations", "photos"]);

    expect(() => parseIncludeParam("albums")).toThrow(DataPackageHttpError);
    try {
      parseIncludeParam("albums,profile");
    } catch (err) {
      expect(err).toBeInstanceOf(DataPackageHttpError);
      expect((err as DataPackageHttpError).status).toBe(422);
      expect((err as DataPackageHttpError).message).toContain("albums");
    }

    try {
      parseIncludeParam("photos");
      expect.unreachable("should reject photos without conversations");
    } catch (err) {
      expect(err).toBeInstanceOf(DataPackageHttpError);
      expect((err as DataPackageHttpError).status).toBe(422);
    }
  });

  it("exports FORMAT 5 zip readable by upstream frontend readManifest() with uncompressed first manifest.json", async () => {
    await sourceStore.saveProfile({
      form_of_address: "小林",
      gender: "female",
      timezone: "Asia/Tokyo",
      birthday: { month: 2, day: 29 },
      city: {
        name: "东城",
        adm2: "北京",
        adm1: "北京市",
        country: "中国",
        latitude: 39.91755,
        longitude: 116.41876,
      },
    });

    // 2026-10-19T18:00:00Z is 2026-10-20 02:00 in Beijing -> filename must use Beijing date
    const now = new Date("2026-10-19T18:00:00.000Z");
    const { bytes, filename } = await exportLocalDataPackage(
      sourceStore,
      [...DATA_PACKAGE_CATEGORIES],
      now,
    );

    expect(filename).toBe("eidolon-data-package-2026-10-20.zip");

    // Verify with the untouched upstream frontend streaming manifest reader!
    const reading = await readManifest(toBlob(bytes));
    expect(reading).toEqual({
      kind: "package",
      categories: [...DATA_PACKAGE_CATEGORIES],
    });

    // Verify ZIP entries and 2-space indented JSON
    const entries = unzipSync(bytes);
    expect(Object.keys(entries)).toEqual(["manifest.json", "data.json"]);
    const manifestRaw = new TextDecoder().decode(entries["manifest.json"]);
    const dataRaw = new TextDecoder().decode(entries["data.json"]);
    expect(manifestRaw).toContain('\n  "format": 5,');
    expect(dataRaw).toContain('\n  "profile": {');

    const manifest = JSON.parse(manifestRaw);
    expect(manifest).toEqual({
      format: DATA_PACKAGE_FORMAT,
      exported_at: "2026-10-19T18:00:00.000000+00:00",
      categories: [...DATA_PACKAGE_CATEGORIES],
      counts: {
        conversations: 0,
        photos: 0,
        memories: 0,
        profile: 1,
        cycles: 0,
        letters: 0,
      },
    });
  });

  it("round-trips full user data (profile+city, conversations+cues+events+reach_outs, memories+superseded_by+FTS, cycles) into a fresh SQLite DB", async () => {
    const fixedNow = new Date("2026-10-25T06:00:00.000Z");

    // 1. Profile with city & leap-day birthday
    await sourceStore.saveProfile({
      form_of_address: "制作人桑",
      gender: "female",
      timezone: "Asia/Tokyo",
      birthday: { month: 2, day: 29 },
      city: {
        name: "渋谷",
        adm2: "東京",
        adm1: "東京都",
        country: "日本",
        latitude: 35.6595,
        longitude: 139.7004,
      },
    });

    // 2. Conversations with messages (with delivery cues + affinity + hurts), events, reach_outs
    const srcDb = sourceStore.getDatabase();
    const convId = "conv_mano_roundtrip_1";
    srcDb.run(
      `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
       VALUES (?, 'mano', '周末去看海', 1, '2026-09-25T12:00:00.000000+00:00', '2026-09-27T11:00:00.000000+00:00')`,
      [convId],
    );
    srcDb.run(
      `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, affinity_json, created_at)
       VALUES (?, 'user', '周末去看海吧', NULL, NULL, '[]', NULL, NULL, '2026-09-25T12:00:01.000000+00:00')`,
      [convId],
    );
    srcDb.run(
      `INSERT INTO affinity_hurts (conversation_id, character_id, hurt, out_of_line, created_at)
       VALUES (?, 'mano', 0.25, 0, '2026-09-25T12:00:01.000000+00:00')`,
      [convId],
    );
    const sampleAffinity = {
      up: true,
      tier_changed: false,
      tier: "trust",
      cooldown: false,
      thawed: false,
    };
    srcDb.run(
      `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, affinity_json, created_at)
       VALUES (?, 'character', NULL, 'いいですね', '好啊', ?, ?, ?, '2026-09-25T12:00:03.000000+00:00')`,
      [
        convId,
        JSON.stringify([{ ja: "いいですね", zh: "好啊" }]),
        "<ja>[happily] いいですね</ja><zh>好啊</zh>",
        JSON.stringify(sampleAffinity),
      ],
    );

    // Events: gift (known), unwell, hung_up, ended
    srcDb.run(
      `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
       VALUES (?, 'gift', ?, '2026-09-25T12:05:00.000000+00:00')`,
      [convId, JSON.stringify({ gift_id: "pudding", gift_name: "布丁", liked: true, affinity: sampleAffinity })],
    );
    srcDb.run(
      `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
       VALUES (?, 'unwell', ?, '2026-09-26T08:00:00.000000+00:00')`,
      [convId, JSON.stringify({ first_day: "2026-09-25", days_ago: 1 })],
    );
    srcDb.run(
      `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
       VALUES (?, 'hung_up', '{}', '2026-09-26T09:00:00.000000+00:00')`,
      [convId],
    );
    srcDb.run(
      `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
       VALUES (?, 'ended', '{}', '2026-09-27T11:00:00.000000+00:00')`,
      [convId],
    );

    // Reach-out (unseen=0 in source, MUST become seen=1 on import)
    srcDb.run(
      `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
       VALUES (?, 'mano', '[softly] レッスン終わりました', '练习结束了', ?, ?, 0, '2026-09-26T07:00:00.000000+00:00')`,
      [
        convId,
        JSON.stringify([{ ja: "[softly] レッスン終わりました", zh: "练习结束了" }]),
        "<ja>[softly] レッスン終わりました</ja><zh>练习结束了</zh>",
      ],
    );

    // 3. Memories with superseding chain & conversation link
    const m1 = srcDb.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at, superseded_by)
       VALUES ('mano', ?, '制作人住在大阪', '2026-09-25T12:01:00.000000+00:00', NULL)`,
      [convId],
    ).lastInsertRowid;
    const m2 = srcDb.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at, superseded_by)
       VALUES ('kogane', NULL, '制作人从大阪搬到了东京', '2026-09-26T12:01:00.000000+00:00', NULL)`,
    ).lastInsertRowid;
    srcDb.run(`UPDATE memories SET superseded_by = ? WHERE id = ?`, [m2, m1]);

    // 4. Cycles
    srcDb.run(
      `INSERT INTO cycle_records (character_id, first_day, days, created_at)
       VALUES ('mano', '2026-08-27', 4, '2026-09-01T00:00:00Z'),
              ('kogane', '2026-09-03', 5, '2026-09-05T00:00:00Z')`,
    );

    // Export everything
    const exported = await exportLocalDataPackage(
      sourceStore,
      [...DATA_PACKAGE_CATEGORIES],
      fixedNow,
    );

    // Inspect exported data preserves delivery cues on character reply & reach-out
    const unzippedExport = unzipSync(exported.bytes);
    const exportedData = JSON.parse(new TextDecoder().decode(unzippedExport["data.json"]));
    expect(exportedData.conversations[0].messages[1].ja).toBe("[happily] いいですね");
    expect(exportedData.conversations[0].messages[0].hurt).toBe(0.25);
    expect(exportedData.conversations[0].messages[0].out_of_line).toBe(false);
    expect(exportedData.conversations[0].reach_outs[0].ja).toBe("[softly] レッスン終わりました");
    expect(exportedData.memories[0].conversation).toBe(convId);
    expect(exportedData.memories[0].superseded_by).toBe(m2);

    // Import into clean targetStore
    const result = await importLocalDataPackage(
      targetStore,
      exported.bytes,
      [...DATA_PACKAGE_CATEGORIES],
      { deviceTimeZone: "Asia/Shanghai", now: fixedNow },
    );

    expect(result).toEqual({
      conversations: 1,
      photos: 0,
      memories: 2,
      profile: true,
      skipped: [],
      cycles: 2,
      cycles_skipped: 0,
      letters: 0,
      letters_skipped: 0,
    });
    expect(importSummary(result)).toBe("导入了 1 段对话、2 条记忆、2 条周期记录和制作人档案。");

    // Verify target profile
    expect(targetStore.getProfile()).toEqual(sourceStore.getProfile());

    // Verify target conversation (new id, ended=true, messages clean for display, raw_content preserved, reach_out seen=1)
    const listedConvs = targetStore.listConversations("mano");
    expect(listedConvs).toHaveLength(1);
    const newConvId = listedConvs[0].id;
    expect(newConvId).not.toBe(convId);
    expect(listedConvs[0].title).toBe("周末去看海");
    expect(listedConvs[0].ended).toBe(true);

    const tgtDb = targetStore.getDatabase();
    const tgtMsgs = tgtDb.all<{
      role: string;
      text: string | null;
      ja: string | null;
      raw_content: string | null;
      affinity_json: string | null;
    }>(`SELECT role, text, ja, raw_content, affinity_json FROM messages WHERE conversation_id = ? ORDER BY id ASC`, [
      newConvId,
    ]);
    expect(tgtMsgs).toHaveLength(2);
    expect(tgtMsgs[0].text).toBe("周末去看海吧");
    expect(tgtMsgs[1].ja).toBe("いいですね");
    expect(tgtMsgs[1].raw_content).toBe("<ja>[happily] いいですね</ja><zh>好啊</zh>");
    expect(JSON.parse(tgtMsgs[1].affinity_json!)).toEqual(sampleAffinity);

    const tgtReachOuts = tgtDb.all<{ ja: string; seen: number }>(
      `SELECT ja, seen FROM reach_outs WHERE conversation_id = ?`,
      [newConvId],
    );
    expect(tgtReachOuts).toEqual([{ ja: "[softly] レッスン終わりました", seen: 1 }]);

    // Verify memories & superseding & conversation remapping & FTS5 index
    const tgtMems = tgtDb.all<{
      id: number;
      conversation_id: string | null;
      text: string;
      superseded_by: number | null;
    }>(`SELECT id, conversation_id, text, superseded_by FROM memories ORDER BY id ASC`);
    expect(tgtMems).toHaveLength(2);
    expect(tgtMems[0].conversation_id).toBe(newConvId);
    expect(tgtMems[0].superseded_by).toBe(tgtMems[1].id);
    expect(tgtMems[1].superseded_by).toBeNull();

    // FTS5 index populated if runtime SQLite supports FTS5
    const ftsTable = tgtDb.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'`,
    );
    if (ftsTable) {
      const ftsHits = tgtDb.all<{ rowid: number }>(
        `SELECT rowid FROM memories_fts WHERE memories_fts MATCH '"东京"'`,
      );
      expect(ftsHits.map((r) => Number(r.rowid))).toContain(Number(tgtMems[1].id));
    }

    // Re-export from targetStore preserves delivery cues & structure symmetrically
    const reExported = await exportLocalDataPackage(
      targetStore,
      [...DATA_PACKAGE_CATEGORIES],
      fixedNow,
    );
    const reData = JSON.parse(new TextDecoder().decode(unzipSync(reExported.bytes)["data.json"]));
    expect(reData.conversations[0].messages[1].ja).toBe("[happily] いいですね");
    expect(reData.cycles).toEqual(exportedData.cycles);
    expect(reData.profile).toEqual(exportedData.profile);
  });

  it("deduplicates repeated imports completely (profile=false, same-time convs, same-text memories, overlapping cycles)", async () => {
    const fixedNow = new Date("2026-10-25T06:00:00.000Z");

    // Pre-populate target with equivalent conversation using JS `.000Z` timestamp format & an existing memory
    const db = targetStore.getDatabase();
    db.run(
      `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
       VALUES ('existing_mano', 'mano', '已有对话', 0, '2026-09-25T12:00:00.000Z', '2026-09-25T12:00:00.000Z')`,
    );
    const existingTokyoId = db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at, superseded_by)
       VALUES ('kogane', NULL, '制作人搬到了东京', '2026-09-20T00:00:00Z', NULL)`,
    ).lastInsertRowid;
    db.run(
      `INSERT INTO cycle_records (character_id, first_day, days, created_at)
       VALUES ('mano', '2026-09-28', 3, '2026-10-01T00:00:00Z')`,
    );

    const pkg = makePackageZip(
      {
        format: 5,
        exported_at: "2026-10-19T08:00:00.000000+00:00",
        categories: ["conversations", "memories", "profile", "cycles"],
        counts: { conversations: 2, memories: 3, profile: 1, cycles: 3 },
      },
      {
        profile: { ...BASE_PROFILE, city: null },
        conversations: [
          {
            id: "pkg_c1",
            character_id: "mano",
            character_name: "櫻木真乃",
            created_at: "2026-09-25T12:00:00.000000+00:00", // same instant as existing_mano!
            title: "不应该覆盖",
            messages: [],
            events: [],
            calls: [],
            reach_outs: [],
          },
          {
            id: "pkg_c_unknown",
            character_id: "nonexistent_idol",
            character_name: "神秘偶像",
            created_at: "2026-09-26T12:00:00.000000+00:00",
            title: null,
            messages: [],
            events: [],
            calls: [],
            reach_outs: [],
          },
        ],
        memories: [
          {
            id: 1,
            source_character_id: "mano",
            source_character_name: "櫻木真乃",
            conversation: "pkg_c1",
            text: "制作人住在大阪",
            created_at: "2026-09-25T12:01:00.000000+00:00",
            superseded_by: 2,
          },
          {
            id: 2,
            source_character_id: "kogane",
            source_character_name: "月岡恋鐘",
            conversation: null,
            text: "制作人搬到了东京", // already exists: keep untouched!
            created_at: "2026-09-26T12:01:00.000000+00:00",
            superseded_by: 3, // must NOT overwrite existing memory's superseded_by
          },
          {
            id: 3,
            source_character_id: "nonexistent_idol",
            source_character_name: "神秘偶像",
            conversation: "pkg_c_unknown", // skipped conv -> conversation_id becomes null
            text: "制作人搬到了京都",
            created_at: "2026-09-27T12:01:00.000000+00:00",
            superseded_by: null,
          },
        ],
        cycles: [
          { character_id: "mano", first_day: "2026-09-26", days: 5 }, // overlaps 09-28..09-30 -> skipped
          { character_id: "mano", first_day: "2026-10-01", days: 4 }, // adjacent to 09-28..09-30 -> allowed!
          { character_id: "mano", first_day: "2026-10-03", days: 4 }, // overlaps just-imported 10-01..10-04 -> skipped
        ],
      },
    );

    const first = await importLocalDataPackage(
      targetStore,
      pkg,
      ["conversations", "memories", "profile", "cycles"],
      { deviceTimeZone: "Asia/Shanghai", now: fixedNow },
    );

    expect(first).toEqual({
      conversations: 0,
      photos: 0,
      memories: 2,
      profile: true,
      skipped: [{ character_name: "神秘偶像", conversations: 1 }],
      cycles: 1,
      cycles_skipped: 2,
      letters: 0,
      letters_skipped: 0,
    });

    // Memory 1 ("大阪") must link to existing_mano and be superseded by existingTokyoId
    const osaka = db.get<{ conversation_id: string | null; superseded_by: number | null }>(
      `SELECT conversation_id, superseded_by FROM memories WHERE text = '制作人住在大阪'`,
    );
    expect(osaka).toEqual({
      conversation_id: "existing_mano",
      superseded_by: existingTokyoId,
    });
    // Existing Tokyo memory must remain active (untouched)
    const tokyo = db.get<{ superseded_by: number | null }>(
      `SELECT superseded_by FROM memories WHERE id = ?`,
      [existingTokyoId],
    );
    expect(tokyo?.superseded_by).toBeNull();
    // Kyoto memory (from unknown idol & skipped conv) imported with conversation_id = null
    const kyoto = db.get<{ source_character_id: string; conversation_id: string | null }>(
      `SELECT source_character_id, conversation_id FROM memories WHERE text = '制作人搬到了京都'`,
    );
    expect(kyoto).toEqual({ source_character_id: "nonexistent_idol", conversation_id: null });

    // Second import of the exact same package adds NOTHING!
    const second = await importLocalDataPackage(
      targetStore,
      pkg,
      ["conversations", "memories", "profile", "cycles"],
      { deviceTimeZone: "Asia/Shanghai", now: fixedNow },
    );
    expect(second).toEqual({
      conversations: 0,
      photos: 0,
      memories: 0,
      profile: false,
      skipped: [{ character_name: "神秘偶像", conversations: 1 }],
      cycles: 0,
      cycles_skipped: 3,
      letters: 0,
      letters_skipped: 0,
    });
  });

  it("imports valid FORMAT 1, 2, 3, 4, and 5 packages (including post-import timezone for cycles)", async () => {
    // FORMAT 1: profile without city, conversation without reach_outs
    const f1 = makePackageZip(
      {
        format: 1,
        exported_at: "2026-09-01T00:00:00+00:00",
        categories: ["conversations", "profile"],
        counts: { conversations: 1, profile: 1 },
      },
      {
        profile: BASE_PROFILE,
        conversations: [
          {
            id: 101,
            character_id: "mano",
            character_name: "櫻木真乃",
            created_at: "2026-09-01T00:00:00+00:00",
            title: "v1对话",
            messages: [],
            events: [
              {
                kind: "gift",
                created_at: "2026-09-01T00:05:00+00:00",
                affinity: null,
                gift_id: "unknown_removed_gift", // skipped gracefully
                liked: true,
              },
            ],
            calls: [{ connected_at: "2026-09-01T00:10:00+00:00", duration_s: 42.4 }],
          },
        ],
      },
    );
    const r1 = await importLocalDataPackage(targetStore, f1, ["conversations", "profile"], {
      deviceTimeZone: "Asia/Shanghai",
    });
    expect(r1.conversations).toBe(1);
    expect(r1.profile).toBe(true);
    expect(targetStore.getProfile().city).toBeNull();
    // Unknown gift event was skipped; call log was recorded
    expect(targetStore.getDatabase().all(`SELECT * FROM conversation_events`)).toHaveLength(0);
    expect(targetStore.getDatabase().all(`SELECT seconds FROM local_call_log`)).toEqual([
      { seconds: 42 },
    ]);

    // FORMAT 2: conversation with reach_outs
    const f2 = makePackageZip(
      {
        format: 2,
        exported_at: "2026-09-02T00:00:00+00:00",
        categories: ["conversations"],
        counts: { conversations: 1 },
      },
      {
        conversations: [
          {
            id: "c_v2",
            character_id: "kogane",
            character_name: "月岡恋鐘",
            created_at: "2026-09-02T00:00:00+00:00",
            title: null,
            messages: [],
            events: [],
            calls: [],
            reach_outs: [
              {
                ja: "おはよー！",
                zh: "早安！",
                segments: [{ ja: "おはよー！", zh: "早安！" }],
                created_at: "2026-09-02T01:00:00+00:00",
              },
            ],
          },
        ],
      },
    );
    const r2 = await importLocalDataPackage(targetStore, f2, ["conversations"], {
      deviceTimeZone: "Asia/Shanghai",
    });
    expect(r2.conversations).toBe(1);

    // FORMAT 3: unwell event + cycles checked against the Pacific/Auckland timezone imported in the SAME package
    // 2026-10-25T12:00:00Z = Oct 25 20:00 in Shanghai, Oct 26 01:00 in Pacific/Auckland!
    const f3 = makePackageZip(
      {
        format: 3,
        exported_at: "2026-10-25T12:00:00+00:00",
        categories: ["conversations", "profile", "cycles"],
        counts: { conversations: 1, profile: 1, cycles: 3 },
      },
      {
        profile: { ...BASE_PROFILE, timezone: "Pacific/Auckland" },
        conversations: [
          {
            id: "c_v3",
            character_id: "hiori",
            character_name: "風野灯織",
            created_at: "2026-10-25T10:00:00+00:00",
            title: null,
            messages: [],
            events: [
              {
                kind: "unwell",
                created_at: "2026-10-25T10:05:00+00:00",
                affinity: null,
                gift_id: null,
                liked: false,
                first_day: "2026-10-24",
                days_ago: 1,
              },
            ],
            calls: [],
            reach_outs: [],
          },
        ],
        cycles: [
          { character_id: "hiori", first_day: "2026-10-26", days: 5 }, // today in Auckland -> valid!
          { character_id: "hiori", first_day: "2026-10-27", days: 5 }, // future -> skipped
          { character_id: "hiori", first_day: "2026-08-01", days: 11 }, // days > 10 -> skipped
        ],
      },
    );
    const r3 = await importLocalDataPackage(
      targetStore,
      f3,
      ["conversations", "profile", "cycles"],
      { deviceTimeZone: "Asia/Shanghai", now: new Date("2026-10-25T12:00:00Z") },
    );
    expect(r3.conversations).toBe(1);
    expect(r3.cycles).toBe(1);
    expect(r3.cycles_skipped).toBe(2);

    // FORMAT 4: profile with city
    const f4 = makePackageZip(
      {
        format: 4,
        exported_at: "2026-10-25T13:00:00+00:00",
        categories: ["profile"],
        counts: { profile: 1 },
      },
      {
        profile: {
          ...BASE_PROFILE,
          city: {
            name: "浦东新区",
            adm2: "上海",
            adm1: "上海市",
            country: "中国",
            latitude: 31.2215,
            longitude: 121.5444,
          },
        },
      },
    );
    const r4 = await importLocalDataPackage(targetStore, f4, ["profile"], {
      deviceTimeZone: "Asia/Shanghai",
    });
    expect(r4.profile).toBe(true);
    expect(targetStore.getProfile().city?.name).toBe("浦东新区");
  });

  it("enforces version gates, rejects broken/too_new/too_large packages, and matches upstream packageFailure copy", async () => {
    const assertCode = async (bytes: Uint8Array, expectedStatus: number, expectedCode: string) => {
      try {
        await importLocalDataPackage(targetStore, bytes, [...DATA_PACKAGE_CATEGORIES], {
          deviceTimeZone: "Asia/Shanghai",
        });
        expect.unreachable(`Expected error ${expectedCode}`);
      } catch (err) {
        expect(err).toBeInstanceOf(DataPackageHttpError);
        const httpErr = err as DataPackageHttpError;
        expect(httpErr.status).toBe(expectedStatus);
        expect(httpErr.code).toBe(expectedCode);
        // Cross-check upstream frontend `packageFailure` recognizes our code!
        const failure = packageFailure(new ApiError(httpErr.message, httpErr.status, { code: httpErr.code }));
        expect(failure.message).toBe(httpErr.message);
      }
    };

    // FORMAT 6 -> too_new even when manifest is not first or unknown entries exist
    await assertCode(
      makeZip({
        "albums.json": ["{}", 6],
        "manifest.json": [
          JSON.stringify({ ...BASE_MANIFEST, format: 6, categories: ["albums"] }),
          0,
        ],
      }),
      422,
      "too_new",
    );

    // FORMAT 1 with reach_outs -> broken
    await assertCode(
      makePackageZip(
        {
          format: 1,
          exported_at: "2026-10-19T08:00:00+00:00",
          categories: ["conversations"],
          counts: { conversations: 1 },
        },
        {
          conversations: [
            {
              id: "c1",
              character_id: "mano",
              character_name: "櫻木真乃",
              created_at: "2026-10-19T08:00:00+00:00",
              title: null,
              messages: [],
              events: [],
              calls: [],
              reach_outs: [],
            },
          ],
        },
      ),
      422,
      "broken",
    );

    // FORMAT 2 with unwell event -> broken
    await assertCode(
      makePackageZip(
        {
          format: 2,
          exported_at: "2026-10-19T08:00:00+00:00",
          categories: ["conversations"],
          counts: { conversations: 1 },
        },
        {
          conversations: [
            {
              id: "c1",
              character_id: "mano",
              character_name: "櫻木真乃",
              created_at: "2026-10-19T08:00:00+00:00",
              title: null,
              messages: [],
              events: [
                {
                  kind: "unwell",
                  created_at: "2026-10-19T08:05:00+00:00",
                  affinity: null,
                  gift_id: null,
                  liked: false,
                  first_day: "2026-10-18",
                  days_ago: 1,
                },
              ],
              calls: [],
            },
          ],
        },
      ),
      422,
      "broken",
    );

    // FORMAT 2 with cycles -> broken
    await assertCode(
      makePackageZip(
        {
          format: 2,
          exported_at: "2026-10-19T08:00:00+00:00",
          categories: ["cycles"],
          counts: { cycles: 1 },
        },
        { cycles: [{ character_id: "mano", first_day: "2026-10-01", days: 5 }] },
      ),
      422,
      "broken",
    );

    // FORMAT 3 with city -> broken
    await assertCode(
      makePackageZip(
        {
          format: 3,
          exported_at: "2026-10-19T08:00:00+00:00",
          categories: ["profile"],
          counts: { profile: 1 },
        },
        {
          profile: {
            ...BASE_PROFILE,
            city: {
              name: "东城",
              adm2: "北京",
              adm1: "北京市",
              country: "中国",
              latitude: 39.9,
              longitude: 116.4,
            },
          },
        },
      ),
      422,
      "broken",
    );

    // FORMAT 4 with letters -> broken
    await assertCode(
      makePackageZip(
        {
          format: 4,
          exported_at: "2026-10-19T08:00:00+00:00",
          categories: ["letters"],
          counts: { letters: 0 },
        },
        { letters: [] },
      ),
      422,
      "broken",
    );

    // Unknown extra file in zip -> broken
    await assertCode(
      makePackageZip(BASE_MANIFEST, { profile: { ...BASE_PROFILE, city: null } }, { "notes.txt": ["hi", 0] }),
      422,
      "broken",
    );

    // Compressed manifest.json or manifest not first -> broken
    await assertCode(
      makeZip({
        "manifest.json": [JSON.stringify(BASE_MANIFEST), 6],
        "data.json": [JSON.stringify({ profile: { ...BASE_PROFILE, city: null } }), 6],
      }),
      422,
      "broken",
    );
    await assertCode(
      makeZip({
        "data.json": [JSON.stringify({ profile: { ...BASE_PROFILE, city: null } }), 6],
        "manifest.json": [JSON.stringify(BASE_MANIFEST), 0],
      }),
      422,
      "broken",
    );

    // Timestamp without timezone -> broken
    await assertCode(
      makePackageZip(
        { ...BASE_MANIFEST, exported_at: "2026-10-19T08:00:00" },
        { profile: { ...BASE_PROFILE, city: null } },
      ),
      422,
      "broken",
    );

    // Invalid self-superseding memory -> broken
    await assertCode(
      makePackageZip(
        {
          format: 5,
          exported_at: "2026-10-19T08:00:00+00:00",
          categories: ["memories"],
          counts: { memories: 1 },
        },
        {
          memories: [
            {
              id: 1,
              source_character_id: "mano",
              source_character_name: "櫻木真乃",
              conversation: null,
              text: "制作人喜欢咖啡",
              created_at: "2026-10-19T08:00:00+00:00",
              superseded_by: 1,
            },
          ],
        },
      ),
      422,
      "broken",
    );

    // Oversized package -> 413 too_large (mock byteLength cleanly without allocating 200 MB)
    const fakeHuge = new Uint8Array(16);
    Object.defineProperty(fakeHuge, "byteLength", { value: MAX_PACKAGE_BYTES + 1 });
    await assertCode(fakeHuge, 413, "too_large");

    // Target store must remain completely untouched
    expect(targetStore.getProfile().form_of_address).toBeNull();
  });

  it("accepts upstream FORMAT 5 packages containing photos/ and letters safely while still rejecting broken photo/letter packages", async () => {
    const photoId = "2451db2291f6484bb1887811cd197b74";
    const upstreamPkg = makePackageZip(
      {
        format: 5,
        exported_at: "2026-10-19T08:00:00.000000+00:00",
        categories: ["conversations", "photos", "profile", "letters"],
        counts: { conversations: 1, photos: 1, profile: 1, letters: 1 },
      },
      {
        profile: { ...BASE_PROFILE, city: null },
        conversations: [
          {
            id: "conv_photo_1",
            character_id: "mano",
            character_name: "櫻木真乃",
            created_at: "2026-09-25T12:00:00.000000+00:00",
            title: "发了照片的对话",
            messages: [
              {
                role: "character",
                text: null,
                ja: "はい、どうぞ",
                zh: "给，你看",
                segments: [{ ja: "はい、どうぞ", zh: "给，你看" }],
                created_at: "2026-09-25T12:00:03.000000+00:00",
                affinity: null,
                hurt: null,
                out_of_line: null,
                photo: {
                  id: photoId,
                  tag: "shot: selfie",
                  status: "ready",
                  reason: null,
                  created_at: "2026-09-25T12:00:03.000000+00:00",
                  updated_at: "2026-09-25T12:00:20.000000+00:00",
                },
              },
            ],
            events: [],
            calls: [],
            reach_outs: [],
          },
        ],
        letters: [
          {
            character_id: "mano",
            character_name: "櫻木真乃",
            occasions: ["close"],
            day: "2026-09-25",
            written_at: "2026-09-25T04:00:00.000000+00:00",
            salutation: "[softly] プロデューサーさんへ",
            paragraphs: [{ ja: "いつもありがとう。", zh: "一直以来谢谢你。" }],
          },
        ],
      },
      {
        [`photos/${photoId}.webp`]: [await fakeWebpBytes(), 0],
      },
    );

    const imported = await importLocalDataPackage(
      targetStore,
      upstreamPkg,
      [...DATA_PACKAGE_CATEGORIES],
      { deviceTimeZone: "Asia/Shanghai" },
    );

    expect(imported).toEqual({
      conversations: 1,
      photos: 1,
      memories: 0,
      profile: true,
      skipped: [],
      cycles: 0,
      cycles_skipped: 0,
      letters: 1,
      letters_skipped: 0,
    });
    expect(targetStore.listConversations("mano")).toHaveLength(1);
    const importedPhotos = targetStore.getDatabase().all<{
      id: string;
      status: string;
      tag: string;
      image_blob: Uint8Array | null;
    }>(`SELECT id, status, tag, image_blob FROM photos`);
    expect(importedPhotos).toHaveLength(1);
    expect(importedPhotos[0].id).not.toBe(photoId); // remapped to a fresh local photo ID
    expect(importedPhotos[0].status).toBe("ready");
    expect(importedPhotos[0].tag).toBe("shot: selfie");
    expect(new Uint8Array(importedPhotos[0].image_blob!)).toEqual(await fakeWebpBytes());

    const importedLetters = targetStore.getDatabase().all<{
      character_id: string;
      day: string;
      salutation: string;
      read_at: string | null;
      popped_at: string | null;
    }>(`SELECT character_id, day, salutation, read_at, popped_at FROM letters`);
    expect(importedLetters).toHaveLength(1);
    expect(importedLetters[0].character_id).toBe("mano");
    expect(importedLetters[0].day).toBe("2026-09-25");
    expect(importedLetters[0].salutation).toBe("[softly] プロデューサーさんへ");
    expect(importedLetters[0].read_at).not.toBeNull();
    expect(importedLetters[0].popped_at).not.toBeNull();

    // Missing ready photo file in zip -> broken
    const missingPhotoPkg = makePackageZip(
      {
        format: 5,
        exported_at: "2026-10-19T08:00:00.000000+00:00",
        categories: ["conversations", "photos"],
        counts: { conversations: 1, photos: 1 },
      },
      {
        conversations: [
          {
            id: "conv_photo_2",
            character_id: "mano",
            character_name: "櫻木真乃",
            created_at: "2026-09-25T12:00:00.000000+00:00",
            title: null,
            messages: [
              {
                role: "character",
                text: null,
                ja: "はい",
                zh: "好",
                segments: [{ ja: "はい", zh: "好" }],
                created_at: "2026-09-25T12:00:03.000000+00:00",
                affinity: null,
                hurt: null,
                out_of_line: null,
                photo: {
                  id: photoId,
                  tag: "shot: selfie",
                  status: "ready",
                  reason: null,
                  created_at: "2026-09-25T12:00:03.000000+00:00",
                  updated_at: "2026-09-25T12:00:20.000000+00:00",
                },
              },
            ],
            events: [],
            calls: [],
            reach_outs: [],
          },
        ],
      },
    );
    await expect(
      importLocalDataPackage(targetStore, missingPhotoPkg, ["conversations", "photos"], {
        deviceTimeZone: "Asia/Shanghai",
      }),
    ).rejects.toMatchObject({ status: 422, code: "broken" });

    // Duplicate occasion in letter -> broken
    const badLetterPkg = makePackageZip(
      {
        format: 5,
        exported_at: "2026-10-19T08:00:00.000000+00:00",
        categories: ["letters"],
        counts: { letters: 1 },
      },
      {
        letters: [
          {
            character_id: "mano",
            character_name: "櫻木真乃",
            occasions: ["close", "close"],
            day: "2026-09-25",
            written_at: "2026-09-25T04:00:00.000000+00:00",
            salutation: "へ",
            paragraphs: [{ ja: "a", zh: "b" }],
          },
        ],
      },
    );
    await expect(
      importLocalDataPackage(targetStore, badLetterPkg, ["letters"], {
        deviceTimeZone: "Asia/Shanghai",
      }),
    ).rejects.toMatchObject({ status: 422, code: "broken" });
  });

  it("rolls back the entire transaction atomically if a mid-import DB failure occurs", async () => {
    // Install a SQLite trigger that aborts right when memories are inserted (after profile & conversations)
    targetStore.getDatabase().exec(`
      CREATE TRIGGER fail_on_memory_insert
      BEFORE INSERT ON memories
      BEGIN
        SELECT RAISE(ABORT, 'simulated disk error');
      END;
    `);

    const pkg = makePackageZip(
      {
        format: 5,
        exported_at: "2026-10-19T08:00:00.000000+00:00",
        categories: ["conversations", "memories", "profile"],
        counts: { conversations: 1, memories: 1, profile: 1 },
      },
      {
        profile: { ...BASE_PROFILE, city: null },
        conversations: [
          {
            id: "c_atomic",
            character_id: "mano",
            character_name: "櫻木真乃",
            created_at: "2026-09-25T12:00:00.000000+00:00",
            title: "原子测试",
            messages: [],
            events: [],
            calls: [],
            reach_outs: [],
          },
        ],
        memories: [
          {
            id: 1,
            source_character_id: "mano",
            source_character_name: "櫻木真乃",
            conversation: "c_atomic",
            text: "制作人喜欢拉面",
            created_at: "2026-09-25T12:01:00.000000+00:00",
            superseded_by: null,
          },
        ],
      },
    );

    await expect(
      importLocalDataPackage(targetStore, pkg, ["conversations", "memories", "profile"], {
        deviceTimeZone: "Asia/Shanghai",
      }),
    ).rejects.toThrow(/simulated disk error/);

    // Profile and conversations written before the trigger MUST be completely rolled back!
    expect(targetStore.getProfile().form_of_address).toBeNull();
    expect(targetStore.listConversations("mano")).toHaveLength(0);
    expect(targetStore.getDatabase().all(`SELECT * FROM memories`)).toHaveLength(0);
  });

  it("clears existing profile when importing an all-null profile and respects category intersection", async () => {
    await targetStore.saveProfile({
      form_of_address: "老名字",
      gender: "male",
      timezone: "Asia/Shanghai",
      birthday: { month: 5, day: 1 },
      city: null,
    });

    const pkg = (await exportLocalDataPackage(sourceStore, ["profile", "conversations"])).bytes;
    // Only include conversations -> profile MUST NOT be touched
    const skippedProfile = await importLocalDataPackage(targetStore, pkg, ["conversations"], {
      deviceTimeZone: "Asia/Shanghai",
    });
    expect(skippedProfile.profile).toBe(false);
    expect(targetStore.getProfile().form_of_address).toBe("老名字");

    // Include profile -> clears to all null
    const clearedProfile = await importLocalDataPackage(targetStore, pkg, ["profile"], {
      deviceTimeZone: "Asia/Shanghai",
    });
    expect(clearedProfile.profile).toBe(true);
    expect(targetStore.getProfile()).toEqual({
      form_of_address: null,
      gender: null,
      timezone: null,
      birthday: null,
      city: null,
    });
  });

  it("sets memory.conversation to null when exporting memories without conversations", async () => {
    const db = sourceStore.getDatabase();
    db.run(
      `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
       VALUES ('c_only', 'mano', NULL, 0, '2026-09-25T12:00:00Z', '2026-09-25T12:00:00Z')`,
    );
    db.run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at, superseded_by)
       VALUES ('mano', 'c_only', '制作人喜欢红茶', '2026-09-25T12:01:00Z', NULL)`,
    );

    const { bytes } = await exportLocalDataPackage(sourceStore, ["memories"]);
    const data = JSON.parse(new TextDecoder().decode(unzipSync(bytes)["data.json"]));
    expect(data.conversations).toBeUndefined();
    expect(data.memories[0].conversation).toBeNull();
  });

  it("serves full HTTP export-check -> GET zip -> POST import via LocalRouter and triggers silent reembedAllMemories", async () => {
    const fixedNow = new Date("2026-10-19T08:00:00.000Z");
    await sourceStore.saveProfile({
      form_of_address: "小林",
      gender: "male",
      timezone: "Asia/Shanghai",
      birthday: { month: 4, day: 25 },
      city: null,
    });
    sourceStore.getDatabase().run(
      `INSERT INTO memories (source_character_id, conversation_id, text, created_at, superseded_by)
       VALUES ('mano', NULL, '制作人喜欢喝美式咖啡', '2026-10-19T07:00:00Z', NULL)`,
    );

    const sourceRouter = createRouterHarness(sourceStore, { now: () => fixedNow });

    // 1. export-check -> 204
    const checkRes = await sourceRouter.handle(
      "/api/account/data-package/export-check?include=conversations,memories,profile",
    );
    expect(checkRes.status).toBe(204);

    // Invalid include -> 422
    const badCheck = await sourceRouter.handle(
      "/api/account/data-package/export-check?include=photos",
    );
    expect(badCheck.status).toBe(422);

    // 2. GET /api/account/data-package -> application/zip + Content-Disposition
    const exportRes = await sourceRouter.handle(
      "/api/account/data-package?include=memories,profile",
    );
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("content-type")).toBe("application/zip");
    expect(exportRes.headers.get("cache-control")).toBe("no-store");
    expect(exportRes.headers.get("content-disposition")).toBe(
      'attachment; filename="eidolon-data-package-2026-10-19.zip"',
    );
    const zipBytes = new Uint8Array(await exportRes.arrayBuffer());
    expect(await readManifest(toBlob(zipBytes))).toEqual({
      kind: "package",
      categories: ["memories", "profile"],
    });

    // 3. POST /api/account/data-package on targetRouter with Embedding configured -> triggers async reembedAllMemories
    const embedFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/embeddings")) {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return new Response(
          JSON.stringify({
            data: body.input.map((_, index) => ({ index, embedding: [0.25, 0.5, 0.75] })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const targetRouter = createRouterHarness(targetStore, {
      now: () => fixedNow,
      getEnhancementKeys: () => ({
        embedding: {
          provider: "siliconflow",
          apiKey: "sk-sf-reembed-test",
          model: "Qwen/Qwen3-Embedding-0.6B",
        },
      }),
      fetchImpl: embedFetch as unknown as typeof fetch,
    });

    const importRes = await targetRouter.handle(
      "/api/account/data-package?include=memories,profile",
      {
        method: "POST",
        headers: {
          "content-type": "application/zip",
          "x-timezone": "Asia/Shanghai",
        },
        body: toBlob(zipBytes) as unknown as BodyInit,
      },
    );
    expect(importRes.status).toBe(200);
    const imported = (await importRes.json()) as DataPackageImported;
    expect(imported).toEqual({
      conversations: 0,
      photos: 0,
      memories: 1,
      profile: true,
      skipped: [],
      cycles: 0,
      cycles_skipped: 0,
      letters: 0,
      letters_skipped: 0,
    });

    // Wait briefly for the fire-and-forget background reembedAllMemories task to finish
    await new Promise((r) => setTimeout(r, 30));
    expect(embedFetch).toHaveBeenCalledTimes(1);
    const vecRows = targetStore
      .getDatabase()
      .all<{ memory_id: number }>(`SELECT memory_id FROM memory_vectors`);
    expect(vecRows).toHaveLength(1);
  });

  it("enforces single-flight busy lock (409 busy) and Content-Length oversize refusal (413 too_large) in LocalRouter", async () => {
    const router = createRouterHarness(targetStore);

    // Oversized Content-Length header rejected immediately with 413 too_large
    const tooLargeRes = await router.handle("/api/account/data-package?include=profile", {
      method: "POST",
      headers: {
        "content-type": "application/zip",
        "content-length": String(MAX_PACKAGE_BYTES + 10),
      },
      body: new Uint8Array([1, 2, 3]) as unknown as BodyInit,
    });
    expect(tooLargeRes.status).toBe(413);
    expect(await tooLargeRes.json()).toMatchObject({ code: "too_large" });

    // Hold a slow Blob.arrayBuffer() to simulate an in-flight import holding the single-flight lock
    let releaseBody!: () => void;
    const validPkg = (await exportLocalDataPackage(sourceStore, ["profile"])).bytes;
    const slowBlob = toBlob(validPkg);
    const origArrayBuffer = slowBlob.arrayBuffer.bind(slowBlob);
    slowBlob.arrayBuffer = () =>
      new Promise<ArrayBuffer>((resolve) => {
        releaseBody = () => void origArrayBuffer().then(resolve);
      });

    const firstPromise = router.handle("/api/account/data-package?include=profile", {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: slowBlob as unknown as BodyInit,
    });

    // Concurrent export-check, GET export, and POST import all get 409 busy
    const busyCheck = await router.handle("/api/account/data-package/export-check?include=profile");
    const busyExport = await router.handle("/api/account/data-package?include=profile");
    const busyImport = await router.handle("/api/account/data-package?include=profile", {
      method: "POST",
      body: validPkg as unknown as BodyInit,
    });

    expect(busyCheck.status).toBe(409);
    expect(await busyCheck.json()).toMatchObject({ code: "busy" });
    expect(busyExport.status).toBe(409);
    expect(await busyExport.json()).toMatchObject({ code: "busy" });
    expect(busyImport.status).toBe(409);
    expect(await busyImport.json()).toMatchObject({ code: "busy" });

    releaseBody();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);

    // Lock released -> export-check succeeds with 204 again
    const afterCheck = await router.handle("/api/account/data-package/export-check?include=profile");
    expect(afterCheck.status).toBe(204);
  });

  it("round-trips photos (transcoding legacy PNG/JPEG to real WebP, rejecting corrupt data and marking pending as timeout), calls inside main tx, and letters", async () => {
    const fixedNow = new Date("2026-10-25T06:00:00.000Z");
    const pngBytes = makeValidPngBytes();
    const jpegBytes = makeValidJpegBytes();
    const corruptPngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const webpBytes = await fakeWebpBytes();

    const srcDb = sourceStore.getDatabase();
    const convId = "conv_full_media_1";
    srcDb.run(
      `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
       VALUES (?, 'mano', '拍照与通话', 0, '2026-10-01T10:00:00.000000+00:00', '2026-10-01T12:00:00.000000+00:00')`,
      [convId],
    );
    const msg1 = srcDb.run(
      `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, created_at)
       VALUES (?, 'character', NULL, 'はい、自撮りです', '给你自拍', ?, '<ja>はい、自撮りです</ja><zh>给你自拍</zh>', '2026-10-01T10:01:00.000000+00:00')`,
      [convId, JSON.stringify([{ ja: "はい、自撮りです", zh: "给你自拍" }])],
    ).lastInsertRowid;
    const msg2 = srcDb.run(
      `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, created_at)
       VALUES (?, 'character', NULL, 'もう一枚！', '再来一张！', ?, '<ja>もう一枚！</ja><zh>再来一张！</zh>', '2026-10-01T10:02:00.000000+00:00')`,
      [convId, JSON.stringify([{ ja: "もう一枚！", zh: "再来一张！" }])],
    ).lastInsertRowid;
    const msg3 = srcDb.run(
      `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, created_at)
       VALUES (?, 'character', NULL, '今撮ってます', '正在拍', ?, '<ja>今撮ってます</ja><zh>正在拍</zh>', '2026-10-01T10:03:00.000000+00:00')`,
      [convId, JSON.stringify([{ ja: "今撮ってます", zh: "正在拍" }])],
    ).lastInsertRowid;
    const msg4 = srcDb.run(
      `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, created_at)
       VALUES (?, 'character', NULL, '送れなかった', '没发出去', ?, '<ja>送れなかった</ja><zh>没发出去</zh>', '2026-10-01T10:04:00.000000+00:00')`,
      [convId, JSON.stringify([{ ja: "送れなかった", zh: "没发出去" }])],
    ).lastInsertRowid;
    const msg5 = srcDb.run(
      `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, created_at)
       VALUES (?, 'character', NULL, 'JPEG写真', 'JPEG照片', ?, '<ja>JPEG写真</ja><zh>JPEG照片</zh>', '2026-10-01T10:05:00.000000+00:00')`,
      [convId, JSON.stringify([{ ja: "JPEG写真", zh: "JPEG照片" }])],
    ).lastInsertRowid;
    const msg6 = srcDb.run(
      `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, created_at)
       VALUES (?, 'character', NULL, '壊れた画像', '坏图', ?, '<ja>壊れた画像</ja><zh>坏图</zh>', '2026-10-01T10:06:00.000000+00:00')`,
      [convId, JSON.stringify([{ ja: "壊れた画像", zh: "坏图" }])],
    ).lastInsertRowid;

    // 6 photos: ready WebP, ready valid PNG, pending->timeout, failed(own_key_failed), ready valid JPEG, ready corrupt truncated PNG->timeout
    srcDb.run(
      `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, status, reason, image_blob, created_at, updated_at)
       VALUES ('src_webp_photo_1', ?, ?, 'mano', 'shot: selfie', 'ready', NULL, ?, '2026-10-01T10:01:00.000000+00:00', '2026-10-01T10:01:15.000000+00:00'),
              ('src_png_photo_2', ?, ?, 'mano', 'shot: other', 'ready', NULL, ?, '2026-10-01T10:02:00.000000+00:00', '2026-10-01T10:02:15.000000+00:00'),
              ('src_pending_photo_3', ?, ?, 'mano', 'shot: selfie', 'pending', NULL, NULL, '2026-10-01T10:03:00.000000+00:00', '2026-10-01T10:03:00.000000+00:00'),
              ('src_failed_photo_4', ?, ?, 'mano', 'shot: selfie', 'failed', 'own_key_failed', NULL, '2026-10-01T10:04:00.000000+00:00', '2026-10-01T10:04:10.000000+00:00'),
              ('src_jpeg_photo_5', ?, ?, 'mano', 'shot: other', 'ready', NULL, ?, '2026-10-01T10:05:00.000000+00:00', '2026-10-01T10:05:15.000000+00:00'),
              ('src_corrupt_photo_6', ?, ?, 'mano', 'shot: other', 'ready', NULL, ?, '2026-10-01T10:06:00.000000+00:00', '2026-10-01T10:06:15.000000+00:00')`,
      [
        convId, msg1, webpBytes,
        convId, msg2, pngBytes,
        convId, msg3,
        convId, msg4,
        convId, msg5, jpegBytes,
        convId, msg6, corruptPngBytes,
      ],
    );

    // 2 calls bound to this conversation
    await sourceStore.recordCallSession("mano", 76, "2026-10-01T11:00:00.000000+00:00", convId);
    await sourceStore.recordCallSession("mano", 185, "2026-10-01T11:30:00.000000+00:00", convId);

    // 2 letters: one known character (mano), one unknown character (ghost_idol -> skipped on import)
    srcDb.run(
      `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
       VALUES ('mano', '["close","her_birthday"]', '2026-04-25', '2026-04-25T04:00:00.000000+00:00', '[softly] プロデューサーさんへ', ?, NULL, NULL),
              ('ghost_idol', '["anniversary"]', '2026-05-01', '2026-05-01T04:00:00.000000+00:00', 'プロデューサーさんへ', ?, NULL, NULL)`,
      [
        JSON.stringify([{ ja: "[smiling] ありがとうございます。", zh: "非常感谢。" }]),
        JSON.stringify([{ ja: "またね。", zh: "再见。" }]),
      ],
    );

    await expect(exportLocalDataPackage(sourceStore, ["conversations", "photos"])).rejects.toMatchObject({ status: 422 });
    sourceStore.getDatabase().run("UPDATE photos SET status = 'failed', reason = 'timeout' WHERE id = 'src_corrupt_photo_6'");
    const exported = await exportLocalDataPackage(
      sourceStore,
      ["conversations", "photos", "letters"],
      fixedNow,
    );

    // Inspect ZIP entries: legacy PNG & JPEG are transcoded to genuine WebP; corrupt PNG is NEVER written into ZIP
    const zipEntries = unzipSync(exported.bytes);
    expect(Object.keys(zipEntries)).toEqual([
      "manifest.json",
      "photos/src_webp_photo_1.webp",
      "photos/src_png_photo_2.webp",
      "photos/src_jpeg_photo_5.webp",
      "data.json",
    ]);
    for (const key of [
      "photos/src_webp_photo_1.webp",
      "photos/src_png_photo_2.webp",
      "photos/src_jpeg_photo_5.webp",
    ]) {
      expect(detectImageMime(zipEntries[key])).toBe("image/webp");
      expect(await isValidWebpBytes(zipEntries[key])).toBe(true);
    }
    const manifest = JSON.parse(new TextDecoder().decode(zipEntries["manifest.json"]));
    expect(manifest.counts).toEqual({
      conversations: 1,
      photos: 3,
      letters: 2,
    });
    const exportedData = JSON.parse(new TextDecoder().decode(zipEntries["data.json"]));
    expect(exportedData.conversations[0].calls).toEqual([
      { connected_at: "2026-10-01T11:00:00.000000+00:00", duration_s: 76 },
      { connected_at: "2026-10-01T11:30:00.000000+00:00", duration_s: 185 },
    ]);
    expect(exportedData.conversations[0].messages[0].photo.status).toBe("ready");
    expect(exportedData.conversations[0].messages[1].photo.status).toBe("ready");
    expect(exportedData.conversations[0].messages[2].photo).toMatchObject({
      status: "failed",
      reason: "timeout",
    });
    expect(exportedData.conversations[0].messages[3].photo).toMatchObject({
      status: "failed",
      reason: "own_key_failed",
    });
    expect(exportedData.conversations[0].messages[4].photo.status).toBe("ready");
    expect(exportedData.conversations[0].messages[5].photo).toMatchObject({
      status: "failed",
      reason: "timeout",
    });
    expect(exportedData.letters).toHaveLength(2);
    expect(exportedData.letters[0].character_name).toBe("櫻木真乃");
    expect(exportedData.letters[1].character_name).toBeNull();

    // Import into clean targetStore (calls MUST be persisted inside the main write transaction, never via insertImportedCallSession)
    const callInsertSpy = vi.spyOn(targetStore, "insertImportedCallSession");
    const firstImport = await importLocalDataPackage(
      targetStore,
      exported.bytes,
      ["conversations", "photos", "letters"],
      { deviceTimeZone: "Asia/Shanghai", now: fixedNow },
    );

    expect(firstImport).toEqual({
      conversations: 1,
      photos: 3,
      memories: 0,
      profile: false,
      skipped: [],
      cycles: 0,
      cycles_skipped: 0,
      letters: 1,
      letters_skipped: 1,
    });
    expect(callInsertSpy).not.toHaveBeenCalled();

    // Verify imported conversation's calls via listCallsForConversation
    const newConvId = targetStore.listConversations("mano")[0].id;
    expect(targetStore.listCallsForConversation(newConvId)).toEqual([
      { connected_at: "2026-10-01T11:00:00.000000+00:00", duration_s: 76 },
      { connected_at: "2026-10-01T11:30:00.000000+00:00", duration_s: 185 },
    ]);

    // Verify all 6 photo metadata rows persisted with new IDs & genuine WebP blobs on ready ones
    const tgtPhotos = targetStore.getDatabase().all<{
      id: string;
      conversation_id: string;
      message_id: number;
      status: string;
      reason: string | null;
      image_blob: Uint8Array | null;
    }>(`SELECT id, conversation_id, message_id, status, reason, image_blob FROM photos ORDER BY rowid ASC`);
    expect(tgtPhotos).toHaveLength(6);
    expect(tgtPhotos.every((p) => p.conversation_id === newConvId)).toBe(true);
    expect(tgtPhotos[0].id).not.toBe("src_webp_photo_1");
    expect(new Uint8Array(tgtPhotos[0].image_blob!)).toEqual(webpBytes);
    expect(tgtPhotos[1].id).not.toBe("src_png_photo_2");
    expect(detectImageMime(new Uint8Array(tgtPhotos[1].image_blob!))).toBe("image/webp");
    expect(await isValidWebpBytes(new Uint8Array(tgtPhotos[1].image_blob!))).toBe(true);
    expect(tgtPhotos[2]).toMatchObject({ status: "failed", reason: "timeout", image_blob: null });
    expect(tgtPhotos[3]).toMatchObject({ status: "failed", reason: "own_key_failed", image_blob: null });
    expect(tgtPhotos[4].id).not.toBe("src_jpeg_photo_5");
    expect(detectImageMime(new Uint8Array(tgtPhotos[4].image_blob!))).toBe("image/webp");
    expect(await isValidWebpBytes(new Uint8Array(tgtPhotos[4].image_blob!))).toBe(true);
    expect(tgtPhotos[5]).toMatchObject({ status: "failed", reason: "timeout", image_blob: null });

    // Verify imported letter marked read & popped
    const tgtLetters = targetStore.getDatabase().all<{
      character_id: string;
      occasions_json: string;
      day: string;
      salutation: string;
      paragraphs_json: string;
      read_at: string | null;
      popped_at: string | null;
    }>(`SELECT character_id, occasions_json, day, salutation, paragraphs_json, read_at, popped_at FROM letters`);
    expect(tgtLetters).toHaveLength(1);
    expect(JSON.parse(tgtLetters[0].occasions_json)).toEqual(["close", "her_birthday"]);
    expect(tgtLetters[0].read_at).toBe("2026-10-25T06:00:00.000000+00:00");
    expect(tgtLetters[0].popped_at).toBe("2026-10-25T06:00:00.000000+00:00");

    // Re-importing the exact same package is 100% idempotent (0 new convs, 0 photos, 0 letters)
    const secondImport = await importLocalDataPackage(
      targetStore,
      exported.bytes,
      ["conversations", "photos", "letters"],
      { deviceTimeZone: "Asia/Shanghai", now: fixedNow },
    );
    expect(secondImport).toEqual({
      conversations: 0,
      photos: 0,
      memories: 0,
      profile: false,
      skipped: [],
      cycles: 0,
      cycles_skipped: 0,
      letters: 0,
      letters_skipped: 1,
    });
    expect(targetStore.listCallsForConversation(newConvId)).toHaveLength(2);
    expect(targetStore.getDatabase().all(`SELECT id FROM photos`)).toHaveLength(6);

    // Optional exportLetters / importLetters delegates work when provided
    const customExport = await exportLocalDataPackage(sourceStore, ["letters"], fixedNow, {
      exportLetters: () => [
        {
          character_id: "kogane",
          character_name: "月岡恋鐘",
          occasions: ["close"],
          day: "2026-08-08",
          written_at: "2026-08-08T04:00:00.000000+00:00",
          salutation: "プロデューサーへ",
          paragraphs: [{ ja: "ばっちり！", zh: "没问题！" }],
        },
      ],
    });
    const importDelegate = vi.fn(() => ({ letters: 1, letters_skipped: 0 }));
    const delegatedImport = await importLocalDataPackage(
      targetStore,
      customExport.bytes,
      ["letters"],
      { deviceTimeZone: "Asia/Shanghai", now: fixedNow, importLetters: importDelegate },
    );
    expect(importDelegate).toHaveBeenCalledTimes(1);
    expect(delegatedImport.letters).toBe(1);
  });

  it("omits photo persistence when importing a package with photos unchecked", async () => {
    const conv = await sourceStore.createConversation("mano");
    const { replyMessage } = await sourceStore.appendTurnMessages(conv.id, {
      userText: "拍张照",
      reply: {
        ja: "はい",
        zh: "好",
        segments: [{ ja: "はい", zh: "好" }],
        rawContent: "<ja>はい</ja><zh>好</zh>",
      },
    });
    sourceStore.getDatabase().run(
      `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, status, reason, image_blob, created_at, updated_at)
       VALUES ('p_opt_out_1', ?, ?, 'mano', 'shot: selfie', 'ready', NULL, ?, '2026-10-01T10:00:00Z', '2026-10-01T10:00:05Z')`,
      [conv.id, replyMessage.id, await fakeWebpBytes()],
    );

    const exported = await exportLocalDataPackage(sourceStore, ["conversations", "photos"]);
    const imported = await importLocalDataPackage(targetStore, exported.bytes, ["conversations"], {
      deviceTimeZone: "Asia/Shanghai",
    });
    expect(imported.conversations).toBe(1);
    expect(imported.photos).toBe(0);
    expect(targetStore.getDatabase().all(`SELECT id FROM photos`)).toHaveLength(0);
  });

  it("rejects mislabeled photos in strict mode and recovers legacy mobile PNGs when enabled", async () => {
    const photoId = "png_disguised_as_webp_001";
    const disguisedPkg = makePackageZip(
      {
        format: 5,
        exported_at: "2026-10-19T08:00:00.000000+00:00",
        categories: ["conversations", "photos"],
        counts: { conversations: 1, photos: 1 },
      },
      {
        conversations: [
          {
            id: "conv_bad_photo",
            character_id: "mano",
            character_name: "櫻木真乃",
            created_at: "2026-09-25T12:00:00.000000+00:00",
            title: null,
            messages: [
              {
                role: "character",
                text: null,
                ja: "はい",
                zh: "好",
                segments: [{ ja: "はい", zh: "好" }],
                created_at: "2026-09-25T12:00:03.000000+00:00",
                affinity: null,
                hurt: null,
                out_of_line: null,
                photo: {
                  id: photoId,
                  tag: "shot: selfie",
                  status: "ready",
                  reason: null,
                  created_at: "2026-09-25T12:00:03.000000+00:00",
                  updated_at: "2026-09-25T12:00:20.000000+00:00",
                },
              },
            ],
            events: [],
            calls: [],
            reach_outs: [],
          },
        ],
      },
      {
        [`photos/${photoId}.webp`]: [makeValidPngBytes(), 0],
      },
    );

    await expect(
      importLocalDataPackage(targetStore, disguisedPkg, ["conversations", "photos"], {
        deviceTimeZone: "Asia/Shanghai",
      }),
    ).rejects.toMatchObject({ status: 422, code: "broken" });
    const files = unzipSync(disguisedPkg);
    const damaged = await fakeWebpBytes();
    damaged.fill(0, 25);
    files[`photos/${photoId}.webp`] = damaged.slice();
    await expect(importLocalDataPackage(targetStore, zipSync(files, { level: 0 }), ["conversations"], {
      deviceTimeZone: "Asia/Shanghai", allowLegacyMobilePhotos: true,
    })).rejects.toMatchObject({ code: "broken" });
    expect(targetStore.listConversations("mano")).toHaveLength(0);
    const recovered = await importLocalDataPackage(targetStore, disguisedPkg, ["conversations", "photos"], {
      deviceTimeZone: "Asia/Shanghai", allowLegacyMobilePhotos: true,
    });
    expect(recovered.photos).toBe(1);
    const saved = targetStore.getDatabase().get<{ image_blob: Uint8Array }>("SELECT image_blob FROM photos");
    expect(await isValidWebpBytes(saved!.image_blob)).toBe(true);
  });

  it("rolls back both conversations and imported calls atomically when a call or subsequent write fails", async () => {
    targetStore.getDatabase().exec(`
      CREATE TRIGGER fail_on_call_insert
      BEFORE INSERT ON local_call_log
      BEGIN
        SELECT RAISE(ABORT, 'simulated call log failure');
      END;
    `);

    const pkg = makePackageZip(
      {
        format: 5,
        exported_at: "2026-10-19T08:00:00.000000+00:00",
        categories: ["conversations"],
        counts: { conversations: 1 },
      },
      {
        conversations: [
          {
            id: "c_call_atomic",
            character_id: "mano",
            character_name: "櫻木真乃",
            created_at: "2026-09-25T12:00:00.000000+00:00",
            title: "通话原子测试",
            messages: [
              {
                role: "user",
                text: "打个电话吧",
                ja: null,
                zh: null,
                segments: [],
                created_at: "2026-09-25T12:00:01.000000+00:00",
                affinity: null,
                hurt: null,
                out_of_line: null,
              },
            ],
            events: [],
            calls: [{ connected_at: "2026-09-25T12:05:00.000000+00:00", duration_s: 95 }],
            reach_outs: [],
          },
        ],
      },
    );

    await expect(
      importLocalDataPackage(targetStore, pkg, ["conversations"], {
        deviceTimeZone: "Asia/Shanghai",
      }),
    ).rejects.toThrow(/simulated call log failure/);

    // Neither conversation, message, nor call row may survive the rollback
    expect(targetStore.listConversations("mano")).toHaveLength(0);
    expect(targetStore.getDatabase().all(`SELECT * FROM messages`)).toHaveLength(0);
    expect(targetStore.getDatabase().all(`SELECT * FROM local_call_log`)).toHaveLength(0);
  });

  it("deduplicates letters by (character_id, written_at) instant rather than (character_id, day)", async () => {
    const fixedNow = new Date("2026-10-25T06:00:00.000Z");

    // Pre-seed one letter using JS `.000Z` format on 2026-04-25
    targetStore.getDatabase().run(
      `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
       VALUES ('mano', '["close"]', '2026-04-25', '2026-04-25T04:00:00.000Z', 'プロデューサーさんへ', '[{"ja":"一通目","zh":"第一封"}]', '2026-04-25T05:00:00Z', '2026-04-25T05:00:00Z')`,
    );

    // Package carries 3 letters for mano on the SAME day `2026-04-25`:
    //  1. 04:00:00.000000+00:00 -> exact same instant as existing `.000Z` -> deduplicated!
    //  2. 12:00:00+08:00        -> also 04:00:00Z -> deduplicated!
    //  3. 12:30:00.000000+00:00 -> distinct written_at on the same day -> MUST be imported!
    const pkg = makePackageZip(
      {
        format: 5,
        exported_at: "2026-10-19T08:00:00.000000+00:00",
        categories: ["letters"],
        counts: { letters: 3 },
      },
      {
        letters: [
          {
            character_id: "mano",
            character_name: "櫻木真乃",
            occasions: ["close"],
            day: "2026-04-25",
            written_at: "2026-04-25T04:00:00.000000+00:00",
            salutation: "プロデューサーさんへ",
            paragraphs: [{ ja: "一通目", zh: "第一封" }],
          },
          {
            character_id: "mano",
            character_name: "櫻木真乃",
            occasions: ["close"],
            day: "2026-04-25",
            written_at: "2026-04-25T12:00:00+08:00",
            salutation: "プロデューサーさんへ",
            paragraphs: [{ ja: "一通目（別表記）", zh: "第一封（不同时区格式）" }],
          },
          {
            character_id: "mano",
            character_name: "櫻木真乃",
            occasions: ["her_birthday"],
            day: "2026-04-25",
            written_at: "2026-04-25T12:30:00.000000+00:00",
            salutation: "プロデューサーさんへ",
            paragraphs: [{ ja: "二通目です！", zh: "这是同一天的第二封！" }],
          },
        ],
      },
    );

    const first = await importLocalDataPackage(targetStore, pkg, ["letters"], {
      deviceTimeZone: "Asia/Shanghai",
      now: fixedNow,
    });
    expect(first.letters).toBe(1);
    expect(first.letters_skipped).toBe(0);

    const rows = targetStore.getDatabase().all<{
      day: string;
      written_at: string;
      occasions_json: string;
    }>(`SELECT day, written_at, occasions_json FROM letters WHERE character_id = 'mano' ORDER BY id ASC`);
    expect(rows).toHaveLength(2);
    expect(rows[0].written_at).toBe("2026-04-25T04:00:00.000Z");
    expect(rows[1].written_at).toBe("2026-04-25T12:30:00.000000+00:00");
    expect(JSON.parse(rows[1].occasions_json)).toEqual(["her_birthday"]);

    // Repeating import adds 0
    const repeat = await importLocalDataPackage(targetStore, pkg, ["letters"], {
      deviceTimeZone: "Asia/Shanghai",
      now: fixedNow,
    });
    expect(repeat.letters).toBe(0);
  });

  it.runIf(HAS_UPSTREAM_PYTHON)(
    "exports a FORMAT 5 package with transcoded PNG/JPEG photos & same-day letters that passes upstream Python data_package._read() with 0 BrokenPackage errors",
    async () => {
      const fixedNow = new Date("2026-10-25T06:00:00.000Z");
      await sourceStore.saveProfile({
        form_of_address: "小林",
        gender: "female",
        timezone: "Asia/Tokyo",
        birthday: { month: 2, day: 29 },
        city: {
          name: "渋谷",
          adm2: "東京",
          adm1: "東京都",
          country: "日本",
          latitude: 35.6595,
          longitude: 139.7004,
        },
      });

      const db = sourceStore.getDatabase();
      const convId = "conv_upstream_interop_1";
      db.run(
        `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
         VALUES (?, 'mano', '跨端互通验证', 0, '2026-10-01T10:00:00.000000+00:00', '2026-10-01T12:00:00.000000+00:00')`,
        [convId],
      );
      const m1 = db.run(
        `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, created_at)
         VALUES (?, 'character', NULL, 'PNG写真', 'PNG照片', ?, '<ja>PNG写真</ja><zh>PNG照片</zh>', '2026-10-01T10:01:00.000000+00:00')`,
        [convId, JSON.stringify([{ ja: "PNG写真", zh: "PNG照片" }])],
      ).lastInsertRowid;
      const m2 = db.run(
        `INSERT INTO messages (conversation_id, role, text, ja, zh, segments_json, raw_content, created_at)
         VALUES (?, 'character', NULL, 'JPEG写真', 'JPEG照片', ?, '<ja>JPEG写真</ja><zh>JPEG照片</zh>', '2026-10-01T10:02:00.000000+00:00')`,
        [convId, JSON.stringify([{ ja: "JPEG写真", zh: "JPEG照片" }])],
      ).lastInsertRowid;
      db.run(
        `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, status, reason, image_blob, created_at, updated_at)
         VALUES ('interop_png_1', ?, ?, 'mano', 'shot: selfie', 'ready', NULL, ?, '2026-10-01T10:01:00.000000+00:00', '2026-10-01T10:01:10.000000+00:00'),
                ('interop_jpeg_2', ?, ?, 'mano', 'shot: other', 'ready', NULL, ?, '2026-10-01T10:02:00.000000+00:00', '2026-10-01T10:02:10.000000+00:00')`,
        [convId, m1, makeValidPngBytes(), convId, m2, makeValidJpegBytes()],
      );
      await sourceStore.recordCallSession("mano", 120, "2026-10-01T11:00:00.000000+00:00", convId);
      db.run(
        `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
         VALUES ('mano', '["close"]', '2026-04-25', '2026-04-25T04:00:00.000000+00:00', 'プロデューサーさんへ', '[{"ja":"一通目","zh":"第一封"}]', NULL, NULL),
                ('mano', '["her_birthday"]', '2026-04-25', '2026-04-25T12:00:00.000000+00:00', 'プロデューサーさんへ', '[{"ja":"二通目","zh":"第二封"}]', NULL, NULL)`,
      );

      const exported = await exportLocalDataPackage(
        sourceStore,
        [...DATA_PACKAGE_CATEGORIES],
        fixedNow,
      );

      const pyScript = `
import io, json, sys, zipfile
from PIL import Image
sys.path.insert(0, ${JSON.stringify(UPSTREAM_BACKEND_SRC)})
from eidolon import data_package

raw_zip = sys.stdin.buffer.read()
with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
    manifest, data, pictures = data_package._read(zf)

photo_info = {}
for pid, blob in pictures.items():
    with Image.open(io.BytesIO(blob), formats=["WEBP"]) as img:
        img.load()
        photo_info[pid] = {"format": img.format, "size": list(img.size)}

print(json.dumps({
    "format": manifest.format,
    "categories": list(manifest.categories),
    "conversations": len(data.conversations or []),
    "calls": len((data.conversations or [None])[0].calls),
    "letters": len(data.letters or []),
    "pictures": photo_info,
}))
`;
      const out = execFileSync(UPSTREAM_PYTHON, ["-c", pyScript], {
        input: Buffer.from(exported.bytes),
        encoding: "utf8",
      });
      const parsed = JSON.parse(out) as {
        format: number;
        categories: string[];
        conversations: number;
        calls: number;
        letters: number;
        pictures: Record<string, { format: string; size: number[] }>;
      };
      expect(parsed.format).toBe(5);
      expect(parsed.conversations).toBe(1);
      expect(parsed.calls).toBe(1);
      expect(parsed.letters).toBe(2);
      expect(parsed.pictures).toEqual({
        interop_png_1: { format: "WEBP", size: [2, 2] },
        interop_jpeg_2: { format: "WEBP", size: [4, 4] },
      });
    },
  );
});
