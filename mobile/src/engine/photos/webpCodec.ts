// Pure TypeScript, zero-new-dependency WebP VP8L lossless encoder plus PNG & Baseline JPEG
// decoders for Hermes + Node. Ensures every persisted/exported photo is a genuine RFC 9649 WebP
// accepted by upstream Pillow `Image.open(..., formats=["WEBP"]).load()`.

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

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function writeUint32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return value | 0;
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

/**
 * Validates that `bytes` is a structurally sound RIFF WEBP container carrying a recognized
 * WebP bitstream chunk (`VP8 `, `VP8L`, or `VP8X`) within its declared bounds.
 */
export function isValidWebpBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 20) return false;
  if (
    bytes[0] !== 0x52 || // R
    bytes[1] !== 0x49 || // I
    bytes[2] !== 0x46 || // F
    bytes[3] !== 0x46 || // F
    bytes[8] !== 0x57 || // W
    bytes[9] !== 0x45 || // E
    bytes[10] !== 0x42 || // B
    bytes[11] !== 0x50 // P
  ) {
    return false;
  }

  const riffSize = readUint32LE(bytes, 4);
  if (riffSize < 12 || 8 + riffSize > bytes.byteLength) {
    return false;
  }

  const c0 = bytes[12];
  const c1 = bytes[13];
  const c2 = bytes[14];
  const c3 = bytes[15];
  const isVp8 =
    c0 === 0x56 && // V
    c1 === 0x50 && // P
    c2 === 0x38 && // 8
    (c3 === 0x20 || c3 === 0x4c || c3 === 0x58); // ' ', 'L', 'X'
  if (!isVp8) return false;

  const chunkSize = readUint32LE(bytes, 16);
  if (20 + chunkSize > bytes.byteLength) return false;

  if (c3 === 0x4c) {
    // VP8L bitstream requires signature byte 0x2f and at least 5 header bytes.
    if (chunkSize < 5 || bytes[20] !== 0x2f) return false;
  } else if (c3 === 0x58) {
    // VP8X extended header is always 10 bytes.
    if (chunkSize < 10) return false;
  } else if (chunkSize < 4) {
    return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// 1. RFC 9649 VP8L Lossless WebP Encoder
// ---------------------------------------------------------------------------

const REV8 = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) {
    let v = i;
    let r = 0;
    for (let b = 0; b < 8; b += 1) {
      r = (r << 1) | (v & 1);
      v >>>= 1;
    }
    table[i] = r;
  }
  return table;
})();

class LsbBitWriter {
  private readonly buf: Uint8Array;
  private bytePos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }

  writeBits(value: number, count: number): void {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCount;
    this.bitCount += count;
    while (this.bitCount >= 8) {
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
    }
  }

  finish(): Uint8Array {
    if (this.bitCount > 0) {
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
    return this.buf.subarray(0, this.bytePos);
  }
}

function writeSingleSymbolPrefixCode(writer: LsbBitWriter, symbol: number): void {
  writer.writeBits(1, 1); // is_simple = 1
  writer.writeBits(0, 1); // num_symbols - 1 = 0 (1 symbol)
  if (symbol <= 1) {
    writer.writeBits(0, 1); // is_first_8bits = 0
    writer.writeBits(symbol, 1);
  } else {
    writer.writeBits(1, 1); // is_first_8bits = 1
    writer.writeBits(symbol, 8);
  }
}

/**
 * Emits a canonical 8-bit uniform prefix code covering symbols 0..255 with code length 8 and
 * symbols 256..(alphabetSize - 1) with code length 0 (RFC 9649 §4.1).
 *
 * `kCodeLengthCodeOrder = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, ...]` places symbol `0` at
 * index 2 and symbol `8` at index 11, so 12 code-length codes with `[0,0,1,0,0,0,0,0,0,0,0,1]`
 * assign 1-bit `0` -> length 0 and 1-bit `1` -> length 8.
 */
function writeUniform8BitPrefixCode(writer: LsbBitWriter, alphabetSize: number): void {
  writer.writeBits(0, 1); // is_simple = 0 (normal code)
  writer.writeBits(12 - 4, 4); // num_code_lengths = 12
  for (let i = 0; i < 12; i += 1) {
    writer.writeBits(i === 2 || i === 11 ? 1 : 0, 3);
  }
  writer.writeBits(0, 1); // use_max_symbol = 0 -> read full alphabetSize
  for (let s = 0; s < 256; s += 1) {
    writer.writeBits(1, 1); // code length 8
  }
  for (let s = 256; s < alphabetSize; s += 1) {
    writer.writeBits(0, 1); // code length 0 (unused)
  }
}

/**
 * Encodes raw RGBA8 pixels (`width * height * 4` bytes) into a compliant RFC 9649 VP8L lossless
 * WebP binary stream. Automatically omits the Alpha channel when every pixel is fully opaque.
 */
export function encodeRgbaToVp8lWebp(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  if (!isValidDimensions(width, height)) {
    throw new RangeError(`Invalid WebP dimensions: ${width}x${height}`);
  }
  const expectedBytes = width * height * 4;
  if (rgba.byteLength !== expectedBytes) {
    throw new RangeError(
      `RGBA buffer size mismatch: expected ${expectedBytes}, got ${rgba.byteLength}`,
    );
  }

  let hasAlpha = false;
  for (let i = 3; i < expectedBytes; i += 4) {
    if (rgba[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }

  const pixelPayloadBytes = width * height * (hasAlpha ? 4 : 3);
  const writer = new LsbBitWriter(pixelPayloadBytes + 512);

  // VP8L bitstream header
  writer.writeBits(0x2f, 8); // signature
  writer.writeBits(width - 1, 14);
  writer.writeBits(height - 1, 14);
  writer.writeBits(hasAlpha ? 1 : 0, 1);
  writer.writeBits(0, 3); // version = 0

  // Image stream flags: no transforms, no color cache, no meta-prefix codes
  writer.writeBits(0, 1); // transform = 0
  writer.writeBits(0, 1); // color_cache = 0
  writer.writeBits(0, 1); // meta_prefix = 0

  // 5 prefix code trees: Green(280), Red(256), Blue(256), Alpha, Distance
  writeUniform8BitPrefixCode(writer, 280);
  writeUniform8BitPrefixCode(writer, 256);
  writeUniform8BitPrefixCode(writer, 256);
  if (hasAlpha) {
    writeUniform8BitPrefixCode(writer, 256);
  } else {
    writeSingleSymbolPrefixCode(writer, 255);
  }
  writeSingleSymbolPrefixCode(writer, 0);

  // Pixel payload in VP8L order: G, R, B (, A) using bit-reversed canonical 8-bit codes
  if (hasAlpha) {
    for (let i = 0; i < expectedBytes; i += 4) {
      writer.writeBits(REV8[rgba[i + 1]], 8);
      writer.writeBits(REV8[rgba[i]], 8);
      writer.writeBits(REV8[rgba[i + 2]], 8);
      writer.writeBits(REV8[rgba[i + 3]], 8);
    }
  } else {
    for (let i = 0; i < expectedBytes; i += 4) {
      writer.writeBits(REV8[rgba[i + 1]], 8);
      writer.writeBits(REV8[rgba[i]], 8);
      writer.writeBits(REV8[rgba[i + 2]], 8);
    }
  }

  const vp8l = writer.finish();
  const vp8lLen = vp8l.byteLength;
  const paddedVp8lLen = vp8lLen + (vp8lLen & 1);
  const riffSize = 12 + paddedVp8lLen;

  const out = new Uint8Array(20 + paddedVp8lLen);
  out[0] = 0x52; // R
  out[1] = 0x49; // I
  out[2] = 0x46; // F
  out[3] = 0x46; // F
  writeUint32LE(out, 4, riffSize);
  out[8] = 0x57; // W
  out[9] = 0x45; // E
  out[10] = 0x42; // B
  out[11] = 0x50; // P
  out[12] = 0x56; // V
  out[13] = 0x50; // P
  out[14] = 0x38; // 8
  out[15] = 0x4c; // L
  writeUint32LE(out, 16, vp8lLen);
  out.set(vp8l, 20);
  // Any trailing padding byte (when vp8lLen is odd) is already 0x00.
  return out;
}

// ---------------------------------------------------------------------------
// 2. Pure TS PNG Decoder (Color types 0/2/3/4/6, bit depths 1/2/4/8/16,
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
// 3. Pure TS Baseline / Extended Sequential JPEG Decoder (SOF0 / SOF1)
//    Supports 4:4:4, 4:2:0, 4:2:2, 4:4:0, grayscale, RGB, CMYK/YCCK, DRI/RST
// ---------------------------------------------------------------------------

const JPEG_ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// Separable 1D 8-point IDCT cosine table:
// IDCT_COS[u * 8 + x] = alpha(u) * cos((2x + 1) * u * pi / 16) / 2
const IDCT_COS = (() => {
  const table = new Float64Array(64);
  for (let u = 0; u < 8; u += 1) {
    const alpha = u === 0 ? 1 / Math.SQRT2 : 1;
    for (let x = 0; x < 8; x += 1) {
      table[u * 8 + x] = alpha * Math.cos(((2 * x + 1) * u * Math.PI) / 16) * 0.5;
    }
  }
  return table;
})();

interface JpegHuffmanTable {
  minCode: Int32Array;
  maxCode: Int32Array;
  valPtr: Int32Array;
  symbols: Uint8Array;
}

interface JpegComponent {
  id: number;
  h: number;
  v: number;
  quantTableId: number;
  dcTableId: number;
  acTableId: number;
  dcPred: number;
}

function buildJpegHuffmanTable(counts: Uint8Array, symbols: Uint8Array): JpegHuffmanTable {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17).fill(-1);
  const valPtr = new Int32Array(17);

  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len += 1) {
    const count = counts[len - 1];
    if (count > 0) {
      valPtr[len] = k;
      minCode[len] = code;
      maxCode[len] = code + count - 1;
      code += count;
      k += count;
    }
    code <<= 1;
  }

  return { minCode, maxCode, valPtr, symbols };
}

class JpegBitReader {
  private readonly bytes: Uint8Array;
  pos: number;
  private bitBuf = 0;
  private bitCount = 0;
  private pendingMarker = 0;

  constructor(bytes: Uint8Array, startPos: number) {
    this.bytes = bytes;
    this.pos = startPos;
  }

  private readEntropyByte(): number {
    if (this.pendingMarker !== 0 || this.pos >= this.bytes.byteLength) {
      return -1;
    }
    const b = this.bytes[this.pos++];
    if (b !== 0xff) return b;

    while (this.pos < this.bytes.byteLength && this.bytes[this.pos] === 0xff) {
      this.pos += 1;
    }
    if (this.pos >= this.bytes.byteLength) return -1;
    const next = this.bytes[this.pos++];
    if (next === 0x00) {
      return 0xff; // Stuffed 0xFF data byte
    }
    this.pendingMarker = next;
    return -1;
  }

  readBit(): number {
    if (this.bitCount === 0) {
      const b = this.readEntropyByte();
      if (b < 0) return -1;
      this.bitBuf = b;
      this.bitCount = 8;
    }
    this.bitCount -= 1;
    return (this.bitBuf >>> this.bitCount) & 1;
  }

  readBits(count: number): number {
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      const bit = this.readBit();
      if (bit < 0) return -1;
      val = (val << 1) | bit;
    }
    return val;
  }

  decodeHuffman(table: JpegHuffmanTable): number {
    let code = 0;
    for (let len = 1; len <= 16; len += 1) {
      const bit = this.readBit();
      if (bit < 0) return -1;
      code = (code << 1) | bit;
      if (code <= table.maxCode[len]) {
        const idx = table.valPtr[len] + (code - table.minCode[len]);
        return idx < table.symbols.byteLength ? table.symbols[idx] : -1;
      }
    }
    return -1;
  }

  receiveExtend(bits: number): number | null {
    if (bits === 0) return 0;
    const raw = this.readBits(bits);
    if (raw < 0) return null;
    const threshold = 1 << (bits - 1);
    return raw < threshold ? raw - ((1 << bits) - 1) : raw;
  }

  consumeRestartMarker(): boolean {
    this.bitBuf = 0;
    this.bitCount = 0;
    if (this.pendingMarker !== 0) {
      const m = this.pendingMarker;
      this.pendingMarker = 0;
      return m >= 0xd0 && m <= 0xd7;
    }
    if (this.pos >= this.bytes.byteLength || this.bytes[this.pos] !== 0xff) {
      return false;
    }
    while (this.pos < this.bytes.byteLength && this.bytes[this.pos] === 0xff) {
      this.pos += 1;
    }
    if (this.pos >= this.bytes.byteLength) return false;
    const m = this.bytes[this.pos++];
    return m >= 0xd0 && m <= 0xd7;
  }

  /** Rewinds so the outer marker parser can inspect any marker discovered during entropy decoding. */
  getResumeOffset(): number {
    if (this.pendingMarker !== 0) {
      return Math.max(0, this.pos - 2);
    }
    return this.pos;
  }
}

function idct8x8(coeffs: Float64Array, tmp: Float64Array, out: Uint8Array, dcOnly: boolean): void {
  if (dcOnly) {
    const val = clampByte(Math.round(coeffs[0] * 0.125 + 128));
    out.fill(val);
    return;
  }

  // Row pass
  for (let row = 0; row < 8; row += 1) {
    const rOff = row * 8;
    const c0 = coeffs[rOff];
    const c1 = coeffs[rOff + 1];
    const c2 = coeffs[rOff + 2];
    const c3 = coeffs[rOff + 3];
    const c4 = coeffs[rOff + 4];
    const c5 = coeffs[rOff + 5];
    const c6 = coeffs[rOff + 6];
    const c7 = coeffs[rOff + 7];

    if (c1 === 0 && c2 === 0 && c3 === 0 && c4 === 0 && c5 === 0 && c6 === 0 && c7 === 0) {
      const dcTerm = c0 * IDCT_COS[0];
      tmp[rOff] = dcTerm;
      tmp[rOff + 1] = dcTerm;
      tmp[rOff + 2] = dcTerm;
      tmp[rOff + 3] = dcTerm;
      tmp[rOff + 4] = dcTerm;
      tmp[rOff + 5] = dcTerm;
      tmp[rOff + 6] = dcTerm;
      tmp[rOff + 7] = dcTerm;
      continue;
    }

    for (let x = 0; x < 8; x += 1) {
      tmp[rOff + x] =
        c0 * IDCT_COS[x] +
        c1 * IDCT_COS[8 + x] +
        c2 * IDCT_COS[16 + x] +
        c3 * IDCT_COS[24 + x] +
        c4 * IDCT_COS[32 + x] +
        c5 * IDCT_COS[40 + x] +
        c6 * IDCT_COS[48 + x] +
        c7 * IDCT_COS[56 + x];
    }
  }

  // Column pass + level shift (+128)
  for (let x = 0; x < 8; x += 1) {
    const t0 = tmp[x];
    const t1 = tmp[8 + x];
    const t2 = tmp[16 + x];
    const t3 = tmp[24 + x];
    const t4 = tmp[32 + x];
    const t5 = tmp[40 + x];
    const t6 = tmp[48 + x];
    const t7 = tmp[56 + x];
    for (let y = 0; y < 8; y += 1) {
      const sum =
        t0 * IDCT_COS[y] +
        t1 * IDCT_COS[8 + y] +
        t2 * IDCT_COS[16 + y] +
        t3 * IDCT_COS[24 + y] +
        t4 * IDCT_COS[32 + y] +
        t5 * IDCT_COS[40 + y] +
        t6 * IDCT_COS[48 + y] +
        t7 * IDCT_COS[56 + y];
      out[y * 8 + x] = clampByte(Math.round(sum + 128));
    }
  }
}

function decodeJpegBlock(
  reader: JpegBitReader,
  comp: JpegComponent,
  dcTable: JpegHuffmanTable,
  acTable: JpegHuffmanTable,
  qTable: Int32Array,
  coeffs: Float64Array,
  tmp: Float64Array,
  outPixels: Uint8Array,
): boolean {
  coeffs.fill(0);

  const dcCategory = reader.decodeHuffman(dcTable);
  if (dcCategory < 0 || dcCategory > 11) return false;
  const dcDiff = reader.receiveExtend(dcCategory);
  if (dcDiff === null) return false;
  comp.dcPred += dcDiff;
  coeffs[0] = comp.dcPred * qTable[0];

  let hasAc = false;
  let k = 1;
  while (k < 64) {
    const rs = reader.decodeHuffman(acTable);
    if (rs < 0) return false;
    const run = rs >>> 4;
    const size = rs & 0x0f;
    if (size === 0) {
      if (run === 0) {
        break; // EOB
      }
      if (run === 15) {
        k += 16; // ZRL
        continue;
      }
      return false;
    }
    k += run;
    if (k >= 64 || size > 10) return false;
    const acVal = reader.receiveExtend(size);
    if (acVal === null) return false;
    coeffs[JPEG_ZIGZAG[k]] = acVal * qTable[k];
    hasAc = true;
    k += 1;
  }

  idct8x8(coeffs, tmp, outPixels, !hasAc);
  return true;
}

function writeRgbPixelFromJpegSamples(
  rgba: Uint8Array,
  dstOffset: number,
  numComponents: number,
  isRgbColorSpace: boolean,
  adobeTransform: number | null,
  s0: number,
  s1: number,
  s2: number,
  s3: number,
): void {
  if (numComponents === 1) {
    rgba[dstOffset] = s0;
    rgba[dstOffset + 1] = s0;
    rgba[dstOffset + 2] = s0;
    rgba[dstOffset + 3] = 255;
    return;
  }
  if (numComponents === 3) {
    if (isRgbColorSpace) {
      rgba[dstOffset] = s0;
      rgba[dstOffset + 1] = s1;
      rgba[dstOffset + 2] = s2;
      rgba[dstOffset + 3] = 255;
      return;
    }
    const cb = s1 - 128;
    const cr = s2 - 128;
    rgba[dstOffset] = clampByte(Math.round(s0 + 1.402 * cr));
    rgba[dstOffset + 1] = clampByte(Math.round(s0 - 0.344136 * cb - 0.714136 * cr));
    rgba[dstOffset + 2] = clampByte(Math.round(s0 + 1.772 * cb));
    rgba[dstOffset + 3] = 255;
    return;
  }
  // 4-component CMYK / YCCK
  let c = s0;
  let m = s1;
  let y = s2;
  const k = s3;
  if (adobeTransform === 2) {
    const cb = s1 - 128;
    const cr = s2 - 128;
    c = 255 - clampByte(Math.round(s0 + 1.402 * cr));
    m = 255 - clampByte(Math.round(s0 - 0.344136 * cb - 0.714136 * cr));
    y = 255 - clampByte(Math.round(s0 + 1.772 * cb));
  }
  rgba[dstOffset] = clampByte(Math.round((c * k) / 255));
  rgba[dstOffset + 1] = clampByte(Math.round((m * k) / 255));
  rgba[dstOffset + 2] = clampByte(Math.round((y * k) / 255));
  rgba[dstOffset + 3] = 255;
}

/**
 * Decodes a Baseline / Extended Sequential JPEG (SOF0 / SOF1) into packed RGBA8 pixels.
 * Supports 4:4:4, 4:2:0, 4:2:2, 4:4:0, grayscale, RGB, CMYK/YCCK, and restart intervals.
 * Returns `null` on progressive, arithmetic, corrupt, or oversized JPEGs.
 */
export function decodeJpegToRgba(bytes: Uint8Array): DecodedRgbaImage | null {
  if (!isJpegMagic(bytes)) return null;

  const quantTables: Array<Int32Array | null> = [null, null, null, null];
  const dcTables: Array<JpegHuffmanTable | null> = [null, null, null, null];
  const acTables: Array<JpegHuffmanTable | null> = [null, null, null, null];

  let width = 0;
  let height = 0;
  let maxH = 0;
  let maxV = 0;
  let components: JpegComponent[] = [];
  let restartInterval = 0;
  let adobeTransform: number | null = null;
  let decodedRgba: Uint8Array | null = null;
  let nonInterleavedPlanes: Uint8Array[] | null = null;
  let planesDecodedCount = 0;

  let pos = 2; // Past SOI (0xFF 0xD8)
  while (pos < bytes.byteLength) {
    // Advance to next 0xFF marker prefix
    if (bytes[pos] !== 0xff) return null;
    while (pos < bytes.byteLength && bytes[pos] === 0xff) {
      pos += 1;
    }
    if (pos >= bytes.byteLength) break;
    const marker = bytes[pos++];

    if (marker === 0xd9) {
      // EOI
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // Standalone marker without length
      continue;
    }

    if (pos + 2 > bytes.byteLength) return null;
    const segLen = readUint16BE(bytes, pos);
    if (segLen < 2 || pos + segLen > bytes.byteLength) return null;
    const segStart = pos + 2;
    const segEnd = pos + segLen;
    pos = segEnd;

    if (marker === 0xdb) {
      // DQT
      let qPos = segStart;
      while (qPos < segEnd) {
        const info = bytes[qPos++];
        const precision = info >>> 4;
        const tableId = info & 0x0f;
        if ((precision !== 0 && precision !== 1) || tableId > 3) return null;
        const byteCount = precision === 0 ? 64 : 128;
        if (qPos + byteCount > segEnd) return null;
        const table = new Int32Array(64);
        if (precision === 0) {
          for (let i = 0; i < 64; i += 1) {
            table[i] = bytes[qPos++];
          }
        } else {
          for (let i = 0; i < 64; i += 1) {
            table[i] = readUint16BE(bytes, qPos);
            qPos += 2;
          }
        }
        quantTables[tableId] = table;
      }
    } else if (marker === 0xc4) {
      // DHT
      let hPos = segStart;
      while (hPos < segEnd) {
        if (hPos + 17 > segEnd) return null;
        const info = bytes[hPos++];
        const tc = info >>> 4;
        const th = info & 0x0f;
        if ((tc !== 0 && tc !== 1) || th > 3) return null;
        const counts = bytes.subarray(hPos, hPos + 16);
        hPos += 16;
        let total = 0;
        for (let i = 0; i < 16; i += 1) total += counts[i];
        if (hPos + total > segEnd) return null;
        const symbols = bytes.subarray(hPos, hPos + total);
        hPos += total;
        const table = buildJpegHuffmanTable(counts, symbols);
        if (tc === 0) dcTables[th] = table;
        else acTables[th] = table;
      }
    } else if (marker === 0xdd) {
      // DRI
      if (segLen !== 4) return null;
      restartInterval = readUint16BE(bytes, segStart);
    } else if (marker === 0xee) {
      // APP14 Adobe color transform marker
      if (
        segEnd - segStart >= 12 &&
        bytes[segStart] === 0x41 && // A
        bytes[segStart + 1] === 0x64 && // d
        bytes[segStart + 2] === 0x6f && // o
        bytes[segStart + 3] === 0x62 && // b
        bytes[segStart + 4] === 0x65 // e
      ) {
        adobeTransform = bytes[segStart + 11];
      }
    } else if (marker === 0xc0 || marker === 0xc1) {
      // SOF0 (Baseline DCT) / SOF1 (Extended Sequential DCT)
      if (components.length > 0 || segEnd - segStart < 6) return null;
      const precision = bytes[segStart];
      if (precision !== 8) return null;
      height = readUint16BE(bytes, segStart + 1);
      width = readUint16BE(bytes, segStart + 3);
      if (!isValidDimensions(width, height)) return null;
      const numComponents = bytes[segStart + 5];
      if (numComponents !== 1 && numComponents !== 3 && numComponents !== 4) return null;
      if (segEnd - segStart !== 6 + numComponents * 3) return null;

      maxH = 0;
      maxV = 0;
      components = [];
      for (let i = 0; i < numComponents; i += 1) {
        const cOff = segStart + 6 + i * 3;
        const id = bytes[cOff];
        const hv = bytes[cOff + 1];
        const h = hv >>> 4;
        const v = hv & 0x0f;
        const quantTableId = bytes[cOff + 2];
        if (h < 1 || h > 4 || v < 1 || v > 4 || quantTableId > 3) return null;
        if (h > maxH) maxH = h;
        if (v > maxV) maxV = v;
        components.push({
          id,
          h,
          v,
          quantTableId,
          dcTableId: 0,
          acTableId: 0,
          dcPred: 0,
        });
      }
    } else if (marker >= 0xc2 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      // Unsupported SOF (Progressive SOF2, Lossless SOF3, Arithmetic SOF9+, etc.)
      return null;
    } else if (marker === 0xda) {
      // SOS (Start of Scan)
      if (components.length === 0 || segEnd - segStart < 4) return null;
      const ns = bytes[segStart];
      if (ns < 1 || ns > components.length || segEnd - segStart !== 1 + ns * 2 + 3) {
        return null;
      }

      const scanComps: JpegComponent[] = [];
      const scanCompIndices: number[] = [];
      for (let i = 0; i < ns; i += 1) {
        const cid = bytes[segStart + 1 + i * 2];
        const tdTa = bytes[segStart + 2 + i * 2];
        const compIdx = components.findIndex((c) => c.id === cid);
        if (compIdx < 0) return null;
        const comp = components[compIdx];
        comp.dcTableId = tdTa >>> 4;
        comp.acTableId = tdTa & 0x0f;
        comp.dcPred = 0;
        if (
          comp.dcTableId > 3 ||
          comp.acTableId > 3 ||
          !dcTables[comp.dcTableId] ||
          !acTables[comp.acTableId] ||
          !quantTables[comp.quantTableId]
        ) {
          return null;
        }
        scanComps.push(comp);
        scanCompIndices.push(compIdx);
      }

      const ss = bytes[segStart + 1 + ns * 2];
      const se = bytes[segStart + 2 + ns * 2];
      const ahAl = bytes[segStart + 3 + ns * 2];
      if (ss !== 0 || se !== 63 || ahAl !== 0) return null;

      const reader = new JpegBitReader(bytes, pos);
      const coeffs = new Float64Array(64);
      const tmp = new Float64Array(64);

      if (ns === components.length) {
        // Standard interleaved scan (covers 99.9% of Baseline JPEGs)
        const mcuW = maxH * 8;
        const mcuH = maxV * 8;
        const mcusX = Math.ceil(width / mcuW);
        const mcusY = Math.ceil(height / mcuH);
        const totalMcus = mcusX * mcusY;

        const mcuBuffers = components.map((c) => new Uint8Array(c.h * c.v * 64));
        const blockOut = new Uint8Array(64);
        const rgba = new Uint8Array(width * height * 4);

        const isRgbColorSpace =
          components.length === 3 &&
          (adobeTransform === 0 ||
            (components[0].id === 0x52 &&
              components[1].id === 0x47 &&
              components[2].id === 0x42));

        let mcuIndex = 0;
        for (let mcuY = 0; mcuY < mcusY; mcuY += 1) {
          for (let mcuX = 0; mcuX < mcusX; mcuX += 1) {
            if (restartInterval > 0 && mcuIndex > 0 && mcuIndex % restartInterval === 0) {
              if (!reader.consumeRestartMarker()) return null;
              for (const c of scanComps) c.dcPred = 0;
            }

            for (let sIdx = 0; sIdx < scanComps.length; sIdx += 1) {
              const comp = scanComps[sIdx];
              const compIdx = scanCompIndices[sIdx];
              const compBuf = mcuBuffers[compIdx];
              const dcTable = dcTables[comp.dcTableId]!;
              const acTable = acTables[comp.acTableId]!;
              const qTable = quantTables[comp.quantTableId]!;
              const stride = comp.h * 8;

              for (let bv = 0; bv < comp.v; bv += 1) {
                for (let bh = 0; bh < comp.h; bh += 1) {
                  if (!decodeJpegBlock(reader, comp, dcTable, acTable, qTable, coeffs, tmp, blockOut)) {
                    return null;
                  }
                  for (let y = 0; y < 8; y += 1) {
                    const dstRow = (bv * 8 + y) * stride + bh * 8;
                    compBuf.set(blockOut.subarray(y * 8, y * 8 + 8), dstRow);
                  }
                }
              }
            }

            const baseX = mcuX * mcuW;
            const baseY = mcuY * mcuH;
            const copyW = Math.min(mcuW, width - baseX);
            const copyH = Math.min(mcuH, height - baseY);

            const c0 = components[0];
            const b0 = mcuBuffers[0];
            const s0Stride = c0.h * 8;
            const c1 = components[1];
            const b1 = mcuBuffers[1];
            const s1Stride = c1 ? c1.h * 8 : 0;
            const c2 = components[2];
            const b2 = mcuBuffers[2];
            const s2Stride = c2 ? c2.h * 8 : 0;
            const c3 = components[3];
            const b3 = mcuBuffers[3];
            const s3Stride = c3 ? c3.h * 8 : 0;

            for (let py = 0; py < copyH; py += 1) {
              const y0 = Math.floor((py * c0.v) / maxV) * s0Stride;
              const y1 = c1 ? Math.floor((py * c1.v) / maxV) * s1Stride : 0;
              const y2 = c2 ? Math.floor((py * c2.v) / maxV) * s2Stride : 0;
              const y3 = c3 ? Math.floor((py * c3.v) / maxV) * s3Stride : 0;
              const dstRowOffset = ((baseY + py) * width + baseX) * 4;

              for (let px = 0; px < copyW; px += 1) {
                const v0 = b0[y0 + Math.floor((px * c0.h) / maxH)];
                const v1 = b1 ? b1[y1 + Math.floor((px * c1.h) / maxH)] : 0;
                const v2 = b2 ? b2[y2 + Math.floor((px * c2.h) / maxH)] : 0;
                const v3 = b3 ? b3[y3 + Math.floor((px * c3.h) / maxH)] : 255;
                writeRgbPixelFromJpegSamples(
                  rgba,
                  dstRowOffset + px * 4,
                  components.length,
                  isRgbColorSpace,
                  adobeTransform,
                  v0,
                  v1,
                  v2,
                  v3,
                );
              }
            }

            mcuIndex += 1;
            if (mcuIndex >= totalMcus) break;
          }
        }

        decodedRgba = rgba;
        break;
      }

      if (ns === 1) {
        // Non-interleaved multi-scan Baseline JPEG: decode one component plane per SOS
        if (!nonInterleavedPlanes) {
          nonInterleavedPlanes = components.map(
            (c) =>
              new Uint8Array(
                Math.ceil((width * c.h) / maxH) * Math.ceil((height * c.v) / maxV),
              ),
          );
        }
        const comp = scanComps[0];
        const compIdx = scanCompIndices[0];
        const planeW = Math.ceil((width * comp.h) / maxH);
        const planeH = Math.ceil((height * comp.v) / maxV);
        const blocksX = Math.ceil(planeW / 8);
        const blocksY = Math.ceil(planeH / 8);
        const plane = nonInterleavedPlanes[compIdx];
        const dcTable = dcTables[comp.dcTableId]!;
        const acTable = acTables[comp.acTableId]!;
        const qTable = quantTables[comp.quantTableId]!;
        const blockOut = new Uint8Array(64);

        let blockIdx = 0;
        for (let by = 0; by < blocksY; by += 1) {
          for (let bx = 0; bx < blocksX; bx += 1) {
            if (restartInterval > 0 && blockIdx > 0 && blockIdx % restartInterval === 0) {
              if (!reader.consumeRestartMarker()) return null;
              comp.dcPred = 0;
            }
            if (!decodeJpegBlock(reader, comp, dcTable, acTable, qTable, coeffs, tmp, blockOut)) {
              return null;
            }
            const baseX = bx * 8;
            const baseY = by * 8;
            const copyW = Math.min(8, planeW - baseX);
            const copyH = Math.min(8, planeH - baseY);
            for (let y = 0; y < copyH; y += 1) {
              plane.set(
                blockOut.subarray(y * 8, y * 8 + copyW),
                (baseY + y) * planeW + baseX,
              );
            }
            blockIdx += 1;
          }
        }
        planesDecodedCount += 1;
        pos = reader.getResumeOffset();
        continue;
      }

      // Partially interleaved multi-scan not supported
      return null;
    }
  }

  if (!decodedRgba && nonInterleavedPlanes && planesDecodedCount >= components.length) {
    const rgba = new Uint8Array(width * height * 4);
    const isRgbColorSpace =
      components.length === 3 &&
      (adobeTransform === 0 ||
        (components[0].id === 0x52 &&
          components[1].id === 0x47 &&
          components[2].id === 0x42));
    const planeWidths = components.map((c) => Math.ceil((width * c.h) / maxH));
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const s0 =
          nonInterleavedPlanes[0][
            Math.floor((y * components[0].v) / maxV) * planeWidths[0] +
              Math.floor((x * components[0].h) / maxH)
          ];
        const s1 =
          components.length >= 2
            ? nonInterleavedPlanes[1][
                Math.floor((y * components[1].v) / maxV) * planeWidths[1] +
                  Math.floor((x * components[1].h) / maxH)
              ]
            : 0;
        const s2 =
          components.length >= 3
            ? nonInterleavedPlanes[2][
                Math.floor((y * components[2].v) / maxV) * planeWidths[2] +
                  Math.floor((x * components[2].h) / maxH)
              ]
            : 0;
        const s3 =
          components.length >= 4
            ? nonInterleavedPlanes[3][
                Math.floor((y * components[3].v) / maxV) * planeWidths[3] +
                  Math.floor((x * components[3].h) / maxH)
              ]
            : 255;
        writeRgbPixelFromJpegSamples(
          rgba,
          (y * width + x) * 4,
          components.length,
          isRgbColorSpace,
          adobeTransform,
          s0,
          s1,
          s2,
          s3,
        );
      }
    }
    decodedRgba = rgba;
  }

  if (!decodedRgba) return null;
  return { rgba: decodedRgba, width, height };
}

// ---------------------------------------------------------------------------
// 4. Unified entry point: ensureWebpBytes
// ---------------------------------------------------------------------------

/**
 * Ensures image bytes are a genuine WebP:
 * - Valid WebP bytes are returned verbatim with zero re-encoding overhead.
 * - Valid PNG or Baseline JPEG bytes are decoded and losslessly encoded as RFC 9649 VP8L WebP.
 * - Unrecognized, corrupt, or unsupported payloads return `null`.
 */
export function ensureWebpBytes(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength === 0) return null;
  if (isValidWebpBytes(bytes)) {
    return bytes;
  }
  if (isPngMagic(bytes)) {
    const decoded = decodePngToRgba(bytes);
    if (!decoded) return null;
    try {
      return encodeRgbaToVp8lWebp(decoded.rgba, decoded.width, decoded.height);
    } catch {
      return null;
    }
  }
  if (isJpegMagic(bytes)) {
    const decoded = decodeJpegToRgba(bytes);
    if (!decoded) return null;
    try {
      return encodeRgbaToVp8lWebp(decoded.rgba, decoded.width, decoded.height);
    } catch {
      return null;
    }
  }
  return null;
}
