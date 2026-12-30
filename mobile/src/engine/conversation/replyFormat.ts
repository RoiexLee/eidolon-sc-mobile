// Structured `<ja>...</ja><zh>...</zh>` streaming reply parser.
//
// Faithfully ports `backend/src/eidolon/reply_format.py` and the DeepSeek tool-call markup
// truncation guard (`_BeforeMarkup` in `backend/src/eidolon/engine.py`), with an additional
// plain-text fallback when a model ignores XML tags so the UI never renders a blank bubble.

import type { Segment } from "@/lib/api";
import type { FishAudioModel } from "@/lib/localOwnKeys";
import { CueFilter, stripDeliveryCues } from "@mobile/engine/conversation/deliveryCues";

export const TAG_READER_MODELS: ReadonlySet<FishAudioModel> = new Set([
  "drama-3",
  "s3-pro",
  "s3-pro-free",
]);

const BASE_FORMAT_SECTION = `\
# 回复格式
无论用户用中文还是日语说话，你都只用日语回答，并给每句日语附上中文字幕。
把回复分成段，每段先写日语原文，紧接着写这段的中文字幕，格式如下：
<ja>日语原文</ja><zh>中文字幕</zh>
除了这些标签和标签里的内容，不要输出任何其他文字。

# 说话长度
像真人当面说话那样：接对方一句话，通常只回一两句。
- 平时只写一到两段，每段只有一句简短的口语。不写长句，不要把几件事塞进一段，也不要用「首先……其次……」这种条理分明的说法。
- 被要求讲一段事情时（包括回忆过去的事），可以多说几句，但最多四段左右；讲到自然的停顿处就停下，剩下的等对方追问再讲，不要一口气讲完。
- 不必每次都用提问收尾，话说完了自然停下就好。
- 对方一次问了几件事，每件都用一句话简短回应，不要漏掉，这时可以超过两段。
- 话多话少、怎么说仍以人设为准；这里只管一次说多少。

# 情绪与语气提示
让情绪自然地流露在日语的措辞里：感叹词、语气词、停顿、口语化的说法。但口吻和口癖始终以人设为准，不要为了显得有情绪而夸张。
`;

const SIMPLE_CUES_SECTION = `\
日语原文会被念出来。情绪明显的段，可以在日语原文里加上语气提示，告诉配音这里该怎么念：用方括号括起简短的英文描述，放在段首管整段，放在句中管它后面的部分。平常说话、交代事情的段不加，一次回复里通常只有一两段需要。例如：
<ja>[shyly] え、えっと……ありがとう。</ja><zh>那、那个……谢谢。</zh><ja>明日は十時に集合だよね。</ja><zh>明天是十点集合对吧。</zh>
<ja>そっか……[disappointed] 行けないんだ。</ja><zh>这样啊……去不了了啊。</zh>
常用的有 [happily] [excitedly] [shyly] [embarrassed] [sadly] [disappointed] [sulking] [angrily] [worried] [surprised] [gently] [teasing] [whispering] [laughing] [sleepy]，也可以自由描述，例如 [laughing nervously]，但不要超过四个英文单词。
- 每段最多两个语气提示；拿不准要不要加时就不加。
- 语气提示只写在 <ja> 里；<zh> 只翻译台词，不带语气提示。
- 只用方括号加英文，不要用圆括号、方头括号或其他括号，也不要用日语或中文写提示。`;

const DIRECTED_CUES_SECTION = `\
日语原文会被念出来，配音会像演员一样照你的指示念。情绪明显的段，可以在日语原文里加上语气提示，告诉配音这里该怎么念：
- 用方括号括起英文的指示，放在段首管整段，放在句中管它后面的部分。可以像导演给演员说戏那样写一句完整的描述，但不要超过十个英文单词。
- 笑声、叹气、吸气、停顿这些声音，也用方括号写在它出现的地方，例如 [small laugh] [sigh] [shaky breath] [pause]。
- 只想改变几个词的念法时，用成对的标签把这几个词括起来：<whisper>小声</whisper>、<emphasis>加重</emphasis>、<soft>轻柔</soft>、<fast>快</fast>、<slow>慢</slow>、<stress>重读</stress>、<forceful>有力</forceful>。标签要在同一句里关上，不要跨句。
平常说话、交代事情的段不加，一次回复里通常只有一两段需要。例如：
<ja>[shyly, glancing away] え、えっと……ありがとう。</ja><zh>那、那个……谢谢。</zh><ja>明日は十時に集合だよね。</ja><zh>明天是十点集合对吧。</zh>
<ja>そっか……[trying to hide her disappointment] 行けないんだ。</ja><zh>这样啊……去不了了啊。</zh>
<ja>[small laugh] これ、<whisper>みんなには内緒</whisper>だよ？</ja><zh>这个，要对大家保密哦？</zh>
- 每段最多两三处语气提示；拿不准要不要加时就不加。
- 语气提示只写在 <ja> 里；<zh> 只翻译台词，不带语气提示。
- 只用方括号加英文，和上面这几种成对标签；不要用圆括号、方头括号或别的标签，也不要用日语或中文写提示。`;

/** Reply format when no TTS is active: concise bilingual format without voice cue markup. */
export const SILENT_FORMAT_INSTRUCTIONS = BASE_FORMAT_SECTION.trimEnd();

/** Reply format for Fish Audio models reading square-bracket cues only (upstream `FORMAT_INSTRUCTIONS`). */
export const FORMAT_INSTRUCTIONS = BASE_FORMAT_SECTION + SIMPLE_CUES_SECTION;

/** Reply format for Fish Audio models supporting paired tags & director cues (`s3-pro`, `s3-pro-free`, `drama-3`). */
export const DIRECTED_FORMAT_INSTRUCTIONS = BASE_FORMAT_SECTION + DIRECTED_CUES_SECTION;

/**
 * Returns reply format instructions dynamically tailored to the active TTS model
 * (aligned with `backend/src/eidolon/reply_format.py:format_instructions`):
 * - `null` / `undefined` (no TTS): concise format without voice cue instructions
 * - `s3-pro` / `s3-pro-free` / `drama-3`: director cues + paired delivery tags
 * - other Fish Audio models: short square-bracket cues only
 */
export function buildFormatInstructions(voicedBy?: FishAudioModel | null): string {
  if (!voicedBy) {
    return SILENT_FORMAT_INSTRUCTIONS;
  }
  return TAG_READER_MODELS.has(voicedBy)
    ? DIRECTED_FORMAT_INSTRUCTIONS
    : FORMAT_INSTRUCTIONS;
}

export type ReplyLang = "ja" | "zh";

export type ReplyParserEvent =
  | { type: "delta"; segment: number; lang: ReplyLang; text: string }
  | { type: "speech-delta"; segment: number; text: string }
  | { type: "segment-complete"; segment: number }
  | { type: "photo-tagged"; tag: string };

const PHOTO_TAG = "photo" as const;
const OPEN_TAGS = ["<ja>", "<zh>", "<photo>"] as const;
const LEAK_MARKERS = ["<｜", "</｜", "<|", "</|"] as const;
const KANA_RE = /[\u3040-\u30ff\uff65-\uff9f]/;
const CJK_RE = /[\u4e00-\u9fff]/;

function partialSuffix(text: string, tags: readonly string[]): number {
  let maxLen = 0;
  for (const t of tags) {
    if (t.length > maxLen) maxLen = t.length;
  }
  const limit = Math.min(text.length, maxLen - 1);
  for (let size = limit; size > 0; size--) {
    const tail = text.slice(text.length - size);
    for (const tag of tags) {
      if (tag.startsWith(tail)) return size;
    }
  }
  return 0;
}

/**
 * Guards a streaming text sequence against leaked provider tool-call markup (`<｜`, `<|`, etc.).
 * Once a leak marker is observed (even split across chunk boundaries), everything from the marker
 * onward is permanently discarded.
 */
class LeakMarkupGuard {
  private held = "";
  private _truncated = false;

  get truncated(): boolean {
    return this._truncated;
  }

  feed(chunk: string): string {
    if (this._truncated || !chunk) return "";
    const text = this.held + chunk;
    let firstAt = -1;
    for (const marker of LEAK_MARKERS) {
      const idx = text.indexOf(marker);
      if (idx >= 0 && (firstAt < 0 || idx < firstAt)) {
        firstAt = idx;
      }
    }
    if (firstAt >= 0) {
      this._truncated = true;
      this.held = "";
      return text.slice(0, firstAt);
    }
    const keep = partialSuffix(text, LEAK_MARKERS);
    this.held = text.slice(text.length - keep);
    return text.slice(0, text.length - keep);
  }

  finish(): string {
    if (this._truncated) {
      this.held = "";
      return "";
    }
    const remaining = this.held;
    this.held = "";
    return remaining;
  }
}

function detectFallbackLang(text: string): ReplyLang {
  if (KANA_RE.test(text)) return "ja";
  if (CJK_RE.test(text)) return "zh";
  return "ja";
}

function joinLines(parts: readonly string[]): string {
  return parts.filter((s) => s.length > 0).join("\n");
}

/**
 * Incremental parser turning arbitrary LLM text chunks into per-segment display deltas,
 * stripping `<photo>...</photo>` tags, TTS delivery cues, and leaked tool-call markup.
 */
export class ReplyStreamParser {
  private readonly cleanSegments: Segment[] = [];
  private readonly rawSegments: Segment[] = [];
  private readonly leakGuard = new LeakMarkupGuard();

  private buffer = "";
  private inside: ReplyLang | typeof PHOTO_TAG | null = null;
  private photo = "";
  private photoKept = false;
  private photoSeen = false;
  private resume: ReplyLang | null = null;
  private stray = "";
  private saidComplete = 0;
  private lineFilter = new CueFilter();
  private events: ReplyParserEvent[] = [];
  private cleanRaw = "";

  get segments(): Segment[] {
    return this.getSegments();
  }

  getSegments(): Segment[] {
    return this.cleanSegments.map((s) => ({ ja: s.ja, zh: s.zh }));
  }

  getRawSegments(): Segment[] {
    return this.rawSegments.map((s) => ({ ja: s.ja, zh: s.zh }));
  }

  /** Sanitized raw text fed into the tag parser (with leaked tool markup removed). */
  getRawContent(): string {
    return this.cleanRaw;
  }

  getJa(): string {
    return joinLines(this.cleanSegments.map((s) => s.ja));
  }

  getZh(): string {
    return joinLines(this.cleanSegments.map((s) => s.zh));
  }

  wasTruncated(): boolean {
    return this.leakGuard.truncated;
  }

  feed(chunk: string): ReplyParserEvent[] {
    const safeChunk = this.leakGuard.feed(chunk);
    if (!safeChunk) return [];
    this.cleanRaw += safeChunk;
    return this.consume(safeChunk);
  }

  finish(): ReplyParserEvent[] {
    const tail = this.leakGuard.finish();
    if (tail) {
      this.cleanRaw += tail;
      this.consume(tail);
    }

    if (this.inside === PHOTO_TAG) {
      this.photo = "";
      if (this.resume !== null) {
        this.endLine(this.resume);
      }
    } else if (this.inside !== null) {
      const keep = partialSuffix(this.buffer, [`</${this.inside}>`]);
      const text = this.buffer.slice(0, this.buffer.length - keep);
      if (text) {
        this.append(this.inside, text);
      }
      this.endLine(this.inside);
    } else if (this.cleanSegments.length === 0) {
      const plain = (this.stray + this.buffer).trim();
      if (plain) {
        const cleaned = stripDeliveryCues(plain);
        if (cleaned) {
          const lang = detectFallbackLang(cleaned);
          this.ensureSegment();
          this.append(lang, plain);
          this.endLine(lang);
        }
      }
    }

    this.buffer = "";
    this.inside = null;
    this.stray = "";
    this.resume = null;
    this.completeUpTo(this.cleanSegments.length);
    return this.handOver();
  }

  private consume(chunk: string): ReplyParserEvent[] {
    this.buffer += chunk;
    for (;;) {
      if (this.inside === null) {
        if (!this.openNextTag()) {
          return this.handOver();
        }
      } else if (this.inside === PHOTO_TAG) {
        if (!this.takePhoto()) {
          return this.handOver();
        }
        this.inside = this.resume;
        this.resume = null;
      } else {
        const lang = this.inside;
        const status = this.takeContent(lang);
        if (status === "photo") {
          // A `<photo>` tag appeared mid-line; strip it and resume `lang`.
          continue;
        }
        if (status === "open") {
          return this.handOver();
        }
        this.endLine(lang);
        if (lang === "zh") {
          this.completeUpTo(this.cleanSegments.length);
        }
        this.inside = null;
      }
    }
  }

  private openNextTag(): boolean {
    const names: readonly (ReplyLang | typeof PHOTO_TAG)[] = ["ja", "zh", PHOTO_TAG];
    let bestIndex = -1;
    let bestName: ReplyLang | typeof PHOTO_TAG | null = null;

    for (const name of names) {
      const idx = this.buffer.indexOf(`<${name}>`);
      if (idx >= 0 && (bestIndex < 0 || idx < bestIndex)) {
        bestIndex = idx;
        bestName = name;
      }
    }

    if (bestName === null || bestIndex < 0) {
      const keep = partialSuffix(this.buffer, OPEN_TAGS);
      this.stray += this.buffer.slice(0, this.buffer.length - keep);
      this.buffer = this.buffer.slice(this.buffer.length - keep);
      return false;
    }

    this.stray += this.buffer.slice(0, bestIndex);
    this.buffer = this.buffer.slice(bestIndex + bestName.length + 2);

    if (bestName === PHOTO_TAG) {
      const isFront =
        this.cleanSegments.length === 0 && !this.photoSeen && this.stray.trim().length === 0;
      this.inside = PHOTO_TAG;
      this.photo = "";
      this.photoKept = isFront;
      this.photoSeen = true;
      return true;
    }

    const lastClean = this.cleanSegments[this.cleanSegments.length - 1];
    const lastRaw = this.rawSegments[this.rawSegments.length - 1];
    if (bestName === "ja" || !lastClean || (lastRaw && lastRaw.zh.length > 0)) {
      this.completeUpTo(this.cleanSegments.length);
      this.cleanSegments.push({ ja: "", zh: "" });
      this.rawSegments.push({ ja: "", zh: "" });
    }
    this.inside = bestName;
    this.lineFilter = new CueFilter();
    return true;
  }

  private takeContent(lang: ReplyLang): "closed" | "open" | "photo" {
    const closeTag = `</${lang}>`;
    const photoOpen = `<${PHOTO_TAG}>`;
    const end = this.buffer.indexOf(closeTag);
    const opensPhoto = this.buffer.indexOf(photoOpen);

    if (opensPhoto >= 0 && (end < 0 || opensPhoto < end)) {
      const before = this.buffer.slice(0, opensPhoto);
      if (before) {
        this.append(lang, before);
      }
      this.buffer = this.buffer.slice(opensPhoto + photoOpen.length);
      this.inside = PHOTO_TAG;
      this.photo = "";
      this.photoKept = false;
      this.photoSeen = true;
      this.resume = lang;
      return "photo";
    }

    const closed = end >= 0;
    const takeEnd = closed
      ? end
      : this.buffer.length - partialSuffix(this.buffer, [closeTag, photoOpen]);
    const text = this.buffer.slice(0, takeEnd);
    this.buffer = closed ? this.buffer.slice(end + closeTag.length) : this.buffer.slice(takeEnd);
    if (text) {
      this.append(lang, text);
    }
    return closed ? "closed" : "open";
  }

  private takePhoto(): boolean {
    const closeTag = `</${PHOTO_TAG}>`;
    const end = this.buffer.indexOf(closeTag);
    if (end < 0) {
      const takeEnd = this.buffer.length - partialSuffix(this.buffer, [closeTag]);
      this.photo += this.buffer.slice(0, takeEnd);
      this.buffer = this.buffer.slice(takeEnd);
      return false;
    }
    this.photo += this.buffer.slice(0, end);
    this.buffer = this.buffer.slice(end + closeTag.length);
    if (this.photoKept) {
      this.events.push({ type: "photo-tagged", tag: this.photo });
    }
    this.photo = "";
    return true;
  }

  private ensureSegment(): void {
    if (this.cleanSegments.length === 0) {
      this.cleanSegments.push({ ja: "", zh: "" });
      this.rawSegments.push({ ja: "", zh: "" });
    }
  }

  private append(lang: ReplyLang, text: string): void {
    this.ensureSegment();
    const rawSeg = this.rawSegments[this.rawSegments.length - 1];
    rawSeg[lang] += text;
    const { shown, voiced } = this.lineFilter.feed(text);
    this.show(lang, shown, voiced);
  }

  private endLine(lang: ReplyLang): void {
    const { shown, voiced } = this.lineFilter.finish();
    this.show(lang, shown, voiced);
    this.lineFilter = new CueFilter();
  }

  private show(lang: ReplyLang, shown: string, voiced: string): void {
    const segIndex = this.cleanSegments.length - 1;
    if (shown) {
      this.cleanSegments[segIndex][lang] += shown;
      this.events.push({ type: "delta", segment: segIndex, lang, text: shown });
    }
    if (lang === "ja" && voiced) {
      this.events.push({ type: "speech-delta", segment: segIndex, text: voiced });
    }
  }

  private completeUpTo(count: number): void {
    for (let i = this.saidComplete; i < count; i++) {
      this.events.push({ type: "segment-complete", segment: i });
    }
    if (count > this.saidComplete) {
      this.saidComplete = count;
    }
  }

  private handOver(): ReplyParserEvent[] {
    if (this.events.length === 0) return [];
    const out = this.events;
    this.events = [];
    return out;
  }
}

/** Parses a complete reply string into sanitized segments and joined Japanese/Chinese texts. */
export function parseReplyText(fullText: string): {
  segments: Segment[];
  ja: string;
  zh: string;
} {
  const parser = new ReplyStreamParser();
  parser.feed(fullText);
  parser.finish();
  return {
    segments: parser.getSegments(),
    ja: parser.getJa(),
    zh: parser.getZh(),
  };
}

/**
 * Serializes segments back into `<ja>...</ja><zh>...</zh>` reply markup for prompt history,
 * optionally prefixed by a `<photo>` tag (marked `status="failed"` when undelivered).
 */
export function formatReply(
  segments: readonly Segment[],
  photoTag?: string | null,
  photoFailed = false,
): string {
  const marked = photoFailed ? ' status="failed"' : "";
  const photo = photoTag != null ? `<photo${marked}>${photoTag}</photo>` : "";
  return photo + segments.map((s) => `<ja>${s.ja}</ja><zh>${s.zh}</zh>`).join("");
}
