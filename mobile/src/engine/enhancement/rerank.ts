// Rerank client and calibrated thresholds ported from `backend/src/eidolon/rerank.py`.
//
// Supports:
//   - `siliconflow`   (`POST {baseUrl}/rerank`, default `Qwen/Qwen3-Reranker-0.6B`)
//   - `openai-compat` (`POST {baseUrl}/rerank`)
// Supports `reuseEmbeddingKey` automatic fallback to `embedding.apiKey`.

import { normalizeLlmBaseUrl } from "@mobile/engine/llm/presets";
import type { ServiceStatusTracker, StatusService } from "@mobile/engine/serviceStatus";
import type { LocalRerankConfig } from "./types";

export const DEFAULT_SILICONFLOW_RERANK_BASE_URL = "https://api.siliconflow.cn/v1";
export const DEFAULT_RERANK_MODEL = "Qwen/Qwen3-Reranker-0.6B";
export const RERANK_FALLBACK_MODEL = "Qwen/Qwen3-Reranker-4B";

const RERANK_TURN_TIMEOUT_MS = 3_000;

export interface RerankThresholds {
  references: number;
  memories: number;
}

/**
 * Calibrated score thresholds copied verbatim from `backend/src/eidolon/rerank.py:32-66`.
 */
export const KNOWN_RERANK_THRESHOLDS: Readonly<Record<string, RerankThresholds>> = {
  "Qwen/Qwen3-Reranker-0.6B": { references: 0.3, memories: 0.01 },
  "Qwen/Qwen3-Reranker-4B": { references: 0.7, memories: 0.005 },
};

export interface RerankResultItem {
  index: number;
  relevanceScore: number;
}

export interface RerankRequestOptions {
  /** Fallback API key from `embedding.apiKey` when `config.reuseEmbeddingKey` is true. */
  embeddingFallbackKey?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  retryOnce?: boolean;
  recordServiceStatus?: (service: StatusService, ok: boolean) => void;
  statusTracker?: Pick<ServiceStatusTracker, "record">;
}

export class RerankError extends Error {
  readonly transient: boolean;
  readonly status?: number;

  constructor(message: string, opts?: { transient?: boolean; status?: number }) {
    super(message);
    this.name = "RerankError";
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

/**
 * Returns calibrated relevance thresholds for `model`.
 * `Qwen/Qwen3-Reranker-0.6B` -> `{ references: 0.3, memories: 0.01 }`;
 * `Qwen/Qwen3-Reranker-4B` and uncalibrated models -> `{ references: 0.7, memories: 0.005 }`.
 */
export function getRerankThresholds(model?: string | null): RerankThresholds {
  const key = model?.trim() ?? "";
  return KNOWN_RERANK_THRESHOLDS[key] ?? KNOWN_RERANK_THRESHOLDS[RERANK_FALLBACK_MODEL];
}

/** Resolves effective rerank API key, honoring `reuseEmbeddingKey` fallback. */
export function resolveRerankApiKey(
  config: LocalRerankConfig | null | undefined,
  embeddingFallbackKey?: string | null,
): string | null {
  if (!config) return null;
  const own = config.apiKey?.trim();
  if (own) return own;
  if (config.reuseEmbeddingKey) {
    const fallback = embeddingFallbackKey?.trim();
    if (fallback) return fallback;
  }
  return null;
}

/** Whether `config` (with optional embedding fallback key) is usable for rerank requests. */
export function hasUsableRerankConfig(
  config: LocalRerankConfig | null | undefined,
  embeddingFallbackKey?: string | null,
): config is LocalRerankConfig {
  if (!config) return false;
  if (!resolveRerankApiKey(config, embeddingFallbackKey)) return false;
  if (config.provider === "openai-compat") {
    return Boolean(config.baseUrl?.trim() && config.model?.trim());
  }
  return true;
}

/** Resolves the effective model ID for `config`. */
export function resolveRerankModel(config: LocalRerankConfig): string {
  const raw = config.model?.trim() ?? "";
  if (raw) return raw;
  return config.provider === "siliconflow" ? DEFAULT_RERANK_MODEL : "";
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

function recordStatus(opts: RerankRequestOptions | undefined, ok: boolean): void {
  opts?.recordServiceStatus?.("rerank", ok);
  opts?.statusTracker?.record("rerank", ok);
}

function resolveRerankUrl(config: LocalRerankConfig): string {
  const rawBaseUrl =
    config.provider === "siliconflow"
      ? config.baseUrl?.trim() || DEFAULT_SILICONFLOW_RERANK_BASE_URL
      : config.baseUrl?.trim() || "";
  if (!rawBaseUrl) {
    throw new RerankError("请填写自定义重排接口地址");
  }
  const checked = normalizeLlmBaseUrl(rawBaseUrl);
  if (!checked.ok) {
    throw new RerankError(`重排接口地址无效：${checked.reason}`);
  }
  return checked.url.endsWith("/rerank") ? checked.url : `${checked.url}/rerank`;
}

async function performRerankOnce(
  url: string,
  apiKey: string,
  model: string,
  query: string,
  documents: readonly string[],
  topN: number,
  opts: RerankRequestOptions | undefined,
): Promise<RerankResultItem[]> {
  const fetchFn = await resolveFetch(opts?.fetchImpl);
  const timeoutMs = opts?.timeoutMs ?? RERANK_TURN_TIMEOUT_MS;
  const { controller, didTimeout, cleanup } = createTimeoutController(opts?.signal, timeoutMs);

  let status: number;
  let text: string;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        query,
        documents: Array.from(documents),
        top_n: topN,
        return_documents: false,
      }),
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    status = res.status;
    text = await res.text().catch(() => "");
  } catch (err) {
    if (didTimeout()) {
      throw new RerankError(`重排服务 ${Math.round(timeoutMs / 1000)} 秒内没有回应`, {
        transient: true,
      });
    }
    if (opts?.signal?.aborted) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new RerankError(`无法连接重排服务：${detail}`, { transient: true });
  } finally {
    cleanup();
  }

  if (status >= 400) {
    throw new RerankError(`重排服务返回 ${status}: ${text.slice(0, 500)}`, {
      transient: isTransientStatus(status),
      status,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RerankError(`重排服务的返回无法解析（${text.length} 字）`);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.results)) {
    throw new RerankError(`重排服务的返回无法解析（${text.length} 字）`);
  }

  const ranked: RerankResultItem[] = [];
  for (const item of parsed.results) {
    if (!isPlainObject(item)) {
      throw new RerankError(`重排服务的返回无法解析（${text.length} 字）`);
    }
    const index = Number(item.index);
    const relevanceScore = Number(item.relevance_score);
    if (!Number.isInteger(index) || !Number.isFinite(relevanceScore)) {
      throw new RerankError(`重排服务的返回无法解析（${text.length} 字）`);
    }
    if (index < 0 || index >= documents.length) {
      throw new RerankError(`重排服务返回了不存在的文档编号：${index}`);
    }
    ranked.push({ index, relevanceScore });
  }

  ranked.sort((a, b) => b.relevanceScore - a.relevanceScore);
  return ranked.slice(0, topN);
}

/**
 * Reranks `documents` against `query`, returning at most `topN` items ordered by descending
 * `relevanceScore`. Retries once on transient errors (`timeout`, network, 429, 5xx) by default.
 */
export async function rerankDocuments(
  config: LocalRerankConfig,
  query: string,
  documents: readonly string[],
  topN: number,
  opts?: RerankRequestOptions,
): Promise<RerankResultItem[]> {
  if (documents.length === 0 || topN <= 0) {
    return [];
  }

  const apiKey = resolveRerankApiKey(config, opts?.embeddingFallbackKey);
  if (!apiKey) {
    throw new RerankError("请先填写重排服务 API Key");
  }
  const model = resolveRerankModel(config);
  if (!model) {
    throw new RerankError("请填写重排模型名称");
  }
  const url = resolveRerankUrl(config);
  const shouldRetry = opts?.retryOnce ?? true;

  try {
    const res = await performRerankOnce(url, apiKey, model, query, documents, topN, opts);
    recordStatus(opts, true);
    return res;
  } catch (err) {
    recordStatus(opts, false);
    if (!shouldRetry || !(err instanceof RerankError) || !err.transient) {
      throw err;
    }
    try {
      const res = await performRerankOnce(url, apiKey, model, query, documents, topN, opts);
      recordStatus(opts, true);
      return res;
    } catch (retryErr) {
      recordStatus(opts, false);
      throw retryErr;
    }
  }
}

/** Tests rerank connectivity with a minimal two-document probe. */
export async function testRerankConnection(
  config: LocalRerankConfig,
  embeddingFallbackKey?: string | null,
  opts?: Omit<RerankRequestOptions, "embeddingFallbackKey">,
): Promise<{ ok: true; model: string; thresholds: RerankThresholds; latencyMs: number }> {
  const start = Date.now();
  const model = resolveRerankModel(config);
  const ranked = await rerankDocuments(
    config,
    "打招呼",
    ["你好，很高兴见到你", "明天东京下小雨"],
    1,
    {
      ...opts,
      embeddingFallbackKey,
      retryOnce: opts?.retryOnce ?? false,
    },
  );
  if (ranked.length === 0) {
    throw new RerankError("重排服务试调返回了空结果");
  }
  return {
    ok: true,
    model,
    thresholds: getRerankThresholds(model),
    latencyMs: Math.max(0, Date.now() - start),
  };
}
