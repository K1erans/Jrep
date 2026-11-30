import { isBlank as blank, runeAt, trimSpace } from "./text.ts";
import type { Nodes, Parser } from "./tsasm.ts";

export interface Chunk {
  start: number;
  end: number;
  signature: string;
  offset: number;
  len: number;
}

export interface Options {
  minLines: number;
  maxLines: number;
  maxBytes: number;
}

interface Piece {
  start: number;
  end: number;
  lo: number;
  hi: number;
  sig: string;
  rank: number;
}

interface Candidate {
  row: number;
  sig: string;
  rank: number;
  comment: boolean;
}

let detectMod: typeof import("./detect.ts") | undefined;
let tsasmMod: typeof import("./tsasm.ts") | undefined;

export const defaultOptions: Options = { minLines: 10, maxLines: 300, maxBytes: 48 << 10 };

export const VERSION = "ts-chunks 2 tsasm-68e2f3d";

const maxSignature = 100;

const RANK_SKIP = 0;
const RANK_OTHER = 1;
const RANK_DEF = 2;

function lineStarts(bytes: Uint8Array): Int32Array {
  const src = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const n = src.length;
  let cap = (n >> 5) + 2;
  let starts = new Int32Array(cap);
  let len = 1;
  let pos = 0;
  for (;;) {
    const idx = src.indexOf(10, pos);
    let next: number;
    let done = false;
    if (idx < 0) {
      next = n + 1;
      done = true;
    } else {
      next = idx + 1;
      if (next === n) done = true;
    }
    if (len === cap) {
      cap *= 2;
      const grown = new Int32Array(cap);
      grown.set(starts);
      starts = grown;
    }
    starts[len++] = next;
    if (done) break;
    pos = next;
  }
  return starts.subarray(0, len);
}

const symbolInfo = new WeakMap<string[], Int8Array>();

function infoFor(symbols: string[]): Int8Array {
  let info = symbolInfo.get(symbols);
  if (!info) {
    info = new Int8Array(symbols.length * 3);
    for (let s = 0; s < symbols.length; s++) {
      info[3 * s] = kindOf(symbols[s], false);
      info[3 * s + 1] = kindOf(symbols[s], true);
      info[3 * s + 2] = symbols[s].includes("comment") ? 1 : 0;
    }
    symbolInfo.set(symbols, info);
  }
  return info;
}

class Tree {
  readonly info: Int8Array;
  constructor(
    readonly nodes: Nodes,
    readonly symbols: string[],
    readonly starts: Int32Array,
  ) {
    this.info = infoFor(symbols);
  }

  symbol(i: number): number {
    return this.nodes.u16[i * 8];
  }
  named(i: number): boolean {
    return this.nodes.u8[i * 16 + 2] !== 0;
  }
  children(i: number, namedOnly: boolean): number[] {
    const out: number[] = [];
    const n = this.nodes.count;
    const parent = this.nodes.i32;
    const u8 = this.nodes.u8;
    for (let c = i + 1; c < n; c++) {
      const p = parent[c * 4 + 3];
      if (p < i) break;
      if (p === i && (!namedOnly || u8[c * 16 + 2] !== 0)) out.push(c);
    }
    return out;
  }
  hasNamedChild(i: number): boolean {
    const n = this.nodes.count;
    const parent = this.nodes.i32;
    const u8 = this.nodes.u8;
    for (let c = i + 1; c < n; c++) {
      const p = parent[c * 4 + 3];
      if (p < i) return false;
      if (p === i && u8[c * 16 + 2] !== 0) return true;
    }
    return false;
  }
  row(b: number): number {
    const lines = this.starts;
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid] <= b) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }
  startRow(i: number): number {
    return this.row(this.nodes.u32[i * 4 + 1]);
  }
  endRow(i: number): number {
    return this.row(this.nodes.u32[i * 4 + 2]);
  }
}

const skipWords = ["comment", "import", "package", "include", "using", "use_declaration", "shebang", "extern_crate"];
const defWords = ["function", "method", "class", "struct", "interface", "enum", "trait", "impl", "module", "namespace", "def", "constructor", "protocol", "object", "macro", "record"];
const topDefWords = ["type", "declaration"];

function kindOf(typ: string, nested: boolean): number {
  switch (typ) {
    case "function_declaration":
    case "method_declaration":
      return RANK_DEF;
    case "comment":
    case "import_declaration":
    case "package_clause":
      return RANK_SKIP;
    case "const_declaration":
    case "type_declaration":
    case "var_declaration":
      return nested ? RANK_OTHER : RANK_DEF;
  }
  if (skipWords.some((w) => typ.includes(w))) return RANK_SKIP;
  if (typ.endsWith("identifier")) return RANK_OTHER;
  if (defWords.some((w) => typ.includes(w)) || (!nested && topDefWords.some((w) => typ.includes(w)))) return RANK_DEF;
  return RANK_OTHER;
}

declare global {
  interface Buffer {
    utf8Slice(start: number, end: number): string;
  }
}

class Splitter {
  constructor(
    readonly src: Uint8Array,
    readonly starts: Int32Array,
    readonly nLines: number,
    readonly opts: Options,
  ) {}

  lineStart(r: number): number {
    return this.starts[r];
  }
  lineEnd(r: number): number {
    return this.starts[r + 1] - 1;
  }
  lineLen(r: number): number {
    return this.starts[r + 1] - 1 - this.starts[r];
  }
  rowBytes(start: number, end: number): number {
    if (end < start) return 0;
    return this.starts[end + 1] - 1 - this.starts[start];
  }
  tooBig(start: number, end: number): boolean {
    return end - start + 1 > this.opts.maxLines || this.rowBytes(start, end) > this.opts.maxBytes;
  }
  blankLine(r: number): boolean {
    return blank(this.src, this.starts[r], this.starts[r + 1] - 1);
  }

  treePieces(tree: Tree): Piece[] | null {
    const cands = attachComments(this.candidates(tree, 0, ""));
    const pieces: Piece[] = [];
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      const start = i === 0 ? 0 : c.row;
      const end = i + 1 < cands.length ? cands[i + 1].row - 1 : this.nLines - 1;
      pieces.push({ start, end, lo: 0, hi: 0, sig: c.sig, rank: c.rank });
    }
    return pieces.length ? pieces : null;
  }

  candidates(tree: Tree, node: number, enclosing: string): Candidate[] {
    const out: Candidate[] = [];
    for (const c of tree.children(node, true)) for (const x of this.nodeCandidates(tree, c, enclosing)) out.push(x);
    return firstPerRow(out);
  }

  nodeCandidates(tree: Tree, node: number, enclosing: string): Candidate[] {
    const sym = tree.symbol(node);
    const start = tree.startRow(node);
    let end = tree.endRow(node);
    if (end >= this.nLines) end = this.nLines - 1;
    const info = tree.info;
    const c = this.leafOf(info[3 * sym + (enclosing !== "" ? 1 : 0)], info[3 * sym + 2] === 1, start, end, enclosing);
    if (this.tooBig(start, end) && tree.hasNamedChild(node)) {
      const body: Candidate[] = [];
      for (const ic of this.candidates(tree, node, c.sig)) if (ic.row > start || ic.rank === RANK_DEF) body.push(ic);
      if (body.length) {
        body[0].row = start;
        if (c.rank === RANK_DEF) {
          body[0].sig = c.sig;
          body[0].rank = c.rank;
        }
        return body;
      }
    }
    return [c];
  }

  leafOf(rank: number, comment: boolean, start: number, end: number, enclosing: string): Candidate {
    const c: Candidate = { row: start, sig: enclosing, rank, comment };
    if (c.rank === RANK_DEF || enclosing === "") c.sig = this.signature(start, end);
    if (c.rank !== RANK_DEF && enclosing !== "") c.rank = RANK_OTHER;
    return c;
  }

  fallbackPieces(): Piece[] {
    const pieces: Piece[] = [];
    let start = 0;
    const n = this.nLines;
    const src = this.src;
    for (let r = 1; r < n; r++) {
      const ls = this.lineStart(r), le = this.lineEnd(r);
      if (blank(src, ls, le) || indented(src, ls, le) || closer(src, ls, le)) continue;
      const ps = this.lineStart(r - 1), pe = this.lineEnd(r - 1);
      const [a, b] = trimSpace(src, ps, pe);
      if (a === b || (!indented(src, ps, pe) && closerTrimmed(src, a, b))) {
        pieces.push({ start, end: r - 1, lo: 0, hi: 0, sig: this.signature(start, r - 1), rank: RANK_OTHER });
        start = r;
      }
    }
    pieces.push({ start, end: n - 1, lo: 0, hi: 0, sig: this.signature(start, n - 1), rank: RANK_OTHER });
    return pieces;
  }

  signature(start: number, end: number): string {
    const src = this.src;
    let fa = -1, fb = -1;
    for (let r = start; r <= end && r < this.nLines; r++) {
      const [a, b] = trimSpace(src, this.lineStart(r), this.lineEnd(r));
      if (a === b) continue;
      if (fa < 0) {
        fa = a;
        fb = b;
      }
      if (!looksLikeComment(src, a, b)) {
        fa = a;
        fb = b;
        break;
      }
    }
    if (fa < 0) return "";
    if (fb > fa && src[fb - 1] === 0x7b) fb--;
    [fa, fb] = trimSpace(src, fa, fb);
    if (fb - fa > maxSignature) {
      let n = 0, cut = 0;
      for (let i = fa; i < fb; ) {
        if (n === maxSignature - 1) cut = i;
        if (n === maxSignature) return this.text(fa, cut) + "…";
        n++;
        i += src[i] < 0x80 ? 1 : runeAt(src, i, fb).n;
      }
    }
    return this.text(fa, fb);
  }

  private buf: Buffer | undefined;
  text(a: number, b: number): string {
    this.buf ??= Buffer.from(this.src.buffer, this.src.byteOffset, this.src.length);
    return this.buf.utf8Slice(a, b);
  }

  limit(pieces: Piece[]): Piece[] {
    const out: Piece[] = [];
    const maxBytes = this.opts.maxBytes;
    for (const p of pieces) {
      if (!this.tooBig(p.start, p.end)) {
        out.push(p);
        continue;
      }
      let start = p.start;
      for (let r = p.start; r <= p.end; r++) {
        if (this.lineLen(r) > maxBytes) {
          if (r > start) out.push(sub(p, start, r - 1));
          for (const s of this.segments(p, r)) out.push(s);
          start = r + 1;
          continue;
        }
        if (r > start && this.tooBig(start, r)) {
          let cut = r - 1;
          for (let b = r - 1; b > start + Math.trunc((r - start) / 2); b--) {
            if (this.blankLine(b)) {
              cut = b;
              break;
            }
          }
          out.push(sub(p, start, cut));
          start = cut + 1;
        }
      }
      if (start <= p.end) out.push(sub(p, start, p.end));
    }
    return out;
  }

  segments(p: Piece, row: number): Piece[] {
    const out: Piece[] = [];
    const src = this.src;
    const base = this.lineStart(row);
    const len = this.lineLen(row);
    for (let lo = 0; lo < len; ) {
      let hi = Math.min(lo + this.opts.maxBytes, len);
      while (hi < len && hi > lo && (src[base + hi] & 0xc0) === 0x80) hi--;
      if (hi <= lo) hi = lo + runeAt(src, base + lo, base + len).n;
      out.push({ start: row, end: row, lo, hi, sig: p.sig, rank: p.rank });
      lo = hi;
    }
    return out;
  }

  merge(pieces: Piece[]): [number, number][] {
    const groups: [number, number][] = [];
    const fits = (g: [number, number], p: Piece) => pieces[g[0]].hi === 0 && p.hi === 0 && !this.tooBig(pieces[g[0]].start, p.end);
    const short = (g: [number, number]) => {
      if (pieces[g[1] - 1].end - pieces[g[0]].start + 1 < this.opts.minLines) return true;
      for (let i = g[0]; i < g[1]; i++) if (pieces[i].rank !== RANK_SKIP) return false;
      return true;
    };
    for (let i = 0; i < pieces.length; i++) {
      const last = groups[groups.length - 1];
      if (last && short(last) && fits(last, pieces[i])) {
        last[1] = i + 1;
        continue;
      }
      groups.push([i, i + 1]);
    }
    const n = groups.length;
    if (n > 1 && short(groups[n - 1]) && fits(groups[n - 2], pieces[groups[n - 1][1] - 1])) {
      groups[n - 2][1] = groups[n - 1][1];
      groups.pop();
    }
    return groups;
  }

  emit(pieces: Piece[], groups: [number, number][]): Chunk[] {
    const out: Chunk[] = [];
    for (const [lo, hi] of groups) {
      const sig = groupSignature(pieces, lo, hi);
      const first = pieces[lo];
      if (first.hi > 0) {
        out.push({ start: first.start + 1, end: first.start + 1, signature: sig, offset: this.starts[first.start] + first.lo, len: first.hi - first.lo });
        continue;
      }
      let start = first.start, end = pieces[hi - 1].end;
      while (start <= end && this.blankLine(start)) start++;
      while (end >= start && this.blankLine(end)) end--;
      if (start > end) continue;
      const offset = this.starts[start];
      out.push({ start: start + 1, end: end + 1, signature: sig, offset, len: this.starts[end] + this.lineLen(end) - offset });
    }
    return out;
  }
}

function sub(p: Piece, start: number, end: number): Piece {
  return { start, end, lo: 0, hi: 0, sig: p.sig, rank: p.rank };
}

function firstPerRow(cands: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  for (const c of cands) {
    if (out.length && c.row <= out[out.length - 1].row) continue;
    out.push(c);
  }
  return out;
}

function attachComments(cands: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  let run = -1;
  for (const c of cands) {
    if (c.comment) {
      if (run < 0) run = out.length;
      out.push(c);
      continue;
    }
    if (run >= 0) {
      c.row = out[run].row;
      out.length = run;
      run = -1;
    }
    out.push(c);
  }
  return out;
}

function indented(src: Uint8Array, start: number, end: number): boolean {
  return end > start && (src[start] === 0x20 || src[start] === 0x09);
}

function closer(src: Uint8Array, start: number, end: number): boolean {
  const [a, b] = trimSpace(src, start, end);
  return closerTrimmed(src, a, b);
}

function closerTrimmed(src: Uint8Array, a: number, b: number): boolean {
  if (b === a) return false;
  const c = src[a];
  if (c === 0x7d || c === 0x29 || c === 0x5d) return true;
  return b - a >= 3 && src[a] === 0x65 && src[a + 1] === 0x6e && src[a + 2] === 0x64 && (b - a === 3 || src[a + 3] === 0x20);
}

function looksLikeComment(src: Uint8Array, a: number, b: number): boolean {
  if (b === a) return false;
  const c = src[a];
  switch (c) {
    case 0x23:
    case 0x2a:
    case 0x3b:
    case 0x40:
      return true;
    case 0x2f:
      return b - a >= 2 && (src[a + 1] === 0x2f || src[a + 1] === 0x2a);
    case 0x2d:
      return b - a >= 2 && src[a + 1] === 0x2d;
    case 0x3c:
      return b - a >= 4 && src[a + 1] === 0x21 && src[a + 2] === 0x2d && src[a + 3] === 0x2d;
    case 0x22:
      return b - a >= 3 && src[a + 1] === 0x22 && src[a + 2] === 0x22;
  }
  return false;
}

function groupSignature(pieces: Piece[], lo: number, hi: number): string {
  if (hi - lo === 1) return pieces[lo].sig;
  let best = lo;
  for (let i = lo; i < hi; i++) if (pieces[i].rank > pieces[best].rank) best = i;
  const bestSig = pieces[best].sig;
  const seen = new Set<string>();
  let more = 0;
  for (let i = lo; i < hi; i++) {
    const p = pieces[i];
    if (i === best || p.rank !== RANK_DEF || p.sig === bestSig) continue;
    if (!seen.has(p.sig)) {
      seen.add(p.sig);
      more++;
    }
  }
  return more > 0 ? `${bestSig} +${more} more` : bestSig;
}

export function split(filename: string, src: Uint8Array, parser: Parser | null, opts: Options = defaultOptions): Chunk[] {
  if (src.length === 0) return [];
  const starts = lineStarts(src);
  const nLines = starts.length - 1;
  if (nLines === 0) return [];
  const s = new Splitter(src, starts, nLines, opts);
  let pieces: Piece[] | null = null;
  if (parser) {
    // SAFETY: require() of a module in this package returns that module's exports.
    detectMod ??= require("./detect.ts") as typeof import("./detect.ts");
    // SAFETY: require() of a module in this package returns that module's exports.
    tsasmMod ??= require("./tsasm.ts") as typeof import("./tsasm.ts");
    const lang = tsasmMod.lookup(detectMod.detect(filename));
    if (lang) {
      const nodes = parser.parse(lang, src);
      if (nodes) pieces = s.treePieces(new Tree(nodes, lang.symbols, starts));
    }
  }
  if (!pieces) pieces = s.fallbackPieces();
  const limited = s.limit(pieces);
  return s.emit(limited, s.merge(limited));
}

const commentSymbols = new WeakMap<string[], Uint8Array>();

function isCommentType(t: string): boolean {
  return t === "comment" || t.endsWith("_comment") || t.startsWith("comment_");
}

export function stripComments(filename: string, src: Uint8Array, parser: Parser | null): Uint8Array {
  if (src.length === 0) return src;
  if (filename.endsWith(".go")) return stripGoComments(src);
  if (!parser) return src;
  // SAFETY: require() of a module in this package returns that module's exports.
  detectMod ??= require("./detect.ts") as typeof import("./detect.ts");
  // SAFETY: require() of a module in this package returns that module's exports.
  tsasmMod ??= require("./tsasm.ts") as typeof import("./tsasm.ts");
  const lang = tsasmMod.lookup(detectMod.detect(filename));
  if (!lang) return src;
  const nodes = parser.parse(lang, src);
  if (!nodes) return src;
  let isComment = commentSymbols.get(lang.symbols);
  if (!isComment) {
    isComment = Uint8Array.from(lang.symbols, (t) => (isCommentType(t) ? 1 : 0));
    commentSymbols.set(lang.symbols, isComment);
  }
  let out: Uint8Array | null = null;
  for (let i = 0; i < nodes.count; i++) {
    if (!isComment[nodes.u16[i * 8]]) continue;
    const lo = nodes.u32[i * 4 + 1], hi = nodes.u32[i * 4 + 2];
    if (lo >= hi || hi > src.length) continue;
    out ??= src.slice();
    for (let k = lo; k < hi; k++) if (out[k] !== 0x0a && out[k] !== 0x0d) out[k] = 0x20;
  }
  return out ?? src;
}

export function stripGoComments(src: Uint8Array): Uint8Array {
  const n = src.length;
  const spans: number[] = [];
  let i = 0;
  if (n >= 3 && src[0] === 0xef && src[1] === 0xbb && src[2] === 0xbf) i = 3;
  const ok = (c: number) =>
    (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f ||
    c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || "+-*/%&|^<>=!()[]{},;.:~".includes(String.fromCharCode(c));
  while (i < n) {
    const c = src[i];
    if (c === 0x2f && i + 1 < n && src[i + 1] === 0x2f) {
      let e = src.indexOf(0x0a, i);
      if (e < 0) e = n;
      let cr = 0;
      for (let k = i; k < e; k++) {
        if (src[k] === 0x0d) cr++;
        else if (src[k] === 0) return src;
      }
      spans.push(i, e - cr);
      i = e;
      continue;
    }
    if (c === 0x2f && i + 1 < n && src[i + 1] === 0x2a) {
      let e = -1;
      for (let k = i + 2; k + 1 < n; k++) if (src[k] === 0x2a && src[k + 1] === 0x2f) { e = k + 2; break; }
      if (e < 0) return src;
      let cr = 0;
      for (let k = i; k < e; k++) {
        if (src[k] === 0x0d) cr++;
        else if (src[k] === 0) return src;
      }
      spans.push(i, e - cr);
      i = e;
      continue;
    }
    if (c === 0x22 || c === 0x27) {
      let k = i + 1;
      for (;;) {
        if (k >= n || src[k] === 0x0a) return src;
        if (src[k] === 0x5c) {
          k += 2;
          continue;
        }
        if (src[k] === c) break;
        if (src[k] === 0) return src;
        k++;
      }
      i = k + 1;
      continue;
    }
    if (c === 0x60) {
      const e = src.indexOf(0x60, i + 1);
      if (e < 0) return src;
      for (let k = i + 1; k < e; k++) if (src[k] === 0) return src;
      i = e + 1;
      continue;
    }
    if (c < 0x80) {
      if (!ok(c)) return src;
      i++;
      continue;
    }
    const r = runeAt(src, i, n);
    if (r.r === 0xfffd && r.n === 1) return src;
    if (r.r === 0xfeff) return src;
    i += r.n;
  }
  if (spans.length === 0) return src;
  const out = src.slice();
  for (let k = 0; k < spans.length; k += 2) for (let j = spans[k]; j < spans[k + 1]; j++) if (out[j] !== 0x0a && out[j] !== 0x0d) out[j] = 0x20;
  return out;
}
