interface Learned {
  good_tokens_per_second?: number;
  throttled_tokens_per_second?: number;
  throttled_at?: string;
  updated: string;
}

export interface LimitOptions {
  baseURL: string;
  apiKey: string;
  requestsPerSecond: number;
  tokensPerSecond: number;
  stateFile: string;
}

function readText(path: string): string {
  if (Bun.file(path).lastModified === 4503599627370495) throw new Error(`${path}: no such file`);
  return new TextDecoder().decode(Bun.mmap(path, { shared: false }));
}

const dirname = (p: string) => (p.lastIndexOf("/") > 0 ? p.slice(0, p.lastIndexOf("/")) : p.startsWith("/") ? "/" : ".");

const defaultRequestsPerSecond = 320;
const defaultTokensPerSecond = 400_000;
const hardCapFactor = 10;
const minScale = 1 / 16;
const probeStep = 1.5;
const settledGap = 1.1;
const busyShare = 0.7;
const adjustEvery = 1000;
const probeEvery = 250;
const maxPause = 60_000;
const badTTL = 6 * 3600_000;
const stateTTL = 30 * 24 * 3600_000;
const stateFormat = 1;

export const clock = () => performance.now();

export class Limiter {
  private tokens = 0;
  private last = -Infinity;
  private lastEvent = -Infinity;
  constructor(
    readonly limit: number,
    readonly burst: number,
  ) {
    this.tokens = burst;
  }
  private advance(t: number): number {
    const last = t < this.last ? t : this.last;
    const elapsed = t - last;
    let tokens = this.tokens + (elapsed === Infinity ? Infinity : (elapsed / 1000) * this.limit);
    if (tokens > this.burst) tokens = this.burst;
    return tokens;
  }
  reserve(t: number, n: number): Reservation | null {
    let tokens = this.advance(t);
    tokens -= n;
    let wait = 0;
    if (tokens < 0) wait = Math.trunc((-tokens / this.limit) * 1e9) / 1e6;
    if (n > this.burst) return null;
    const r = new Reservation(this, n, t + wait);
    this.last = t;
    this.tokens = tokens;
    this.lastEvent = r.timeToAct;
    return r;
  }
  cancel(r: Reservation, t: number): void {
    if (r.tokens === 0 || r.timeToAct < t) return;
    const restore = r.tokens - ((this.lastEvent - r.timeToAct) / 1000) * this.limit;
    if (restore <= 0) return;
    let tokens = this.advance(t) + restore;
    if (tokens > this.burst) tokens = this.burst;
    this.last = t;
    this.tokens = tokens;
    if (r.timeToAct === this.lastEvent) {
      const prev = r.timeToAct + Math.trunc((-r.tokens / this.limit) * 1e9) / 1e6;
      if (prev >= t) this.lastEvent = prev;
    }
  }
}

export class Reservation {
  constructor(
    readonly lim: Limiter,
    readonly tokens: number,
    readonly timeToAct: number,
  ) {}
  delayFrom(now: number): number {
    return Math.max(0, this.timeToAct - now);
  }
}

function fingerprint(baseURL: string, apiKey: string): string {
  return new Bun.CryptoHasher("sha256").update("jev rate limits\x00" + baseURL + "\x00" + apiKey).digest("hex").slice(0, 24);
}

class RateMemory {
  saved = 0;
  constructor(
    readonly path: string,
    readonly id: string,
  ) {}
  read(): Record<string, Learned> | null {
    try {
      const f = JSON.parse(readText(this.path));
      return f.format === stateFormat ? (f.servers ?? null) : null;
    } catch {
      return null;
    }
  }
  load(): Learned | undefined {
    return this.read()?.[this.id];
  }
  store(e: Learned): void {
    const servers = this.read() ?? {};
    const updated = Date.parse(e.updated);
    for (const [id, old] of Object.entries(servers)) if (updated - Date.parse(old.updated) > stateTTL) delete servers[id];
    servers[this.id] = e;
    try {
      // SAFETY: node:fs is Node's fs module.
      const fs = require("node:fs") as typeof import("node:fs");
      fs.mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const tmp = `${dirname(this.path)}/.jev-rate-${process.pid}-${Math.random().toString(36).slice(2)}`;
      fs.writeFileSync(tmp, JSON.stringify({ format: stateFormat, servers }, null, 2) + "\n");
      try {
        fs.renameSync(tmp, this.path);
      } catch {
        fs.rmSync(tmp, { force: true });
      }
    } catch {}
  }
}

function goTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, (_, f: string) => (f === "000" ? "Z" : "." + f.replace(/0+$/, "") + "Z"));
}

export class Limits {
  private memory: RateMemory | null = null;
  private baseReq: number;
  private baseTok: number;
  private capReq: number;
  private capTok: number;
  private maxScale: number;
  private scale = 1;
  private good = 0;
  private bad = 0;
  private badAt = 0;
  private lastCut = -Infinity;
  private lastAdjust: number;
  private usedReq = 0;
  private usedTok = 0;
  private waited = false;
  private pauseUntil = -Infinity;
  private saveSeq = 0;
  epoch = 0;
  private cutEpoch = 0;
  private epochScale = new Float64Array(8);
  private bigBurst: boolean;
  private wake: (() => void)[] = [];
  private req: Limiter;
  private tok: Limiter;

  constructor(opts: LimitOptions) {
    [this.baseReq, this.capReq] = opts.requestsPerSecond > 0 ? [opts.requestsPerSecond, opts.requestsPerSecond] : [defaultRequestsPerSecond, defaultRequestsPerSecond * hardCapFactor];
    [this.baseTok, this.capTok] = opts.tokensPerSecond > 0 ? [opts.tokensPerSecond, opts.tokensPerSecond] : [defaultTokensPerSecond, defaultTokensPerSecond * hardCapFactor];
    this.maxScale = Math.max(this.capReq / this.baseReq, this.capTok / this.baseTok);
    this.lastAdjust = clock();
    if (opts.stateFile && opts.requestsPerSecond === 0 && opts.tokensPerSecond === 0) {
      this.memory = new RateMemory(opts.stateFile, fingerprint(opts.baseURL, opts.apiKey));
      const e = this.memory.load();
      if (e) this.recall(e);
    }
    this.epochScale[0] = this.scale;
    const [r, t] = this.rates(this.scale);
    const [, , reqBurst, tokBurst] = this.rates(Math.max(this.scale, 1));
    this.bigBurst = this.scale < 1;
    this.req = new Limiter(r, reqBurst);
    this.tok = new Limiter(t, tokBurst);
  }

  private recall(e: Learned): void {
    const scaleOf = (tps: number | undefined) => (!(tps && tps > 0) || !isFinite(tps) ? 0 : Math.min(Math.max(tps / this.baseTok, minScale), this.maxScale));
    this.good = scaleOf(e.good_tokens_per_second);
    const badAt = e.throttled_at ? Date.parse(e.throttled_at) : 0;
    if (badAt && Date.now() - badAt < badTTL) {
      this.bad = scaleOf(e.throttled_tokens_per_second);
      this.badAt = badAt;
    }
    if (this.bad > 0 && this.good >= this.bad) this.good = 0;
    if (this.good > 0) this.scale = this.good;
    else if (this.bad > 0) this.scale = Math.max(minScale, Math.min(1, this.bad / 2));
  }

  private rates(scale: number): [number, number, number, number] {
    const req = Math.min(this.capReq, this.baseReq * scale);
    const tok = Math.min(this.capTok, this.baseTok * scale);
    return [req, tok, Math.max(1, Math.ceil(req / 10)), Math.max(1, Math.trunc(tok / 5))];
  }

  async wait(tokens: number, signal: AbortSignal): Promise<number> {
    for (;;) {
      signal.throwIfAborted();
      const epoch = this.epoch;
      const now = clock();
      const at = this.pauseUntil > now ? this.pauseUntil : now;
      const rs: Reservation[] = [];
      const r0 = this.req.reserve(at, 1);
      if (!r0) throw new Error("jev: rate limiter refused a reservation");
      rs.push(r0);
      for (let left = tokens; left > 0; ) {
        const n = Math.min(left, this.tok.burst);
        const r = this.tok.reserve(at, n);
        if (!r) throw new Error("jev: rate limiter refused a reservation");
        rs.push(r);
        left -= n;
      }
      let delay = 0;
      for (const r of rs) delay = Math.max(delay, r.delayFrom(now));
      if (delay === 0) {
        this.sent(epoch, tokens, false);
        return epoch;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- each pass waits for the rate limit before reserving again, as x/time/rate's Wait
      const woke = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => done(false), delay);
        const done = (changed: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          const i = this.wake.indexOf(onWake);
          if (i >= 0) this.wake.splice(i, 1);
          resolve(changed);
        };
        const onWake = () => done(true);
        const onAbort = () => done(true);
        this.wake.push(onWake);
        signal.addEventListener("abort", onAbort);
      });
      if (!woke) {
        this.sent(epoch, tokens, true);
        return epoch;
      }
      if (signal.aborted) {
        const t = clock();
        for (const r of rs) r.lim.cancel(r, t);
        signal.throwIfAborted();
      }
    }
  }

  private sent(epoch: number, tokens: number, waited: boolean): void {
    if (epoch !== this.epoch) return;
    this.usedReq++;
    this.usedTok += tokens;
    this.waited = this.waited || waited;
  }

  recordThrottle(status: number, retryAfterMs: number, epoch: number): void {
    const t = clock();
    if (epoch < this.cutEpoch || t - this.lastCut < adjustEvery) return;
    if (retryAfterMs > 0) {
      const until = t + Math.min(retryAfterMs, maxPause);
      if (until > this.pauseUntil) this.pauseUntil = until;
    }
    this.lastCut = t;
    let at = this.scale;
    if (this.epoch - epoch < this.epochScale.length) at = this.epochScale[epoch % this.epochScale.length];
    let save: Learned | null = null;
    if (status === 429 && !(epoch === 0 && this.bigBurst)) {
      if (this.bad === 0 || at <= this.bad) {
        this.bad = at;
        this.badAt = Date.now();
      }
      if (this.good >= at) this.good = 0;
      save = this.snapshot();
    }
    this.cut(Math.max(minScale, at / 2));
    this.save(this.saveSeq, save);
  }

  recordSuccess(): void {
    const t = clock();
    const window = t - this.lastAdjust;
    const every = this.bad === 0 && this.scale >= this.good ? probeEvery : adjustEvery;
    if (window < every) return;
    const [req, tok] = this.rates(this.scale);
    const secs = window / 1000;
    const busy = this.waited && (this.usedReq >= busyShare * req * secs || this.usedTok >= busyShare * tok * secs);
    this.usedReq = 0;
    this.usedTok = 0;
    this.waited = false;
    this.lastAdjust = t;
    let save: Learned | null = null;
    if (this.scale < this.good) this.set(this.good);
    else if (busy) {
      if (this.scale > this.good) {
        this.good = this.scale;
        save = this.snapshot();
      }
      let next = this.scale;
      if (this.bad === 0) next = this.scale * probeStep;
      else if (this.bad > this.good * settledGap) next = (this.good + this.bad) / 2;
      next = Math.min(next, this.maxScale);
      if (next !== this.scale) this.set(next);
    }
    this.save(this.saveSeq, save);
  }

  private cut(scale: number): void {
    this.change(scale, true);
    this.cutEpoch = this.epoch;
  }

  private set(scale: number): void {
    this.change(scale, false);
  }

  private change(scale: number, withBurst: boolean): void {
    this.scale = scale;
    this.epoch++;
    this.epochScale[this.epoch % this.epochScale.length] = scale;
    const now = clock();
    this.lastAdjust = now;
    this.usedReq = 0;
    this.usedTok = 0;
    this.waited = false;
    const at = this.pauseUntil > now ? this.pauseUntil : now;
    const [r, t, reqBurst, tokBurst] = this.rates(scale);
    this.req = new Limiter(r, reqBurst);
    this.tok = new Limiter(t, tokBurst);
    if (!withBurst) {
      this.req.reserve(at, reqBurst);
      this.tok.reserve(at, tokBurst);
    }
    const wake = this.wake;
    this.wake = [];
    for (const w of wake) w();
  }

  current(): [number, number] {
    const [r, t] = this.rates(this.scale);
    return [r, t];
  }

  private snapshot(): Learned | null {
    if (!this.memory) return null;
    this.saveSeq++;
    const e: Learned = { good_tokens_per_second: this.good * this.baseTok, updated: goTime(Date.now()) };
    if (!e.good_tokens_per_second) delete e.good_tokens_per_second;
    if (this.bad > 0) {
      e.throttled_tokens_per_second = this.bad * this.baseTok;
      e.throttled_at = goTime(this.badAt);
    }
    return e;
  }

  private save(seq: number, e: Learned | null): void {
    if (!e || !this.memory) return;
    if (seq <= this.memory.saved) return;
    this.memory.saved = seq;
    this.memory.store(e);
  }
}
