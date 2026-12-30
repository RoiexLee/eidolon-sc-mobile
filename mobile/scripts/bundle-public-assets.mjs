#!/usr/bin/env node
/**
 * Compiles upstream public assets (`../characters/`) into mobile build artifacts:
 *   1. `mobile/src/generated/publicCatalog.json` — minified 29-character sheets/facts/metadata,
 *      `world.json` (with all `sources` arrays stripped), and `readings.toml`.
 *   2. `mobile/assets/bundled/**` + `mobile/src/generated/publicAssetMap.ts` — static Metro
 *      `require()` lookup table keyed by `bundle://<relativePath>`.
 *
 * Explicitly excludes non-runtime / copyright-sensitive maintainer files:
 *   - `characters/facts/*.sources.md`
 *   - `characters/world-corrections.json`
 *   - `characters/{sheets,facts}/example.md`
 *   - all `"sources"` arrays inside `characters/world.json`
 */

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(mobileRoot, "..");
const charactersRoot = path.join(repoRoot, "characters");
const generatedDir = path.join(mobileRoot, "src", "generated");
const bundledAssetsDir = path.join(mobileRoot, "assets", "bundled");

function stripPrivateMetadata(value) {
  if (Array.isArray(value)) {
    return value.map(stripPrivateMetadata);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // Strip maintainer provenance URLs (`sources`) and voice actress names (`cv`, ADR-0008).
      if (k === "sources" || k === "cv") continue;
      out[k] = stripPrivateMetadata(v);
    }
    return out;
  }
  return value;
}

/** Splits `facts/<id>.md` by Markdown headings (matching `backend/src/eidolon/characters.py:parse_facts`). */
function parseFacts(markdown) {
  const entries = [];
  let heading = "";
  let lines = [];

  const flush = () => {
    const body = lines.join("\n").trim();
    if (heading && body) {
      entries.push({ heading, body });
    }
    lines = [];
  };

  for (const rawLine of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(rawLine);
    if (m) {
      flush();
      heading = m[1].trim();
    } else if (heading) {
      lines.push(rawLine);
    }
  }
  flush();
  return entries;
}

const VALID_JOB_ID_RE = /^[a-z0-9_-]+$/;
const VALID_JOB_CATEGORIES = new Set(["practice", "appearance", "business", "private"]);
const VALID_JOB_SLOTS = ["morning", "afternoon", "evening"];
const VALID_JOB_SLOT_SET = new Set(VALID_JOB_SLOTS);

/** Parses and validates `characters/jobs.toml` matching `backend/src/eidolon/job_list.py`. */
function parseJobs(jobsPath) {
  if (!existsSync(jobsPath)) {
    throw new Error(`Missing upstream jobs.toml at ${jobsPath}`);
  }
  const parsed = parseToml(readFileSync(jobsPath, "utf8"));
  const entries = parsed.jobs;
  if (!Array.isArray(entries)) {
    throw new Error(`Invalid jobs.toml at ${jobsPath}: expected [[jobs]] array`);
  }

  const seenIds = new Set();
  const jobs = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Invalid [[jobs]] entry in ${jobsPath}: expected table`);
    }
    const label = typeof entry.id === "string" ? entry.id : "(missing id)";
    for (const field of ["id", "name", "note", "category", "length"]) {
      if (!(field in entry)) {
        throw new Error(`Job ${label} is missing required field "${field}"`);
      }
    }
    const { id, name, note, category, length } = entry;
    if (typeof id !== "string" || !VALID_JOB_ID_RE.test(id)) {
      throw new Error(`Job id "${String(id)}" must match ${VALID_JOB_ID_RE}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate job id "${id}" in ${jobsPath}`);
    }
    for (const [fieldName, value] of [["name", name], ["note", note]]) {
      if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)) {
        throw new Error(`Job "${id}" field "${fieldName}" must be a non-empty single-line string`);
      }
    }
    if (typeof category !== "string" || !VALID_JOB_CATEGORIES.has(category)) {
      throw new Error(`Job "${id}" has invalid category "${String(category)}"`);
    }
    if (typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > VALID_JOB_SLOTS.length) {
      throw new Error(`Job "${id}" has invalid length "${String(length)}" (expected 1, 2, or 3)`);
    }

    let slots = null;
    if (entry.slots !== undefined && entry.slots !== null) {
      if (
        !Array.isArray(entry.slots) ||
        entry.slots.length === 0 ||
        entry.slots.some((s) => typeof s !== "string" || !VALID_JOB_SLOT_SET.has(s))
      ) {
        throw new Error(`Job "${id}" has invalid slots ${JSON.stringify(entry.slots)}`);
      }
      if (length === VALID_JOB_SLOTS.length) {
        throw new Error(`Job "${id}" spans the whole day (length=3) and must not specify slots`);
      }
      slots = VALID_JOB_SLOTS.filter((s) => entry.slots.includes(s));
    }

    let places = null;
    if (entry.places !== undefined && entry.places !== null) {
      if (
        !Array.isArray(entry.places) ||
        entry.places.some((p) => typeof p !== "string" || !p.trim())
      ) {
        throw new Error(`Job "${id}" has invalid places ${JSON.stringify(entry.places)}`);
      }
      places = [...entry.places];
    }

    seenIds.add(id);
    jobs.push({ id, name, note, category, length, slots, places });
  }
  return jobs;
}

const VALID_PLACE_CATEGORIES = new Set([
  "cafe",
  "park",
  "shrine",
  "shopping-street",
  "fashion-street",
  "books",
  "mall",
  "seaside",
  "amusement",
  "museum",
  "night-view",
  "bath",
  "seasonal",
  "venue",
]);
const VALID_PLACE_SEASONS = ["spring", "summer", "autumn", "winter"];
const VALID_PLACE_SEASON_SET = new Set(VALID_PLACE_SEASONS);

/** Parses and validates `characters/places.toml` matching `backend/src/eidolon/place_pool.py`. */
function parsePlaces(placesPath) {
  if (!existsSync(placesPath)) return [];
  const parsed = parseToml(readFileSync(placesPath, "utf8"));
  const entries = Array.isArray(parsed.places) ? parsed.places : [];
  const seenIds = new Set();
  const places = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Invalid [[places]] entry in ${placesPath}`);
    }
    const id = String(entry.id || "");
    if (!VALID_JOB_ID_RE.test(id)) {
      throw new Error(`Invalid place id "${id}" in ${placesPath}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate place id "${id}" in ${placesPath}`);
    }
    const category = String(entry.category || "");
    if (!VALID_PLACE_CATEGORIES.has(category)) {
      throw new Error(`Place "${id}" has invalid category "${category}"`);
    }
    for (const fieldName of ["name", "area", "note"]) {
      const val = entry[fieldName];
      if (typeof val !== "string" || !val.trim() || /[\r\n]/.test(val)) {
        throw new Error(`Place "${id}" field "${fieldName}" must be a non-empty single-line string`);
      }
    }
    if (typeof entry.lat !== "number" || typeof entry.lon !== "number") {
      throw new Error(`Place "${id}" must have numeric lat/lon`);
    }

    const idols = Array.isArray(entry.idols) ? entry.idols.map(String) : [];
    const venues = Array.isArray(entry.venues) ? entry.venues.map(String) : [];
    let seasons = null;
    if (entry.seasons !== undefined && entry.seasons !== null) {
      if (
        !Array.isArray(entry.seasons) ||
        entry.seasons.length === 0 ||
        entry.seasons.some((s) => typeof s !== "string" || !VALID_PLACE_SEASON_SET.has(s))
      ) {
        throw new Error(`Place "${id}" has invalid seasons`);
      }
      seasons = VALID_PLACE_SEASONS.filter((s) => entry.seasons.includes(s));
    }

    let slots = null;
    if (entry.slots !== undefined && entry.slots !== null) {
      if (
        !Array.isArray(entry.slots) ||
        entry.slots.length === 0 ||
        entry.slots.some((s) => typeof s !== "string" || !VALID_JOB_SLOT_SET.has(s))
      ) {
        throw new Error(`Place "${id}" has invalid slots`);
      }
      slots = VALID_JOB_SLOTS.filter((s) => entry.slots.includes(s));
    }

    // Never ship maintainer `source` citation URLs to client; preserve only boolean holy-site flag.
    const is_holy_site = typeof entry.source === "string" && entry.source.trim().length > 0;

    seenIds.add(id);
    places.push({
      id,
      name: entry.name,
      area: entry.area,
      lat: entry.lat,
      lon: entry.lon,
      category,
      note: entry.note,
      idols,
      is_holy_site,
      seasons,
      slots,
      venues,
    });
  }
  return places;
}

const VALID_DRINK_FLAVORS = new Set(["sweet", "bitter", "sour", "spicy", "bubbly"]);
const VALID_DRINK_KINDS = new Set(["girly", "manly", "classic", "classy", "promo"]);
const VALID_MIXED_METHODS = new Set(["mix", "blend"]);

/** Parses and validates `characters/drinks.toml` matching `backend/src/eidolon/drink_catalog.py`. */
function parseDrinks(drinksPath) {
  if (!existsSync(drinksPath)) return [];
  const parsed = parseToml(readFileSync(drinksPath, "utf8"));
  const entries = Array.isArray(parsed.drinks) ? parsed.drinks : [];
  const seenIds = new Set();
  const drinks = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Invalid [[drinks]] entry in ${drinksPath}`);
    }
    const id = String(entry.id || "");
    if (!VALID_JOB_ID_RE.test(id)) {
      throw new Error(`Invalid drink id "${id}" in ${drinksPath}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate drink id "${id}" in ${drinksPath}`);
    }
    for (const fieldName of ["name", "name_ja", "short_name", "description"]) {
      const val = entry[fieldName];
      if (typeof val !== "string" || !val.trim() || /[\r\n]/.test(val)) {
        throw new Error(`Drink "${id}" field "${fieldName}" must be a non-empty single-line string`);
      }
    }
    const flavor = String(entry.flavor || "");
    const kind = String(entry.kind || "");
    if (!VALID_DRINK_FLAVORS.has(flavor)) {
      throw new Error(`Drink "${id}" has invalid flavor "${flavor}"`);
    }
    if (!VALID_DRINK_KINDS.has(kind)) {
      throw new Error(`Drink "${id}" has invalid kind "${kind}"`);
    }

    seenIds.add(id);
    if (entry.method === "bottle") {
      if (typeof entry.karmotrine !== "number" || !Number.isInteger(entry.karmotrine)) {
        throw new Error(`Bottled drink "${id}" must have integer karmotrine`);
      }
      drinks.push({
        id,
        name: entry.name,
        name_ja: entry.name_ja,
        short_name: entry.short_name,
        flavor,
        kind,
        description: entry.description,
        method: "bottle",
        karmotrine: entry.karmotrine,
      });
    } else {
      if (typeof entry.method !== "string" || !VALID_MIXED_METHODS.has(entry.method)) {
        throw new Error(`Mixed drink "${id}" has invalid method "${String(entry.method)}"`);
      }
      for (const ing of ["adelhyde", "bronson_extract", "powdered_delta", "flanergide"]) {
        if (typeof entry[ing] !== "number" || !Number.isInteger(entry[ing])) {
          throw new Error(`Mixed drink "${id}" field "${ing}" must be an integer`);
        }
      }
      const karmotrine =
        entry.karmotrine === "optional"
          ? "optional"
          : typeof entry.karmotrine === "number" && Number.isInteger(entry.karmotrine)
            ? entry.karmotrine
            : null;
      if (karmotrine === null) {
        throw new Error(`Mixed drink "${id}" has invalid karmotrine`);
      }
      if (typeof entry.ice !== "boolean" || typeof entry.aged !== "boolean") {
        throw new Error(`Mixed drink "${id}" must specify boolean ice and aged`);
      }
      const big = entry.big === undefined ? false : entry.big;
      if (typeof big !== "boolean") {
        throw new Error(`Mixed drink "${id}" field "big" must be boolean`);
      }
      if (typeof entry.page !== "number" || !Number.isInteger(entry.page) || entry.page < 1) {
        throw new Error(`Mixed drink "${id}" must have positive integer page`);
      }
      drinks.push({
        id,
        name: entry.name,
        name_ja: entry.name_ja,
        short_name: entry.short_name,
        flavor,
        kind,
        description: entry.description,
        method: entry.method,
        adelhyde: entry.adelhyde,
        bronson_extract: entry.bronson_extract,
        powdered_delta: entry.powdered_delta,
        flanergide: entry.flanergide,
        karmotrine,
        ice: entry.ice,
        aged: entry.aged,
        big,
        page: entry.page,
      });
    }
  }
  return drinks;
}

const VALID_BAR_EMOTIONS = new Set([
  "calm",
  "happy",
  "shy",
  "surprised",
  "sad",
  "angry",
  "thinking",
]);
const BAR_ORDER_PHRASINGS = [
  "name",
  "name_big",
  "flavor",
  "kind",
  "conditions",
  "analogy",
  "my_favorite",
  "your_call",
  "usual",
];
const BAR_REACTION_TIERS = ["best", "right", "wrong"];
const BAR_FAREWELL_SOBRIETIES = ["sober", "drunk"];

function parseBarLineGroup(list, label) {
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`bar_lines.toml group "${label}" must be a non-empty array`);
  }
  return list.map((entry, idx) => {
    if (!entry || typeof entry !== "object") {
      throw new Error(`bar_lines.toml ${label}[${idx}] must be a table`);
    }
    if (typeof entry.ja !== "string" || typeof entry.zh !== "string") {
      throw new Error(`bar_lines.toml ${label}[${idx}] requires ja and zh strings`);
    }
    const emotion = entry.emotion === undefined ? "calm" : String(entry.emotion);
    if (!VALID_BAR_EMOTIONS.has(emotion)) {
      throw new Error(`bar_lines.toml ${label}[${idx}] has invalid emotion "${emotion}"`);
    }
    return { ja: entry.ja, zh: entry.zh, emotion };
  });
}

/** Parses and validates `characters/bar_lines.toml` matching `backend/src/eidolon/bar_lines.py`. */
function parseBarLines(barLinesPath) {
  if (!existsSync(barLinesPath)) return null;
  const parsed = parseToml(readFileSync(barLinesPath, "utf8"));
  if (!Array.isArray(parsed.enjoy) || parsed.enjoy.length === 0) {
    throw new Error(`bar_lines.toml requires non-empty enjoy array`);
  }
  const enjoy = parsed.enjoy.map(String);

  const orders = {};
  const rawOrders = parsed.orders && typeof parsed.orders === "object" ? parsed.orders : {};
  for (const key of BAR_ORDER_PHRASINGS) {
    orders[key] = parseBarLineGroup(rawOrders[key], `orders.${key}`);
  }

  const no_alcohol = parseBarLineGroup(parsed.no_alcohol, "no_alcohol");

  const reactions = {};
  const rawReactions =
    parsed.reactions && typeof parsed.reactions === "object" ? parsed.reactions : {};
  for (const key of BAR_REACTION_TIERS) {
    reactions[key] = parseBarLineGroup(rawReactions[key], `reactions.${key}`);
  }

  const farewells = {};
  const rawFarewells =
    parsed.farewells && typeof parsed.farewells === "object" ? parsed.farewells : {};
  for (const key of BAR_FAREWELL_SOBRIETIES) {
    farewells[key] = parseBarLineGroup(rawFarewells[key], `farewells.${key}`);
  }

  return { enjoy, orders, no_alcohol, reactions, farewells };
}

const VALID_BAR_MOODS = new Set(["happy", "annoyed", "tired", "down", "calm"]);

/** Parses and validates `characters/bar_visits.toml` matching `backend/src/eidolon/bar_visits.py`. */
function parseBarVisits(barVisitsPath) {
  if (!existsSync(barVisitsPath)) return null;
  const parsed = parseToml(readFileSync(barVisitsPath, "utf8"));
  const rawReasons = Array.isArray(parsed.reasons) ? parsed.reasons : [];
  const rawTopics = Array.isArray(parsed.topics) ? parsed.topics : [];

  const seenReasonIds = new Set();
  const reasons = rawReasons.map((entry) => {
    const id = String(entry?.id || "");
    if (!VALID_JOB_ID_RE.test(id) || seenReasonIds.has(id)) {
      throw new Error(`Invalid or duplicate bar reason id "${id}"`);
    }
    const mood = String(entry?.mood || "");
    if (!VALID_BAR_MOODS.has(mood)) {
      throw new Error(`Bar reason "${id}" has invalid mood "${mood}"`);
    }
    if (typeof entry?.note !== "string" || !entry.note.trim()) {
      throw new Error(`Bar reason "${id}" requires non-empty note`);
    }
    seenReasonIds.add(id);
    return {
      id,
      note: entry.note,
      mood,
      not_for: Array.isArray(entry.not_for) ? entry.not_for.map(String) : [],
    };
  });

  const seenTopicIds = new Set();
  const topics = rawTopics.map((entry) => {
    const id = String(entry?.id || "");
    if (!VALID_JOB_ID_RE.test(id) || seenTopicIds.has(id)) {
      throw new Error(`Invalid or duplicate bar topic id "${id}"`);
    }
    if (typeof entry?.note !== "string" || !entry.note.trim()) {
      throw new Error(`Bar topic "${id}" requires non-empty note`);
    }
    seenTopicIds.add(id);
    return {
      id,
      note: entry.note,
      not_for: Array.isArray(entry.not_for) ? entry.not_for.map(String) : [],
    };
  });

  return { reasons, topics };
}

const VALID_LETTER_OCCASIONS = new Set([
  "close",
  "intimate",
  "complete",
  "her_birthday",
  "producer_birthday",
  "anniversary",
]);

/** Parses and validates `characters/letter_music.toml` matching `backend/src/eidolon/letter_music.py`. */
function parseLetterMusic(letterMusicPath) {
  if (!existsSync(letterMusicPath)) return [];
  const parsed = parseToml(readFileSync(letterMusicPath, "utf8"));
  const entries = [];
  for (const [occasion, raw] of Object.entries(parsed)) {
    if (!VALID_LETTER_OCCASIONS.has(occasion)) {
      throw new Error(`Unknown letter_music occasion "${occasion}"`);
    }
    if (!raw || typeof raw !== "object" || typeof raw.file !== "string" || !raw.file.trim()) {
      throw new Error(`letter_music [${occasion}] requires non-empty file`);
    }
    const climax = typeof raw.climax === "number" ? raw.climax : null;
    const fade = typeof raw.fade === "number" ? raw.fade : null;
    const loop =
      Array.isArray(raw.loop) &&
      raw.loop.length === 2 &&
      typeof raw.loop[0] === "number" &&
      typeof raw.loop[1] === "number"
        ? [raw.loop[0], raw.loop[1]]
        : null;
    entries.push({
      occasion,
      file: raw.file,
      climax,
      fade,
      loop,
    });
  }
  return entries;
}

const PHOTO_CROSSINGS = [
  "nudity",
  "underwear",
  "exposure",
  "bathing",
  "pose",
  "expression",
  "appearance",
  "style",
  "people",
];

/** Parses `backend/src/eidolon/photo_tags.json` using an explicit whitelist schema. */
function parsePhotoTags(photoTagsPath) {
  if (!existsSync(photoTagsPath)) return null;
  const raw = JSON.parse(readFileSync(photoTagsPath, "utf8"));
  if (!raw || typeof raw !== "object") {
    throw new Error(`Invalid photo_tags.json at ${photoTagsPath}`);
  }
  const blocked = {};
  const rawBlocked = raw.blocked && typeof raw.blocked === "object" ? raw.blocked : {};
  for (const crossing of PHOTO_CROSSINGS) {
    const rule = rawBlocked[crossing];
    blocked[crossing] = {
      tags: Array.isArray(rule?.tags) ? rule.tags.map(String) : [],
      words: Array.isArray(rule?.words) ? rule.words.map(String) : [],
    };
  }
  const rewrites = {};
  if (raw.rewrites && typeof raw.rewrites === "object") {
    for (const [k, v] of Object.entries(raw.rewrites)) {
      if (typeof v === "string") rewrites[k] = v;
    }
  }
  return {
    model: typeof raw.model === "string" ? raw.model : "",
    known: Array.isArray(raw.known) ? raw.known.map(String) : [],
    rewrites,
    allowed: Array.isArray(raw.allowed) ? raw.allowed.map(String) : [],
    blocked,
  };
}

function main() {
  if (!existsSync(path.join(charactersRoot, "characters.toml"))) {
    throw new Error(`Missing upstream characters.toml at ${charactersRoot}`);
  }

  rmSync(bundledAssetsDir, { recursive: true, force: true });
  mkdirSync(generatedDir, { recursive: true });
  mkdirSync(bundledAssetsDir, { recursive: true });

  const rawChars = parseToml(readFileSync(path.join(charactersRoot, "characters.toml"), "utf8"));
  const charList = Array.isArray(rawChars.characters) ? rawChars.characters : [];
  if (charList.length === 0) {
    throw new Error("No [[characters]] entries found in characters.toml");
  }

  const assetEntries = new Map(); // bundle://rel -> relative require path from src/generated/
  let totalImageBytes = 0;

  const copyAsset = (relPath) => {
    if (!relPath || typeof relPath !== "string") return null;
    const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const src = path.join(charactersRoot, normalized);
    if (!existsSync(src)) return null;
    const dest = path.join(bundledAssetsDir, normalized);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    totalImageBytes += statSync(dest).size;
    const bundleUri = `bundle://${normalized}`;
    assetEntries.set(bundleUri, `../../assets/bundled/${normalized}`);
    return bundleUri;
  };

  const characters = charList.map((entry) => {
    const sheetPath = entry.sheet ? path.join(charactersRoot, entry.sheet) : null;
    const sheet = sheetPath && existsSync(sheetPath)
      ? readFileSync(sheetPath, "utf8").replace(/\r\n/g, "\n").trim()
      : "";

    const factsPath = entry.facts ? path.join(charactersRoot, entry.facts) : null;
    const facts = factsPath && existsSync(factsPath) && !String(entry.facts).endsWith(".sources.md")
      ? parseFacts(readFileSync(factsPath, "utf8"))
      : [];

    return {
      id: String(entry.id),
      name: String(entry.name),
      short_name: String(entry.short_name || entry.name),
      name_zh: String(entry.name_zh || ""),
      name_kana: String(entry.name_kana || ""),
      name_romaji: String(entry.name_romaji || ""),
      intro: String(entry.intro || ""),
      voice_id: String(entry.voice_id || ""),
      color: String(entry.color || "#1c2a4a"),
      birthday: typeof entry.birthday === "string" ? entry.birthday : null,
      age: typeof entry.age === "number" ? entry.age : null,
      idol_id: typeof entry.idol_id === "number" ? entry.idol_id : null,
      default_outfit: typeof entry.default_outfit === "string" ? entry.default_outfit : null,
      avatar_uri: copyAsset(entry.avatar),
      scsp_avatar_uri: copyAsset(entry.scsp_avatar),
      background_uri: copyAsset(entry.background),
      signature_uri: copyAsset(entry.signature),
      sheet,
      facts,
      speakers: Array.isArray(entry.speakers) ? entry.speakers.map(String) : [],
      liked_gifts: Array.isArray(entry.liked_gifts) ? entry.liked_gifts.map(String) : [],
      place_likes: Array.isArray(entry.place_likes) ? entry.place_likes.map(String) : [],
      bar_flavors: Array.isArray(entry.bar_flavors) ? entry.bar_flavors.map(String) : [],
      bar_kind: typeof entry.bar_kind === "string" ? entry.bar_kind : null,
      bar_favorites: Array.isArray(entry.bar_favorites) ? entry.bar_favorites.map(String) : [],
      bar_disliked_flavor:
        typeof entry.bar_disliked_flavor === "string" ? entry.bar_disliked_flavor : null,
      bar_tolerance: typeof entry.bar_tolerance === "string" ? entry.bar_tolerance : null,
      photo_tag: typeof entry.photo_tag === "string" ? entry.photo_tag : null,
      photo_appearance: typeof entry.photo_appearance === "string" ? entry.photo_appearance : null,
      greeting: typeof entry.greeting === "string" ? entry.greeting : null,
      greeting_subtitle: typeof entry.greeting_subtitle === "string" ? entry.greeting_subtitle : null,
      call_opener: typeof entry.call_opener === "string" ? entry.call_opener : null,
      call_opener_subtitle:
        typeof entry.call_opener_subtitle === "string" ? entry.call_opener_subtitle : null,
    };
  });

  // World data (strictly strip `sources` and `cv` per ADR-0008; never read `world-corrections.json`).
  const rawWorld = JSON.parse(readFileSync(path.join(charactersRoot, "world.json"), "utf8"));
  const world = stripPrivateMetadata(rawWorld);

  // Pronunciation dictionary (`readings.toml`).
  const readingsPath = path.join(charactersRoot, "readings.toml");
  const readings = [];
  if (existsSync(readingsPath)) {
    const parsedReadings = parseToml(readFileSync(readingsPath, "utf8"));
    const list = Array.isArray(parsedReadings.readings)
      ? parsedReadings.readings
      : Array.isArray(parsedReadings.entries)
        ? parsedReadings.entries
        : [];
    for (const r of list) {
      if (r && typeof r.written === "string") {
        readings.push({
          written: r.written,
          ...(typeof r.kana === "string" ? { kana: r.kana } : {}),
          ...(typeof r.phonemes === "string" ? { phonemes: r.phonemes } : {}),
        });
      }
    }
  }

  const copyRepoAsset = (absSrc, bundleRel) => {
    if (!existsSync(absSrc)) return null;
    const normalized = bundleRel.replace(/\\/g, "/").replace(/^\/+/, "");
    const dest = path.join(bundledAssetsDir, normalized);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(absSrc, dest);
    totalImageBytes += statSync(dest).size;
    const bundleUri = `bundle://${normalized}`;
    assetEntries.set(bundleUri, `../../assets/bundled/${normalized}`);
    return bundleUri;
  };

  // Gift catalog (`characters/gifts.toml`) & illustrations (`frontend/public/gifts/*.webp`).
  const giftsPath = path.join(charactersRoot, "gifts.toml");
  const gifts = [];
  if (existsSync(giftsPath)) {
    const parsedGifts = parseToml(readFileSync(giftsPath, "utf8"));
    const list = Array.isArray(parsedGifts.gifts) ? parsedGifts.gifts : [];
    for (const g of list) {
      if (!g || typeof g.id !== "string" || typeof g.name !== "string") continue;
      const imgSrc = path.join(repoRoot, "frontend", "public", "gifts", `${g.id}.webp`);
      const imageUri = copyRepoAsset(imgSrc, `gifts/${g.id}.webp`);
      gifts.push({
        id: g.id,
        name: g.name,
        category: String(g.category || "trinket"),
        rarity: String(g.rarity || "common"),
        retired: g.retired === true,
        warm: g.warm === true,
        image_uri: imageUri,
      });
    }
  }

  // Extra static public assets for offline WebView (reset card, call tones, and VA-283 bar assets).
  // `gifts/` is already bundled above from `characters/gifts.toml`.
  copyRepoAsset(
    path.join(repoRoot, "frontend", "public", "reset-card", "reset-card.webp"),
    "reset-card/reset-card.webp",
  );
  copyRepoAsset(
    path.join(repoRoot, "frontend", "public", "sounds", "ringback.mp3"),
    "sounds/ringback.mp3",
  );
  copyRepoAsset(
    path.join(repoRoot, "frontend", "public", "sounds", "hang-up.mp3"),
    "sounds/hang-up.mp3",
  );

  // VA-283 bar offline sprites (`frontend/public/bar/img/*.png`) and pixel fonts (`*.woff2`).
  let bundledBarImages = 0;
  let bundledBarFonts = 0;
  const barImgDir = path.join(repoRoot, "frontend", "public", "bar", "img");
  if (existsSync(barImgDir)) {
    for (const fileName of readdirSync(barImgDir).sort()) {
      if (!fileName.toLowerCase().endsWith(".png")) continue;
      if (copyRepoAsset(path.join(barImgDir, fileName), `bar/img/${fileName}`)) {
        bundledBarImages += 1;
      }
    }
  }
  const barFontsDir = path.join(repoRoot, "frontend", "public", "bar", "fonts");
  if (existsSync(barFontsDir)) {
    for (const fileName of readdirSync(barFontsDir).sort()) {
      if (!fileName.toLowerCase().endsWith(".woff2")) continue;
      if (copyRepoAsset(path.join(barFontsDir, fileName), `bar/fonts/${fileName}`)) {
        bundledBarFonts += 1;
      }
    }
  }

  // `connect.mp3`: prefer git-tracked static copy -> web-shell public copy -> ffmpeg fallback.
  const staticConnectMp3 = path.join(mobileRoot, "assets", "static", "sounds", "connect.mp3");
  const webShellConnectMp3 = path.join(mobileRoot, "web-shell", "public", "sounds", "connect.mp3");
  const connectOgg = path.join(repoRoot, "frontend", "public", "sounds", "connect.ogg");
  if (existsSync(staticConnectMp3) && statSync(staticConnectMp3).size > 0) {
    copyRepoAsset(staticConnectMp3, "sounds/connect.mp3");
  } else if (existsSync(webShellConnectMp3) && statSync(webShellConnectMp3).size > 0) {
    copyRepoAsset(webShellConnectMp3, "sounds/connect.mp3");
  } else if (existsSync(connectOgg)) {
    const dest = path.join(bundledAssetsDir, "sounds", "connect.mp3");
    mkdirSync(path.dirname(dest), { recursive: true });
    const preferredFfmpeg = "D:\\soft\\ffmpeg-9.0-full_build\\bin\\ffmpeg.exe";
    const ffmpegBin = existsSync(preferredFfmpeg) ? preferredFfmpeg : "ffmpeg";
    execFileSync(
      ffmpegBin,
      ["-y", "-loglevel", "error", "-i", connectOgg, "-codec:a", "libmp3lame", "-qscale:a", "3", dest],
      { stdio: "inherit" },
    );
    totalImageBytes += statSync(dest).size;
    assetEntries.set("bundle://sounds/connect.mp3", "../../assets/bundled/sounds/connect.mp3");
  }

  // Weekly job catalog (`characters/jobs.toml`).
  const jobs = parseJobs(path.join(charactersRoot, "jobs.toml"));

  // Extended gameplay catalogs (`places.toml`, `drinks.toml`, `bar_lines.toml`, `bar_visits.toml`,
  // `letter_music.toml`, and `backend/src/eidolon/photo_tags.json`).
  const places = parsePlaces(path.join(charactersRoot, "places.toml"));
  const drinks = parseDrinks(path.join(charactersRoot, "drinks.toml"));
  const barLines = parseBarLines(path.join(charactersRoot, "bar_lines.toml"));
  const barVisits = parseBarVisits(path.join(charactersRoot, "bar_visits.toml"));
  const letterMusic = parseLetterMusic(path.join(charactersRoot, "letter_music.toml"));
  const photoTags = parsePhotoTags(path.join(repoRoot, "backend", "src", "eidolon", "photo_tags.json"));

  const catalog = {
    generated_at: new Date().toISOString(),
    characters,
    world,
    readings,
    gifts,
    jobs,
    places,
    drinks,
    ...(barLines ? { barLines } : {}),
    ...(barVisits ? { barVisits } : {}),
    letterMusic,
    ...(photoTags ? { photoTags } : {}),
  };

  const catalogJsonPath = path.join(generatedDir, "publicCatalog.json");
  const catalogJson = JSON.stringify(catalog);
  writeFileSync(catalogJsonPath, catalogJson, "utf8");

  const sortedAssets = Array.from(assetEntries.entries()).sort(([a], [b]) => a.localeCompare(b));
  const mapLines = [
    "// AUTO-GENERATED by `mobile/scripts/bundle-public-assets.mjs` — DO NOT EDIT.",
    "// Static Metro `require()` lookup table for `bundle://` public assets.",
    "",
    "export const PUBLIC_ASSET_MAP: Record<string, number> = {",
    ...sortedAssets.map(
      ([uri, rel]) => `  ${JSON.stringify(uri)}: require(${JSON.stringify(rel)}) as number,`,
    ),
    "};",
    "",
    "export const BUNDLED_ASSET_MODULES: Record<string, number> = PUBLIC_ASSET_MAP;",
    "",
  ];
  writeFileSync(path.join(generatedDir, "publicAssetMap.ts"), mapLines.join("\n"), "utf8");

  const catalogBytes = Buffer.byteLength(catalogJson, "utf8");
  console.log(
    JSON.stringify({
      characters: characters.length,
      readings: readings.length,
      gifts: gifts.length,
      jobs: jobs.length,
      places: places.length,
      drinks: drinks.length,
      barReasons: barVisits?.reasons.length ?? 0,
      barTopics: barVisits?.topics.length ?? 0,
      barEnjoyLines: barLines?.enjoy.length ?? 0,
      letterMusic: letterMusic.length,
      photoKnownTags: photoTags?.known.length ?? 0,
      bundledBarImages,
      bundledBarFonts,
      bundledImages: sortedAssets.length,
      catalogKB: Math.round(catalogBytes / 1024),
      imagesKB: Math.round(totalImageBytes / 1024),
      totalMB: Number(((catalogBytes + totalImageBytes) / (1024 * 1024)).toFixed(2)),
    }),
  );
}

main();
