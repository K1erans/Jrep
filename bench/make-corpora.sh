#!/usr/bin/env bash
# Builds the benchmark corpora S, M and L from the Go standard library, keeping
# only languages TSASM parses (Go, C, JSON), so the Go and TypeScript ports are
# compared on the same parser. Test files and testdata are dropped: jrep skips
# them by default anyway. Each corpus is a git repo, as bench/main.go expects.
set -euo pipefail
GOSRC=${GOSRC:-$(go env GOROOT)/src}
OUT=${1:-$HOME/Storage/jrep-bench/corpora}
build() { # name dirs...
  local name=$1; shift
  rm -rf "$OUT/$name"; mkdir -p "$OUT/$name"
  (cd "$GOSRC" && find "$@" -type f \( -name '*.go' -o -name '*.c' -o -name '*.h' -o -name '*.json' \) \
     ! -name '*_test.go' ! -path '*/testdata/*' -print0 | cpio -0pdm --quiet "$OUT/$name")
  (cd "$OUT/$name" && git init -q && git add -A && git -c user.name=bench -c user.email=bench@localhost commit -qm corpus)
  echo "$name: $(cd "$OUT/$name" && git ls-files | wc -l) files"
}
build S net/http
build M net crypto encoding
build L runtime cmd/compile go
