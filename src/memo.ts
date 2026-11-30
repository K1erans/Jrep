import type { Report } from "./engine.ts";

export interface MemoQuery {
  model: string;
  questions: string[];
  threshold: number;
  top: number;
  paths: string[];
  include: string[];
  exclude: string[];
  tests: boolean;
  docs: boolean;
  noIgnore: boolean;
  maxSize: number;
  prepass: boolean;
  keywords: string;
  stripComments: boolean;
}

interface Stored {
  fp: string;
  day: number;
  report: Report;
}

const MISSING_FILE_LAST_MODIFIED = 4503599627370495;
const DAY_MS = 86_400_000;
const keepDays = 7;

function hex(s: string): string {
  return BigInt(Bun.hash.wyhash(s, 0x6d656d6fn)).toString(16).padStart(16, "0") + BigInt(Bun.hash.wyhash(s, 0x6a726570n)).toString(16).padStart(16, "0");
}

export class Memo {
  private constructor(
    private path: string,
    private fp: string,
  ) {}

  static open(storeDir: string, q: MemoQuery, files: { path: string }[], cwd: string): Memo | null {
    const now = Date.now();
    let fp = "";
    for (const f of files) {
      const b = Bun.file(f.path);
      const m = b.lastModified;
      if (m === MISSING_FILE_LAST_MODIFIED || now - m <= 2000) return null;
      fp += `${f.path}\0${b.size}\0${m}\n`;
    }
    const key = hex(JSON.stringify([cwd, q]));
    return new Memo(`${storeDir}/memo/${key}.json`, hex(fp));
  }

  get(): Report | null {
    const f = Bun.file(this.path);
    if (f.lastModified === MISSING_FILE_LAST_MODIFIED) return null;
    try {
      // SAFETY: memo files hold what save() wrote: a Stored as JSON.
      const s = JSON.parse(new TextDecoder().decode(Bun.mmap(this.path, { shared: false }))) as Stored;
      if (s.fp !== this.fp || Math.floor(Date.now() / DAY_MS) - s.day > keepDays) return null;
      return s.report;
    } catch {
      return null;
    }
  }

  async save(report: Report): Promise<void> {
    if (report.unreadable.length) return;
    const s: Stored = { fp: this.fp, day: Math.floor(Date.now() / DAY_MS), report };
    try {
      await Bun.write(this.path, JSON.stringify(s));
    } catch {}
  }
}
