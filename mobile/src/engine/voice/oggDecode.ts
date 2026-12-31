// Native Ogg Vorbis -> PCM WAV transcoding helper for iOS WKWebView compatibility.
//
// iOS Safari / WKWebView does not natively decode Ogg Vorbis (used by VA-283 bar music & SFX).
// On React Native, `react-native-audio-api` decodes Ogg Vorbis natively (FFmpeg/miniaudio), so
// this module decodes an Ogg audio file into standard 16-bit PCM WAV bytes that WKWebView's
// `<audio>` and `AudioContext.decodeAudioData` play natively on iOS with zero upstream UI edits.

const MAX_CACHE_ENTRIES = 24;
const MAX_OGG_BYTES = 25 * 1024 * 1024; // 25 MB safety cap per track

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;

    out += BASE64_CHARS[b0 >> 2];
    out += BASE64_CHARS[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += has1 ? BASE64_CHARS[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += has2 ? BASE64_CHARS[b2 & 0x3f] : "=";
  }
  return out;
}

export interface DecodedPcmAudio {
  sampleRate: number;
  channels: Float32Array[];
}

export type OggDecoderFn = (oggBytes: Uint8Array) => Promise<DecodedPcmAudio>;

/** Encodes multi-channel float32 PCM (`[-1, 1]`) into a standard RIFF 16-bit PCM WAV buffer. */
export function encodeAudioBufferToWav(
  channels: readonly Float32Array[],
  sampleRate: number,
): Uint8Array {
  const numChannels = Math.max(1, channels.length);
  const frameCount = channels[0]?.length ?? 0;
  const safeRate =
    Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 44100;
  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = safeRate * blockAlign;
  const dataBytes = frameCount * blockAlign;

  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      out[offset + i] = text.charCodeAt(i);
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let writeOffset = 44;
  for (let i = 0; i < frameCount; i += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const sample = channels[ch]?.[i] ?? 0;
      const clamped = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
      const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      view.setInt16(writeOffset, Math.max(-32768, Math.min(32767, int16)), true);
      writeOffset += 2;
    }
  }

  return out;
}

async function defaultDecodeOggWithNativeAudioApi(oggBytes: Uint8Array): Promise<DecodedPcmAudio> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("react-native-audio-api") as typeof import("react-native-audio-api");
  const ctx = new mod.AudioContext({ sampleRate: 44100 });
  try {
    const copy = new ArrayBuffer(oggBytes.byteLength);
    new Uint8Array(copy).set(oggBytes);
    const decoded = await ctx.decodeAudioData(copy);
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
      channels.push(new Float32Array(decoded.getChannelData(ch)));
    }
    return {
      sampleRate: decoded.sampleRate,
      channels,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** Decodes Ogg bytes into a standard PCM WAV byte array. */
export async function transcodeOggBytesToWav(
  oggBytes: Uint8Array,
  decoder: OggDecoderFn = defaultDecodeOggWithNativeAudioApi,
): Promise<Uint8Array> {
  const decoded = await decoder(oggBytes);
  return encodeAudioBufferToWav(decoded.channels, decoded.sampleRate);
}

/** Validates that a requested Ogg transcode URL uses http(s):// or file:// (for local packs). */
export function isAllowedOggSourceUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

const wavDataUriCache = new Map<string, string>();

function touchCache(url: string, dataUri: string): void {
  wavDataUriCache.delete(url);
  wavDataUriCache.set(url, dataUri);
  while (wavDataUriCache.size > MAX_CACHE_ENTRIES) {
    const oldest = wavDataUriCache.keys().next().value;
    if (oldest === undefined) break;
    wavDataUriCache.delete(oldest);
  }
}

export function clearOggTranscodeCacheForTest(): void {
  wavDataUriCache.clear();
}

/**
 * Fetches an external Ogg audio URL, decodes it natively into 16-bit PCM WAV, and returns a
 * `data:audio/wav;base64,...` URI (with an in-memory LRU cache). Returns `null` on failure.
 */
export async function fetchAndTranscodeOggUrlToDataUri(
  url: string,
  opts?: {
    fetchImpl?: typeof fetch;
    decoder?: OggDecoderFn;
    signal?: AbortSignal;
  },
): Promise<string | null> {
  const trimmed = url.trim();
  if (!isAllowedOggSourceUrl(trimmed)) return null;

  const cached = wavDataUriCache.get(trimmed);
  if (cached) {
    touchCache(trimmed, cached);
    return cached;
  }

  let fetchFn: typeof fetch = opts?.fetchImpl ?? globalThis.fetch;
  if (!opts?.fetchImpl) {
    try {
      const mod = await import("expo/fetch");
      if (typeof mod.fetch === "function") {
        fetchFn = mod.fetch as unknown as typeof fetch;
      }
    } catch {
      // Fall back to global fetch in Node / Vitest.
    }
  }

  try {
    const res = await fetchFn(trimmed, {
      method: "GET",
      credentials: "omit",
      signal: opts?.signal,
    });
    if (!res.ok) return null;
    const rawBuf = await res.arrayBuffer();
    if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_OGG_BYTES) return null;
    const wavBytes = await transcodeOggBytesToWav(new Uint8Array(rawBuf), opts?.decoder);
    const dataUri = `data:audio/wav;base64,${bytesToBase64(wavBytes)}`;
    touchCache(trimmed, dataUri);
    return dataUri;
  } catch {
    return null;
  }
}
