import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  mode: "local" as "local" | "remote",
  origin: "https://eidolon.example.com" as string | null,
  token: "secret-bearer-token" as string | null,
}));

vi.mock("@mobile/generated/publicAssetMap", () => ({
  PUBLIC_ASSET_MAP: {
    "bundle://avatars/mano.jpg": 101,
    "bundle://backgrounds/mano.jpg": 202,
    "avatars/fallback.jpg": 303,
  },
}));

vi.mock("@mobile/runtime/storage", () => ({
  getAppMode: () => hoisted.mode,
  getActiveServerOrigin: () => hoisted.origin,
  getActiveBearerToken: () => hoisted.token,
}));

import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";

describe("mediaSource", () => {
  beforeEach(() => {
    hoisted.mode = "local";
    hoisted.origin = "https://eidolon.example.com";
    hoisted.token = "secret-bearer-token";
  });

  it("returns undefined for empty inputs", () => {
    expect(resolveMediaSource(null)).toBeUndefined();
    expect(resolveMediaSource(undefined)).toBeUndefined();
    expect(resolveMediaSource("")).toBeUndefined();
  });

  it("resolves bundle:// URIs to static asset IDs and returns undefined for missing assets", () => {
    expect(resolveMediaSource("bundle://avatars/mano.jpg")).toBe(101);
    expect(resolveMediaSource("bundle://backgrounds/mano.jpg")).toBe(202);
    expect(resolveMediaSource("bundle://avatars/fallback.jpg")).toBe(303);
    expect(resolveMediaSource("bundle://avatars/unknown.jpg")).toBeUndefined();
    expect(resolveMediaSource("bundle://toString")).toBeUndefined();
  });

  it("resolves file:// URIs directly without headers", () => {
    const src = resolveMediaSource("file:///var/mobile/cache/photo.png");
    expect(src).toEqual({ uri: "file:///var/mobile/cache/photo.png" });
    expect(mediaCachePolicy(src)).toBe("memory-disk");
  });

  it("attaches Bearer token only for same-origin Remote /api/ URLs", () => {
    hoisted.mode = "remote";

    const privateRel = resolveMediaSource("/api/photos/p1/image");
    expect(privateRel).toEqual({
      uri: "https://eidolon.example.com/api/photos/p1/image",
      headers: { Authorization: "Bearer secret-bearer-token" },
    });
    expect(mediaCachePolicy(privateRel)).toBe("none");

    const privateAbs = resolveMediaSource("https://eidolon.example.com/api/photos/p2/image");
    expect(privateAbs).toEqual({
      uri: "https://eidolon.example.com/api/photos/p2/image",
      headers: { Authorization: "Bearer secret-bearer-token" },
    });
    expect(mediaCachePolicy(privateAbs)).toBe("none");

    // Static path on same origin does not need Bearer auth.
    const staticRel = resolveMediaSource("/static/avatars/mano.jpg");
    expect(staticRel).toEqual({ uri: "https://eidolon.example.com/static/avatars/mano.jpg" });
    expect(mediaCachePolicy(staticRel)).toBe("memory-disk");

    // Cross-origin /api/ URL must NEVER receive Bearer token.
    const crossOrigin = resolveMediaSource("https://evil.example.com/api/photos/p1/image");
    expect(crossOrigin).toEqual({ uri: "https://evil.example.com/api/photos/p1/image" });
    expect(mediaCachePolicy(crossOrigin)).toBe("memory-disk");
  });

  it("never attaches Remote Bearer tokens or resolves relative paths in Local mode", () => {
    hoisted.mode = "local";

    expect(resolveMediaSource("/static/avatars/mano.jpg")).toBeUndefined();
    expect(resolveMediaSource("/api/photos/p1/image")).toBeUndefined();

    const abs = resolveMediaSource("https://eidolon.example.com/api/photos/p1/image");
    expect(abs).toEqual({ uri: "https://eidolon.example.com/api/photos/p1/image" });
    expect(mediaCachePolicy(abs)).toBe("memory-disk");
  });

  it("returns memory-disk cache policy for static IDs, undefined, and unauthenticated URIs", () => {
    expect(mediaCachePolicy(101)).toBe("memory-disk");
    expect(mediaCachePolicy(undefined)).toBe("memory-disk");
    expect(mediaCachePolicy({ uri: "https://cdn.example.com/a.jpg" })).toBe("memory-disk");
    expect(
      mediaCachePolicy({ uri: "https://eidolon.example.com/api/x", headers: { Authorization: "Bearer t" } }),
    ).toBe("none");
  });
});
