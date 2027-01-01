import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearWeatherCacheForTest,
  fetchLocationWeather,
  nearestCityOpenMeteo,
} from "../prompt/weather";

afterEach(() => {
  clearWeatherCacheForTest();
});

function decimalPlaces(value: number): number {
  const s = String(value);
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

describe("weather & reverse geocoding location privacy (P0-04)", () => {
  it("coarsens coordinates to 2 decimals before calling BigDataCloud and uses matched Open-Meteo city center", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes("api.bigdatacloud.net")) {
        return new Response(
          JSON.stringify({
            locality: "千代田区",
            city: "东京",
            principalSubdivision: "东京都",
            countryName: "日本",
          }),
          { status: 200 },
        );
      }

      if (url.includes("geocoding-api.open-meteo.com")) {
        return new Response(
          JSON.stringify({
            results: [
              // Wrong adm1 even though close
              {
                name: "东京湾",
                admin1: "千叶县",
                country: "日本",
                latitude: 35.682,
                longitude: 139.765,
              },
              // Right adm1/country, farther away (> 1.5 deg)
              {
                name: "远方同名",
                admin1: "东京都",
                country: "日本",
                latitude: 38.0,
                longitude: 141.0,
              },
              // Right adm1/country, valid representative center
              {
                name: "东京",
                admin1: "东京都",
                country: "日本",
                latitude: 35.6895,
                longitude: 139.6917,
              },
              // Right adm1/country, but farther than central Tokyo
              {
                name: "八王子市",
                admin1: "东京都",
                country: "日本",
                latitude: 35.6664,
                longitude: 139.316,
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const rawLat = 35.6812362;
    const rawLon = 139.7671248;
    const city = await nearestCityOpenMeteo(rawLat, rawLon, fetchMock);

    // 1. Outbound BigDataCloud request only sends 2-decimal coarse coordinates
    const bdcUrl = requestedUrls.find((u) => u.includes("api.bigdatacloud.net"));
    expect(bdcUrl).toBeDefined();
    const parsedBdc = new URL(bdcUrl!);
    expect(parsedBdc.searchParams.get("latitude")).toBe("35.68");
    expect(parsedBdc.searchParams.get("longitude")).toBe("139.77");
    for (const u of requestedUrls) {
      expect(u).not.toContain("35.6812362");
      expect(u).not.toContain("139.7671248");
    }

    // 2. Returned City adopts Open-Meteo's representative city center rounded to <= 2 decimals
    expect(city).toEqual({
      name: "千代田区",
      adm2: "东京",
      adm1: "东京都",
      country: "日本",
      latitude: 35.69,
      longitude: 139.69,
    });
    expect(city!.latitude).not.toBe(rawLat);
    expect(city!.longitude).not.toBe(rawLon);
    expect(decimalPlaces(city!.latitude)).toBeLessThanOrEqual(2);
    expect(decimalPlaces(city!.longitude)).toBeLessThanOrEqual(2);
  });

  it("falls back from city query to locality name when city search yields no candidate", async () => {
    const queries: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.bigdatacloud.net")) {
        return new Response(
          JSON.stringify({
            locality: "新宿区",
            city: "不存在的城市别名",
            principalSubdivision: "东京都",
            countryName: "日本",
          }),
          { status: 200 },
        );
      }
      if (url.includes("geocoding-api.open-meteo.com")) {
        const parsed = new URL(url);
        const q = parsed.searchParams.get("name") ?? "";
        queries.push(q);
        if (q === "新宿区") {
          return new Response(
            JSON.stringify({
              results: [
                {
                  name: "新宿区",
                  admin1: "东京",
                  country: "日本",
                  latitude: 35.69384,
                  longitude: 139.70355,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const city = await nearestCityOpenMeteo(35.6812362, 139.7671248, fetchMock);
    expect(queries).toEqual(["不存在的城市别名", "新宿区"]);
    expect(city).toEqual({
      name: "新宿区",
      adm2: "不存在的城市别名",
      adm1: "东京都",
      country: "日本",
      latitude: 35.69,
      longitude: 139.7,
    });
  });

  it("degrades to 1-decimal coarse coordinates when Open-Meteo geocoding fails, returns empty, or rejects mismatched candidates", async () => {
    const rawLat = 35.6812362;
    const rawLon = 139.7671248;

    // Case A: Open-Meteo throws network error
    const networkErrFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.bigdatacloud.net")) {
        return new Response(
          JSON.stringify({
            locality: "千代田区",
            city: "东京",
            principalSubdivision: "东京都",
            countryName: "日本",
          }),
          { status: 200 },
        );
      }
      throw new Error("geocoding offline");
    }) as unknown as typeof fetch;

    const fromError = await nearestCityOpenMeteo(rawLat, rawLon, networkErrFetch);
    expect(fromError).toEqual({
      name: "千代田区",
      adm2: "东京",
      adm1: "东京都",
      country: "日本",
      latitude: 35.7,
      longitude: 139.8,
    });
    expect(decimalPlaces(fromError!.latitude)).toBeLessThanOrEqual(1);
    expect(decimalPlaces(fromError!.longitude)).toBeLessThanOrEqual(1);
    expect(fromError!.latitude).not.toBe(rawLat);
    expect(fromError!.longitude).not.toBe(rawLon);

    // Case B: Open-Meteo returns empty results
    const emptyGeoFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.bigdatacloud.net")) {
        return new Response(
          JSON.stringify({
            locality: "千代田区",
            city: "东京",
            principalSubdivision: "东京都",
            countryName: "日本",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const fromEmpty = await nearestCityOpenMeteo(rawLat, rawLon, emptyGeoFetch);
    expect(fromEmpty?.latitude).toBe(35.7);
    expect(fromEmpty?.longitude).toBe(139.8);

    // Case C: Open-Meteo only returns out-of-range / mismatched candidates
    const mismatchedGeoFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.bigdatacloud.net")) {
        return new Response(
          JSON.stringify({
            locality: "千代田区",
            city: "东京",
            principalSubdivision: "东京都",
            countryName: "日本",
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              name: "东京",
              admin1: "东京都",
              country: "日本",
              latitude: 39.5,
              longitude: 139.7,
            },
            {
              name: "东京",
              admin1: "大阪府",
              country: "日本",
              latitude: 35.69,
              longitude: 139.7,
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const fromMismatch = await nearestCityOpenMeteo(rawLat, rawLon, mismatchedGeoFetch);
    expect(fromMismatch?.latitude).toBe(35.7);
    expect(fromMismatch?.longitude).toBe(139.8);

    // Case D: Single-shot BigDataCloud-only mock
    const singleMockFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          locality: "新宿区",
          city: "东京都",
          principalSubdivision: "东京都",
          countryName: "日本",
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const fromSingle = await nearestCityOpenMeteo(rawLat, rawLon, singleMockFetch);
    expect(fromSingle).toEqual({
      name: "新宿区",
      adm2: "东京都",
      adm1: "东京都",
      country: "日本",
      latitude: 35.7,
      longitude: 139.8,
    });
  });

  it("coarsens fetchLocationWeather coordinates to 2 decimals before calling Open-Meteo", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(
        JSON.stringify({ current: { weather_code: 1, temperature_2m: 18.4 } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const weather = await fetchLocationWeather(35.6812362, 139.7671248, fetchMock);
    expect(weather).toEqual({ kind: "clear", temperature: 18, summary: "晴，18°C" });
    expect(requestedUrls).toHaveLength(1);

    const parsed = new URL(requestedUrls[0]!);
    expect(parsed.searchParams.get("latitude")).toBe("35.68");
    expect(parsed.searchParams.get("longitude")).toBe("139.77");
    expect(requestedUrls[0]).not.toContain("35.6812362");
    expect(requestedUrls[0]).not.toContain("139.7671248");

    // Same 2-decimal grid cell hits cache without a second network request
    const cached = await fetchLocationWeather(35.6841111, 139.7659999, fetchMock);
    expect(cached).toEqual(weather);
    expect(requestedUrls).toHaveLength(1);

    // Negative near-zero coordinates serialize as 0.00 rather than -0.00
    await fetchLocationWeather(-0.001, 0.001, fetchMock);
    const zeroUrl = new URL(requestedUrls[1]!);
    expect(zeroUrl.searchParams.get("latitude")).toBe("0.00");
    expect(zeroUrl.searchParams.get("longitude")).toBe("0.00");
  });
});
