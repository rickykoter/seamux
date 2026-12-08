#!/bin/sh
# chartroom comments: SessionStart and UserPromptSubmit. Only a machine that
# has opened a studio (rooms.json exists) can have something to tell, so
# every other machine pays one file test and no interpreter.
ROOMS="${CHARTROOM_HOME:-$HOME/.claude/chartroom}/rooms.json"
[ -f "$ROOMS" ] || exit 0
case $0 in */*) HOOKS=${0%/*} ;; *) HOOKS=. ;; esac
# Node the way bin/chartroom finds it: a session started from an app (not a
# login shell) may have no version manager on PATH.
if command -v node >/dev/null 2>&1; then
  NODE=node
else
  for c in "$HOME/.asdf/shims/node" "$HOME/.nvm/versions/node/v$(cat "$HOME/.nvm/alias/default" 2>/dev/null)/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$c" ] && NODE="$c" && break
  done
fi
[ -n "${NODE:-}" ] || exit 0
exec "$NODE" "$HOOKS/comments.mjs"
