import { VERSION, defaultOptions, split } from "./chunk.ts";
import { Arena, decodeLayout, encodeLayout, layoutOf, u48, type Layout } from "./layout.ts";
import type { Store } from "./store.ts";
import { encoder, errText } from "./text.ts";
import { trace } from "./trace.ts";
import type { Parser } from "./tsasm.ts";

type FSX = typeof import("./fsx.ts");

export interface Item {
  path: string;
  rel: string;
  read: boolean;
}

export interface LoadConfig {
  readCache: boolean;
  maxFileSize: number;
  keepAll: boolean;
}

export interface Loaded {
  status: 0 | 1 | 2 | 3;
  size: number;
  err?: string;
  src?: Uint8Array;
  layout?: Layout;
  k1?: number;
  k2?: number;
  fresh?: Uint8Array;
  layoutStale?: boolean;
  keys?: Float64Array;
  mtime?: number;
}

const sniffLen = 8 << 10;

let fsxMod: FSX | undefined;
// SAFETY: require() of a module in this package returns that module's exports.
const fsx = (): FSX => (fsxMod ??= require("./fsx.ts") as FSX);

export const MISSING = 0, NOT_TEXT = 1, UNREADABLE = 2, TEXT = 3;

function le64(b: Uint8Array, at: number, n: number): void {
  for (let i = 0; i < 8; i++) {
    b[at + i] = n % 256;
    n = Math.floor(n / 256);
  }
}

const versionBytes = encoder.encode(`${VERSION} ${JSON.stringify(defaultOptions)}`);

const digest = new Uint8Array(64);

function baseName(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}

export function layoutKey(path: string, src: Uint8Array): [number, number] {
  const base = encoder.encode(baseName(path));
  const head = new Uint8Array(8 + versionBytes.length + 8 + base.length + 8);
  le64(head, 0, versionBytes.length);
  head.set(versionBytes, 8);
  le64(head, 8 + versionBytes.length, base.length);
  head.set(base, 16 + versionBytes.length);
  le64(head, 16 + versionBytes.length + base.length, src.length);
  const h = new Bun.CryptoHasher("sha256");
  h.update(head);
  h.update(src);
  h.digest(digest);
  return [u48(digest, 0), u48(digest, 6)];
}

const MASK48 = 0xffffffffffffn;

export function pathHash(rel: string): [number, number] {
  return [Number(BigInt(Bun.hash.wyhash(rel, 0x6a72n)) & MASK48), Number(BigInt(Bun.hash.wyhash(rel, 0x6570n)) & MASK48)];
}

export function xor48(a: number, b: number): number {
  const ah = Math.floor(a / 0x100000000), bh = Math.floor(b / 0x100000000);
  return ((ah ^ bh) & 0xffff) * 0x100000000 + (((a >>> 0) ^ (b >>> 0)) >>> 0);
}

function copy(b: Uint8Array): Uint8Array {
  const out = Buffer.allocUnsafeSlow(b.length);
  out.set(b);
  return out;
}

const cwd = process.cwd();

export function absPath(p: string): string {
  return p.charCodeAt(0) === 47 ? p : `${cwd}/${p}`;
}

export function settled(mtime: number): boolean {
  return Date.now() - mtime > 2000;
}

export class Loader {
  private parser: Parser | null | undefined;
  private scratch: Uint8Array | null = null;

  constructor(
    private cfg: LoadConfig,
    private store: Store | null = null,
    private arena: Arena | undefined = undefined,
  ) {}

  private tsasm(): Parser | null {
    if (this.parser === undefined) {
      try {
        trace("tsasm load");
        // SAFETY: require() of a module in this package returns that module's exports.
        const { Parser } = require("./tsasm.ts") as typeof import("./tsasm.ts");
        this.parser = new Parser(this.arena ? 1 << 20 : 32 << 20);
        trace("tsasm parser");
      } catch {
        this.parser = null;
      }
    }
    return this.parser;
  }

  load(item: Item): Loaded {
    if (item.read && this.store && this.cfg.readCache) {
      const f = this.unchanged(item);
      if (f) return f;
    }
    return this.read(item);
  }

  unchanged(item: Item): Loaded | null {
    const bf = Bun.file(item.path);
    const size = bf.size;
    const max = this.cfg.maxFileSize;
    if (max > 0 && size > max) return null;
    const rec = this.store!.fileKey(absPath(item.path), size, bf.lastModified);
    if (!rec) return null;
    const hit = this.store!.layout(rec.k1, rec.k2);
    if (!hit) return null;
    const layout = decodeLayout(hit[0], size, this.arena);
    if (!layout) return null;
    const f: Loaded = { status: TEXT, size, k1: rec.k1, k2: rec.k2 };
    if (hit[1]) f.layoutStale = true;
    if (this.cfg.keepAll) {
      try {
        f.src = fsx().readAll(item.path);
      } catch {
        return null;
      }
      if (f.src.length !== size) return null;
    }
    return this.keyed(f, layout, item.rel);
  }

  read(item: Item): Loaded {
    const fs = fsx();
    const o = fs.openFile(item.path);
    if (o.fd < 0) {
      if (o.code === "ENOENT") return { status: MISSING, size: 0 };
      try {
        if (!fs.stat(item.path).isFile) return { status: NOT_TEXT, size: 0 };
      } catch {}
      return { status: UNREADABLE, size: 0, err: `open ${item.path}: ${o.code === "EACCES" ? "permission denied" : o.code.toLowerCase()}` };
    }
    this.scratch ??= Buffer.allocUnsafeSlow(256 << 10);
    let src: Uint8Array;
    const size = o.size;
    let mtime: number | undefined;
    try {
      if (!o.isFile) return { status: NOT_TEXT, size: 0 };
      const max = this.cfg.maxFileSize;
      if (!item.read || (max > 0 && size > max)) {
        const n = size === 0 ? 0 : fs.readInto(o.fd, this.scratch, 0, Math.min(sniffLen, size));
        if (this.scratch.subarray(0, n).indexOf(0) >= 0) return { status: NOT_TEXT, size };
        return { status: TEXT, size };
      }
      if (o.ident) mtime = o.ident.mtS * 1000 + Math.floor(o.ident.mtN / 1e6);
      src = fs.readFd(o.fd, size, this.scratch);
      if (src.buffer !== this.scratch.buffer && src.length > this.scratch.length) this.scratch = Buffer.allocUnsafeSlow(src.length * 2);
    } catch (e) {
      return { status: UNREADABLE, size: 0, err: errText(e) };
    } finally {
      fs.closeFd(o.fd);
    }
    if (src.subarray(0, Math.min(src.length, sniffLen)).indexOf(0) >= 0) return { status: NOT_TEXT, size };
    const f: Loaded = { status: TEXT, size };
    if (mtime !== undefined && src.length === size) f.mtime = mtime;
    [f.k1, f.k2] = layoutKey(item.path, src);
    let layout: Layout | null = null;
    if (this.store && this.cfg.readCache) {
      const hit = this.store.layout(f.k1, f.k2);
      if (hit) {
        layout = decodeLayout(hit[0], src.length, this.arena);
        if (layout && hit[1]) f.layoutStale = true;
      }
    }
    if (!layout) {
      layout = layoutOf(split(item.path, src, this.tsasm()), src);
      f.fresh = encodeLayout(layout);
      f.src = copy(src);
    } else if (this.cfg.keepAll) f.src = copy(src);
    return this.keyed(f, layout, item.rel);
  }

  private keyed(f: Loaded, layout: Layout, rel: string): Loaded {
    f.layout = layout;
    const [p1, p2] = pathHash(rel);
    const n = layout.count;
    const keys = this.arena ? this.arena.float64(2 * n) : new Float64Array(2 * n);
    const hs = layout.hs;
    for (let i = 0; i < 2 * n; i += 2) {
      keys[i] = xor48(hs[i], p1);
      keys[i + 1] = xor48(hs[i + 1], p2);
    }
    f.keys = keys;
    return f;
  }

  close(): void {
    this.parser?.close();
  }
}

export function transferables(f: Loaded, out: Set<ArrayBuffer>): void {
  const add = (v: ArrayBufferView | null | undefined) => {
    if (v && v.buffer instanceof ArrayBuffer && v.byteLength && v.byteOffset === 0 && v.byteLength === v.buffer.byteLength) out.add(v.buffer);
  };
  add(f.src);
  add(f.fresh);
  add(f.keys);
  if (f.layout) {
    add(f.layout.ints);
    add(f.layout.hs);
    add(f.layout.sigBytes);
  }
}
