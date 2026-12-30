// Keyless weather and geocoding helpers using Open-Meteo (JMA MSM for Tokyo) and BigDataCloud.
// Port of upstream `backend/src/eidolon/weather.py` with 3-hour in-memory caching.

import type { City, WeatherKind } from "@/lib/api";

export interface TokyoWeather {
  kind: WeatherKind;
  temperature: number;
  summary: string;
}

export const TOKYO_COORDS = {
  latitude: 35.6895,
  longitude: 139.6917,
} as const;

/**
 * Returns false for manually typed cities saved with placeholder `(0, 0)` coordinates ("Null Island")
 * so we never query Gulf of Guinea ocean weather or compute bogus Tokyo distances.
 */
export function hasRealCoordinates(city: City | null | undefined): city is City {
  if (!city) return false;
  if (!Number.isFinite(city.latitude) || !Number.isFinite(city.longitude)) return false;
  return !(city.latitude === 0 && city.longitude === 0);
}

export const WEATHER_KIND_NAMES: Record<WeatherKind, string> = {
  clear: "晴",
  cloudy: "多云",
  overcast: "阴",
  fog: "雾",
  rain: "雨",
  snow: "雪",
  thunder: "雷雨",
};

const OPEN_METEO_FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const OPEN_METEO_GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const BIGDATACLOUD_REVERSE_URL = "https://api.bigdatacloud.net/data/reverse-geocode-client";

const CACHE_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours (JMA MSM cadence)

interface CachedWeather {
  value: TokyoWeather;
  fetchedAt: number;
}

const weatherCache = new Map<string, CachedWeather>();

export function clearWeatherCacheForTest(): void {
  weatherCache.clear();
}

/**
 * Maps a WMO weather interpretation code to Eidolon's 7 weather kinds.
 * Matches `KINDS` in `backend/src/eidolon/weather.py`.
 */
export function wmoToWeatherKind(code: number): WeatherKind {
  if (!Number.isFinite(code)) {
    return "cloudy";
  }
  const c = Math.trunc(code);
  if (c === 0 || c === 1) return "clear";
  if (c === 2) return "cloudy";
  if (c === 3) return "overcast";
  if (c === 45 || c === 48) return "fog";
  if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82)) return "rain";
  if ((c >= 71 && c <= 77) || (c >= 85 && c <= 86)) return "snow";
  if (c >= 95 && c <= 99) return "thunder";

  // Graceful fallback for non-standard WMO codes
  if (c >= 40 && c <= 49) return "fog";
  if (c >= 50 && c <= 69) return "rain";
  if (c >= 70 && c <= 79) return "snow";
  if (c >= 80 && c <= 84) return "rain";
  if (c >= 85 && c <= 89) return "snow";
  if (c >= 90 && c <= 99) return "thunder";
  return "overcast";
}

function formatWeather(code: number, rawTemp: number): TokyoWeather {
  const kind = wmoToWeatherKind(code);
  const temperature = Math.round(rawTemp);
  const summary = `${WEATHER_KIND_NAMES[kind]}，${temperature}°C`;
  return { kind, temperature, summary };
}

function extractWeatherFromOpenMeteo(data: unknown): TokyoWeather | null {
  if (!data || typeof data !== "object") return null;
  const body = data as Record<string, unknown>;

  // Preferred Open-Meteo `current` payload
  if (body.current && typeof body.current === "object") {
    const cur = body.current as Record<string, unknown>;
    if (typeof cur.weather_code === "number" && typeof cur.temperature_2m === "number") {
      return formatWeather(cur.weather_code, cur.temperature_2m);
    }
  }

  // Legacy `current_weather` payload compatibility
  if (body.current_weather && typeof body.current_weather === "object") {
    const cur = body.current_weather as Record<string, unknown>;
    if (typeof cur.weathercode === "number" && typeof cur.temperature === "number") {
      return formatWeather(cur.weathercode, cur.temperature);
    }
  }

  // Fallback to `hourly` array (matching upstream `weather.py`)
  if (body.hourly && typeof body.hourly === "object") {
    const hourly = body.hourly as Record<string, unknown>;
    const codes = Array.isArray(hourly.weather_code) ? hourly.weather_code : [];
    const temps = Array.isArray(hourly.temperature_2m) ? hourly.temperature_2m : [];
    const times = Array.isArray(hourly.time) ? hourly.time : [];

    if (codes.length > 0 && codes.length === temps.length) {
      let idx = 0;
      if (times.length === codes.length) {
        const nowSec = Math.floor(Date.now() / 1000);
        const foundIdx = times.findIndex((t) => {
          if (typeof t === "number") return t <= nowSec && nowSec < t + 3600;
          if (typeof t === "string") {
            const ms = Date.parse(t);
            return !Number.isNaN(ms) && ms <= Date.now() && Date.now() < ms + 3_600_000;
          }
          return false;
        });
        if (foundIdx >= 0) idx = foundIdx;
      }
      const code = codes[idx];
      const temp = temps[idx];
      if (typeof code === "number" && typeof temp === "number") {
        return formatWeather(code, temp);
      }
    }
  }

  return null;
}

function locationCacheKey(latitude: number, longitude: number, model: string | null): string {
  const lat = latitude.toFixed(2);
  const lon = longitude.toFixed(2);
  return `${lat},${lon},${model ?? "auto"}`;
}

async function fetchForecastWeather(
  latitude: number,
  longitude: number,
  model: string | null,
  timeZone: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<TokyoWeather | null> {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return null;
  }

  const key = locationCacheKey(latitude, longitude, model);
  const now = Date.now();
  const cached = weatherCache.get(key);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.value;
  }

  const queryParts = [
    `latitude=${encodeURIComponent(String(latitude))}`,
    `longitude=${encodeURIComponent(String(longitude))}`,
    "current=weather_code,temperature_2m",
    `timezone=${encodeURIComponent(timeZone)}`,
  ];
  if (model) {
    queryParts.push(`models=${encodeURIComponent(model)}`);
  }
  const url = `${OPEN_METEO_FORECAST_URL}?${queryParts.join("&")}`;

  try {
    const res = await fetchImpl(url, { signal });
    if (!res.ok) {
      return null;
    }
    const json: unknown = await res.json();
    const parsed = extractWeatherFromOpenMeteo(json);
    if (!parsed) {
      return null;
    }
    weatherCache.set(key, { value: parsed, fetchedAt: now });
    return parsed;
  } catch {
    return null;
  }
}

/** Fetches Tokyo current weather from Open-Meteo (`jma_msm` model), cached for 3 hours. */
export async function fetchTokyoWeather(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<TokyoWeather | null> {
  return fetchForecastWeather(
    TOKYO_COORDS.latitude,
    TOKYO_COORDS.longitude,
    "jma_msm",
    "Asia/Tokyo",
    fetchImpl,
    signal,
  );
}

/** Fetches current weather at the given coordinates from Open-Meteo, cached by rounded grid cell for 3 hours. */
export async function fetchLocationWeather(
  latitude: number,
  longitude: number,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<TokyoWeather | null> {
  return fetchForecastWeather(latitude, longitude, null, "auto", fetchImpl, signal);
}

/** Searches cities in Chinese via Open-Meteo's keyless geocoding API. */
export async function searchCitiesOpenMeteo(
  query: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<City[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }

  const url =
    `${OPEN_METEO_GEOCODING_URL}?name=${encodeURIComponent(trimmed)}` +
    "&count=10&language=zh&format=json";

  try {
    const res = await fetchImpl(url, { signal });
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as { results?: unknown };
    if (!data || !Array.isArray(data.results)) {
      return [];
    }

    const cities: City[] = [];
    for (const item of data.results) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.name !== "string" ||
        !rec.name.trim() ||
        typeof rec.latitude !== "number" ||
        typeof rec.longitude !== "number"
      ) {
        continue;
      }
      const adm2 =
        typeof rec.admin2 === "string"
          ? rec.admin2
          : typeof rec.admin3 === "string"
            ? rec.admin3
            : "";
      const adm1 = typeof rec.admin1 === "string" ? rec.admin1 : "";
      const country = typeof rec.country === "string" ? rec.country : "";

      cities.push({
        name: rec.name.trim(),
        adm2,
        adm1,
        country,
        latitude: rec.latitude,
        longitude: rec.longitude,
      });
    }
    return cities;
  } catch {
    return [];
  }
}

/** Reverse-geocodes coordinates to the nearest city via BigDataCloud's keyless endpoint, gracefully returning `null` on failure. */
export async function nearestCityOpenMeteo(
  latitude: number,
  longitude: number,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<City | null> {
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  const url =
    `${BIGDATACLOUD_REVERSE_URL}?latitude=${encodeURIComponent(String(latitude))}` +
    `&longitude=${encodeURIComponent(String(longitude))}&localityLanguage=zh`;

  try {
    const res = await fetchImpl(url, { signal });
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as Record<string, unknown> | null;
    if (!data || typeof data !== "object") {
      return null;
    }

    const locality = typeof data.locality === "string" ? data.locality.trim() : "";
    const city = typeof data.city === "string" ? data.city.trim() : "";
    const adm1 =
      typeof data.principalSubdivision === "string" ? data.principalSubdivision.trim() : "";
    const country = typeof data.countryName === "string" ? data.countryName.trim() : "";

    const name = locality || city || adm1;
    if (!name) {
      return null;
    }

    const adm2 = city && city !== name ? city : "";
    return {
      name,
      adm2,
      adm1,
      country,
      latitude,
      longitude,
    };
  } catch {
    return null;
  }
}
