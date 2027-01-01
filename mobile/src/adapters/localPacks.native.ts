// React Native (`expo-file-system` + `expo-sqlite` + `fflate`) local asset pack & story corpus store.
//
// Persists imported Spine stand packs, VA-283 bar & letter audio packs, and read-only
// `stories.sqlite` under `Paths.document/eidolon-packs/` with zero extra native dependencies
// and full SideStore compatibility.

import { Directory, File, FileMode, Paths, type FileHandle } from "expo-file-system";
import { openDatabaseSync, type SQLiteBindValue } from "expo-sqlite";
import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate";

import type { SqlDatabase, SqlParam, SqlRunResult } from "@mobile/engine/db/types";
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
} from "@mobile/engine/localPacks/packTypes";
import { listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { inspectStoryDatabase } from "@mobile/engine/stories/storyCorpus";

const PACKS_DIR_NAME = "eidolon-packs";
const ASSETS_DIR_NAME = "assets";
const STORIES_DIR_NAME = "stories";
const STAGING_DIR_NAME = "staging";
const STORIES_DB_NAME = "stories.sqlite";
const STORIES_DB_BACKUP_NAME = `${STORIES_DB_NAME}.bak`;
const INSTALLING_SUFFIX = ".installing";
const META_FILE_NAME = "meta.json";
const ZIP_EOCD_MIN_BYTES = 22;
const ZIP_EOCD_MAX_SEARCH_BYTES = 65_557;

function hasValidZipEocd(tail: Uint8Array): boolean {
  if (tail.byteLength < ZIP_EOCD_MIN_BYTES) return false;
  for (let i = tail.byteLength - ZIP_EOCD_MIN_BYTES; i >= 0; i -= 1) {
    if (
      tail[i] === 0x50 &&
      tail[i + 1] === 0x4b &&
      tail[i + 2] === 0x05 &&
      tail[i + 3] === 0x06
    ) {
      const commentLen = tail[i + 20] | (tail[i + 21] << 8);
      if (i + ZIP_EOCD_MIN_BYTES + commentLen === tail.byteLength) {
        return true;
      }
    }
  }
  return false;
}

function toBindParams(params?: readonly SqlParam[]): SQLiteBindValue[] {
  if (!params || params.length === 0) return [];
  return params.map((value) => (typeof value === "bigint" ? Number(value) : value));
}

function openExpoSqliteAt(filename: string, directoryUri: string): SqlDatabase {
  // Strip `file://` URI scheme if present so expo-sqlite receives a filesystem directory path.
  const dirPath = directoryUri.startsWith("file://")
    ? decodeURIComponent(directoryUri.slice("file://".length))
    : directoryUri;
  const db = openDatabaseSync(filename, { useNewConnection: true }, dirPath);
  return {
    exec(sql: string): void {
      db.execSync(sql);
    },
    run(sql: string, params?: readonly SqlParam[]): SqlRunResult {
      const res = db.runSync(sql, toBindParams(params));
      return { changes: res.changes, lastInsertRowid: res.lastInsertRowId };
    },
    get<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): T | null {
      return db.getFirstSync<T>(sql, toBindParams(params)) ?? null;
    },
    all<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): T[] {
      return db.getAllSync<T>(sql, toBindParams(params));
    },
    transaction<T>(fn: () => T): T {
      let result!: T;
      db.withTransactionSync(() => {
        result = fn();
      });
      return result;
    },
    close(): void {
      db.closeSync();
    },
  };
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

export interface NativeLocalPackStore extends LocalPackProvider {
  getStoryDatabase(): SqlDatabase | null;
  /** Opens the native OS file picker and installs the picked pack directly from disk (no WebView base64 IPC). */
  pickAndImportFromDevice(opts?: {
    kind?: LocalPackKind;
    onProgress?: (percent: number, phase: "picking" | "installing", detail?: string) => void;
  }): Promise<{ canceled: true } | { canceled: false; result: LocalPackImportResult }>;
  close(): void;
}

function safeDeleteFile(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // Ignore cleanup errors.
  }
}

function safeDeleteDir(dir: Directory): void {
  try {
    if (dir.exists) dir.delete();
  } catch {
    // Ignore cleanup errors.
  }
}

function ensureDir(dir: Directory): void {
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
}

async function moveFilePreservingRef(
  source: File,
  destination: File,
  options?: { overwrite?: boolean },
): Promise<void> {
  // `expo-file-system` mutates `this.uri` in place on `.move()`; use fresh handles so caller refs stay stable.
  const srcHandle = new File(source.uri);
  await srcHandle.move(new File(destination.uri), options);
}

function walkDirectory(
  dir: Directory,
  prefix: string,
  out: Array<{ relPath: string; bytes: number }>,
): void {
  if (!dir.exists) return;
  for (const entry of dir.list()) {
    if (entry instanceof Directory) {
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      walkDirectory(entry, nextPrefix, out);
    } else if (entry instanceof File) {
      if (entry.name.endsWith(INSTALLING_SUFFIX)) {
        safeDeleteFile(entry);
        continue;
      }
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push({ relPath, bytes: entry.size ?? 0 });
    }
  }
}

export function createNativeLocalPackStore(): NativeLocalPackStore {
  const rootDir = new Directory(Paths.document, PACKS_DIR_NAME);
  const assetsDir = new Directory(rootDir, ASSETS_DIR_NAME);
  const storiesDir = new Directory(rootDir, STORIES_DIR_NAME);
  const stagingDir = new Directory(rootDir, STAGING_DIR_NAME);
  const storiesDbFile = new File(storiesDir, STORIES_DB_NAME);
  const metaFile = new File(rootDir, META_FILE_NAME);

  ensureDir(rootDir);
  ensureDir(assetsDir);
  ensureDir(storiesDir);
  ensureDir(stagingDir);

  let storyDb: SqlDatabase | null = null;
  let cachedStatus: LocalPacksStatus = createEmptyLocalPacksStatus();
  let uploadSeq = 0;

  const activeUploads = new Map<
    string,
    { file: File; filename: string; kind?: LocalPackKind }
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
    if (!metaFile.exists) return {};
    try {
      const parsed = JSON.parse(metaFile.textSync()) as Partial<Record<LocalPackKind, string>>;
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
    metaFile.create({ intermediates: true, overwrite: true });
    metaFile.writeSync(JSON.stringify(current, null, 2));
  };

  const ensureStoryDbOpen = (): SqlDatabase | null => {
    if (storyDb) return storyDb;
    if (!storiesDbFile.exists) return null;
    try {
      storyDb = openExpoSqliteAt(STORIES_DB_NAME, storiesDir.uri);
      return storyDb;
    } catch {
      closeStoryDb();
      return null;
    }
  };

  const recoveryMessage = "上次素材安装未能恢复，已保留备份并暂停使用立绘和音频包。请检查存储空间后重启应用重试。";
  let recoveryBlocked = false;

  const refreshStatus = (): LocalPacksStatus => {
    const timestamps = readTimestamps();
    const empty = createEmptyLocalPacksStatus();
    const files: Array<{ relPath: string; bytes: number }> = [];
    if (recoveryBlocked) empty.recoveryError = recoveryMessage;
    else walkDirectory(assetsDir, "", files);
    const { stand, audio } = summarizeAssetFiles(
      files,
      new Date().toISOString(),
      buildIdolIdToCharIdMap(),
    );
    if (stand) {
      empty.stand = { ...stand, updatedAt: timestamps.stand ?? stand.updatedAt };
    }
    if (audio) {
      empty.audio = { ...audio, updatedAt: timestamps.audio ?? audio.updatedAt };
    }

    const storiesBackupFile = new File(storiesDir, STORIES_DB_BACKUP_NAME);
    if (storiesBackupFile.exists) {
      if (!storiesDbFile.exists) {
        try {
          new File(storiesBackupFile.uri).moveSync(new File(storiesDbFile.uri), {
            overwrite: true,
          });
        } catch {
          // Keep backup intact if recovery fails.
        }
      } else {
        safeDeleteFile(storiesBackupFile);
      }
    }

    if (storiesDbFile.exists) {
      const db = ensureStoryDbOpen();
      if (db) {
        const inspected = inspectStoryDatabase(db);
        if (inspected.valid) {
          empty.stories = {
            installed: true,
            episodeCount: inspected.episodeCount,
            characterCount: inspected.characterCount,
            totalBytes: storiesDbFile.size ?? 0,
            hasVectors: inspected.hasVectors,
            vectorModel: inspected.vectorModel,
            updatedAt: timestamps.stories ?? new Date().toISOString(),
          };
        }
      }
    }

    cachedStatus = empty;
    return cachedStatus;
  };

  // The presence of the journal means the entire ZIP must be rolled back.
  // Backups are outside the asset tree so normal enumeration never exposes them.
  const rollbackDir = new Directory(rootDir, "zip-rollback");
  const journal = new File(rootDir, "zip-rollback.json");
  const pendingJournal = new File(rootDir, "zip-rollback.tmp");
  type Undo = { rel: string; existed: boolean };
  const targetOf = (rel: string) => {
    if (rel === META_FILE_NAME) return metaFile;
    if (normalizePackRelPath(rel) !== rel || !classifyPackFile(rel)) {
      throw new LocalPackError("无法识别素材包恢复记录", 500);
    }
    return new File(assetsDir, ...rel.split("/"));
  };
  const restoreJournal = () => {
    if (journal.exists) {
      const entries: unknown = JSON.parse(journal.textSync());
      if (!Array.isArray(entries) || !entries.length || entries.length > MAX_PACK_ZIP_ENTRIES + 1) {
        throw new LocalPackError(recoveryMessage, 500);
      }
      // Validate the entire plan before changing any file. A missing "existed"
      // flag must never be interpreted as permission to delete an existing asset.
      const seen = new Set<string>();
      for (const entry of entries) {
        if (!entry || typeof entry.rel !== "string" || typeof entry.existed !== "boolean" ||
            seen.has(entry.rel)) {
          throw new LocalPackError(recoveryMessage, 500);
        }
        targetOf(entry.rel);
        seen.add(entry.rel);
      }
      for (const [index, entry] of entries.entries()) {
        const target = targetOf(entry.rel);
        const backup = new File(rollbackDir, String(index));
        if (entry.existed) {
          // No backup means this file was never touched or was already restored.
          if (backup.exists) backup.moveSync(new File(target.uri), { overwrite: true });
          else if (!target.exists) throw new LocalPackError(recoveryMessage, 500);
        } else if (target.exists) {
          target.delete();
        }
      }
      journal.delete();
    }
    safeDeleteFile(pendingJournal);
    safeDeleteDir(rollbackDir);
  };
  const recoverZip = () => {
    try {
      restoreJournal();
      recoveryBlocked = false;
    } catch {
      // Preserve both journal and backups for retry. Do not let a broken ZIP
      // prevent SQLite, conversations or the independent story database opening.
      recoveryBlocked = true;
    }
  };
  const requireRecoveredZip = () => {
    if (!recoveryBlocked) return;
    recoverZip();
    if (recoveryBlocked) throw new LocalPackError(recoveryMessage, 503);
    refreshStatus();
  };
  recoverZip();

  let installing = false;
  const installFromStagedFile = async (...args: Parameters<typeof install>): Promise<LocalPackImportResult> => {
    if (installing) throw new LocalPackError("正在安装其他素材包，请稍后再试", 409);
    installing = true;
    try {
      requireRecoveredZip();
      return await install(...args);
    } finally {
      installing = false;
    }
  };

  const install = async (
    stagedFile: File,
    filename: string,
    hintKind?: LocalPackKind,
    opts?: {
      /** When true, copies SQLite instead of moving the caller's picked file so original stays untouched. */
      preserveSource?: boolean;
      onProgress?: (percent: number, detail?: string) => void;
    },
  ): Promise<LocalPackImportResult> => {
    if (!stagedFile.exists) {
      throw new LocalPackError("未找到待安装的素材文件", 400);
    }
    const totalSize = stagedFile.size ?? 0;
    if (totalSize === 0) {
      throw new LocalPackError("导入的文件为空", 400);
    }

    // Read only the first 16 bytes for format detection so 1 GB+ archives never OOM mobile RAM.
    const probeHandle = stagedFile.open(FileMode.ReadOnly);
    let header: Uint8Array;
    try {
      header = probeHandle.readBytesSync(16);
    } finally {
      probeHandle.close();
    }

    const lowerName = filename.toLowerCase();
    const looksSqlite =
      hintKind === "stories" ||
      lowerName.endsWith(".sqlite") ||
      lowerName.endsWith(".db") ||
      isSqliteHeader(header);

    if (looksSqlite && isSqliteHeader(header)) {
      opts?.onProgress?.(20, "正在校验剧情库…");
      let workingFile = stagedFile;
      let tempCopy: File | null = null;
      if (opts?.preserveSource) {
        ensureDir(stagingDir);
        uploadSeq += 1;
        tempCopy = new File(stagingDir, `pick_${Date.now().toString(36)}_${uploadSeq}.sqlite`);
        await stagedFile.copy(tempCopy, { overwrite: true });
        workingFile = tempCopy;
      }

      const workingName = workingFile.uri.split("/").pop() || "staged.sqlite";
      const workingDirUri = workingFile.uri.slice(0, workingFile.uri.lastIndexOf("/"));
      let probe: SqlDatabase | null = null;
      try {
        probe = openExpoSqliteAt(workingName, workingDirUri);
        const inspected = inspectStoryDatabase(probe);
        if (!inspected.valid) {
          throw new LocalPackError(inspected.reason || "不是有效的 Eidolon 剧情库文件", 422);
        }
      } catch (err) {
        if (tempCopy) safeDeleteFile(tempCopy);
        throw err;
      } finally {
        try {
          probe?.close();
        } catch {
          // Ignore close error.
        }
      }

      opts?.onProgress?.(75, "正在安装剧情库…");
      closeStoryDb();
      ensureDir(storiesDir);

      const backupFile = new File(storiesDir, STORIES_DB_BACKUP_NAME);
      safeDeleteFile(backupFile);
      const hadExistingDb = storiesDbFile.exists;
      if (hadExistingDb) {
        try {
          await moveFilePreservingRef(storiesDbFile, backupFile, { overwrite: true });
        } catch (backupErr) {
          if (tempCopy) safeDeleteFile(tempCopy);
          throw backupErr;
        }
      }

      safeDeleteFile(new File(storiesDir, `${STORIES_DB_NAME}-wal`));
      safeDeleteFile(new File(storiesDir, `${STORIES_DB_NAME}-shm`));

      try {
        await moveFilePreservingRef(workingFile, storiesDbFile, { overwrite: true });
      } catch (moveErr) {
        if (hadExistingDb && backupFile.exists) {
          try {
            await moveFilePreservingRef(backupFile, storiesDbFile, { overwrite: true });
          } catch {
            // Best-effort rollback; preserve the original install failure.
          }
        }
        if (tempCopy) safeDeleteFile(tempCopy);
        throw moveErr;
      }

      safeDeleteFile(backupFile);
      if (tempCopy) safeDeleteFile(tempCopy);
      saveTimestamps({ stories: new Date().toISOString() });
      const status = refreshStatus();
      opts?.onProgress?.(100, "安装完成");
      return { kind: "stories", installedKinds: ["stories"], status };
    }

    if (!isZipHeader(header)) {
      throw new LocalPackError("请导入 .zip 素材包（立绘/音频）或 .sqlite 剧情库文件", 422);
    }

    // Verify ZIP End-of-Central-Directory record so archives truncated between entries fail fast.
    if (totalSize < ZIP_EOCD_MIN_BYTES) {
      throw new LocalPackError("无法解压该 ZIP 素材包，请确认文件完整未损坏", 422);
    }
    const tailLen = Math.min(totalSize, ZIP_EOCD_MAX_SEARCH_BYTES);
    const tailHandle = stagedFile.open(FileMode.ReadOnly);
    let tailBytes: Uint8Array;
    try {
      tailHandle.offset = totalSize - tailLen;
      tailBytes = tailHandle.readBytesSync(tailLen);
    } finally {
      tailHandle.close();
    }
    if (!hasValidZipEocd(tailBytes)) {
      throw new LocalPackError("无法解压该 ZIP 素材包，请确认文件完整未损坏", 422);
    }

    // Stream-decompress ZIP in 1 MB chunks to keep peak RAM < 30 MB even on 1 GB+ full stand packs.
    // Every file writes to a sibling `<name>.installing` temp file first and is only renamed into
    // place after the whole archive extracts cleanly, avoiding truncated production files on error.
    const extractedKinds = new Set<"stand" | "audio">();
    let seenEntries = 0;
    let extractedFiles = 0;
    let streamErr: Error | null = null;
    const openHandles = new Set<FileHandle>();
    const createdTempFiles = new Map<string, File>();
    const stagedEntries = new Map<
      string,
      {
        tmpFile: File;
        targetFile: File;
        kind: "stand" | "audio";
        completed: boolean;
        handle: FileHandle | null;
      }
    >();

    const closeEntryHandle = (handle: FileHandle | null) => {
      if (!handle) return;
      if (openHandles.delete(handle)) {
        try {
          handle.close();
        } catch {
          // ignore
        }
      }
    };

    const unzipper = new Unzip((entry) => {
      if (streamErr) return;
      seenEntries += 1;
      if (seenEntries > MAX_PACK_ZIP_ENTRIES) {
        streamErr = new LocalPackError(
          `素材包内文件数量过多（超过 ${MAX_PACK_ZIP_ENTRIES} 个）`,
          413,
        );
        return;
      }
      if (entry.name.endsWith("/")) return;
      const rel = unwrapBucketRelPath(entry.name);
      if (!rel || rel === "pack-manifest.json") return;
      const kind = classifyPackFile(rel);
      if (!kind) return;
      if (hintKind && hintKind !== "stories" && kind !== hintKind) return;

      const segments = rel.split("/");
      const targetFile = new File(assetsDir, ...segments);
      const tmpSegments = [...segments];
      tmpSegments[tmpSegments.length - 1] =
        `${tmpSegments[tmpSegments.length - 1]}${INSTALLING_SUFFIX}`;
      const tmpFile = new File(assetsDir, ...tmpSegments);

      const previous = stagedEntries.get(rel);
      if (previous?.handle) {
        closeEntryHandle(previous.handle);
        previous.handle = null;
      }

      let outHandle: FileHandle;
      try {
        tmpFile.create({ intermediates: true, overwrite: true });
        createdTempFiles.set(rel, tmpFile);
        outHandle = tmpFile.open(FileMode.Truncate);
      } catch (openErr) {
        streamErr =
          openErr instanceof Error ? openErr : new LocalPackError("创建临时素材文件失败", 500);
        return;
      }

      openHandles.add(outHandle);
      const staged: {
        tmpFile: File;
        targetFile: File;
        kind: "stand" | "audio";
        completed: boolean;
        handle: FileHandle | null;
      } = {
        tmpFile,
        targetFile,
        kind,
        completed: false,
        handle: outHandle,
      };
      stagedEntries.set(rel, staged);
      extractedKinds.add(kind);
      extractedFiles = stagedEntries.size;

      entry.ondata = (err, data, final) => {
        if (streamErr) {
          closeEntryHandle(staged.handle);
          staged.handle = null;
          return;
        }
        if (err) {
          streamErr = new LocalPackError("无法解压该 ZIP 素材包，请确认文件完整未损坏", 422);
          closeEntryHandle(staged.handle);
          staged.handle = null;
          return;
        }
        try {
          if (data && data.byteLength > 0) {
            outHandle.writeBytesSync(data);
          }
          if (final) {
            closeEntryHandle(staged.handle);
            staged.handle = null;
            staged.completed = true;
          }
        } catch (writeErr) {
          streamErr =
            writeErr instanceof Error ? writeErr : new LocalPackError("写入素材文件失败", 500);
          closeEntryHandle(staged.handle);
          staged.handle = null;
        }
      };
      entry.start();
    });
    unzipper.register(UnzipPassThrough);
    unzipper.register(UnzipInflate);

    const CHUNK_SIZE = 1024 * 1024;
    let lastReportedPercent = -1;
    try {
      const inHandle = stagedFile.open(FileMode.ReadOnly);
      try {
        let readTotal = 0;
        while (readTotal < totalSize) {
          if (streamErr) throw streamErr;
          const chunk = await inHandle.readBytes(Math.min(CHUNK_SIZE, totalSize - readTotal));
          if (chunk.byteLength === 0) break;
          readTotal += chunk.byteLength;
          const isFinal = readTotal >= totalSize;
          try {
            unzipper.push(chunk, isFinal);
          } catch {
            throw new LocalPackError("无法解压该 ZIP 素材包，请确认文件完整未损坏", 422);
          }
          if (opts?.onProgress) {
            const pct = Math.min(95, Math.round((readTotal / totalSize) * 95));
            if (pct !== lastReportedPercent && (pct - lastReportedPercent >= 2 || isFinal)) {
              lastReportedPercent = pct;
              opts.onProgress(pct, `正在解压 ${pct}%（已解出 ${extractedFiles} 个文件）…`);
            }
          }
        }
        if (streamErr) throw streamErr;
      } finally {
        inHandle.close();
        for (const h of Array.from(openHandles)) {
          closeEntryHandle(h);
        }
      }

      if (stagedEntries.size === 0) {
        throw new LocalPackError(
          "素材包里没有找到可识别的立绘（outfits/、spine/）或音频（bar/、letters/）文件",
          422,
        );
      }

      for (const staged of stagedEntries.values()) {
        if (!staged.completed) {
          throw new LocalPackError("无法解压该 ZIP 素材包，请确认文件完整未损坏", 422);
        }
      }

      opts?.onProgress?.(97, `正在提交 ${stagedEntries.size} 个素材文件…`);
      const ts = new Date().toISOString();
      const timestamps = readTimestamps();
      for (const kind of extractedKinds) timestamps[kind] = ts;
      const nextMeta = new File(rootDir, "meta.json.installing");
      createdTempFiles.set(META_FILE_NAME, nextMeta);
      nextMeta.create({ overwrite: true });
      nextMeta.writeSync(JSON.stringify(timestamps));
      // Commit metadata last. Persist the complete undo list before the first rename.
      const changes = [...stagedEntries.keys(), META_FILE_NAME];
      const entries: Undo[] = changes.map(rel => ({ rel, existed: targetOf(rel).exists }));
      if (rollbackDir.exists) rollbackDir.delete();
      ensureDir(rollbackDir);
      pendingJournal.create({ overwrite: true });
      pendingJournal.writeSync(JSON.stringify(entries));
      new File(pendingJournal.uri).moveSync(new File(journal.uri));
      try {
        for (const [index, entry] of entries.entries()) {
          const target = targetOf(entry.rel);
          if (entry.existed) {
            await moveFilePreservingRef(target, new File(rollbackDir, String(index)));
          }
          await moveFilePreservingRef(createdTempFiles.get(entry.rel)!, target);
        }
        journal.delete();
      } catch (error) {
        recoverZip();
        if (recoveryBlocked) {
          refreshStatus();
          throw new LocalPackError(recoveryMessage, 503);
        }
        throw error;
      }
      safeDeleteDir(rollbackDir);
    } finally {
      for (const tmp of createdTempFiles.values()) safeDeleteFile(tmp);
    }

    const status = refreshStatus();
    opts?.onProgress?.(100, "安装完成");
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
      if (recoveryBlocked || !rel || !classifyPackFile(rel)) return false;
      const target = new File(assetsDir, ...rel.split("/"));
      return target.exists;
    },

    async readFile(rawRelPath: string): Promise<LocalPackFileResult | null> {
      const rel = normalizePackRelPath(rawRelPath);
      if (recoveryBlocked || !rel || !classifyPackFile(rel)) return null;
      const target = new File(assetsDir, ...rel.split("/"));
      if (!target.exists) return null;
      const bytes = await target.bytes();
      return {
        bytes,
        contentType: mimeTypeForPackPath(rel),
      };
    },

    async startUpload(params): Promise<LocalPackUploadStart> {
      uploadSeq += 1;
      const uploadId = `upl_${Date.now().toString(36)}_${uploadSeq}`;
      ensureDir(stagingDir);
      const file = new File(stagingDir, `${uploadId}.part`);
      file.create({ intermediates: true, overwrite: true });
      activeUploads.set(uploadId, {
        file,
        filename: params.filename || "pack.zip",
        kind: params.kind,
      });
      return { uploadId, chunkSize: DEFAULT_LOCAL_PACK_CHUNK_BYTES };
    },

    async appendUploadChunk(uploadId, chunk): Promise<void> {
      const session = activeUploads.get(uploadId);
      if (!session) {
        throw new LocalPackError("上传会话不存在或已过期", 404);
      }
      await session.file.write(chunk, { append: true });
    },

    async commitUpload(uploadId): Promise<LocalPackImportResult> {
      const session = activeUploads.get(uploadId);
      if (!session) {
        throw new LocalPackError("上传会话不存在或已过期", 404);
      }
      activeUploads.delete(uploadId);
      try {
        return await installFromStagedFile(session.file, session.filename, session.kind);
      } finally {
        safeDeleteFile(session.file);
      }
    },

    async abortUpload(uploadId): Promise<void> {
      const session = activeUploads.get(uploadId);
      if (!session) return;
      activeUploads.delete(uploadId);
      safeDeleteFile(session.file);
    },

    async importFromUrl(rawUrl, kind): Promise<LocalPackImportResult> {
      ensureDir(stagingDir);
      uploadSeq += 1;
      const target = new File(stagingDir, `dl_${Date.now().toString(36)}_${uploadSeq}.part`);
      let filename = "pack.zip";
      try {
        const parsed = new URL(rawUrl);
        filename = parsed.pathname.split("/").pop() || filename;
      } catch {
        // Keep default filename.
      }
      try {
        const downloaded = await File.downloadFileAsync(rawUrl, target, { idempotent: true });
        return await installFromStagedFile(downloaded, filename, kind);
      } catch (err) {
        if (err instanceof LocalPackError) throw err;
        throw new LocalPackError(
          err instanceof Error ? `下载素材包失败：${err.message}` : "下载素材包失败",
          502,
        );
      } finally {
        safeDeleteFile(target);
      }
    },

    async pickAndImportFromDevice(opts) {
      opts?.onProgress?.(0, "picking", "正在打开系统文件选择器…");
      const picked = await File.pickFileAsync({
        multipleFiles: false,
      });
      if (picked.canceled || !picked.result) {
        return { canceled: true };
      }
      const selectedFile = picked.result;
      const filename =
        selectedFile.uri.split("/").pop()?.split("?")[0] || "pack.zip";
      opts?.onProgress?.(2, "installing", "开始读取并安装素材包…");
      const result = await installFromStagedFile(
        selectedFile,
        decodeURIComponent(filename),
        opts?.kind,
        {
          preserveSource: true,
          onProgress: (percent, detail) =>
            opts?.onProgress?.(percent, "installing", detail),
        },
      );
      return { canceled: false, result };
    },

    async removePack(kind): Promise<LocalPacksStatus> {
      if (installing) throw new LocalPackError("正在安装素材包，请稍后再试", 409);
      requireRecoveredZip();
      if (kind === "stories") {
        closeStoryDb();
        safeDeleteFile(storiesDbFile);
        safeDeleteFile(new File(storiesDir, STORIES_DB_BACKUP_NAME));
        safeDeleteFile(new File(storiesDir, `${STORIES_DB_NAME}-wal`));
        safeDeleteFile(new File(storiesDir, `${STORIES_DB_NAME}-shm`));
        saveTimestamps({ stories: null });
      } else if (kind === "stand") {
        for (const sub of ["outfits", "spine", "thumbnails"]) {
          safeDeleteDir(new Directory(assetsDir, sub));
        }
        saveTimestamps({ stand: null });
      } else if (kind === "audio") {
        for (const sub of ["bar", "letters"]) {
          safeDeleteDir(new Directory(assetsDir, sub));
        }
        saveTimestamps({ audio: null });
      }
      return refreshStatus();
    },

    close(): void {
      closeStoryDb();
      for (const session of activeUploads.values()) {
        safeDeleteFile(session.file);
      }
      activeUploads.clear();
    },
  };
}
