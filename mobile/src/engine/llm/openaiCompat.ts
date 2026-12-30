// OpenAI-compatible Chat Completions streaming client and model listing for local direct mode.

import { normalizeLlmBaseUrl } from "@mobile/engine/llm/presets";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmStreamEvent,
  type LlmStreamOptions,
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
    return new LlmClientError("API Key 无效或权限不足，请检查设置", 422, "own_key");
  }
  if (status === 429) {
    return new LlmClientError("API 触发限流，请稍后再试", 429, "rate_limit");
  }
  const detail = extractUpstreamErrorMessage(rawBody);
  if (status >= 400 && status < 500) {
    return new LlmClientError(
      detail ? `模型接口拒绝了请求（${status}）：${detail}` : `模型接口拒绝了请求（${status}）`,
      422,
      "own_key",
    );
  }
  return new LlmClientError(
    detail ? `模型服务暂时不可用（${status}）：${detail}` : `模型服务暂时不可用（${status}）`,
    502,
    "upstream",
  );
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

function buildModelsUrl(baseUrl: string): string {
  const checked = normalizeLlmBaseUrl(baseUrl);
  if (!checked.ok) {
    throw new LlmClientError(checked.reason, 422, "own_key");
  }
  const root = checked.url.endsWith("/chat/completions")
    ? checked.url.slice(0, -"/chat/completions".length)
    : checked.url;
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

function parseOpenAiSseFrame(data: string): {
  done: boolean;
  events: LlmStreamEvent[];
} {
  if (!data) return { done: false, events: [] };
  if (data === "[DONE]") return { done: true, events: [] };

  let parsed: {
    error?: { message?: unknown; code?: unknown; type?: unknown } | string;
    choices?: Array<{ delta?: { content?: unknown } }>;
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
  const content = parsed.choices?.[0]?.delta?.content;
  if (typeof content === "string" && content.length > 0) {
    events.push({ type: "text", text: content });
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
    messages: opts.messages.map((m) => ({ role: m.role, content: m.content })),
    stream: true,
  };
  if (opts.maxTokens !== undefined) basePayload.max_tokens = opts.maxTokens;
  if (opts.temperature !== undefined) basePayload.temperature = opts.temperature;
  if (config.reasoningEffort && config.reasoningEffort !== "none") {
    basePayload.reasoning_effort = config.reasoningEffort;
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
    authorization: `Bearer ${apiKey}`,
  };

  const sendRequest = async (includeStreamOptions: boolean): Promise<Response> => {
    const body = includeStreamOptions
      ? { ...basePayload, stream_options: { include_usage: true } }
      : basePayload;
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
      choices?: Array<{ message?: { content?: unknown } }>;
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
    const text = parsed.choices?.[0]?.message?.content;
    if (typeof text === "string" && text.length > 0) {
      yield { type: "text", text };
    }
    const usage = parseUsage(parsed.usage);
    if (usage) yield { type: "usage", usage };
    return;
  }

  const reader = body.getReader();
  const decoder = new IncrementalUtf8Decoder();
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
        const { done: isDone, events } = parseOpenAiSseFrame(extractSseData(frame));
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
        const { done: isDone, events } = parseOpenAiSseFrame(extractSseData(frame));
        for (const ev of events) yield ev;
        if (isDone) {
          streamEnded = true;
          break;
        }
      }
    }

    if (!streamEnded && buffer.trim()) {
      const { events } = parseOpenAiSseFrame(extractSseData(buffer.trimEnd()));
      for (const ev of events) yield ev;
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
