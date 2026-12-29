// Pure-JS incremental UTF-8 decoder for streaming SSE chunks in React Native Hermes.
// Never relies on `TextDecoderStream` (absent in Hermes) or `TextDecoder({ stream: true })`,
// and preserves multi-byte Japanese/Chinese UTF-8 sequences split across chunk boundaries.

export class IncrementalUtf8Decoder {
  private pending: number[] = [];

  decode(chunk: Uint8Array, final = false): string {
    const bytes = this.pending.length > 0 ? concatBytes(this.pending, chunk) : chunk;
    this.pending = [];

    let out = "";
    let i = 0;
    const len = bytes.length;

    while (i < len) {
      const b0 = bytes[i];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
        i += 1;
        continue;
      }

      let needed = 0;
      let cp = 0;
      if ((b0 & 0xe0) === 0xc0) {
        needed = 2;
        cp = b0 & 0x1f;
      } else if ((b0 & 0xf0) === 0xe0) {
        needed = 3;
        cp = b0 & 0x0f;
      } else if ((b0 & 0xf8) === 0xf0) {
        needed = 4;
        cp = b0 & 0x07;
      } else {
        out += "\ufffd";
        i += 1;
        continue;
      }

      if (i + needed > len) {
        if (!final) {
          for (let k = i; k < len; k++) this.pending.push(bytes[k]);
          break;
        }
        out += "\ufffd";
        break;
      }

      let valid = true;
      for (let j = 1; j < needed; j++) {
        const bx = bytes[i + j];
        if ((bx & 0xc0) !== 0x80) {
          valid = false;
          break;
        }
        cp = (cp << 6) | (bx & 0x3f);
      }

      if (!valid || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        out += "\ufffd";
        i += 1;
        continue;
      }

      out += String.fromCodePoint(cp);
      i += needed;
    }

    return out;
  }
}

function concatBytes(prefix: number[], chunk: Uint8Array): Uint8Array {
  const merged = new Uint8Array(prefix.length + chunk.length);
  for (let i = 0; i < prefix.length; i++) merged[i] = prefix[i];
  merged.set(chunk, prefix.length);
  return merged;
}
