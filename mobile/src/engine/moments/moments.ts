// Local moments engine ported from `backend/src/eidolon/moments.py`, `moment_draws.py`,
// `moment_prompt.py`, `moments_api.py`, and `recent_moments.py`, aligned with
// `frontend/src/lib/api.ts` and `frontend/src/lib/moments.ts`.
//
// Handles per-user moments switch, 30-day timeline listing & unseen tracking, image reading,
// likes, producer comments with LLM character replies & comment deletion, foreground cooldown
// moment posting with place-pool/circle selection and optional image generation callback, and
// recent-moments prompt formatting.

import type { Tier } from "@/lib/affinity";
import type {
  Moment,
  MomentComment,
  ProducerComment,
  WeatherKind,
} from "@/lib/api";
import type { StatusService } from "@/lib/serviceStatus";
import {
  getBundledCharacter,
  getBundledPlace,
  getPublicCatalog,
  listBundledCharacters,
  listBundledPlaces,
  type BundledCharacter,
  type BundledPlace,
  type BundledPlaceCategory,
  type BundledPlaceSeason,
} from "@mobile/engine/catalog";
import { withoutWrittenCues } from "@mobile/engine/conversation/deliveryCues";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { buildAffinityPromptLines } from "@mobile/engine/enhancement/affinityJudge";
import { BELOW_TRUST, readAffinityInTx } from "@mobile/engine/gameplay/affinity";
import { streamLlmChat } from "@mobile/engine/llm/client";
import type { LlmMessage, LocalLlmSettings } from "@mobile/engine/llm/types";
import { parsePictureTagFromText, type PictureTag } from "@mobile/engine/photos/photoPrompt";
import { buildHerNowSection } from "@mobile/engine/prompt/herNow";
import { buildProducerPrompt, effectiveTimeZone } from "@mobile/engine/prompt/producer";
import {
  getZonedDateTimeParts,
  herBirthdayLine,
  isBirthdayOn,
  parseMonthDay,
  TOKYO_TIMEZONE,
  tokyoDate,
} from "@mobile/engine/prompt/today";
import type { TokyoWeather } from "@mobile/engine/prompt/weather";
import {
  buildWorldPrompt,
  getLivesOf,
  getUnitMates,
  isOfficeStaff,
} from "@mobile/engine/prompt/world";
import { formatCharacterScheduleForPrompt } from "@mobile/engine/schedule/schedule";
import type { ServiceStatusTracker } from "@mobile/engine/serviceStatus";

export type { Moment, MomentComment, ProducerComment, WeatherKind };

/** Maximum code points allowed in a producer's trimmed moment comment (matches `api.ts:COMMENT_LENGTH`). */
export const COMMENT_LENGTH = 140;

export const MOMENTS_PREF_KEY = "moments_enabled";
const MOMENTS_OPENED_AT_KEY = "moments_opened_at";

export const MOMENTS_KEPT_DAYS = 30;
export const MOMENTS_KEPT_MS = MOMENTS_KEPT_DAYS * 24 * 60 * 60 * 1000;
export const MOMENT_QUIET_START_HOUR = 23;
export const MOMENT_QUIET_END_HOUR = 7;
export const DEFAULT_MOMENT_COOLDOWN_HOURS = 6;
export const DEFAULT_MAX_MOMENT_COOLDOWN_HOURS = 12;
export const DEFAULT_MOMENTS_PER_DAY = 3;
export const MOMENT_PLACE_CANDIDATES = 4;
export const MOMENT_SEEDS_COUNT = 3;
export const MOMENT_RECENT_POSTS = 5;
export const MOMENT_RECENT_PROMPT_DAYS = 3;
export const MOMENT_RECENT_PROMPT_LIMIT = 3;
export const MOMENT_MAX_LIKES = 6;
export const MOMENT_MAX_COMMENTS = 3;
export const MOMENT_BIRTHDAY_MAX_LIKES = 10;
export const MOMENT_BIRTHDAY_MAX_COMMENTS = 6;

const RELATIONS_HEADING = "人物关系";
const NOT_ONE_WORDS = ["制作人", "プロデューサー", "其他偶像"] as const;
const DRAFT_MARKER = "<!-- 人设草稿：由后台模型根据剧情生成，尚未校对。校对完成后删除这一行。 -->";

const INDOOR_CATEGORIES: ReadonlySet<BundledPlaceCategory> = new Set([
  "cafe",
  "books",
  "mall",
  "museum",
  "bath",
  "venue",
]);
const WET_WEATHER_KINDS: ReadonlySet<WeatherKind> = new Set(["rain", "snow", "thunder"]);
const ALL_WEATHER_KINDS: ReadonlySet<string> = new Set([
  "clear",
  "cloudy",
  "overcast",
  "fog",
  "rain",
  "snow",
  "thunder",
]);
const TIER_POST_WEIGHTS: Readonly<Partial<Record<Tier, number>>> = {
  intimate: 0.8,
  close: 0.5,
  trust: 0.25,
};

const POST_RULES = `# 发朋友圈
你在发一条朋友圈动态，事务所的同伴、朋友和制作人都看得到。
- 用日语写一到三句、最多一百字左右，像随手发的一条近况，再附上中文字幕。
- 表情和颜文字按你自己的性格：平时爱用就用，不爱用就不用。
- 不用 # 话题标签，不用 @，不加语气提示。
- 换个话题，别和「你最近发的朋友圈」重复。
- 关于制作人的记忆只能隐约呼应，不要复述；他私下告诉你的事不要点明。
- 可以提到「プロデューサーさん」，但关系再亲近也不写成情侣的口吻。
- 「此刻」里没写天气时，正文别提天气和冷热。
- 地点只能从「地点候选」里挑一个，写它的 id；在家、在宿舍，或者候选里没有合适的，写 none。
- 正文里提不提地名随你，要提就用日语自然地写。
- 标了「你的卡面在这里拍过」的候选，只借那里的景，不说「这是我那张卡拍的地方」。
- 「圈子成员」里的人会来赞、来评论，人数照那一节说的；名单里只写她们的 id。
- 每条评论用评论的人自己的口吻，一两句、最多四十字左右，日语加中文字幕。
- 评论只回应正文和配图里写出来的东西，以及她和你之间的关系；没写的事不提，不对制作人说话。
- 只输出下面的格式，不写别的：
<post><ja>日语正文</ja><zh>中文字幕</zh></post>
<image>配图描述（英文 tag + 一句中文 note，仅当要求配图时写）</image>
<place>候选的 id 或 none</place>
<likes>来赞的人的 id，用逗号隔开</likes>
<comment from="评论的人的 id"><ja>日语</ja><zh>中文字幕</zh></comment>（一条评论一个，没人评论就不写）`;

const WANTS_TO_POST = "（你想发一条朋友圈。）";

const REPLY_RULES = `# 回评论
制作人在你这条朋友圈下面评论了，你在评论区回他一句。
- 用日语写一两句，评论区里随手回的口吻，再附上中文字幕。
- 别重复别人评论里已经说过的话。
- 评论区大家都看得到：关系再亲近也不写成情侣的口吻，他私下告诉你的事不要点明。
- 不发照片，也不说要给他发照片。
- 不加语气提示。
- 只输出下面的格式，不写别的：
<ja>日语</ja><zh>中文字幕</zh>`;

const COMMENTED_PREFIX = "（制作人在你这条动态下面评论：）";

const RECENT_MOMENTS_HEADING = "# 你最近发的朋友圈";
const RECENT_MOMENTS_BRING_UP =
  "这些是你这几天自己发的动态，可以自己提起。他没赞也没评论的，不抱怨，也不追问。";
const RECENT_MOMENTS_LOOKING_FORWARD =
  "他没赞也没评论的，可以带一点期待，最多提一次。";

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const MOMENT_PRUNE_INTERVAL_MS = 10 * 60 * 1000;

/** Per-store single-flight lock preventing concurrent foreground moment posting overlap. */
const inFlightMomentStores = new WeakSet<LocalStore>();
/** Per-store timestamp of the latest expired-moments prune check for background throttling. */
const lastPruneAtByStore = new WeakMap<LocalStore, number>();
/** Per-store guard preventing overlapping background prune transactions. */
const pruningMomentStores = new WeakSet<LocalStore>();

export type MapSite = "amap" | "google" | "osm";

// ---------------------------------------------------------------------------
// HTTP-mappable errors (aligned with `moments_api.py`)
// ---------------------------------------------------------------------------

export class MomentsHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "MomentsHttpError";
    this.status = status;
  }
}

export class MomentsOffError extends MomentsHttpError {
  constructor() {
    super(409, "朋友圈没有开放");
    this.name = "MomentsOffError";
  }
}

export class MomentNotFoundError extends MomentsHttpError {
  constructor() {
    super(404, "动态不存在");
    this.name = "MomentNotFoundError";
  }
}

export class MomentAlreadyCommentedError extends MomentsHttpError {
  constructor() {
    super(409, "已经评论过这条动态了");
    this.name = "MomentAlreadyCommentedError";
  }
}

export class MomentCommentInvalidError extends MomentsHttpError {
  constructor() {
    super(422, `评论需要 1 到 ${COMMENT_LENGTH} 个字`);
    this.name = "MomentCommentInvalidError";
  }
}

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface ListMomentsOptions {
  /** Exclusive upper bound moment ID for cursor pagination (`id < cursor`). */
  cursor?: number;
  /** Optional page size limit; omitted returns all moments within the last 30 days. */
  limit?: number;
  /** Optional character filter. */
  characterId?: string;
  /** Map provider for place links (defaults to `"amap"`). */
  mapSite?: MapSite;
  now?: Date;
  /** Whether reading the timeline marks returned moments seen (defaults to `true`). */
  markSeen?: boolean;
}

export interface ListMomentsResult {
  moments: Moment[];
  next_cursor: number | null;
}

export interface UnseenMomentsResult {
  unseen: boolean;
  count: number;
}

export interface MomentImageResult {
  bytes: Uint8Array;
  contentType: string;
}

export interface AddMomentCommentOptions {
  llmSettings?: LocalLlmSettings | null;
  timezone?: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  statusTracker?: ServiceStatusTracker;
  recordServiceStatus?: (service: StatusService, ok: boolean, now?: Date) => void;
  /** Whether to wait for the character's LLM reply before resolving (defaults to `true`). */
  awaitReply?: boolean;
  onReplyGenerated?: (reply: { ja: string; zh: string }) => void | Promise<void>;
}

export interface MomentImageContext {
  rawImageTag: string | null;
  pictureTag: PictureTag | null;
  note: string | null;
  place: BundledPlace | null;
  at: Date;
  weather: TokyoWeather | null;
}

export type MomentImageGenerator = (
  character: BundledCharacter,
  caption: string,
  context?: MomentImageContext,
) => Promise<{ bytes: Uint8Array; mime: string } | null>;

export interface MaybeTriggerLocalMomentOptions {
  store: LocalStore;
  settings: LocalLlmSettings | null;
  timezone?: string;
  now?: Date;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  statusTracker?: ServiceStatusTracker;
  recordServiceStatus?: (service: StatusService, ok: boolean, now?: Date) => void;
  /** Optional Tokyo weather snapshot; omitted posts without mentioning weather. */
  tokyoWeather?: TokyoWeather | null;
  /** Optional map provider for returned `Moment.place.map` (defaults to `"amap"`). */
  mapSite?: MapSite;
  /** Optional image generator callback; when omitted or returning null, posts text-only. */
  generateImage?: MomentImageGenerator;
  /** Minimum hours required since the latest moment (defaults to 6–12h deterministic window). */
  cooldownHours?: number;
  /** Maximum moments allowed per local day (defaults to 3). */
  maxPerDay?: number;
  /** Optional deterministic RNG `[0, 1)` for tests. */
  random?: () => number;
  onGenerated?: (moment: Moment) => void | Promise<void>;
}

export interface FormatRecentMomentsOptions {
  timezone?: string;
  now?: Date;
}

interface MomentMetadata {
  weather?: { kind: WeatherKind; temperature: number } | null;
  place_snapshot?: { name: string; lat: number; lon: number } | null;
  circle_likes?: string[];
  circle_comments?: MomentComment[];
  image_note?: string | null;
}

interface DbMomentRow extends Record<string, unknown> {
  id: number;
  character_id: string;
  ja: string;
  zh: string;
  segments_json: string;
  image_blob: unknown;
  image_mime: string | null;
  place_id: string | null;
  liked: number;
  seen: number;
  created_at: string;
}

interface DbMomentSummaryRow extends Record<string, unknown> {
  id: number;
  character_id: string;
  ja: string;
  zh: string;
  segments_json: string;
  has_image: number;
  place_id: string | null;
  liked: number;
  seen: number;
  created_at: string;
}

interface DbMomentCommentRow extends Record<string, unknown> {
  id: number;
  moment_id: number;
  role: string;
  text: string | null;
  ja: string | null;
  zh: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw == null) return null;
  if (raw instanceof Uint8Array) {
    return raw.byteLength > 0 ? new Uint8Array(raw) : null;
  }
  if (raw instanceof ArrayBuffer) {
    return raw.byteLength > 0 ? new Uint8Array(raw.slice(0)) : null;
  }
  if (ArrayBuffer.isView(raw)) {
    return raw.byteLength > 0
      ? new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
      : null;
  }
  return null;
}

function parseMomentMetadata(raw: string | null | undefined): MomentMetadata {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const meta: MomentMetadata = {};

    if (rec.weather && typeof rec.weather === "object" && !Array.isArray(rec.weather)) {
      const w = rec.weather as Record<string, unknown>;
      if (
        typeof w.kind === "string" &&
        ALL_WEATHER_KINDS.has(w.kind) &&
        typeof w.temperature === "number" &&
        Number.isFinite(w.temperature)
      ) {
        meta.weather = { kind: w.kind as WeatherKind, temperature: Math.round(w.temperature) };
      }
    }

    if (
      rec.place_snapshot &&
      typeof rec.place_snapshot === "object" &&
      !Array.isArray(rec.place_snapshot)
    ) {
      const p = rec.place_snapshot as Record<string, unknown>;
      if (
        typeof p.name === "string" &&
        typeof p.lat === "number" &&
        typeof p.lon === "number"
      ) {
        meta.place_snapshot = { name: p.name, lat: p.lat, lon: p.lon };
      }
    }

    if (Array.isArray(rec.circle_likes)) {
      meta.circle_likes = rec.circle_likes.filter((v): v is string => typeof v === "string");
    }

    if (Array.isArray(rec.circle_comments)) {
      const comments: MomentComment[] = [];
      for (const item of rec.circle_comments) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const c = item as Record<string, unknown>;
          if (
            typeof c.character_id === "string" &&
            typeof c.ja === "string" &&
            typeof c.zh === "string"
          ) {
            comments.push({ character_id: c.character_id, ja: c.ja, zh: c.zh });
          }
        }
      }
      meta.circle_comments = comments;
    }

    if (typeof rec.image_note === "string" && rec.image_note.trim()) {
      meta.image_note = rec.image_note.trim();
    }

    return meta;
  } catch {
    return {};
  }
}

/** Builds a keyless map link matching `moments.py:map_link`. */
export function buildMapLink(
  place: { name: string; lat: number; lon: number },
  site: MapSite = "amap",
): string {
  const { lat, lon, name } = place;
  if (site === "google") {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lon}`)}`;
  }
  if (site === "amap") {
    return `https://uri.amap.com/marker?position=${lon},${lat}&name=${encodeURIComponent(name)}&coordinate=wgs84`;
  }
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;
}

function resolveShownPlace(
  placeId: string | null,
  meta: MomentMetadata,
  mapSite: MapSite,
): { name: string; map: string } | null {
  if (meta.place_snapshot) {
    return {
      name: meta.place_snapshot.name,
      map: buildMapLink(meta.place_snapshot, mapSite),
    };
  }
  if (!placeId) return null;
  const bundled = getBundledPlace(placeId);
  if (!bundled) return null;
  return {
    name: bundled.name,
    map: buildMapLink({ name: bundled.name, lat: bundled.lat, lon: bundled.lon }, mapSite),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localDayString(at: Date, timeZone: string): string {
  const p = getZonedDateTimeParts(at, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

function cleanSheet(sheet: string): string {
  const trimmed = sheet.trim();
  if (trimmed.startsWith(DRAFT_MARKER)) {
    return trimmed.slice(DRAFT_MARKER.length).trim();
  }
  return trimmed;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function recordStatus(
  service: StatusService,
  ok: boolean,
  opts?: {
    statusTracker?: ServiceStatusTracker;
    recordServiceStatus?: (service: StatusService, ok: boolean, now?: Date) => void;
    now?: Date;
  },
): void {
  const at = opts?.now ?? new Date();
  opts?.statusTracker?.record(service, ok, at);
  opts?.recordServiceStatus?.(service, ok, at);
}

function requireMomentsEnabled(store: LocalStore): void {
  if (!isMomentsEnabled(store)) {
    throw new MomentsOffError();
  }
}

function cutoffIso(now: Date): string {
  return new Date(now.getTime() - MOMENTS_KEPT_MS).toISOString();
}

function hasExpiredMomentsOrOrphans(db: SqlDatabase, cutoff: string): boolean {
  const expired = db.get<{ found: number }>(
    `SELECT 1 AS found FROM moments WHERE created_at <= ? LIMIT 1`,
    [cutoff],
  );
  if (expired) return true;
  const orphan = db.get<{ found: number }>(
    `SELECT 1 AS found
     FROM moment_comments
     WHERE moment_id NOT IN (SELECT id FROM moments)
     LIMIT 1`,
  );
  return orphan !== null;
}

/**
 * Physically removes moments older than `MOMENTS_KEPT_DAYS` (30 days, including `image_blob`
 * payloads), their associated `moment_comments`, and any orphaned comments in one write
 * transaction. Returns the number of deleted moment rows.
 */
export async function pruneExpiredMoments(
  store: LocalStore,
  now: Date = new Date(),
): Promise<number> {
  if (store.isClosed) return 0;
  const cutoff = cutoffIso(now);
  const nowMs = now.getTime();
  if (!hasExpiredMomentsOrOrphans(store.getDatabase(), cutoff)) {
    lastPruneAtByStore.set(store, nowMs);
    return 0;
  }

  const deleted = await store.runWriteTransaction((txDb) => {
    txDb.run(
      `DELETE FROM moment_comments
       WHERE moment_id IN (SELECT id FROM moments WHERE created_at <= ?)
          OR moment_id NOT IN (SELECT id FROM moments)`,
      [cutoff],
    );
    const res = txDb.run(`DELETE FROM moments WHERE created_at <= ?`, [cutoff]);
    return res.changes;
  });

  lastPruneAtByStore.set(store, nowMs);
  return deleted;
}

function schedulePruneExpiredMoments(store: LocalStore, now: Date): void {
  if (store.isClosed || pruningMomentStores.has(store)) return;
  const nowMs = now.getTime();
  const lastPruneMs = lastPruneAtByStore.get(store);
  if (
    lastPruneMs !== undefined &&
    nowMs >= lastPruneMs &&
    nowMs - lastPruneMs < MOMENT_PRUNE_INTERVAL_MS
  ) {
    return;
  }

  const cutoff = cutoffIso(now);
  let needsPrune = false;
  try {
    needsPrune = hasExpiredMomentsOrOrphans(store.getDatabase(), cutoff);
  } catch {
    return;
  }
  if (!needsPrune) {
    lastPruneAtByStore.set(store, nowMs);
    return;
  }

  lastPruneAtByStore.set(store, nowMs);
  pruningMomentStores.add(store);
  void pruneExpiredMoments(store, now)
    .catch(() => {
      // Store may close before background cleanup runs; ignore safely.
    })
    .finally(() => {
      pruningMomentStores.delete(store);
    });
}

function isWithinKeptWindow(createdAt: string, now: Date): boolean {
  const ts = Date.parse(createdAt);
  if (Number.isNaN(ts)) return false;
  return ts > now.getTime() - MOMENTS_KEPT_MS && ts <= now.getTime() + 60_000;
}

function requireActiveMoment(
  store: LocalStore,
  momentId: number,
  now: Date,
): DbMomentSummaryRow {
  requireMomentsEnabled(store);
  const row = store.getDatabase().get<DbMomentSummaryRow>(
    `SELECT id, character_id, ja, zh, segments_json,
            CASE WHEN image_blob IS NOT NULL AND length(image_blob) > 0 THEN 1 ELSE 0 END AS has_image,
            place_id, liked, seen, created_at
     FROM moments
     WHERE id = ?`,
    [momentId],
  );
  if (!row || !getBundledCharacter(row.character_id) || !isWithinKeptWindow(row.created_at, now)) {
    throw new MomentNotFoundError();
  }
  return row;
}

function hydrateMoment(
  row: DbMomentSummaryRow,
  comments: readonly DbMomentCommentRow[],
  mapSite: MapSite,
): Moment {
  const meta = parseMomentMetadata(row.segments_json);
  const validCharIds = new Set(listBundledCharacters().map((c) => c.id));

  let producerComment: ProducerComment | null = null;
  let reply: { ja: string; zh: string } | null = null;

  for (const c of comments) {
    if (c.role === "user" && c.text !== null) {
      producerComment = { text: c.text, commented_at: c.created_at };
    } else if (c.role === "character" && c.ja !== null && c.zh !== null) {
      reply = { ja: c.ja, zh: c.zh };
    }
  }

  const likes = (meta.circle_likes ?? []).filter((id) => validCharIds.has(id));
  const circleComments = (meta.circle_comments ?? []).filter((c) =>
    validCharIds.has(c.character_id),
  );

  return {
    id: Number(row.id),
    character_id: row.character_id,
    ja: row.ja,
    zh: row.zh,
    image: row.has_image ? `/api/moments/${row.id}/image` : null,
    place: resolveShownPlace(row.place_id, meta, mapSite),
    weather: meta.weather ?? null,
    posted_at: row.created_at,
    likes,
    comments: circleComments,
    producer_liked: Boolean(row.liked),
    producer_comment: producerComment,
    reply: producerComment ? reply : null,
  };
}

// ---------------------------------------------------------------------------
// Switch & storage API
// ---------------------------------------------------------------------------

/** Whether local moments are enabled (reads `local_preferences['moments_enabled']`, defaults to `true`). */
export function isMomentsEnabled(store: LocalStore): boolean {
  const pref = store.getLocalPref(MOMENTS_PREF_KEY);
  return pref !== "0" && pref !== "false";
}

/** Persists the user's moments switch in `local_preferences`. */
export async function setMomentsEnabled(store: LocalStore, on: boolean): Promise<void> {
  await store.setLocalPref(MOMENTS_PREF_KEY, on ? "1" : "0");
}

/**
 * Lists the user's moments from the last 30 days newest first (`GET /api/moments`).
 * Marks returned unseen moments as seen unless `markSeen === false`.
 */
export async function listMoments(
  store: LocalStore,
  opts: ListMomentsOptions = {},
): Promise<ListMomentsResult> {
  requireMomentsEnabled(store);
  const now = opts.now ?? new Date();
  const mapSite = opts.mapSite ?? "amap";
  const since = cutoffIso(now);
  const db = store.getDatabase();

  const conditions: string[] = ["created_at > ?"];
  const params: Array<string | number> = [since];
  if (opts.characterId) {
    conditions.push("character_id = ?");
    params.push(opts.characterId);
  }
  if (opts.cursor !== undefined && Number.isInteger(opts.cursor)) {
    conditions.push("id < ?");
    params.push(opts.cursor);
  }

  const limitClause =
    opts.limit !== undefined && Number.isInteger(opts.limit) && opts.limit > 0
      ? " LIMIT ?"
      : "";
  if (limitClause) {
    params.push(opts.limit! + 1);
  }

  const rows = db.all<DbMomentSummaryRow>(
    `SELECT id, character_id, ja, zh, segments_json,
            CASE WHEN image_blob IS NOT NULL AND length(image_blob) > 0 THEN 1 ELSE 0 END AS has_image,
            place_id, liked, seen, created_at
     FROM moments
     WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC, id DESC${limitClause}`,
    params,
  );

  const validRows = rows.filter(
    (r) => Boolean(getBundledCharacter(r.character_id)) && isWithinKeptWindow(r.created_at, now),
  );

  let hasMore = false;
  let pageRows = validRows;
  if (opts.limit !== undefined && opts.limit > 0 && validRows.length > opts.limit) {
    hasMore = true;
    pageRows = validRows.slice(0, opts.limit);
  }

  const commentsByMoment = new Map<number, DbMomentCommentRow[]>();
  if (pageRows.length > 0) {
    const placeholders = pageRows.map(() => "?").join(", ");
    const ids = pageRows.map((r) => Number(r.id));
    const commentRows = db.all<DbMomentCommentRow>(
      `SELECT id, moment_id, role, text, ja, zh, created_at
       FROM moment_comments
       WHERE moment_id IN (${placeholders})
       ORDER BY created_at ASC, id ASC`,
      ids,
    );
    for (const c of commentRows) {
      const mId = Number(c.moment_id);
      let bucket = commentsByMoment.get(mId);
      if (!bucket) {
        bucket = [];
        commentsByMoment.set(mId, bucket);
      }
      bucket.push(c);
    }
  }

  if (opts.markSeen !== false) {
    const unseenIds = pageRows.filter((r) => Number(r.seen) === 0).map((r) => Number(r.id));
    const openedAtIso = now.toISOString();
    await store.enqueueWrite(() =>
      store.getDatabase().transaction(() => {
        const txDb = store.getDatabase();
        for (const id of unseenIds) {
          txDb.run(`UPDATE moments SET seen = 1 WHERE id = ?`, [id]);
        }
        txDb.run(
          `INSERT INTO local_preferences (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [MOMENTS_OPENED_AT_KEY, openedAtIso],
        );
      }),
    );
  }

  const moments = pageRows.map((r) =>
    hydrateMoment(r, commentsByMoment.get(Number(r.id)) ?? [], mapSite),
  );
  const nextCursor =
    hasMore && pageRows.length > 0 ? Number(pageRows[pageRows.length - 1].id) : null;

  schedulePruneExpiredMoments(store, now);

  return {
    moments,
    next_cursor: nextCursor,
  };
}

/**
 * Reports whether there are unseen moments or unseen character replies within the last 30 days
 * (`GET /api/moments/unseen` expects `{ unseen: boolean }`, and also exposes `count`).
 */
export function getUnseenMomentsCount(
  store: LocalStore,
  now: Date = new Date(),
): UnseenMomentsResult {
  requireMomentsEnabled(store);
  const since = cutoffIso(now);
  const openedAt = store.getLocalPref(MOMENTS_OPENED_AT_KEY);
  const openedMs = openedAt ? Date.parse(openedAt) : Number.NaN;

  const rows = store.getDatabase().all<{
    id: number;
    character_id: string;
    seen: number;
    created_at: string;
    reply_at: string | null;
  }>(
    `SELECT m.id, m.character_id, m.seen, m.created_at,
            (SELECT MAX(c.created_at) FROM moment_comments c
             WHERE c.moment_id = m.id AND c.role = 'character') AS reply_at
     FROM moments m
     WHERE m.created_at > ?`,
    [since],
  );

  let count = 0;
  for (const row of rows) {
    if (!getBundledCharacter(row.character_id)) continue;
    if (!isWithinKeptWindow(row.created_at, now)) continue;
    if (Number(row.seen) === 0) {
      count += 1;
      continue;
    }
    if (row.reply_at && !Number.isNaN(openedMs)) {
      const replyMs = Date.parse(row.reply_at);
      if (!Number.isNaN(replyMs) && replyMs > openedMs) {
        count += 1;
      }
    }
  }

  return {
    unseen: count > 0,
    count,
  };
}

/** Reads the binary image attached to a moment (`GET /api/moments/:id/image`). */
export function getMomentImage(
  store: LocalStore,
  momentId: number,
  now: Date = new Date(),
): MomentImageResult | null {
  requireMomentsEnabled(store);
  const row = store.getDatabase().get<DbMomentRow>(
    `SELECT id, character_id, ja, zh, segments_json, image_blob, image_mime,
            place_id, liked, seen, created_at
     FROM moments
     WHERE id = ?`,
    [momentId],
  );
  if (!row || !getBundledCharacter(row.character_id) || !isWithinKeptWindow(row.created_at, now)) {
    return null;
  }
  const bytes = toUint8Array(row.image_blob);
  if (!bytes) return null;
  return {
    bytes,
    contentType: row.image_mime?.trim() || "image/webp",
  };
}

/** Likes or unlikes a moment (`PUT` / `DELETE /api/moments/:id/like`). */
export async function setMomentLiked(
  store: LocalStore,
  momentId: number,
  liked: boolean,
  now: Date = new Date(),
): Promise<void> {
  requireActiveMoment(store, momentId, now);
  await store.enqueueWrite(() => {
    store.getDatabase().run(`UPDATE moments SET liked = ? WHERE id = ?`, [
      liked ? 1 : 0,
      momentId,
    ]);
  });
}

// ---------------------------------------------------------------------------
// Comments & character LLM reply
// ---------------------------------------------------------------------------

const REPLY_TAG_RE = /<ja>([\s\S]*?)<\/ja>\s*<zh>([\s\S]*?)<\/zh>/i;

/** Parses `<ja>...</ja><zh>...</zh>` reply output, stripping delivery cues. */
export function parseMomentReply(written: string): { ja: string; zh: string } | null {
  const match = REPLY_TAG_RE.exec(written);
  if (!match) return null;
  const ja = withoutWrittenCues(match[1]);
  const zh = withoutWrittenCues(match[2]);
  if (!ja || !zh) return null;
  return { ja, zh };
}

function buildMomentReplyPrompt(
  store: LocalStore,
  momentRow: DbMomentSummaryRow,
  commentText: string,
  timezone: string,
  now: Date,
): LlmMessage[] | null {
  const character = getBundledCharacter(momentRow.character_id);
  if (!character) return null;

  const catalog = getPublicCatalog();
  const allCharacters = listBundledCharacters();
  const profile = store.getProfile();
  const tz = effectiveTimeZone(profile, timezone);
  const localParts = getZonedDateTimeParts(now, tz);
  const localToday = { year: localParts.year, month: localParts.month, day: localParts.day };

  const sharedParts: string[] = [];
  const sheet = cleanSheet(character.sheet);
  if (sheet) sharedParts.push(sheet);
  const bdayLine = herBirthdayLine(character);
  if (bdayLine) sharedParts.push(bdayLine);
  const worldPrompt = buildWorldPrompt(catalog.world, character.name, localToday);
  if (worldPrompt) sharedParts.push(worldPrompt);

  const db = store.getDatabase();
  const latestConv = store.listConversations(character.id)[0] ?? null;
  const history: LlmMessage[] = latestConv
    ? store
        .listRawHistory(latestConv.id, 20)
        .map((m) => ({ role: m.role, content: m.content }))
    : [];

  const meta = parseMomentMetadata(momentRow.segments_json);
  const affinity = readAffinityInTx(db, character.id, now);
  const affinityLines = buildAffinityPromptLines(affinity.tier, null);

  const memRows = db.all<{ text: string }>(
    `SELECT text FROM memories
     WHERE source_character_id = ? AND superseded_by IS NULL
     ORDER BY created_at DESC, id DESC
     LIMIT 10`,
    [character.id],
  );
  const memoriesSection =
    memRows.length > 0
      ? `# 你记得的事\n${memRows
          .reverse()
          .map((m) => `- ${m.text}`)
          .join("\n")}`
      : null;

  const herNow = buildHerNowSection({
    character,
    world: catalog.world,
    allCharacters,
    producer: profile,
    now,
    producerTimeZone: tz,
  });

  const momentText = meta.image_note
    ? `${momentRow.ja}（配图：${meta.image_note}）`
    : momentRow.ja;

  const circleLines: string[] = ["# 大家的赞和评论"];
  const likerNames = (meta.circle_likes ?? [])
    .map((id) => getBundledCharacter(id)?.name)
    .filter((n): n is string => Boolean(n));
  if (likerNames.length > 0) {
    circleLines.push(`赞：${likerNames.join("、")}`);
  }
  for (const c of meta.circle_comments ?? []) {
    const name = getBundledCharacter(c.character_id)?.name;
    if (name) circleLines.push(`- ${name}：${c.ja}`);
  }
  if (circleLines.length === 1) {
    circleLines.push("还没有别人赞或评论。");
  }

  const dynamicSections: string[] = [herNow];
  if (affinityLines.length > 0) dynamicSections.push(affinityLines.join("\n"));
  if (memoriesSection) dynamicSections.push(memoriesSection);
  dynamicSections.push(`# 你这条朋友圈\n${momentText}`);
  dynamicSections.push(circleLines.join("\n"));
  dynamicSections.push(
    momentRow.liked ? "制作人赞了这条。" : "制作人没有赞这条。",
  );
  dynamicSections.push(REPLY_RULES);

  return [
    { role: "system", content: sharedParts.join("\n\n"), cache: true },
    { role: "system", content: buildProducerPrompt(profile), cache: false },
    ...history,
    { role: "system", content: dynamicSections.join("\n\n"), cache: false },
    { role: "user", content: COMMENTED_PREFIX + commentText },
  ];
}

async function generateMomentCommentReply(
  store: LocalStore,
  momentRow: DbMomentSummaryRow,
  userCommentId: number,
  commentText: string,
  opts: AddMomentCommentOptions,
): Promise<void> {
  const settings = opts.llmSettings;
  if (
    store.isClosed ||
    opts.signal?.aborted ||
    !settings?.chat?.apiKey?.trim() ||
    !settings.chat.baseUrl.trim() ||
    !settings.chat.model.trim()
  ) {
    return;
  }

  const now = opts.now ?? new Date();
  const affinity = readAffinityInTx(store.getDatabase(), momentRow.character_id, now);
  if (affinity.cooling || BELOW_TRUST.has(affinity.tier)) {
    return;
  }

  const prompt = buildMomentReplyPrompt(
    store,
    momentRow,
    commentText,
    opts.timezone ?? "",
    now,
  );
  if (!prompt) return;

  let output = "";
  try {
    for await (const event of streamLlmChat(settings.chat, {
      messages: prompt,
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
    })) {
      if (event.type === "text") {
        output += event.text;
      }
    }
  } catch (err) {
    if (!isAbortError(err, opts.signal)) {
      recordStatus("chat_llm", false, opts);
    }
    return;
  }

  const parsed = parseMomentReply(output);
  if (!parsed) {
    recordStatus("chat_llm", false, opts);
    return;
  }

  recordStatus("chat_llm", true, opts);
  if (store.isClosed || opts.signal?.aborted) return;

  const replyTs = now.toISOString();
  const saved = await store.enqueueWrite<boolean>(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      // Abort write if the producer deleted their comment while the reply was generating.
      const stillExists = db.get<{ found: number }>(
        `SELECT 1 AS found FROM moment_comments WHERE id = ? AND moment_id = ? AND role = 'user'`,
        [userCommentId, momentRow.id],
      );
      if (!stillExists) return false;
      const alreadyReplied = db.get<{ found: number }>(
        `SELECT 1 AS found FROM moment_comments WHERE moment_id = ? AND role = 'character'`,
        [momentRow.id],
      );
      if (alreadyReplied) return false;

      db.run(
        `INSERT INTO moment_comments (moment_id, role, text, ja, zh, created_at)
         VALUES (?, 'character', NULL, ?, ?, ?)`,
        [momentRow.id, parsed.ja, parsed.zh, replyTs],
      );
      // Mark moment unseen again so the red dot lights up for the new reply.
      db.run(`UPDATE moments SET seen = 0 WHERE id = ?`, [momentRow.id]);
      return true;
    }),
  );

  if (saved && opts.onReplyGenerated) {
    await opts.onReplyGenerated(parsed);
  }
}

/**
 * Adds the producer's comment to a moment (`POST /api/moments/:id/comment` -> `ProducerComment`),
 * enforcing 1–140 code-point validation and single-comment uniqueness, and optionally generates
 * the character's reply via LLM.
 */
export async function addMomentComment(
  store: LocalStore,
  momentId: number,
  text: string,
  opts: AddMomentCommentOptions = {},
): Promise<ProducerComment> {
  const now = opts.now ?? new Date();
  const codePointLen = Array.from(text.trim()).length;
  if (codePointLen < 1 || codePointLen > COMMENT_LENGTH) {
    throw new MomentCommentInvalidError();
  }

  const momentRow = requireActiveMoment(store, momentId, now);
  const commentedAt = now.toISOString();

  const insertedId = await store.enqueueWrite<number | null>(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const existing = db.get<{ found: number }>(
        `SELECT 1 AS found FROM moment_comments WHERE moment_id = ? AND role = 'user'`,
        [momentId],
      );
      if (existing) return null;
      const res = db.run(
        `INSERT INTO moment_comments (moment_id, role, text, ja, zh, created_at)
         VALUES (?, 'user', ?, NULL, NULL, ?)`,
        [momentId, text, commentedAt],
      );
      return res.lastInsertRowid;
    }),
  );

  if (insertedId === null) {
    throw new MomentAlreadyCommentedError();
  }

  const kept: ProducerComment = {
    text,
    commented_at: commentedAt,
  };

  const replyTask = generateMomentCommentReply(store, momentRow, insertedId, text, opts);
  if (opts.awaitReply === false) {
    void replyTask.catch(() => {});
  } else {
    await replyTask;
  }

  return kept;
}

/**
 * Deletes the producer's comment on a moment (along with her reply to it), matching
 * `DELETE /api/moments/:id/comment`. When `commentId` is provided, removes that specific
 * comment (and the character reply if deleting the producer's comment).
 */
export async function deleteMomentComment(
  store: LocalStore,
  momentId: number,
  commentId?: number,
  now: Date = new Date(),
): Promise<void> {
  requireActiveMoment(store, momentId, now);
  await store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      if (commentId === undefined) {
        db.run(
          `DELETE FROM moment_comments WHERE moment_id = ? AND role IN ('user', 'character')`,
          [momentId],
        );
        return;
      }
      const target = db.get<{ role: string }>(
        `SELECT role FROM moment_comments WHERE id = ? AND moment_id = ?`,
        [commentId, momentId],
      );
      if (!target) return;
      db.run(`DELETE FROM moment_comments WHERE id = ? AND moment_id = ?`, [commentId, momentId]);
      if (target.role === "user") {
        db.run(
          `DELETE FROM moment_comments WHERE moment_id = ? AND role = 'character'`,
          [momentId],
        );
      }
    }),
  );
}

// ---------------------------------------------------------------------------
// Place pool, circle & post parsing (ported from `moment_draws.py` & `moment_prompt.py`)
// ---------------------------------------------------------------------------

function tokyoSeasonOf(month: number): BundledPlaceSeason {
  if (month >= 3 && month <= 5) return "spring";
  if (month >= 6 && month <= 8) return "summer";
  if (month >= 9 && month <= 11) return "autumn";
  return "winter";
}

function tokyoSlotOf(hour: number): "morning" | "afternoon" | "evening" | null {
  if (hour < 6) return null;
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  return "evening";
}

function drawWeightedIndex(weights: readonly number[], random: () => number): number {
  const sum = weights.reduce((acc, w) => acc + w, 0);
  if (sum <= 0) return 0;
  let target = random() * sum;
  for (let i = 0; i < weights.length; i += 1) {
    if (target < weights[i]) return i;
    target -= weights[i];
  }
  return weights.length - 1;
}

function venuesOnThisDay(character: BundledCharacter, now: Date): Set<string> {
  const world = getPublicCatalog().world;
  if (!world) return new Set();
  const today = tokyoDate(now);
  const venues = new Set<string>();
  for (const live of getLivesOf(world, character.name)) {
    for (const day of live.days) {
      if (
        day.date.year < today.year &&
        day.date.month === today.month &&
        day.date.day === today.day &&
        day.venue
      ) {
        venues.add(day.venue);
      }
    }
  }
  return venues;
}

/**
 * Draws up to 4 candidate places from the bundled place pool honoring season, Tokyo time slot,
 * weather roof constraint, 30-day recency exclusion, live-anniversary venues, and `place_likes`
 * + holy-site weighting (`moment_draws.py:draw_places`).
 */
export function drawCandidatePlaces(
  character: BundledCharacter,
  now: Date,
  usedPlaceIds: ReadonlySet<string>,
  opts: {
    roofed?: boolean;
    random?: () => number;
    places?: readonly BundledPlace[];
  } = {},
): BundledPlace[] {
  const allPlaces = opts.places ?? listBundledPlaces();
  if (allPlaces.length === 0) return [];

  const random = opts.random ?? Math.random;
  const tokyo = getZonedDateTimeParts(now, TOKYO_TIMEZONE);
  const season = tokyoSeasonOf(tokyo.month);
  const slot = tokyoSlotOf(tokyo.hour);
  const venues = venuesOnThisDay(character, now);
  const likes = new Set(character.place_likes ?? []);

  const filtered = allPlaces.filter((p) => {
    if (usedPlaceIds.has(p.id)) return false;
    if (opts.roofed && !INDOOR_CATEGORIES.has(p.category)) return false;
    if (p.seasons !== null && !p.seasons.includes(season)) return false;
    if (p.slots !== null && (slot === null || !p.slots.includes(slot))) return false;
    return true;
  });

  const drawn: BundledPlace[] = [];
  for (const p of filtered) {
    if (p.category !== "venue") continue;
    const venueNames = p.venues.length > 0 ? p.venues : [p.name];
    if (venueNames.some((v) => venues.has(v))) {
      drawn.push(p);
      if (drawn.length >= MOMENT_PLACE_CANDIDATES) return drawn;
    }
  }

  const remaining = filtered.filter((p) => p.category !== "venue");
  const weights = remaining.map(
    (p) => (likes.has(p.category) ? 3 : 1) * (p.idols.includes(character.id) ? 4 : 1),
  );

  while (remaining.length > 0 && drawn.length < MOMENT_PLACE_CANDIDATES) {
    const idx = drawWeightedIndex(weights, random);
    drawn.push(remaining.splice(idx, 1)[0]);
    weights.splice(idx, 1);
  }

  return drawn;
}

function extractRelationsMap(
  character: BundledCharacter,
  others: readonly BundledCharacter[],
): Map<string, string> {
  const found = new Map<string, string>();
  for (const fact of character.facts) {
    const heading = fact.heading.trim();
    if (!heading.startsWith(RELATIONS_HEADING)) continue;
    if (NOT_ONE_WORDS.some((w) => heading.includes(w))) continue;
    for (const other of others) {
      if (heading.includes(other.name) && !found.has(other.id)) {
        found.set(other.id, fact.body.trim());
      }
    }
  }
  return found;
}

function drawMomentCircle(
  character: BundledCharacter,
  herBirthday: boolean,
  now: Date,
  random: () => number,
): Array<{ character: BundledCharacter; relation: string | null }> {
  const world = getPublicCatalog().world;
  const others = listBundledCharacters().filter(
    (c) => c.id !== character.id && (!world || !isOfficeStaff(world, c.name)),
  );
  if (others.length === 0) return [];

  const today = tokyoDate(now);
  const relations = extractRelationsMap(character, others);
  const mateNames = new Set(world ? getUnitMates(world, character.name) : []);
  const mates = others.filter((c) => mateNames.has(c.name));
  const related = others.filter((c) => !mateNames.has(c.name) && relations.has(c.id));
  const strangers = others.filter((c) => !mateNames.has(c.name) && !relations.has(c.id));

  const [minSize, maxSize] = herBirthday ? [8, 10] : [4, 6];
  const size = minSize + Math.floor(random() * (maxSize - minSize + 1));

  const known = [...mates, ...related];
  const chosen: BundledCharacter[] = [];
  const chosenIds = new Set<string>();

  for (const k of known) {
    const bday = parseMonthDay(k.birthday);
    if (bday && isBirthdayOn(bday, today)) {
      chosen.push(k);
      chosenIds.add(k.id);
    }
  }

  const strangerPool = [...strangers];
  if (strangerPool.length > 0 && chosen.length < size && random() < 0.25) {
    const idx = Math.floor(random() * strangerPool.length);
    const picked = strangerPool.splice(idx, 1)[0];
    chosen.push(picked);
    chosenIds.add(picked.id);
  }

  const knownLeft = known.filter((k) => !chosenIds.has(k.id));
  const weights = knownLeft.map((k) => (mateNames.has(k.name) ? 3 : 1));
  while (knownLeft.length > 0 && chosen.length < size) {
    const idx = drawWeightedIndex(weights, random);
    const picked = knownLeft.splice(idx, 1)[0];
    weights.splice(idx, 1);
    chosen.push(picked);
    chosenIds.add(picked.id);
  }

  while (strangerPool.length > 0 && chosen.length < size) {
    const idx = Math.floor(random() * strangerPool.length);
    const picked = strangerPool.splice(idx, 1)[0];
    chosen.push(picked);
    chosenIds.add(picked.id);
  }

  return chosen.map((c) => ({
    character: c,
    relation: relations.get(c.id) ?? null,
  }));
}

function drawFactSeeds(character: BundledCharacter, random: () => number): string[] {
  const pool = character.facts.filter(
    (f) => f.heading.trim() && f.body.trim() && !f.heading.trim().startsWith(RELATIONS_HEADING),
  );
  const picked: string[] = [];
  const count = Math.min(MOMENT_SEEDS_COUNT, pool.length);
  for (let i = 0; i < count; i += 1) {
    const idx = Math.floor(random() * pool.length);
    const entry = pool.splice(idx, 1)[0];
    picked.push(`${entry.heading.trim()}：${entry.body.trim().replace(/\s*\n\s*/g, " ")}`);
  }
  return picked;
}

export interface ParsedMomentPost {
  ja: string;
  zh: string;
  place: BundledPlace | null;
  likes: string[];
  comments: MomentComment[];
  imageCaption: string | null;
  imageNote: string | null;
  pictureTag: PictureTag | null;
}

const POST_TAG_RE = /<post>\s*<ja>([\s\S]*?)<\/ja>\s*<zh>([\s\S]*?)<\/zh>\s*<\/post>/i;
const FALLBACK_PAIR_RE = /<ja>([\s\S]*?)<\/ja>\s*<zh>([\s\S]*?)<\/zh>/i;
const PLACE_TAG_RE = /<place>([\s\S]*?)<\/place>/i;
const LIKES_TAG_RE = /<likes>([\s\S]*?)<\/likes>/i;
const COMMENT_TAG_RE = /<comment\s+from\s*=\s*["']?([^"'>]*?)["']?\s*>([\s\S]*?)<\/comment>/gi;
const JA_TAG_RE = /<ja>([\s\S]*?)<\/ja>/i;
const ZH_TAG_RE = /<zh>([\s\S]*?)<\/zh>/i;
const IMAGE_TAG_RE = /<image>([\s\S]*?)<\/image>/i;
const NOTE_FIELD_RE = /(?:^|\n)\s*note\s*[:：]\s*(.+)/i;

/** Parses LLM output for a moment post (`moment_prompt.py:parse_post`). */
export function parseMomentPost(
  written: string,
  opts: {
    places: readonly BundledPlace[];
    circle: readonly BundledCharacter[];
    herBirthday?: boolean;
  },
): ParsedMomentPost | null {
  const postMatch = POST_TAG_RE.exec(written) ?? FALLBACK_PAIR_RE.exec(written);
  if (!postMatch) return null;

  const ja = withoutWrittenCues(postMatch[1]);
  const zh = withoutWrittenCues(postMatch[2]);
  if (!ja || !zh) return null;

  const placeMatch = PLACE_TAG_RE.exec(written);
  const chosenPlaceId = placeMatch ? placeMatch[1].trim() : null;
  const place =
    chosenPlaceId && chosenPlaceId !== "none"
      ? (opts.places.find((p) => p.id === chosenPlaceId) ?? null)
      : null;

  const known = new Map<string, string>();
  for (const member of opts.circle) {
    known.set(member.id, member.id);
    if (member.name) known.set(member.name, member.id);
    if (member.short_name) known.set(member.short_name, member.id);
  }

  const maxLikes = opts.herBirthday ? MOMENT_BIRTHDAY_MAX_LIKES : MOMENT_MAX_LIKES;
  const maxComments = opts.herBirthday ? MOMENT_BIRTHDAY_MAX_COMMENTS : MOMENT_MAX_COMMENTS;

  const likes: string[] = [];
  const likesMatch = LIKES_TAG_RE.exec(written);
  if (likesMatch) {
    for (const token of likesMatch[1].split(/[\s,，、`]+/)) {
      const id = known.get(token.trim());
      if (id && !likes.includes(id)) {
        likes.push(id);
      }
    }
  }

  const comments: MomentComment[] = [];
  COMMENT_TAG_RE.lastIndex = 0;
  let cMatch: RegExpExecArray | null;
  while ((cMatch = COMMENT_TAG_RE.exec(written)) !== null) {
    const authorId = known.get(cMatch[1].trim());
    if (!authorId) continue;
    const body = cMatch[2];
    const cJaMatch = JA_TAG_RE.exec(body);
    const cZhMatch = ZH_TAG_RE.exec(body);
    const cJa = cJaMatch ? withoutWrittenCues(cJaMatch[1]) : "";
    const cZh = cZhMatch ? withoutWrittenCues(cZhMatch[1]) : "";
    if (!cJa || !cZh) continue;
    comments.push({ character_id: authorId, ja: cJa, zh: cZh });
  }

  const imageMatch = IMAGE_TAG_RE.exec(written);
  const imageCaption = imageMatch ? imageMatch[1].trim() || null : null;
  const noteMatch = imageCaption ? NOTE_FIELD_RE.exec(imageCaption) : null;
  const imageNote = noteMatch ? noteMatch[1].trim() : null;
  const pictureTag = imageCaption ? parsePictureTagFromText(imageCaption, opts.circle) : null;

  return {
    ja,
    zh,
    place,
    likes: likes.slice(0, maxLikes),
    comments: comments.slice(0, maxComments),
    imageCaption,
    imageNote,
    pictureTag,
  };
}

// ---------------------------------------------------------------------------
// Foreground cooldown moment posting (`maybeTriggerLocalMoment`)
// ---------------------------------------------------------------------------

function isMomentQuietHour(now: Date, timezone: string): boolean {
  const parts = getZonedDateTimeParts(now, timezone);
  return parts.hour >= MOMENT_QUIET_START_HOUR || parts.hour < MOMENT_QUIET_END_HOUR;
}

function deterministicCooldownHours(dayStr: string, postedToday: number): number {
  let hash = 2166136261;
  const seed = `${dayStr}#${postedToday}`;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const span = DEFAULT_MAX_MOMENT_COOLDOWN_HOURS - DEFAULT_MOMENT_COOLDOWN_HOURS;
  return DEFAULT_MOMENT_COOLDOWN_HOURS + ((hash >>> 0) % (span + 1));
}

function readEligibleMomentPosters(
  db: SqlDatabase,
  todayCharacters: ReadonlySet<string>,
  now: Date,
): Array<{ character: BundledCharacter; tier: Tier; birthday: boolean }> {
  const talkedRows = db.all<{ character_id: string }>(
    `SELECT DISTINCT c.character_id
     FROM conversations c
     JOIN messages m ON m.conversation_id = c.id
     WHERE m.role = 'user'`,
  );
  const today = tokyoDate(now);
  const eligible: Array<{ character: BundledCharacter; tier: Tier; birthday: boolean }> = [];

  for (const row of talkedRows) {
    if (todayCharacters.has(row.character_id)) continue;
    const character = getBundledCharacter(row.character_id);
    if (!character) continue;

    const affinity = readAffinityInTx(db, character.id, now);
    if (affinity.cooling || BELOW_TRUST.has(affinity.tier)) continue;

    const herBday = parseMonthDay(character.birthday);
    const birthday = Boolean(herBday && isBirthdayOn(herBday, today));
    eligible.push({ character, tier: affinity.tier, birthday });
  }

  return eligible;
}

function buildMomentPostPrompt(
  store: LocalStore,
  character: BundledCharacter,
  opts: {
    timezone: string;
    now: Date;
    tokyoWeather: TokyoWeather | null;
    places: readonly BundledPlace[];
    circle: ReadonlyArray<{ character: BundledCharacter; relation: string | null }>;
    seeds: readonly string[];
    herBirthday: boolean;
    withImage: boolean;
  },
): LlmMessage[] {
  const catalog = getPublicCatalog();
  const allCharacters = listBundledCharacters();
  const profile = store.getProfile();
  const tz = opts.timezone;
  const localParts = getZonedDateTimeParts(opts.now, tz);
  const localToday = { year: localParts.year, month: localParts.month, day: localParts.day };

  const sharedParts: string[] = [];
  const sheet = cleanSheet(character.sheet);
  if (sheet) sharedParts.push(sheet);
  const bdayLine = herBirthdayLine(character);
  if (bdayLine) sharedParts.push(bdayLine);
  const worldPrompt = buildWorldPrompt(catalog.world, character.name, localToday);
  if (worldPrompt) sharedParts.push(worldPrompt);
  sharedParts.push(POST_RULES);

  const db = store.getDatabase();
  const affinity = readAffinityInTx(db, character.id, opts.now);
  const affinityLines = buildAffinityPromptLines(affinity.tier, null);

  const herNow = buildHerNowSection({
    character,
    world: catalog.world,
    allCharacters,
    producer: profile,
    now: opts.now,
    producerTimeZone: tz,
    tokyoWeather: opts.tokyoWeather,
  });

  const told: string[] = [herNow];
  if (affinityLines.length > 0) told.push(affinityLines.join("\n"));
  if (opts.herBirthday) {
    told.push("今天是你的生日，这条围绕你的生日写。");
  }

  const scheduleBlock = formatCharacterScheduleForPrompt(store, character.id, tz, opts.now);
  if (scheduleBlock) {
    told.push(scheduleBlock);
  }

  if (opts.seeds.length > 0) {
    told.push(
      `# 日常的素材\n下面是你资料里的几条，可以拿来当由头，也可以不用：\n${opts.seeds.map((s) => `- ${s}`).join("\n")}`,
    );
  }

  const memRows = db.all<{ text: string }>(
    `SELECT text FROM memories
     WHERE source_character_id = ? AND superseded_by IS NULL
     ORDER BY created_at DESC, id DESC
     LIMIT 10`,
    [character.id],
  );
  if (memRows.length > 0) {
    told.push(
      `# 你记得的事\n${memRows
        .reverse()
        .map((m) => `- ${m.text}`)
        .join("\n")}`,
    );
  }

  const recentRows = db.all<{ ja: string; segments_json: string }>(
    `SELECT ja, segments_json FROM moments
     WHERE character_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    [character.id, MOMENT_RECENT_POSTS],
  );
  if (recentRows.length > 0) {
    const lines = recentRows.map((r) => {
      const note = parseMomentMetadata(r.segments_json).image_note;
      return note ? `- ${r.ja}（配图：${note}）` : `- ${r.ja}`;
    });
    told.push(`# 你最近发的朋友圈\n最新的在前：\n${lines.join("\n")}`);
  }

  if (opts.circle.length > 0) {
    const maxLikes = opts.herBirthday ? MOMENT_BIRTHDAY_MAX_LIKES : MOMENT_MAX_LIKES;
    const maxComments = opts.herBirthday ? MOMENT_BIRTHDAY_MAX_COMMENTS : MOMENT_MAX_COMMENTS;
    const lines = [
      `# 圈子成员\n下面这几位会看到这条动态。挑 1 到 ${maxLikes} 位来赞，0 到 ${maxComments} 位来评论：`,
    ];
    for (const member of opts.circle) {
      lines.push(`## ${member.character.id}：${member.character.name}`);
      if (member.relation) {
        lines.push(`你资料里关于她的：${member.relation}`);
      }
    }
    told.push(lines.join("\n"));
  } else {
    told.push("# 圈子成员\n这次没有人会来，<likes> 留空，不写 <comment>。");
  }

  if (opts.places.length > 0) {
    const lines = [
      "# 地点候选\n你这会儿可能在下面某一处，也可能哪儿都没去：",
      ...opts.places.map((p) => {
        const holy = p.is_holy_site && p.idols.includes(character.id) ? "（你的卡面在这里拍过）" : "";
        return `- ${p.id}：${p.name}（${p.area}）${p.note}${holy}`;
      }),
    ];
    told.push(lines.join("\n"));
  } else {
    told.push("# 地点候选\n这次没有候选，写 none。");
  }

  if (opts.withImage) {
    told.push(
      "# 配图\n这条动态带一张配图，写在 <image> 里，包含简短英文场景描述和一句 `note: 中文说明`；正文不依赖配图，没发出来也读得通。",
    );
  }

  return [
    { role: "system", content: sharedParts.join("\n\n"), cache: true },
    { role: "system", content: buildProducerPrompt(profile), cache: false },
    { role: "system", content: told.join("\n\n"), cache: false },
    { role: "user", content: WANTS_TO_POST },
  ];
}

/**
 * Foreground cooldown moment generator for standalone local mode:
 * checks switch, quiet hours (`23:00–07:00`), daily cap (default 3), cooldown interval
 * (default 6–12h since latest moment), and eligible talked-to characters (`>= trust`, not cooling),
 * then draws candidate places & circle, calls `streamLlmChat`, optionally invokes `generateImage`,
 * and persists the new moment (`seen = 0`).
 */
export async function maybeTriggerLocalMoment(
  opts: MaybeTriggerLocalMomentOptions,
): Promise<Moment | null> {
  const { store, settings, fetchImpl, signal, generateImage, onGenerated } = opts;
  const now = opts.now ?? new Date();
  const maxPerDay = opts.maxPerDay ?? DEFAULT_MOMENTS_PER_DAY;
  const mapSite = opts.mapSite ?? "amap";
  const random = opts.random ?? Math.random;

  if (store.isClosed || signal?.aborted) return null;
  if (!isMomentsEnabled(store)) return null;
  schedulePruneExpiredMoments(store, now);
  if (
    !settings?.chat?.apiKey?.trim() ||
    !settings.chat.baseUrl.trim() ||
    !settings.chat.model.trim()
  ) {
    return null;
  }
  if (inFlightMomentStores.has(store)) return null;

  const profile = store.getProfile();
  const tz = effectiveTimeZone(profile, opts.timezone);
  if (isMomentQuietHour(now, tz)) return null;

  const db = store.getDatabase();
  const todayStr = localDayString(now, tz);

  // Check daily cap and cooldown gap against recent moments.
  const recentAll = db.all<{ character_id: string; place_id: string | null; created_at: string }>(
    `SELECT character_id, place_id, created_at
     FROM moments
     WHERE created_at > ?
     ORDER BY created_at DESC, id DESC`,
    [cutoffIso(now)],
  );

  const todayCharacters = new Set<string>();
  let postedToday = 0;
  let latestCreatedMs: number | null = null;
  const usedPlaceIds = new Set<string>();

  for (const row of recentAll) {
    const ms = Date.parse(row.created_at);
    if (Number.isNaN(ms)) continue;
    if (latestCreatedMs === null || ms > latestCreatedMs) {
      latestCreatedMs = ms;
    }
    if (row.place_id) {
      usedPlaceIds.add(row.place_id);
    }
    if (localDayString(new Date(ms), tz) === todayStr) {
      postedToday += 1;
      todayCharacters.add(row.character_id);
    }
  }

  if (postedToday >= maxPerDay) return null;

  if (latestCreatedMs !== null) {
    const requiredHours =
      opts.cooldownHours ?? deterministicCooldownHours(todayStr, postedToday);
    if (now.getTime() - latestCreatedMs < requiredHours * MS_PER_HOUR) {
      return null;
    }
  }

  const eligible = readEligibleMomentPosters(db, todayCharacters, now);
  if (eligible.length === 0) return null;

  // Prefer birthday characters first, otherwise weighted by affinity tier.
  const birthdayCandidates = eligible.filter((e) => e.birthday);
  const pool = birthdayCandidates.length > 0 ? birthdayCandidates : eligible;
  const weights = pool.map((e) => TIER_POST_WEIGHTS[e.tier] ?? 0.25);
  const chosen = pool[drawWeightedIndex(weights, random)];

  inFlightMomentStores.add(store);
  try {
    const weather = opts.tokyoWeather ?? null;
    const roofed = Boolean(weather && WET_WEATHER_KINDS.has(weather.kind));
    const places = drawCandidatePlaces(chosen.character, now, usedPlaceIds, {
      roofed,
      random,
    });
    const circle = drawMomentCircle(chosen.character, chosen.birthday, now, random);
    const seeds = drawFactSeeds(chosen.character, random);

    const prompt = buildMomentPostPrompt(store, chosen.character, {
      timezone: tz,
      now,
      tokyoWeather: weather,
      places,
      circle,
      seeds,
      herBirthday: chosen.birthday,
      withImage: Boolean(generateImage),
    });

    let rawText = "";
    try {
      for await (const event of streamLlmChat(settings.chat, {
        messages: prompt,
        fetchImpl,
        signal,
      })) {
        if (event.type === "text") {
          rawText += event.text;
        }
      }
    } catch (err) {
      if (!isAbortError(err, signal)) {
        recordStatus("chat_llm", false, opts);
      }
      return null;
    }

    const parsed = parseMomentPost(rawText, {
      places,
      circle: circle.map((m) => m.character),
      herBirthday: chosen.birthday,
    });
    if (!parsed) {
      recordStatus("chat_llm", false, opts);
      return null;
    }

    recordStatus("chat_llm", true, opts);
    if (store.isClosed || signal?.aborted) return null;

    // Optional image generation: failure or null gracefully falls back to text-only moment.
    let imageBytes: Uint8Array | null = null;
    let imageMime: string | null = null;
    if (generateImage) {
      const caption = parsed.imageCaption ?? `${parsed.ja}\n${parsed.zh}`;
      try {
        const generated = await generateImage(chosen.character, caption, {
          rawImageTag: parsed.imageCaption,
          pictureTag: parsed.pictureTag,
          note: parsed.imageNote,
          place: parsed.place,
          at: now,
          weather,
        });
        if (generated && generated.bytes.byteLength > 0) {
          imageBytes = generated.bytes;
          imageMime = generated.mime || "image/webp";
        }
      } catch {
        // Text-only moment still succeeds without an image.
      }
    }

    if (store.isClosed || signal?.aborted) return null;

    const meta: MomentMetadata = {
      weather: weather ? { kind: weather.kind, temperature: Math.round(weather.temperature) } : null,
      place_snapshot: parsed.place
        ? { name: parsed.place.name, lat: parsed.place.lat, lon: parsed.place.lon }
        : null,
      circle_likes: parsed.likes,
      circle_comments: parsed.comments,
      image_note: imageBytes ? parsed.imageNote : null,
    };

    const createdAtIso = now.toISOString();
    const momentId = await store.enqueueWrite<number>(() => {
      const res = store.getDatabase().run(
        `INSERT INTO moments (
           character_id, ja, zh, segments_json, image_blob, image_mime,
           place_id, liked, seen, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
        [
          chosen.character.id,
          parsed.ja,
          parsed.zh,
          JSON.stringify(meta),
          imageBytes,
          imageMime,
          parsed.place?.id ?? null,
          createdAtIso,
        ],
      );
      return res.lastInsertRowid;
    });

    const moment: Moment = {
      id: momentId,
      character_id: chosen.character.id,
      ja: parsed.ja,
      zh: parsed.zh,
      image: imageBytes ? `/api/moments/${momentId}/image` : null,
      place: parsed.place
        ? {
            name: parsed.place.name,
            map: buildMapLink(
              { name: parsed.place.name, lat: parsed.place.lat, lon: parsed.place.lon },
              mapSite,
            ),
          }
        : null,
      weather: meta.weather ?? null,
      posted_at: createdAtIso,
      likes: parsed.likes,
      comments: parsed.comments,
      producer_liked: false,
      producer_comment: null,
      reply: null,
    };

    if (onGenerated) {
      await onGenerated(moment);
    }
    return moment;
  } finally {
    inFlightMomentStores.delete(store);
  }
}

// ---------------------------------------------------------------------------
// Recent moments prompt formatter (ported from `recent_moments.py`)
// ---------------------------------------------------------------------------

function oneLine(text: string): string {
  return text.trim().replace(/\s*\n\s*/g, " ");
}

function diffCalendarDaysInZone(from: Date, to: Date, timeZone: string): number {
  const a = getZonedDateTimeParts(from, timeZone);
  const b = getZonedDateTimeParts(to, timeZone);
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / MS_PER_DAY,
  );
}

/**
 * Formats a character's recent moments (within the last 3 days) into the conversation prompt
 * section (`recent_moments.py:moments_section`). Returns `null` when moments are off or none exist.
 */
export function formatRecentMomentsForPrompt(
  store: LocalStore,
  characterId: string,
  limit = MOMENT_RECENT_PROMPT_LIMIT,
  opts: FormatRecentMomentsOptions = {},
): string | null {
  if (!isMomentsEnabled(store) || limit <= 0) return null;

  const now = opts.now ?? new Date();
  const profile = store.getProfile();
  const tz = effectiveTimeZone(profile, opts.timezone);
  const sinceIso = new Date(now.getTime() - MOMENT_RECENT_PROMPT_DAYS * MS_PER_DAY).toISOString();

  const db = store.getDatabase();
  const rows = db.all<DbMomentSummaryRow>(
    `SELECT id, character_id, ja, zh, segments_json,
            CASE WHEN image_blob IS NOT NULL AND length(image_blob) > 0 THEN 1 ELSE 0 END AS has_image,
            place_id, liked, seen, created_at
     FROM moments
     WHERE character_id = ? AND created_at > ?
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    [characterId, sinceIso, limit],
  );
  if (rows.length === 0) return null;

  const chronological = rows.reverse();
  const lines: string[] = [RECENT_MOMENTS_HEADING];

  for (const row of chronological) {
    const dt = new Date(row.created_at);
    if (Number.isNaN(dt.getTime())) continue;
    const at = getZonedDateTimeParts(dt, tz);
    const daysAgo = diffCalendarDaysInZone(dt, now, tz);
    const dayLabel =
      daysAgo === 0
        ? "今天"
        : daysAgo === 1
          ? "昨天"
          : daysAgo === 2
            ? "前天"
            : `${at.month}月${at.day}日`;

    const meta = parseMomentMetadata(row.segments_json);
    const note = row.has_image && meta.image_note ? `（配图：${oneLine(meta.image_note)}）` : "";

    const comments = db.all<DbMomentCommentRow>(
      `SELECT id, moment_id, role, text, ja, zh, created_at
       FROM moment_comments
       WHERE moment_id = ?
       ORDER BY created_at ASC, id ASC`,
      [row.id],
    );
    const userComment = comments.find((c) => c.role === "user" && c.text !== null)?.text ?? null;
    const herReply = comments.find((c) => c.role === "character" && c.ja !== null)?.ja ?? null;

    let reactionSummary: string;
    if (userComment === null) {
      reactionSummary = row.liked ? "制作人赞了，没评论" : "他还没赞也没评论";
    } else {
      const commented = `评论「${oneLine(userComment)}」`;
      const replied = herReply !== null ? `，你回了「${oneLine(herReply)}」` : "";
      reactionSummary = row.liked
        ? `制作人赞了；他${commented}${replied}`
        : `制作人没赞，${commented}${replied}`;
    }

    lines.push(
      `${dayLabel} ${pad2(at.hour)}:${pad2(at.minute)}　${oneLine(row.ja)}${note}　${reactionSummary}`,
    );
  }

  if (lines.length === 1) return null;

  const affinity = readAffinityInTx(db, characterId, now);
  const rules =
    affinity.tier === "close" || affinity.tier === "intimate"
      ? RECENT_MOMENTS_BRING_UP + RECENT_MOMENTS_LOOKING_FORWARD
      : RECENT_MOMENTS_BRING_UP;
  lines.push(rules);
  return lines.join("\n");
}
