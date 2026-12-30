// Anthropic Messages API streaming client and model listing for local direct mode.

import { mergeExtraBody } from "@mobile/engine/llm/openaiCompat";
import { normalizeLlmBaseUrl } from "@mobile/engine/llm/presets";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmMessage,
  type LlmStreamEvent,
  type LlmStreamOptions,
  type LlmToolCall,
  type LlmUsage,
} from "@mobile/engine/llm/types";
import { IncrementalUtf8Decoder } from "@mobile/runtime/utf8Stream";

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 2048;

type ByteStreamReader = {
  read(): Promise<{ value?: Uint8Array; done: boolean }>;
  cancel?(reason?: unknown): Promise<void>;
  releaseLock?(): void;
};

type ReadableByteStream = {
  getReader(): ByteStreamReader;
};

type AnthropicSystemBlock = {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
};

type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

type AnthropicChatMessage = {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
};

interface PendingAnthropicToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  json: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAnthropicToolInput(
  rawJson: string,
  fallbackInput: Record<string, unknown>,
): Record<string, unknown> {
  const trimmed = rawJson.trim();
  if (!trimmed) return fallbackInput;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isPlainRecord(parsed)) return parsed;
  } catch {
    // Fall back to initial block input if partial JSON is invalid.
  }
  return fallbackInput;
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

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function extractAnthropicErrorMessage(rawBody: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown; type?: unknown } | string;
      message?: unknown;
    };
    const candidate =
      (typeof parsed.error === "object" && parsed.error !== null
        ? parsed.error.message
        : parsed.error) ?? parsed.message;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().slice(0, 300);
    }
  } catch {
    // Non-JSON error body.
  }
  return trimmed.slice(0, 300);
}

function mapHttpStatusToError(status: number, rawBody: string): LlmClientError {
  if (status === 401 || status === 403) {
    return new LlmClientError("API Key 无效或权限不足，请检查设置", 422, "own_key", status);
  }
  if (status === 429) {
    return new LlmClientError("API 触发限流，请稍后再试", 429, "rate_limit", status);
  }
  const detail = extractAnthropicErrorMessage(rawBody);
  if (status >= 400 && status < 500) {
    return new LlmClientError(
      detail ? `Anthropic 接口拒绝了请求（${status}）：${detail}` : `Anthropic 接口拒绝了请求（${status}）`,
      422,
      "own_key",
      status,
    );
  }
  return new LlmClientError(
    detail ? `Anthropic 服务暂时不可用（${status}）：${detail}` : `Anthropic 服务暂时不可用（${status}）`,
    502,
    "upstream",
    status,
  );
}

function buildMessagesUrl(baseUrl: string): string {
  const checked = normalizeLlmBaseUrl(baseUrl);
  if (!checked.ok) {
    throw new LlmClientError(checked.reason, 422, "own_key");
  }
  return checked.url.endsWith("/messages") ? checked.url : `${checked.url}/messages`;
}

function buildModelsUrl(baseUrl: string): string {
  const checked = normalizeLlmBaseUrl(baseUrl);
  if (!checked.ok) {
    throw new LlmClientError(checked.reason, 422, "own_key");
  }
  const root = checked.url.endsWith("/messages")
    ? checked.url.slice(0, -"/messages".length)
    : checked.url;
  return root.endsWith("/models") ? root : `${root}/models`;
}

function toContentBlocks(content: string | AnthropicContentBlock[]): AnthropicContentBlock[] {
  if (Array.isArray(content)) return content;
  return content ? [{ type: "text", text: content }] : [];
}

/**
 * Splits `LlmMessage[]` into Anthropic `system` content blocks (preserving prompt-cache hints)
 * and strictly alternating `user` / `assistant` messages (merging consecutive same-role entries
 * and formatting tool calls / tool results into Anthropic content blocks).
 */
function prepareAnthropicMessages(input: readonly LlmMessage[]): {
  system: AnthropicSystemBlock[];
  messages: AnthropicChatMessage[];
} {
  const system: AnthropicSystemBlock[] = [];
  const merged: AnthropicChatMessage[] = [];

  for (const msg of input) {
    if (msg.role === "system") {
      if (!msg.content) continue;
      const block: AnthropicSystemBlock = { type: "text", text: msg.content };
      if (msg.cache) {
        block.cache_control = { type: "ephemeral" };
      }
      system.push(block);
      continue;
    }

    if (msg.role === "tool") {
      const toolBlock: AnthropicContentBlock = {
        type: "tool_result",
        tool_use_id: msg.toolCallId ?? "",
        content: msg.content,
      };
      const last = merged[merged.length - 1];
      if (last && last.role === "user") {
        last.content = [...toContentBlocks(last.content), toolBlock];
      } else {
        merged.push({ role: "user", content: [toolBlock] });
      }
      continue;
    }

    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      const blocks: AnthropicContentBlock[] = [];
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      for (const call of msg.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: call.arguments ?? {},
        });
      }
      const last = merged[merged.length - 1];
      if (last && last.role === "assistant") {
        last.content = [...toContentBlocks(last.content), ...blocks];
      } else {
        merged.push({ role: "assistant", content: blocks });
      }
      continue;
    }

    const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
    const last = merged[merged.length - 1];
    if (last && last.role === role) {
      if (typeof last.content === "string") {
        last.content = last.content ? `${last.content}\n\n${msg.content}` : msg.content;
      } else if (msg.content) {
        last.content = [...last.content, { type: "text", text: msg.content }];
      }
    } else {
      merged.push({ role, content: msg.content });
    }
  }

  if (merged.length === 0) {
    merged.push({ role: "user", content: "Hi" });
  } else if (merged[0].role !== "user") {
    merged.unshift({ role: "user", content: "（继续）" });
  }

  return { system, messages: merged };
}

function parseSseFrame(frame: string): { event: string | null; data: string } {
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
    }
  }
  return { event, data: dataLines.join("\n").trim() };
}

/**
 * Streams a reply from an Anthropic Messages API endpoint with prompt caching and usage parsing.
 */
export async function* streamAnthropicChat(
  config: LlmEndpointConfig,
  opts: LlmStreamOptions,
): AsyncGenerator<LlmStreamEvent> {
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new LlmClientError("请先在设置中填写大语言模型 API Key", 422, "own_key");
  }
  const model = config.model.trim();
  if (!model) {
    throw new LlmClientError("请先在设置中选择或填写模型名称", 422, "own_key");
  }

  const url = buildMessagesUrl(config.baseUrl);
  const fetchFn = await resolveFetch(opts.fetchImpl);
  const { system, messages } = prepareAnthropicMessages(opts.messages);

  const basePayload: Record<string, unknown> = {
    model,
    max_tokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    messages,
  };
  if (system.length > 0) basePayload.system = system;
  if (opts.temperature !== undefined) basePayload.temperature = opts.temperature;
  if (config.reasoningEffort === "none") {
    basePayload.thinking = { type: "disabled" };
  } else if (config.reasoningEffort) {
    basePayload.thinking = { type: "adaptive", display: "omitted" };
    basePayload.output_config = { effort: config.reasoningEffort };
  }
  if (opts.tools && opts.tools.length > 0) {
    basePayload.tools = opts.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
    if (opts.toolChoice === "none") {
      basePayload.tool_choice = { type: "none" };
    } else if (opts.toolChoice === "auto") {
      basePayload.tool_choice = { type: "auto" };
    }
  }
  const payload = mergeExtraBody(basePayload, config.extraBody);

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify(payload),
      credentials: "omit",
      cache: "no-store",
      signal: opts.signal,
    });
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    throw new LlmClientError(
      "无法连接到 Anthropic 服务，请检查网络或接口地址",
      502,
      "network",
    );
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw mapHttpStatusToError(res.status, errText);
  }

  const contentType = res.headers?.get("content-type") ?? "";
  const body = res.body as unknown as ReadableByteStream | null | undefined;
  if (contentType.includes("application/json") || !body || typeof body.getReader !== "function") {
    const raw = await res.text().catch(() => "");
    let parsed: {
      type?: string;
      error?: { type?: string; message?: string };
      content?: Array<{
        type?: string;
        text?: unknown;
        id?: unknown;
        name?: unknown;
        input?: unknown;
      }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (parsed.type === "error" || parsed.error) {
      const errType = parsed.error?.type ?? "";
      const errMsg = parsed.error?.message ?? "Anthropic 服务返回错误";
      if (errType === "authentication_error" || errType === "permission_error") {
        throw new LlmClientError("API Key 无效或权限不足，请检查设置", 422, "own_key");
      }
      if (errType === "rate_limit_error") {
        throw new LlmClientError("API 触发限流，请稍后再试", 429, "rate_limit");
      }
      throw new LlmClientError(errMsg, 502, "upstream");
    }
    let toolIdx = 0;
    for (const block of parsed.content ?? []) {
      if (block.type === "text" && typeof block.text === "string" && block.text) {
        yield { type: "text", text: block.text };
      } else if (block.type === "tool_use" && typeof block.name === "string" && block.name) {
        const call: LlmToolCall = {
          id: typeof block.id === "string" && block.id ? block.id : `call_${toolIdx}`,
          name: block.name,
          arguments: isPlainRecord(block.input) ? block.input : {},
        };
        toolIdx += 1;
        yield { type: "tool_call", call };
      }
    }
    if (parsed.usage) {
      const inputTokens =
        (parsed.usage.input_tokens ?? 0) +
        (parsed.usage.cache_creation_input_tokens ?? 0) +
        (parsed.usage.cache_read_input_tokens ?? 0);
      const outputTokens = parsed.usage.output_tokens ?? 0;
      const cached = parsed.usage.cache_read_input_tokens;
      yield {
        type: "usage",
        usage:
          typeof cached === "number"
            ? { inputTokens, outputTokens, cachedInputTokens: cached }
            : { inputTokens, outputTokens },
      };
    }
    return;
  }

  const reader = body.getReader();
  const decoder = new IncrementalUtf8Decoder();
  const pendingToolCalls = new Map<number, PendingAnthropicToolCall>();
  let buffer = "";
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens: number | undefined;

  const handleFrame = (frame: string): LlmStreamEvent[] => {
    const { event, data } = parseSseFrame(frame);
    if (!data) return [];

    let parsed: {
      type?: string;
      index?: unknown;
      content_block?: {
        type?: unknown;
        id?: unknown;
        name?: unknown;
        input?: unknown;
      };
      message?: {
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
      delta?: { type?: string; text?: unknown; partial_json?: unknown };
      usage?: { input_tokens?: number; output_tokens?: number };
      error?: { type?: string; message?: string };
    };
    try {
      parsed = JSON.parse(data);
    } catch {
      return [];
    }

    const kind = parsed.type ?? event;
    if (kind === "error") {
      const errType = parsed.error?.type ?? "";
      const errMsg = parsed.error?.message ?? "Anthropic 流式返回错误";
      if (errType === "authentication_error" || errType === "permission_error") {
        throw new LlmClientError("API Key 无效或权限不足，请检查设置", 422, "own_key");
      }
      if (errType === "rate_limit_error") {
        throw new LlmClientError("API 触发限流，请稍后再试", 429, "rate_limit");
      }
      throw new LlmClientError(errMsg, 502, "upstream");
    }

    if (kind === "message_start" && parsed.message?.usage) {
      const u = parsed.message.usage;
      hasUsage = true;
      inputTokens =
        (u.input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0);
      if (typeof u.output_tokens === "number") {
        outputTokens = u.output_tokens;
      }
      if (typeof u.cache_read_input_tokens === "number") {
        cachedInputTokens = u.cache_read_input_tokens;
      }
      return [];
    }

    if (kind === "content_block_start" && parsed.content_block?.type === "tool_use") {
      const idx = typeof parsed.index === "number" ? parsed.index : pendingToolCalls.size;
      pendingToolCalls.set(idx, {
        id: typeof parsed.content_block.id === "string" ? parsed.content_block.id : "",
        name: typeof parsed.content_block.name === "string" ? parsed.content_block.name : "",
        input: isPlainRecord(parsed.content_block.input) ? parsed.content_block.input : {},
        json: "",
      });
      return [];
    }

    if (kind === "content_block_delta") {
      if (
        parsed.delta?.type === "text_delta" &&
        typeof parsed.delta.text === "string" &&
        parsed.delta.text.length > 0
      ) {
        return [{ type: "text", text: parsed.delta.text }];
      }
      if (
        parsed.delta?.type === "input_json_delta" &&
        typeof parsed.delta.partial_json === "string"
      ) {
        const idx = typeof parsed.index === "number" ? parsed.index : -1;
        const call = pendingToolCalls.get(idx);
        if (call) {
          call.json += parsed.delta.partial_json;
        }
      }
      return [];
    }

    if (kind === "message_delta" && parsed.usage) {
      hasUsage = true;
      if (typeof parsed.usage.output_tokens === "number") {
        outputTokens = parsed.usage.output_tokens;
      }
      if (typeof parsed.usage.input_tokens === "number") {
        inputTokens = parsed.usage.input_tokens;
      }
      return [];
    }

    return [];
  };

  try {
    for (;;) {
      let readResult: { value?: Uint8Array; done: boolean };
      try {
        readResult = await reader.read();
      } catch (err) {
        if (isAbortError(err, opts.signal)) throw err;
        throw new LlmClientError("模型响应流意外中断，请重试", 502, "network");
      }

      const { value, done } = readResult;
      if (done) {
        buffer += decoder.decode(new Uint8Array(0), true);
        break;
      }
      if (value && value.byteLength > 0) {
        buffer += decoder.decode(value, false);
      }

      buffer = buffer.replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const ev of handleFrame(frame)) yield ev;
      }
    }

    buffer = buffer.replace(/\r\n/g, "\n");
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      for (const ev of handleFrame(frame)) yield ev;
    }

    if (buffer.trim()) {
      for (const ev of handleFrame(buffer.trimEnd())) yield ev;
    }

    if (pendingToolCalls.size > 0) {
      const sorted = Array.from(pendingToolCalls.entries()).sort((a, b) => a[0] - b[0]);
      for (const [index, entry] of sorted) {
        if (!entry.name) continue;
        yield {
          type: "tool_call",
          call: {
            id: entry.id || `call_${index}`,
            name: entry.name,
            arguments: parseAnthropicToolInput(entry.json, entry.input),
          },
        };
      }
    }

    if (hasUsage) {
      const usage: LlmUsage =
        cachedInputTokens !== undefined
          ? { inputTokens, outputTokens, cachedInputTokens }
          : { inputTokens, outputTokens };
      yield { type: "usage", usage };
    }
  } finally {
    try {
      await reader.cancel?.();
    } catch {
      // Ignore cancel failures on closed/aborted streams.
    }
    try {
      reader.releaseLock?.();
    } catch {
      // Ignore releaseLock failures.
    }
  }
}

/** Lists available model IDs from an Anthropic `/models` endpoint. */
export async function listAnthropicModels(
  baseUrl: string,
  apiKey: string,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<string[]> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new LlmClientError("请先填写 API Key", 422, "own_key");
  }
  const url = buildModelsUrl(baseUrl);
  const fetchFn = await resolveFetch(fetchImpl);

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: {
        "x-api-key": trimmedKey,
        "anthropic-version": ANTHROPIC_VERSION,
        accept: "application/json",
      },
      credentials: "omit",
      cache: "no-store",
      signal,
    });
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    throw new LlmClientError("无法连接到 Anthropic 服务，请检查网络或接口地址", 502, "network");
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw mapHttpStatusToError(res.status, errText);
  }

  const body = (await res.json().catch(() => null)) as {
    data?: Array<{ id?: unknown }>;
  } | null;
  if (!body || !Array.isArray(body.data)) {
    return [];
  }

  const unique = new Set<string>();
  for (const item of body.data) {
    if (typeof item?.id === "string" && item.id.trim()) {
      unique.add(item.id.trim());
    }
  }
  return Array.from(unique).sort((a, b) => a.localeCompare(b));
}
