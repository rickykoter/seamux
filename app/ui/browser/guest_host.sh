#!/bin/sh
# The app-guest-browser check's host: build the guest page (every time: a
# stale app/dist tests an old page), start a loopback share of a temp tmux session in the background
# (share_server.rs guest_page_host), wait for its host.json, and print the
# folder it writes to, which the check exports as GUEST_DIR. The host stops
# when the browser script writes $GUEST_DIR/stop, or after 3 minutes.
# "guest_host.sh chat" shares a chat pane instead, over a fake relay with a
# question waiting; the app-guest-chat-browser check runs it.
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
mode=${1:-terminal}
case "$mode" in terminal | chat) ;; *) echo "guest_host.sh: no mode $mode (terminal or chat)" >&2; exit 2 ;; esac
dir=$(mktemp -d "${TMPDIR:-/tmp}/seamux-guest-check.XXXXXX")
(cd "$root/app" && { test -d node_modules || npm ci --silent --no-audit --no-fund; } && npm run build --silent) >&2
cargo build -q --manifest-path "$root/app/Cargo.toml" -p seamux-app --tests >&2
SEAMUX_GUEST_MODE="$mode" SEAMUX_GUEST_HOST="$dir" nohup cargo test -q --manifest-path "$root/app/Cargo.toml" -p seamux-app --test share_server guest_page_host -- --ignored >"$dir/host.log" 2>&1 &
i=0
while [ ! -s "$dir/host.json" ]; do
  i=$((i + 1))
  if [ "$i" -gt 120 ]; then
    echo "the guest host never wrote host.json: $(tail -5 "$dir/host.log")" >&2
    exit 1
  fi
  sleep 0.5
done
echo "$dir"
