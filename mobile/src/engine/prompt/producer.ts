// Port of upstream `backend/src/eidolon/producer.py`: producer profile prompt,
// timezone validation/fallback, Tokyo time-offset formatting, and birthday checks.

import type { City, Gender, ProducerProfile } from "@/lib/api";
import { getZonedDateTimeParts, isBirthdayOn, TOKYO_TIMEZONE } from "./today";

export const DEFAULT_TIMEZONE = "Asia/Shanghai";

export type ProducerOccasion = "typing" | "in_call" | "apart";

const GENDER_NAMES: Record<Gender, string> = {
  male: "男性",
  female: "女性",
};

const EXCLUDED_TIMEZONES = new Set(["localtime", "Factory"]);

const TYPING_LINE =
  "制作人正在用文字和你聊天，你们没有在打电话；不想聊的时候就说不想聊，不要说挂电话或挂断。";

const IN_CALL_LINE = "制作人正在和你打电话。";

const PRODUCER_BIRTHDAY_LINE =
  "今天是制作人的生日。请在合适的时候用你自己的方式祝福一次：先回应制作人说的话，不要每句都提。";

const PRODUCER_BIRTHDAY_APART_LINE =
  "今天是制作人的生日。今天还没祝福过的话，用你自己的方式祝福一次。";

export function isValidTimeZone(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || EXCLUDED_TIMEZONES.has(trimmed)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function effectiveTimeZone(
  profile: ProducerProfile,
  deviceTimeZone?: string | null,
): string {
  for (const candidate of [profile.timezone, deviceTimeZone]) {
    if (typeof candidate === "string" && isValidTimeZone(candidate)) {
      return candidate.trim();
    }
  }
  return DEFAULT_TIMEZONE;
}

/** Deduplicates hierarchical city parts matching `City.parts()` in `producer.py`. */
export function cityParts(city: City): string[] {
  const kept: string[] = [];
  for (const raw of [city.name, city.adm2, city.adm1, city.country]) {
    const part = raw?.trim();
    if (!part) continue;
    const redundant = kept.some((k) => k.startsWith(part) || part.startsWith(k));
    if (!redundant) {
      kept.push(part);
    }
  }
  return kept;
}

/** Formats city as she is told it, e.g. `东城（北京，中国）`. */
export function formatCityTold(city: City): string {
  const parts = cityParts(city);
  if (parts.length === 0) return city.name;
  const [name, ...rest] = parts;
  return rest.length > 0 ? `${name}（${rest.join("，")}）` : name;
}

/** UTC offset in minutes for `timeZone` at `now` (e.g. Asia/Tokyo = +540, Asia/Shanghai = +480). */
export function timeZoneOffsetMinutes(now: Date, timeZone: string): number {
  const parts = getZonedDateTimeParts(now, timeZone);
  const asUtcMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  const truncatedNowMs = Math.floor(now.getTime() / 60_000) * 60_000;
  return Math.round((asUtcMs - truncatedNowMs) / 60_000);
}

/** Describes the time difference between `producerTimeZone` and `Asia/Tokyo` at `now`. */
export function formatTokyoOffsetHint(now: Date, producerTimeZone: string): string {
  const producerOffset = timeZoneOffsetMinutes(now, producerTimeZone);
  const tokyoOffset = timeZoneOffsetMinutes(now, TOKYO_TIMEZONE);
  const diff = producerOffset - tokyoOffset;
  if (diff === 0) {
    return "与东京没有时差";
  }
  const dir = diff < 0 ? "慢" : "快";
  const abs = Math.abs(diff);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  if (hours > 0 && minutes > 0) {
    return `比东京${dir} ${hours} 小时 ${minutes} 分钟`;
  }
  if (hours > 0) {
    return `比东京${dir} ${hours} 小时`;
  }
  return `比东京${dir} ${minutes} 分钟`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatHowLong(gapMs: number): string {
  const minutes = Math.floor(Math.max(0, gapMs) / 60_000);
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} 小时`;
  return `${Math.floor(minutes / (24 * 60))} 天`;
}

/**
 * Stable prompt section describing the producer (who they are, unchanged across turns).
 * Matches `producer_prompt` in `backend/src/eidolon/producer.py`.
 */
export function buildProducerPrompt(profile: ProducerProfile): string {
  const lines: string[] = [
    "# 制作人",
    "和你对话的是你的制作人，也就是 283 事务所的制作人。",
  ];

  const address = profile.form_of_address?.trim();
  if (address) {
    lines.push(
      `制作人希望你称呼对方为「${address}」。这只是叫法，对方仍然是你的制作人；请按你自己的性格和习惯，在合适的时候这样称呼。`,
    );
  }

  if (profile.gender && profile.gender in GENDER_NAMES) {
    lines.push(
      `制作人是${GENDER_NAMES[profile.gender]}。这只影响你现在怎么对待对方；回忆原作剧情时，剧情中发生过的事保持原样，不要改写。`,
    );
  } else {
    lines.push("制作人是男性，和原作一致。");
  }

  if (profile.birthday) {
    lines.push(
      `制作人的生日是${profile.birthday.month}月${profile.birthday.day}日，这是制作人自己在档案里填的；记忆里如果有不一样的说法，以这里为准。被问起时可以回答，平时不要主动提起。`,
    );
  }

  if (profile.city) {
    lines.push(
      `制作人在${formatCityTold(profile.city)}，这是制作人自己在档案里填的；记忆里如果有不一样的说法，以这里为准。被问起时可以回答，平时不要主动提起。`,
    );
  }

  return lines.join("\n");
}

function parseOptionalDate(value?: Date | string | null): Date | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Dynamic lines describing the producer's current local time, Tokyo offset, talking occasion
 * (`"typing"` | `"in_call"` | `"apart"`), optional time since last contact, and producer
 * birthday notice on the day itself.
 */
export function buildProducerNowLines(
  profile: ProducerProfile,
  now: Date,
  timeZone: string,
  lastContact?: Date | string | null,
  occasion: ProducerOccasion = "typing",
): string[] {
  const local = getZonedDateTimeParts(now, timeZone);
  const tokyo = getZonedDateTimeParts(now, TOKYO_TIMEZONE);
  const offsetHint = formatTokyoOffsetHint(now, timeZone);
  const isTokyo = timeZone === TOKYO_TIMEZONE;

  const timeLine = isTokyo
    ? `现在是 ${local.year}年${local.month}月${local.day}日（星期${local.weekdayZh}）${pad2(local.hour)}:${pad2(local.minute)}（东京时间，制作人也在东京时区）。`
    : `现在是 ${local.year}年${local.month}月${local.day}日（星期${local.weekdayZh}）${pad2(local.hour)}:${pad2(local.minute)}（制作人所在时区 ${timeZone}，${offsetHint}；东京此刻 ${pad2(tokyo.hour)}:${pad2(tokyo.minute)}）。`;

  const lines: string[] = [timeLine];
  if (occasion === "typing") {
    lines.push(TYPING_LINE);
  } else if (occasion === "in_call") {
    lines.push(IN_CALL_LINE);
  }

  const lastContactDate = parseOptionalDate(lastContact);
  if (lastContactDate) {
    const then = getZonedDateTimeParts(lastContactDate, timeZone);
    const yearPrefix = then.year !== local.year ? `${then.year}年` : "";
    lines.push(
      `上次和制作人说话是 ${yearPrefix}${then.month}月${then.day}日 ${pad2(then.hour)}:${pad2(then.minute)}，隔了 ${formatHowLong(now.getTime() - lastContactDate.getTime())}。`,
    );
  }

  if (
    profile.birthday &&
    isBirthdayOn(profile.birthday, { year: local.year, month: local.month, day: local.day })
  ) {
    lines.push(occasion === "apart" ? PRODUCER_BIRTHDAY_APART_LINE : PRODUCER_BIRTHDAY_LINE);
  }

  return lines;
}
