// Minimal, zero-dependency RFC-compliant MessagePack encoder & decoder for Fish Audio
// realtime WebSocket frames (`wss://api.fish.audio/v1/tts/live`), compatible with Hermes and Node.

function encodeUtf8Bytes(str: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str);
  }
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.codePointAt(i) ?? 0;
    if (cp > 0xffff) i += 1;
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8").decode(bytes);
  }
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const cp =
        ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      const offset = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    }
  }
  return out;
}

/** Encodes a JSON-like value (plus `Uint8Array` binary buffers) into MessagePack bytes. */
export function encodeMsgPack(value: unknown): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  const pushByte = (b: number) => {
    chunks.push(Uint8Array.of(b & 0xff));
    totalLength += 1;
  };
  const pushBytes = (arr: Uint8Array) => {
    if (arr.byteLength === 0) return;
    chunks.push(arr);
    totalLength += arr.byteLength;
  };
  const pushU16 = (n: number) => {
    pushBytes(Uint8Array.of((n >>> 8) & 0xff, n & 0xff));
  };
  const pushU32 = (n: number) => {
    pushBytes(Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff));
  };

  const write = (v: unknown): void => {
    if (v === null || v === undefined) {
      pushByte(0xc0);
      return;
    }
    if (typeof v === "boolean") {
      pushByte(v ? 0xc3 : 0xc2);
      return;
    }
    if (typeof v === "number") {
      if (Number.isInteger(v) && v >= -2147483648 && v <= 4294967295) {
        if (v >= 0) {
          if (v <= 0x7f) {
            pushByte(v);
          } else if (v <= 0xff) {
            pushByte(0xcc);
            pushByte(v);
          } else if (v <= 0xffff) {
            pushByte(0xcd);
            pushU16(v);
          } else {
            pushByte(0xce);
            pushU32(v);
          }
        } else if (v >= -32) {
          pushByte(v & 0xff);
        } else if (v >= -128) {
          pushByte(0xd0);
          pushByte(v & 0xff);
        } else if (v >= -32768) {
          pushByte(0xd1);
          pushU16(v & 0xffff);
        } else {
          pushByte(0xd2);
          pushU32(v >>> 0);
        }
        return;
      }
      const buf = new ArrayBuffer(9);
      const view = new DataView(buf);
      view.setUint8(0, 0xcb);
      view.setFloat64(1, v, false);
      pushBytes(new Uint8Array(buf));
      return;
    }
    if (typeof v === "string") {
      const encoded = encodeUtf8Bytes(v);
      const len = encoded.byteLength;
      if (len <= 31) {
        pushByte(0xa0 | len);
      } else if (len <= 0xff) {
        pushByte(0xd9);
        pushByte(len);
      } else if (len <= 0xffff) {
        pushByte(0xda);
        pushU16(len);
      } else {
        pushByte(0xdb);
        pushU32(len);
      }
      pushBytes(encoded);
      return;
    }
    if (v instanceof Uint8Array) {
      const len = v.byteLength;
      if (len <= 0xff) {
        pushByte(0xc4);
        pushByte(len);
      } else if (len <= 0xffff) {
        pushByte(0xc5);
        pushU16(len);
      } else {
        pushByte(0xc6);
        pushU32(len);
      }
      pushBytes(v);
      return;
    }
    if (Array.isArray(v)) {
      const len = v.length;
      if (len <= 15) {
        pushByte(0x90 | len);
      } else if (len <= 0xffff) {
        pushByte(0xdc);
        pushU16(len);
      } else {
        pushByte(0xdd);
        pushU32(len);
      }
      for (let i = 0; i < len; i += 1) {
        write(v[i]);
      }
      return;
    }
    if (typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>).filter(
        ([, val]) => val !== undefined,
      );
      const len = entries.length;
      if (len <= 15) {
        pushByte(0x80 | len);
      } else if (len <= 0xffff) {
        pushByte(0xde);
        pushU16(len);
      } else {
        pushByte(0xdf);
        pushU32(len);
      }
      for (const [k, val] of entries) {
        write(k);
        write(val);
      }
      return;
    }
    throw new TypeError(`Unsupported MessagePack value type: ${typeof v}`);
  };

  write(value);

  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Decodes a MessagePack payload into JS values (`Uint8Array` for bin fields). */
export function decodeMsgPack(input: Uint8Array | ArrayBuffer): unknown {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;

  const ensure = (n: number) => {
    if (offset + n > bytes.byteLength) {
      throw new RangeError("Unexpected end of MessagePack buffer");
    }
  };

  const readU8 = (): number => {
    ensure(1);
    return bytes[offset++];
  };
  const readI8 = (): number => {
    ensure(1);
    const v = view.getInt8(offset);
    offset += 1;
    return v;
  };
  const readU16 = (): number => {
    ensure(2);
    const v = view.getUint16(offset, false);
    offset += 2;
    return v;
  };
  const readI16 = (): number => {
    ensure(2);
    const v = view.getInt16(offset, false);
    offset += 2;
    return v;
  };
  const readU32 = (): number => {
    ensure(4);
    const v = view.getUint32(offset, false);
    offset += 4;
    return v;
  };
  const readI32 = (): number => {
    ensure(4);
    const v = view.getInt32(offset, false);
    offset += 4;
    return v;
  };
  const readBytes = (len: number): Uint8Array => {
    ensure(len);
    const slice = bytes.subarray(offset, offset + len);
    offset += len;
    return slice;
  };
  const readStr = (len: number): string => decodeUtf8Bytes(readBytes(len));
  const readArray = (len: number): unknown[] => {
    const out: unknown[] = new Array(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = read();
    }
    return out;
  };
  const readMap = (len: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < len; i += 1) {
      const key = String(read());
      out[key] = read();
    }
    return out;
  };

  const read = (): unknown => {
    const prefix = readU8();
    if (prefix <= 0x7f) return prefix;
    if (prefix >= 0xe0) return prefix - 256;
    if ((prefix & 0xf0) === 0x80) return readMap(prefix & 0x0f);
    if ((prefix & 0xf0) === 0x90) return readArray(prefix & 0x0f);
    if ((prefix & 0xe0) === 0xa0) return readStr(prefix & 0x1f);

    switch (prefix) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return readBytes(readU8());
      case 0xc5:
        return readBytes(readU16());
      case 0xc6:
        return readBytes(readU32());
      case 0xca: {
        ensure(4);
        const v = view.getFloat32(offset, false);
        offset += 4;
        return v;
      }
      case 0xcb: {
        ensure(8);
        const v = view.getFloat64(offset, false);
        offset += 8;
        return v;
      }
      case 0xcc:
        return readU8();
      case 0xcd:
        return readU16();
      case 0xce:
        return readU32();
      case 0xcf: {
        const hi = readU32();
        const lo = readU32();
        return hi * 0x100000000 + lo;
      }
      case 0xd0:
        return readI8();
      case 0xd1:
        return readI16();
      case 0xd2:
        return readI32();
      case 0xd3: {
        const hi = readI32();
        const lo = readU32();
        return hi * 0x100000000 + lo;
      }
      case 0xd4:
        readBytes(2);
        return null;
      case 0xd5:
        readBytes(3);
        return null;
      case 0xd6:
        readBytes(5);
        return null;
      case 0xd7:
        readBytes(9);
        return null;
      case 0xd8:
        readBytes(17);
        return null;
      case 0xd9:
        return readStr(readU8());
      case 0xda:
        return readStr(readU16());
      case 0xdb:
        return readStr(readU32());
      case 0xdc:
        return readArray(readU16());
      case 0xdd:
        return readArray(readU32());
      case 0xde:
        return readMap(readU16());
      case 0xdf:
        return readMap(readU32());
      case 0xc7:
        readBytes(readU8() + 1);
        return null;
      case 0xc8:
        readBytes(readU16() + 1);
        return null;
      case 0xc9:
        readBytes(readU32() + 1);
        return null;
      default:
        throw new Error(`Unsupported MessagePack prefix: 0x${prefix.toString(16)}`);
    }
  };

  return read();
}
