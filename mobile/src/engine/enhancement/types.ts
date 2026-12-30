// Configuration types for optional local enhancement services
// (judge model, embedding model, and rerank model).

export const JUDGE_PROVIDERS = [
  "jev",
  "cloudflare",
  "bailian",
  "gemini",
  "openai-compat",
] as const;

export type JudgeProvider = (typeof JUDGE_PROVIDERS)[number];

export const JUDGE_BAILIAN_REGIONS = ["beijing", "singapore"] as const;
export type JudgeBailianRegion = (typeof JUDGE_BAILIAN_REGIONS)[number];

export const JUDGE_OPENAI_PROTOCOLS = ["chat-completions", "anthropic"] as const;
export type JudgeOpenAiProtocol = (typeof JUDGE_OPENAI_PROTOCOLS)[number];

export interface LocalJudgeConfig {
  provider: JudgeProvider;
  apiKey: string;
  /** Optional base URL override for jev / openai-compat / gemini. */
  baseUrl?: string;
  /** Model identifier for jev / cloudflare / bailian / gemini / openai-compat. */
  model?: string;
  /** Required for cloudflare Workers AI. */
  accountId?: string;
  /** Required for bailian (DashScope). */
  workspaceId?: string;
  /** Optional region for bailian, defaults to "beijing". */
  region?: JudgeBailianRegion;
  /** Optional wire protocol for openai-compat, defaults to "chat-completions". */
  protocol?: JudgeOpenAiProtocol;
}

export const EMBEDDING_PROVIDERS = ["siliconflow", "gemini", "openai-compat"] as const;
export type EmbeddingProvider = (typeof EMBEDDING_PROVIDERS)[number];

export interface LocalEmbeddingConfig {
  provider: EmbeddingProvider;
  apiKey: string;
  baseUrl?: string;
  /** Defaults to "Qwen/Qwen3-Embedding-0.6B" or "gemini-embedding-2". */
  model: string;
  /** Optional output dimensionality (Gemini defaults to 1536). */
  dimensions?: number;
}

export const RERANK_PROVIDERS = ["siliconflow", "openai-compat"] as const;
export type RerankProvider = (typeof RERANK_PROVIDERS)[number];

export interface LocalRerankConfig {
  provider: RerankProvider;
  /** May be omitted when `reuseEmbeddingKey` is true; runtime falls back to `embedding.apiKey`. */
  apiKey?: string;
  reuseEmbeddingKey?: boolean;
  baseUrl?: string;
  /** Defaults to "Qwen/Qwen3-Reranker-0.6B". */
  model: string;
}

export interface LocalEnhancementKeys {
  judge?: LocalJudgeConfig;
  embedding?: LocalEmbeddingConfig;
  rerank?: LocalRerankConfig;
}
