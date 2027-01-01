import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProducerProfile } from "@/lib/api";
import { getBundledJob, listBundledJobs } from "../catalog";
import type { BundledCharacter, BundledWorld, PublicCatalog } from "../catalogTypes";
import { buildSystemPrompt } from "../prompt/builder";
import {
  getBundledCharacter,
  getPublicCatalog,
  listBundledCharacters,
  setPublicCatalogForTest,
  toApiCharacter,
} from "../prompt/catalog";
import { buildHerNowSection } from "../prompt/herNow";
import { japanHolidayName } from "../prompt/holidays";
import {
  buildProducerPrompt,
  DEFAULT_TIMEZONE,
  effectiveTimeZone,
  formatCityTold,
  formatTokyoOffsetHint,
} from "../prompt/producer";
import { buildTodayContext, isBirthdayOn, todayLines } from "../prompt/today";
import {
  clearWeatherCacheForTest,
  fetchLocationWeather,
  fetchTokyoWeather,
  nearestCityOpenMeteo,
  searchCitiesOpenMeteo,
  wmoToWeatherKind,
} from "../prompt/weather";
import { buildWorldPrompt, formatCharacterFacts, getSongsOf } from "../prompt/world";

afterEach(() => {
  setPublicCatalogForTest(null);
  clearWeatherCacheForTest();
});

describe("catalog", () => {
  it("loads bundled publicCatalog.json and maps characters to API shape", () => {
    const catalog = getPublicCatalog();
    expect(catalog.characters.length).toBeGreaterThanOrEqual(28);
    expect(catalog.world.units.length).toBeGreaterThanOrEqual(8);

    const mano = getBundledCharacter("mano");
    expect(mano).toBeDefined();

    const apiChar = toApiCharacter(mano!, catalog.world);
    expect(apiChar.id).toBe("mano");
    expect(apiChar.unit).toBe("illumination STARS");
    expect(apiChar.unit_reading).toBe("いるみねーしょんすたーず");
    expect(apiChar.unit_order).toBe(0);
    expect(apiChar.avatar_url).toBe(mano!.avatar_uri);
    expect(apiChar.scsp_avatar_url).toBe(mano!.scsp_avatar_uri);
    expect(apiChar.background_url).toBe(mano!.background_uri);
    expect(apiChar.birthday).toBe("04-25");
    expect(apiChar.stand).toBeNull();
    expect(apiChar.call_opener).toBeNull();
    expect(apiChar.call_poster_url).toBeNull();
    expect(apiChar.voxels_url).toBeNull();
    // Delivery cues like `[shyly]` are stripped in display greeting
    expect(apiChar.greeting).not.toBeNull();
    expect(apiChar.greeting!.ja).not.toContain("[shyly]");
    expect(apiChar.greeting!.audio_url).toBeNull();

    const ordered = listBundledCharacters();
    expect(ordered[0].id).toBe("mano");
  });

  it("supports test catalog overrides via setPublicCatalogForTest", () => {
    const stubWorld: BundledWorld = {
      as_of: "2026-12-25",
      office: { name: "283プロダクション", staff: [{ name: "七草はづき", position: "事務員" }] },
      units: [],
    };
    const stubChar: BundledCharacter = {
      id: "hazuki",
      name: "七草はづき",
      short_name: "はづき",
      name_zh: "七草叶月",
      name_kana: "ななくさ はづき",
      name_romaji: "Nanakusa Hazuki",
      intro: "事务员",
      voice_id: "v1",
      color: "#00aa88",
      birthday: "02-03",
      age: 23,
      idol_id: null,
      default_outfit: null,
      avatar_uri: "bundle://avatars/hazuki.jpg",
      scsp_avatar_uri: null,
      background_uri: null,
      signature_uri: null,
      sheet: "# 人设：七草はづき",
      facts: [],
      speakers: ["はづき"],
      liked_gifts: [],
      place_likes: [],
      photo_tag: null,
      photo_appearance: null,
      greeting: null,
      greeting_subtitle: null,
    };
    const stubCatalog: PublicCatalog = {
      generated_at: "2026-12-30T00:00:00Z",
      characters: [stubChar],
      world: stubWorld,
      readings: [],
      jobs: [],
    };

    setPublicCatalogForTest(stubCatalog);
    expect(listBundledCharacters()).toHaveLength(1);
    const mapped = toApiCharacter(stubChar, stubWorld);
    expect(mapped.unit).toBeNull();
    expect(mapped.unit_reading).toBeNull();
    expect(mapped.unit_order).toBeNull();
    expect(mapped.greeting).toBeNull();
  });

  it("exposes validated bundled jobs via listBundledJobs and getBundledJob", () => {
    const jobs = listBundledJobs();
    expect(jobs.length).toBeGreaterThanOrEqual(40);

    const morningRun = getBundledJob("morning-run");
    expect(morningRun).toEqual({
      id: "morning-run",
      name: "晨跑",
      note: "沿着河边慢跑一圈，顺便练呼吸。",
      category: "practice",
      length: 1,
      slots: ["morning"],
      places: ["park"],
    });

    const camp = getBundledJob("training-camp");
    expect(camp).toMatchObject({
      id: "training-camp",
      category: "practice",
      length: 3,
      slots: null,
      places: null,
    });

    expect(getBundledJob("nonexistent-job")).toBeUndefined();
  });
});

describe("holidays (Japan statutory holidays)", () => {
  it("resolves fixed holidays, Happy Mondays, equinoxes, substitute holidays, and citizens' holidays", () => {
    // 2026
    expect(japanHolidayName(2026, 1, 1)).toBe("元日");
    expect(japanHolidayName(2026, 1, 12)).toBe("成人の日");
    expect(japanHolidayName(2026, 2, 11)).toBe("建国記念の日");
    expect(japanHolidayName(2026, 2, 23)).toBe("天皇誕生日");
    expect(japanHolidayName(2026, 3, 20)).toBe("春分の日");
    expect(japanHolidayName(2026, 4, 29)).toBe("昭和の日");
    expect(japanHolidayName(2026, 5, 3)).toBe("憲法記念日");
    expect(japanHolidayName(2026, 5, 4)).toBe("みどりの日");
    expect(japanHolidayName(2026, 5, 5)).toBe("こどもの日");
    expect(japanHolidayName(2026, 5, 6)).toBe("振替休日"); // 5/3 is Sunday -> shifts past 5/4 & 5/5
    expect(japanHolidayName(2026, 7, 20)).toBe("海の日");
    expect(japanHolidayName(2026, 8, 11)).toBe("山の日");
    expect(japanHolidayName(2026, 9, 21)).toBe("敬老の日");
    expect(japanHolidayName(2026, 9, 22)).toBe("国民の休日"); // Sandwiched between 9/21 and 9/23
    expect(japanHolidayName(2026, 9, 23)).toBe("秋分の日");
    expect(japanHolidayName(2026, 10, 12)).toBe("スポーツの日");
    expect(japanHolidayName(2026, 11, 3)).toBe("文化の日");
    expect(japanHolidayName(2026, 11, 23)).toBe("勤労感謝の日");

    // 2025 substitute holidays
    expect(japanHolidayName(2025, 2, 24)).toBe("振替休日");
    expect(japanHolidayName(2025, 5, 6)).toBe("振替休日");
    expect(japanHolidayName(2025, 11, 24)).toBe("振替休日");

    // 2019 Reiwa succession 10-day Golden Week & no Emperor's Birthday
    expect(japanHolidayName(2019, 2, 23)).toBeNull();
    expect(japanHolidayName(2019, 12, 23)).toBeNull();
    expect(japanHolidayName(2019, 4, 30)).toBe("国民の休日");
    expect(japanHolidayName(2019, 5, 1)).toBe("天皇の即位の日");
    expect(japanHolidayName(2019, 5, 2)).toBe("国民の休日");
    expect(japanHolidayName(2019, 10, 22)).toBe("即位礼正殿の儀");

    // 2020 & 2021 Olympic holiday shifts
    expect(japanHolidayName(2020, 7, 23)).toBe("海の日");
    expect(japanHolidayName(2020, 7, 24)).toBe("スポーツの日");
    expect(japanHolidayName(2020, 8, 10)).toBe("山の日");
    expect(japanHolidayName(2021, 7, 22)).toBe("海の日");
    expect(japanHolidayName(2021, 7, 23)).toBe("スポーツの日");
    expect(japanHolidayName(2021, 8, 8)).toBe("山の日");
    expect(japanHolidayName(2021, 8, 9)).toBe("振替休日");

    // Non-holidays & out-of-range dates
    expect(japanHolidayName(2026, 8, 15)).toBeNull(); // Obon is not a statutory holiday
    expect(japanHolidayName(2026, 12, 31)).toBeNull();
    expect(japanHolidayName(1948, 1, 1)).toBeNull();
    expect(japanHolidayName(2026, 2, 30)).toBeNull();
  });
});

describe("today & world", () => {
  it("handles Tokyo date boundary, birthdays (including Feb 29), holidays, and live/release anniversaries", () => {
    const catalog = getPublicCatalog();
    const mano = getBundledCharacter("mano")!;
    const hiori = getBundledCharacter("hiori")!;

    // UTC 2026-04-24 15:30Z is already 2026-04-25 00:30 in Tokyo -> Mano's birthday
    const manoBdayUtc = new Date("2026-04-24T15:30:00Z");
    const manoLines = todayLines(manoBdayUtc, mano, catalog.characters, catalog.world);
    expect(manoLines.some((l) => l.includes("今天是你的生日"))).toBe(true);

    // From Hiori's perspective on Mano's birthday -> unit mate birthday
    const hioriLines = todayLines(manoBdayUtc, hiori, catalog.characters, catalog.world);
    expect(hioriLines.some((l) => l.includes("组合伙伴櫻木真乃的生日"))).toBe(true);

    // Feb 29 birthday rule
    expect(isBirthdayOn({ month: 2, day: 29 }, { year: 2026, month: 2, day: 28 })).toBe(true);
    expect(isBirthdayOn({ month: 2, day: 29 }, { year: 2028, month: 2, day: 28 })).toBe(false);
    expect(isBirthdayOn({ month: 2, day: 29 }, { year: 2028, month: 2, day: 29 })).toBe(true);

    // 1stLIVE Day 1 anniversary (2019-03-09 -> 7 years ago on 2026-03-09)
    const liveAnniv = new Date("2026-03-09T03:00:00Z");
    const liveLines = todayLines(liveAnniv, mano, catalog.characters, catalog.world);
    expect(
      liveLines.some(
        (l) => l.includes("7年前你站上「THE IDOLM@STER SHINY COLORS 1stLIVE」第1天的日子") && l.includes("那是过去的事"),
      ),
    ).toBe(true);

    // Holiday & context header
    const holidayDate = new Date("2026-09-22T02:00:00Z");
    const ctx = buildTodayContext(holidayDate, mano, catalog.characters, catalog.world);
    expect(ctx).toContain("2026年9月22日（星期二）");
    expect(ctx).toContain("今天是日本的节假日：国民の休日");
  });

  it("renders world prompt for idols and staff without ever leaking CV names", () => {
    const catalog = getPublicCatalog();
    const manoPrompt = buildWorldPrompt(catalog.world, "櫻木真乃", {
      year: 2026,
      month: 12,
      day: 30,
    });
    expect(manoPrompt).toContain("# 世界设定");
    expect(manoPrompt).toContain("283プロダクション");
    expect(manoPrompt).toContain("# 你的歌");
    expect(manoPrompt).toContain("# 你上过的演出");
    // CV names must never appear in prompts (ADR-0008)
    expect(manoPrompt).not.toContain("関根瞳");
    expect(manoPrompt).not.toContain("近藤玲奈");
    expect(manoPrompt).not.toContain("峯田茉優");

    // Songs of Mano should exclude all-unit songs like Spread the Wings!!
    const manoSongs = getSongsOf(catalog.world, "櫻木真乃");
    expect(manoSongs.length).toBeGreaterThan(0);
    expect(manoSongs.some((s) => s.title === "Spread the Wings!!")).toBe(false);

    // Staff member (Hazuki) gets no songs or lives section
    const hazukiPrompt = buildWorldPrompt(catalog.world, "七草はづき", {
      year: 2026,
      month: 12,
      day: 30,
    });
    expect(hazukiPrompt).toContain("# 世界设定");
    expect(hazukiPrompt).toContain("那是偶像们的歌");
    expect(hazukiPrompt).not.toContain("# 你的歌");
    expect(hazukiPrompt).not.toContain("# 你上过的演出");

    // Future release/live gets "将于" prefix
    const pastDatePrompt = buildWorldPrompt(catalog.world, "櫻木真乃", {
      year: 2018,
      month: 1,
      day: 1,
    });
    expect(pastDatePrompt).toContain("将于");

    // Facts formatting
    const mano = getBundledCharacter("mano")!;
    const factsText = formatCharacterFacts(mano.facts.slice(0, 2));
    expect(factsText).toContain("# 你的个人资料与背景事实");
    expect(factsText).toContain("## 基本信息");
  });
});

describe("producer", () => {
  it("validates timezones, computes Tokyo offset hints, and formats profile & city", () => {
    const empty: ProducerProfile = {
      form_of_address: null,
      gender: null,
      timezone: null,
      birthday: null,
      city: null,
    };

    expect(effectiveTimeZone(empty, null)).toBe(DEFAULT_TIMEZONE);
    expect(effectiveTimeZone(empty, "Invalid/Zone")).toBe(DEFAULT_TIMEZONE);
    expect(effectiveTimeZone(empty, "Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(
      effectiveTimeZone({ ...empty, timezone: "America/New_York" }, "Asia/Tokyo"),
    ).toBe("America/New_York");

    const sampleNow = new Date("2026-12-30T03:00:00Z");
    expect(formatTokyoOffsetHint(sampleNow, "Asia/Shanghai")).toBe("比东京慢 1 小时");
    expect(formatTokyoOffsetHint(sampleNow, "Asia/Tokyo")).toBe("与东京没有时差");
    expect(formatTokyoOffsetHint(sampleNow, "Asia/Kolkata")).toBe("比东京慢 3 小时 30 分钟");

    expect(
      formatCityTold({
        name: "东城",
        adm2: "北京",
        adm1: "北京市",
        country: "中国",
        latitude: 39.92,
        longitude: 116.41,
      }),
    ).toBe("东城（北京，中国）");

    const prompt = buildProducerPrompt({
      form_of_address: "小P",
      gender: "female",
      timezone: "Asia/Shanghai",
      birthday: { month: 12, day: 30 },
      city: {
        name: "东城",
        adm2: "北京",
        adm1: "北京市",
        country: "中国",
        latitude: 39.92,
        longitude: 116.41,
      },
    });
    expect(prompt).toContain("称呼对方为「小P」");
    expect(prompt).toContain("制作人是女性");
    expect(prompt).toContain("制作人的生日是12月30日");
    expect(prompt).toContain("制作人在东城（北京，中国）");
  });
});

describe("weather & geocoding", () => {
  it("maps WMO codes across all 7 WeatherKind categories", () => {
    expect(wmoToWeatherKind(0)).toBe("clear");
    expect(wmoToWeatherKind(1)).toBe("clear");
    expect(wmoToWeatherKind(2)).toBe("cloudy");
    expect(wmoToWeatherKind(3)).toBe("overcast");
    expect(wmoToWeatherKind(45)).toBe("fog");
    expect(wmoToWeatherKind(48)).toBe("fog");
    expect(wmoToWeatherKind(61)).toBe("rain");
    expect(wmoToWeatherKind(81)).toBe("rain");
    expect(wmoToWeatherKind(73)).toBe("snow");
    expect(wmoToWeatherKind(86)).toBe("snow");
    expect(wmoToWeatherKind(95)).toBe("thunder");
    expect(wmoToWeatherKind(99)).toBe("thunder");
  });

  it("fetches Tokyo and location weather with 3-hour caching and graceful failure fallback", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("jma_msm")) {
        return new Response(
          JSON.stringify({ current: { weather_code: 0, temperature_2m: 11.6 } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ current: { weather_code: 61, temperature_2m: 4.2 } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const first = await fetchTokyoWeather(fetchMock);
    expect(first).toEqual({ kind: "clear", temperature: 12, summary: "晴，12°C" });

    // Cached hit: fetch not called again
    const second = await fetchTokyoWeather(fetchMock);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Location weather cached by rounded coordinate cell
    const loc1 = await fetchLocationWeather(31.2304, 121.4737, fetchMock);
    const loc2 = await fetchLocationWeather(31.231, 121.471, fetchMock);
    expect(loc1).toEqual({ kind: "rain", temperature: 4, summary: "雨，4°C" });
    expect(loc2).toEqual(loc1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Clearing cache forces fresh fetch; errors gracefully return null
    clearWeatherCacheForTest();
    const failingFetch = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await fetchTokyoWeather(failingFetch)).toBeNull();
  });

  it("searches cities via Open-Meteo and reverse-geocodes via BigDataCloud gracefully", async () => {
    const geoFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          results: [
            {
              name: "上海市",
              admin2: "上海",
              admin1: "上海市",
              country: "中国",
              latitude: 31.2304,
              longitude: 121.4737,
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const cities = await searchCitiesOpenMeteo("上海", geoFetch);
    expect(cities).toEqual([
      {
        name: "上海市",
        adm2: "上海",
        adm1: "上海市",
        country: "中国",
        latitude: 31.2304,
        longitude: 121.4737,
      },
    ]);
    expect(await searchCitiesOpenMeteo("   ", geoFetch)).toEqual([]);

    const revFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          locality: "新宿区",
          city: "东京都",
          principalSubdivision: "东京都",
          countryName: "日本",
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const nearest = await nearestCityOpenMeteo(35.6895, 139.6917, revFetch);
    // Without Open-Meteo geocoding results, falls back to 1-decimal coarse grid coordinates
    expect(nearest).toEqual({
      name: "新宿区",
      adm2: "东京都",
      adm1: "东京都",
      country: "日本",
      latitude: 35.7,
      longitude: 139.7,
    });

    // Out-of-bounds coordinates and network failures return null gracefully
    expect(await nearestCityOpenMeteo(999, 0, revFetch)).toBeNull();
    const brokenFetch = vi.fn(async () => new Response("err", { status: 503 })) as unknown as typeof fetch;
    expect(await nearestCityOpenMeteo(35.6895, 139.6917, brokenFetch)).toBeNull();
  });
});

describe("herNow & buildSystemPrompt (ADR-0020)", () => {
  it("splits stable cached prefix from dynamic per-turn context and keeps stableText byte-identical across turns", () => {
    const catalog = getPublicCatalog();
    const mano = getBundledCharacter("mano")!;
    const producer: ProducerProfile = {
      form_of_address: "制作人",
      gender: "male",
      timezone: "Asia/Shanghai",
      birthday: { month: 12, day: 30 },
      city: {
        name: "上海",
        adm2: "上海",
        adm1: "上海市",
        country: "中国",
        latitude: 31.2304,
        longitude: 121.4737,
      },
    };

    const turn1 = buildSystemPrompt({
      character: mano,
      world: catalog.world,
      allCharacters: catalog.characters,
      producer,
      now: new Date("2026-12-30T01:10:00Z"),
      tokyoWeather: { kind: "clear", temperature: 9, summary: "晴，9°C" },
      producerWeather: { kind: "cloudy", temperature: 7, summary: "多云，7°C" },
    });

    const turn2 = buildSystemPrompt({
      character: mano,
      world: catalog.world,
      allCharacters: catalog.characters,
      producer,
      now: new Date("2026-12-30T01:25:00Z"),
      tokyoWeather: { kind: "overcast", temperature: 10, summary: "阴，10°C" },
      producerWeather: { kind: "rain", temperature: 6, summary: "雨，6°C" },
    });

    // ADR-0020 cache split contract
    expect(turn1.messages).toHaveLength(2);
    expect(turn1.messages[0]).toEqual({
      role: "system",
      content: turn1.stableText,
      cache: true,
    });
    expect(turn1.messages[1]).toEqual({
      role: "system",
      content: turn1.dynamicText,
      cache: false,
    });

    // Stable prefix must stay identical within the same day across turns
    expect(turn1.stableText).toBe(turn2.stableText);
    expect(turn1.dynamicText).not.toBe(turn2.dynamicText);

    // Essential sections in stable prefix
    expect(turn1.stableText).toContain("# 人设：櫻木真乃");
    expect(turn1.stableText).toContain("你的生日是4月25日。");
    expect(turn1.stableText).toContain("# 世界设定");
    expect(turn1.stableText).toContain("# 你的歌");
    expect(turn1.stableText).toContain("# 你的个人资料与背景事实");
    expect(turn1.stableText).toContain("<ja>日语原文</ja><zh>中文字幕</zh>");
    expect(turn1.stableText).toContain("# 制作人");

    // Must not inject disabled server-only tool/photo tags or CV names
    expect(turn1.stableText).not.toContain("<photo>");
    expect(turn1.stableText).not.toContain("look_up_weather");
    expect(turn1.stableText).not.toContain("[[look_up]]");
    expect(turn1.stableText).not.toContain("関根瞳");
    expect(turn1.dynamicText).not.toContain("look_up_weather");

    // Dynamic section includes current time, offset, season/period, weather, and producer birthday
    expect(turn1.dynamicText).toContain("# 此刻");
    expect(turn1.dynamicText).toContain("比东京慢 1 小时");
    expect(turn1.dynamicText).toContain("冬季");
    expect(turn1.dynamicText).toContain("东京（你这边）这会儿的天气：晴，9°C。");
    expect(turn1.dynamicText).toContain("制作人那边（上海）这会儿的天气：多云，7°C。");
    expect(turn1.dynamicText).toContain("今天是制作人的生日");
  });

  it("merges Tokyo weather line when producer city is within 30 km of Tokyo", () => {
    const catalog = getPublicCatalog();
    const mano = getBundledCharacter("mano")!;
    const section = buildHerNowSection({
      character: mano,
      world: catalog.world,
      allCharacters: catalog.characters,
      producer: {
        form_of_address: null,
        gender: null,
        timezone: "Asia/Tokyo",
        birthday: null,
        city: {
          name: "涩谷区",
          adm2: "东京",
          adm1: "东京都",
          country: "日本",
          latitude: 35.6619,
          longitude: 139.7041,
        },
      },
      now: new Date("2026-12-30T03:00:00Z"),
      producerTimeZone: "Asia/Tokyo",
      tokyoWeather: { kind: "clear", temperature: 11, summary: "晴，11°C" },
      producerWeather: { kind: "clear", temperature: 11, summary: "晴，11°C" },
    });

    expect(section).toContain("你和制作人都在东京一带，东京这会儿的天气：晴，11°C。");
    expect(section).not.toContain("制作人那边（涩谷区）");
  });
});
