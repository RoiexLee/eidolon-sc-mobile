// Upstream-faithful local story corpus reader & `recall_story` tool ported from
// `backend/src/eidolon/corpus.py` and `backend/src/eidolon/retrieval.py`.
//
// Reads a user-imported read-only `stories.sqlite` (matching upstream tables `episodes`,
// `episode_cast`, `episode_lines`, `episode_passages`, and optional `episode_passages_fts`)
// and runs hybrid RRF (FTS5 BM25 + optional cosine vector search) with optional reranking.

import type { SqlDatabase } from "@mobile/engine/db/types";
import {
  embedTexts,
  embeddingModelKey,
  hasUsableEmbeddingConfig,
} from "@mobile/engine/enhancement/embedding";
import { buildFtsMatchQuery, queryTokensForFts } from "@mobile/engine/enhancement/memory";
import {
  getRerankThresholds,
  hasUsableRerankConfig,
  rerankDocuments,
  resolveRerankModel,
} from "@mobile/engine/enhancement/rerank";
import {
  FTS_RRF_WEIGHT,
  RRF_K,
  rrfFuseWeighted,
  VECTOR_RRF_WEIGHT,
} from "@mobile/engine/enhancement/retrieval";
import type { LocalEmbeddingConfig, LocalRerankConfig } from "@mobile/engine/enhancement/types";
import type { LlmToolDefinition } from "@mobile/engine/llm/types";
import type { ServiceStatusTracker, StatusService } from "@mobile/engine/serviceStatus";

export const RECALL_EPISODES = 2;
export const RECALL_EPISODE_CHARS = 3000;
export const STORY_CANDIDATES_LIMIT = 12;
export const STORY_HYBRID_MULTIPLIER = 2;
export const STORY_REFERENCES_MAX = 5;
export const STORY_REFERENCES_FALLBACK = 3;

const STORY_REFERENCE_GUIDE =
  "「剧情」是你亲身经历过的原作剧情，可以像回忆往事一样自然地提起，不要照搬台词。";

const CANON_RULE =
  "剧情里没有记录制作人当时选了哪个选项，不要断言制作人当时说了什么或选了什么。";
const NOT_IN_STORY =
  "剧情库里没有记录这段经过，但这不等于这件事没有发生过。" +
  "不要编造经过，也不要说没有这回事；可以坦率地说细节记不太清了";

/** Upstream `retrieval.py:RECALL_STORY_TOOL` (exact name, description & schema). */
export const RECALL_STORY_TOOL: LlmToolDefinition = {
  name: "recall_story",
  description:
    "回顾剧情：在你亲身经历过的原作剧情中查找和某件事有关的剧情，返回它在你的剧情目录中的位置" +
    "（哪张卡或哪个活动）和剧情内容。当制作人问起「那次……是怎么回事」这类过去的事、" +
    "而你想不起具体经过时使用；闲聊时不需要。",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "要回顾的事，写成一句概括，例如「拍写真集的那次」「W.I.N.G. 决赛」",
      },
    },
    required: ["query"],
  },
};

export interface StoryLine {
  speaker: string;
  ja: string;
  zh: string;
}

export interface StoryEpisode {
  id: string;
  category: string;
  source: string;
  title: string;
  lines: StoryLine[];
}

export interface StoryCatalogEntry {
  episodeId: string;
  title: string;
}

export interface StoryCatalogSource {
  category: string;
  source: string;
  episodes: StoryCatalogEntry[];
}

export interface StoryPassageHit {
  episodeId: string;
  seq: number;
  text: string;
  score: number;
}

export interface StoryCorpusInspection {
  valid: boolean;
  episodeCount: number;
  characterCount: number;
  passageCount: number;
  hasFts: boolean;
  hasVectors: boolean;
  vectorModel: string | null;
  reason?: string;
}

interface TableNameRow extends Record<string, unknown> {
  name: string;
}

interface CountRow extends Record<string, unknown> {
  cnt: number;
}

interface EpisodeRow extends Record<string, unknown> {
  id: string;
  category: string;
  source: string;
  title: string;
}

interface LineRow extends Record<string, unknown> {
  speaker: string | null;
  ja: string | null;
  zh: string | null;
}

interface PassageRow extends Record<string, unknown> {
  episode_id: string;
  seq: number;
  text: string;
  score?: number;
  embedding?: Uint8Array | ArrayBuffer | null;
}

interface PassageVectorRow extends Record<string, unknown> {
  episode_id: string;
  seq: number;
  embedding: Uint8Array | ArrayBuffer | ArrayBufferView | null;
}

interface PassageTextRow extends Record<string, unknown> {
  episode_id: string;
  seq: number;
  text: string;
}

const STORY_VECTOR_CACHE_MAX_ENTRIES_PER_DB = 4;
const PASSAGE_TEXT_FETCH_BATCH = 200;

interface CachedCharacterVectors {
  dim: number;
  count: number;
  /** Contiguous L2-normalized vectors (`count * dim`); zero vectors remain all zeros. */
  vectors: Float32Array;
  episodeIds: string[];
  seqs: number[];
}

/**
 * Per-database LRU cache of normalized story passage vectors (max 4 entries per DB).
 * Held in a `WeakMap` so closing/replacing a `SqlDatabase` instance releases it automatically.
 */
const storyVectorCache = new WeakMap<SqlDatabase, Map<string, CachedCharacterVectors>>();

function asEmbeddingBytes(raw: unknown): Uint8Array | null {
  if (raw == null) return null;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

function getOrLoadCharacterVectors(
  db: SqlDatabase,
  characterId: string,
  uniqueModels: readonly string[],
  dim: number,
): CachedCharacterVectors {
  const sortedModels = [...uniqueModels].sort();
  const cacheKey = `${characterId}\u0000${dim}\u0000${sortedModels.join("\u0000")}`;

  let dbCache = storyVectorCache.get(db);
  if (dbCache) {
    const cached = dbCache.get(cacheKey);
    if (cached) {
      dbCache.delete(cacheKey);
      dbCache.set(cacheKey, cached);
      return cached;
    }
  }

  const placeholders = uniqueModels.map(() => "?").join(", ");
  const rows = db.all<PassageVectorRow>(
    `SELECT p.episode_id, p.seq, p.embedding
     FROM episode_passages p
     JOIN episode_cast c ON c.episode_id = p.episode_id
     WHERE c.character_id = ?
       AND p.model IN (${placeholders})
       AND p.embedding IS NOT NULL
       AND length(p.embedding) > 0`,
    [characterId, ...uniqueModels],
  );

  const expectedBytes = dim * 4;
  const validRows: Array<{ episodeId: string; seq: number; bytes: Uint8Array }> = [];
  for (const row of rows) {
    const bytes = asEmbeddingBytes(row.embedding);
    if (!bytes || bytes.byteLength !== expectedBytes) continue;
    validRows.push({
      episodeId: row.episode_id,
      seq: Number(row.seq),
      bytes,
    });
  }

  const vectors = new Float32Array(validRows.length * dim);
  const episodeIds: string[] = [];
  const seqs: number[] = [];
  let kept = 0;

  for (let i = 0; i < validRows.length; i += 1) {
    const { episodeId, seq, bytes } = validRows[i];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const base = kept * dim;
    let normSq = 0;
    for (let d = 0; d < dim; d += 1) {
      const v = view.getFloat32(d * 4, true);
      vectors[base + d] = v;
      normSq += v * v;
    }
    if (!Number.isFinite(normSq)) continue;

    if (normSq > 0) {
      const invNorm = 1 / Math.sqrt(normSq);
      for (let d = 0; d < dim; d += 1) {
        vectors[base + d] *= invNorm;
      }
    } else {
      vectors.fill(0, base, base + dim);
    }
    episodeIds.push(episodeId);
    seqs.push(seq);
    kept += 1;
  }

  const entry: CachedCharacterVectors = {
    dim,
    count: kept,
    vectors: kept === validRows.length ? vectors : vectors.subarray(0, kept * dim),
    episodeIds,
    seqs,
  };

  if (!dbCache) {
    dbCache = new Map();
    storyVectorCache.set(db, dbCache);
  } else if (dbCache.size >= STORY_VECTOR_CACHE_MAX_ENTRIES_PER_DB) {
    const oldestKey = dbCache.keys().next().value;
    if (oldestKey !== undefined) {
      dbCache.delete(oldestKey);
    }
  }
  dbCache.set(cacheKey, entry);
  return entry;
}

function fetchPassageTexts(
  db: SqlDatabase,
  episodeIds: readonly string[],
  seqs: readonly number[],
  indices: readonly number[],
): Map<string, string> {
  const textMap = new Map<string, string>();
  for (let start = 0; start < indices.length; start += PASSAGE_TEXT_FETCH_BATCH) {
    const batch = indices.slice(start, start + PASSAGE_TEXT_FETCH_BATCH);
    const whereClause = batch.map(() => `(episode_id = ? AND seq = ?)`).join(" OR ");
    const params: (string | number)[] = [];
    for (const idx of batch) {
      params.push(episodeIds[idx], seqs[idx]);
    }
    const rows = db.all<PassageTextRow>(
      `SELECT episode_id, seq, text FROM episode_passages WHERE ${whereClause}`,
      params,
    );
    for (const row of rows) {
      textMap.set(`${row.episode_id}\u0000${Number(row.seq)}`, row.text);
    }
  }
  return textMap;
}

const REQUIRED_TABLES = [
  "episodes",
  "episode_cast",
  "episode_lines",
  "episode_passages",
] as const;

/** Validates that `db` follows the upstream `corpus.py` schema and summarizes its contents. */
export function inspectStoryDatabase(db: SqlDatabase): StoryCorpusInspection {
  try {
    const tables = new Set(
      db
        .all<TableNameRow>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .map((r) => r.name),
    );
    for (const req of REQUIRED_TABLES) {
      if (!tables.has(req)) {
        return {
          valid: false,
          episodeCount: 0,
          characterCount: 0,
          passageCount: 0,
          hasFts: false,
          hasVectors: false,
          vectorModel: null,
          reason: `剧情库缺少必要的数据表（${req}）`,
        };
      }
    }

    const episodeCount = Number(
      db.get<CountRow>(`SELECT COUNT(*) AS cnt FROM episodes`)?.cnt ?? 0,
    );
    const characterCount = Number(
      db.get<CountRow>(`SELECT COUNT(DISTINCT character_id) AS cnt FROM episode_cast`)?.cnt ?? 0,
    );
    const passageCount = Number(
      db.get<CountRow>(`SELECT COUNT(*) AS cnt FROM episode_passages`)?.cnt ?? 0,
    );
    const hasFts = tables.has("episode_passages_fts");

    const vecRow = db.get<{ model: string; cnt: number }>(
      `SELECT model, COUNT(*) AS cnt
       FROM episode_passages
       WHERE embedding IS NOT NULL AND length(embedding) > 0 AND model IS NOT NULL AND model != ''
       GROUP BY model
       ORDER BY cnt DESC
       LIMIT 1`,
    );
    const hasVectors = Boolean(vecRow && Number(vecRow.cnt) > 0);
    const vectorModel = hasVectors && vecRow ? String(vecRow.model) : null;

    if (episodeCount === 0) {
      return {
        valid: false,
        episodeCount: 0,
        characterCount: 0,
        passageCount: 0,
        hasFts,
        hasVectors: false,
        vectorModel: null,
        reason: "该数据库中没有任何剧情记录（episodes 表为空）",
      };
    }

    return {
      valid: true,
      episodeCount,
      characterCount,
      passageCount,
      hasFts,
      hasVectors,
      vectorModel,
    };
  } catch (err) {
    return {
      valid: false,
      episodeCount: 0,
      characterCount: 0,
      passageCount: 0,
      hasFts: false,
      hasVectors: false,
      vectorModel: null,
      reason: err instanceof Error ? err.message : "无法读取该剧情库文件",
    };
  }
}

export function hasStoryFtsTable(db: SqlDatabase): boolean {
  try {
    return (
      db.get<TableNameRow>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'episode_passages_fts'`,
      ) !== null
    );
  } catch {
    return false;
  }
}

export function hasStoriesForCharacter(db: SqlDatabase, characterId: string): boolean {
  try {
    const row = db.get<{ ok: number }>(
      `SELECT 1 AS ok FROM episode_cast WHERE character_id = ? LIMIT 1`,
      [characterId],
    );
    return row !== null;
  } catch {
    return false;
  }
}

/**
 * Full-text search in `episode_passages_fts` (matching upstream `corpus.py:_search_by_text`),
 * with a safe token-substring fallback if the SQLite build or exported file lacks FTS5.
 */
export function searchStoryPassagesByText(
  db: SqlDatabase,
  query: string,
  characterId: string,
  limit = STORY_CANDIDATES_LIMIT,
): StoryPassageHit[] {
  if (limit <= 0 || !query.trim()) return [];

  if (hasStoryFtsTable(db)) {
    const match = buildFtsMatchQuery(query);
    if (match) {
      try {
        const rows = db.all<PassageRow>(
          `SELECT p.episode_id, p.seq, p.text, (0.0 - bm25(episode_passages_fts)) AS score
           FROM episode_passages_fts
           JOIN episode_passages p ON p.rowid = episode_passages_fts.rowid
           JOIN episode_cast c ON c.episode_id = p.episode_id
           WHERE episode_passages_fts MATCH ? AND c.character_id = ?
           ORDER BY bm25(episode_passages_fts)
           LIMIT ?`,
          [match, characterId, limit],
        );
        if (rows.length > 0) {
          return rows.map((r) => ({
            episodeId: r.episode_id,
            seq: Number(r.seq),
            text: r.text,
            score: Number(r.score ?? 0),
          }));
        }
      } catch {
        // Fall through to LIKE scan if FTS5 fails on a malformed query or unsupported build.
      }
    }
  }

  // Lightweight fallback when FTS5 table is absent: score passages by distinct query token hits.
  const tokens = queryTokensForFts(query).slice(0, 8);
  if (tokens.length === 0) return [];
  const clauses = tokens.map(() => `p.text LIKE ?`).join(" OR ");
  const params: (string | number)[] = [
    characterId,
    ...tokens.map((t) => `%${t}%`),
    limit * 4,
  ];
  try {
    const rows = db.all<PassageRow>(
      `SELECT p.episode_id, p.seq, p.text
       FROM episode_passages p
       JOIN episode_cast c ON c.episode_id = p.episode_id
       WHERE c.character_id = ? AND (${clauses})
       LIMIT ?`,
      params,
    );
    const scored: StoryPassageHit[] = rows.map((r) => {
      const lower = r.text.toLowerCase();
      let hits = 0;
      for (const tok of tokens) {
        if (lower.includes(tok.toLowerCase())) hits += 1;
      }
      return {
        episodeId: r.episode_id,
        seq: Number(r.seq),
        text: r.text,
        score: hits / tokens.length,
      };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * Vector similarity search against `episode_passages` rows whose stored `model` matches the
 * active embedding model (`embeddingModelKey` or bare model name, matching upstream `corpus.py`).
 * Caches L2-normalized Float32 vectors per `(db, characterId, dim, modelKeys)` and only fetches
 * passage text for the final Top-K hits.
 */
export function searchStoryPassagesByVector(
  db: SqlDatabase,
  queryVector: readonly number[],
  modelKeys: readonly string[],
  characterId: string,
  limit = STORY_CANDIDATES_LIMIT,
): StoryPassageHit[] {
  const dim = queryVector.length;
  if (limit <= 0 || dim === 0 || modelKeys.length === 0) return [];
  const uniqueModels = Array.from(new Set(modelKeys.filter(Boolean)));
  if (uniqueModels.length === 0) return [];

  let qNormSq = 0;
  for (let d = 0; d < dim; d += 1) {
    const q = Number(queryVector[d]);
    qNormSq += q * q;
  }
  if (!Number.isFinite(qNormSq)) return [];

  const qNorm = new Float32Array(dim);
  if (qNormSq > 0) {
    const qInvNorm = 1 / Math.sqrt(qNormSq);
    for (let d = 0; d < dim; d += 1) {
      qNorm[d] = Number(queryVector[d]) * qInvNorm;
    }
  }

  try {
    const cached = getOrLoadCharacterVectors(db, characterId, uniqueModels, dim);
    if (cached.count === 0) return [];

    const { count, vectors, episodeIds, seqs } = cached;
    const topIndices: number[] = [];
    const topScores: number[] = [];

    for (let i = 0; i < count; i += 1) {
      const base = i * dim;
      let dot = 0;
      for (let d = 0; d < dim; d += 1) {
        dot += vectors[base + d] * qNorm[d];
      }
      if (!Number.isFinite(dot)) continue;

      if (topScores.length < limit) {
        let pos = topScores.length;
        while (pos > 0 && dot > topScores[pos - 1]) {
          pos -= 1;
        }
        topScores.splice(pos, 0, dot);
        topIndices.splice(pos, 0, i);
      } else if (dot > topScores[limit - 1]) {
        let pos = limit - 1;
        while (pos > 0 && dot > topScores[pos - 1]) {
          pos -= 1;
        }
        topScores.splice(pos, 0, dot);
        topScores.length = limit;
        topIndices.splice(pos, 0, i);
        topIndices.length = limit;
      }
    }

    if (topIndices.length === 0) return [];
    const textMap = fetchPassageTexts(db, episodeIds, seqs, topIndices);
    const hits: StoryPassageHit[] = [];
    for (let i = 0; i < topIndices.length; i += 1) {
      const idx = topIndices[i];
      const episodeId = episodeIds[idx];
      const seq = seqs[idx];
      const text = textMap.get(`${episodeId}\u0000${seq}`);
      if (text === undefined) continue;
      hits.push({
        episodeId,
        seq,
        text,
        score: topScores[i],
      });
    }
    return hits;
  } catch {
    return [];
  }
}

export function getStoryEpisodesByIds(
  db: SqlDatabase,
  episodeIds: readonly string[],
): StoryEpisode[] {
  const result: StoryEpisode[] = [];
  for (const episodeId of episodeIds) {
    const row = db.get<EpisodeRow>(
      `SELECT id, category, source, title FROM episodes WHERE id = ?`,
      [episodeId],
    );
    if (!row) continue;
    const lineRows = db.all<LineRow>(
      `SELECT speaker, ja, zh FROM episode_lines WHERE episode_id = ? ORDER BY seq`,
      [episodeId],
    );
    result.push({
      id: row.id,
      category: row.category,
      source: row.source,
      title: row.title,
      lines: lineRows.map((l) => ({
        speaker: l.speaker ?? "",
        ja: l.ja ?? "",
        zh: l.zh ?? "",
      })),
    });
  }
  return result;
}

export function getCharacterStoryCatalog(
  db: SqlDatabase,
  characterId: string,
): StoryCatalogSource[] {
  const rows = db.all<EpisodeRow>(
    `SELECT e.id, e.category, e.source, e.title
     FROM episodes e
     JOIN episode_cast c ON c.episode_id = e.id
     WHERE c.character_id = ?
     ORDER BY e.id`,
    [characterId],
  );
  const grouped = new Map<string, StoryCatalogSource>();
  for (const row of rows) {
    const key = `${row.category}\u0000${row.source}`;
    let source = grouped.get(key);
    if (!source) {
      source = { category: row.category, source: row.source, episodes: [] };
      grouped.set(key, source);
    }
    source.episodes.push({ episodeId: row.id, title: row.title });
  }
  return Array.from(grouped.values());
}

/** Exact port of upstream `retrieval.py:_transcript`. */
export function formatEpisodeTranscript(episode: StoryEpisode): string {
  let text = "";
  for (const line of episode.lines) {
    let said = line.speaker ? `${line.speaker}：${line.ja}` : line.ja;
    if (line.zh) {
      said += `（${line.zh}）`;
    }
    if (text.length + said.length > RECALL_EPISODE_CHARS) {
      return `${text || said.slice(0, RECALL_EPISODE_CHARS)}……（后略）`;
    }
    text += `${said}\n`;
  }
  return text.replace(/\n+$/, "");
}

/** Exact port of upstream `retrieval.py:recall_prompt`. */
export function formatRecallPrompt(
  query: string,
  episodes: readonly StoryEpisode[],
  catalog: readonly StoryCatalogSource[],
): string {
  const lines = [`# 回顾剧情：${query}`];
  if (episodes.length > 0) {
    lines.push(
      `下面是你经历过的剧情中和这件事最相关的，按相关程度排列。用自己的话回忆经过，不要照搬台词。${CANON_RULE}`,
    );
  } else {
    lines.push(`${NOT_IN_STORY}。`);
  }
  for (const episode of episodes) {
    const source = catalog.find((s) =>
      s.episodes.some((e) => e.episodeId === episode.id),
    );
    lines.push("", `## ${episode.category} / ${episode.source} /「${episode.title}」`);
    if (source && source.episodes.length > 1) {
      const titles = source.episodes.map((e) => `「${e.title}」`).join("");
      lines.push(`（${episode.source}中你出场的剧情依次是：${titles}）`);
    }
    lines.push(formatEpisodeTranscript(episode));
  }
  return lines.join("\n");
}

export interface RecallStoryParams {
  db: SqlDatabase;
  characterId: string;
  query: string;
  asked?: string;
  embeddingConfig?: LocalEmbeddingConfig | null;
  rerankConfig?: LocalRerankConfig | null;
  queryVector?: readonly number[] | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  recordServiceStatus?: (service: StatusService, ok: boolean) => void;
  statusTracker?: Pick<ServiceStatusTracker, "record">;
}

/**
 * Upstream `Retrieval.recall_story` for standalone local mode:
 * 1. Searches FTS5 passages (and vector passages when Embedding is configured & matching vectors exist)
 *    and fuses via weighted RRF (k=15, vec=1.0, fts=0.9) into top 12 candidates.
 * 2. When Rerank is configured, reranks candidates with `getRerankThresholds(model).references`,
 *    falling back to the nearest candidate if the reranker errors (matching `retrieval.py:_recall`).
 * 3. When Rerank is not configured, selects up to `RECALL_EPISODES` distinct episodes directly from
 *    the top hybrid/FTS5 candidates so imported offline story corpora remain usable out of the box.
 */
export async function recallStoryForCharacter(params: RecallStoryParams): Promise<string> {
  const asked = (params.asked ?? params.query).trim() || params.query;
  const query = params.query.trim();
  if (!query) {
    return `没有想起和「${asked}」有关的剧情：${NOT_IN_STORY}，或者问问制作人。`;
  }

  const fetchLimit = STORY_CANDIDATES_LIMIT * STORY_HYBRID_MULTIPLIER;
  const ftsHits = searchStoryPassagesByText(
    params.db,
    query,
    params.characterId,
    fetchLimit,
  );

  let vecHits: StoryPassageHit[] = [];
  if (hasUsableEmbeddingConfig(params.embeddingConfig)) {
    const rawModel = params.embeddingConfig.model.trim();
    const bareModel = rawModel.includes("/") ? rawModel.split("/").pop() ?? "" : rawModel;
    const modelKeys = Array.from(
      new Set(
        [embeddingModelKey(params.embeddingConfig), rawModel, bareModel].filter(Boolean),
      ),
    );
    // Only invoke embedding network call if the corpus actually holds vectors for this model.
    const hasMatchingVec =
      params.db.get<{ ok: number }>(
        `SELECT 1 AS ok FROM episode_passages
         WHERE model IN (${modelKeys.map(() => "?").join(", ")})
           AND embedding IS NOT NULL AND length(embedding) > 0
         LIMIT 1`,
        modelKeys,
      ) !== null;
    if (hasMatchingVec) {
      let queryVec = params.queryVector ?? null;
      if (!queryVec || queryVec.length === 0) {
        try {
          const embedded = await embedTexts(params.embeddingConfig, [query], "query", {
            fetchImpl: params.fetchImpl,
            signal: params.signal,
            recordServiceStatus: params.recordServiceStatus,
            statusTracker: params.statusTracker,
          });
          queryVec = embedded[0] ?? null;
        } catch {
          queryVec = null;
        }
      }
      if (queryVec && queryVec.length > 0) {
        vecHits = searchStoryPassagesByVector(
          params.db,
          queryVec,
          modelKeys,
          params.characterId,
          fetchLimit,
        );
      }
    }
  }

  const fused = rrfFuseWeighted<StoryPassageHit>(
    [vecHits, ftsHits],
    (hit) => `${hit.episodeId}#${hit.seq}`,
    {
      k: RRF_K,
      weights: [VECTOR_RRF_WEIGHT, FTS_RRF_WEIGHT],
      limit: STORY_CANDIDATES_LIMIT,
    },
  );
  const candidates = fused.map((entry) => ({
    ...entry.item,
    score: entry.score,
  }));

  if (candidates.length === 0) {
    return `没有想起和「${asked}」有关的剧情：${NOT_IN_STORY}，或者问问制作人。`;
  }

  const selectedEpisodeIds: string[] = [];
  const pushEpisodeId = (id: string) => {
    if (!selectedEpisodeIds.includes(id) && selectedEpisodeIds.length < RECALL_EPISODES) {
      selectedEpisodeIds.push(id);
    }
  };

  if (hasUsableRerankConfig(params.rerankConfig, params.embeddingConfig?.apiKey)) {
    try {
      const ranked = await rerankDocuments(
        params.rerankConfig,
        query,
        candidates.map((c) => c.text),
        candidates.length,
        {
          embeddingFallbackKey: params.embeddingConfig?.apiKey,
          fetchImpl: params.fetchImpl,
          signal: params.signal,
          recordServiceStatus: params.recordServiceStatus,
          statusTracker: params.statusTracker,
        },
      );
      const threshold = getRerankThresholds(resolveRerankModel(params.rerankConfig)).references;
      for (const hit of ranked) {
        if (hit.relevanceScore < threshold) continue;
        const cand = candidates[hit.index];
        if (cand) pushEpisodeId(cand.episodeId);
        if (selectedEpisodeIds.length >= RECALL_EPISODES) break;
      }
    } catch {
      // Upstream `retrieval.py:_recall`: on rerank failure, fall back to the nearest candidate.
      pushEpisodeId(candidates[0].episodeId);
    }
  } else {
    for (const cand of candidates) {
      pushEpisodeId(cand.episodeId);
      if (selectedEpisodeIds.length >= RECALL_EPISODES) break;
    }
  }

  const episodes = selectedEpisodeIds.length
    ? getStoryEpisodesByIds(params.db, selectedEpisodeIds)
    : [];
  if (episodes.length === 0) {
    return `没有想起和「${asked}」有关的剧情：${NOT_IN_STORY}，或者问问制作人。`;
  }

  const catalog = getCharacterStoryCatalog(params.db, params.characterId);
  return formatRecallPrompt(asked, episodes, catalog);
}

/** Formats retrieved story passages under upstream `retrieval.py:ReferenceSources.prompt` heading. */
export function formatStoryReferencesPrompt(passages: readonly StoryPassageHit[]): string {
  if (passages.length === 0) return "";
  const lines = [
    "# 回忆与资料",
    "下面是和制作人这句话可能有关的内容，按相关程度排列，和话题无关的可以忽略。",
    `- ${STORY_REFERENCE_GUIDE}${CANON_RULE}`,
  ];
  for (const passage of passages) {
    lines.push("", "## 剧情", passage.text);
  }
  return lines.join("\n");
}

export interface RetrieveStoryReferencesParams {
  db: SqlDatabase;
  characterId: string;
  query: string;
  ftsQuery?: string;
  embeddingConfig?: LocalEmbeddingConfig | null;
  rerankConfig?: LocalRerankConfig | null;
  queryVector?: readonly number[] | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  recordServiceStatus?: (service: StatusService, ok: boolean) => void;
  statusTracker?: Pick<ServiceStatusTracker, "record">;
}

/**
 * Upstream `Retrieval._references` for `need === "references"` turns:
 * searches story corpus via hybrid RRF (FTS5 + matching stored vectors) and reranks candidates
 * against `getRerankThresholds(model).references`, returning up to 5 relevant passages (or
 * top-3 by RRF score if reranking fails, matching `retrieval.py:_references`).
 * Strictly returns `[]` when Rerank is not configured so casual turns never inject unthresholded
 * story text.
 */
export async function retrieveStoryReferencesForTurn(
  params: RetrieveStoryReferencesParams,
): Promise<StoryPassageHit[]> {
  if (!hasUsableRerankConfig(params.rerankConfig, params.embeddingConfig?.apiKey)) {
    return [];
  }
  const query = params.query.trim();
  const ftsQueryText = (params.ftsQuery ?? params.query).trim();
  if (!query) return [];

  const fetchLimit = STORY_CANDIDATES_LIMIT * STORY_HYBRID_MULTIPLIER;
  const ftsHits = ftsQueryText
    ? searchStoryPassagesByText(params.db, ftsQueryText, params.characterId, fetchLimit)
    : [];

  let vecHits: StoryPassageHit[] = [];
  if (hasUsableEmbeddingConfig(params.embeddingConfig)) {
    const rawModel = params.embeddingConfig.model.trim();
    const bareModel = rawModel.includes("/") ? rawModel.split("/").pop() ?? "" : rawModel;
    const modelKeys = Array.from(
      new Set(
        [embeddingModelKey(params.embeddingConfig), rawModel, bareModel].filter(Boolean),
      ),
    );
    const hasMatchingVec =
      params.db.get<{ ok: number }>(
        `SELECT 1 AS ok FROM episode_passages
         WHERE model IN (${modelKeys.map(() => "?").join(", ")})
           AND embedding IS NOT NULL AND length(embedding) > 0
         LIMIT 1`,
        modelKeys,
      ) !== null;

    if (hasMatchingVec) {
      let queryVec = params.queryVector ?? null;
      if (!queryVec || queryVec.length === 0) {
        try {
          const embedded = await embedTexts(params.embeddingConfig, [query], "query", {
            fetchImpl: params.fetchImpl,
            signal: params.signal,
            recordServiceStatus: params.recordServiceStatus,
            statusTracker: params.statusTracker,
          });
          queryVec = embedded[0] ?? null;
        } catch {
          queryVec = null;
        }
      }
      if (queryVec && queryVec.length > 0) {
        vecHits = searchStoryPassagesByVector(
          params.db,
          queryVec,
          modelKeys,
          params.characterId,
          fetchLimit,
        );
      }
    }
  }

  const fused = rrfFuseWeighted<StoryPassageHit>(
    [vecHits, ftsHits],
    (hit) => `${hit.episodeId}#${hit.seq}`,
    {
      k: RRF_K,
      weights: [VECTOR_RRF_WEIGHT, FTS_RRF_WEIGHT],
      limit: STORY_CANDIDATES_LIMIT,
    },
  );
  const candidates = fused.map((entry) => ({
    ...entry.item,
    score: entry.score,
  }));
  if (candidates.length === 0) return [];

  try {
    const ranked = await rerankDocuments(
      params.rerankConfig,
      query,
      candidates.map((c) => c.text),
      candidates.length,
      {
        embeddingFallbackKey: params.embeddingConfig?.apiKey,
        fetchImpl: params.fetchImpl,
        signal: params.signal,
        recordServiceStatus: params.recordServiceStatus,
        statusTracker: params.statusTracker,
      },
    );
    const threshold = getRerankThresholds(resolveRerankModel(params.rerankConfig)).references;
    const kept: StoryPassageHit[] = [];
    for (const hit of ranked) {
      if (hit.relevanceScore < threshold) continue;
      const cand = candidates[hit.index];
      if (cand) kept.push({ ...cand, score: hit.relevanceScore });
      if (kept.length >= STORY_REFERENCES_MAX) break;
    }
    return kept;
  } catch {
    return candidates.slice(0, STORY_REFERENCES_FALLBACK);
  }
}
