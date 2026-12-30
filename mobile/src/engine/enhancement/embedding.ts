// Text embedding client and float32 vector utilities ported from `backend/src/eidolon/embedding.py`.
//
// Supports:
//   - `siliconflow`   (`POST {baseUrl}/embeddings`, Qwen3-Embedding-0.6B query prefix, batch=16)
//   - `gemini`        (`POST {baseUrl}/models/{model}:batchEmbedContents`, gemini-embedding-2, dims=1536, batch=100)
//   - `openai-compat` (standard `/embeddings`, batch=16)

import { normalizeLlmBaseUrl } from "@mobile/engine/llm/presets";
import type { ServiceStatusTracker, StatusService } from "@mobile/engine/serviceStatus";
import type { LocalEmbeddingConfig } from "./types";

export const DEFAULT_SILICONFLOW_EMBEDDING_BASE_URL = "https://api.siliconflow.cn/v1";
export const DEFAULT_SILICONFLOW_EMBEDDING_MODEL = "Qwen/Qwen3-Embedding-0.6B";
export const SILICONFLOW_QUERY_PREFIX = "Instruct: 根据问题，检索相关的剧情台词\nQuery: ";
export const SILICONFLOW_EMBEDDING_BATCH = 16;

export const DEFAULT_GEMINI_EMBEDDING_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_GEMINI_EMBEDDING_MODEL = "gemini-embedding-2";
export const DEFAULT_GEMINI_EMBEDDING_DIMENSIONS = 1536;
export const GEMINI_QUERY_PREFIX = "task: search result | query: ";
export const GEMINI_EMBEDDING_BATCH = 100;

export const OPENAI_COMPAT_EMBEDDING_BATCH = 16;

const QUERY_TIMEOUT_MS = 3_000;
const DOCUMENT_TIMEOUT_MS = 120_000;

export type EmbeddingKind = "query" | "document";

export interface EmbeddingDocumentItem {
  text: string;
  title?: string | null;
}

export type EmbeddingInputItem = string | EmbeddingDocumentItem;

export interface EmbeddingRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  retryOnce?: boolean;
  recordServiceStatus?: (service: StatusService, ok: boolean) => void;
  statusTracker?: Pick<ServiceStatusTracker, "record">;
}

export class EmbeddingError extends Error {
  readonly transient: boolean;
  readonly status?: number;

  constructor(message: string, opts?: { transient?: boolean; status?: number }) {
    super(message);
    this.name = "EmbeddingError";
    this.transient = Boolean(opts?.transient);
    this.status = opts?.status;
  }
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `config` has enough credentials/settings to execute embedding requests. */
export function hasUsableEmbeddingConfig(
  config: LocalEmbeddingConfig | null | undefined,
): config is LocalEmbeddingConfig {
  if (!config) return false;
  if (!config.apiKey?.trim()) return false;
  if (config.provider === "openai-compat") {
    return Boolean(config.baseUrl?.trim() && config.model?.trim());
  }
  return true;
}

/**
 * Returns the canonical vector index model key stored in `memory_vectors.model`.
 * Gemini carries `@{dimensions}` so vectors of different dimensionalities never mix.
 */
export function embeddingModelKey(config: LocalEmbeddingConfig): string {
  if (config.provider === "gemini") {
    const model = config.model?.trim() || DEFAULT_GEMINI_EMBEDDING_MODEL;
    const dims = config.dimensions ?? DEFAULT_GEMINI_EMBEDDING_DIMENSIONS;
    return `${model}@${dims}`;
  }
  if (config.provider === "siliconflow") {
    return config.model?.trim() || DEFAULT_SILICONFLOW_EMBEDDING_MODEL;
  }
  const model = config.model?.trim() ?? "";
  return config.dimensions ? `${model}@${config.dimensions}` : model;
}

/** Encodes a numeric vector as little-endian IEEE-754 float32 bytes (compatible with NumPy `tobytes()`). */
export function encodeFloat32Vector(vector: ArrayLike<number>): Uint8Array {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < vector.length; i += 1) {
    view.setFloat32(i * 4, Number(vector[i]), true);
  }
  return bytes;
}

/** Decodes little-endian IEEE-754 float32 bytes into a `Float32Array` safely regardless of alignment. */
export function decodeFloat32Vector(
  blob: Uint8Array | ArrayBuffer | ArrayLike<number>,
): Float32Array {
  let bytes: Uint8Array;
  if (blob instanceof Uint8Array) {
    bytes = blob;
  } else if (blob instanceof ArrayBuffer) {
    bytes = new Uint8Array(blob);
  } else {
    bytes = Uint8Array.from(blob);
  }
  if (bytes.byteLength === 0) {
    return new Float32Array(0);
  }
  if (bytes.byteLength % 4 !== 0) {
    throw new EmbeddingError(`向量字节长度无效（${bytes.byteLength} 字节，不是 4 的倍数）`);
  }
  const count = bytes.byteLength / 4;
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/** Computes cosine similarity between two equal-length vectors (`0` for empty/mismatched/zero vectors). */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = Number(a[i]);
    const vb = Number(b[i]);
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB) + 1e-12);
}

async function resolveFetch(fetchImpl?: typeof fetch): Promise<typeof fetch> {
  if (fetchImpl) return fetchImpl;
  try {
    const mod = await import("expo/fetch");
    if (typeof mod.fetch === "function") {
      return mod.fetch as unknown as typeof fetch;
    }
  } catch {
    // Fallback to global fetch in Node / Vitest when Expo native modules are unavailable.
  }
  return globalThis.fetch;
}

function createTimeoutController(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  controller: AbortController;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    controller,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function recordStatus(opts: EmbeddingRequestOptions | undefined, ok: boolean): void {
  opts?.recordServiceStatus?.("embedding", ok);
  opts?.statusTracker?.record("embedding", ok);
}

function normalizeCheckedUrl(rawUrl: string, fallbackMessage: string): string {
  const checked = normalizeLlmBaseUrl(rawUrl);
  if (!checked.ok) {
    throw new EmbeddingError(`${fallbackMessage}：${checked.reason}`);
  }
  return checked.url;
}

function normalizeItem(item: EmbeddingInputItem): EmbeddingDocumentItem {
  return typeof item === "string" ? { text: item } : item;
}

function validateVectorList(rawVectors: unknown[], expectedCount: number): number[][] {
  if (rawVectors.length !== expectedCount) {
    throw new EmbeddingError(
      `向量化服务返回了 ${rawVectors.length} 个向量，应为 ${expectedCount} 个`,
    );
  }
  const out: number[][] = [];
  for (const vec of rawVectors) {
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new EmbeddingError("向量化服务返回了空向量");
    }
    const nums = new Array<number>(vec.length);
    for (let i = 0; i < vec.length; i += 1) {
      const n = Number(vec[i]);
      if (!Number.isFinite(n)) {
        throw new EmbeddingError("向量化服务返回了非数值元素");
      }
      nums[i] = n;
    }
    out.push(nums);
  }
  return out;
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts: EmbeddingRequestOptions | undefined,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  const fetchFn = await resolveFetch(opts?.fetchImpl);
  const { controller, didTimeout, cleanup } = createTimeoutController(opts?.signal, timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    const text = await res.text().catch(() => "");
    return { status: res.status, text };
  } catch (err) {
    if (didTimeout()) {
      throw new EmbeddingError(`向量化服务 ${Math.round(timeoutMs / 1000)} 秒内没有回应`, {
        transient: true,
      });
    }
    if (opts?.signal?.aborted) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new EmbeddingError(`无法连接向量化服务：${detail}`, { transient: true });
  } finally {
    cleanup();
  }
}

async function embedOpenAiStyleBatch(
  url: string,
  apiKey: string,
  model: string,
  texts: readonly string[],
  dimensions: number | undefined,
  opts: EmbeddingRequestOptions | undefined,
  timeoutMs: number,
): Promise<number[][]> {
  const payload: Record<string, unknown> = {
    model,
    input: Array.from(texts),
    encoding_format: "float",
  };
  if (dimensions !== undefined) {
    payload.dimensions = dimensions;
  }

  const { status, text } = await postJson(
    url,
    { authorization: `Bearer ${apiKey}` },
    payload,
    opts,
    timeoutMs,
  );
  if (status >= 400) {
    throw new EmbeddingError(`向量化服务返回 ${status}: ${text.slice(0, 500)}`, {
      transient: isTransientStatus(status),
      status,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EmbeddingError(`向量化服务的返回无法解析（${text.length} 字）`);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.data)) {
    throw new EmbeddingError(`向量化服务的返回无法解析（${text.length} 字）`);
  }

  const entries = parsed.data.map((entry, fallbackIdx) => {
    if (!isPlainObject(entry)) {
      throw new EmbeddingError(`向量化服务的返回无法解析（${text.length} 字）`);
    }
    const idx = typeof entry.index === "number" ? entry.index : fallbackIdx;
    return { index: idx, embedding: entry.embedding };
  });
  entries.sort((a, b) => a.index - b.index);
  return validateVectorList(
    entries.map((e) => e.embedding),
    texts.length,
  );
}

async function embedGeminiBatch(
  url: string,
  apiKey: string,
  modelName: string,
  dimensions: number,
  texts: readonly string[],
  opts: EmbeddingRequestOptions | undefined,
  timeoutMs: number,
): Promise<number[][]> {
  const requests = texts.map((text) => ({
    model: modelName,
    content: { parts: [{ text }] },
    output_dimensionality: dimensions,
  }));

  const { status, text } = await postJson(
    url,
    { "x-goog-api-key": apiKey },
    { requests },
    opts,
    timeoutMs,
  );

  if (status === 429) {
    throw new EmbeddingError(
      `向量化服务返回 429（Gemini 限流：免费层每分钟 100 条文本，每条都计一次请求；开通计费可以提高限额）: ${text.slice(0, 500)}`,
      { transient: true, status },
    );
  }
  if (status >= 400) {
    const hint = text.toLowerCase().includes("location is not supported")
      ? "（Gemini API 不对中国大陆、香港、澳门开放，需要切换网络地区）"
      : "";
    throw new EmbeddingError(`向量化服务返回 ${status}${hint}: ${text.slice(0, 500)}`, {
      transient: isTransientStatus(status),
      status,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EmbeddingError(`向量化服务的返回无法解析（${text.length} 字）`);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.embeddings)) {
    throw new EmbeddingError(`向量化服务的返回无法解析（${text.length} 字）`);
  }
  const rawVectors = parsed.embeddings.map((entry) => {
    if (!isPlainObject(entry)) {
      throw new EmbeddingError(`向量化服务的返回无法解析（${text.length} 字）`);
    }
    return entry.values;
  });
  return validateVectorList(rawVectors, texts.length);
}

async function runWithOptionalRetry<T>(
  work: () => Promise<T>,
  shouldRetry: boolean,
  opts: EmbeddingRequestOptions | undefined,
): Promise<T> {
  try {
    const res = await work();
    recordStatus(opts, true);
    return res;
  } catch (err) {
    recordStatus(opts, false);
    if (!shouldRetry || !(err instanceof EmbeddingError) || !err.transient) {
      throw err;
    }
    try {
      const res = await work();
      recordStatus(opts, true);
      return res;
    } catch (retryErr) {
      recordStatus(opts, false);
      throw retryErr;
    }
  }
}

/**
 * Embeds a list of queries or documents using the configured embedding provider.
 * Applies provider-specific prefixes and batch sizes matching `backend/src/eidolon/embedding.py`.
 */
export async function embedTexts(
  config: LocalEmbeddingConfig,
  items: readonly EmbeddingInputItem[],
  kind: EmbeddingKind,
  opts?: EmbeddingRequestOptions,
): Promise<number[][]> {
  if (items.length === 0) return [];

  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new EmbeddingError("请先填写向量化服务 API Key");
  }

  const normalized = items.map(normalizeItem);
  const timeoutMs =
    opts?.timeoutMs ?? (kind === "query" ? QUERY_TIMEOUT_MS : DOCUMENT_TIMEOUT_MS);
  const shouldRetry = opts?.retryOnce ?? kind === "query";

  if (config.provider === "siliconflow") {
    const model = config.model?.trim() || DEFAULT_SILICONFLOW_EMBEDDING_MODEL;
    const base = normalizeCheckedUrl(
      config.baseUrl?.trim() || DEFAULT_SILICONFLOW_EMBEDDING_BASE_URL,
      "SiliconFlow 向量化接口地址无效",
    );
    const url = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
    const texts =
      kind === "query"
        ? normalized.map((item) => `${SILICONFLOW_QUERY_PREFIX}${item.text}`)
        : normalized.map((item) => item.text);

    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += SILICONFLOW_EMBEDDING_BATCH) {
      const batch = texts.slice(start, start + SILICONFLOW_EMBEDDING_BATCH);
      const batchVectors = await runWithOptionalRetry(
        () => embedOpenAiStyleBatch(url, apiKey, model, batch, undefined, opts, timeoutMs),
        shouldRetry,
        opts,
      );
      vectors.push(...batchVectors);
    }
    return vectors;
  }

  if (config.provider === "gemini") {
    const rawModel = config.model?.trim() || DEFAULT_GEMINI_EMBEDDING_MODEL;
    const modelName = rawModel.startsWith("models/") ? rawModel : `models/${rawModel}`;
    const dimensions = config.dimensions ?? DEFAULT_GEMINI_EMBEDDING_DIMENSIONS;
    const base = normalizeCheckedUrl(
      config.baseUrl?.trim() || DEFAULT_GEMINI_EMBEDDING_BASE_URL,
      "Gemini 向量化接口地址无效",
    );
    const url = `${base}/${modelName}:batchEmbedContents`;
    const texts =
      kind === "query"
        ? normalized.map((item) => `${GEMINI_QUERY_PREFIX}${item.text}`)
        : normalized.map(
            (item) => `title: ${item.title?.trim() || "none"} | text: ${item.text}`,
          );

    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += GEMINI_EMBEDDING_BATCH) {
      const batch = texts.slice(start, start + GEMINI_EMBEDDING_BATCH);
      const batchVectors = await runWithOptionalRetry(
        () => embedGeminiBatch(url, apiKey, modelName, dimensions, batch, opts, timeoutMs),
        shouldRetry,
        opts,
      );
      vectors.push(...batchVectors);
    }
    return vectors;
  }

  if (config.provider === "openai-compat") {
    const model = config.model?.trim() ?? "";
    if (!model) {
      throw new EmbeddingError("请填写向量化模型名称");
    }
    const rawBaseUrl = config.baseUrl?.trim() ?? "";
    if (!rawBaseUrl) {
      throw new EmbeddingError("请填写自定义向量化接口地址");
    }
    const base = normalizeCheckedUrl(rawBaseUrl, "向量化接口地址无效");
    const url = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
    const texts = normalized.map((item) => item.text);

    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += OPENAI_COMPAT_EMBEDDING_BATCH) {
      const batch = texts.slice(start, start + OPENAI_COMPAT_EMBEDDING_BATCH);
      const batchVectors = await runWithOptionalRetry(
        () =>
          embedOpenAiStyleBatch(url, apiKey, model, batch, config.dimensions, opts, timeoutMs),
        shouldRetry,
        opts,
      );
      vectors.push(...batchVectors);
    }
    return vectors;
  }

  const exhaustive: never = config.provider;
  throw new EmbeddingError(`不支持的向量化服务：${String(exhaustive)}`);
}

/** Tests embedding connectivity with a minimal query probe and returns detected dimensionality. */
export async function testEmbeddingConnection(
  config: LocalEmbeddingConfig,
  opts?: EmbeddingRequestOptions,
): Promise<{ ok: true; modelKey: string; dimensions: number; latencyMs: number }> {
  const start = Date.now();
  const vectors = await embedTexts(config, ["测试连接"], "query", {
    ...opts,
    retryOnce: opts?.retryOnce ?? false,
  });
  const first = vectors[0];
  if (!first || first.length === 0) {
    throw new EmbeddingError("向量化服务试调返回了空向量");
  }
  return {
    ok: true,
    modelKey: embeddingModelKey(config),
    dimensions: first.length,
    latencyMs: Math.max(0, Date.now() - start),
  };
}
