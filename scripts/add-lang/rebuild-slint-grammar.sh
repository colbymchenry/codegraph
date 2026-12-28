#!/usr/bin/env bash
# Rebuild the shipped Slint grammar from the pinned, vendored sources.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tool="$(command -v "${TREE_SITTER_CLI:-tree-sitter}")"
tool="$(cd "$(dirname "$tool")" && pwd)/$(basename "$tool")"
version="$("$tool" --version)"
if [[ "$version" != "tree-sitter 0.27.3 (a1e07467b9bcfffe154936c496450ef0f7c0e80a)" ]]; then
  echo "Expected Tree-sitter CLI 0.27.3 (a1e07467); got $version" >&2
  exit 1
fi
: "${TREE_SITTER_WASI_SDK_PATH:?Set TREE_SITTER_WASI_SDK_PATH to WASI SDK 29.0}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
src="$repo/src/extraction/grammar-sources/slint"
mkdir -p "$work/src"
cp "$src/grammar.js" "$src/tree-sitter.json" "$work/"
cp "$src/src/scanner.c" "$work/src/"
(
  cd "$work"
  "$tool" generate --abi 15
  "$tool" build --wasm -o tree-sitter-slint.wasm .
)
# Destination can be overridden to compare before replacing the shipped file.
output="${1:-$repo/src/extraction/wasm/tree-sitter-slint.wasm}"
cp "$work/tree-sitter-slint.wasm" "$output"
chmod 644 "$output"
