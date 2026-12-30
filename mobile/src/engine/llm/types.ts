// Shared types for local direct LLM streaming clients and provider presets.

export type LlmProtocol = "openai" | "responses" | "anthropic";

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface LlmModelOption {
  id: string;
  label: string;
  recommended?: boolean;
}

export interface LlmProviderPreset {
  id: string;
  name: string;
  protocol: LlmProtocol;
  baseUrl: string;
  defaultModel: string;
  models: LlmModelOption[];
  placeholderKey: string;
  note?: string;
}

export interface LlmEndpointConfig {
  providerId: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoningEffort?: ReasoningEffort | null;
  extraBody?: Record<string, unknown> | null;
}

export interface LocalLlmSettings {
  /** Primary chat model (required to start chatting in Local mode). */
  chat: LlmEndpointConfig;
  /** Optional lightweight background model for titles / memory / fallback judge. */
  background?: LlmEndpointConfig | null;
  /** Optional external static resource source URL (`packs.json` / stands / audio base URL). */
  assetSourceUrl?: string | null;
  /** Optional per-character Fish Audio voice_id overrides. */
  voiceOverrides?: Record<string, string>;
}

export type LlmMessageRole = "system" | "user" | "assistant";

export interface LlmMessage {
  role: LlmMessageRole;
  content: string;
  /** Hint for Anthropic prompt caching (`cache_control: { type: "ephemeral" }`). */
  cache?: boolean;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export type LlmStreamEvent =
  | { type: "text"; text: string }
  | { type: "usage"; usage: LlmUsage };

export interface LlmStreamOptions {
  messages: LlmMessage[];
  signal?: AbortSignal;
  maxTokens?: number;
  temperature?: number;
  fetchImpl?: typeof fetch;
}

export class LlmClientError extends Error {
  readonly status: number;
  readonly code: "own_key" | "rate_limit" | "network" | "upstream";

  constructor(
    message: string,
    status: number,
    code: "own_key" | "rate_limit" | "network" | "upstream",
  ) {
    super(message);
    this.name = "LlmClientError";
    this.status = status;
    this.code = code;
  }
}
