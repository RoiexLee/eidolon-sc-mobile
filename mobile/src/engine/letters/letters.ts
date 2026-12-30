// Local letters engine ported from `backend/src/eidolon/letters.py`, `letter_prompt.py`,
// `letter_music.py`, and `letters_api.py`, aligned with `frontend/src/lib/letter.ts` and `api.ts`.
//
// Supports listing, reading (with bundled signature mapping, optional external music URL,
// and on-demand Fish Audio voice synthesis per block 0..N), read/popped/delete mutations,
// 6-occasion local trigger detection & deduplication, LLM letter generation with JSON + tag
// parsing and length-rewrite retry, and recent-letters prompt formatting.

import type { Tier } from "@/lib/affinity";
import type { Letter, LetterMusic, LetterSummary, Occasion } from "@/lib/letter";
import type { FishAudioModel } from "@/lib/localOwnKeys";
import type { StatusService } from "@/lib/serviceStatus";
import {
  getBundledCharacter,
  getPublicCatalog,
  listBundledCharacters,
  listBundledLetterMusic,
  type BundledCharacter,
  type BundledLetterMusicEntry,
} from "@mobile/engine/catalog";
import { voicedText, withoutWrittenCues } from "@mobile/engine/conversation/deliveryCues";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { buildAffinityPromptLines } from "@mobile/engine/enhancement/affinityJudge";
import { getHerAchievements } from "@mobile/engine/gameplay/achievements";
import { BELOW_TRUST, readAffinityInTx, TIER_THRESHOLDS } from "@mobile/engine/gameplay/affinity";
import { streamLlmChat } from "@mobile/engine/llm/client";
import type { LlmMessage, LocalLlmSettings } from "@mobile/engine/llm/types";
import { buildProducerPrompt, effectiveTimeZone } from "@mobile/engine/prompt/producer";
import {
  getZonedDateTimeParts,
  herBirthdayLine,
  isBirthdayOn,
  parseMonthDay,
} from "@mobile/engine/prompt/today";
import type { ServiceStatusTracker } from "@mobile/engine/serviceStatus";
import { synthesizeFishTts } from "@mobile/engine/voice/fishTts";

export type { Letter, LetterMusic, LetterSummary, Occasion };
export type LetterDetail = Letter;
export type AssetUrlMapper = (bundleUrl: string | null) => string | null;

export const LETTER_OCCASIONS: readonly Occasion[] = [
  "intimate",
  "close",
  "complete",
  "her_birthday",
  "producer_birthday",
  "anniversary",
] as const;

export const ANNIVERSARY_DAYS = 100;
export const LONGEST_LETTER_CHARS = 330;
export const LETTER_MEMORY_LIMIT = 30;
export const LETTER_MESSAGE_LIMIT = 60;
export const DEFAULT_EARLIER_LETTERS = 3;
export const MIN_LETTER_PARAGRAPHS = 2;

export const LETTERS_HEADING = "# 你写给制作人的信";
const LETTERS_TOLD =
  "这些是你亲手写给制作人的信。他提起时，你记得自己哪天、为什么写了什么；" +
  "不用主动提起，也不要整段照念。";

const DRAFT_MARKER = "<!-- 人设草稿：由后台模型根据剧情生成，尚未校对。校对完成后删除这一行。 -->";
const LETTER_WRITE_PROMPT = "（请写这封信。）";
const LETTER_SHORTER_PROMPT =
  "（正文太长了。请把正文缩短到日语合计 280 字以内，其余照同样的规矩，重新输出整个 JSON 对象。）";

const LETTER_MUSIC_PREFIX = "letters/music/";

const OCCASION_PROMPTS: Readonly<Record<Occasion, string>> = {
  close:
    "你对制作人的感情，第一次比平时更近了一步：更信赖他，更想把心里话告诉他。" +
    "你自己察觉到了这份变化，想借这封信告诉他。",
  intimate:
    "你对制作人的感情，第一次到了这样的程度：他对你来说已经是非常特别、可以依靠的人。" +
    "你想把平时说不出口的心意写下来。",
  complete:
    "你和制作人之间的往来已经很多很多了：聊过很多、打过很多电话、收到过他的礼物、" +
    "一起完成过工作。你想回头看看这一路，写信谢谢他。",
  her_birthday:
    "今天是你的生日。制作人一直陪在你身边，你想在自己生日这天写信，谢谢他的陪伴。",
  producer_birthday:
    "今天是制作人的生日。你想在这一天给他写一封信，祝他生日快乐。",
  anniversary:
    "今天是你们认识{since}的日子（从你们第一次说话那天算起）。" +
    "你想回头看看你们是怎么开始的，写信纪念这一天。",
};

const OCCASION_RECALLED: Readonly<Record<Occasion, string>> = {
  close: "第一次和他更近了一步",
  intimate: "他第一次成了特别的人",
  complete: "回头看这一路",
  her_birthday: "你自己的生日",
  producer_birthday: "他的生日",
  anniversary: "认识的纪念日",
};

const VALID_OCCASIONS: ReadonlySet<string> = new Set(LETTER_OCCASIONS);
const TIER_RANKS: Readonly<Record<Tier, number>> = Object.fromEntries(
  TIER_THRESHOLDS.map(([tier], idx) => [tier, idx]),
) as Record<Tier, number>;

const MS_PER_DAY = 86_400_000;
const IDENTITY_ASSET_MAPPER: AssetUrlMapper = (url) => url;

/** Per-store single-flight lock preventing concurrent letter generation overlap. */
const inFlightLetterStores = new WeakSet<LocalStore>();

export interface LetterParagraph {
  ja: string;
  zh: string;
}

export interface ParsedLetter {
  salutation: string;
  paragraphs: LetterParagraph[];
}

export interface LetterRowRecord {
  id: number;
  character_id: string;
  occasions: Occasion[];
  day: string;
  written_at: string;
  salutation: string;
  paragraphs: LetterParagraph[];
  read_at: string | null;
  popped_at: string | null;
}

export interface GetLetterDetailOptions {
  assetUrlMapper?: AssetUrlMapper;
  /** Optional external static assets base URL (e.g. R2 bucket); `null`/empty disables music. */
  assetSourceUrl?: string | null;
  /** Whether Fish Audio TTS is available for voice reading (defaults to `true` when character has a voice). */
  hasTts?: boolean;
  /** Optional per-character Fish Audio voice_id overrides. */
  voiceOverrides?: Record<string, string>;
}

export interface LetterVoiceCreds {
  apiKey: string;
  model?: FishAudioModel;
  voiceOverrides?: Record<string, string>;
}

export interface SynthesizeLetterVoiceOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  statusTracker?: ServiceStatusTracker;
  recordServiceStatus?: (service: StatusService, ok: boolean, now?: Date) => void;
  now?: Date;
}

export interface LetterVoiceBlockResult {
  bytes: Uint8Array;
  contentType: "audio/mpeg";
}

export interface DueLetterCandidate {
  characterId: string;
  occasions: Occasion[];
  day: string;
  tier: Tier;
}

export interface DetectDueLettersOptions {
  timezone?: string;
  now?: Date;
  characterId?: string;
}

export interface MaybeTriggerLocalLetterOptions {
  store: LocalStore;
  settings: LocalLlmSettings | null;
  timezone?: string;
  now?: Date;
  characterId?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  statusTracker?: ServiceStatusTracker;
  recordServiceStatus?: (service: StatusService, ok: boolean, now?: Date) => void;
  onGenerated?: (letter: LetterSummary) => void | Promise<void>;
}

interface DbLetterRow extends Record<string, unknown> {
  id: number;
  character_id: string;
  occasions_json: string;
  day: string;
  written_at: string;
  salutation: string;
  paragraphs_json: string;
  read_at: string | null;
  popped_at: string | null;
}

interface DbMessageBriefRow extends Record<string, unknown> {
  role: "user" | "character";
  text: string | null;
  ja: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localDayString(at: Date, timeZone: string): string {
  const p = getZonedDateTimeParts(at, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

function parseYmd(ymd: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

function formatChineseYmd(ymd: string): string {
  const parsed = parseYmd(ymd);
  if (!parsed) return ymd;
  return `${parsed.year}年${parsed.month}月${parsed.day}日`;
}

function diffYmdDays(fromYmd: string, toYmd: string): number {
  const a = parseYmd(fromYmd);
  const b = parseYmd(toYmd);
  if (!a || !b) return 0;
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / MS_PER_DAY,
  );
}

function parseStoredOccasions(raw: string): Occasion[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const set = new Set<Occasion>();
    for (const item of parsed) {
      if (typeof item === "string" && VALID_OCCASIONS.has(item)) {
        set.add(item as Occasion);
      }
    }
    return LETTER_OCCASIONS.filter((o) => set.has(o));
  } catch {
    return [];
  }
}

function parseStoredParagraphs(raw: string): LetterParagraph[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const list: LetterParagraph[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.ja === "string" && typeof rec.zh === "string") {
          list.push({ ja: rec.ja, zh: rec.zh });
        }
      }
    }
    return list;
  } catch {
    return [];
  }
}

function mapLetterRow(row: DbLetterRow): LetterRowRecord {
  return {
    id: Number(row.id),
    character_id: row.character_id,
    occasions: parseStoredOccasions(row.occasions_json),
    day: row.day,
    written_at: row.written_at,
    salutation: row.salutation,
    paragraphs: parseStoredParagraphs(row.paragraphs_json),
    read_at: row.read_at ?? null,
    popped_at: row.popped_at ?? null,
  };
}

function toLetterSummary(row: LetterRowRecord): LetterSummary {
  return {
    id: row.id,
    character_id: row.character_id,
    occasions: [...row.occasions],
    day: row.day,
    read: row.read_at !== null,
    popped: row.popped_at !== null,
  };
}

function extractFileSuffix(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0 || dot === filename.length - 1) return "";
  return filename.slice(dot).toLowerCase();
}

function resolveLetterMusic(
  occasions: readonly Occasion[],
  assetSourceUrl?: string | null,
): LetterMusic | null {
  const baseUrl = assetSourceUrl?.trim().replace(/\/+$/, "");
  if (!baseUrl) return null;

  const catalogMusic = listBundledLetterMusic();
  if (catalogMusic.length === 0) return null;

  const byOccasion = new Map<Occasion, BundledLetterMusicEntry>();
  for (const entry of catalogMusic) {
    byOccasion.set(entry.occasion, entry);
  }

  let matched: BundledLetterMusicEntry | undefined;
  for (const occasion of LETTER_OCCASIONS) {
    if (occasions.includes(occasion) && byOccasion.has(occasion)) {
      matched = byOccasion.get(occasion);
      break;
    }
  }
  if (!matched) return null;

  const suffix = extractFileSuffix(matched.file);
  if (!suffix) return null;

  return {
    url: `${baseUrl}/${LETTER_MUSIC_PREFIX}${matched.occasion}${suffix}`,
    climax: matched.climax,
    fade: matched.fade,
    loop: matched.loop ? [matched.loop[0], matched.loop[1]] : null,
  };
}

function resolveVoiceId(
  characterId: string,
  voiceOverrides?: Record<string, string>,
): string {
  const override = voiceOverrides?.[characterId]?.trim();
  if (override) return override;
  return getBundledCharacter(characterId)?.voice_id?.trim() ?? "";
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

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function cleanSheet(sheet: string): string {
  const trimmed = sheet.trim();
  if (trimmed.startsWith(DRAFT_MARKER)) {
    return trimmed.slice(DRAFT_MARKER.length).trim();
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// CRUD & frontend wire responses
// ---------------------------------------------------------------------------

/** Lists all saved letters newest first (`GET /api/letters` -> `{ letters: LetterSummary[] }`). */
export function listLetters(
  store: LocalStore,
  _assetUrlMapper?: AssetUrlMapper,
): { letters: LetterSummary[] } {
  const rows = store.getDatabase().all<DbLetterRow>(
    `SELECT id, character_id, occasions_json, day, written_at, salutation,
            paragraphs_json, read_at, popped_at
     FROM letters
     ORDER BY written_at DESC, id DESC`,
  );
  return {
    letters: rows.map((row) => toLetterSummary(mapLetterRow(row))),
  };
}

/** Returns the set of character IDs who currently have at least one unread letter. */
export function getUnreadLetterCharacterIds(store: LocalStore): Set<string> {
  const rows = store.getDatabase().all<{ character_id: string }>(
    `SELECT DISTINCT character_id FROM letters WHERE read_at IS NULL`,
  );
  return new Set(rows.map((r) => r.character_id));
}

/** Reads one letter in the exact frontend `Letter` wire shape (`GET /api/letters/:id`). */
export function getLetterDetail(
  store: LocalStore,
  id: number,
  opts: GetLetterDetailOptions = {},
): LetterDetail | null {
  const row = store.getDatabase().get<DbLetterRow>(
    `SELECT id, character_id, occasions_json, day, written_at, salutation,
            paragraphs_json, read_at, popped_at
     FROM letters
     WHERE id = ?`,
    [id],
  );
  if (!row) return null;

  const record = mapLetterRow(row);
  const character = getBundledCharacter(record.character_id);
  const mapper = opts.assetUrlMapper ?? IDENTITY_ASSET_MAPPER;

  const signatureImage = character?.signature_uri ? mapper(character.signature_uri) : null;
  const signatureText = character?.name ?? record.character_id;
  const music = resolveLetterMusic(record.occasions, opts.assetSourceUrl);

  const voiceId = resolveVoiceId(record.character_id, opts.voiceOverrides);
  const voiceEnabled = opts.hasTts !== false && voiceId.length > 0;
  const blockCount = 1 + record.paragraphs.length;
  const voice = voiceEnabled
    ? Array.from({ length: blockCount }, (_, block) => `/api/letters/${record.id}/voice/${block}`)
    : null;

  return {
    id: record.id,
    character_id: record.character_id,
    occasions: record.occasions,
    day: record.day,
    salutation: withoutWrittenCues(record.salutation),
    paragraphs: record.paragraphs.map((p) => ({
      ja: withoutWrittenCues(p.ja),
      zh: p.zh,
    })),
    signature: {
      image: signatureImage,
      text: signatureText,
    },
    voice,
    music,
  };
}

/** Marks a letter as read if not already read (`PUT /api/letters/:id/read`). */
export async function markLetterRead(
  store: LocalStore,
  id: number,
  now: Date = new Date(),
): Promise<boolean> {
  return store.enqueueWrite(() => {
    const db = store.getDatabase();
    const exists = db.get<{ found: number }>(`SELECT 1 AS found FROM letters WHERE id = ?`, [id]);
    if (!exists) return false;
    db.run(`UPDATE letters SET read_at = ? WHERE id = ? AND read_at IS NULL`, [
      now.toISOString(),
      id,
    ]);
    return true;
  });
}

/** Marks a letter as popped so it does not auto-popup again (`PUT /api/letters/:id/popped`). */
export async function markLetterPopped(
  store: LocalStore,
  id: number,
  now: Date = new Date(),
): Promise<boolean> {
  return store.enqueueWrite(() => {
    const db = store.getDatabase();
    const exists = db.get<{ found: number }>(`SELECT 1 AS found FROM letters WHERE id = ?`, [id]);
    if (!exists) return false;
    db.run(`UPDATE letters SET popped_at = ? WHERE id = ? AND popped_at IS NULL`, [
      now.toISOString(),
      id,
    ]);
    return true;
  });
}

/** Permanently deletes a letter (`DELETE /api/letters/:id`). */
export async function deleteLetter(store: LocalStore, id: number): Promise<boolean> {
  return store.enqueueWrite(() => {
    const res = store.getDatabase().run(`DELETE FROM letters WHERE id = ?`, [id]);
    return res.changes > 0;
  });
}

/**
 * Synthesizes a single voice block of a letter via Fish Audio TTS (`GET /api/letters/:id/voice/:block`).
 * `blockIndex === 0` speaks `salutation`; `blockIndex >= 1` speaks `paragraphs[blockIndex - 1].ja`.
 * Returns `null` when the letter or block index does not exist.
 */
export async function synthesizeLetterVoiceBlock(
  store: LocalStore,
  id: number,
  blockIndex: number,
  ttsCreds: LetterVoiceCreds,
  opts: SynthesizeLetterVoiceOptions = {},
): Promise<LetterVoiceBlockResult | null> {
  if (!Number.isInteger(blockIndex) || blockIndex < 0) {
    return null;
  }

  const row = store.getDatabase().get<DbLetterRow>(
    `SELECT id, character_id, occasions_json, day, written_at, salutation,
            paragraphs_json, read_at, popped_at
     FROM letters
     WHERE id = ?`,
    [id],
  );
  if (!row) return null;

  const record = mapLetterRow(row);
  let rawJapanese: string | undefined;
  if (blockIndex === 0) {
    rawJapanese = record.salutation;
  } else if (blockIndex <= record.paragraphs.length) {
    rawJapanese = record.paragraphs[blockIndex - 1]?.ja;
  } else {
    return null;
  }

  const spoken = voicedText(rawJapanese ?? "").trim();
  if (!spoken) return null;

  const voiceId = resolveVoiceId(record.character_id, ttsCreds.voiceOverrides);
  const readings = getPublicCatalog().readings;

  try {
    const audioBuffer = await synthesizeFishTts({
      apiKey: ttsCreds.apiKey,
      model: ttsCreds.model,
      voiceId,
      text: spoken,
      readings,
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
    });
    recordStatus("tts", true, opts);
    return {
      bytes: new Uint8Array(audioBuffer),
      contentType: "audio/mpeg",
    };
  } catch (err) {
    if (!isAbortError(err, opts.signal)) {
      recordStatus("tts", false, opts);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Letter parsing & length measurement
// ---------------------------------------------------------------------------

/** Counts non-whitespace Japanese characters without delivery cues (`letter_prompt.Written.length`). */
export function letterBodyLength(letter: ParsedLetter): number {
  let total = 0;
  for (const p of letter.paragraphs) {
    const cleaned = withoutWrittenCues(p.ja).replace(/\s+/g, "");
    total += Array.from(cleaned).length;
  }
  return total;
}

const SALUTATION_TAG_RE = /<salutation>([\s\S]*?)<\/salutation>/i;
const PAIR_TAG_RE = /<ja>([\s\S]*?)<\/ja>\s*<zh>([\s\S]*?)<\/zh>/gi;

function parseLetterFromJson(text: string): ParsedLetter | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  let found: unknown;
  try {
    found = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!found || typeof found !== "object" || Array.isArray(found)) return null;
  const rec = found as Record<string, unknown>;
  const salutation = rec.salutation;
  const paragraphs = rec.paragraphs;
  if (typeof salutation !== "string" || !withoutWrittenCues(salutation)) return null;
  if (!Array.isArray(paragraphs)) return null;

  const kept: LetterParagraph[] = [];
  for (const item of paragraphs) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const p = item as Record<string, unknown>;
    if (typeof p.ja !== "string" || typeof p.zh !== "string") return null;
    const cleanJa = withoutWrittenCues(p.ja);
    const cleanZh = withoutWrittenCues(p.zh);
    if (!cleanJa || !cleanZh) return null;
    kept.push({ ja: p.ja.trim(), zh: cleanZh });
  }
  if (kept.length < MIN_LETTER_PARAGRAPHS) return null;
  return {
    salutation: salutation.trim(),
    paragraphs: kept,
  };
}

function parseLetterFromXmlTags(text: string): ParsedLetter | null {
  const salMatch = SALUTATION_TAG_RE.exec(text);
  if (!salMatch) return null;
  const salutation = salMatch[1].trim();
  if (!withoutWrittenCues(salutation)) return null;

  const kept: LetterParagraph[] = [];
  PAIR_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PAIR_TAG_RE.exec(text)) !== null) {
    const rawJa = match[1].trim();
    const cleanZh = withoutWrittenCues(match[2]);
    if (!withoutWrittenCues(rawJa) || !cleanZh) continue;
    kept.push({ ja: rawJa, zh: cleanZh });
  }
  if (kept.length < MIN_LETTER_PARAGRAPHS) return null;
  return { salutation, paragraphs: kept };
}

/**
 * Parses LLM output into a structured letter (requiring a non-empty salutation and at least
 * `MIN_LETTER_PARAGRAPHS` (2) Japanese+Chinese paragraphs). Accepts upstream JSON format and
 * falls back to `<salutation>` + `<ja>/<zh>` tags.
 */
export function parseLetterOutput(text: string): ParsedLetter | null {
  return parseLetterFromJson(text) ?? parseLetterFromXmlTags(text);
}

// ---------------------------------------------------------------------------
// 6-occasion trigger detection & deduplication
// ---------------------------------------------------------------------------

function isAnniversaryDay(firstDayYmd: string, todayYmd: string): boolean {
  const diff = diffYmdDays(firstDayYmd, todayYmd);
  if (diff === ANNIVERSARY_DAYS) return true;
  const first = parseYmd(firstDayYmd);
  const today = parseYmd(todayYmd);
  if (!first || !today) return false;
  return (
    today.year > first.year &&
    isBirthdayOn({ month: first.month, day: first.day }, today)
  );
}

function readCharacterTurnStats(
  db: SqlDatabase,
  timeZone: string,
): Map<string, { firstDay: string; turns: number }> {
  const rows = db.all<{ character_id: string; first_at: string | null; turns: number }>(
    `SELECT c.character_id,
            MIN(m.created_at) AS first_at,
            SUM(CASE WHEN m.role = 'user' THEN 1 ELSE 0 END) AS turns
     FROM conversations c
     JOIN messages m ON m.conversation_id = c.id
     GROUP BY c.character_id`,
  );
  const map = new Map<string, { firstDay: string; turns: number }>();
  for (const row of rows) {
    const turns = Number(row.turns ?? 0);
    if (turns <= 0 || !row.first_at) continue;
    const dt = new Date(row.first_at);
    if (Number.isNaN(dt.getTime())) continue;
    map.set(row.character_id, {
      firstDay: localDayString(dt, timeZone),
      turns,
    });
  }
  return map;
}

function readWrittenLetterHistory(db: SqlDatabase): {
  byCharDay: Set<string>;
  charOccasions: Map<string, Set<Occasion>>;
  charYearOccasions: Set<string>;
  producerBirthdayYears: Set<number>;
} {
  const rows = db.all<{ character_id: string; occasions_json: string; day: string }>(
    `SELECT character_id, occasions_json, day FROM letters`,
  );
  const byCharDay = new Set<string>();
  const charOccasions = new Map<string, Set<Occasion>>();
  const charYearOccasions = new Set<string>();
  const producerBirthdayYears = new Set<number>();

  for (const row of rows) {
    byCharDay.add(`${row.character_id}\0${row.day}`);
    const parsedDay = parseYmd(row.day);
    const occasions = parseStoredOccasions(row.occasions_json);
    let set = charOccasions.get(row.character_id);
    if (!set) {
      set = new Set<Occasion>();
      charOccasions.set(row.character_id, set);
    }
    for (const o of occasions) {
      set.add(o);
      if (parsedDay) {
        charYearOccasions.add(`${row.character_id}\0${parsedDay.year}\0${o}`);
        if (o === "producer_birthday") {
          producerBirthdayYears.add(parsedDay.year);
        }
      }
    }
  }

  return { byCharDay, charOccasions, charYearOccasions, producerBirthdayYears };
}

function hasUnlockedTierStage(db: SqlDatabase, characterId: string, stage: number): boolean {
  const row = db.get<{ found: number }>(
    `SELECT 1 AS found FROM achievement_stages
     WHERE achievement = 'tier' AND character_id = ? AND stage = ?`,
    [characterId, stage],
  );
  return row !== null;
}

/**
 * Evaluates all 6 letter occasions across bundled characters (or a specific `characterId`)
 * for `now` in the producer's timezone, applying per-occasion deduplication and the
 * `UNIQUE(character_id, day)` one-letter-per-character-per-day constraint.
 */
export function detectDueLetterCandidates(
  store: LocalStore,
  opts: DetectDueLettersOptions = {},
): DueLetterCandidate[] {
  const now = opts.now ?? new Date();
  const profile = store.getProfile();
  const tz = effectiveTimeZone(profile, opts.timezone);
  const todayStr = localDayString(now, tz);
  const todayParts = parseYmd(todayStr)!;

  const db = store.getDatabase();
  const allCharacters = listBundledCharacters();
  const turnStats = readCharacterTurnStats(db, tz);
  const history = readWrittenLetterHistory(db);

  // Determine the single highest-ranked eligible idol for `producer_birthday` (matching `letters.py`).
  let producerBirthdayWinner: string | null = null;
  if (
    profile.birthday &&
    isBirthdayOn(profile.birthday, todayParts) &&
    !history.producerBirthdayYears.has(todayParts.year)
  ) {
    let best: { tierRank: number; turns: number; place: number; id: string } | null = null;
    for (let place = 0; place < allCharacters.length; place += 1) {
      const char = allCharacters[place];
      const stats = turnStats.get(char.id);
      if (!stats) continue;
      const affinity = readAffinityInTx(db, char.id, now);
      if (affinity.cooling || BELOW_TRUST.has(affinity.tier)) continue;
      const rank = TIER_RANKS[affinity.tier];
      if (
        best === null ||
        rank > best.tierRank ||
        (rank === best.tierRank && stats.turns > best.turns) ||
        (rank === best.tierRank && stats.turns === best.turns && place < best.place)
      ) {
        best = { tierRank: rank, turns: stats.turns, place, id: char.id };
      }
    }
    producerBirthdayWinner = best?.id ?? null;
  }

  const targets = opts.characterId
    ? allCharacters.filter((c) => c.id === opts.characterId)
    : allCharacters;

  const due: DueLetterCandidate[] = [];

  for (const char of targets) {
    if (history.byCharDay.has(`${char.id}\0${todayStr}`)) {
      continue;
    }

    const affinity = readAffinityInTx(db, char.id, now);
    if (affinity.cooling || BELOW_TRUST.has(affinity.tier)) {
      continue;
    }

    const pastOccasions = history.charOccasions.get(char.id) ?? new Set<Occasion>();
    const triggered = new Set<Occasion>();
    const tierRank = TIER_RANKS[affinity.tier];

    // 1. close (first time reaching close tier)
    if (
      !pastOccasions.has("close") &&
      (tierRank >= TIER_RANKS.close || hasUnlockedTierStage(db, char.id, 1))
    ) {
      triggered.add("close");
    }

    // 2. intimate (first time reaching intimate tier)
    if (
      !pastOccasions.has("intimate") &&
      (tierRank >= TIER_RANKS.intimate || hasUnlockedTierStage(db, char.id, 2))
    ) {
      triggered.add("intimate");
    }

    // 3. complete (all per-character achievements unlocked)
    if (!pastOccasions.has("complete")) {
      const ach = getHerAchievements(store, char.id);
      if (ach.complete.completed_at !== null) {
        triggered.add("complete");
      }
    }

    // 4. her_birthday (today is her birthday & affinity >= close)
    const herBday = parseMonthDay(char.birthday);
    if (
      herBday &&
      tierRank >= TIER_RANKS.close &&
      isBirthdayOn(herBday, todayParts) &&
      !history.charYearOccasions.has(`${char.id}\0${todayParts.year}\0her_birthday`)
    ) {
      triggered.add("her_birthday");
    }

    // 5. producer_birthday (winner only, affinity >= trust)
    if (producerBirthdayWinner === char.id) {
      triggered.add("producer_birthday");
    }

    // 6. anniversary (100 days or full year(s) since first talk, affinity >= trust)
    const stats = turnStats.get(char.id);
    if (stats && isAnniversaryDay(stats.firstDay, todayStr)) {
      triggered.add("anniversary");
    }

    if (triggered.size === 0) continue;

    const orderedOccasions = LETTER_OCCASIONS.filter((o) => triggered.has(o));
    due.push({
      characterId: char.id,
      occasions: orderedOccasions,
      day: todayStr,
      tier: affinity.tier,
    });
  }

  return due;
}

// ---------------------------------------------------------------------------
// Prompt construction & LLM generation
// ---------------------------------------------------------------------------

function formatSinceLabel(firstDay: string | null, day: string): string {
  const days = firstDay ? diffYmdDays(firstDay, day) : 0;
  const years = Math.floor(Math.max(0, days) / 365);
  if (years === 0) return `满 ${ANNIVERSARY_DAYS} 天`;
  return years === 1 ? "满一年" : `满 ${years} 年`;
}

function formatOccasionBlock(
  occasions: readonly Occasion[],
  firstDay: string | null,
  day: string,
): string {
  const since = formatSinceLabel(firstDay, day);
  const lines = occasions.map((o) => OCCASION_PROMPTS[o].replace("{since}", since));
  if (lines.length === 1) return lines[0];
  return `这次有几件事在同一天：\n${lines.map((l) => `- ${l}`).join("\n")}\n把这几件事都写进这封信里。`;
}

function readEarlierLetterRows(
  db: SqlDatabase,
  characterId: string,
  limit: number,
): LetterRowRecord[] {
  if (limit <= 0) return [];
  const rows = db.all<DbLetterRow>(
    `SELECT id, character_id, occasions_json, day, written_at, salutation,
            paragraphs_json, read_at, popped_at
     FROM letters
     WHERE character_id = ?
     ORDER BY written_at DESC, id DESC
     LIMIT ?`,
    [characterId, limit],
  );
  return rows.reverse().map(mapLetterRow);
}

function formatRecalledLetter(letter: LetterRowRecord): string {
  const on = letter.occasions.map((o) => OCCASION_RECALLED[o]).join("、");
  const body = letter.paragraphs.map((p) => withoutWrittenCues(p.ja)).join("\n");
  return `## ${formatChineseYmd(letter.day)}（${on}）\n${withoutWrittenCues(letter.salutation)}\n${body}`;
}

function buildLetterPromptMessages(
  store: LocalStore,
  character: BundledCharacter,
  candidate: DueLetterCandidate,
  timezone: string,
): LlmMessage[] {
  const db = store.getDatabase();
  const profile = store.getProfile();

  const openingParts: string[] = [];
  const sheet = cleanSheet(character.sheet);
  if (sheet) openingParts.push(sheet);
  const bdayLine = herBirthdayLine(character);
  if (bdayLine) openingParts.push(bdayLine);

  const factsText = character.facts
    .filter((f) => f.heading.trim() && f.body.trim())
    .map((f) => `## ${f.heading.trim()}\n${f.body.trim()}`)
    .join("\n\n");
  if (factsText) {
    openingParts.push(`# 你的经历\n${factsText}`);
  }

  let effectiveTier: Tier = candidate.tier;
  if (candidate.occasions.includes("intimate")) {
    effectiveTier = "intimate";
  } else if (candidate.occasions.includes("close")) {
    effectiveTier = "close";
  }

  const turnRow = db.get<{ first_at: string | null; turns: number }>(
    `SELECT MIN(m.created_at) AS first_at,
            SUM(CASE WHEN m.role = 'user' THEN 1 ELSE 0 END) AS turns
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.character_id = ?`,
    [character.id],
  );
  const firstDay =
    turnRow?.first_at && !Number.isNaN(Date.parse(turnRow.first_at))
      ? localDayString(new Date(turnRow.first_at), timezone)
      : null;
  const turns = Number(turnRow?.turns ?? 0);

  const memoryRows = db.all<{ text: string }>(
    `SELECT text FROM memories
     WHERE source_character_id = ? AND superseded_by IS NULL
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    [character.id, LETTER_MEMORY_LIMIT],
  );
  const memories = memoryRows.reverse().map((r) => r.text);

  const msgRows = db.all<DbMessageBriefRow>(
    `SELECT m.role, m.text, m.ja, m.created_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.character_id = ?
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT ?`,
    [character.id, LETTER_MESSAGE_LIMIT],
  );
  const saidLines: string[] = [];
  for (const row of msgRows.reverse()) {
    const words =
      row.role === "character" ? withoutWrittenCues(row.ja ?? "") : (row.text ?? "").trim();
    if (!words) continue;
    const dt = new Date(row.created_at);
    const dayLabel = Number.isNaN(dt.getTime())
      ? row.created_at.slice(0, 10)
      : formatChineseYmd(localDayString(dt, timezone));
    saidLines.push(`[${dayLabel}] ${row.role === "character" ? "你" : "制作人"}：${words}`);
  }

  const earlier = readEarlierLetterRows(db, character.id, DEFAULT_EARLIER_LETTERS);

  const betweenLines: string[] = [];
  if (firstDay) {
    betweenLines.push(
      `- 你们第一次说话是 ${formatChineseYmd(firstDay)}；一共聊过 ${turns} 个回合（只当背景，不要写进信里）。`,
    );
  }
  for (const mem of memories) {
    betweenLines.push(`- 记忆：${mem}`);
  }

  const rules = `# 写信
你要亲手给制作人写一封信。${formatOccasionBlock(candidate.occasions, firstDay, candidate.day)}
今天是 ${formatChineseYmd(candidate.day)}。

- 用日语写，这是你亲笔写的信：用你平时的自称、口癖和对制作人的叫法，像你本人写的，不像客套的贺卡。每段附简体中文翻译。
- 抬头一行，按你平时对制作人的叫法写，例如「プロデューサーさんへ」。
- 正文 3 到 5 段，日语合计 200 到 280 字，最多不能超过 300 字；宁短勿长。不写署名，信末会附你的签名。
- 信里提到的、你和这位制作人之间的具体事情，只能来自上面「你们之间的事」和你们的对话记录；你在原作里和制作人的经历也可以写。没有出处的事不要编，宁可写得朴素一点。
- 不要报数字（聊了多少、通了多少次电话），不提好感度、档位、成就这类词。
- 正文里可以在句子前加英文的语气提示，用方括号括起来，例如 [softly]、[smiling]、[pause]，只用于朗读，少用；中文翻译里不要带语气提示。
只输出一个 JSON 对象，不要别的文字：
{"salutation": "抬头", "paragraphs": [{"ja": "日语正文", "zh": "中文翻译"}], "sources": ["每一处具体事情的出处，中文，一条一句：出自哪条记忆/哪段对话/原作哪段"]}`;

  const contextSections: string[] = [];
  const affinityLines = buildAffinityPromptLines(effectiveTier, null);
  if (affinityLines.length > 0) {
    contextSections.push(affinityLines.join("\n"));
  }
  contextSections.push(
    `# 你们之间的事\n${betweenLines.length > 0 ? betweenLines.join("\n") : "（没有）"}`,
  );
  contextSections.push(
    `# 你们最近的对话记录（按时间）\n${saidLines.length > 0 ? saidLines.join("\n") : "（没有）"}`,
  );
  if (earlier.length > 0) {
    contextSections.push(
      "# 你以前写给这位制作人的信\n" +
        "这次不要重复以前写过的事，开头和结尾也不要和以前一样。\n\n" +
        earlier.map(formatRecalledLetter).join("\n\n"),
    );
  }
  contextSections.push(rules);

  return [
    { role: "system", content: openingParts.join("\n\n"), cache: true },
    { role: "system", content: buildProducerPrompt(profile), cache: false },
    { role: "system", content: contextSections.join("\n\n"), cache: false },
    { role: "user", content: LETTER_WRITE_PROMPT },
  ];
}

async function collectLlmStreamText(
  settings: LocalLlmSettings,
  messages: LlmMessage[],
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  let output = "";
  for await (const event of streamLlmChat(settings.chat, {
    messages,
    fetchImpl,
    signal,
  })) {
    if (event.type === "text") {
      output += event.text;
    }
  }
  return output;
}

/**
 * Checks whether any character has a due letter occasion today (across the 6 occasions),
 * generates one letter via `streamLlmChat` under a per-store single-flight lock, and persists
 * it into the `letters` table (deduplicated by `UNIQUE(character_id, day)`).
 */
export async function maybeTriggerLocalLetter(
  opts: MaybeTriggerLocalLetterOptions,
): Promise<LetterSummary | null> {
  const { store, settings, fetchImpl, signal, onGenerated } = opts;
  const now = opts.now ?? new Date();

  if (store.isClosed || signal?.aborted) return null;
  if (
    !settings?.chat?.apiKey?.trim() ||
    !settings.chat.baseUrl.trim() ||
    !settings.chat.model.trim()
  ) {
    return null;
  }
  if (inFlightLetterStores.has(store)) return null;

  inFlightLetterStores.add(store);
  try {
    const profile = store.getProfile();
    const tz = effectiveTimeZone(profile, opts.timezone);
    const candidates = detectDueLetterCandidates(store, {
      timezone: tz,
      now,
      characterId: opts.characterId,
    });
    if (candidates.length === 0) return null;

    const candidate = candidates[0];
    const character = getBundledCharacter(candidate.characterId);
    if (!character) return null;

    const prompt = buildLetterPromptMessages(store, character, candidate, tz);

    let rawText: string;
    try {
      rawText = await collectLlmStreamText(settings, prompt, fetchImpl, signal);
    } catch (err) {
      if (!isAbortError(err, signal)) {
        recordStatus("chat_llm", false, opts);
      }
      return null;
    }

    let parsed = parseLetterOutput(rawText);
    if (!parsed) {
      recordStatus("chat_llm", false, opts);
      return null;
    }

    // Rewrite once shorter when body exceeds `LONGEST_LETTER_CHARS` (matching `letters.py`).
    if (letterBodyLength(parsed) > LONGEST_LETTER_CHARS && !signal?.aborted) {
      try {
        const retryMessages: LlmMessage[] = [
          ...prompt,
          { role: "assistant", content: rawText },
          { role: "user", content: LETTER_SHORTER_PROMPT },
        ];
        const retryText = await collectLlmStreamText(settings, retryMessages, fetchImpl, signal);
        const shorter = parseLetterOutput(retryText);
        if (shorter) {
          parsed = shorter;
        }
      } catch {
        // Keep the original valid letter if the shorter rewrite fails.
      }
    }

    recordStatus("chat_llm", true, opts);

    if (store.isClosed || signal?.aborted) return null;

    const writtenAtIso = now.toISOString();
    const inserted = await store.enqueueWrite<LetterSummary | null>(() =>
      store.getDatabase().transaction(() => {
        const db = store.getDatabase();
        const res = db.run(
          `INSERT OR IGNORE INTO letters (
             character_id, occasions_json, day, written_at,
             salutation, paragraphs_json, read_at, popped_at
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
          [
            candidate.characterId,
            JSON.stringify(candidate.occasions),
            candidate.day,
            writtenAtIso,
            parsed.salutation,
            JSON.stringify(parsed.paragraphs),
          ],
        );
        if (res.changes === 0) {
          return null;
        }
        return {
          id: res.lastInsertRowid,
          character_id: candidate.characterId,
          occasions: [...candidate.occasions],
          day: candidate.day,
          read: false,
          popped: false,
        };
      }),
    );

    if (inserted && onGenerated) {
      await onGenerated(inserted);
    }
    return inserted;
  } finally {
    inFlightLetterStores.delete(store);
  }
}

// ---------------------------------------------------------------------------
// Prompt section for conversations / reach-outs
// ---------------------------------------------------------------------------

/**
 * Formats a character's latest written letters into the prompt recall section
 * (`letter_prompt.py:letters_section`). Returns `null` when she has written none.
 */
export function formatRecentLettersForPrompt(
  store: LocalStore,
  characterId: string,
  limit = DEFAULT_EARLIER_LETTERS,
): string | null {
  const earlier = readEarlierLetterRows(store.getDatabase(), characterId, limit);
  if (earlier.length === 0) return null;
  return [
    `${LETTERS_HEADING}\n${LETTERS_TOLD}`,
    ...earlier.map(formatRecalledLetter),
  ].join("\n\n");
}
