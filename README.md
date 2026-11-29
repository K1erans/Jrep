# jrep

[![Go Reference](https://pkg.go.dev/badge/github.com/K1erans/Jrep.svg)](https://pkg.go.dev/github.com/K1erans/Jrep)

**`grep` for what code *does*** — and a standalone Go library and rule checker built on TypeSafe's Jev model.

Ask in plain words and get back the functions that do it, ranked by probability. Save recurring questions as behavioral rules in `.jrep.yaml`, scope them with include/exclude globs and `--diff`, and run them locally or in CI.

```sh
$ jrep "retries failed payments" src/
0.94  src/billing/retry.ts:12-80        retryFailedPayment(invoice, attempt)
0.81  src/jobs/payment-worker.ts:40-95  handlePaymentFailure(job)
```

`jrep` matches on behavior rather than identifier names, so an agent or developer does not need to guess whether the codebase calls a concept `retryFailedPayment`, `backoffCharge`, or `requeueInvoice`. Use `rg` for exact strings and symbol names; use `jrep` to find where a behavior lives or enforce behavioral rules across a repo.

## Why jrep

- **Syntax-aware chunking across 206 languages, with a `go/parser` fast path.** Splits files into function, method, and class chunks (~10 to 300 lines) with pure-Go tree-sitter (`gotreesitter`, 206 embedded grammars), plus optional C tree-sitter (`-tags jrep_cgo`) and `tsasm` (`-tags jrep_tsasm`) backends. Go files use a `go/parser` fast path (**233 MB/s** on Apple M3).
- **Aggressive noise filtering before the network.** Follows `.gitignore` and automatically skips binaries, lockfiles, installed dependencies (`node_modules`, `vendor`), translation catalogs, docs, files over 1 MB, and test files (unless your question asks about tests or you pass `--tests`). Nothing is skipped silently: `stderr` reports every skipped count before any chunk is sent to Jev.
- **Saved rules, include/exclude globs, `--diff`, and `--strip-comments`.** Define reusable searches and behavioral lint rules in `.jrep.yaml` (managed via `jrep rules` and run with `jrep check`). Rules sharing the same scope are automatically batched into one scan. `--diff` / `--diff-base` scopes scans down to only changed functions, and `--strip-comments` strips comments via AST before sending code to Jev.
- **Multi-chunk and multi-question packing (`-q`).** Packs up to 24 KB of chunks from a file into one Jev call and asks every `-q` question (or every batched rule) in that same request, cutting scan tokens by about a third.
- **Cheap retry narrowing (`--refine`).** Re-asks a reworded question on only the 300 chunks that scored highest on an earlier cached question (**~9% cost**).
- **Line-number-free SQLite cache shared across git worktrees.** Cache keys hash `(model, normalized question, repo-relative path, chunk code)` without line numbers, so editing the top of a file only re-asks the modified function. Reads 20,000 cached answers in **4.8 ms** and finishes a warm repository search in **17.7 ms**.
- **Adaptive rate limiting & persistent connections.** Probes your account's rate limit automatically (remembered in `ratelimits.json`) and uses a small background relay helper (`jrep --internal-relay`) to skip TCP/TLS handshakes between CLI invocations.
- **Exhaustively verified.** `search/exhaustive_test.go` verifies **1.68 million search permutations** in ~9 seconds, and the concurrent/stateful subsystems are formally modeled in TLA+ (`verification/check.sh`).

## Install

```sh
export TYPESAFE_API_KEY=...   # fish: set -Ux TYPESAFE_API_KEY ...
make install                  # embeds 33 common language grammars (~20 MB binary)
```

To embed all 206 tree-sitter grammars (~33 MB binary), run `go install ./cmd/jrep` instead.

To use `jrep` as a Go library:

```sh
go get github.com/K1erans/Jrep
```

## Ad-hoc Search

```sh
jrep "sends the password reset email" src/auth        # scope to the likeliest folder first
jrep "validates webhook signatures" -q "parses webhook payloads" src/
jrep --refine "validates webhook signatures" "checks the HMAC header" src/
jrep -s "exports invoices as CSV" .                   # local keyword pre-pass before calling Jev
jrep "calls payment API" --include "src/**" --exclude "src/billing/**"
jrep "builds raw SQL" --diff-base main --strip-comments
jrep --json "retries failed payments" src/
```

| Flag | Purpose |
|---|---|
| `-q "question"` | Ask an additional question in the same scan at almost no extra cost (repeatable) |
| `--include 'src/**'` | Only search repo-relative paths matching glob (repeatable, supports `**`) |
| `--exclude 'vendor/**'` | Skip repo-relative paths matching glob (repeatable, supports `**`) |
| `--diff` | Search only chunks touched by uncommitted git changes (HEAD vs working tree + untracked) |
| `--diff-base main` | Search only chunks changed since `<ref>` (merge-base vs working tree + untracked, or explicit `a..b` range) |
| `--strip-comments` | Strip source comments via AST before sending chunks to Jev (keeps original line numbers) |
| `--refine "earlier"` | Re-run a reworded question on only the 300 chunks that best matched `"earlier"` (~9% cost) |
| `-s`, `--keywords 'a\|b'` | Pre-filter chunks locally by the question's non-stopword terms, or by a custom regex |
| `--threshold 0.6` | Minimum probability in `[0, 1]` to count as a match (default `0.6`) |
| `--top 10` | Maximum matches returned per question (default `10`, `0` = no limit) |
| `--tests`, `--docs`, `--no-ignore` | Include test files, documentation, or gitignored files |
| `--max-filesize 1M` | Skip larger files and list them on `stderr` (default `1M`, `0` = no limit) |
| `--model jev-1.13.0` | Override the pinned Jev model version |
| `--json` | Emit one newline-delimited JSON object per match |
| `--no-cache`, `--clear-cache` | Ignore cached answers on read, or delete this repository's SQLite cache and exit |

**Exit codes (search):** `0` when at least one chunk matches, `1` when nothing reaches `--threshold` (prints the highest-scoring candidate), and `2` on error.

## Saved Rules and `jrep check`

Store recurring searches and behavioral lint rules in `.jrep.yaml` (auto-discovered walking up to the repository root, or passed via `-c/--config`):

```yaml
defaults:
  threshold: 0.6
  strip_comments: true
  exclude:
    - "**/generated/**"

rules:
  - id: payments-only-in-billing
    question: "calls the payment provider API directly"
    description: "Route all payment provider calls through src/billing."
    paths: [src/**]
    exclude: [src/billing/**]
    threshold: 0.7
    severity: error        # error | warning | info
    tags: [architecture, billing]

  - id: raw-sql-concat
    question: "builds SQL queries by string concatenation or formatting"
    severity: error
    tags: [security]
```

Manage rules from the CLI or edit `.jrep.yaml` directly:

```sh
jrep rules init
jrep rules add payments-only-in-billing "calls the payment provider API directly" \
  --paths "src/**" --exclude "src/billing/**" --severity error --tag architecture
jrep rules list
jrep rules validate
jrep rules rm payments-only-in-billing
```

Run rules locally or in CI:

```sh
jrep check                           # run all enabled rules
jrep check --diff-base main          # check only functions changed on this branch
jrep check --tag security            # filter by tag
jrep check --rule raw-sql-concat     # run specific rule(s)
jrep check --fail-on warning --json  # fail on warnings too, emit JSON lines
```

**Exit codes (`check`):** `0` when no match has severity `>= --fail-on` (default `error`), `1` when failing violations are found, and `2` on error. Rules that share the same effective path scope and options are automatically batched into a single scan so extra rules cost almost nothing.

> [!NOTE]
> Every uncached chunk searched is sent to TypeSafe, and cost scales with the amount of code scanned (~0.7 cents and ~1 second per 400 chunks). Scope searches to the deepest likely folder or use `--diff` / `--diff-base`; `stderr` prints `jrep: asking Jev about N chunks` whenever uncached chunks are sent.

## Go Library Usage

All engine packages are public under `github.com/K1erans/Jrep`:

```go
package main

import (
	"context"
	"fmt"
	"log"
	"os"

	jrep "github.com/K1erans/Jrep"
	"github.com/K1erans/Jrep/jev"
)

func main() {
	engine := jrep.New(os.Getenv("TYPESAFE_API_KEY"), jev.HTTPOptions{})
	rep, err := engine.Search(context.Background(), jrep.Query{
		Questions:     []string{"retries failed payments", "sends the receipt email"},
		Paths:         []string{"src/billing"},
		Exclude:       []string{"**/*_mock.go"},
		StripComments: true,
		Threshold:     0.6,
		Top:           10,
	})
	if err != nil {
		log.Fatal(err)
	}
	for _, r := range rep.Results {
		fmt.Println("#", r.Question)
		for _, m := range r.Matches {
			fmt.Printf("%.2f  %s:%d-%d  %s\n", m.Probability, m.Path, m.Start, m.End, m.Signature)
		}
	}
}
```

### Packages

| Package | Responsibility |
|---|---|
| [`jrep`](jrep.go) | Top-level `Engine`, `Query`, `Report`, `DiskCache`, `ClearCache` |
| [`rules`](rules) | `.jrep.yaml` rule loading, validation, CRUD, filtering, and scope-batched evaluation |
| [`walk`](walk) | Repository discovery, `.gitignore`, doublestar globs, git diff hunk scoping, and file classification |
| [`chunk`](chunk) | Syntax-aware function chunking (`go/parser` + `parse`) and AST comment stripping |
| [`parse`](parse) | Syntax trees behind one interface: `gotreesitter` by default, C tree-sitter (`-tags jrep_cgo`), `tsasm` (`-tags jrep_tsasm`) |
| [`prefilter`](prefilter) | Local keyword extraction and regex pre-filtering |
| [`jev`](jev) | Jev HTTP client with adaptive rate limiting, retries, and connection relay; [`jevtest`](jev/jevtest) fakes it offline |
| [`cache`](cache) | Direct-driver SQLite and in-memory caches for Jev answers and file chunk layouts |
| [`search`](search) | Concurrent layout loading, request packing, cache lookup, Jev dispatch, and ranking |
| [`cmd/jrep`](cmd/jrep) | CLI (`jrep`, `jrep check`, `jrep rules`, and `--internal-relay`) |

## Parser Backends

Files are parsed with [gotreesitter](https://github.com/odvcencio/gotreesitter) in pure Go by default. With cgo enabled, two faster optional backends are available:

- **`-tags jrep_cgo`**: C tree-sitter runtime with official grammars for JavaScript, TypeScript, TSX, Go, Python, Rust, C, C++, Java, Ruby, JSON, and HTML.
- **`-tags jrep_tsasm`**: [tsasm](https://github.com/K1erans/tsasm) runtime for Go, C, Java, and JSON.

Route languages with `$JREP_PARSER` or `chunk.Options.Parsers`, e.g. `JREP_PARSER='typescript=c,tsx=c'` or `JREP_PARSER='*=tsasm'`. Compare backends with `go run -tags jrep_cgo ./internal/parsebench <paths>`.

## Background Helper

A CLI search that calls Jev starts a small helper process, `jrep --internal-relay <socket>`, and leaves it running for 10 idle minutes to keep the HTTPS connection to TypeSafe open across runs (skipping TCP/TLS handshakes). It never stores the API key, listens on a private unix socket (`$XDG_RUNTIME_DIR/jrep/` or the user cache folder), and fails open to direct connections. Set `JREP_NO_DAEMON=1` to disable it.

## Performance and Verification

| Operation | Measurement | Details |
|---|---:|---|
| Warm end-to-end search (225 files, 3 questions, SQLite) | **17.7 ms** | Overlapping cache open, layout cache hit, and batched answer lookup |
| SQLite answer lookup (20,000 cached keys) | **4.8 ms** | Direct `modernc.org/sqlite/lib` driver with `GetInto` |
| Go AST chunk splitting (5,000 functions) | **233 MB/s** | `go/parser` fast path |
| Reworded retry narrowing (`--refine`) | **~9% cost** | Re-asks only top 300 chunks from an earlier cached question |
| Exhaustive answer-bookkeeping verification | **1.68M searches / 9 s** | `search/exhaustive_test.go` |

TLA+ models under [`verification/`](verification) verify the adaptive rate limiter (`rate-limit`), connection sharing and relay (`conn-gate`), SQLite cache (`cache-store`), and concurrent search pipeline (`search-pipeline`). Run `verification/check.sh` (or `--mutants`) with Java installed.

## Agent Skill

[`skills/jrep/SKILL.md`](skills/jrep/SKILL.md) teaches coding agents how to scope searches, batch questions with `-q`, use `--diff` and `--exclude`, and run saved rules with `jrep check`. Run `make install-skill` to copy it to `~/.claude/skills/jrep/`.
