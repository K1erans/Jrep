import { split } from "../src/chunk.ts";
import { Parser } from "../src/tsasm.ts";

const root = process.argv[2];
const list = process.argv[3]
  ? (await Bun.file(process.argv[3]).text()).trim().split("\n")
  : Bun.spawnSync(["git", "ls-files"], { cwd: root }).stdout.toString().trim().split("\n");
const files: string[] = [];
const srcs: Uint8Array[] = [];
let total = 0;
for (const n of list) {
  // oxlint-disable-next-line eslint/no-await-in-loop -- files are read one at a time, in list order
  const b = await Bun.file(`${root}/${n}`).bytes();
  if (b.length > 1 << 20) continue;
  files.push(n);
  srcs.push(b);
  total += b.length;
}

if (process.argv[4] === "--worker") {
} else {
  const p = new Parser();
  for (let i = 0; i < files.length; i++) split(files[i], srcs[i], p);
  let best = Infinity;
  for (let rep = 0; rep < 5; rep++) {
    const t = performance.now();
    for (let i = 0; i < files.length; i++) split(files[i], srcs[i], p);
    best = Math.min(best, performance.now() - t);
  }
  console.log(`ts  workers=1  ${(total / 1e6 / (best / 1000)).toFixed(1).padStart(6)} MB/s  (${best.toFixed(1)} ms for ${(total / 1e6).toFixed(1)} MB)`);

  const n = navigator.hardwareConcurrency;
  const workerSrc = `
    import { split } from ${JSON.stringify(new URL("../src/chunk.ts", import.meta.url).pathname)};
    import { Parser } from ${JSON.stringify(new URL("../src/tsasm.ts", import.meta.url).pathname)};
    const p = new Parser();
    let files = [], srcs = [], next;
    self.onmessage = (e) => {
      if (e.data.files) { files = e.data.files; srcs = e.data.srcs; next = new Int32Array(e.data.next); postMessage(0); return; }
      for (;;) {
        const i = Atomics.add(next, 0, 1);
        if (i >= files.length) break;
        split(files[i], srcs[i], p);
      }
      postMessage(0);
    };`;
  const url = URL.createObjectURL(new Blob([workerSrc], { type: "application/typescript" }));
  const ws = Array.from({ length: n }, () => new Worker(url));
  // oxlint-disable-next-line unicorn/no-array-sort -- a fresh array from map(), sorted in place
  const order = files.map((_, i) => i).sort((a, b) => srcs[b].length - srcs[a].length);
  const sab = new SharedArrayBuffer(4);
  const next = new Int32Array(sab);
  const ofiles = order.map((i) => files[i]), osrcs = order.map((i) => srcs[i]);
  type Msg = { files: string[]; srcs: Uint8Array[]; next: SharedArrayBuffer } | { go: true };
  const all = (msg: Msg) => Promise.all(ws.map((w) => new Promise((r) => { w.onmessage = r; w.postMessage(msg); })));
  await all({ files: ofiles, srcs: osrcs, next: sab });
  const round = async () => {
    Atomics.store(next, 0, 0);
    await all({ go: true });
  };
  await round();
  await round();
  let bestW = Infinity;
  for (let rep = 0; rep < 7; rep++) {
    const t = performance.now();
    // oxlint-disable-next-line eslint/no-await-in-loop -- timed rounds run one after another
    await round();
    bestW = Math.min(bestW, performance.now() - t);
  }
  console.log(`ts  workers=${String(n).padEnd(2)} ${(total / 1e6 / (bestW / 1000)).toFixed(1).padStart(6)} MB/s  (${bestW.toFixed(1)} ms for ${(total / 1e6).toFixed(1)} MB)`);
  for (const w of ws) w.terminate();
}
