import { Loader, transferables, type Item, type LoadConfig, type Loaded } from "./load.ts";

declare const self: Worker;

let loader: Loader | null = null;

self.onmessage = (e: MessageEvent) => {
  // SAFETY: the engine posts only init, batch/items and close messages of this shape.
  const m = e.data as { init?: LoadConfig; batch?: number; items?: Item[]; close?: boolean };
  if (m.init) {
    loader = new Loader(m.init);
    return;
  }
  if (m.close) {
    loader?.close();
    process.exit(0);
  }
  const items = m.items!;
  const out: Loaded[] = new Array(items.length);
  const bufs = new Set<ArrayBuffer>();
  for (let i = 0; i < items.length; i++) {
    out[i] = loader!.load(items[i]);
    transferables(out[i], bufs);
  }
  self.postMessage({ batch: m.batch, files: out }, [...bufs]);
};
