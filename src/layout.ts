import type { Chunk } from "./chunk.ts";
import { decoder, encoder } from "./text.ts";

export interface Layout {
  count: number;
  ints: Int32Array;
  hs: Float64Array;
  sigs: (string | undefined)[];
  sigBytes: Uint8Array | null;
}

const MAGIC = 0x03;

export const START = 0, END = 1, OFFSET = 2, LEN = 3, SIG_START = 4, SIG_END = 5;

export class Arena {
  private ints = new Int32Array(0);
  private intAt = 0;
  private fls = new Float64Array(0);
  private flAt = 0;
  int32(n: number): Int32Array {
    if (this.intAt + n > this.ints.length) {
      this.ints = new Int32Array(Math.max(n, 1 << 16));
      this.intAt = 0;
    }
    const v = this.ints.subarray(this.intAt, this.intAt + n);
    this.intAt += n;
    return v;
  }
  float64(n: number): Float64Array {
    if (this.flAt + n > this.fls.length) {
      this.fls = new Float64Array(Math.max(n, 1 << 15));
      this.flAt = 0;
    }
    const v = this.fls.subarray(this.flAt, this.flAt + n);
    this.flAt += n;
    return v;
  }
}

export function signatureOf(l: Layout, i: number): string {
  let s = l.sigs[i];
  if (s === undefined) {
    s = decoder.decode(l.sigBytes!.subarray(l.ints[6 * i + SIG_START], l.ints[6 * i + SIG_END]));
    l.sigs[i] = s;
  }
  return s;
}

export function u48(d: Uint8Array, off: number): number {
  return d[off] * 0x10000000000 + d[off + 1] * 0x100000000 + ((d[off + 2] << 24) >>> 0) + (d[off + 3] << 16) + (d[off + 4] << 8) + d[off + 5];
}

const digest = new Uint8Array(64);

export function layoutOf(cs: Chunk[], src: Uint8Array): Layout {
  const n = cs.length;
  const l: Layout = { count: n, ints: new Int32Array(6 * n), hs: new Float64Array(2 * n), sigs: new Array(n), sigBytes: null };
  for (let i = 0; i < n; i++) {
    const c = cs[i];
    l.ints[6 * i + START] = c.start;
    l.ints[6 * i + END] = c.end;
    l.ints[6 * i + OFFSET] = c.offset;
    l.ints[6 * i + LEN] = c.len;
    l.sigs[i] = c.signature;
    Bun.SHA256.hash(src.subarray(c.offset, c.offset + c.len), digest);
    l.hs[2 * i] = u48(digest, 0);
    l.hs[2 * i + 1] = u48(digest, 6);
  }
  return l;
}

class Writer {
  buf: Uint8Array;
  n = 0;
  constructor(size: number) {
    this.buf = new Uint8Array(size);
  }
  grow(k: number) {
    if (this.n + k <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + k));
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  uvarint(x: number) {
    this.grow(10);
    while (x >= 0x80) {
      this.buf[this.n++] = (x & 0x7f) | 0x80;
      x = Math.floor(x / 128);
    }
    this.buf[this.n++] = x;
  }
  varint(x: number) {
    this.uvarint(x >= 0 ? x * 2 : -x * 2 - 1);
  }
  u48(x: number) {
    this.grow(6);
    const hi = Math.floor(x / 0x100000000);
    const lo = x >>> 0;
    this.buf[this.n++] = hi >>> 8;
    this.buf[this.n++] = hi & 0xff;
    this.buf[this.n++] = lo >>> 24;
    this.buf[this.n++] = (lo >>> 16) & 0xff;
    this.buf[this.n++] = (lo >>> 8) & 0xff;
    this.buf[this.n++] = lo & 0xff;
  }
  bytes(b: Uint8Array) {
    this.grow(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }
}

export function encodeLayout(l: Layout): Uint8Array {
  const w = new Writer(16 + l.count * 48);
  w.buf[w.n++] = MAGIC;
  w.uvarint(l.count);
  for (let i = 0; i < l.count; i++) {
    w.u48(l.hs[2 * i]);
    w.u48(l.hs[2 * i + 1]);
  }
  let prevStart = 0, prevOff = 0;
  for (let i = 0; i < l.count; i++) {
    const sig = encoder.encode(signatureOf(l, i));
    const start = l.ints[6 * i + START], off = l.ints[6 * i + OFFSET];
    w.varint(start - prevStart);
    w.varint(l.ints[6 * i + END] - start);
    w.varint(off - prevOff);
    w.uvarint(l.ints[6 * i + LEN]);
    w.uvarint(sig.length);
    w.bytes(sig);
    prevStart = start;
    prevOff = off;
  }
  return w.buf.slice(0, w.n);
}

class StoredLayout implements Layout {
  sigs: (string | undefined)[];
  private decoded: Int32Array | null = null;
  constructor(
    readonly count: number,
    readonly hs: Float64Array,
    readonly sigBytes: Uint8Array,
    private varAt: number,
    private srcLen: number,
  ) {
    this.sigs = new Array<string | undefined>(count);
  }
  get ints(): Int32Array {
    if (!this.decoded) {
      const d = decodeVarints(this.sigBytes, this.varAt, this.count, this.srcLen);
      if (!d) throw new Error("jrep: a cached layout is damaged; run with --clear-cache");
      this.decoded = d;
    }
    return this.decoded;
  }
}

export function decodeLayout(b: Uint8Array | null | undefined, srcLen: number, arena?: Arena): Layout | null {
  if (!b || b.length === 0 || b[0] !== MAGIC) return null;
  const n = b.length;
  let pos = 1, x = 0, shift = 1, c = 0;
  for (;;) {
    if (pos >= n) return null;
    c = b[pos++];
    x += (c & 0x7f) * shift;
    if (c < 0x80) break;
    shift *= 128;
  }
  const count = x;
  if (pos + 12 * count > n) return null;
  const hs = arena ? arena.float64(2 * count) : new Float64Array(2 * count);
  for (let i = 0; i < count; i++, pos += 12) {
    hs[2 * i] = u48(b, pos);
    hs[2 * i + 1] = u48(b, pos + 6);
  }
  return new StoredLayout(count, hs, b, pos, srcLen);
}

function decodeVarints(b: Uint8Array, pos: number, count: number, srcLen: number): Int32Array | null {
  const n = b.length;
  const ints = new Int32Array(6 * count);
  let x = 0, shift = 1, c = 0;
  let prevStart = 0, prevOff = 0;
  for (let i = 0; i < count; i++) {
    let x0 = 0, x1 = 0, x2 = 0, x3 = 0, x4 = 0;
    if (pos + 5 <= n && b[pos] < 0x80 && b[pos + 1] < 0x80 && b[pos + 2] < 0x80 && b[pos + 3] < 0x80 && b[pos + 4] < 0x80) {
      x0 = b[pos]; x1 = b[pos + 1]; x2 = b[pos + 2]; x3 = b[pos + 3]; x4 = b[pos + 4];
      pos += 5;
    } else {
      for (let k = 0; k < 5; k++) {
        x = 0;
        shift = 1;
        for (;;) {
          if (pos >= n) return null;
          c = b[pos++];
          x += (c & 0x7f) * shift;
          if (c < 0x80) break;
          shift *= 128;
        }
        if (k === 0) x0 = x;
        else if (k === 1) x1 = x;
        else if (k === 2) x2 = x;
        else if (k === 3) x3 = x;
        else x4 = x;
      }
    }
    const v0 = x0 % 2 === 0 ? x0 / 2 : -(x0 + 1) / 2;
    const v1 = x1 % 2 === 0 ? x1 / 2 : -(x1 + 1) / 2;
    const v2 = x2 % 2 === 0 ? x2 / 2 : -(x2 + 1) / 2;
    if (x4 > n - pos) return null;
    const start = prevStart + v0;
    const off = prevOff + v2;
    if (off < 0 || off > srcLen || x3 > srcLen - off) return null;
    const k = 6 * i;
    ints[k + START] = start;
    ints[k + END] = start + v1;
    ints[k + OFFSET] = off;
    ints[k + LEN] = x3;
    ints[k + SIG_START] = pos;
    ints[k + SIG_END] = pos + x4;
    pos += x4;
    prevStart = start;
    prevOff = off;
  }
  return pos === n ? ints : null;
}
