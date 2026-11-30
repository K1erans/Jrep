#!/usr/bin/env bun
import { errText } from "./text.ts";
import { cacheDir, clear, storePath } from "./store.ts";
import { DEFAULT_MAX_FILE_SIZE, DEFAULT_MODEL, NotAskedError, search, type Report } from "./engine.ts";
import { HTTPClient, type Client } from "./jev.ts";
import { json, noMatches, text } from "./output.ts";
import { keywords as questionKeywords } from "./prefilter.ts";
import { repo } from "./walk.ts";

interface Config {
  questions: string[];
  paths: string[];
  include: string[];
  exclude: string[];
  diff: boolean;
  diffBase: string;
  stripComments: boolean;
  prepass: boolean;
  keywords: string;
  refine: string;
  refineSet: boolean;
  threshold: number;
  top: number;
  json: boolean;
  noIgnore: boolean;
  tests: boolean;
  docs: boolean;
  maxFileSize: number;
  model: string;
  noCache: boolean;
  clearCache: boolean;
}

const EXIT_MATCH = 0, EXIT_NO_MATCH = 1, EXIT_ERROR = 2;
const maxListed = 10;

const usage = `usage: jrep [flags] "question" [path...]

Searches code by what it does, using TypeSafe's Jev model.
Prints matching line ranges, best first. Exit status: 0 match, 1 no match, 2 error.

  -q "question"          extra question, repeatable; answered in the same Jev calls
  -s                     keyword pre-pass first, fewer chunks sent to Jev
  --keywords 'a|b|c'     regex for the -s pre-pass (default: words from the question)
  --refine "earlier"     retry a reworded question cheaply: search only the 300 chunks
                         that best matched an earlier question (its answers are cached)
  --include 'src/**'     only search repo-relative paths matching glob (repeatable)
  --exclude 'vendor/**'  skip repo-relative paths matching glob (repeatable)
  --diff                 only search chunks touched by uncommitted git changes
  --diff-base main       only search chunks changed since ref (or git range a..b)
  --strip-comments       strip source comments before sending code to Jev
  --threshold 0.6        minimum probability to count as a match
  --top 10               maximum results per question (0 = no limit)
  --json                 one JSON object per match
  --no-ignore            also search gitignored files
  --tests                also search test files and test data (on by itself when a
                         question is about tests: "the test that covers retries")
  --docs                 also search documentation (Markdown, reStructuredText, AsciiDoc)
  --max-filesize 1M      skip larger files, listed on stderr (0 = no limit)
  --model jev-1.13.0     Jev model version
  --no-cache             don't read cached answers
  --clear-cache          delete this repo's cache and exit

Environment:
  TYPESAFE_API_KEY       API key (only needed when an answer isn't cached)
  TYPESAFE_BASE_URL      API base URL (default https://api.typesafe.ai)
  JREP_MAX_RPS           fixed requests per second ceiling; unset, jrep finds the
                         account's rate (starts at 320, or what it learned last
                         time, and tries up to 3200), halving on 429s
  JREP_MAX_TPS           fixed tokens per second ceiling (unset: starts at 400000
                         or the learned rate, tries up to 4000000). Setting
                         either turns off remembering the rate between runs
  JREP_CACHE_DIR         cache folder (default: jrep in the user cache folder)
  JREP_PARSER            parser backend routing (e.g. "typescript=c,go=tsasm")
  JREP_NO_DAEMON=1       don't start or use the background helper that keeps
                         connections to TypeSafe open between runs (see README)
`;

class HelpError extends Error {}

function parseSize(v: string): number {
  v = v.trim().toUpperCase().replace(/B$/, "");
  let mult = 1;
  if (v.endsWith("K")) mult = 1 << 10;
  else if (v.endsWith("M")) mult = 1 << 20;
  else if (v.endsWith("G")) mult = 1 << 30;
  if (mult > 1) v = v.slice(0, -1);
  const f = Number(v);
  if (v.trim() === "" || isNaN(f) || f < 0) throw new Error(`invalid size "${v}" (try 500K, 1M or 0)`);
  return Math.trunc(f * mult);
}

const goTrue = /^(1|t|T|true|TRUE|True)$/;
const goFalse = /^(0|f|F|false|FALSE|False)$/;
const goInt = /^[+-]?\d+$/;

const boolFlags = new Set(["diff", "strip-comments", "s", "json", "no-ignore", "tests", "docs", "no-cache", "clear-cache"]);
const valueFlags = new Set(["q", "include", "exclude", "diff-base", "keywords", "refine", "threshold", "top", "max-filesize", "model"]);

export function parseArgs(args: string[]): Config {
  const cfg: Config = {
    questions: [], paths: [], include: [], exclude: [], diff: false, diffBase: "", stripComments: false, prepass: false,
    keywords: "", refine: "", refineSet: false, threshold: 0.6, top: 10, json: false, noIgnore: false, tests: false,
    docs: false, maxFileSize: DEFAULT_MAX_FILE_SIZE, model: DEFAULT_MODEL, noCache: false, clearCache: false,
  };
  const extra: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.length < 2 || a[0] !== "-") {
      positional.push(a);
      continue;
    }
    let name = a.slice(a[1] === "-" ? 2 : 1);
    let value: string | undefined;
    const eq = name.indexOf("=");
    if (eq >= 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (name === "h" || name === "help") throw new HelpError();
    if (boolFlags.has(name)) {
      let on = true;
      if (value !== undefined) {
        if (goTrue.test(value)) on = true;
        else if (goFalse.test(value)) on = false;
        else throw new Error(`invalid boolean value "${value}" for -${name}: parse error`);
      }
      switch (name) {
        case "diff": cfg.diff = on; break;
        case "strip-comments": cfg.stripComments = on; break;
        case "s": cfg.prepass = on; break;
        case "json": cfg.json = on; break;
        case "no-ignore": cfg.noIgnore = on; break;
        case "tests": cfg.tests = on; break;
        case "docs": cfg.docs = on; break;
        case "no-cache": cfg.noCache = on; break;
        case "clear-cache": cfg.clearCache = on; break;
      }
      continue;
    }
    if (!valueFlags.has(name)) throw new Error(`flag provided but not defined: -${name}`);
    if (value === undefined) {
      if (i + 1 >= args.length) throw new Error(`flag needs an argument: -${name}`);
      value = args[++i];
    }
    switch (name) {
      case "q": extra.push(value); break;
      case "include": cfg.include.push(value); break;
      case "exclude": cfg.exclude.push(value); break;
      case "diff-base": cfg.diffBase = value; break;
      case "keywords": cfg.keywords = value; break;
      case "refine": cfg.refine = value; cfg.refineSet = true; break;
      case "threshold": {
        const f = Number(value);
        if (value.trim() === "" || isNaN(f)) throw new Error(`invalid value "${value}" for flag -threshold: parse error`);
        cfg.threshold = f;
        break;
      }
      case "top": {
        if (!goInt.test(value)) throw new Error(`invalid value "${value}" for flag -top: parse error`);
        cfg.top = parseInt(value, 10);
        break;
      }
      case "max-filesize":
        try {
          cfg.maxFileSize = parseSize(value);
        } catch (e) {
          throw new Error(`invalid value "${value}" for flag -max-filesize: ${errText(e)}`);
        }
        break;
      case "model": cfg.model = value; break;
    }
  }
  if (!cfg.clearCache) {
    if (positional.length === 0) throw new Error("missing question");
    cfg.questions = [positional[0], ...extra];
    positional.shift();
  }
  for (const q of cfg.questions) if (q.trim() === "") throw new Error("empty question");
  if (cfg.diffBase) cfg.diff = true;
  cfg.paths = positional.length ? positional : ["."];
  if (cfg.threshold < 0 || cfg.threshold > 1) throw new Error(`--threshold must be between 0 and 1, got ${cfg.threshold}`);
  if (cfg.top < 0) throw new Error(`--top must be 0 or more, got ${cfg.top}`);
  if (cfg.refineSet) {
    if (cfg.refine.trim() === "") throw new Error("empty --refine question");
    if (cfg.noCache) throw new Error("--refine reads cached answers for the earlier question; drop --no-cache");
  }
  if (cfg.keywords) {
    if (!cfg.prepass) throw new Error("--keywords only applies with -s");
    try {
      new RegExp(cfg.keywords, "iu");
    } catch (e) {
      throw new Error(`--keywords: ${errText(e)}`);
    }
  }
  return cfg;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function formatSize(n: number): string {
  if (n >= 2 ** 30 && n % 2 ** 30 === 0) return `${n / 2 ** 30} GB`;
  if (n >= 2 ** 20 && n % 2 ** 20 === 0) return `${n / 2 ** 20} MB`;
  if (n >= 2 ** 10 && n % 2 ** 10 === 0) return `${n / 2 ** 10} KB`;
  return `${n} bytes`;
}

function envRate(name: string): number {
  const v = process.env[name];
  if (!v) return 0;
  const f = Number(v);
  if (isNaN(f) || f <= 0) throw new Error(`${name} must be a positive number, got "${v}"`);
  return f;
}

class Out {
  out = "";
  err = "";
  pending: Promise<unknown> | null = null;
}

function reportSkipped(o: Out, rep: Report, cfg: Config) {
  if (rep.oversize.length) {
    const names: string[] = [];
    rep.oversize.forEach((f, i) => {
      if (i === maxListed) names.push(`and ${rep.oversize.length - maxListed} more`);
      if (i < maxListed) names.push(f.path);
    });
    o.err += `jrep: skipped ${rep.oversize.length} ${plural(rep.oversize.length, "file", "files")} over ${formatSize(cfg.maxFileSize)}: ${names.join(", ")} (use --max-filesize 0 to include)\n`;
  }
  if (rep.testsIncluded) o.err += "jrep: searching test files too, since the question is about tests\n";
  if (rep.tests > 0) o.err += `jrep: ${rep.tests} test ${plural(rep.tests, "file", "files")} not searched (use --tests to include)\n`;
  if (rep.generated > 0)
    o.err += `jrep: ${rep.generated} generated ${plural(rep.generated, "file", "files")} not searched (lockfiles, source maps, minified, SVG, node_modules, vendor; name ${plural(rep.generated, "it", "them")} to include)\n`;
  if (rep.translations > 0)
    o.err += `jrep: ${rep.translations} translation ${plural(rep.translations, "file", "files")} not searched (name ${plural(rep.translations, "it", "them")} to include)\n`;
  if (rep.docs > 0) o.err += `jrep: ${rep.docs} ${plural(rep.docs, "doc", "docs")} not searched (use --docs to include)\n`;
}

async function run(args: string[], o: Out): Promise<number> {
  let cfg: Config;
  try {
    cfg = parseArgs(args);
  } catch (e) {
    if (e instanceof HelpError) {
      o.out += usage;
      return EXIT_MATCH;
    }
    o.err += `jrep: ${errText(e)}\n\n${usage}`;
    return EXIT_ERROR;
  }
  try {
    if (cfg.clearCache) {
      await clear(storePath(cacheDir(), await repo(cfg.paths[0])));
      return EXIT_MATCH;
    }
    if (cfg.prepass && cfg.keywords === "" && questionKeywords(cfg.questions).length === 0)
      throw new Error("-s: no keywords left in the question after dropping common words; pass --keywords");
    const key = process.env.TYPESAFE_API_KEY ?? "";
    let client: Client | null = null;
    if (key) {
      client = new HTTPClient(key, {
        baseURL: process.env.TYPESAFE_BASE_URL || "",
        requestsPerSecond: envRate("JREP_MAX_RPS"),
        tokensPerSecond: envRate("JREP_MAX_TPS"),
        stateFile: cacheDir() + "/ratelimits.json",
      });
    }
    let warned = false;
    let rep: Report;
    try {
      rep = await search(
        {
          questions: cfg.questions,
          paths: cfg.paths,
          include: cfg.include,
          exclude: cfg.exclude,
          diff: cfg.diff,
          diffBase: cfg.diffBase,
          prepass: cfg.prepass,
          keywords: cfg.keywords,
          refine: cfg.refine,
          threshold: cfg.threshold,
          top: cfg.top,
          noIgnore: cfg.noIgnore,
          tests: cfg.tests,
          docs: cfg.docs,
          maxFileSize: cfg.maxFileSize === 0 ? -1 : cfg.maxFileSize,
          model: cfg.model,
          noCache: cfg.noCache,
          stripComments: cfg.stripComments,
          stream: client !== null,
          onCacheError: (err) => {
            if (warned) return;
            warned = true;
            o.err += `jrep: warning: cache not working: ${err.message}\n`;
          },
          onFiles: (r) => reportSkipped(o, r, cfg),
          onAsk: (n) => {
            o.err += `jrep: asking Jev about ${n} ${plural(n, "chunk", "chunks")}\n`;
            o.pending = Bun.write(Bun.stderr, o.err);
            o.err = "";
          },
        },
        client ?? { ask: () => Promise.reject(new Error("TYPESAFE_API_KEY is not set")) },
      );
    } catch (e) {
      if (e instanceof NotAskedError)
        throw new Error(`--refine: no cached answers for ${JSON.stringify(cfg.refine)}: ask it first, over the same files, or drop --refine`);
      throw e;
    }
    if (cfg.prepass && rep.chunks === 0 && cfg.refine === "") o.err += `jrep: -s kept 0 of ${rep.split} chunks (keywords: ${rep.keywords})\n`;
    if (cfg.refine !== "") o.err += `jrep: --refine: searched the ${rep.chunks} ${plural(rep.chunks, "chunk", "chunks")} that best matched ${JSON.stringify(cfg.refine)}\n`;
    if (cfg.json) {
      o.out += json(rep.results);
      o.err += noMatches(rep.results, cfg.threshold);
    } else o.out += text(rep.results, cfg.threshold);
    return rep.results.some((r) => r.matches.length > 0) ? EXIT_MATCH : EXIT_NO_MATCH;
  } catch (e) {
    o.err += `jrep: ${errText(e)}\n`;
    return EXIT_ERROR;
  }
}

async function main() {
  // SAFETY: Bun.unsafe.setJITPolicy exists in Bun 1.4 and is feature-checked by the optional call.
  (Bun.unsafe as { setJITPolicy?: (n: number) => void }).setJITPolicy?.(100);
  const o = new Out();
  const code = await run(process.argv.slice(2), o);
  if (o.pending) await o.pending;
  if (o.err) await Bun.write(Bun.stderr, o.err);
  if (o.out) await Bun.write(Bun.stdout, o.out);
  process.exit(code);
}

if (import.meta.main) void main();

export { run, Out };
