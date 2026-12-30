import { describe, expect, it, vi } from "vitest";

import { listAnthropicModels, streamAnthropicChat } from "@mobile/engine/llm/anthropic";
import {
  completeLlmChat,
  listLlmModels,
  streamLlmChat,
  testLlmConnection,
} from "@mobile/engine/llm/client";
import {
  listOpenAiModels,
  streamOpenAiChat,
  streamOpenAiResponses,
} from "@mobile/engine/llm/openaiCompat";
import {
  findProviderPreset,
  LLM_PROVIDER_PRESETS,
  normalizeLlmBaseUrl,
} from "@mobile/engine/llm/presets";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmStreamEvent,
  type LlmToolDefinition,
} from "@mobile/engine/llm/types";

const encoder = new TextEncoder();

function makeChunkedResponse(
  chunks: Uint8Array[],
  opts: {
    status?: number;
    contentType?: string;
    onCancel?: () => void;
    onRelease?: () => void;
  } = {},
): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      opts.onCancel?.();
    },
  });

  if (opts.onRelease) {
    const origGetReader = stream.getReader.bind(stream);
    stream.getReader = ((...args: unknown[]) => {
      const reader = (origGetReader as (...a: unknown[]) => ReadableStreamDefaultReader<Uint8Array>)(
        ...args,
      );
      const origRelease = reader.releaseLock.bind(reader);
      reader.releaseLock = () => {
        opts.onRelease?.();
        origRelease();
      };
      return reader;
    }) as typeof stream.getReader;
  }

  return new Response(stream as unknown as BodyInit, {
    status: opts.status ?? 200,
    headers: { "content-type": opts.contentType ?? "text/event-stream" },
  });
}

function splitBytes(text: string, size: number): Uint8Array[] {
  const bytes = encoder.encode(text);
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) {
    out.push(bytes.subarray(i, i + size));
  }
  return out;
}

describe("llm presets & baseUrl normalization", () => {
  it("contains all 8 required provider presets with expected ids and protocols", () => {
    const ids = LLM_PROVIDER_PRESETS.map((p) => p.id);
    expect(ids).toEqual([
      "deepseek",
      "openai",
      "anthropic",
      "gemini",
      "openrouter",
      "siliconflow",
      "dashscope",
      "custom",
    ]);

    expect(findProviderPreset("deepseek")?.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(findProviderPreset("deepseek")?.defaultModel).toBe("deepseek-chat");
    expect(findProviderPreset("anthropic")?.protocol).toBe("anthropic");
    expect(findProviderPreset("anthropic")?.defaultModel).toBe("claude-sonnet-4-5");
    expect(findProviderPreset("gemini")?.baseUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai",
    );
    expect(findProviderPreset("dashscope")?.baseUrl).toBe(
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
    );
    expect(findProviderPreset("custom")?.baseUrl).toBe("");
    expect(findProviderPreset("nonexistent")).toBeUndefined();
  });

  it("normalizes trailing slashes and enforces HTTPS on public hosts while allowing LAN/loopback/Tailscale HTTP", () => {
    expect(normalizeLlmBaseUrl("https://api.deepseek.com/v1///")).toEqual({
      ok: true,
      url: "https://api.deepseek.com/v1",
    });
    expect(normalizeLlmBaseUrl("api.openai.com/v1/")).toEqual({
      ok: true,
      url: "https://api.openai.com/v1",
    });
    expect(normalizeLlmBaseUrl("http://localhost:11434/v1/")).toEqual({
      ok: true,
      url: "http://localhost:11434/v1",
    });
    expect(normalizeLlmBaseUrl("http://127.0.0.1:8000/v1")).toEqual({
      ok: true,
      url: "http://127.0.0.1:8000/v1",
    });
    expect(normalizeLlmBaseUrl("http://192.168.1.50:11434/v1")).toEqual({
      ok: true,
      url: "http://192.168.1.50:11434/v1",
    });
    expect(normalizeLlmBaseUrl("http://10.0.0.5:8080/v1")).toEqual({
      ok: true,
      url: "http://10.0.0.5:8080/v1",
    });
    expect(normalizeLlmBaseUrl("http://172.16.5.2:8080/v1")).toEqual({
      ok: true,
      url: "http://172.16.5.2:8080/v1",
    });
    expect(normalizeLlmBaseUrl("http://100.64.10.20:8080/v1")).toEqual({
      ok: true,
      url: "http://100.64.10.20:8080/v1",
    });

    // Reject public cleartext HTTP, out-of-range Tailscale, empty, and dangerous schemes.
    expect(normalizeLlmBaseUrl("http://api.deepseek.com/v1").ok).toBe(false);
    expect(normalizeLlmBaseUrl("http://100.128.0.1:8080/v1").ok).toBe(false);
    expect(normalizeLlmBaseUrl("   ").ok).toBe(false);
    expect(normalizeLlmBaseUrl("javascript:alert(1)").ok).toBe(false);
    expect(normalizeLlmBaseUrl("ftp://example.com/v1").ok).toBe(false);
  });
});

describe("openaiCompat streaming & model listing", () => {
  const baseConfig: LlmEndpointConfig = {
    providerId: "deepseek",
    protocol: "openai",
    baseUrl: "https://api.deepseek.com/v1/",
    apiKey: "sk-test-12345678",
    model: "deepseek-chat",
    reasoningEffort: "medium",
  };

  it("streams UTF-8 multi-byte SSE chunks, emits text & usage, and sends reasoning_effort", async () => {
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "<ja>おはよう🌸" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "</ja><zh>早上好，制作人！</zh>" } }] })}\n\n`,
      `data: ${JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 34,
          prompt_cache_hit_tokens: 80,
        },
      })}\n\n`,
      `data: [DONE]\n\n`,
    ].join("");

    let released = false;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.deepseek.com/v1/chat/completions");
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer sk-test-12345678");
      const body = JSON.parse(String(init?.body));
      expect(body.stream).toBe(true);
      expect(body.stream_options).toEqual({ include_usage: true });
      expect(body.reasoning_effort).toBe("medium");
      // Split into 2-byte chunks to break 3-byte CJK and 4-byte emoji mid-sequence.
      return makeChunkedResponse(splitBytes(sse, 2), {
        onRelease: () => {
          released = true;
        },
      });
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of streamOpenAiChat(baseConfig, {
      messages: [
        { role: "system", content: "你是真乃" },
        { role: "user", content: "早安" },
      ],
      fetchImpl: fetchMock as unknown as typeof fetch,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "text", text: "<ja>おはよう🌸" },
      { type: "text", text: "</ja><zh>早上好，制作人！" + "</zh>" },
      {
        type: "usage",
        usage: { inputTokens: 120, outputTokens: 34, cachedInputTokens: 80 },
      },
    ]);
    expect(released).toBe(true);
  });

  it("retries once without stream_options when provider rejects it with HTTP 400", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: "Unsupported parameter: stream_options" } }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        makeChunkedResponse(
          splitBytes(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`,
            8,
          ),
        ),
      );

    const res = await completeLlmChat(
      { ...baseConfig, reasoningEffort: "none" },
      {
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    );

    expect(res.text).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(firstBody.stream_options).toEqual({ include_usage: true });
    expect(firstBody.reasoning_effort).toBeUndefined();
    expect(secondBody.stream_options).toBeUndefined();
  });

  it("maps 401/403 to 422 own_key and 429 to 429 rate_limit", async () => {
    const fetch401 = vi.fn(async () => new Response("Unauthorized", { status: 401 }));
    await expect(
      completeLlmChat(baseConfig, {
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: fetch401 as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: "LlmClientError",
      status: 422,
      code: "own_key",
      message: "API Key 无效或权限不足，请检查设置",
    });

    const fetch429 = vi.fn(async () => new Response("Too Many Requests", { status: 429 }));
    await expect(
      completeLlmChat(baseConfig, {
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: fetch429 as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: "LlmClientError",
      status: 429,
      code: "rate_limit",
      message: "API 触发限流，请稍后再试",
    });
  });

  it("cancels and releases reader when consumer exits early", async () => {
    let cancelled = false;
    let released = false;
    const chunks = [
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "one" } }] })}\n\n`),
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "two" } }] })}\n\n`),
    ];
    const fetchMock = vi.fn(async () =>
      makeChunkedResponse(chunks, {
        onCancel: () => {
          cancelled = true;
        },
        onRelease: () => {
          released = true;
        },
      }),
    );

    for await (const ev of streamOpenAiChat(baseConfig, {
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: fetchMock as unknown as typeof fetch,
    })) {
      expect(ev).toEqual({ type: "text", text: "one" });
      break;
    }

    expect(cancelled).toBe(true);
    expect(released).toBe(true);
  });

  it("propagates AbortError cleanly without wrapping it as LlmClientError", async () => {
    const controller = new AbortController();
    const abortErr = Object.assign(new Error("The operation was aborted."), {
      name: "AbortError",
    });
    const fetchMock = vi.fn(async () => {
      controller.abort();
      throw abortErr;
    });

    await expect(
      completeLlmChat(baseConfig, {
        messages: [{ role: "user", content: "hi" }],
        signal: controller.signal,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("lists and sorts OpenAI models", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://api.deepseek.com/v1/models");
      return new Response(
        JSON.stringify({
          data: [{ id: "deepseek-reasoner" }, { id: "deepseek-chat" }, { id: "deepseek-chat" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const models = await listOpenAiModels(
      "https://api.deepseek.com/v1/",
      "sk-test-12345678",
      fetchMock as unknown as typeof fetch,
    );
    expect(models).toEqual(["deepseek-chat", "deepseek-reasoner"]);
  });
});

describe("anthropic streaming & model listing", () => {
  const anthropicConfig: LlmEndpointConfig = {
    providerId: "anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    apiKey: "sk-ant-test-1234",
    model: "claude-sonnet-4-5",
  };

  it("formats system cache_control, merges consecutive roles, and parses Anthropic SSE events", async () => {
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 50,
            cache_creation_input_tokens: 20,
            cache_read_input_tokens: 100,
          },
        },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "<ja>こんにちは</ja>" },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "<zh>你好</zh>" },
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        usage: { output_tokens: 42 },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("sk-ant-test-1234");
      expect(headers["anthropic-version"]).toBe("2023-06-01");
      const body = JSON.parse(String(init?.body));
      expect(body.max_tokens).toBe(2048);
      expect(body.system).toEqual([
        { type: "text", text: "稳定角色设定", cache_control: { type: "ephemeral" } },
        { type: "text", text: "当前时间" },
      ]);
      expect(body.messages).toEqual([
        { role: "user", content: "第一句\n\n第二句" },
        { role: "assistant", content: "回复" },
        { role: "user", content: "第三句" },
      ]);
      return makeChunkedResponse(splitBytes(sse, 3));
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of streamAnthropicChat(anthropicConfig, {
      messages: [
        { role: "system", content: "稳定角色设定", cache: true },
        { role: "user", content: "第一句" },
        { role: "user", content: "第二句" },
        { role: "assistant", content: "回复" },
        { role: "system", content: "当前时间" },
        { role: "user", content: "第三句" },
      ],
      fetchImpl: fetchMock as unknown as typeof fetch,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "text", text: "<ja>こんにちは</ja>" },
      { type: "text", text: "<zh>你好</zh>" },
      {
        type: "usage",
        usage: { inputTokens: 170, outputTokens: 42, cachedInputTokens: 100 },
      },
    ]);
  });

  it("maps Anthropic HTTP 403 and SSE error events properly", async () => {
    const fetch403 = vi.fn(async () => new Response("Forbidden", { status: 403 }));
    await expect(
      completeLlmChat(anthropicConfig, {
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: fetch403 as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 422, code: "own_key" });

    const errSse = `event: error\ndata: ${JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "too fast" },
    })}\n\n`;
    const fetchErrEvent = vi.fn(async () => makeChunkedResponse(splitBytes(errSse, 16)));
    await expect(
      completeLlmChat(anthropicConfig, {
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: fetchErrEvent as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 429, code: "rate_limit" });
  });

  it("lists Anthropic models and cancels reader on early exit with custom proxy baseUrl", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://api.anthropic.com/v1/models");
      return new Response(
        JSON.stringify({
          data: [{ id: "claude-sonnet-4-5" }, { id: "claude-haiku-4-5" }],
        }),
        { status: 200 },
      );
    });

    const models = await listAnthropicModels(
      "https://api.anthropic.com/v1",
      "sk-ant-test-1234",
      fetchMock as unknown as typeof fetch,
    );
    expect(models).toEqual(["claude-haiku-4-5", "claude-sonnet-4-5"]);

    let cancelled = false;
    let released = false;
    const proxyFetch = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://proxy.example.com/claude/messages");
      const chunks = [
        encoder.encode(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: "first" },
          })}\n\n`,
        ),
        encoder.encode(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: "second" },
          })}\n\n`,
        ),
      ];
      return makeChunkedResponse(chunks, {
        onCancel: () => {
          cancelled = true;
        },
        onRelease: () => {
          released = true;
        },
      });
    });

    for await (const ev of streamAnthropicChat(
      { ...anthropicConfig, baseUrl: "https://proxy.example.com/claude/" },
      {
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: proxyFetch as unknown as typeof fetch,
      },
    )) {
      expect(ev).toEqual({ type: "text", text: "first" });
      break;
    }

    expect(cancelled).toBe(true);
    expect(released).toBe(true);
  });
});

describe("unified client facade", () => {
  it("dispatches streamLlmChat, testLlmConnection, and listLlmModels by protocol", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/messages")) {
        const body = JSON.parse(String(init?.body));
        expect(body.max_tokens).toBe(1);
        expect(body.messages).toEqual([{ role: "user", content: "Hi" }]);
        return makeChunkedResponse(
          splitBytes(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              delta: { type: "text_delta", text: "!" },
            })}\n\n`,
            12,
          ),
        );
      }
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }] }), {
        status: 200,
      });
    });

    const cfg: LlmEndpointConfig = {
      providerId: "anthropic",
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com/v1/",
      apiKey: "sk-ant-12345678",
      model: "claude-sonnet-4-5",
    };

    const probe = await testLlmConnection(cfg, fetchMock as unknown as typeof fetch);
    expect(probe.ok).toBe(true);
    expect(probe.baseUrl).toBe("https://api.anthropic.com/v1");
    expect(probe.model).toBe("claude-sonnet-4-5");
    expect(probe.latencyMs).toBeGreaterThanOrEqual(0);

    const models = await listLlmModels(
      "anthropic",
      cfg.baseUrl,
      cfg.apiKey,
      fetchMock as unknown as typeof fetch,
    );
    expect(models).toEqual(["claude-sonnet-4-5"]);

    expect(() =>
      streamLlmChat({ ...cfg, apiKey: "" }, { messages: [{ role: "user", content: "hi" }] }),
    ).toThrow(LlmClientError);
  });
});

describe("lightweight tool calling across OpenAI / Responses / Anthropic", () => {
  const sampleTools: LlmToolDefinition[] = [
    {
      name: "look_up_weather",
      description: "查看今天天气",
      parameters: { type: "object", properties: {} },
    },
  ];

  it("serializes tools, tool_calls, and tool role messages and parses streamed tool_call chunks in OpenAI Chat Completions", async () => {
    const sse = [
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_w1",
                  type: "function",
                  function: { name: "look_up_weather", arguments: '{"city":' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: '"tokyo"}' },
                  extra_content: { google: { thought_signature: "sig-1" } },
                },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: [DONE]\n\n`,
    ].join("");

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.tools).toEqual([
        {
          type: "function",
          function: {
            name: "look_up_weather",
            description: "查看今天天气",
            parameters: { type: "object", properties: {} },
          },
        },
      ]);
      expect(body.tool_choice).toBe("auto");
      expect(body.messages[1]).toEqual({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_prev",
            type: "function",
            function: { name: "look_up_weather", arguments: "{}" },
          },
        ],
      });
      expect(body.messages[2]).toEqual({
        role: "tool",
        tool_call_id: "call_prev",
        name: "look_up_weather",
        content: "晴，22°C",
      });
      return makeChunkedResponse(splitBytes(sse, 11));
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of streamOpenAiChat(
      {
        providerId: "openai",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-tool-test",
        model: "gpt-4.1-mini",
      },
      {
        messages: [
          { role: "user", content: "外面天气怎么样" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_prev", name: "look_up_weather", arguments: {} }],
          },
          {
            role: "tool",
            toolCallId: "call_prev",
            name: "look_up_weather",
            content: "晴，22°C",
          },
        ],
        tools: sampleTools,
        toolChoice: "auto",
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      {
        type: "tool_call",
        call: {
          id: "call_w1",
          name: "look_up_weather",
          arguments: { city: "tokyo" },
          extraContent: { google: { thought_signature: "sig-1" } },
        },
      },
    ]);
  });

  it("preserves upstream httpStatus 400 vs 401 on LlmClientError", async () => {
    const fetch400 = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "tools not supported" } }), { status: 400 }),
    );
    await expect(
      completeLlmChat(
        {
          providerId: "custom",
          protocol: "openai",
          baseUrl: "https://relay.example.com/v1",
          apiKey: "sk-test",
          model: "custom-model",
        },
        {
          messages: [{ role: "user", content: "hi" }],
          tools: sampleTools,
          fetchImpl: fetch400 as unknown as typeof fetch,
        },
      ),
    ).rejects.toMatchObject({ status: 422, code: "own_key", httpStatus: 400 });
  });

  it("serializes and streams function_call / function_call_output in OpenAI Responses API", async () => {
    const sse = [
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", call_id: "fc_1", name: "look_up_weather", arguments: "" },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "response.function_call_arguments.delta",
        output_index: 0,
        delta: '{"unit":"c"}',
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "response.completed",
        response: { usage: { input_tokens: 40, output_tokens: 12 } },
      })}\n\n`,
    ].join("");

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.openai.com/v1/responses");
      const body = JSON.parse(String(init?.body));
      expect(body.tools).toEqual([
        {
          type: "function",
          name: "look_up_weather",
          description: "查看今天天气",
          parameters: { type: "object", properties: {} },
        },
      ]);
      expect(body.input).toEqual([
        { role: "user", content: "天气呢" },
        { type: "function_call", call_id: "fc_0", name: "look_up_weather", arguments: "{}" },
        { type: "function_call_output", call_id: "fc_0", output: "晴" },
      ]);
      return makeChunkedResponse(splitBytes(sse, 17));
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of streamOpenAiResponses(
      {
        providerId: "openai",
        protocol: "responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-resp-test",
        model: "gpt-5",
      },
      {
        messages: [
          { role: "system", content: "系统设定" },
          { role: "user", content: "天气呢" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "fc_0", name: "look_up_weather", arguments: {} }],
          },
          { role: "tool", toolCallId: "fc_0", name: "look_up_weather", content: "晴" },
        ],
        tools: sampleTools,
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "usage", usage: { inputTokens: 40, outputTokens: 12 } },
      {
        type: "tool_call",
        call: { id: "fc_1", name: "look_up_weather", arguments: { unit: "c" } },
      },
    ]);
  });

  it("serializes Anthropic tool_use / tool_result blocks and parses streamed input_json_delta", async () => {
    const sse = [
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_1", name: "look_up_weather", input: {} },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"scope":' },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '"today"}' },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.tools).toEqual([
        {
          name: "look_up_weather",
          description: "查看今天天气",
          input_schema: { type: "object", properties: {} },
        },
      ]);
      expect(body.tool_choice).toEqual({ type: "auto" });
      expect(body.messages).toEqual([
        { role: "user", content: "今天冷吗" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_0", name: "look_up_weather", input: {} }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_0", content: "多云，18°C" }],
        },
      ]);
      return makeChunkedResponse(splitBytes(sse, 13));
    });

    const events: LlmStreamEvent[] = [];
    for await (const ev of streamAnthropicChat(
      {
        providerId: "anthropic",
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant-tools",
        model: "claude-sonnet-4-5",
      },
      {
        messages: [
          { role: "user", content: "今天冷吗" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "toolu_0", name: "look_up_weather", arguments: {} }],
          },
          {
            role: "tool",
            toolCallId: "toolu_0",
            name: "look_up_weather",
            content: "多云，18°C",
          },
        ],
        tools: sampleTools,
        toolChoice: "auto",
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      {
        type: "tool_call",
        call: { id: "toolu_1", name: "look_up_weather", arguments: { scope: "today" } },
      },
    ]);
  });
});
