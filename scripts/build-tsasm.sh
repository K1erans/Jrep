#!/usr/bin/env bash
# Builds native/libtsasm.so for bun:ffi from the pinned TSASM revision (the
# one the Go Jrep linked through cgo). On linux/amd64 that is the
# pre-generated x86-64 assembly; elsewhere the portable C runtime.
#   TSASM_DIR=path  build from a local TSASM checkout instead of fetching
set -euo pipefail
REV=${TSASM_REV:-68e2f3d8ce99}
OUT=${1:-$(dirname "$0")/../native/libtsasm.so}
mkdir -p "$(dirname "$OUT")"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
SRC=${TSASM_DIR:-}
if [[ -z "$SRC" ]]; then
  SRC="$TMP/tsasm"
  git clone -q https://github.com/K1erans/tsasm "$SRC"
  git -C "$SRC" checkout -q "$REV"
fi
if [[ "$(uname -s)/$(uname -m)" == Linux/x86_64 ]]; then
  for f in "$SRC"/z*_linux_amd64.s; do as -o "$TMP/$(basename "$f" .s).o" "$f"; done
else
  for f in "$SRC"/z*_c.c; do cc -O2 -fPIC -c -I"$SRC" -o "$TMP/$(basename "$f" .c).o" "$f"; done
fi
cc -shared -Wl,-z,noexecstack -o "$OUT" "$TMP"/*.o
echo "built $OUT from $SRC at ${TSASM_DIR:+local checkout}${TSASM_DIR:-$REV}"
