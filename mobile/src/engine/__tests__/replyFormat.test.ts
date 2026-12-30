import { describe, expect, it, vi } from "vitest";

import {
  CueFilter,
  stripDeliveryCues,
  voicedText,
  withoutWrittenCues,
} from "@mobile/engine/conversation/deliveryCues";
import {
  formatReply,
  parseReplyText,
  ReplyStreamParser,
} from "@mobile/engine/conversation/replyFormat";
import {
  cleanConversationTitle,
  generateConversationTitle,
} from "@mobile/engine/conversation/titles";
import type { LlmEndpointConfig } from "@mobile/engine/llm/types";

describe("deliveryCues", () => {
  it("strips well-formed square-bracket cues, paired tags, and malformed cues from display text", () => {
    expect(stripDeliveryCues("[shyly] え、えっと……ありがとう。")).toBe("え、えっと……ありがとう。");
    expect(stripDeliveryCues("[small laugh] これ、<whisper>みんなには内緒</whisper>だよ？")).toBe(
      "これ、みんなには内緒だよ？",
    );
    expect(stripDeliveryCues("(happy) （小声で）【嬉しそうに】[嬉しそうに] おはよう！")).toBe(
      "おはよう！",
    );
    expect(stripDeliveryCues("<|speaker:0|> こんにちは")).toBe("こんにちは");
  });

  it("keeps well-formed cues in voicedText while dropping malformed cues", () => {
    expect(voicedText("[shyly] （小声で）ありがとう")).toBe("[shyly]ありがとう");
    expect(voicedText("うん、[shyly] ありがとう")).toBe("うん、[shyly] ありがとう");
    expect(voicedText("<whisper>内緒</whisper>だよ")).toBe("<whisper>内緒</whisper>だよ");
    // Trailing cue with no words after it is never voiced.
    expect(voicedText("またね [sigh]")).toBe("またね");
  });

  it("holds open brackets across streaming chunks until closed", () => {
    const filter = new CueFilter();
    const out: string[] = [];
    for (const ch of "[shyly, glancing away] ありがとう！") {
      const { shown } = filter.feed(ch);
      if (shown) out.push(shown);
    }
    const end = filter.finish();
    if (end.shown) out.push(end.shown);
    expect(out.join("")).toBe("ありがとう！");
  });

  it("preserves kaomoji in withoutWrittenCues", () => {
    expect(withoutWrittenCues("[happily] やった！(≧▽≦)")).toBe("やった！(≧▽≦)");
  });
});

describe("ReplyStreamParser & parseReplyText", () => {
  it("incrementally parses multi-segment <ja>/<zh> replies split across arbitrary boundaries", () => {
    const full =
      "<ja>[shyly] おはよう、プロデューサーさん！</ja><zh>早上好，制作人！</zh>" +
      "<ja>今日も頑張ろうね。</ja><zh>今天也一起加油吧。</zh>";

    const parser = new ReplyStreamParser();
    const deltas: Array<{ segment: number; lang: "ja" | "zh"; text: string }> = [];
    const completes: number[] = [];

    // Feed character by character to stress-test split tags like `<j`+`a>` and `</z`+`h>`.
    for (const ch of full) {
      for (const ev of parser.feed(ch)) {
        if (ev.type === "delta") deltas.push({ segment: ev.segment, lang: ev.lang, text: ev.text });
        if (ev.type === "segment-complete") completes.push(ev.segment);
      }
    }
    for (const ev of parser.finish()) {
      if (ev.type === "delta") deltas.push({ segment: ev.segment, lang: ev.lang, text: ev.text });
      if (ev.type === "segment-complete") completes.push(ev.segment);
    }

    const rebuilt: Array<{ ja: string; zh: string }> = [];
    for (const d of deltas) {
      while (rebuilt.length <= d.segment) rebuilt.push({ ja: "", zh: "" });
      rebuilt[d.segment][d.lang] += d.text;
    }

    expect(rebuilt).toEqual([
      { ja: "おはよう、プロデューサーさん！", zh: "早上好，制作人！" },
      { ja: "今日も頑張ろうね。", zh: "今天也一起加油吧。" },
    ]);
    expect(parser.getSegments()).toEqual(rebuilt);
    expect(parser.getJa()).toBe("おはよう、プロデューサーさん！\n今日も頑張ろうね。");
    expect(parser.getZh()).toBe("早上好，制作人！\n今天也一起加油吧。");
    expect(completes).toEqual([0, 1]);
  });

  it("strips <photo>...</photo> blocks at front, between segments, and mid-sentence", () => {
    const input =
      "<photo>sunny park selfie</photo>" +
      "<ja>見て<photo>inline ignored</photo>見て！</ja>" +
      "<photo>between ignored</photo>" +
      "<zh>快看快看！</zh>";

    const parser = new ReplyStreamParser();
    const photoEvents: string[] = [];
    for (const ch of input) {
      for (const ev of parser.feed(ch)) {
        if (ev.type === "photo-tagged") photoEvents.push(ev.tag);
      }
    }
    parser.finish();

    expect(photoEvents).toEqual(["sunny park selfie"]);
    expect(parser.getSegments()).toEqual([{ ja: "見て見て！", zh: "快看快看！" }]);
  });

  it("truncates and discards leaked DeepSeek / tool-call markup (`<｜` and `<|`) across chunk boundaries", () => {
    const parser1 = new ReplyStreamParser();
    parser1.feed("<ja>わかったよ！</ja><zh>知道了！</zh><");
    parser1.feed("｜DSML｜invoke name=\"recall\">garbage</｜DSML｜invoke>");
    parser1.feed("<ja>should not appear</ja>");
    parser1.finish();

    expect(parser1.wasTruncated()).toBe(true);
    expect(parser1.getSegments()).toEqual([{ ja: "わかったよ！", zh: "知道了！" }]);

    const parser2 = new ReplyStreamParser();
    parser2.feed("<ja>えっと<");
    parser2.feed("|tool_calls_begin|>junk");
    parser2.finish();

    expect(parser2.wasTruncated()).toBe(true);
    expect(parser2.getSegments()).toEqual([{ ja: "えっと", zh: "" }]);
  });

  it("falls back to segment 0 when the model outputs plain text without XML tags", () => {
    const jaFallback = parseReplyText("[happily] おはようございます！");
    expect(jaFallback.segments).toEqual([{ ja: "おはようございます！", zh: "" }]);
    expect(jaFallback.ja).toBe("おはようございます！");
    expect(jaFallback.zh).toBe("");

    const zhFallback = parseReplyText("你好呀，制作人今天辛苦了！");
    expect(zhFallback.segments).toEqual([{ ja: "", zh: "你好呀，制作人今天辛苦了！" }]);
    expect(zhFallback.ja).toBe("");
    expect(zhFallback.zh).toBe("你好呀，制作人今天辛苦了！");
  });

  it("formats segments back to reply markup", () => {
    expect(formatReply([{ ja: "おはよう", zh: "早上好" }])).toBe(
      "<ja>おはよう</ja><zh>早上好</zh>",
    );
  });
});

describe("titles", () => {
  it("cleans labels, quotes, trailing punctuation, and enforces max length", () => {
    expect(cleanConversationTitle("标题：《雨天排练后的拉面》！")).toBe("雨天排练后的拉面");
    expect(cleanConversationTitle("\n\n  「关于新歌练习」……\n第二行忽略")).toBe("关于新歌练习");
    expect(cleanConversationTitle("一二三四五六七八九十十一十二十三十四十五")).toBe(
      "一二三四五六七八九十十一十二十三",
    );
    expect(cleanConversationTitle("   \"\"。！？  ")).toBeNull();
  });

  it("generates a cleaned title via LLM and returns null quietly on failure", async () => {
    const encoder = new TextEncoder();
    const cfg: LlmEndpointConfig = {
      providerId: "deepseek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-test-12345678",
      model: "deepseek-chat",
    };

    const okFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.messages[1].content).toContain("制作人：今天天气真好");
      expect(body.messages[1].content).toContain("櫻木真乃：去公园散步吧");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "标题：「晴天公园散步」！" } }] })}\n\ndata: [DONE]\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(stream as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const title = await generateConversationTitle(
      cfg,
      "櫻木真乃",
      [
        { role: "user", content: "今天天气真好" },
        { role: "assistant", content: "<ja>公園へ行こう</ja><zh>去公园散步吧</zh>" },
      ],
      okFetch as unknown as typeof fetch,
    );
    expect(title).toBe("晴天公园散步");

    const failFetch = vi.fn(async () => new Response("Internal Error", { status: 500 }));
    const failedTitle = await generateConversationTitle(
      cfg,
      "櫻木真乃",
      [{ role: "user", content: "测试" }],
      failFetch as unknown as typeof fetch,
    );
    expect(failedTitle).toBeNull();
  });
});
