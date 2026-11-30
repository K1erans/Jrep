#!/usr/bin/env bash
# Runs Go jrep and the TypeScript port with the same flags on one corpus,
# each from a fresh cache, cold then warm, and compares stdout, stderr and
# the exit code. Needs a fake Jev (bench/harness -serve) at $JEV.
#   bench/flags.sh <go-jrep> <jrep-ts-binary> <corpus>
set -u
GO=$1 TS=$2 DIR=$3
JEV=${JEV:-http://127.0.0.1:8765}
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
Q="retries a failed request with backoff"
fail=0
check() { # label, flags...
  local label=$1; shift
  rm -rf "$TMP/g" "$TMP/t"
  for run in cold warm; do
    (cd "$DIR" && JREP_CACHE_DIR=$TMP/g JREP_PARSER='*=tsasm' TYPESAFE_API_KEY=bench TYPESAFE_BASE_URL=$JEV JREP_NO_DAEMON=1 "$GO" "$@" >"$TMP/go.out" 2>"$TMP/go.err"; echo $? >"$TMP/go.code")
    (cd "$DIR" && JREP_CACHE_DIR=$TMP/t TYPESAFE_API_KEY=bench TYPESAFE_BASE_URL=$JEV "$TS" "$@" >"$TMP/ts.out" 2>"$TMP/ts.err"; echo $? >"$TMP/ts.code")
    if cmp -s "$TMP/go.out" "$TMP/ts.out" && cmp -s "$TMP/go.err" "$TMP/ts.err" && cmp -s "$TMP/go.code" "$TMP/ts.code"; then
      echo "same  $run  $label"
    else
      echo "DIFF  $run  $label"; fail=1
      diff "$TMP/go.out" "$TMP/ts.out" | head -4; diff "$TMP/go.err" "$TMP/ts.err" | head -4; diff "$TMP/go.code" "$TMP/ts.code"
    fi
  done
}
check "default" "$Q" .
check "--strip-comments" --strip-comments "$Q" .
check "--json" --json "$Q" .
check "-q x2 --top 3" --top 3 -q "parses command line flags" -q "reads files from disk" "$Q" .
check "--threshold 0.99 --top 0" --threshold 0.99 --top 0 "$Q" .
check "--include/--exclude" --include '**/cgi/**' --exclude '**/fcgi/**' "$Q" .
check "-s" -s "$Q" .
check "-s --keywords" -s --keywords 'retry|backoff' "$Q" .
check "--diff-base HEAD" --diff-base HEAD "$Q" .
check "--max-filesize 20K" --max-filesize 20K "$Q" .
check "--tests (by question)" "the tests for retries" .
check "subfolder path" "$Q" net/http/cgi
check "named file" "$Q" net/http/cgi/child.go
check "missing path" "$Q" nope
check "bad flag" --frobnicate "$Q"
check "no question" 
check "-h" -h
exit $fail
