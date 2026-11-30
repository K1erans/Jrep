export interface Rune {
  r: number;
  n: number;
}

export const decoder = new TextDecoder();
export const encoder = new TextEncoder();

export function runeAt(src: Uint8Array, i: number, end: number): Rune {
  const b0 = src[i];
  if (b0 < 0x80) return { r: b0, n: 1 };
  const rem = end - i;
  if (b0 >= 0xc2 && b0 <= 0xdf && rem >= 2) {
    const b1 = src[i + 1];
    if ((b1 & 0xc0) === 0x80) return { r: ((b0 & 0x1f) << 6) | (b1 & 0x3f), n: 2 };
  } else if (b0 >= 0xe0 && b0 <= 0xef && rem >= 3) {
    const b1 = src[i + 1], b2 = src[i + 2];
    const lo = b0 === 0xe0 ? 0xa0 : 0x80, hi = b0 === 0xed ? 0x9f : 0xbf;
    if (b1 >= lo && b1 <= hi && (b2 & 0xc0) === 0x80) return { r: ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f), n: 3 };
  } else if (b0 >= 0xf0 && b0 <= 0xf4 && rem >= 4) {
    const b1 = src[i + 1], b2 = src[i + 2], b3 = src[i + 3];
    const lo = b0 === 0xf0 ? 0x90 : 0x80, hi = b0 === 0xf4 ? 0x8f : 0xbf;
    if (b1 >= lo && b1 <= hi && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80)
      return { r: ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f), n: 4 };
  }
  return { r: 0xfffd, n: 1 };
}

function lastRuneStart(src: Uint8Array, start: number, end: number): number {
  let i = end - 1;
  const lim = Math.max(start, end - 4);
  while (i > lim && (src[i] & 0xc0) === 0x80) i--;
  if (runeAt(src, i, end).n === end - i) return i;
  return end - 1;
}

export function isSpaceRune(r: number): boolean {
  if (r <= 0xff) return r === 0x20 || (r >= 0x09 && r <= 0x0d) || r === 0x85 || r === 0xa0;
  return r === 0x1680 || (r >= 0x2000 && r <= 0x200a) || r === 0x2028 || r === 0x2029 || r === 0x202f || r === 0x205f || r === 0x3000;
}

function asciiSpace(b: number): boolean {
  return b === 0x20 || (b >= 0x09 && b <= 0x0d);
}

export function trimSpace(src: Uint8Array, start: number, end: number): [number, number] {
  while (start < end) {
    const b = src[start];
    if (b < 0x80) {
      if (!asciiSpace(b)) break;
      start++;
      continue;
    }
    const { r, n } = runeAt(src, start, end);
    if (!isSpaceRune(r)) break;
    start += n;
  }
  while (end > start) {
    const b = src[end - 1];
    if (b < 0x80) {
      if (!asciiSpace(b)) break;
      end--;
      continue;
    }
    const s = lastRuneStart(src, start, end);
    const { r } = runeAt(src, s, end);
    if (!isSpaceRune(r)) break;
    end = s;
  }
  return [start, end];
}

export function isBlank(src: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = src[i];
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a || c === 0x0b || c === 0x0c) continue;
    if (c < 0x80) return false;
    const [a, b] = trimSpace(src, i, end);
    return a === b;
  }
  return true;
}

export function str(src: Uint8Array, start: number, end: number): string {
  if (end <= start) return "";
  if (end - start <= 64) {
    let ascii = true;
    for (let i = start; i < end; i++) if (src[i] >= 0x80) { ascii = false; break; }
    if (ascii) return String.fromCharCode(...src.subarray(start, end));
  }
  return decoder.decode(src.subarray(start, end));
}

export function trimBlankedLines(code: Uint8Array): Uint8Array {
  const out = new Uint8Array(code.length);
  let w = 0;
  let i = 0;
  const n = code.length;
  while (i < n) {
    let e = code.indexOf(0x0a, i);
    const hasNL = e >= 0;
    if (!hasNL) e = n;
    let end = e;
    const cr = end > i && code[end - 1] === 0x0d;
    if (cr) end--;
    while (end > i && (code[end - 1] === 0x20 || code[end - 1] === 0x09)) end--;
    out.set(code.subarray(i, end), w);
    w += end - i;
    if (cr) out[w++] = 0x0d;
    if (hasNL) out[w++] = 0x0a;
    i = e + 1;
  }
  return out.subarray(0, w);
}

export function blankBytes(b: Uint8Array): boolean {
  const [a, z] = trimSpace(b, 0, b.length);
  return a === z;
}

export function errText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
