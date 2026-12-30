// OpenAI-compatible Chat Completions streaming client and model listing for local direct mode.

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

type ByteStreamReader = {
  read(): Promise<{ value?: Uint8Array; done: boolean }>;
  cancel?(reason?: unknown): Promise<void>;
  releaseLock?(): void;
};

type ReadableByteStream = {
  getReader(): ByteStreamReader;
};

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

function extractUpstreamErrorMessage(rawBody: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown } | string;
      message?: unknown;
      detail?: unknown;
    };
    const candidate =
      (typeof parsed.error === "object" && parsed.error !== null
        ? parsed.error.message
        : parsed.error) ??
      parsed.detail ??
      parsed.message;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().slice(0, 300);
    }
  } catch {
    // Not JSON; fall back to plain text below.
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
  const detail = extractUpstreamErrorMessage(rawBody);
  if (status >= 400 && status < 500) {
    return new LlmClientError(
      detail ? `模型接口拒绝了请求（${status}）：${detail}` : `模型接口拒绝了请求（${status}）`,
      422,
      "own_key",
      status,
    );
  }
  return new LlmClientError(
    detail ? `模型服务暂时不可用（${status}）：${detail}` : `模型服务暂时不可用（${status}）`,
    502,
    "upstream",
    status,
  );
}

function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (isPlainObject(raw)) {
    return raw;
  }
  if (typeof raw !== "string") {
    return {};
  }
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isPlainObject(parsed)) return parsed;
  } catch {
    // Ignore malformed tool JSON arguments and default to empty object.
  }
  return {};
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
  extraContent?: Record<string, unknown>;
}

function flushPendingToolCalls(pending: Map<number, PendingToolCall>): LlmStreamEvent[] {
  if (pending.size === 0) return [];
  const sorted = Array.from(pending.entries()).sort((a, b) => a[0] - b[0]);
  const out: LlmStreamEvent[] = [];
  for (const [index, entry] of sorted) {
    if (!entry.name) continue;
    const call: LlmToolCall = {
      id: entry.id || `call_${index}`,
      name: entry.name,
      arguments: parseToolArguments(entry.arguments),
      ...(entry.extraContent ? { extraContent: entry.extraContent } : {}),
    };
    out.push({ type: "tool_call", call });
  }
  return out;
}

function serializeOpenAiMessage(m: LlmMessage): Record<string, unknown> {
  if (m.role === "tool") {
    const out: Record<string, unknown> = {
      role: "tool",
      tool_call_id: m.toolCallId ?? "",
      content: m.content,
    };
    if (m.name) out.name = m.name;
    return out;
  }
  if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
    const out: Record<string, unknown> = {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
        },
        ...(call.extraContent ? { extra_content: call.extraContent } : {}),
      })),
    };
    if (m.reasoningContent) {
      out.reasoning_content = m.reasoningContent;
    }
    return out;
  }
  return { role: m.role, content: m.content };
}

function serializeResponsesInput(messages: readonly LlmMessage[]): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: m.toolCallId ?? "",
        output: m.content,
      });
      continue;
    }
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      if (m.content) {
        items.push({ role: "assistant", content: m.content });
      }
      for (const call of m.toolCalls) {
        items.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
        });
      }
      continue;
    }
    items.push({ role: m.role, content: m.content });
  }
  return items;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deep-merges an optional `extra_body` JSON object into a request payload without mutating
 * either input, matching upstream `backend/src/eidolon/llm/__init__.py:merge_extra_body`.
 */
export function mergeExtraBody(
  body: Record<string, unknown>,
  extra: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!extra) return body;
  const merged: Record<string, unknown> = { ...body };
  for (const [key, value] of Object.entries(extra)) {
    const existing = merged[key];
    if (isPlainObject(value) && isPlainObject(existing)) {
      merged[key] = mergeExtraBody(existing, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function buildChatUrl(baseUrl: string): string {
  const checked = normalizeLlmBaseUrl(baseUrl);
  if (!checked.ok) {
    throw new LlmClientError(checked.reason, 422, "own_key");
  }
  return checked.url.endsWith("/chat/completions")
    ? checked.url
    : `${checked.url}/chat/completions`;
}

function buildResponsesUrl(baseUrl: string): string {
  const checked = normalizeLlmBaseUrl(baseUrl);
  if (!checked.ok) {
    throw new LlmClientError(checked.reason, 422, "own_key");
  }
  if (checked.url.endsWith("/responses")) {
    return checked.url;
  }
  const root = checked.url.endsWith("/chat/completions")
    ? checked.url.slice(0, -"/chat/completions".length)
    : checked.url;
  return `${root}/responses`;
}

function buildModelsUrl(baseUrl: string): string {
  const checked = normalizeLlmBaseUrl(baseUrl);
  if (!checked.ok) {
    throw new LlmClientError(checked.reason, 422, "own_key");
  }
  let root = checked.url;
  if (root.endsWith("/chat/completions")) {
    root = root.slice(0, -"/chat/completions".length);
  } else if (root.endsWith("/responses")) {
    root = root.slice(0, -"/responses".length);
  }
  return root.endsWith("/models") ? root : `${root}/models`;
}

function extractSseData(frame: string): string {
  return frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => (line.startsWith("data: ") ? line.slice(6) : line.slice(5)))
    .join("\n")
    .trim();
}

function parseUsage(raw: unknown): LlmUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_cache_hit_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown };
  };
  const inputTokens = typeof u.prompt_tokens === "number" ? u.prompt_tokens : 0;
  const outputTokens = typeof u.completion_tokens === "number" ? u.completion_tokens : 0;
  const cached =
    typeof u.prompt_tokens_details?.cached_tokens === "number"
      ? u.prompt_tokens_details.cached_tokens
      : typeof u.prompt_cache_hit_tokens === "number"
        ? u.prompt_cache_hit_tokens
        : undefined;
  if (inputTokens === 0 && outputTokens === 0 && cached === undefined) {
    return undefined;
  }
  return cached !== undefined
    ? { inputTokens, outputTokens, cachedInputTokens: cached }
    : { inputTokens, outputTokens };
}

function parseOpenAiSseFrame(
  data: string,
  pendingToolCalls: Map<number, PendingToolCall>,
): {
  done: boolean;
  events: LlmStreamEvent[];
} {
  if (!data) return { done: false, events: [] };
  if (data === "[DONE]") return { done: true, events: [] };

  let parsed: {
    error?: { message?: unknown; code?: unknown; type?: unknown } | string;
    choices?: Array<{
      delta?: {
        content?: unknown;
        tool_calls?: Array<{
          index?: unknown;
          id?: unknown;
          function?: { name?: unknown; arguments?: unknown };
          extra_content?: unknown;
        }>;
      };
    }>;
    usage?: unknown;
  };
  try {
    parsed = JSON.parse(data);
  } catch {
    return { done: false, events: [] };
  }

  if (parsed.error) {
    const msg =
      typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed.error.message === "string"
          ? parsed.error.message
          : "模型流式返回错误";
    const errType = typeof parsed.error === "object" ? String(parsed.error.type ?? "") : "";
    if (/rate_limit|quota/i.test(errType) || /rate limit/i.test(msg)) {
      throw new LlmClientError("API 触发限流，请稍后再试", 429, "rate_limit");
    }
    throw new LlmClientError(msg, 502, "upstream");
  }

  const events: LlmStreamEvent[] = [];
  const delta = parsed.choices?.[0]?.delta;
  const content = delta?.content;
  if (typeof content === "string" && content.length > 0) {
    events.push({ type: "text", text: content });
  }
  if (Array.isArray(delta?.tool_calls)) {
    for (const fragment of delta.tool_calls) {
      const idx = typeof fragment.index === "number" ? fragment.index : 0;
      let existing = pendingToolCalls.get(idx);
      if (!existing) {
        existing = { id: "", name: "", arguments: "" };
        pendingToolCalls.set(idx, existing);
      }
      if (typeof fragment.id === "string" && fragment.id) {
        existing.id = fragment.id;
      }
      const fn = fragment.function;
      if (fn) {
        if (typeof fn.name === "string" && fn.name) {
          existing.name = fn.name;
        }
        if (typeof fn.arguments === "string") {
          existing.arguments += fn.arguments;
        } else if (isPlainObject(fn.arguments)) {
          existing.arguments += JSON.stringify(fn.arguments);
        }
      }
      if (isPlainObject(fragment.extra_content)) {
        existing.extraContent = fragment.extra_content;
      }
    }
  }
  const usage = parseUsage(parsed.usage);
  if (usage) {
    events.push({ type: "usage", usage });
  }
  return { done: false, events };
}

/**
 * Streams chat completions from an OpenAI-compatible endpoint using SSE + `IncrementalUtf8Decoder`.
 */
export async function* streamOpenAiChat(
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

  const url = buildChatUrl(config.baseUrl);
  const fetchFn = await resolveFetch(opts.fetchImpl);

  const basePayload: Record<string, unknown> = {
    model,
    messages: opts.messages.map(serializeOpenAiMessage),
    stream: true,
  };
  if (opts.maxTokens !== undefined) basePayload.max_tokens = opts.maxTokens;
  if (opts.temperature !== undefined) basePayload.temperature = opts.temperature;
  if (config.reasoningEffort && config.reasoningEffort !== "none") {
    basePayload.reasoning_effort = config.reasoningEffort;
  }
  if (opts.tools && opts.tools.length > 0) {
    basePayload.tools = opts.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    if (opts.toolChoice) {
      basePayload.tool_choice = opts.toolChoice;
    }
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
    authorization: `Bearer ${apiKey}`,
  };

  const sendRequest = async (includeStreamOptions: boolean): Promise<Response> => {
    const rawBody = includeStreamOptions
      ? { ...basePayload, stream_options: { include_usage: true } }
      : basePayload;
    const body = mergeExtraBody(rawBody, config.extraBody);
    try {
      return await fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        signal: opts.signal,
      });
    } catch (err) {
      if (isAbortError(err, opts.signal)) throw err;
      throw new LlmClientError(
        "无法连接到大语言模型服务，请检查网络或接口地址",
        502,
        "network",
      );
    }
  };

  let res = await sendRequest(true);
  if (res.status === 400) {
    const errText = await res.text().catch(() => "");
    if (/stream_options|include_usage/i.test(errText)) {
      res = await sendRequest(false);
    } else {
      throw mapHttpStatusToError(res.status, errText);
    }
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
      choices?: Array<{
        message?: {
          content?: unknown;
          tool_calls?: Array<{
            id?: unknown;
            function?: { name?: unknown; arguments?: unknown };
            extra_content?: unknown;
          }>;
        };
      }>;
      usage?: unknown;
      error?: { message?: unknown; code?: unknown };
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (parsed.error && typeof parsed.error === "object") {
      const msg =
        typeof parsed.error.message === "string" && parsed.error.message.trim()
          ? parsed.error.message.trim()
          : "大语言模型服务返回错误";
      throw new LlmClientError(msg, 502, "upstream");
    }
    const msg = parsed.choices?.[0]?.message;
    const text = msg?.content;
    if (typeof text === "string" && text.length > 0) {
      yield { type: "text", text };
    }
    if (Array.isArray(msg?.tool_calls)) {
      for (let idx = 0; idx < msg.tool_calls.length; idx += 1) {
        const rawCall = msg.tool_calls[idx];
        const name = typeof rawCall.function?.name === "string" ? rawCall.function.name : "";
        if (!name) continue;
        yield {
          type: "tool_call",
          call: {
            id: typeof rawCall.id === "string" && rawCall.id ? rawCall.id : `call_${idx}`,
            name,
            arguments: parseToolArguments(rawCall.function?.arguments),
            ...(isPlainObject(rawCall.extra_content)
              ? { extraContent: rawCall.extra_content }
              : {}),
          },
        };
      }
    }
    const usage = parseUsage(parsed.usage);
    if (usage) yield { type: "usage", usage };
    return;
  }

  const reader = body.getReader();
  const decoder = new IncrementalUtf8Decoder();
  const pendingToolCalls = new Map<number, PendingToolCall>();
  let buffer = "";
  let streamEnded = false;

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
        const { done: isDone, events } = parseOpenAiSseFrame(
          extractSseData(frame),
          pendingToolCalls,
        );
        for (const ev of events) yield ev;
        if (isDone) {
          streamEnded = true;
          break;
        }
      }
      if (streamEnded) break;
    }

    if (!streamEnded) {
      buffer = buffer.replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const { done: isDone, events } = parseOpenAiSseFrame(
          extractSseData(frame),
          pendingToolCalls,
        );
        for (const ev of events) yield ev;
        if (isDone) {
          streamEnded = true;
          break;
        }
      }
    }

    if (!streamEnded && buffer.trim()) {
      const { events } = parseOpenAiSseFrame(
        extractSseData(buffer.trimEnd()),
        pendingToolCalls,
      );
      for (const ev of events) yield ev;
    }

    for (const ev of flushPendingToolCalls(pendingToolCalls)) {
      yield ev;
    }
  } finally {
    try {
      await reader.cancel?.();
    } catch {
      // Ignore cancel failures on already-closed or aborted streams.
    }
    try {
      reader.releaseLock?.();
    } catch {
      // Ignore releaseLock failures.
    }
  }
}

function parseResponsesUsage(raw: unknown): LlmUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as {
    input_tokens?: unknown;
    output_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown };
  };
  const inputTokens = typeof u.input_tokens === "number" ? u.input_tokens : 0;
  const outputTokens = typeof u.output_tokens === "number" ? u.output_tokens : 0;
  const cached =
    typeof u.input_tokens_details?.cached_tokens === "number"
      ? u.input_tokens_details.cached_tokens
      : undefined;
  if (inputTokens === 0 && outputTokens === 0 && cached === undefined) {
    return undefined;
  }
  return cached !== undefined
    ? { inputTokens, outputTokens, cachedInputTokens: cached }
    : { inputTokens, outputTokens };
}

function parseResponsesSseFrame(
  data: string,
  pendingToolCalls: Map<number, PendingToolCall>,
): {
  done: boolean;
  events: LlmStreamEvent[];
} {
  if (!data) return { done: false, events: [] };
  if (data === "[DONE]") return { done: true, events: [] };

  let parsed: {
    type?: unknown;
    delta?: unknown;
    output_index?: unknown;
    item?: {
      type?: unknown;
      call_id?: unknown;
      name?: unknown;
      arguments?: unknown;
    };
    message?: unknown;
    error?: { message?: unknown; type?: unknown } | string;
    response?: {
      error?: { message?: unknown; type?: unknown } | string;
      usage?: unknown;
    };
  };
  try {
    parsed = JSON.parse(data);
  } catch {
    return { done: false, events: [] };
  }

  const kind = typeof parsed.type === "string" ? parsed.type : "";
  if (kind === "error") {
    const errObj = parsed.error;
    const msg =
      typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message.trim()
        : typeof errObj === "string"
          ? errObj
          : typeof errObj?.message === "string"
            ? errObj.message
            : "模型流式返回错误";
    if (/rate limit/i.test(msg)) {
      throw new LlmClientError("API 触发限流，请稍后再试", 429, "rate_limit");
    }
    throw new LlmClientError(msg, 502, "upstream");
  }

  if (kind === "response.failed") {
    const errObj = parsed.response?.error;
    const msg =
      typeof errObj === "string"
        ? errObj
        : typeof errObj?.message === "string"
          ? errObj.message
          : "模型生成失败";
    throw new LlmClientError(msg, 502, "upstream");
  }

  const events: LlmStreamEvent[] = [];
  if (kind === "response.output_text.delta" && typeof parsed.delta === "string" && parsed.delta.length > 0) {
    events.push({ type: "text", text: parsed.delta });
  } else if (kind === "response.output_item.added" || kind === "response.output_item.done") {
    const item = parsed.item;
    if (item && item.type === "function_call") {
      const idx =
        typeof parsed.output_index === "number" ? parsed.output_index : pendingToolCalls.size;
      let existing = pendingToolCalls.get(idx);
      if (!existing) {
        existing = { id: "", name: "", arguments: "" };
        pendingToolCalls.set(idx, existing);
      }
      if (typeof item.call_id === "string" && item.call_id) {
        existing.id = item.call_id;
      }
      if (typeof item.name === "string" && item.name) {
        existing.name = item.name;
      }
      if (typeof item.arguments === "string" && item.arguments) {
        existing.arguments = item.arguments;
      }
    }
  } else if (kind === "response.function_call_arguments.delta") {
    const idx = typeof parsed.output_index === "number" ? parsed.output_index : -1;
    const existing = pendingToolCalls.get(idx);
    if (existing && typeof parsed.delta === "string") {
      existing.arguments += parsed.delta;
    }
  }
  if (kind === "response.completed" || kind === "response.incomplete") {
    const usage = parseResponsesUsage(parsed.response?.usage);
    if (usage) events.push({ type: "usage", usage });
    return { done: true, events };
  }
  return { done: false, events };
}

/**
 * Streams completions from an OpenAI Responses API (`/responses`) endpoint, matching
 * `backend/src/eidolon/llm/responses.py`.
 */
export async function* streamOpenAiResponses(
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

  const url = buildResponsesUrl(config.baseUrl);
  const fetchFn = await resolveFetch(opts.fetchImpl);

  let firstNonSystem = opts.messages.findIndex((m) => m.role !== "system");
  if (firstNonSystem < 0) firstNonSystem = opts.messages.length;
  const openingSystem = opts.messages.slice(0, firstNonSystem);
  const restMessages = opts.messages.slice(firstNonSystem);

  const basePayload: Record<string, unknown> = {
    model,
    stream: true,
    store: false,
    input: serializeResponsesInput(restMessages),
  };
  const instructions = openingSystem
    .map((m) => m.content)
    .filter((c) => c.length > 0)
    .join("\n\n");
  if (instructions) {
    basePayload.instructions = instructions;
  }
  if (opts.maxTokens !== undefined) {
    basePayload.max_output_tokens = Math.max(16, opts.maxTokens);
  }
  if (opts.temperature !== undefined) {
    basePayload.temperature = opts.temperature;
  }
  if (config.reasoningEffort) {
    basePayload.reasoning = { effort: config.reasoningEffort };
  }
  if (opts.tools && opts.tools.length > 0) {
    basePayload.tools = opts.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
    if (opts.toolChoice) {
      basePayload.tool_choice = opts.toolChoice;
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
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      credentials: "omit",
      cache: "no-store",
      signal: opts.signal,
    });
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    throw new LlmClientError(
      "无法连接到大语言模型服务，请检查网络或接口地址",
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
      output_text?: unknown;
      output?: Array<{
        type?: unknown;
        call_id?: unknown;
        name?: unknown;
        arguments?: unknown;
        content?: Array<{ type?: unknown; text?: unknown }>;
      }>;
      usage?: unknown;
      error?: { message?: unknown } | string;
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (parsed.error) {
      const msg =
        typeof parsed.error === "string"
          ? parsed.error
          : typeof parsed.error.message === "string" && parsed.error.message.trim()
            ? parsed.error.message.trim()
            : "大语言模型服务返回错误";
      throw new LlmClientError(msg, 502, "upstream");
    }
    if (typeof parsed.output_text === "string" && parsed.output_text.length > 0) {
      yield { type: "text", text: parsed.output_text };
    } else if (Array.isArray(parsed.output)) {
      for (const item of parsed.output) {
        for (const block of item.content ?? []) {
          if (block.type === "output_text" && typeof block.text === "string" && block.text.length > 0) {
            yield { type: "text", text: block.text };
          }
        }
      }
    }
    if (Array.isArray(parsed.output)) {
      for (let idx = 0; idx < parsed.output.length; idx += 1) {
        const item = parsed.output[idx];
        if (item.type === "function_call" && typeof item.name === "string" && item.name) {
          yield {
            type: "tool_call",
            call: {
              id: typeof item.call_id === "string" && item.call_id ? item.call_id : `call_${idx}`,
              name: item.name,
              arguments: parseToolArguments(item.arguments),
            },
          };
        }
      }
    }
    const usage = parseResponsesUsage(parsed.usage);
    if (usage) yield { type: "usage", usage };
    return;
  }

  const reader = body.getReader();
  const decoder = new IncrementalUtf8Decoder();
  const pendingToolCalls = new Map<number, PendingToolCall>();
  let buffer = "";
  let streamEnded = false;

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
        const { done: isDone, events } = parseResponsesSseFrame(
          extractSseData(frame),
          pendingToolCalls,
        );
        for (const ev of events) yield ev;
        if (isDone) {
          streamEnded = true;
          break;
        }
      }
      if (streamEnded) break;
    }

    if (!streamEnded) {
      buffer = buffer.replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const { done: isDone, events } = parseResponsesSseFrame(
          extractSseData(frame),
          pendingToolCalls,
        );
        for (const ev of events) yield ev;
        if (isDone) {
          streamEnded = true;
          break;
        }
      }
    }

    if (!streamEnded && buffer.trim()) {
      const { events } = parseResponsesSseFrame(
        extractSseData(buffer.trimEnd()),
        pendingToolCalls,
      );
      for (const ev of events) yield ev;
    }

    for (const ev of flushPendingToolCalls(pendingToolCalls)) {
      yield ev;
    }
  } finally {
    try {
      await reader.cancel?.();
    } catch {
      // Ignore cancel failures on already-closed or aborted streams.
    }
    try {
      reader.releaseLock?.();
    } catch {
      // Ignore releaseLock failures.
    }
  }
}

/** Lists available model IDs from an OpenAI-compatible `/models` endpoint. */
export async function listOpenAiModels(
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
        authorization: `Bearer ${trimmedKey}`,
        accept: "application/json",
      },
      credentials: "omit",
      cache: "no-store",
      signal,
    });
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    throw new LlmClientError("无法连接到模型服务，请检查网络或接口地址", 502, "network");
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
