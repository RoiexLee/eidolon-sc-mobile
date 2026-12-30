// Public bundled catalog loader and API Character mapper.

import type { Character, Greeting, Stand } from "@/lib/api";
import rawPublicCatalog from "../../generated/publicCatalog.json";
import type {
  BundledBarConfig,
  BundledBarLines,
  BundledBarVisits,
  BundledCharacter,
  BundledDrink,
  BundledGift,
  BundledJob,
  BundledLetterMusicEntry,
  BundledLetterOccasion,
  BundledPhotoTags,
  BundledPlace,
  BundledWorld,
  PublicCatalog,
} from "../catalogTypes";

let testCatalogOverride: PublicCatalog | null = null;
let loadedCatalog: PublicCatalog | null = null;

const PAIRED_TAGS = ["whisper", "emphasis", "soft", "fast", "slow", "stress", "forceful"];
const PAIRED_TAG_RE = new RegExp(`</?(?:${PAIRED_TAGS.join("|")})>`, "g");
const BRACKET_CUE_RE = /\[[A-Za-z][A-Za-z ,'-]*\]/g;
const MULTI_SPACE_RE = / {2,}/g;

/** Removes voice delivery cues (e.g. `[shyly]`, `<whisper>...</whisper>`) for display text. */
function stripDeliveryCues(text: string): string {
  return text
    .replace(BRACKET_CUE_RE, "")
    .replace(PAIRED_TAG_RE, "")
    .replace(MULTI_SPACE_RE, " ")
    .trim();
}

export function getPublicCatalog(): PublicCatalog {
  if (testCatalogOverride !== null) {
    return testCatalogOverride;
  }
  if (loadedCatalog === null) {
    loadedCatalog = rawPublicCatalog as unknown as PublicCatalog;
  }
  return loadedCatalog;
}

export function setPublicCatalogForTest(catalog: PublicCatalog | null): void {
  testCatalogOverride = catalog;
}

export function listBundledCharacters(): BundledCharacter[] {
  return [...getPublicCatalog().characters].sort((a, b) => {
    const aNull = a.idol_id === null ? 1 : 0;
    const bNull = b.idol_id === null ? 1 : 0;
    if (aNull !== bNull) return aNull - bNull;
    return (a.idol_id ?? 0) - (b.idol_id ?? 0);
  });
}

export function getBundledCharacter(id: string): BundledCharacter | undefined {
  return getPublicCatalog().characters.find((c) => c.id === id);
}

export function listBundledJobs(): readonly BundledJob[] {
  return getPublicCatalog().jobs ?? [];
}

export function getBundledJob(id: string): BundledJob | undefined {
  return listBundledJobs().find((j) => j.id === id);
}

export function getBundledGift(id: string): BundledGift | undefined {
  return (getPublicCatalog().gifts ?? []).find((g) => g.id === id);
}

export function listBundledPlaces(): readonly BundledPlace[] {
  return getPublicCatalog().places ?? [];
}

export function getBundledPlace(id: string): BundledPlace | undefined {
  return listBundledPlaces().find((p) => p.id === id);
}

export function listBundledDrinks(): readonly BundledDrink[] {
  return getPublicCatalog().drinks ?? [];
}

export function getBundledDrink(id: string): BundledDrink | undefined {
  return listBundledDrinks().find((d) => d.id === id);
}

export function getBundledBarLines(): BundledBarLines | null {
  return getPublicCatalog().barLines ?? null;
}

export function getBundledBarVisits(): BundledBarVisits | null {
  return getPublicCatalog().barVisits ?? null;
}

export function getBundledBarConfig(): BundledBarConfig {
  const catalog = getPublicCatalog();
  return {
    drinks: catalog.drinks ?? [],
    lines: catalog.barLines ?? null,
    visits: catalog.barVisits ?? null,
  };
}

export function listBundledLetterMusic(): readonly BundledLetterMusicEntry[] {
  return getPublicCatalog().letterMusic ?? [];
}

export function getBundledLetterMusic(
  occasion: BundledLetterOccasion,
): BundledLetterMusicEntry | undefined {
  return listBundledLetterMusic().find((entry) => entry.occasion === occasion);
}

export function getBundledPhotoTags(): BundledPhotoTags | null {
  return getPublicCatalog().photoTags ?? null;
}

function buildCharacterStand(
  char: BundledCharacter,
  standAssetsUrl?: string | null,
): Stand | null {
  const baseUrl = standAssetsUrl?.trim().replace(/\/+$/, "");
  if (!baseUrl || char.idol_id === null || char.default_outfit === null) {
    return null;
  }
  return {
    default_outfit: {
      id: char.default_outfit,
      url: `${baseUrl}/spine/idols/${char.default_outfit}/`,
    },
    outfits_url: `${baseUrl}/outfits/${char.idol_id}.json`,
  };
}

export function toApiCharacter(
  char: BundledCharacter,
  world: BundledWorld,
  standAssetsUrl?: string | null,
): Character {
  let unit: string | null = null;
  let unit_reading: string | null = null;
  let unit_order: number | null = null;

  const units = world?.units ?? [];
  for (let i = 0; i < units.length; i += 1) {
    if (units[i].members.includes(char.name)) {
      unit = units[i].name;
      unit_reading = units[i].reading ?? null;
      unit_order = i;
      break;
    }
  }

  let greeting: Greeting | null = null;
  if (char.greeting && char.greeting_subtitle) {
    greeting = {
      ja: stripDeliveryCues(char.greeting),
      subtitle: char.greeting_subtitle,
      audio_url: null,
    };
  }

  return {
    id: char.id,
    name: char.name,
    intro: char.intro,
    avatar_url: char.avatar_uri,
    scsp_avatar_url: char.scsp_avatar_uri,
    color: char.color,
    birthday: char.birthday ?? "",
    background_url: char.background_uri,
    stand: buildCharacterStand(char, standAssetsUrl),
    idol_id: char.idol_id,
    short_name: char.short_name || null,
    name_zh: char.name_zh || null,
    name_kana: char.name_kana || null,
    name_romaji: char.name_romaji || null,
    unit,
    unit_reading,
    unit_order,
    greeting,
    call_opener: null,
    call_poster_url: null,
    voxels_url: null,
  };
}
