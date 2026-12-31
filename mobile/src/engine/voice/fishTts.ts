// Direct HTTP Fish Audio TTS client and API key validator for local voice calls and read-aloud.
//
// Ports `delivery_cues.spoken_by`, `readings.pronunciation_dictionary`, `read_aloud.py`,
// and `call.SpeechServices.check_tts` from the backend so standalone local mode synthesizes
// speech directly against Fish Audio with zero self-hosted server dependency.

import type { Quality } from "@/lib/callPreferences";
import {
  DEFAULT_FISH_AUDIO_MODEL,
  type FishAudioModel,
} from "@/lib/localOwnKeys";
import type { ReadingEntry } from "@mobile/engine/catalogTypes";
import { PAIRED_TAGS } from "@mobile/engine/conversation/deliveryCues";
import { LlmClientError } from "@mobile/engine/llm/types";

export type CallQuality = Quality;

export const FISH_TTS_HTTP_URL = "https://api.fish.audio/v1/tts";
export const FISH_CREDIT_URL = "https://api.fish.audio/wallet/self/api-credit";

const FREE_FISH_AUDIO_MODELS: ReadonlySet<FishAudioModel> = new Set([
  "s3-pro-free",
  "s2.1-pro-free",
]);
const TAG_READER_MODELS: ReadonlySet<FishAudioModel> = new Set([
  "s3-pro-free",
  "s3-pro",
  "drama-3",
]);
const PAIRED_TAG_GLOBAL_RE = new RegExp(`</?(?:${PAIRED_TAGS.join("|")})>`, "g");

const CHECK_TIMEOUT_MS = 15_000;
const MP3_BITRATE = 128;

export interface PronunciationDictionaryItem {
  key: string;
  value: string;
  case_sensitive: boolean;
}

export interface PronunciationDictionaryGroup {
  items: PronunciationDictionaryItem[];
}

export interface SynthesizeFishTtsOptions {
  apiKey: string;
  model?: FishAudioModel;
  voiceId: string;
  text: string;
  sampleRate?: number;
  latency?: "normal" | "balanced";
  readings?: readonly ReadingEntry[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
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

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && "name" in err) {
    return (err as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function maskKey(text: string, apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return text.slice(0, 300);
  return text.split(trimmed).join("***").slice(0, 300);
}

function extractFishErrorDetail(rawBody: string, apiKey: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      message?: unknown;
      detail?: unknown;
      error?: { message?: unknown } | string;
    };
    const candidate =
      (typeof parsed.error === "object" && parsed.error !== null
        ? parsed.error.message
        : parsed.error) ??
      parsed.detail ??
      parsed.message;
    if (typeof candidate === "string" && candidate.trim()) {
      return maskKey(candidate.trim(), apiKey);
    }
  } catch {
    // Non-JSON error body; fall through to raw text.
  }
  return maskKey(trimmed, apiKey);
}

function mapFishStatusError(status: number, rawBody: string, apiKey: string): LlmClientError {
  if (status === 401 || status === 403) {
    return new LlmClientError("Fish Audio 密钥无效或权限不足，请检查设置", 422, "own_key");
  }
  if (status === 402) {
    return new LlmClientError(
      `Fish Audio 余额不足，请先充值或改用免费的 ${DEFAULT_FISH_AUDIO_MODEL} 模型`,
      422,
      "own_key",
    );
  }
  if (status === 429) {
    return new LlmClientError("Fish Audio 触发限流，请稍后再试", 429, "rate_limit");
  }
  const detail = extractFishErrorDetail(rawBody, apiKey);
  if (status >= 400 && status < 500) {
    return new LlmClientError(
      detail ? `Fish Audio 拒绝了请求（${status}）：${detail}` : `Fish Audio 拒绝了请求（${status}）`,
      422,
      "own_key",
    );
  }
  return new LlmClientError(
    detail ? `Fish Audio 服务暂时不可用（${status}）：${detail}` : `Fish Audio 服务暂时不可用（${status}）`,
    502,
    "upstream",
  );
}

/**
 * Formats voiced text for a specific Fish Audio model: only `s3-pro-free`, `s3-pro`, and
 * `drama-3` keep paired tags (`<whisper>`, `<emphasis>`, `<soft>`, `<fast>`, `<slow>`,
 * `<stress>`, `<forceful>`); all other models strip paired tags while preserving square-bracket
 * cues such as `[shyly]`.
 */
export function spokenByModel(
  text: string,
  model: FishAudioModel = DEFAULT_FISH_AUDIO_MODEL,
): string {
  if (TAG_READER_MODELS.has(model)) {
    return text;
  }
  return text.replace(PAIRED_TAG_GLOBAL_RE, "");
}

/**
 * Converts bundled character/world `readings` into Fish Audio's `pronunciation_dictionary`
 * payload format, keeping only entries that define phonemes.
 */
export function buildPronunciationDictionary(
  readings: readonly ReadingEntry[],
): PronunciationDictionaryGroup[] {
  const items: PronunciationDictionaryItem[] = [];
  for (const entry of readings) {
    const written = entry.written?.trim();
    const phonemes = entry.phonemes?.trim();
    if (!written || !phonemes) continue;
    items.push({
      key: written,
      value: phonemes,
      case_sensitive: true,
    });
  }
  return items.length > 0 ? [{ items }] : [];
}

/** Maps call audio quality presets to Fish Audio MP3-supported sample rates (32000 or 44100 Hz). */
export function sampleRateForQuality(quality: CallQuality): number {
  switch (quality) {
    case "high":
      return 44100;
    case "low":
    case "standard":
    default:
      return 32000;
  }
}

/** Clamps any requested sample rate to Fish Audio's supported `audio/mpeg` rates (32000 / 44100). */
export function normalizeFishMp3SampleRate(sampleRate?: number | null): 32000 | 44100 {
  if (typeof sampleRate === "number" && Number.isFinite(sampleRate) && sampleRate >= 44100) {
    return 44100;
  }
  return 32000;
}

/**
 * Synthesizes Japanese speech directly via Fish Audio's HTTP TTS endpoint and returns raw MP3 bytes.
 */
export async function synthesizeFishTts(opts: SynthesizeFishTtsOptions): Promise<ArrayBuffer> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new LlmClientError("请先在「设置 → 自带密钥」填写 Fish Audio 密钥", 422, "own_key");
  }
  const voiceId = opts.voiceId.trim();
  if (!voiceId) {
    throw new LlmClientError("她还没有配置音色，暂时无法合成语音", 422, "own_key");
  }

  const model = opts.model ?? DEFAULT_FISH_AUDIO_MODEL;
  const preparedText = spokenByModel(opts.text, model).trim();
  if (!preparedText) {
    throw new LlmClientError("没有可合成的语音内容", 422, "upstream");
  }

  const body: Record<string, unknown> = {
    text: preparedText,
    reference_id: voiceId,
    format: "mp3",
    sample_rate: normalizeFishMp3SampleRate(opts.sampleRate),
    mp3_bitrate: MP3_BITRATE,
    latency: opts.latency ?? "balanced",
  };

  if (opts.readings && opts.readings.length > 0) {
    const dictionary = buildPronunciationDictionary(opts.readings);
    if (dictionary.length > 0) {
      body.pronunciation_dictionary = dictionary;
    }
  }

  const fetchFn = await resolveFetch(opts.fetchImpl);

  let res: Response;
  try {
    res = await fetchFn(FISH_TTS_HTTP_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        model,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      signal: opts.signal,
    });
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    throw new LlmClientError("无法连接到 Fish Audio，请检查网络连接", 502, "network");
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw mapFishStatusError(res.status, errText, apiKey);
  }

  const audio = await res.arrayBuffer();
  if (!audio || audio.byteLength === 0) {
    throw new LlmClientError("Fish Audio 没有返回音频", 502, "upstream");
  }
  return audio;
}

/**
 * Validates a Fish Audio API key without spending credit by querying `/wallet/self/api-credit`.
 * For paid models (anything outside `FREE_FISH_AUDIO_MODELS`), also ensures remaining credit > 0.
 */
export async function checkFishAudioKey(
  apiKey: string,
  model?: FishAudioModel,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<{ ok: true }> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new LlmClientError("请先填写 Fish Audio 密钥", 422, "own_key");
  }
  const effectiveModel = model ?? DEFAULT_FISH_AUDIO_MODEL;
  const fetchFn = await resolveFetch(fetchImpl);

  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CHECK_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetchFn(FISH_CREDIT_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${trimmedKey}`,
      },
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new LlmClientError("校验 Fish Audio 密钥超时，请检查网络", 504, "network");
    }
    if (isAbortError(err, signal)) throw err;
    throw new LlmClientError("无法连接到 Fish Audio，请检查网络", 502, "network");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw mapFishStatusError(res.status, errText, trimmedKey);
  }

  if (!FREE_FISH_AUDIO_MODELS.has(effectiveModel)) {
    try {
      const payload = (await res.json()) as { credit?: unknown } | null;
      if (payload && typeof payload === "object" && "credit" in payload && payload.credit !== undefined) {
        const credit = Number(payload.credit);
        if (Number.isFinite(credit) && credit <= 0) {
          throw new LlmClientError(
            `这个 key 的 API 余额是 0，用不了付费的 ${effectiveModel}：先去 Fish Audio 充值，或改用 ${DEFAULT_FISH_AUDIO_MODEL}`,
            422,
            "own_key",
          );
        }
      }
    } catch (err) {
      if (err instanceof LlmClientError) throw err;
      // Ignore unexpected credit JSON shape (matches backend `call.py`).
    }
  }

  return { ok: true };
}
