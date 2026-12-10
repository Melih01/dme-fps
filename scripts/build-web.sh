#!/usr/bin/env bash
# Builds the browser version of Skirmish: compiles the WebAssembly core and places it in `web/`.
# The folder can then be served by any static file server (or by `web-gateway --web web`).
#
#   bash scripts/build-web.sh
#
# Requires: `rustup target add wasm32-unknown-unknown`. No extra toolchain (wasm-bindgen, npm) is
# needed; Three.js is vendored under `web/vendor`.
#
# `WEB_TARGET_DIR` changes the build directory (default `target`). If the repository is on an
# exFAT disk, point it to a directory on an internal disk: on some external exFAT disks the wasm
# linker output can later end up filled with zeros (not seen on native targets).
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${WEB_TARGET_DIR:-target}"
cargo build --release -p skirmish-web --target wasm32-unknown-unknown --target-dir "$OUT" \
  --config 'profile.release.debug=0' --config 'profile.release.strip=true'
cp -f "$OUT/wasm32-unknown-unknown/release/skirmish_web.wasm" web/skirmish_web.wasm
sync
# Is the file really a wasm module (starts with "\0asm")?
[ "$(od -An -tx1 -N4 web/skirmish_web.wasm | tr -d " \n")" = "0061736d" ] || { echo "skirmish_web.wasm is corrupt" >&2; exit 1; }
ls -la web/skirmish_web.wasm
