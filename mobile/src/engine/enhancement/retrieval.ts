// Strict upstream-faithful hybrid memory retrieval pipeline ported from
// `backend/src/eidolon/retrieval.py`, `memory.py`, and `references.py`.
//
// Ironclad anti-hallucination rule:
//   - If Embedding OR Rerank is not configured (including `reuseEmbeddingKey`), returns `[]`
//     immediately with zero network calls and zero uncalibrated prompt injection.
//   - If Rerank fails or throws, catches and strictly returns `[]` (never injects unthresholded
//     vector/FTS candidates into the prompt).

import type { Memory } from "@/lib/api";
import { stripDeliveryCues } from "@mobile/engine/conversation/deliveryCues";
import type { LocalStore } from "@mobile/engine/db/store";
import { DEFAULT_TIMEZONE, isValidTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";
import type { ServiceStatusTracker, StatusService } from "@mobile/engine/serviceStatus";
import type { RetrievalNeed } from "./affinityJudge";
import {
  cosineSimilarity,
  decodeFloat32Vector,
  embedTexts,
  embeddingModelKey,
  hasUsableEmbeddingConfig,
  type EmbeddingRequestOptions,
} from "./embedding";
import {
  ANOTHER_IDOL,
  buildFtsMatchQuery,
  hasMemoriesFtsTable,
  listActiveMemories,
  queryTokensForFts,
  reembedAllMemories,
} from "./memory";
import {
  getRerankThresholds,
  hasUsableRerankConfig,
  rerankDocuments,
  resolveRerankModel,
} from "./rerank";
import type { LocalEmbeddingConfig, LocalRerankConfig } from "./types";

export const MEMORY_CANDIDATES = 12;
export const MEMORY_MAX_FOUND = 3;
export const RRF_K = 15;
export const VECTOR_RRF_WEIGHT = 1.0;
export const FTS_RRF_WEIGHT = 0.9;
export const FTS_MIN_STANDALONE_TOKENS = 7;

const FOUND_MEMORIES_OPENING =
  "下面是制作人以前说过的、和这句话可能有关的事，按相关程度排列，和话题无关的可以忽略。" +
  "像平时记得这些事一样自然地提起，不要逐条复述。";

/**
 * Builds the turn query for vector search and reranking (`memory.py:joined_query`):
 * prefixes the character's previous reply when present so pronouns like 「那时候」 resolve.
 */
export function buildMemoryQuery(prevCharReply: string | null | undefined, userText: string): string {
  const prev = prevCharReply ? stripDeliveryCues(prevCharReply).trim() : "";
  return prev ? `${prev}\n${userText}` : userText;
}

/**
 * Builds the FTS5 query string (`retrieval.py:fts_query_for_reply`):
 * uses `userText` alone when it carries >= 7 non-stopword tokens, else falls back to `memoryQuery`.
 */
export function buildFtsMemoryQuery(
  prevCharReply: string | null | undefined,
  userText: string,
): string {
  return queryTokensForFts(userText).length < FTS_MIN_STANDALONE_TOKENS
    ? buildMemoryQuery(prevCharReply, userText)
    : userText;
}

/**
 * Weighted Reciprocal Rank Fusion (`score = sum(weight / (k + rank))`, 1-based ranks).
 * Mirrors `text_search.py:rrf_fuse` & `references.py:fuse_hybrid`.
 */
export function rrfFuseWeighted<T>(
  rankings: readonly (readonly T[])[],
  getKey: (item: T) => string | number,
  opts?: { k?: number; weights?: readonly number[]; limit?: number },
): Array<{ item: T; score: number }> {
  const k = opts?.k ?? RRF_K;
  const weights = opts?.weights ?? rankings.map(() => 1.0);
  if (weights.length !== rankings.length) {
    throw new Error("weights length must match rankings length");
  }

  const scores = new Map<string | number, number>();
  const items = new Map<string | number, T>();

  for (let rIdx = 0; rIdx < rankings.length; rIdx += 1) {
    const ranking = rankings[rIdx];
    const weight = weights[rIdx];
    const seen = new Set<string | number>();
    for (let i = 0; i < ranking.length; i += 1) {
      const item = ranking[i];
      const key = getKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!items.has(key)) {
        items.set(key, item);
      }
      scores.set(key, (scores.get(key) ?? 0) + weight / (k + i + 1));
    }
  }

  const ordered = Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([key, score]) => ({ item: items.get(key)!, score }));

  return opts?.limit !== undefined ? ordered.slice(0, Math.max(0, opts.limit)) : ordered;
}

function searchMemoriesFts(
  store: LocalStore,
  queryText: string,
  limit: number,
  activeById: ReadonlyMap<number, Memory>,
): Memory[] {
  if (limit <= 0) return [];
  const db = store.getDatabase();
  if (!hasMemoriesFtsTable(db)) return [];
  const match = buildFtsMatchQuery(queryText);
  if (!match) return [];

  try {
    const rows = db.all<{ id: number }>(
      `SELECT m.id
       FROM memories_fts
       JOIN memories m ON m.id = memories_fts.rowid
       WHERE memories_fts MATCH ? AND m.superseded_by IS NULL
       ORDER BY bm25(memories_fts)
       LIMIT ?`,
      [match, limit],
    );
    const hits: Memory[] = [];
    for (const row of rows) {
      const mem = activeById.get(Number(row.id));
      if (mem) hits.push(mem);
    }
    return hits;
  } catch {
    return [];
  }
}

export interface RetrieveMemoriesForTurnParams {
  store: LocalStore;
  userText: string;
  prevCharReply?: string | null;
  /** Optional judge decision; `"nothing"` short-circuits with `[]` and zero network calls. */
  judgeDecision?: RetrievalNeed | null;
  embeddingConfig?: LocalEmbeddingConfig | null;
  rerankConfig?: LocalRerankConfig | null;
  /** Optional pre-computed query vector to avoid duplicate query embedding calls. */
  queryVector?: readonly number[] | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  recordServiceStatus?: (service: StatusService, ok: boolean) => void;
  statusTracker?: Pick<ServiceStatusTracker, "record">;
}

/**
 * Retrieves up to 3 relevant producer memories for a conversation turn:
 * 1. Strictly requires BOTH usable Embedding and usable Rerank (or returns `[]` with zero requests).
 * 2. Short-circuits with `[]` when `judgeDecision === "nothing"` or no active memories exist.
 * 3. Ensures `memory_vectors` matches `embeddingModelKey(embeddingConfig)` (re-embedding missing/old rows).
 * 4. Runs cosine vector top-12 + optional FTS5 top-12 fused with weighted RRF (k=15, vec=1.0, fts=0.9) -> top 12.
 * 5. Reranks candidates and strictly filters by `getRerankThresholds(model).memories`, returning top 3.
 * 6. On any Rerank (or Embedding) failure, catches and strictly returns `[]`.
 */
export async function retrieveMemoriesForTurn(
  params: RetrieveMemoriesForTurnParams,
): Promise<Memory[]> {
  // Ironclad gate: both Embedding AND Rerank MUST be configured.
  if (!hasUsableEmbeddingConfig(params.embeddingConfig)) {
    return [];
  }
  if (!hasUsableRerankConfig(params.rerankConfig, params.embeddingConfig.apiKey)) {
    return [];
  }
  if (params.judgeDecision === "nothing") {
    return [];
  }

  const activeMemories = listActiveMemories(params.store);
  if (activeMemories.length === 0) {
    return [];
  }

  const memoryQuery = buildMemoryQuery(params.prevCharReply, params.userText);
  const ftsQueryText = buildFtsMemoryQuery(params.prevCharReply, params.userText);

  const sharedOpts: EmbeddingRequestOptions = {
    fetchImpl: params.fetchImpl,
    signal: params.signal,
    recordServiceStatus: params.recordServiceStatus,
    statusTracker: params.statusTracker,
  };

  // Ensure vectors match current embedding model key and embed the query.
  let queryVec: readonly number[];
  try {
    await reembedAllMemories(params.store, params.embeddingConfig, sharedOpts);
    if (params.queryVector && params.queryVector.length > 0) {
      queryVec = params.queryVector;
    } else {
      const embedded = await embedTexts(params.embeddingConfig, [memoryQuery], "query", sharedOpts);
      if (!embedded[0] || embedded[0].length === 0) {
        return [];
      }
      queryVec = embedded[0];
    }
  } catch {
    // Match `retrieval.py` & `memory.py`: embedding failure leaves memories out cleanly.
    return [];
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
      // Skip malformed vector rows.
    }
  }

  const activeById = new Map<number, Memory>();
  const vectorScored: Array<{ memory: Memory; score: number }> = [];
  for (const mem of activeMemories) {
    activeById.set(mem.id, mem);
    const vec = vecById.get(mem.id);
    if (!vec) continue;
    vectorScored.push({ memory: mem, score: cosineSimilarity(vec, queryVec) });
  }
  vectorScored.sort((a, b) => b.score - a.score);
  const vectorTop = vectorScored.slice(0, MEMORY_CANDIDATES).map((entry) => entry.memory);

  const ftsTop = searchMemoriesFts(params.store, ftsQueryText, MEMORY_CANDIDATES, activeById);

  let candidates: Memory[];
  if (vectorTop.length > 0 && ftsTop.length > 0) {
    candidates = rrfFuseWeighted([vectorTop, ftsTop], (m) => m.id, {
      k: RRF_K,
      weights: [VECTOR_RRF_WEIGHT, FTS_RRF_WEIGHT],
      limit: MEMORY_CANDIDATES,
    }).map((entry) => entry.item);
  } else if (vectorTop.length > 0) {
    candidates = vectorTop.slice(0, MEMORY_CANDIDATES);
  } else {
    candidates = ftsTop.slice(0, MEMORY_CANDIDATES);
  }

  if (candidates.length === 0) {
    return [];
  }

  // Strictly rerank and filter by calibrated memory threshold; fail closed (`[]`) on any error.
  const rerankModel = resolveRerankModel(params.rerankConfig);
  const threshold = getRerankThresholds(rerankModel).memories;

  let ranked;
  try {
    ranked = await rerankDocuments(
      params.rerankConfig,
      memoryQuery,
      candidates.map((c) => c.text),
      candidates.length,
      {
        embeddingFallbackKey: params.embeddingConfig.apiKey,
        fetchImpl: params.fetchImpl,
        signal: params.signal,
        recordServiceStatus: params.recordServiceStatus,
        statusTracker: params.statusTracker,
      },
    );
  } catch {
    // Ironclad rule: never inject uncalibrated memories if Rerank fails.
    return [];
  }

  const found: Memory[] = [];
  for (const item of ranked) {
    if (item.relevanceScore < threshold) continue;
    const candidate = candidates[item.index];
    if (candidate) {
      found.push(candidate);
      if (found.length >= MEMORY_MAX_FOUND) break;
    }
  }
  return found;
}

function formatMemoryDate(isoTimestamp: string, timeZone: string): string {
  const parsedMs = Date.parse(isoTimestamp);
  if (Number.isNaN(parsedMs)) return "";
  const parts = getZonedDateTimeParts(new Date(parsedMs), timeZone);
  return `${parts.year}年${parts.month}月${parts.day}日`;
}

export interface FormatMemoriesPromptOptions {
  timeZone?: string | null;
  opening?: string;
}

/**
 * Formats retrieved memories into the prompt section (`# 关于制作人的记忆`), strictly matching
 * `memory.py:_memories_prompt`:
 * - Memories told to `currentCharacterId` are stated directly (`制作人对你说的`).
 * - Memories told to another character include the upstream hearsay instruction (`听{name}说……`).
 */
export function formatMemoriesForPrompt(
  memories: readonly Memory[],
  currentCharacterId: string,
  opts?: FormatMemoriesPromptOptions,
): string | null {
  if (memories.length === 0) return null;

  const tz =
    opts?.timeZone && isValidTimeZone(opts.timeZone) ? opts.timeZone.trim() : DEFAULT_TIMEZONE;
  const lines: string[] = [
    "# 关于制作人的记忆",
    opts?.opening ?? FOUND_MEMORIES_OPENING,
  ];

  for (const memory of memories) {
    const when = formatMemoryDate(memory.created_at, tz);
    const datePrefix = when ? `${when}，` : "";
    if (memory.source_character_id === currentCharacterId) {
      lines.push(`- ${memory.text}（${datePrefix}制作人对你说的）`);
    } else {
      const name = memory.source_character_name?.trim() || ANOTHER_IDOL;
      lines.push(
        `- ${memory.text}（${datePrefix}制作人对${name}说的，你是听${name}说的：提起时要用转述的口吻，例如「听${name}说……」，不要说成是制作人亲口告诉你的）`,
      );
    }
  }

  return lines.join("\n");
}
