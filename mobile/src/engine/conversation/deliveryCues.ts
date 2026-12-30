// Delivery cues parser and stripper, faithfully ported from `backend/src/eidolon/delivery_cues.py`.
//
// Well-formed cues (`[shyly]`, `<whisper>...</whisper>`) are retained only for TTS (`voiced`),
// while malformed bracketed cues (`(happy)`, `（小声で）`, `【嬉しそうに】`, `[嬉しそうに]`, `<|speaker:0|>`)
// are dropped for both display and speech so they are never shown or read aloud.

export const PAIRED_TAGS = [
  "whisper",
  "emphasis",
  "soft",
  "fast",
  "slow",
  "stress",
  "forceful",
] as const;

export type PairedTag = (typeof PAIRED_TAGS)[number];

export const LONGEST_CUE = 80;

const CLOSERS: Record<string, string> = {
  "[": "]",
  "(": ")）",
  "（": ")）",
  "【": "】",
  "<": ">",
};

const OPENER_CHARS = Object.keys(CLOSERS);
const CUE_RE = /^\[[A-Za-z][A-Za-z ,'-]*\]$/;
const CUE_GLOBAL_RE = /\[[A-Za-z][A-Za-z ,'-]*\]/g;
const TAG_RE = new RegExp(`^<(/?)(?:${PAIRED_TAGS.join("|")})>$`);
const TAG_GLOBAL_RE = new RegExp(`</?(?:${PAIRED_TAGS.join("|")})>`, "g");
const MULTI_SPACES_RE = / {2,}/g;

/**
 * Streaming filter that splits a single line into what people see (`shown`) and what TTS reads
 * (`voiced`), holding open brackets up to `LONGEST_CUE` characters until they close.
 */
export class CueFilter {
  private held = "";
  private shownAny = false;
  private space = "";
  private voiced = "";

  feed(chunk: string): { shown: string; voiced: string } {
    this.held += chunk;
    let shown = "";
    let voiced = "";

    while (this.held.length > 0) {
      let opener = -1;
      for (const ch of OPENER_CHARS) {
        const idx = this.held.indexOf(ch);
        if (idx >= 0 && (opener < 0 || idx < opener)) {
          opener = idx;
        }
      }

      let text: string;
      if (opener < 0) {
        text = this.held;
        this.held = "";
      } else if (opener > 0) {
        text = this.held.slice(0, opener);
        this.held = this.held.slice(opener);
      } else {
        const closerChars = CLOSERS[this.held[0]];
        let close = -1;
        for (let i = 0; i < closerChars.length; i++) {
          const idx = this.held.indexOf(closerChars[i], 1);
          if (idx >= 0 && (close < 0 || idx < close)) {
            close = idx;
          }
        }

        if (close < 0) {
          if (this.held.length <= LONGEST_CUE) {
            break;
          }
          text = this.held[0];
          this.held = this.held.slice(1);
        } else {
          const bracketed = this.held.slice(0, close + 1);
          this.held = this.held.slice(close + 1);
          const tagMatch = TAG_RE.exec(bracketed);
          if (tagMatch && tagMatch[1]) {
            // Closing paired tag attaches to already-shown words.
            if (this.shownAny) {
              voiced += bracketed;
            }
          } else if (tagMatch || CUE_RE.test(bracketed)) {
            this.voiced += bracketed;
          }
          continue;
        }
      }

      const taken = this.take(text);
      shown += taken.shown;
      voiced += taken.voiced;
    }

    return { shown, voiced };
  }

  finish(): { shown: string; voiced: string } {
    const remaining = this.held;
    this.held = "";
    const taken = this.take(remaining);
    this.space = "";
    this.voiced = "";
    return taken;
  }

  private take(rawText: string): { shown: string; voiced: string } {
    let text = rawText;
    if (!this.shownAny) {
      text = text.trimStart();
    }
    const body = text.trimEnd();
    if (!body) {
      this.space += text;
      this.voiced += text;
      return { shown: "", voiced: "" };
    }
    const shown = this.space + body;
    const voiced = this.voiced + text.slice(0, body.length);
    this.shownAny = true;
    const trailing = text.slice(body.length);
    this.space = trailing;
    this.voiced = trailing;
    return { shown, voiced };
  }
}

/** Strips all delivery cues (well-formed and malformed bracketed stage directions) for display. */
export function stripDeliveryCues(text: string): string {
  const filter = new CueFilter();
  const a = filter.feed(text);
  const b = filter.finish();
  return a.shown + b.shown;
}

/** Strips only well-formed `[cue]` and paired tags, preserving other brackets such as kaomoji. */
export function withoutWrittenCues(text: string): string {
  return text
    .replace(CUE_GLOBAL_RE, "")
    .replace(TAG_GLOBAL_RE, "")
    .replace(MULTI_SPACES_RE, " ")
    .trim();
}

/** Returns text as speech synthesis hears it (display text + well-formed delivery cues). */
export function voicedText(text: string): string {
  const filter = new CueFilter();
  const a = filter.feed(text);
  const b = filter.finish();
  return a.voiced + b.voiced;
}
