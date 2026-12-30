// Japan's statutory national holidays (国民の祝日に関する法律), including substitute holidays
// (振替休日) and citizens' holidays (国民の休日), matching upstream `japan_holidays.py`.

const MIN_YEAR = 1949;
const MAX_YEAR = 2150;
const MAX_CACHED_YEARS = 16;

const yearCache = new Map<number, Map<string, string>>();

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function keyOf(month: number, day: number): string {
  return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Day of week in UTC: 0 = Sunday, 1 = Monday, ..., 6 = Saturday. */
function dayOfWeek(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** Nth occurrence (1-indexed) of `targetDow` (0=Sun..6=Sat) in `year`-`month`. */
function nthWeekday(year: number, month: number, targetDow: number, n: number): number {
  const firstDow = dayOfWeek(year, month, 1);
  const offset = (targetDow - firstDow + 7) % 7;
  return 1 + offset + (n - 1) * 7;
}

/** Astronomical approximation matching the National Astronomical Observatory of Japan (1949-2150). */
function vernalEquinoxDay(year: number): number {
  if (year <= 1979) {
    return Math.floor(20.8357 + 0.242194 * (year - 1980) - Math.floor((year - 1983) / 4));
  }
  if (year <= 2099) {
    return Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  }
  return Math.floor(21.851 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
}

/** Astronomical approximation matching the National Astronomical Observatory of Japan (1949-2150). */
function autumnalEquinoxDay(year: number): number {
  if (year <= 1979) {
    return Math.floor(23.2588 + 0.242194 * (year - 1980) - Math.floor((year - 1983) / 4));
  }
  if (year <= 2099) {
    return Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  }
  return Math.floor(24.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
}

function addDays(year: number, month: number, day: number, delta: number): {
  year: number;
  month: number;
  day: number;
} {
  const dt = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

function buildYearHolidays(year: number): Map<string, string> {
  const base = new Map<string, string>();
  const setBase = (month: number, day: number, name: string) => {
    base.set(keyOf(month, day), name);
  };

  // January
  setBase(1, 1, "元日");
  if (year >= 2000) {
    setBase(1, nthWeekday(year, 1, 1, 2), "成人の日");
  } else {
    setBase(1, 15, "成人の日");
  }

  // February
  if (year >= 1967) {
    setBase(2, 11, "建国記念の日");
  }
  if (year >= 2020) {
    setBase(2, 23, "天皇誕生日");
  }

  // March
  setBase(3, vernalEquinoxDay(year), "春分の日");

  // April
  if (year <= 1988) {
    setBase(4, 29, "天皇誕生日");
  } else if (year <= 2006) {
    setBase(4, 29, "みどりの日");
  } else {
    setBase(4, 29, "昭和の日");
  }

  // May
  setBase(5, 3, "憲法記念日");
  if (year >= 2007) {
    setBase(5, 4, "みどりの日");
  }
  setBase(5, 5, "こどもの日");

  // July
  if (year === 2020) {
    setBase(7, 23, "海の日");
    setBase(7, 24, "スポーツの日");
  } else if (year === 2021) {
    setBase(7, 22, "海の日");
    setBase(7, 23, "スポーツの日");
  } else if (year >= 2003) {
    setBase(7, nthWeekday(year, 7, 1, 3), "海の日");
  } else if (year >= 1996) {
    setBase(7, 20, "海の日");
  }

  // August
  if (year === 2020) {
    setBase(8, 10, "山の日");
  } else if (year === 2021) {
    setBase(8, 8, "山の日");
  } else if (year >= 2016) {
    setBase(8, 11, "山の日");
  }

  // September
  if (year >= 2003) {
    setBase(9, nthWeekday(year, 9, 1, 3), "敬老の日");
  } else if (year >= 1966) {
    setBase(9, 15, "敬老の日");
  }
  setBase(9, autumnalEquinoxDay(year), "秋分の日");

  // October
  if (year >= 2022) {
    setBase(10, nthWeekday(year, 10, 1, 2), "スポーツの日");
  } else if (year >= 2000 && year <= 2019) {
    setBase(10, nthWeekday(year, 10, 1, 2), "体育の日");
  } else if (year >= 1966 && year <= 1999) {
    setBase(10, 10, "体育の日");
  }

  // November
  setBase(11, 3, "文化の日");
  setBase(11, 23, "勤労感謝の日");

  // December
  if (year >= 1989 && year <= 2018) {
    setBase(12, 23, "天皇誕生日");
  }

  // One-off Imperial occasions enacted by statute
  if (year === 1959) {
    setBase(4, 10, "皇太子明仁親王の結婚の儀");
  } else if (year === 1989) {
    setBase(2, 24, "昭和天皇の大喪の礼");
  } else if (year === 1990) {
    setBase(11, 12, "即位礼正殿の儀");
  } else if (year === 1993) {
    setBase(6, 9, "皇太子徳仁親王の結婚の儀");
  } else if (year === 2019) {
    setBase(5, 1, "天皇の即位の日");
    setBase(10, 22, "即位礼正殿の儀");
  }

  const all = new Map<string, string>(base);

  // Citizens' holidays (国民の休日): a non-Sunday weekday sandwiched between two national holidays (since 1986).
  if (year >= 1986) {
    for (let month = 1; month <= 12; month += 1) {
      const dim = daysInMonth(year, month);
      for (let day = 1; day <= dim; day += 1) {
        const k = keyOf(month, day);
        if (all.has(k) || dayOfWeek(year, month, day) === 0) {
          continue;
        }
        const prev = addDays(year, month, day, -1);
        const next = addDays(year, month, day, 1);
        if (
          prev.year === year &&
          next.year === year &&
          base.has(keyOf(prev.month, prev.day)) &&
          base.has(keyOf(next.month, next.day))
        ) {
          all.set(k, "国民の休日");
        }
      }
    }
  }

  // Substitute holidays (振替休日): since 1973-04-12, a statutory holiday on Sunday shifts to the next non-holiday weekday.
  if (year >= 1973) {
    const sortedKeys = Array.from(base.keys()).sort();
    for (const k of sortedKeys) {
      const [mStr, dStr] = k.split("-");
      const month = Number(mStr);
      const day = Number(dStr);
      if (year === 1973 && (month < 4 || (month === 4 && day < 12))) {
        continue;
      }
      if (dayOfWeek(year, month, day) !== 0) {
        continue;
      }
      if (year <= 2006) {
        const next = addDays(year, month, day, 1);
        if (next.year === year) {
          const nextKey = keyOf(next.month, next.day);
          if (!base.has(nextKey) && !all.has(nextKey)) {
            all.set(nextKey, "振替休日");
          }
        }
      } else {
        let cursor = addDays(year, month, day, 1);
        while (cursor.year === year && base.has(keyOf(cursor.month, cursor.day))) {
          cursor = addDays(cursor.year, cursor.month, cursor.day, 1);
        }
        if (cursor.year === year) {
          const subKey = keyOf(cursor.month, cursor.day);
          if (!all.has(subKey)) {
            all.set(subKey, "振替休日");
          }
        }
      }
    }
  }

  return all;
}

function holidaysOfYear(year: number): Map<string, string> {
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
    return new Map();
  }
  const cached = yearCache.get(year);
  if (cached) {
    return cached;
  }
  const computed = buildYearHolidays(year);
  if (yearCache.size >= MAX_CACHED_YEARS) {
    const oldestKey = yearCache.keys().next().value;
    if (oldestKey !== undefined) {
      yearCache.delete(oldestKey);
    }
  }
  yearCache.set(year, computed);
  return computed;
}

/**
 * Returns the Japanese name of the national holiday on `year`-`month`-`day`,
 * or `null` if it is not a statutory holiday (or outside 1949–2150).
 */
export function japanHolidayName(year: number, month: number, day: number): string | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    return null;
  }
  return holidaysOfYear(year).get(keyOf(month, day)) ?? null;
}
