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
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
      photo_tag: typeof entry.photo_tag === "string" ? entry.photo_tag : null,
      photo_appearance: typeof entry.photo_appearance === "string" ? entry.photo_appearance : null,
      greeting: typeof entry.greeting === "string" ? entry.greeting : null,
      greeting_subtitle: typeof entry.greeting_subtitle === "string" ? entry.greeting_subtitle : null,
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

  // Extra static public assets for offline WebView (reset card & call tones).
  // `gifts/` is already bundled above from `characters/gifts.toml`; `bar/` stays in `web-shell/public/bar/`.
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

  const catalog = {
    generated_at: new Date().toISOString(),
    characters,
    world,
    readings,
    gifts,
    jobs,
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
      bundledImages: sortedAssets.length,
      catalogKB: Math.round(catalogBytes / 1024),
      imagesKB: Math.round(totalImageBytes / 1024),
      totalMB: Number(((catalogBytes + totalImageBytes) / (1024 * 1024)).toFixed(2)),
    }),
  );
}

main();
