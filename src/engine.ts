import { Arena, END, LEN, OFFSET, START, signatureOf, u48, type Layout } from "./layout.ts";
import { instruction, normalizeSpace, type AskRequest, type Client } from "./jev.ts";
import { Loader, MISSING, NOT_TEXT, UNREADABLE, absPath, layoutKey, pathHash, settled, xor48, type Item, type LoadConfig, type Loaded } from "./load.ts";
import { stripComments } from "./chunk.ts";
import { blankBytes, trimBlankedLines, errText, asError } from "./text.ts";
import type { Match, Result } from "./output.ts";
import { Filter } from "./prefilter.ts";
import { Memo } from "./memo.ts";
import { Store, cacheDir, storePath, type Answers } from "./store.ts";
import { trace } from "./trace.ts";
import { diff as diffScope, list, type DiffScope, type Found } from "./walk.ts";

export interface Query {
  questions: string[];
  paths?: string[];
  prepass?: boolean;
  keywords?: string;
  refine?: string;
  refineTop?: number;
  threshold?: number;
  top?: number;
  noIgnore?: boolean;
  tests?: boolean;
  docs?: boolean;
  maxFileSize?: number;
  model?: string;
  noCache?: boolean;
  include?: string[];
  exclude?: string[];
  diff?: boolean;
  diffBase?: string;
  stripComments?: boolean;
  onCacheError?: (err: Error) => void;
  onFiles?: (rep: Report) => void;
  onAsk?: (chunks: number) => void;
  stream?: boolean;
}

export interface Report {
  results: Result[];
  repo: string;
  chunks: number;
  split: number;
  keywords: string;
  testsIncluded: boolean;
  oversize: { path: string; rel: string; size: number }[];
  tests: number;
  generated: number;
  translations: number;
  docs: number;
  unreadable: { path: string; rel: string; err: Error }[];
}

interface FileRef {
  path: string;
  rel: string;
  src: Uint8Array | undefined;
  layout: Layout;
  k1: number;
  k2: number;
  size: number;
  codes?: (Uint8Array | undefined)[];
}

export const DEFAULT_MODEL = "jev-1.13.0";
export const DEFAULT_MAX_FILE_SIZE = 1 << 20;
export const DEFAULT_REFINE_TOP = 300;
export const DEFAULT_WORKERS = 256;
const packBytes = 24 << 10;

export class NotAskedError extends Error {
  constructor() {
    super("no cached answers");
  }
}

const nonLetters = /[^\p{L}\p{N}]+/u;

const testWords = new Set(["test", "tests", "testing", "unittest", "unittests", "testdata", "fixture", "fixtures", "mock", "mocks", "mocked"]);

export function aboutTests(questions: string[]): boolean {
  for (const q of questions) {
    const words = q.toLowerCase().split(nonLetters).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (!testWords.has(w)) continue;
      if (i + 1 < words.length && w.startsWith("test") && (words[i + 1] === "whether" || words[i + 1] === "if")) continue;
      return true;
    }
  }
  return false;
}

function dedupe(questions: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let q of questions) {
    q = normalizeSpace(q);
    const k = q.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(q);
    }
  }
  return out;
}

const digest = new Uint8Array(64);

function questionKey(model: string, question: string): number {
  const norm = instruction(question).toLowerCase();
  const m = Buffer.from(model), q = Buffer.from(norm);
  const b = Buffer.alloc(16 + m.length + q.length);
  b.writeBigUInt64LE(BigInt(m.length), 0);
  m.copy(b, 8);
  b.writeBigUInt64LE(BigInt(q.length), 8 + m.length);
  q.copy(b, 16 + m.length);
  Bun.SHA256.hash(b, digest);
  return u48(digest, 0);
}

function chunkCode(f: FileRef, j: number): Uint8Array {
  const c = f.codes?.[j];
  if (c) return c;
  const off = f.layout.ints[6 * j + OFFSET];
  return f.src!.subarray(off, off + f.layout.ints[6 * j + LEN]);
}

class Chunks {
  n = 0;
  private cap = 1024;
  file = new Int32Array(this.cap);
  idx = new Int32Array(this.cap);
  c1 = new Float64Array(this.cap);
  c2 = new Float64Array(this.cap);
  scores: Float64Array;
  constructor(readonly nq: number) {
    this.scores = new Float64Array(this.cap * nq);
  }
  add(file: number, idx: number, c1: number, c2: number): number {
    if (this.n === this.cap) {
      this.cap *= 2;
      const gi = (a: Int32Array) => { const b = new Int32Array(this.cap); b.set(a); return b; };
      const gf = (a: Float64Array, m: number) => { const b = new Float64Array(this.cap * m); b.set(a); return b; };
      this.file = gi(this.file);
      this.idx = gi(this.idx);
      this.c1 = gf(this.c1, 1);
      this.c2 = gf(this.c2, 1);
      this.scores = gf(this.scores, this.nq);
    }
    const c = this.n++;
    this.file[c] = file;
    this.idx[c] = idx;
    this.c1[c] = c1;
    this.c2[c] = c2;
    return c;
  }
  keep(which: number[]): void {
    const nq = this.nq;
    for (let j = 0; j < which.length; j++) {
      const i = which[j];
      this.file[j] = this.file[i];
      this.idx[j] = this.idx[i];
      this.c1[j] = this.c1[i];
      this.c2[j] = this.c2[i];
      for (let k = 0; k < nq; k++) this.scores[j * nq + k] = this.scores[i * nq + k];
    }
    this.n = which.length;
  }
}

async function loadAll(items: Item[], cfg: LoadConfig, store: Store | null): Promise<Loaded[]> {
  const out: Loaded[] = new Array(items.length);
  const rest: number[] = [];
  const main = new Loader(cfg, store, new Arena());
  for (let i = 0; i < items.length; i++) {
    const f = items[i].read && store && cfg.readCache ? main.unchanged(items[i]) : null;
    if (f) out[i] = f;
    else rest.push(i);
  }
  const cpus = Math.max(1, navigator.hardwareConcurrency || 1);
  const want = Math.min(cpus, Math.floor(rest.length / 24));
  if (want <= 1) {
    for (const i of rest) out[i] = main.read(items[i]);
    main.close();
    return out;
  }
  main.close();
  const restItems = rest.map((i) => items[i]);
  const batchSize = Math.max(4, Math.ceil(restItems.length / (want * 6)));
  const batches: [number, number][] = [];
  for (let i = 0; i < restItems.length; i += batchSize) batches.push([i, Math.min(restItems.length, i + batchSize)]);
  let next = 0, done = 0;
  const workers: Worker[] = [];
  await new Promise<void>((resolve, reject) => {
    const feed = (w: Worker) => {
      if (next >= batches.length) return;
      const b = next++;
      const [lo, hi] = batches[b];
      w.postMessage({ batch: b, items: restItems.slice(lo, hi) });
    };
    for (let k = 0; k < want; k++) {
      const w = new Worker(new URL("./worker.ts", import.meta.url).href);
      w.onmessage = (e: MessageEvent) => {
        // SAFETY: workers post { batch, files } with the Loaded objects worker.ts built, kept by structured clone.
        const { batch, files } = e.data as { batch: number; files: Loaded[] };
        const [lo] = batches[batch];
        for (let i = 0; i < files.length; i++) out[rest[lo + i]] = files[i];
        if (++done === batches.length) resolve();
        else feed(w);
      };
      w.onerror = (e) => reject(e.error ?? new Error(String(e.message)));
      w.postMessage({ init: cfg });
      workers.push(w);
      feed(w);
      feed(w);
    }
  });
  for (const w of workers) w.terminate();
  return out;
}

export async function search(q: Query, client: Client | null): Promise<Report> {
  trace("search");
  if (!q.questions.some((s) => s.trim() !== "")) throw new Error("no question");
  const paths = q.paths?.length ? q.paths : ["."];
  const model = q.model || DEFAULT_MODEL;
  let maxSize = q.maxFileSize || DEFAULT_MAX_FILE_SIZE;
  if (maxSize < 0) maxSize = 0;
  const threshold = q.threshold ?? 0;
  const readCache = !q.noCache;
  let scope: DiffScope | null = null;
  if (q.diff || q.diffBase) scope = await diffScope(paths[0], q.diffBase ?? "");
  let warnedOnce = false;
  const cacheError = (err: Error) => {
    if (q.onCacheError && !warnedOnce) {
      warnedOnce = true;
      q.onCacheError(err);
    }
  };

  const tests = !!q.tests || aboutTests(q.questions);
  const listing = await list(paths, {
    noIgnore: !!q.noIgnore,
    tests,
    docs: !!q.docs,
    maxFileSize: maxSize,
    include: q.include ?? [],
    exclude: q.exclude ?? [],
    diff: scope,
  });
  trace(`listed ${listing.found.length}`);

  const storeDir = storePath(cacheDir(), listing.repo);
  const memo =
    readCache && !scope && !q.refine
      ? Memo.open(
          storeDir,
          {
            model,
            questions: dedupe(q.questions),
            threshold,
            top: q.top ?? 0,
            paths,
            include: q.include ?? [],
            exclude: q.exclude ?? [],
            tests,
            docs: !!q.docs,
            noIgnore: !!q.noIgnore,
            maxSize,
            prepass: !!q.prepass,
            keywords: q.keywords ?? "",
            stripComments: !!q.stripComments,
          },
          listing.found,
          process.cwd(),
        )
      : null;
  const remembered = memo?.get();
  if (remembered) {
    trace("remembered");
    q.onFiles?.(remembered);
    return remembered;
  }

  let store: Store | null = null;
  try {
    store = await Store.open(storeDir);
  } catch (e) {
    cacheError(new Error(`cache unavailable, answers won't be saved: ${errText(e)}`));
  }
  trace("cache open");

  const questions = dedupe(q.questions);
  const nq = questions.length;
  const qkeys = questions.map((x) => questionKey(model, x));
  const cached: (Answers | null)[] = await Promise.all(qkeys.map((k) => (store && readCache ? store.answers(k) : null)));
  const refineAnswers = q.refine && store ? await store.answers(questionKey(model, q.refine)) : null;
  trace("answers read");

  const rep: Report = {
    results: [],
    repo: listing.repo,
    chunks: 0,
    split: 0,
    keywords: "",
    testsIncluded: tests && !q.tests,
    oversize: [],
    tests: 0,
    generated: listing.generated,
    translations: listing.translations,
    docs: 0,
    unreadable: [...listing.unreadable],
  };
  let filter: Filter | null = null;
  if (q.prepass) {
    try {
      filter = new Filter(q.keywords ?? "", q.questions);
    } catch (e) {
      throw new Error(`prepass: ${errText(e)}`);
    }
    rep.keywords = filter.pattern;
  }
  const streaming = q.stream !== false && !q.refine;
  const items: Item[] = listing.found.map((f: Found) => ({ path: f.path, rel: f.rel, read: !f.test && !f.doc }));
  const cfg: LoadConfig = { readCache, maxFileSize: maxSize, keepAll: !!q.prepass || !readCache || !!q.stripComments };
  let stripParser: import("./tsasm.ts").Parser | null | undefined;

  const files: FileRef[] = [];
  const ch = new Chunks(nq);
  const pending: number[] = [];
  const touches: [number, number, number, number][] = [];
  const appended = new Map<number, number>();

  type Task = { c: number; missing: number[] };
  const queue: (Task[] | undefined)[] = [];
  let qHead = 0;
  let loading = true;
  let waiters: (() => void)[] = [];
  const wakeAll = () => {
    const w = waiters;
    waiters = [];
    for (const r of w) r();
  };
  const ctl = new AbortController();
  let failure: unknown;
  let tasksTotal = 0;
  let current = -1;
  const fail = (cause: unknown) => {
    if (failure === undefined) failure = cause;
    ctl.abort(cause);
    wakeAll();
  };
  const where = (a: number, b: number) => {
    const fa = files[ch.file[a]], fb = files[ch.file[b]];
    return `${fa.path}:${fa.layout.ints[6 * ch.idx[a] + START]}-${fb.layout.ints[6 * ch.idx[b] + END]}`;
  };
  const ask = async (pack: Task[]) => {
    const first = pack[0].c, last = pack[pack.length - 1].c;
    const fi = ch.file[first];
    const ff = files[fi];
    if (!ff.codes) ensureSource(ff);
    const req: AskRequest = {
      model,
      path: ff.rel,
      chunks: pack.map((t) => ({ code: chunkCode(ff, ch.idx[t.c]), questions: t.missing.map((k) => questions[k]) })),
    };
    let resp;
    try {
      resp = await client!.ask(req, ctl.signal);
    } catch (e) {
      throw new Error(`${where(first, last)}: ${errText(e)}`);
    }
    if (resp.nouls.length !== pack.length) throw new Error(`${where(first, last)}: got answers for ${resp.nouls.length} chunks, asked about ${pack.length}`);
    const aq: number[] = [], a1: number[] = [], a2: number[] = [], av: number[] = [];
    const save = async () => {
      if (!store || !aq.length) return;
      try {
        await store.putAnswers(aq, a1, a2, av);
        for (const k of aq) appended.set(k, (appended.get(k) ?? 0) + 1);
      } catch (e) {
        cacheError(asError(e));
      }
    };
    for (let i = 0; i < pack.length; i++) {
      const t = pack[i];
      if (resp.nouls[i].length !== t.missing.length) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- answers are saved before the error is raised
        await save();
        throw new Error(`${where(t.c, t.c)}: got ${resp.nouls[i].length} answers for ${t.missing.length} questions`);
      }
      for (let j = 0; j < t.missing.length; j++) {
        const k = t.missing[j];
        const v = resp.nouls[i][j];
        ch.scores[t.c * nq + k] = v;
        aq.push(qkeys[k]);
        a1.push(ch.c1[t.c]);
        a2.push(ch.c2[t.c]);
        av.push(v);
      }
    }
    await save();
    if (--pending[fi] === 0 && fi !== current) ff.src = undefined;
  };
  const running: Promise<void>[] = [];
  const consumer = async () => {
    try {
      while (!ctl.signal.aborted) {
        if (qHead < queue.length) {
          const pack = queue[qHead]!;
          queue[qHead++] = undefined;
          // oxlint-disable-next-line eslint/no-await-in-loop -- each consumer runs one call at a time; 128 consumers run at once
          await ask(pack);
          continue;
        }
        if (!loading) return;
        // oxlint-disable-next-line eslint/no-await-in-loop -- an idle consumer waits for the next file's calls
        await new Promise<void>((r) => waiters.push(r));
      }
    } catch (e) {
      fail(e);
    }
  };
  const enqueue = (calls: Task[][]) => {
    for (const c of calls) queue.push(c);
    while (running.length < DEFAULT_WORKERS && running.length < queue.length) running.push(consumer());
    wakeAll();
  };

  const ensureSource = (ref: FileRef) => {
    if (ref.src) return;
    // SAFETY: require() of a module in this package returns that module's exports.
    const fs = require("./fsx.ts") as typeof import("./fsx.ts");
    const src = fs.readAll(ref.path);
    const [k1, k2] = src.length === ref.size ? layoutKey(ref.path, src) : [NaN, NaN];
    if (k1 !== ref.k1 || k2 !== ref.k2) throw new Error(`${ref.path}: changed during the search; search again`);
    ref.src = src;
  };

  const callsFor = (fi: number, from: number, to: number): Task[][] => {
    const l = files[fi].layout;
    const calls: Task[][] = [];
    let size = 0;
    for (let c = from; c < to; c++) {
      let missing: number[] | null = null;
      for (let k = 0; k < nq; k++) if (isNaN(ch.scores[c * nq + k])) (missing ??= []).push(k);
      if (!missing) continue;
      const t = { c, missing };
      const cj = files[fi].codes?.[ch.idx[c]];
      const len = cj ? cj.length : l.ints[6 * ch.idx[c] + LEN];
      const lastCall = calls[calls.length - 1];
      if (lastCall && size + len <= packBytes) {
        lastCall.push(t);
        size += len;
        continue;
      }
      calls.push([t]);
      size = len;
    }
    return calls;
  };

  const send = (fi: number, calls: Task[][]) => {
    let n = 0;
    for (const c of calls) n += c.length;
    tasksTotal += n;
    pending[fi] = calls.length;
    if (!client) throw new Error("no Jev client: set TYPESAFE_API_KEY to ask about uncached chunks");
    const first = queue.length === 0;
    enqueue(calls);
    if (first) trace("first calls out");
  };

  const loaded = streaming ? null : await loadAll(items, cfg, store);
  const loader = streaming ? new Loader(cfg, store, new Arena()) : null;
  let sinceYield = performance.now();
  try {
    for (let i = 0; i < items.length; i++) {
      if (ctl.signal.aborted) break;
      const found = listing.found[i];
      const f = loaded ? loaded[i] : loader!.load(items[i]);
      if (f.status === MISSING || f.status === NOT_TEXT) continue;
      if (f.status === UNREADABLE) {
        const err = new Error(f.err);
        if (found.named) throw err;
        rep.unreadable.push({ path: found.path, rel: found.rel, err });
        continue;
      }
      if (found.test) {
        rep.tests++;
        continue;
      }
      if (found.doc) {
        rep.docs++;
        continue;
      }
      if (maxSize > 0 && f.size > maxSize) {
        rep.oversize.push({ path: found.path, rel: found.rel, size: f.size });
        continue;
      }
      if (!f.layout) continue;
      const fi = files.length;
      current = fi;
      const ref: FileRef = { path: found.path, rel: found.rel, src: f.src, layout: f.layout, k1: f.k1!, k2: f.k2!, size: f.size };
      files.push(ref);
      pending.push(0);
      if (store) {
        if (f.fresh) store.addLayout(f.k1!, f.k2!, f.fresh);
        else if (f.layoutStale) store.touchLayout(f.k1!, f.k2!);
        if (f.mtime !== undefined && settled(f.mtime)) store.addFile(absPath(found.path), f.size, f.mtime, f.k1!, f.k2!);
      }

      const l = f.layout;
      let p1 = 0, p2 = 0;
      if (q.stripComments && f.src) {
        if (stripParser === undefined) {
          try {
            // SAFETY: require() of a module in this package returns that module's exports.
            const { Parser } = require("./tsasm.ts") as typeof import("./tsasm.ts");
            stripParser = new Parser(1 << 20);
          } catch {
            stripParser = null;
          }
        }
        const stripped = stripComments(found.path, f.src, stripParser);
        ref.codes = new Array(l.count);
        for (let j = 0; j < l.count; j++) {
          const off = l.ints[6 * j + OFFSET];
          ref.codes[j] = trimBlankedLines(stripped.subarray(off, off + l.ints[6 * j + LEN]));
        }
        [p1, p2] = pathHash(found.rel);
      }
      const from = ch.n;
      for (let j = 0; j < l.count; j++) {
        if (ref.codes && blankBytes(ref.codes[j]!)) continue;
        if (scope && !scope.overlaps(found.rel, l.ints[6 * j + START], l.ints[6 * j + END])) continue;
        rep.split++;
        if (filter && !filter.keep(chunkCode(ref, j))) continue;
        let c1 = f.keys![2 * j], c2 = f.keys![2 * j + 1];
        if (ref.codes) {
          Bun.SHA256.hash(ref.codes[j]!, digest);
          c1 = xor48(u48(digest, 0), p1);
          c2 = xor48(u48(digest, 6), p2);
        }
        const c = ch.add(fi, j, c1, c2);
        for (let k = 0; k < nq; k++) {
          let v = NaN;
          const a = cached[k];
          if (a) {
            v = a.find(c1, c2);
            if (!Number.isNaN(v) && a.stale) touches.push([qkeys[k], c1, c2, v]);
          }
          ch.scores[c * nq + k] = v;
        }
      }
      if (streaming) {
        const calls = callsFor(fi, from, ch.n);
        if (calls.length) send(fi, calls);
        current = -1;
        if (pending[fi] === 0 && !q.prepass) ref.src = undefined;
        if (pending[fi] === 0) delete ref.codes;
        else if (!q.prepass && !ref.codes && queue.length - qHead > DEFAULT_WORKERS) ref.src = undefined;
        if (running.length > 0 && performance.now() - sinceYield > 2) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- files load in order; yielding lets calls go out between files
          await new Promise<void>((r) => setImmediate(r));
          sinceYield = performance.now();
        }
      }
    }
    current = -1;
    if (!streaming && failure === undefined) {
      if (q.refine) {
        const top = q.refineTop && q.refineTop > 0 ? q.refineTop : DEFAULT_REFINE_TOP;
        const sc = new Float64Array(ch.n);
        const answered: number[] = [];
        for (let c = 0; c < ch.n; c++) {
          const hit = refineAnswers?.get(ch.c1[c], ch.c2[c]);
          if (hit) {
            sc[c] = hit[0];
            answered.push(c);
          }
        }
        if (answered.length === 0) throw new NotAskedError();
        answered.sort((a, b) => sc[b] - sc[a] || a - b);
        // oxlint-disable-next-line unicorn/no-array-sort -- slice() made a fresh array; sorting it in place saves a copy
        ch.keep(answered.slice(0, top).sort((a, b) => a - b));
      }
      const byFile: [number, number][] = [];
      for (let c = 0; c < ch.n; c++) {
        const fi = ch.file[c];
        if (byFile.length && byFile[byFile.length - 1][0] === fi) byFile[byFile.length - 1][1] = c + 1;
        else byFile.push([fi, c + 1]);
      }
      let from = 0;
      const all: [number, Task[][]][] = [];
      for (const [fi, to] of byFile) {
        const calls = callsFor(fi, from, to);
        if (calls.length) all.push([fi, calls]);
        from = to;
      }
      let total = 0;
      for (const [, calls] of all) for (const c of calls) total += c.length;
      rep.chunks = ch.n;
      q.onFiles?.(rep);
      if (total) q.onAsk?.(total);
      for (const [fi, calls] of all) send(fi, calls);
    }
  } catch (e) {
    fail(e);
  }
  loader?.close();
  trace(`loaded, ${tasksTotal} chunks to ask`);
  rep.unreadable.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  rep.chunks = ch.n;
  if (streaming && failure === undefined) {
    q.onFiles?.(rep);
    if (tasksTotal) q.onAsk?.(tasksTotal);
  }
  if (store) {
    try {
      await store.flush();
    } catch (e) {
      cacheError(new Error(`saving chunk cache: ${errText(e)}`));
    }
  }
  loading = false;
  wakeAll();
  await Promise.all(running);
  trace("calls done");
  if (failure !== undefined) throw failure;
  if (store) {
    try {
      if (touches.length) await store.touchAnswers(touches);
      for (let k = 0; k < nq; k++) {
        const a = cached[k];
        const added = appended.get(qkeys[k]) ?? 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- each question's answers file is merged in turn, under its own lock
        if (added && added + (a?.tailSize ?? 0) > Math.max(512, (a?.sortedSize ?? 0) / 8)) await store.mergeAnswers(qkeys[k]);
      }
    } catch (e) {
      cacheError(asError(e));
    }
  }
  rep.results = questions.map((question, k) => rank(question, files, ch, nq, k, threshold, q.top ?? 0));
  if (memo && tasksTotal === 0) await memo.save(rep);
  trace("done");
  return rep;
}

function matchOf(files: FileRef[], ch: Chunks, c: number, p: number): Match {
  const f = files[ch.file[c]];
  const j = ch.idx[c];
  return { path: f.path, start: f.layout.ints[6 * j + START], end: f.layout.ints[6 * j + END], signature: signatureOf(f.layout, j), probability: p };
}

function rank(question: string, files: FileRef[], ch: Chunks, nq: number, q: number, threshold: number, top: number): Result {
  const res: Result = { question, matches: [], best: null };
  if (ch.n === 0) return res;
  const scores = ch.scores;
  let best = 0;
  let bestScore = scores[q];
  const matched: number[] = [];
  for (let c = 0; c < ch.n; c++) {
    const s = scores[c * nq + q];
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
    if (s >= threshold) matched.push(c);
  }
  res.best = matchOf(files, ch, best, bestScore);
  matched.sort((a, b) => scores[b * nq + q] - scores[a * nq + q] || a - b);
  const kept = top > 0 ? matched.slice(0, top) : matched;
  res.matches = kept.map((c) => matchOf(files, ch, c, scores[c * nq + q]));
  return res;
}
