# Jrep

Search code by what it does, with TypeSafe's Jev model. Jrep splits source files into chunks with tree-sitter, asks Jev whether each chunk does what you described, and prints the matching line ranges, best first. It keeps chunk layouts and answers on disk, so repeat searches make no API calls.

```sh
jrep "retries a failed request with backoff" src/
```

Jrep is written in TypeScript and runs on [Bun](https://bun.sh). It was first written in Go; the TypeScript version replaced it and keeps its flags and output. Against the Go version built with `-tags jrep_tsasm` and run with `JREP_PARSER='*=tsasm'`, its stdout, stderr, exit codes and Jev request bodies match byte for byte on the benchmark corpora. The last Go commit is `803dd76`. Why the port was made is in [Scruple's ADR-0055](https://github.com/K1erans/Scruple/blob/main/docs/adr/0055-jrep-engine-ported-with-tsasm.md).

## Differences from Go Jrep

- **Other languages:** TSASM parses Go, C, Java, and JSON. Languages outside that set split with Jrep's plain indentation splitter instead of gotreesitter. `web-tree-sitter` for those languages is still to do.
- **Comment stripping (`--strip-comments`):** `.go` files are stripped by a scanner following `go/scanner` rules. C, Java, and JSON strip bytes covered by TSASM comment nodes. Other languages are left unchanged.
- **Cache files:** the port stores its cache in `<cacheDir>/<sha256(repo)>.ts/` as flat files rather than SQLite, separate from Go Jrep's cache. Switching binaries re-asks once per repo.
- **Concurrency:** up to 256 Jev calls run in flight (`DEFAULT_WORKERS` in `src/engine.ts`), compared with 128 in Go Jrep. The adaptive rate limiter (`src/limit.ts`) is unchanged.
- **Ignored env vars:** `JREP_PARSER` and `JREP_NO_DAEMON` are accepted for CLI parity and do nothing. There is one parser path and no background relay daemon.

## Building

Requires [Bun](https://bun.sh), a C compiler (`cc`), and on Linux x86-64 an assembler (`as`). `bun install` builds `native/libtsasm.so` when it is missing; it needs `git` to fetch TSASM.

```sh
bun install
bun run build:tsasm     # builds native/libtsasm.so
bun run build           # compiles dist/jrep and copies dist/libtsasm.so
```

### Building `libtsasm.so`

`bun run build:tsasm` runs `scripts/build-tsasm.sh`. It clones [TSASM](https://github.com/K1erans/tsasm) at the revision the Go version pinned (`TSASM_REV`, default `68e2f3d8ce99`), so both versions run identical parser code, and builds a shared library:

- On Linux x86-64, it assembles `z*_linux_amd64.s` with `as`.
- On other platforms, it compiles `z*_c.c` with `cc -O2 -fPIC`.
- Both link with `cc -shared -Wl,-z,noexecstack` to `native/libtsasm.so` (or the path given as `$1`).

To build from a local TSASM checkout:

```sh
TSASM_DIR=~/dev/personal/tsasm bun run build:tsasm
```

At runtime, `src/tsasm.ts` searches for `libtsasm.so` in order:

1. `$JREP_TSASM_LIB`
2. `<dir-of-executable>/libtsasm.so` (beside `dist/jrep`)
3. `native/libtsasm.so`

### Compiling `jrep`

`bun run build` runs:

```sh
bun build --compile --minify --bytecode --format=esm \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  src/cli.ts src/worker.ts --outfile dist/jrep \
  && cp native/libtsasm.so dist/
```

`src/worker.ts` is bundled alongside `src/cli.ts` so `--refine` can spawn Bun workers from the compiled binary.

## Usage

```sh
dist/jrep "retries a failed request with backoff" src/
```

You can also run the source CLI directly (`bun src/cli.ts ...`) or import the engine from `src/index.ts` (`search`, `HTTPClient`, `split`, `stripComments`, `Parser`, `Store`, `list`, `diff`).

Usage syntax: `jrep [flags] "question" [path...]` (default path: `.`). Both `-flag` and `--flag`, `--flag=value`, and `--` (end of flags) are accepted.

Exit codes: `0` match (or `-h`/`--clear-cache`), `1` no match above threshold, `2` error.

### Flags

| Flag | Default | Description |
|---|---|---|
| `-q "question"` | — | Extra question (repeatable); answered in the same Jev calls. |
| `-s` | off | Run a keyword pre-pass before sending chunks to Jev. |
| `--keywords 'a\|b\|c'` | from question | Case-insensitive Unicode regex for `-s`. Requires `-s`. |
| `--refine "earlier"` | — | Search only the top 300 chunks that best matched an earlier cached question. Incompatible with `--no-cache`. |
| `--include 'src/**'` | — | Only search repo-relative paths matching glob (repeatable). |
| `--exclude 'vendor/**'` | — | Skip repo-relative paths matching glob (repeatable). |
| `--diff` | off | Only search chunks overlapping uncommitted git changes. |
| `--diff-base ref` | — | Only search chunks changed since `ref` or git range `a..b` (implies `--diff`). |
| `--strip-comments` | off | Strip comments before hashing and sending chunks to Jev. |
| `--threshold 0.6` | `0.6` | Minimum probability (`0` to `1`) to count as a match. |
| `--top 10` | `10` | Maximum matches per question (`0` = no limit). |
| `--json` | off | Print one JSON object per match on stdout; no-match notices go to stderr. |
| `--no-ignore` | off | Also search gitignored files. |
| `--tests` | auto | Also search test files and testdata. Auto-enabled when the question asks about tests (e.g. `"the test that covers retries"`). |
| `--docs` | off | Also search documentation files (Markdown, reStructuredText, AsciiDoc). |
| `--max-filesize 1M` | `1M` | Skip larger files and list them on stderr (`K`, `M`, `G`, optional `B`; `0` = no limit). |
| `--model jev-1.13.0` | `jev-1.13.0` | Jev model version. |
| `--no-cache` | off | Do not read cached layouts, answers, or remembered results. |
| `--clear-cache` | off | Delete this repo's cache directory and exit. |
| `-h`, `--help` | — | Print usage and exit. |

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `TYPESAFE_API_KEY` | — | API key. Only required when at least one chunk is uncached. |
| `TYPESAFE_BASE_URL` | `https://api.typesafe.ai` | TypeSafe API base URL. |
| `JREP_MAX_RPS` | adaptive (`320`–`3200`) | Fixed requests/second ceiling. Disables saved rate limits when set. |
| `JREP_MAX_TPS` | adaptive (`400000`–`4000000`) | Fixed tokens/second ceiling. Disables saved rate limits when set. |
| `JREP_CACHE_DIR` | `$XDG_CACHE_HOME/jrep` or `~/.cache/jrep` (`~/Library/Caches/jrep` on macOS) | Cache root directory. |
| `JREP_TSASM_LIB` | beside binary, then `native/libtsasm.so` | Explicit path to `libtsasm.so`. |
| `JREP_TRACE` | unset | If non-empty, prints timing and RSS checkpoints to stderr (`src/trace.ts`). |
| `JREP_PARSER`, `JREP_NO_DAEMON` | — | Accepted for CLI parity; ignored. |

## How parsing and execution work

- **TSASM via `bun:ffi` (`src/tsasm.ts`):** [TSASM](https://github.com/K1erans/tsasm) is a tree-sitter runtime written in x86-64 assembly. `libtsasm.so` is loaded lazily via `dlopen` only when a file needs parsing or comment stripping. It provides Go, C, Java, and JSON grammars.
- **Language detection (`src/detect.ts`):** file names and extensions are mapped using gotreesitter's tables, dumped into `src/languages.json`, so both ports pick the same language name.
- **Retain sizes:** `tsasm_parser_set_retain` caps how much scratch memory TSASM keeps between parses. Main-thread search loaders (`src/load.ts` with an `Arena`) and the `--strip-comments` parser (`src/engine.ts`) retain **1 MB** to keep RSS low. Worker threads (`src/worker.ts`) and standalone `new Parser()` calls default to **32 MB** for speed.
- **Chunking (`src/chunk.ts`):** defaults are `minLines: 10`, `maxLines: 300`, and `maxBytes: 48 KB`. TSASM trees are split at definition and declaration boundaries with leading comments attached, oversized pieces broken up, and short or skip-only pieces merged. Languages without a TSASM grammar (or when `libtsasm.so` is missing) fall back to Jrep's plain indentation splitter.
- **Streaming and memory (`src/engine.ts`, `src/fsx.ts`):** normal searches load files in order on one thread and send each file's uncached chunks immediately, packed per file up to 24 KB (`packBytes`), with up to 256 calls in flight. Queued file bytes are dropped once calls finish (or while more than 256 calls are queued) and re-read on demand if needed. `--refine` loads all files first, fanning out to Bun workers (`src/worker.ts`) when enough files miss the stat cache. On Linux x86-64, `src/fsx.ts` calls `libc.so.6` via `bun:ffi` (falling back to `node:fs` elsewhere); `libc`, TSASM, and `node:fs` all load lazily. `src/cli.ts` starts JavaScriptCore with `setJITPolicy(100)` and `src/walk.ts` lowers it for large repos (`16` at 300+ files, `2` at 1,000+ files).

## How the cache works

All cache files live under `$JREP_CACHE_DIR` (default `~/.cache/jrep` on Linux, `~/Library/Caches/jrep` on macOS, or `$XDG_CACHE_HOME/jrep`). Learned rate limits live in `<cacheDir>/ratelimits.json` (shared format with Go Jrep, expired after 30 days). Per-repo data lives in `<cacheDir>/<sha256(repoRoot)>.ts/` as plain files, not SQLite:

1. **Layouts and file records (`layouts.log`, `src/store.ts`, `src/layout.ts`, `src/load.ts`):**
   - An append-only log storing encoded chunk layouts (keyed by 96-bit SHA-256 of chunker version, options, file basename, size, and bytes) and file records mapping `(absPath, size, mtime)` to a layout key. Chunk signatures decode lazily on demand.
   - **Stat-trusted layouts and the 2 s racy rule:** if a file's size and `lastModified` match its record in `layouts.log`, its layout is reused without reading the file, as git trusts its index. A file record is only written when `Date.now() - mtime > 2000` (`settled()` in `src/load.ts`), so a file modified within 2 s of being recorded is always read and hashed on the next search.
   - **Compaction and expiry:** records older than 7 days are re-appended when used. When `layouts.log` grows past 4 MB and less than half its bytes are live, `flush()` atomically rewrites it, dropping records unused for more than 30 days.

2. **Answers (`answers/<questionKey>.bin`, `src/store.ts`):**
   - One binary file per `(model, normalized instruction)` question (48-bit SHA-256 prefix).
   - Each record is 32 bytes: `(c1, c2, noul, day)`, where `(c1, c2)` is the 96-bit chunk key `sha256(chunkCode) XOR wyhash(relPath)`.
   - Files are mapped with `Bun.mmap` (fallback `Bun.file().bytes()`). Lookups binary-search the sorted prefix in place, then check the unsorted appended tail; the first answer saved wins on duplicate keys.
   - New answers append under `flock` (on Linux x86-64). When the tail plus new writes exceeds `max(512, sortedSize / 8)`, the file is merged, deduplicated, pruned of records unused for more than 30 days, and atomically replaced under `flock`. Used records older than 7 days are re-appended to refresh their day stamp.

3. **Remembered results (`memo/<hash>.json`, `src/memo.ts`):**
   - A search that finishes with zero Jev calls (`tasksTotal === 0`) and zero unreadable files saves its `Report` keyed by `[cwd, query]`, along with a fingerprint of every listed file's path, size, and `lastModified`.
   - A repeat search over unchanged files returns that report immediately without opening `layouts.log`, answer files, TSASM, or any source file.
   - Kept for at most **7 days**.

### What bypasses the cache

- **Remembered results (`memo`) are skipped by:** `--no-cache`, `--diff` / `--diff-base`, `--refine`, any listed file missing or modified within the last 2 s, any changed file list/size/mtime, or a memo older than 7 days.
- **`--no-cache`** skips reading stat-trusted layouts, content-keyed layouts, cached answers, and remembered results, and does not save a remembered result.
- **`-s` and `--strip-comments`** still use cached layouts and answers, but force reading source bytes (bypassing the zero-read stat fast path). `--strip-comments` hashes the stripped chunk bytes for answer keys.
- **Uncached chunks** on a stat-trusted file trigger an on-demand read (`ensureSource` in `src/engine.ts`), which verifies size and content hash before calling Jev.
- **`--clear-cache`** deletes `<cacheDir>/<sha256(repoRoot)>.ts/` (leaving `ratelimits.json` alone).

## Agent skill

`skills/jrep/SKILL.md` teaches a coding agent to search with Jrep, scoped to the right folders. For Claude Code:

```sh
mkdir -p ~/.claude/skills/jrep && cp skills/jrep/SKILL.md ~/.claude/skills/jrep/
```

## Tests

```sh
bun test                # unit & golden tests (test/port.test.ts)
bun run typecheck       # tsc
```

`test/port.test.ts` pins `split` against Go's `chunk.Split` (`test/golden-tsasm.txt` across four option sets and five fixtures in `test/testdata/`), and tests the plain fallback splitter, language detection, request encoders, layout round-trips, Go-compatible `%.2f` rounding, the rate limiter, the flat-file store, path classification and globs, comment stripping, pre-pass keywords, and remembered results. Tests that need `libtsasm.so` skip when it is not built.

To build the Go version for comparison:

```sh
git worktree add /tmp/jrep-go 803dd76
(cd /tmp/jrep-go && go build -tags jrep_tsasm -o jrep ./cmd/jrep)
```

To verify end-to-end CLI parity against Go Jrep across 17 flag combinations (cold and warm from fresh caches):

```sh
(cd bench/harness && go build -o /tmp/bench .)
/tmp/bench -serve 127.0.0.1:8765 &
bench/flags.sh /tmp/jrep-go/jrep dist/jrep ~/Storage/jrep-bench/corpora/S
```

## Benchmarks

Measured against Go Jrep built with `-tags jrep_tsasm` and run with `JREP_PARSER='*=tsasm'`, on an Intel i9-13905H (16 threads) under WSL2.

`bench/harness` is Go Jrep's `bench/` with `-env` and `-compare` added. It alternates the two binaries against the same fake Jev (`250 ms` plus `4 ms/KB` per call, no server rate limit), `5` runs per scenario, and reports median wall time and peak RSS. The corpora come from `bench/make-corpora.sh`, which slices Go's standard library to languages TSASM parses (`.go`, `.c`, `.h`, `.json`, excluding `*_test.go` and `*/testdata/*`):

- **S:** `net/http` (74 files)
- **M:** `net`, `crypto`, `encoding` (685 files)
- **L:** `runtime`, `cmd/compile`, `go` (1,137 files, 23 MB; 16.6 MB under the 1 MB file-size limit)

Raw output is in `bench/results/` (`compare.txt`, `compare.json`, `table.md`).

### End-to-end comparison

| Scenario | Go wall | TS wall | wall | Go RSS | TS RSS | RSS | output |
|---|---:|---:|---:|---:|---:|---:|---|
| S/cold-1q | 1174 ms | 1132 ms | 0.96× | 47.4 MB | 49.1 MB | 1.03× | same |
| S/cold-3q | 1257 ms | 1251 ms | 0.99× | 47.3 MB | 50.6 MB | 1.07× | same |
| S/newq | 765 ms | 728 ms | 0.95× | 33.8 MB | 44.0 MB | 1.30× | same |
| S/warm-1q | 9.9 ms | 6.5 ms | 0.65× | 25.0 MB | 28.0 MB | 1.12× | same |
| S/warm-threshold | 10.3 ms | 6.4 ms | 0.62× | 25.2 MB | 28.2 MB | 1.12× | same |
| S/refine | 398 ms | 392 ms | 0.99× | 30.6 MB | 38.4 MB | 1.25× | same |
| S/prepass | 797 ms | 786 ms | 0.99× | 46.4 MB | 48.9 MB | 1.05× | same |
| M/cold-1q | 2828 ms | 2217 ms | 0.78× | 140.2 MB | 111.9 MB | 0.80× | same |
| M/cold-3q | 2972 ms | 2336 ms | 0.79× | 140.0 MB | 114.6 MB | 0.82× | same |
| M/newq | 2195 ms | 1175 ms | 0.54× | 64.0 MB | 78.7 MB | 1.23× | same |
| M/warm-1q | 21.7 ms | 10.9 ms | 0.50× | 42.3 MB | 41.0 MB | 0.97× | same |
| M/warm-threshold | 21.3 ms | 10.0 ms | 0.47× | 41.5 MB | 41.2 MB | 0.99× | differs¹ |
| M/refine | 610 ms | 376 ms | 0.62× | 50.4 MB | 50.0 MB | 0.99× | differs¹ |
| M/prepass | 1460 ms | 1325 ms | 0.91× | 139.1 MB | 106.9 MB | 0.77× | same |
| L/cold-1q | 4717 ms | 3534 ms | 0.75× | 276.6 MB | 116.9 MB | 0.42× | same |
| L/cold-3q | 4907 ms | 3811 ms | 0.78× | 279.9 MB | 133.8 MB | 0.48× | same |
| L/newq | 3847 ms | 2329 ms | 0.61× | 95.1 MB | 116.5 MB | 1.23× | same |
| L/warm-1q | 33.9 ms | 10.9 ms | 0.32× | 68.6 MB | 48.5 MB | 0.71× | same |
| L/warm-threshold | 35.1 ms | 10.7 ms | 0.30× | 67.8 MB | 48.6 MB | 0.72× | same |
| L/refine | 612 ms | 420 ms | 0.69× | 77.9 MB | 69.0 MB | 0.89× | same |
| L/prepass | 2136 ms | 1772 ms | 0.83× | 264.0 MB | 114.4 MB | 0.43× | same |

Startup (`-h`): `3.3 ms` and `20.3 MB`, against Jrep's `4.0 ms` and `15.3 MB`. Warm rows report the highest RSS of five runs, which is the first: a full search that saves its remembered result. Repeats answered from that result peak at `24.7`, `29.3`, and `33.8 MB` on S, M, and L.

¹ `OUTPUT DIFFERS` in `bench/results/compare.txt` comes from Go Jrep's own nondeterminism on M (`VARIES!!` on `M/refine`). When a file holds two chunks with identical code, both are asked about, the fake Jev scores each by its field name in the request, and whichever answer is saved first wins. Four fresh cold-then-warm cycles of Jrep gave two different outputs, and the port's output was one of them each time.

### Parsing throughput

Measured over the 1,137 files of L (`16.6 MB` under the 1 MB limit):

| | Go (Jrep, cgo) | TypeScript (`bun:ffi`) |
|---|---:|---:|
| TSASM parse alone, Go files, 1 thread | 71.3 MB/s | 71.2 MB/s |
| Parse and split (`chunk.Split` / `split`), 1 thread | 58.2–58.9 MB/s | 59.5–60.0 MB/s |
| Parse and split, 16 workers pulling from a shared counter | 260–377 MB/s | 316–357 MB/s |

The chunks match Go's on all 40,576 chunks of the three corpora.

### Caveats

- **Bun's ~24 MB memory floor:** an empty compiled Bun program peaks at 24 MB, where Go Jrep's whole cached search of S takes 25 MB. Binding `libc.so.6` through `bun:ffi` adds about 4.5 MB the first time a search reads or writes a file. Peak RSS on S (74 files) is therefore `1.03×` to `1.30×` Jrep's.
- **New-question memory regression (`M/newq`, `L/newq` at `1.23×` RSS):** each Jev call in flight costs Bun about 100 KB, against a few KB in Go's `net/http` (a hand-written HTTP/1.1 pool over `Bun.connect` measured no better than `fetch`). Allowing 256 calls in flight (vs Go Jrep's 128) cuts wall time on `M/newq` (`0.54×`) and `L/newq` (`0.61×`) at the cost of higher peak RSS (`1.23×` on both). Everywhere else on M and L, peak RSS is at or below Jrep's, down to `0.42×` on cold searches of L.
- **Rate limiter unchanged:** `src/limit.ts` keeps Go Jrep's adaptive rate limiter unchanged. Against a rate-limited server, the limiter paces calls rather than the 256-call concurrency cap; the benchmark fake Jev ran without a server rate limit.

### Rerunning benchmarks

```sh
bun run bench:corpora                                       # creates ~/Storage/jrep-bench/corpora/{S,M,L}
(cd bench/harness && go build -o /tmp/bench .)
/tmp/bench -jrep /tmp/jrep-go/jrep -compare dist/jrep -runs 5 -env JREP_PARSER='*=tsasm'
bun run bench:parse ~/Storage/jrep-bench/corpora/L          # TypeScript parse + split throughput
```
