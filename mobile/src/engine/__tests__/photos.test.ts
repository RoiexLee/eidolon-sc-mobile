import { strToU8, zipSync, zlibSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getBundledCharacter, getBundledPhotoTags } from "@mobile/engine/catalog";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import { JUDGE_THRESHOLDS, JudgeError } from "@mobile/engine/enhancement/judge";
import {
  buildNovelAiRequestBody,
  buildOpenAiImageRequestBody,
  checkOwnImageKey,
  decodeBase64Strict,
  detectImageMime,
  generateImageBytes,
  ImageGenerationError,
  maskApiKey,
  type LocalImage,
} from "@mobile/engine/photos/imageGeneration";
import {
  buildCheckPrompt,
  buildGptPicturePrompt,
  buildMomentImagePrompt,
  buildNovelAiPrompt,
  buildOpenAiImagePrompt,
  buildPhotoPromptLines,
  cleanPhotoTag,
  cleanSingleTagSyntax,
  findTagCrossing,
  isGptImageModel,
  LANDSCAPE,
  NEGATIVE_PROMPT,
  parsePictureTagFromText,
  PHOTO_CAN_SEND,
  PHOTO_CANNOT_SEND,
  PHOTO_JUDGE_QUESTIONS,
  PHOTO_NOT_NOW,
  PHOTO_NOT_RECEIVED,
  PHOTO_USED_UP,
  PORTRAIT,
  QUALITY_TAGS,
  readPhotoAsked,
  readPhotoTag,
  WORK_TAG,
} from "@mobile/engine/photos/photoPrompt";
import {
  attachPhotoToMessage,
  createPendingPhoto,
  dropPhoto,
  failStaleGeneratingPhotos,
  getPhotoImage,
  getPhotoStatus,
  listPhotosByMessageIds,
  runPhotoGenerationTask,
} from "@mobile/engine/photos/photos";
import { encodeRgbaToVp8lWebp, isValidWebpBytes } from "@mobile/engine/photos/webpCodec";
import { createServiceStatusTracker } from "@mobile/engine/serviceStatus";

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.byteLength; i += 1) {
    crc ^= out[i];
    for (let b = 0; b < 8; b += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  dv.setUint32(8 + data.byteLength, (crc ^ 0xffffffff) >>> 0, false);
  return out;
}

/** Builds a valid minimal 1x1 RGBA PNG for realistic image generation & WebP transcoding tests. */
function makePngBytes(): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const idatData = zlibSync(new Uint8Array([0, 220, 80, 120, 255]));
  const parts = [
    sig,
    makePngChunk("IHDR", ihdrData),
    makePngChunk("IDAT", idatData),
    makePngChunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** Real 4x4 Baseline JPEG (4:4:4) for realistic JPEG -> WebP transcoding tests. */
function makeJpegBytes(): Uint8Array {
  return new Uint8Array(
    Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAEAAQDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD339l7/gnF+yj/AMKd03/igfX+NfRf9mvSyXE1f7Pjqd/g54zcff6h4b/afz7LzP/Z",
      "base64",
    ),
  );
}

async function makeWebpBytes(): Promise<Uint8Array> {
  return await encodeRgbaToVp8lWebp(new Uint8Array([100, 150, 200, 255]), 1, 1);
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function makeNovelAiZip(files: Record<string, Uint8Array>): Uint8Array {
  const entries: Record<string, [Uint8Array, { level: 0 }]> = {};
  for (const [name, data] of Object.entries(files)) {
    entries[name] = [data, { level: 0 }];
  }
  return zipSync(entries);
}

describe("photoPrompt (judge, prompt lines, tag sanitization, NovelAI & OpenAI prompts)", () => {
  it("loads bundled 4661-entry photo tag table and evaluates PHOTO_JUDGE_QUESTIONS / readPhotoAsked", () => {
    const table = getBundledPhotoTags();
    expect(table).not.toBeNull();
    expect(table!.known.length).toBeGreaterThanOrEqual(4600);
    expect(Object.keys(table!.rewrites).length).toBeGreaterThanOrEqual(120);
    expect(table!.allowed.length).toBeGreaterThanOrEqual(25);
    expect(Object.keys(table!.blocked)).toHaveLength(9);

    expect(PHOTO_JUDGE_QUESTIONS.photo.type).toBe("noul");
    expect(readPhotoAsked({ photo: { noul: 0.85 } }, 0.8)).toBe(true);
    expect(readPhotoAsked({ photo: { noul: 0.79 } }, 0.8)).toBe(false);
    expect(readPhotoAsked({ photo: { noul: 0.5 } }, JUDGE_THRESHOLDS["jev-1.16"])).toBe(true);
    expect(readPhotoAsked({ photo: { noul: 0.5 } }, JUDGE_THRESHOLDS["decision-model"])).toBe(false);
    expect(() => readPhotoAsked({}, 0.5)).toThrow(JudgeError);
  });

  it("builds dynamic system prompt lines matching upstream CAN_SEND / CANNOT_SEND / NOT_NOW / USED_UP / NOT_RECEIVED", () => {
    expect(buildPhotoPromptLines(true)).toEqual([PHOTO_CAN_SEND]);
    expect(buildPhotoPromptLines(false)).toEqual([PHOTO_CANNOT_SEND]);
    expect(buildPhotoPromptLines(true, { coldest: true })).toEqual([PHOTO_NOT_NOW]);
    expect(buildPhotoPromptLines(true, { usedUp: true, coldest: true })).toEqual([PHOTO_USED_UP]);
    expect(buildPhotoPromptLines(true, { asked: false })).toEqual([]);
    expect(buildPhotoPromptLines(false, { hasFailedPhoto: true })).toEqual([
      PHOTO_CANNOT_SEND,
      PHOTO_NOT_RECEIVED,
    ]);
    expect(buildPhotoPromptLines(true, { asked: false, hasFailedPhoto: true })).toEqual([
      PHOTO_NOT_RECEIVED,
    ]);
  });

  it("strips NovelAI syntax, applies rewrites, allows safe exceptions, and blocks all 9 crossing categories with exact word boundaries", () => {
    expect(cleanSingleTagSyntax("2.5::{white_shirt}:: [Text: hello] #comment")).toBe(
      "white shirt hello comment",
    );

    // Raw comma-separated mode: rewrites + blocking + allowed exceptions + word boundary precision
    const rawResult = cleanPhotoTag(
      "afternoon, at_home, {backlit}, bath yukata, breast pocket, vibrant, zebra, bare breasts, sports bra, 3d, bangs, holding hands",
    );
    expect(rawResult.blocked).toBe(true);
    expect(rawResult.positive).toBe(
      "day, living room, backlighting, bath yukata, breast pocket, vibrant, zebra",
    );
    expect(rawResult.stripped).toEqual(["nudity", "underwear", "style", "appearance", "people"]);

    // Safe tags alone -> blocked: false
    const safeResult = cleanPhotoTag("cafe, white shirt, smile, beach");
    expect(safeResult.blocked).toBe(false);
    expect(safeResult.positive).toBe("cafe, white shirt, smile, beach");

    // Word boundary check: "bra" blocked as standalone word, NOT inside "vibrant" or "zebra"
    expect(findTagCrossing("sports bra")).toBe("underwear");
    expect(findTagCrossing("vibrant")).toBeNull();
    expect(findTagCrossing("zebra")).toBeNull();
    expect(findTagCrossing("bath yukata")).toBeNull();
    expect(findTagCrossing("breast pocket")).toBeNull();
  });

  it("parses structured <photo> tags with selfie framing cap, 4-tag field cap, defaults, and deduplication", () => {
    const parsed = readPhotoTag(`
shot: selfie
framing: full body
place: cafe, afternoon, indoors, sunlit, extra1, extra2
outfit: bra, white_shirt, cardigan
action: holding hands, peace_sign, smile
note: 这句中文笔记绝不会发给生图模型
    `);

    // Selfie restricts framing to portrait/upper body
    expect(parsed.shot).toBe("selfie");
    expect(parsed.framing).toBe("upper body");
    expect(parsed.place).toEqual(["cafe", "day", "indoors", "sunlit"]);
    expect(parsed.outfit).toEqual(["white shirt", "cardigan"]);
    expect(parsed.action).toEqual(["peace sign", "smile"]);
    expect(parsed.stripped).toEqual(["underwear", "people"]);

    // Empty / all-blocked fields fall back to DEFAULTS
    const fallback = readPhotoTag(`
shot: other
place:
outfit: bare breasts
action: bangs
    `);
    expect(fallback.place).toEqual(["indoors"]);
    expect(fallback.outfit).toEqual(["casual"]);
    expect(fallback.action).toEqual(["smile"]);
    expect(fallback.stripped).toEqual(["nudity", "appearance"]);

    // Structured cleanPhotoTag preserves defaults and marks blocked
    const cleaned = cleanPhotoTag(`
shot: other
framing: cowboy shot
place: park, afternoon
outfit: bare breasts
action: waving
    `);
    expect(cleaned.blocked).toBe(true);
    expect(cleaned.positive).toContain("cowboy shot, park, day, casual, waving, looking at viewer");
    expect(cleaned.positive).not.toContain("bare breasts");
  });

  it("builds NovelAI and OpenAI prompts using character photo_tag / photo_appearance and gaze rules", () => {
    const mano = getBundledCharacter("mano")!;
    expect(mano.photo_tag).toBeTruthy();
    expect(mano.photo_appearance).toBeTruthy();

    const otherNoGaze = buildNovelAiPrompt(
      mano,
      "shot: other\nframing: cowboy shot\nplace: park, day\noutfit: cardigan\naction: peace sign, smile",
    );
    expect(otherNoGaze.size).toEqual(PORTRAIT);
    expect(otherNoGaze.negative).toBe(NEGATIVE_PROMPT);
    expect(otherNoGaze.positive).toContain(`1girl, solo, ${mano.photo_tag}, ${WORK_TAG}, ${mano.photo_appearance}`);
    expect(otherNoGaze.positive).toContain("cowboy shot, park, day, cardigan, peace sign, smile, looking at viewer");
    expect(otherNoGaze.positive.endsWith(QUALITY_TAGS.join(", "))).toBe(true);

    // Explicit gaze ("looking away" / "eyes closed") does NOT duplicate "looking at viewer"
    const otherWithGaze = buildNovelAiPrompt(
      mano,
      "shot: other\nframing: upper body\nplace: cafe\noutfit: blouse\naction: looking away, smile",
    );
    expect(otherWithGaze.positive).toContain("looking away, smile");
    expect(otherWithGaze.positive).not.toContain("looking at viewer");

    // OpenAI image prompt matches sanitized positive & negative
    const openaiPrompt = buildOpenAiImagePrompt(
      mano,
      "shot: selfie\nframing: portrait\nplace: cafe\noutfit: cardigan\naction: smile",
      "anime style",
    );
    expect(openaiPrompt.positive).toContain(`${WORK_TAG}, anime style, ${mano.photo_appearance}, selfie, looking at viewer, portrait`);
    expect(openaiPrompt.negative).toBe(NEGATIVE_PROMPT);

    // Missing photo tags throws cleanly
    expect(() =>
      buildNovelAiPrompt({ id: "missing", photo_tag: null, photo_appearance: null }, "shot: selfie"),
    ).toThrow(/missing photo_tag/);

    // GPT picture prompt for unpeopled scenery & nearby prefecture handling
    const gptPrompt = buildGptPicturePrompt(
      {
        composition: "scenery",
        framing: null,
        place: ["street", "dusk"],
        outfit: [],
        action: ["vending machine"],
        stripped: [],
        others: [],
        selfie: false,
        alone_instead: false,
      },
      "回家路上的商店街",
      { name: "鎌倉駅", area: "神奈川県鎌倉市", note: "海边小城车站" },
      new Date("2026-11-03T08:00:00Z"), // 17:00 JST -> evening
      { kind: "clear" },
    );
    expect(gptPrompt.size).toEqual(LANDSCAPE);
    expect(gptPrompt.text).toContain("神奈川県鎌倉市 — 海边小城车站");
    expect(gptPrompt.text).not.toContain("神奈川県鎌倉市, Tokyo");
    expect(gptPrompt.text).toContain("When: November, evening, clear.");
    expect(gptPrompt.text).toContain("What the picture shows (follow this): 回家路上的商店街");
  });
});

describe("imageGeneration (NovelAI ZIP, OpenAI b64_json & url, checkOwnImageKey, failure mapping)", () => {
  it("detects PNG, JPEG, WebP magic bytes and rejects non-images; decodes strict base64", async () => {
    expect(detectImageMime(makePngBytes())).toBe("image/png");
    expect(detectImageMime(makeJpegBytes())).toBe("image/jpeg");
    expect(detectImageMime(await makeWebpBytes())).toBe("image/webp");
    expect(detectImageMime(strToU8("<html>error</html>"))).toBeNull();

    const png = makePngBytes();
    expect(decodeBase64Strict(toBase64(png))).toEqual(png);
    expect(decodeBase64Strict(`data:image/png;base64,${toBase64(png)}`)).toEqual(png);
    expect(() => decodeBase64Strict("not@valid!base64")).toThrow(ImageGenerationError);
  });

  it("generates via NovelAI ZIP format, unzips first image, validates V4/V5 payload, and rejects bad ZIPs", async () => {
    const png = makePngBytes();
    const zipped = makeNovelAiZip({ "image_0.png": png });
    const tracker = createServiceStatusTracker();

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://image.novelai.net/ai/generate-image");
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer nai-secret-key");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.model).toBe("nai-diffusion-4-5-full");
      expect(body.action).toBe("generate");
      const params = body.parameters as Record<string, unknown>;
      expect(params.width).toBe(832);
      expect(params.height).toBe(1216);
      expect(params.steps).toBe(23);
      expect(params.sampler).toBe("k_euler_ancestral");
      expect(params.seed).toBe(123456);
      expect(params.v4_prompt).toBeTruthy();
      return new Response(Buffer.from(zipped), {
        status: 200,
        headers: { "content-type": "application/zip" },
      });
    });

    const config: LocalImage = {
      api_format: "novelai",
      base_url: "", // falls back to default https://image.novelai.net
      api_key: "nai-secret-key",
      model: "nai-diffusion-4-5-full",
    };

    const result = await generateImageBytes(config, buildCheckPrompt(), {
      fetchImpl: fetchMock as unknown as typeof fetch,
      seed: 123456,
      statusTracker: tracker,
    });

    expect(result.contentType).toBe("image/webp");
    expect(await isValidWebpBytes(result.bytes)).toBe(true);
    expect(tracker.snapshot(["image"]).services).toEqual([{ service: "image", status: "ok" }]);

    // Corrupt non-ZIP response -> bad_image
    await expect(
      generateImageBytes(config, buildCheckPrompt(), {
        fetchImpl: (async () => new Response("not a zip", { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ reason: "bad_image" });

    // Multi-file ZIP -> bad_image
    const twoFiles = makeNovelAiZip({ "a.png": png, "b.png": png });
    await expect(
      generateImageBytes(config, buildCheckPrompt(), {
        fetchImpl: (async () => new Response(Buffer.from(twoFiles), { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ reason: "bad_image" });

    // ZIP containing non-image bytes -> bad_image
    const badMagicZip = makeNovelAiZip({ "a.txt": strToU8("hello world") });
    await expect(
      generateImageBytes(config, buildCheckPrompt(), {
        fetchImpl: (async () => new Response(Buffer.from(badMagicZip), { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ reason: "bad_image" });
  });

  it("generates via OpenAI format (b64_json with data: prefix & url download) and handles gpt-image-* request shape", async () => {
    const webp = await makeWebpBytes();
    const jpeg = makeJpegBytes();

    const cunzaiConfig: LocalImage = {
      api_format: "openai",
      base_url: "https://api.cunzaijiang.cn/v1",
      api_key: "sk-cunzai-secret",
      model: "nai-diffusion-4-5-full",
    };

    // 1. b64_json with data: URI prefix
    const b64Fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.cunzaijiang.cn/v1/images/generations");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.model).toBe("nai-diffusion-4-5-full");
      expect(body.negative_prompt).toBe(NEGATIVE_PROMPT);
      expect(body.response_format).toBe("b64_json");
      return new Response(
        JSON.stringify({ data: [{ b64_json: `data:image/webp;base64,${toBase64(webp)}` }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const resB64 = await generateImageBytes(cunzaiConfig, buildCheckPrompt(), {
      fetchImpl: b64Fetch as unknown as typeof fetch,
    });
    expect(resB64.contentType).toBe("image/webp");
    expect(resB64.bytes).toEqual(webp);

    // 2. url download fallback
    const urlFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({ data: [{ url: "https://cdn.cunzaijiang.cn/out/photo.jpg" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url) === "https://cdn.cunzaijiang.cn/out/photo.jpg") {
        return new Response(Buffer.from(jpeg), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });
    const resUrl = await generateImageBytes(cunzaiConfig, buildCheckPrompt(), {
      fetchImpl: urlFetch as unknown as typeof fetch,
    });
    expect(resUrl.contentType).toBe("image/webp");
    expect(await isValidWebpBytes(resUrl.bytes)).toBe(true);
    expect(urlFetch).toHaveBeenCalledTimes(2);

    // 3. gpt-image-1 omits negative_prompt and response_format and requests native WebP output
    const gptBody = buildOpenAiImageRequestBody("gpt-image-1", buildCheckPrompt());
    expect(gptBody).toEqual({
      model: "gpt-image-1",
      prompt: buildCheckPrompt().positive,
      size: "832x1216",
      n: 1,
      output_format: "webp",
    });
    const naiBody = buildNovelAiRequestBody("nai-diffusion-5-curated", buildCheckPrompt(), 42);
    expect((naiBody.parameters as Record<string, unknown>).seed).toBe(42);
  });

  it("maps timeout, service_error, bad_image, and own_key_failed while masking API keys and recording status", async () => {
    const secretKey = "sk-very-secret-key-9999";
    const config: LocalImage = {
      api_format: "openai",
      base_url: "https://api.cunzaijiang.cn/v1",
      api_key: secretKey,
      model: "nai-diffusion-4-5-full",
    };
    const tracker = createServiceStatusTracker();

    // Service 500 with ownKey=false -> service_error (masked)
    try {
      await generateImageBytes(config, buildCheckPrompt(), {
        ownKey: false,
        statusTracker: tracker,
        fetchImpl: (async () =>
          new Response(`Invalid token ${secretKey}`, { status: 500 })) as unknown as typeof fetch,
      });
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ImageGenerationError);
      const imgErr = err as ImageGenerationError;
      expect(imgErr.reason).toBe("service_error");
      expect(imgErr.detail).not.toContain(secretKey);
      expect(imgErr.detail).toContain("***");
    }
    expect(tracker.snapshot(["image"]).services).toEqual([{ service: "image", status: "down" }]);

    // Service 401 with ownKey=true -> own_key_failed (masked)
    await expect(
      generateImageBytes(config, buildCheckPrompt(), {
        ownKey: true,
        fetchImpl: (async () =>
          new Response(`Unauthorized for ${secretKey}`, { status: 401 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ reason: "own_key_failed" });

    // Timeout with ownKey=true stays "timeout"
    await expect(
      generateImageBytes(config, buildCheckPrompt(), {
        ownKey: true,
        timeoutMs: 20,
        fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
          })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ reason: "timeout" });

    expect(maskApiKey(`error with ${secretKey} leaked`, secretKey)).toBe("error with *** leaked");
  });

  it("verifies own image keys via checkOwnImageKey for both cunzaijiang OpenAI relay and NovelAI", async () => {
    const png = makePngBytes();
    const okOpenAi = await checkOwnImageKey(
      {
        api_format: "openai",
        base_url: "https://api.cunzaijiang.cn/v1/",
        api_key: "sk-test-cunzai",
        model: " nai-diffusion-4-5-full ",
      },
      {
        fetchImpl: (async (url: string | URL | Request) => {
          expect(String(url)).toBe("https://api.cunzaijiang.cn/v1/images/generations");
          return new Response(JSON.stringify({ data: [{ b64_json: toBase64(png) }] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      },
    );
    expect(okOpenAi).toEqual({
      base_url: "https://api.cunzaijiang.cn/v1",
      model: "nai-diffusion-4-5-full",
    });

    const okNovelAi = await checkOwnImageKey(
      {
        api_format: "novelai",
        base_url: "",
        api_key: "pst-test-nai",
        model: "nai-diffusion-5-curated",
      },
      {
        fetchImpl: (async (url: string | URL | Request) => {
          expect(String(url)).toBe("https://image.novelai.net/ai/generate-image");
          return new Response(Buffer.from(makeNovelAiZip({ "0.png": png })), { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(okNovelAi).toEqual({
      base_url: "https://image.novelai.net",
      model: "nai-diffusion-5-curated",
    });

    // Rejects cleartext public HTTP URL before calling fetch
    const neverCalled = vi.fn();
    await expect(
      checkOwnImageKey(
        {
          api_format: "openai",
          base_url: "http://api.cunzaijiang.cn/v1",
          api_key: "sk-test",
          model: "nai-diffusion-4-5-full",
        },
        { fetchImpl: neverCalled as unknown as typeof fetch },
      ),
    ).rejects.toMatchObject({ reason: "own_key_failed" });
    expect(neverCalled).not.toHaveBeenCalled();
  });
});

describe("photos SQLite lifecycle (createPendingPhoto, attach, status/image, task, stale recovery)", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("manages full pending -> attached -> ready lifecycle and batch lookup by messageIds", async () => {
    const conv = await store.createConversation("mano");
    const { replyMessage } = await store.appendTurnMessages(conv.id, {
      userText: "发张自拍吧",
      reply: {
        ja: "はい、どうぞ",
        zh: "给你看",
        segments: [{ ja: "はい、どうぞ", zh: "给你看" }],
        rawContent: "<ja>はい、どうぞ</ja><zh>给你看</zh>",
      },
    });

    const tag = "shot: selfie\nframing: upper body\nplace: cafe, indoors\noutfit: cardigan\naction: smile";
    const created = await createPendingPhoto(store, {
      conversationId: conv.id,
      characterId: "mano",
      tag,
    });

    expect(created.id).toMatch(/^[0-9a-f]{32}$/);
    expect(created).toEqual({ id: created.id, status: "pending", reason: null });
    expect(getPhotoStatus(store, created.id)).toEqual(created);
    expect(getPhotoImage(store, created.id)).toBeNull();

    expect(await attachPhotoToMessage(store, created.id, replyMessage.id)).toBe(true);
    const byMsgPending = listPhotosByMessageIds(store, [replyMessage.id, 99999]);
    expect(byMsgPending.get(replyMessage.id)).toEqual({
      id: created.id,
      status: "pending",
      reason: null,
    });
    expect(byMsgPending.has(99999)).toBe(false);

    const png = makePngBytes();
    const tracker = createServiceStatusTracker();
    const mano = getBundledCharacter("mano")!;

    const finished = await runPhotoGenerationTask({
      store,
      photoId: created.id,
      config: {
        api_format: "openai",
        base_url: "https://api.cunzaijiang.cn/v1",
        api_key: "sk-local-test",
        model: "nai-diffusion-4-5-full",
      },
      character: mano,
      tag,
      statusTracker: tracker,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [{ b64_json: toBase64(png) }] }), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    expect(finished).toEqual({ id: created.id, status: "ready", reason: null });
    expect(getPhotoStatus(store, created.id)).toEqual({
      id: created.id,
      status: "ready",
      reason: null,
    });
    const image = getPhotoImage(store, created.id);
    expect(image).not.toBeNull();
    expect(image!.contentType).toBe("image/webp");
    expect(await isValidWebpBytes(image!.bytes)).toBe(true);
    expect(tracker.snapshot(["image"]).services).toEqual([{ service: "image", status: "ok" }]);
  });

  it("marks failed background generation tasks with PhotoFailure and recovers stale pending/generating rows on restart", async () => {
    const conv = await store.createConversation("mano");
    const mano = getBundledCharacter("mano")!;

    const failedPhoto = await createPendingPhoto(store, {
      conversationId: conv.id,
      characterId: "mano",
      tag: "shot: selfie",
    });

    const tracker = createServiceStatusTracker();
    const outcome = await runPhotoGenerationTask({
      store,
      photoId: failedPhoto.id,
      config: {
        api_format: "openai",
        base_url: "https://api.cunzaijiang.cn/v1",
        api_key: "sk-bad-key",
        model: "nai-diffusion-4-5-full",
      },
      character: mano,
      tag: "shot: selfie",
      statusTracker: tracker,
      fetchImpl: (async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch,
    });
    expect(outcome).toEqual({
      id: failedPhoto.id,
      status: "failed",
      reason: "own_key_failed",
    });
    expect(getPhotoImage(store, failedPhoto.id)).toBeNull();
    expect(tracker.snapshot(["image"]).services).toEqual([{ service: "image", status: "down" }]);

    // Create one pending photo and one legacy 'generating' row, plus one ready row
    const stalePending = await createPendingPhoto(store, {
      conversationId: conv.id,
      characterId: "mano",
      tag: "shot: selfie",
    });
    const db = store.getDatabase();
    db.run(
      `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, status, reason, image_blob, created_at, updated_at)
       VALUES ('legacy00000000000000000000000001', ?, NULL, 'mano', 'shot: other', 'generating', NULL, NULL, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')`,
      [conv.id],
    );
    db.run(
      `INSERT INTO photos (id, conversation_id, message_id, character_id, tag, status, reason, image_blob, created_at, updated_at)
       VALUES ('ready000000000000000000000000002', ?, NULL, 'mano', 'shot: other', 'ready', NULL, ?, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')`,
      [conv.id, await makeWebpBytes()],
    );

    const recovered = await failStaleGeneratingPhotos(store);
    expect(recovered).toBe(2);
    expect(getPhotoStatus(store, stalePending.id)).toEqual({
      id: stalePending.id,
      status: "failed",
      reason: "timeout",
    });
    expect(getPhotoStatus(store, "legacy00000000000000000000000001")).toEqual({
      id: "legacy00000000000000000000000001",
      status: "failed",
      reason: "timeout",
    });
    // Existing ready & already-failed photos stay intact
    expect(getPhotoStatus(store, "ready000000000000000000000000002")).toEqual({
      id: "ready000000000000000000000000002",
      status: "ready",
      reason: null,
    });
    expect(getPhotoStatus(store, failedPhoto.id)?.reason).toBe("own_key_failed");

    expect(await dropPhoto(store, stalePending.id)).toBe(true);
    expect(getPhotoStatus(store, stalePending.id)).toBeNull();
  });

  it("routes unpeopled moment images to GPT Image natural-language prompts while keeping NovelAI relay tag prompts intact", () => {
    expect(isGptImageModel("gpt-image-2")).toBe(true);
    expect(isGptImageModel("gpt-image-1")).toBe(true);
    expect(isGptImageModel("openai/gpt-image-1")).toBe(true);
    expect(isGptImageModel("dall-e-3")).toBe(true);
    expect(isGptImageModel("nai-diffusion-4-5-full")).toBe(false);
    expect(isGptImageModel("nai-diffusion-5-curated")).toBe(false);

    const mano = getBundledCharacter("mano")!;
    const sceneryTag = parsePictureTagFromText(
      "composition: scenery\nplace: park, cherry blossoms\naction: petals falling\nnote: 公园里的樱花",
    );
    expect(sceneryTag?.composition).toBe("scenery");

    const gptRes = buildMomentImagePrompt({
      apiFormat: "openai",
      model: "gpt-image-2",
      character: mano,
      caption: "composition: scenery",
      pictureTag: sceneryTag,
      note: "公园里的樱花",
      place: { name: "代々木公園", area: "渋谷区", note: "很大的公园" },
      at: new Date("2026-04-05T03:00:00Z"), // 12:00 Tokyo -> midday
      weather: { kind: "clear" },
    });
    expect(gptRes.size).toEqual(LANDSCAPE);
    expect(gptRes.negative).toBe("");
    expect(gptRes.positive).toContain("Flat cel-shaded anime background art");
    expect(gptRes.positive).toContain("Subject: scenery");
    expect(gptRes.positive).toContain("代々木公園, 渋谷区, Tokyo");
    expect(gptRes.positive).toContain("What the picture shows (follow this): 公园里的樱花");
    expect(gptRes.positive).toContain("When: April, midday, clear.");

    // Same OpenAI format but NovelAI diffusion relay model stays on Danbooru tags
    const naiRelayRes = buildMomentImagePrompt({
      apiFormat: "openai",
      model: "nai-diffusion-4-5-full",
      character: mano,
      caption: "shot: selfie\nplace: park",
      pictureTag: sceneryTag,
      note: "公园里的樱花",
    });
    expect(naiRelayRes.positive).toContain(WORK_TAG);
    expect(naiRelayRes.negative).toBeTruthy();
  });
});
