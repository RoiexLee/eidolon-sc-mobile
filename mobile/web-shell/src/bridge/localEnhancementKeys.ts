// Persistent storage and backend synchronization for optional standalone-local enhancement services
// (judge model, embedding model, and rerank model).

import { api } from "@/lib/api";
import {
  EMBEDDING_PROVIDERS,
  JUDGE_BAILIAN_REGIONS,
  JUDGE_OPENAI_PROTOCOLS,
  JUDGE_PROVIDERS,
  RERANK_PROVIDERS,
  type LocalEmbeddingConfig,
  type LocalEnhancementKeys,
  type LocalJudgeConfig,
  type LocalRerankConfig,
} from "@mobile/engine/enhancement/types";

import { isNativeWebView, syncEnhancementKeys } from "./transportClient";

export const LOCAL_ENHANCEMENT_KEYS_STORAGE_KEY = "eidolon.enhancementKeys.local";

export type EnhancementKeyPart = keyof LocalEnhancementKeys;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, known: readonly T[]): value is T {
  return typeof value === "string" && (known as readonly string[]).includes(value);
}

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeJudge(raw: unknown): LocalJudgeConfig | undefined {
  if (!isRecord(raw)) return undefined;
  if (!isOneOf(raw.provider, JUDGE_PROVIDERS)) return undefined;
  const apiKey = trimNonEmpty(raw.apiKey);
  if (!apiKey) return undefined;

  const out: LocalJudgeConfig = {
    provider: raw.provider,
    apiKey,
  };
  const baseUrl = trimNonEmpty(raw.baseUrl);
  if (baseUrl) out.baseUrl = baseUrl;
  const model = trimNonEmpty(raw.model);
  if (model) out.model = model;
  const accountId = trimNonEmpty(raw.accountId);
  if (accountId) out.accountId = accountId;
  const workspaceId = trimNonEmpty(raw.workspaceId);
  if (workspaceId) out.workspaceId = workspaceId;
  if (isOneOf(raw.region, JUDGE_BAILIAN_REGIONS)) out.region = raw.region;
  if (isOneOf(raw.protocol, JUDGE_OPENAI_PROTOCOLS)) out.protocol = raw.protocol;
  return out;
}

function sanitizeEmbedding(raw: unknown): LocalEmbeddingConfig | undefined {
  if (!isRecord(raw)) return undefined;
  if (!isOneOf(raw.provider, EMBEDDING_PROVIDERS)) return undefined;
  const apiKey = trimNonEmpty(raw.apiKey);
  const model = trimNonEmpty(raw.model);
  if (!apiKey || !model) return undefined;

  const out: LocalEmbeddingConfig = {
    provider: raw.provider,
    apiKey,
    model,
  };
  const baseUrl = trimNonEmpty(raw.baseUrl);
  if (baseUrl) out.baseUrl = baseUrl;
  if (
    typeof raw.dimensions === "number" &&
    Number.isInteger(raw.dimensions) &&
    raw.dimensions > 0
  ) {
    out.dimensions = raw.dimensions;
  }
  return out;
}

function sanitizeRerank(raw: unknown): LocalRerankConfig | undefined {
  if (!isRecord(raw)) return undefined;
  if (!isOneOf(raw.provider, RERANK_PROVIDERS)) return undefined;
  const model = trimNonEmpty(raw.model);
  if (!model) return undefined;

  const reuseEmbeddingKey = raw.reuseEmbeddingKey === true;
  const apiKey = trimNonEmpty(raw.apiKey);
  if (!reuseEmbeddingKey && !apiKey) return undefined;

  const out: LocalRerankConfig = {
    provider: raw.provider,
    model,
  };
  if (apiKey) out.apiKey = apiKey;
  if (typeof raw.reuseEmbeddingKey === "boolean") {
    out.reuseEmbeddingKey = raw.reuseEmbeddingKey;
  }
  const baseUrl = trimNonEmpty(raw.baseUrl);
  if (baseUrl) out.baseUrl = baseUrl;
  return out;
}

export function sanitizeLocalEnhancementKeys(raw: unknown): LocalEnhancementKeys {
  if (!isRecord(raw)) return {};
  const out: LocalEnhancementKeys = {};
  const judge = sanitizeJudge(raw.judge);
  if (judge) out.judge = judge;
  const embedding = sanitizeEmbedding(raw.embedding);
  if (embedding) out.embedding = embedding;
  const rerank = sanitizeRerank(raw.rerank);
  if (rerank) out.rerank = rerank;
  return out;
}

export function hasLocalEnhancementKeys(keys: LocalEnhancementKeys): boolean {
  return Boolean(keys.judge || keys.embedding || keys.rerank);
}

/** Reads and strictly validates `eidolon.enhancementKeys.local` from localStorage; corrupted entries are ignored. */
export function readLocalEnhancementKeys(): LocalEnhancementKeys {
  if (typeof localStorage === "undefined") return {};
  let raw: string | null;
  try {
    raw = localStorage.getItem(LOCAL_ENHANCEMENT_KEYS_STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  try {
    return sanitizeLocalEnhancementKeys(JSON.parse(raw));
  } catch {
    return {};
  }
}

function writeLocalEnhancementKeys(keys: LocalEnhancementKeys): LocalEnhancementKeys {
  const clean = sanitizeLocalEnhancementKeys(keys);
  if (typeof localStorage === "undefined") return clean;
  try {
    if (!hasLocalEnhancementKeys(clean)) {
      localStorage.removeItem(LOCAL_ENHANCEMENT_KEYS_STORAGE_KEY);
    } else {
      localStorage.setItem(LOCAL_ENHANCEMENT_KEYS_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    // Storage unavailable (e.g. private browsing); fail quietly without breaking callers.
  }
  return clean;
}

/** Saves or replaces one enhancement service configuration in localStorage and returns the updated set. */
export function saveLocalEnhancementKey<K extends EnhancementKeyPart>(
  part: K,
  value: NonNullable<LocalEnhancementKeys[K]>,
): LocalEnhancementKeys {
  const next: LocalEnhancementKeys = {
    ...readLocalEnhancementKeys(),
    [part]: value,
  };
  // If embedding switched away from SiliconFlow, a rerank config that only reused its key can no longer resolve it.
  if (
    part === "embedding" &&
    (value as LocalEmbeddingConfig).provider !== "siliconflow" &&
    next.rerank?.reuseEmbeddingKey &&
    !next.rerank.apiKey
  ) {
    delete next.rerank;
  }
  return writeLocalEnhancementKeys(next);
}

/** Removes one enhancement service configuration from localStorage and returns the updated set. */
export function removeLocalEnhancementKey(part: EnhancementKeyPart): LocalEnhancementKeys {
  const next: LocalEnhancementKeys = { ...readLocalEnhancementKeys() };
  delete next[part];
  // Clearing embedding also drops a rerank config that relied solely on reusing the embedding key.
  if (part === "embedding" && next.rerank?.reuseEmbeddingKey && !next.rerank.apiKey) {
    delete next.rerank;
  }
  return writeLocalEnhancementKeys(next);
}

/**
 * Syncs local enhancement keys both to the native SecureStore vault (inside WebView)
 * and to the local engine router via `PUT /api/local/enhancement-keys` (ignoring 404).
 */
export async function pushEnhancementKeysToBackend(
  keys: LocalEnhancementKeys,
): Promise<void> {
  const clean = sanitizeLocalEnhancementKeys(keys);
  if (isNativeWebView()) {
    syncEnhancementKeys(clean);
  }
  try {
    const res = await api("/api/local/enhancement-keys", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(clean),
    });
    if (res.status === 404 || res.ok) return;
  } catch {
    // Ignore transport/network errors when local engine endpoint is unavailable.
  }
}
