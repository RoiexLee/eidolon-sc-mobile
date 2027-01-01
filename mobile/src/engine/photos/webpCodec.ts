// Only import codec entry points. The full package also exposes Node-only APIs.
import { webpCodec } from "purejsimage/codecs/webp";
import { jpegCodec } from "purejsimage/codecs/jpeg";
import { Unzlib } from "fflate";

export const MAX_IMAGE_DIMENSION = 16_384; // VP8L 14-bit width/height ceiling
export const MAX_IMAGE_PIXELS = 64_000_000; // Decompression-bomb guard

export interface DecodedRgbaImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

// ---------------------------------------------------------------------------
// Shared binary helpers & WebP container validation
// ---------------------------------------------------------------------------

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function isValidDimensions(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= 1 &&
    height >= 1 &&
    width <= MAX_IMAGE_DIMENSION &&
    height <= MAX_IMAGE_DIMENSION &&
    width * height <= MAX_IMAGE_PIXELS
  );
}

function isPngMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function isJpegMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

// Pure TS PNG Decoder (Color types 0/2/3/4/6, bit depths 1/2/4/8/16,
//    all 5 scanline filters, non-interlaced & Adam7 interlaced, tRNS & PLTE)
// ---------------------------------------------------------------------------

const ADAM7_START_X = [0, 4, 0, 2, 0, 1, 0];
const ADAM7_STEP_X = [8, 8, 4, 4, 2, 2, 1];
const ADAM7_START_Y = [0, 0, 4, 0, 2, 0, 1];
const ADAM7_STEP_Y = [8, 8, 8, 4, 4, 2, 2];

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function pngSamplesPerPixel(colorType: number): number {
  switch (colorType) {
    case 0: // Grayscale
    case 3: // Indexed
      return 1;
    case 2: // RGB
      return 3;
    case 4: // Grayscale + Alpha
      return 2;
    case 6: // RGBA
      return 4;
    default:
      return 0;
  }
}

function isValidPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

function readSubByteSample(row: Uint8Array, pixelIndex: number, bitDepth: number): number {
  const bitPos = pixelIndex * bitDepth;
  const byteIndex = bitPos >>> 3;
  const shift = 8 - bitDepth - (bitPos & 7);
  return (row[byteIndex] >>> shift) & ((1 << bitDepth) - 1);
}

interface PngPassParams {
  raw: Uint8Array;
  rawOffset: number;
  passW: number;
  passH: number;
  startX: number;
  stepX: number;
  startY: number;
  stepY: number;
  fullWidth: number;
  colorType: number;
  bitDepth: number;
  channels: number;
  palette: Uint8Array | null;
  trns: Uint8Array | null;
  rgba: Uint8Array;
}

function decodePngPass(params: PngPassParams): number {
  const {
    raw,
    passW,
    passH,
    startX,
    stepX,
    startY,
    stepY,
    fullWidth,
    colorType,
    bitDepth,
    channels,
    palette,
    trns,
    rgba,
  } = params;

  const scanlineBytes = Math.ceil((passW * channels * bitDepth) / 8);
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  let prev = new Uint8Array(scanlineBytes);
  let cur = new Uint8Array(scanlineBytes);
  let offset = params.rawOffset;

  const trnsGray =
    colorType === 0 && trns && trns.byteLength >= 2 ? readUint16BE(trns, 0) : -1;
  const trnsRgb =
    colorType === 2 && trns && trns.byteLength >= 6
      ? [readUint16BE(trns, 0), readUint16BE(trns, 2), readUint16BE(trns, 4)]
      : null;
  const paletteCount = palette ? Math.floor(palette.byteLength / 3) : 0;
  const subByteMax = bitDepth < 8 ? (1 << bitDepth) - 1 : 255;

  for (let py = 0; py < passH; py += 1) {
    const filter = raw[offset++];
    for (let x = 0; x < scanlineBytes; x += 1) {
      const rawByte = raw[offset++];
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 0) {
        cur[x] = rawByte;
      } else if (filter === 1) {
        cur[x] = (rawByte + a) & 0xff;
      } else if (filter === 2) {
        cur[x] = (rawByte + b) & 0xff;
      } else if (filter === 3) {
        cur[x] = (rawByte + ((a + b) >>> 1)) & 0xff;
      } else if (filter === 4) {
        cur[x] = (rawByte + paethPredictor(a, b, c)) & 0xff;
      } else {
        return -1;
      }
    }

    const outY = startY + py * stepY;
    const rowBase = outY * fullWidth;

    if (colorType === 6 && bitDepth === 8) {
      for (let px = 0; px < passW; px += 1) {
        const s = px * 4;
        const d = (rowBase + startX + px * stepX) * 4;
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = cur[s + 3];
      }
    } else if (colorType === 6 && bitDepth === 16) {
      for (let px = 0; px < passW; px += 1) {
        const s = px * 8;
        const d = (rowBase + startX + px * stepX) * 4;
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 2];
        rgba[d + 2] = cur[s + 4];
        rgba[d + 3] = cur[s + 6];
      }
    } else if (colorType === 2 && bitDepth === 8) {
      for (let px = 0; px < passW; px += 1) {
        const s = px * 3;
        const r = cur[s];
        const g = cur[s + 1];
        const b = cur[s + 2];
        const d = (rowBase + startX + px * stepX) * 4;
        rgba[d] = r;
        rgba[d + 1] = g;
        rgba[d + 2] = b;
        rgba[d + 3] =
          trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2] ? 0 : 255;
      }
    } else if (colorType === 2 && bitDepth === 16) {
      for (let px = 0; px < passW; px += 1) {
        const s = px * 6;
        const r16 = readUint16BE(cur, s);
        const g16 = readUint16BE(cur, s + 2);
        const b16 = readUint16BE(cur, s + 4);
        const d = (rowBase + startX + px * stepX) * 4;
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 2];
        rgba[d + 2] = cur[s + 4];
        rgba[d + 3] =
          trnsRgb && r16 === trnsRgb[0] && g16 === trnsRgb[1] && b16 === trnsRgb[2] ? 0 : 255;
      }
    } else if (colorType === 3) {
      if (!palette) return -1;
      for (let px = 0; px < passW; px += 1) {
        const idx = bitDepth === 8 ? cur[px] : readSubByteSample(cur, px, bitDepth);
        if (idx >= paletteCount) return -1;
        const pOff = idx * 3;
        const d = (rowBase + startX + px * stepX) * 4;
        rgba[d] = palette[pOff];
        rgba[d + 1] = palette[pOff + 1];
        rgba[d + 2] = palette[pOff + 2];
        rgba[d + 3] = trns && idx < trns.byteLength ? trns[idx] : 255;
      }
    } else if (colorType === 4 && bitDepth === 8) {
      for (let px = 0; px < passW; px += 1) {
        const s = px * 2;
        const g = cur[s];
        const d = (rowBase + startX + px * stepX) * 4;
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = cur[s + 1];
      }
    } else if (colorType === 4 && bitDepth === 16) {
      for (let px = 0; px < passW; px += 1) {
        const s = px * 4;
        const g = cur[s];
        const d = (rowBase + startX + px * stepX) * 4;
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = cur[s + 2];
      }
    } else if (colorType === 0) {
      for (let px = 0; px < passW; px += 1) {
        let rawSample: number;
        let g8: number;
        if (bitDepth === 16) {
          rawSample = readUint16BE(cur, px * 2);
          g8 = cur[px * 2];
        } else if (bitDepth === 8) {
          rawSample = cur[px];
          g8 = rawSample;
        } else {
          rawSample = readSubByteSample(cur, px, bitDepth);
          g8 = Math.round((rawSample * 255) / subByteMax);
        }
        const d = (rowBase + startX + px * stepX) * 4;
        rgba[d] = g8;
        rgba[d + 1] = g8;
        rgba[d + 2] = g8;
        rgba[d + 3] = trnsGray >= 0 && rawSample === trnsGray ? 0 : 255;
      }
    } else {
      return -1;
    }

    const swap = prev;
    prev = cur;
    cur = swap;
  }

  return offset;
}

/**
 * Decodes a PNG image (color types 0/2/3/4/6, bit depths 1/2/4/8/16, standard or Adam7
 * interlaced) into packed RGBA8 pixels. Returns `null` on invalid, corrupt, or oversized data.
 */
export function decodePngToRgba(bytes: Uint8Array): DecodedRgbaImage | null {
  if (!isPngMagic(bytes)) return null;

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let hasIhdr = false;
  let hasIend = false;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  while (offset + 12 <= bytes.byteLength) {
    const length = readUint32BE(bytes, offset);
    const type0 = bytes[offset + 4];
    const type1 = bytes[offset + 5];
    const type2 = bytes[offset + 6];
    const type3 = bytes[offset + 7];
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) return null;

    // IHDR = 0x49 0x48 0x44 0x52
    if (type0 === 0x49 && type1 === 0x48 && type2 === 0x44 && type3 === 0x52) {
      if (hasIhdr || length !== 13) return null;
      width = readUint32BE(bytes, dataStart);
      height = readUint32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filterMethod = bytes[dataStart + 11];
      interlace = bytes[dataStart + 12];

      if (!isValidDimensions(width, height)) return null;
      if (!isValidPngBitDepth(colorType, bitDepth)) return null;
      if (compression !== 0 || filterMethod !== 0) return null;
      if (interlace !== 0 && interlace !== 1) return null;
      hasIhdr = true;
    } else if (!hasIhdr) {
      return null;
    } else if (type0 === 0x50 && type1 === 0x4c && type2 === 0x54 && type3 === 0x45) {
      // PLTE
      if (length === 0 || length % 3 !== 0 || length > 768) return null;
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type0 === 0x74 && type1 === 0x52 && type2 === 0x4e && type3 === 0x53) {
      // tRNS
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type0 === 0x49 && type1 === 0x44 && type2 === 0x41 && type3 === 0x54) {
      // IDAT
      if (length > 0) {
        idatChunks.push(bytes.subarray(dataStart, dataEnd));
      }
    } else if (type0 === 0x49 && type1 === 0x45 && type2 === 0x4e && type3 === 0x44) {
      // IEND
      hasIend = true;
      break;
    }

    offset = dataEnd + 4;
  }

  if (!hasIhdr || !hasIend || idatChunks.length === 0) return null;
  if (colorType === 3 && !palette) return null;

  const channels = pngSamplesPerPixel(colorType);
  if (channels === 0) return null;

  let expectedRawSize = 0;
  if (interlace === 0) {
    expectedRawSize = height * (1 + Math.ceil((width * channels * bitDepth) / 8));
  } else {
    for (let pass = 0; pass < 7; pass += 1) {
      const pw = Math.ceil((width - ADAM7_START_X[pass]) / ADAM7_STEP_X[pass]);
      const ph = Math.ceil((height - ADAM7_START_Y[pass]) / ADAM7_STEP_Y[pass]);
      if (pw > 0 && ph > 0) {
        expectedRawSize += ph * (1 + Math.ceil((pw * channels * bitDepth) / 8));
      }
    }
  }

  const raw = new Uint8Array(expectedRawSize);
  let written = 0;
  let overflow = false;
  try {
    const unzlib = new Unzlib((chunk) => {
      if (overflow) return;
      if (written + chunk.byteLength > expectedRawSize) {
        overflow = true;
        return;
      }
      raw.set(chunk, written);
      written += chunk.byteLength;
    });
    for (let i = 0; i < idatChunks.length; i += 1) {
      unzlib.push(idatChunks[i], i === idatChunks.length - 1);
      if (overflow) return null;
    }
  } catch {
    return null;
  }
  if (overflow || written !== expectedRawSize) return null;

  const rgba = new Uint8Array(width * height * 4);
  if (interlace === 0) {
    const endOffset = decodePngPass({
      raw,
      rawOffset: 0,
      passW: width,
      passH: height,
      startX: 0,
      stepX: 1,
      startY: 0,
      stepY: 1,
      fullWidth: width,
      colorType,
      bitDepth,
      channels,
      palette,
      trns,
      rgba,
    });
    if (endOffset < 0) return null;
  } else {
    let passOffset = 0;
    for (let pass = 0; pass < 7; pass += 1) {
      const pw = Math.ceil((width - ADAM7_START_X[pass]) / ADAM7_STEP_X[pass]);
      const ph = Math.ceil((height - ADAM7_START_Y[pass]) / ADAM7_STEP_Y[pass]);
      if (pw <= 0 || ph <= 0) continue;
      passOffset = decodePngPass({
        raw,
        rawOffset: passOffset,
        passW: pw,
        passH: ph,
        startX: ADAM7_START_X[pass],
        stepX: ADAM7_STEP_X[pass],
        startY: ADAM7_START_Y[pass],
        stepY: ADAM7_STEP_Y[pass],
        fullWidth: width,
        colorType,
        bitDepth,
        channels,
        palette,
        trns,
        rgba,
      });
      if (passOffset < 0) return null;
    }
  }

  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Bound both compressed input and expanded pixel buffers before allocating.
const limits = {
  maxWidth: MAX_IMAGE_DIMENSION,
  maxHeight: MAX_IMAGE_DIMENSION,
  maxPixels: MAX_IMAGE_PIXELS,
  maxDecodedBytes: MAX_IMAGE_PIXELS * 4,
  maxInputBytes: 20 * 1024 * 1024,
  maxFrames: 1,
};

async function openImage(codec: typeof webpCodec, bytes: Uint8Array) {
  if (!bytes.length || bytes.length > limits.maxInputBytes) throw new Error("Invalid image size");
  return codec.createDecoder!({
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  }, limits);
}

export async function isValidWebpBytes(bytes: Uint8Array): Promise<boolean> {
  try {
    const decoder = await openImage(webpCodec, bytes);
    let rows = 0;
    // Metadata alone doesn't guarantee the entropy-coded image can be decoded.
    for await (const block of decoder.decode()) {
      rows += block.height;
      block.release?.();
    }
    return rows === decoder.height && !decoder.damage;
  } catch {
    return false;
  }
}

export async function decodeJpegToRgba(bytes: Uint8Array): Promise<DecodedRgbaImage | null> {
  try {
    const decoder = await openImage(jpegCodec, bytes);
    const { width, height } = decoder;
    const rgba = new Uint8Array(width * height * 4);
    let rows = 0;
    for await (const block of decoder.decode()) {
      try {
        const channels = block.format === "rgb8" ? 3 : block.format === "gray8" ? 1 : 0;
        if (!channels || block.y !== rows || block.width !== width) return null;
        for (let y = 0; y < block.height; y++) {
          let src = y * block.stride;
          let dest = rows++ * width * 4;
          for (let x = 0; x < width; x++, src += channels) {
            rgba[dest++] = block.data[src];
            rgba[dest++] = block.data[src + (channels === 3 ? 1 : 0)];
            rgba[dest++] = block.data[src + (channels === 3 ? 2 : 0)];
            rgba[dest++] = 255;
          }
        }
      } finally {
        block.release?.();
      }
    }
    return rows === height && !decoder.damage ? { rgba, width, height } : null;
  } catch {
    return null;
  }
}

export async function encodeRgbaToVp8lWebp(
  rgba: Uint8Array, width: number, height: number,
): Promise<Uint8Array> {
  if (!isValidDimensions(width, height) || rgba.length !== width * height * 4) {
    throw new RangeError("Invalid RGBA dimensions");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const encoder = await webpCodec.createEncoder!({
    async write(chunk) {
      size += chunk.length;
      if (size > limits.maxInputBytes) throw new RangeError("WebP exceeds the photo size limit");
      chunks.push(chunk.slice());
    },
    async close() {},
    async abort() { chunks.length = 0; },
  }, { width, height, pixelFormat: "rgba8", options: { lossless: true, effort: 1 } });
  await encoder.write({ x: 0, y: 0, width, height, stride: width * 4, format: "rgba8", data: rgba });
  await encoder.finish();
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  // The encoder sets the VP8L alpha hint for all RGBA inputs, even opaque ones.
  if (result[15] === 0x4c) {
    let i = 3;
    while (i < rgba.length && rgba[i] === 255) i += 4;
    if (i >= rgba.length) result[24] &= ~0x10;
  }
  return result;
}

export async function ensureWebpBytes(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (!bytes.length || bytes.length > limits.maxInputBytes) return null;
  try {
    if (!isPngMagic(bytes) && !isJpegMagic(bytes)) {
      return await isValidWebpBytes(bytes) ? bytes : null;
    }
    const decoded = isPngMagic(bytes) ? decodePngToRgba(bytes) : await decodeJpegToRgba(bytes);
    if (!decoded) return null;
    return await encodeRgbaToVp8lWebp(decoded.rgba, decoded.width, decoded.height);
  } catch {
    return null;
  }
}
