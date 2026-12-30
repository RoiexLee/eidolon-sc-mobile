// Speech recognition hot words builder, faithfully ported from `backend/src/eidolon/hot_words.py`
// and `backend/src/eidolon/bailian.py` (`_vocabulary`).

import type { PublicCatalog } from "@mobile/engine/catalogTypes";

/** Maximum character length for a non-ASCII hot word (DashScope limit). */
export const MAX_HOT_WORD_CHARACTERS = 15;

/** Maximum whitespace-separated word count for an ASCII-only hot word (DashScope limit). */
export const MAX_HOT_WORD_WORDS = 7;

/** Default DashScope weight for CJK / numeric hot words (recommended 1-5). */
export const HOT_WORD_WEIGHT = 4;

/** DashScope super hot word weight for Latin-letter names (e.g. L'Antica, noctchill). */
export const LATIN_HOT_WORD_WEIGHT = 50;

/** Maximum number of super hot words DashScope accepts per task. */
export const MAX_LATIN_HOT_WORDS = 50;

const ASCII_RE = /^[\x00-\x7f]*$/;
const ASCII_LETTER_RE = /[A-Za-z]/;

function isAscii(word: string): boolean {
  return ASCII_RE.test(word);
}

function hasAsciiLetter(word: string): boolean {
  return ASCII_LETTER_RE.test(word);
}

function codePointLength(word: string): number {
  return Array.from(word).length;
}

function fitsHotWordLimit(word: string): boolean {
  if (isAscii(word)) {
    const parts = word.trim().split(/\s+/).filter(Boolean);
    return parts.length > 0 && parts.length <= MAX_HOT_WORD_WORDS;
  }
  return codePointLength(word) <= MAX_HOT_WORD_CHARACTERS;
}

/**
 * Extracts ordered, deduplicated speech recognition hot words from the bundled public catalog:
 * readings first, then characters' Chinese full names and derived given names (stripping surname
 * length inferred from readings), then unit names. Lone surnames, single characters, and words
 * exceeding DashScope length limits are excluded.
 */
export function buildHotWords(catalog: PublicCatalog): string[] {
  const readings = catalog.readings ?? [];
  const characters = catalog.characters ?? [];
  const units = catalog.world?.units ?? [];

  const surnames = new Set<string>();
  for (const r of readings) {
    const written = r.written;
    if (!written) continue;
    for (const c of characters) {
      if (c.name.startsWith(written) && c.name !== written) {
        surnames.add(written);
      }
    }
  }

  const found: string[] = [];
  for (const r of readings) {
    if (r.written) found.push(r.written);
  }

  for (const character of characters) {
    const nameZh = character.name_zh;
    if (!nameZh) continue;
    found.push(nameZh);

    let surnameLength: number | null = null;
    for (const surname of surnames) {
      if (character.name.startsWith(surname)) {
        const len = codePointLength(surname);
        if (surnameLength === null || len > surnameLength) {
          surnameLength = len;
        }
      }
    }
    if (surnameLength !== null) {
      const given = Array.from(nameZh).slice(surnameLength).join("");
      if (given) found.push(given);
    }
  }

  for (const unit of units) {
    if (unit.name) found.push(unit.name);
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of found) {
    const word = raw.trim();
    if (codePointLength(word) <= 1 || surnames.has(word) || seen.has(word)) {
      continue;
    }
    if (!fitsHotWordLimit(word)) {
      continue;
    }
    seen.add(word);
    result.push(word);
  }

  return result;
}

/**
 * Builds Alibaba Cloud Model Studio (DashScope) `parameters.vocabulary` map:
 * the first 50 ASCII words containing at least one Latin letter receive super weight 50,
 * while all other valid words (including pure numbers like `283` and CJK names) receive weight 4.
 */
export function buildBailianVocabulary(words: readonly string[]): Record<string, number> {
  const validWords: string[] = [];
  const seen = new Set<string>();

  for (const raw of words) {
    const word = raw.trim();
    if (codePointLength(word) <= 1 || seen.has(word) || !fitsHotWordLimit(word)) {
      continue;
    }
    seen.add(word);
    validWords.push(word);
  }

  const superWords = new Set<string>();
  for (const word of validWords) {
    if (superWords.size >= MAX_LATIN_HOT_WORDS) break;
    if (isAscii(word) && hasAsciiLetter(word)) {
      superWords.add(word);
    }
  }

  const vocabulary: Record<string, number> = {};
  for (const word of validWords) {
    vocabulary[word] = superWords.has(word) ? LATIN_HOT_WORD_WEIGHT : HOT_WORD_WEIGHT;
  }
  return vocabulary;
}
