// Pure-local data package export & import engine implementing Eidolon-SC FORMAT 1-5
// (`docs/data-package-format.md`, `backend/src/eidolon/data_package.py`,
// `backend/src/eidolon/data_package_api.py`, and `frontend/src/lib/dataPackage.ts`).

import { strToU8, Unzip, UnzipInflate, UnzipPassThrough, unzipSync, zipSync } from "fflate";

import type { AffinityChange, Tier } from "@/lib/affinity";
import type {
  Birthday,
  City,
  DataPackageImported,
  EventKind,
  Gender,
  ProducerProfile,
  Segment,
} from "@/lib/api";
import type { Category } from "@/lib/dataPackage";
import { stripDeliveryCues } from "@mobile/engine/conversation/deliveryCues";
import { formatReply, ReplyStreamParser } from "@mobile/engine/conversation/replyFormat";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import {
  hasMemoriesFtsTable,
  indexTokensForFts,
  MAX_MEMORY_LENGTH,
} from "@mobile/engine/enhancement/memory";
import { beijingDayOf } from "@mobile/engine/gameplay/affinity";
import { FEWEST_DAYS, isValidIsoDay, MOST_DAYS } from "@mobile/engine/gameplay/cycles";
import { detectImageMime } from "@mobile/engine/photos/imageGeneration";
import { generatePhotoId } from "@mobile/engine/photos/photos";
import { ensureWebpBytes } from "@mobile/engine/photos/webpCodec";
import { getBundledCharacter, getBundledGift } from "@mobile/engine/prompt/catalog";
import { DEFAULT_TIMEZONE, effectiveTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";

export const DATA_PACKAGE_FORMAT = 5;
export const DATA_PACKAGE_CATEGORIES = [
  "conversations",
  "photos",
  "memories",
  "profile",
  "cycles",
  "letters",
] as const satisfies readonly Category[];

export type DataPackageCategory = (typeof DATA_PACKAGE_CATEGORIES)[number];

export const MAX_PACKAGE_BYTES = 200 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_DATA_BYTES = 200 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
export const MAX_PICTURES_BYTES = 200 * 1024 * 1024;

const REACH_OUTS_SINCE = 2;
const UNWELL_SINCE = 3;
const CYCLES_SINCE = 3;
const CITY_SINCE = 4;
const LETTERS_SINCE = 5;

const MANIFEST_ENTRY = "manifest.json";
const DATA_ENTRY = "data.json";
const PHOTO_ENTRY_RE = /^photos\/([0-9A-Za-z_-]{1,100})\.webp$/;
const PHOTO_ID_RE = /^[0-9A-Za-z_-]{1,100}$/;

const MAX_FORM_OF_ADDRESS_LENGTH = 20;
const MAX_CITY_PART_LENGTH = 40;
const MAX_TIMEZONE_LENGTH = 100;
const MAX_ID_LENGTH = 100;
const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const VALID_CATEGORIES: ReadonlySet<string> = new Set(DATA_PACKAGE_CATEGORIES);
const VALID_TIERS: ReadonlySet<string> = new Set<Tier>([
  "cold",
  "distant",
  "trust",
  "close",
  "intimate",
]);
const VALID_EVENT_KINDS: ReadonlySet<string> = new Set<EventKind>([
  "hung_up",
  "gift",
  "ended",
  "unwell",
]);
const VALID_PHOTO_REASONS: ReadonlySet<string> = new Set([
  "timeout",
  "service_error",
  "bad_image",
  "own_key_failed",
  "used_up",
]);
const VALID_LETTER_OCCASIONS: ReadonlySet<string> = new Set([
  "close",
  "intimate",
  "complete",
  "her_birthday",
  "producer_birthday",
  "anniversary",
]);

const ISO_TIME_WITH_ZONE_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|([+-])(\d{2}):?(\d{2}))$/;

const DETAIL_TOO_NEW = "这个数据包来自更新的版本，请部署者升级后再导入";
const DETAIL_BROKEN = "这不是一个能用的数据包";
const DETAIL_TOO_LARGE = "数据包太大了（最大 200 MB），可以不带照片重新导出";
const DETAIL_BUSY = "已经有一个数据包在导入或导出";

export type DataPackageErrorCode = "broken" | "too_new" | "too_large" | "busy" | "used_up";

/** HTTP-mappable error matching `backend/src/eidolon/data_package_api.py` & `frontend/src/lib/dataPackage.ts`. */
export class DataPackageHttpError extends Error {
  readonly status: number;
  readonly code?: DataPackageErrorCode;
  readonly retryAt?: string;

  constructor(
    status: number,
    detail: string,
    code?: DataPackageErrorCode,
    retryAt?: string,
  ) {
    super(detail);
    this.name = "DataPackageHttpError";
    this.status = status;
    if (code !== undefined) this.code = code;
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

export function brokenPackageError(): DataPackageHttpError {
  return new DataPackageHttpError(422, DETAIL_BROKEN, "broken");
}

export function tooNewPackageError(): DataPackageHttpError {
  return new DataPackageHttpError(422, DETAIL_TOO_NEW, "too_new");
}

export function tooLargePackageError(): DataPackageHttpError {
  return new DataPackageHttpError(413, DETAIL_TOO_LARGE, "too_large");
}

export function busyPackageError(): DataPackageHttpError {
  return new DataPackageHttpError(409, DETAIL_BUSY, "busy");
}

/**
 * Parses and validates the HTTP `include` query parameter:
 * deduplicates, orders canonically by `DATA_PACKAGE_CATEGORIES`, and throws 422
 * on unknown categories or selecting `photos` without `conversations`.
 */
export function parseIncludeParam(raw: string | null): Category[] {
  if (!raw || !raw.trim()) return [];
  const names = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const unknown = names.filter((name) => !VALID_CATEGORIES.has(name));
  if (unknown.length > 0) {
    throw new DataPackageHttpError(422, `没有这一类：${unknown.join("、")}`);
  }
  const picked = new Set(names as Category[]);
  if (picked.has("photos") && !picked.has("conversations")) {
    throw new DataPackageHttpError(422, "照片必须和对话一起导出或导入");
  }
  return DATA_PACKAGE_CATEGORIES.filter((cat) => picked.has(cat));
}

function normalizeChosenCategories(include: readonly Category[]): Category[] {
  const picked = new Set<Category>();
  for (const cat of include) {
    if (VALID_CATEGORIES.has(cat)) {
      picked.add(cat);
    }
  }
  if (!picked.has("conversations")) {
    picked.delete("photos");
  }
  return DATA_PACKAGE_CATEGORIES.filter((cat) => picked.has(cat));
}

// ---------------------------------------------------------------------------
// Time parsing, formatting (UTC ISO 8601 with microseconds) & helpers
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

function pad6(n: number): string {
  return String(n).padStart(6, "0");
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

interface ParsedUtcTimestamp {
  iso: string;
  epochMicros: bigint;
}

function parseStrictIsoTimestamp(value: unknown): ParsedUtcTimestamp | null {
  if (typeof value !== "string") return null;
  const match = ISO_TIME_WITH_ZONE_RE.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const zoneToken = match[8];
  const offsetSign = match[9];
  const offsetHour = match[10] ? Number(match[10]) : 0;
  const offsetMinute = match[11] ? Number(match[11]) : 0;

  if (!isValidCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (zoneToken !== "Z" && zoneToken !== "z") {
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }

  const micros = Number(fracRaw.slice(0, 6).padEnd(6, "0"));
  const offsetTotalMinutes =
    zoneToken === "Z" || zoneToken === "z"
      ? 0
      : (offsetSign === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute);

  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const utcSecondsMs = wallUtcMs - offsetTotalMinutes * 60_000;
  const utcDate = new Date(utcSecondsMs);
  if (Number.isNaN(utcDate.getTime())) return null;

  const iso =
    `${pad4(utcDate.getUTCFullYear())}-${pad2(utcDate.getUTCMonth() + 1)}-${pad2(utcDate.getUTCDate())}` +
    `T${pad2(utcDate.getUTCHours())}:${pad2(utcDate.getUTCMinutes())}:${pad2(utcDate.getUTCSeconds())}` +
    `.${pad6(micros)}+00:00`;

  const epochMicros = BigInt(utcSecondsMs) * 1000n + BigInt(micros);
  return { iso, epochMicros };
}

function parseStoredTimeOrThrow(value: unknown): string {
  const parsed = parseStrictIsoTimestamp(value);
  if (!parsed) throw brokenPackageError();
  return parsed.iso;
}

function formatDateAsUtcMicros(date: Date): string {
  const ms = date.getUTCMilliseconds();
  return (
    `${pad4(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}` +
    `T${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}` +
    `.${pad6(ms * 1000)}+00:00`
  );
}

function formatExportTime(raw: string): string {
  const strict = parseStrictIsoTimestamp(raw);
  if (strict) return strict.iso;
  const ms = Date.parse(raw);
  if (!Number.isNaN(ms)) return formatDateAsUtcMicros(new Date(ms));
  return formatDateAsUtcMicros(new Date(0));
}

function toEpochMicros(raw: string): bigint | null {
  const strict = parseStrictIsoTimestamp(raw);
  if (strict) return strict.epochMicros;
  const ms = Date.parse(raw);
  if (!Number.isNaN(ms)) return BigInt(ms) * 1000n;
  return null;
}

function compareIsoAsc(a: string, b: string): number {
  const ma = toEpochMicros(a);
  const mb = toEpochMicros(b);
  if (ma !== null && mb !== null && ma !== mb) {
    return ma < mb ? -1 : 1;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function addIsoDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function charLen(value: string): number {
  return Array.from(value).length;
}

// ---------------------------------------------------------------------------
// Packaged JSON schemas (FORMAT 1-5)
// ---------------------------------------------------------------------------

type PackageId = number | string;

interface PackagedCity {
  name: string;
  adm2: string;
  adm1: string;
  country: string;
  latitude: number;
  longitude: number;
}

interface PackagedProfile {
  form_of_address: string | null;
  gender: Gender | null;
  timezone: string | null;
  birthday_month: number | null;
  birthday_day: number | null;
  city: PackagedCity | null;
}

interface PackagedSegment {
  ja: string;
  zh: string;
}

export interface PackagedPhoto {
  id: string;
  tag: string;
  status: "ready" | "failed";
  reason: string | null;
  created_at: string;
  updated_at: string;
}

interface PackagedMessage {
  role: "user" | "character";
  text: string | null;
  ja: string | null;
  zh: string | null;
  segments: PackagedSegment[];
  created_at: string;
  affinity: AffinityChange | null;
  hurt: number | null;
  out_of_line: boolean | null;
  photo?: PackagedPhoto;
}

interface PackagedEvent {
  kind: EventKind;
  created_at: string;
  affinity: AffinityChange | null;
  gift_id: string | null;
  liked: boolean;
  first_day: string | null;
  days_ago: number | null;
}

interface PackagedCall {
  connected_at: string;
  duration_s: number;
}

interface PackagedReachOut {
  ja: string;
  zh: string;
  segments: PackagedSegment[];
  created_at: string;
}

interface PackagedConversation {
  id: PackageId;
  character_id: string;
  character_name: string | null;
  created_at: string;
  title: string | null;
  messages: PackagedMessage[];
  events: PackagedEvent[];
  calls: PackagedCall[];
  reach_outs: PackagedReachOut[];
}

interface PackagedMemory {
  id: PackageId;
  source_character_id: string;
  source_character_name: string | null;
  conversation: PackageId | null;
  text: string;
  created_at: string;
  superseded_by: PackageId | null;
}

interface PackagedCycle {
  character_id: string;
  first_day: string;
  days: number;
}

export interface PackagedLetter {
  character_id: string;
  character_name: string | null;
  occasions: string[];
  day: string;
  written_at: string;
  salutation: string;
  paragraphs: PackagedSegment[];
}

export interface ExportDataPackageOptions {
  /** Optional delegate overriding how `letters` are read for export. */
  exportLetters?: (db: SqlDatabase) => PackagedLetter[];
}

export interface ImportDataPackageOptions {
  /** v4 mobile databases produced FORMAT 5 backups with PNG/JPEG in .webp entries. */
  allowLegacyMobilePhotos?: boolean;
  deviceTimeZone: string;
  now?: Date;
  /** Optional delegate overriding how `letters` are persisted inside the import transaction. */
  importLetters?: (
    db: SqlDatabase,
    letters: readonly PackagedLetter[],
    nowIso: string,
  ) => { letters: number; letters_skipped: number };
}

interface PackagedData {
  profile?: PackagedProfile;
  conversations?: PackagedConversation[];
  memories?: PackagedMemory[];
  cycles?: PackagedCycle[];
  letters?: PackagedLetter[];
}

interface PackagedManifest {
  format: number;
  exported_at: string;
  categories: Category[];
  counts: Partial<Record<Category, number>>;
}

// ---------------------------------------------------------------------------
// Export implementation
// ---------------------------------------------------------------------------

interface DbConversationRow extends Record<string, unknown> {
  id: string;
  character_id: string;
  title: string | null;
  ended: number;
  created_at: string;
  updated_at: string;
}

interface DbMessageRow extends Record<string, unknown> {
  id: number;
  conversation_id: string;
  role: "user" | "character";
  text: string | null;
  ja: string | null;
  zh: string | null;
  segments_json: string;
  raw_content: string | null;
  affinity_json: string | null;
  created_at: string;
}

interface DbEventRow extends Record<string, unknown> {
  id: number;
  conversation_id: string;
  kind: string;
  payload_json: string;
  created_at: string;
}

interface DbReachOutRow extends Record<string, unknown> {
  id: number;
  conversation_id: string;
  character_id: string;
  ja: string;
  zh: string;
  segments_json: string;
  raw_content: string | null;
  seen: number;
  created_at: string;
}

interface DbHurtRow extends Record<string, unknown> {
  id: number;
  conversation_id: string;
  hurt: number;
  out_of_line: number;
  created_at: string;
}

interface DbMemoryRow extends Record<string, unknown> {
  id: number;
  source_character_id: string;
  conversation_id: string | null;
  text: string;
  created_at: string;
  superseded_by: number | null;
}

interface DbCycleRow extends Record<string, unknown> {
  id: number;
  character_id: string;
  first_day: string;
  days: number;
}

interface DbPhotoRow extends Record<string, unknown> {
  id: string;
  message_id: number | null;
  tag: string;
  status: string;
  reason: string | null;
  image_blob: unknown;
  created_at: string;
  updated_at: string;
}

interface DbLetterRow extends Record<string, unknown> {
  id: number;
  character_id: string;
  occasions_json: string;
  day: string;
  written_at: string;
  salutation: string;
  paragraphs_json: string;
}

function toBlobBytes(blob: unknown): Uint8Array | null {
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

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseStoredSegments(raw: string | null | undefined): PackagedSegment[] {
  const parsed = safeJsonParse<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  const out: PackagedSegment[] = [];
  for (const item of parsed) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      out.push({
        ja: typeof rec.ja === "string" ? rec.ja : "",
        zh: typeof rec.zh === "string" ? rec.zh : "",
      });
    }
  }
  return out;
}

function parseStoredAffinity(raw: unknown): AffinityChange | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.up !== "boolean" ||
    typeof rec.tier_changed !== "boolean" ||
    typeof rec.tier !== "string" ||
    !VALID_TIERS.has(rec.tier) ||
    typeof rec.cooldown !== "boolean"
  ) {
    return null;
  }
  const thawed = typeof rec.thawed === "boolean" ? rec.thawed : false;
  return {
    up: rec.up,
    tier_changed: rec.tier_changed,
    tier: rec.tier as Tier,
    cooldown: rec.cooldown,
    thawed,
  };
}

function extractRawSegmentsFromMarkup(rawContent: string | null | undefined): PackagedSegment[] {
  if (!rawContent || !rawContent.trim()) return [];
  const parser = new ReplyStreamParser();
  parser.feed(rawContent);
  parser.finish();
  return parser
    .getRawSegments()
    .filter((s) => s.ja.length > 0 || s.zh.length > 0)
    .map((s) => ({ ja: s.ja, zh: s.zh }));
}

function exportConversations(
  db: SqlDatabase,
  store: LocalStore,
  withPhotos: boolean,
): {
  list: PackagedConversation[];
  ids: Set<string>;
  photoFiles: Map<string, Uint8Array>;
} {
  const convRows = db.all<DbConversationRow>(
    `SELECT id, character_id, title, ended, created_at, updated_at
     FROM conversations
     ORDER BY created_at ASC, rowid ASC`,
  );

  const ids = new Set<string>();
  const list: PackagedConversation[] = [];
  const photoFiles = new Map<string, Uint8Array>();
  const usedPhotoIds = new Set<string>();

  for (const conv of convRows) {
    ids.add(conv.id);
    const charName = getBundledCharacter(conv.character_id)?.name ?? null;

    const hurtRows = db.all<DbHurtRow>(
      `SELECT id, conversation_id, hurt, out_of_line, created_at
       FROM affinity_hurts
       WHERE conversation_id = ?
       ORDER BY id ASC`,
      [conv.id],
    );
    const hurtsByTime = new Map<string, DbHurtRow[]>();
    for (const h of hurtRows) {
      const key = formatExportTime(h.created_at);
      const bucket = hurtsByTime.get(key);
      if (bucket) bucket.push(h);
      else hurtsByTime.set(key, [h]);
    }

    const photosByMessageId = new Map<number, DbPhotoRow>();
    if (withPhotos) {
      const photoRows = db.all<DbPhotoRow>(
        `SELECT id, message_id, tag, status, reason, image_blob, created_at, updated_at
         FROM photos
         WHERE conversation_id = ? AND message_id IS NOT NULL
         ORDER BY rowid ASC`,
        [conv.id],
      );
      for (const p of photoRows) {
        if (p.message_id != null) {
          photosByMessageId.set(Number(p.message_id), p);
        }
      }
    }

    const msgRows = db.all<DbMessageRow>(
      `SELECT id, conversation_id, role, text, ja, zh, segments_json, raw_content, affinity_json, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY id ASC`,
      [conv.id],
    );

    const messages: PackagedMessage[] = msgRows.map((row) => {
      const createdAt = formatExportTime(row.created_at);
      const affinity = row.affinity_json
        ? parseStoredAffinity(safeJsonParse<unknown>(row.affinity_json, null))
        : null;

      if (row.role === "user") {
        const hurtBucket = hurtsByTime.get(createdAt);
        const matchedHurt = hurtBucket && hurtBucket.length > 0 ? hurtBucket.shift()! : null;
        return {
          role: "user",
          text: row.text ?? "",
          ja: null,
          zh: null,
          segments: [],
          created_at: createdAt,
          affinity,
          hurt: matchedHurt ? Number(matchedHurt.hurt) : null,
          out_of_line: matchedHurt ? Boolean(matchedHurt.out_of_line) : null,
        };
      }

      const rawSegs = extractRawSegmentsFromMarkup(row.raw_content);
      const segments = rawSegs.length > 0 ? rawSegs : parseStoredSegments(row.segments_json);
      const ja =
        rawSegs.length > 0
          ? rawSegs.map((s) => s.ja).join("")
          : (row.ja ?? (segments.length > 0 ? segments.map((s) => s.ja).join("") : ""));
      const zh =
        rawSegs.length > 0
          ? rawSegs.map((s) => s.zh).join("")
          : (row.zh ?? (segments.length > 0 ? segments.map((s) => s.zh).join("") : ""));

      let packagedPhoto: PackagedPhoto | undefined;
      if (withPhotos) {
        const photoRow = photosByMessageId.get(Number(row.id));
        if (photoRow) {
          let exportPhotoId =
            PHOTO_ID_RE.test(photoRow.id) && !usedPhotoIds.has(photoRow.id)
              ? photoRow.id
              : generatePhotoId();
          while (usedPhotoIds.has(exportPhotoId)) {
            exportPhotoId = generatePhotoId();
          }
          usedPhotoIds.add(exportPhotoId);

          const photoCreatedAt = formatExportTime(photoRow.created_at);
          const photoUpdatedAt = formatExportTime(photoRow.updated_at);

          if (photoRow.status === "ready") {
            const rawBytes = toBlobBytes(photoRow.image_blob);
            if (!rawBytes?.length) {
              throw new DataPackageHttpError(422, "有照片缺少图片文件，未生成备份。请检查照片或取消勾选照片后重试。");
            }
            // Finish gathering the database snapshot before any asynchronous codec work.
            photoFiles.set(exportPhotoId, rawBytes);
            packagedPhoto = {
              id: exportPhotoId,
              tag: photoRow.tag,
              status: "ready",
              reason: null,
              created_at: photoCreatedAt,
              updated_at: photoUpdatedAt,
            };
          } else if (photoRow.status === "pending" || photoRow.status === "generating") {
            // In-flight photos export as failed/timeout (`docs/data-package-format.md`).
            packagedPhoto = {
              id: exportPhotoId,
              tag: photoRow.tag,
              status: "failed",
              reason: "timeout",
              created_at: photoCreatedAt,
              updated_at: photoUpdatedAt,
            };
          } else {
            const safeReason =
              photoRow.reason && VALID_PHOTO_REASONS.has(photoRow.reason)
                ? photoRow.reason
                : "service_error";
            packagedPhoto = {
              id: exportPhotoId,
              tag: photoRow.tag,
              status: "failed",
              reason: safeReason,
              created_at: photoCreatedAt,
              updated_at: photoUpdatedAt,
            };
          }
        }
      }

      return {
        role: "character",
        text: null,
        ja,
        zh,
        segments,
        created_at: createdAt,
        affinity,
        hurt: null,
        out_of_line: null,
        ...(packagedPhoto ? { photo: packagedPhoto } : {}),
      };
    });

    const eventRows = db.all<DbEventRow>(
      `SELECT id, conversation_id, kind, payload_json, created_at
       FROM conversation_events
       WHERE conversation_id = ?
       ORDER BY created_at ASC, id ASC`,
      [conv.id],
    );

    const events: PackagedEvent[] = [];
    for (const row of eventRows) {
      if (!VALID_EVENT_KINDS.has(row.kind)) continue;
      const kind = row.kind as EventKind;
      const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
      const affinity = parseStoredAffinity(payload.affinity);
      const createdAt = formatExportTime(row.created_at);

      if (kind === "gift") {
        const giftId = typeof payload.gift_id === "string" ? payload.gift_id.trim() : "";
        if (!giftId) continue;
        events.push({
          kind: "gift",
          created_at: createdAt,
          affinity,
          gift_id: giftId,
          liked: Boolean(payload.liked),
          first_day: null,
          days_ago: null,
        });
      } else if (kind === "unwell") {
        const firstDay = typeof payload.first_day === "string" ? payload.first_day : "";
        const daysAgo = typeof payload.days_ago === "number" ? payload.days_ago : -1;
        if (!isValidIsoDay(firstDay) || !Number.isInteger(daysAgo) || daysAgo < 0) continue;
        events.push({
          kind: "unwell",
          created_at: createdAt,
          affinity,
          gift_id: null,
          liked: false,
          first_day: firstDay,
          days_ago: daysAgo,
        });
      } else {
        events.push({
          kind,
          created_at: createdAt,
          affinity,
          gift_id: null,
          liked: false,
          first_day: null,
          days_ago: null,
        });
      }
    }

    const reachOutRows = db.all<DbReachOutRow>(
      `SELECT id, conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at
       FROM reach_outs
       WHERE conversation_id = ?
       ORDER BY created_at ASC, id ASC`,
      [conv.id],
    );

    const reach_outs: PackagedReachOut[] = reachOutRows.map((row) => {
      const rawSegs = extractRawSegmentsFromMarkup(row.raw_content);
      const storedSegs = parseStoredSegments(row.segments_json);
      const segments = rawSegs.length > 0 ? rawSegs : storedSegs;
      const ja =
        row.ja && row.ja.length > 0
          ? row.ja
          : segments.map((s) => s.ja).join("");
      const zh =
        row.zh && row.zh.length > 0
          ? row.zh
          : segments.map((s) => s.zh).join("");
      return {
        ja,
        zh,
        segments,
        created_at: formatExportTime(row.created_at),
      };
    });

    const calls: PackagedCall[] = store.listCallsForConversation(conv.id).map((call) => ({
      connected_at: formatExportTime(call.connected_at),
      duration_s: Math.max(0, Number(call.duration_s) || 0),
    }));

    list.push({
      id: conv.id,
      character_id: conv.character_id,
      character_name: charName,
      created_at: formatExportTime(conv.created_at),
      title: conv.title ?? null,
      messages,
      events,
      calls,
      reach_outs,
    });
  }

  return { list, ids, photoFiles };
}

function exportMemories(
  db: SqlDatabase,
  withConversations: boolean,
  exportedConversationIds: ReadonlySet<string>,
): PackagedMemory[] {
  const rows = db.all<DbMemoryRow>(
    `SELECT id, source_character_id, conversation_id, text, created_at, superseded_by
     FROM memories
     ORDER BY created_at ASC, id ASC`,
  );
  const allIds = new Set(rows.map((r) => Number(r.id)));
  return rows.map((row) => {
    const id = Number(row.id);
    const superseded =
      row.superseded_by !== null &&
      allIds.has(Number(row.superseded_by)) &&
      Number(row.superseded_by) !== id
        ? Number(row.superseded_by)
        : null;
    const convRef =
      withConversations &&
      row.conversation_id !== null &&
      exportedConversationIds.has(row.conversation_id)
        ? row.conversation_id
        : null;

    return {
      id,
      source_character_id: row.source_character_id,
      source_character_name: getBundledCharacter(row.source_character_id)?.name ?? null,
      conversation: convRef,
      text: row.text,
      created_at: formatExportTime(row.created_at),
      superseded_by: superseded,
    };
  });
}

function exportCycles(db: SqlDatabase): PackagedCycle[] {
  const rows = db.all<DbCycleRow>(
    `SELECT id, character_id, first_day, days
     FROM cycle_records
     ORDER BY first_day ASC, id ASC`,
  );
  return rows.map((row) => ({
    character_id: row.character_id,
    first_day: row.first_day,
    days: Number(row.days),
  }));
}

function exportLetters(db: SqlDatabase): PackagedLetter[] {
  const rows = db.all<DbLetterRow>(
    `SELECT id, character_id, occasions_json, day, written_at, salutation, paragraphs_json
     FROM letters
     ORDER BY written_at ASC, id ASC`,
  );
  const out: PackagedLetter[] = [];
  for (const row of rows) {
    if (!isValidIsoDay(row.day)) continue;
    const rawOccasions = safeJsonParse<unknown>(row.occasions_json, []);
    const occasions: string[] = [];
    const seenOcc = new Set<string>();
    if (Array.isArray(rawOccasions)) {
      for (const occ of rawOccasions) {
        if (typeof occ === "string" && VALID_LETTER_OCCASIONS.has(occ) && !seenOcc.has(occ)) {
          seenOcc.add(occ);
          occasions.push(occ);
        }
      }
    }
    const paragraphs = parseStoredSegments(row.paragraphs_json);
    if (occasions.length === 0 || paragraphs.length === 0) continue;

    out.push({
      character_id: row.character_id,
      character_name: getBundledCharacter(row.character_id)?.name ?? null,
      occasions,
      day: row.day,
      written_at: formatExportTime(row.written_at),
      salutation: row.salutation,
      paragraphs,
    });
  }
  return out;
}

/**
 * Exports selected categories from the local SQLite store into an upstream-compatible
 * FORMAT 5 `.zip` archive (`manifest.json` first and stored uncompressed, followed by
 * uncompressed `photos/<id>.webp` entries, then deflated 2-space indented `data.json`).
 */
export async function exportLocalDataPackage(
  store: LocalStore,
  include: readonly Category[],
  now: Date = new Date(),
  opts?: ExportDataPackageOptions,
): Promise<{ bytes: Uint8Array; filename: string }> {
  const categories = normalizeChosenCategories(include);
  const db = store.getDatabase();
  const data: PackagedData = {};
  const counts: Partial<Record<Category, number>> = {};

  const includeSet = new Set(categories);
  let exportedConvIds = new Set<string>();
  let exportedPhotos = new Map<string, Uint8Array>();

  if (includeSet.has("profile")) {
    const profile = store.getProfile();
    data.profile = {
      form_of_address: profile.form_of_address,
      gender: profile.gender,
      timezone: profile.timezone,
      birthday_month: profile.birthday?.month ?? null,
      birthday_day: profile.birthday?.day ?? null,
      city: profile.city
        ? {
            name: profile.city.name,
            adm2: profile.city.adm2,
            adm1: profile.city.adm1,
            country: profile.city.country,
            latitude: profile.city.latitude,
            longitude: profile.city.longitude,
          }
        : null,
    };
    counts.profile = 1;
  }

  if (includeSet.has("conversations")) {
    const exported = exportConversations(db, store, includeSet.has("photos"));
    data.conversations = exported.list;
    exportedConvIds = exported.ids;
    exportedPhotos = exported.photoFiles;
    counts.conversations = exported.list.length;
  }

  if (includeSet.has("photos")) {
    counts.photos = exportedPhotos.size;
  }

  if (includeSet.has("memories")) {
    const memories = exportMemories(db, includeSet.has("conversations"), exportedConvIds);
    data.memories = memories;
    counts.memories = memories.length;
  }

  if (includeSet.has("cycles")) {
    const cycles = exportCycles(db);
    data.cycles = cycles;
    counts.cycles = cycles.length;
  }

  if (includeSet.has("letters")) {
    const letters = opts?.exportLetters ? opts.exportLetters(db) : exportLetters(db);
    data.letters = letters;
    counts.letters = letters.length;
  }

  let pictureBytes = 0;
  for (const [id, raw] of exportedPhotos) {
    if (raw.length > MAX_PHOTO_BYTES) throw tooLargePackageError();
    const webp = await ensureWebpBytes(raw);
    if (!webp) {
      throw new DataPackageHttpError(422, "有照片无法转换，未生成备份。请检查照片或取消勾选照片后重试。");
    }
    pictureBytes += webp.length;
    if (pictureBytes > MAX_PICTURES_BYTES) throw tooLargePackageError();
    exportedPhotos.set(id, webp);
  }

  const manifest: PackagedManifest = {
    format: DATA_PACKAGE_FORMAT,
    exported_at: formatDateAsUtcMicros(now),
    categories,
    counts,
  };

  const manifestBytes = strToU8(`${JSON.stringify(manifest, null, 2)}\n`);
  const dataBytes = strToU8(`${JSON.stringify(data, null, 2)}\n`);

  // `manifest.json` MUST be the first entry and stored uncompressed (level 0) so
  // `frontend/src/lib/dataPackage.ts:readManifest()` can stream it from the file start.
  const zipEntries: Record<string, [Uint8Array, { level: 0 | 6; mtime: Date }]> = {
    [MANIFEST_ENTRY]: [manifestBytes, { level: 0, mtime: now }],
  };
  for (const [photoId, photoBytes] of exportedPhotos.entries()) {
    zipEntries[`photos/${photoId}.webp`] = [photoBytes, { level: 0, mtime: now }];
  }
  zipEntries[DATA_ENTRY] = [dataBytes, { level: 6, mtime: now }];

  if (dataBytes.length > MAX_DATA_BYTES || manifestBytes.length > MAX_MANIFEST_BYTES) {
    throw tooLargePackageError();
  }
  const bytes = zipSync(zipEntries);
  if (bytes.length > MAX_PACKAGE_BYTES) throw tooLargePackageError();

  const filename = `eidolon-data-package-${beijingDayOf(now)}.zip`;
  return { bytes, filename };
}

// ---------------------------------------------------------------------------
// Strict validation helpers for import (FORMAT 1-5)
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw brokenPackageError();
  }
}

function assertStrictInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw brokenPackageError();
  }
  return value;
}

function assertFiniteNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw brokenPackageError();
  }
  return value;
}

function assertString(value: unknown, minLen = 0, maxLen = Number.POSITIVE_INFINITY): string {
  if (typeof value !== "string") throw brokenPackageError();
  const len = charLen(value);
  if (len < minLen || len > maxLen) throw brokenPackageError();
  return value;
}

function assertNullableString(value: unknown, maxLen = Number.POSITIVE_INFINITY): string | null {
  if (value === null) return null;
  return assertString(value, 0, maxLen);
}

function assertPackageId(value: unknown): PackageId {
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw brokenPackageError();
    return value;
  }
  if (typeof value === "string") {
    const len = charLen(value);
    if (len < 1 || len > MAX_ID_LENGTH) throw brokenPackageError();
    return value;
  }
  throw brokenPackageError();
}

function packageIdKey(id: PackageId): string {
  return typeof id === "number" ? `n:${id}` : `s:${id}`;
}

function assertBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw brokenPackageError();
  return value;
}

function assertDay(value: unknown): string {
  if (typeof value !== "string" || !isValidIsoDay(value)) {
    throw brokenPackageError();
  }
  return value;
}

const MANIFEST_KEYS = new Set(["format", "exported_at", "categories", "counts"]);
const DATA_KEYS = new Set(["profile", "conversations", "memories", "cycles", "letters"]);
const PROFILE_KEYS = new Set([
  "form_of_address",
  "gender",
  "timezone",
  "birthday_month",
  "birthday_day",
  "city",
]);
const CITY_KEYS = new Set(["name", "adm2", "adm1", "country", "latitude", "longitude"]);
const AFFINITY_KEYS = new Set(["up", "tier_changed", "tier", "cooldown", "thawed"]);
const SEGMENT_KEYS = new Set(["ja", "zh"]);
const PHOTO_KEYS = new Set(["id", "tag", "status", "reason", "created_at", "updated_at"]);
const MESSAGE_KEYS = new Set([
  "role",
  "text",
  "ja",
  "zh",
  "segments",
  "created_at",
  "affinity",
  "hurt",
  "out_of_line",
  "photo",
]);
const EVENT_KEYS = new Set([
  "kind",
  "created_at",
  "affinity",
  "gift_id",
  "liked",
  "first_day",
  "days_ago",
]);
const CALL_KEYS = new Set(["connected_at", "duration_s"]);
const REACH_OUT_KEYS = new Set(["ja", "zh", "segments", "created_at"]);
const CONVERSATION_KEYS = new Set([
  "id",
  "character_id",
  "character_name",
  "created_at",
  "title",
  "messages",
  "events",
  "calls",
  "reach_outs",
]);
const MEMORY_KEYS = new Set([
  "id",
  "source_character_id",
  "source_character_name",
  "conversation",
  "text",
  "created_at",
  "superseded_by",
]);
const CYCLE_KEYS = new Set(["character_id", "first_day", "days"]);
const LETTER_KEYS = new Set([
  "character_id",
  "character_name",
  "occasions",
  "day",
  "written_at",
  "salutation",
  "paragraphs",
]);

function validateManifest(raw: unknown): PackagedManifest {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, MANIFEST_KEYS);
  const format = assertStrictInt(raw.format);
  if (format > DATA_PACKAGE_FORMAT) throw tooNewPackageError();
  if (format < 1) throw brokenPackageError();

  const exported_at = parseStoredTimeOrThrow(raw.exported_at);
  if (!Array.isArray(raw.categories)) throw brokenPackageError();
  const categories: Category[] = [];
  for (const item of raw.categories) {
    if (typeof item !== "string" || !VALID_CATEGORIES.has(item)) {
      throw brokenPackageError();
    }
    categories.push(item as Category);
  }

  if (!isPlainObject(raw.counts)) throw brokenPackageError();
  const counts: Partial<Record<Category, number>> = {};
  for (const [k, v] of Object.entries(raw.counts)) {
    if (!VALID_CATEGORIES.has(k)) throw brokenPackageError();
    counts[k as Category] = assertStrictInt(v);
  }

  return { format, exported_at, categories, counts };
}

function validateCity(raw: unknown): PackagedCity {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, CITY_KEYS);
  const name = assertString(raw.name, 1, MAX_CITY_PART_LENGTH);
  const adm2 = assertString(raw.adm2, 0, MAX_CITY_PART_LENGTH);
  const adm1 = assertString(raw.adm1, 0, MAX_CITY_PART_LENGTH);
  const country = assertString(raw.country, 0, MAX_CITY_PART_LENGTH);
  const latitude = assertFiniteNumber(raw.latitude);
  const longitude = assertFiniteNumber(raw.longitude);
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw brokenPackageError();
  }
  // Legacy mobile profile backups may still contain unrounded GPS fixes.
  if (latitude !== Number(latitude.toFixed(5)) || longitude !== Number(longitude.toFixed(5))) {
    return { name, adm2, adm1, country, latitude: Math.round(latitude * 10) / 10, longitude: Math.round(longitude * 10) / 10 };
  }
  return { name, adm2, adm1, country, latitude, longitude };
}

function validateProfile(raw: unknown, format: number): ProducerProfile {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, PROFILE_KEYS);

  const hasCityKey = Object.prototype.hasOwnProperty.call(raw, "city");
  if (format < CITY_SINCE && hasCityKey) {
    throw brokenPackageError();
  }

  if (!Object.prototype.hasOwnProperty.call(raw, "form_of_address")) throw brokenPackageError();
  if (!Object.prototype.hasOwnProperty.call(raw, "gender")) throw brokenPackageError();
  if (!Object.prototype.hasOwnProperty.call(raw, "timezone")) throw brokenPackageError();
  if (!Object.prototype.hasOwnProperty.call(raw, "birthday_month")) throw brokenPackageError();
  if (!Object.prototype.hasOwnProperty.call(raw, "birthday_day")) throw brokenPackageError();

  const formOfAddress = assertNullableString(raw.form_of_address, MAX_FORM_OF_ADDRESS_LENGTH);
  let gender: Gender | null = null;
  if (raw.gender !== null) {
    if (raw.gender !== "male" && raw.gender !== "female") throw brokenPackageError();
    gender = raw.gender;
  }
  const timezone = assertNullableString(raw.timezone, MAX_TIMEZONE_LENGTH);

  const bm = raw.birthday_month;
  const bd = raw.birthday_day;
  if ((bm === null) !== (bd === null)) throw brokenPackageError();
  let birthday: Birthday | null = null;
  if (bm !== null && bd !== null) {
    const month = assertStrictInt(bm);
    const day = assertStrictInt(bd);
    if (month < 1 || month > 12 || day < 1 || day > DAYS_IN_MONTH[month]) {
      throw brokenPackageError();
    }
    birthday = { month, day };
  }

  let city: City | null = null;
  if (hasCityKey && raw.city !== null) {
    city = validateCity(raw.city);
  }

  return {
    form_of_address: formOfAddress || null,
    gender,
    timezone: timezone || null,
    birthday,
    city,
  };
}

function validateAffinity(raw: unknown): AffinityChange | null {
  if (raw === null) return null;
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, AFFINITY_KEYS);
  const up = assertBoolean(raw.up);
  const tier_changed = assertBoolean(raw.tier_changed);
  if (typeof raw.tier !== "string" || !VALID_TIERS.has(raw.tier)) {
    throw brokenPackageError();
  }
  const cooldown = assertBoolean(raw.cooldown);
  const thawed = raw.thawed === undefined ? false : assertBoolean(raw.thawed);
  return {
    up,
    tier_changed,
    tier: raw.tier as Tier,
    cooldown,
    thawed,
  };
}

function validateSegments(raw: unknown): PackagedSegment[] {
  if (!Array.isArray(raw)) throw brokenPackageError();
  return raw.map((item) => {
    if (!isPlainObject(item)) throw brokenPackageError();
    assertOnlyKeys(item, SEGMENT_KEYS);
    return {
      ja: assertString(item.ja),
      zh: assertString(item.zh),
    };
  });
}

function validatePhoto(raw: unknown): PackagedPhoto {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, PHOTO_KEYS);
  const id = assertString(raw.id, 1, MAX_ID_LENGTH);
  if (!PHOTO_ID_RE.test(id)) throw brokenPackageError();
  const tag = assertString(raw.tag);
  if (raw.status !== "ready" && raw.status !== "failed") throw brokenPackageError();
  const status = raw.status;
  const reason = raw.reason === null ? null : assertString(raw.reason);
  if (status === "ready") {
    if (reason !== null) throw brokenPackageError();
  } else {
    if (reason === null || !VALID_PHOTO_REASONS.has(reason)) throw brokenPackageError();
  }
  const created_at = parseStoredTimeOrThrow(raw.created_at);
  const updated_at = parseStoredTimeOrThrow(raw.updated_at);
  return { id, tag, status, reason, created_at, updated_at };
}

function validateMessage(raw: unknown): PackagedMessage {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, MESSAGE_KEYS);
  if (raw.role !== "user" && raw.role !== "character") throw brokenPackageError();
  const role = raw.role;
  const text = assertNullableString(raw.text);
  const ja = assertNullableString(raw.ja);
  const zh = assertNullableString(raw.zh);
  const segments = validateSegments(raw.segments);
  const created_at = parseStoredTimeOrThrow(raw.created_at);
  const affinity = validateAffinity(raw.affinity);
  const hurt = raw.hurt === null ? null : assertFiniteNumber(raw.hurt);
  const out_of_line = raw.out_of_line === null ? null : assertBoolean(raw.out_of_line);

  let photo: PackagedPhoto | undefined;
  if (Object.prototype.hasOwnProperty.call(raw, "photo") && raw.photo !== null) {
    if (role !== "character") throw brokenPackageError();
    photo = validatePhoto(raw.photo);
  }

  return {
    role,
    text,
    ja,
    zh,
    segments,
    created_at,
    affinity,
    hurt,
    out_of_line,
    ...(photo ? { photo } : {}),
  };
}

function validateEvent(raw: unknown, format: number): PackagedEvent {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, EVENT_KEYS);
  if (typeof raw.kind !== "string" || !VALID_EVENT_KINDS.has(raw.kind)) {
    throw brokenPackageError();
  }
  const kind = raw.kind as EventKind;
  if (format < UNWELL_SINCE && kind === "unwell") {
    throw brokenPackageError();
  }

  const created_at = parseStoredTimeOrThrow(raw.created_at);
  const affinity = validateAffinity(raw.affinity);
  const gift_id = raw.gift_id === null ? null : assertString(raw.gift_id, 1, MAX_ID_LENGTH);
  const liked = assertBoolean(raw.liked);
  const first_day =
    raw.first_day === undefined || raw.first_day === null ? null : assertDay(raw.first_day);
  const days_ago =
    raw.days_ago === undefined || raw.days_ago === null ? null : assertStrictInt(raw.days_ago);

  if ((kind === "gift") !== (gift_id !== null)) {
    throw brokenPackageError();
  }
  if ((kind === "unwell") !== (first_day !== null) || (kind === "unwell") !== (days_ago !== null)) {
    throw brokenPackageError();
  }
  if (days_ago !== null && days_ago < 0) {
    throw brokenPackageError();
  }

  return { kind, created_at, affinity, gift_id, liked, first_day, days_ago };
}

function validateCall(raw: unknown): PackagedCall {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, CALL_KEYS);
  const connected_at = parseStoredTimeOrThrow(raw.connected_at);
  const duration_s = assertFiniteNumber(raw.duration_s);
  if (duration_s < 0) throw brokenPackageError();
  return { connected_at, duration_s };
}

function validateReachOut(raw: unknown): PackagedReachOut {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, REACH_OUT_KEYS);
  const ja = assertString(raw.ja);
  const zh = assertString(raw.zh);
  const segments = validateSegments(raw.segments);
  const created_at = parseStoredTimeOrThrow(raw.created_at);
  return { ja, zh, segments, created_at };
}

function validateConversation(raw: unknown, format: number): PackagedConversation {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, CONVERSATION_KEYS);

  const hasReachOutsKey = Object.prototype.hasOwnProperty.call(raw, "reach_outs");
  if (format < REACH_OUTS_SINCE && hasReachOutsKey) {
    throw brokenPackageError();
  }

  const id = assertPackageId(raw.id);
  const character_id = assertString(raw.character_id, 1, MAX_ID_LENGTH);
  const character_name = assertNullableString(raw.character_name, MAX_ID_LENGTH);
  const created_at = parseStoredTimeOrThrow(raw.created_at);
  const title = assertNullableString(raw.title);

  if (!Array.isArray(raw.messages)) throw brokenPackageError();
  if (!Array.isArray(raw.events)) throw brokenPackageError();
  if (!Array.isArray(raw.calls)) throw brokenPackageError();

  const messages = raw.messages.map(validateMessage);
  const events = raw.events.map((e) => validateEvent(e, format));
  const calls = raw.calls.map(validateCall);

  let reach_outs: PackagedReachOut[] = [];
  if (hasReachOutsKey) {
    if (!Array.isArray(raw.reach_outs)) throw brokenPackageError();
    reach_outs = raw.reach_outs.map(validateReachOut);
  }

  return {
    id,
    character_id,
    character_name,
    created_at,
    title,
    messages,
    events,
    calls,
    reach_outs,
  };
}

function validateMemory(raw: unknown): PackagedMemory {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, MEMORY_KEYS);
  const id = assertPackageId(raw.id);
  const source_character_id = assertString(raw.source_character_id, 1, MAX_ID_LENGTH);
  const source_character_name = assertNullableString(raw.source_character_name, MAX_ID_LENGTH);
  const conversation = raw.conversation === null ? null : assertPackageId(raw.conversation);
  const text = assertString(raw.text, 1, MAX_MEMORY_LENGTH);
  const created_at = parseStoredTimeOrThrow(raw.created_at);
  const superseded_by = raw.superseded_by === null ? null : assertPackageId(raw.superseded_by);
  return {
    id,
    source_character_id,
    source_character_name,
    conversation,
    text,
    created_at,
    superseded_by,
  };
}

function validateCycle(raw: unknown): PackagedCycle {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, CYCLE_KEYS);
  if (
    !Object.prototype.hasOwnProperty.call(raw, "character_id") ||
    !Object.prototype.hasOwnProperty.call(raw, "first_day") ||
    !Object.prototype.hasOwnProperty.call(raw, "days")
  ) {
    throw brokenPackageError();
  }
  return {
    character_id: assertString(raw.character_id, 1, MAX_ID_LENGTH),
    first_day: assertDay(raw.first_day),
    days: assertStrictInt(raw.days),
  };
}

function validateLetter(raw: unknown): PackagedLetter {
  if (!isPlainObject(raw)) throw brokenPackageError();
  assertOnlyKeys(raw, LETTER_KEYS);
  const character_id = assertString(raw.character_id, 1, MAX_ID_LENGTH);
  const character_name = assertNullableString(raw.character_name, MAX_ID_LENGTH);

  if (!Array.isArray(raw.occasions) || raw.occasions.length === 0) {
    throw brokenPackageError();
  }
  const seenOccasions = new Set<string>();
  const occasions: string[] = [];
  for (const occ of raw.occasions) {
    if (typeof occ !== "string" || !VALID_LETTER_OCCASIONS.has(occ) || seenOccasions.has(occ)) {
      throw brokenPackageError();
    }
    seenOccasions.add(occ);
    occasions.push(occ);
  }

  const day = assertDay(raw.day);
  const written_at = parseStoredTimeOrThrow(raw.written_at);
  const salutation = assertString(raw.salutation);
  const paragraphs = validateSegments(raw.paragraphs);
  if (paragraphs.length === 0) throw brokenPackageError();

  return {
    character_id,
    character_name,
    occasions,
    day,
    written_at,
    salutation,
    paragraphs,
  };
}

// ---------------------------------------------------------------------------
// Bounded ZIP reader (guards against ZIP bombs, checks entry order & format > 5 first)
// ---------------------------------------------------------------------------

function hasZipLocalHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

function concatChunks(chunks: readonly Uint8Array[], totalSize: number): Uint8Array {
  const out = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function decodeUtf8Strict(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw brokenPackageError();
  }
}

interface ParsedZipContents {
  manifest: PackagedManifest;
  rawData: Record<string, unknown>;
  photoEntries: Map<string, Uint8Array>;
}

function readAndValidateZip(zipBytes: Uint8Array): ParsedZipContents {
  if (zipBytes.byteLength > MAX_PACKAGE_BYTES) {
    throw tooLargePackageError();
  }
  if (!hasZipLocalHeader(zipBytes)) {
    throw brokenPackageError();
  }

  interface EntryRecord {
    name: string;
    compression: number;
    chunks: Uint8Array[];
    size: number;
    finished: boolean;
    failed: boolean;
    skipped: boolean;
  }

  const entryRecords: EntryRecord[] = [];
  const manifestRecords: EntryRecord[] = [];
  let dataRecord: EntryRecord | null = null;
  const photoRecords: EntryRecord[] = [];
  let totalPhotosBytes = 0;
  let streamFailed = false;

  const unzip = new Unzip((file) => {
    const rec: EntryRecord = {
      name: file.name,
      compression: file.compression,
      chunks: [],
      size: 0,
      finished: false,
      failed: false,
      skipped: false,
    };
    entryRecords.push(rec);

    let limit = 0;
    let isPhoto = false;
    if (file.name === MANIFEST_ENTRY) {
      manifestRecords.push(rec);
      limit = MAX_MANIFEST_BYTES;
    } else if (file.name === DATA_ENTRY && dataRecord === null) {
      dataRecord = rec;
      limit = MAX_DATA_BYTES;
    } else if (PHOTO_ENTRY_RE.test(file.name)) {
      photoRecords.push(rec);
      limit = MAX_PHOTO_BYTES;
      isPhoto = true;
    } else {
      rec.skipped = true;
      return;
    }

    file.ondata = (err, chunk, final) => {
      if (rec.failed) return;
      if (err) {
        rec.failed = true;
        return;
      }
      if (chunk && chunk.byteLength > 0) {
        rec.size += chunk.byteLength;
        if (rec.size > limit) {
          rec.failed = true;
          return;
        }
        if (isPhoto) {
          totalPhotosBytes += chunk.byteLength;
          if (totalPhotosBytes > MAX_PICTURES_BYTES) {
            rec.failed = true;
            return;
          }
        }
        rec.chunks.push(chunk);
      }
      if (final) {
        rec.finished = true;
      }
    };
    file.start();
  });

  unzip.register(UnzipPassThrough);
  unzip.register(UnzipInflate);

  try {
    unzip.push(zipBytes, true);
  } catch {
    streamFailed = true;
  }

  // Always inspect `manifest.json` format FIRST so a newer-format package is refused with
  // `too_new` regardless of its entry order or unknown entries (`data_package.py:_read`).
  const firstManifest = manifestRecords[0];
  if (!firstManifest || firstManifest.failed || !firstManifest.finished) {
    throw brokenPackageError();
  }

  let rawManifestObj: unknown;
  try {
    rawManifestObj = JSON.parse(
      decodeUtf8Strict(concatChunks(firstManifest.chunks, firstManifest.size)),
    );
  } catch {
    throw brokenPackageError();
  }
  if (!isPlainObject(rawManifestObj)) {
    throw brokenPackageError();
  }
  const formatRaw = rawManifestObj.format;
  if (typeof formatRaw !== "number" || !Number.isInteger(formatRaw)) {
    throw brokenPackageError();
  }
  if (formatRaw > DATA_PACKAGE_FORMAT) {
    throw tooNewPackageError();
  }

  // Now check ZIP structural integrity, entry uniqueness, order, and manifest storage mode.
  if (streamFailed || entryRecords.length === 0) {
    throw brokenPackageError();
  }
  const names = entryRecords.map((e) => e.name);
  if (new Set(names).size !== names.length) {
    throw brokenPackageError();
  }
  if (entryRecords[0].name !== MANIFEST_ENTRY || entryRecords[0].compression !== 0) {
    throw brokenPackageError();
  }
  if (!dataRecord) {
    throw brokenPackageError();
  }
  const resolvedDataRecord: EntryRecord = dataRecord;
  if (resolvedDataRecord.failed || !resolvedDataRecord.finished) {
    throw brokenPackageError();
  }

  for (const rec of entryRecords) {
    if (rec.skipped) {
      throw brokenPackageError();
    }
    if (rec.failed || !rec.finished) {
      throw brokenPackageError();
    }
  }

  // Run full central-directory + CRC verification now that all entry sizes are proven bounded.
  try {
    unzipSync(zipBytes);
  } catch {
    throw brokenPackageError();
  }

  const manifest = validateManifest(rawManifestObj);

  let rawDataObj: unknown;
  try {
    rawDataObj = JSON.parse(
      decodeUtf8Strict(concatChunks(resolvedDataRecord.chunks, resolvedDataRecord.size)),
    );
  } catch {
    throw brokenPackageError();
  }
  if (!isPlainObject(rawDataObj)) {
    throw brokenPackageError();
  }
  assertOnlyKeys(rawDataObj, DATA_KEYS);

  const photoEntries = new Map<string, Uint8Array>();
  for (const rec of photoRecords) {
    const match = PHOTO_ENTRY_RE.exec(rec.name);
    if (!match) throw brokenPackageError();
    const bytes = concatChunks(rec.chunks, rec.size);
    photoEntries.set(match[1], bytes);
  }

  return { manifest, rawData: rawDataObj, photoEntries };
}

// ---------------------------------------------------------------------------
// Validated package model & atomic import
// ---------------------------------------------------------------------------

interface ValidatedPackage {
  manifest: PackagedManifest;
  profile: ProducerProfile | null;
  conversations: PackagedConversation[] | null;
  memories: PackagedMemory[] | null;
  cycles: PackagedCycle[] | null;
  letters: PackagedLetter[] | null;
  photoEntries: Map<string, Uint8Array>;
}

function parseAndValidatePackage(zipBytes: Uint8Array): ValidatedPackage {
  const { manifest, rawData, photoEntries } = readAndValidateZip(zipBytes);
  const { format } = manifest;

  const hasProfileKey = Object.prototype.hasOwnProperty.call(rawData, "profile");
  const hasConversationsKey = Object.prototype.hasOwnProperty.call(rawData, "conversations");
  const hasMemoriesKey = Object.prototype.hasOwnProperty.call(rawData, "memories");
  const hasCyclesKey = Object.prototype.hasOwnProperty.call(rawData, "cycles");
  const hasLettersKey = Object.prototype.hasOwnProperty.call(rawData, "letters");

  if (format < CYCLES_SINCE && hasCyclesKey) {
    throw brokenPackageError();
  }
  if (format < LETTERS_SINCE && hasLettersKey) {
    throw brokenPackageError();
  }

  const profile =
    hasProfileKey && rawData.profile !== null
      ? validateProfile(rawData.profile, format)
      : null;
  if (hasProfileKey && rawData.profile === null) throw brokenPackageError();

  let conversations: PackagedConversation[] | null = null;
  if (hasConversationsKey) {
    if (!Array.isArray(rawData.conversations)) throw brokenPackageError();
    conversations = rawData.conversations.map((c) => validateConversation(c, format));
  }

  let memories: PackagedMemory[] | null = null;
  if (hasMemoriesKey) {
    if (!Array.isArray(rawData.memories)) throw brokenPackageError();
    memories = rawData.memories.map(validateMemory);
  }

  let cycles: PackagedCycle[] | null = null;
  if (hasCyclesKey) {
    if (!Array.isArray(rawData.cycles)) throw brokenPackageError();
    cycles = rawData.cycles.map(validateCycle);
  }

  let letters: PackagedLetter[] | null = null;
  if (hasLettersKey) {
    if (!Array.isArray(rawData.letters)) throw brokenPackageError();
    letters = rawData.letters.map(validateLetter);
  }

  // Cross-reference integrity checks (`PackageData` validators).
  const convIdSet = new Set<string>();
  const allPhotos: PackagedPhoto[] = [];
  const photoIdSet = new Set<string>();

  for (const conv of conversations ?? []) {
    const key = packageIdKey(conv.id);
    if (convIdSet.has(key)) throw brokenPackageError();
    convIdSet.add(key);

    for (const msg of conv.messages) {
      if (msg.photo) {
        if (photoIdSet.has(msg.photo.id)) throw brokenPackageError();
        photoIdSet.add(msg.photo.id);
        allPhotos.push(msg.photo);
      }
    }
  }

  const memIdSet = new Set<string>();
  for (const mem of memories ?? []) {
    const key = packageIdKey(mem.id);
    if (memIdSet.has(key)) throw brokenPackageError();
    memIdSet.add(key);
  }
  for (const mem of memories ?? []) {
    if (mem.conversation !== null && !convIdSet.has(packageIdKey(mem.conversation))) {
      throw brokenPackageError();
    }
    if (mem.superseded_by !== null) {
      const supKey = packageIdKey(mem.superseded_by);
      if (supKey === packageIdKey(mem.id) || !memIdSet.has(supKey)) {
        throw brokenPackageError();
      }
    }
  }

  // Manifest categories must exactly match data keys and photo entries.
  const listed = new Set<Category>(manifest.categories);
  const listedNonPhoto = new Set<Category>(
    manifest.categories.filter((c) => c !== "photos"),
  );
  const held = new Set<Category>();
  if (profile !== null) held.add("profile");
  if (conversations !== null) held.add("conversations");
  if (memories !== null) held.add("memories");
  if (cycles !== null) held.add("cycles");
  if (letters !== null) held.add("letters");

  if (held.size !== listedNonPhoto.size) throw brokenPackageError();
  for (const c of held) {
    if (!listedNonPhoto.has(c)) throw brokenPackageError();
  }
  if (allPhotos.length > 0 && !listed.has("photos")) {
    throw brokenPackageError();
  }
  if (listed.has("photos") && !listed.has("conversations")) {
    throw brokenPackageError();
  }

  const readyPhotoIds = new Set(
    allPhotos.filter((p) => p.status === "ready").map((p) => p.id),
  );
  if (photoEntries.size !== readyPhotoIds.size) {
    throw brokenPackageError();
  }
  for (const id of readyPhotoIds) {
    if (!photoEntries.has(id)) {
      throw brokenPackageError();
    }
  }

  return { manifest, profile, conversations, memories, cycles, letters, photoEntries };
}

function profilesEqual(a: ProducerProfile, b: ProducerProfile): boolean {
  if ((a.form_of_address || null) !== (b.form_of_address || null)) return false;
  if ((a.gender || null) !== (b.gender || null)) return false;
  if ((a.timezone || null) !== (b.timezone || null)) return false;
  const ab = a.birthday;
  const bb = b.birthday;
  if ((ab === null) !== (bb === null)) return false;
  if (ab && bb && (ab.month !== bb.month || ab.day !== bb.day)) return false;
  const ac = a.city;
  const bc = b.city;
  if ((ac === null) !== (bc === null)) return false;
  if (
    ac &&
    bc &&
    (ac.name !== bc.name ||
      ac.adm2 !== bc.adm2 ||
      ac.adm1 !== bc.adm1 ||
      ac.country !== bc.country ||
      ac.latitude !== bc.latitude ||
      ac.longitude !== bc.longitude)
  ) {
    return false;
  }
  return true;
}

let importConvCounter = 0;

function generateImportedConversationId(): string {
  importConvCounter = (importConvCounter + 1) & 0xffff;
  const timePart = Date.now().toString(16).padStart(11, "0");
  const counterPart = importConvCounter.toString(16).padStart(4, "0");
  let randPart = "";
  for (let i = 0; i < 16; i += 1) {
    randPart += Math.floor(Math.random() * 16).toString(16);
  }
  return `${timePart}${counterPart}${randPart}`;
}

function insertMemoryFtsInTx(db: SqlDatabase, rowid: number, text: string): void {
  if (!hasMemoriesFtsTable(db)) return;
  const tokens = indexTokensForFts(text).join(" ");
  if (!tokens) return;
  try {
    db.transaction(() => {
      db.run(`INSERT INTO memories_fts (rowid, tokens) VALUES (?, ?)`, [rowid, tokens]);
    });
  } catch {
    // Gracefully ignore when SQLite FTS5 is unavailable.
  }
}

function cyclesOverlap(
  a: { first_day: string; days: number },
  b: { first_day: string; days: number },
): boolean {
  const aEnd = addIsoDays(a.first_day, a.days);
  const bEnd = addIsoDays(b.first_day, b.days);
  return a.first_day < bEnd && b.first_day < aEnd;
}

function producerTodayInTx(
  profile: ProducerProfile,
  deviceTimeZone: string | undefined,
  now: Date,
): string {
  const tz = effectiveTimeZone(profile, deviceTimeZone || DEFAULT_TIMEZONE);
  const parts = getZonedDateTimeParts(now, tz);
  return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

function letterDedupeKey(characterId: string, writtenAt: string): string {
  const micros = toEpochMicros(writtenAt);
  return micros !== null
    ? `${characterId}\u0000t:${micros.toString()}`
    : `${characterId}\u0000s:${writtenAt}`;
}

/**
 * Validates and atomically imports selected categories from an upstream-compatible
 * FORMAT 1-5 `.zip` data package inside a single SQLite write transaction.
 */
export async function importLocalDataPackage(
  store: LocalStore,
  zipBytes: Uint8Array,
  include: readonly Category[],
  opts: ImportDataPackageOptions,
): Promise<DataPackageImported> {
  const parsed = parseAndValidatePackage(zipBytes);
  // Normalize before starting the write transaction. The standard importer stays
  // strict, and the mobile recovery path only accepts decodable legacy pictures.
  let picturesSize = 0;
  for (const [id, bytes] of parsed.photoEntries) {
    const mime = detectImageMime(bytes);
    const legacy = opts.allowLegacyMobilePhotos && parsed.manifest.format === 5 &&
      (mime === "image/png" || mime === "image/jpeg");
    if (mime !== "image/webp" && !legacy) throw brokenPackageError();
    const normalized = await ensureWebpBytes(bytes);
    if (!normalized || normalized.length > MAX_PHOTO_BYTES) throw brokenPackageError();
    picturesSize += normalized.length;
    if (picturesSize > MAX_PICTURES_BYTES) throw tooLargePackageError();
    parsed.photoEntries.set(id, normalized);
  }
  const requested = new Set(normalizeChosenCategories(include));
  const target = new Set<Category>(
    parsed.manifest.categories.filter((cat) => requested.has(cat)),
  );
  const now = opts.now ?? new Date();
  const nowIso = formatDateAsUtcMicros(now);

  return store.runWriteTransaction((db) => {
    let profileUpdated = false;
    let conversationsAdded = 0;
    let photosAdded = 0;
    let memoriesAdded = 0;
    let cyclesAdded = 0;
    let cyclesSkipped = 0;
    let lettersAdded = 0;
    let lettersSkipped = 0;
    const skippedByName = new Map<string, number>();

    // 1. Producer profile
    let activeProfile = store.getProfile();
    if (target.has("profile") && parsed.profile !== null) {
      if (!profilesEqual(activeProfile, parsed.profile)) {
        const next = parsed.profile;
        db.run(
          `INSERT INTO producer_profiles (
             id, form_of_address, gender, timezone, birthday_month, birthday_day, city_json, updated_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             form_of_address = excluded.form_of_address,
             gender = excluded.gender,
             timezone = excluded.timezone,
             birthday_month = excluded.birthday_month,
             birthday_day = excluded.birthday_day,
             city_json = excluded.city_json,
             updated_at = excluded.updated_at`,
          [
            next.form_of_address,
            next.gender,
            next.timezone,
            next.birthday?.month ?? null,
            next.birthday?.day ?? null,
            next.city ? JSON.stringify(next.city) : null,
            nowIso,
          ],
        );
        activeProfile = next;
        profileUpdated = true;
      }
    }

    // 2. Conversations (+ messages, photos, events, reach-outs seen=1, calls)
    const convIdMap = new Map<string, string>();
    if (target.has("conversations") && parsed.conversations !== null) {
      const existingByChar = new Map<string, Array<{ id: string; micros: bigint | null }>>();
      const existingRows = db.all<{ id: string; character_id: string; created_at: string }>(
        `SELECT id, character_id, created_at FROM conversations`,
      );
      for (const row of existingRows) {
        const list = existingByChar.get(row.character_id) ?? [];
        list.push({ id: row.id, micros: toEpochMicros(row.created_at) });
        existingByChar.set(row.character_id, list);
      }

      for (const conv of parsed.conversations) {
        if (!getBundledCharacter(conv.character_id)) {
          const displayName = conv.character_name || conv.character_id;
          skippedByName.set(displayName, (skippedByName.get(displayName) ?? 0) + 1);
          continue;
        }

        const pkgKey = packageIdKey(conv.id);
        const convMicros = toEpochMicros(conv.created_at);
        const charConvs = existingByChar.get(conv.character_id) ?? [];
        const duplicate =
          convMicros !== null
            ? charConvs.find((entry) => entry.micros === convMicros)
            : undefined;

        if (duplicate) {
          convIdMap.set(pkgKey, duplicate.id);
          continue;
        }

        const newConvId = generateImportedConversationId();
        const filteredEvents = conv.events.filter(
          (ev) => ev.kind !== "gift" || (ev.gift_id !== null && getBundledGift(ev.gift_id) !== undefined),
        );
        const ended = filteredEvents.some((ev) => ev.kind === "ended") ? 1 : 0;

        let latestAt = conv.created_at;
        for (const msg of conv.messages) {
          if (compareIsoAsc(msg.created_at, latestAt) > 0) latestAt = msg.created_at;
        }
        for (const ev of filteredEvents) {
          if (compareIsoAsc(ev.created_at, latestAt) > 0) latestAt = ev.created_at;
        }
        for (const ro of conv.reach_outs) {
          if (compareIsoAsc(ro.created_at, latestAt) > 0) latestAt = ro.created_at;
        }

        db.run(
          `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [newConvId, conv.character_id, conv.title, ended, conv.created_at, latestAt],
        );

        for (const msg of conv.messages) {
          const affinityJson = msg.affinity ? JSON.stringify(msg.affinity) : null;
          if (msg.role === "user") {
            db.run(
              `INSERT INTO messages (
                 conversation_id, role, text, ja, zh, segments_json, raw_content, affinity_json, created_at
               ) VALUES (?, 'user', ?, NULL, NULL, '[]', NULL, ?, ?)`,
              [newConvId, msg.text ?? "", affinityJson, msg.created_at],
            );
            if (msg.hurt !== null && msg.out_of_line !== null) {
              db.run(
                `INSERT INTO affinity_hurts (conversation_id, character_id, hurt, out_of_line, created_at)
                 VALUES (?, ?, ?, ?, ?)`,
                [newConvId, conv.character_id, msg.hurt, msg.out_of_line ? 1 : 0, msg.created_at],
              );
            }
          } else {
            const rawSegments: Segment[] =
              msg.segments.length > 0
                ? msg.segments
                : [{ ja: msg.ja ?? "", zh: msg.zh ?? "" }];
            const rawContent = formatReply(rawSegments);
            const displaySegments: Segment[] = msg.segments.map((s) => ({
              ja: stripDeliveryCues(s.ja),
              zh: stripDeliveryCues(s.zh),
            }));
            const displayJa = msg.ja !== null ? stripDeliveryCues(msg.ja) : null;
            const displayZh = msg.zh !== null ? stripDeliveryCues(msg.zh) : null;

            const msgRes = db.run(
              `INSERT INTO messages (
                 conversation_id, role, text, ja, zh, segments_json, raw_content, affinity_json, created_at
               ) VALUES (?, 'character', NULL, ?, ?, ?, ?, ?, ?)`,
              [
                newConvId,
                displayJa,
                displayZh,
                JSON.stringify(displaySegments),
                rawContent,
                affinityJson,
                msg.created_at,
              ],
            );

            if (target.has("photos") && msg.photo) {
              const newPhotoId = generatePhotoId();
              const blob =
                msg.photo.status === "ready"
                  ? (parsed.photoEntries.get(msg.photo.id) ?? null)
                  : null;
              db.run(
                `INSERT INTO photos (
                   id, conversation_id, message_id, character_id, tag, prompt,
                   status, reason, image_blob, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
                [
                  newPhotoId,
                  newConvId,
                  Number(msgRes.lastInsertRowid),
                  conv.character_id,
                  msg.photo.tag,
                  msg.photo.status,
                  msg.photo.reason,
                  blob,
                  msg.photo.created_at,
                  msg.photo.updated_at,
                ],
              );
              if (msg.photo.status === "ready") {
                photosAdded += 1;
              }
            }
          }
        }

        for (const ev of filteredEvents) {
          const payload: Record<string, unknown> = {};
          if (ev.affinity) payload.affinity = ev.affinity;
          if (ev.kind === "gift" && ev.gift_id !== null) {
            const gift = getBundledGift(ev.gift_id)!;
            payload.gift_id = ev.gift_id;
            payload.gift_name = gift.name;
            payload.liked = ev.liked;
          } else if (ev.kind === "unwell") {
            payload.first_day = ev.first_day;
            payload.days_ago = ev.days_ago;
          }
          db.run(
            `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
             VALUES (?, ?, ?, ?)`,
            [newConvId, ev.kind, JSON.stringify(payload), ev.created_at],
          );
        }

        for (const ro of conv.reach_outs) {
          const rawSegments: Segment[] =
            ro.segments.length > 0 ? ro.segments : [{ ja: ro.ja, zh: ro.zh }];
          const rawContent = formatReply(rawSegments);
          db.run(
            `INSERT INTO reach_outs (
               conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
            [
              newConvId,
              conv.character_id,
              ro.ja,
              ro.zh,
              JSON.stringify(ro.segments),
              rawContent,
              ro.created_at,
            ],
          );
        }

        for (const call of conv.calls) {
          const duration = Number.isFinite(call.duration_s)
            ? Math.max(0, Math.round(call.duration_s))
            : 0;
          db.run(
            `INSERT INTO local_call_log (character_id, conversation_id, seconds, created_at)
             VALUES (?, ?, ?, ?)`,
            [conv.character_id, newConvId, duration, call.connected_at],
          );
        }

        charConvs.push({ id: newConvId, micros: convMicros });
        existingByChar.set(conv.character_id, charConvs);
        convIdMap.set(pkgKey, newConvId);
        conversationsAdded += 1;
      }
    }

    // 3. Memories (two-pass insert & superseded_by relinking + FTS5 indexing)
    if (target.has("memories") && parsed.memories !== null) {
      const memIdMap = new Map<string, number>();
      const newlyInserted: Array<{ pkgKey: string; dbId: number; supersededBy: PackageId | null }> =
        [];

      for (const mem of parsed.memories) {
        const key = packageIdKey(mem.id);
        const existing = db.get<{ id: number }>(
          `SELECT id FROM memories WHERE text = ?`,
          [mem.text],
        );
        if (existing) {
          memIdMap.set(key, Number(existing.id));
          continue;
        }

        const mappedConvId =
          mem.conversation !== null ? (convIdMap.get(packageIdKey(mem.conversation)) ?? null) : null;
        const res = db.run(
          `INSERT INTO memories (source_character_id, conversation_id, text, created_at, superseded_by)
           VALUES (?, ?, ?, ?, NULL)`,
          [mem.source_character_id, mappedConvId, mem.text, mem.created_at],
        );
        const dbId = Number(res.lastInsertRowid);
        insertMemoryFtsInTx(db, dbId, mem.text);
        memIdMap.set(key, dbId);
        newlyInserted.push({ pkgKey: key, dbId, supersededBy: mem.superseded_by });
        memoriesAdded += 1;
      }

      for (const entry of newlyInserted) {
        if (entry.supersededBy === null) continue;
        const targetDbId = memIdMap.get(packageIdKey(entry.supersededBy));
        if (targetDbId !== undefined && targetDbId !== entry.dbId) {
          db.run(`UPDATE memories SET superseded_by = ? WHERE id = ?`, [targetDbId, entry.dbId]);
        }
      }
    }

    // 4. Cycles (validated against post-import producer timezone's today)
    if (target.has("cycles") && parsed.cycles !== null) {
      const today = producerTodayInTx(activeProfile, opts.deviceTimeZone, now);
      const existingByChar = new Map<string, Array<{ first_day: string; days: number }>>();
      const existingCycleRows = db.all<{ character_id: string; first_day: string; days: number }>(
        `SELECT character_id, first_day, days FROM cycle_records ORDER BY first_day ASC, id ASC`,
      );
      for (const row of existingCycleRows) {
        const list = existingByChar.get(row.character_id) ?? [];
        list.push({ first_day: row.first_day, days: Number(row.days) });
        existingByChar.set(row.character_id, list);
      }

      for (const cycle of parsed.cycles) {
        if (!getBundledCharacter(cycle.character_id)) {
          cyclesSkipped += 1;
          continue;
        }
        if (cycle.days < FEWEST_DAYS || cycle.days > MOST_DAYS) {
          cyclesSkipped += 1;
          continue;
        }
        if (cycle.first_day > today) {
          cyclesSkipped += 1;
          continue;
        }
        const herRecords = existingByChar.get(cycle.character_id) ?? [];
        if (herRecords.some((existing) => cyclesOverlap(existing, cycle))) {
          cyclesSkipped += 1;
          continue;
        }
        db.run(
          `INSERT INTO cycle_records (character_id, first_day, days, created_at)
           VALUES (?, ?, ?, ?)`,
          [cycle.character_id, cycle.first_day, cycle.days, nowIso],
        );
        herRecords.push({ first_day: cycle.first_day, days: cycle.days });
        existingByChar.set(cycle.character_id, herRecords);
        cyclesAdded += 1;
      }
    }

    // 5. Letters (persisted into v5 `letters` table or delegated via `opts.importLetters`)
    if (target.has("letters") && parsed.letters !== null) {
      if (opts.importLetters) {
        const delegated = opts.importLetters(db, parsed.letters, nowIso);
        lettersAdded = delegated.letters;
        lettersSkipped = delegated.letters_skipped;
      } else {
        const existingLetterKeys = new Set<string>();
        const existingLetters = db.all<{ character_id: string; day: string; written_at: string }>(
          `SELECT character_id, day, written_at FROM letters`,
        );
        for (const row of existingLetters) {
          existingLetterKeys.add(letterDedupeKey(row.character_id, row.written_at));
        }

        for (const letter of parsed.letters) {
          if (!getBundledCharacter(letter.character_id)) {
            lettersSkipped += 1;
            continue;
          }
          const dedupeKey = letterDedupeKey(letter.character_id, letter.written_at);
          if (existingLetterKeys.has(dedupeKey)) {
            continue;
          }
          db.run(
            `INSERT INTO letters (
               character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              letter.character_id,
              JSON.stringify(letter.occasions),
              letter.day,
              letter.written_at,
              letter.salutation,
              JSON.stringify(letter.paragraphs),
              nowIso,
              nowIso,
            ],
          );
          existingLetterKeys.add(dedupeKey);
          lettersAdded += 1;
        }
      }
    }

    const skipped = Array.from(skippedByName.entries()).map(
      ([character_name, conversations]) => ({ character_name, conversations }),
    );

    return {
      conversations: conversationsAdded,
      photos: photosAdded,
      memories: memoriesAdded,
      profile: profileUpdated,
      skipped,
      cycles: cyclesAdded,
      cycles_skipped: cyclesSkipped,
      letters: lettersAdded,
      letters_skipped: lettersSkipped,
    };
  });
}
