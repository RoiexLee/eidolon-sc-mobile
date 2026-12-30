// Minimal shim for `next/font/google` so upstream font imports work without Next.js build-time downloads.
// Real font stacks are provided by `--font-zh`, `--font-ja`, and `--font-klee` in `src/shell.css`.

export interface NextFontOptions {
  weight?: string | string[];
  style?: string | string[];
  subsets?: string[];
  variable?: string;
  display?: string;
  preload?: boolean;
  adjustFontFallback?: boolean;
  fallback?: string[];
}

export interface NextFontResult {
  className: string;
  variable: string;
  style: { fontFamily: string };
}

function makeFont(defaultVar: string, fallbackFamily: string) {
  return function fontLoader(options: NextFontOptions = {}): NextFontResult {
    return {
      className: "",
      variable: options.variable ?? defaultVar,
      style: { fontFamily: fallbackFamily },
    };
  };
}

export const Noto_Sans_SC = makeFont("--font-zh", "var(--font-zh)");
export const LINE_Seed_JP = makeFont("--font-ja", "var(--font-ja)");
export const Klee_One = makeFont("--font-klee", "var(--font-klee)");
