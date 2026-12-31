#!/usr/bin/env bash
# What CI's macOS jobs check (.github/workflows/probes.yml), a step at a time:
#
#   tools/mac_checks.sh            every step, in order: run it before a PR,
#                                  since CI runs the macOS jobs only on main
#   tools/mac_checks.sh <step>     one of: pages clippy test crew probes
#
# CI runs these same steps, so a pass here and one there mean the same thing.
# `probes` hands what follows it to tools/probes.py (CI's --shard).
set -euo pipefail
cd "$(dirname "$0")/.."

# The Rust CI pins: another version has other lints. rustup's cargo takes it
# as +version; where that is what runs anyway, nothing is added.
pin="$(sed -n 's/^ *toolchain: *[^0-9]*\([0-9.][0-9.]*\).*/\1/p' .github/workflows/probes.yml)"
[ -n "$pin" ] || { echo "mac_checks: no Rust version in probes.yml" >&2; exit 1; }
rust() {
  local sub="$1"; shift
  if [ "$(rustc --version | cut -d' ' -f2)" = "$pin" ]; then
    cargo "$sub" --manifest-path app/Cargo.toml "$@"
  elif rustup run "$pin" cargo --version >/dev/null 2>&1; then
    rustup run "$pin" cargo "$sub" --manifest-path app/Cargo.toml "$@"
  else
    echo "mac_checks: CI's Rust is missing: rustup toolchain install $pin -c clippy" >&2
    return 1
  fi
}

# node itself, not a version manager's stand-in for it: asdf's looks for its
# versions under HOME, and the tests give programs a HOME of their own.
node_dir="$(dirname "$(node -p process.execPath)")"
export PATH="$node_dir:$PATH"
# A shell in the app names its pane and backend, which the probes would use.
unset SEAMUX_BACKEND SEAMUX_PANE_ID SEAMUX_WORKSPACE_ID

step() {
  echo "== mac_checks: $1"
  case "$1" in
    # Before cargo: compiling seamux-app embeds app/dist.
    pages) (cd app && npm ci && npm run build) ;;
    clippy) rust clippy --workspace --all-targets --locked -- -D warnings ;;
    swift)
      MACOSX_DEPLOYMENT_TARGET=13.0 rust build -p seamux-app --lib
      local tmp swift_target
      tmp="$(mktemp -t seamux-app-check)"
      swift_target="$(uname -m)-apple-macosx13.0"
      swiftc -parse-as-library -target "$swift_target" \
        -import-objc-header app/macos/include/seamux_ffi.h \
        app/macos/*.swift app/target/debug/libseamux_app.a \
        -framework AppKit -framework WebKit -framework UserNotifications \
        -framework Security -framework SystemConfiguration -framework CoreGraphics -framework CoreFoundation \
        -lsqlite3 -liconv -o "$tmp"
      rm -f "$tmp" ;;
    # A missing tmux fails its tests instead of skipping them.
    test) SEAMUX_REQUIRE_TMUX=1 rust test --workspace ;;
    # crew's probes, written in Python and node, drive this build's seamux
    # from outside, each in a throwaway HOME, with no app and no network.
    crew)
      rust build -p seamux-cli
      python3 tools/probes.py board-probe typesafe-probe family-sync cli-probe \
        hooks-probe workspaces-probe artifacts-probe core-probe ;;
    probes)
      shift
      bash -n install.sh
      python3 tools/probes.py "$@" bash-guard-probe deep-plan-probe lookout-probe \
        chartroom-probe restack-probe crew-impl-probe install-probe ;;
    *) echo "mac_checks: no step $1 (pages, clippy, swift, test, crew, probes)" >&2; return 2 ;;
  esac
}

if [ $# -gt 0 ]; then
  step "$@"
else
  for s in pages clippy swift test crew probes; do step "$s"; done
  echo "== mac_checks: all passed"
fi
