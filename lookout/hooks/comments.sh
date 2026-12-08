#!/bin/bash
# lookout comments — UserPromptSubmit and SessionStart. A session whose cwd
# is inside a review's repository is told, as context, what the human said on
# that review's page since it last looked; a machine with no reviews pays one
# bash glob and no interpreter.
# On the remote host state lives in the repo (<git root>/.seamux/state), the
# rule lib/host.mjs states: SEAMUX_HOST wins, then the seamux
# app's tmux, then CLAUDE_CODE_REMOTE=true. Only that host pays for the git call.
seamux_data_root() {
  h=""
  # Lowercased and trimmed, as host.mjs reads it; a subprocess only when set.
  [ -n "${SEAMUX_HOST:-}" ] && h=$(printf '%s' "$SEAMUX_HOST" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
  case "$h" in
    remote) ;;
    seamux|orca|desktop|terminal) return 1 ;;
    *)
      # The seamux app's tmux comes before remote, as in host.mjs; cmux, a
      # host no longer, is an unknown value like any other.
      [ -n "${SEAMUX_PANE_ID:-}" ] && return 1
      [ "${CLAUDE_CODE_REMOTE:-}" = true ] || return 1 ;;
  esac
  # The main checkout (the shared .git's parent), as host.mjs finds it.
  g=$(git -C "${CLAUDE_PROJECT_DIR:-$PWD}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  case "$g" in */.git) top=${g%/.git} ;; *) top=$(git -C "${CLAUDE_PROJECT_DIR:-$PWD}" rev-parse --show-toplevel 2>/dev/null) || return 1 ;; esac
  [ -n "$top" ] && printf '%s/.seamux/state' "$top"
}
DATA="$(seamux_data_root)" || DATA="$HOME/.claude"
REVIEWS="${LOOKOUT_REVIEWS_DIR:-$DATA/plans/reviews}"
set -- "$REVIEWS"/*.json
[ -e "$1" ] || exit 0
case $0 in */*) HOOKS=${0%/*} ;; *) HOOKS=. ;; esac
# Node the way bin/ finds it: a session started from an app (Claude desktop,
# not a login shell) may have no version manager on PATH.
NODE=node
command -v node >/dev/null 2>&1 || for c in "$HOME/.asdf/shims/node" "$HOME/.nvm/versions/node/v$(cat "$HOME/.nvm/alias/default" 2>/dev/null)/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -x "$c" ] && NODE="$c" && break
done
exec "$NODE" "$HOOKS/comments.mjs"
