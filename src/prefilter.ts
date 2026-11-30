const stopwords = new Set(
  `a about all also an and any are as at be been being but by can code
  could did do does doing done each else every file files find for from
  function functions get gets has have how if in into is it its logic
  me method methods my no not of on one or our out part place should so
  some that the their them then there these this those to up us use
  used uses using was we were what when where whether which while who
  why will with would you your`.split(/\s+/).filter(Boolean),
);

const utf8Len = (s: string) => Buffer.byteLength(s);

const nonWord = /[^\p{L}\p{Nd}_]+/u;

function stem(w: string): string {
  const r = Array.from(w);
  if (r.length <= 4) return w;
  return r.slice(0, Math.max(4, r.length - 3)).join("");
}

export function keywords(questions: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const q of questions) {
    for (let w of q.toLowerCase().split(nonWord)) {
      if (utf8Len(w) < 2 || stopwords.has(w)) continue;
      w = stem(w);
      if (!seen.has(w)) {
        seen.add(w);
        out.push(w);
      }
    }
  }
  return out;
}

function quoteMeta(s: string): string {
  return s.replace(/[\\.+*?()|[\]{}^$]/g, "\\$&");
}

function foldRune(cp: number): number {
  const c = String.fromCodePoint(cp);
  let least = cp;
  for (const v of [c.toLowerCase(), c.toUpperCase(), c.toUpperCase().toLowerCase()]) {
    const cps = Array.from(v);
    if (cps.length === 1) least = Math.min(least, cps[0].codePointAt(0)!);
  }
  return least;
}

function fold(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) out += cp >= 0x61 && cp <= 0x7a ? String.fromCharCode(cp - 32) : ch;
    else out += String.fromCodePoint(foldRune(cp));
  }
  return out;
}

export class Filter {
  private re: RegExp;
  private words: Buffer[] | null = null;
  private foldedWords: string[] | null = null;
  readonly pattern: string;

  constructor(pattern: string, questions: string[]) {
    if (pattern === "") {
      const kws = keywords(questions);
      if (kws.length === 0) throw new Error("no keywords left in the question after dropping common words; pass keywords");
      pattern = kws.map(quoteMeta).join("|");
      this.foldedWords = kws.map(fold);
      this.words = this.foldedWords.map((w) => Buffer.from(w));
    }
    this.pattern = pattern;
    this.re = new RegExp(pattern, "iu");
  }

  keep(code: Uint8Array): boolean {
    if (!this.words) return this.re.test(Buffer.from(code.buffer, code.byteOffset, code.byteLength).toString());
    const n = code.length;
    let ascii = true;
    const up = Buffer.allocUnsafe(n);
    for (let i = 0; i < n; i++) {
      const c = code[i];
      if (c >= 0x80) {
        ascii = false;
        break;
      }
      up[i] = c >= 0x61 && c <= 0x7a ? c - 32 : c;
    }
    if (ascii) {
      for (const w of this.words) if (up.indexOf(w) >= 0) return true;
      return false;
    }
    const folded = fold(Buffer.from(code.buffer, code.byteOffset, code.byteLength).toString());
    for (const w of this.foldedWords!) if (folded.includes(w)) return true;
    return false;
  }
}
