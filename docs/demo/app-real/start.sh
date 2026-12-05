#!/bin/sh
# The app-real harness's start: the seamux bridge on the world setup.sh
# made, then vite serving app/ui with bridge.js on $PORT. Runs in the
# background for the whole judging; the judge stops its process group.
set -eu
: "${HARNESS_CACHE:?the app-real harness runs under the scenarios judge, which sets HARNESS_CACHE}"
: "${PORT:?the judge picks a free PORT}"
case "$HOME" in
  */dp-judge-*/home) ;;
  *) echo "app-real: HOME is $HOME, not a scenarios judge's temp home" >&2; exit 2 ;;
esac
REPO=$(pwd -P)
HERE="$REPO/docs/demo/app-real"
WORLD="$HOME/world"

# The app's environment: its tmux backend in the short state folder, its
# banners in the world, lookout from this checkout asking the fake gh.
unset TMUX TMUX_PANE CMUX_WORKSPACE_ID CMUX_SURFACE_ID CMUX_SOCKET_PATH SEAMUX_PANE_ID SEAMUX_WORKSPACE_ID CLAUDECODE
export XDG_STATE_HOME="$HOME/st" SEAMUX_BACKEND=tmux
export SEAMUX_BRIDGE_DIR="$WORLD/bridge" SEAMUX_BRIDGE_PORT=0
export CREW_LOOKOUT="$REPO/lookout/bin/lookout" LOOKOUT_GH="$HERE/bin/gh"
export APP_REAL_WORLD="$WORLD" FAKE_GH_MAP="$WORLD/gh-map.json"

"$HARNESS_CACHE/target/debug/seamux-app" > "$WORLD/bridge.log" 2>&1 &
BRIDGE=$!
trap 'kill "$BRIDGE" 2>/dev/null || true' EXIT INT TERM

# The bridge prints its port once it listens.
BPORT=""
i=0
while [ -z "$BPORT" ]; do
  kill -0 "$BRIDGE" 2>/dev/null || { echo "app-real: the bridge exited:"; tail -20 "$WORLD/bridge.log"; exit 1; }
  BPORT=$(sed -n 's/^seamux-bridge listening on http:\/\/127\.0\.0\.1:\([0-9]*\).*/\1/p' "$WORLD/bridge.log" | head -1)
  i=$((i + 1)); [ "$i" -lt 600 ] || { echo "app-real: the bridge did not listen within 60s"; exit 1; }
  [ -n "$BPORT" ] || sleep 0.1
done
echo "app-real: the bridge listens on $BPORT"

DEMO_SHIM=bridge SEAMUX_BRIDGE_URL="http://127.0.0.1:$BPORT" DEMO_PORT="$PORT" \
  app/node_modules/.bin/vite --config docs/demo/app/vite.config.mjs --port "$PORT" --strictPort
