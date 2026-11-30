import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { exists } from "./fsx.ts";

type Lib = ReturnType<typeof dlopen<typeof symbols>>["symbols"];

export interface Nodes {
  count: number;
  u8: Uint8Array;
  u16: Uint16Array;
  u32: Uint32Array;
  i32: Int32Array;
}

const dirname = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/"))) || "/";

export const ERR_SYNTAX = -1;
export const ERR_LIMIT = -3;
export const ERR_NOMEM = -4;

const symbols = {
  tsasm_parser_new: { args: [], returns: FFIType.ptr },
  tsasm_parser_free: { args: [FFIType.ptr], returns: FFIType.void },
  tsasm_parser_set_retain: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.void },
  tsasm_parse: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i64_fast,
  },
  tsasm_language_go: { args: [], returns: FFIType.ptr },
  tsasm_language_c: { args: [], returns: FFIType.ptr },
  tsasm_language_java: { args: [], returns: FFIType.ptr },
  tsasm_language_json: { args: [], returns: FFIType.ptr },
  tsasm_language_symbol_name: { args: [FFIType.ptr, FFIType.u16], returns: FFIType.cstring },
  tsasm_language_symbol_count: { args: [FFIType.ptr], returns: FFIType.u32 },
  tsasm_language_field_name: { args: [FFIType.ptr, FFIType.u8], returns: FFIType.cstring },
  tsasm_language_field_count: { args: [FFIType.ptr], returns: FFIType.u32 },
} as const;

export function libraryPath(): string | undefined {
  const candidates = [
    process.env.JREP_TSASM_LIB,
    dirname(process.execPath) + "/libtsasm.so",
    import.meta.dir + "/../native/libtsasm.so",
  ];
  return candidates.find((p): p is string => !!p && exists(p));
}

let lib: Lib | null | undefined;

function load(): Lib | null {
  if (lib !== undefined) return lib;
  const path = libraryPath();
  lib = path ? dlopen(path, symbols).symbols : null;
  return lib;
}

export class Language {
  readonly symbols: string[];
  readonly fields: string[];
  constructor(
    readonly name: string,
    readonly handle: Pointer,
  ) {
    const l = load()!;
    const n = l.tsasm_language_symbol_count(handle);
    this.symbols = new Array<string>(n);
    for (let i = 0; i < n; i++) this.symbols[i] = String(l.tsasm_language_symbol_name(handle, i));
    const f = l.tsasm_language_field_count(handle);
    this.fields = new Array<string>(f + 1);
    for (let i = 0; i <= f; i++) this.fields[i] = String(l.tsasm_language_field_name(handle, i));
  }
}

let languages: Map<string, Language> | undefined;

export function lookup(name: string): Language | undefined {
  if (!languages) {
    languages = new Map();
    const l = load();
    if (l) {
      // SAFETY: bun:ffi returns a number for FFIType.i64_fast and a pointer for FFIType.ptr.
      languages.set("go", new Language("go", l.tsasm_language_go() as Pointer));
      // SAFETY: bun:ffi returns a pointer for FFIType.ptr.
      languages.set("c", new Language("c", l.tsasm_language_c() as Pointer));
      // SAFETY: bun:ffi returns a pointer for FFIType.ptr.
      languages.set("java", new Language("java", l.tsasm_language_java() as Pointer));
      // SAFETY: bun:ffi returns a pointer for FFIType.ptr.
      languages.set("json", new Language("json", l.tsasm_language_json() as Pointer));
    }
  }
  return languages.get(name);
}

export function available(): boolean {
  return load() !== null;
}

export class Parser {
  private p: Pointer;
  private out = new BigUint64Array(1);
  private viewAt = 0;
  private viewLen = 0;
  private views: Nodes | null = null;
  private l: Lib;

  constructor(retain = 32 << 20) {
    const l = load();
    if (!l) throw new Error("tsasm: libtsasm.so not found (run scripts/build-tsasm.sh or set JREP_TSASM_LIB)");
    this.l = l;
    // SAFETY: bun:ffi returns a number for FFIType.i64_fast and a pointer for FFIType.ptr; NULL comes back as null.
    const p = l.tsasm_parser_new() as Pointer | null;
    if (!p) throw new Error("tsasm: out of memory");
    this.p = p;
    l.tsasm_parser_set_retain(p, retain);
  }

  error = 0;

  parse(lang: Language, src: Uint8Array): Nodes | null {
    const outPtr = ptr(this.out);
    // SAFETY: bun:ffi returns a number for FFIType.i64_fast and a pointer for FFIType.ptr.
    const n = this.l.tsasm_parse(this.p, lang.handle, src.length ? ptr(src) : null, src.length, outPtr) as number;
    if (n <= 0) {
      this.error = n === 0 ? ERR_NOMEM : n;
      return null;
    }
    const at = Number(this.out[0]);
    if (!this.views || at !== this.viewAt || n * 16 > this.viewLen) {
      // SAFETY: at is the address tsasm_parse wrote to out, the parser's node array.
      const buf = toArrayBuffer(at as Pointer, 0, n * 16);
      this.views = { count: n, u8: new Uint8Array(buf), u16: new Uint16Array(buf), u32: new Uint32Array(buf), i32: new Int32Array(buf) };
      this.viewAt = at;
      this.viewLen = n * 16;
    }
    this.views.count = n;
    return this.views;
  }

  close(): void {
    this.l.tsasm_parser_free(this.p);
  }
}
