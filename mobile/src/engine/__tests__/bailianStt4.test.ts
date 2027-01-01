import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Recorded } from "@/lib/api";
import {
  BAILIAN_CONTEXT_MODELS,
  BAILIAN_MODEL_PARAMETERS,
  BAILIAN_STT_MODEL,
  BAILIAN_STT_MODELS,
  buildBailianContextTurnFromReply,
  connectLocalStt,
  DEFAULT_BAILIAN_STT_MODEL,
  extractRecentBailianContextTurns,
  formatBailianContext,
  MAX_CONTEXT_TURN_CHARS,
  MAX_CONTEXT_TURNS,
  MAX_CONTEXT_USER_CHARS,
  type BailianContextTurn,
} from "@mobile/engine/voice/sttClient";

class MockWebSocket {
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readonly protocols: unknown;
  readonly options: { headers?: Record<string, string> } | undefined;
  readonly sent: Array<string | ArrayBuffer> = [];
  readyState = 0;

  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number }) => void) | null = null;

  constructor(
    url: string,
    protocols?: unknown,
    options?: { headers?: Record<string, string> },
  ) {
    this.url = url;
    this.protocols = protocols;
    this.options = options;
    MockWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }

  emitError(message = "socket error"): void {
    this.onerror?.({ message });
  }
}

function parseJsonSentFrames(ws: MockWebSocket): Array<Record<string, unknown>> {
  return ws.sent
    .filter((item): item is string => typeof item === "string")
    .map((raw) => JSON.parse(raw) as Record<string, unknown>);
}

describe("Bailian qwen-audio-4-asr-streaming upgrade & dynamic dialogue context", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults to qwen-audio-4-asr-streaming while keeping 3.1 backward compatibility and model-specific params", () => {
    expect(DEFAULT_BAILIAN_STT_MODEL).toBe("qwen-audio-4-asr-streaming");
    expect(BAILIAN_STT_MODEL).toBe("qwen-audio-4-asr-streaming");
    expect(BAILIAN_STT_MODELS).toEqual([
      "qwen-audio-4-asr-streaming",
      "qwen-audio-3.1-asr-flash-streaming",
    ]);
    expect(BAILIAN_MODEL_PARAMETERS["qwen-audio-4-asr-streaming"]).toEqual({
      intermediate_result_enabled: true,
    });
    expect(BAILIAN_MODEL_PARAMETERS["qwen-audio-3.1-asr-flash-streaming"]).toBeUndefined();
    expect(BAILIAN_CONTEXT_MODELS.has("qwen-audio-4-asr-streaming")).toBe(true);
    expect(BAILIAN_CONTEXT_MODELS.has("qwen-audio-3.1-asr-flash-streaming")).toBe(false);
  });

  it("formats context turns matching upstream truncation, whitespace collapsing, empty filtering, and 5-turn sliding cap", () => {
    expect(MAX_CONTEXT_TURNS).toBe(5);
    expect(MAX_CONTEXT_TURN_CHARS).toBe(400);
    expect(MAX_CONTEXT_USER_CHARS).toBe(200);

    // Filters blank user turns, collapses whitespace, and retains only the last 5 valid turns.
    const turns: BailianContextTurn[] = [
      { user: "第1轮", assistant: "回1" },
      { user: "   \n\t  ", assistant: "应被跳过" },
      { user: "第2轮", assistant: "回2" },
      { user: "第3轮", assistant: "" },
      { user: "第4轮\n换行   多空格", assistant: "回4\t制表" },
      { user: "第5轮", assistant: "回5" },
      { user: "第6轮", assistant: "回6" },
    ];
    const encoded = formatBailianContext(turns);
    expect(encoded).toEqual([
      { role: "user", content: [{ type: "input_text", text: "第2轮" }] },
      { role: "assistant", content: [{ type: "text", text: "回2" }] },
      { role: "user", content: [{ type: "input_text", text: "第3轮" }] },
      { role: "user", content: [{ type: "input_text", text: "第4轮 换行 多空格" }] },
      { role: "assistant", content: [{ type: "text", text: "回4 制表" }] },
      { role: "user", content: [{ type: "input_text", text: "第5轮" }] },
      { role: "assistant", content: [{ type: "text", text: "回5" }] },
      { role: "user", content: [{ type: "input_text", text: "第6轮" }] },
      { role: "assistant", content: [{ type: "text", text: "回6" }] },
    ]);

    // User-only turn caps at 400 chars.
    const userOnly = formatBailianContext([{ user: "u".repeat(500) }]);
    expect(userOnly).toHaveLength(1);
    expect(userOnly[0].content[0].text).toHaveLength(400);

    // Both user and assistant exceed 200 -> user gets 200, assistant gets 200 (total 400).
    const bothLong = formatBailianContext([
      { user: "u".repeat(300), assistant: "a".repeat(300) },
    ]);
    expect(bothLong[0].content[0].text).toHaveLength(200);
    expect(bothLong[1].content[0].text).toHaveLength(200);

    // User long (350), assistant short (80) -> user gets max(200, 400-80)=320, assistant keeps 80.
    const longUserShortReply = formatBailianContext([
      { user: "u".repeat(350), assistant: "a".repeat(80) },
    ]);
    expect(longUserShortReply[0].content[0].text).toHaveLength(320);
    expect(longUserShortReply[1].content[0].text).toHaveLength(80);

    // User short (50), assistant long (500) -> user keeps 50, assistant gets 350 (total 400).
    const shortUserLongReply = formatBailianContext([
      { user: "u".repeat(50), assistant: "a".repeat(500) },
    ]);
    expect(shortUserLongReply[0].content[0].text).toHaveLength(50);
    expect(shortUserLongReply[1].content[0].text).toHaveLength(350);
  });

  it("strips delivery cues, balances zh/ja truncation, and skips events & orphan replies in extractRecentBailianContextTurns", () => {
    // Delivery cues stripped & balanced zh/ja budget within 400 chars.
    const turn = buildBailianContextTurnFromReply("你".repeat(100), {
      ja: `[shyly] <whisper>${"あ".repeat(250)}</whisper>`,
      zh: "中".repeat(250),
      segments: [],
    });
    expect(turn).not.toBeNull();
    expect(turn!.user).toHaveLength(100);
    expect(turn!.assistant).not.toContain("[shyly]");
    expect(turn!.assistant).not.toContain("<whisper>");
    // Budget is 400 - 100 = 300; avail = 299 -> zh=149 + " " + ja=150 = 300
    expect(turn!.assistant!.length).toBeLessThanOrEqual(300);
    const [zhPart, jaPart] = turn!.assistant!.split(" ");
    expect(zhPart).toHaveLength(149);
    expect(jaPart).toHaveLength(150);

    // Skip events, reach-outs, and orphan character messages; keep latest 5 turns in chronological order.
    const recorded: Recorded[] = [
      {
        id: 1,
        role: "character",
        text: null,
        ja: "孤立回复",
        zh: "孤立回复",
        segments: [],
        created_at: "2026-05-01T00:00:00Z",
        affinity: null,
      },
      {
        type: "event",
        id: 2,
        kind: "gift",
        created_at: "2026-05-01T00:01:00Z",
        affinity: null,
        gift_name: "花束",
      },
      ...Array.from({ length: 6 }, (_, idx): Recorded[] => [
        {
          id: 10 + idx * 2,
          role: "user",
          text: `问题${idx + 1}`,
          ja: null,
          zh: null,
          segments: [],
          created_at: `2026-05-01T00:${10 + idx}:00Z`,
          affinity: null,
        },
        {
          id: 11 + idx * 2,
          role: "character",
          text: null,
          ja: `答え${idx + 1}`,
          zh: `回答${idx + 1}`,
          segments: [],
          created_at: `2026-05-01T00:${10 + idx}:05Z`,
          affinity: null,
        },
      ]).flat(),
    ];

    const extracted = extractRecentBailianContextTurns(recorded);
    expect(extracted).toHaveLength(5);
    expect(extracted.map((t) => t.user)).toEqual(["问题2", "问题3", "问题4", "问题5", "问题6"]);
    expect(extracted[0].assistant).toBe("回答2 答え2");
  });

  it("sends intermediate_result_enabled + initial input.context on 4-asr run-task, hot-updates via continue-task, and preserves 5-turn window on reconnect", async () => {
    const callbacks = {
      onInterim: vi.fn(),
      onFinal: vi.fn(),
      onSpeechStart: vi.fn(),
      onSpeechEnd: vi.fn(),
      onError: vi.fn(),
      onClose: vi.fn(),
    };

    const connectPromise = connectLocalStt({
      provider: "bailian",
      apiKey: "sk-bailian-4asr",
      region: "beijing",
      hotWords: ["真乃"],
      context: [
        { user: "第一轮", assistant: "你好呀" },
        { user: "第二轮", assistant: "今天天气不错" },
      ],
      callbacks,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0];
    ws1.emitOpen();

    const firstFrames = parseJsonSentFrames(ws1);
    expect(firstFrames).toHaveLength(1);
    const runTask1 = firstFrames[0] as {
      header: { action: string; task_id: string };
      payload: {
        model: string;
        parameters: Record<string, unknown>;
        input: { context?: unknown[] };
      };
    };
    expect(runTask1.header.action).toBe("run-task");
    expect(runTask1.payload.model).toBe("qwen-audio-4-asr-streaming");
    expect(runTask1.payload.parameters.intermediate_result_enabled).toBe(true);
    expect(runTask1.payload.input.context).toEqual([
      { role: "user", content: [{ type: "input_text", text: "第一轮" }] },
      { role: "assistant", content: [{ type: "text", text: "你好呀" }] },
      { role: "user", content: [{ type: "input_text", text: "第二轮" }] },
      { role: "assistant", content: [{ type: "text", text: "今天天气不错" }] },
    ]);

    ws1.emitMessage({ header: { event: "task-started", task_id: runTask1.header.task_id } });
    const session = await connectPromise;

    // Push 4 more turns -> sliding window trims "第一轮", keeping turns 2..6 (latest 5 turns).
    session.addContext?.({ user: "第三轮", assistant: "答3" });
    session.addContext?.({ user: "第四轮", assistant: "答4" });
    session.addContext?.({ user: "第五轮", assistant: "答5" });
    session.addContext?.({ user: "第六轮", assistant: "答6" });

    const continueFrames1 = parseJsonSentFrames(ws1).filter(
      (f) => (f.header as { action: string }).action === "continue-task",
    );
    expect(continueFrames1).toHaveLength(4);
    const latestContinue = continueFrames1[3] as {
      header: { action: string; task_id: string };
      payload: { input: { context: Array<{ role: string; content: Array<{ text: string }> }> } };
    };
    expect(latestContinue.header.task_id).toBe(runTask1.header.task_id);
    const userTexts = latestContinue.payload.input.context
      .filter((m) => m.role === "user")
      .map((m) => m.content[0].text);
    expect(userTexts).toEqual(["第二轮", "第三轮", "第四轮", "第五轮", "第六轮"]);

    // Simulate unexpected network drop -> automatically reconnects and carries the latest 5 turns in new run-task.
    ws1.close(1006);
    expect(callbacks.onClose).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(2);

    const ws2 = MockWebSocket.instances[1];
    ws2.emitOpen();
    const runTask2 = parseJsonSentFrames(ws2)[0] as {
      header: { action: string; task_id: string };
      payload: { input: { context: Array<{ role: string; content: Array<{ text: string }> }> } };
    };
    expect(runTask2.header.action).toBe("run-task");
    expect(runTask2.header.task_id).not.toBe(runTask1.header.task_id);
    expect(
      runTask2.payload.input.context
        .filter((m) => m.role === "user")
        .map((m) => m.content[0].text),
    ).toEqual(["第二轮", "第三轮", "第四轮", "第五轮", "第六轮"]);

    // Append another turn WHILE reconnect handshake is still awaiting `task-started`.
    session.addContext?.({ user: "第七轮", assistant: "答7" });
    expect(parseJsonSentFrames(ws2)).toHaveLength(1); // Not sent before task-started

    // Once new task starts, the queued turn is flushed immediately via continue-task!
    ws2.emitMessage({ header: { event: "task-started", task_id: runTask2.header.task_id } });
    await Promise.resolve();
    await Promise.resolve();

    const ws2Frames = parseJsonSentFrames(ws2);
    expect(ws2Frames).toHaveLength(2);
    const postReconnectContinue = ws2Frames[1] as {
      header: { action: string; task_id: string };
      payload: { input: { context: Array<{ role: string; content: Array<{ text: string }> }> } };
    };
    expect(postReconnectContinue.header.action).toBe("continue-task");
    expect(postReconnectContinue.header.task_id).toBe(runTask2.header.task_id);
    expect(
      postReconnectContinue.payload.input.context
        .filter((m) => m.role === "user")
        .map((m) => m.content[0].text),
    ).toEqual(["第三轮", "第四轮", "第五轮", "第六轮", "第七轮"]);

    // Clean shutdown
    const closePromise = session.close();
    ws2.emitMessage({ header: { event: "task-finished", task_id: runTask2.header.task_id } });
    await closePromise;
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
  });

  it("does NOT send intermediate_result_enabled, input.context, or continue-task for qwen-audio-3.1-asr-flash-streaming", async () => {
    const callbacks = {
      onInterim: vi.fn(),
      onFinal: vi.fn(),
      onSpeechStart: vi.fn(),
      onSpeechEnd: vi.fn(),
      onError: vi.fn(),
      onClose: vi.fn(),
    };

    const connectPromise = connectLocalStt({
      provider: "bailian",
      apiKey: "sk-bailian-31",
      region: "beijing",
      model: "qwen-audio-3.1-asr-flash-streaming",
      hotWords: ["真乃"],
      context: [{ user: "历史问题", assistant: "历史回答" }],
      callbacks,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });

    const ws1 = MockWebSocket.instances[0];
    ws1.emitOpen();
    const runTask1 = parseJsonSentFrames(ws1)[0] as {
      header: { action: string; task_id: string };
      payload: {
        model: string;
        parameters: Record<string, unknown>;
        input: Record<string, unknown>;
      };
    };
    expect(runTask1.payload.model).toBe("qwen-audio-3.1-asr-flash-streaming");
    expect("intermediate_result_enabled" in runTask1.payload.parameters).toBe(false);
    expect(runTask1.payload.input).toEqual({});

    ws1.emitMessage({ header: { event: "task-started", task_id: runTask1.header.task_id } });
    const session = await connectPromise;

    // addContext must be a strict no-op on 3.1 (zero continue-task frames sent).
    session.addContext?.({ user: "新的一轮", assistant: "新回复" });
    expect(parseJsonSentFrames(ws1)).toHaveLength(1);

    // Reconnect on 3.1 must also omit input.context and intermediate_result_enabled.
    ws1.close(1006);
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1];
    ws2.emitOpen();
    const runTask2 = parseJsonSentFrames(ws2)[0] as {
      header: { action: string; task_id: string };
      payload: {
        model: string;
        parameters: Record<string, unknown>;
        input: Record<string, unknown>;
      };
    };
    expect(runTask2.payload.model).toBe("qwen-audio-3.1-asr-flash-streaming");
    expect("intermediate_result_enabled" in runTask2.payload.parameters).toBe(false);
    expect(runTask2.payload.input).toEqual({});

    ws2.emitMessage({ header: { event: "task-started", task_id: runTask2.header.task_id } });
    await Promise.resolve();
    const closePromise = session.close();
    ws2.emitMessage({ header: { event: "task-finished", task_id: runTask2.header.task_id } });
    await closePromise;
  });
});
