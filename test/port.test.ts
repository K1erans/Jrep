import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { split, stripComments, stripGoComments, type Options } from "../src/chunk.ts";
import { detect } from "../src/detect.ts";
import { encodeRequest, encodeRequestBytes, goJSON } from "../src/jev.ts";
import { decodeLayout, encodeLayout, layoutOf, signatureOf, START, END, OFFSET, LEN } from "../src/layout.ts";
import { Limiter } from "../src/limit.ts";
import { fixed } from "../src/output.ts";
import { keywords } from "../src/prefilter.ts";
import { Store } from "../src/store.ts";
import { trimBlankedLines } from "../src/text.ts";
import { Parser, available } from "../src/tsasm.ts";
import { PathFilter, isDoc, isGenerated, isTest, isTranslation } from "../src/walk.ts";

const dir = join(import.meta.dir, "testdata");

const goQuote = (s: string) => JSON.stringify(s).replace(/\\u00([0-9a-f]{2})/g, "\\x$1");

describe("chunk.Split parity", () => {
  test.skipIf(!available())("matches Go's chunk.Split with TSASM routing, under four option sets", async () => {
    const opts: Options[] = [
      { minLines: 10, maxLines: 300, maxBytes: 48 << 10 },
      { minLines: 1, maxLines: 300, maxBytes: 1 << 20 },
      { minLines: 1, maxLines: 12, maxBytes: 400 },
      { minLines: 3, maxLines: 6, maxBytes: 1 << 20 },
    ];
    const names = ["Retry.java", "config.json", "goparse.go", "http.go", "queue.c"];
    const p = new Parser();
    let got = "";
    for (const name of names) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- files are read in a fixed order to build the expected text
      const src = await Bun.file(join(dir, name)).bytes();
      opts.forEach((o, i) => {
        for (const c of split(name, src, p, o)) got += `${name} #${i}: ${c.start}-${c.end} @${c.offset}+${c.len} ${goQuote(c.signature)}\n`;
      });
    }
    expect(got).toBe(await Bun.file(join(import.meta.dir, "golden-tsasm.txt")).text());
  });

  test("files without a TSASM grammar use the plain splitter", () => {
    const src = Buffer.from("a = 1\nb = 2\n\ndef f():\n    return 1\n");
    const cs = split("x.unknownext", src, null);
    expect(cs.length).toBeGreaterThan(0);
    expect(cs[0].start).toBe(1);
  });

  test("language detection follows gotreesitter's tables", () => {
    expect(detect("a/b.go")).toBe("go");
    expect(detect("x.h")).toBe("c");
    expect(detect("bun.lock")).toBe("json");
    expect(detect("Makefile")).toBe("make");
    expect(detect("go.sum")).toBe("");
  });
});

describe("request bodies", () => {
  const samples = [
    Buffer.from('package main\n\tfunc "x" \\ y\r\n\b\f\u0001 <a&b>     é 日本 😀 �'),
    Uint8Array.from([0x61, 0xff, 0xc3, 0x28, 0xe2, 0x82, 0x0a, 0xf0, 0x9f, 0x98, 0x80, 0xed, 0xa0, 0x80, 0x7f]),
    Buffer.from("plain"),
  ];
  test("the byte encoder writes what the string encoder does", () => {
    for (let k = 1; k <= 12; k++) {
      const req = { model: "jev-1.13.0", path: "dir/a b.go", chunks: Array.from({ length: k }, (_, i) => ({ code: samples[i % 3], questions: ["retries  a  failed request", "Parses <flags> & stuff"] })) };
      const [s, n] = encodeRequest(req);
      const [b, n2] = encodeRequestBytes(req);
      expect(Buffer.from(b).toString("latin1")).toBe(Buffer.from(s).toString("latin1"));
      expect(n2).toBe(n);
    }
  });
  test("strings are escaped as Go's encoding/json does without HTML escaping", () => {
    expect(goJSON('a"b\\c\n\t\r<>&')).toBe('"a\\"b\\\\c\\n\\t\\r<>&"');
    expect(goJSON("\b\f\u0001")).toBe('"\\u0008\\u000c\\u0001"');
    expect(goJSON("x y ")).toBe('"x\\u2028y\\u2029"');
    expect(goJSON("\\b")).toBe('"\\\\b"');
  });
  test("questions are numbered q0.. and sorted as JSON object keys when there are more than ten", () => {
    const req = { model: "m", path: "p", chunks: [{ code: Buffer.from("c"), questions: Array.from({ length: 12 }, (_, i) => `q ${i}`) }] };
    const body = JSON.parse(encodeRequest(req)[0]);
    expect(Object.keys(body.questions).slice(0, 4)).toEqual(["q0", "q1", "q10", "q11"]);
    expect(body.questions.q0.instructions).toBe("The `code` q 0");
  });
});

describe("layouts", () => {
  test.skipIf(!available())("round-trip, with signatures decoded on demand", async () => {
    const src = await Bun.file(join(dir, "http.go")).bytes();
    const cs = split("http.go", src, new Parser());
    const l = decodeLayout(encodeLayout(layoutOf(cs, src)), src.length)!;
    expect(l.count).toBe(cs.length);
    cs.forEach((c, i) => {
      expect([l.ints[6 * i + START], l.ints[6 * i + END], l.ints[6 * i + OFFSET], l.ints[6 * i + LEN]]).toEqual([c.start, c.end, c.offset, c.len]);
      expect(signatureOf(l, i)).toBe(c.signature);
    });
  });
  test("a damaged or foreign layout is rejected, and the file is split again", () => {
    expect(decodeLayout(Uint8Array.from([0x02, 5, 0]), 10)).toBeNull();
    expect(decodeLayout(Uint8Array.from([0x01, 0]), 10)).toBeNull();
  });
});

describe("output", () => {
  test("%.2f rounds the exact binary value half to even, as Go's fmt does", () => {
    expect(fixed(0.125, 2)).toBe("0.12");
    expect(fixed(0.375, 2)).toBe("0.38");
    expect(fixed(0.6, 2)).toBe("0.60");
    expect(fixed(1, 2)).toBe("1.00");
    expect(fixed(0.995, 2)).toBe("0.99");
  });
});

describe("rate limiter", () => {
  test("reserves as golang.org/x/time/rate does: a full burst, then 1/rate apart", () => {
    const l = new Limiter(10, 2);
    expect(l.reserve(0, 1)!.delayFrom(0)).toBe(0);
    expect(l.reserve(0, 1)!.delayFrom(0)).toBe(0);
    expect(l.reserve(0, 1)!.delayFrom(0)).toBe(100);
    expect(l.reserve(0, 1)!.delayFrom(0)).toBe(200);
    expect(l.reserve(0, 3)).toBeNull();
  });
});

describe("store", () => {
  test("answers are found in the sorted part and the appended tail, first answer kept", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jrep-store-"));
    try {
      const s = await Store.open(tmp);
      await s.putAnswers([7, 7, 7], [1, 2, 3], [10, 20, 30], [0.1, 0.2, 0.3]);
      await s.putAnswers([7], [2], [20], [0.9]);
      let a = await s.answers(7);
      expect(a.get(2, 20)?.[0]).toBe(0.2);
      expect(a.get(3, 30)?.[0]).toBe(0.3);
      expect(a.get(3, 31)).toBeUndefined();
      await s.mergeAnswers(7);
      a = await s.answers(7);
      expect(a.sortedSize).toBe(3);
      expect(a.tailSize).toBe(0);
      expect(a.get(2, 20)?.[0]).toBe(0.2);
      const f = Bun.file(join(tmp, "answers", (7).toString(16).padStart(12, "0") + ".bin"));
      const b = await f.bytes();
      await Bun.write(f, Buffer.concat([b, Buffer.alloc(20, 1)]));
      expect((await s.answers(7)).size).toBe(3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  test("layouts and file records survive a reopen", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jrep-store-"));
    try {
      const s = await Store.open(tmp);
      s.addLayout(11, 12, Uint8Array.from([1, 2, 3]));
      s.addFile("/x/a.go", 3, 1000, 11, 12);
      await s.flush();
      const t = await Store.open(tmp);
      expect([...t.layout(11, 12)![0]]).toEqual([1, 2, 3]);
      expect(t.fileKey("/x/a.go", 3, 1000)?.k1).toBe(11);
      expect(t.fileKey("/x/a.go", 3, 1001)).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("walk", () => {
  test("classifies paths as Jrep's walk package does", () => {
    expect(isTest("pkg/foo_test.go")).toBe(true);
    expect(isTest("src/__tests__/a.ts")).toBe(true);
    expect(isTest("src/APITest.java")).toBe(false);
    expect(isTest("src/FooTest.java")).toBe(true);
    expect(isGenerated("web/node_modules/x/index.js")).toBe(true);
    expect(isGenerated("go.sum")).toBe(true);
    expect(isGenerated("app.min.js")).toBe(true);
    expect(isGenerated("main.go")).toBe(false);
    expect(isDoc("README.md")).toBe(true);
    expect(isTranslation("locales/en.json")).toBe(true);
    expect(isTranslation("config/en.json")).toBe(false);
  });
  test("include and exclude globs, with ** across folders", () => {
    const f = new PathFilter(["src/**", "*.go"], ["src/vendor/**"]);
    expect(f.keep("src/a/b.ts")).toBe(true);
    expect(f.keep("lib/x.go")).toBe(true);
    expect(f.keep("src/vendor/y.ts")).toBe(false);
    expect(f.keep("lib/x.ts")).toBe(false);
  });
});

describe("comments", () => {
  test("Go comments are blanked as go/scanner finds them, strings left alone", () => {
    const src = Buffer.from('package p // tail\n/* block\n */ var s = "// not a comment" + `/* raw */`\n');
    const out = Buffer.from(stripGoComments(src)).toString();
    expect(out).toBe('package p        \n        \n    var s = "// not a comment" + `/* raw */`\n');
    expect(stripGoComments(Buffer.from('x := "open\n'))).toEqual(Buffer.from('x := "open\n'));
  });
  test.skipIf(!available())("other languages strip by TSASM's comment nodes", () => {
    const src = Buffer.from("int f(void) { /* c */ return 1; } // x\n");
    expect(Buffer.from(stripComments("a.c", src, new Parser())).toString()).toBe("int f(void) {         return 1; }     \n");
  });
  test("trailing blanks are trimmed from every line", () => {
    expect(Buffer.from(trimBlankedLines(Buffer.from("a  \r\n b\t\n  "))).toString()).toBe("a\r\n b\n");
  });
  test("keywords drop stopwords and cut a crude stem", () => {
    expect(keywords(["sends the payments emails"])).toEqual(["send", "payme", "emai"]);
  });
});

describe("remembered results", () => {
  test("a report is handed back only while every file's size and mtime still match", async () => {
    const { Memo } = await import("../src/memo.ts");
    const fs = await import("node:fs");
    const tmp = mkdtempSync(join(tmpdir(), "jrep-memo-"));
    try {
      const file = join(tmp, "a.go");
      fs.writeFileSync(file, "package a\n");
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(file, old, old);
      const q = { model: "m", questions: ["q"], threshold: 0.6, top: 10, paths: ["."], include: [], exclude: [], tests: false, docs: false, noIgnore: false, maxSize: 1 << 20, prepass: false, keywords: "", stripComments: false };
      const report = { results: [], repo: tmp, chunks: 1, split: 1, keywords: "", testsIncluded: false, oversize: [], tests: 0, generated: 0, translations: 0, docs: 0, unreadable: [] };
      await Memo.open(tmp, q, [{ path: file }], tmp)!.save(report);
      expect(Memo.open(tmp, q, [{ path: file }], tmp)!.get()?.chunks).toBe(1);
      expect(Memo.open(tmp, { ...q, top: 3 }, [{ path: file }], tmp)!.get()).toBeNull();
      fs.writeFileSync(file, "package a // changed\n");
      fs.utimesSync(file, old, old);
      expect(Memo.open(tmp, q, [{ path: file }], tmp)!.get()).toBeNull();
      fs.utimesSync(file, new Date(), new Date());
      expect(Memo.open(tmp, q, [{ path: file }], tmp)).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
