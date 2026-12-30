// Structured `<ja>...</ja><zh>...</zh>` streaming reply parser.
//
// Faithfully ports `backend/src/eidolon/reply_format.py` and the DeepSeek tool-call markup
// truncation guard (`_BeforeMarkup` in `backend/src/eidolon/engine.py`), with an additional
// plain-text fallback when a model ignores XML tags so the UI never renders a blank bubble.

import type { Segment } from "@/lib/api";
import { CueFilter, stripDeliveryCues } from "@mobile/engine/conversation/deliveryCues";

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

/** Serializes segments back into `<ja>...</ja><zh>...</zh>` reply markup for prompt history. */
export function formatReply(segments: readonly Segment[]): string {
  return segments.map((s) => `<ja>${s.ja}</ja><zh>${s.zh}</zh>`).join("");
}
