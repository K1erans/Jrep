import { goJSON } from "./jev.ts";

export interface Match {
  path: string;
  start: number;
  end: number;
  signature: string;
  probability: number;
}

export interface Result {
  question: string;
  matches: Match[];
  best: Match | null;
}

export function fixed(x: number, prec: number): string {
  if (!isFinite(x)) return String(x);
  const neg = x < 0 || Object.is(x, -0);
  const exact = Math.abs(x).toFixed(Math.min(100, prec + 60));
  const dot = exact.indexOf(".");
  const digits = exact.slice(0, dot) + exact.slice(dot + 1, dot + 1 + prec);
  const rest = exact.slice(dot + 1 + prec);
  let up = false;
  if (rest[0] > "5") up = true;
  else if (rest[0] === "5") {
    up = /[1-9]/.test(rest.slice(1)) || Number(digits[digits.length - 1]) % 2 === 1;
  }
  let n = BigInt(digits);
  if (up) n += 1n;
  let s = n.toString().padStart(prec + 1, "0");
  s = prec > 0 ? s.slice(0, s.length - prec) + "." + s.slice(s.length - prec) : s;
  return (neg && n !== 0n ? "-" : neg ? "-" : "") + s;
}

const trailingSpaces = / +$/;

const location = (m: Match) => `${m.path}:${m.start}-${m.end}`;

function noMatch(r: Result, threshold: number): string {
  if (!r.best) return `no matches above ${fixed(threshold, 2)} (nothing searched)`;
  return `no matches above ${fixed(threshold, 2)} (best: ${fixed(r.best.probability, 2)} ${location(r.best)})`;
}

export function text(results: Result[], threshold: number): string {
  let out = "";
  results.forEach((r, i) => {
    if (results.length > 1) {
      if (i > 0) out += "\n";
      out += `# ${r.question}\n`;
    }
    if (r.matches.length === 0) {
      out += noMatch(r, threshold) + "\n";
      return;
    }
    let width = 0;
    for (const m of r.matches) width = Math.max(width, Buffer.byteLength(location(m)));
    for (const m of r.matches) {
      const loc = location(m);
      const pad = Math.max(0, width - Array.from(loc).length);
      const line = `${fixed(m.probability, 2)}  ${loc}${" ".repeat(pad)}  ${m.signature}`;
      out += line.replace(trailingSpaces, "") + "\n";
    }
  });
  return out;
}

export function noMatches(results: Result[], threshold: number): string {
  let out = "";
  for (const r of results) if (r.matches.length === 0) out += `${r.question}: ${noMatch(r, threshold)}\n`;
  return out;
}

function goFloat(f: number): string {
  const a = Math.abs(f);
  if (a !== 0 && (a < 1e-6 || a >= 1e21)) {
    return f.toExponential().replace(/e([+-])(\d)$/, "e$10$2").replace(/e([+-])0(\d)$/, "e$1$2").replace("e+", "e+");
  }
  return String(f);
}

export function json(results: Result[]): string {
  let out = "";
  for (const r of results) {
    for (const m of r.matches) {
      out += `{"question":${goJSON(r.question)},"path":${goJSON(m.path)},"start":${m.start},"end":${m.end},"probability":${goFloat(m.probability)},"signature":${goJSON(m.signature)}}\n`;
    }
  }
  return out;
}
