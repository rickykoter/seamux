#!/usr/bin/env bash
# install.sh — seamux, as Claude Code plugins and Antigravity (agy) skills.
#
#   ./install.sh [--dry-run] [--github] [--mods] [--no-claude] [--no-agy]
#                [--no-crew] [--no-restack] [--no-guard] [--no-lookout]
#                [--no-humanize] [--no-chartroom] [--no-bosun] [--no-spyglass]
#                [--no-apply] [--no-migrate]
#                [--main-repo PATH]
#                [--with-jira[=SITE]] [--with-shortcut=SLUG] [--with-github-issues] [--with-beads]
#                [--with-observability=STACK]
#   ./install.sh --check        what is installed (Claude plugins, agy skills, app, crew drift)
#   ./install.sh --uninstall    remove the plugins, agy skill entry, shims and crew tree
#   ./install.sh --app [--dry-run]  build the regatta app (app/) into
#                               ~/Applications/Regatta.app and link its seamux CLI
#                               into ~/.local/bin; needs cargo, node and Xcode CLT
#   ./install.sh --app --from WORKTREE|COMMIT
#                               the same, built from a worktree or any commit
#                               (a branch, origin/<branch>, a sha), to try a
#                               change before it merges; a running app restarts
#   ./install.sh --app --inspector
#                               the same, with Safari's Web Inspector on
#                               (Develop > the Mac > Regatta), to profile a page;
#                               --app alone builds it off again
#
# Auto-detects `claude` and `agy` on PATH and wires whichever are installed
# (`--no-claude` / `--no-agy` skips one). For Claude Code it adds this checkout
# as the `seamux` directory marketplace (or `--github` for the published repo),
# installs the selected plugins, runs `crew apply`, and migrates legacy
# `~/.claude/skills` copies into `~/.claude/seamux-migrated/<time>/`. For agy
# it registers the selected skills in `~/.gemini/config/skills.json` pointing
# at this checkout. For both, it runs each engine's `setup` so `deep-plan`,
# `restack`, `lookout` and `chartroom` shims live in `~/.local/bin`. Safe to
# re-run.

set -uo pipefail

HERE="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
SETTINGS="$CLAUDE_DIR/settings.json"
AGY_DIR="${AGY_CONFIG_DIR:-$HOME/.gemini/config}"
AGY_SKILLS_JSON="$AGY_DIR/skills.json"
DEST="$HOME/.config/cmux/crew"
LOCALBIN="$HOME/.local/bin"
GITHUB_REPO="rickykoter/seamux"
MARKET="seamux"

APPDIR="$HOME/Applications/Regatta.app"
# The app's bundle before the rename: replaced like any previous app.
OLD_APPDIR="$HOME/Applications/seamux.app"
APP_BUNDLE_ID="dev.seamux.app"
# The app's own signing identity: a self-signed certificate in a keychain of
# its own (never the login keychain), made on the first --app install.
SIGN_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/seamux/signing"
SIGN_CN="Regatta Local Signing"
DRY=0 CHECK=0 UNINSTALL=0 APP=0 GITHUB=0 MODS=0 CREW=1 RESTACK=1 GUARD=1 LOOKOUT=1 HUMANIZE=1 CHARTROOM=1 BOSUN=1 SPYGLASS=1 APPLY=1 MIGRATE=1 MAIN="" FROM="" INSPECTOR=0
USE_CLAUDE=auto USE_AGY=auto
WITH_JIRA="" JIRA_SITE="" SC_SLUG="" WITH_GHI="" WITH_BEADS="" OBS_STACK=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --check) CHECK=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --app) APP=1; shift ;;
    --inspector) INSPECTOR=1; shift ;;
    --from)
      case "${2:-}" in ""|-*) echo "install.sh: --from needs a WORKTREE or a COMMIT (--help lists the options)" >&2; exit 2 ;; esac
      FROM="$2"; shift 2 ;;
    --github) GITHUB=1; shift ;;
    --mods) MODS=1; shift ;;
    --no-claude) USE_CLAUDE=0; shift ;;
    --no-agy) USE_AGY=0; shift ;;
    --no-crew) CREW=0; shift ;;
    --no-restack) RESTACK=0; shift ;;
    --no-guard) GUARD=0; shift ;;
    --no-lookout) LOOKOUT=0; shift ;;
    --no-humanize) HUMANIZE=0; shift ;;
    --no-chartroom) CHARTROOM=0; shift ;;
    --no-bosun) BOSUN=0; shift ;;
    --no-spyglass) SPYGLASS=0; shift ;;
    --no-apply) APPLY=0; shift ;;
    --no-migrate) MIGRATE=0; shift ;;
    --main-repo)
      case "${2:-}" in ""|-*) echo "install.sh: --main-repo needs a PATH (--help lists the options)" >&2; exit 2 ;; esac
      MAIN="$2"; shift 2 ;;
    --with-jira) WITH_JIRA=1; shift ;;
    --with-jira=*) WITH_JIRA=1; JIRA_SITE="${1#--with-jira=}"; shift ;;
    --with-shortcut=*) SC_SLUG="${1#--with-shortcut=}"; shift ;;
    --with-github-issues) WITH_GHI=1; shift ;;
    --with-beads) WITH_BEADS=1; shift ;;
    --with-observability=*) OBS_STACK="${1#--with-observability=}"; shift ;;
    -h|--help) awk 'NR>1 && !/^#/{exit} NR>1{sub(/^# ?/,""); print}' "$0"; exit 0 ;;
    *) echo "install.sh: unknown option $1 (--help lists them)" >&2; exit 2 ;;
  esac
done

say()  { printf '  %s\n' "$*"; }
ok()   { printf '  \033[32mok\033[0m   %s\n' "$*"; }
warn() { printf '  \033[33mwarn\033[0m %s\n' "$*"; }
die()  { printf '  \033[31mfail\033[0m %s\n' "$*" >&2; exit 1; }
head_() { printf '\n\033[1m%s\033[0m\n' "$*"; }
# ok, for a step `run` only describes in a dry run: silent there.
did()  { [ "$DRY" = 1 ] || ok "$@"; }
run() {
  if [ "$DRY" = 1 ]; then printf '  \033[2mwould run:\033[0m %s\n' "$*"; return 0; fi
  eval "$@"
}
# A value spliced into a `run` command, quoted for its eval: a path or option
# value with an apostrophe or a space stays one word.
q() { printf '%q' "$1"; }

# The plugins this run is about, in install order (crew depends on deep-plan).
PLUGINS="deep-plan"
[ "$RESTACK" = 1 ] && PLUGINS="$PLUGINS restack"
[ "$GUARD" = 1 ]   && PLUGINS="$PLUGINS bash-guard"
[ "$LOOKOUT" = 1 ] && PLUGINS="$PLUGINS lookout"
[ "$HUMANIZE" = 1 ] && PLUGINS="$PLUGINS humanize"
[ "$CHARTROOM" = 1 ] && PLUGINS="$PLUGINS chartroom"
[ "$SPYGLASS" = 1 ] && PLUGINS="$PLUGINS spyglass"
[ "$CREW" = 1 ]    && PLUGINS="$PLUGINS crew"
# bosun shells out to seamux, which comes with the app crew needs: it goes where crew goes.
[ "$CREW" = 1 ] && [ "$BOSUN" = 1 ] && PLUGINS="$PLUGINS bosun"
[ "$MODS" = 1 ]    && PLUGINS="$PLUGINS seamux-mods"
ALL_PLUGINS="deep-plan restack bash-guard lookout humanize chartroom spyglass crew bosun seamux-mods"
# The subset that ships a root SKILL.md (registered in ~/.gemini/config/skills.json for agy).
ALL_SKILLS="deep-plan restack lookout humanize chartroom spyglass bosun"

# Where Claude runs a plugin from (the checkout folder for a folder marketplace).
# Through `seamux crew-plugin-root` once seamux is installed. Before it is (a
# first install, or one without crew or the toolchain to build the app), and
# for an older seamux without the tool, the same lookup inline: a directory
# marketplace reads the plugin from its folder, anything else from installPath.
plugin_root() {
  local r=""
  [ -x "$LOCALBIN/seamux" ] && r="$("$LOCALBIN/seamux" crew-plugin-root "$1" 2>/dev/null)"
  [ -n "$r" ] || r="$(python3 -c '
import json, os, sys
def load(p):
    try:
        with open(p, encoding="utf-8") as fh:
            return json.load(fh) or {}
    except (OSError, ValueError):
        return {}
name = sys.argv[1]
cfg = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
plugins = load(os.path.join(cfg, "plugins", "installed_plugins.json")).get("plugins") or {}
markets = load(os.path.join(cfg, "plugins", "known_marketplaces.json"))
for key, installs in plugins.items():
    pname, _, market = key.partition("@")
    if pname != name:
        continue
    m = markets.get(market) or {}
    if (m.get("source") or {}).get("source") == "directory":
        folder = m.get("installLocation") or (m.get("source") or {}).get("path") or ""
        for e in load(os.path.join(folder, ".claude-plugin", "marketplace.json")).get("plugins") or []:
            src = e.get("source")
            if e.get("name") == name and isinstance(src, str) and os.path.isdir(os.path.join(folder, src)):
                print(os.path.normpath(os.path.join(folder, src)))
                sys.exit(0)
    for inst in installs or []:
        if inst.get("installPath") and os.path.isdir(inst["installPath"]):
            print(inst["installPath"])
            sys.exit(0)
' "$1" 2>/dev/null)"
  [ -n "$r" ] && printf '%s\n' "$r"
}

find_node() {
  if command -v node >/dev/null 2>&1; then echo node; return; fi
  for c in "$HOME/.asdf/shims/node" "$HOME/.nvm/versions/node/v$(cat "$HOME/.nvm/alias/default" 2>/dev/null)/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$c" ] && { echo "$c"; return; }
  done
}

# The seamux plugins Claude has installed and enabled, space-separated. The
# migration removes an old piece only when the plugin replacing it is here.
enabled_plugins() {
  claude plugin list --json 2>/dev/null | python3 -c '
import json, sys
try:
    ps = json.load(sys.stdin)
except ValueError:
    ps = []
print(" ".join(p["id"].split("@")[0] for p in ps
               if p.get("enabled") and p.get("id", "").endswith("@seamux")))'
}

# What the old installer left that this one replaces. Printed by --dry-run and
# --check, acted on by the migration.
legacy_report() {
  python3 - "$SETTINGS" "$HOME" "$LOCALBIN" <<'PY'
import json, os, sys
settings, home, localbin = sys.argv[1:4]
out = []
for name in ("deep-plan", "restack"):
    d = os.path.join(home, ".claude", "skills", name)
    if os.path.isdir(d):
        out.append(f"dir   {d}")
    shim = os.path.join(localbin, name)
    try:
        text = open(shim).read()
        if f".claude/skills/{name}/" in text and "engine.json" not in text:
            out.append(f"shim  {shim}")
    except OSError:
        pass
try:
    s = json.load(open(settings))
except Exception:
    s = {}
marks = {"deep-plan gate": "/.claude/skills/deep-plan/hooks/gate.sh",
         "bash guard": "/.claude/hooks/cmux/guard_bash.sh",
         "crew hook": "crew-hook.sh"}
for event, ms in (s.get("hooks") or {}).items():
    for m in ms:
        for h in m.get("hooks", []):
            c = h.get("command") or ""
            for label, mark in marks.items():
                if mark in c:
                    out.append(f"hook  {event}: {label}")
print("\n".join(out))
PY
}

# ---------------------------------------------------------------- app
# The regatta app (app/, Tauri) and the `seamux` CLI it carries. A mode of its
# own: it builds from this checkout and copies the bundle out, so nothing it
# installs points back here, and it leaves the plugins alone. That is also why
# --from is safe for the app alone: the bundle keeps nothing of the tree it was
# built from, so a worktree can be removed after.
SRC="$HERE" SRC_LABEL="" CARGO_TARGET="" FROM_SHA=""
app_version() {
  # A dry run exports nothing, so a commit's version comes from git.
  if [ -f "$SRC/app/Cargo.toml" ]; then cat "$SRC/app/Cargo.toml"
  elif [ -n "$FROM_SHA" ]; then git -C "$HERE" show "$FROM_SHA:app/Cargo.toml"
  fi 2>/dev/null | sed -n 's/^version = "\(.*\)"/\1/p' | head -1
}

# Where --from builds: a folder as it is (uncommitted edits included), or a
# commit exported into a cache folder. Exports share one cargo target folder,
# so trying commit after commit rebuilds only what changed. An export is the
# whole commit, not app/ alone: the pages' checks import deep-plan/lib. It is
# written beside its place and moved in with a stamp, so an export cut short
# (or one made when only app/ was exported) is made again.
resolve_from() {
  local sha cache="${XDG_CACHE_HOME:-$HOME/.cache}/seamux/app-from"
  if [ -z "$FROM" ]; then
    SRC_LABEL="$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null)"
  elif [ -d "$FROM" ]; then
    SRC="$(cd -P -- "$FROM" && pwd)"
    [ -f "$SRC/app/Cargo.toml" ] || die "--from $FROM: no app/Cargo.toml there (a seamux checkout or worktree?)"
    SRC_LABEL="$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null)"
    [ -n "$(git -C "$SRC" status --porcelain -- app 2>/dev/null)" ] && SRC_LABEL="$SRC_LABEL+edits"
  else
    sha="$(git -C "$HERE" rev-parse --verify --quiet "$FROM^{commit}")"
    if [ -z "$sha" ]; then
      git -C "$HERE" fetch --quiet origin 2>/dev/null
      sha="$(git -C "$HERE" rev-parse --verify --quiet "$FROM^{commit}")"
    fi
    [ -n "$sha" ] || die "--from $FROM: not a folder, and not a commit in $HERE (even after git fetch)"
    SRC="$cache/$sha" FROM_SHA="$sha"
    if [ ! -f "$SRC/.seamux-export" ]; then
      run "rm -rf $(q "$SRC") $(q "$SRC.part") && mkdir -p $(q "$SRC.part") && git -C $(q "$HERE") archive $(q "$sha") | tar -x -C $(q "$SRC.part") && touch $(q "$SRC.part/.seamux-export") && mv $(q "$SRC.part") $(q "$SRC")" \
        || die "--from $FROM: could not export $sha"
    fi
    did "exported $FROM ($(git -C "$HERE" rev-parse --short "$sha")) to $SRC"
    SRC_LABEL="$(git -C "$HERE" rev-parse --short "$sha")"
    CARGO_TARGET="$cache/target"
  fi
  [ -n "$FROM" ] && SRC_LABEL="$SRC_LABEL ${FROM}"
}

# Restart the app when it was running, so what was just installed is what runs.
# -a: macOS pgrep and pkill skip their own ancestors by default, so when the
# app itself runs this script (a landing does), a plain -f never finds it.
# With -a an ancestor shell whose command line merely names the bundle would
# match too, so the pattern is anchored: the app's argv is its binary's path.
# That argv keeps the path the app started from, so an app started as
# seamux.app is found by its old name even after its bundle was moved aside.
restart_app() {
  local me="^($APPDIR|$OLD_APPDIR)/Contents/MacOS/seamux-app( |\$)"
  pgrep -a -f "$me" >/dev/null || return 0
  if [ "$DRY" = 1 ]; then say "would restart the running regatta app"; return 0; fi
  osascript -e "tell application id \"$APP_BUNDLE_ID\" to quit" >/dev/null 2>&1
  local i; for i in 1 2 3 4 5 6 7 8 9 10; do
    pgrep -a -f "$me" >/dev/null || break; sleep 0.3
  done
  pkill -a -f "$me" 2>/dev/null; sleep 0.3
  pkill -a -9 -f "$me" 2>/dev/null
  open "$APPDIR" && ok "restarted the regatta app"
}

# Why the app is signed with a certificate and not ad hoc: macOS keeps a
# person's privacy answers (Downloads, Documents, Photos, network volumes)
# against the app's designated requirement. With an ad-hoc signature that
# requirement is one build's hash, so every install looked like a new app
# and asked again at its next start. With a certificate it is the bundle id
# and the certificate, which stay the same from build to build. Nothing needs to trust the
# certificate: codesign uses it as it is, so no password dialog appears.

# The local identity's SHA-1, made first if there is none; nothing printed
# and non-zero when it cannot be made.
signing_identity() {
  local kc="$SIGN_DIR/regatta.keychain-db" pw="$SIGN_DIR/password" cert="$SIGN_DIR/cert.pem"
  if [ ! -f "$kc" ] || [ ! -s "$pw" ] || [ ! -s "$cert" ]; then
    local tmp p12pw
    rm -f "$kc" "$pw" "$cert"
    mkdir -p "$SIGN_DIR" && chmod 700 "$SIGN_DIR" || return 1
    tmp="$(mktemp -d "$SIGN_DIR/new.XXXXXX")" || return 1
    p12pw="$(/usr/bin/openssl rand -hex 16)"
    ( umask 077; /usr/bin/openssl rand -hex 24 > "$pw" ) || { rm -rf "$tmp"; return 1; }
    printf '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=%s\n[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n' "$SIGN_CN" > "$tmp/req.cnf"
    if /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$tmp/req.cnf" \
         -keyout "$tmp/key.pem" -out "$tmp/cert.pem" >/dev/null 2>&1 \
       && /usr/bin/openssl pkcs12 -export -inkey "$tmp/key.pem" -in "$tmp/cert.pem" \
         -out "$tmp/id.p12" -passout "pass:$p12pw" >/dev/null 2>&1 \
       && security create-keychain -p "$(cat "$pw")" "$kc" >/dev/null 2>&1 \
       && security set-keychain-settings "$kc" >/dev/null 2>&1 \
       && security import "$tmp/id.p12" -k "$kc" -P "$p12pw" -T /usr/bin/codesign >/dev/null 2>&1 \
       && security set-key-partition-list -S apple-tool:,apple: -s -k "$(cat "$pw")" "$kc" >/dev/null 2>&1; then
      mv "$tmp/cert.pem" "$cert"
      rm -rf "$tmp"
    else
      rm -rf "$tmp"; security delete-keychain "$kc" >/dev/null 2>&1; rm -f "$kc" "$pw"
      return 1
    fi
  fi
  /usr/bin/openssl x509 -in "$cert" -noout -fingerprint -sha1 2>/dev/null | sed 's/.*=//; s/://g'
}

# Sign the bundle at $1 with the local identity, or ad hoc when that cannot
# be had. The identity's keychain joins the person's search list only for
# the codesign call (codesign finds identities nowhere else), and the list is
# put back as it was.
sign_app() {
  local bundle="$1" id kc="$SIGN_DIR/regatta.keychain-db" line rc
  if [ "$DRY" = 1 ]; then
    say "would sign with \"$SIGN_CN\" (made in ${SIGN_DIR/#$HOME/~} on first use), so macOS remembers the app's folder permissions"
    return 0
  fi
  if ! id="$(signing_identity)" || [ -z "$id" ]; then
    warn "no local signing identity (openssl or security failed); signing ad hoc, so macOS will ask for folder access again after each install"
    codesign --force --deep --sign - "$bundle" >/dev/null 2>&1
    return
  fi
  local -a orig=()
  while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"; line="${line#\"}"; line="${line%\"}"
    [ -n "$line" ] && [ "$line" != "$kc" ] && orig+=("$line")
  done < <(security list-keychains -d user)
  # Never leave the person with an empty search list.
  [ ${#orig[@]} -gt 0 ] || orig=("$HOME/Library/Keychains/login.keychain-db")
  security unlock-keychain -p "$(cat "$SIGN_DIR/password")" "$kc" >/dev/null 2>&1
  # Ctrl-C or a kill while the keychain is on the list puts the list back too.
  trap 'security list-keychains -d user -s "${orig[@]}" >/dev/null 2>&1; trap - INT TERM HUP; exit 130' INT TERM HUP
  security list-keychains -d user -s "${orig[@]}" "$kc" >/dev/null 2>&1
  codesign --force --deep --sign "$id" "$bundle" >/dev/null 2>&1; rc=$?
  security list-keychains -d user -s "${orig[@]}" >/dev/null 2>&1
  trap - INT TERM HUP
  if [ $rc -ne 0 ]; then
    warn "signing with \"$SIGN_CN\" failed; signing ad hoc, so macOS will ask for folder access again after each install"
    codesign --force --deep --sign - "$bundle" >/dev/null 2>&1
    return
  fi
  ok "signed with \"$SIGN_CN\", so macOS keeps the app's folder permissions across installs"
}

# The app's lines for --check; non-zero when something is off.
app_report() {
  local rc=0 v link
  if [ ! -d "$APPDIR" ]; then
    if [ -d "$OLD_APPDIR" ]; then
      warn "seamux.app is the app under its old name; ./install.sh --app replaces it with Regatta.app"
      return 1
    fi
    printf '  \033[2m·    Regatta.app: not installed (./install.sh --app)\033[0m\n'
    return 0
  fi
  local from
  v="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APPDIR/Contents/Info.plist" 2>/dev/null)"
  from="$(/usr/libexec/PlistBuddy -c 'Print :SeamuxBuiltFrom' "$APPDIR/Contents/Info.plist" 2>/dev/null)"
  ok "Regatta.app ${v:-?} in $APPDIR${from:+, built from $from}"
  if codesign -dvv "$APPDIR" 2>&1 | grep -q "^Authority=$SIGN_CN\$"; then
    ok "signed with \"$SIGN_CN\": macOS keeps its folder permissions across installs"
  else
    warn "Regatta.app is signed ad hoc: macOS asks for folder access again after each install (./install.sh --app signs it locally)"
  fi
  link="$(readlink "$LOCALBIN/seamux" 2>/dev/null)"
  if [ "$link" = "$APPDIR/Contents/Resources/bin/seamux" ] && [ -x "$link" ]; then
    ok "seamux -> $link ($("$LOCALBIN/seamux" --version 2>/dev/null))"
  else
    warn "seamux is not linked to the app's CLI in $LOCALBIN (./install.sh --app)"; rc=1
  fi
  case ":$PATH:" in *":$LOCALBIN:"*) ;; *) warn "$LOCALBIN is not on PATH"; rc=1 ;; esac
  return $rc
}

install_app() {
  head_ "regatta app"
  command -v cargo >/dev/null || die "cargo is required for the app (https://rustup.rs)"
  command -v npm >/dev/null || die "node and npm are required for the app's pages"
  xcode-select -p >/dev/null 2>&1 || die "the Xcode command line tools are required (xcode-select --install)"
  ok "toolchain: $(cargo --version | cut -d' ' -f1-2), node $(node --version), Xcode CLT"
  local v build stage bundle target
  resolve_from
  v="$(app_version)"; [ -n "$v" ] || die "no version in app/Cargo.toml"
  target="${CARGO_TARGET:-$SRC/app/target}"
  build="$target/release"
  run "(cd $(q "$SRC/app") && npm ci --silent && npm run build --silent >/dev/null)" \
    || die "the pages did not build (npm run build in $SRC/app); the installed app is unchanged"
  did "pages built (app/dist)"
  local features="" built="release"
  if [ "$INSPECTOR" = 1 ]; then
    built="release, Web Inspector on"
    grep -q '^inspector = ' "$SRC/app/crates/seamux-app/Cargo.toml" \
      || die "--inspector: the app at $SRC has no inspector feature (it came after this commit); the installed app is unchanged"
    features=" --features seamux-app/inspector"
  fi
  # An exported commit has no .git: name it, so the build stamps the commit.
  run "${FROM_SHA:+SEAMUX_BUILD_SHA=$(q "$FROM_SHA") }MACOSX_DEPLOYMENT_TARGET=13.0 CARGO_TARGET_DIR=$(q "$target") cargo build --release --quiet --manifest-path $(q "$SRC/app/Cargo.toml") -p seamux-app -p seamux-cli$features" \
    || die "the app did not build (cargo build in $SRC/app); the installed app is unchanged"
  did "seamux-app and seamux built ($built)"
  # Assemble the bundle in a fresh folder under the build output.
  if [ "$DRY" = 1 ]; then
    stage="$build/bundle.XXXXXX"
  else
    stage="$(mktemp -d "$build/bundle.XXXXXX")" || die "cannot make a staging folder in $build"
  fi
  bundle="$stage/Regatta.app"
  run "mkdir -p $(q "$bundle/Contents/MacOS") $(q "$bundle/Contents/Resources/bin")"
  if [ -f "$SRC/app/macos/AppMain.swift" ]; then
    local swift_target
    swift_target="$(uname -m)-apple-macosx13.0"
    run "swiftc -O -parse-as-library -target $(q "$swift_target") -import-objc-header $(q "$SRC/app/macos/include/seamux_ffi.h") $(q "$SRC/app/macos")/*.swift $(q "$build/libseamux_app.a") -framework AppKit -framework WebKit -framework UserNotifications -framework Security -framework SystemConfiguration -framework CoreGraphics -framework CoreFoundation -lsqlite3 -liconv -o $(q "$bundle/Contents/MacOS/seamux-app")" \
      || die "the macOS Swift shell did not build (swiftc in $SRC/app/macos); the installed app is unchanged"
    did "Swift/AppKit shell linked ($built)"
  else
    run "cp $(q "$build/seamux-app") $(q "$bundle/Contents/MacOS/seamux-app")"
  fi
  run "cp $(q "$build/seamux") $(q "$bundle/Contents/Resources/bin/seamux")"
  if [ "$DRY" = 1 ]; then
    say "would write: Info.plist ($APP_BUNDLE_ID $v, URL scheme seamux://) and AppIcon.icns from the crate's icon"
  else
    cat > "$bundle/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$APP_BUNDLE_ID</string>
  <key>CFBundleName</key><string>Regatta</string>
  <key>CFBundleDisplayName</key><string>Regatta</string>
  <key>CFBundleExecutable</key><string>seamux-app</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$v</string>
  <key>CFBundleVersion</key><string>$v</string>
  <key>SeamuxBuiltFrom</key><string>$(printf '%s' "$SRC_LABEL" | sed 's/&/\&amp;/g; s/</\&lt;/g')</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleURLTypes</key><array><dict>
    <key>CFBundleURLName</key><string>$APP_BUNDLE_ID.focus</string>
    <key>CFBundleURLSchemes</key><array><string>seamux</string></array>
  </dict></array>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
    # The icon, from the crate's PNG at the sizes an .icns wants.
    local set="$stage/AppIcon.iconset" png="$SRC/app/crates/seamux-app/icons/icon.png" px
    mkdir -p "$set"
    for px in 16 32 128 256; do
      sips -z $px $px "$png" --out "$set/icon_${px}x${px}.png" >/dev/null 2>&1
      sips -z $((px * 2)) $((px * 2)) "$png" --out "$set/icon_${px}x${px}@2x.png" >/dev/null 2>&1
    done
    iconutil -c icns "$set" -o "$bundle/Contents/Resources/AppIcon.icns" 2>/dev/null || warn "no app icon (iconutil failed)"
    ok "bundle assembled: $bundle"
  fi
  # Signed, so macOS treats the copied bundle as one unit and keeps its
  # folder permissions (sign_app). A bundle that failed to build or sign
  # never replaces a working one.
  if [ "$DRY" != 1 ]; then
    [ -x "$bundle/Contents/MacOS/seamux-app" ] && [ -x "$bundle/Contents/Resources/bin/seamux" ] \
      || die "the bundle is incomplete ($bundle); the installed app is unchanged"
  fi
  sign_app "$bundle" || die "codesign failed for $bundle; the installed app is unchanged"
  # Swap it in. A previous bundle is moved aside and comes back if the copy
  # fails. Aside is ~/.cache/seamux/replaced-apps, not $TMPDIR, which macOS
  # purges; the newest three stay there and older ones are pruned. The app
  # under its old name, seamux.app, is a previous app too: it goes aside the
  # same way and comes back with the other if the copy fails.
  local aside="" old_aside="" keep="$HOME/.cache/seamux/replaced-apps" stamp shown
  stamp="$(date +%Y%m%d%H%M%S)"
  if [ -d "$OLD_APPDIR" ]; then
    old_aside="$keep/seamux.app.replaced.$stamp"
    run "mkdir -p $(q "$keep") && mv $(q "$OLD_APPDIR") $(q "$old_aside")" || die "could not move the old seamux.app aside; nothing changed"
    shown="$old_aside"; case "$old_aside" in "$HOME"/*) shown="~${old_aside#"$HOME"}" ;; esac
    did "the app under its old name, seamux.app, moved to $shown"
  fi
  if [ -d "$APPDIR" ]; then
    aside="$keep/Regatta.app.replaced.$stamp"
    if ! run "mkdir -p $(q "$keep") && mv $(q "$APPDIR") $(q "$aside")"; then
      [ -n "$old_aside" ] && mv "$old_aside" "$OLD_APPDIR"
      die "could not move the old Regatta.app aside; nothing changed"
    fi
    shown="$aside"; case "$aside" in "$HOME"/*) shown="~${aside#"$HOME"}" ;; esac
    did "the previous Regatta.app moved to $shown"
  fi
  if ! run "mkdir -p $(q "$HOME/Applications") && cp -R $(q "$bundle") $(q "$APPDIR")"; then
    if [ -n "$aside" ]; then
      mv "$APPDIR" "$aside.failed" 2>/dev/null; mv "$aside" "$APPDIR"
    else
      rm -rf "$APPDIR"
    fi
    [ -n "$old_aside" ] && mv "$old_aside" "$OLD_APPDIR"
    if [ -n "$aside" ] || [ -n "$old_aside" ]; then
      die "copying the bundle to $APPDIR failed; the previous app is back in place"
    fi
    die "copying the bundle to $APPDIR failed; the partial copy is removed"
  fi
  did "installed $APPDIR"
  # Clean up the staging folder so LaunchServices/Spotlight don't keep
  # registering dozens of stale Regatta.app bundles in target/release/.
  [ "$DRY" != 1 ] && [ -n "$stage" ] && rm -rf -- "$stage"
  if [ "$DRY" != 1 ] && [ -d "$keep" ]; then
    local old
    # Names carry a timestamp after .replaced., so sorting on it is oldest
    # first, under either name (seamux.app before the rename, Regatta.app
    # after). Good copies and failed ones (left by a copy that did not
    # finish) are pruned apart, so a failed copy never pushes out a good one:
    # the newest 3 good, 1 failed.
    by_stamp() { awk '{s=$0; sub(/.*\.replaced\./, "", s); print s "\t" $0}' | sort | cut -f2-; }
    { ls -1d "$keep"/seamux.app.replaced.* "$keep"/Regatta.app.replaced.* 2>/dev/null | grep -v '\.failed$' | by_stamp \
        | awk '{a[NR]=$0} END {for (i = 1; i <= NR - 3; i++) print a[i]}'
      ls -1d "$keep"/seamux.app.replaced.*.failed "$keep"/Regatta.app.replaced.*.failed 2>/dev/null | by_stamp \
        | awk '{a[NR]=$0} END {for (i = 1; i <= NR - 1; i++) print a[i]}'
    } | while IFS= read -r old; do rm -rf -- "$old"; done
  fi
  # The CLI the hook shims call, linked into ~/.local/bin. A file that is
  # not a link at that name is someone else's, and is left alone.
  local target="$APPDIR/Contents/Resources/bin/seamux"
  if [ -e "$LOCALBIN/seamux" ] && [ ! -L "$LOCALBIN/seamux" ]; then
    warn "$LOCALBIN/seamux exists and is not a link; left it (move it aside, then re-run)"
  else
    run "mkdir -p $(q "$LOCALBIN") && ln -sfn $(q "$target") $(q "$LOCALBIN/seamux")"
    did "linked $LOCALBIN/seamux -> $target"
  fi
  case ":$PATH:" in *":$LOCALBIN:"*) ;; *) warn "$LOCALBIN is not on PATH; add it so hooks and shells find seamux" ;; esac
  restart_app
  head_ "next"
  say "open $(q "$APPDIR")    # then Option-Space shows the overlay"
  [ -n "$FROM" ] && say "./install.sh --app             # from the checkout you keep: back to it"
  say "./install.sh --check         # the app, its version and the link"
  printf '\n'
}

[ -n "$FROM" ] && [ "$APP" != 1 ] && die "--from goes with --app: the plugins run from the folder install.sh is in (docs/SYNCING.md)"
[ "$INSPECTOR" = 1 ] && [ "$APP" != 1 ] && die "--inspector goes with --app: it turns on the app's Web Inspector"
if [ "$APP" = 1 ]; then
  printf '\n\033[1mregatta app install\033[0m  %s\n' "$([ "$DRY" = 1 ] && echo '(dry run: nothing changes)')"
  install_app
  exit 0
fi

# Never from a git worktree. The marketplace add below points every plugin at
# this folder, so a worktree removed later leaves them all broken. --github
# reads the published repo and --uninstall points nothing here, so both may run
# from anywhere. --dry-run and --check refuse the same way, so a preview says so.
abs_git_dir() { (cd "$HERE" && cd "$(git rev-parse "$1" 2>/dev/null)" 2>/dev/null && pwd -P); }
IS_WORKTREE=0
if command -v git >/dev/null; then
  GD="$(abs_git_dir --git-dir)" GCD="$(abs_git_dir --git-common-dir)"
  if [ -n "$GD" ] && [ -n "$GCD" ] && [ "$GD" != "$GCD" ]; then
    IS_WORKTREE=1
    if [ "$GITHUB" = 0 ] && [ "$UNINSTALL" = 0 ]; then
      MAIN_CHECKOUT="$(git -C "$HERE" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')"
      printf '\n\033[1mseamux install\033[0m\n'
      die "$HERE is a git worktree: the plugins would run from it and break when it is removed. Install from the main checkout instead: ${MAIN_CHECKOUT:-the checkout you keep}/install.sh  (./install.sh --app --from $HERE still tries an app build from here)"
    fi
  fi
fi

# ---------------------------------------------------------------- preflight
printf '\n\033[1mseamux install\033[0m  %s\n' "$([ "$DRY" = 1 ] && echo '(dry run: nothing changes)')"
HAS_CLAUDE=0; command -v claude >/dev/null 2>&1 && HAS_CLAUDE=1
HAS_AGY=0; command -v agy >/dev/null 2>&1 && HAS_AGY=1
DO_CLAUDE=0; [ "$USE_CLAUDE" != 0 ] && [ "$HAS_CLAUDE" = 1 ] && DO_CLAUDE=1
DO_AGY=0; [ "$USE_AGY" != 0 ] && [ "$HAS_AGY" = 1 ] && DO_AGY=1
if [ "$DO_CLAUDE" = 0 ] && [ "$DO_AGY" = 0 ]; then
  die "neither claude nor agy is installed (install Claude Code or Antigravity CLI, or drop --no-claude / --no-agy)"
fi
command -v python3 >/dev/null || die "python3 is required (crew, the option bridge, this script's checks)"
NODE="$(find_node)"
[ -n "$NODE" ] || die "node is required (deep-plan, restack, lookout, chartroom, the board renderer)"

# Manage this checkout's entry in ~/.gemini/config/skills.json without touching
# any other entries or inherits the user keeps there.
agy_skills_py() {
  local action="$1"; shift
  python3 - "$action" "$AGY_SKILLS_JSON" "$HERE" "$LOCALBIN" "$ALL_SKILLS" "$@" <<'PY'
import json, os, sys, tempfile

action, cfg_path, here, localbin, all_skills_s = sys.argv[1:6]
extra = sys.argv[6:]
here = os.path.realpath(here)
known_tuple = tuple(all_skills_s.split())
known = set(known_tuple)

def is_seamux_entry(entry):
    if not isinstance(entry, dict):
        return False
    p = entry.get("path")
    if not isinstance(p, str) or not p:
        return False
    expanded = os.path.realpath(os.path.expanduser(p))
    if expanded == here:
        return True
    mp = os.path.join(expanded, ".claude-plugin", "marketplace.json")
    try:
        if json.load(open(mp, encoding="utf-8")).get("name") == "seamux":
            return True
    except (OSError, ValueError):
        pass
    inc = entry.get("include_only")
    if isinstance(inc, list) and inc and set(inc).issubset(known) and os.path.basename(expanded.rstrip("/")) == "seamux":
        return True
    return False

def write_atomic(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    real_path = os.path.realpath(path) if os.path.exists(path) else path
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(real_path), prefix=".skills.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
        os.replace(tmp, real_path)
    except BaseException:
        os.unlink(tmp)
        raise

if action == "install":
    data = {}
    if os.path.exists(cfg_path):
        try:
            loaded = json.load(open(cfg_path, encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
        except ValueError as e:
            print(f"  fail {cfg_path} is not valid JSON ({e})", file=sys.stderr)
            sys.exit(1)
    entries = [e for e in (data.get("entries") or []) if not is_seamux_entry(e)]
    entries.append({"path": here, "include_only": extra})
    data["entries"] = entries
    write_atomic(cfg_path, data)
elif action == "uninstall":
    try:
        data = json.load(open(cfg_path, encoding="utf-8"))
    except (OSError, ValueError):
        sys.exit(0)
    if not isinstance(data, dict):
        sys.exit(0)
    before = data.get("entries") or []
    after = [e for e in before if not is_seamux_entry(e)]
    if len(after) == len(before):
        sys.exit(0)
    data["entries"] = after
    real_path = os.path.realpath(cfg_path)
    if not after and list(data.keys()) == ["entries"]:
        if os.path.islink(cfg_path):
            write_atomic(cfg_path, data)
            print("updated")
        else:
            os.unlink(cfg_path)
            print("removed")
        sys.exit(0)
    write_atomic(cfg_path, data)
    print("updated")
elif action == "check":
    if not os.path.exists(cfg_path):
        print(f"  \033[31mfail\033[0m {cfg_path} not found — run ./install.sh")
        sys.exit(1)
    try:
        data = json.load(open(cfg_path, encoding="utf-8"))
    except (OSError, ValueError) as e:
        print(f"  \033[31mfail\033[0m {cfg_path} is not valid JSON ({e})")
        sys.exit(1)
    entry = None
    for e in (data.get("entries") or []):
        if is_seamux_entry(e):
            entry = (os.path.realpath(os.path.expanduser(e["path"])), e)
            break
    if not entry:
        print(f"  \033[31mfail\033[0m no seamux entry in {cfg_path} — run ./install.sh")
        sys.exit(1)
    root, e = entry
    note = "" if root == here else f"  (not this checkout: {here})"
    print(f"  \033[32mok\033[0m   {cfg_path} -> {root}{note}")
    inc = e.get("include_only")
    listed = inc if isinstance(inc, list) else [s for s in known_tuple if os.path.isfile(os.path.join(root, s, "SKILL.md"))]
    bad = 0
    for s in known_tuple:
        if s not in listed:
            print(f"  \033[2m·    {s}: not registered\033[0m")
            continue
        skill_md = os.path.join(root, s, "SKILL.md")
        if os.path.isfile(skill_md):
            print(f"  \033[32mok\033[0m   {s} ({skill_md})")
        else:
            print(f"  \033[31mfail\033[0m {s}: missing {skill_md}")
            bad += 1
    for cli in ("deep-plan", "restack", "lookout", "chartroom"):
        if cli in listed:
            shim = os.path.join(localbin, cli)
            if os.access(shim, os.X_OK):
                print(f"  \033[32mok\033[0m   shim {shim}")
            else:
                print(f"  \033[33mwarn\033[0m shim {shim} missing (run ./install.sh or {cli} setup)")
                bad += 1
    sys.exit(1 if bad else 0)
PY
}

agy_skills_install() {
  local skills="$1"
  if [ "$DRY" = 1 ]; then
    say "would register in ${AGY_SKILLS_JSON/#$HOME/~} -> $HERE ($skills)"
    return 0
  fi
  agy_skills_py install $skills
}

agy_skills_uninstall() {
  [ -f "$AGY_SKILLS_JSON" ] || return 0
  if [ "$DRY" = 1 ]; then
    say "would remove the seamux entry from ${AGY_SKILLS_JSON/#$HOME/~}"
    return 0
  fi
  agy_skills_py uninstall
}

agy_skills_check() {
  agy_skills_py check
}

# crew runs as seamux since the cutover, its hooks included, and they are silent
# no-ops without it. So a crew install with no seamux yet builds the app first
# (the CLI ships inside it), before anything below resolves a plugin root
# through it. An existing seamux is left as it is: ./install.sh --app rebuilds.
# Without the toolchain to build it, crew is skipped with a reason and the other
# plugins still install.
if [ "$DO_CLAUDE" = 1 ] && [ "$CREW" = 1 ] && [ "$CHECK" = 0 ] && [ "$UNINSTALL" = 0 ] && [ ! -x "$LOCALBIN/seamux" ]; then
  if command -v cargo >/dev/null && command -v npm >/dev/null && xcode-select -p >/dev/null 2>&1; then
    say "crew needs seamux, and $LOCALBIN/seamux is not there: building the app first"
    install_app
  else
    warn "crew needs seamux, which needs cargo, npm and the Xcode command line tools to build — skipping crew; install them, then ./install.sh --app and ./install.sh"
    CREW=0
    PLUGINS=" $PLUGINS "; PLUGINS="${PLUGINS// crew / }"; PLUGINS="${PLUGINS// bosun / }"; PLUGINS="${PLUGINS# }"; PLUGINS="${PLUGINS% }"
  fi
fi

# ---------------------------------------------------------------- check
if [ "$CHECK" = 1 ]; then
  rc=0
  if [ "$DO_CLAUDE" = 1 ]; then
    head_ "marketplace"
    python3 - "$HERE" "$GITHUB_REPO" <<'PY' || rc=1
import json, subprocess, sys
here, repo = sys.argv[1:3]
try:
    ms = json.loads(subprocess.run(["claude", "plugin", "marketplace", "list", "--json"],
                                   capture_output=True, text=True).stdout or "[]")
except ValueError:
    ms = []
m = next((x for x in ms if x.get("name") == "seamux"), None)
if not m:
    print("  \033[31mfail\033[0m seamux marketplace not added — run ./install.sh"); sys.exit(1)
where = m.get("path") or m.get("repo") or m.get("url") or str(m.get("source"))
note = "" if m.get("source") != "directory" or where == here else f"  (not this checkout: {here})"
print(f"  \033[32mok\033[0m   seamux -> {where}{note}")
PY
    head_ "plugins"
    python3 - "$HERE" <<'PY' || rc=1
import json, subprocess, sys
here = sys.argv[1]
try:
    ps = json.loads(subprocess.run(["claude", "plugin", "list", "--json"],
                                   capture_output=True, text=True).stdout or "[]")
except ValueError:
    ps = []
bad = 0
def found(name):
    return next((x for x in ps if x.get("id", "").split("@")[0] == name and x.get("id", "").endswith("@seamux")), None)
for name in ("deep-plan", "restack", "bash-guard", "lookout", "humanize", "chartroom", "spyglass", "crew", "bosun", "seamux-mods"):
    p = found(name)
    if not p and name == "bosun" and found("crew"):
        # crew runs the Bosun, which needs this plugin's skill to run its reports.
        print(f"  \033[33mwarn\033[0m bosun: not installed, so the Bosun runs without its skill (./install.sh adds it; --no-bosun leaves it out)")
        bad += 1; continue
    if not p:
        print(f"  \033[2m·    {name}: not installed\033[0m"); continue
    state = "enabled" if p.get("enabled") else "DISABLED"
    where = p.get("readFromFolder") or p.get("installPath") or "?"
    print(f"  \033[32mok\033[0m   {name} {p.get('version')} {state}, runs from {where}")
    bad += not p.get("enabled")
sys.exit(1 if bad else 0)
PY
  fi
  if [ "$DO_AGY" = 1 ]; then
    head_ "agy skills"
    agy_skills_check || rc=1
  fi
  head_ "app"
  app_report || rc=1
  if [ "$DO_CLAUDE" = 1 ]; then
    head_ "left by the old installer"
    left="$(legacy_report)"
    if [ -z "$left" ]; then ok "nothing"; else printf '%s\n' "$left" | sed 's/^/  warn /'; rc=1; fi
  fi
  if [ -x "$DEST/bin/crew" ]; then
    head_ "crew tree"
    out="$("$DEST/bin/crew" drift 2>&1)"; drc=$?
    if [ "$drc" = 0 ]; then ok "$out"; else printf '%s\n' "$out" | sed 's/^/  warn /'; rc=1; fi
  fi
  printf '\n'
  exit $rc
fi

# ---------------------------------------------------------------- uninstall
# The exit door. Kept: plan state and keys (~/.claude/deep-plan, ~/.claude/plans),
# each repo's .seamux/restack.json, ~/.config/cmux/crew-local, the crew backups,
# and the old ~/.claude/hooks/cmux/guard_bash.sh if it is there.
if [ "$UNINSTALL" = 1 ]; then
  if [ "$DO_CLAUDE" = 1 ]; then
    if [ -x "$DEST/bin/crew" ]; then
      run "$(q "$DEST/bin/crew") uninstall" || warn "crew uninstall failed — continuing"
    fi
    if [ -d "$DEST" ]; then
      BAK="$HOME/.config/cmux/crew-backups/crew.uninstalled.$(date +%Y%m%d-%H%M%S)"
      run "mkdir -p $(q "$(dirname "$BAK")") && mv $(q "$DEST") $(q "$BAK")" && did "crew tree moved aside -> ${BAK/#$HOME/~}"
    fi
    for p in $ALL_PLUGINS; do
      if claude plugin list --json 2>/dev/null | grep -q "\"$p@$MARKET\""; then
        run "claude plugin uninstall '$p@$MARKET' >/dev/null" && did "uninstalled $p"
      fi
    done
    run "claude plugin marketplace remove '$MARKET' >/dev/null 2>&1" && did "removed the seamux marketplace"
  fi
  if [ "$USE_AGY" != 0 ] && { [ "$DO_AGY" = 1 ] || [ -f "$AGY_SKILLS_JSON" ]; }; then
    res="$(agy_skills_uninstall)"
    [ "$DRY" = 1 ] && [ -n "$res" ] && printf '%s\n' "$res"
    [ "$DRY" = 0 ] && [ -n "$res" ] && ok "removed seamux entry from ${AGY_SKILLS_JSON/#$HOME/~} ($res)"
  fi
  # Keep shared ~/.local/bin shims when one harness was explicitly skipped and is still present.
  KEEP_SHIMS=0
  [ "$USE_CLAUDE" = 0 ] && [ "$HAS_CLAUDE" = 1 ] && KEEP_SHIMS=1
  [ "$USE_AGY" = 0 ] && [ "$HAS_AGY" = 1 ] && KEEP_SHIMS=1
  if [ "$KEEP_SHIMS" = 0 ]; then
    for name in deep-plan restack lookout chartroom; do
      f="$LOCALBIN/$name"
      if [ -f "$f" ] && grep -q "engine.json" "$f" 2>/dev/null; then
        run "rm -f $(q "$f")" && did "removed the $name shim"
      fi
    done
  fi
  say "kept: ~/.claude/deep-plan (plan state, keys, the engine pointer), ~/.claude/plans"
  say "      (reviews included), ~/.claude/lookout (its pointer and highlight.js),"
  say "      each repo's .seamux/restack.json, ~/.config/cmux/crew-local, crew backups"
  printf '\n'
  exit 0
fi

# ---------------------------------------------------------------- platform
if [ "$DO_CLAUDE" = 1 ] && [ "$CREW" = 1 ]; then
  [ "$(uname -s)" = "Darwin" ] || { warn "not macOS — skipping crew (the regatta app is mac-only); --no-crew silences this"; CREW=0; PLUGINS="${PLUGINS/ crew/}"; PLUGINS="${PLUGINS/ bosun/}"; }
fi
if [ "$DO_CLAUDE" = 1 ] && [ "$CREW" = 1 ]; then
  # The regatta app runs every session on its own tmux.
  if [ -x "$LOCALBIN/seamux" ] && command -v tmux >/dev/null; then ok "the regatta app and tmux present"
  else warn "no regatta app with tmux — crew installs, but nothing drives it until one runs (./install.sh --app, and tmux)"; fi
  command -v gh      >/dev/null && ok "gh present (PR chips, checks)" || warn "no gh — PR and check chips stay blank"
  command -v ccusage >/dev/null && ok "ccusage present (usage windows)" || warn "no ccusage — the status line says so (npm i -g ccusage)"
fi
if [ "$DO_CLAUDE" = 1 ] && [ "$MODS" = 1 ]; then
  v="$(claude --version 2>/dev/null | sed -n 's/^\([0-9][0-9.]*\).*/\1/p')"
  python3 -c 'import sys;v=tuple(int(x) for x in sys.argv[1].split("."));sys.exit(0 if v>=(2,1,287) else 1)' "${v:-0}" 2>/dev/null \
    || warn "seamux-mods needs Claude Code 2.1.287 or later (this is ${v:-unknown}); it installs but will not load"
fi

# ---------------------------------------------------------------- plugins (Claude Code)
if [ "$DO_CLAUDE" = 1 ]; then
  head_ "plugins (Claude Code)"
  SOURCE="$HERE"
  [ "$GITHUB" = 1 ] && SOURCE="$GITHUB_REPO"
  # Adding again re-points an existing `seamux` marketplace at this source, and
  # installed plugins follow it; nothing is uninstalled.
  run "claude plugin marketplace add $(q "$SOURCE") >/dev/null" && did "marketplace seamux -> $SOURCE" \
    || die "could not add the seamux marketplace from $SOURCE — nothing else was changed"
  for p in $PLUGINS; do
    run "claude plugin install '$p@$MARKET' >/dev/null" && did "installed $p" \
      || die "could not install $p@$MARKET — stopping before the migration, so the old wiring stays"
  done

  # crew's options, from the flags (the same values /plugin configure crew@seamux sets).
  if [ "$CREW" = 1 ] && { [ -n "$WITH_JIRA" ] || [ -n "$SC_SLUG" ] || [ -n "$WITH_GHI" ] || [ -n "$WITH_BEADS" ] || [ -n "$OBS_STACK" ] || [ -n "$MAIN" ]; }; then
    VALUES="$(python3 - "$JIRA_SITE" "$WITH_GHI" "$OBS_STACK" "$MAIN" "$WITH_BEADS" "$SC_SLUG" <<'PY'
import json, sys
site, ghi, stack, main, beads, sc = sys.argv[1:7]
v = {}
if site: v["jira_site"] = site
if sc: v["shortcut_workspace"] = sc
if ghi: v["github_issues"] = "true"
if beads: v["beads"] = "true"
if stack: v["observability_stack"] = stack
if main: v["main_repo"] = main
print(json.dumps(v))
PY
)"
    [ -n "$WITH_JIRA" ] && [ -z "$JIRA_SITE" ] && warn "--with-jira needs a site now (--with-jira=yourco.atlassian.net): Jira is on when jira_site is set"
    if [ "$VALUES" != "{}" ]; then
      run "printf '%s' $(q "$VALUES") | claude plugin configure crew@$MARKET --values-stdin >/dev/null" && did "crew options: $VALUES"
    fi
  fi
fi

# ---------------------------------------------------------------- skills (agy)
if [ "$DO_AGY" = 1 ]; then
  head_ "skills (agy)"
  if [ "$IS_WORKTREE" = 1 ]; then
    warn "$HERE is a git worktree: skipping agy skills.json registration (run from the checkout you keep, or pass --no-agy)"
  else
    AGY_SKILLS=""
    for _s in $ALL_SKILLS; do
      case " $PLUGINS " in *" $_s "*) AGY_SKILLS="${AGY_SKILLS:+$AGY_SKILLS }$_s" ;; esac
    done
    if [ -n "$AGY_SKILLS" ]; then
      agy_skills_install "$AGY_SKILLS" && did "registered in ${AGY_SKILLS_JSON/#$HOME/~} -> $HERE ($AGY_SKILLS)" \
        || die "could not update $AGY_SKILLS_JSON"
    else
      warn "no skills selected for agy"
    fi
  fi
fi

# ---------------------------------------------------------------- engines
# Each engine's own setup: the ~/.local/bin shim, the engine pointer, and the
# pinned bundle it renders with — deep-plan's mermaid (copied from the old
# skills copy when it matches the pin, so this runs before the migration moves
# that copy) and lookout's highlight.js.
head_ "engines"
for pair in deep-plan:deep_plan.mjs restack:restack.mjs lookout:lookout.mjs chartroom:chartroom.mjs; do
  name="${pair%%:*}"; script="${pair#*:}"
  case " $PLUGINS " in *" $name "*) ;; *) continue ;; esac
  root=""
  [ "$DO_CLAUDE" = 1 ] && root="$(plugin_root "$name")"
  [ -n "$root" ] || [ "$IS_WORKTREE" = 1 ] || [ ! -f "$HERE/$name/$script" ] || root="$HERE/$name"
  if [ "$DRY" = 1 ]; then
    extra=""; [ "$name" = deep-plan ] && extra=", mermaid"; [ "$name" = lookout ] && extra=", highlight.js"
    say "would run: $name setup (shim, engine pointer$extra)"; continue
  fi
  if [ -z "$root" ] || [ ! -f "$root/$script" ]; then warn "$name: engine root not found — run \`$name setup\` from the checkout"; continue; fi
  out="$("$NODE" "$root/$script" setup 2>&1)"; src=$?
  printf '%s\n' "$out" | sed "s/^  /  $name /"
  [ "$src" = 0 ] || warn "$name setup reported a problem (above)"
done

# ---------------------------------------------------------------- crew
if [ "$DO_CLAUDE" = 1 ] && [ "$CREW" = 1 ] && [ "$APPLY" = 1 ]; then
  head_ "crew"
  root="$(plugin_root crew)"
  if [ "$DRY" = 1 ]; then
    crew_bin="$HERE/crew/bin/crew"; [ -n "$root" ] && crew_bin="$root/bin/crew"
    # Same override as the real apply, so "would bake" names the --main-repo path.
    if [ -n "$MAIN" ]; then CREW_MONOLITH="$MAIN" "$crew_bin" apply --dry-run
    else "$crew_bin" apply --dry-run; fi | sed 's/^/  /'
  elif [ -z "$root" ] || [ ! -x "$root/bin/crew" ]; then
    warn "crew: plugin root not found — run \`crew apply\` inside Claude"
  else
    # Only --main-repo overrides: an empty CREW_MONOLITH would hide an exported one.
    if [ -n "$MAIN" ]; then CREW_MONOLITH="$MAIN" "$root/bin/crew" apply; else "$root/bin/crew" apply; fi \
      || warn "crew apply reported a problem (above)"
  fi
elif [ "$DO_CLAUDE" = 1 ] && [ "$CREW" = 1 ]; then
  say "skipped crew apply (--no-apply) — run it yourself: crew apply"
fi

# ---------------------------------------------------------------- migration
if [ "$DO_CLAUDE" = 1 ]; then
head_ "migration from the old installer"
left="$(legacy_report)"
if [ -z "$left" ]; then
  ok "nothing to migrate"
elif [ "$MIGRATE" = 0 ]; then
  printf '%s\n' "$left" | sed 's/^/  left  /'
  warn "--no-migrate: the above stays; hooks may fire twice until it is removed"
else
  MIG="$CLAUDE_DIR/seamux-migrated/$(date +%Y%m%d-%H%M%S)"
  printf '%s\n' "$left" | sed 's/^/  /'
  # Each old piece goes only once the plugin that replaces it is installed and
  # enabled: a machine must never be left with no gate or no guard.
  if [ "$DRY" = 1 ]; then ON="$PLUGINS"; else ON=" $(enabled_plugins) "; fi
  replaced() { case " $ON " in *" $1 "*) return 0 ;; esac; return 1; }
  KEEP=""
  replaced deep-plan  || KEEP="$KEEP deep-plan"
  replaced restack    || KEEP="$KEEP restack"
  replaced bash-guard || KEEP="$KEEP bash-guard"
  replaced crew       || KEEP="$KEEP crew"
  [ -n "$KEEP" ] && warn "not installed or not enabled:$KEEP — their old pieces stay"
  if [ "$DRY" = 1 ]; then
    say "would move the dirs and shims above into ${MIG/#$HOME/~}/ and remove the hook"
    say "entries from settings.json after backing it up there"
  else
    mkdir -p "$MIG"
    printf '%s\n' "$left" | while read -r kind what; do
      case "$kind" in
        dir|shim)
          case "$what" in *deep-plan*) replaced deep-plan || continue ;; *restack*) replaced restack || continue ;; esac
          dst="$MIG/$(printf '%s' "$what" | sed "s|^$HOME/||; s|/|__|g")"
          mv "$what" "$dst" && ok "moved $what -> ${dst/#$HOME/~}" ;;
      esac
    done
    MARKS=""
    replaced deep-plan  && MARKS="$MARKS /.claude/skills/deep-plan/hooks/gate.sh"
    replaced bash-guard && MARKS="$MARKS /.claude/hooks/cmux/guard_bash.sh"
    replaced crew       && MARKS="$MARKS crew-hook.sh"
    if printf '%s\n' "$left" | grep -q '^hook' && [ -n "$MARKS" ]; then
      cp "$SETTINGS" "$MIG/settings.json" && ok "backed up settings.json -> ${MIG/#$HOME/~}/settings.json"
      python3 - "$SETTINGS" $MARKS <<'PY' && ok "removed the old hook entries the installed plugins replace:$MARKS"
import json, os, sys, tempfile
p = os.path.realpath(sys.argv[1])
s = json.load(open(p, encoding="utf-8"))
marks = tuple(sys.argv[2:])
hooks = s.get("hooks") or {}
for event, ms in list(hooks.items()):
    for m in ms:
        m["hooks"] = [h for h in m.get("hooks", []) if not any(k in (h.get("command") or "") for k in marks)]
    hooks[event] = [m for m in ms if m.get("hooks")]
    if not hooks[event]:
        del hooks[event]
# Atomically: a temp file beside it, then a rename, so an interrupted write
# never leaves settings.json truncated. realpath above keeps a symlink a symlink.
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p), prefix=".settings.", suffix=".tmp")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(s, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    os.chmod(tmp, os.stat(p).st_mode & 0o7777)
    os.replace(tmp, p)
except BaseException:
    os.unlink(tmp)
    raise
PY
    fi
    # The engines' shims, if a migrated old one left the name free.
    for pair in deep-plan:deep_plan.mjs restack:restack.mjs; do
      name="${pair%%:*}"; script="${pair#*:}"
      root="$(plugin_root "$name")"
      [ -f "$LOCALBIN/$name" ] || { [ -n "$root" ] && "$NODE" "$root/$script" setup >/dev/null 2>&1 && ok "reinstalled the $name shim"; }
    done
  fi
fi
fi

# ---------------------------------------------------------------- next
head_ "next"
if [ "$DO_CLAUDE" = 1 ]; then
  say "Start new Claude sessions: hooks bind at session start, so a running one keeps"
  say "whatever it started with."
  [ "$CREW" = 1 ] && say "crew doctor                  # must be green"
  say "claude plugin list           # each seamux plugin, read from $([ "$GITHUB" = 1 ] && echo 'its cached copy' || echo 'this checkout')"
  [ "$GITHUB" = 0 ] && say "edit a plugin here, then /reload-plugins in a session: no version bump needed"
fi
if [ "$DO_AGY" = 1 ] && [ "$IS_WORKTREE" = 0 ]; then
  say "Start a new agy session: skills load from ${AGY_SKILLS_JSON/#$HOME/~} -> $HERE"
  case ":$PATH:" in *":$LOCALBIN:"*) ;; *) warn "$LOCALBIN is not on PATH; add it so agy finds deep-plan, restack, lookout and chartroom" ;; esac
fi
say "./install.sh --check         # plugins, agy skills, leftovers, drift in the crew tree"
printf '\n'
