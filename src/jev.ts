import { Limits } from "./limit.ts";
import { decoder, errText } from "./text.ts";

export interface AskChunk {
  code: Uint8Array;
  questions: string[];
}

export interface AskRequest {
  model: string;
  path: string;
  chunks: AskChunk[];
}

export interface AskResponse {
  model: string;
  nouls: number[][];
}

export interface Client {
  ask(req: AskRequest, signal: AbortSignal): Promise<AskResponse>;
}

export interface HTTPOptions {
  baseURL?: string;
  requestsPerSecond?: number;
  tokensPerSecond?: number;
  stateFile?: string;
  maxRetries?: number;
  baseBackoff?: number;
  maxBackoff?: number;
  timeout?: number;
}

export const DEFAULT_BASE_URL = "https://api.typesafe.ai";

export function normalizeSpace(s: string): string {
  return s.split(/[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/).filter(Boolean).join(" ");
}

export function instruction(question: string): string {
  return "The `code` " + normalizeSpace(question);
}

const fatal = new TextDecoder("utf-8", { fatal: true });

export function goJSON(s: string): string {
  let j = JSON.stringify(s);
  if (/[\u2028\u2029]/.test(j)) j = j.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  if (/[\b\f]/.test(s)) j = j.replace(/(?<!\\)((?:\\\\)*)\\([bf])/g, (_, pre: string, c: string) => pre + (c === "b" ? "\\u0008" : "\\u000c"));
  return j;
}

export function goJSONBytes(b: Uint8Array): string {
  let s: string;
  try {
    s = fatal.decode(b);
  } catch {
    return slowJSONBytes(b);
  }
  return goJSON(s);
}

function slowJSONBytes(b: Uint8Array): string {
  let out = '"';
  let i = 0;
  const n = b.length;
  while (i < n) {
    let j = i;
    while (j < n) {
      const c = b[j];
      if (c < 0x80) { j++; continue; }
      const w = c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
      if (w === 0 || j + w > n) break;
      try {
        fatal.decode(b.subarray(j, j + w));
      } catch {
        break;
      }
      j += w;
    }
    if (j > i) out += goJSON(decoder.decode(b.subarray(i, j))).slice(1, -1);
    if (j < n) {
      out += "\\ufffd";
      j++;
    }
    i = j;
  }
  return out + '"';
}

const HEX = "0123456789abcdef";

export function escapeInto(code: Uint8Array, out: Uint8Array, at: number): number {
  const n = code.length;
  let i = 0;
  while (i < n) {
    const c = code[i];
    if (c >= 0x20 && c < 0x80) {
      if (c === 0x22 || c === 0x5c) {
        out[at++] = 0x5c;
        out[at++] = c;
      } else out[at++] = c;
      i++;
      continue;
    }
    if (c < 0x20) {
      out[at++] = 0x5c;
      if (c === 0x0a) out[at++] = 0x6e;
      else if (c === 0x0d) out[at++] = 0x72;
      else if (c === 0x09) out[at++] = 0x74;
      else {
        out[at++] = 0x75;
        out[at++] = 0x30;
        out[at++] = 0x30;
        out[at++] = HEX.charCodeAt(c >> 4);
        out[at++] = HEX.charCodeAt(c & 15);
      }
      i++;
      continue;
    }
    let w = 0;
    const rem = n - i;
    if (c >= 0xc2 && c <= 0xdf) {
      if (rem >= 2 && (code[i + 1] & 0xc0) === 0x80) w = 2;
    } else if (c >= 0xe0 && c <= 0xef) {
      const lo = c === 0xe0 ? 0xa0 : 0x80, hi = c === 0xed ? 0x9f : 0xbf;
      if (rem >= 3 && code[i + 1] >= lo && code[i + 1] <= hi && (code[i + 2] & 0xc0) === 0x80) w = 3;
    } else if (c >= 0xf0 && c <= 0xf4) {
      const lo = c === 0xf0 ? 0x90 : 0x80, hi = c === 0xf4 ? 0x8f : 0xbf;
      if (rem >= 4 && code[i + 1] >= lo && code[i + 1] <= hi && (code[i + 2] & 0xc0) === 0x80 && (code[i + 3] & 0xc0) === 0x80) w = 4;
    }
    if (w === 0) {
      out.set(FFFD, at);
      at += 6;
      i++;
      continue;
    }
    if (w === 3 && c === 0xe2 && code[i + 1] === 0x80 && (code[i + 2] === 0xa8 || code[i + 2] === 0xa9)) {
      out.set(code[i + 2] === 0xa8 ? U2028 : U2029, at);
      at += 6;
      i += 3;
      continue;
    }
    for (let k = 0; k < w; k++) out[at++] = code[i + k];
    i += w;
  }
  return at;
}

export function escapedLen(code: Uint8Array): number {
  const n = code.length;
  let len = 0;
  let i = 0;
  while (i < n) {
    const c = code[i];
    if (c >= 0x20 && c < 0x80) {
      len += c === 0x22 || c === 0x5c ? 2 : 1;
      i++;
      continue;
    }
    if (c < 0x20) {
      len += c === 0x0a || c === 0x0d || c === 0x09 ? 2 : 6;
      i++;
      continue;
    }
    let w = 0;
    const rem = n - i;
    if (c >= 0xc2 && c <= 0xdf) {
      if (rem >= 2 && (code[i + 1] & 0xc0) === 0x80) w = 2;
    } else if (c >= 0xe0 && c <= 0xef) {
      const lo = c === 0xe0 ? 0xa0 : 0x80, hi = c === 0xed ? 0x9f : 0xbf;
      if (rem >= 3 && code[i + 1] >= lo && code[i + 1] <= hi && (code[i + 2] & 0xc0) === 0x80) w = 3;
    } else if (c >= 0xf0 && c <= 0xf4) {
      const lo = c === 0xf0 ? 0x90 : 0x80, hi = c === 0xf4 ? 0x8f : 0xbf;
      if (rem >= 4 && code[i + 1] >= lo && code[i + 1] <= hi && (code[i + 2] & 0xc0) === 0x80 && (code[i + 3] & 0xc0) === 0x80) w = 4;
    }
    if (w === 0) {
      len += 6;
      i++;
    } else if (w === 3 && c === 0xe2 && code[i + 1] === 0x80 && (code[i + 2] === 0xa8 || code[i + 2] === 0xa9)) {
      len += 6;
      i += 3;
    } else {
      len += w;
      i += w;
    }
  }
  return len;
}

const FFFD = new TextEncoder().encode("\\ufffd");
const U2028 = new TextEncoder().encode("\\u2028");
const U2029 = new TextEncoder().encode("\\u2029");

function field(n: number, i: number): string {
  return n === 1 ? "code" : `code_${i + 1}`;
}

export function encodeRequestBytes(req: AskRequest): [Uint8Array, number, number] {
  const qs: { id: string; field: string; q: string }[] = [];
  const parts: Uint8Array[] = [];
  const isCode: boolean[] = [];
  const enc = new TextEncoder();
  const lit = (t: string) => {
    parts.push(enc.encode(t));
    isCode.push(false);
  };
  let state = `{"model":${goJSON(req.model)},"state":{"path":${goJSON(req.path)}`;
  let codeBytes = 0;
  req.chunks.forEach((ch, i) => {
    const f = field(req.chunks.length, i);
    lit(state + `,"${f}":"`);
    parts.push(ch.code);
    isCode.push(true);
    state = '"';
    codeBytes += ch.code.length;
    for (const q of ch.questions) qs.push({ id: `q${qs.length}`, field: f, q });
  });
  if (qs.length > 10) qs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let tail = state + '},"questions":{';
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    if (i > 0) tail += ",";
    tail += `"${q.id}":{"type":"noul","instructions":${goJSON("The `" + q.field + "` " + normalizeSpace(q.q))}}`;
  }
  tail += "}}";
  lit(tail);
  let cap = 0;
  for (let i = 0; i < parts.length; i++) cap += isCode[i] ? escapedLen(parts[i]) : parts[i].length;
  const buf = new Uint8Array(cap);
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    if (isCode[i]) at = escapeInto(parts[i], buf, at);
    else {
      buf.set(parts[i], at);
      at += parts[i].length;
    }
  }
  void codeBytes;
  if (at !== cap) throw new Error(`jev: body is ${at} bytes, sized for ${cap}`);
  return [buf, qs.length, cost(buf)];
}

export function encodeRequest(req: AskRequest): [string, number] {
  const qs: { id: string; field: string; q: string }[] = [];
  let state = `{"path":${goJSON(req.path)}`;
  req.chunks.forEach((ch, i) => {
    const f = field(req.chunks.length, i);
    state += `,"${f}":${goJSONBytes(ch.code)}`;
    for (const q of ch.questions) qs.push({ id: `q${qs.length}`, field: f, q });
  });
  if (qs.length > 10) qs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let questions = "";
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    if (i > 0) questions += ",";
    questions += `"${q.id}":{"type":"noul","instructions":${goJSON("The `" + q.field + "` " + normalizeSpace(q.q))}}`;
  }
  return [`{"model":${goJSON(req.model)},"state":${state}},"questions":{${questions}}}`, qs.length];
}

const requestOverheadTokens = 300;
const bytesPerToken = 2.75;

function cost(body: Uint8Array): number {
  let extra = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === 0x3c || c === 0x3e || c === 0x26) extra++;
  }
  return requestOverheadTokens + Math.ceil((body.length + 5 * extra) / bytesPerToken);
}

class StatusError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly retryAfter: number,
  ) {
    super(
      status === 401
        ? "TypeSafe rejected the API key (401); check TYPESAFE_API_KEY"
        : status === 429
          ? "TypeSafe rate limit (429) persisted after retries"
          : status === 529
            ? "TypeSafe is overloaded (529) and stayed so after retries"
            : `TypeSafe API error ${status}: ${body}`,
    );
  }
}

function retryable(cause: unknown): boolean {
  if (cause instanceof StatusError) return cause.status === 408 || cause.status === 429 || cause.status >= 500;
  return true;
}

function parseRetryAfter(h: Headers): number {
  const ms = h.get("retry-after-ms");
  if (ms) {
    const v = parseFloat(ms);
    if (v > 0 && isFinite(v)) return v;
  }
  const v = h.get("retry-after");
  if (!v) return 0;
  if (/^\s*[0-9.]+\s*$/.test(v)) {
    const s = parseFloat(v);
    return s > 0 && isFinite(s) ? s * 1000 : 0;
  }
  const t = Date.parse(v);
  return isNaN(t) ? 0 : Math.max(t - Date.now(), 0);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (ms <= 0) return signal.aborted ? reject(signal.reason) : resolve();
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

export class HTTPClient implements Client {
  private endpoint: string;
  private limits: Limits;
  private headers: Record<string, string>;
  private maxRetries: number;
  private baseBackoff: number;
  private maxBackoff: number;
  private timeout: number;

  constructor(apiKey: string, opts: HTTPOptions = {}) {
    const base = (opts.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.endpoint = base + "/v1/systemone";
    if (!/^https?:\/\//.test(this.endpoint)) throw new Error(`jev: BaseURL "${opts.baseURL}" needs an http or https scheme`);
    this.headers = { Authorization: "Bearer " + apiKey, "Content-Type": "application/json", "User-Agent": "jrep" };
    this.maxRetries = opts.maxRetries || 6;
    this.baseBackoff = opts.baseBackoff || 500;
    this.maxBackoff = opts.maxBackoff || 10_000;
    this.timeout = opts.timeout || 60_000;
    this.limits = new Limits({
      baseURL: base,
      apiKey,
      requestsPerSecond: opts.requestsPerSecond || 0,
      tokensPerSecond: opts.tokensPerSecond || 0,
      stateFile: opts.stateFile || "",
    });
  }

  async ask(req: AskRequest, signal: AbortSignal): Promise<AskResponse> {
    const [body, n, tokens] = encodeRequestBytes(req);
    let model = "";
    let flat: number[] = [];
    await this.do(body, tokens, signal, (raw) => {
      [model, flat] = decodeNouls(raw, n);
    });
    const nouls: number[][] = [];
    let at = 0;
    for (const ch of req.chunks) {
      nouls.push(flat.slice(at, at + ch.questions.length));
      at += ch.questions.length;
    }
    return { model, nouls };
  }

  private async do(body: Uint8Array, tokens: number, signal: AbortSignal, decode: (raw: string) => void): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- retries are sequential: each attempt waits for the rate limit, then backs off
      const epoch = await this.limits.wait(tokens, signal);
      let err: unknown;
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- retries are sequential: each attempt waits for the rate limit, then backs off
        await this.post(body, signal, decode);
        this.limits.recordSuccess();
        return;
      } catch (e) {
        err = e;
      }
      if (err instanceof StatusError && (err.status === 429 || err.status === 529)) this.limits.recordThrottle(err.status, err.retryAfter, epoch);
      signal.throwIfAborted();
      if (!retryable(err) || attempt >= this.maxRetries) throw err;
      // oxlint-disable-next-line eslint/no-await-in-loop -- retries are sequential: each attempt waits for the rate limit, then backs off
      await sleep(this.backoff(attempt, err), signal);
    }
  }

  private async post(body: Uint8Array, signal: AbortSignal, decode: (raw: string) => void): Promise<void> {
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: this.headers,
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeout)]),
    });
    const raw = await res.text();
    if (res.status < 200 || res.status > 299) {
      let b = raw.trim();
      if (Buffer.byteLength(b) > 1024) b = Buffer.from(b).subarray(0, 1024).toString().replace(/\ufffd+$/, "") + "…";
      throw new StatusError(res.status, b, parseRetryAfter(res.headers));
    }
    decode(raw);
  }

  private backoff(attempt: number, cause: unknown): number {
    const base = Math.max(this.baseBackoff, 0), ceil = Math.max(this.maxBackoff, 0);
    let d = ceil;
    if (attempt < 63 && base <= ceil / 2 ** attempt) d = base * 2 ** attempt;
    d = d / 2 + Math.random() * (d / 2);
    if (cause instanceof StatusError && cause.retryAfter > d) d = cause.retryAfter;
    return d;
  }
}

function decodeNouls(raw: string, n: number): [string, number[]] {
  let rb: { model?: string; answers?: Record<string, { noul?: number }> };
  try {
    rb = JSON.parse(raw);
  } catch (e) {
    throw new Error(`reading TypeSafe response: ${errText(e)}`);
  }
  const out: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const v = rb.answers?.[`q${i}`]?.noul;
    if (v === undefined || !Number.isFinite(v)) throw new Error(`TypeSafe response has no noul answer for q${i}`);
    out[i] = v;
  }
  return [rb.model ?? "", out];
}
