// Local memory management, FTS5 CJK 2-gram tokenization, background extraction, and
// vector re-embedding ported from `backend/src/eidolon/memory.py` and `text_search.py`.

import type { Memory } from "@/lib/api";
import { stripDeliveryCues } from "@mobile/engine/conversation/deliveryCues";
import { MEMORY_CLEARINGS_PREF_KEY, type LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { completeLlmChat } from "@mobile/engine/llm/client";
import type { LlmEndpointConfig, LlmMessage } from "@mobile/engine/llm/types";
import { getBundledCharacter } from "@mobile/engine/prompt/catalog";
import { DEFAULT_TIMEZONE, effectiveTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";
import type { ServiceStatusTracker, StatusService } from "@mobile/engine/serviceStatus";
import {
  cosineSimilarity,
  decodeFloat32Vector,
  embedTexts,
  embeddingModelKey,
  encodeFloat32Vector,
  GEMINI_EMBEDDING_BATCH,
  hasUsableEmbeddingConfig,
  SILICONFLOW_EMBEDDING_BATCH,
  type EmbeddingRequestOptions,
} from "./embedding";
import type { LocalEmbeddingConfig } from "./types";

export const SHOWN_MEMORIES = 20;
export const EXCHANGE_HISTORY = 4;
export const MAX_NEW_MEMORIES = 5;
export const MAX_MEMORY_LENGTH = 200;
export const ANOTHER_IDOL = "事务所的另一位偶像";

export { MEMORY_CLEARINGS_PREF_KEY };

const FTS_SEGMENT_RE =
  /[\u3005-\u3007\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[A-Za-z0-9]+/g;

/** High-frequency Chinese & Japanese stopwords dropped at query time (matching `text_search.py:STOPWORDS`). */
export const FTS_STOPWORDS: ReadonlySet<string> = new Set([
  // Chinese 1-char particles, pronouns, copula, auxiliaries, interjections
  "的", "了", "吗", "呢", "啊", "吧", "嘛", "呀", "哦", "嗯", "哇", "哈",
  "呗", "啦", "呐", "呵", "诶", "唉", "之", "乎", "者", "也", "矣", "哉",
  "与", "和", "跟", "及", "或", "而", "但", "却", "虽", "因", "为", "以",
  "于", "在", "从", "向", "往", "对", "把", "被", "让", "给", "着", "过",
  "地", "得", "是", "有", "没", "不", "很", "太", "更", "最", "都", "就",
  "还", "又", "再", "才", "只", "这", "那", "哪", "我", "你", "他", "她",
  "它", "们", "您",
  // Chinese 2-char functional / colloquial words
  "什么", "怎么", "怎样", "如何", "多少", "几个", "哪里", "哪儿", "哪个",
  "哪些", "这个", "那个", "这些", "那些", "这样", "那样", "这么", "那么",
  "这里", "那里", "这儿", "那儿", "时候", "一下", "一些", "一点", "有点",
  "可以", "能够", "应该", "必须", "需要", "不是", "没有", "就是", "还是",
  "或者", "以及", "关于", "对于", "因为", "所以", "虽然", "但是", "可是",
  "不过", "然后", "而且", "并且", "如果", "只要", "只有", "只是", "已经",
  "刚才", "一直", "觉得", "好像", "其实", "确实", "真的", "当然", "肯定",
  "可能", "大概", "或许", "我们", "你们", "他们", "她们", "自己", "大家",
  "别人",
  // Japanese 1-char particles & auxiliaries
  "の", "は", "が", "を", "に", "へ", "で", "と", "も", "や", "か", "な",
  "ね", "よ", "わ", "さ", "ぞ", "ぜ", "し", "て", "だ",
  // Japanese 2-char functional words
  "です", "ます", "した", "して", "ない", "ある", "いる", "なる", "する",
  "こと", "もの", "それ", "これ", "あれ", "どれ", "なに", "なん", "どう",
  "なぜ", "いつ", "どこ", "だれ", "から", "まで", "より", "ほど", "だけ",
  "しか", "ので", "のに", "けど", "でも", "って", "った", "んだ", "かな",
  "よね", "だよ", "だね",
]);

function isAsciiSegment(segment: string): boolean {
  const code = segment.charCodeAt(0);
  return code <= 0x7f;
}

/**
 * Tokenizes `text` for FTS5 indexing: CJK runs split into overlapping 2-grams (runs of
 * length <= 2 kept as-is) and ASCII words lowercased whole, preserving stopwords (`text_search.py:index_tokens`).
 */
export function indexTokensForFts(text: string): string[] {
  const normalized = text.normalize("NFKC");
  const tokens: string[] = [];
  FTS_SEGMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FTS_SEGMENT_RE.exec(normalized)) !== null) {
    const segment = match[0];
    if (isAsciiSegment(segment)) {
      tokens.push(segment.toLowerCase());
    } else if (segment.length <= 2) {
      tokens.push(segment);
    } else {
      for (let i = 0; i < segment.length - 1; i += 1) {
        tokens.push(segment.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

/** Space-joined index tokens ready for storage in SQLite FTS5 (`text_search.py:index_text`). */
export function tokenizeForFts(text: string): string {
  return indexTokensForFts(text).join(" ");
}

/** Query-time tokens with stopwords removed and deduplicated in first-seen order (`text_search.py:query_tokens`). */
export function queryTokensForFts(text: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of indexTokensForFts(text)) {
    if (FTS_STOPWORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

/** Builds a safe double-quoted FTS5 `OR` query string, or `null` if no searchable tokens exist. */
export function buildFtsMatchQuery(text: string): string | null {
  const tokens = queryTokensForFts(text);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
}

interface MemoryRow extends Record<string, unknown> {
  id: number;
  source_character_id: string;
  conversation_id: string | null;
  text: string;
  created_at: string;
  superseded_by: number | null;
}

function toApiMemory(row: MemoryRow): Memory {
  const char = getBundledCharacter(row.source_character_id);
  return {
    id: Number(row.id),
    text: row.text,
    source_character_id: row.source_character_id,
    source_character_name: char?.name ?? null,
    created_at: row.created_at,
    superseded: row.superseded_by !== null,
  };
}

/** Checks whether the optional FTS5 virtual table `memories_fts` exists in this SQLite database. */
export function hasMemoriesFtsTable(db: SqlDatabase): boolean {
  const row = db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'`,
  );
  return row !== null;
}

function insertMemoryFtsSafe(db: SqlDatabase, rowid: number, text: string): void {
  if (!hasMemoriesFtsTable(db)) return;
  const tokens = tokenizeForFts(text);
  if (!tokens) return;
  try {
    db.transaction(() => {
      db.run(`INSERT INTO memories_fts (rowid, tokens) VALUES (?, ?)`, [rowid, tokens]);
    });
  } catch {
    // Gracefully ignore when FTS5 is unavailable or misconfigured.
  }
}

function deleteMemoryFtsSafe(db: SqlDatabase, rowid: number, oldText: string): void {
  if (!hasMemoriesFtsTable(db)) return;
  const tokens = tokenizeForFts(oldText);
  try {
    db.transaction(() => {
      // `memories_fts` is created with `content=''`, so contentless delete command is required.
      db.run(`INSERT INTO memories_fts (memories_fts, rowid, tokens) VALUES ('delete', ?, ?)`, [
        rowid,
        tokens,
      ]);
    });
  } catch {
    // Gracefully ignore if FTS5 delete fails in an unsupported build.
  }
}

function clearMemoriesFtsSafe(db: SqlDatabase): void {
  if (!hasMemoriesFtsTable(db)) return;
  try {
    db.transaction(() => {
      db.run(`INSERT INTO memories_fts (memories_fts) VALUES ('delete-all')`);
    });
  } catch {
    // Gracefully ignore if FTS5 is unavailable.
  }
}

function readClearingsInTx(db: SqlDatabase, floor = 0): number {
  const row = db.get<{ value: string }>(
    `SELECT value FROM local_preferences WHERE key = ?`,
    [MEMORY_CLEARINGS_PREF_KEY],
  );
  if (!row) return Math.max(0, floor);
  const parsed = Number.parseInt(row.value, 10);
  const dbVal = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  return Math.max(dbVal, floor);
}

/** Returns the monotonic clearing counter stored in SQLite (`local_preferences.memory_clearings`). */
export function getMemoryClearingsVersion(store: LocalStore): number {
  return readClearingsInTx(store.getDatabase(), store.getMemoryClearingsFloor());
}

/** Lists all user memories (active and superseded), newest first, matching `frontend/src/lib/api.ts:Memory`. */
export function listMemories(store: LocalStore): Memory[] {
  const rows = store.getDatabase().all<MemoryRow>(
    `SELECT id, source_character_id, conversation_id, text, created_at, superseded_by
     FROM memories
     ORDER BY id DESC`,
  );
  return rows.map(toApiMemory);
}

/** Lists all currently active (non-superseded) memories, oldest first. */
export function listActiveMemories(store: LocalStore): Memory[] {
  const rows = store.getDatabase().all<MemoryRow>(
    `SELECT id, source_character_id, conversation_id, text, created_at, superseded_by
     FROM memories
     WHERE superseded_by IS NULL
     ORDER BY id ASC`,
  );
  return rows.map(toApiMemory);
}

/**
 * Deletes a single memory by ID, relinking any older memories it superseded back to its own
 * `superseded_by` (restoring them to active when `superseded_by` was null), and removes its
 * vector and FTS5 index entries. Returns `false` if the memory did not exist.
 */
export async function deleteMemory(store: LocalStore, id: number): Promise<boolean> {
  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const target = db.get<{ id: number; text: string; superseded_by: number | null }>(
        `SELECT id, text, superseded_by FROM memories WHERE id = ?`,
        [id],
      );
      if (!target) return false;

      // Relink any memory superseded by `id` to whatever superseded `id` (or NULL to revive).
      db.run(`UPDATE memories SET superseded_by = ? WHERE superseded_by = ?`, [
        target.superseded_by,
        id,
      ]);
      db.run(`DELETE FROM memories WHERE id = ?`, [id]);
      db.run(`DELETE FROM memory_vectors WHERE memory_id = ?`, [id]);
      deleteMemoryFtsSafe(db, id, target.text);
      return true;
    }),
  );
}

/**
 * Clears all memories, vectors, and FTS5 entries, and increments `memory_clearings` so any
 * in-flight background extraction from before the clearing drops its output instead of reviving data.
 */
export async function clearAllMemories(store: LocalStore): Promise<void> {
  await store.enqueueWrite(() => {
    const nextClearings = store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      db.run(`DELETE FROM memory_vectors`);
      db.run(`DELETE FROM memories`);
      clearMemoriesFtsSafe(db);
      return store.bumpMemoryClearingsInTx();
    });
    store.syncMemoryClearingsFloor(nextClearings);
  });
}

export interface ReembedMemoriesOptions extends EmbeddingRequestOptions {
  /** Optional progress callback invoked after each committed batch with cumulative count. */
  onProgress?: (done: number, total: number) => void;
}

/**
 * Re-embeds all active memories whose stored vector is missing or was generated by a different
 * `embeddingModelKey(embeddingConfig)`, storing little-endian float32 blobs in `memory_vectors`.
 */
export async function reembedAllMemories(
  store: LocalStore,
  embeddingConfig: LocalEmbeddingConfig,
  opts?: ReembedMemoriesOptions,
): Promise<number> {
  const modelKey = embeddingModelKey(embeddingConfig);
  const batchSize =
    embeddingConfig.provider === "gemini"
      ? GEMINI_EMBEDDING_BATCH
      : SILICONFLOW_EMBEDDING_BATCH;

  const missing = store.getDatabase().all<{ id: number; text: string }>(
    `SELECT m.id, m.text
     FROM memories m
     LEFT JOIN memory_vectors v ON v.memory_id = m.id AND v.model = ?
     WHERE m.superseded_by IS NULL AND v.memory_id IS NULL
     ORDER BY m.id ASC`,
    [modelKey],
  );

  let done = 0;
  const total = missing.length;

  for (let start = 0; start < missing.length; start += batchSize) {
    const batch = missing.slice(start, start + batchSize);
    const vectors = await embedTexts(
      embeddingConfig,
      batch.map((row) => row.text),
      "document",
      opts,
    );
    const blobs = vectors.map((vec) => encodeFloat32Vector(vec));
    await store.enqueueWrite(() =>
      store.getDatabase().transaction(() => {
        const db = store.getDatabase();
        for (let i = 0; i < batch.length; i += 1) {
          const memoryId = Number(batch[i].id);
          db.run(
            `INSERT OR REPLACE INTO memory_vectors (memory_id, model, embedding)
             SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?)`,
            [memoryId, modelKey, blobs[i], memoryId],
          );
        }
      }),
    );
    done += batch.length;
    opts?.onProgress?.(done, total);
  }

  // Drop stale vectors from older models or deleted memories.
  await store.enqueueWrite(() => {
    const db = store.getDatabase();
    db.run(
      `DELETE FROM memory_vectors
       WHERE model != ? OR memory_id NOT IN (SELECT id FROM memories)`,
      [modelKey],
    );
  });

  return done;
}

const EXTRACTION_INSTRUCTIONS = `\
你负责替《偶像大师 闪耀色彩》283 事务所的偶像们（还有事务员）记住关于制作人的事。制作人就是正在和她们对话的用户。
读下面的对话，从制作人最新的一句话里找出值得长期记住的、关于制作人本人的信息。

只记过后仍有意义的事。
要记的：制作人自己透露的个人情况、喜好、经历、计划、身边的人和宠物、希望偶像记住的事；\
会持续几天、朋友过后会问起的近况，例如生病、考试、面试、搬家、出差。
不要记的：当天就会过去的状态（例如累、困、饿、无聊、心情不好）和一时的情绪，\
同一句话里还说了值得记的事时只记那件事、不记这种状态；寒暄；偶像说的话；原作剧情和偶像的设定；制作人向偶像提的问题。

每条记忆是一句能单独看懂的中文陈述，以「制作人」开头，例如「制作人养了一只叫小白的猫」。
提到「明天」「下周六」这样的相对时间时，换算成具体日期写下来。

「已经记住的事」按编号列出了和这轮对话最相关的记忆，写之前先对照：
- 和已经记住的一样的，不要再写。
- 更新或修正了已经记住的事（例如搬了家、换了工作），写一条单独看也完整的新记忆，写清从什么变成了什么，\
例如「制作人从大阪搬到了东京」，并在 supersedes 里写上被它取代的记忆的编号，可以写多个。
- 补充了已经记住的事的细节（例如说出了猫的名字），写一条把细节合进去的完整记忆，取代原来那条。
- 一件事只变了一部分的，新记忆要把仍然成立的部分也写进去，例如原来记着养了一只猫和一只狗、\
现在狗去世了，就写「制作人的狗去世了，现在还养着那只猫」，取代原来那条。
- 两件事可以同时成立的（例如喜欢喝咖啡，最近也开始喝茶），新的照常写，不取代旧的。

只输出 JSON，格式为 {"memories": [{"text": "……", "supersedes": [编号]}]}，不取代任何记忆时 \
supersedes 写 []；没有值得记住的就输出 {"memories": []}。`;

export interface ParsedExtractedMemory {
  text: string;
  supersedes: number[];
}

/**
 * Parses the background model's JSON extraction reply strictly matching `memory.py:parse_memories`:
 * extracts `{...}`, deduplicates by trimmed text (max 200 chars), caps at 5 memories, and keeps
 * integer-only deduplicated `supersedes` numbers. Returns `null` when malformed.
 */
export function parseExtractedMemories(answer: string): ParsedExtractedMemory[] | null {
  const start = answer.indexOf("{");
  const end = answer.lastIndexOf("}");
  if (start < 0 || end < start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rawList = (parsed as { memories?: unknown }).memories;
  if (!Array.isArray(rawList)) return null;

  const byText = new Map<string, ParsedExtractedMemory>();
  for (const item of rawList) {
    let rawText: unknown;
    let rawSupersedes: unknown = null;
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as { text?: unknown; supersedes?: unknown };
      rawText = rec.text;
      rawSupersedes = rec.supersedes;
    } else {
      rawText = item;
    }
    if (typeof rawText !== "string") continue;
    const text = rawText.trim().slice(0, MAX_MEMORY_LENGTH);
    if (!text) continue;
    if (byText.has(text)) continue;

    const supersedes: number[] = [];
    if (Array.isArray(rawSupersedes)) {
      const seenNums = new Set<number>();
      for (const n of rawSupersedes) {
        if (typeof n === "number" && Number.isInteger(n) && !seenNums.has(n)) {
          seenNums.add(n);
          supersedes.push(n);
        }
      }
    }
    byText.set(text, { text, supersedes });
  }

  return Array.from(byText.values()).slice(0, MAX_NEW_MEMORIES);
}

export interface MemoryHistoryMessage {
  role: "user" | "character" | "assistant";
  text?: string | null;
  zh?: string | null;
  ja?: string | null;
  content?: string | null;
}

function historyMessageText(msg: MemoryHistoryMessage): string {
  if (msg.role === "user") {
    return msg.text ?? msg.content ?? "";
  }
  const raw = msg.zh || msg.ja || msg.content || "";
  return stripDeliveryCues(raw);
}

function formatChineseDate(now: Date, timeZone: string): string {
  const parts = getZonedDateTimeParts(now, timeZone);
  return `${parts.year}年${parts.month}月${parts.day}日`;
}

/** Builds the system + user prompt messages for background memory extraction (`memory.py:_extraction_prompt`). */
export function buildMemoryExtractionPrompt(params: {
  characterName: string;
  history: readonly MemoryHistoryMessage[];
  userText: string;
  replyText: string;
  shown: readonly Memory[];
  now: Date;
  timeZone: string;
}): LlmMessage[] {
  const lines: string[] = [
    `今天是 ${formatChineseDate(params.now, params.timeZone)}（制作人所在时区）。`,
    "",
    "# 已经记住的事",
  ];
  if (params.shown.length > 0) {
    for (let i = 0; i < params.shown.length; i += 1) {
      lines.push(`${i + 1}. ${params.shown[i].text}`);
    }
  } else {
    lines.push("（还没有）");
  }

  lines.push("", `# 制作人和${params.characterName}的对话`);
  for (const msg of params.history.slice(-EXCHANGE_HISTORY)) {
    if (msg.role === "user") {
      lines.push(`制作人：${historyMessageText(msg)}`);
    } else {
      lines.push(`${params.characterName}：${historyMessageText(msg)}`);
    }
  }
  lines.push(`制作人（最新的一句话）：${params.userText}`);
  lines.push(`${params.characterName}：${stripDeliveryCues(params.replyText)}`);

  return [
    { role: "system", content: EXTRACTION_INSTRUCTIONS },
    { role: "user", content: lines.join("\n") },
  ];
}

function hasUsableLlm(config: LlmEndpointConfig | null | undefined): config is LlmEndpointConfig {
  return Boolean(
    config &&
      config.apiKey.trim().length > 0 &&
      config.baseUrl.trim().length > 0 &&
      config.model.trim().length > 0,
  );
}

async function selectShownMemories(params: {
  store: LocalStore;
  history: readonly MemoryHistoryMessage[];
  userText: string;
  embeddingConfig?: LocalEmbeddingConfig | null;
  queryVector?: readonly number[] | null;
  embeddingOpts?: EmbeddingRequestOptions;
}): Promise<Memory[]> {
  const active = listActiveMemories(params.store);
  if (active.length === 0) return [];

  if (!hasUsableEmbeddingConfig(params.embeddingConfig)) {
    return active.slice(-SHOWN_MEMORIES);
  }

  try {
    await reembedAllMemories(params.store, params.embeddingConfig, params.embeddingOpts);
    let qVec = params.queryVector ?? null;
    if (!qVec) {
      const prevChar = [...params.history]
        .reverse()
        .find((m) => m.role === "character" || m.role === "assistant");
      const prevReply = prevChar ? historyMessageText(prevChar) : "";
      const queryText = prevReply ? `${prevReply}\n${params.userText}` : params.userText;
      const embedded = await embedTexts(
        params.embeddingConfig,
        [queryText],
        "query",
        params.embeddingOpts,
      );
      qVec = embedded[0] ?? null;
    }
    if (!qVec) {
      return active.slice(-SHOWN_MEMORIES);
    }

    const modelKey = embeddingModelKey(params.embeddingConfig);
    const vecRows = params.store.getDatabase().all<{ memory_id: number; embedding: Uint8Array }>(
      `SELECT memory_id, embedding FROM memory_vectors WHERE model = ?`,
      [modelKey],
    );
    const vecById = new Map<number, Float32Array>();
    for (const row of vecRows) {
      try {
        vecById.set(Number(row.memory_id), decodeFloat32Vector(row.embedding));
      } catch {
        // Skip unreadable vector blobs.
      }
    }

    const scored: Array<{ memory: Memory; score: number }> = [];
    for (const memory of active) {
      const vec = vecById.get(memory.id);
      if (!vec) continue;
      scored.push({ memory, score: cosineSimilarity(vec, qVec) });
    }
    if (scored.length === 0) {
      return active.slice(-SHOWN_MEMORIES);
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, SHOWN_MEMORIES).map((s) => s.memory);
  } catch {
    // Match `memory.py:_shown`: fall back to latest active memories when embedding fails.
    return active.slice(-SHOWN_MEMORIES);
  }
}

export interface ExtractMemoriesAfterTurnParams {
  store: LocalStore;
  characterId: string;
  characterName?: string;
  conversationId: string | null;
  history: readonly MemoryHistoryMessage[];
  userText: string;
  replyText: string;
  /** Primary chat model (reused when `memoryLlm` is omitted or incomplete). */
  chatLlm: LlmEndpointConfig;
  /** Optional dedicated background memory model. */
  memoryLlm?: LlmEndpointConfig | null;
  /** Optional embedding config for selecting nearest shown memories and indexing new ones. */
  embeddingConfig?: LocalEmbeddingConfig | null;
  /** Optional pre-computed query vector from the turn to avoid duplicate embedding calls. */
  queryVector?: readonly number[] | null;
  /** Optional `memory_clearings` snapshot captured before the turn started. */
  clearingsVersion?: number;
  timeZone?: string | null;
  now?: Date;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  recordServiceStatus?: (service: StatusService, ok: boolean) => void;
  statusTracker?: Pick<ServiceStatusTracker, "record">;
}

export interface ExtractMemoriesResult {
  added: Memory[];
  revived: Memory[];
  skippedByClear: boolean;
  parseFailed: boolean;
}

/**
 * Extracts long-term producer memories after a completed turn strictly following `memory.py`:
 * - Uses `memoryLlm` if configured, otherwise reuses `chatLlm`.
 * - Shows up to 20 most relevant active memories numbered 1..20 with today's producer date.
 * - Parses JSON `{"memories":[{"text","supersedes"}]}` (max 5 items, max 200 chars each).
 * - Checks `memory_clearings` inside the write transaction so cleared memories are never revived by stale tasks.
 * - Deduplicates existing active memories, revives previously superseded exact matches, updates `superseded_by`,
 *   updates `memories_fts`, and embeds new memories into `memory_vectors` when `embeddingConfig` is provided.
 */
export async function extractMemoriesAfterTurn(
  params: ExtractMemoriesAfterTurnParams,
): Promise<ExtractMemoriesResult> {
  const { store } = params;
  const expectedClearings =
    params.clearingsVersion !== undefined
      ? params.clearingsVersion
      : getMemoryClearingsVersion(store);

  const usingDedicatedMemoryLlm = hasUsableLlm(params.memoryLlm);
  const llmConfig = usingDedicatedMemoryLlm ? params.memoryLlm! : params.chatLlm;
  const llmService: StatusService = usingDedicatedMemoryLlm ? "memory_llm" : "chat_llm";

  const now = params.now ?? new Date();
  const profile = store.getProfile();
  const timeZone = effectiveTimeZone(profile, params.timeZone) || DEFAULT_TIMEZONE;
  const characterName =
    params.characterName?.trim() ||
    getBundledCharacter(params.characterId)?.name ||
    ANOTHER_IDOL;

  const embeddingOpts: EmbeddingRequestOptions = {
    fetchImpl: params.fetchImpl,
    signal: params.signal,
    recordServiceStatus: params.recordServiceStatus,
    statusTracker: params.statusTracker,
  };

  const shown = await selectShownMemories({
    store,
    history: params.history,
    userText: params.userText,
    embeddingConfig: params.embeddingConfig,
    queryVector: params.queryVector,
    embeddingOpts,
  });

  const promptMessages = buildMemoryExtractionPrompt({
    characterName,
    history: params.history,
    userText: params.userText,
    replyText: params.replyText,
    shown,
    now,
    timeZone,
  });

  let answerText: string;
  try {
    const completion = await completeLlmChat(llmConfig, {
      messages: promptMessages,
      fetchImpl: params.fetchImpl,
      signal: params.signal,
    });
    answerText = completion.text;
    params.recordServiceStatus?.(llmService, true);
    params.statusTracker?.record(llmService, true);
  } catch (err) {
    params.recordServiceStatus?.(llmService, false);
    params.statusTracker?.record(llmService, false);
    throw err;
  }

  const parsed = parseExtractedMemories(answerText);
  if (parsed === null) {
    return { added: [], revived: [], skippedByClear: false, parseFailed: true };
  }
  if (parsed.length === 0) {
    return { added: [], revived: [], skippedByClear: false, parseFailed: false };
  }

  const createdAt = now.toISOString();
  const writeResult = await store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      if (readClearingsInTx(db, store.getMemoryClearingsFloor()) !== expectedClearings) {
        return { added: [] as Memory[], revived: [] as Memory[], skippedByClear: true };
      }

      const added: Memory[] = [];
      const revived: Memory[] = [];

      for (const item of parsed) {
        const existing = db.get<MemoryRow>(
          `SELECT id, source_character_id, conversation_id, text, created_at, superseded_by
           FROM memories
           WHERE text = ?`,
          [item.text],
        );

        let memoryId: number;
        if (!existing) {
          const validConvId = params.conversationId
            ? db.get<{ id: string }>(`SELECT id FROM conversations WHERE id = ?`, [
                params.conversationId,
              ])?.id ?? null
            : null;
          const res = db.run(
            `INSERT INTO memories (source_character_id, conversation_id, text, created_at, superseded_by)
             VALUES (?, ?, ?, ?, NULL)`,
            [params.characterId, validConvId, item.text, createdAt],
          );
          memoryId = res.lastInsertRowid;
          insertMemoryFtsSafe(db, memoryId, item.text);
          added.push({
            id: memoryId,
            text: item.text,
            source_character_id: params.characterId,
            source_character_name: getBundledCharacter(params.characterId)?.name ?? null,
            created_at: createdAt,
            superseded: false,
          });
        } else {
          memoryId = Number(existing.id);
          if (existing.superseded_by === null) {
            continue; // Already actively remembered.
          }
          db.run(`UPDATE memories SET superseded_by = NULL WHERE id = ?`, [memoryId]);
          revived.push(
            toApiMemory({
              ...existing,
              superseded_by: null,
            }),
          );
        }

        for (const n of item.supersedes) {
          if (n >= 1 && n <= shown.length) {
            const targetId = shown[n - 1].id;
            if (targetId !== memoryId) {
              db.run(
                `UPDATE memories SET superseded_by = ?
                 WHERE id = ? AND superseded_by IS NULL`,
                [memoryId, targetId],
              );
            }
          }
        }
      }

      return { added, revived, skippedByClear: false };
    }),
  );

  if (writeResult.skippedByClear) {
    return { added: [], revived: [], skippedByClear: true, parseFailed: false };
  }

  // Best-effort embedding of newly added / revived memories when embedding is configured.
  const toEmbed = [...writeResult.added, ...writeResult.revived];
  if (toEmbed.length > 0 && hasUsableEmbeddingConfig(params.embeddingConfig)) {
    const modelKey = embeddingModelKey(params.embeddingConfig);
    try {
      const vectors = await embedTexts(
        params.embeddingConfig,
        toEmbed.map((m) => m.text),
        "document",
        embeddingOpts,
      );
      const blobs = vectors.map((v) => encodeFloat32Vector(v));
      await store.enqueueWrite(() =>
        store.getDatabase().transaction(() => {
          const db = store.getDatabase();
          if (readClearingsInTx(db, store.getMemoryClearingsFloor()) !== expectedClearings) return;
          for (let i = 0; i < toEmbed.length; i += 1) {
            const memoryId = toEmbed[i].id;
            db.run(
              `INSERT OR REPLACE INTO memory_vectors (memory_id, model, embedding)
               SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?)`,
              [memoryId, modelKey, blobs[i], memoryId],
            );
          }
        }),
      );
    } catch {
      // Match upstream `memory.py:640`: memories are already persisted; missing vectors will be computed on next retrieval.
    }
  }

  return {
    added: writeResult.added,
    revived: writeResult.revived,
    skippedByClear: false,
    parseFailed: false,
  };
}
