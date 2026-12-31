// Node.js filesystem-backed `LocalPackProvider` + read-only `stories.sqlite` handle
// for desktop Vite 5183 preview and Vitest integration tests.
// Uses dynamic `process.getBuiltinModule("node:fs" | "node:path")` so Metro/RN builds stay clean.

import { unzipSync } from "fflate";

import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { inspectStoryDatabase } from "@mobile/engine/stories/storyCorpus";
import {
  classifyPackFile,
  createEmptyLocalPacksStatus,
  DEFAULT_LOCAL_PACK_CHUNK_BYTES,
  isSqliteHeader,
  isZipHeader,
  LocalPackError,
  MAX_PACK_ZIP_ENTRIES,
  mimeTypeForPackPath,
  normalizePackRelPath,
  summarizeAssetFiles,
  unwrapBucketRelPath,
  type LocalPackFileResult,
  type LocalPackImportResult,
  type LocalPackKind,
  type LocalPackProvider,
  type LocalPacksStatus,
  type LocalPackUploadStart,
} from "./packTypes";

interface NodeFsModule {
  existsSync(p: string): boolean;
  mkdirSync(p: string, opts?: { recursive?: boolean }): void;
  readdirSync(p: string, opts: { withFileTypes: true }): Array<{
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
  }>;
  readFileSync(p: string): Uint8Array;
  writeFileSync(p: string, data: Uint8Array | string): void;
  appendFileSync(p: string, data: Uint8Array): void;
  rmSync(p: string, opts?: { recursive?: boolean; force?: boolean }): void;
  renameSync(from: string, to: string): void;
  statSync(p: string): { size: number; mtimeMs: number };
}

interface NodePathModule {
  join(...parts: string[]): string;
  dirname(p: string): string;
  resolve(...parts: string[]): string;
  relative(from: string, to: string): string;
}

function loadBuiltin<T>(name: string): T {
  const g = globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown };
    require?: (id: string) => unknown;
  };
  const builtin = g.process?.getBuiltinModule?.(name);
  if (builtin) return builtin as T;
  if (typeof g.require === "function") {
    return g.require(name) as T;
  }
  throw new Error(`Node builtin module \`${name}\` is unavailable.`);
}

function buildIdolIdToCharIdMap(): Map<number, string> {
  const map = new Map<number, string>();
  for (const c of listBundledCharacters()) {
    if (c.idol_id !== null) {
      map.set(c.idol_id, c.id);
    }
  }
  return map;
}

export interface NodeLocalPackStore extends LocalPackProvider {
  getStoryDatabase(): SqlDatabase | null;
  close(): void;
}

export function createNodeLocalPackStore(
  rootDir: string,
  opts?: { fetchImpl?: typeof fetch; now?: () => Date },
): NodeLocalPackStore {
  const fs = loadBuiltin<NodeFsModule>("node:fs");
  const path = loadBuiltin<NodePathModule>("node:path");
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const now = opts?.now ?? (() => new Date());

  const absRoot = path.resolve(rootDir);
  const assetsDir = path.join(absRoot, "assets");
  const storiesDir = path.join(absRoot, "stories");
  const stagingDir = path.join(absRoot, "staging");
  const storiesDbPath = path.join(storiesDir, "stories.sqlite");
  const metaPath = path.join(absRoot, "meta.json");

  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(storiesDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  let storyDb: SqlDatabase | null = null;
  let cachedStatus: LocalPacksStatus = createEmptyLocalPacksStatus();
  let uploadSeq = 0;
  const activeUploads = new Map<
    string,
    { filePath: string; filename: string; kind?: LocalPackKind; writtenBytes: number }
  >();

  const closeStoryDb = () => {
    if (storyDb) {
      try {
        storyDb.close();
      } catch {
        // Ignore close errors.
      }
      storyDb = null;
    }
  };

  const readTimestamps = (): Partial<Record<LocalPackKind, string>> => {
    if (!fs.existsSync(metaPath)) return {};
    try {
      const raw = new TextDecoder().decode(fs.readFileSync(metaPath));
      const parsed = JSON.parse(raw) as Partial<Record<LocalPackKind, string>>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  };

  const saveTimestamps = (updates: Partial<Record<LocalPackKind, string | null>>) => {
    const current = readTimestamps();
    for (const [k, v] of Object.entries(updates)) {
      if (v === null) {
        delete current[k as LocalPackKind];
      } else if (typeof v === "string") {
        current[k as LocalPackKind] = v;
      }
    }
    fs.writeFileSync(metaPath, JSON.stringify(current, null, 2));
  };

  const walkAssets = (
    dir: string,
    baseDir: string,
    out: Array<{ relPath: string; bytes: number }>,
  ) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkAssets(full, baseDir, out);
      } else if (entry.isFile()) {
        const rel = path.relative(baseDir, full).replace(/\\/g, "/");
        out.push({ relPath: rel, bytes: fs.statSync(full).size });
      }
    }
  };

  const ensureStoryDbOpen = (): SqlDatabase | null => {
    if (storyDb) return storyDb;
    if (!fs.existsSync(storiesDbPath)) return null;
    try {
      storyDb = openNodeSqlite(storiesDbPath);
      return storyDb;
    } catch {
      closeStoryDb();
      return null;
    }
  };

  const refreshStatus = (): LocalPacksStatus => {
    const timestamps = readTimestamps();
    const empty = createEmptyLocalPacksStatus();
    const files: Array<{ relPath: string; bytes: number }> = [];
    walkAssets(assetsDir, assetsDir, files);
    const { stand, audio } = summarizeAssetFiles(
      files,
      now().toISOString(),
      buildIdolIdToCharIdMap(),
    );
    if (stand) {
      empty.stand = { ...stand, updatedAt: timestamps.stand ?? stand.updatedAt };
    }
    if (audio) {
      empty.audio = { ...audio, updatedAt: timestamps.audio ?? audio.updatedAt };
    }

    if (fs.existsSync(storiesDbPath)) {
      const db = ensureStoryDbOpen();
      if (db) {
        const inspected = inspectStoryDatabase(db);
        if (inspected.valid) {
          empty.stories = {
            installed: true,
            episodeCount: inspected.episodeCount,
            characterCount: inspected.characterCount,
            totalBytes: fs.statSync(storiesDbPath).size,
            hasVectors: inspected.hasVectors,
            vectorModel: inspected.vectorModel,
            updatedAt: timestamps.stories ?? new Date(fs.statSync(storiesDbPath).mtimeMs).toISOString(),
          };
        }
      }
    }

    cachedStatus = empty;
    return cachedStatus;
  };

  const installFromStagedFile = (
    stagedPath: string,
    filename: string,
    hintKind?: LocalPackKind,
  ): LocalPackImportResult => {
    if (!fs.existsSync(stagedPath)) {
      throw new LocalPackError("未找到待安装的素材文件", 400);
    }
    const raw = fs.readFileSync(stagedPath);
    if (raw.byteLength === 0) {
      throw new LocalPackError("导入的文件为空", 400);
    }

    const lowerName = filename.toLowerCase();
    const looksSqlite =
      hintKind === "stories" ||
      lowerName.endsWith(".sqlite") ||
      lowerName.endsWith(".db") ||
      isSqliteHeader(raw);

    if (looksSqlite && isSqliteHeader(raw)) {
      // Validate staged SQLite before replacing installed copy.
      let probe: SqlDatabase | null = null;
      try {
        probe = openNodeSqlite(stagedPath);
        const inspected = inspectStoryDatabase(probe);
        if (!inspected.valid) {
          throw new LocalPackError(inspected.reason || "不是有效的 Eidolon 剧情库文件", 422);
        }
      } finally {
        try {
          probe?.close();
        } catch {
          // Ignore close error.
        }
      }

      closeStoryDb();
      fs.mkdirSync(storiesDir, { recursive: true });
      fs.rmSync(storiesDbPath, { force: true });
      fs.rmSync(`${storiesDbPath}-wal`, { force: true });
      fs.rmSync(`${storiesDbPath}-shm`, { force: true });
      fs.renameSync(stagedPath, storiesDbPath);
      saveTimestamps({ stories: now().toISOString() });
      const status = refreshStatus();
      return { kind: "stories", installedKinds: ["stories"], status };
    }

    if (!isZipHeader(raw)) {
      throw new LocalPackError("请导入 .zip 素材包（立绘/音频）或 .sqlite 剧情库文件", 422);
    }

    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(raw);
    } catch {
      throw new LocalPackError("无法解压该 ZIP 素材包，请确认文件完整未损坏", 422);
    }

    const names = Object.keys(entries);
    if (names.length > MAX_PACK_ZIP_ENTRIES) {
      throw new LocalPackError(`素材包内文件数量过多（超过 ${MAX_PACK_ZIP_ENTRIES} 个）`, 413);
    }

    const extractedKinds = new Set<"stand" | "audio">();
    const validEntries: Array<{ rel: string; kind: "stand" | "audio"; data: Uint8Array }> = [];

    for (const rawName of names) {
      if (rawName.endsWith("/")) continue;
      const rel = unwrapBucketRelPath(rawName);
      if (!rel || rel === "pack-manifest.json") continue;
      const kind = classifyPackFile(rel);
      if (!kind) continue;
      if (hintKind && hintKind !== "stories" && kind !== hintKind) continue;
      validEntries.push({ rel, kind, data: entries[rawName] });
      extractedKinds.add(kind);
    }

    if (validEntries.length === 0) {
      throw new LocalPackError(
        "素材包里没有找到可识别的立绘（outfits/、spine/）或音频（bar/、letters/）文件",
        422,
      );
    }

    const ts = now().toISOString();
    for (const item of validEntries) {
      const target = path.join(assetsDir, ...item.rel.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, item.data);
    }

    const tsUpdates: Partial<Record<LocalPackKind, string>> = {};
    for (const k of extractedKinds) {
      tsUpdates[k] = ts;
    }
    saveTimestamps(tsUpdates);
    const status = refreshStatus();
    const installedKinds = Array.from(extractedKinds) as LocalPackKind[];
    return {
      kind: installedKinds[0],
      installedKinds,
      status,
    };
  };

  refreshStatus();

  return {
    getStatus(): LocalPacksStatus {
      return cachedStatus;
    },

    getStoryDatabase(): SqlDatabase | null {
      return ensureStoryDbOpen();
    },

    hasFile(rawRelPath: string): boolean {
      const rel = normalizePackRelPath(rawRelPath);
      if (!rel || !classifyPackFile(rel)) return false;
      const target = path.join(assetsDir, ...rel.split("/"));
      return fs.existsSync(target);
    },

    async readFile(rawRelPath: string): Promise<LocalPackFileResult | null> {
      const rel = normalizePackRelPath(rawRelPath);
      if (!rel || !classifyPackFile(rel)) return null;
      const target = path.join(assetsDir, ...rel.split("/"));
      if (!fs.existsSync(target)) return null;
      return {
        bytes: new Uint8Array(fs.readFileSync(target)),
        contentType: mimeTypeForPackPath(rel),
      };
    },

    async startUpload(params): Promise<LocalPackUploadStart> {
      uploadSeq += 1;
      const uploadId = `upl_${Date.now().toString(36)}_${uploadSeq}`;
      const filePath = path.join(stagingDir, `${uploadId}.part`);
      fs.writeFileSync(filePath, new Uint8Array(0));
      activeUploads.set(uploadId, {
        filePath,
        filename: params.filename || "pack.zip",
        kind: params.kind,
        writtenBytes: 0,
      });
      return { uploadId, chunkSize: DEFAULT_LOCAL_PACK_CHUNK_BYTES };
    },

    async appendUploadChunk(uploadId, chunk): Promise<void> {
      const session = activeUploads.get(uploadId);
      if (!session) {
        throw new LocalPackError("上传会话不存在或已过期", 404);
      }
      fs.appendFileSync(session.filePath, chunk);
      session.writtenBytes += chunk.byteLength;
    },

    async commitUpload(uploadId): Promise<LocalPackImportResult> {
      const session = activeUploads.get(uploadId);
      if (!session) {
        throw new LocalPackError("上传会话不存在或已过期", 404);
      }
      activeUploads.delete(uploadId);
      try {
        return installFromStagedFile(session.filePath, session.filename, session.kind);
      } finally {
        fs.rmSync(session.filePath, { force: true });
      }
    },

    async abortUpload(uploadId): Promise<void> {
      const session = activeUploads.get(uploadId);
      if (!session) return;
      activeUploads.delete(uploadId);
      fs.rmSync(session.filePath, { force: true });
    },

    async importFromUrl(rawUrl, kind): Promise<LocalPackImportResult> {
      const res = await fetchImpl(rawUrl);
      if (!res.ok) {
        throw new LocalPackError(`下载素材包失败（HTTP ${res.status}）`, 502);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      uploadSeq += 1;
      const tmpFile = path.join(stagingDir, `dl_${Date.now().toString(36)}_${uploadSeq}.part`);
      fs.writeFileSync(tmpFile, buf);
      let filename = "pack.zip";
      try {
        const parsed = new URL(rawUrl);
        filename = parsed.pathname.split("/").pop() || filename;
      } catch {
        // Keep default filename.
      }
      try {
        return installFromStagedFile(tmpFile, filename, kind);
      } finally {
        fs.rmSync(tmpFile, { force: true });
      }
    },

    async removePack(kind): Promise<LocalPacksStatus> {
      if (kind === "stories") {
        closeStoryDb();
        fs.rmSync(storiesDbPath, { force: true });
        fs.rmSync(`${storiesDbPath}-wal`, { force: true });
        fs.rmSync(`${storiesDbPath}-shm`, { force: true });
        saveTimestamps({ stories: null });
      } else if (kind === "stand") {
        for (const sub of ["outfits", "spine", "thumbnails"]) {
          fs.rmSync(path.join(assetsDir, sub), { recursive: true, force: true });
        }
        saveTimestamps({ stand: null });
      } else if (kind === "audio") {
        for (const sub of ["bar", "letters"]) {
          fs.rmSync(path.join(assetsDir, sub), { recursive: true, force: true });
        }
        saveTimestamps({ audio: null });
      }
      return refreshStatus();
    },

    close(): void {
      closeStoryDb();
      for (const session of activeUploads.values()) {
        fs.rmSync(session.filePath, { force: true });
      }
      activeUploads.clear();
    },
  };
}
