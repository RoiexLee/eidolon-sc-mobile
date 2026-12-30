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

export type LlmMessageRole = "system" | "user" | "assistant" | "tool";

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Optional provider-specific metadata (e.g. Gemini `extra_content` thought signature). */
  extraContent?: Record<string, unknown>;
}

export interface LlmMessage {
  role: LlmMessageRole;
  content: string;
  /** Hint for Anthropic prompt caching (`cache_control: { type: "ephemeral" }`). */
  cache?: boolean;
  /** Tool calls issued by an `assistant` message. */
  toolCalls?: readonly LlmToolCall[];
  /** Tool call ID this `tool` message responds to (when `role === "tool"`). */
  toolCallId?: string;
  /** Tool name associated with a `role === "tool"` response. */
  name?: string;
  /** Optional provider reasoning content carried back alongside `toolCalls`. */
  reasoningContent?: string;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export type LlmStreamEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: LlmToolCall }
  | { type: "usage"; usage: LlmUsage };

export interface LlmStreamOptions {
  messages: LlmMessage[];
  tools?: readonly LlmToolDefinition[];
  toolChoice?: "auto" | "none";
  signal?: AbortSignal;
  maxTokens?: number;
  temperature?: number;
  fetchImpl?: typeof fetch;
}

export type LlmChatRequest = LlmStreamOptions;

export class LlmClientError extends Error {
  readonly status: number;
  readonly code: "own_key" | "rate_limit" | "network" | "upstream";
  /** Original upstream HTTP status code when available (e.g. 400 vs 401 vs 422). */
  readonly httpStatus?: number;

  constructor(
    message: string,
    status: number,
    code: "own_key" | "rate_limit" | "network" | "upstream",
    httpStatus?: number,
  ) {
    super(message);
    this.name = "LlmClientError";
    this.status = status;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}
