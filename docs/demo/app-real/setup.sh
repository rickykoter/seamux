#!/bin/sh
# The app-real harness's setup (.seamux/scenarios.json, harnesses.app-real):
# build the bridge, install the pages' and the browser's dependencies, and
# make the world the app runs on. Run from the checkout being judged, with
# the judge's sandbox environment: a temp HOME, XDG_CACHE_HOME and
# CREW_DURABLE_DIR, and HARNESS_CACHE, a per-repo folder that outlives the
# run (so the cargo build is incremental and the browser downloads once).
#
# The world, all under the temp HOME:
#   $HOME/world/shop         a git repo on branch feature, with an origin
#                            (world/origin.git) holding main and feature
#   $HOME/st/seamux          the app's tmux backend: its registry and socket
#                            (short, since a socket path must stay under 104
#                            bytes); one workspace on shop with one pane, a
#                            plain shell in a tmux session, no Claude
#   $XDG_CACHE_HOME/cmux-crew/prs-*.json
#                            shop's pull requests: #42, open
#   $HOME/world/gh-map.json  what the fake gh answers (lookout/tools/fake-gh);
#                            empty, so every gh call exits 1 unless a
#                            scenario maps it
#   $HOME/.local/bin/seamux  the seamux CLI built beside the bridge
#   $HOME/.config/cmux/crew/bin/crew-sandbox
#                            a stub (bin/crew-sandbox): no container
set -eu
: "${HARNESS_CACHE:?the app-real harness runs under the scenarios judge, which sets HARNESS_CACHE}"
# It deletes and remakes $HOME/world and $HOME/st: only ever under the
# judge's temp HOME (deep-plan/lib/judge.mjs, a dp-judge-* folder), never a
# person's.
case "$HOME" in
  */dp-judge-*/home) ;;
  *) echo "app-real: HOME is $HOME, not a scenarios judge's temp home; run it through the judge or docs/demo/app-real/smoke.mjs" >&2; exit 2 ;;
esac
REPO=$(pwd -P)
WORLD="$HOME/world"
STATE="$HOME/st"
WS=7A1E0000-0000-4000-8000-000000000001
PANE=7A1E0000-0000-4000-8000-0000000000A1

# The bridge and the CLI, in a target folder of their own: never the
# shipped build's, so nothing ever runs the real app by mistake.
CARGO_TARGET_DIR="$HARNESS_CACHE/target" cargo build --quiet --manifest-path app/Cargo.toml \
  -p seamux-app --no-default-features --features bridge -p seamux-cli

# The pages (vite) and the judge's browser (playwright-core), with npm's
# cache and the browser kept in HARNESS_CACHE.
export npm_config_cache="$HARNESS_CACHE/npm"
# The same folder the harness exports to the judge's shell.
export PLAYWRIGHT_BROWSERS_PATH="$HARNESS_CACHE/ms-playwright"
# Installed only when missing or older than the lockfile: a judge's fresh
# worktree gets a clean install, and a checkout someone works in (smoke.mjs
# runs in place) keeps the node_modules its tools are using.
deps() {
  [ -f "$1/node_modules/.package-lock.json" ] && [ "$1/node_modules/.package-lock.json" -nt "$1/package-lock.json" ] && return 0
  (cd "$1" && shift && npm ci --silent --no-audit --no-fund "$@")
}
deps app
deps docs/demo/reel --ignore-scripts
(cd docs/demo/reel && npx playwright-core install chromium-headless-shell >/dev/null)

# The world.
rm -rf "$WORLD" "$STATE"
mkdir -p "$WORLD/bridge" "$STATE/seamux" "$HOME/.local/bin" "$XDG_CACHE_HOME/cmux-crew"
ln -sf "$HARNESS_CACHE/target/debug/seamux" "$HOME/.local/bin/seamux"
# The board's page files, as crew apply installs them: the Dock's board reads
# board.html, render.js and intent.js from the crew home (crew_home()).
rm -rf "$HOME/.config/cmux/crew/board"
mkdir -p "$HOME/.config/cmux/crew/board"
(cd crew/board && cp -R ./*.html ./*.js "$HOME/.config/cmux/crew/board/")
# A stub crew-sandbox where the app looks for it, so the New workspace form
# offers a sandbox; it makes no container (bin/crew-sandbox says what it does).
mkdir -p "$HOME/.config/cmux/crew/bin"
cp docs/demo/app-real/bin/crew-sandbox "$HOME/.config/cmux/crew/bin/crew-sandbox"
git() { command git -c user.email=world@app-real -c user.name=world "$@"; }
git init -q --bare "$WORLD/origin.git"
git init -q -b main "$WORLD/shop"
(
  cd "$WORLD/shop"
  printf '# shop\n' > README.md && git add -A && git commit -qm "The shop"
  git remote add origin "$WORLD/origin.git" && git push -q origin main
  git checkout -qb feature
  printf 'a feature\n' > feature.txt && git add -A && git commit -qm "Add the feature"
  git push -q origin feature
)
SHOP=$(cd "$WORLD/shop" && pwd -P)
printf '{}\n' > "$WORLD/gh-map.json"
node - "$STATE" "$XDG_CACHE_HOME" "$SHOP" "$WS" "$PANE" <<'EOF'
const fs = require("fs"), crypto = require("crypto");
const [state, cache, shop, ws, pane] = process.argv.slice(2);
const now = Math.floor(Date.now() / 1000);
fs.writeFileSync(`${state}/seamux/workspaces.json`, JSON.stringify({ version: 1,
  workspaces: [{ id: ws, title: "shop", cwd: shop, created: now }],
  panes: [{ id: pane, ws, session: `seamux-${pane}`, cwd: shop, created: now }] }, null, 2));
// crew-sync's list for the worktree, named as crew_core::prs::path names it.
const md5 = crypto.createHash("md5").update(shop).digest("hex");
fs.writeFileSync(`${cache}/cmux-crew/prs-${md5}.json`, JSON.stringify({ prs: [
  { n: 42, url: "https://github.com/demo-shop/shop/pull/42", state: "open", title: "Add the feature", branch: "feature", checks: {} }] }, null, 2));
EOF
# The pane: a plain shell in its own session on the backend's socket, with
# the variables the app's own panes get.
tmux -S "$STATE/seamux/tmux.sock" new-session -d -s "seamux-$PANE" -c "$SHOP" -x 120 -y 32 \
  -e "SEAMUX_WORKSPACE_ID=$WS" -e "SEAMUX_PANE_ID=$PANE" -e SEAMUX_BACKEND=tmux /bin/sh
echo "app-real: the world is ready in $WORLD (repo $REPO)"
