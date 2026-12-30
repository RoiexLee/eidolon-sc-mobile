// Port of upstream `backend/src/eidolon/her_now.py` & `her_weather.py` for local direct mode:
// assembles the dynamic "# 此刻" section with time, natural Tokyo time-of-day/season ambiance,
// weather (without server-only look-up tool instructions), and today's Tokyo calendar events.

import type { City, ProducerProfile } from "@/lib/api";
import type { BundledCharacter, BundledWorld } from "../catalogTypes";
import { buildProducerNowLines } from "./producer";
import { getZonedDateTimeParts, todayLines, TOKYO_TIMEZONE } from "./today";
import { hasRealCoordinates, TOKYO_COORDS, type TokyoWeather } from "./weather";

const SAME_PLACE_KM = 30.0;

export interface BuildHerNowOptions {
  character: BundledCharacter;
  world: BundledWorld;
  allCharacters: readonly BundledCharacter[];
  producer: ProducerProfile;
  now: Date;
  producerTimeZone: string;
  tokyoWeather?: TokyoWeather | null;
  producerWeather?: TokyoWeather | null;
  lastContact?: Date | null;
}

function distanceKmToTokyo(city: City): number {
  const dy = (city.latitude - TOKYO_COORDS.latitude) * 111.2;
  const dx =
    (city.longitude - TOKYO_COORDS.longitude) *
    111.2 *
    Math.cos((TOKYO_COORDS.latitude * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

function tokyoSeasonName(month: number): string {
  if (month >= 3 && month <= 5) return "春季";
  if (month >= 6 && month <= 8) return "夏季";
  if (month >= 9 && month <= 11) return "秋季";
  return "冬季";
}

function tokyoTimeOfDayLabel(hour: number): string {
  if (hour >= 5 && hour < 8) return "清晨";
  if (hour >= 8 && hour < 11) return "上午";
  if (hour >= 11 && hour < 14) return "中午";
  if (hour >= 14 && hour < 17) return "下午";
  if (hour >= 17 && hour < 19) return "傍晚";
  if (hour >= 19 && hour < 23) return "晚上";
  return "深夜";
}

/**
 * Natural Tokyo time-of-day and season cue when local mode has no active schedule table.
 * Gives the character grounded temporal awareness without fabricating specific jobs or events.
 */
export function describeTokyoMoment(now: Date): string {
  const tokyo = getZonedDateTimeParts(now, TOKYO_TIMEZONE);
  const season = tokyoSeasonName(tokyo.month);
  const period = tokyoTimeOfDayLabel(tokyo.hour);
  return `东京现在是${season}的${period}。没有特别安排时，只按这个时段和季节的自然生活感回应即可，不要编造今天具体的通告或日程。`;
}

function buildWeatherLines(
  producerCity: City | null | undefined,
  tokyoWeather: TokyoWeather | null | undefined,
  producerWeather: TokyoWeather | null | undefined,
): string[] {
  const hasCoords = hasRealCoordinates(producerCity);
  const samePlace = hasCoords && distanceKmToTokyo(producerCity) <= SAME_PLACE_KM;
  const lines: string[] = [];

  if (tokyoWeather) {
    if (samePlace) {
      lines.push(`你和制作人都在东京一带，东京这会儿的天气：${tokyoWeather.summary}。`);
    } else {
      lines.push(`东京（你这边）这会儿的天气：${tokyoWeather.summary}。`);
    }
  }

  if (!samePlace && hasCoords && producerWeather) {
    lines.push(`制作人那边（${producerCity.name}）这会儿的天气：${producerWeather.summary}。`);
  }

  if (lines.length > 0) {
    lines.push("天气只是让你心里有数：制作人问起或话题自然带到时可以说，平时不要刻意主动提。");
  }

  return lines;
}

/**
 * Builds the dynamic `# 此刻` prompt section that changes from turn to turn (ADR-0020).
 */
export function buildHerNowSection(opts: BuildHerNowOptions): string {
  const {
    character,
    world,
    allCharacters,
    producer,
    now,
    producerTimeZone,
    tokyoWeather,
    producerWeather,
    lastContact,
  } = opts;

  const lines: string[] = [
    "# 此刻",
    ...buildProducerNowLines(producer, now, producerTimeZone, lastContact),
    describeTokyoMoment(now),
    ...buildWeatherLines(producer.city, tokyoWeather, producerWeather),
    ...todayLines(now, character, allCharacters, world),
  ];

  return lines.join("\n");
}
