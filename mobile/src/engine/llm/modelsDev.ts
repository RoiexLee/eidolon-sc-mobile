// Dynamic LLM provider & model catalog backed by models.dev (ADR-0027) with SQLite 24h cache,
// in-memory fast path, silent 8s timeout refresh, and instant built-in preset fallback.
//
// Faithful port of `backend/src/eidolon/price_catalog.py` (`parse_models_dev`, `parse_offers`,
// `describe_thinking`, `describe_provider`, `describe_offer`) adapted for standalone local mode.

import type { LLMOffer, LLMProvider } from "@/lib/llmProviders";
import type { LLMProtocol } from "@/lib/localOwnKeys";
import { REASONING_EFFORTS, type EffortHint, type ReasoningEffort } from "@/lib/reasoningEffort";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import {
  findProviderPreset,
  findProviderPresetByBaseUrl,
  LLM_PROVIDER_PRESETS,
} from "@mobile/engine/llm/presets";
import type { LlmProtocol } from "@mobile/engine/llm/types";

export const MODELS_DEV_URL = "https://models.dev/api.json";
export const MODELS_DEV_TTL_MS = 24 * 60 * 60 * 1000;
export const MODELS_DEV_TIMEOUT_MS = 8_000;

const OPENROUTER = "openrouter";
const OPENROUTER_HOST = "openrouter.ai";

/** Hosts of models.dev providers that omit top-level `api` (`price_catalog.py:HOSTS`). */
const HOSTS: Readonly<Record<string, string>> = {
  openai: "api.openai.com",
  anthropic: "api.anthropic.com",
  google: "generativelanguage.googleapis.com",
  xai: "api.x.ai",
  mistral: "api.mistral.ai",
  cohere: "api.cohere.com",
  groq: "api.groq.com",
  cerebras: "api.cerebras.ai",
  deepinfra: "api.deepinfra.com",
  togetherai: "api.together.xyz",
  perplexity: "api.perplexity.ai",
  venice: "api.venice.ai",
};

/** Default protocol + base URL for providers in `HOSTS` speaking our supported protocols. */
const BASE_URLS: Readonly<Record<string, readonly [LLMProtocol, string]>> = {
  openai: ["responses", "https://api.openai.com/v1"],
  anthropic: ["anthropic", "https://api.anthropic.com/v1"],
  google: ["chat-completions", "https://generativelanguage.googleapis.com/v1beta/openai"],
  xai: ["chat-completions", "https://api.x.ai/v1"],
  mistral: ["chat-completions", "https://api.mistral.ai/v1"],
  groq: ["chat-completions", "https://api.groq.com/openai/v1"],
  cerebras: ["chat-completions", "https://api.cerebras.ai/v1"],
  deepinfra: ["chat-completions", "https://api.deepinfra.com/v1/openai"],
  togetherai: ["chat-completions", "https://api.together.xyz/v1"],
};

const ANTHROPIC_SDKS = new Set(["@ai-sdk/anthropic", "@ai-sdk/google-vertex/anthropic"]);
const RESPONSES_SDKS = new Set(["@ai-sdk/openai", "@ai-sdk/azure"]);
const OTHER_SDK_PREFIXES = [
  "@ai-sdk/google",
  "@ai-sdk/amazon-bedrock",
  "@ai-sdk/mistral",
  "@ai-sdk/cohere",
] as const;

const MAKERS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "xai",
  "mistral",
  "moonshotai",
  "alibaba-cn",
  "zhipuai",
  "minimax",
] as const;

const SHAPES: Readonly<Record<string, LLMProtocol>> = {
  responses: "responses",
  completions: "chat-completions",
};

const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;

export interface CompactThinking {
  thinks: boolean;
  efforts: ReasoningEffort[];
  switch: boolean;
}

export interface ModelsDevSnapshot {
  version: 1;
  providers: LLMProvider[];
  offers: Record<string, LLMOffer[]>;
  hosts: Record<string, string[]>;
  thinking: Record<string, Record<string, CompactThinking>>;
}

export interface CachedModelsDevEntry {
  snapshot: ModelsDevSnapshot;
  fetchedAt: string;
  fetchedAtMs: number;
}

export interface ModelsDevQueryOptions {
  now?: Date;
  /** Whether to trigger a non-blocking background refresh on cache miss or TTL expiry. Defaults to `true`. */
  autoRefresh?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  url?: string;
}

export interface ModelsDevRefreshOptions {
  now?: Date;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  url?: string;
  /** Bypass the 24h TTL freshness check and force a network fetch. Defaults to `false`. */
  force?: boolean;
}

export interface ModelsDevRefreshResult {
  ok: boolean;
  updated: boolean;
  providerCount: number;
  fetchedAt: string | null;
  error?: string;
}

// Per-database memory cache & in-flight deduplication so multiple stores / tests stay isolated.
const memoryCache = new WeakMap<SqlDatabase, CachedModelsDevEntry>();
const inflightRefresh = new WeakMap<SqlDatabase, Promise<ModelsDevRefreshResult>>();

// ---------------------------------------------------------------------------
// URL, Protocol & models.dev Parsing (matching backend/src/eidolon/price_catalog.py)
// ---------------------------------------------------------------------------

function toUpstreamProtocol(protocol: LlmProtocol): LLMProtocol {
  if (protocol === "anthropic") return "anthropic";
  if (protocol === "responses") return "responses";
  return "chat-completions";
}

function normalizeUrlKey(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

function isIpLiteral(host: string): boolean {
  if (host.includes(":")) return true; // IPv6 (with or without brackets)
  if (IPV4_RE.test(host)) {
    return host.split(".").every((octet) => Number(octet) >= 0 && Number(octet) <= 255);
  }
  return false;
}

function isNamedInternetHost(host: string): boolean {
  const lowered = host.toLowerCase().replace(/\.+$/, "");
  return DOMAIN_RE.test(lowered) && !lowered.endsWith(".localhost") && !isIpLiteral(lowered);
}

function extractHttpsHost(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function extractAnyHost(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    return parsed.hostname ? parsed.hostname.toLowerCase().replace(/\.+$/, "") : null;
  } catch {
    return null;
  }
}

function isUsableBaseUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  if (value.includes("$") || value.includes("{")) return false;
  const host = extractHttpsHost(value);
  return host !== null && isNamedInternetHost(host);
}

function resolveSdkProtocol(npm: unknown, shape?: unknown): LLMProtocol | null {
  let protocol: LLMProtocol | null;
  if (typeof npm !== "string") {
    protocol = "chat-completions";
  } else if (ANTHROPIC_SDKS.has(npm)) {
    return "anthropic";
  } else if (RESPONSES_SDKS.has(npm)) {
    protocol = "responses";
  } else if (OTHER_SDK_PREFIXES.some((prefix) => npm.startsWith(prefix))) {
    return null;
  } else {
    protocol = "chat-completions";
  }
  if (typeof shape === "string" && shape in SHAPES) {
    return SHAPES[shape];
  }
  return protocol;
}

function servesTextAndTools(modelEntry: Record<string, unknown>): boolean {
  if (modelEntry.tool_call === false) return false;
  if (modelEntry.status === "deprecated") return false;
  const modalities = modelEntry.modalities;
  if (modalities && typeof modalities === "object" && !Array.isArray(modalities)) {
    const output = (modalities as Record<string, unknown>).output;
    if (Array.isArray(output) && !output.includes("text")) {
      return false;
    }
  }
  return true;
}

function parseModelThinking(modelEntry: Record<string, unknown>): CompactThinking {
  const rawOptions = Array.isArray(modelEntry.reasoning_options)
    ? modelEntry.reasoning_options.filter(
        (o): o is Record<string, unknown> => o !== null && typeof o === "object" && !Array.isArray(o),
      )
    : [];

  const taken = new Set<string>();
  let hasToggle = false;
  for (const option of rawOptions) {
    if (option.type === "effort" && Array.isArray(option.values)) {
      for (const value of option.values) {
        if (typeof value === "string") taken.add(value);
      }
    } else if (option.type === "toggle") {
      hasToggle = true;
    }
  }

  return {
    thinks: modelEntry.reasoning === true,
    efforts: REASONING_EFFORTS.filter((e) => taken.has(e)),
    switch: hasToggle,
  };
}

function compareCasefoldThenId(aName: string, aId: string, bName: string, bId: string): number {
  const cmp = aName.toLowerCase().localeCompare(bName.toLowerCase());
  return cmp !== 0 ? cmp : aId.localeCompare(bId);
}

/**
 * Parses raw `https://models.dev/api.json` JSON into a compact, SQLite-cacheable snapshot
 * containing eligible providers, text+tool-calling offers, host mappings, and thinking metadata.
 */
export function parseModelsDevPayload(data: unknown): ModelsDevSnapshot {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("models.dev: expected a JSON object");
  }

  const providers: LLMProvider[] = [];
  const offers: Record<string, LLMOffer[]> = {};
  const hostSets = new Map<string, Set<string>>([[OPENROUTER_HOST, new Set([OPENROUTER])]]);
  const thinking: Record<string, Record<string, CompactThinking>> = {};

  const recordHost = (host: string, providerId: string): void => {
    const key = host.toLowerCase();
    let set = hostSets.get(key);
    if (!set) {
      set = new Set<string>();
      hostSets.set(key, set);
    }
    set.add(providerId);
  };

  for (const [providerId, rawEntry] of Object.entries(data as Record<string, unknown>)) {
    if (!providerId || !rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    const rawName = entry.name;
    const name = typeof rawName === "string" && rawName.trim() ? rawName : providerId;

    // 1. Collect host & thinking metadata (skipping models.dev's copy of OpenRouter, matching price_catalog.py).
    if (providerId !== OPENROUTER) {
      const api = entry.api;
      const topHost = typeof api === "string" ? extractHttpsHost(api) : (HOSTS[providerId] ?? null);
      if (topHost) {
        recordHost(topHost, providerId);
      }
    }

    // 2. Determine provider default protocol & base URL.
    let providerProtocol: LLMProtocol | null;
    let rawApi: unknown;
    if (!("api" in entry) && providerId in BASE_URLS) {
      [providerProtocol, rawApi] = BASE_URLS[providerId];
    } else {
      providerProtocol = resolveSdkProtocol(entry.npm);
      rawApi = entry.api;
    }
    const baseUrl = isUsableBaseUrl(rawApi) ? rawApi : null;

    const rawModels = entry.models;
    const served: LLMOffer[] = [];

    if (rawModels && typeof rawModels === "object" && !Array.isArray(rawModels)) {
      for (const [modelId, rawModel] of Object.entries(rawModels as Record<string, unknown>)) {
        if (!modelId || !rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) {
          continue;
        }
        const m = rawModel as Record<string, unknown>;
        const own =
          m.provider && typeof m.provider === "object" && !Array.isArray(m.provider)
            ? (m.provider as Record<string, unknown>)
            : null;

        if (providerId !== OPENROUTER) {
          if (!thinking[providerId]) {
            thinking[providerId] = {};
          }
          thinking[providerId][modelId] = parseModelThinking(m);

          if (own && typeof own.api === "string") {
            const ownHost = extractHttpsHost(own.api);
            if (ownHost) recordHost(ownHost, providerId);
          }
        }

        if (!servesTextAndTools(m)) continue;

        let speaks: LLMProtocol | null;
        if (own && "npm" in own) {
          speaks = resolveSdkProtocol(own.npm, own.shape);
        } else if (providerProtocol === "responses" || providerProtocol === "chat-completions") {
          const shape = own?.shape;
          speaks = typeof shape === "string" && shape in SHAPES ? SHAPES[shape] : providerProtocol;
        } else {
          speaks = providerProtocol;
        }

        const at = own && "api" in own ? own.api : baseUrl;
        if (speaks === null || !isUsableBaseUrl(at)) continue;

        const label = typeof m.name === "string" && m.name.trim() ? m.name : modelId;
        served.push({
          model: modelId,
          name: label,
          protocol: speaks,
          base_url: at,
        });
      }
    }

    if (served.length > 0) {
      served.sort((a, b) => compareCasefoldThenId(a.name, a.model, b.name, b.model));
      offers[providerId] = served;
      const distinctUrls = Array.from(new Set(served.map((o) => o.base_url))).sort();
      providers.push({
        id: providerId,
        name,
        protocol: baseUrl ? providerProtocol : null,
        base_url: baseUrl,
        base_urls: distinctUrls,
      });
    }
  }

  providers.sort((a, b) => compareCasefoldThenId(a.name, a.id, b.name, b.id));

  const hosts: Record<string, string[]> = {};
  for (const [host, set] of hostSets.entries()) {
    hosts[host] = Array.from(set).sort();
  }

  return {
    version: 1,
    providers,
    offers,
    hosts,
    thinking,
  };
}

// ---------------------------------------------------------------------------
// SQLite + Memory Cache Access
// ---------------------------------------------------------------------------

function isValidSnapshot(value: unknown): value is ModelsDevSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.version === 1 &&
    Array.isArray(rec.providers) &&
    rec.offers !== null &&
    typeof rec.offers === "object" &&
    rec.hosts !== null &&
    typeof rec.hosts === "object" &&
    rec.thinking !== null &&
    typeof rec.thinking === "object"
  );
}

/** Reads the cached models.dev snapshot from memory or SQLite `models_dev_cache`. */
export function readModelsDevCache(store: LocalStore): CachedModelsDevEntry | null {
  const db = store.getDatabase();
  const cached = memoryCache.get(db);
  if (cached) return cached;

  const row = db.get<{ payload_json: string; fetched_at: string }>(
    `SELECT payload_json, fetched_at FROM models_dev_cache WHERE id = 1`,
  );
  if (!row) return null;

  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (!isValidSnapshot(parsed)) return null;
    const fetchedAtMs = Date.parse(row.fetched_at);
    const entry: CachedModelsDevEntry = {
      snapshot: parsed,
      fetchedAt: row.fetched_at,
      fetchedAtMs: Number.isNaN(fetchedAtMs) ? 0 : fetchedAtMs,
    };
    memoryCache.set(db, entry);
    return entry;
  } catch {
    return null;
  }
}

/** Clears the in-memory cache layer (useful in tests verifying SQLite cold reads). */
export function clearModelsDevMemoryCache(store?: LocalStore): void {
  if (store && !store.isClosed) {
    memoryCache.delete(store.getDatabase());
  }
}

function isCacheFresh(entry: CachedModelsDevEntry | null, now: Date): boolean {
  if (!entry) return false;
  return now.getTime() - entry.fetchedAtMs < MODELS_DEV_TTL_MS;
}

async function resolveFetch(fetchImpl?: typeof fetch): Promise<typeof fetch> {
  if (fetchImpl) return fetchImpl;
  try {
    const mod = await import("expo/fetch");
    if (typeof mod.fetch === "function") {
      return mod.fetch as unknown as typeof fetch;
    }
  } catch {
    // Fall back to global fetch in Node / Vitest.
  }
  return globalThis.fetch;
}

/**
 * Fetches `https://models.dev/api.json` with an 8-second timeout, trims it to a compact snapshot,
 * and persists it into SQLite `models_dev_cache`. Never throws on network / parse failures.
 */
export async function refreshModelsDevCache(
  store: LocalStore,
  opts: ModelsDevRefreshOptions = {},
): Promise<ModelsDevRefreshResult> {
  if (store.isClosed) {
    return { ok: false, updated: false, providerCount: 0, fetchedAt: null, error: "store closed" };
  }
  const db = store.getDatabase();
  const now = opts.now ?? new Date();
  const existing = readModelsDevCache(store);

  if (!opts.force && isCacheFresh(existing, now)) {
    return {
      ok: true,
      updated: false,
      providerCount: existing!.snapshot.providers.length,
      fetchedAt: existing!.fetchedAt,
    };
  }

  const running = inflightRefresh.get(db);
  if (running) {
    return running;
  }

  const task = (async (): Promise<ModelsDevRefreshResult> => {
    const timeoutMs = opts.timeoutMs ?? MODELS_DEV_TIMEOUT_MS;
    const url = opts.url ?? MODELS_DEV_URL;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const fetchFn = await resolveFetch(opts.fetchImpl);
      const res = await fetchFn(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "eidolon-sc-mobile",
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          updated: false,
          providerCount: existing?.snapshot.providers.length ?? 0,
          fetchedAt: existing?.fetchedAt ?? null,
          error: `HTTP ${res.status}`,
        };
      }

      const rawJson = (await res.json()) as unknown;
      const snapshot = parseModelsDevPayload(rawJson);
      const fetchedAt = (opts.now ?? new Date()).toISOString();
      const fetchedAtMs = Date.parse(fetchedAt);

      if (store.isClosed) {
        return {
          ok: false,
          updated: false,
          providerCount: 0,
          fetchedAt: null,
          error: "store closed",
        };
      }

      const serialized = JSON.stringify(snapshot);
      await store.enqueueWrite(() => {
        if (store.isClosed) return;
        store.getDatabase().run(
          `INSERT INTO models_dev_cache (id, payload_json, fetched_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             payload_json = excluded.payload_json,
             fetched_at = excluded.fetched_at`,
          [serialized, fetchedAt],
        );
      });

      if (!store.isClosed) {
        memoryCache.set(db, {
          snapshot,
          fetchedAt,
          fetchedAtMs: Number.isNaN(fetchedAtMs) ? Date.now() : fetchedAtMs,
        });
      }

      return {
        ok: true,
        updated: true,
        providerCount: snapshot.providers.length,
        fetchedAt,
      };
    } catch (err) {
      return {
        ok: false,
        updated: false,
        providerCount: existing?.snapshot.providers.length ?? 0,
        fetchedAt: existing?.fetchedAt ?? null,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
      inflightRefresh.delete(db);
    }
  })();

  inflightRefresh.set(db, task);
  return task;
}

function maybeTriggerBackgroundRefresh(
  store: LocalStore,
  cached: CachedModelsDevEntry | null,
  opts?: ModelsDevQueryOptions,
): void {
  if (opts?.autoRefresh === false) return;
  const now = opts?.now ?? new Date();
  if (isCacheFresh(cached, now)) return;
  void refreshModelsDevCache(store, {
    now,
    fetchImpl: opts?.fetchImpl,
    timeoutMs: opts?.timeoutMs,
    url: opts?.url,
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Built-in Preset Fallback & Merging
// ---------------------------------------------------------------------------

function builtinProviders(): LLMProvider[] {
  return LLM_PROVIDER_PRESETS.filter(
    (preset) => preset.id !== "custom" && preset.baseUrl.trim().length > 0,
  ).map((preset) => ({
    id: preset.id,
    name: preset.name,
    protocol: toUpstreamProtocol(preset.protocol),
    base_url: preset.baseUrl,
    base_urls: [preset.baseUrl],
  }));
}

function builtinOffersForPreset(providerId: string): LLMOffer[] {
  const preset = findProviderPreset(providerId);
  if (!preset || !preset.baseUrl.trim()) return [];
  const protocol = toUpstreamProtocol(preset.protocol);
  return preset.models.map((m) => ({
    model: m.id,
    name: m.label,
    protocol,
    base_url: preset.baseUrl,
  }));
}

/**
 * Returns the merged list of LLM providers (`GET /api/account/keys/llm/providers`):
 * - On cold start / empty cache: immediately returns the 7 built-in presets and schedules a
 *   non-blocking background refresh from `models.dev`.
 * - With cache: merges `models.dev` global providers with any missing built-in domestic/core
 *   presets (SiliconFlow, DashScope, DeepSeek, etc.) without duplicating identical IDs or base URLs.
 */
export function listDynamicLlmProviders(
  store: LocalStore,
  opts?: ModelsDevQueryOptions,
): LLMProvider[] {
  const cached = readModelsDevCache(store);
  maybeTriggerBackgroundRefresh(store, cached, opts);

  const presets = builtinProviders();
  if (!cached || cached.snapshot.providers.length === 0) {
    return presets;
  }

  const dynamic = cached.snapshot.providers;
  const seenIds = new Set(dynamic.map((p) => p.id.toLowerCase()));
  const seenUrls = new Set<string>();
  for (const p of dynamic) {
    if (p.base_url) seenUrls.add(normalizeUrlKey(p.base_url));
    for (const url of p.base_urls) {
      seenUrls.add(normalizeUrlKey(url));
    }
  }

  const supplemented: LLMProvider[] = [];
  for (const preset of presets) {
    const idTaken = seenIds.has(preset.id.toLowerCase());
    const urlTaken = preset.base_url !== null && seenUrls.has(normalizeUrlKey(preset.base_url));
    if (!idTaken && !urlTaken) {
      supplemented.push(preset);
    }
  }

  return [...supplemented, ...dynamic];
}

/**
 * Returns the selectable models (`LLMOffer[]`) for `providerId`
 * (`GET /api/account/keys/llm/providers/:provider/models`), preferring `models.dev` cache
 * (matching by ID or mapped preset base URL) and falling back to built-in presets offline.
 */
export function listDynamicProviderModels(
  store: LocalStore,
  providerId: string,
  opts?: ModelsDevQueryOptions,
): LLMOffer[] {
  const cached = readModelsDevCache(store);
  maybeTriggerBackgroundRefresh(store, cached, opts);

  const trimmedId = providerId.trim();
  if (!trimmedId) return [];

  if (cached) {
    const direct = cached.snapshot.offers[trimmedId];
    if (direct && direct.length > 0) {
      return direct;
    }

    // If caller passed a built-in preset ID (e.g. `dashscope` / `gemini` / `siliconflow`),
    // check whether a cached models.dev provider serves that same base URL.
    const preset = findProviderPreset(trimmedId);
    if (preset && preset.baseUrl.trim()) {
      const targetUrl = normalizeUrlKey(preset.baseUrl);
      const mappedProvider = cached.snapshot.providers.find(
        (p) =>
          (p.base_url !== null && normalizeUrlKey(p.base_url) === targetUrl) ||
          p.base_urls.some((u) => normalizeUrlKey(u) === targetUrl),
      );
      if (mappedProvider) {
        const mappedOffers = cached.snapshot.offers[mappedProvider.id];
        if (mappedOffers && mappedOffers.length > 0) {
          return mappedOffers;
        }
      }
    }
  }

  return builtinOffersForPreset(trimmedId);
}

// ---------------------------------------------------------------------------
// EffortHint Lookup (models.dev exact + loose match -> heuristic fallback)
// ---------------------------------------------------------------------------

function bareModelName(model: string): string {
  const lowered = model.toLowerCase();
  const slash = lowered.lastIndexOf("/");
  return slash >= 0 ? lowered.slice(slash + 1) : lowered;
}

function cutAt(name: string, sep: string): string {
  const idx = name.indexOf(sep);
  return (idx >= 0 ? name.slice(0, idx) : name).trim();
}

function dashedModelName(model: string): string {
  return bareModelName(model).replace(/\./g, "-");
}

function matchThinkingInProviders(
  thinkingMap: Record<string, Record<string, CompactThinking>>,
  providers: readonly string[],
  model: string,
): { provider: string; model: string; entry: CompactThinking } | null {
  for (const provider of providers) {
    const found = thinkingMap[provider]?.[model];
    if (found) return { provider, model, entry: found };
  }

  const bare = bareModelName(model);
  const untagged = cutAt(cutAt(bare, ":"), "(");
  const strategies: Array<[(s: string) => string, string]> = [
    [bareModelName, bare],
    [bareModelName, untagged],
    [dashedModelName, untagged.replace(/\./g, "-")],
  ];

  for (const [loosen, want] of strategies) {
    for (const provider of providers) {
      const listed = thinkingMap[provider];
      if (!listed) continue;
      const matchedNames = Object.keys(listed)
        .filter((name) => loosen(name) === want)
        .sort();
      if (matchedNames.length > 0) {
        const chosen = matchedNames[0];
        return { provider, model: chosen, entry: listed[chosen] };
      }
    }
  }

  return null;
}

function describeThinkingEntry(
  provider: string,
  model: string,
  entry: CompactThinking,
  protocol: string,
): EffortHint {
  const turnsOff =
    entry.efforts.includes("none") || (entry.switch && protocol === "anthropic")
      ? "by_effort"
      : entry.switch
        ? "by_switch"
        : null;
  return {
    provider,
    model,
    thinks: entry.thinks,
    efforts: entry.efforts.filter((e) => e !== "none"),
    turns_off: turnsOff,
  };
}

/** Looks up exact/loosened thinking metadata in a parsed models.dev snapshot. */
export function resolveEffortHintFromSnapshot(
  snapshot: ModelsDevSnapshot,
  protocol: string,
  baseUrl: string,
  rawModel: string,
): EffortHint | null {
  const model = rawModel.trim();
  if (!model) return null;

  const host = extractAnyHost(baseUrl);
  const hostProviders = host ? snapshot.hosts[host] : undefined;
  if (hostProviders && hostProviders.length > 0) {
    const matched = matchThinkingInProviders(snapshot.thinking, hostProviders, model);
    if (matched) {
      return describeThinkingEntry(matched.provider, matched.model, matched.entry, protocol);
    }
    // Host is known (e.g. openrouter.ai without its own thinking table); allow maker fallback for OpenRouter.
    if (host !== OPENROUTER_HOST) {
      return null;
    }
  }

  const slash = model.indexOf("/");
  const namedMaker = slash > 0 ? model.slice(0, slash).toLowerCase() : null;
  const makersOrdered = [...MAKERS].sort((a, b) => {
    const aFirst = a === namedMaker ? 0 : 1;
    const bFirst = b === namedMaker ? 0 : 1;
    return aFirst - bFirst;
  });

  const matched = matchThinkingInProviders(snapshot.thinking, makersOrdered, model);
  if (!matched) return null;
  return describeThinkingEntry(matched.provider, matched.model, matched.entry, protocol);
}

/** Heuristic fallback when models.dev cache is empty or does not list a model. */
export function describeHeuristicEffortHint(
  protocol: string,
  baseUrl: string,
  rawModel: string,
): EffortHint | null {
  const model = rawModel.trim();
  if (!model) return null;

  const isAnthropic = protocol === "anthropic";
  const bare = bareModelName(model);
  const matchedProvider = findProviderPresetByBaseUrl(baseUrl)?.id;
  const openAiEfforts: ReasoningEffort[] = isAnthropic
    ? ["low", "medium", "high"]
    : ["minimal", "low", "medium", "high"];

  if (/^claude-(sonnet|opus|haiku)-4/.test(bare)) {
    const efforts: ReasoningEffort[] = /opus-4[-.]6/.test(bare)
      ? ["low", "medium", "high", "max"]
      : ["low", "medium", "high"];
    return {
      provider: matchedProvider ?? "anthropic",
      model,
      thinks: true,
      efforts,
      turns_off: isAnthropic ? "by_effort" : "by_switch",
    };
  }

  if (/^(gpt-5|o1|o3|o4)/.test(bare)) {
    const turnsOff = /^gpt-5\.[1-9]/.test(bare) ? "by_effort" : null;
    const efforts: ReasoningEffort[] = /^gpt-5\.[2-9]/.test(bare)
      ? isAnthropic
        ? ["low", "medium", "high", "xhigh"]
        : ["minimal", "low", "medium", "high", "xhigh"]
      : openAiEfforts;
    return {
      provider: matchedProvider ?? "openai",
      model,
      thinks: true,
      efforts,
      turns_off: turnsOff,
    };
  }

  if (/^gpt-4(\.1|o)/.test(bare)) {
    return {
      provider: matchedProvider ?? "openai",
      model,
      thinks: false,
      efforts: [],
      turns_off: null,
    };
  }

  if (/^gemini-2\.5-flash/.test(bare)) {
    return {
      provider: matchedProvider ?? "gemini",
      model,
      thinks: true,
      efforts: openAiEfforts,
      turns_off: "by_effort",
    };
  }

  if (/^gemini-2\.5-pro/.test(bare)) {
    return {
      provider: matchedProvider ?? "gemini",
      model,
      thinks: true,
      efforts: openAiEfforts,
      turns_off: null,
    };
  }

  if (bare === "deepseek-reasoner" || bare.startsWith("deepseek-r1")) {
    return {
      provider: matchedProvider ?? "deepseek",
      model,
      thinks: true,
      efforts: [],
      turns_off: null,
    };
  }

  if (bare === "deepseek-chat" || bare.startsWith("deepseek-v3")) {
    return {
      provider: matchedProvider ?? "deepseek",
      model,
      thinks: false,
      efforts: [],
      turns_off: null,
    };
  }

  if (/^qwen3/.test(bare)) {
    return {
      provider: matchedProvider ?? "dashscope",
      model,
      thinks: true,
      efforts: [],
      turns_off: "by_switch",
    };
  }

  if (/^qwen-(plus|max|turbo)$/.test(bare)) {
    return {
      provider: matchedProvider ?? "dashscope",
      model,
      thinks: false,
      efforts: [],
      turns_off: null,
    };
  }

  return null;
}

/**
 * Describes how `model` at `baseUrl` thinks (`GET /api/account/keys/llm/efforts`):
 * prefers exact/loosened `models.dev` metadata from cache, falling back to heuristics.
 */
export function describeDynamicEffortHint(
  store: LocalStore,
  protocol: string,
  baseUrl: string,
  model: string,
  opts?: ModelsDevQueryOptions,
): EffortHint | null {
  const cached = readModelsDevCache(store);
  maybeTriggerBackgroundRefresh(store, cached, opts);

  if (cached) {
    const exact = resolveEffortHintFromSnapshot(cached.snapshot, protocol, baseUrl, model);
    if (exact) return exact;
  }

  return describeHeuristicEffortHint(protocol, baseUrl, model);
}
