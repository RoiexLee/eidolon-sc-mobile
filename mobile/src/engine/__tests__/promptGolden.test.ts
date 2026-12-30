// Golden snapshot parity tests comparing the standalone TypeScript prompt engine against
// exact SHA-256 fingerprints & outputs captured from upstream `eidolon-sc-backend` (Python).

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { ProducerProfile } from "@/lib/api";
import { buildSystemPrompt } from "@mobile/engine/prompt/builder";
import { getBundledCharacter, getPublicCatalog, listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { buildProducerPrompt } from "@mobile/engine/prompt/producer";
import { herBirthdayLine, todayLines, tokyoDate } from "@mobile/engine/prompt/today";
import { buildWorldPrompt } from "@mobile/engine/prompt/world";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const GOLDEN_PROFILE: ProducerProfile = {
  form_of_address: "制作人",
  gender: "male",
  timezone: "Asia/Shanghai",
  birthday: { month: 4, day: 25 },
  city: {
    name: "上海",
    adm2: "上海市",
    adm1: "上海市",
    country: "中国",
    latitude: 31.23,
    longitude: 121.47,
  },
};

// Captured directly from upstream `eidolon-sc-backend:latest` (`world.py`, `today.py`, `producer.py`)
// using the repository's `characters/characters.toml` + `characters/world.json`.
const UPSTREAM_PRODUCER_PROMPT_SHA256 =
  "5df5123caa1ecff1c4b59bb2a7cc0eb9e1edab38bd041061467df8891a3e914a";

const UPSTREAM_CASES = [
  {
    characterId: "mano",
    label: "mano_birthday",
    iso: "2026-04-25T15:00:00+09:00",
    worldSha256: "cf775e35c228bc112ae30980f796aa9701695ef6fc0079a032a06d21998ce7ce",
    sheetSha256: "d5db2638387969e0fa70f0420f37cd71c8d7e47bedaabd3a11dffd096a0247bc",
    birthdayLine: "你的生日是4月25日。",
    upstreamTodayLines: [
      "今天是你的生日。可以自然地提起一两次，不要每句都提；不向制作人要礼物；制作人祝福你就接受。",
      "今天是5年前你站上「THE IDOLM@STER SHINY COLORS 3rd LIVE TOUR PIECE ON PLANET」第4天的日子（2021年4月25日，東京ガーデンシアター）。那是过去的事，今天没有这场演出；可以当回忆顺口提一句，不要说成今天的事。",
    ],
  },
  {
    characterId: "mano",
    label: "greenery_day",
    iso: "2026-05-04T20:00:00+09:00",
    worldSha256: "68e543dadc73f0f071f1e2e5bdbf5b2333f5edaee95117fc756561cc71e7c270",
    sheetSha256: "d5db2638387969e0fa70f0420f37cd71c8d7e47bedaabd3a11dffd096a0247bc",
    birthdayLine: "你的生日是4月25日。",
    upstreamTodayLines: [
      "今天是浅倉透的生日。你知道这件事，制作人提起时能接上；不用主动提。",
      "今天是日本的节假日：みどりの日。制作人提起再说，不用主动提。",
    ],
  },
  {
    characterId: "toru",
    label: "mano_birthday",
    iso: "2026-04-25T15:00:00+09:00",
    worldSha256: "a89a35b782b9cceb0d953e4bdad3edc98ea062c11bd08fd2009c67a1da4471a5",
    sheetSha256: "3f5cdf5a970e59d28c1890dd2bed442aacc89cf4ead0f7be0488f2dc9fc013e0",
    birthdayLine: "你的生日是5月4日。",
    upstreamTodayLines: [
      "今天是櫻木真乃的生日。你知道这件事，制作人提起时能接上；不用主动提。",
      "今天是5年前你站上「THE IDOLM@STER SHINY COLORS 3rd LIVE TOUR PIECE ON PLANET」第4天的日子（2021年4月25日，東京ガーデンシアター）。那是过去的事，今天没有这场演出；可以当回忆顺口提一句，不要说成今天的事。",
    ],
  },
  {
    characterId: "toru",
    label: "greenery_day",
    iso: "2026-05-04T20:00:00+09:00",
    worldSha256: "82b5e96a25cc604773335ffcfd52f4a1d17168c22979d89b0212f4a9eef7aafb",
    sheetSha256: "3f5cdf5a970e59d28c1890dd2bed442aacc89cf4ead0f7be0488f2dc9fc013e0",
    birthdayLine: "你的生日是5月4日。",
    upstreamTodayLines: [
      "今天是你的生日。可以自然地提起一两次，不要每句都提；不向制作人要礼物；制作人祝福你就接受。",
      "今天是日本的节假日：みどりの日。制作人提起再说，不用主动提。",
    ],
  },
  {
    characterId: "hazuki",
    label: "mano_birthday",
    iso: "2026-04-25T15:00:00+09:00",
    worldSha256: "0aedd3a04b7e8ac603b5979ef9967368916ea19f5b3f874eab0a0fa32cced940",
    sheetSha256: "6fcd47456d95246a5f633d88d7dd373d39534dcd773992279e450d670a79f0ea",
    birthdayLine: "你的生日是2月3日。",
    upstreamTodayLines: [
      "今天是櫻木真乃的生日。你知道这件事，制作人提起时能接上；不用主动提。",
    ],
  },
  {
    characterId: "hazuki",
    label: "greenery_day",
    iso: "2026-05-04T20:00:00+09:00",
    worldSha256: "0aedd3a04b7e8ac603b5979ef9967368916ea19f5b3f874eab0a0fa32cced940",
    sheetSha256: "6fcd47456d95246a5f633d88d7dd373d39534dcd773992279e450d670a79f0ea",
    birthdayLine: "你的生日是2月3日。",
    upstreamTodayLines: [
      "今天是浅倉透的生日。你知道这件事，制作人提起时能接上；不用主动提。",
      "今天是日本的节假日：みどりの日。制作人提起再说，不用主动提。",
    ],
  },
] as const;

describe("Golden Prompt Snapshot Parity (TS vs Upstream Python Backend)", () => {
  it("strips all CV names and sources metadata from compiled publicCatalog.json (ADR-0008)", () => {
    const serialized = JSON.stringify(getPublicCatalog());
    expect(serialized).not.toContain('"cv":');
    expect(serialized).not.toContain('"sources":');
    expect(serialized).not.toContain("関根瞳");
    expect(serialized).not.toContain("近藤玲奈");
  });

  it("matches upstream producer_prompt byte-for-byte (and appends local city line when configured)", () => {
    const renderedBase = buildProducerPrompt({ ...GOLDEN_PROFILE, city: null });
    expect(sha256(renderedBase)).toBe(UPSTREAM_PRODUCER_PROMPT_SHA256);

    const renderedWithCity = buildProducerPrompt(GOLDEN_PROFILE);
    expect(renderedWithCity.startsWith(renderedBase)).toBe(true);
    expect(renderedWithCity).toContain("上海（中国）");
  });

  it.each(UPSTREAM_CASES)(
    "matches upstream world_prompt, sheet, birthday, and today_lines for $characterId ($label)",
    ({ characterId, iso, worldSha256, sheetSha256, birthdayLine, upstreamTodayLines }) => {
      const catalog = getPublicCatalog();
      const allCharacters = listBundledCharacters();
      const character = getBundledCharacter(characterId);
      expect(character).toBeDefined();

      const now = new Date(iso);
      const tday = tokyoDate(now);

      // 1. Character sheet & birthday line match upstream byte-for-byte.
      expect(sha256(character!.sheet.trim())).toBe(sheetSha256);
      expect(herBirthdayLine(character!)).toBe(birthdayLine);

      // 2. Full world.prompt(name, today) matches upstream byte-for-byte (including future "将于" dates,
      //    consecutive same-venue collapsing, and staff branch for hazuki).
      const worldPrompt = buildWorldPrompt(catalog.world, character!.name, tday);
      expect(sha256(worldPrompt)).toBe(worldSha256);

      // 3. Every upstream today_lines item is reproduced verbatim.
      const lines = todayLines(now, character!, allCharacters, catalog.world);
      for (const expectedLine of upstreamTodayLines) {
        expect(lines).toContain(expectedLine);
      }

      // 4. Full assembled system prompt contains all core sections and respects ADR-0020 cache split.
      const built = buildSystemPrompt({
        character: character!,
        world: catalog.world,
        allCharacters,
        producer: GOLDEN_PROFILE,
        now,
        producerTimeZone: "Asia/Shanghai",
      });
      expect(built.messages).toHaveLength(2);
      expect(built.messages[0].cache).toBe(true);
      expect(built.messages[1].cache).toBe(false);
      expect(built.stableText).toContain(worldPrompt);
      expect(built.stableText).toContain(birthdayLine);
      expect(built.stableText).toContain(buildProducerPrompt(GOLDEN_PROFILE));
      for (const expectedLine of upstreamTodayLines) {
        expect(built.dynamicText).toContain(expectedLine);
      }
    },
  );
});
