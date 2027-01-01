// Shared contracts, path safety guards, MIME helpers, and manifest parsers for
// standalone local asset packs (Spine stands, bar/letter audio, and story corpus SQLite).

export type LocalPackKind = "stand" | "audio" | "stories";

export interface StandPackStatus {
  installed: boolean;
  fileCount: number;
  totalBytes: number;
  characterIds: string[];
  idolIds: number[];
  outfitCount: number;
  updatedAt: string | null;
}

export interface AudioPackStatus {
  installed: boolean;
  fileCount: number;
  totalBytes: number;
  barTrackCount: number;
  barSfxCount: number;
  letterMusicCount: number;
  hasM4a: boolean;
  updatedAt: string | null;
}

export interface StoriesPackStatus {
  installed: boolean;
  episodeCount: number;
  characterCount: number;
  totalBytes: number;
  hasVectors: boolean;
  vectorModel: string | null;
  updatedAt: string | null;
}

export interface LocalPacksStatus {
  /** An interrupted ZIP install is still awaiting recovery. Stories are separate. */
  recoveryError?: string;
  stand: StandPackStatus;
  audio: AudioPackStatus;
  stories: StoriesPackStatus;
}

export interface LocalPackFileResult {
  bytes: Uint8Array;
  contentType: string;
}

export interface LocalPackUploadStart {
  uploadId: string;
  chunkSize: number;
}

export interface LocalPackImportResult {
  kind: LocalPackKind;
  installedKinds: LocalPackKind[];
  status: LocalPacksStatus;
}

/**
 * Runtime storage provider injected into `LocalRouter` (backed by filesystem on Node dev preview
 * and `expo-file-system` + `expo-sqlite` on iOS/Android native host).
 */
export interface LocalPackProvider {
  getStatus(): LocalPacksStatus;
  /** Checks whether a given normalized relative file (e.g. `outfits/1.json`, `bar/manifest.json`) exists in local packs. */
  hasFile(relPath: string): boolean;
  /** Reads a file from installed local packs by normalized relative path, or returns null if missing. */
  readFile(relPath: string): Promise<LocalPackFileResult | null>;
  /** Starts a chunked upload session for a `.zip` or `.sqlite` pack. */
  startUpload(params: {
    filename: string;
    totalBytes: number;
    kind?: LocalPackKind;
  }): Promise<LocalPackUploadStart>;
  /** Appends a binary chunk to an in-progress upload session. */
  appendUploadChunk(uploadId: string, chunk: Uint8Array): Promise<void>;
  /** Finalizes, validates, and installs an uploaded pack, removing the staging temp file. */
  commitUpload(uploadId: string): Promise<LocalPackImportResult>;
  /** Aborts and deletes an in-progress upload session. */
  abortUpload(uploadId: string): Promise<void>;
  /** Downloads a pack directly from an HTTP(S) URL onto disk and installs it. */
  importFromUrl?(url: string, kind?: LocalPackKind): Promise<LocalPackImportResult>;
  /** Uninstalls a pack kind and releases its disk storage. */
  removePack(kind: LocalPackKind): Promise<LocalPacksStatus>;
}

export const LOCAL_PACK_FILES_PREFIX = "/api/local/packs/files";
export const MAX_LOCAL_PACK_CHUNK_BYTES = 4 * 1024 * 1024;
export const DEFAULT_LOCAL_PACK_CHUNK_BYTES = 2 * 1024 * 1024;
/** Maximum uncompressed file count allowed inside a single imported zip pack. */
export const MAX_PACK_ZIP_ENTRIES = 25_000;

const SQLITE_HEADER = "SQLite format 3\0";

export const PACK_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".json": "application/json; charset=utf-8",
  ".atlas": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

export function createEmptyLocalPacksStatus(): LocalPacksStatus {
  return {
    stand: {
      installed: false,
      fileCount: 0,
      totalBytes: 0,
      characterIds: [],
      idolIds: [],
      outfitCount: 0,
      updatedAt: null,
    },
    audio: {
      installed: false,
      fileCount: 0,
      totalBytes: 0,
      barTrackCount: 0,
      barSfxCount: 0,
      letterMusicCount: 0,
      hasM4a: false,
      updatedAt: null,
    },
    stories: {
      installed: false,
      episodeCount: 0,
      characterCount: 0,
      totalBytes: 0,
      hasVectors: false,
      vectorModel: null,
      updatedAt: null,
    },
  };
}

/**
 * Normalizes and validates a relative path inside a local asset pack or zip archive.
 * Rejects path traversal (`..`), absolute paths, backslashes-as-drive-letters, control chars,
 * and hidden OS metadata entries (`__MACOSX`, `.DS_Store`).
 */
export function normalizePackRelPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.replace(/\\/g, "/").trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) {
    cleaned = cleaned.replace(/^\/+/, "");
    if (/^[A-Za-z]:/.test(cleaned)) return null;
  }
  const segments = cleaned.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (seg === "." || seg === "..") return null;
    if (/[\x00-\x1f\x7f]/.test(seg)) return null;
    if (seg === "__MACOSX" || seg === ".DS_Store" || seg.startsWith("._")) return null;
  }
  return segments.join("/");
}

/**
 * Strips an optional single top-level wrapper folder inside a zip (e.g. `eidolon-stand-pack/outfits/1.json`
 * -> `outfits/1.json`) when the wrapped path begins with one of the known bucket roots.
 */
export function unwrapBucketRelPath(raw: string): string | null {
  const normalized = normalizePackRelPath(raw);
  if (!normalized) return null;
  const knownRoots = ["outfits/", "spine/", "thumbnails/", "bar/", "letters/"];
  for (const root of knownRoots) {
    if (normalized.startsWith(root)) return normalized;
  }
  if (normalized === "pack-manifest.json") return normalized;
  const slash = normalized.indexOf("/");
  if (slash > 0) {
    const rest = normalized.slice(slash + 1);
    for (const root of knownRoots) {
      if (rest.startsWith(root)) return rest;
    }
    if (rest === "pack-manifest.json") return rest;
  }
  return null;
}

export function classifyPackFile(relPath: string): "stand" | "audio" | null {
  if (
    relPath.startsWith("outfits/") ||
    relPath.startsWith("spine/") ||
    relPath.startsWith("thumbnails/")
  ) {
    return "stand";
  }
  if (relPath.startsWith("bar/") || relPath.startsWith("letters/")) {
    return "audio";
  }
  return null;
}

export function mimeTypeForPackPath(relPath: string): string {
  const clean = relPath.split("?")[0] ?? relPath;
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = clean.slice(dot).toLowerCase();
  return PACK_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function isSqliteHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SQLITE_HEADER.length) return false;
  for (let i = 0; i < SQLITE_HEADER.length; i += 1) {
    if (bytes[i] !== SQLITE_HEADER.charCodeAt(i)) return false;
  }
  return true;
}

export function isZipHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

/**
 * Computes stand & audio pack metadata summaries from a flat list of installed relative file paths + byte sizes.
 */
export function summarizeAssetFiles(
  entries: ReadonlyArray<{ relPath: string; bytes: number }>,
  updatedAt: string,
  idolIdToCharId?: ReadonlyMap<number, string>,
): { stand: StandPackStatus | null; audio: AudioPackStatus | null } {
  let standFiles = 0;
  let standBytes = 0;
  const idolIds = new Set<number>();
  const outfitDirs = new Set<string>();

  let audioFiles = 0;
  let audioBytes = 0;
  const barTracks = new Set<string>();
  const barSfx = new Set<string>();
  const letterMusic = new Set<string>();
  let hasM4a = false;

  for (const { relPath, bytes } of entries) {
    const bucket = classifyPackFile(relPath);
    if (bucket === "stand") {
      standFiles += 1;
      standBytes += bytes;
      const outfitMatch = /^outfits\/(\d+)\.json$/.exec(relPath);
      if (outfitMatch) {
        idolIds.add(Number(outfitMatch[1]));
      }
      const spineMatch = /^spine\/idols\/(.+)\/data\.json$/.exec(relPath);
      if (spineMatch) {
        outfitDirs.add(spineMatch[1]);
      }
    } else if (bucket === "audio") {
      audioFiles += 1;
      audioBytes += bytes;
      const trackMatch = /^bar\/music\/([^/]+)\.(ogg|m4a)$/i.exec(relPath);
      if (trackMatch) {
        barTracks.add(trackMatch[1]);
        if (trackMatch[2].toLowerCase() === "m4a") hasM4a = true;
      }
      const sfxMatch = /^bar\/sfx\/([^/]+)\.(ogg|m4a)$/i.exec(relPath);
      if (sfxMatch) {
        barSfx.add(sfxMatch[1]);
        if (sfxMatch[2].toLowerCase() === "m4a") hasM4a = true;
      }
      const letterMatch = /^letters\/music\/([^/]+)\.(m4a|mp3|ogg)$/i.exec(relPath);
      if (letterMatch) {
        letterMusic.add(letterMatch[1]);
        if (letterMatch[2].toLowerCase() === "m4a") hasM4a = true;
      }
    }
  }

  const sortedIdolIds = Array.from(idolIds).sort((a, b) => a - b);
  const characterIds: string[] = [];
  if (idolIdToCharId) {
    for (const id of sortedIdolIds) {
      const charId = idolIdToCharId.get(id);
      if (charId) characterIds.push(charId);
    }
  }

  const stand: StandPackStatus | null =
    standFiles > 0
      ? {
          installed: true,
          fileCount: standFiles,
          totalBytes: standBytes,
          characterIds,
          idolIds: sortedIdolIds,
          outfitCount: outfitDirs.size,
          updatedAt,
        }
      : null;

  const audio: AudioPackStatus | null =
    audioFiles > 0
      ? {
          installed: true,
          fileCount: audioFiles,
          totalBytes: audioBytes,
          barTrackCount: barTracks.size,
          barSfxCount: barSfx.size,
          letterMusicCount: letterMusic.size,
          hasM4a,
          updatedAt,
        }
      : null;

  return { stand, audio };
}

export class LocalPackError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "LocalPackError";
    this.status = status;
  }
}
