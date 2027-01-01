import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import type { SqlDatabase } from "@mobile/engine/db/types";

// ---------------------------------------------------------------------------
// Realistic Node-backed mocks for `expo-file-system` & `expo-sqlite`
// Faithfully reproduces `File.move()` mutating `this.uri` in place!
// ---------------------------------------------------------------------------

interface FsHooks {
  onBeforeMove?: (fromPath: string, toPath: string) => void;
  onBeforeWriteSync?: (filePath: string, data: Uint8Array) => void;
}

const mockState = vi.hoisted(() => {
  return {
    documentRoot: "",
    hooks: {} as FsHooks,
  };
});

function toFsPath(uriOrPath: string): string {
  if (uriOrPath.startsWith("file://")) {
    const raw = decodeURIComponent(uriOrPath.slice("file://".length));
    // Strip leading slash before Windows drive letter (`/C:/...` -> `C:/...`).
    if (/^\/[A-Za-z]:\//.test(raw)) {
      return raw.slice(1);
    }
    return raw;
  }
  return uriOrPath;
}

function toFileUri(fsPath: string): string {
  const normalized = path.resolve(fsPath).replace(/\\/g, "/");
  return normalized.startsWith("/") ? `file://${normalized}` : `file:///${normalized}`;
}

vi.mock("expo-file-system", () => {
  const FileMode = {
    ReadWrite: "rw",
    ReadOnly: "r",
    WriteOnly: "w",
    Append: "wa",
    Truncate: "wt",
  } as const;

  class MockFileHandle {
    private fd: number | null;
    private pos = 0;
    private readonly fsPath: string;

    constructor(fsPath: string, mode: string) {
      this.fsPath = fsPath;
      const flags =
        mode === FileMode.ReadOnly
          ? "r"
          : mode === FileMode.Append
            ? "a"
            : mode === FileMode.Truncate || mode === FileMode.WriteOnly
              ? "w"
              : "r+";
      this.fd = fs.openSync(fsPath, flags);
    }

    get offset(): number | null {
      return this.fd === null ? null : this.pos;
    }

    set offset(value: number | null) {
      if (this.fd !== null && typeof value === "number" && value >= 0) {
        this.pos = value;
      }
    }

    readBytesSync(length: number): Uint8Array {
      if (this.fd === null) throw new Error("Handle closed");
      const buf = new Uint8Array(length);
      const n = fs.readSync(this.fd, buf, 0, length, this.pos);
      this.pos += n;
      return buf.subarray(0, n);
    }

    async readBytes(length: number): Promise<Uint8Array> {
      return this.readBytesSync(length);
    }

    writeBytesSync(bytes: Uint8Array): void {
      if (this.fd === null) throw new Error("Handle closed");
      mockState.hooks.onBeforeWriteSync?.(this.fsPath, bytes);
      const written = fs.writeSync(this.fd, bytes, 0, bytes.byteLength, this.pos);
      this.pos += written;
    }

    close(): void {
      if (this.fd !== null) {
        fs.closeSync(this.fd);
        this.fd = null;
      }
    }
  }

  function joinUris(parts: Array<string | { uri: string }>): string {
    const segs = parts.map((p) => (typeof p === "string" ? p : toFsPath(p.uri)));
    const first = toFsPath(segs[0] ?? "");
    return toFileUri(path.join(first, ...segs.slice(1)));
  }

  class MockDirectory {
    uri: string;

    constructor(...uris: Array<string | { uri: string }>) {
      this.uri = joinUris(uris);
    }

    get name(): string {
      return path.basename(toFsPath(this.uri));
    }

    get exists(): boolean {
      const p = toFsPath(this.uri);
      return fs.existsSync(p) && fs.statSync(p).isDirectory();
    }

    create(opts?: { intermediates?: boolean; idempotent?: boolean }): void {
      fs.mkdirSync(toFsPath(this.uri), { recursive: Boolean(opts?.intermediates) });
    }

    delete(): void {
      fs.rmSync(toFsPath(this.uri), { recursive: true, force: true });
    }

    list(): Array<MockDirectory | MockFile> {
      const p = toFsPath(this.uri);
      return fs.readdirSync(p, { withFileTypes: true }).map((entry) => {
        const childPath = path.join(p, entry.name);
        return entry.isDirectory() ? new MockDirectory(childPath) : new MockFile(childPath);
      });
    }
  }

  class MockFile {
    uri: string;

    constructor(...uris: Array<string | { uri: string }>) {
      this.uri = joinUris(uris);
    }

    get name(): string {
      return path.basename(toFsPath(this.uri));
    }

    get exists(): boolean {
      const p = toFsPath(this.uri);
      return fs.existsSync(p) && fs.statSync(p).isFile();
    }

    get size(): number {
      const p = toFsPath(this.uri);
      return fs.existsSync(p) ? fs.statSync(p).size : 0;
    }

    create(opts?: { intermediates?: boolean; overwrite?: boolean }): void {
      const p = toFsPath(this.uri);
      if (opts?.intermediates) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
      }
      if (!fs.existsSync(p) || opts?.overwrite) {
        fs.writeFileSync(p, new Uint8Array(0));
      }
    }

    delete(): void {
      fs.rmSync(toFsPath(this.uri), { force: true });
    }

    open(mode: string = FileMode.ReadWrite): MockFileHandle {
      return new MockFileHandle(toFsPath(this.uri), mode);
    }

    textSync(): string {
      return fs.readFileSync(toFsPath(this.uri), "utf8");
    }

    writeSync(content: string | Uint8Array): void {
      const p = toFsPath(this.uri);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }

    async write(content: string | Uint8Array, opts?: { append?: boolean }): Promise<void> {
      const p = toFsPath(this.uri);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (opts?.append) {
        fs.appendFileSync(p, content);
      } else {
        fs.writeFileSync(p, content);
      }
    }

    async bytes(): Promise<Uint8Array> {
      return new Uint8Array(fs.readFileSync(toFsPath(this.uri)));
    }

    async copy(dest: MockFile, opts?: { overwrite?: boolean }): Promise<void> {
      const src = toFsPath(this.uri);
      const dst = toFsPath(dest.uri);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (!opts?.overwrite && fs.existsSync(dst)) {
        throw new Error(`Destination exists: ${dst}`);
      }
      fs.copyFileSync(src, dst);
    }

    moveSync(dest: MockFile, opts?: { overwrite?: boolean }): void {
      const src = toFsPath(this.uri);
      const dst = toFsPath(dest.uri);
      mockState.hooks.onBeforeMove?.(src, dst);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (!opts?.overwrite && fs.existsSync(dst)) {
        throw new Error(`Destination exists: ${dst}`);
      }
      if (opts?.overwrite && fs.existsSync(dst)) {
        fs.rmSync(dst, { force: true });
      }
      fs.renameSync(src, dst);
      // Faithfully mimic expo-file-system updating `this.uri` in place on move!
      this.uri = dest.uri;
    }

    async move(dest: MockFile, opts?: { overwrite?: boolean }): Promise<void> {
      this.moveSync(dest, opts);
    }
  }

  return {
    Directory: MockDirectory,
    File: MockFile,
    FileMode,
    Paths: {
      get document() {
        return new MockDirectory(mockState.documentRoot);
      },
    },
  };
});

vi.mock("expo-sqlite", () => {
  return {
    openDatabaseSync(filename: string, _opts: unknown, directoryPath?: string) {
      const normalizedDir = directoryPath ? toFsPath(`file://${directoryPath}`) : mockState.documentRoot;
      const fullPath = path.join(normalizedDir, filename);
      const db: SqlDatabase = openNodeSqlite(fullPath);
      return {
        execSync: (sql: string) => db.exec(sql),
        runSync: (sql: string, params?: unknown[]) => {
          const res = db.run(sql, params as never);
          return { changes: res.changes, lastInsertRowId: res.lastInsertRowid };
        },
        getFirstSync: <T extends Record<string, unknown>>(sql: string, params?: unknown[]) =>
          db.get<T>(sql, params as never),
        getAllSync: <T extends Record<string, unknown>>(sql: string, params?: unknown[]) =>
          db.all<T>(sql, params as never),
        withTransactionSync: (fn: () => void) => db.transaction(fn),
        closeSync: () => db.close(),
      };
    },
  };
});

import { createNativeLocalPackStore } from "@mobile/adapters/localPacks.native";

function createStoriesSqliteBytes(tmpDir: string, tag: string, episodeCount = 1): Uint8Array {
  const filePath = path.join(tmpDir, `gen-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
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
    `);
    for (let i = 0; i < episodeCount; i += 1) {
      const epId = `ep_${tag}_${i}`;
      db.run(
        `INSERT INTO episodes (id, category, source, title, imported_from, imported_at)
         VALUES (?, 'WING', ?, ?, 'csv', '2026-01-01T00:00:00Z')`,
        [epId, `source_${tag}`, `title_${tag}_${i}`],
      );
      db.run(`INSERT INTO episode_cast (episode_id, character_id) VALUES (?, 'mano')`, [epId]);
      db.run(
        `INSERT INTO episode_passages (episode_id, seq, text, model, embedding)
         VALUES (?, 0, ?, '', ?)`,
        [epId, `passage_${tag}_${i}`, new Uint8Array(0)],
      );
    }
  } finally {
    db.close();
  }
  return new Uint8Array(fs.readFileSync(filePath));
}

function listAllFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

async function uploadBytes(
  store: ReturnType<typeof createNativeLocalPackStore>,
  filename: string,
  bytes: Uint8Array,
) {
  const { uploadId } = await store.startUpload({ filename, totalBytes: bytes.byteLength });
  await store.appendUploadChunk(uploadId, bytes);
  return store.commitUpload(uploadId);
}

describe("localPacks.native installation atomicity & rollback consistency", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "eidolon-native-packs-"));
    mockState.documentRoot = path.join(workDir, "doc");
    fs.mkdirSync(mockState.documentRoot, { recursive: true });
    mockState.hooks = {};
  });

  afterEach(() => {
    mockState.hooks = {};
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("replaces stories.sqlite safely via backup and rolls back intact if move fails", async () => {
    const store = createNativeLocalPackStore();
    try {
      const v1Bytes = createStoriesSqliteBytes(workDir, "v1", 1);
      const res1 = await uploadBytes(store, "stories-v1.sqlite", v1Bytes);
      expect(res1.status.stories.installed).toBe(true);
      expect(res1.status.stories.episodeCount).toBe(1);

      const storiesDir = path.join(mockState.documentRoot, "eidolon-packs", "stories");
      expect(fs.existsSync(path.join(storiesDir, "stories.sqlite"))).toBe(true);
      expect(fs.existsSync(path.join(storiesDir, "stories.sqlite.bak"))).toBe(false);

      // Inject a move failure specifically when moving the new v2 staged DB into stories.sqlite.
      const v2Bytes = createStoriesSqliteBytes(workDir, "v2", 3);
      mockState.hooks.onBeforeMove = (fromPath, toPath) => {
        if (fromPath.endsWith(".part") && toPath.endsWith("stories.sqlite")) {
          throw new Error("simulated ENOSPC during stories.sqlite move");
        }
      };

      await expect(uploadBytes(store, "stories-v2.sqlite", v2Bytes)).rejects.toThrow(
        "simulated ENOSPC",
      );

      // Rollback must have restored the original v1 database intact and removed .bak.
      expect(fs.existsSync(path.join(storiesDir, "stories.sqlite"))).toBe(true);
      expect(fs.existsSync(path.join(storiesDir, "stories.sqlite.bak"))).toBe(false);
      const dbAfterRollback = store.getStoryDatabase();
      expect(dbAfterRollback).not.toBeNull();
      const row = dbAfterRollback!.get<{ id: string }>(`SELECT id FROM episodes LIMIT 1`);
      expect(row?.id).toBe("ep_v1_0");

      // Clearing the failure hook allows v2 to replace v1 cleanly.
      mockState.hooks = {};
      const res2 = await uploadBytes(store, "stories-v2.sqlite", v2Bytes);
      expect(res2.status.stories.installed).toBe(true);
      expect(res2.status.stories.episodeCount).toBe(3);
      expect(fs.existsSync(path.join(storiesDir, "stories.sqlite.bak"))).toBe(false);
    } finally {
      store.close();
    }
  });

  it("recovers stories.sqlite.bak on startup if a previous install crashed mid-swap", () => {
    const storiesDir = path.join(mockState.documentRoot, "eidolon-packs", "stories");
    fs.mkdirSync(storiesDir, { recursive: true });
    const bakBytes = createStoriesSqliteBytes(workDir, "recovered", 2);
    fs.writeFileSync(path.join(storiesDir, "stories.sqlite.bak"), bakBytes);

    const store = createNativeLocalPackStore();
    try {
      expect(store.getStatus().stories.installed).toBe(true);
      expect(store.getStatus().stories.episodeCount).toBe(2);
      expect(fs.existsSync(path.join(storiesDir, "stories.sqlite"))).toBe(true);
      expect(fs.existsSync(path.join(storiesDir, "stories.sqlite.bak"))).toBe(false);
    } finally {
      store.close();
    }
  });

  it("keeps existing production assets intact and cleans all .installing temp files when ZIP extraction fails mid-way", async () => {
    const encoder = new TextEncoder();
    const store = createNativeLocalPackStore();
    try {
      // 1. Install a valid v1 stand pack.
      const v1Zip = zipSync({
        "outfits/1.json": encoder.encode('{"version":1}'),
        "spine/idols/1040010010/data.json": encoder.encode('{"skeleton":"v1"}'),
      });
      const res1 = await uploadBytes(store, "stand-v1.zip", v1Zip);
      expect(res1.status.stand.installed).toBe(true);
      expect(res1.status.stand.fileCount).toBe(2);

      // 2. Attempt an update ZIP whose 2nd file write throws (simulating disk full mid-archive).
      const v2Zip = zipSync({
        "outfits/1.json": encoder.encode('{"version":2}'),
        "spine/idols/1040010010/data.json": encoder.encode('{"skeleton":"v2-corrupted"}'),
        "spine/idols/1040010010/extra.png": new Uint8Array([1, 2, 3, 4]),
      });
      let writeCalls = 0;
      mockState.hooks.onBeforeWriteSync = (filePath) => {
        if (filePath.endsWith(".installing")) {
          writeCalls += 1;
          if (writeCalls === 2) {
            throw new Error("simulated ENOSPC on 2nd entry");
          }
        }
      };

      await expect(uploadBytes(store, "stand-v2.zip", v2Zip)).rejects.toThrow(
        "simulated ENOSPC on 2nd entry",
      );

      // Production files must remain 100% untouched v1, new file must not exist, zero .installing leftovers.
      const outfit = await store.readFile("outfits/1.json");
      expect(new TextDecoder().decode(outfit!.bytes)).toBe('{"version":1}');
      const skeleton = await store.readFile("spine/idols/1040010010/data.json");
      expect(new TextDecoder().decode(skeleton!.bytes)).toBe('{"skeleton":"v1"}');
      expect(store.hasFile("spine/idols/1040010010/extra.png")).toBe(false);

      const assetsDir = path.join(mockState.documentRoot, "eidolon-packs", "assets");
      const leftoverTemps = listAllFilesRecursive(assetsDir).filter((f) =>
        f.endsWith(".installing"),
      );
      expect(leftoverTemps).toEqual([]);

      // 3. Truncated ZIP archive (cut after local file data before EOCD) must be rejected cleanly.
      mockState.hooks = {};
      const truncatedZip = v2Zip.subarray(0, Math.floor(v2Zip.byteLength * 0.65));
      await expect(uploadBytes(store, "stand-truncated.zip", truncatedZip)).rejects.toThrow();

      const outfitAfterTrunc = await store.readFile("outfits/1.json");
      expect(new TextDecoder().decode(outfitAfterTrunc!.bytes)).toBe('{"version":1}');
      expect(
        listAllFilesRecursive(assetsDir).filter((f) => f.endsWith(".installing")),
      ).toEqual([]);

      // 4. Corrupted deflate payload inside an archive with intact EOCD must fail mid-stream and clean up.
      const bigText = "eidolon-compressible-payload-".repeat(200);
      const validCompressedZip = zipSync(
        {
          "outfits/1.json": encoder.encode('{"version":3}'),
          "spine/idols/1040010010/data.json": encoder.encode(bigText),
        },
        { level: 6 },
      );
      const corruptedZip = new Uint8Array(validCompressedZip);
      // Corrupt bytes inside the 2nd entry's compressed stream while keeping local headers & EOCD intact.
      const corruptPos = Math.floor(corruptedZip.byteLength * 0.45);
      for (let i = 0; i < 12; i += 1) {
        corruptedZip[corruptPos + i] ^= 0xff;
      }
      await expect(uploadBytes(store, "stand-corrupted.zip", corruptedZip)).rejects.toThrow();

      const outfitAfterCorrupt = await store.readFile("outfits/1.json");
      expect(new TextDecoder().decode(outfitAfterCorrupt!.bytes)).toBe('{"version":1}');
      const skeletonAfterCorrupt = await store.readFile("spine/idols/1040010010/data.json");
      expect(new TextDecoder().decode(skeletonAfterCorrupt!.bytes)).toBe('{"skeleton":"v1"}');
      expect(
        listAllFilesRecursive(assetsDir).filter((f) => f.endsWith(".installing")),
      ).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("rolls back an entire ZIP when a later production rename fails", async () => {
    const store = createNativeLocalPackStore();
    const a = "outfits/1.json";
    const b = "outfits/2.json";
    const added = "outfits/3.json";
    const bytes = (text: string) => new TextEncoder().encode(text);
    try {
      await uploadBytes(store, "v1.zip", zipSync({ [a]: bytes("a1"), [b]: bytes("b1") }));
      mockState.hooks.onBeforeMove = (from) => {
        if (from.endsWith("2.json.installing")) throw new Error("rename failed");
      };
      await expect(uploadBytes(store, "v2.zip", zipSync({
        [a]: bytes("a2"), [added]: bytes("new"), [b]: bytes("b2"),
      }))).rejects.toThrow("rename failed");
      expect((await store.readFile(a))?.bytes).toEqual(bytes("a1"));
      expect((await store.readFile(b))?.bytes).toEqual(bytes("b1"));
      expect(store.hasFile(added)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("recovers interrupted ZIP replacements before exposing the status", async () => {
    const root = path.join(mockState.documentRoot, "eidolon-packs");
    fs.mkdirSync(path.join(root, "zip-rollback"), { recursive: true });
    fs.mkdirSync(path.join(root, "assets/outfits"), { recursive: true });
    fs.writeFileSync(path.join(root, "assets/outfits/1.json"), "new");
    fs.writeFileSync(path.join(root, "zip-rollback/0"), "original");
    fs.writeFileSync(path.join(root, "zip-rollback.json"), JSON.stringify([{ rel: "outfits/1.json", existed: true }]));
    const store = createNativeLocalPackStore();
    try {
      expect(new TextDecoder().decode((await store.readFile("outfits/1.json"))!.bytes)).toBe("original");
      expect(fs.existsSync(path.join(root, "zip-rollback.json"))).toBe(false);
    } finally {
      store.close();
    }
  });

  it.each([
    ["truncated", "[{"],
    ["invalid flag", JSON.stringify([{ rel: "outfits/1.json", existed: false }, { rel: "outfits/2.json" }])],
    ["unrecognized path", JSON.stringify([{ rel: "../bad", existed: false }])],
  ])("keeps startup available and preserves backups with a %s journal", async (_, content) => {
    const root = path.join(mockState.documentRoot, "eidolon-packs");
    const target = path.join(root, "assets/outfits/1.json");
    const backup = path.join(root, "zip-rollback/0");
    const journal = path.join(root, "zip-rollback.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(target, "partial");
    fs.writeFileSync(backup, "original");
    fs.writeFileSync(journal, content);
    const store = createNativeLocalPackStore();
    try {
      expect(store.getStatus().recoveryError).toBeTruthy();
      expect(store.getStatus().stand.installed).toBe(false);
      expect(store.hasFile("outfits/1.json")).toBe(false);
      expect(await store.readFile("outfits/1.json")).toBeNull();
      await expect(store.removePack("stand")).rejects.toMatchObject({ status: 503 });
      expect(fs.readFileSync(target, "utf8")).toBe("partial");
      expect(fs.readFileSync(backup, "utf8")).toBe("original");
      expect(fs.readFileSync(journal, "utf8")).toBe(content);
    } finally {
      store.close();
    }
  });

  it("retains a failed rollback and retries it on the next startup", async () => {
    const root = path.join(mockState.documentRoot, "eidolon-packs");
    fs.mkdirSync(path.join(root, "zip-rollback"), { recursive: true });
    fs.writeFileSync(path.join(root, "zip-rollback/0"), "original");
    fs.writeFileSync(path.join(root, "zip-rollback.json"), JSON.stringify([{ rel: "outfits/1.json", existed: true }]));
    mockState.hooks.onBeforeMove = () => { throw new Error("temporary I/O failure"); };
    const blocked = createNativeLocalPackStore();
    expect(blocked.getStatus().recoveryError).toBeTruthy();
    blocked.close();
    mockState.hooks = {};
    const recovered = createNativeLocalPackStore();
    try {
      expect(recovered.getStatus().recoveryError).toBeUndefined();
      expect(new TextDecoder().decode((await recovered.readFile("outfits/1.json"))!.bytes)).toBe("original");
    } finally {
      recovered.close();
    }
  });

  it("cleans orphaned .installing files during startup refreshStatus without counting them as installed assets", () => {
    const outfitsDir = path.join(mockState.documentRoot, "eidolon-packs", "assets", "outfits");
    fs.mkdirSync(outfitsDir, { recursive: true });
    fs.writeFileSync(path.join(outfitsDir, "1.json"), '[{"id":"1"}]');
    fs.writeFileSync(path.join(outfitsDir, "2.json.installing"), "partial-orphan-bytes");

    const store = createNativeLocalPackStore();
    try {
      expect(fs.existsSync(path.join(outfitsDir, "2.json.installing"))).toBe(false);
      expect(store.getStatus().stand.installed).toBe(true);
      expect(store.getStatus().stand.fileCount).toBe(1);
      expect(store.getStatus().stand.idolIds).toEqual([1]);
    } finally {
      store.close();
    }
  });
});
