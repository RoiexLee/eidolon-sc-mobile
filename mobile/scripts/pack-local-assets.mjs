#!/usr/bin/env node
// Packs upstream copyright-restricted assets (Spine stands, VA-283 bar & letter audio,
// and story corpus SQLite) into self-contained offline packages that users can import
// directly into Eidolon-SC Mobile without running a server or MinIO bucket.
//
// Usage examples:
//   node scripts/pack-local-assets.mjs --stand D:\project\eidolon-sc\corpus\stand --characters mano,rinze --out .\eidolon-stand-mano-rinze.zip
//   node scripts/pack-local-assets.mjs --audio D:\project\eidolon-sc\corpus\stand --transcode-m4a --out .\eidolon-audio-pack.zip
//   node scripts/pack-local-assets.mjs --stories-db D:\project\eidolon-sc\logs\eidolon.db --strip-vectors --out .\eidolon-stories.sqlite

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = path.resolve(__dirname, "..");
const CATALOG_PATH = path.join(MOBILE_ROOT, "src", "generated", "publicCatalog.json");

const PRECOMPRESSED_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".ogg", ".m4a", ".mp3"]);

function parseArgs(argv) {
  const args = {
    standDir: null,
    audioDir: null,
    barDir: null,
    lettersDir: null,
    storiesDb: null,
    characters: null,
    transcodeM4a: false,
    stripVectors: false,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) {
        throw new Error(`Missing value after ${flag}`);
      }
      return argv[i];
    };
    switch (flag) {
      case "--stand":
        args.standDir = next();
        break;
      case "--audio":
        args.audioDir = next();
        break;
      case "--bar-dir":
        args.barDir = next();
        break;
      case "--letters-dir":
        args.lettersDir = next();
        break;
      case "--stories-db":
        args.storiesDb = next();
        break;
      case "--characters":
        args.characters = next()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--transcode-m4a":
        args.transcodeM4a = true;
        break;
      case "--strip-vectors":
        args.stripVectors = true;
        break;
      case "--out":
        args.out = next();
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return args;
}

function printHelp() {
  console.log(`Eidolon-SC Mobile 本地离线素材打包工具

用法:
  1) 打包 Spine 立绘（支持全量或按角色精选）:
     node scripts/pack-local-assets.mjs --stand <立绘目录> [--characters mano,rinze] [--out <输出.zip>]

  2) 打包 VA-283 酒吧 & 信件配乐音频（可选附带 iOS 硬件解码 .m4a）:
     node scripts/pack-local-assets.mjs --audio <桶根目录> [--transcode-m4a] [--out <输出.zip>]
     （也可分别传 --bar-dir <bar目录> --letters-dir <letters/music目录>）

  3) 导出只读离线剧情库 (.sqlite):
     node scripts/pack-local-assets.mjs --stories-db <原版eidolon.db> [--strip-vectors] [--out <输出.sqlite>]
`);
}

function loadCatalogMaps() {
  const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  const charIdToIdolId = new Map();
  const idolIdToCharId = new Map();
  for (const c of raw.characters ?? []) {
    if (typeof c.idol_id === "number") {
      charIdToIdolId.set(c.id, c.idol_id);
      idolIdToCharId.set(c.idol_id, c.id);
    }
  }
  return { charIdToIdolId, idolIdToCharId };
}

function walkFiles(dir, baseDir = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, baseDir, out);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, "/");
      out.push({ full, rel });
    }
  }
  return out;
}

/**
 * Standards-compliant streaming ZIP writer writing exact local file header sizes & CRC32
 * (no data-descriptor flag bit 3) so both OS extractors and `fflate.Unzip` streaming
 * decompression work reliably on multi-GB archives with < 30 MB peak memory.
 */
function createStreamingZipWriter(outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const fd = fs.openSync(outPath, "w");
  let offset = 0;
  const centralRecords = [];
  const seenNames = new Set();

  const writeBuf = (buf) => {
    fs.writeSync(fd, buf, 0, buf.length, offset);
    offset += buf.length;
  };

  return {
    has(relPath) {
      return seenNames.has(relPath);
    },
    size() {
      return seenNames.size;
    },
    addBytes(relPath, rawBytes) {
      if (seenNames.has(relPath)) return;
      seenNames.add(relPath);

      const buf = Buffer.isBuffer(rawBytes)
        ? rawBytes
        : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
      const nameBuf = Buffer.from(relPath, "utf8");
      const ext = path.extname(relPath).toLowerCase();
      const useStore = PRECOMPRESSED_EXTS.has(ext) || buf.length < 64;
      const method = useStore ? 0 : 8;
      const payload = useStore ? buf : zlib.deflateRawSync(buf, { level: 6 });
      const crc = zlib.crc32(buf) >>> 0;
      const localHeaderOffset = offset;

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
      localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
      localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag (no bit 3)
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(0, 10); // mod time
      localHeader.writeUInt16LE(0x5421, 12); // mod date
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(payload.length, 18);
      localHeader.writeUInt32LE(buf.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28); // extra length

      writeBuf(localHeader);
      writeBuf(nameBuf);
      writeBuf(payload);

      centralRecords.push({
        nameBuf,
        method,
        crc,
        compressedSize: payload.length,
        uncompressedSize: buf.length,
        localHeaderOffset,
      });
    },
    close() {
      try {
        const centralDirStart = offset;
        for (const rec of centralRecords) {
          const cd = Buffer.alloc(46);
          cd.writeUInt32LE(0x02014b50, 0); // Central dir signature
          cd.writeUInt16LE(20, 4); // Version made by
          cd.writeUInt16LE(20, 6); // Version needed
          cd.writeUInt16LE(0x0800, 8); // UTF-8 flag
          cd.writeUInt16LE(rec.method, 10);
          cd.writeUInt16LE(0, 12);
          cd.writeUInt16LE(0x5421, 14);
          cd.writeUInt32LE(rec.crc, 16);
          cd.writeUInt32LE(rec.compressedSize, 20);
          cd.writeUInt32LE(rec.uncompressedSize, 24);
          cd.writeUInt16LE(rec.nameBuf.length, 28);
          cd.writeUInt16LE(0, 30);
          cd.writeUInt16LE(0, 32);
          cd.writeUInt16LE(0, 34);
          cd.writeUInt16LE(0, 36);
          cd.writeUInt32LE(0, 38);
          cd.writeUInt32LE(rec.localHeaderOffset, 42);
          writeBuf(cd);
          writeBuf(rec.nameBuf);
        }
        const centralDirSize = offset - centralDirStart;
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(0, 4);
        eocd.writeUInt16LE(0, 6);
        eocd.writeUInt16LE(centralRecords.length, 8);
        eocd.writeUInt16LE(centralRecords.length, 10);
        eocd.writeUInt32LE(centralDirSize, 12);
        eocd.writeUInt32LE(centralDirStart, 16);
        eocd.writeUInt16LE(0, 20);
        writeBuf(eocd);
        return offset;
      } finally {
        fs.closeSync(fd);
      }
    },
    abort() {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      fs.rmSync(outPath, { force: true });
    },
  };
}

function addZipFile(zipWriter, relPath, bytes) {
  zipWriter.addBytes(relPath, bytes);
}

function checkFfmpegAvailable() {
  const res = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return res.status === 0;
}

function transcodeOggToM4a(oggPath, tmpDir) {
  const outPath = path.join(
    tmpDir,
    `${path.basename(oggPath, path.extname(oggPath))}-${Date.now()}-${Math.random().toString(36).slice(2)}.m4a`,
  );
  const res = spawnSync(
    "ffmpeg",
    ["-y", "-i", oggPath, "-vn", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", outPath],
    { stdio: "ignore" },
  );
  if (res.status !== 0 || !fs.existsSync(outPath)) {
    return null;
  }
  const bytes = new Uint8Array(fs.readFileSync(outPath));
  fs.rmSync(outPath, { force: true });
  return bytes;
}

function extractOutfitIdsFromListJson(parsed) {
  const ids = new Set();
  const pushId = (val) => {
    if (typeof val === "string" && val.trim()) {
      ids.add(val.trim().replace(/^\/+|\/+$/g, ""));
    }
  };
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === "object") pushId(item.id);
    }
    return ids;
  }
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.cards)) {
      for (const card of parsed.cards) {
        if (!card || typeof card !== "object") continue;
        if (card.everyday && typeof card.everyday === "object") pushId(card.everyday.id);
        if (card.stage && typeof card.stage === "object") pushId(card.stage.id);
      }
    }
    if (Array.isArray(parsed.outfits)) {
      for (const item of parsed.outfits) {
        if (item && typeof item === "object") pushId(item.id);
      }
    }
  }
  return ids;
}

function packStandAssets(standDir, characters, zipEntries) {
  const root = path.resolve(standDir);
  if (!fs.existsSync(root)) {
    throw new Error(`Stand directory does not exist: ${root}`);
  }
  const outfitsDir = path.join(root, "outfits");
  const thumbsDir = path.join(root, "thumbnails");
  // Support both upstream `corpus/stand` build layout (`source/assets/spine/idols`) and deployed bucket layout (`spine/idols`).
  const candidateSpineDirs = [
    path.join(root, "spine", "idols"),
    path.join(root, "source", "assets", "spine", "idols"),
  ];
  const spineIdolsDir = candidateSpineDirs.find((d) => fs.existsSync(d)) ?? null;

  if (!fs.existsSync(outfitsDir) || !spineIdolsDir) {
    throw new Error(
      `Stand directory must contain outfits/ and either spine/idols/ or source/assets/spine/idols/: ${root}`,
    );
  }

  const { charIdToIdolId, idolIdToCharId } = loadCatalogMaps();

  let selectedIdolIds = null;
  if (characters && characters.length > 0) {
    selectedIdolIds = new Set();
    for (const token of characters) {
      if (/^\d+$/.test(token)) {
        selectedIdolIds.add(Number(token));
      } else if (charIdToIdolId.has(token)) {
        selectedIdolIds.add(charIdToIdolId.get(token));
      } else {
        throw new Error(`Unknown character id or idol_id: ${token}`);
      }
    }
  }

  let fileCount = 0;
  let totalBytes = 0;
  const includedIdolIds = new Set();
  const includedOutfitIds = new Set();

  const outfitFiles = fs
    .readdirSync(outfitsDir)
    .filter((f) => /^\d+\.json$/.test(f))
    .sort();

  for (const file of outfitFiles) {
    const idolId = Number(file.slice(0, -5));
    if (selectedIdolIds && !selectedIdolIds.has(idolId)) continue;
    const fullPath = path.join(outfitsDir, file);
    const rawBytes = new Uint8Array(fs.readFileSync(fullPath));
    addZipFile(zipEntries, `outfits/${file}`, rawBytes);
    fileCount += 1;
    totalBytes += rawBytes.byteLength;
    includedIdolIds.add(idolId);

    try {
      const parsed = JSON.parse(Buffer.from(rawBytes).toString("utf8"));
      for (const outfitId of extractOutfitIdsFromListJson(parsed)) {
        includedOutfitIds.add(outfitId);
      }
    } catch {
      // Ignore malformed outfit JSON entries.
    }
  }

  for (const outfitId of Array.from(includedOutfitIds).sort()) {
    const outfitDir = path.join(spineIdolsDir, ...outfitId.split("/"));
    if (fs.existsSync(outfitDir)) {
      for (const { full, rel } of walkFiles(outfitDir)) {
        const bytes = new Uint8Array(fs.readFileSync(full));
        addZipFile(zipEntries, `spine/idols/${outfitId}/${rel}`, bytes);
        fileCount += 1;
        totalBytes += bytes.byteLength;
      }
    }
    if (fs.existsSync(thumbsDir)) {
      for (const ext of [".png", ".jpg", ".webp"]) {
        const thumbPath = path.join(thumbsDir, ...`${outfitId}${ext}`.split("/"));
        if (fs.existsSync(thumbPath)) {
          const bytes = new Uint8Array(fs.readFileSync(thumbPath));
          addZipFile(zipEntries, `thumbnails/${outfitId}${ext}`, bytes);
          fileCount += 1;
          totalBytes += bytes.byteLength;
        }
      }
    }
  }

  return {
    fileCount,
    totalBytes,
    idolIds: Array.from(includedIdolIds).sort((a, b) => a - b),
    characterIds: Array.from(includedIdolIds)
      .sort((a, b) => a - b)
      .map((id) => idolIdToCharId.get(id))
      .filter(Boolean),
    outfitCount: includedOutfitIds.size,
  };
}

function packAudioAssets(opts, zipEntries) {
  const barDir = opts.barDir
    ? path.resolve(opts.barDir)
    : opts.audioDir
      ? path.join(path.resolve(opts.audioDir), "bar")
      : null;
  const lettersDir = opts.lettersDir
    ? path.resolve(opts.lettersDir)
    : opts.audioDir
      ? path.join(path.resolve(opts.audioDir), "letters", "music")
      : null;

  const canTranscode = opts.transcodeM4a && checkFfmpegAvailable();
  if (opts.transcodeM4a && !canTranscode) {
    console.warn("[warn] --transcode-m4a requested, but `ffmpeg` was not found in PATH; keeping original .ogg files.");
  }

  const tmpDir = canTranscode ? fs.mkdtempSync(path.join(os.tmpdir(), "eidolon-pack-")) : null;
  let fileCount = 0;
  let totalBytes = 0;
  let transcodedCount = 0;

  try {
    if (barDir && fs.existsSync(barDir)) {
      for (const { full, rel } of walkFiles(barDir)) {
        const targetRel = `bar/${rel}`;
        const bytes = new Uint8Array(fs.readFileSync(full));
        addZipFile(zipEntries, targetRel, bytes);
        fileCount += 1;
        totalBytes += bytes.byteLength;

        if (canTranscode && rel.toLowerCase().endsWith(".ogg")) {
          const m4aSiblingPath = `${full.slice(0, -4)}.m4a`;
          const m4aRel = `${targetRel.slice(0, -4)}.m4a`;
          if (!fs.existsSync(m4aSiblingPath) && !zipEntries.has(m4aRel)) {
            const m4aBytes = transcodeOggToM4a(full, tmpDir);
            if (m4aBytes) {
              addZipFile(zipEntries, m4aRel, m4aBytes);
              fileCount += 1;
              totalBytes += m4aBytes.byteLength;
              transcodedCount += 1;
            }
          }
        }
      }
    }

    if (lettersDir && fs.existsSync(lettersDir)) {
      for (const { full, rel } of walkFiles(lettersDir)) {
        const targetRel = `letters/music/${rel}`;
        const bytes = new Uint8Array(fs.readFileSync(full));
        addZipFile(zipEntries, targetRel, bytes);
        fileCount += 1;
        totalBytes += bytes.byteLength;
      }
    }
  } finally {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return { fileCount, totalBytes, transcodedCount };
}

async function exportStoriesSqlite(sourceDbPath, outPath, stripVectors) {
  const { DatabaseSync } = await import("node:sqlite");
  const absSrc = path.resolve(sourceDbPath);
  if (!fs.existsSync(absSrc)) {
    throw new Error(`Source eidolon.db does not exist: ${absSrc}`);
  }
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  if (fs.existsSync(absOut)) {
    fs.rmSync(absOut, { force: true });
  }

  const src = new DatabaseSync(absSrc, { readOnly: true });
  const dst = new DatabaseSync(absOut);

  try {
    const srcTables = new Set(
      src
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map((r) => r.name),
    );
    for (const req of ["episodes", "episode_cast", "episode_lines", "episode_passages"]) {
      if (!srcTables.has(req)) {
        throw new Error(`Source DB is missing required story table: ${req}`);
      }
    }

    dst.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = OFF;
      CREATE TABLE episodes (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        imported_from TEXT NOT NULL DEFAULT 'csv',
        imported_at TEXT NOT NULL
      );
      CREATE TABLE episode_cast (
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        character_id TEXT NOT NULL,
        PRIMARY KEY (episode_id, character_id)
      );
      CREATE INDEX episode_cast_character ON episode_cast(character_id);
      CREATE TABLE episode_lines (
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        ja TEXT NOT NULL,
        zh TEXT NOT NULL,
        PRIMARY KEY (episode_id, seq)
      );
      CREATE TABLE episode_passages (
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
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
      CREATE TABLE story_pack_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const FTS_SEGMENT_RE =
      /[\u3005-\u3007\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[A-Za-z0-9]+/g;
    const tokenizeForFts = (text) => {
      const normalized = String(text).normalize("NFKC");
      const tokens = [];
      FTS_SEGMENT_RE.lastIndex = 0;
      let m;
      while ((m = FTS_SEGMENT_RE.exec(normalized)) !== null) {
        const seg = m[0];
        if (seg.charCodeAt(0) <= 0x7f) {
          tokens.push(seg.toLowerCase());
        } else if (seg.length <= 2) {
          tokens.push(seg);
        } else {
          for (let i = 0; i < seg.length - 1; i += 1) {
            tokens.push(seg.slice(i, i + 2));
          }
        }
      }
      return tokens.join(" ");
    };

    const hasImportedFrom = src
      .prepare(`PRAGMA table_info(episodes)`)
      .all()
      .some((c) => c.name === "imported_from");

    dst.exec("BEGIN");
    const insEpisode = dst.prepare(
      `INSERT INTO episodes (id, category, source, title, imported_from, imported_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const episodes = src
      .prepare(
        hasImportedFrom
          ? `SELECT id, category, source, title, imported_from, imported_at FROM episodes ORDER BY id`
          : `SELECT id, category, source, title, 'csv' AS imported_from, imported_at FROM episodes ORDER BY id`,
      )
      .all();
    for (const e of episodes) {
      insEpisode.run(e.id, e.category, e.source, e.title, e.imported_from ?? "csv", e.imported_at ?? "");
    }

    const insCast = dst.prepare(
      `INSERT INTO episode_cast (episode_id, character_id) VALUES (?, ?)`,
    );
    const castRows = src.prepare(`SELECT episode_id, character_id FROM episode_cast`).all();
    for (const c of castRows) {
      insCast.run(c.episode_id, c.character_id);
    }

    const insLine = dst.prepare(
      `INSERT INTO episode_lines (episode_id, seq, speaker, ja, zh) VALUES (?, ?, ?, ?, ?)`,
    );
    const lineRows = src
      .prepare(`SELECT episode_id, seq, speaker, ja, zh FROM episode_lines ORDER BY episode_id, seq`)
      .all();
    for (const l of lineRows) {
      insLine.run(l.episode_id, l.seq, l.speaker ?? "", l.ja ?? "", l.zh ?? "");
    }

    const insPassage = dst.prepare(
      `INSERT INTO episode_passages (episode_id, seq, text, model, embedding) VALUES (?, ?, ?, ?, ?)`,
    );
    const insFts = dst.prepare(
      `INSERT INTO episode_passages_fts (rowid, tokens) VALUES (?, ?)`,
    );
    const emptyBlob = new Uint8Array(0);
    const passageRows = src
      .prepare(`SELECT episode_id, seq, text, model, embedding FROM episode_passages ORDER BY episode_id, seq`)
      .all();
    for (const p of passageRows) {
      const info = insPassage.run(
        p.episode_id,
        p.seq,
        p.text ?? "",
        stripVectors ? "" : (p.model ?? ""),
        stripVectors ? emptyBlob : (p.embedding ?? emptyBlob),
      );
      const tokens = tokenizeForFts(p.text ?? "");
      if (tokens) {
        insFts.run(info.lastInsertRowid, tokens);
      }
    }

    const insMeta = dst.prepare(`INSERT INTO story_pack_meta (key, value) VALUES (?, ?)`);
    insMeta.run("format_version", "1");
    insMeta.run("exported_at", new Date().toISOString());
    insMeta.run("strip_vectors", stripVectors ? "1" : "0");
    insMeta.run("episode_count", String(episodes.length));
    dst.exec("COMMIT");
    dst.exec("VACUUM");

    const stat = fs.statSync(absOut);
    console.log(
      `[stories] exported ${episodes.length} episodes, ${passageRows.length} passages (${(stat.size / (1024 * 1024)).toFixed(2)} MB) -> ${absOut}`,
    );
  } finally {
    src.close();
    dst.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const hasZipTarget = Boolean(args.standDir || args.audioDir || args.barDir || args.lettersDir);
  if (!hasZipTarget && !args.storiesDb) {
    printHelp();
    process.exit(1);
  }

  if (args.storiesDb) {
    const out = args.out && !hasZipTarget ? args.out : path.resolve("eidolon-stories.sqlite");
    await exportStoriesSqlite(args.storiesDb, out, args.stripVectors);
  }

  if (hasZipTarget) {
    const manifest = {
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      kinds: [],
    };
    const defaultKind =
      args.standDir && !(args.audioDir || args.barDir || args.lettersDir)
        ? "stand"
        : !args.standDir
          ? "audio"
          : "assets";
    const outPath = path.resolve(args.out || `eidolon-${defaultKind}-pack.zip`);
    const zipWriter = createStreamingZipWriter(outPath);

    try {
      if (args.standDir) {
        const standSummary = packStandAssets(args.standDir, args.characters, zipWriter);
        manifest.kinds.push("stand");
        manifest.stand = standSummary;
        console.log(
          `[stand] collected ${standSummary.fileCount} files (${standSummary.characterIds.length} characters, ${standSummary.outfitCount} outfits, ${(standSummary.totalBytes / (1024 * 1024)).toFixed(2)} MB)`,
        );
      }

      if (args.audioDir || args.barDir || args.lettersDir) {
        const audioSummary = packAudioAssets(args, zipWriter);
        manifest.kinds.push("audio");
        manifest.audio = audioSummary;
        console.log(
          `[audio] collected ${audioSummary.fileCount} files (transcoded ${audioSummary.transcodedCount} .m4a, ${(audioSummary.totalBytes / (1024 * 1024)).toFixed(2)} MB)`,
        );
      }

      if (zipWriter.size() === 0) {
        throw new Error("No matching asset files were found to pack.");
      }

      addZipFile(
        zipWriter,
        "pack-manifest.json",
        new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), "utf8")),
      );

      const finalBytes = zipWriter.close();
      console.log(
        `[zip] wrote ${outPath} (${(finalBytes / (1024 * 1024)).toFixed(2)} MB)`,
      );
    } catch (err) {
      zipWriter.abort();
      throw err;
    }
  }
}

main().catch((err) => {
  console.error(`[error] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
