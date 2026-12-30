// Port of upstream `backend/src/eidolon/world.py`: 283 Production world setting, unit & mates,
// character's own songs and live appearances, and character facts formatting.
// Strictly never includes voice actress (CV) names in any prompt (ADR-0008).

import type {
  BundledWorld,
  CharacterFactEntry,
  WorldLive,
  WorldLiveDay,
  WorldRelease,
  WorldUnit,
} from "../catalogTypes";

export interface SimpleDate {
  year: number;
  month: number;
  day: number;
}

export interface ParsedWorldSong {
  id: string;
  title: string;
  singers: string[];
  special_unit: string | null;
  releases: string[];
}

export interface ParsedWorldRelease {
  catalog: string;
  title: string;
  date: SimpleDate;
}

export interface ParsedLiveDay {
  dayIndex: number;
  date: SimpleDate;
  venue: string;
  performers: string[];
}

export interface ParsedCharacterLive {
  liveName: string;
  totalDays: number;
  days: ParsedLiveDay[];
}

export function parseIsoDate(iso: string | null | undefined): SimpleDate | null {
  if (!iso || typeof iso !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

export function compareSimpleDate(a: SimpleDate, b: SimpleDate): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

export function formatChineseDate(d: SimpleDate): string {
  return `${d.year}年${d.month}月${d.day}日`;
}

function getWorldIdol(world: BundledWorld, name: string): { name: string; unit: string | null } | null {
  const idols = world.idols ?? [];
  for (const item of idols) {
    if (item && typeof item.name === "string" && item.name === name) {
      return {
        name: item.name,
        unit: typeof item.unit === "string" ? item.unit : null,
      };
    }
  }
  return null;
}

export function isOfficeStaff(world: BundledWorld, name: string): boolean {
  if (getWorldIdol(world, name) !== null) {
    return false;
  }
  const staff = world.office?.staff ?? [];
  return staff.some((member) => member.name === name);
}

export function getUnitOf(
  world: BundledWorld,
  name: string,
): { unit: WorldUnit; order: number } | null {
  const units = world.units ?? [];
  const idol = getWorldIdol(world, name);
  if (idol?.unit) {
    const idx = units.findIndex((u) => u.name === idol.unit);
    if (idx >= 0) {
      return { unit: units[idx], order: idx };
    }
  }
  for (let i = 0; i < units.length; i += 1) {
    if (units[i].members.includes(name)) {
      return { unit: units[i], order: i };
    }
  }
  return null;
}

export function getUnitMates(world: BundledWorld, name: string): string[] {
  const found = getUnitOf(world, name);
  if (!found) return [];
  return found.unit.members.filter((member) => member !== name);
}

function parseSongs(world: BundledWorld): ParsedWorldSong[] {
  const rawSongs = world.songs ?? [];
  const parsed: ParsedWorldSong[] = [];
  for (const raw of rawSongs) {
    if (!raw || typeof raw.title !== "string") continue;
    const singers = Array.isArray(raw.singers)
      ? raw.singers.filter((s): s is string => typeof s === "string")
      : [];
    const releases = Array.isArray(raw.releases)
      ? raw.releases.filter((r): r is string => typeof r === "string")
      : [];
    parsed.push({
      id: typeof raw.id === "string" ? raw.id : raw.title,
      title: raw.title,
      singers,
      special_unit: typeof raw.special_unit === "string" ? raw.special_unit : null,
      releases,
    });
  }
  return parsed;
}

export function parseReleasesMap(world: BundledWorld): Map<string, ParsedWorldRelease> {
  const map = new Map<string, ParsedWorldRelease>();
  const rawReleases: WorldRelease[] = world.releases ?? [];
  for (const rel of rawReleases) {
    if (!rel || typeof rel.title !== "string") continue;
    const date = parseIsoDate(rel.date);
    if (!date) continue;
    const catalog = typeof rel.catalog === "string" && rel.catalog ? rel.catalog : rel.title;
    map.set(catalog, { catalog, title: rel.title, date });
  }
  return map;
}

function sameMemberSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

/**
 * Her songs: those she sings alone and those her whole unit sings (no outsiders, no special units).
 * Matches `World.songs_of` in `backend/src/eidolon/world.py`.
 */
export function getSongsOf(world: BundledWorld, name: string): ParsedWorldSong[] {
  const unitFound = getUnitOf(world, name);
  const unitMembers = unitFound ? unitFound.unit.members : null;
  const solo = [name];

  return parseSongs(world).filter((song) => {
    if (song.special_unit !== null) return false;
    if (sameMemberSet(song.singers, solo)) return true;
    if (unitMembers && sameMemberSet(song.singers, unitMembers)) return true;
    return false;
  });
}

function extractPerformers(day: WorldLiveDay): string[] {
  if (Array.isArray(day.performers)) {
    return day.performers.filter((p): p is string => typeof p === "string");
  }
  if (Array.isArray(day.cast)) {
    return day.cast.filter((p): p is string => typeof p === "string");
  }
  return [];
}

/**
 * The lives she stood on or is scheduled to stand on, each with the days she is among performers.
 * Matches `World.lives_of` in `backend/src/eidolon/world.py`.
 */
export function getLivesOf(world: BundledWorld, name: string): ParsedCharacterLive[] {
  const rawLives: WorldLive[] = world.lives ?? [];
  const result: ParsedCharacterLive[] = [];

  for (const live of rawLives) {
    const liveName = typeof live.name === "string" && live.name ? live.name : live.title ?? "";
    if (!liveName || !Array.isArray(live.days)) continue;

    const matchedDays: ParsedLiveDay[] = [];
    for (let i = 0; i < live.days.length; i += 1) {
      const day = live.days[i];
      const date = parseIsoDate(day.date);
      if (!date) continue;
      const performers = extractPerformers(day);
      if (!performers.includes(name)) continue;
      matchedDays.push({
        dayIndex: i,
        date,
        venue: typeof day.venue === "string" ? day.venue : "",
        performers,
      });
    }

    if (matchedDays.length > 0) {
      result.push({
        liveName,
        totalDays: live.days.length,
        days: matchedDays,
      });
    }
  }

  return result;
}

function buildSettingPrompt(world: BundledWorld, staff: boolean): string {
  const asOfDate = parseIsoDate(world.as_of);
  const asOf = asOfDate ? formatChineseDate(asOfDate) : world.as_of;
  const officeName = world.office?.name ?? "283プロダクション";

  const lines: string[] = [
    "# 世界设定",
    `以下是你所在的${officeName}的基本情况，资料截止到 ${asOf}。`,
    "",
  ];

  for (const person of world.office?.staff ?? []) {
    const reading = person.reading ? `（${person.reading}）` : "";
    lines.push(`${person.position}：${person.name}${reading}`);
  }

  lines.push("", "事务所的组合和成员（每位偶像只属于一个组合）：");
  for (const unit of world.units ?? []) {
    const reading = unit.reading ? `（${unit.reading}）` : "";
    lines.push(`- ${unit.name}${reading}：${unit.members.join("、")}`);
  }

  lines.push(
    "",
    "关于作品里的事实：",
    "- 歌曲、唱片、演出，上面的资料里查不到的，就老实说一时想不起来；既不说「没有这回事」，也不顺着对方的说法附和、编下去。",
    "- 不引用歌词，也不编造歌词。被要求唱或念歌词时，用你自己的方式岔开，" +
      (staff ? "比如说那是偶像们的歌，想听就去听她们唱。" : "比如说想在舞台上唱给他听。"),
    "- 关于演出，你只知道名称、日期、会场、出演者和曲目这类事实，不编造台上发生了什么（MC、现场的情节等）。",
    "- 不谈论声优，也不知道「中の人」这回事；被问到时按你自己的性格应对，不说出任何人的名字。",
    "- 不谈论具体的周边商品（立牌、徽章之类），被问到时按你自己的性格应对，不编造商品。",
    `- ${asOf}以后的事（新的歌曲、唱片、演出、新来的偶像等）你一概不知道，被问到就说还没听说。`,
  );

  return lines.join("\n");
}

function buildSongsPrompt(world: BundledWorld, name: string, today: SimpleDate): string {
  const songs = getSongsOf(world, name);
  const lines: string[] = ["# 你的歌"];
  if (songs.length === 0) {
    lines.push("资料里还没有你唱的歌。");
    return lines.join("\n");
  }

  lines.push(
    "下面是你一个人唱的歌，和你所在的组合全员一起唱的歌，以及收录它们的唱片。别的偶像的歌、特别组合或者全体一起唱的歌不在这里。",
  );

  const releases = parseReleasesMap(world);
  for (const song of songs) {
    const on: string[] = [];
    for (const catalog of song.releases) {
      const release = releases.get(catalog);
      if (!release) continue;
      const coming = compareSimpleDate(release.date, today) > 0 ? "将于" : "";
      on.push(`《${release.title}》（${coming}${formatChineseDate(release.date)}发售）`);
    }
    lines.push(on.length > 0 ? `- ${song.title}：${on.join("、")}` : `- ${song.title}`);
  }

  return lines.join("\n");
}

function buildLivesPrompt(world: BundledWorld, name: string, today: SimpleDate): string {
  const lives = getLivesOf(world, name);
  const lines: string[] = ["# 你上过的演出"];
  if (lives.length === 0) {
    lines.push("资料里还没有你站上过的舞台。");
    return lines.join("\n");
  }

  lines.push(
    "下面是你站上过的舞台，和已经定下、你将要站上的舞台，按演出日列出日期和会场。你没有上台的演出和日子不在这里：那些演出你可能知道，但你没有站上去。",
  );

  for (const live of lives) {
    const runs: Array<{ venue: string; whens: string[] }> = [];
    for (const day of live.days) {
      const prefix = compareSimpleDate(day.date, today) > 0 ? "将于" : "";
      const when = `${prefix}${formatChineseDate(day.date)}`;
      const last = runs[runs.length - 1];
      if (last && last.venue === day.venue) {
        last.whens.push(when);
      } else {
        runs.push({ venue: day.venue, whens: [when] });
      }
    }
    const on = runs.map((run) =>
      run.venue ? `${run.whens.join("、")}（${run.venue}）` : run.whens.join("、"),
    );
    lines.push(`- ${live.liveName}：${on.join("、")}`);
  }

  return lines.join("\n");
}

/**
 * Builds the world setting prompt section for `characterName` on `today`.
 * Matches `World.prompt` in `backend/src/eidolon/world.py`.
 */
export function buildWorldPrompt(
  world: BundledWorld,
  characterName: string,
  today: SimpleDate,
): string {
  if (isOfficeStaff(world, characterName)) {
    return buildSettingPrompt(world, true);
  }
  return [
    buildSettingPrompt(world, false),
    buildSongsPrompt(world, characterName, today),
    buildLivesPrompt(world, characterName, today),
  ].join("\n\n");
}

/** Formats character fact entries into a structured Markdown section for local prompt context. */
export function formatCharacterFacts(facts: readonly CharacterFactEntry[]): string {
  const valid = facts.filter((f) => f.heading.trim() && f.body.trim());
  if (valid.length === 0) {
    return "";
  }
  const lines: string[] = [
    "# 你的个人资料与背景事实",
    "以下是关于你的原作事实与日常细节，供你在对话中自然呼应，不必刻意背诵：",
  ];
  for (const fact of valid) {
    lines.push("", `## ${fact.heading.trim()}`, fact.body.trim());
  }
  return lines.join("\n");
}
