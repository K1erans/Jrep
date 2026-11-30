import tables from "./languages.json" with { type: "json" };

// SAFETY: languages.json, dumped from gotreesitter, maps names to grammar names.
const filenames = tables.filenames as Record<string, string>;
// SAFETY: languages.json maps extensions to grammar names.
const extensions = tables.extensions as Record<string, string>;
// SAFETY: languages.json maps extensions to grammar names.
const linguist = tables.linguistExtensions as Record<string, string>;

function base(p: string): string {
  let end = p.length;
  while (end > 1 && p.charCodeAt(end - 1) === 47) end--;
  const i = p.lastIndexOf("/", end - 1);
  return p.slice(i + 1, end);
}

export function detect(filename: string): string {
  const b = base(filename);
  const byName = filenames[b];
  if (byName !== undefined && Object.hasOwn(filenames, b)) return byName;
  const suffixes: string[] = [];
  for (let i = b.length - 1; i > 0 && suffixes.length < 4; i--) if (b.charCodeAt(i) === 46) suffixes.push(b.slice(i));
  for (let i = suffixes.length - 1; i >= 0; i--) {
    const s = suffixes[i];
    if (Object.hasOwn(extensions, s)) return extensions[s];
  }
  const slash = filename.lastIndexOf("/");
  const dot = filename.lastIndexOf(".");
  if (dot > slash) {
    const ext = filename.slice(dot).toLowerCase();
    if (Object.hasOwn(linguist, ext)) return linguist[ext];
  }
  return "";
}
