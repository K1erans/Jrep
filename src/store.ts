type FS = typeof import("./fsx.ts");

export interface FileRecord {
  size: number;
  mtime: number;
  k1: number;
  k2: number;
  day: number;
}

const DAY_MS = 86_400_000;
export const today = () => Math.floor(Date.now() / DAY_MS);
const staleDays = 30;
const touchDays = 7;

const LAYOUT_MAGIC = 0x4c535452;
const ANSWER_MAGIC = 0x41535452;
const REC_LAYOUT = 1, REC_FILE = 2;

let fsx: FS | undefined;
async function writer(): Promise<FS> {
  return (fsx ??= await import("./fsx.ts"));
}

export function cacheDir(): string {
  const d = process.env.JREP_CACHE_DIR;
  if (d) return d;
  const base = process.env.XDG_CACHE_HOME || (process.env.HOME ?? "/") + (process.platform === "darwin" ? "/Library/Caches" : "/.cache");
  return base + "/jrep";
}

export function storePath(dir: string, root: string): string {
  return `${dir}/${new Bun.CryptoHasher("sha256").update(root).digest("hex")}.ts`;
}

export async function clear(path: string): Promise<void> {
  // SAFETY: node:fs is Node's fs module.
  const fs = require("node:fs") as typeof import("node:fs");
  fs.rmSync(path, { recursive: true, force: true });
}

const NOTHING = 4503599627370495;

async function readOrEmpty(path: string): Promise<Uint8Array> {
  const f = Bun.file(path);
  if (f.lastModified === NOTHING || f.size === 0) return new Uint8Array(0);
  try {
    return Bun.mmap(path, { shared: false });
  } catch {
    try {
      return await f.bytes();
    } catch {
      return new Uint8Array(0);
    }
  }
}

export class Answers {
  constructor(
    private sorted: Float64Array,
    private nSorted: number,
    private tail: Map<number, number[]>,
  ) {}

  get sortedSize(): number {
    return this.nSorted;
  }

  get tailSize(): number {
    let n = 0;
    for (const v of this.tail.values()) n += v.length / 3;
    return n;
  }

  get size(): number {
    let n = this.nSorted;
    for (const v of this.tail.values()) n += v.length / 3;
    return n;
  }

  private touchBefore = today() - touchDays;
  stale = false;

  find(c1: number, c2: number): number {
    const s = this.sorted;
    let lo = 0, hi = this.nSorted;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const k = s[mid * 4];
      if (k < c1 || (k === c1 && s[mid * 4 + 1] < c2)) lo = mid + 1;
      else hi = mid;
    }
    if (lo < this.nSorted && s[lo * 4] === c1 && s[lo * 4 + 1] === c2) {
      this.stale = s[lo * 4 + 3] < this.touchBefore;
      return s[lo * 4 + 2];
    }
    const t = this.tail.get(c1);
    if (t) {
      for (let i = 0; i < t.length; i += 3) {
        if (t[i] === c2) {
          this.stale = t[i + 2] < this.touchBefore;
          return t[i + 1];
        }
      }
    }
    return NaN;
  }

  get(c1: number, c2: number): [number, boolean] | undefined {
    const v = this.find(c1, c2);
    return Number.isNaN(v) ? undefined : [v, this.stale];
  }
}

function parseAnswers(b: Uint8Array): Answers {
  if (b.length < 8 || b.byteOffset % 8 !== 0) return new Answers(new Float64Array(0), 0, new Map());
  const head = new Uint32Array(b.buffer, b.byteOffset, 2);
  if (head[0] !== ANSWER_MAGIC) return new Answers(new Float64Array(0), 0, new Map());
  const n = Math.floor((b.length - 8) / 32);
  const recs = new Float64Array(b.buffer, b.byteOffset + 8, n * 4);
  const nSorted = Math.min(head[1], n);
  const tail = new Map<number, number[]>();
  for (let i = nSorted; i < n; i++) {
    const c1 = recs[i * 4];
    const list = tail.get(c1);
    if (list) {
      let dup = false;
      for (let j = 0; j < list.length; j += 3) if (list[j] === recs[i * 4 + 1]) dup = true;
      if (!dup) list.push(recs[i * 4 + 1], recs[i * 4 + 2], recs[i * 4 + 3]);
    } else tail.set(c1, [recs[i * 4 + 1], recs[i * 4 + 2], recs[i * 4 + 3]]);
  }
  return new Answers(recs, nSorted, tail);
}

function hex48(n: number): string {
  return n.toString(16).padStart(12, "0");
}

export class Store {
  private files = new Map<string, FileRecord>();
  private layouts = new Map<number, { k2: number; at: number; end: number; day: number }>();
  private log: Uint8Array = new Uint8Array(0);
  private logBytes = 0;
  private liveBytes = 0;

  private constructor(readonly path: string) {}

  static async open(path: string): Promise<Store> {
    const s = new Store(path);
    s.log = await readOrEmpty(path + "/layouts.log");
    s.parseLog();
    return s;
  }

  private parseLog(): void {
    const b = this.log;
    if (b.length < 8) return;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (dv.getUint32(0, true) !== LAYOUT_MAGIC) return;
    let at = 8;
    const dec = new TextDecoder();
    while (at + 5 <= b.length) {
      const len = dv.getUint32(at, true);
      if (len < 5 || at + len > b.length) break;
      const type = b[at + 4];
      if (type === REC_LAYOUT && len >= 5 + 18) {
        const k1 = dv.getFloat64(at + 5, true), k2 = dv.getFloat64(at + 13, true);
        const day = dv.getUint16(at + 21, true);
        const prev = this.layouts.get(k1);
        if (prev) this.liveBytes -= prev.end - prev.at + 23;
        this.layouts.set(k1, { k2, at: at + 23, end: at + len, day });
        this.liveBytes += len;
      } else if (type === REC_FILE && len >= 5 + 34) {
        const k1 = dv.getFloat64(at + 5, true), k2 = dv.getFloat64(at + 13, true);
        const size = dv.getFloat64(at + 21, true), mtime = dv.getFloat64(at + 29, true);
        const day = dv.getUint16(at + 37, true);
        const path = dec.decode(b.subarray(at + 39, at + len));
        if (this.files.has(path)) this.liveBytes -= 39 + Buffer.byteLength(path);
        this.files.set(path, { size, mtime, k1, k2, day });
        this.liveBytes += len;
      }
      at += len;
    }
    this.logBytes = at;
  }

  fileKey(path: string, size: number, mtime: number): FileRecord | undefined {
    const r = this.files.get(path);
    return r && r.size === size && r.mtime === mtime ? r : undefined;
  }

  layout(k1: number, k2: number): [Uint8Array, boolean] | null {
    const r = this.layouts.get(k1);
    if (!r || r.k2 !== k2) return null;
    return [this.log.subarray(r.at, r.end), today() - r.day > touchDays];
  }

  async answers(q: number): Promise<Answers> {
    return parseAnswers(await readOrEmpty(`${this.path}/answers/${hex48(q)}.bin`));
  }

  private pendingLog: Uint8Array[] = [];

  addLayout(k1: number, k2: number, layout: Uint8Array): void {
    const rec = new Uint8Array(23 + layout.length);
    const dv = new DataView(rec.buffer);
    dv.setUint32(0, rec.length, true);
    rec[4] = REC_LAYOUT;
    dv.setFloat64(5, k1, true);
    dv.setFloat64(13, k2, true);
    dv.setUint16(21, today(), true);
    rec.set(layout, 23);
    this.pendingLog.push(rec);
  }

  addFile(path: string, size: number, mtime: number, k1: number, k2: number): void {
    const p = Buffer.from(path);
    const rec = new Uint8Array(39 + p.length);
    const dv = new DataView(rec.buffer);
    dv.setUint32(0, rec.length, true);
    rec[4] = REC_FILE;
    dv.setFloat64(5, k1, true);
    dv.setFloat64(13, k2, true);
    dv.setFloat64(21, size, true);
    dv.setFloat64(29, mtime, true);
    dv.setUint16(37, today(), true);
    rec.set(p, 39);
    this.pendingLog.push(rec);
  }

  touchLayout(k1: number, k2: number): void {
    const l = this.layout(k1, k2);
    if (l) this.addLayout(k1, k2, l[0].slice());
  }

  async flush(): Promise<void> {
    if (!this.pendingLog.length) return;
    const fs = await writer();
    fs.mkdirAll(this.path);
    let total = 0;
    for (const r of this.pendingLog) total += r.length;
    const fresh = this.logBytes === 0;
    const buf = new Uint8Array(total + (fresh ? 8 : 0));
    let at = 0;
    if (fresh) {
      new DataView(buf.buffer).setUint32(0, LAYOUT_MAGIC, true);
      at = 8;
    }
    for (const r of this.pendingLog) {
      buf.set(r, at);
      at += r.length;
    }
    this.pendingLog = [];
    const logPath = this.path + "/layouts.log";
    if (this.logBytes > 4 << 20 && this.liveBytes * 2 < this.logBytes) await this.compact(fs, logPath, buf.subarray(fresh ? 8 : 0));
    else fs.appendFile(logPath, buf, fresh);
  }

  private async compact(fs: FS, logPath: string, extra: Uint8Array): Promise<void> {
    const keep: Uint8Array[] = [];
    const head = new Uint8Array(8);
    new DataView(head.buffer).setUint32(0, LAYOUT_MAGIC, true);
    keep.push(head);
    const cutoff = today() - staleDays;
    for (const [k1, r] of this.layouts) {
      if (r.day < cutoff) continue;
      const rec = new Uint8Array(23 + (r.end - r.at));
      const dv = new DataView(rec.buffer);
      dv.setUint32(0, rec.length, true);
      rec[4] = REC_LAYOUT;
      dv.setFloat64(5, k1, true);
      dv.setFloat64(13, r.k2, true);
      dv.setUint16(21, r.day, true);
      rec.set(this.log.subarray(r.at, r.end), 23);
      keep.push(rec);
    }
    for (const [path, r] of this.files) {
      if (r.day < cutoff) continue;
      const p = Buffer.from(path);
      const rec = new Uint8Array(39 + p.length);
      const dv = new DataView(rec.buffer);
      dv.setUint32(0, rec.length, true);
      rec[4] = REC_FILE;
      dv.setFloat64(5, r.k1, true);
      dv.setFloat64(13, r.k2, true);
      dv.setFloat64(21, r.size, true);
      dv.setFloat64(29, r.mtime, true);
      dv.setUint16(37, r.day, true);
      rec.set(p, 39);
      keep.push(rec);
    }
    keep.push(extra);
    fs.replaceFile(logPath, Buffer.concat(keep));
  }

  async putAnswers(q: number[], c1: number[], c2: number[], noul: number[]): Promise<void> {
    const byQ = new Map<number, number[]>();
    for (let i = 0; i < q.length; i++) {
      let l = byQ.get(q[i]);
      if (!l) byQ.set(q[i], (l = []));
      l.push(i);
    }
    const fs = await writer();
    fs.mkdirAll(this.path + "/answers");
    const d = today();
    for (const [qk, idx] of byQ) {
      const recs = new Float64Array(idx.length * 4);
      idx.forEach((i, j) => {
        recs[j * 4] = c1[i];
        recs[j * 4 + 1] = c2[i];
        recs[j * 4 + 2] = noul[i];
        recs[j * 4 + 3] = d;
      });
      fs.appendLocked(`${this.path}/answers/${hex48(qk)}.bin`, new Uint8Array(recs.buffer), ANSWER_MAGIC);
    }
  }

  async touchAnswers(rows: [number, number, number, number][]): Promise<void> {
    if (!rows.length) return;
    const q: number[] = [], c1: number[] = [], c2: number[] = [], v: number[] = [];
    for (const [a, b, c, n] of rows) {
      q.push(a);
      c1.push(b);
      c2.push(c);
      v.push(n);
    }
    await this.putAnswers(q, c1, c2, v);
  }

  async mergeAnswers(qk: number): Promise<void> {
    const fs = await writer();
    fs.mergeLocked(`${this.path}/answers/${hex48(qk)}.bin`, ANSWER_MAGIC, today() - staleDays);
  }
}
