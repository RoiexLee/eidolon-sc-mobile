// Local SQLite `photos` table storage and background image generation lifecycle manager,
// ported from `backend/src/eidolon/photos.py` and `backend/src/eidolon/store.py`.

import type { Photo } from "@/lib/api";
import type { LocalImage } from "@/lib/localOwnKeys";
import type { LocalStore } from "@mobile/engine/db/store";
import type { ServiceStatusTracker, StatusService } from "@mobile/engine/serviceStatus";
import {
  detectImageMime,
  generateImageBytes,
  ImageGenerationError,
  type DetectedImageMime,
  type PhotoFailure,
} from "./imageGeneration";
import {
  buildNovelAiPrompt,
  buildOpenAiImagePrompt,
  type PhotoCharacter,
} from "./photoPrompt";
import { ensureWebpBytes } from "./webpCodec";

interface PhotoStatusRow extends Record<string, unknown> {
  id: string;
  message_id?: number | null;
  status: string;
  reason: string | null;
}

interface PhotoImageRow extends Record<string, unknown> {
  status: string;
  image_blob: unknown;
}

export interface CreatePendingPhotoInput {
  conversationId: string;
  messageId?: number | null;
  characterId: string;
  tag: string;
  prompt?: string | null;
  now?: Date | string;
}

export interface RunPhotoGenerationTaskParams {
  store: LocalStore;
  photoId: string;
  config: LocalImage;
  character: PhotoCharacter;
  tag: string;
  style?: string;
  /** Whether generation runs on the user's own key (defaults to true in local direct mode). */
  ownKey?: boolean;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  seed?: number;
  statusTracker?: Pick<ServiceStatusTracker, "record">;
  recordServiceStatus?: (service: StatusService, ok: boolean) => void;
  now?: () => Date;
}

function toIsoTimestamp(value?: Date | string): string {
  if (typeof value === "string") return value;
  return (value ?? new Date()).toISOString();
}

/** Generates a 32-character lowercase hexadecimal ID matching upstream `uuid.uuid4().hex`. */
export function generatePhotoId(): string {
  const bytes = new Uint8Array(16);
  const g = globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } };
  if (g.crypto?.getRandomValues) {
    g.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function normalizePhotoStatus(raw: string): Photo["status"] {
  if (raw === "ready") return "ready";
  if (raw === "failed") return "failed";
  return "pending";
}

function toUint8Array(blob: unknown): Uint8Array | null {
  if (blob instanceof Uint8Array) {
    return blob.slice();
  }
  if (blob instanceof ArrayBuffer) {
    return new Uint8Array(blob.slice(0));
  }
  if (ArrayBuffer.isView(blob)) {
    return new Uint8Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
  }
  return null;
}

/**
 * Inserts a new pending photo row in `photos` and returns its API-shaped `Photo` descriptor
 * (`status: "pending"` matching `frontend/src/lib/api.ts:PhotoStatus` and `backend/src/eidolon/store.py`).
 */
export async function createPendingPhoto(
  store: LocalStore,
  input: CreatePendingPhotoInput,
): Promise<Photo> {
  const id = generatePhotoId();
  const ts = toIsoTimestamp(input.now);
  await store.enqueueWrite(() => {
    store.getDatabase().run(
      `INSERT INTO photos (
         id, conversation_id, message_id, character_id, tag, prompt,
         status, reason, image_blob, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`,
      [
        id,
        input.conversationId,
        input.messageId ?? null,
        input.characterId,
        input.tag,
        input.prompt ?? null,
        ts,
        ts,
      ],
    );
  });
  return { id, status: "pending", reason: null };
}

/** Binds an already-created photo row to its persisted character reply `message_id`. */
export async function attachPhotoToMessage(
  store: LocalStore,
  photoId: string,
  messageId: number,
  now?: Date | string,
): Promise<boolean> {
  const ts = toIsoTimestamp(now);
  return store.enqueueWrite(() => {
    const res = store.getDatabase().run(
      `UPDATE photos SET message_id = ?, updated_at = ? WHERE id = ?`,
      [messageId, ts, photoId],
    );
    return res.changes > 0;
  });
}

/** Reads the current status of `photoId` in exact `frontend/src/lib/api.ts:Photo` shape. */
export function getPhotoStatus(store: LocalStore, photoId: string): Photo | null {
  const row = store.getDatabase().get<PhotoStatusRow>(
    `SELECT id, status, reason FROM photos WHERE id = ?`,
    [photoId],
  );
  if (!row) return null;
  return {
    id: row.id,
    status: normalizePhotoStatus(row.status),
    reason: row.reason ?? null,
  };
}

/**
 * Reads the binary image bytes of a `"ready"` photo from `photos.image_blob` and detects its MIME
 * (`image/webp` / `image/png` / `image/jpeg`). Returns `null` if missing, not ready, or empty.
 */
export function getPhotoImage(
  store: LocalStore,
  photoId: string,
): { bytes: Uint8Array; contentType: DetectedImageMime } | null {
  const row = store.getDatabase().get<PhotoImageRow>(
    `SELECT status, image_blob FROM photos WHERE id = ?`,
    [photoId],
  );
  if (!row || row.status !== "ready") return null;
  const bytes = toUint8Array(row.image_blob);
  if (!bytes || bytes.byteLength === 0) return null;
  const contentType = detectImageMime(bytes) ?? "image/webp";
  return { bytes, contentType };
}

/**
 * Batch-fetches `Photo` descriptors keyed by `message_id` so `GET /api/conversations/:id/messages`
 * can attach `photo` onto character replies without N+1 queries.
 */
export function listPhotosByMessageIds(
  store: LocalStore,
  messageIds: readonly number[],
): Map<number, Photo> {
  const out = new Map<number, Photo>();
  if (messageIds.length === 0) return out;
  const uniqueIds = Array.from(new Set(messageIds));
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = store.getDatabase().all<PhotoStatusRow>(
    `SELECT id, message_id, status, reason
     FROM photos
     WHERE message_id IN (${placeholders})
     ORDER BY rowid ASC`,
    uniqueIds,
  );
  for (const row of rows) {
    if (row.message_id == null) continue;
    out.set(Number(row.message_id), {
      id: row.id,
      status: normalizePhotoStatus(row.status),
      reason: row.reason ?? null,
    });
  }
  return out;
}

/** Marks a pending photo as ready with its generated image bytes (converting valid PNG/JPEG to WebP). */
export async function completePhoto(
  store: LocalStore,
  photoId: string,
  bytes: Uint8Array,
  opts?: { prompt?: string | null; now?: Date | string },
): Promise<boolean> {
  const storedBytes = await ensureWebpBytes(bytes);
  if (!storedBytes) return failPhoto(store, photoId, "bad_image", opts);
  return saveReadyWebp(store, photoId, storedBytes, opts);
}

// generateImageBytes has already decoded or transcoded the service response.
function saveReadyWebp(
  store: LocalStore, photoId: string, storedBytes: Uint8Array,
  opts?: { prompt?: string | null; now?: Date | string },
): Promise<boolean> {
  const ts = toIsoTimestamp(opts?.now);
  return store.enqueueWrite(() => {
    const res = store.getDatabase().run(
      `UPDATE photos
       SET status = 'ready',
           reason = NULL,
           image_blob = ?,
           prompt = COALESCE(?, prompt),
           updated_at = ?
       WHERE id = ? AND status IN ('pending', 'generating')`,
      [storedBytes, opts?.prompt ?? null, ts, photoId],
    );
    return res.changes > 0;
  });
}

/** Marks a pending photo as failed with a standardized `PhotoFailure` reason. */
export async function failPhoto(
  store: LocalStore,
  photoId: string,
  reason: PhotoFailure,
  opts?: { prompt?: string | null; now?: Date | string },
): Promise<boolean> {
  const ts = toIsoTimestamp(opts?.now);
  return store.enqueueWrite(() => {
    const res = store.getDatabase().run(
      `UPDATE photos
       SET status = 'failed',
           reason = ?,
           image_blob = NULL,
           prompt = COALESCE(?, prompt),
           updated_at = ?
       WHERE id = ? AND status IN ('pending', 'generating')`,
      [reason, opts?.prompt ?? null, ts, photoId],
    );
    return res.changes > 0;
  });
}

/** Drops an unattached or discarded photo row (e.g. when a turn aborted before saving the reply). */
export async function dropPhoto(store: LocalStore, photoId: string): Promise<boolean> {
  return store.enqueueWrite(() => {
    const res = store.getDatabase().run(`DELETE FROM photos WHERE id = ?`, [photoId]);
    return res.changes > 0;
  });
}

/**
 * Runs a background image generation task for `photoId`, persisting either `status='ready'` +
 * `image_blob` or `status='failed'` + `reason` (never leaving the row stuck pending).
 */
export async function runPhotoGenerationTask(
  params: RunPhotoGenerationTaskParams,
): Promise<Photo> {
  const ownKey = params.ownKey ?? true;
  const nowFn = params.now ?? (() => new Date());
  let promptText: string | null = null;

  try {
    const imagePrompt =
      params.config.api_format === "openai"
        ? buildOpenAiImagePrompt(params.character, params.tag, params.style)
        : buildNovelAiPrompt(params.character, params.tag, params.style);
    promptText = imagePrompt.positive;

    const generated = await generateImageBytes(params.config, imagePrompt, {
      ownKey,
      fetchImpl: params.fetchImpl,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      seed: params.seed,
      statusTracker: params.statusTracker,
      recordServiceStatus: params.recordServiceStatus,
    });

    await saveReadyWebp(params.store, params.photoId, generated.bytes, {
      prompt: promptText,
      now: nowFn(),
    });
    return { id: params.photoId, status: "ready", reason: null };
  } catch (err) {
    let reason: PhotoFailure;
    if (err instanceof ImageGenerationError) {
      reason = err.reason;
    } else {
      reason = ownKey ? "own_key_failed" : "service_error";
    }
    try {
      await failPhoto(params.store, params.photoId, reason, {
        prompt: promptText,
        now: nowFn(),
      });
    } catch {
      // Store may already be closed during teardown.
    }
    return { id: params.photoId, status: "failed", reason };
  }
}

/**
 * Marks any stale in-flight photos left over from a previous session/restart as
 * `status='failed', reason='timeout'` (`backend/src/eidolon/store.py:give_up_photos`).
 */
export async function failStaleGeneratingPhotos(
  store: LocalStore,
  now?: Date | string,
): Promise<number> {
  const ts = toIsoTimestamp(now);
  return store.enqueueWrite(() => {
    const res = store.getDatabase().run(
      `UPDATE photos
       SET status = 'failed', reason = 'timeout', updated_at = ?
       WHERE status IN ('pending', 'generating')`,
      [ts],
    );
    return res.changes;
  });
}
