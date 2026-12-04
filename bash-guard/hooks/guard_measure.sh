# Sourced by guard_bash.sh: what a refused git command would have done.
#
# When a command is refused for a git-discard reason or a force push, the
# guard measures it before saying so: the files a hard reset or a
# whole-tree checkout would discard, what git clean would remove, the
# commits a branch delete or a force push would lose. The measurement goes
# into the refusal Claude reads ("It would have: ...") and into the held
# record's `effect`, which the app's banner and Dock card show.
#
# What it never does: run anything from Claude's command. It runs git
# itself, with its own fixed arguments; paths and refs from the command go
# to git as arguments, never as shell source. Git's global options from the
# command (-c, --config-env, --exec-path) are never replayed, and
# core.fsmonitor is off for every call, so a repo's own config cannot start
# a program either. A command that only runs after something else on its
# line (anything but `cd <folder>`), or that uses $, backticks or quoted
# words with spaces, is not measured: what it would touch then is not on
# the line. Root and home targets are not measured: the answer is
# everything there.
#
# It is bounded: one watchdog stops the whole measurement after
# M_SECONDS, well inside the hook's 15 s timeout, and the refusal then says
# it was not measured. Runs under macOS's /bin/bash 3.2.

M_SECONDS=1.5
M_MAX=10

# What to measure: the first measurable block's kind, its segment as
# written, and its index in segments. seg_idx is the main loop's.
m_kind=""
m_seg=""
m_idx=-1
seg_idx=-1
want_measure() {
  [ -z "$m_kind" ] || return 0
  m_kind="$1"
  m_seg="$2"
  m_idx="$seg_idx"
}

# What finish_block reports (guard_bash.sh sets the defaults): effect_text,
# the lines after `Command:`, and effect_json, the held record's effect
# (JSON, or null when nothing was measured).

m_q="'"
# `cd <folder>`, the folder plain, double-quoted or single-quoted, with no
# expansion in it.
m_cd_re="^[[:space:]]*cd[[:space:]]+(\"([^\"\$\`\\\\]*)\"|${m_q}([^${m_q}]*)${m_q}|([^[:space:]\"${m_q}\$\`\\\\]+))[[:space:]]*\$"
# A quoted word with whitespace in it: read -a would split it.
m_spaced_re="\"[^\"]*[[:space:]][^\"]*\"|${m_q}[^${m_q}]*[[:space:]][^${m_q}]*${m_q}"

# m_join DIR PATH: PATH from DIR, with ~ as $HOME.
m_join() {
  case "$2" in
    "~") printf '%s' "$HOME" ;;
    "~/"*) printf '%s/%s' "$HOME" "${2#\~/}" ;;
    /*) printf '%s' "$2" ;;
    *) printf '%s/%s' "$1" "$2" ;;
  esac
}

# m_where: sets m_dir (where the command would run), m_sub (its git
# subcommand) and m_rest (the words after it), or m_why and fails.
m_dir=""
m_sub=""
m_rest=()
m_why=""
m_where() {
  local i s w words=() n g
  m_rest=()
  if [ -z "$pcwd" ]; then
    m_why="the hook was not told the session's folder"
    return 1
  fi
  # Text a shell runs (a watch checks it, check_text) has no place on the
  # line, so what runs ahead of it is not known.
  if [ "$m_idx" -lt 0 ]; then
    m_why="the command is text that a shell runs"
    return 1
  fi
  m_dir="$pcwd"
  # A cd moves the next command only when joined by && ; or a new line:
  # after || the next runs only if the cd failed, and a cd in a pipe or
  # in the background moves nothing.
  if [ "$m_idx" -gt 0 ]; then
    if [ "${#code}" -gt 4000 ]; then
      m_why="the command is too long to tell what runs ahead of it"
      return 1
    fi
    s="${code%%"$m_seg"*}"
    # A backslash-newline inside the command reads as a space in its
    # segment, so the segment is not found as written: say so rather than
    # guess what ran ahead of it.
    if [ "$s" = "$code" ]; then
      m_why="the command runs across lines"
      return 1
    fi
    s="${s//&&/}"
    case "$s" in
      *[\|\&]*)
        m_why="a cd joined by ||, | or & may not apply to the command after it"
        return 1 ;;
    esac
  fi
  i=0
  while [ "$i" -lt "$m_idx" ]; do
    s="${segments[$i]}"
    i=$((i + 1))
    [[ "$s" =~ ^[[:space:]]*$ ]] && continue
    if [[ "$s" =~ $m_cd_re ]]; then
      w="${BASH_REMATCH[2]}${BASH_REMATCH[3]}${BASH_REMATCH[4]}"
      if [ "$w" = - ]; then
        m_why="cd - goes back to a folder the hook cannot know"
        return 1
      fi
      m_dir="$(m_join "$m_dir" "$w")"
      continue
    fi
    read -r -a words <<<"$s"
    m_why="${words[0]-a command} runs first on the line, so the tree may change before this command"
    return 1
  done
  case "$m_seg" in
    *[\$\`\\\<\>\(\)\{\}]*)
      m_why="the command has expansions or redirections, so what it touches is not on the line"
      return 1 ;;
  esac
  if [[ "$m_seg" =~ $m_spaced_re ]]; then
    m_why="a quoted argument has spaces in it"
    return 1
  fi
  read -r -a words <<<"$m_seg"
  n="${#words[@]}"
  i=0
  g=-1
  while [ "$i" -lt "$n" ]; do
    w="${words[$i]//\"/}"
    w="${w//$m_q/}"
    words[$i]="$w"
    [ "$g" = -1 ] && [ "${w##*/}" = git ] && g="$i"
    i=$((i + 1))
  done
  if [ "$g" = -1 ]; then
    m_why="git is not the command here"
    return 1
  fi
  # GIT_DIR=, GIT_WORK_TREE= and the like ahead of git move it elsewhere.
  i=0
  while [ "$i" -lt "$g" ]; do
    case "${words[$i]}" in
      GIT_*=*)
        m_why="${words[$i]%%=*} points git at another repository"
        return 1 ;;
    esac
    i=$((i + 1))
  done
  # Git's own options: -C moves where it runs; the rest are skipped, never
  # replayed. One that points git at another repository is not measured,
  # and nor is a -c, which can (core.worktree, core.bare, an include).
  i=$((g + 1))
  while [ "$i" -lt "$n" ]; do
    w="${words[$i]}"
    case "$w" in
      -C) m_dir="$(m_join "$m_dir" "${words[$((i + 1))]-}")"; i=$((i + 2)) ;;
      -c | --config-env*)
        m_why="it sets git config with $w, which can point git at another tree"
        return 1 ;;
      --exec-path) i=$((i + 2)) ;;
      --git-dir* | --work-tree* | --namespace*)
        m_why="$w points git at another repository"
        return 1 ;;
      -*) i=$((i + 1)) ;;
      *) break ;;
    esac
  done
  m_sub="${words[$i]-}"
  i=$((i + 1))
  while [ "$i" -lt "$n" ]; do
    m_rest[${#m_rest[@]}]="${words[$i]}"
    i=$((i + 1))
  done
  if [ ! -d "$m_dir" ]; then
    m_why="the folder $m_dir does not exist"
    return 1
  fi
  return 0
}

# m_git ARGS: git in m_dir with the guard's own fixed options, so the
# repo's config starts no program. No fsmonitor and no signature check.
# Every filter driver any config scope defines (filter.<name>.clean,
# .smudge, .process: git-lfs's too) is set empty for the call, which git
# reads as no filter, so whatever names it (.gitattributes,
# .git/info/attributes, core.attributesFile) starts nothing; attributes
# also come from the empty tree and no attributes file, as a second fence.
# --no-ext-diff and --no-textconv on the diffs cover diff drivers, and
# --ignore-submodules keeps git out of submodules. It runs in the
# measurement's process group, so the watchdog's kill reaches it. A git
# too old for --attr-source fails, and the refusal says it was not
# measured.
m_empty_tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904
m_off=()
m_filters_off() {
  local k
  m_off=()
  while IFS= read -r k; do
    [ -n "$k" ] && m_off[${#m_off[@]}]="-c" && m_off[${#m_off[@]}]="$k="
  done <<<"$(git -C "$m_dir" config --name-only --get-regexp '^filter\..*\.(clean|smudge|process)$' </dev/null 2>/dev/null)"
}
m_git() {
  git -C "$m_dir" --attr-source="$m_empty_tree" -c core.attributesFile=/dev/null \
    -c core.fsmonitor=false -c core.untrackedCache=false -c log.showSignature=false \
    ${m_off[@]+"${m_off[@]}"} --no-optional-locks "$@" </dev/null 2>/dev/null
}

# m_specs: sets m_spec to the pathspecs a checkout or restore names: the
# whole-tree ones (`.`, `./`, `:/`, `:(top)`, `*`), every word after `--`,
# and a plain word that is no revision (a checkout's first plain word that
# git knows as a commit is its revision). None means the whole tree. They
# go to git after `--`, so none is read as an option.
m_spec=()
m_spec_why=""
m_specs() {
  local w i=0 n="${#m_rest[@]}" rev=0 dd=0
  m_spec=()
  m_spec_why=""
  while [ "$i" -lt "$n" ]; do
    w="${m_rest[$i]}"
    i=$((i + 1))
    if [ "$dd" = 1 ]; then
      m_spec[${#m_spec[@]}]="$w"
      continue
    fi
    case "$w" in
      --) dd=1 ;;
      . | ./ | ./. | :/ | ':(top)' | '*' | './*') m_spec[${#m_spec[@]}]="$w" ;;
      # Options that take the next word: restore's source, checkout's new
      # branch and conflict style.
      -s | --source | -b | -B | --orphan | --conflict) i=$((i + 1)) ;;
      # A cluster ending in one of them (-fb NAME) takes the next word too.
      -[!-]*[sbB]) i=$((i + 1)) ;;
      -*) ;;
      *)
        case "$m_sub" in
          # Before `--`, git reads a checkout's word as a revision, a file,
          # or a remote branch to start (origin/NAME for NAME). Only a word
          # that is a commit or a file here is read; any other leaves the
          # command unmeasured, since narrowing to it could say nothing is
          # lost when a branch switch loses it all.
          checkout)
            if [ "$rev" = 0 ] && m_git rev-parse --verify -q "$w^{commit}" >/dev/null; then
              rev=1
            elif [ -e "$m_dir/$w" ]; then
              m_spec[${#m_spec[@]}]="$w"
            else
              m_spec_why="$w is no commit and no file here, so what checkout does with it is not known"
              return 0
            fi ;;
          restore) m_spec[${#m_spec[@]}]="$w" ;;
        esac ;;
    esac
  done
}

# The measurers print: the summary, the note, how many more lines there
# are than shown, then up to M_MAX lines. A line `!why` instead says it
# could not be measured.
m_say() {
  printf '%s\n%s\n%s\n' "$1" "$2" "$3"
}
m_plural() {
  if [ "$1" = 1 ]; then printf '%s %s' "$1" "$2"; else printf '%s %ss' "$1" "$2"; fi
}

# m_discard MODE [REV]: what is lost for good, the uncommitted changes to
# tracked files, under the pathspecs the command names (m_specs; `.` from
# a subfolder is only that folder). MODE `all` counts staged and unstaged
# changes (a hard reset, a forced switch or checkout, a checkout from a
# revision, a restore of the index too); `unstaged` only the working
# tree's (a plain whole-tree checkout or restore). REV, for a hard reset
# to a revision, also counts the commits that leave the branch, which the
# reflog keeps for a while.
m_discard() {
  local out l rows=() n=0 stat specs=() rev="${2-}" off=0 offs=() summary note
  m_specs
  [ -z "$m_spec_why" ] || { echo "!$m_spec_why"; return; }
  specs=(${m_spec[@]+"${m_spec[@]}"})
  if [ -n "$rev" ]; then
    case "$rev" in -*) echo "!the revision is not plain"; return ;; esac
    m_git rev-parse --verify -q "$rev^{commit}" >/dev/null || { echo "!git does not know $rev"; return; }
  fi
  out="$(m_git status --porcelain --ignore-submodules=all -- ${specs[@]+"${specs[@]}"})" ||
    { echo "!git status failed here"; return; }
  while IFS= read -r l; do
    [ "${#l}" -gt 3 ] || continue
    case "$l" in '??'* | '!!'*) continue ;; esac
    [ "$1" = unstaged ] && [ "${l:1:1}" = " " ] && continue
    n=$((n + 1))
    [ "${#rows[@]}" -lt "$M_MAX" ] && rows[${#rows[@]}]="${l:0:2} ${l:3}"
  done <<<"$out"
  if [ -n "$rev" ]; then
    off="$(m_git rev-list --count HEAD --not "$rev")" || off=0
    [[ "$off" =~ ^[0-9]+$ ]] || off=0
    while IFS= read -r l; do
      [ -n "$l" ] || continue
      [ $((${#rows[@]} + ${#offs[@]})) -lt "$M_MAX" ] || break
      offs[${#offs[@]}]="off the branch: $l"
    done <<<"$(m_git log --oneline --no-decorate -n "$M_MAX" HEAD --not "$rev")"
  fi
  if [ "$n" = 0 ]; then
    summary="discard nothing uncommitted"
    note="From git status --porcelain."
  else
    if [ "$1" = unstaged ]; then
      stat="$(m_git diff --no-ext-diff --no-textconv --ignore-submodules=all --shortstat -- ${specs[@]+"${specs[@]}"})"
    else
      stat="$(m_git diff --no-ext-diff --no-textconv --ignore-submodules=all --shortstat HEAD -- ${specs[@]+"${specs[@]}"})"
    fi
    stat="${stat# }"
    summary="discard uncommitted changes in $(m_plural "$n" file)"
    note="${stat:+$stat. }Uncommitted changes are not in git, so nothing brings them back."
  fi
  if [ "$off" -gt 0 ]; then
    summary="$summary, and take $(m_plural "$off" commit) off the branch"
    note="$note Commits taken off stay in the reflog for a while."
  elif [ "$n" = 0 ]; then
    summary="discard nothing: no uncommitted changes to tracked files"
  fi
  m_say "$summary" "$note" $((n - ${#rows[@]} + off - ${#offs[@]}))
  for l in ${rows[@]+"${rows[@]}"} ${offs[@]+"${offs[@]}"}; do printf '%s\n' "$l"; done
}

# m_rev: sets m_r to the revision a reset --hard or a checkout names (the
# first word that is no option and no whole-tree pathspec, before any
# `--`), or empty.
m_r=""
m_rev() {
  local w
  m_r=""
  for w in ${m_rest[@]+"${m_rest[@]}"}; do
    case "$w" in
      --) return 0 ;;
      -* | . | ./ | ./. | :/ | ':(top)' | '*' | './*') ;;
      *) m_r="$w"; return 0 ;;
    esac
  done
}

# git clean: what git clean -n says, with only the command's -d, -x, -X
# and -e kept (never -f, -i or -q).
m_clean() {
  local flags=() paths=() w k c i=0 n="${#m_rest[@]}" out l gone=() all=0
  while [ "$i" -lt "$n" ]; do
    w="${m_rest[$i]}"
    i=$((i + 1))
    case "$w" in
      --) while [ "$i" -lt "$n" ]; do paths[${#paths[@]}]="${m_rest[$i]}"; i=$((i + 1)); done ;;
      -e | --exclude) flags[${#flags[@]}]="--exclude=${m_rest[$i]-}"; i=$((i + 1)) ;;
      --exclude=*) flags[${#flags[@]}]="$w" ;;
      --*) ;;
      # A cluster (-fdx, -fde PAT, -fdePAT), read letter by letter as git
      # does: e takes the rest of the cluster, or else the next word.
      -*)
        k="${w#-}"
        while [ -n "$k" ]; do
          c="${k:0:1}"
          k="${k:1}"
          case "$c" in
            d | x | X) flags[${#flags[@]}]="-$c" ;;
            e)
              if [ -n "$k" ]; then
                flags[${#flags[@]}]="--exclude=$k"
              else
                flags[${#flags[@]}]="--exclude=${m_rest[$i]-}"
                i=$((i + 1))
              fi
              k="" ;;
          esac
        done ;;
      *) paths[${#paths[@]}]="$w" ;;
    esac
  done
  out="$(m_git clean -n ${flags[@]+"${flags[@]}"} -- ${paths[@]+"${paths[@]}"})" ||
    { echo "!git clean -n failed here (not a git repository?)"; return; }
  while IFS= read -r l; do
    case "$l" in
      "Would remove "*)
        all=$((all + 1))
        [ "${#gone[@]}" -lt "$M_MAX" ] && gone[${#gone[@]}]="${l#Would remove }" ;;
    esac
  done <<<"$out"
  if [ "$all" = 0 ]; then
    m_say "remove nothing: no untracked files match" "From git clean -n." 0
    return
  fi
  m_say "remove $(m_plural "$all" "untracked path")" \
    "From git clean -n. Untracked files are not in git, so nothing brings them back." $((all - ${#gone[@]}))
  for l in "${gone[@]}"; do printf '%s\n' "$l"; done
}

# git branch -D: the commits on the named branches that nothing else keeps:
# no other branch, local or remote-tracking, no tag and no stash. Every
# branch the command deletes is left out of "else" together, and the total
# is one count across them, so a commit two of them share counts once.
m_branch() {
  local w names=() b total=0 lines=() l many=0 excl=() tips=() shown=0 keep
  for w in ${m_rest[@]+"${m_rest[@]}"}; do
    case "$w" in
      -r | --remotes) echo "!remote-tracking branches are not measured"; return ;;
      -*) ;;
      *) names[${#names[@]}]="$w" ;;
    esac
  done
  if [ "${#names[@]}" = 0 ]; then
    echo "!no branch is named"
    return
  fi
  [ "${#names[@]}" -gt 1 ] && many=1
  for b in "${names[@]}"; do
    excl[${#excl[@]}]="--exclude=$b"
    if m_git rev-parse --verify -q "refs/heads/$b" >/dev/null; then
      tips[${#tips[@]}]="refs/heads/$b"
    else
      [ "${#lines[@]}" -lt "$M_MAX" ] && lines[${#lines[@]}]="$b: no such branch"
    fi
  done
  keep=(--not "${excl[@]}" --branches --remotes --tags --glob=refs/stash)
  if [ "${#tips[@]}" -gt 0 ]; then
    total="$(m_git rev-list --count "${tips[@]}" "${keep[@]}")" || total=0
    [[ "$total" =~ ^[0-9]+$ ]] || total=0
    for b in "${tips[@]}"; do
      while IFS= read -r l; do
        [ -n "$l" ] || continue
        [ "${#lines[@]}" -lt "$M_MAX" ] || break
        shown=$((shown + 1))
        if [ "$many" = 1 ]; then lines[${#lines[@]}]="${b#refs/heads/}: $l"; else lines[${#lines[@]}]="$l"; fi
      done <<<"$(m_git log --oneline --no-decorate -n "$M_MAX" "$b" "${keep[@]}")"
    done
  fi
  [ "$shown" -le "$total" ] || shown="$total"
  if [ "$many" = 1 ]; then w="delete ${#names[@]} branches"; else w="delete branch ${names[0]}"; fi
  if [ "$total" = 0 ]; then
    m_say "$w: every commit on it is kept by another branch, a tag or the stash" \
      "From git rev-list: local and remote-tracking branches, tags and the stash." 0
  else
    m_say "$w: $(m_plural "$total" commit) nothing else keeps" \
      "Without the branch, only their shas find them, until git gc removes them." $((total - shown))
  fi
  for l in ${lines[@]+"${lines[@]}"}; do printf '%s\n' "$l"; done
}

# A force push: the commits on the remote branch that what is pushed lacks,
# as of the last fetch.
m_push() {
  local w pos=() i=0 n="${#m_rest[@]}" remote spec src dst up ref c l shown=0 lines=()
  while [ "$i" -lt "$n" ]; do
    w="${m_rest[$i]}"
    i=$((i + 1))
    case "$w" in
      --mirror | --all | --branches | --tags | --delete | -d)
        echo "!$w pushes more than one branch"; return ;;
      -o | --push-option | --repo | --receive-pack | --exec) i=$((i + 1)) ;;
      -*) ;;
      *) pos[${#pos[@]}]="$w" ;;
    esac
  done
  remote="${pos[0]-}"
  spec="${pos[1]-}"
  if [ "${#pos[@]}" -gt 2 ]; then
    echo "!it pushes more than one refspec"
    return
  fi
  case "$remote" in
    *:* | */*) echo "!the remote is a URL or a path, with no remote-tracking branches"; return ;;
  esac
  src=HEAD
  if [ -z "$spec" ]; then
    up="$(m_git rev-parse --abbrev-ref --symbolic-full-name '@{push}')"
    if [ -n "$up" ] && { [ -z "$remote" ] || [ "${up#"$remote/"}" != "$up" ]; }; then
      [ -n "$remote" ] || remote="${up%%/*}"
      dst="${up#"$remote/"}"
    elif [ -n "$remote" ]; then
      dst="$(m_git symbolic-ref --short -q HEAD)"
    else
      echo "!the branch has no upstream to push to"
      return
    fi
  else
    spec="${spec#+}"
    case "$spec" in
      *:*) src="${spec%%:*}"; dst="${spec#*:}" ;;
      *) src="$spec"; dst="$spec" ;;
    esac
    [ -n "$src" ] || { echo "!it deletes the remote branch"; return; }
    dst="${dst#refs/heads/}"
    [ "$dst" = HEAD ] && dst="$(m_git symbolic-ref --short -q HEAD)"
  fi
  [ -n "$remote" ] || remote=origin
  case "$src$dst" in
    -* | *..* | '') echo "!the branch it pushes to is not plain"; return ;;
  esac
  case "$dst" in -*) echo "!the branch it pushes to is not plain"; return ;; esac
  ref="refs/remotes/$remote/$dst"
  if ! m_git rev-parse --verify -q "$ref" >/dev/null; then
    m_say "force-push to $remote/$dst" \
      "No local copy of $remote/$dst, so which commits it would drop is not known: git fetch first." 0
    return
  fi
  c="$(m_git rev-list --count "$ref" --not "$src")" || { echo "!git could not compare $src with $remote/$dst"; return; }
  [[ "$c" =~ ^[0-9]+$ ]] || c=0
  while IFS= read -r l; do
    [ -n "$l" ] && lines[${#lines[@]}]="$l"
  done <<<"$(m_git log --oneline --no-decorate -n "$M_MAX" "$ref" --not "$src")"
  if [ "$c" = 0 ]; then
    m_say "force-push to $remote/$dst: drops no commits" "Commits on $remote/$dst that $src lacks, as of the last fetch." 0
  else
    m_say "force-push to $remote/$dst: drops $(m_plural "$c" commit)" \
      "Commits on $remote/$dst that $src lacks, as of the last fetch." $((c - ${#lines[@]}))
  fi
  for l in ${lines[@]+"${lines[@]}"}; do printf '%s\n' "$l"; done
}

# m_flag LONG LETTER: whether the command's words hold --LONG, or LETTER
# in a cluster of short flags (-f, -qf).
m_flag() {
  local w
  for w in ${m_rest[@]+"${m_rest[@]}"}; do
    [ "$w" = -- ] && return 1
    [ "$w" = "--$1" ] && return 0
    [[ "$w" =~ ^-[A-Za-z]+$ ]] && [[ "$w" == *"$2"* ]] && return 0
  done
  return 1
}

m_run() {
  m_filters_off
  case "$m_kind" in
    reset)
      # A hard reset to a revision takes commits off the branch too; a
      # forced switch only drops the uncommitted changes.
      m_r=""
      [ "$m_sub" = reset ] && m_rev
      m_discard all "$m_r" ;;
    checkout)
      # A forced checkout, one from a revision (it writes the index too), or
      # a restore of the index too, drops staged changes as well; a plain
      # whole-tree one only the working tree's.
      m_rev
      if { [ "$m_sub" = checkout ] && { m_flag force f || [ -n "$m_r" ]; }; } ||
        { [ "$m_sub" = restore ] && m_flag staged S; }; then
        m_discard all
      else
        m_discard unstaged
      fi ;;
    clean) m_clean ;;
    branch) m_branch ;;
    push) m_push ;;
  esac
}

# measure_effect: sets effect_text and effect_json for finish_block.
measure_effect() {
  effect_text=""
  effect_json=null
  [ -n "$m_kind" ] || return 0
  # Flags and refs are case-sensitive here (restore's -s is --source, -S
  # --staged); the checks' nocasematch comes back on before returning.
  shopt -u nocasematch
  measure_run
  shopt -s nocasematch
}

measure_run() {
  local f mpid kpid mst=0 summary note more l lines=() json what
  if ! m_where; then
    effect_text="Not measured: $m_why."
    return 0
  fi
  f="${TMPDIR:-/tmp}/bash-guard-measure.$$.$RANDOM"
  if ! (set -C; : >"$f") 2>/dev/null; then
    effect_text="Not measured: no temp file."
    return 0
  fi
  # The measurement and its watchdog hold none of the hook's pipes, so
  # Claude Code reads the refusal as soon as the guard exits. The
  # measurement starts in a process group of its own (job control on for
  # that one launch), and the watchdog kills the whole group: a TERM to
  # the subshell alone would wait, as bash holds a trap until the git
  # it is waiting on finishes.
  set -m
  m_run >"$f" 2>/dev/null </dev/null &
  mpid=$!
  set +m
  (sleep "$M_SECONDS" && kill -TERM -- "-$mpid") >/dev/null 2>&1 </dev/null &
  kpid=$!
  # The shell's own "Terminated" notices would land in the refusal.
  { wait "$mpid"; mst=$?; kill "$kpid"; wait "$kpid"; } 2>/dev/null
  { IFS= read -r summary; IFS= read -r note; IFS= read -r more
    while IFS= read -r l; do
      [ "${#lines[@]}" -lt "$M_MAX" ] && lines[${#lines[@]}]="${l:0:200}"
    done; } <"$f"
  rm -f "$f" 2>/dev/null
  # Killed by the watchdog (128 + a signal) is a timeout; any other empty
  # answer is a measurement that failed.
  if [ -z "${summary-}" ]; then
    if [ "$mst" -gt 128 ]; then
      effect_text="Not measured: it took longer than $M_SECONDS seconds."
    else
      effect_text="Not measured: the measurement failed (exit $mst)."
    fi
    return 0
  fi
  case "$summary" in
    '!'*) effect_text="Not measured: ${summary#!}."; return 0 ;;
  esac
  [[ "${more-}" =~ ^[0-9]+$ ]] || more=0
  # With several reasons refused, say which command this effect is of. It
  # starts at git (not sudo, env or a path to it), so it reads as a name.
  if [ "${#reasons[@]}" -gt 1 ]; then
    what="git $m_sub${m_rest[*]+ ${m_rest[*]}}"
    summary="$what: $summary"
  fi
  effect_text="It would have: $summary"
  json=""
  for l in ${lines[@]+"${lines[@]}"}; do
    effect_text="$effect_text
  $l"
    json="${json:+$json, }$(json_str "$l")"
  done
  [ "$more" = 0 ] || effect_text="$effect_text
  + $more more"
  [ -z "$note" ] || effect_text="$effect_text
$note"
  effect_json="{\"summary\": $(json_str "$summary"), \"lines\": [$json], \"more\": $more, \"note\": $(json_str "$note")}"
}
