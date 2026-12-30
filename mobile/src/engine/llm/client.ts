// Unified local LLM client facade dispatching between OpenAI-compatible and Anthropic protocols.

import { listAnthropicModels, streamAnthropicChat } from "@mobile/engine/llm/anthropic";
import {
  listOpenAiModels,
  streamOpenAiChat,
  streamOpenAiResponses,
} from "@mobile/engine/llm/openaiCompat";
import { normalizeLlmBaseUrl } from "@mobile/engine/llm/presets";
import {
  LlmClientError,
  type LlmChatRequest,
  type LlmEndpointConfig,
  type LlmProtocol,
  type LlmStreamEvent,
  type LlmStreamOptions,
  type LlmToolCall,
  type LlmToolDefinition,
  type LlmUsage,
} from "@mobile/engine/llm/types";

export type { LlmChatRequest, LlmToolCall, LlmToolDefinition };

function validateConfig(config: LlmEndpointConfig): { baseUrl: string; model: string } {
  const checked = normalizeLlmBaseUrl(config.baseUrl);
  if (!checked.ok) {
    throw new LlmClientError(checked.reason, 422, "own_key");
  }
  if (!config.apiKey.trim()) {
    throw new LlmClientError("请先在设置中填写大语言模型 API Key", 422, "own_key");
  }
  const model = config.model.trim();
  if (!model) {
    throw new LlmClientError("请先在设置中选择或填写模型名称", 422, "own_key");
  }
  return { baseUrl: checked.url, model };
}

export function streamLlmChat(
  config: LlmEndpointConfig,
  opts: LlmStreamOptions,
): AsyncGenerator<LlmStreamEvent> {
  validateConfig(config);
  if (config.protocol === "anthropic") {
    return streamAnthropicChat(config, opts);
  }
  if (config.protocol === "responses") {
    return streamOpenAiResponses(config, opts);
  }
  return streamOpenAiChat(config, opts);
}

export async function completeLlmChat(
  config: LlmEndpointConfig,
  opts: LlmStreamOptions,
): Promise<{ text: string; usage?: LlmUsage }> {
  let text = "";
  let usage: LlmUsage | undefined;
  for await (const event of streamLlmChat(config, opts)) {
    if (event.type === "text") {
      text += event.text;
    } else if (event.type === "usage") {
      usage = event.usage;
    }
  }
  return usage ? { text, usage } : { text };
}

const PROBE_TIMEOUT_MS = 20_000;

function createTimeoutController(parentSignal?: AbortSignal, timeoutMs = PROBE_TIMEOUT_MS): {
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

export async function testLlmConnection(
  config: LlmEndpointConfig,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; baseUrl: string; model: string; latencyMs: number }> {
  const { baseUrl, model } = validateConfig(config);
  const start = Date.now();
  const { controller, didTimeout, cleanup } = createTimeoutController(signal);
  const stream = streamLlmChat(
    { ...config, baseUrl, model },
    {
      messages: [{ role: "user", content: "Hi" }],
      maxTokens: config.protocol === "responses" ? 16 : 1,
      fetchImpl,
      signal: controller.signal,
    },
  );
  try {
    // Consume the minimal probe response until completion (or first error).
    for await (const _event of stream) {
      // Streaming probe succeeded.
    }
  } catch (err) {
    if (didTimeout()) {
      throw new LlmClientError("连接测试超时，请检查网络或接口地址", 504, "network");
    }
    throw err;
  } finally {
    cleanup();
    await stream.return?.(undefined).catch(() => {});
  }
  return {
    ok: true,
    baseUrl,
    model,
    latencyMs: Math.max(0, Date.now() - start),
  };
}

export async function listLlmModels(
  protocol: LlmProtocol,
  baseUrl: string,
  apiKey: string,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<string[]> {
  const { controller, didTimeout, cleanup } = createTimeoutController(signal);
  try {
    if (protocol === "anthropic") {
      return await listAnthropicModels(baseUrl, apiKey, fetchImpl, controller.signal);
    }
    return await listOpenAiModels(baseUrl, apiKey, fetchImpl, controller.signal);
  } catch (err) {
    if (didTimeout()) {
      throw new LlmClientError("拉取模型列表超时，请检查网络或直接手动输入模型 ID", 504, "network");
    }
    throw err;
  } finally {
    cleanup();
  }
}
