const T0 = performance.now();
const tracing = !!process.env.JREP_TRACE;

export function trace(what: string): void {
  if (!tracing) return;
  const rss = Math.round(process.memoryUsage.rss() / 1024);
  void Bun.write(Bun.stderr, `trace ${(performance.now() - T0).toFixed(1)}ms ${what} rss ${rss}kB\n`);
}
