// Port of upstream `backend/src/eidolon/today.py`: Tokyo calendar day, weekday, Japan holidays,
// character & teammate birthdays, and past live / release anniversaries on this day.

import type { BundledCharacter, BundledWorld } from "../catalogTypes";
import { japanHolidayName } from "./holidays";
import {
  compareSimpleDate,
  getLivesOf,
  getSongsOf,
  getUnitMates,
  parseReleasesMap,
  type ParsedWorldRelease,
  type SimpleDate,
} from "./world";

export const TOKYO_TIMEZONE = "Asia/Tokyo";
export const CHINESE_WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"] as const;

const HER_BIRTHDAY_LINE =
  "今天是你的生日。可以自然地提起一两次，不要每句都提；不向制作人要礼物；制作人祝福你就接受。";

export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday, 1 = Monday, ..., 6 = Saturday. */
  weekday: number;
  weekdayZh: string;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function getZonedDateTimeParts(now: Date, timeZone: string): ZonedDateTimeParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(now);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;

  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
  }

  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday,
    weekdayZh: CHINESE_WEEKDAYS[weekday],
  };
}

export function tokyoDate(now: Date): SimpleDate {
  const parts = getZonedDateTimeParts(now, TOKYO_TIMEZONE);
  return { year: parts.year, month: parts.month, day: parts.day };
}

export function parseMonthDay(
  mmdd: string | null | undefined,
): { month: number; day: number } | null {
  if (!mmdd || typeof mmdd !== "string") return null;
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(mmdd.trim());
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { month, day };
}

/**
 * Whether `today` is `birthday`. February 29 falls on February 28 in non-leap years
 * (matching `producer.is_birthday`).
 */
export function isBirthdayOn(
  birthday: { month: number; day: number },
  today: SimpleDate,
): boolean {
  if (birthday.month === today.month && birthday.day === today.day) {
    return true;
  }
  return (
    birthday.month === 2 &&
    birthday.day === 29 &&
    today.month === 2 &&
    today.day === 28 &&
    !isLeapYear(today.year)
  );
}

export function inIdolOrder<T extends { idol_id: number | null }>(characters: readonly T[]): T[] {
  return [...characters].sort((a, b) => {
    const aNull = a.idol_id === null ? 1 : 0;
    const bNull = b.idol_id === null ? 1 : 0;
    if (aNull !== bNull) return aNull - bNull;
    return (a.idol_id ?? 0) - (b.idol_id ?? 0);
  });
}

export function herBirthdayLine(character: BundledCharacter): string | null {
  const bday = parseMonthDay(character.birthday);
  if (!bday) return null;
  return `你的生日是${bday.month}月${bday.day}日。`;
}

function liveAnniversaryLines(
  today: SimpleDate,
  characterName: string,
  world: BundledWorld,
): string[] {
  const herLives = getLivesOf(world, characterName);
  const found: Array<{
    liveName: string;
    totalDays: number;
    dayIndex: number;
    date: SimpleDate;
    venue: string;
  }> = [];

  for (const live of herLives) {
    for (const day of live.days) {
      if (
        day.date.year < today.year &&
        day.date.month === today.month &&
        day.date.day === today.day
      ) {
        found.push({
          liveName: live.liveName,
          totalDays: live.totalDays,
          dayIndex: day.dayIndex,
          date: day.date,
          venue: day.venue,
        });
      }
    }
  }

  found.sort((a, b) => compareSimpleDate(a.date, b.date));

  return found.map((entry) => {
    const which = entry.totalDays > 1 ? `第${entry.dayIndex + 1}天` : "";
    const yearsAgo = today.year - entry.date.year;
    const venuePart = entry.venue ? `，${entry.venue}` : "";
    return (
      `今天是${yearsAgo}年前你站上「${entry.liveName}」${which}的日子` +
      `（${entry.date.year}年${entry.date.month}月${entry.date.day}日${venuePart}）。` +
      "那是过去的事，今天没有这场演出；可以当回忆顺口提一句，不要说成今天的事。"
    );
  });
}

function releaseAnniversaryLines(
  today: SimpleDate,
  characterName: string,
  world: BundledWorld,
): string[] {
  const herSongs = getSongsOf(world, characterName);
  if (herSongs.length === 0) return [];

  const releasesMap = parseReleasesMap(world);
  const matched = new Map<string, { release: ParsedWorldRelease; songs: string[] }>();

  for (const song of herSongs) {
    for (const catalog of song.releases) {
      const release = releasesMap.get(catalog);
      if (!release) continue;
      if (
        release.date.year < today.year &&
        release.date.month === today.month &&
        release.date.day === today.day
      ) {
        const existing = matched.get(catalog);
        if (existing) {
          if (!existing.songs.includes(song.title)) {
            existing.songs.push(song.title);
          }
        } else {
          matched.set(catalog, { release, songs: [song.title] });
        }
      }
    }
  }

  const sorted = Array.from(matched.values()).sort((a, b) =>
    compareSimpleDate(a.release.date, b.release.date),
  );

  return sorted.map(({ release, songs }) => {
    const yearsAgo = today.year - release.date.year;
    return (
      `今天是${yearsAgo}年前收录了你的歌（${songs.join("、")}）的唱片《${release.title}》发售的日子` +
      `（${release.date.year}年${release.date.month}月${release.date.day}日）。` +
      "那是过去的发售纪念日，今天没有新唱片发售；制作人提起时可以当回忆聊聊，不用刻意主动提。"
    );
  });
}

/**
 * Returns what `character` is told about today in Tokyo:
 * her birthday, unit mates' birthdays, other idols' birthdays, Japan's national holiday,
 * and past-year live / release anniversaries on this date.
 */
export function todayLines(
  now: Date,
  character: BundledCharacter,
  allCharacters: readonly BundledCharacter[],
  world?: BundledWorld | null,
): string[] {
  const today = tokyoDate(now);
  const unitMates = world ? new Set(getUnitMates(world, character.name)) : new Set<string>();
  const lines: string[] = [];

  const herBday = parseMonthDay(character.birthday);
  if (herBday && isBirthdayOn(herBday, today)) {
    lines.push(HER_BIRTHDAY_LINE);
  }

  const others = inIdolOrder(allCharacters)
    .filter((c) => {
      if (c.id === character.id) return false;
      const bday = parseMonthDay(c.birthday);
      return bday !== null && isBirthdayOn(bday, today);
    })
    .map((c) => c.name);

  const mates = others.filter((name) => unitMates.has(name));
  const rest = others.filter((name) => !unitMates.has(name));

  if (mates.length > 0) {
    lines.push(
      `今天是你的组合伙伴${mates.join("、")}的生日。可以顺口提一句，不要替她们向制作人要祝福，也不要催制作人做什么。`,
    );
  }
  if (rest.length > 0) {
    lines.push(
      `今天是${rest.join("、")}的生日。你知道这件事，制作人提起时能接上；不用主动提。`,
    );
  }

  const holiday = japanHolidayName(today.year, today.month, today.day);
  if (holiday) {
    lines.push(`今天是日本的节假日：${holiday}。制作人提起再说，不用主动提。`);
  }

  if (world) {
    lines.push(...liveAnniversaryLines(today, character.name, world));
    lines.push(...releaseAnniversaryLines(today, character.name, world));
  }

  return lines;
}

/** Formats a standalone Chinese summary block of today's Tokyo date and special events. */
export function buildTodayContext(
  now: Date,
  character: BundledCharacter,
  allCharacters: readonly BundledCharacter[],
  world?: BundledWorld | null,
): string {
  const parts = getZonedDateTimeParts(now, TOKYO_TIMEZONE);
  const header = `今天是东京时间 ${parts.year}年${parts.month}月${parts.day}日（星期${parts.weekdayZh}）。`;
  const lines = todayLines(now, character, allCharacters, world);
  return [header, ...lines].join("\n");
}
