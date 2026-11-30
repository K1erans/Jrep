import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";

export interface Stat {
  isFile: boolean;
  isDir: boolean;
  size: number;
}

export interface Ident {
  dev: number;
  ino: number;
  size: number;
  mtS: number;
  mtN: number;
  ctS: number;
  ctN: number;
}

export interface Opened {
  fd: number;
  code: string;
  isFile: boolean;
  size: number;
  ident: Ident | null;
}

type NodeFS = typeof import("node:fs");
let nodeFS: NodeFS | undefined;
// SAFETY: node:fs is Node's fs module.
const fs = (): NodeFS => (nodeFS ??= require("node:fs") as NodeFS);

const native = process.platform === "linux" && process.arch === "x64";

const symbols = {
  open: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64_fast },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
  fstat: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  stat: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.u32], returns: FFIType.i32 },
  write: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64_fast },
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  rename: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  mkdir: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
} as const;

let lib: ReturnType<typeof dlopen<typeof symbols>>["symbols"] | null | undefined;
function libcNow() {
  if (lib === undefined) lib = native ? dlopen("libc.so.6", symbols).symbols : null;
  return lib;
}

const AT_FDCWD = -100;
const O_WRONLY = 1, O_RDWR = 2, O_CREAT = 0o100, O_APPEND = 0o2000;
const LOCK_EX = 2, LOCK_UN = 8;

const O_RDONLY = 0, O_CLOEXEC = 0o2000000;
const S_IFMT = 0o170000, S_IFREG = 0o100000, S_IFDIR = 0o040000;

const statWords = new Uint32Array(36);
const pathBuf = new Uint8Array(8192);
const enc = new TextEncoder();

function statPtrNow(): Pointer {
  return ptr(statWords);
}

function cpath(path: string): Pointer {
  const r = enc.encodeInto(path, pathBuf);
  if (r.read !== path.length || r.written >= pathBuf.length) throw new Error(`path too long: ${path.slice(0, 80)}…`);
  pathBuf[r.written] = 0;
  return ptr(pathBuf);
}

const u64 = (lo: number) => statWords[lo] + statWords[lo + 1] * 0x100000000;

export class FSError extends Error {
  constructor(
    readonly code: string,
    op: string,
    path: string,
  ) {
    super(`${op} ${path}: ${code === "ENOENT" ? "no such file or directory" : code === "EACCES" ? "permission denied" : code.toLowerCase()}`);
  }
}

function modeOf(): number {
  return statWords[6] & S_IFMT;
}

function identFromBuf(): Ident {
  return { dev: u64(0), ino: u64(2), size: u64(12), mtS: u64(22), mtN: statWords[24], ctS: u64(26), ctN: statWords[28] };
}

export function stat(path: string): Stat {
  if (!libcNow()) {
    const s = fs().statSync(path);
    return { isFile: s.isFile(), isDir: s.isDirectory(), size: s.size };
  }
  if (libcNow()!.stat(cpath(path), statPtrNow()) !== 0) {
    fs().statSync(path);
    throw new FSError("EIO", "stat", path);
  }
  const m = modeOf();
  return { isFile: m === S_IFREG, isDir: m === S_IFDIR, size: u64(12) };
}

export function tryStat(path: string): Stat | null {
  if (!libcNow()) {
    try {
      return stat(path);
    } catch {
      return null;
    }
  }
  if (libcNow()!.stat(cpath(path), statPtrNow()) !== 0) return null;
  const m = modeOf();
  return { isFile: m === S_IFREG, isDir: m === S_IFDIR, size: u64(12) };
}

export function exists(path: string): boolean {
  if (!libcNow()) return fs().existsSync(path);
  return libcNow()!.stat(cpath(path), statPtrNow()) === 0;
}

export function ident(path: string): Ident | null {
  if (!libcNow()) {
    try {
      const s = fs().statSync(path, { bigint: true });
      if (!s.isFile()) return null;
      return { dev: Number(s.dev), ino: Number(s.ino), size: Number(s.size), mtS: Number(s.mtimeNs / 1000000000n), mtN: Number(s.mtimeNs % 1000000000n), ctS: Number(s.ctimeNs / 1000000000n), ctN: Number(s.ctimeNs % 1000000000n) };
    } catch {
      return null;
    }
  }
  if (libcNow()!.stat(cpath(path), statPtrNow()) !== 0 || modeOf() !== S_IFREG) return null;
  return identFromBuf();
}

export function realpath(path: string): string {
  return fs().realpathSync(path);
}

export function readText(path: string): string {
  return Buffer.from(readAll(path)).toString();
}

export function readAll(path: string): Uint8Array {
  const f = openFile(path);
  if (f.fd < 0) throw new FSError(f.code, "open", path);
  try {
    return readFd(f.fd, f.size, null);
  } finally {
    closeFd(f.fd);
  }
}

const failed = (code: string): Opened => ({ fd: -1, code, isFile: false, size: 0, ident: null });

function codeOf(e: NodeJS.ErrnoException): string {
  return e.code ?? "EIO";
}

export function openFile(path: string): Opened {
  if (!libcNow()) {
    try {
      const fd = fs().openSync(path, "r");
      const s = fs().fstatSync(fd);
      return { fd, code: "", isFile: s.isFile(), size: s.size, ident: null };
    } catch (e) {
      // SAFETY: node:fs throws ErrnoException.
      return failed(codeOf(e as NodeJS.ErrnoException));
    }
  }
  const fd = libcNow()!.open(cpath(path), O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    try {
      fs().closeSync(fs().openSync(path, "r"));
      return failed("EIO");
    } catch (e) {
      // SAFETY: node:fs throws ErrnoException.
      return failed(codeOf(e as NodeJS.ErrnoException));
    }
  }
  if (libcNow()!.fstat(fd, statPtrNow()) !== 0) {
    libcNow()!.close(fd);
    return failed("EIO");
  }
  const isFile = modeOf() === S_IFREG;
  return { fd, code: "", isFile, size: u64(12), ident: isFile ? identFromBuf() : null };
}

export function readInto(fd: number, dst: Uint8Array, off: number, n: number): number {
  if (!libcNow()) return fs().readSync(fd, dst, off, n, null);
  if (n <= 0) return 0;
  // SAFETY: bun:ffi returns a number for FFIType.i64_fast and a pointer for FFIType.ptr.
  const r = libcNow()!.read(fd, ptr(dst, off), n) as number;
  if (r < 0) throw new FSError("EIO", "read", String(fd));
  return r;
}

export function readFd(fd: number, size: number, scratch: Uint8Array | null): Uint8Array {
  let buf = scratch && scratch.length >= size + 1 ? scratch : Buffer.allocUnsafeSlow(size + 1);
  let n = 0;
  for (;;) {
    if (n === buf.length) {
      const grown = Buffer.allocUnsafeSlow(buf.length * 2);
      grown.set(buf.subarray(0, n));
      buf = grown;
    }
    const m = readInto(fd, buf, n, buf.length - n);
    if (m === 0) break;
    n += m;
  }
  return buf.subarray(0, n);
}

export function closeFd(fd: number): void {
  if (!libcNow()) fs().closeSync(fd);
  else libcNow()!.close(fd);
}

export function mkdirAll(path: string): void {
  if (exists(path)) return;
  if (!libcNow()) {
    fs().mkdirSync(path, { recursive: true });
    return;
  }
  const parent = path.slice(0, path.lastIndexOf("/"));
  if (parent && !exists(parent)) mkdirAll(parent);
  libcNow()!.mkdir(cpath(path), 0o755);
}

function writeAll(fd: number, b: Uint8Array): void {
  if (!libcNow()) {
    fs().writeSync(fd, b);
    return;
  }
  let at = 0;
  while (at < b.length) {
    // SAFETY: bun:ffi returns a number for FFIType.i64_fast and a pointer for FFIType.ptr.
    const n = libcNow()!.write(fd, ptr(b, at), b.length - at) as number;
    if (n <= 0) throw new FSError("EIO", "write", String(fd));
    at += n;
  }
}

export function appendFile(path: string, b: Uint8Array, _fresh = false): void {
  if (!libcNow()) {
    fs().appendFileSync(path, b);
    return;
  }
  const fd = libcNow()!.openat(AT_FDCWD, cpath(path), O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o644);
  if (fd < 0) throw new FSError("EIO", "open", path);
  try {
    writeAll(fd, b);
  } finally {
    libcNow()!.close(fd);
  }
}

export function replaceFile(path: string, b: Uint8Array): void {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  const l = libcNow();
  if (!l) {
    fs().writeFileSync(tmp, b);
    fs().renameSync(tmp, path);
    return;
  }
  const O_TRUNC = 0o1000;
  const fd = l.openat(AT_FDCWD, cpath(tmp), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0o644);
  if (fd < 0) throw new FSError("EIO", "open", tmp);
  try {
    writeAll(fd, b);
  } finally {
    l.close(fd);
  }
  const from = Buffer.from(tmp + "\0"), to = Buffer.from(path + "\0");
  if (l.rename(ptr(from), ptr(to)) !== 0) throw new FSError("EIO", "rename", tmp);
}

function sameFile(fd: number, path: string): boolean {
  if (libcNow()!.fstat(fd, statPtrNow()) !== 0) return false;
  const ino = u64(2), dev = u64(0);
  if (libcNow()!.stat(cpath(path), statPtrNow()) !== 0) return false;
  return u64(2) === ino && u64(0) === dev;
}

function lockFile(path: string): number {
  for (;;) {
    const fd = libcNow()!.openat(AT_FDCWD, cpath(path), O_RDWR | O_CREAT | O_APPEND | O_CLOEXEC, 0o644);
    if (fd < 0) throw new FSError("EIO", "open", path);
    libcNow()!.flock(fd, LOCK_EX);
    if (sameFile(fd, path)) return fd;
    libcNow()!.close(fd);
  }
}

export function appendLocked(path: string, recs: Uint8Array, magic: number): void {
  const head = new Uint32Array([magic, 0]);
  if (!libcNow()) {
    if (!exists(path)) fs().writeFileSync(path, new Uint8Array(head.buffer));
    fs().appendFileSync(path, recs);
    return;
  }
  const fd = lockFile(path);
  try {
    if (libcNow()!.fstat(fd, statPtrNow()) === 0 && u64(12) === 0) writeAll(fd, new Uint8Array(head.buffer));
    writeAll(fd, recs);
  } finally {
    libcNow()!.flock(fd, LOCK_UN);
    libcNow()!.close(fd);
  }
}

export function mergeLocked(path: string, magic: number, cutoffDay: number): void {
  if (!libcNow()) return;
  const fd = lockFile(path);
  try {
    const all = readAll(path);
    if (all.length < 8) return;
    const aligned = new Uint8Array(all.length);
    aligned.set(all);
    const n = Math.floor((aligned.length - 8) / 32);
    const recs = new Float64Array(aligned.buffer, 8, n * 4);
    const order = new Int32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => recs[a * 4] - recs[b * 4] || recs[a * 4 + 1] - recs[b * 4 + 1] || a - b);
    const out = new Float64Array(n * 4);
    let m = 0;
    for (let k = 0; k < n; k++) {
      const i = order[k];
      if (m > 0 && out[(m - 1) * 4] === recs[i * 4] && out[(m - 1) * 4 + 1] === recs[i * 4 + 1]) {
        out[(m - 1) * 4 + 3] = Math.max(out[(m - 1) * 4 + 3], recs[i * 4 + 3]);
        continue;
      }
      out[m * 4] = recs[i * 4];
      out[m * 4 + 1] = recs[i * 4 + 1];
      out[m * 4 + 2] = recs[i * 4 + 2];
      out[m * 4 + 3] = recs[i * 4 + 3];
      m++;
    }
    let w = 0;
    for (let r = 0; r < m; r++) {
      if (out[r * 4 + 3] < cutoffDay) continue;
      if (w !== r) out.copyWithin(w * 4, r * 4, r * 4 + 4);
      w++;
    }
    const file = new Uint8Array(8 + w * 32);
    new Uint32Array(file.buffer, 0, 2).set([magic, w]);
    file.set(new Uint8Array(out.buffer, 0, w * 32), 8);
    replaceFile(path, file);
  } finally {
    libcNow()!.flock(fd, LOCK_UN);
    libcNow()!.close(fd);
  }
}

export function readDir(path: string): { name: string; isDir: boolean }[] {
  return fs()
    .readdirSync(path, { withFileTypes: true })
    .map((e) => ({ name: e.name, isDir: e.isDirectory() }))
    // oxlint-disable-next-line unicorn/no-array-sort -- a fresh array from map(), sorted in place
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
