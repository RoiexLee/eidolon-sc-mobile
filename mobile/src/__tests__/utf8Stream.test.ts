import { describe, expect, it } from "vitest";

import { IncrementalUtf8Decoder } from "@mobile/runtime/utf8Stream";

const encoder = new TextEncoder();

function decodeByChunkSize(input: string, chunkSize: number): string {
  const bytes = encoder.encode(input);
  const decoder = new IncrementalUtf8Decoder();
  let output = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    output += decoder.decode(bytes.subarray(i, i + chunkSize), false);
  }
  output += decoder.decode(new Uint8Array(0), true);
  return output;
}

describe("IncrementalUtf8Decoder", () => {
  it("decodes Chinese 3-byte UTF-8 text split 1 byte per chunk without corruption", () => {
    const text = "櫻木真乃、八宫巡、風野灯織：今天下午的排练辛苦了，晚点一起喝杯热饮吧！";
    const decoded = decodeByChunkSize(text, 1);
    expect(decoded).toBe(text);
    expect(decoded).not.toContain("\ufffd");
  });

  it("decodes Japanese hiragana, katakana, and kanji split across 1- and 2-byte chunks", () => {
    const text = "おはようございます、プロデューサーさん！シャイニーカラーズへようこそ。";
    expect(decodeByChunkSize(text, 1)).toBe(text);
    expect(decodeByChunkSize(text, 2)).toBe(text);
  });

  it("decodes 4-byte emoji and supplementary plane characters split across every byte boundary", () => {
    const text = "🎉🌸✨🎙️🥂𝄞𠀋";
    expect(decodeByChunkSize(text, 1)).toBe(text);
    expect(decodeByChunkSize(text, 2)).toBe(text);
    expect(decodeByChunkSize(text, 3)).toBe(text);
  });

  it("decodes mixed ASCII, CJK, Japanese kana, and emoji with uneven chunk boundaries", () => {
    const text = 'data: {"type":"delta","ja":"ふふっ、ありがとう✨","zh":"呵呵，谢谢你🌸"}\n\n';
    const bytes = encoder.encode(text);
    const decoder = new IncrementalUtf8Decoder();
    const cuts = [1, 2, 1, 3, 2, 1, 5, 1, 2, 4];
    let offset = 0;
    let step = 0;
    let result = "";

    while (offset < bytes.length) {
      const size = cuts[step % cuts.length];
      result += decoder.decode(bytes.subarray(offset, offset + size), false);
      offset += size;
      step += 1;
    }
    result += decoder.decode(new Uint8Array(0), true);

    expect(result).toBe(text);
    expect(result).not.toContain("\ufffd");
  });

  it("emits replacement character for truncated trailing sequence on final flush", () => {
    const decoder = new IncrementalUtf8Decoder();
    const full = encoder.encode("真"); // 3 bytes
    expect(decoder.decode(full.subarray(0, 2), false)).toBe("");
    expect(decoder.decode(new Uint8Array(0), true)).toBe("\ufffd");
  });

  it("handles invalid lead and continuation bytes cleanly without throwing", () => {
    const decoder = new IncrementalUtf8Decoder();
    const bad = new Uint8Array([0x41, 0xff, 0xe4, 0x42, 0x80, 0x43]);
    expect(decoder.decode(bad, true)).toBe("A\ufffd\ufffdB\ufffdC");
  });
});
