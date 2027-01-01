// Direct local image generation client supporting NovelAI ZIP and OpenAI image formats,
// ported from `backend/src/eidolon/image_generation.py` and `backend/src/eidolon/own_keys.py`.
// Zero new dependencies: reuses bundled `fflate.unzipSync` and pure-JS strict base64 decoding.

import { unzipSync } from "fflate";

import {
  DEFAULT_IMAGE_BASE_URL,
  IMAGE_FORMATS,
  type ImageFormat,
  type LocalImage,
} from "@/lib/localOwnKeys";
import { normalizeLlmBaseUrl } from "@mobile/engine/llm/presets";
import type { ServiceStatusTracker, StatusService } from "@mobile/engine/serviceStatus";
import { buildCheckPrompt, type ImagePrompt } from "./photoPrompt";
import { ensureWebpBytes } from "./webpCodec";

export type { ImageFormat, LocalImage };

export const DEFAULT_IMAGE_STEPS = 23;
export const DEFAULT_IMAGE_SCALE = 7;
export const DEFAULT_IMAGE_SAMPLER = "k_euler_ancestral";
export const MAX_NOVELAI_SEED = 4_294_967_295 - 7;
export const DEFAULT_IMAGE_TIMEOUT_MS = 90_000;
const MAX_CAUSE_LENGTH = 300;

export type DetectedImageMime = "image/webp" | "image/png" | "image/jpeg";

/** Matches upstream `backend/src/eidolon/store.py:PhotoFailure` and `frontend/src/lib/photoFailure.ts`. */
export type PhotoFailure =
  | "timeout"
  | "service_error"
  | "bad_image"
  | "own_key_failed"
  | "used_up";

/** Failures produced directly by image generation attempts. */
export type ImageGenerationFailure = Exclude<PhotoFailure, "used_up">;

export class ImageGenerationError extends Error {
  readonly reason: ImageGenerationFailure;
  readonly detail: string;

  constructor(reason: ImageGenerationFailure, detail: string) {
    super(detail);
    this.name = "ImageGenerationError";
    this.reason = reason;
    this.detail = detail;
  }
}

export interface GeneratedImageBytes {
  bytes: Uint8Array;
  contentType: DetectedImageMime;
}

export interface GenerateImageOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Seed override for deterministic tests (NovelAI format only). */
  seed?: number;
  /**
   * When true (user's own image key), any failure other than `"timeout"` is mapped to
   * `"own_key_failed"` with the API key masked (`backend/src/eidolon/photos.py:_generated`).
   */
  ownKey?: boolean;
  /** Whether to record outcome in `statusTracker` / `recordServiceStatus` (defaults to true). */
  recordStatus?: boolean;
  statusTracker?: Pick<ServiceStatusTracker, "record">;
  recordServiceStatus?: (service: StatusService, ok: boolean) => void;
}

export interface CheckOwnImageKeyOptions {
  style?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Masks the user's API key from any service error text and caps its length (`own_keys.py:masked_cause`). */
export function maskApiKey(message: string, apiKey: string): string {
  const key = apiKey.trim();
  const masked = key ? message.split(key).join("***") : message;
  return masked.slice(0, MAX_CAUSE_LENGTH);
}

/** Detects WebP, PNG, or JPEG from magic bytes; returns `null` for non-image payloads. */
export function detectImageMime(bytes: Uint8Array): DetectedImageMime | null {
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return "image/webp";
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 && // P
    bytes[2] === 0x4e && // N
    bytes[3] === 0x47 && // G
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  return null;
}

function badImageError(why: string): ImageGenerationError {
  return new ImageGenerationError("bad_image", `生图服务的返回无法解析（${why}）`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function randomNovelAiSeed(): number {
  const g = globalThis as { crypto?: { getRandomValues?: (arr: Uint32Array) => Uint32Array } };
  if (g.crypto?.getRandomValues) {
    const buf = new Uint32Array(1);
    g.crypto.getRandomValues(buf);
    return buf[0] % (MAX_NOVELAI_SEED + 1);
  }
  return Math.floor(Math.random() * (MAX_NOVELAI_SEED + 1));
}

/** Builds the NovelAI V4/V4.5/V5 `/ai/generate-image` JSON request body (`image_generation.py:generation_request`). */
export function buildNovelAiRequestBody(
  model: string,
  prompt: ImagePrompt,
  seed: number = randomNovelAiSeed(),
): Record<string, unknown> {
  const unplaced = [{ x: 0, y: 0 }];
  const positives = prompt.characters.map((c) => ({ char_caption: c, centers: unplaced }));
  const negatives = prompt.characters.map(() => ({ char_caption: "", centers: unplaced }));
  return {
    input: prompt.positive,
    model,
    action: "generate",
    parameters: {
      params_version: 3,
      width: prompt.size[0],
      height: prompt.size[1],
      scale: DEFAULT_IMAGE_SCALE,
      sampler: DEFAULT_IMAGE_SAMPLER,
      steps: DEFAULT_IMAGE_STEPS,
      n_samples: 1,
      ucPreset: 3,
      qualityToggle: false,
      seed,
      noise_schedule: "karras",
      cfg_rescale: 0,
      negative_prompt: prompt.negative,
      v4_prompt: {
        caption: { base_caption: prompt.positive, char_captions: positives },
        use_coords: false,
        use_order: true,
      },
      v4_negative_prompt: {
        caption: { base_caption: prompt.negative, char_captions: negatives },
        legacy_uc: false,
      },
    },
  };
}

/**
 * Builds the OpenAI `/images/generations` JSON request body (`image_generation.py:openai_request`).
 * Omits `negative_prompt` and `response_format` for native `gpt-image-*` models whose OpenAI
 * endpoint rejects those parameters while always returning base64.
 */
export function buildOpenAiImageRequestBody(
  model: string,
  prompt: ImagePrompt,
): Record<string, unknown> {
  const size = `${prompt.size[0]}x${prompt.size[1]}`;
  if (/^gpt-image-/i.test(model.trim())) {
    return {
      model,
      prompt: prompt.positive,
      size,
      n: 1,
      output_format: "webp",
    };
  }
  return {
    model,
    prompt: prompt.positive,
    negative_prompt: prompt.negative,
    size,
    n: 1,
    response_format: "b64_json",
  };
}

const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i += 1) {
    table[alphabet.charCodeAt(i)] = i;
  }
  return table;
})();

/** Pure-JS strict base64 decoder compatible with both Hermes and Node (handles optional `data:` URI prefix). */
export function decodeBase64Strict(encoded: string): Uint8Array {
  let raw = encoded;
  if (raw.startsWith("data:")) {
    const commaIdx = raw.indexOf(",");
    if (commaIdx < 0) throw badImageError("b64_json 不是 base64");
    raw = raw.slice(commaIdx + 1);
  }
  const clean = raw.replace(/\s+/g, "");
  if (clean.length === 0 || clean.length % 4 !== 0) {
    throw badImageError("b64_json 不是 base64");
  }

  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;

  const outLen = (clean.length / 4) * 3 - padding;
  const out = new Uint8Array(outLen);
  let outOffset = 0;

  for (let i = 0; i < clean.length; i += 4) {
    const isLast = i + 4 === clean.length;
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);

    const v0 = c0 < 128 ? B64_LOOKUP[c0] : -1;
    const v1 = c1 < 128 ? B64_LOOKUP[c1] : -1;
    if (v0 < 0 || v1 < 0) throw badImageError("b64_json 不是 base64");

    const p2 = isLast && padding === 2 && c2 === 61;
    const p3 = isLast && padding >= 1 && c3 === 61;
    const v2 = p2 ? 0 : c2 < 128 ? B64_LOOKUP[c2] : -1;
    const v3 = p3 ? 0 : c3 < 128 ? B64_LOOKUP[c3] : -1;
    if (v2 < 0 || v3 < 0) throw badImageError("b64_json 不是 base64");

    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outOffset++] = (triple >>> 16) & 0xff;
    if (!p2 && outOffset < outLen) {
      out[outOffset++] = (triple >>> 8) & 0xff;
    }
    if (!p3 && outOffset < outLen) {
      out[outOffset++] = triple & 0xff;
    }
  }

  return out;
}

async function resolveFetch(fetchImpl?: typeof fetch): Promise<typeof fetch> {
  if (fetchImpl) return fetchImpl;
  try {
    const mod = await import("expo/fetch");
    if (typeof mod.fetch === "function") {
      return mod.fetch as unknown as typeof fetch;
    }
  } catch {
    // Fallback to global fetch in Node / Vitest when Expo native modules are unavailable.
  }
  return globalThis.fetch;
}

function createTimeoutController(
  parentSignal?: AbortSignal,
  timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS,
): {
  controller: AbortController;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    controller,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function recordImageStatus(opts: GenerateImageOptions | undefined, ok: boolean): void {
  if (opts?.recordStatus === false) return;
  opts?.recordServiceStatus?.("image", ok);
  opts?.statusTracker?.record("image", ok);
}

function validateNormalizedConfig(config: LocalImage): {
  apiFormat: ImageFormat;
  baseUrl: string;
  apiKey: string;
  model: string;
} {
  if (!(IMAGE_FORMATS as readonly string[]).includes(config.api_format)) {
    throw new ImageGenerationError("service_error", `不支持的生图接口格式：${String(config.api_format)}`);
  }
  const apiKey = config.api_key.trim();
  if (!apiKey) {
    throw new ImageGenerationError("service_error", "请填写生图 API Key");
  }
  const model = config.model.trim();
  if (!model) {
    throw new ImageGenerationError("service_error", "请填写生图模型名称");
  }
  const rawBaseUrl =
    config.base_url.trim() ||
    (config.api_format === "novelai" ? DEFAULT_IMAGE_BASE_URL : "");
  const checked = normalizeLlmBaseUrl(rawBaseUrl);
  if (!checked.ok) {
    throw new ImageGenerationError("service_error", `生图接口地址无效：${checked.reason}`);
  }
  return {
    apiFormat: config.api_format,
    baseUrl: checked.url,
    apiKey,
    model,
  };
}

async function checkHttpStatus(res: Response): Promise<void> {
  if (res.status >= 400) {
    const bodyText = await res.text().catch(() => "");
    throw new ImageGenerationError(
      "service_error",
      `生图服务返回 ${res.status}: ${bodyText.slice(0, MAX_CAUSE_LENGTH)}`,
    );
  }
}

function extractPictureFromNovelAiZip(archive: Uint8Array): Uint8Array {
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(archive);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw badImageError(`不是 ZIP：${msg}`);
  }
  const files = Object.entries(unzipped)
    .filter(([name]) => !name.endsWith("/"))
    .map(([, content]) => content);
  if (files.length !== 1) {
    throw badImageError(`ZIP 里有 ${files.length} 个文件`);
  }
  return files[0];
}

async function generateNovelAi(
  fetchFn: typeof fetch,
  baseUrl: string,
  apiKey: string,
  model: string,
  prompt: ImagePrompt,
  signal: AbortSignal,
  seed?: number,
): Promise<Uint8Array> {
  const url = baseUrl.endsWith("/ai/generate-image")
    ? baseUrl
    : `${baseUrl}/ai/generate-image`;
  const res = await fetchFn(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(buildNovelAiRequestBody(model, prompt, seed)),
    credentials: "omit",
    cache: "no-store",
    signal,
  });
  await checkHttpStatus(res);
  const archive = new Uint8Array(await res.arrayBuffer());
  return extractPictureFromNovelAiZip(archive);
}

async function generateOpenAi(
  fetchFn: typeof fetch,
  baseUrl: string,
  apiKey: string,
  model: string,
  prompt: ImagePrompt,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const url = baseUrl.endsWith("/images/generations")
    ? baseUrl
    : `${baseUrl}/images/generations`;
  const res = await fetchFn(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(buildOpenAiImageRequestBody(model, prompt)),
    credentials: "omit",
    cache: "no-store",
    signal,
  });
  await checkHttpStatus(res);

  let answer: unknown;
  try {
    const text = await res.text();
    answer = JSON.parse(text);
  } catch {
    throw badImageError("不是 JSON");
  }

  const data = isPlainObject(answer) ? answer.data : null;
  if (!Array.isArray(data) || !data.every((item) => isPlainObject(item))) {
    throw badImageError("不是 OpenAI 图像格式的返回");
  }
  if (data.length === 0) {
    throw badImageError("返回了 0 张图");
  }
  if (data.length !== 1) {
    throw badImageError(`返回了 ${data.length} 张图`);
  }

  const first = data[0];
  if (typeof first.b64_json === "string") {
    return decodeBase64Strict(first.b64_json);
  }
  if (typeof first.url === "string") {
    const checkedDownloadUrl = normalizeLlmBaseUrl(first.url);
    if (!checkedDownloadUrl.ok) {
      throw badImageError(`图片下载地址无效：${checkedDownloadUrl.reason}`);
    }
    const downloaded = await fetchFn(first.url.trim(), {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      signal,
    });
    await checkHttpStatus(downloaded);
    return new Uint8Array(await downloaded.arrayBuffer());
  }
  throw badImageError("返回里没有 b64_json，也没有 url");
}

function finalizeError(
  err: unknown,
  config: LocalImage,
  didTimeout: boolean,
  ownKey: boolean,
): ImageGenerationError {
  if (didTimeout) {
    return new ImageGenerationError(
      "timeout",
      maskApiKey("生图服务没有及时回应", config.api_key),
    );
  }
  if (err instanceof ImageGenerationError) {
    const masked = maskApiKey(err.detail, config.api_key);
    if (ownKey && err.reason !== "timeout") {
      return new ImageGenerationError("own_key_failed", masked);
    }
    return new ImageGenerationError(err.reason, masked);
  }
  const rawMessage = err instanceof Error ? err.message : String(err);
  const detail = maskApiKey(`无法连接生图服务：${rawMessage}`, config.api_key);
  return new ImageGenerationError(ownKey ? "own_key_failed" : "service_error", detail);
}

/**
 * Generates one image directly against the user's configured NovelAI or OpenAI-compatible
 * image endpoint, validating magic bytes (PNG / JPEG / WebP) and recording health status.
 */
export async function generateImageBytes(
  config: LocalImage,
  prompt: ImagePrompt,
  opts?: GenerateImageOptions,
): Promise<GeneratedImageBytes> {
  const ownKey = opts?.ownKey ?? false;
  let validated: ReturnType<typeof validateNormalizedConfig>;
  try {
    validated = validateNormalizedConfig(config);
  } catch (err) {
    recordImageStatus(opts, false);
    throw finalizeError(err, config, false, ownKey);
  }

  const fetchFn = await resolveFetch(opts?.fetchImpl);
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const { controller, didTimeout, cleanup } = createTimeoutController(opts?.signal, timeoutMs);

  try {
    const bytes =
      validated.apiFormat === "openai"
        ? await generateOpenAi(
            fetchFn,
            validated.baseUrl,
            validated.apiKey,
            validated.model,
            prompt,
            controller.signal,
          )
        : await generateNovelAi(
            fetchFn,
            validated.baseUrl,
            validated.apiKey,
            validated.model,
            prompt,
            controller.signal,
            opts?.seed,
          );

    const contentType = detectImageMime(bytes);
    if (!contentType) {
      throw badImageError("不是有效的 PNG / JPEG / WebP 图片");
    }

    if (contentType !== "image/webp") {
      const webpBytes = ensureWebpBytes(bytes);
      if (webpBytes) {
        recordImageStatus(opts, true);
        return { bytes: webpBytes, contentType: "image/webp" };
      }
    }

    recordImageStatus(opts, true);
    return { bytes, contentType };
  } catch (err) {
    if (!didTimeout() && opts?.signal?.aborted) {
      throw err;
    }
    recordImageStatus(opts, false);
    throw finalizeError(err, config, didTimeout(), ownKey);
  } finally {
    cleanup();
  }
}

/**
 * Verifies a user's own image key before storing it, matching upstream
 * `backend/src/eidolon/account_api.py:check_own_image` + `image_generation.py:try_image_service`:
 * validates the URL via `normalizeLlmBaseUrl` and runs one probe generation with `buildCheckPrompt`
 * (keeping and recording nothing) so both NovelAI official/relay endpoints and OpenAI-compatible
 * image relays (such as `https://api.cunzaijiang.cn/v1` with `nai-diffusion-4-5-full`) work
 * reliably without false rejections on missing `/models` or `/user/subscription` endpoints.
 */
export async function checkOwnImageKey(
  config: LocalImage,
  opts?: CheckOwnImageKeyOptions,
): Promise<Pick<LocalImage, "base_url" | "model">> {
  let validated: ReturnType<typeof validateNormalizedConfig>;
  try {
    validated = validateNormalizedConfig(config);
  } catch (err) {
    throw finalizeError(err, config, false, true);
  }

  const normalized: LocalImage = {
    api_format: validated.apiFormat,
    base_url: validated.baseUrl,
    api_key: validated.apiKey,
    model: validated.model,
  };

  await generateImageBytes(normalized, buildCheckPrompt(opts?.style), {
    fetchImpl: opts?.fetchImpl,
    signal: opts?.signal,
    timeoutMs: opts?.timeoutMs,
    ownKey: true,
    recordStatus: false,
  });

  return {
    base_url: validated.baseUrl,
    model: validated.model,
  };
}
