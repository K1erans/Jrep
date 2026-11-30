import { asError, errText } from "./text.ts";
import { trace } from "./trace.ts";

interface BunStat {
  isDirectory(): boolean;
  isFile(): boolean;
}

interface Glob {
  segs: string[];
  baseOnly: boolean;
}

export interface LineRange {
  start: number;
  end: number;
}

export interface RootInfo {
  root: string;
  repo: string;
  inGit: boolean;
}

interface Rule {
  base: string;
  kind: "regex" | "exact" | "suffix" | "prefix";
  pat: string;
  re: RegExp | null;
  negate: boolean;
  dirOnly: boolean;
  anchor: boolean;
}

interface Failure {
  path: string;
  err: Error;
}

export interface Options {
  noIgnore: boolean;
  tests: boolean;
  docs: boolean;
  maxFileSize: number;
  include: string[];
  exclude: string[];
  diff: DiffScope | null;
}

export interface Found {
  path: string;
  rel: string;
  test: boolean;
  doc: boolean;
  named: boolean;
}

export interface Listing {
  root: string;
  repo: string;
  found: Found[];
  generated: number;
  translations: number;
  unreadable: { path: string; rel: string; err: Error }[];
}

type NodeFS = typeof import("node:fs");
let nodeFS: NodeFS | undefined;
// SAFETY: node:fs is Node's fs module.
const nfs = (): NodeFS => (nodeFS ??= require("node:fs") as NodeFS);

const NOTHING = 4503599627370495;
const present = (p: string) => Bun.file(p).lastModified !== NOTHING;
const isFolder = (p: string) => p === "." || Bun.file(p + "/.").lastModified !== NOTHING;

async function stat(p: string): Promise<BunStat> {
  if (!present(p)) throw new Error(`stat ${p}: no such file or directory`);
  const dir = isFolder(p);
  return { isDirectory: () => dir, isFile: () => !dir };
}

async function tryStat(p: string): Promise<BunStat | null> {
  if (!present(p)) return null;
  const dir = isFolder(p);
  return { isDirectory: () => dir, isFile: () => !dir };
}

const readText = async (p: string) => new TextDecoder().decode(Bun.mmap(p));
const fsRealpath = (p: string) => nfs().realpathSync(p);
function readDir(path: string): { name: string; isDir: boolean }[] {
  return nfs()
    .readdirSync(path, { withFileTypes: true })
    .map((e) => ({ name: e.name, isDir: e.isDirectory() }))
    // oxlint-disable-next-line unicorn/no-array-sort -- a fresh array from map(), sorted in place
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const isAbsolute = (p: string) => p.charCodeAt(0) === 47;

export function clean(p: string): string {
  if (p === "") return ".";
  const rooted = p.charCodeAt(0) === 47;
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!rooted) out.push("..");
      continue;
    }
    out.push(part);
  }
  const s = out.join("/");
  return rooted ? "/" + s : s || ".";
}

function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  if (i < 0) return ".";
  return clean(p.slice(0, i) || "/");
}

function baseOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function joinPath(a: string, b: string): string {
  return clean(a + "/" + b);
}

function escapes(rel: string): boolean {
  return rel === ".." || rel.startsWith("../");
}

function relPath(base: string, target: string): string | null {
  if (base === target) return ".";
  const b = base === "/" ? [] : base.split("/").slice(1);
  const t = target === "/" ? [] : target.split("/").slice(1);
  let i = 0;
  while (i < b.length && i < t.length && b[i] === t[i]) i++;
  const up = b.length - i;
  const parts = [...Array<string>(up).fill(".."), ...t.slice(i)];
  return parts.length ? parts.join("/") : ".";
}

function abs(p: string): string {
  return clean(isAbsolute(p) ? p : process.cwd() + "/" + p);
}

const cwd = process.cwd();

function realpath(p: string): string {
  const a = abs(p);
  return a === cwd ? a : fsRealpath(a);
}
async function exists(p: string): Promise<boolean> {
  return (await tryStat(p)) !== null;
}

function ext(name: string): string {
  const slash = name.lastIndexOf("/");
  const dot = name.lastIndexOf(".");
  return dot > slash ? name.slice(dot) : "";
}

function splitSlash(rel: string): [string, string] {
  const i = rel.lastIndexOf("/");
  return i >= 0 ? [rel.slice(0, i), rel.slice(i + 1)] : ["", rel];
}

function parts(dir: string): string[] {
  if (dir === "") return [];
  let a = 0, b = dir.length;
  while (a < b && dir.charCodeAt(a) === 47) a++;
  while (b > a && dir.charCodeAt(b - 1) === 47) b--;
  return a < b ? dir.slice(a, b).split("/") : [];
}

const asciiUpper = /[A-Z]/g;

function asciiLower(s: string): string {
  let upper = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 65 && c <= 90) upper = true;
    else if (c >= 128) return s.replace(asciiUpper, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
  }
  return upper ? s.toLowerCase() : s;
}

function eqFold(a: string, lowerB: string): boolean {
  return a.length === lowerB.length && asciiLower(a) === lowerB;
}

function suffixFold(s: string, lowerSuffix: string): boolean {
  return s.length >= lowerSuffix.length && asciiLower(s.slice(s.length - lowerSuffix.length)) === lowerSuffix;
}

export function isGenerated(rel: string): boolean {
  const i = rel.lastIndexOf("/");
  const dir = i >= 0 ? rel.slice(0, i) : "";
  const name = i >= 0 ? rel.slice(i + 1) : rel;
  if (dir !== "" && (dir.includes("node_modules") || dir.includes("vendor") || dir.includes("bower_components"))) {
    for (const part of parts(dir)) if (part === "node_modules" || part === "vendor" || part === "bower_components") return true;
  }
  return generatedName(name);
}

function generatedName(name: string): boolean {
  const e = ext(name);
  if (e.length < 3) return false;
  if (e === ".go" || e === ".c" || e === ".h" || e === ".py" || e === ".ts" || e === ".java" || e === ".rs" || e === ".tsx") return false;
  const stem = name.slice(0, name.length - e.length);
  const le = asciiLower(e);
  switch (e.length) {
    case 3:
      if (le === ".js") return eqFold(ext(stem), ".min");
      break;
    case 4:
      if (le === ".svg") return true;
      if (le === ".yml") return suffixFold(stem, ".lock") || suffixFold(stem, "-lock");
      if (le === ".sum") return eqFold(name, "go.sum") || eqFold(name, "go.work.sum");
      if (le === ".map") {
        const e2 = asciiLower(ext(stem));
        if (e2.length === 3) return e2 === ".js" || e2 === ".ts";
        if (e2.length === 4) return [".mjs", ".cjs", ".jsx", ".mts", ".cts", ".tsx", ".css"].includes(e2);
        return false;
      }
      if (le === ".mjs" || le === ".cjs" || le === ".css") return eqFold(ext(stem), ".min");
      break;
    case 5:
      if (le === ".lock") return true;
      if (le === ".json") return suffixFold(stem, ".lock") || suffixFold(stem, "-lock") || eqFold(name, "npm-shrinkwrap.json");
      if (le === ".yaml") return suffixFold(stem, ".lock") || suffixFold(stem, "-lock");
      break;
    case 6:
      return le === ".lockb";
    case 9:
      return le === ".lockfile";
  }
  return false;
}

export function isTest(rel: string): boolean {
  const i = rel.lastIndexOf("/");
  if (i >= 0) {
    let at = 0;
    while (at < i) {
      let end = rel.indexOf("/", at);
      if (end < 0 || end > i) end = i;
      if (end > at && isTestDir(rel.slice(at, end))) return true;
      at = end + 1;
    }
  }
  return testName(i >= 0 ? rel.slice(i + 1) : rel);
}

function isTestDir(part: string): boolean {
  if (suffixFold(part, ".tests")) return true;
  const l = asciiLower(part);
  switch (part.length) {
    case 4:
      return l === "test";
    case 5:
      return l === "tests";
    case 8:
      return l === "testdata" || l === "fixtures";
    case 9:
      return l === "__tests__" || l === "__mocks__";
    case 12:
      return l === "__fixtures__";
    case 13:
      return l === "__snapshots__";
  }
  return false;
}

const isLowerOrDigit = (c: string) => (c >= "a" && c <= "z") || (c >= "0" && c <= "9");

function isWordExt(e: string): boolean {
  if (e.length < 2) return false;
  for (let i = 1; i < e.length; i++) {
    const c = e.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95)) return false;
  }
  return true;
}

function testName(name: string): boolean {
  const e = ext(name);
  const stem = name.slice(0, name.length - e.length);
  if ((stem.endsWith("_test") || stem.endsWith("_unittest")) && isWordExt(e)) return true;
  switch (e) {
    case ".py":
      return name.startsWith("test_") || name === "test.py" || name === "tests.py" || name === "conftest.py";
    case ".rb":
      return stem.endsWith("_spec");
    case ".js": case ".jsx": case ".ts": case ".tsx":
    case ".cjs": case ".cjsx": case ".cts": case ".ctsx":
    case ".mjs": case ".mjsx": case ".mts": case ".mtsx": {
      const e2 = ext(stem);
      return e2 === ".test" || e2 === ".spec" || e2 === ".cy";
    }
    case ".java": case ".kt": case ".scala": case ".cs": case ".php": case ".swift":
      for (const suffix of ["Test", "Tests", "IT", "Spec"]) {
        if (stem.endsWith(suffix)) {
          const before = stem.slice(0, stem.length - suffix.length);
          if (before !== "" && isLowerOrDigit(before[before.length - 1])) return true;
        }
      }
  }
  return false;
}

export function isDoc(rel: string): boolean {
  const dot = rel.lastIndexOf(".");
  if (dot < 0) return false;
  const len = rel.length - dot;
  if (len !== 3 && len !== 4 && len !== 5 && len !== 9) return false;
  const e = asciiLower(ext(rel));
  return e === ".md" || e === ".mdx" || e === ".rst" || e === ".adoc" || e === ".markdown" || e === ".asciidoc";
}

const translationExts = new Set([".po", ".pot", ".xlf", ".arb", ".xliff", ".strings", ".stringsdict"]);
const translationDataExts = new Set([".yml", ".xml", ".json", ".yaml", ".toml", ".properties"]);

export function isTranslation(rel: string): boolean {
  const dot = rel.lastIndexOf(".");
  if (dot < 0 || rel.length - dot < 3 || rel.length - dot > 12) return false;
  const [dir, name] = splitSlash(rel);
  const e = asciiLower(ext(name));
  if (e === "") return false;
  if (!translationExts.has(e) && !translationDataExts.has(e)) return false;
  if ([".po", ".pot", ".xlf", ".arb", ".xliff", ".strings", ".stringsdict"].includes(e)) return true;
  if (![".yml", ".xml", ".json", ".yaml", ".toml", ".properties"].includes(e)) return false;
  for (const part of parts(dir)) {
    if (["i18n", "l10n", "lang", "langs", "locale", "locales", "translation", "translations"].includes(asciiLower(part))) return true;
  }
  return false;
}

export function pathMatch(pattern: string, name: string): boolean | null {
  const re = globSegment(pattern);
  return re === null ? null : re.test(name);
}

const segCache = new Map<string, RegExp | null>();

function globSegment(p: string): RegExp | null {
  let re = segCache.get(p);
  if (re !== undefined) return re;
  let out = "^";
  let ok = true;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "\\") {
      if (i + 1 >= p.length) { ok = false; break; }
      out += escapeRe(p[++i]);
    } else if (c === "[") {
      let j = i + 1;
      let cls = "";
      if (p[j] === "^") { cls += "^"; j++; }
      let closed = false;
      let first = true;
      for (; j < p.length; j++) {
        const d = p[j];
        if (d === "]" && !first) { closed = true; break; }
        first = false;
        if (d === "\\") {
          if (j + 1 >= p.length) break;
          cls += escapeRe(p[++j]);
        } else if (d === "-") cls += "-";
        else cls += escapeRe(d);
      }
      if (!closed) { ok = false; break; }
      out += "[" + cls + "]";
      i = j;
    } else out += escapeRe(c);
  }
  re = ok ? new RegExp(out + "$", "s") : null;
  segCache.set(p, re);
  return re;
}

function escapeRe(c: string): string {
  return c.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

function compileGlob(pattern: string): Glob {
  let p = pattern.trim();
  if (p === "") throw new Error("empty glob pattern");
  p = p.replaceAll("\\", "/");
  while (p.startsWith("./")) p = p.slice(2);
  if (p.startsWith("/")) p = p.slice(1);
  if (p.endsWith("/")) p += "**";
  const segs = p.split("/");
  for (const s of segs) if (s !== "**" && pathMatch(s, "") === null) throw new Error(`invalid glob "${pattern}": syntax error in pattern`);
  return { segs, baseOnly: !p.includes("/") };
}

function globMatch(g: Glob, rel: string): boolean {
  rel = rel.replaceAll("\\", "/");
  if (rel.startsWith("./")) rel = rel.slice(2);
  if (rel.startsWith("/")) rel = rel.slice(1);
  if (g.baseOnly) return pathMatch(g.segs[0], baseOf(rel) || ".") === true;
  return matchSegments(g.segs, 0, rel.split("/"), 0);
}

function matchSegments(pat: string[], pi: number, name: string[], ni: number): boolean {
  while (pi < pat.length) {
    if (pat[pi] === "**") {
      while (pi + 1 < pat.length && pat[pi + 1] === "**") pi++;
      if (pi === pat.length - 1) return true;
      for (let i = ni; i <= name.length; i++) if (matchSegments(pat, pi + 1, name, i)) return true;
      return false;
    }
    if (ni >= name.length) return false;
    if (pathMatch(pat[pi], name[ni]) !== true) return false;
    pi++;
    ni++;
  }
  return ni === name.length;
}

export class PathFilter {
  private include: Glob[];
  private exclude: Glob[];
  constructor(include: string[], exclude: string[]) {
    this.include = include.map((p) => {
      try { return compileGlob(p); } catch (e) { throw new Error(`include: ${errText(e)}`); }
    });
    this.exclude = exclude.map((p) => {
      try { return compileGlob(p); } catch (e) { throw new Error(`exclude: ${errText(e)}`); }
    });
  }
  keep(rel: string): boolean {
    if (this.include.length && !this.include.some((g) => globMatch(g, rel))) return false;
    return !this.exclude.some((g) => globMatch(g, rel));
  }
}

export class DiffScope {
  files = new Map<string, LineRange[] | null>();
  hasFile(rel: string): boolean {
    return this.files.has(rel);
  }
  overlaps(rel: string, start: number, end: number): boolean {
    const ranges = this.files.get(rel);
    if (ranges === undefined) return false;
    if (!ranges || ranges.length === 0) return true;
    return ranges.some((r) => start <= r.end && end >= r.start);
  }
}

function runGit(dir: string, args: string[]): Uint8Array {
  const r = Bun.spawnSync(["git", ...args], { cwd: dir, env: { ...process.env, LC_ALL: "C" }, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) {
    const msg = r.stderr.toString().trim();
    throw new Error(msg || `git ${args.join(" ")} failed`);
  }
  return r.stdout;
}

export async function diff(dir: string, base: string): Promise<DiffScope> {
  const root = await gitTop(dir || ".");
  if (!root) throw new Error("diff requires a git repository");
  let includeUntracked = true;
  let args: string[];
  const common = ["-c", "core.quotepath=false", "diff", "--no-color", "-U0", "--no-ext-diff"];
  if (base === "") {
    const head = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "HEAD"], { cwd: root });
    if (head.exitCode !== 0) {
      const scope = new DiffScope();
      for (const n of runGit(root, ["-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).toString().split("\0")) if (n) scope.files.set(n, null);
      return scope;
    }
    args = [...common, "HEAD"];
  } else if (base.includes("..")) {
    includeUntracked = false;
    args = [...common, base];
  } else {
    let ref = base;
    try {
      const mb = runGit(root, ["merge-base", base, "HEAD"]).toString().trim();
      if (mb) ref = mb;
    } catch {}
    args = [...common, ref];
  }
  let out: Uint8Array;
  try {
    out = runGit(root, args);
  } catch (e) {
    throw new Error(`git diff: ${errText(e)}`);
  }
  const scope = parseUnifiedDiff(out.toString());
  if (includeUntracked) {
    let un: Uint8Array;
    try {
      un = runGit(root, ["-c", "core.quotepath=false", "ls-files", "-z", "--others", "--exclude-standard"]);
    } catch (e) {
      throw new Error(`git ls-files untracked: ${errText(e)}`);
    }
    for (const n of un.toString().split("\0")) if (n && !scope.files.has(n)) scope.files.set(n, null);
  }
  return scope;
}

function parseUnifiedDiff(text: string): DiffScope {
  const scope = new DiffScope();
  let cur = "";
  let isNew = false, isRenamed = false, isDeleted = false, hasHunk = false;
  const flush = () => {
    if (cur === "" || isDeleted) return;
    if (isNew || (isRenamed && !hasHunk)) scope.files.set(cur, null);
  };
  for (let line of text.split("\n")) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.startsWith("diff --git ")) {
      flush();
      cur = "";
      isNew = isRenamed = isDeleted = hasHunk = false;
    } else if (line.startsWith("new file mode ")) isNew = true;
    else if (line.startsWith("deleted file mode ")) isDeleted = true;
    else if (line.startsWith("rename to ")) {
      isRenamed = true;
      cur = line.slice("rename to ".length);
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4);
      if (p === "/dev/null") {
        isDeleted = true;
        cur = "";
      } else cur = p.startsWith("b/") ? p.slice(2) : p;
    } else if (line.startsWith("@@ ")) {
      if (cur === "" || isDeleted || isNew) continue;
      const r = parseHunkHeader(line);
      if (r) {
        hasHunk = true;
        const list = scope.files.get(cur);
        if (list) list.push(r);
        else scope.files.set(cur, [r]);
      }
    }
  }
  flush();
  return scope;
}

function parseHunkHeader(line: string): LineRange | null {
  const plus = line.indexOf(" +");
  if (plus < 0) return null;
  let rest = line.slice(plus + 2);
  const end = rest.search(/[ \t]/);
  if (end >= 0) rest = rest.slice(0, end);
  const [s, c] = rest.split(",", 2);
  if (!/^[+-]?\d+$/.test(s)) return null;
  const start = parseInt(s, 10);
  let count = 1;
  if (c !== undefined) {
    if (!/^[+-]?\d+$/.test(c)) return null;
    count = parseInt(c, 10);
  }
  if (count === 0) return start < 1 ? { start: 1, end: 1 } : { start, end: start + 1 };
  return { start, end: start + count - 1 };
}

async function findGitDirect(resolved: string): Promise<[string, string] | null> {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_CEILING_DIRECTORIES) return null;
  let cur = resolved;
  for (;;) {
    const dotGit = joinPath(cur, ".git");
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- walks up one folder at a time until it finds .git
      const fi = await tryStat(dotGit);
      if (fi?.isDirectory()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- walks up one folder at a time until it finds .git
        if (await exists(joinPath(dotGit, "HEAD"))) return [cur, cur];
      } else if (fi?.isFile()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- walks up one folder at a time until it finds .git
        const line = (await readText(dotGit)).trim();
        if (line.startsWith("gitdir:")) {
          let gd = line.slice(7).trim();
          if (!isAbsolute(gd)) gd = joinPath(cur, gd);
          try { gd = realpath(gd); } catch {}
          let common = gd;
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- walks up one folder at a time until it finds .git
            let c = (await readText(joinPath(gd, "commondir"))).trim();
            if (!isAbsolute(c)) c = joinPath(gd, c);
            try { common = realpath(c); } catch { common = clean(c); }
          } catch {}
          if (baseOf(common) === ".git") return [cur, dirOf(common)];
          return [cur, common];
        }
      }
    } catch {}
    const parent = dirOf(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

async function gitTop(dir: string): Promise<string> {
  try {
    const found = await findGitDirect(realpath(abs(dir)));
    if (found) return found[0];
  } catch {}
  const r = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd: dir });
  if (r.exitCode !== 0) return "";
  const top = r.stdout.toString().trim();
  try { return realpath(top); } catch { return top; }
}

function repoOf(root: string): string {
  const r = Bun.spawnSync(["git", "rev-parse", "--git-common-dir"], { cwd: root });
  if (r.exitCode !== 0) return root;
  let common = r.stdout.toString().trim();
  if (!isAbsolute(common)) common = joinPath(root, common);
  try { common = realpath(common); } catch {}
  return baseOf(common) === ".git" ? dirOf(common) : common;
}

export async function findRoot(path: string): Promise<RootInfo> {
  const info = await stat(path);
  const dir = info.isDirectory() ? path : dirOf(path);
  const resolved = realpath(abs(dir));
  const found = await findGitDirect(resolved);
  if (found) return { root: found[0], repo: found[1], inGit: true };
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) {
    const top = await gitTop(dir);
    if (top) return { root: top, repo: repoOf(top), inGit: true };
  }
  return { root: resolved, repo: resolved, inGit: false };
}

export async function repo(path: string): Promise<string> {
  return (await findRoot(path)).repo;
}

function relTo(root: string, path: string): string {
  try {
    let a = abs(path);
    try { a = realpath(a); } catch {}
    const rel = relPath(root, a);
    if (rel !== null && !escapes(rel)) return rel;
  } catch {}
  return path;
}

function ruleMatch(r: Rule, subject: string): boolean {
  switch (r.kind) {
    case "exact":
      return subject === r.pat;
    case "suffix":
      return subject.endsWith(r.pat);
    case "prefix":
      return subject.length > r.pat.length && subject[r.pat.length] === "/" && subject.startsWith(r.pat);
    default:
      return r.re!.test(subject);
  }
}

class RuleSet {
  constructor(readonly rules: Rule[]) {}
  ignored(path: string, isDir: boolean): boolean {
    const name = baseOf(path);
    let base: string | null = null, rel = "";
    for (let i = this.rules.length - 1; i >= 0; i--) {
      const r = this.rules[i];
      if (r.dirOnly && !isDir) continue;
      let subject = name;
      if (r.anchor) {
        if (r.base !== base) {
          base = r.base;
          rel = relUnder(r.base, path);
        }
        if (rel === "") continue;
        subject = rel;
      }
      if (ruleMatch(r, subject)) return !r.negate;
    }
    return false;
  }
  with(dir: string): RuleSet {
    const own = readGitignore(dir);
    return own.length ? new RuleSet([...this.rules, ...own]) : this;
  }
}

function relUnder(base: string, path: string): string {
  if (base === ".") return path === "." || escapes(path) ? "" : path;
  if (path.length > base.length && path[base.length] === "/" && path.startsWith(base)) return path.slice(base.length + 1);
  const r = relPath(abs(base), abs(path));
  return r !== null && !escapes(r) ? r : "";
}

function readGitignore(dir: string): Rule[] {
  let data: string;
  try {
    data = nfs().readFileSync(joinPath(dir, ".gitignore"), "utf8");
  } catch {
    return [];
  }
  const out: Rule[] = [];
  for (const line of data.split(/(?<=\n)/)) {
    const r = parseRule(dir, line);
    if (r) out.push(r);
  }
  return out;
}

const hasGlobMeta = (s: string) => /[*?[\\]/.test(s);

function parseRule(base: string, line: string): Rule | null {
  line = line.replace(/[ \t\r\n]+$/, "");
  if (line === "" || line.startsWith("#")) return null;
  const r: Rule = { base, kind: "exact", pat: "", re: null, negate: false, dirOnly: false, anchor: false };
  if (line.startsWith("!")) {
    r.negate = true;
    line = line.slice(1);
  } else if (line.startsWith("\\")) line = line.slice(1);
  if (line.endsWith("/")) {
    r.dirOnly = true;
    line = line.replace(/\/+$/, "");
  }
  r.anchor = line.includes("/");
  if (line.startsWith("/")) line = line.slice(1);
  if (line === "") return null;
  if (!hasGlobMeta(line)) {
    r.pat = line;
    return r;
  }
  if (!r.anchor && line.startsWith("*") && !hasGlobMeta(line.slice(1))) {
    r.kind = "suffix";
    r.pat = line.slice(1);
    return r;
  }
  if (r.anchor && line.endsWith("/**") && !hasGlobMeta(line.slice(0, -3))) {
    r.kind = "prefix";
    r.pat = line.slice(0, -3);
    return r;
  }
  try {
    r.re = new RegExp("^" + globToRegexp(line) + "$", "s");
  } catch {
    return null;
  }
  r.kind = "regex";
  return r;
}

function globToRegexp(glob: string): string {
  let b = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith("**/", i) && (i === 0 || glob[i - 1] === "/")) {
      b += "(?:.*/)?";
      i += 2;
    } else if (glob.slice(i) === "/**") {
      b += "/.*";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      b += ".*";
      i++;
    } else if (c === "*") b += "[^/]*";
    else if (c === "?") b += "[^/]";
    else if (c === "\\" && i + 1 < glob.length) b += escapeRe(glob[++i]);
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) {
        b += "\\[";
        continue;
      }
      let cls = glob.slice(i + 1, end);
      if (cls.startsWith("!")) cls = "^" + cls.slice(1);
      b += "[" + cls.replaceAll("\\", "\\\\") + "]";
      i = end;
    } else b += escapeRe(c);
  }
  return b;
}

function walkDir(dir: string, ignore: boolean): [string[], Failure[]] {
  dir = clean(dir);
  const files: string[] = [];
  const failed: Failure[] = [];
  const join = (parent: string, name: string) => (parent === "." ? name : parent + "/" + name);
  const read = readDir;
  const rootEntries = read(dir);
  let rootRules = new RuleSet([]);
  if (ignore && rootEntries.some((e) => e.name === ".gitignore")) rootRules = rootRules.with(dir);
  const stack: [string, RuleSet][] = [];
  const visit = (path: string, entries: { name: string; isDir: boolean }[], rules: RuleSet) => {
    for (const e of entries) {
      const p = join(path, e.name);
      if (e.isDir) {
        if (e.name === ".git") continue;
        if (ignore && rules.ignored(p, true)) continue;
        stack.push([p, rules]);
        continue;
      }
      if (!ignore || !rules.ignored(p, false)) files.push(p);
    }
  };
  visit(dir, rootEntries, rootRules);
  while (stack.length) {
    const [p, rules] = stack.pop()!;
    let ents: { name: string; isDir: boolean }[];
    try {
      ents = read(p);
    } catch (e) {
      // SAFETY: readdirSync throws ErrnoException.
      if ((e as { code?: string }).code !== "ENOENT") failed.push({ path: p, err: asError(e) });
      continue;
    }
    const rs = ignore && ents.some((e) => e.name === ".gitignore") ? rules.with(p) : rules;
    visit(p, ents, rs);
  }
  return [files, failed];
}

const trailingCR = /\r$/;
const trailingSlash = /\/$/;

const gitWarnPrefix = "warning: could not open directory '";

function unopenedDirs(dir: string, stderr: string): Failure[] {
  if (!stderr.includes(gitWarnPrefix)) return [];
  const r = Bun.spawnSync(["git", "rev-parse", "--show-prefix"], { cwd: dir });
  const prefix = r.stdout.toString().trim();
  const out: Failure[] = [];
  for (let line of stderr.split("\n")) {
    line = line.replace(trailingCR, "");
    if (!line.startsWith(gitWarnPrefix)) continue;
    const rest = line.slice(gitWarnPrefix.length);
    const end = rest.lastIndexOf("': ");
    if (end < 0) continue;
    let name = rest.slice(0, end);
    const reason = rest.slice(end + 3);
    if (name.startsWith(prefix)) name = name.slice(prefix.length);
    name = name.replace(trailingSlash, "");
    const p = joinPath(dir, name);
    if (!nfs().existsSync(p)) continue;
    out.push({ path: p, err: new Error(`open ${p}: ${reason}`) });
  }
  return out;
}

function gitFiles(dir: string): [string[], Failure[]] {
  trace("spawn");
  const r = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: dir,
    env: { ...process.env, LC_ALL: "C" },
    stdout: "pipe",
    stderr: "pipe",
  });
  trace("spawned");
  const stderr = r.stderr.toString();
  if (r.exitCode !== 0) throw new Error(`git ls-files in ${dir}: exit status ${r.exitCode}: ${stderr.trim()}`);
  const d = clean(dir);
  const prefix = d === "." ? "" : d + "/";
  const out: string[] = [];
  for (const n of r.stdout.toString().split("\0")) if (n) out.push(prefix + n);
  return [out, unopenedDirs(dir, stderr)];
}

export async function list(paths: string[], opts: Options): Promise<Listing> {
  const filter = opts.include.length || opts.exclude.length ? new PathFilter(opts.include, opts.exclude) : null;
  if (paths.length === 0) paths = ["."];
  const { root, repo: repoDir, inGit } = await findRoot(paths[0]);
  trace("root");
  const res: Listing = { root, repo: repoDir, found: [], generated: 0, translations: 0, unreadable: [] };
  const dedupe = paths.length > 1;
  const seen = new Set<string>();
  const relOf = (display: string, base: string, baseRel: string): [string, string] => {
    let below: string;
    if (base === ".") below = display;
    else if (display === base) below = ".";
    else if (display.length > base.length && display[base.length] === "/" && display.startsWith(base)) below = display.slice(base.length + 1);
    else {
      const r = relPath(abs(base), abs(display));
      below = r ?? "";
    }
    let rel = below;
    if (baseRel !== ".") {
      if (below === ".") rel = baseRel;
      else if (below !== "") rel = baseRel + "/" + below;
      else rel = clean(baseRel + "/" + below);
    }
    return [below, rel];
  };
  const add = (display: string, base: string, baseRel: string, named: boolean) => {
    if (dedupe) {
      if (seen.has(display)) return;
      seen.add(display);
    }
    const [below, rel] = relOf(display, base, baseRel);
    if ((filter && !filter.keep(rel)) || (opts.diff && !opts.diff.hasFile(rel))) return;
    if (isGenerated(below)) {
      res.generated++;
      return;
    }
    if (isTranslation(below)) {
      res.translations++;
      return;
    }
    res.found.push({ path: display, rel, test: !opts.tests && isTest(below), doc: !opts.docs && isDoc(below), named });
  };
  const ignore = !opts.noIgnore;
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i];
    // oxlint-disable-next-line eslint/no-await-in-loop -- paths are listed in the order named, as Jrep's walk does
    const info = await stat(p);
    const baseRel = relTo(root, p);
    const cleanBase = clean(p);
    if (!info.isDirectory()) {
      add(cleanBase, cleanBase, baseRel, true);
      continue;
    }
    let names: string[], failed: Failure[];
    // oxlint-disable-next-line eslint/no-await-in-loop -- paths are listed in the order named, as Jrep's walk does
    if (ignore && ((i === 0 && inGit) || (i > 0 && (await gitTop(p)) !== ""))) [names, failed] = gitFiles(p);
    else [names, failed] = walkDir(p, ignore);
    trace(`git ${names.length}`);
    jitForFiles(names.length);
    for (const n of names) add(n, cleanBase, baseRel, false);
    for (const f of failed) {
      const display = clean(f.path);
      if (dedupe) {
        if (seen.has(display)) continue;
        seen.add(display);
      }
      const [, rel] = relOf(display, cleanBase, baseRel);
      res.unreadable.push({ path: display, rel, err: f.err });
    }
  }
  const f = res.found;
  let sorted = true;
  for (let i = 1; i < f.length && sorted; i++) if (f[i - 1].path > f[i].path) sorted = false;
  // oxlint-disable-next-line unicorn/no-array-sort -- res.found is this function's own fresh array
  if (!sorted) f.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return res;
}

export function jitForFiles(n: number): void {
  if (n < 300) return;
  // SAFETY: Bun.unsafe.setJITPolicy exists in the Bun this package builds with; the optional call covers older ones.
  (Bun.unsafe as { setJITPolicy?: (n: number) => void }).setJITPolicy?.(n >= 1000 ? 2 : 16);
}
