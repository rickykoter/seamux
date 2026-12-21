#!/usr/bin/env bash
# Claude Code PreToolUse(Bash) guard for destructive shell commands.
# Exit 2 + stderr blocks the call and feeds the message back to Claude.
# Patterns are intentionally conservative: things that destroy work or
# rewrite shared history. guard_bash_probe.sh holds the commands
# each check must block and must allow; run it after any change here.
#
# Runs under macOS's /bin/bash 3.2, so no ${var,,}, no associative arrays.

set -u
# Byte-wise matching: the same on every locale, and fast on long heredocs.
export LC_ALL=C

payload="$(cat 2>/dev/null || true)"

# The "command" string read straight out of the JSON with builtins, JSON's
# escapes undone; used only when python3 cannot read the payload. It splits
# the value at each backslash, so the cost stays linear: ${s//a/b} and one
# regex matching every escape both took minutes on a 3000-line heredoc.
# \uXXXX above ASCII stays as written; no check looks for those characters.
shell_command() {
  local parts t c hex n k=1
  [[ "$payload" =~ \"command\"[[:space:]]*:[[:space:]]*\"(.*)$ ]] || return 1
  IFS='\' read -r -d '' -a parts <<<"${BASH_REMATCH[1]}"
  n=${#parts[@]}
  # plain TEXT: print it up to the closing quote; fail once the string ends.
  plain() {
    if [[ "$1" =~ ^([^\"]*)\" ]]; then
      printf '%s' "${BASH_REMATCH[1]}"
      return 1
    fi
    printf '%s' "$1"
  }
  plain "${parts[0]-}" || return 0
  # Each later part followed a backslash: its first character is the escape,
  # or, when it is empty, the next backslash is (\\) and the part after that
  # is plain text.
  while [ "$k" -lt "$n" ]; do
    t="${parts[$k]}"
    k=$((k + 1))
    if [ -z "$t" ]; then
      printf '\\'
      plain "${parts[$k]-}" || return 0
      k=$((k + 1))
      continue
    fi
    c="${t:0:1}"
    t="${t:1}"
    case "$c" in
      n) printf '\n' ;;
      t) printf '\t' ;;
      r) printf '\r' ;;
      b) printf '\b' ;;
      f) printf '\f' ;;
      u)
        hex="${t:0:4}"
        t="${t:4}"
        case "$hex" in
          00[0-7][0-9a-fA-F]) printf "\\x${hex:2}" ;;
          *) printf '\\u%s' "$hex" ;;
        esac
        ;;
      *) printf '%s' "$c" ;;
    esac
    plain "$t" || return 0
  done
  return 1
}

# python3 parses the payload exactly. Without it the guard does not wave every
# command through: it falls back to shell_command and says so on stderr (shown
# in the transcript), and only an unreadable payload goes unchecked, loudly.
# Failing closed instead would refuse every Bash call on a machine without
# python3, which would make the session unusable rather than safer.
#
# Besides the command, the payload's session_id and cwd are read: a held
# record names them, and a session's force-push allow is keyed by the session.
# python3 prints them on the first two lines, then the command; a cwd with a
# newline in it is dropped rather than misread.
#
# Every python3 here drops sys.path[0] before it imports anything: with -c that
# is the session's cwd, and a json.py in the repo Claude works in once read
# the payload as an empty command and waved everything through. -s -S skip
# the user site and site's .pth files, part of every start on a Homebrew
# python3. Not -I: its -E drops Apple's bytecode-cache prefix, and
# /usr/bin/python3 then recompiles json on every call, twice as slow. The
# guard runs before every Bash call.
NL0=$'\n'
cmd=""
read_by=""
sid=""
pcwd=""
if command -v python3 >/dev/null 2>&1; then
  if got="$(printf '%s' "$payload" | python3 -s -S -c 'import sys; del sys.path[0]; import json,sys
d=json.load(sys.stdin)
c=(d.get("tool_input") or {}).get("command","")
s=d.get("session_id") or ""
w=d.get("cwd") or ""
s=s if isinstance(s,str) and "\n" not in s else ""
w=w if isinstance(w,str) and "\n" not in w else ""
sys.stdout.write(s+"\n"+w+"\n"+(c if isinstance(c,str) else str(c))+".")' 2>/dev/null)"; then
    read_by=python3
    # read, not ${got%%"$NL0"*}: bash 3.2 makes those quadratic on a long
    # command. The trailing dot keeps an empty command from reading as the
    # cwd; the command's own trailing newlines go, as $( ) took them before.
    { IFS= read -r sid; IFS= read -r pcwd; IFS= read -r -d '' cmd; } <<<"$got"
    # <<< added a newline after the dot.
    cmd="${cmd%"$NL0"}"
    cmd="${cmd%.}"
    while [ "${cmd%"$NL0"}" != "$cmd" ]; do cmd="${cmd%"$NL0"}"; done
  else
    why="python3 could not parse the hook payload"
  fi
else
  why="python3 is not on PATH"
fi
if [ -z "$read_by" ]; then
  if cmd="$(shell_command)"; then
    printf 'bash-guard: %s; read the command with the plain-shell fallback\n' "$why" >&2
  else
    printf 'bash-guard: %s, and the plain-shell fallback found no command: NOT checked\n' "$why" >&2
    exit 0
  fi
  # The fallback reads the two plain fields only when they hold no escapes.
  # Inside the command's JSON string every quote is escaped, so `"cwd"` there
  # never reads as the key.
  [[ "$payload" =~ \"session_id\"[[:space:]]*:[[:space:]]*\"([A-Za-z0-9_-]+)\" ]] && sid="${BASH_REMATCH[1]}"
  [[ "$payload" =~ \"cwd\"[[:space:]]*:[[:space:]]*\"([^\"\\]*)\" ]] && pcwd="${BASH_REMATCH[1]}"
fi
[[ "$sid" =~ ^[A-Za-z0-9_-]{1,128}$ ]] || sid=""
[ -n "$cmd" ] || exit 0

# A JSON string of $1: backslash, quote and control characters escaped, so
# the file below needs no python.
json_str() {
  local s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      '\') out+='\\' ;;
      '"') out+='\"' ;;
      $'\n') out+='\n' ;;
      $'\t') out+='\t' ;;
      $'\r') out+='\r' ;;
      *) if [[ "$c" < ' ' ]]; then out+="$(printf '\\u%04x' "'$c")"; else out+="$c"; fi ;;
    esac
  done
  printf '"%s"' "$out"
}

# crew's state folder, where the app reads what bash-guard writes: the same
# place crew-core's xdg_cache() names.
# With no HOME there is no folder, and nothing is told: the guard still checks
# the command (set -u would end it, and its hook fails closed).
state_dir="${XDG_CACHE_HOME:-${HOME:-/nonexistent}/.cache}/cmux-crew"

# What a held record lets the person do with a blocked command (ADR 0095):
# run it (the git blocks), only copy it (the rest), or nothing (a hook or
# signing bypass, or a touch of the allow folder): no held record then.
held_kind() {
  case "$1" in
    "git push --force" | "git reset --hard" | "git checkout/restore -- "* | \
      "git switch --discard-changes"* | "git clean -f" | "git branch -D"* | \
      "gh pr merge" | "gh api merge") printf run ;;
    "--no-verify"* | "the session allow"*) printf none ;;
    *) printf copy ;;
  esac
}

# The command as a JSON string, at most held_max bytes of it. python3
# escapes it in one pass; the plain-shell json_str walks it a character at a
# time, so without python3 the record keeps less.
held_max=16384
command -v python3 >/dev/null 2>&1 || held_max=2000
held_cmd_json() {
  if [ "$held_max" -gt 2000 ]; then
    printf '%s' "$cmd" | python3 -s -S -c 'import sys; del sys.path[0]; import json,sys
b=sys.stdin.buffer.read()[:int(sys.argv[1])]
sys.stdout.write(json.dumps(b.decode("utf-8","ignore")))' "$held_max" 2>/dev/null && return 0
  fi
  json_str "${cmd:0:2000}"
}

# A held record's time, in milliseconds: the Dock answers a record by its
# time, and two blocks in one second must not share one. Without python3,
# whole seconds (date has no finer clock on macOS).
held_at() {
  python3 -s -S -c 'import sys; del sys.path[0]; import time; print(time.time_ns() // 1000000)' 2>/dev/null || printf '%s000' "$(date +%s)"
}

# write_state NAME TEXT: TEXT into the state folder as NAME, whole or not at
# all (a temp file moved into place).
write_state() {
  local tmp="$state_dir/.$1.$$"
  mkdir -p "$state_dir" 2>/dev/null || return 0
  if printf '%s\n' "$2" >"$tmp" 2>/dev/null; then
    mv -f "$tmp" "$state_dir/$1" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  else
    rm -f "$tmp" 2>/dev/null
  fi
}

# clip TEXT N: sets clipped to TEXT's first N bytes, less a character cut in
# two at their end (matching is byte-wise here, and a reader of UTF-8 may
# refuse a file that holds half of one).
clipped=""
clip() {
  local c k=0 need=0
  clipped="${1:0:$2}"
  [ "${#1}" -gt "$2" ] || return 0
  while [ "$k" -lt 4 ] && [ "$k" -lt "${#clipped}" ]; do
    k=$((k + 1))
    c="${clipped:${#clipped}-k:1}"
    case "$c" in
      [$'\x80'-$'\xbf']) ;;
      [$'\xc0'-$'\xdf']) need=2; break ;;
      [$'\xe0'-$'\xef']) need=3; break ;;
      [$'\xf0'-$'\xf7']) need=4; break ;;
      *) break ;;
    esac
  done
  [ "$need" -le "$k" ] || clipped="${clipped:0:${#clipped}-k}"
}

# What bash-guard refused a watch (ADR: the record of a watch's refusals): one
# JSON line per refusal in watch-held-<slug>.jsonl in crew's state folder, its
# last 50 kept. deep-plan's watchView reads the lines since the watch began,
# and the Merge stage lists them; the file outlives the watch. It is written
# whatever terminal the watch runs in. watch_slug is the plan's slug, read
# from SEAMUX_WATCH (<slug>:<branch>); one that is not a plain name is not
# written, since it becomes a file's name. Two refusals in the same instant
# may lose a line: the record is for showing, and bash 3.2 has no lock. The
# file is the person's alone to read, and a GitHub token or the word after
# Bearer, token or Basic is masked in it, since the Merge stage draws it.
watch_slug=""
if [ -n "${SEAMUX_WATCH-}" ]; then
  watch_slug="${SEAMUX_WATCH%%:*}"
  [[ "$watch_slug" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,120}$ ]] || watch_slug=""
fi
mask_re='^(.*)((gh[pousr]_|github_pat_)[A-Za-z0-9_]+|(bearer|token|basic)[[:space:]]+[A-Za-z0-9_./+=-]{12,})(.*)$'
masked=""
mask() {
  local n=0 t="$1"
  while [ "$n" -lt 20 ] && [[ "$t" =~ $mask_re ]]; do
    t="${BASH_REMATCH[1]}${BASH_REMATCH[3]:-${BASH_REMATCH[4]} }***${BASH_REMATCH[5]}"
    n=$((n + 1))
  done
  masked="$t"
}
record_watch() {
  local f tmp line lines=()
  [ -n "$watch_slug" ] || return 0
  f="$state_dir/watch-held-$watch_slug.jsonl"
  mask "${cmd:0:1000}"
  clip "$masked" 200
  mkdir -p "$state_dir" 2>/dev/null || return 0
  umask 077
  { printf '{"at": %s, "reason": %s, "command": %s, "pane": %s}\n' "$(held_at)" "$(json_str "$1")" \
    "$(json_str "$clipped")" "$(json_str "${SEAMUX_PANE_ID:-}")" >>"$f"; } 2>/dev/null || return 0
  { while IFS= read -r line; do lines+=("$line"); done <"$f"; } 2>/dev/null
  [ "${#lines[@]}" -gt 50 ] || return 0
  tmp="$f.$$"
  if { printf '%s\n' "${lines[@]:${#lines[@]}-50}" >"$tmp"; } 2>/dev/null; then
    mv -f "$tmp" "$f" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  else
    rm -f "$tmp" 2>/dev/null
  fi
}

# How a block reaches the person. In a pane of the seamux app's own tmux
# (SEAMUX_BACKEND=tmux), files in crew's state folder:
# blocked-<pane>.json, which the app posts as a banner and deletes (ADR 0053),
# and held-<pane>.json, the whole command with the session and the folder,
# which the pane's banner and the Dock card offer to run, copy or dismiss
# until the person acts (ADR 0097). bash-guard never calls the app (ADR 0004).
# held_branch is a force push's destination, when check_segment found one;
# held_pr is a held merge's PR, as the command named it.
held_branch=""
held_pr=""
tell_block() {
  local reason="$1" kind="$2" body key cut=false branch=null pr=null watch=""
  clip "$cmd" 200
  body="$clipped"
  # The banner names the watch whose command this was.
  [ -z "$watch_slug" ] || watch=", \"watch\": $(json_str "$watch_slug")"
  if [ "${SEAMUX_BACKEND:-}" = tmux ]; then
    key="${SEAMUX_PANE_ID:-${SEAMUX_WORKSPACE_ID:-}}"
    [[ "$key" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || return 0
    write_state "blocked-$key.json" "$(printf '{"pane": %s, "workspace": %s, "reason": %s, "command": %s, "at": %s%s}' \
      "$(json_str "${SEAMUX_PANE_ID:-}")" "$(json_str "${SEAMUX_WORKSPACE_ID:-}")" \
      "$(json_str "$reason")" "$(json_str "$body")" "$(date +%s)" "$watch")"
    # Nothing to offer: an earlier block's record must not stay on offer
    # either, since it is no longer what this pane was last refused.
    if [ "$kind" = none ]; then
      rm -f "$state_dir/held-$key.json" 2>/dev/null
      return 0
    fi
    # A cut command is not the one Claude ran: it can only be copied.
    if [ "${#cmd}" -gt "$held_max" ]; then
      cut=true
      kind=copy
    fi
    [ -z "$held_branch" ] || branch="$(json_str "$held_branch")"
    [ -z "$held_pr" ] || pr="$(json_str "$held_pr")"
    # effect: what the command would have done (guard_measure.sh), or null.
    write_state "held-$key.json" "$(printf '{"pane": %s, "workspace": %s, "session": %s, "cwd": %s, "reason": %s, "kind": "%s", "command": %s, "truncated": %s, "branch": %s, "pr": %s, "effect": %s, "at": %s}' \
      "$(json_str "${SEAMUX_PANE_ID:-}")" "$(json_str "${SEAMUX_WORKSPACE_ID:-}")" "$(json_str "$sid")" \
      "$(json_str "$pcwd")" "$(json_str "$reason")" "$kind" "$(held_cmd_json)" "$cut" "$branch" "$pr" "$effect_json" "$(held_at)")"
    return 0
  fi
}

# block REASON records a reason and the checks go on; finish_block, once they
# are all done, refuses the command. Every reason is known by then, so the
# held record's kind is the strictest of them: `git push --force && git commit
# --no-verify` must not be offered to run because its first check is a push.
reasons=()
pushes_held=0
merges_held=0
block() {
  local r
  for r in "${reasons[@]-}"; do [ "$r" != "$1" ] || return 0; done
  reasons+=("$1")
}

finish_block() {
  local r k kind=run reason=""
  for r in "${reasons[@]}"; do
    reason="${reason:+$reason; }$r"
    k="$(held_kind "$r")"
    case "$kind:$k" in
      *:none) kind=none ;;
      run:copy) kind=copy ;;
    esac
  done
  # A force push's branch is offered for an allow only when the push is all
  # that was blocked.
  [ "$reason" = "git push --force" ] || held_branch=""
  # A merge's PR likewise, when the merge is all that was blocked.
  [ "$reason" = "gh pr merge" ] || held_pr=""
  # What it would have done, for Claude and for the held record.
  measure_effect
  tell_block "$reason" "$kind"
  record_watch "$reason"
  printf 'Blocked by bash-guard: %s\nCommand: %s\n%s%sIf this is intentional, ask the user to run it manually.\n' \
    "$reason" "$cmd" "$effect_text" "${effect_text:+$NL}" >&2
  exit 2
}

# The measuring half (guard_measure.sh). Without it the guard still refuses
# as before and only says less.
effect_text=""
effect_json=null
guard_dir="${BASH_SOURCE[0]%/*}"
[ "$guard_dir" != "${BASH_SOURCE[0]}" ] || guard_dir=.
if [ -r "$guard_dir/guard_measure.sh" ]; then
  . "$guard_dir/guard_measure.sh"
else
  want_measure() { :; }
  measure_effect() { :; }
fi

# The ask outcome: the person approves or declines the command in Claude
# Code's own permission prompt, even in auto mode. ask records the reason and
# the checks go on, so a block later in the same command still wins; the
# answer is printed once every check has passed (end of file), as PreToolUse
# JSON on stdout with exit 0.
#
# ask LABEL WHY: LABEL names what was asked about, WHY says what to weigh
# before approving; each WHY is said once, after the labels that share it.
ask_reason=""
ask_why=""
remote_branch_why="renames or deletes a branch on the remote, which closes any open PR on it. Approve only if no PR is open on that branch."
force_push_why="rewrites remote branch history. Approve only if this branch is yours to force-push."
ask() {
  case ", $ask_reason, " in *", $1, "*) return 0 ;; esac
  ask_reason="${ask_reason:+$ask_reason, }$1"
  case "$ask_why" in *"$2"*) ;; *) ask_why="${ask_why:+$ask_why }$2" ;; esac
}

# ---------------------------------------------------------------- simple commands
#
# The checks on one command's flags (rm, git push/reset/checkout/restore/
# switch/clean/branch) look only inside one simple command, so `git push x &&
# rm -f y` is two commands and the -f is rm's. A command ends at an unquoted
# ; & | or newline; quoted strings (across lines too) and backslash escapes
# keep theirs, and a backslash-newline joins two lines into one command. An
# unclosed quote keeps the rest as one command, which can only match more.
#
# The split goes line by line: matching a regex against the whole remainder
# at every separator made a 3000-line heredoc take 20s, past the hook's
# 15 s timeout, which refuses the command. guard_bash_probe.sh times long
# commands, in a watch and outside one.

NL=$'\n'
q="'"
esc='\\.'
dqs='"([^"\\]|\\.)*"'
sqs="${q}[^${q}]*${q}"
# The longest stretch of one line that stays inside one command.
seg_re="^([^;&|\"\\${q}]|${esc}|${dqs}|${sqs})*"
# The rest of an open quoted string, up to its closing quote. Regexes with a
# captured tail, never ${s%%"'"*}: bash 3.2 makes those quadratic.
dq_close='^([^"\\]|\\.)*"'
sq_close="^([^${q}]*)${q}(.*)\$"

# unquoted TEXT: sets bare to TEXT with each closed quoted string and each
# backslash escape replaced by a space. An unclosed quote and what follows it
# stay as written. Only used on short text: one line, or one command's words.
bare=""
unq_re="^([^\"${q}\\\\]*)(${esc}|${dqs}|${sqs})(.*)\$"
unquoted() {
  local s="$1"
  bare=""
  while [[ "$s" =~ $unq_re ]]; do
    bare="$bare${BASH_REMATCH[1]} "
    s="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"
  done
  bare="$bare$s"
}

# Commands that run a string or their stdin as code: shells, eval, ssh, su,
# interpreters and container launchers. Their quoted arguments and heredoc
# bodies are code, so they are checked as written.
runner_re="(^|[^[:alnum:]_.-])(eval|ssh|su|watch|(ba|z|da|k|fi)?sh|python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|osascript|docker|podman|kubectl|nsenter|chroot)[\"${q}]?([[:space:]]|\$)"

# A heredoc's body is data when a command that only reads text takes it:
# `cat > notes.md <<'EOF'`, `git commit -F - <<EOF`, a commit message built
# with `$(cat <<'EOF' ...)`. Those bodies are dropped before the per-command
# checks. Every other body (sh, python3, an unknown command) is kept and
# checked line by line, and so is a reader's body when the line also pipes it
# to a runner (`cat <<EOF | sh`). The whole-command checks further down still
# read every line. `code` is the command with the data bodies taken out.
heredoc_re="(^|[^<])<<(-?)[[:space:]]*\\\\?[\"${q}]?([A-Za-z_][A-Za-z0-9_.-]*)"
# The command that takes the heredoc: the last command before `<<`, past any
# VAR=value assignments and sudo/env/command.
reader_re="([^;&|(\`]*)\$"
first_re="^[[:space:]]*(([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*|sudo|env|command)[[:space:]]+)*([^[:space:]]+)"
text_reader() {
  local w
  [[ "${1%%<<*}" =~ $reader_re ]] || return 1
  [[ "${BASH_REMATCH[1]}" =~ $first_re ]] || return 1
  w="${BASH_REMATCH[3]##*/}"
  case "$w" in
    cat | tee | git | gh | glab | grep | egrep | fgrep | rg | jq | yq | wc | sort | uniq | \
      head | tail | less | more | pbcopy | base64 | xxd | diff | patch | sed | awk | tr | \
      cut | column | fmt | fold | iconv | mail | curl) return 0 ;;
  esac
  return 1
}
code="$cmd"
as_written=""
drop_data_heredocs() {
  local line delim="" dash="" keep=() d
  while IFS= read -r line || [ -n "$line" ]; do
    if [ -n "$delim" ]; then
      # Inside a data body: skip it, up to the line that ends it.
      if [ "$line" = "$delim" ] || { [ -n "$dash" ] && [[ "$line" =~ ^$'\t'*"$delim"$ ]]; }; then
        delim=""
        keep[${#keep[@]}]="$line"
      fi
      continue
    fi
    keep[${#keep[@]}]="$line"
    case "$line" in *"<<"*) ;; *) continue ;; esac
    # The << must be outside quotes, or it is only text (`echo "use <<EOF"`).
    unquoted "$line"
    case "$bare" in *"<<"*) ;; *) continue ;; esac
    [[ "$line" =~ $heredoc_re ]] || continue
    d="${BASH_REMATCH[3]}"
    dash="${BASH_REMATCH[2]}"
    if text_reader "$bare" && ! [[ "$bare" =~ $runner_re ]]; then
      delim="$d"
    else
      # A body some program may run: its lines are code in that program's
      # language, so no quoted text in this command is set aside.
      as_written=1
    fi
  done <<<"$cmd"
  local IFS=$'\n'
  code="${keep[*]-}"
}
case "$cmd" in *"<<"*) drop_data_heredocs ;; esac

segments=()
# The command being read: `held` keeps the lines it already spans (an array,
# joined once at its end: appending each line to one string was quadratic),
# `cur` the part on this line.
held=()
cur=""
emit() {
  local IFS=
  segments+=("${held[*]-}$cur")
  held=()
  cur=""
}
split_commands() {
  local line rest open="" m
  while IFS= read -r line || [ -n "$line" ]; do
    rest="$line"
    while :; do
      # Inside a quote opened on an earlier line: find where it closes.
      if [ "$open" = "$q" ]; then
        if [[ "$rest" =~ $sq_close ]]; then
          m="${BASH_REMATCH[1]}"; cur="$cur$m$q"; rest="${BASH_REMATCH[2]}"; open=""
        else
          held[${#held[@]}]="$cur$rest$NL"; cur=""; continue 2
        fi
      elif [ "$open" = '"' ]; then
        if [[ "$rest" =~ $dq_close ]]; then
          m="${BASH_REMATCH[0]}"; cur="$cur$m"; rest="${rest:${#m}}"; open=""
        else
          held[${#held[@]}]="$cur$rest$NL"; cur=""; continue 2
        fi
      fi
      [[ "$rest" =~ $seg_re ]]
      m="${BASH_REMATCH[0]}"
      cur="$cur$m"
      rest="${rest:${#m}}"
      case "$rest" in
        '') emit; continue 2 ;;
        [\;\&\|]*) emit ;;
        "$q"* | \"*) open="${rest:0:1}"; cur="$cur$open" ;;
        # The one thing left is a backslash ending the line: it joins the next.
        *) cur="$cur "; continue 2 ;;
      esac
      rest="${rest:1}"
    done
  done <<<"$code"
  [ -z "${held[*]-}$cur" ] || emit
}
case "$code" in
  *[\;\&\|]* | *"$NL"*) split_commands ;;
  *) segments=("$code") ;;
esac

# A shell word inside one simple command, and git's global options before the
# subcommand (`git -C repo push`, `git -c k=v clean`).
word="([^[:space:]\"\\${q}]|${esc}|${dqs}|${sqs})+"
gitopts="([[:space:]]+(-[Cc]|--git-dir|--work-tree|--namespace|--exec-path|--config-env)[[:space:]]+${word}|[[:space:]]+-${word})*[[:space:]]+"

gitpre="git${gitopts}"

# squash TEXT: sets squashed to TEXT with the whitespace taken out of every
# closed quoted string, quotes kept. Text inside quotes then holds no separate
# `git` or `rm` word, so `echo "git push -f"`, `grep "git reset --hard"` and
# `git commit -m "why git push --force is refused"` name a command without
# running it and go through, while every word outside quotes, and every
# quoted flag or refspec (`'+main:main'`, `"$HOME"`), reads as before. A
# double-quoted string holding $( ) or backticks runs code, so it stays as
# written.
squashed=""
squash() {
  local s="$1" pre m
  squashed=""
  while [[ "$s" =~ $unq_re ]]; do
    pre="${BASH_REMATCH[1]}"
    m="${BASH_REMATCH[2]}"
    s="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"
    case "$m" in
      \"*'$('* | \"*'`'*) ;;
      \"* | "$q"*) m="${m//[[:space:]]/}" ;;
    esac
    squashed="$squashed$pre$m"
  done
  squashed="$squashed$s"
}

# has ARGS REGEX: ARGS holds a whole word matching REGEX, quoted or not, or
# the last word of a $( ) or ` `.
has() {
  local re="[[:space:]][\"${q}]?(${2})[\"${q}\`)]*([[:space:],;]|\$)"
  [[ "$1" =~ $re ]]
}

# after TEXT REGEX: sets args to what follows REGEX's first match in TEXT,
# with a leading space for has, or fails if nothing matches. The regex takes
# the tail itself: ${1#*"$match"} and ${1%%"$match"*} read the same, and each
# is quadratic in bash 3.2, minutes on a 6000-line command.
args=""
after() {
  local re="${2}(.*)\$"
  [[ "$1" =~ $re ]] || return 1
  args=" ${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"
}

# git_args SEGMENT SUBCOMMAND: sets args to the words after `git ... SUBCOMMAND`,
# or fails if SEGMENT runs no such git.
git_args() {
  after "$1" "${gitpre}(${2})([[:space:]]|\$)"
}

# Long options: git (parse-options) and GNU rm take any unambiguous prefix,
# so `--forc` is `--force`; each pattern takes the shortest prefix that is
# unambiguous and every longer one.

# A target that is the root, a home directory, the parent, or everything here,
# i.e. one with no name in it: `/`, `/*`, `/*/`, `~`, `~/`, `~bob`, `$HOME`,
# `${HOME}/*`, `"$HOME"/`, `..`, `../..`, `*`, `./*`, `.*`. `/tmp/x`,
# `~/proj/build` and `../sibling` name something, so they go through.
danger_target='(~[[:alnum:]_-]*|\$HOME|\$\{HOME\})"?[/.*]*|[/.*]+'
rm_re="(^|[^[:alnum:]_.-])rm[\"${q}]?([[:space:]]|\$)"

# xargs running rm: an rm word anywhere after xargs, since xargs may run it
# through a wrapper (sudo, env, --) or a shell's -c. `git rm` only takes
# tracked files out of the index and tree, which git can give back, so it
# is not this.
xargs_re="(^|[^[:alnum:]_.-])xargs([[:space:]]|\$)"
xargs_runs_rm() {
  after "$1" "$xargs_re" || return 1
  rm_not_git "$args"
}

# rm_not_git TEXT: whether TEXT runs an rm other than git rm, which only
# removes tracked files that git can give back.
rm_not_git() {
  local t=" $1"
  while [[ "$t" =~ ^(.*[^[:alnum:]_.-])git([[:space:]]+)rm(([^[:alnum:]_.-].*)?)$ ]]; do
    t="${BASH_REMATCH[1]}git${BASH_REMATCH[2]}-${BASH_REMATCH[3]}"
  done
  [[ "$t" =~ $rm_re ]]
}

# bare_var_target ARGS BEFORE: whether one of rm's targets is a variable
# and then only slashes, dots and stars (`$DIR/`, `"$DIR"/`, `"${DIR}/"`,
# `$DIR/*`, `$DIR//`, `$DIR/.`), which an empty variable turns into the
# root. Sets bare_var to its name. `${DIR:?}` stops an empty variable, so it
# goes through. So does a variable assigned in BEFORE, the command's text
# ahead of this rm (`d=$(mktemp -d) && rm -rf "$d"/`, `for d in a b; do`),
# read outside quotes: a later or quoted `DIR=` does not count. A variable
# filled by `read` is not set this way: an empty input line leaves it
# empty. A single-quoted `'$DIR/'` is a literal name, not a variable.
bare_var=""
bare_var_re='^\$(\{)?([A-Za-z_][A-Za-z0-9_]*|[0-9]|[@*])(\})?(/[/.*]*)$'
bare_var_target() {
  local w x name words assigned set_re before="$2"
  bare_var=""
  read -r -a words <<<"$1"
  for w in "${words[@]-}"; do
    case "$w" in -*) continue ;; esac
    x="${w//\"/}"
    [[ "$x" =~ $bare_var_re ]] || continue
    # Braces come in pairs: `${DIR}/` is this shape, `${DIR/` is not.
    if { [ -n "${BASH_REMATCH[1]}" ] && [ -z "${BASH_REMATCH[3]}" ]; } ||
      { [ -z "${BASH_REMATCH[1]}" ] && [ -n "${BASH_REMATCH[3]}" ]; }; then
      continue
    fi
    name="${BASH_REMATCH[2]}"
    # Case matters here: a shell variable's name is case-sensitive.
    shopt -u nocasematch
    assigned=1
    # An assignment where a command starts: the line's start, after a
    # separator, or after then/do/else or a declaring builtin and its flags.
    # `echo DIR=1` only prints the words.
    set_re="(^|[;&|({!][[:space:]]*|(^|[[:space:];&|({])(then|do|else|export|local|declare|typeset|readonly)[[:space:]]+(-[^[:space:]]*[[:space:]]+)*)${name}=|(^|[[:space:];&|(])for[[:space:]]+${name}[[:space:]]+in([[:space:]]|\$)"
    if [[ "$name" =~ ^[A-Za-z_] ]] && [[ "$before" =~ $set_re ]]; then
      assigned=0
    fi
    shopt -s nocasematch
    [ "$assigned" = 0 ] && continue
    bare_var="$name"
    return 0
  done
  return 1
}

# find, and what makes it delete: -delete, or an -exec, -execdir, -ok or
# -okdir that runs rm.
find_re="(^|[^[:alnum:]_.-])find[\"${q}]?([[:space:]]|\$)"
find_exec_rm_re="[[:space:]][\"${q}]?-(exec|execdir|ok|okdir)[\"${q}]?[[:space:]]+[\"${q}]?([^[:space:]]*/)?rm[\"${q}]?([[:space:]]|\$)"
find_deletes() {
  has "$1" '-delete' || [[ "$1" =~ $find_exec_rm_re ]]
}
# find_danger_start ARGS: whether find starts from a target with no name in
# it (danger_target, as rm reads it). Starting from here (`.`, `./`, `*`,
# `./*`, or no starting point, which GNU find reads as `.`) counts only
# when no test narrows what it deletes: a test narrows it only ahead of the
# first action (-delete, -exec and the rest), and never in an expression
# with -o, -or or a comma, where the action can run on what the test left
# out (`find . -name x -o -delete`).
find_test_re="^-(i?name|i?path|i?wholename|i?regex|x?type|newer[[:alpha:]]*|[acm]time|[acm]min|size|empty|user|group|nouser|nogroup|perm|links|inum|samefile|i?lname)\$"
find_danger_start() {
  local w x words i=0 n starts=0 here=0 narrowed=0 orred=0 acted=0
  read -r -a words <<<"$1"
  n="${#words[@]}"
  # find's own options come before the starting points.
  while [ "$i" -lt "$n" ]; do
    case "${words[$i]}" in
      -H | -L | -P | -E | -X | -s | -x | -d | -O*) i=$((i + 1)) ;;
      -D | -f) i=$((i + 2)) ;;
      *) break ;;
    esac
  done
  while [ "$i" -lt "$n" ]; do
    w="${words[$i]}"
    case "$w" in -* | '(' | '\(' | '!' | '\!' | [\"${q}]-*) break ;; esac
    starts=$((starts + 1))
    x="${w//\"/}"
    x="${x//$q/}"
    if [[ "$x" =~ ^(\.|\./|\*|\./\*)$ ]]; then
      here=1
    elif [[ "$x" =~ ^(${danger_target})$ ]]; then
      return 0
    fi
    i=$((i + 1))
  done
  [ "$starts" -gt 0 ] || here=1
  while [ "$i" -lt "$n" ]; do
    w="${words[$i]//\"/}"
    w="${w//$q/}"
    case "$w" in
      -o | -or | , | '\,') orred=1 ;;
      # A negation ahead of the action makes a test match everything but
      # its pattern, which narrows nothing.
      '!' | '\!' | -not) [ "$acted" = 1 ] || orred=1 ;;
      -delete | -exec | -execdir | -ok | -okdir) acted=1 ;;
      *) [ "$acted" = 1 ] || ! [[ "$w" =~ $find_test_re ]] || narrowed=1 ;;
    esac
    i=$((i + 1))
  done
  [ "$here" = 1 ] && { [ "$narrowed" = 0 ] || [ "$orred" = 1 ]; }
}

# The one force-push the guard can let through, and only when the person opts
# in: BASH_GUARD_FORCE_PUSH_BRANCHES holds an extended regex for branch names
# (for example `deploy-[0-9]+`; set it in the settings.json "env" block). With
# it unset or empty, every force-push is blocked. When it is set, a leased push
# to a matching branch passes if it is a plain `git push` with no global
# options, the lease names that branch and a full 40-hex sha, the remote is
# origin, and the pushed ref lands on the same branch. A bare lease, -f, a
# +refspec, a quoted sha, another branch or extra arguments are still blocked.
branch_re='[A-Za-z0-9_][A-Za-z0-9._/-]*'
leased_push_re="^[[:space:]]*git[[:space:]]+push[[:space:]]+--force-with-lease=(${branch_re}):[0-9a-f]{40}[[:space:]]+origin[[:space:]]+${branch_re}:(${branch_re})[[:space:]]*\$"
allowed_force_push() {
  local ok=1 allow="${BASH_GUARD_FORCE_PUSH_BRANCHES-}"
  [ -n "$allow" ] || return 1
  # Case matters here: the lease and the branch name are git refs.
  shopt -u nocasematch
  if [[ "$1" =~ $leased_push_re ]] && [ "${BASH_REMATCH[1]}" = "${BASH_REMATCH[2]}" ]; then
    local dest="${BASH_REMATCH[2]}" full="^(${allow})\$"
    [[ "$dest" =~ $full ]] && ok=0
  fi
  shopt -s nocasematch
  return $ok
}

# A session's force-push allow (ADR 0096): the person's "Run and allow
# <branch> this session" click has the app write allow/<session>.json, and a
# leased push to a branch it lists then passes for the rest of that session.
# push_dest SEGMENT sets held_branch to the branch a push lands on, but only
# for a push the allow could cover: a plain `git push` (no global options),
# --force-with-lease, no other option but -u, -q, -v and their long names,
# --force-if-includes and --progress, at most a remote and one refspec, no
# +refspec, no quoting, expansion or redirection. With a HEAD refspec the
# branch is the one checked out in the payload's cwd; with none, the one git
# would push to (@{push}).
# Default branches stay blocked even when BASH_GUARD_FORCE_PUSH is relaxed
# to `leased` or `ask`. Only `BASH_GUARD_FORCE_PUSH=off` disables the guard
# for them too. Case-sensitive regardless of nocasematch (git refs are case-sensitive).
protected_branch() {
  local rc=1 was=0
  shopt -q nocasematch && was=1
  shopt -u nocasematch
  case "$1" in
    main | master) rc=0 ;;
  esac
  [ "$was" = 1 ] && shopt -s nocasematch
  return $rc
}

# push_parse MODE SEGMENT: parses a plain `git push` segment and resolves its
# destination branch(es). Rejects quoting, expansions (including brace, glob,
# and tilde), redirection, unknown flags, and invalid remote names.
#   MODE=leased: requires --force-with-lease, at most one non-+ refspec;
#                sets held_branch to the resolved destination branch.
#   MODE=any:    allows force flags (--force, -f, +refspec, etc.) and multiple
#                refspecs; returns 0 only if every destination resolves cleanly
#                and none is a protected_branch (main/master).
push_parse() {
  local mode="$1" seg="$2" w words leased="" remote="" refspecs=() r dest=""
  [ "$mode" != leased ] || held_branch=""
  shopt -u nocasematch
  case "$seg" in
    *[\"\'\$\`\\\<\>\(\)\{\}\*\?\[\]\~]*) shopt -s nocasematch; return 1 ;;
  esac
  read -r -a words <<<"$seg"
  if [ "${words[0]-}" != git ] || [ "${words[1]-}" != push ]; then
    shopt -s nocasematch
    return 1
  fi
  for w in "${words[@]:2}"; do
    case "$w" in
      --force-with-lease | --force-with-lease=*) leased=1 ;;
      --force-if-includes | -u | --set-upstream | -q | --quiet | -v | --verbose | --progress) ;;
      --force | -f | -n | --dry-run | --atomic | --follow-tags)
        if [ "$mode" != any ]; then
          shopt -s nocasematch
          return 1
        fi
        ;;
      -[fuqvn]*)
        if [ "$mode" != any ] || ! [[ "$w" =~ ^-[fuqvn]+$ ]]; then
          shopt -s nocasematch
          return 1
        fi
        ;;
      -*) shopt -s nocasematch; return 1 ;;
      *)
        if [ -z "$remote" ]; then
          remote="$w"
        else
          refspecs[${#refspecs[@]}]="$w"
        fi
        ;;
    esac
  done
  if [ -n "$remote" ] && { ! [[ "$remote" =~ ^${branch_re}$ ]] || [[ "$remote" == *..* ]]; }; then
    shopt -s nocasematch
    return 1
  fi
  if [ "$mode" = leased ] && { [ -z "$leased" ] || [ "${#refspecs[@]}" -gt 1 ]; }; then
    shopt -s nocasematch
    return 1
  fi
  # The checkout is read now, before the command runs, so it names the push's
  # branch only when the push is the whole command: `git switch main && git
  # push --force-with-lease` would otherwise read the old branch and push main.
  # With no refspec the branch is wherever git itself would push (@{push}:
  # push.default, the upstream and pushRemote), and the remote named, if any,
  # must be its.
  if [ "${#refspecs[@]}" = 0 ]; then
    dest=""
    if [ "${#segments[@]}" = 1 ]; then
      w="$(git -C "${pcwd:-.}" rev-parse --abbrev-ref --symbolic-full-name '@{push}' 2>/dev/null)"
      if [ -n "$remote" ]; then
        [ "${w#"$remote/"}" != "$w" ] && dest="${w#"$remote/"}"
      elif [[ "$w" == ?*/?* ]]; then
        dest="${w#*/}"
      fi
    fi
    if ! [[ "$dest" =~ ^${branch_re}$ ]] || [[ "$dest" == *..* ]]; then
      shopt -s nocasematch
      return 1
    fi
    if [ "$mode" = leased ]; then
      held_branch="$dest"
    elif protected_branch "$dest"; then
      shopt -s nocasematch
      return 1
    fi
    shopt -s nocasematch
    return 0
  fi
  for r in "${refspecs[@]}"; do
    if [ "$mode" = leased ]; then
      case "$r" in
        +* | :*) shopt -s nocasematch; return 1 ;;
      esac
    else
      r="${r#+}"
      case "$r" in
        :*) shopt -s nocasematch; return 1 ;;
      esac
    fi
    case "$r" in
      *:*) dest="${r#*:}" ;;
      *) dest="$r" ;;
    esac
    dest="${dest#refs/heads/}"
    if [ "$dest" = HEAD ]; then
      dest=""
      [ "${#segments[@]}" = 1 ] && dest="$(git -C "${pcwd:-.}" symbolic-ref --short -q HEAD 2>/dev/null)"
    fi
    if ! [[ "$dest" =~ ^${branch_re}$ ]] || [[ "$dest" == *..* ]]; then
      shopt -s nocasematch
      return 1
    fi
    if [ "$mode" = leased ]; then
      held_branch="$dest"
    elif protected_branch "$dest"; then
      shopt -s nocasematch
      return 1
    fi
  done
  shopt -s nocasematch
  return 0
}

push_dest() { push_parse leased "$1"; }
push_any_dest() { push_parse any "$1"; }

# Whether this session's allow lists held_branch in its forcePush array. The
# app writes each branch as a quoted string, and a branch name holds no quote
# or bracket, so finding it quoted inside the array is finding it listed.
# Case matters: branches are refs.
allow_list_re='"forcePush"[[:space:]]*:[[:space:]]*\[([^]]*)\]'
session_allowed_push() {
  local f text ok=1
  [ -n "$held_branch" ] && [ -n "$sid" ] || return 1
  f="$state_dir/allow/$sid.json"
  [ -f "$f" ] || return 1
  text="$(<"$f")" 2>/dev/null || return 1
  [[ "$text" =~ $allow_list_re ]] || return 1
  text="${BASH_REMATCH[1]}"
  shopt -u nocasematch
  [[ "$text" == *"\"$held_branch\""* ]] && ok=0
  shopt -s nocasematch
  return $ok
}

# A PR merge or approval is the person's (ship-and-land, beside ADR 0096):
# below auto-merge the merge is theirs, and at auto-merge it is deep-plan
# ship's, whose gh calls are its own process and no Bash command. gh pr
# merge with any flags, --auto included, is held as runnable; `gh pr merge
# --disable-auto` only turns an auto-merge off and goes through. A merge
# through gh api (a PUT on a pull's merge endpoint, or GraphQL's
# mergePullRequest or enablePullRequestAutoMerge) is held too, and an
# approval (gh pr review --approve, or through gh api) is only ever copied.
# The person's "Run and allow PR <n> this session" writes the PR, with its
# repository, into the allow file's merge list, and a gh pr merge of that PR
# then passes.
# merge_dest SEGMENT sets held_pr to the PR a merge names, but only for one
# the allow could cover: a plain `gh pr merge` with no repo flag, at most one
# PR (a number, a URL or a branch), no option but the merge method, --auto,
# --delete-branch and --match-head-commit <sha>, and no quoting, expansion
# or redirection. With no PR named it is the branch checked out in the
# payload's cwd, when the merge is the whole command. gh resolves a bare
# merge from the shell's cwd, which is the payload's.
gh_pr="(^|[^[:alnum:]_.-])gh[[:space:]]+(${word}[[:space:]]+)*pr[[:space:]]+"
# gh api whose endpoint word, after any -X/--method/-H options (the flag
# quoted or not, its value apart or attached: -X PUT, -XPUT), is a literal
# repos/ path with no expansion in it.
gh_api_literal_re="gh[[:space:]]+api([[:space:]]+[\"${q}]?(-[A-Za-z]*X|--method|-H|--header)[\"${q}]?([[:space:]]+|=)?(${sqs}|${dqs}|[^[:space:]]+))*[[:space:]]+[\"${q}]?/?repos/[^[:space:]\"${q}\$\`]+[\"${q}]?([[:space:]]|\$)"
# `gh pr merge [<pr>] --disable-auto` and nothing else.
disable_auto_re="^[[:space:]]*gh[[:space:]]+pr[[:space:]]+merge([[:space:]]+[^-[:space:]][^[:space:]]*)?[[:space:]]+--disable-auto([[:space:]]+[^-[:space:]][^[:space:]]*)?[[:space:]]*\$"
# The owner/repo gh resolves a bare PR to in the payload's cwd, from a GitHub
# remote URL: the remote `gh repo set-default` marked (gh-resolved = base),
# else upstream, else origin, as gh picks one in a fork's checkout.
repo_of() {
  local u remote
  remote="$(git -C "${pcwd:-.}" config --get-regexp '^remote\..*\.gh-resolved$' 2>/dev/null | while read -r k v; do
    [ "$v" = base ] && { k="${k#remote.}"; printf '%s' "${k%.gh-resolved}"; break; }; done)"
  if [ -z "$remote" ]; then
    if git -C "${pcwd:-.}" remote get-url upstream >/dev/null 2>&1; then remote=upstream; else remote=origin; fi
  fi
  u="$(git -C "${pcwd:-.}" remote get-url "$remote" 2>/dev/null)" || return 1
  u="${u%.git}"
  [[ "$u" =~ ^(https://|ssh://git@|git@)[A-Za-z0-9.-]+[:/]+([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/?$ ]] || return 1
  printf '%s' "${BASH_REMATCH[2]}"
}
merge_dest() {
  local seg="$1" w words target="" i=3 n repo
  held_pr=""
  held_target=""
  shopt -u nocasematch
  case "$seg" in
    *[\"\'\$\`\\\<\>\(\)]*) shopt -s nocasematch; return 1 ;;
  esac
  read -r -a words <<<"$seg"
  if [ "${words[0]-}" != gh ] || [ "${words[1]-}" != pr ] || [ "${words[2]-}" != merge ]; then
    shopt -s nocasematch
    return 1
  fi
  n="${#words[@]}"
  while [ "$i" -lt "$n" ]; do
    w="${words[$i]}"
    case "$w" in
      -s | --squash | -m | --merge | -r | --rebase | --auto | -d | --delete-branch) ;;
      --match-head-commit=*) [[ "${w#*=}" =~ ^[0-9a-f]{7,40}$ ]] || { shopt -s nocasematch; return 1; } ;;
      --match-head-commit)
        i=$((i + 1))
        [[ "${words[$i]-}" =~ ^[0-9a-f]{7,40}$ ]] || { shopt -s nocasematch; return 1; } ;;
      -*) shopt -s nocasematch; return 1 ;;
      *)
        [ -z "$target" ] || { shopt -s nocasematch; return 1; }
        target="$w" ;;
    esac
    i=$((i + 1))
  done
  # held_target is the PR as the command names it (a number, a URL, or the
  # branch a bare merge resolves to): an allow may list it so, as the plan
  # that made the list says. The app writes the PR with its repository
  # (held_pr, owner/repo#n or owner/repo:branch), so its allow for one
  # repo's PR 12 is not another's. A URL names its own repository; a number
  # or a branch takes the cwd's origin, read only when the merge is the
  # whole command, since an earlier `cd` would move it.
  [ -n "$target" ] || { [ "${#segments[@]}" = 1 ] && target="$(git -C "${pcwd:-.}" symbolic-ref --short -q HEAD 2>/dev/null)"; }
  if [[ "$target" =~ ^[0-9]+$ ]] || [[ "$target" =~ ^https://[A-Za-z0-9.-]+/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+$ ]] ||
    { [[ "$target" =~ ^${branch_re}$ ]] && [[ "$target" != *..* ]]; }; then
    held_target="$target"
  fi
  if [[ "$target" =~ ^https://[A-Za-z0-9.-]+/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/([0-9]+)$ ]]; then
    held_pr="${BASH_REMATCH[1]}#${BASH_REMATCH[2]}"
  elif [ "${#segments[@]}" = 1 ] && repo="$(repo_of)"; then
    if [[ "$target" =~ ^[0-9]+$ ]]; then
      held_pr="$repo#$target"
    elif [[ "$target" =~ ^${branch_re}$ ]] && [[ "$target" != *..* ]]; then
      held_pr="$repo:$target"
    fi
  fi
  shopt -s nocasematch
  [ -n "$held_pr$held_target" ]
}

# Whether this session's allow lists the merge's PR in its merge array,
# quoted, as forcePush is: with its repository (held_pr), or as the command
# named it (held_target).
held_target=""
merge_list_re='"merge"[[:space:]]*:[[:space:]]*\[([^]]*)\]'
session_allowed_merge() {
  local f text ok=1
  [ -n "$held_pr$held_target" ] && [ -n "$sid" ] || return 1
  f="$state_dir/allow/$sid.json"
  [ -f "$f" ] || return 1
  text="$(<"$f")" 2>/dev/null || return 1
  [[ "$text" =~ $merge_list_re ]] || return 1
  text="${BASH_REMATCH[1]}"
  shopt -u nocasematch
  { [ -n "$held_pr" ] && [[ "$text" == *"\"$held_pr\""* ]]; } && ok=0
  { [ -n "$held_target" ] && [[ "$text" == *"\"$held_target\""* ]]; } && ok=0
  shopt -s nocasematch
  return $ok
}

check_segment() {
  local seg="$1" rq ahead
  # Quoted text goes out of the way unless the command runs it as code. A very
  # long command is checked as written: squashing it would be slow, and
  # checking it as written can only block more.
  if [ -z "$as_written" ] && [ "${#seg}" -le 20000 ]; then
    squash "$seg"
    # deep-plan's watch subcommand is not watch(1), which runs its words as
    # code: `deep-plan watch replied <slug> <id> --body '...'`, or the same
    # through node and deep_plan.mjs, has its quoted reply squashed like any
    # other command's text (nd8d9f3a4). node with the script as its first
    # word runs that script, not text (node -e stays a runner).
    rq="$squashed"
    [[ "$rq" =~ ^[[:space:]]*((node|nodejs)[[:space:]]+)?([^[:space:]\"${q}]*/)?(deep-plan|deep_plan\.mjs)[[:space:]]+watch([[:space:]].*)?$ ]] && rq="${BASH_REMATCH[5]}"
    [[ "$rq" =~ $runner_re ]] || seg="$squashed"
  fi

  # rm -r on the root / home / parent / everything: recursive flag anywhere
  # among its words, joined (-rf, -Rfv) or split (-r -f), with or without -f.
  if after "$seg" "$rm_re"; then
    if has "$args" '-[[:alnum:]]*[rR][[:alnum:]]*|--r[a-z]*'; then
      if has "$args" "$danger_target"; then
        block "rm -rf at dangerous path"
      fi
      # xargs hands rm its targets from stdin, so nothing here names them.
      if xargs_runs_rm "$seg"; then
        ask "xargs rm -r" "takes its targets from stdin, so the command does not say what it deletes. Approve only if you know what the input lists."
      fi
      # What runs ahead of this rm, outside quotes, may set its variable. A
      # long command keeps no such text: then every bare variable asks. So
      # does a segment not found as written (a backslash-newline in it reads
      # as a space), since the text ahead of it is then not known.
      ahead=""
      if [ "${#code}" -le 4000 ]; then
        ahead="${code%%"$1"*}"
        if [ "$ahead" = "$code" ]; then
          ahead=""
        else
          unquoted "$ahead"
          ahead="$bare"
        fi
      fi
      if rm_not_git "$seg" && bare_var_target "$args" "$ahead"; then
        ask "rm -r on \$$bare_var/" "deletes from a folder named only by a variable, and an empty variable makes that the root. Write \${$bare_var:?} so an empty one stops the command, or approve if it is set."
      fi
    fi
  fi

  # find that deletes (-delete, or -exec/-execdir/-ok/-okdir running rm)
  # from a root, home or parent folder: the same as rm -rf there. Starting
  # from here (`.`, `./`, `*`) counts only with no test to narrow it, so
  # `find . -name '*.pyc' -delete` goes through and `find . -delete` does not.
  if after "$seg" "$find_re" && find_deletes "$args" && find_danger_start "$args"; then
    block "find -delete at dangerous path"
  fi

  # force-push (any flavor): --force and its prefixes, --force-with-lease,
  # --force-if-includes, -f alone or joined (-fu), a +refspec, --mirror.
  # BASH_GUARD_FORCE_PUSH controls the policy outside a watch:
  #   block (default): refuse unless BASH_GUARD_FORCE_PUSH_BRANCHES or a
  #                    session allow permits it
  #   leased:          allow clean --force-with-lease pushes to non-default
  #                    branches (main/master and raw -f/--force stay blocked)
  #   ask:             ask via Claude Code's permission prompt for non-default
  #                    branches (main/master and unresolvable targets stay blocked)
  #   off:             disable the force-push check (outside a watch)
  if [ "$force_push_mode" != off ] && git_args "$seg" push &&
    has "$args" '--force[-[:alnum:]]*(=[^[:space:]]*)?|--mir[a-z]*|-[[:alnum:]]*f[[:alnum:]]*|\+[^[:space:]]*'; then
    if ! allowed_force_push "$seg"; then
      push_dest "$1"
      if session_allowed_push; then
        held_branch=""
      elif [ "$force_push_mode" = leased ] && [ -n "$held_branch" ] && ! protected_branch "$held_branch"; then
        held_branch=""
      elif [ "$force_push_mode" = ask ] && push_any_dest "$1"; then
        held_branch=""
        ask "git push --force" "$force_push_why"
      else
        # One allow is offered for one push: with two blocked, neither.
        pushes_held=$((pushes_held + 1))
        [ "$pushes_held" = 1 ] || held_branch=""
        block "git push --force"
        want_measure push "$1"
      fi
    fi
  fi

  # Deleting or renaming a branch on the remote closes any open PR on it
  # (PR #50327), so the person decides: git push --delete/-d, a push of
  # nothing (`origin :branch`), and gh api's branch rename and ref DELETE.
  # Local `git branch -m/-d` and `gh pr merge --delete-branch` are left alone.
  if git_args "$seg" push; then
    shopt -u nocasematch
    if has "$args" '--d[a-z]*|-[[:alnum:]]*d[[:alnum:]]*'; then
      ask "git push --delete" "$remote_branch_why"
    elif [[ "$args" =~ [[:space:]][\"${q}]?:[^[:space:]:] ]]; then
      ask "git push <remote> :<branch>" "$remote_branch_why"
    fi
    shopt -s nocasematch
  fi
  # gh's URL is often quoted, and squashing blanks quoted text: read the
  # segment as given.
  if [[ "$1" =~ (^|[^[:alnum:]_-])gh[[:space:]]+api([[:space:]]|$) ]]; then
    if [[ "$1" =~ /branches/[^[:space:]/]+/rename ]]; then
      ask "gh api .../branches/<b>/rename" "$remote_branch_why"
    # The method flag may be quoted as well as its value ('-X' DELETE,
    # "--method" 'DELETE'), may end a cluster (-iX), and may be one of several
    # (s25): any DELETE among them asks.
    elif [[ "$1" =~ git/refs/heads/ ]] && [[ "$1" =~ [\"${q}]?(-[A-Za-z]*X|--method)[\"${q}]?[[:space:]=]*[\"${q}]?DELETE ]]; then
      ask "gh api DELETE .../git/refs/heads/..." "$remote_branch_why"
    fi
  fi
  # A merge or approval through gh api (merge_dest, below): only when gh api
  # itself is outside quotes, so a commit message or an echo naming one goes
  # through; the URL and fields are read as given. A PR number or method in
  # a variable counts, and so does a PUT, or a method in a variable, whose
  # endpoint word is not a literal repos/ path. A GraphQL query or a review
  # read from a file or built by the shell (`query=@f`, `--input f`, or a
  # query with a `$` outside single quotes: in double quotes GraphQL's own
  # $variables would be the shell's too) is held, since what it does is not
  # on the command line. Like the allow folder's check, this stops the
  # routine merge and the accident, not a command built to slip past it.
  if [[ "$seg" =~ (^|[^[:alnum:]_.-])gh[[:space:]]+api([[:space:]]|$) ]]; then
    # The method flag may be quoted as well as its value ('-X' PUT, f10). It
    # starts a word of the squashed segment, so one named inside a field's
    # quoted value (-f body='try --method PUT on .../merge') is data, not
    # the command's method (n160f2688); a command that runs code is read as
    # written.
    if { [[ "$seg" =~ pulls/[^/[:space:]]+/merge([^[:alnum:]_]|$) ]] && [[ "$seg" =~ (^|[[:space:]])[\"${q}]?(-[A-Za-z]*X|--method)[\"${q}]?[[:space:]=]*[\"${q}]?(PUT|\$) ]]; } ||
      [[ "$1" =~ (mergePullRequest|enablePullRequestAutoMerge) ]] ||
      { [[ "$seg" =~ (^|[[:space:]])[\"${q}]?(-[A-Za-z]*X|--method)[\"${q}]?[[:space:]=]*[\"${q}]?(PUT|\$) ]] && ! [[ "$1" =~ $gh_api_literal_re ]]; }; then
      block "gh api merge"
    fi
    if [[ "$1" =~ pulls/[^/[:space:]]+/reviews ]] &&
      { [[ "$1" =~ APPROVE ]] || [[ "$1" =~ --input ]] || [[ "$1" =~ event=[\"${q}]?[\$@] ]]; }; then
      block "gh pr review --approve"
    fi
    if [[ "$1" =~ (addPullRequestReview|submitPullRequestReview) ]] &&
      { [[ "$1" =~ APPROVE ]] || ! [[ "$1" =~ (COMMENT|REQUEST_CHANGES) ]]; }; then
      block "gh pr review --approve"
    fi
    if [[ "$1" =~ [[:space:]][\"${q}]?graphql([\"${q}[:space:]]|$) ]] &&
      [[ "$1" =~ (query=\"[^\"]*[\$\`]|query=[^\"${q}[:space:]]*[\$\`]|=@|--input) ]]; then
      block "gh api graphql read from a file (it may merge or approve)"
    fi
  fi

  # The same through another HTTP client at GitHub's API (curl, wget, httpie,
  # xh): a PUT on a pull's merge endpoint, a merge or auto-merge mutation, or
  # an approving review.
  if [[ "$seg" =~ (^|[^[:alnum:]_.-])(curl|wget|http|https|xh)([[:space:]]|$) ]] && [[ "$1" =~ (api\.github\.com|/api/v3/|/api/graphql) ]]; then
    if { [[ "$1" =~ pulls/[^/[:space:]]+/merge([^[:alnum:]_]|$) ]] && [[ "$1" =~ [\"${q}]?(-[A-Za-z]*X|--request|--method)[\"${q}]?[[:space:]=]*[\"${q}]?(PUT|\$)|(^|[[:space:]])PUT([[:space:]]|$) ]]; } ||
      [[ "$1" =~ (mergePullRequest|enablePullRequestAutoMerge) ]]; then
      block "gh api merge"
    fi
    if { [[ "$1" =~ pulls/[^/[:space:]]+/reviews ]] || [[ "$1" =~ (addPullRequestReview|submitPullRequestReview) ]]; } && [[ "$1" =~ APPROVE ]]; then
      block "gh pr review --approve"
    fi
  fi

  # gh pr merge and an approval: the person's (merge_dest, above).
  if after "$seg" "${gh_pr}merge([[:space:]]|\$)"; then
    if ! [[ "$seg" =~ $disable_auto_re ]]; then
      merge_dest "$1"
      if session_allowed_merge; then
        held_pr=""
        held_target=""
      else
        merges_held=$((merges_held + 1))
        [ "$merges_held" = 1 ] || held_pr=""
        block "gh pr merge"
      fi
    fi
  fi
  if after "$seg" "${gh_pr}review([[:space:]]|\$)"; then
    shopt -u nocasematch
    if has "$args" '--approve|-[[:alpha:]]*a[[:alpha:]]*'; then
      shopt -s nocasematch
      block "gh pr review --approve"
    fi
    shopt -s nocasematch
  fi

  # hard reset / destructive checkout that wipes uncommitted work. A checkout
  # or restore that names its files goes through: it discards only those, and
  # `git show HEAD:f > f` does the same unguarded. One that takes the whole
  # tree (`.`, `:/`, `*`) or forces a branch switch is blocked.
  if git_args "$seg" reset && has "$args" '--ha[a-z]*'; then
    block "git reset --hard"
    want_measure reset "$1"
  fi
  whole_tree="${danger_target}|:/[.*]*|:\(top\)[.*]*"
  if git_args "$seg" checkout && has "$args" "--f[a-z]*|-[[:alnum:]]*f[[:alnum:]]*|${whole_tree}"; then
    block "git checkout/restore -- (discards uncommitted changes)"
    want_measure checkout "$1"
  fi
  if git_args "$seg" switch && has "$args" '--di[a-z-]*|--f[a-z]*|-[[:alnum:]]*f[[:alnum:]]*'; then
    block "git switch --discard-changes (discards uncommitted changes)"
    want_measure reset "$1"
  fi
  # restore writes the worktree unless it is told --staged (-S) alone; that
  # only unstages, so it goes through, and so does one that names its files.
  # Flag letters are case-sensitive here: -s is --source. A separator in its
  # words means an unclosed quote merged commands into this one, and then no
  # --staged or file name here vouches for them.
  if git_args "$seg" restore; then
    shopt -u nocasematch
    if [[ "$args" == *[\;\&\|]* || "$args" == *"$NL"* ]] ||
      { { ! has "$args" '--st[a-z]*|-[pqm23]*S[pqm23S]*' ||
        has "$args" '--w[a-z]*|-[pqm23S]*W[pqm23SW]*|--no-st[a-z]*'; } &&
        has "$args" "$whole_tree"; }; then
      shopt -s nocasematch
      block "git checkout/restore -- (discards uncommitted changes)"
      want_measure checkout "$1"
    fi
    shopt -s nocasematch
  fi
  # -e takes the rest of its cluster as a pattern (-fdenew.txt is -f -d
  # -e new.txt), so an f ahead of any e forces it, whatever follows.
  if git_args "$seg" clean &&
    { has "$args" '--f[a-z]*|-[[:alnum:]]*f[[:alnum:]]*|-[a-df-z0-9]*f[^[:space:]]*' ||
      [[ "$seg" =~ requireforce ]]; }; then
    block "git clean -f"
    want_measure clean "$1"
  fi
  # -D is force-delete and -d is the safe one, so case matters: -D (or
  # joined, -rD), or -d/--delete together with -f/--force.
  if git_args "$seg" branch; then
    shopt -u nocasematch
    if has "$args" '-[[:alpha:]]*D[[:alpha:]]*' ||
      { has "$args" '--d[a-z]*|-[[:alpha:]]*d[[:alpha:]]*' && has "$args" '--forc[a-z]*|-[[:alpha:]]*f[[:alpha:]]*'; }; then
      shopt -s nocasematch
      block "git branch -D (force-delete)"
      want_measure branch "$1"
    fi
    shopt -s nocasematch
  fi

  # commit -n is --no-verify. Only in commit: on merge -n is --no-stat, on
  # push it is --dry-run. Words inside quotes are the message, not flags.
  if git_args "$seg" commit; then
    shopt -u nocasematch
    unquoted "$args"
    if has " $bare" '-[aeiopqsvzS]*n[[:alnum:]]*'; then
      shopt -s nocasematch
      block "--no-verify / signing bypass (git commit -n)"
    fi
    shopt -s nocasematch
  fi

  [ "$watching" = 0 ] || watch_checks "$seg" "$1"
  return 0
}

# ---------------------------------------------------------------- a watch
#
# A watch session (ship-watch: deep-plan watch, the ADR "bash-guard holds a
# watch session to its PR's branch") starts with SEAMUX_WATCH=<slug>:<branch>
# in claude's own environment, which ship's pane sets and a Bash command
# cannot unset for the hook. While it is set, on top of every hold above
# (merges, approvals, auto-merge and force-pushes stay refused for every
# agent), the session may push only to its PR's branch, and may not close,
# retarget or ready the PR, take one side's whole file in a conflict (lesson
# L13), or set an alias that would hide any of this. Without it nothing here
# runs. A value with no branch refuses every push.
watching=0
watch_branch=""
if [ -n "${SEAMUX_WATCH-}" ]; then
  watching=1
  case "$SEAMUX_WATCH" in *:?*) watch_branch="${SEAMUX_WATCH#*:}" ;; esac
fi
# Force-push mode (BASH_GUARD_FORCE_PUSH): block (default), leased, ask, or off.
# Unknown values fail safe to block, and a watch session always stays on block.
force_push_mode="block"
if [ "$watching" = 0 ]; then
  case "${BASH_GUARD_FORCE_PUSH-}" in
    "" | block) force_push_mode="block" ;;
    leased | ask | off) force_push_mode="$BASH_GUARD_FORCE_PUSH" ;;
    *) force_push_mode="block" ;;
  esac
fi
# SEAMUX_WATCH_PR=<owner>/<repo>#<n>, which startWatch sets beside it, names
# the PR. With it set, a comment or a reply goes only to that PR in that repo,
# and a rerun only to that repo (watch_path_ok, watch_gh_ok). A value that
# cannot be read refuses every one of them. A watch started without it keeps
# the rule it was started with: any repo, any PR.
watch_pr_set=0
watch_pr_repo=""
watch_pr_num=""
if [ "$watching" = 1 ] && [ -n "${SEAMUX_WATCH_PR-}" ]; then
  watch_pr_set=1
  if [[ "$SEAMUX_WATCH_PR" =~ ^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#0*([0-9]+)$ ]]; then
    watch_pr_repo="${BASH_REMATCH[1]}"
    watch_pr_num="${BASH_REMATCH[2]}"
  fi
fi

# watch_push_ok ARGS: the words after `git push` land only on watch_branch
# at origin. A plain push: no option but -u, -q, -v (and their long names)
# and --progress, at most a remote, which is origin, and one refspec, which
# is a branch, src:branch or HEAD:branch (refs/heads/ allowed), never
# +refspec or :branch. With no refspec, or HEAD alone, the branch is read
# from the payload's cwd, and only when the push is the whole command.
# Quoting, expansion and redirection other than 2>&1 or >/dev/null mean it
# cannot be read: refused. (git's own options before push are refused by
# watch_segment.)
watch_push_ok() {
  local a="$1" w words n=0 remote="" refspec="" dest="" ok=1
  # Redirections to /dev/null or between stdout and stderr are taken off,
  # the way bash reads them: a digit is a file descriptor only as a word of
  # its own, so `dev/w1>/dev/null` pushes dev/w1 and keeps its 1. The
  # command splitter cuts 2>&1 at its &, leaving a bare 2> on the push.
  # Each is taken off only as a whole token, ending at a space or the end:
  # `>/dev/nullx` writes a file named nullx, and stays, so the push is
  # refused as unreadable.
  a=" $a "
  while [[ "$a" =~ ^(.*[[:space:]])[12](\>/dev/null|\>\&[12])([[:space:]].*)$ ]]; do a="${BASH_REMATCH[1]}${BASH_REMATCH[3]}"; done
  while [[ "$a" =~ ^(.*)\>/dev/null([[:space:]].*)$ ]]; do a="${BASH_REMATCH[1]} ${BASH_REMATCH[2]}"; done
  [[ "$a" =~ ^(.*[[:space:]])[12]\>[[:space:]]*$ ]] && a="${BASH_REMATCH[1]}"
  shopt -u nocasematch
  case "$a" in
    *[\"\'\$\`\\\<\>\(\)\;\&\|]*) shopt -s nocasematch; return 1 ;;
  esac
  read -r -a words <<<"$a"
  for w in "${words[@]-}"; do
    case "$w" in
      '') ;;
      -u | --set-upstream | -q | --quiet | -v | --verbose | --progress | --no-progress) ;;
      -*) shopt -s nocasematch; return 1 ;;
      *)
        n=$((n + 1))
        [ "$n" = 1 ] && remote="$w"
        [ "$n" = 2 ] && refspec="$w"
        ;;
    esac
  done
  if [ "$n" -gt 2 ] || [ -z "$watch_branch" ] || { [ -n "$remote" ] && [ "$remote" != origin ]; }; then
    shopt -s nocasematch
    return 1
  fi
  case "$refspec" in
    +* | :* | *:) shopt -s nocasematch; return 1 ;;
    *:*) dest="${refspec#*:}" ;;
    *) dest="$refspec" ;;
  esac
  dest="${dest#refs/heads/}"
  if [ -z "$refspec" ] || [ "$dest" = HEAD ]; then
    dest=""
    if [ "${#segments[@]}" = 1 ]; then
      if [ -n "$refspec" ]; then
        dest="$(git -C "${pcwd:-.}" symbolic-ref --short -q HEAD 2>/dev/null)"
      else
        w="$(git -C "${pcwd:-.}" rev-parse --abbrev-ref --symbolic-full-name '@{push}' 2>/dev/null)"
        [[ "$w" == ?*/?* ]] && dest="${w#*/}"
      fi
    fi
  fi
  [ -n "$dest" ] && [ "$dest" = "$watch_branch" ] && ok=0
  shopt -s nocasematch
  return $ok
}

# The only writes a watch makes through gh api: a rerun of a check or a
# job, and a comment or a reply on its PR. Every other write (a PUT, PATCH,
# DELETE or POST, or fields with no method, which gh sends as a POST) is
# refused, so neither the contents API, a ref, the issue that is the PR nor
# the PR itself can be changed that way; a GraphQL mutation likewise. Reads
# go through.
watch_api_ok_re='^repos/[^/[:space:]]+/[^/[:space:]]+/(check-runs/[0-9]+/rerequest|actions/runs/[0-9]+/rerun(-failed-jobs)?|actions/jobs/[0-9]+/rerun|issues/[0-9]+/comments|pulls/[0-9]+/comments(/[0-9]+/replies)?)$'

# watch_same A B: A and B are one name, case aside (GitHub's owner and repo
# names are case-blind).
watch_same() { [[ "$1" == "$2" ]]; }

# watch_gh_host_ok: gh talks to github.com, where startWatch's PR is (it
# sets SEAMUX_WATCH_PR for a github.com PR only): a GH_HOST in the
# environment other than github.com, or any in the command, is refused.
watch_gh_host_ok() {
  [ -z "${GH_HOST-}" ] || [ "$GH_HOST" = github.com ] || return 1
  case "$cmd" in *GH_HOST*) return 1 ;; esac
  return 0
}

# watch_url_ok URL: with SEAMUX_WATCH_PR set, a full API URL is github.com's
# (api.github.com), not a GHE or data-residency host with the same path.
watch_url_ok_() { [[ "$1" =~ ^(https?://)?([^/@]*@)?api\.github\.com(:443)?/ ]]; }
watch_url_ok() {
  [ "$watch_pr_set" = 1 ] || return 0
  nocase watch_url_ok_ "$1"
}

# watch_path_ok PATH: PATH (repos/..., no query) is one of the watch's own
# writes: watch_api_ok_re, and with SEAMUX_WATCH_PR set, in the PR's repo,
# and for a comment or a reply, on the PR itself. A run or a check id names
# no PR, so a rerun is held to the repo only. The repo is named outright:
# gh api's {owner}/{repo} (or :owner/:repo) is whatever repo gh resolves
# from the cwd, which a cd, GIT_DIR, the remote's URL or gh repo set-default,
# in this command or an earlier one, can change unseen, so it is refused.
watch_path_ok() {
  local repo rest
  [[ "$1" =~ $watch_api_ok_re ]] || return 1
  [ "$watch_pr_set" = 1 ] || return 0
  [ -n "$watch_pr_repo" ] || return 1
  [[ "$1" =~ ^repos/([^/]+/[^/]+)/(.*)$ ]] || return 1
  repo="${BASH_REMATCH[1]}"
  rest="${BASH_REMATCH[2]}"
  case "$repo" in
    *[{}:]*) return 1 ;;
    *) nocase watch_same "$repo" "$watch_pr_repo" || return 1 ;;
  esac
  case "$rest" in
    issues/* | pulls/*)
      [[ "$rest" =~ ^[a-z]+/0*([0-9]+)/ ]] && [ "${BASH_REMATCH[1]}" = "$watch_pr_num" ]
      ;;
    *) return 0 ;;
  esac
}

watch_api() {
  local raw="$1" s method="" m writes=0 other=0 path ok=1
  # Methods are compared with [[ == ]], which nocasematch (on here) makes
  # case-blind: get and GET are one.
  # Every method flag is read, since gh uses the last of several (f12): any
  # method but GET makes the command a write, and any but GET or POST is
  # refused. The flag starts a word, may end a cluster of short flags (-iX,
  # since X takes a value it comes last), and may be quoted as well as its value:
  # '-X' DELETE, "--method" PATCH (f10); so -X inside a field's value
  # (body="-X GET") is not taken for one.
  s="$raw"
  while [[ "$s" =~ (^|[[:space:]])[\"${q}]?(-[A-Za-z]*X|--method)[\"${q}]?[[:space:]=]*[\"${q}]?([A-Za-z]+|\$)(.*)$ ]]; do
    m="${BASH_REMATCH[3]}"
    s="${BASH_REMATCH[4]}"
    method="$m"
    [[ "$m" == GET ]] && continue
    writes=1
    [[ "$m" == POST ]] || other=1
  done
  # A field is a write whatever its spelling: -f or -F alone, with the value
  # attached (-fref=x), or last in a cluster of short flags (-if); and
  # --field, --raw-field or --input, alone or with =; each quoted or not.
  # With a method named, fields go as that method sends them (a GET's as its
  # query); with none, gh sends them as a POST.
  if [ -z "$method" ] && { [[ "$raw" =~ [[:space:]][\"${q}]?-[A-Za-z]*[fF] ]] || [[ "$raw" =~ [[:space:]][\"${q}]?(--field|--raw-field|--input)[\"${q}]?([[:space:]=]|$) ]]; }; then
    writes=1
  fi
  # graphql: a query reads, a mutation writes, whatever the method.
  if [[ "$raw" =~ [[:space:]][\"${q}]?/?graphql([\"${q}[:space:]]|$) ]]; then
    [[ "$raw" =~ mutation ]] && return 1
    return 0
  fi
  [ "$writes" = 1 ] || return 0
  [ "$other" = 0 ] || return 1
  # With SEAMUX_WATCH_PR set, the write goes to github.com: no other
  # --hostname, and no GH_HOST.
  if [ "$watch_pr_set" = 1 ]; then
    watch_gh_host_ok || return 1
    if [[ "$raw" =~ [[:space:]][\"${q}]?--hostname ]] &&
      ! [[ "$raw" =~ [[:space:]][\"${q}]?--hostname[\"${q}]?([[:space:]]+|=)[\"${q}]?github\.com[\"${q}]?([[:space:]]|$) ]]; then
      return 1
    fi
  fi
  # Every repos/ path the command names is one of the watch's own writes, as
  # a path or as a full API URL (nea389fcc).
  s="$raw"
  while [[ "$s" =~ [[:space:]][\"${q}]?(/?repos/[^[:space:]\"${q}?]+|https?://[^[:space:]\"${q}]+)(.*)$ ]]; do
    path="${BASH_REMATCH[1]}"
    s="${BASH_REMATCH[2]}"
    if [[ "$path" == http* ]]; then
      is_gh_url "$path" || continue
      watch_url_ok "$path" || return 1
      api_path "$path" || return 1
      path="$apath"
    fi
    path="${path#/}"
    shopt -u nocasematch
    if watch_path_ok "$path"; then ok=0; else shopt -s nocasematch; return 1; fi
    shopt -s nocasematch
  done
  return $ok
}

# ---- an HTTP client at GitHub's API (n981ec598)
#
# curl, wget, httpie (http, https) and xh reach the API gh api reaches, so in
# a watch their writes are held the same way. A command whose words can be
# read is read for its method, its data and its URLs; any other (a $( ) in
# it, a subshell, text a runner runs) is scanned as written, which can only
# refuse more. Only a URL at GitHub's API counts: api.github.com, a
# data-residency host, uploads.github.com, or a GHE host's /api/v3, /api/uploads
# or /api/graphql. A URL whose host is a variable counts when this command
# gives the variable such a value, or when its path is repos/ or graphql.
http_client_re="(^|[^[:alnum:]_.-])(curl|wget|https?|xhs?)[\"${q}]?([[:space:]]|\$)"
gh_host_re="(api|uploads)\\.github\\.com|api\\.[A-Za-z0-9-]+\\.ghe\\.com|/api/(v3|uploads)(/|\$|[^[:alnum:]_.-])|/api/graphql"
gh_var_re='\$(\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)[^/[:space:]]*/+(api/v3/+)?(repos/|graphql)'
gh_url_re='^(https?://)?([^/@]*@)?((api\.github\.com|api\.[A-Za-z0-9-]+\.ghe\.com)(:[0-9]+)?|[A-Za-z0-9.-]+(:[0-9]+)?/api/v3)/+(.*)$'
gh_gql_re='^(https?://)?([^/@]*@)?[A-Za-z0-9.-]+(:[0-9]+)?/api/graphql/?$'

# nocase COMMAND...: COMMAND with case ignored, then as it was set.
nocase() {
  local was ok
  shopt -q nocasematch; was=$?
  shopt -s nocasematch
  "$@"; ok=$?
  [ "$was" = 0 ] || shopt -u nocasematch
  return $ok
}

# is_gh_url WORD: WORD names GitHub's API (see above). Values this command
# gives a variable WORD names are read too.
local_host_re='^(https?://)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:[0-9]+)?(/|$)'
is_gh_url_() {
  local k
  [[ "$1" =~ $local_host_re ]] && return 1
  [[ "$1" =~ $gh_host_re ]] && return 0
  case "$1" in *'$'*) ;; *) return 1 ;; esac
  [[ "$1" =~ $gh_var_re ]] && return 0
  for k in "${!vnames[@]}"; do
    case "$1" in
      *"\$${vnames[k]}"* | *"\${${vnames[k]}}"*) [[ "${vvals[k]}" =~ $gh_host_re ]] && return 0 ;;
    esac
  done
  return 1
}
is_gh_url() { nocase is_gh_url_ "$1"; }

# http_target WORD: is_gh_url, or WORD is a variable that cannot be read in a
# command that names GitHub's API somewhere (a loop's list, a value with $( )).
http_cmd_names() { [[ "$cmd" =~ $gh_host_re ]]; }
http_target() {
  is_gh_url "$1" && return 0
  case "$1" in '$'*) nocase http_cmd_names ;; *) return 1 ;; esac
}

# api_path URL: sets apath to the path a full API URL names ('repos/o/r/...'
# or 'graphql'), without its query. Fails on a URL it cannot read: another
# host, or a path with an expansion, a curl glob, an escape or a dot segment.
# gh api reads its own full URLs through this too (nea389fcc).
apath=""
api_path_() {
  local u="$1" p
  apath=""
  u="${u%%[?#]*}"
  if [[ "$u" =~ $gh_gql_re ]]; then apath=graphql; return 0; fi
  [[ "$u" =~ $gh_url_re ]] || return 1
  p="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"
  case "/$p/" in *[\$\`\{\}\[\]%\\]* | */./* | */../* | *//*/*) return 1 ;; esac
  [ "$p" != graphql/ ] || p=graphql
  apath="$p"
}
api_path() { nocase api_path_ "$1"; }

# http_word WORD: sets hword to WORD with the variables this command gives
# exactly one value put in (a whole name, so $API is not $API_URL). One with
# several values, or none, stays as it is and cannot be read.
hword=""
http_word() {
  local re='^(.*)\$(\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(.*)$' pass k name val found
  hword="$1"
  for pass in 1 2 3 4 5 6 7 8; do
    [[ "$hword" =~ $re ]] || return 0
    local pre="${BASH_REMATCH[1]}" post="${BASH_REMATCH[5]}"
    name="${BASH_REMATCH[3]}${BASH_REMATCH[4]}"
    found=0
    for k in "${!vnames[@]}"; do
      [ "${vnames[k]}" = "$name" ] || continue
      if [ "$found" = 0 ]; then val="${vvals[k]}"; found=1; elif [ "${vvals[k]}" != "$val" ]; then return 0; fi
    done
    [ "$found" = 1 ] || return 0
    hword="$pre$val$post"
  done
}

# curl's long options that take a value, from curl --help all (the ones read
# for the method, the data or the URL are cases of their own).
curl_value_opts=" abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers \
connect-timeout connect-to continue-at cookie cookie-jar create-file-mode crlfile curves \
delegation dns-interface dns-ipv4-addr dns-ipv6-addr dns-servers doh-url dump-header \
egd-file engine etag-compare etag-save expect100-timeout ftp-account \
ftp-alternative-to-user ftp-method ftp-port ftp-ssl-ccc-mode happy-eyeballs-timeout-ms \
haproxy-clientip header hostpubmd5 hostpubsha256 hsts interface ipfs-gateway \
keepalive-time key key-type krb libcurl limit-rate local-port login-options mail-auth \
mail-from mail-rcpt max-filesize max-redirs max-time netrc-file noproxy oauth2-bearer \
output output-dir parallel-max pass pinnedpubkey preproxy proto proto-default proto-redir \
proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type proxy-ciphers proxy-crlfile \
proxy-header proxy-key proxy-key-type proxy-pass proxy-pinnedpubkey proxy-service-name \
proxy-tls13-ciphers proxy-tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 \
pubkey quote random-file range rate referer resolve retry retry-delay retry-max-time \
sasl-authzid service-name socks4 socks4a socks5 socks5-gssapi-service socks5-hostname \
speed-limit speed-time stderr telnet-option tftp-blksize time-cond tls-max tls13-ciphers \
tlsauthtype tlspassword tlsuser trace trace-ascii trace-config unix-socket user user-agent \
write-out "

# http_words: reads hw, the words of one client command from its client on
# (hl marks a word a variable is still in), and judges it. 0: goes through.
hw=()
hl=()
http_words() {
  local client="${hw[0]##*/}" n=${#hw[@]} i=1 w o v live ch unk=0 credit
  local data=0 put=0 get=0 next=0 opaque=0 method="" read=0 writes=0 other=0
  local bad=0 body="" urls=() seen=0 hidden=0 nostdin=0
  # take: v is the rest of a short cluster, or the next word.
  take() {
    if [ -n "$1" ]; then v="$1"; live="${hl[i-1]}"; else v="${hw[i]-}"; live="${hl[i]-0}"; i=$((i + 1)); fi
  }
  # meth NAME: one method the command names.
  meth() {
    method=1
    case "$1" in
      GET | get | HEAD | head | OPTIONS | options) [ "$credit" = 0 ] || read=1 ;;
      POST | post) writes=1 ;;
      *) other=1 ;;
    esac
  }
  # payload VALUE: data sent, kept for the GraphQL check.
  payload() {
    data=1
    body="$body $1"
    case "$1" in @*) bad=1 ;; esac
    [ "$live" = 0 ] || bad=1
  }
  while [ "$i" -lt "$n" ]; do
    w="${hw[i]}"
    live="${hl[i]}"
    i=$((i + 1))
    # After a long option this does not know, a word may be that option's
    # value: it counts as a write, never as proof of a read.
    credit=$((1 - unk))
    unk=0
    case "$client:$w" in
      *:--'$'* | *:-'$'*) opaque=1 ;;
      curl:--) ;;
      curl:--next) next=1 ;;
      curl:--req*-t*) opaque=1; i=$((i + 1)) ;;
      curl:--req*=*) meth "${w#*=}" ;;
      curl:--req*) take ""; meth "$v" ;;
      curl:--data-u*) take ""; payload "$v"; case "$v" in *@*) bad=1 ;; esac ;;
      curl:--da* | curl:--js*) take ""; payload "$v" ;;
      curl:--form-e*) ;;
      curl:--fo*) take ""; payload "$v"; bad=1 ;;
      curl:--upload-fl*) i=$((i + 1)) ;;
      curl:--up*) take ""; put=1; bad=1 ;;
      curl:--ge | curl:--get | curl:--head) [ "$credit" = 0 ] || get=1 ;;
      curl:--conf* | curl:--var* | curl:--expa*) opaque=1; i=$((i + 1)) ;;
      curl:--url) take ""; urls+=("$v") ;;
      curl:--url-query) i=$((i + 1)) ;;
      curl:--silent | curl:--show-error | curl:--location | curl:--fail | curl:--fail-with-body | \
        curl:--compressed | curl:--insecure | curl:--include | curl:--verbose | curl:--no-progress-meter | \
        curl:--globoff | curl:--ipv4 | curl:--ipv6 | curl:--http1.1 | curl:--http2) ;;
      curl:--*) case "$curl_value_opts" in *" ${w#--} "*) i=$((i + 1)) ;; *) unk=1 ;; esac ;;
      curl:-?*)
        o="${w#-}"
        while [ -n "$o" ]; do
          ch="${o:0:1}"
          o="${o:1}"
          case "$ch" in
            X) take "$o"; meth "$v"; break ;;
            d) take "$o"; payload "$v"; break ;;
            F) take "$o"; payload "$v"; bad=1; break ;;
            T) take "$o"; put=1; bad=1; break ;;
            K) take "$o"; opaque=1; break ;;
            G | I) [ "$credit" = 0 ] || get=1 ;;
            :) next=1 ;;
            '$') opaque=1; break ;;
            [AbcCDeEHmoPQrtuUwxyYz]) take "$o"; break ;;
          esac
        done
        ;;

      wget:--metal*) ;;
      wget:--me*=*) meth "${w#*=}" ;;
      wget:--me*) take ""; meth "$v" ;;
      wget:--post-f*=* | wget:--body-f*=*) data=1; bad=1 ;;
      wget:--post-f* | wget:--body-f*) take ""; data=1; bad=1 ;;
      wget:--post*=* | wget:--bo*=*) payload "${w#*=}" ;;
      wget:--post* | wget:--bo*) take ""; payload "$v" ;;
      wget:--exe*=* | wget:--conf*=* | wget:--input-f*=*) opaque=1 ;;
      wget:--exe* | wget:--conf* | wget:--input-f*) opaque=1; i=$((i + 1)) ;;
      wget:--*) ;;
      wget:-?*)
        o="${w#-}"
        while [ -n "$o" ]; do
          ch="${o:0:1}"
          o="${o:1}"
          case "$ch" in
            e | i) take "$o"; opaque=1; break ;;
            [oaBtOTwQPUlARDIX]) take "$o"; break ;;
            n) break ;;
            '$') opaque=1; break ;;
          esac
        done
        ;;

      curl:* | wget:*) urls+=("$w") ;;

      # httpie and xh: [options] [METHOD] URL [item ...]
      *:--ignore-stdin) nostdin=1 ;;
      *:--raw=*) payload "${w#*=}" ;;
      *:--raw) take ""; payload "$v" ;;
      *:--*=*) ;;
      *:--output | *:--auth | *:--auth-type | *:--style | *:--print | *:--history-print | *:--session | \
        *:--session-read-only | *:--pretty | *:--verify | *:--ssl | *:--cert | *:--cert-key | *:--timeout | \
        *:--max-redirects | *:--proxy | *:--default-scheme | *:--response-charset | *:--response-mime | \
        *:--format-options | *:--boundary | *:--bearer) i=$((i + 1)) ;;
      *:--*) ;;
      *:-?*)
        o="${w#-}"
        while [ -n "$o" ]; do
          ch="${o:0:1}"
          o="${o:1}"
          case "$ch" in
            I) nostdin=1 ;;
            [oaAspP]) take "$o"; break ;;
          esac
        done
        ;;
      *:'<'*) data=1; bad=1 ;;
      *)
        if [ "$seen" = 0 ]; then
          if [[ "$w" =~ ^[A-Za-z]+$ ]]; then meth "$w"
          elif [ "$live" = 1 ] && ! is_gh_url "$w"; then hidden=1
          else seen=1; urls+=("$w"); [ "$hidden" = 0 ] || other=1
          fi
        else
          case "$w" in '$'*) opaque=1; continue ;; esac
          [[ "$w" =~ ^[^=:@]*(==|:=|=|:|@) ]] || continue
          case "${BASH_REMATCH[1]}:$w" in
            # A query or a header sends nothing, unless an escape hides the
            # separator httpie would split at.
            ==:* | ::*) [[ "$w" != *\\* ]] || { data=1; bad=1; } ;;
            @:* | *=@*) data=1; bad=1 ;;
            *) payload "${w#*=}" ;;
          esac
        fi
        ;;
    esac
  done

  local u any=0 plain=0 vague=0
  for u in "${urls[@]-}"; do
    [ -n "$u" ] || continue
    is_gh_url "$u" && plain=1
    http_target "$u" && any=1
    case "$u" in '$'*) is_gh_url "$u" || vague=1 ;; esac
  done
  # $OPTS beside a GitHub URL may hold the method or the data: it cannot be
  # read as a read.
  [ "$plain$vague" != 11 ] || return 1
  if [ "$any" = 0 ]; then
    # Options read from elsewhere may hold the URL; with GitHub's API named
    # anywhere in the command, that cannot be read.
    [ "$opaque" = 1 ] || return 0
    for u in "${hw[@]}"; do is_gh_url "$u" && return 1; done
    return 0
  fi
  [ "$opaque" = 0 ] || return 1
  case "$client" in
    curl)
      [ "$next" = 0 ] || { get=0; read=0; }
      [ "$data" = 0 ] || [ "$read" = 1 ] || { [ "$get" = 1 ] && [ -z "$method" ]; } || writes=1
      if [ "$put" = 1 ]; then
        if [ -n "$method" ]; then [ "$read" = 1 ] || writes=1; else other=1; fi
      fi
      ;;
    wget) [ "$data" = 0 ] || writes=1 ;;
    *)
      # With a pipe or a redirection into it and no method, httpie and xh
      # send what they read as a POST.
      if [ -z "$method" ] && [ "$nostdin" = 0 ] && nocase http_piped; then data=1; bad=1; fi
      [ "$data" = 0 ] || writes=1
      ;;
  esac
  [ "$other" = 0 ] || return 1
  [ "$writes" = 1 ] || return 0
  for u in "${urls[@]}"; do
    http_target "$u" || continue
    api_path "$u" || return 1
    if [ "$apath" = graphql ]; then
      # A query reads: its text is on the command line and names no mutation.
      [ "$bad" = 0 ] && [ -n "$body" ] || return 1
      case "$body" in *\\u*) return 1 ;; esac
      nocase http_mutates "$body" && return 1
    else
      watch_url_ok "$u" && watch_path_ok "$apath" || return 1
    fi
  done
  return 0
}
http_mutates() { [[ "$1" == *mutation* ]]; }
http_piped_re="(^|[^|])\\|&?[[:space:]]*([^;&|]*[^[:alnum:]_.-])?(https?|xhs?)[[:space:]]"
http_piped() { [[ "$code" =~ $http_piped_re ]]; }

# http_scan TEXT: the same on text whose words cannot be read. Any method but
# GET or HEAD, any data and any option read from elsewhere is a write, and a
# write goes through only when every API URL in the text is one the watch may
# write to; a GraphQL call that sends anything is refused.
http_url_word_re="([^[:space:]\"${q}()=]*(github\\.com|ghe\\.com|/api/|\\\$)[^[:space:]\"${q}();]*)(.*)\$"
http_scan() {
  local s="$1" m u writes=0 found=0 sp="[[:space:]\"${q}]"
  nocase http_scan_names "$1" || return 0
  while [[ "$s" =~ (^|$sp)(-[A-Za-z]*X|--req[a-z]*|--me[a-z]*)[\"${q}]?[[:space:]=]*[\"${q}]?([A-Za-z]+|\$)(.*)$ ]]; do
    m="${BASH_REMATCH[3]}"
    s="${BASH_REMATCH[4]}"
    case "$m" in
      GET | get | HEAD | head) ;;
      POST | post) writes=1 ;;
      *) return 1 ;;
    esac
  done
  [[ "$1" =~ ${sp}(PUT|PATCH|DELETE|put|patch|delete)($sp|$) ]] && return 1
  [[ "$1" =~ ${sp}(-K|--req[a-z]*-t|--conf|--var|--exp|--exe|--input-f|--up|-[A-Za-z]*T) ]] && return 1
  [[ "$1" =~ ${sp}(POST|post)($sp|$) ]] && writes=1
  [[ "$1" =~ ${sp}(-[A-Za-z]*[dF]|--da|--js|--fo|--post|--bo|--raw) ]] && writes=1
  # httpie's and xh's items and stdin.
  if [[ "$1" =~ (^|[^[:alnum:]_.-])(https?|xhs?)[\"${q}]?[[:space:]] ]]; then
    { [[ "$1" =~ [[:space:]][\"${q}]?[][A-Za-z0-9_.-]+(:?=[^=]|@) ]] || [[ "$1" == *'<'* ]] || nocase http_piped; } && writes=1
  fi
  [ "$writes" = 1 ] || return 0
  s="$1"
  while [[ "$s" =~ $http_url_word_re ]]; do
    u="${BASH_REMATCH[1]}"
    s="${BASH_REMATCH[3]}"
    is_gh_url "$u" || continue
    found=1
    api_path "$u" && watch_url_ok "$u" && watch_path_ok "$apath" || return 1
  done
  [ "$found" = 1 ]
}
# A variable may reach the API through another (A=https://api.github.com;
# B=$A/repos), so any variable counts once one of this command's values does.
http_scan_names() {
  local k
  is_gh_url_ "$1" && return 0
  case "$1" in *'$'*) ;; *) return 1 ;; esac
  for k in "${!vvals[@]}"; do [[ "${vvals[k]}" =~ $gh_host_re ]] && return 0; done
  [[ "$cmd" =~ $gh_host_re ]]
}

http_paren_re='^[[:space:]]*(([A-Za-z_][A-Za-z0-9_]*=)?("?\$)?\()([^()|;&]*)(\)"?)?[[:space:]]*$'

# watch_http SEGMENT RAW: whether a watch may run this HTTP client command.
# $(gh auth token) and a backtick of it only read a token, so they do not
# stop the words from being read.
watch_http() {
  local ok
  shopt -u nocasematch
  watch_http_ "$1" "$2"
  ok=$?
  shopt -s nocasematch
  return $ok
}
watch_http_() {
  local raw="$2" k n at=-1 count=0 cw=() cl=() w parts
  nocase http_scan_names "$raw" || return 0
  if [ "${#raw}" -le 4000 ]; then
    raw="${raw//\$(gh auth token)/TOKEN}"
    raw="${raw//\`gh auth token\`/TOKEN}"
    # One client alone in ( ), $( ) or "$( )", assigned or not, is read without
    # them; with a paren, a pipe or a separator left in it, it is scanned.
    [[ "$raw" =~ $http_paren_re ]] && raw="${BASH_REMATCH[4]}"
    if shwords "$raw"; then
      n=${#sw[@]}
      k=0
      while [ "$k" -lt "$n" ]; do
        case "${sw[k]##*/}" in
          curl | wget | http | https | xh | xhs) [ "$count" = 0 ] && at=$k; count=$((count + 1)) ;;
        esac
        k=$((k + 1))
      done
      if [ "$count" = 1 ]; then
        hw=()
        hl=()
        k=$at
        while [ "$k" -lt "$n" ]; do
          w="${sw[k]}"
          if [ "${swl[k]}" = 1 ]; then
            http_word "$w"
            # An unquoted $OPTS splits into its words.
            if [[ "$hword" == -*[[:space:]]* ]] && [[ "$w" =~ ^\$(\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$ ]]; then
              read -r -a parts <<<"$hword"
              for w in "${parts[@]}"; do
                hw+=("$w")
                case "$w" in *'$'*) hl+=(1) ;; *) hl+=(0) ;; esac
              done
            else
              hw+=("$hword")
              case "$hword" in *'$'*) hl+=(1) ;; *) hl+=(0) ;; esac
            fi
          else
            hw+=("$w")
            hl+=(0)
          fi
          k=$((k + 1))
        done
        http_words
        return
      fi
    fi
  fi
  http_scan "$1"
}

# watch_from_ref checkout|restore ARGS: whether ARGS take a file from a ref
# other than HEAD. For checkout, any word before a lone -- that is not an
# option (git checkout origin/main -- src/a.js); for restore, the ref
# --source or -s names (any prefix git takes: --so, --sou). Words are read
# with read -a, which expands no glob; -s is matched case-blind off, since
# -S is restore's --staged.
watch_from_ref() {
  local ref="" w words=() found=1
  if [ "$1" = checkout ]; then
    [[ "$2" =~ ^(.*)[[:space:]]--([[:space:]]|$) ]] || return 1
    read -r -a words <<< "${BASH_REMATCH[1]}"
    # bash 3.2 under set -u calls an empty array's expansion unbound.
    [ "${#words[@]}" -gt 0 ] || return 1
    for w in "${words[@]}"; do
      w="${w//[\"${q}]/}"
      case "$w" in -*|"") continue ;; esac
      [[ "$w" == HEAD ]] && continue
      return 0
    done
    return 1
  fi
  shopt -u nocasematch
  if [[ "$2" =~ [[:space:]](--so[a-z]*|-s)[[:space:]=]*[\"${q}]?([^[:space:]\"${q}]+) ]]; then
    ref="${BASH_REMATCH[2]}"
    [ "$ref" != HEAD ] && found=0
  fi
  shopt -s nocasematch
  return $found
}

# watch_word WORD: sets wword to WORD with one pair of quotes around it taken
# off, or fails when it cannot be read: an expansion, a backtick, a quote
# left inside, a glob.
wword=""
watch_word() {
  local w="$1"
  case "$w" in \"*\" | "$q"*"$q") w="${w:1:${#w}-2}" ;; esac
  case "$w" in '' | *[\"\$\`\\*?\[]* | *"$q"*) return 1 ;; esac
  wword="$w"
}

# watch_gh_repo VALUE: a -R/--repo value, [HOST/]OWNER/REPO, that is the PR's.
watch_gh_repo() {
  watch_word "$1" || return 1
  [ -n "$watch_pr_repo" ] || return 1
  wword="${wword#https://}"
  wword="${wword#github.com/}"
  nocase watch_same "$wword" "$watch_pr_repo"
}

# watch_more: v, a flag's value, with the words after it up to the one that
# closes its double quote: a quoted value holding $( ) is not squashed, so it
# spans words (--body "$(cat f)"). Uses watch_gh_ok's words, n and i.
watch_more() {
  local x="${v//[^\"]/}"
  while [ $((${#x} % 2)) = 1 ] && [ "$i" -lt "$n" ]; do
    v="$v ${words[i]}"
    i=$((i + 1))
    x="${v//[^\"]/}"
  done
}

# watch_gh_ok ARGS: ARGS are the words after a gh (squashed). When they run
# `gh pr comment`, `gh pr review` or `gh issue comment`, whether it lands on
# the watch's PR; any other gh command passes. The words are read the way
# gh's parser reads them: the first plain word is the group (pr, issue, in
# quotes too) and the next the command, with flags anywhere (gh pr -R o/r
# comment), and -b, -F and -R take a value, attached (-R=o/r, -Ro/r), next,
# or last in a cluster (-wR o/r). The PR's repo is named outright, by
# -R/--repo or the PR's URL: the repo gh would take from the cwd can be
# changed unseen (see watch_path_ok). At most one PR is named: its number
# (#n too) or its URL; a branch could name another PR (a fork's, from the
# same branch name). Run by xargs, which adds words from its input (a PR or
# a -R), it is refused.
watch_gh_ok() {
  local kind="" stage=0 words=() w v c n i=0 j named=0 url=0 repo=0 flags=1
  # Every line: a value may span several, with the PR named after it.
  read -r -a words <<<"${1//$NL/ }"
  n=${#words[@]}
  # The ) or ` that ends a ( ), $( ) or backtick the command is in sticks to
  # its last word (x=$(gh pr comment 21 -R o/r)): taken off a word with no (.
  j=0
  while [ "$j" -lt "$n" ]; do
    w="${words[j]}"
    case "$w" in *'('*) ;; *[\)\`]) while [[ "$w" == *[\)\`] ]]; do w="${w%?}"; done; words[j]="$w" ;; esac
    j=$((j + 1))
  done
  while [ "$i" -lt "$n" ]; do
    w="${words[i]}"
    i=$((i + 1))
    [ -n "$w" ] || continue
    # A redirection: 2>&1, >/dev/null, or a bare > whose file is the next word.
    case "$w" in
      [0-9]'>'* | [0-9]'<'* | '>'* | '<'* | '&>'*)
        case "$w" in *'>' | *'<') i=$((i + 1)) ;; esac
        continue
        ;;
    esac
    if [ "$flags" = 1 ]; then
      case "$w" in
        --) flags=0; continue ;;
        --repo | --body | --body-file)
          v="${words[i]-}"
          i=$((i + 1))
          watch_more
          if [ "$w" = --repo ]; then watch_gh_repo "$v" || return 1; repo=1; fi
          continue
          ;;
        --repo=* | --body=* | --body-file=*)
          v="${w#*=}"
          watch_more
          if [[ "$w" == --repo=* ]]; then watch_gh_repo "$v" || return 1; repo=1; fi
          continue
          ;;
        --*) continue ;;
        -?*)
          j=1
          while [ "$j" -lt "${#w}" ]; do
            c="${w:j:1}"
            j=$((j + 1))
            case "$c" in
              b | F | R)
                v="${w:j}"
                v="${v#=}"
                if [ -z "$v" ]; then v="${words[i]-}"; i=$((i + 1)); fi
                watch_more
                if [ "$c" = R ]; then watch_gh_repo "$v" || return 1; repo=1; fi
                break
                ;;
            esac
          done
          continue
          ;;
      esac
    fi
    # The group, then the command: a word that cannot be read there could be
    # either, and is refused.
    if [ "$stage" -lt 2 ]; then
      watch_word "$w" || return 1
      case "$stage:$wword" in
        0:pr | 0:issue) kind="$wword" ;;
        1:comment | 1:review) [ "$kind:$wword" != issue:review ] || return 0 ;;
        *) return 0 ;;
      esac
      stage=$((stage + 1))
      continue
    fi
    named=$((named + 1))
    [ "$named" = 1 ] || return 1
    watch_word "$w" || return 1
    if [[ "$wword" =~ ^#?0*([0-9]+)$ ]]; then
      [ "${BASH_REMATCH[1]}" = "$watch_pr_num" ] || return 1
    elif [[ "$wword" =~ ^(https?://)?(www\.)?github\.com/([^/]+/[^/]+)/(pull|issues)/0*([0-9]+)([/?#].*)?$ ]]; then
      [ "${BASH_REMATCH[5]}" = "$watch_pr_num" ] && nocase watch_same "${BASH_REMATCH[3]}" "$watch_pr_repo" || return 1
      url=1
    else
      return 1
    fi
  done
  [ "$stage" = 2 ] || return 0
  [ -n "$watch_pr_repo" ] && [ "$watch_xargs" = 0 ] || return 1
  watch_gh_host_ok || return 1
  [ "$repo" = 1 ] || [ "$url" = 1 ]
}
watch_xargs=0
watch_gh_re="(^|[^[:alnum:]_.-])[\"${q}]?gh[\"${q}]?[[:space:]]+(.*)\$"

# watch_segment SEGMENT RAW: the watch's holds on one command. SEGMENT has
# quoted text squashed (a commit message or a comment's body is one word, so
# naming a command in it is not running it); RAW is the segment as given.
#
# A cheap test comes first (n0e6f2117): every hold below needs one of these
# words in SEGMENT, spelled out, so a line that names none is done. Only this
# function's own tests are skipped, on the text it is given: what a shell
# runs, a pipe, a value or an argument is looked at before it.
watch_segment() {
  local seg="$1"
  case "$seg" in
    *push* | *gh* | *checkout* | *restore* | *merge* | *pull* | *cherry-pick* | *rebase* | *revert* | \
      *config* | *alias* | *curl* | *wget* | *http* | *xh*) ;;
    *) return 0 ;;
  esac
  if [[ "$seg" == *push* ]] && git_args "$seg" push; then
    # git's own options before push (-C another repo, -c config) are refused.
    if ! [[ "$seg" =~ (^|[^[:alnum:]_.-])git[[:space:]]+push([[:space:]]|$) ]] || ! watch_push_ok "$args"; then
      block "a push in a watch to anything but origin's ${watch_branch:-(SEAMUX_WATCH names no branch)}"
    fi
  fi
  # A subcommand in quotes is read too: `gh pr "close"`.
  if [[ "$seg" == *gh* && "$seg" == *pr* ]] && after "$seg" "${gh_pr}[\"${q}]?(close|edit|ready)[\"${q}]?([[:space:]]|\$)"; then
    block "gh pr close, edit or ready in a watch"
  fi
  # A comment or a review on another PR or in another repo (SEAMUX_WATCH_PR):
  # each gh in the segment, with the words after it.
  if [ "$watch_pr_set" = 1 ] && [[ "$seg" == *gh* ]] && [[ "$seg" == *comment* || "$seg" == *review* ]]; then
    local ghs="$seg"
    if [[ "$seg" =~ (^|[^[:alnum:]_.-])xargs([[:space:]]|$) ]]; then watch_xargs=1; else watch_xargs=0; fi
    while [[ "$ghs" =~ $watch_gh_re ]]; do
      ghs="${BASH_REMATCH[2]}"
      watch_gh_ok "$ghs" || block "a gh pr comment, gh pr review or gh issue comment in a watch other than one on its PR, ${SEAMUX_WATCH_PR}, with the repo named (-R ${watch_pr_repo:-owner/repo})"
    done
  fi
  # watch_api reads SEGMENT, squashed like every other hold's text, so a
  # field's quoted value (-f body='reads --method PATCH now') holds no
  # separate flag or repos/ path (n2366ee04, n5b1d97f4); a command that runs
  # code (bash -c '...') stays as written and is read whole.
  if [[ "$seg" =~ (^|[^[:alnum:]_.-])gh[[:space:]]+api([[:space:]]|$) ]] && ! watch_api "$seg"; then
    block "a gh api write in a watch other than a rerun or a comment on its PR${SEAMUX_WATCH_PR:+ (${SEAMUX_WATCH_PR}, as repos/${watch_pr_repo:-owner/repo}/...)}"
  fi
  if [[ "$seg" =~ $http_client_re ]] && ! watch_http "$seg" "$2"; then
    block "a curl, wget, httpie or xh write to GitHub's API in a watch other than a rerun or a comment on its PR${SEAMUX_WATCH_PR:+ (${SEAMUX_WATCH_PR}, at https://api.github.com/repos/${watch_pr_repo:-owner/repo}/...)}"
  fi
  # One side's whole file (L13): checkout or restore --ours/--theirs, any
  # prefix git takes (--ou, --th), or the index stage numbers -2/-3; a
  # merge, pull, cherry-pick, rebase or revert that resolves every conflict
  # to one side (-s ours, -X ours/theirs); git merge-file --ours, --theirs
  # or --union; and a file checked out or restored from a ref other than
  # HEAD (git checkout <ref> -- <path>, git restore --source <ref>). A
  # checkout of <ref> <path> with no -- reads like a branch switch, and is
  # not caught here.
  if [[ "$seg" == *checkout* || "$seg" == *restore* ]] && { git_args "$seg" checkout || git_args "$seg" restore; } && has "$args" '--ou[a-z]*|--th[a-z]*|-2|-3'; then
    block "git checkout/restore --ours or --theirs in a watch (L13: resolve each hunk by hand)"
  fi
  if [[ "$seg" == *merge* || "$seg" == *pull* || "$seg" == *cherry-pick* || "$seg" == *rebase* || "$seg" == *revert* ]] &&
    git_args "$seg" 'merge|pull|cherry-pick|rebase|revert' &&
    [[ "$args" =~ (-X|--strategy-option)[[:space:]=]*[\"${q}]?(ours|theirs)|(-s|--strategy)[[:space:]=]*[\"${q}]?ours ]]; then
    block "a merge taking one side of every conflict in a watch (L13: resolve each hunk by hand)"
  fi
  if [[ "$seg" == *merge-file* ]] && git_args "$seg" merge-file && has "$args" '--ou[a-z]*|--t[a-z]*|--u[a-z]*'; then
    block "git merge-file --ours, --theirs or --union in a watch (L13: resolve each hunk by hand)"
  fi
  if [[ "$seg" == *checkout* ]] && git_args "$seg" checkout && watch_from_ref checkout "$args"; then
    block "git checkout of a file from another ref in a watch (L13: resolve each hunk by hand)"
  fi
  if [[ "$seg" == *restore* ]] && git_args "$seg" restore && watch_from_ref restore "$args"; then
    block "git restore --source of another ref in a watch (L13: resolve each hunk by hand)"
  fi
  # An alias would hide a merge, an approval or a force-push from the checks
  # above: gh alias set or import, git config alias.*, and git -c alias.*,
  # their words quoted or not.
  [[ "$seg" == *alias* ]] || return 0
  if [[ "$seg" =~ (^|[^[:alnum:]_.-])gh[[:space:]]+alias[[:space:]]+[\"${q}]?(set|import)[\"${q}]?([[:space:]]|$) ]] ||
    { git_args "$seg" config && [[ "$args" =~ [[:space:]][\"${q}]?alias\. ]]; } ||
    [[ "$seg" =~ (^|[^[:alnum:]_.-])git[[:space:]]+(.*[[:space:]])?-c[[:space:]]*[\"${q}]?alias\. ]]; then
    block "setting an alias in a watch"
  fi
}

# Case-insensitive by default, as the guard always was: SQL needs it, and on
# macOS's case-insensitive disk `RM` and `GIT` run rm and git. The two checks
# above where a flag's case changes its meaning turn it off for themselves.
shopt -s nocasematch

# ---------------------------------------------------------------- text a shell runs
#
# In a watch, text that sh -c (bash, zsh, dash, ksh), eval or watch(1) runs is
# checked as the command it runs (nc1aa85c3): its words are read with quotes
# and backslash escapes resolved, the way the shell reads them, and the text
# goes through every check again, three levels deep. So `bash -c
# gh\ api\ -X\ PATCH ...` and spliced quotes are the PATCH they run, and a
# comment through bash -c may name -X PATCH in its body. A variable such a
# shell runs is read as the value the same command gives it, the words after
# a -c text as its arguments, and a pipe into a shell, or xargs running one,
# as what echo or printf writes into it. Text holding $( ), a backtick or
# $'...', or nested deeper, is read as written, as are a heredoc's body,
# python, node -e and the other runners.

# A segment whose command word (past assignments and env, command, exec,
# nohup, time) is a shell, eval, watch or xargs: only these are read word by
# word, so a line that merely names sh costs nothing more.
shell_cmd_re="^[[:space:]]*(([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*|env|command|exec|nohup|time|builtin)[[:space:]]+)*[\"${q}]?([^[:space:]\"${q}]*/)?(eval|watch|xargs|(ba|z|da|k)?sh)[\"${q}]?([[:space:]]|$)"
echo_cmd_re="^[[:space:]]*(([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*|env|command|builtin)[[:space:]]+)*[\"${q}]?([^[:space:]\"${q}]*/)?(echo|printf)[\"${q}]?([[:space:]]|$)"

# shwords TEXT: sets sw to TEXT's shell words, quotes and backslash escapes
# resolved and nothing expanded ($c stays $c). Returns 1 on an unclosed
# quote, $'...', or $( ) or a backtick outside single quotes: code the shell
# would run first. swl holds 1 for each word a live $ is in, else 0.
sw=()
swl=()
shwords() {
  local s="$1" i=0 n=${#1} c x w="" inw=0 st="" lv=0
  sw=()
  swl=()
  while [ "$i" -lt "$n" ]; do
    c="${s:i:1}"
    if [ "$st" = "$q" ]; then
      if [ "$c" = "$q" ]; then st=""; else w="$w$c"; fi
    elif [ "$st" = '"' ]; then
      case "$c" in
        '"') st="" ;;
        \\)
          x="${s:i+1:1}"
          case "$x" in
            '"' | \\ | '$' | '`') w="$w$x"; i=$((i + 1)) ;;
            "$NL") i=$((i + 1)) ;;
            *) w="$w$c" ;;
          esac
          ;;
        '`') return 1 ;;
        '$') [ "${s:i+1:1}" != "(" ] || return 1; w="$w$c"; lv=1 ;;
        *) w="$w$c" ;;
      esac
    else
      case "$c" in
        ' ' | $'\t' | "$NL") [ "$inw" = 0 ] || { sw+=("$w"); swl+=("$lv"); }; w=""; inw=0; lv=0 ;;
        "$q") st="$q"; inw=1 ;;
        '"') st='"'; inw=1 ;;
        \\) i=$((i + 1)); x="${s:i:1}"; [ "$x" = "$NL" ] || { w="$w$x"; inw=1; } ;;
        '`') return 1 ;;
        '$')
          case "${s:i+1:1}" in '(' | "$q") return 1 ;; esac
          w="$w$c"; inw=1; lv=1
          ;;
        *) w="$w$c"; inw=1 ;;
      esac
    fi
    i=$((i + 1))
  done
  [ -z "$st" ] || return 1
  [ "$inw" = 0 ] || { sw+=("$w"); swl+=("$lv"); }
  return 0
}

# The values this command gives its variables (c='...'; eval "$c"), read
# once from its segments, in a watch.
vnames=()
vvals=()
read_assignments() {
  local s w
  for s in "${segments[@]-}"; do
    [[ "$s" =~ ^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*= ]] || continue
    shwords "$s" || continue
    [ "${#sw[@]}" -gt 0 ] || continue
    for w in "${sw[@]}"; do
      [ "$w" = export ] && continue
      [[ "$w" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || break
      vnames+=("${BASH_REMATCH[1]}")
      vvals+=("${BASH_REMATCH[2]}")
    done
  done
}

# first_cmd: the index in sw of the command word, past assignments and the
# wrappers that run the next word (env, command, exec, nohup, time).
first_cmd() {
  local i=0
  while [ "$i" -lt "${#sw[@]}" ]; do
    if [[ "${sw[i]}" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then i=$((i + 1)); continue; fi
    case "${sw[i]}" in env | command | exec | nohup | time | builtin) i=$((i + 1)); continue ;; esac
    break
  done
  fc=$i
}

# unread TEXT: TEXT holds what the guard does not read as the shell would:
# $( ), a backtick, $'...', or a comment with a quote or a backslash in it,
# which the shell skips and quote matching would not. It is read as written.
unread_re="(^|[[:space:];&|()])#[^${NL}]*[\"${q}\\\\]"
unread() {
  case "$1" in *'$('* | *'`'* | *"\$$q"*) return 0 ;; esac
  [[ "$1" =~ $unread_re ]]
}

# quoted_word WORD LIVE: sets qword to WORD spelled as one shell word: bare
# when it needs no quotes, so `git "$@"` with push reads as git push. LIVE 1
# means a variable is still in WORD, and it stays one.
qword=""
live_word_re='^[A-Za-z0-9_./:=@%+,^${}-]+$'
quoted_word() {
  local w="$1"
  if [[ "$w" =~ ^[A-Za-z0-9_./:=@%+,^-]+$ ]]; then
    qword="$w"
  elif [ "$2" = 1 ]; then
    if [[ "$w" =~ $live_word_re ]]; then
      qword="$w"
    else
      w="${w//\\/\\\\}"
      qword="\"${w//\"/\\\"}\""
    fi
  else
    qword="$q${w//$q/$q\"$q\"$q}$q"
  fi
}

# put_args TEXT: sets put to TEXT with the shell's arguments put in (pa, $0
# first; pl 1 for one a variable is in): $1, ${1}, $@ and $* as the shell
# would, a word each inside double quotes, split at spaces outside them,
# and left alone in single quotes. Returns 1 when TEXT uses them in a form
# this cannot put in: shift, set --, a for loop over them, ${@:2}, ${1%x}.
pa=()
pl=()
put=""
args_re='\$(\{!?)?[0-9@*]|\$\{!|BASH_ARGV'
args_at='(^|[;&|({]|(^|[[:space:]])(then|do|else))[[:space:]]*'
args_for_re="${args_at}for[[:space:]]+[A-Za-z_][A-Za-z0-9_]*[[:space:]]*(;|do([[:space:]]|\$))"
args_odd_re="\\\$\\{([0-9]+[^0-9}:=?-]|[0-9]+:[^=?-]|[@*][^}])|\\\$\\{!|BASH_ARGV|${args_at}((shift|getopts)([^[:alnum:]_.-]|\$)|set[[:space:]]+(-[[:space:]]|--|[^-+[:space:];&|]))"
# ${1:-x}, ${1-x}, ${1:=x} and ${1:?x}: the argument, or the default.
arg_default_re='^\$\{([0-9][0-9]?[0-9]?):?[-=?]([^{}]*)\}(.*)$'
arg_re='^\$(\{([0-9][0-9]?[0-9]?|[@*])\}|([0-9@*]))(.*)$'
put_args() {
  local s="$1" o="" st="" c k w v j n=${#pa[@]} sep rest nl="${NL}" ws
  local IFS=$' \t\n'
  put="$1"
  [[ "$s" =~ $args_re ]] || [[ "${s//$nl/ ; }" =~ $args_for_re ]] || return 0
  [[ "${s//$nl/ ; }" =~ $args_for_re ]] && return 1
  [[ "${s//$nl/ ; }" =~ $args_odd_re ]] && return 1
  # Longer than this is read as written only, as longer -c text is.
  [ "${#s}" -le 4000 ] || return 0
  while [ -n "$s" ]; do
    c="${s:0:1}"
    if [ "$st" = "$q" ]; then
      o="$o$c"
      [ "$c" = "$q" ] && st=""
      s="${s:1}"
      continue
    fi
    if [ "$c" = '$' ] && [ "$st" != "$q" ] && [[ "$s" =~ $arg_default_re ]]; then
      k="${BASH_REMATCH[1]}"
      if [ -n "${pa[10#$k]-}" ]; then s="\${$k}${BASH_REMATCH[3]}"; else s="${BASH_REMATCH[2]}${BASH_REMATCH[3]}"; fi
      continue
    fi
    case "$c" in
      # A comment's quotes are no quotes.
      '#')
        if [ -z "$st" ] && [[ "${o: -1}" == [[:space:]\;\&\|\(\)] || -z "$o" ]]; then
          v="${s%%"$NL"*}"
          o="$o$v"
          s="${s:${#v}}"
          continue
        fi
        ;;
      \\) o="$o${s:0:2}"; s="${s:2}"; continue ;;
      "$q") [ -n "$st" ] || st="$q" ;;
      '"')
        if [ -z "$st" ] && [[ "${s:1}" =~ $arg_default_re ]] && [ "${BASH_REMATCH[3]:0:1}" = '"' ]; then
          k="${BASH_REMATCH[1]}"
          rest="${BASH_REMATCH[3]:1}"
          v="${pa[10#$k]-}"
          if [ -n "$v" ]; then quoted_word "$v" "${pl[10#$k]-0}"; else quoted_word "${BASH_REMATCH[2]}" 1; fi
          o="$o$qword"
          s="$rest"
          continue
        fi
        # A string that is one argument, or all of them, is those words.
        if [ -z "$st" ] && [[ "${s:1}" =~ $arg_re ]] && [ "${BASH_REMATCH[4]:0:1}" = '"' ]; then
          k="${BASH_REMATCH[2]}${BASH_REMATCH[3]}"
          s="${BASH_REMATCH[4]:1}"
          case "$k" in
            @)
              sep=""
              for ((j = 1; j < n; j++)); do quoted_word "${pa[j]}" "${pl[j]}"; o="$o$sep$qword"; sep=" "; done
              ;;
            '*')
              w=""
              for ((j = 1; j < n; j++)); do w="$w${w:+ }${pa[j]}"; done
              quoted_word "$w" 0; o="$o$qword"
              ;;
            *) quoted_word "${pa[10#$k]-}" "${pl[10#$k]-0}"; o="$o$qword" ;;
          esac
          continue
        fi
        if [ -n "$st" ]; then st=""; else st='"'; fi
        ;;
      '$')
        if [[ "$s" =~ $arg_re ]]; then
          k="${BASH_REMATCH[2]}${BASH_REMATCH[3]}"
          rest="${BASH_REMATCH[4]}"
          case "$k" in
            @ | '*') ws=("${pa[@]:1}") ;;
            *) ws=("${pa[10#$k]-}") ;;
          esac
          sep=""
          for v in ${ws[@]+"${ws[@]}"}; do
            if [ -n "$st" ]; then
              v="${v//\\/\\\\}"
              o="$o$sep${v//\"/\\\"}"
              if [ "$k" = @ ]; then sep='" "'; else sep=" "; fi
            else
              set -f
              for j in $v; do quoted_word "$j" 1; o="$o$sep$qword"; sep=" "; done
              set +f
            fi
          done
          s="$rest"
          continue
        fi
        ;;
    esac
    o="$o$c"
    s="${s:1}"
  done
  put="$o"
}

# put_values: puts the values this command gives its variables into every
# text of runs_all. Every value a variable is given is checked: a text goes
# out once per value, so neither an earlier nor a later one hides another
# (necba17fb). A value can name another variable (c='$d'), so the
# substitution repeats until a pass puts nothing in, whatever order the
# assignments came in (n4563c3b9). Past 32 versions, or still naming a
# variable the command assigns after 4 passes, the command is refused
# (nb0a4dd35).
runs_all=()
put_values() {
  [ "${#vnames[@]}" -gt 0 ] || return 0
  local name seen t j k v out pass more IFS=' ' order=() len max=0
  if [ "${#vnames[@]}" -le 64 ]; then
    for name in "${vnames[@]}"; do [ "${#name}" -le "$max" ] || max=${#name}; done
    for ((len = max; len > 0; len--)); do
      for k in "${!vnames[@]}"; do [ "${#vnames[k]}" != "$len" ] || order+=("$k"); done
    done
  else
    order=("${!vnames[@]}")
  fi
  for pass in 1 2 3 4; do
    more=0
    seen=" "
    for k in "${order[@]}"; do
      name="${vnames[k]}"
      case "$seen" in *" $name "*) continue ;; esac
      seen="$seen$name "
      out=()
      for t in "${runs_all[@]}"; do
        case "$t" in
          *"\$$name"* | *"\${$name}"*) ;;
          *) out+=("$t"); continue ;;
        esac
        more=1
        for j in "${!vnames[@]}"; do
          [ "${vnames[j]}" = "$name" ] || continue
          v="${t//\$\{$name\}/${vvals[j]}}"
          out+=("${v//\$$name/${vvals[j]}}")
        done
      done
      if [ "${#out[@]}" -gt 32 ]; then
        block "a command whose variables give the text a shell runs more than 32 versions, in a watch"
        return 0
      fi
      runs_all=("${out[@]}")
    done
    [ "$more" = 1 ] || return 0
  done
  for t in "${runs_all[@]}"; do
    for name in "${vnames[@]}"; do
      case "$t" in
        *"\$$name"* | *"\${$name}"*)
          block "a command whose variables name each other more than 4 deep, in a watch"
          return 0
          ;;
      esac
    done
  done
}

# take_args FROM: sets pa and pl from sw's words from FROM on. A redirection
# among them (>log, 2> f, <( )) is no argument, but a quoted word may look
# like one, so pa2 holds them without those when there are any.
pa2=()
pl2=()
odd_args=0
redir_re='^([0-9]*|&)[<>]'
redir_alone_re='^([0-9]*|&)(<|>|>>|>[|]|<>)$'
take_args() {
  local i="$1" n=${#sw[@]} w skip=0 sub=0
  pa=()
  pl=()
  pa2=()
  pl2=()
  odd_args=0
  while [ "$i" -lt "$n" ]; do
    w="${sw[i]}"
    if [ "${swl[i]}" = 1 ]; then
      http_word "$w"
      case "$hword" in
        '' | *[!A-Za-z0-9_./:=@%+,-]*) ;;
        *) w="$hword"; sw[i]="$w"; swl[i]=0 ;;
      esac
    fi
    pa+=("$w")
    pl+=("${swl[i]}")
    if [ "$sub" = 1 ]; then
      case "$w" in *\)) sub=0 ;; esac
    elif [ "$skip" = 1 ]; then
      skip=0
    else
      case "$w" in
        [\<\>]\(*) odd_args=1; pa2+=(/dev/fd/63); pl2+=(0); case "$w" in *\)) ;; *) sub=1 ;; esac ;;
        *)
          if [[ "$w" =~ $redir_re ]]; then
            odd_args=1
            [[ "$w" =~ $redir_alone_re ]] && skip=1
          else
            pa2+=("$w")
            pl2+=("${swl[i]}")
          fi
          ;;
      esac
    fi
    i=$((i + 1))
  done
}

# with_args TEXT: sets runs_all to TEXT and, when the shell has arguments, to
# TEXT with those put in: without the words that may be redirections too when
# there are any, and without TEXT's quotes too when they cannot be followed
# (a quote in a comment, $( ), a heredoc). An argument that still holds a
# variable gets this command's values put in, and the text that names it is
# checked beside them.
with_args() {
  local plain="${1//[\"$q]/}" odd=0 w
  runs_all=("$1")
  [ "${#pa[@]}" -gt 0 ] || { args_values; return 0; }
  if unread "$1" || [[ "$1" == *'<<'* ]]; then odd=1; fi
  if ! put_args "$1"; then
    block "text given arguments it uses in a way the guard cannot put in, in a watch"
    return 0
  fi
  if [ "$put" != "$1" ] || [[ "$1" =~ $args_re ]]; then
    runs_all+=("$put")
    if [ "$odd" = 1 ] && put_args "$plain"; then runs_all+=("$put"); fi
    if [ "$odd_args" = 1 ]; then
      pa=(${pa2[@]+"${pa2[@]}"})
      pl=(${pl2[@]+"${pl2[@]}"})
      if [ "${#pa[@]}" -gt 0 ]; then
        put_args "$1" && runs_all+=("$put")
        if [ "$odd" = 1 ] && put_args "$plain"; then runs_all+=("$put"); fi
      fi
    fi
  fi
  args_values
}
args_values() {
  local base=("${runs_all[@]}") w
  put_values
  for w in ${pl[@]+"${pl[@]}"}; do
    if [ "$w" = 1 ]; then runs_all+=("${base[@]}"); return 0; fi
  done
  # A text that gives one of those variables a value of its own.
  for w in ${vnames[@]+"${vnames[@]}"}; do
    if [[ "${base[0]}" =~ (^|[^[:alnum:]_])$w= ]]; then runs_all+=("${base[@]}"); return 0; fi
  done
}

# shell_text SEG: sets runs to the text SEG has a shell run, and runs_all to
# that text, with the shell's arguments put in, and with its variables put
# in, one version per value. Returns 1 when SEG runs none, or its words
# cannot be read (shwords). shell_rest is 1 when words follow a -c text: they
# are its arguments, or when an option's value was passed over (bash -o,
# watch -n, watch -q).
runs=""
shell_rest=0
shell_text() {
  local i n w c=0 IFS=' '
  shell_rest=0
  runs=""
  runs_all=()
  [[ "$1" =~ $shell_cmd_re ]] || return 1
  [ "${#1}" -le 4000 ] || return 1
  shwords "$1" || return 1
  n=${#sw[@]}
  first_cmd
  i=$fc
  [ "$i" -lt "$n" ] || return 1
  w="${sw[i]##*/}"
  i=$((i + 1))
  pa=()
  pl=()
  case "$w" in
    eval) runs="${sw[*]:i}" ;;
    watch)
      while [ "$i" -lt "$n" ]; do
        case "${sw[i]}" in
          -n | --interval | -q | --equexit) i=$((i + 2)); shell_rest=1 ;;
          -*) i=$((i + 1)) ;;
          *) break ;;
        esac
      done
      runs="${sw[*]:i}"
      ;;
    sh | bash | zsh | dash | ksh)
      while [ "$i" -lt "$n" ]; do
        case "${sw[i]}" in
          -o | +o | -O | +O | --rcfile | --init-file) i=$((i + 2)); shell_rest=1 ;;
          --) i=$((i + 1)); break ;;
          --*) i=$((i + 1)) ;;
          -*c*) c=1; i=$((i + 1)) ;;
          -* | +*) i=$((i + 1)) ;;
          *) break ;;
        esac
      done
      [ "$c" = 1 ] && [ "$i" -lt "$n" ] || return 1
      runs="${sw[i]}"
      [ $((i + 1)) -eq "$n" ] || shell_rest=1
      take_args $((i + 1))
      ;;
    *) return 1 ;;
  esac
  with_args "$runs"
  return 0
}

# watch_checks SEGMENT RAW: the watch's holds on one command, and on the text
# it has a shell run, as the commands that text is (nc1aa85c3). Every reading
# only adds to what is refused. The segment is also read as written when
# words follow the text or an option's value was passed over, when it holds
# <( ) or >( ), which run commands of their own (n9d7c1a84), and when a
# version of the text holds what cannot be read; that version is then read
# as written too, so a value with $( ) in it is not dropped (nc90ee05c).
# A shell in ( ), { }, $( ) or a backtick or after a keyword, and one with a
# $( ) among its words, is read on top of the segment as written.
wrap_re="^[[:space:]]*([({!]|\\\$\\(|\`|[A-Za-z_][A-Za-z0-9_]*=[\"]?(\\\$\\(|\`)|(if|then|do|else|elif|while|until|time)[[:space:]])(.*)\$"
sub_re='^(.*)(\$\([^()]*\)|`[^`]*`)(.*)$'
watch_wrapped() {
  local t="$1" n=0 text texts subs=()
  while [ "$n" -lt 8 ] && [[ "$t" =~ $wrap_re ]]; do t="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"; n=$((n + 1)); done
  if [ "$n" -gt 0 ]; then
    [[ "$t" =~ ^(.*)[\)\`][\"]?[[:space:]]*$ ]] && t="${BASH_REMATCH[1]}"
  fi
  n=0
  while [ "$n" -lt 8 ] && [[ "$t" =~ $sub_re ]]; do
    t="${BASH_REMATCH[1]}X${BASH_REMATCH[3]}"
    # A shell inside the $( ) is a command of its own.
    text="${BASH_REMATCH[2]}"
    case "$text" in '$('*) text="${text:2}" ;; *) text="${text:1}" ;; esac
    subs+=("${text%?}")
    n=$((n + 1))
  done
  for text in ${subs[@]+"${subs[@]}"}; do
    if shell_seg "$text"; then check_text "$text" '' 1; fi
  done
  [ "$t" != "$1" ] && shell_text "$t" || return 0
  texts=("${runs_all[@]}")
  for text in "${texts[@]}"; do check_text "$text"; done
}

watch_checks() {
  local seg="$1" raw="$2"
  # No shell, eval, watch(1) or xargs named: there is no text to read.
  case "$raw" in
    *sh* | *eval* | *watch* | *xargs*) ;;
    *) watch_segment "$seg" "$raw"; return 0 ;;
  esac
  if [ "$sdepth" -lt 3 ] && [ "${#raw}" -le 4000 ]; then watch_wrapped "$raw"; fi
  if [ "$sdepth" -ge 3 ] || ! shell_text "$raw"; then
    watch_segment "$seg" "$raw"
    return 0
  fi
  # A copy: a nested shell_text sets runs_all again.
  local texts=("${runs_all[@]}") text whole="$shell_rest"
  [[ "$raw" != *[\<\>]\(* ]] || whole=1
  for text in "${texts[@]}"; do
    check_text "$text"
    if unread "$text"; then
      whole=1
      check_text "$text" 1
    fi
  done
  [ "$whole" = 0 ] || watch_segment "$seg" "$raw"
}

# pipe_text PREV SEG: when SEG is a shell reading its input (sh, bash, ... with
# no -c and no script) or xargs running a shell, and PREV is echo or printf,
# sets runs to what PREV writes. The guard's segments do not keep which
# separator came between, so `echo ...; sh` counts too: it can only hold more.
pipe_text() {
  local i n w IFS=' '
  runs=""
  case "$2" in *sh* | *xargs*) ;; *) return 1 ;; esac
  case "$1" in *echo* | *printf*) ;; *) return 1 ;; esac
  [[ "$2" =~ $shell_cmd_re ]] && [[ "$1" =~ $echo_cmd_re ]] || return 1
  [ "${#1}" -le 4000 ] && [ "${#2}" -le 4000 ] || return 1
  shwords "$2" || return 1
  n=${#sw[@]}
  first_cmd
  i=$fc
  [ "$i" -lt "$n" ] || return 1
  w="${sw[i]##*/}"
  i=$((i + 1))
  case "$w" in
    xargs)
      while [ "$i" -lt "$n" ]; do
        case "${sw[i]##*/}" in sh | bash | zsh | dash | ksh) break ;; esac
        i=$((i + 1))
      done
      [ "$i" -lt "$n" ] || return 1
      ;;
    sh | bash | zsh | dash | ksh)
      while [ "$i" -lt "$n" ]; do
        case "${sw[i]}" in
          -o | +o | -O | +O | --rcfile | --init-file) i=$((i + 2)) ;;
          --*) i=$((i + 1)) ;;
          -*c*) return 1 ;;
          -* | +*) i=$((i + 1)) ;;
          *) return 1 ;;
        esac
      done
      ;;
    *) return 1 ;;
  esac
  shwords "$1" || return 1
  n=${#sw[@]}
  first_cmd
  i=$fc
  [ "$i" -lt "$n" ] || return 1
  case "${sw[i]##*/}" in
    echo)
      i=$((i + 1))
      while [ "$i" -lt "$n" ]; do
        case "${sw[i]}" in -n | -e | -E | -ne | -en) i=$((i + 1)) ;; *) break ;; esac
      done
      ;;
    printf)
      i=$((i + 1))
      [ "$i" -lt "$n" ] && [ "${sw[i]}" = -v ] && i=$((i + 2))
      # With arguments after it, the format only lays them out.
      [ $((n - i)) -gt 1 ] && i=$((i + 1))
      ;;
    *) return 1 ;;
  esac
  runs="${sw[*]:i}"
  [ -n "$runs" ] || return 1
  case "$runs" in *'$('* | *'`'*) return 1 ;; esac
  return 0
}

# shell_seg SEG: SEG runs a shell, by itself or inside ( ), a keyword or $( ).
shell_seg() { [[ "$1" =~ $shell_cmd_re ]] || { { [[ "$1" =~ $wrap_re ]] || [[ "$1" == *'$('* || "$1" == *'`'* ]]; } && [[ "$1" =~ (^|[^[:alnum:]_.-])(eval|watch|(ba|z|da|k)?sh)[[:space:]] ]]; }; }

# check_segments: every check on each of segments; in a watch, also on the
# text a shell runs (check_segment) or reads from a pipe.
sdepth=0
check_segments() {
  local s prev=""
  for s in "${segments[@]-}"; do
    case "$s" in
      *rm* | *git* | *gh* | *find*) check_segment "$s" ;;
      # A GHE host's name need not hold git or gh.
      *curl* | *wget* | *http* | *xh*)
        [ "$watching" = 0 ] || ! { { [[ "$s" =~ $http_client_re ]] && http_scan_names "$s"; } || shell_seg "$s"; } || check_segment "$s"
        ;;
      *eval* | *sh* | *watch*) [ "$watching" = 0 ] || ! shell_seg "$s" || check_segment "$s" ;;
    esac
    if [ "$watching" = 1 ] && [ "$sdepth" -lt 3 ]; then
      if pipe_text "$prev" "$s"; then check_text "$runs"; fi
      var_command "$s"
    fi
    prev="$s"
    [ "$sdepth" != 0 ] || seg_idx=$((seg_idx + 1))
  done
}

# var_command SEG: a command whose own name is a variable this command gives
# a value is checked with each value put in (nae4829a2).
var_cmd_re="^[[:space:]({!]*(([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*|env|command|exec|nohup|time|builtin|sudo|if|then|do|else|elif|while|until|[!{(])[[:space:]]+)*[\"${q}]?\\\$(\\{([A-Za-z_][A-Za-z0-9_]*)\\}|([A-Za-z_][A-Za-z0-9_]*))"
var_command() {
  local k name text texts bare_name pat
  case "$1" in *'$'*) ;; *) return 0 ;; esac
  [ "${#vnames[@]}" -gt 0 ] && [ "${#1}" -le 20000 ] && [[ "$1" =~ $var_cmd_re ]] || return 0
  k=${#BASH_REMATCH[@]}
  name="${BASH_REMATCH[k-2]}${BASH_REMATCH[k-1]}"
  for k in "${!vnames[@]}"; do
    [ "${vnames[k]}" = "$name" ] || continue
    # A value in quotes is the bare word: git "push" is not read, git push is.
    text="$1"
    bare_name="\$$name"
    pat="\"\$$name\""
    text=${text//$pat/$bare_name}
    pat="\"\${$name}\""
    text=${text//$pat/$bare_name}
    runs_all=("$text")
    put_values
    texts=("${runs_all[@]}")
    for text in "${texts[@]}"; do
      if unread "$text"; then check_text "$text" 1 1; else check_text "$text" '' 1; fi
    done
    return 0
  done
}

# check_text TEXT [WRITTEN] [PART]: TEXT checked as a command of its own, one
# level down, with the values it gives its own variables known too. WRITTEN
# 1 reads its quoted text as written. PART 1 says TEXT is one command of
# several, so a push that names no branch is not taken for the whole command.
check_text() {
  # It has no place on the line, so nothing in it is measured.
  local code="$1" held=() cur="" seg_idx=-1 n="${#vnames[@]}"
  local segments=()
  [ -z "${2-}" ] || local as_written=1
  sdepth=$((sdepth + 1))
  case "$code" in
    *[\;\&\|]* | *"$NL"*) split_commands ;;
    *) segments=("$code") ;;
  esac
  [ -z "${3-}" ] || segments+=("")
  read_assignments
  check_segments
  # Its own variables go with it.
  while [ "${#vnames[@]}" -gt "$n" ]; do
    unset "vnames[${#vnames[@]}-1]"
    unset "vvals[${#vvals[@]}-1]"
  done
  sdepth=$((sdepth - 1))
}

# ---- a heredoc fed to a shell that is given arguments (n29478525)
#
# In a watch, the body of a heredoc whose command is a shell reading its
# input (sh, bash, zsh, dash or ksh with -s and arguments, or with a
# VAR=value prefix) is checked again with the arguments and the values put
# in, as written like the body itself.
hd_re="^(([^<]|<[^<])*)<<(-?)[[:space:]]*[\\\\\"${q}]?([A-Za-z_][A-Za-z0-9_.-]*)[\"${q}]?(.*)\$"
hd_redirect_re="^(.*[[:space:]])?([0-9]*|&)>(>|\\||&)?[[:space:]]*[^[:space:]<>&|;()]+(.*)\$"

# hd_last BEFORE: sets hd_cmd to the last command in what comes before <<,
# taking off the ones before it that have no quotes in them.
hd_cmd=""
hd_lead_re="^([^\"${q}\\\\;&|(\`]|${esc}|${dqs}|${sqs})*[;&|(\`]+(.*)\$"
hd_last() {
  hd_cmd="$1"
  while [[ "$hd_cmd" =~ $hd_lead_re ]]; do hd_cmd="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"; done
  while [[ "$hd_cmd" =~ $wrap_re ]]; do hd_cmd="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"; done
}

# hd_shell BEFORE AFTER: whether the command around << is a shell reading its
# script there with arguments or a VAR=value prefix; take_args then has the
# arguments, on either side of <<.
hd_shell() {
  local after="$2" i n s=0
  hd_last "$1"
  # The words after the delimiter, up to the command's end.
  if [[ "$after" =~ $seg_re ]]; then after="${BASH_REMATCH[0]}"; fi
  while [[ "$after" =~ $hd_redirect_re ]]; do after="${BASH_REMATCH[1]} ${BASH_REMATCH[4]}"; done
  [[ "$hd_cmd" =~ $shell_cmd_re ]] && [ "${#1}" -le 4000 ] && [ "${#after}" -le 4000 ] || return 1
  shwords "$hd_cmd $after" || shwords "$hd_cmd" || return 1
  n=${#sw[@]}
  first_cmd
  i=$fc
  [ "$i" -lt "$n" ] || return 1
  case "${sw[i]##*/}" in sh | bash | zsh | dash | ksh) ;; *) return 1 ;; esac
  i=$((i + 1))
  while [ "$i" -lt "$n" ]; do
    case "${sw[i]}" in
      -o | +o | -O | +O | --rcfile | --init-file) i=$((i + 2)) ;;
      --) i=$((i + 1)); break ;;
      --*) i=$((i + 1)) ;;
      -*c*) return 1 ;;
      -*s*) s=1; i=$((i + 1)) ;;
      -?* | +*) i=$((i + 1)) ;;
      *) break ;;
    esac
  done
  pa=()
  pl=()
  pa2=()
  pl2=()
  [ "$s" = 0 ] || take_args "$i"
  if [ "${#pa[@]}" -gt 0 ]; then
    # $0 is the shell's own name.
    pa=(sh "${pa[@]}")
    pl=(0 "${pl[@]}")
    pa2=(sh ${pa2[@]+"${pa2[@]}"})
    pl2=(0 ${pl2[@]+"${pl2[@]}"})
    return 0
  fi
  [[ "$hd_cmd" =~ ^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*= ]]
}

# hd_check: checks every such body of the command. What it cannot follow it
# leaves to the reading as written, which every line has had already.
hd_check() {
  local line delim="" dash="" body=() text texts before rest
  while IFS= read -r line || [ -n "$line" ]; do
    if [ -n "$delim" ]; then
      if [ "$line" = "$delim" ] || { [ -n "$dash" ] && [[ "$line" =~ ^$'\t'*"$delim"$ ]]; }; then
        hd_body
        delim=""
      else
        body[${#body[@]}]="$line"
      fi
      continue
    fi
    case "$line" in *'<<'*) ;; *) continue ;; esac
    # Each << on the line, until one is a shell's.
    before=""
    rest="$line"
    body=()
    while [[ "$rest" == *'<<'* ]]; do
      # A << that starts no heredoc (quoted, <<<) is passed over.
      if ! [[ "$rest" =~ $hd_re ]]; then
        rest="${rest#*<<}"
        before="${line%"$rest"}"
        continue
      fi
      dash="${BASH_REMATCH[3]}"
      text="$before${BASH_REMATCH[1]}"
      delim="${BASH_REMATCH[4]}"
      rest="${BASH_REMATCH[5]}"
      if hd_shell "$text" "$rest"; then break; fi
      before="${line%"$rest"}"
      delim=""
    done
  done <<<"$cmd"
  # A body the text ends in runs to its end.
  [ -z "$delim" ] || hd_body
}
hd_body() {
  local IFS=$'\n'
  text="${body[*]-}"
  IFS=$' \t\n'
  with_args "$text"
  texts=("${runs_all[@]}")
  for text in "${texts[@]}"; do
    [ "$text" = "${body[*]-}" ] || check_text "$text" 1 1
  done
}

# seg_idx is the segment's place on the line: guard_measure.sh measures a
# command only when nothing but `cd` runs ahead of it.
seg_idx=0
if [ "$watching" = 1 ]; then
  read_assignments
  check_segments
  case "$cmd" in *'<<'*) hd_check ;; esac
else
  check_segments
fi

# ---------------------------------------------------------------- whole command
#
# These look at the whole string on purpose: a pipe spans commands, and a
# bypass flag is refused even inside a heredoc or a commit message.

# bypass hooks / signing. git takes any unambiguous prefix of a long option
# (`--no-verif`); `--no-ver` alone is ambiguous with --no-verbose. A quote or
# backslash between the letters (`--no-"verify"`) is still the same flag.
# Also refused: pointing core.hooksPath anywhere for one command, setting it
# to anything but a usual hooks folder (an empty folder turns hooks off just
# as /dev/null does), husky's off switch, and turning commit signing off.
qb="[\"${q}\\\\]*"
spell() {
  local s="$1" out="" i
  for ((i = 0; i < ${#s}; i++)); do out="$out${s:i:1}$qb"; done
  printf '%s' "$out"
}
no_verify_re="$(spell '--no-veri')"
no_gpg_re="$(spell '--no-gpg')"
hookspath_one_re="-c[[:space:]]+[\"${q}]?core\\.hookspath="
# Setting a value: `core.hooksPath X` or `core.hooksPath=X`. Reading it, or
# --unset (back to .git/hooks), names no value.
hookspath_set_re="core\\.hookspath([[:space:]]+|=)[^[:space:];&|]"
hookspath_ok_re="core\\.hookspath([[:space:]]+|=)[\"${q}]?(\\./)?(\\.husky(/_)?|\\.githooks|githooks|\\.hooks|hooks|\\.git/hooks)/?[\"${q}]?([[:space:];&|]|\$)"
husky_re="(^|[^[:alnum:]_])(HUSKY=[\"${q}]?0|HUSKY_SKIP_HOOKS=[\"${q}]?(1|true))([^[:alnum:]_]|\$)"
gpgsign_re="commit\\.gpgsign[[:space:]=]+[\"${q}]?(false|no|off|0)"
if [[ "$cmd" =~ $no_verify_re || "$cmd" =~ $no_gpg_re || "$cmd" =~ $gpgsign_re ||
  "$cmd" =~ $hookspath_one_re || "$cmd" =~ $husky_re ]] ||
  { [[ "$cmd" =~ $hookspath_set_re ]] && ! [[ "$cmd" =~ $hookspath_ok_re ]]; }; then
  block "--no-verify / signing bypass"
fi

# database destruction
if [[ "$cmd" =~ (DROP[[:space:]]+(DATABASE|TABLE|SCHEMA)|TRUNCATE[[:space:]]+TABLE) ]]; then
  block "destructive SQL"
fi
if [[ "$cmd" =~ (rails|rake|bundle[[:space:]]+exec[[:space:]]+(rails|rake))[[:space:]]+db:(drop|reset|nuke)([^a-z]|$) ]]; then
  block "rails db:drop/reset"
fi

# pipe-curl-to-shell
if [[ "$cmd" =~ curl[[:space:]].*\|[[:space:]]*(sudo[[:space:]]+)?(ba)?sh ]]; then
  block "curl | sh"
fi
if [[ "$cmd" =~ wget[[:space:]].*\|[[:space:]]*(sudo[[:space:]]+)?(ba)?sh ]]; then
  block "wget | sh"
fi

# 777 perms
if [[ "$cmd" =~ chmod[[:space:]]+(-R[[:space:]]+)?777 ]]; then
  block "chmod 777"
fi

# The session allow folder is the person's: only the app writes it, on their
# click (ADR 0096). Any command naming it is refused, reading included, since
# telling a read from a write is past this guard. guard_write.sh refuses an
# Edit or Write there. The check reads `code`, the command with its data
# heredocs taken out, so a commit message (`git commit -F - <<EOF`) may name
# the folder. A command that names cmux-crew and has allow as a path word of
# its own anywhere counts too (`cd ~/.cache/cmux-crew && echo > allow/x`,
# `... && cd allow && ...`). A determined agent could still build the path
# from pieces; this stops the accident, not the attempt.
allow_dir_re="cmux-crew/+allow([/[:space:]\"${q}]|\$)"
allow_rel_re="(^|[^[:alnum:]_.-])allow([/[:space:]\"${q};&|)]|\$)"
if [[ "$code" =~ $allow_dir_re ]] || { [[ "$code" == *cmux-crew* ]] && [[ "$code" =~ $allow_rel_re ]]; }; then
  block "the session allow folder is the person's"
fi

[ "${#reasons[@]}" = 0 ] || finish_block

if [ -n "$ask_reason" ]; then
  why="bash-guard: $ask_reason: $ask_why"
  printf '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask", "permissionDecisionReason": %s}}\n' "$(json_str "$why")"
fi
exit 0
