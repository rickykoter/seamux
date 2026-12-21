# Adopting bash-guard

> In short: bash-guard is two Claude Code hooks, plain bash, no skill. They
> refuse commands that destroy work (`rm -rf ~`, force pushes, `git reset
> --hard`, hook bypasses), hold PR merges and approvals for a person, and say
> what a refused git command would have done. It needs `bash` and `git`
> (python3 is used when present). The smallest adoption is installing the
> plugin and changing nothing.

The project is called regatta, but code and some docs still say seamux: the
`seamux` command, `SEAMUX_*` variables, the `seamux` plugin marketplace, the
`~/.cache/cmux-crew` folder. Both names mean the same project.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) first. bash-guard has no SKILL.md; the README
   and [hooks/](hooks/) are the whole plugin.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree. See
   [Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).
4. Never push, publish or commit for them.
5. Keep a list of every file and setting you changed, and say so at the end.

You will hit this guard yourself. It refuses any Bash command containing
`--no-verify` or a signing bypass, even inside a heredoc or a commit message
that only names the flag. Do not route around it. Write the text with your
file tool, reword it, or ask the person to run the command.

### Ask first

1. **How strict should the force-push guard be?** Every force push is refused
   by default (`BASH_GUARD_FORCE_PUSH=block`). Set `BASH_GUARD_FORCE_PUSH` to
   `leased` (allow `--force-with-lease` to any branch other than `main`/`master`),
   `ask` (prompt via Claude Code for non-default branches), or `off` (disable
   the force-push guard outside a watch). For a per-branch allowlist under
   `block` or `ask`, `BASH_GUARD_FORCE_PUSH_BRANCHES` lets a pinned leased push
   through to branches matching a regex. Never a regex that can match `main`.
2. **Who merges PRs: people, a merge queue or bot, or the agent?** `gh pr
   merge` from Claude is held for a person. A bot or queue merging on
   GitHub's side is not a Bash call, so it needs no change. If the agent must
   merge, that is a fork (see Make your own copy).
3. **Do you use the regatta app, or a plain terminal or Claude desktop?** The
   app turns a refusal into a banner and a Dock card with Run and Copy.
   Without it, Claude gets the refusal text and the person runs the command.
4. **Does your workflow use `--no-verify`, `HUSKY=0` or unsigned commits on
   purpose?** Those checks have no setting. Such a team forks the guard or
   leaves bash-guard off.
5. **What else should an agent never run?** Cloud teardown, a migration reset,
   a deploy script. Each is a rule to add.
6. **Personal settings or the whole repo?** `~/.claude/settings.json` is
   personal. A committed `.claude/settings.json` `env` block reaches everyone.

## Pick how much to take

| Level | What it means here | What you keep from upstream |
|---|---|---|
| Use it as it is | Install the plugin. Nothing in your repo. | All rules, fixes and new checks on each pull. |
| Configure it | Set `BASH_GUARD_FORCE_PUSH` and/or `BASH_GUARD_FORCE_PUSH_BRANCHES` in a settings `env` block. | Everything. |
| Fork it | Edit `guard_bash.sh` to add or loosen a rule, add probe cases. | Merging upstream is by hand: the script is about 2900 lines. |
| Take only the idea | Write your own PreToolUse hook. | Nothing, but [guard_bash_cases.txt](hooks/guard_bash_cases.txt) is a ready list of what to refuse and what must pass. |

## Use it as it is

1. Install from the kept checkout. The script installs every plugin; the CLI
   form installs only this one:

   ```sh
   cd ~/code/seamux            # the checkout the person will keep
   ./install.sh --dry-run      # preview the whole suite first
   claude plugin marketplace add "$PWD"
   claude plugin install bash-guard@seamux
   ```

   For the whole suite, run `./install.sh` instead. Inside Claude Code,
   `/plugin marketplace add rickykoter/seamux` then `/plugin install
   bash-guard@seamux` installs the published copy.
2. Tell the person to run `/reload-plugins` (or start a new session). Slash
   commands are theirs to run.
3. Nothing else to set up. [hooks/hooks.json](hooks/hooks.json) runs the guard
   on every Bash call and on Edit, Write, MultiEdit and NotebookEdit.

Check it:

```sh
claude plugin list | grep bash-guard
```

You should see `bash-guard@seamux`, enabled. Then run
[Check it works](#check-it-works).

## Fit it to your repo

| Setting | Where | Default | Change it when |
|---|---|---|---|
| `BASH_GUARD_FORCE_PUSH` | `block`, `leased`, `ask`, or `off` in a Claude Code settings `env` block | unset (`block`): every force push refused | you restack or rebase routinely (`leased` allows `--force-with-lease` off `main`/`master`; `ask` prompts; `off` disables the force-push check) |
| `BASH_GUARD_FORCE_PUSH_BRANCHES` | extended regex in a Claude Code settings `env` block | unset: no branch-regex exception | specific branches are rewritten routinely (a deploy branch, a `dev/` prefix) under `block` or `ask` |
| Rules | `hooks/guard_bash.sh` plus cases in `hooks/guard_bash_cases.txt` | see [What it refuses](README.md#what-it-refuses) | you fork, below |

Everything else is read, never set by you: `SEAMUX_WATCH` and `SEAMUX_WATCH_PR`
(deep-plan's ship watch, which tighten the guard further),
`SEAMUX_BACKEND=tmux` and `SEAMUX_PANE_ID` (the regatta app's tmux, which
turn on the banner), `XDG_CACHE_HOME` (where the state folder is), and the
session allow file under `~/.cache/cmux-crew/allow/`, which only the app
writes on a person's click. The guard refuses commands and edits that name
that folder.

### A team that force-pushes to its own branches

Allow leased pushes under `dev/` and `feature/`, never `main`. In
`~/.claude/settings.json`, or the repo's committed `.claude/settings.json`:

```json
{
  "env": {
    "BASH_GUARD_FORCE_PUSH_BRANCHES": "(dev|feature)/.+"
  }
}
```

The regex must match the whole branch name. Only this shape passes, with a
full 40-hex sha, `origin`, and the same branch on both sides:

```text
git push --force-with-lease=dev/a:<40-hex sha> origin dev/a:dev/a
```

`-f`, `--force`, a bare lease, a `+refspec`, another remote and extra
arguments are still refused. The guard cannot check who owns a branch. Do not
use `.+` alone: it matches `main`. [restack](../restack/README.md) prints push
lines in this shape.

### A team that merges through a bot

Nothing to configure. The bot's merge never goes through the hook. Claude's
`gh pr merge` stays held, so an agent cannot merge by accident. Other `gh`
work (opening and updating PRs) is untouched, and `gh pr merge
--disable-auto` alone goes through. In the app, a person can allow one PR for
one session with **Run and allow PR `#n` this session**.

### A team that wants a rule loosened

There is no setting for rules other than the force-push settings. Fork it: see
"Loosen a rule" below.

## Make your own copy

**Where the code lives.** All in `bash-guard/hooks/`:

| File | Job |
|---|---|
| `guard_bash.sh` | the Bash hook: splits the command into simple commands, checks each, then checks the whole text |
| `guard_measure.sh` | works out what a refused git command would have done, with fixed git arguments, never running text from the command |
| `guard_write.sh` | refuses edits into the session allow folder |
| `guard_bash_cases.txt` | one case per line: `block`, `allow` or `ask`, then the command as a JSON string body |
| `guard_bash_probe.sh` | feeds each case to the guard twice, once with python3 and once with the plain-shell fallback |
| `hooks.json` | wires the hooks. Bash gets a 15 s timeout and `onFailure: block` |

**Specific to the original author or this repo.** The allow folder
`cmux-crew/allow` is the app's and crew's state folder: rename it only with
the app side, and both `guard_bash.sh` and `guard_write.sh` match the name.
The watch rules (`SEAMUX_WATCH`) are inert unless you use deep-plan's ship
watch. The refusal text ends "ask the user to run it manually"; reword it for
your process. `.claude-plugin/plugin.json` names the author, homepage and
repository: change them in a fork. The project is MIT licensed: keep the
LICENSE notice with any copy.

**Do not break these.**

- The reason strings in `held_kind` (`git push --force`, `gh pr merge`, and
  the `git reset`, `checkout`, `clean` and `branch -D` ones). They decide which
  blocks the app offers a Run button for. A new rule with a new reason is
  copy-only, which is the safe default.
- The files written when `SEAMUX_BACKEND=tmux`: `blocked-<pane>.json` and
  `held-<pane>.json` (read by the app, `app/crates/crew-core/src/held.rs`) and
  `watch-held-<slug>.jsonl` (read by deep-plan's `lib/watch.mjs`). Keep their
  fields.
- The leased-push shape, which restack's push lines match.
- macOS `/bin/bash` 3.2: no `${var,,}`, no associative arrays. A rule using
  either works on your laptop and fails on a stock Mac.

**Add a rule.** Whole-command checks sit beside "database destruction" near
the end of `guard_bash.sh`. Per-command checks live in `check_segment`, with
helpers: `git_args "$seg" push` sets `args` to the words after `git push`,
`has "$args" '--force'` tests for a whole word. A whole-command rule for
terraform, placed before the `# pipe-curl-to-shell` block:

```bash
# terraform destroy
if [[ "$cmd" =~ terraform[[:space:]]+(destroy|apply[[:space:]].*-destroy) ]]; then
  block "terraform destroy"
fi
```

Add cases for both sides in `guard_bash_cases.txt`:

```text
block terraform destroy -auto-approve
block terraform apply -destroy
allow terraform plan
allow terraform apply
```

The probe passed with these added to a scratch copy. `block` refuses with
exit 2 and the held record is copy-only.

**Loosen a rule.** Two ways, both in a fork:

- Turn a refusal into a question. `ask "<label>" "<what to weigh>"` hands the
  command to Claude Code's own permission prompt. Replacing `block "gh pr
  merge"` with `ask "gh pr merge" "merges the PR. Approve only if you want it
  merged now."` makes the merge hold a prompt (tested on a copy: exit 0 with
  `permissionDecision: "ask"`).
- Delete the check. This is a real loss of protection; put it in your list.

In both, change the matching case lines in the same edit, or the probe fails.

**How an edit goes live.** The plugin runs from the checkout. Edit, then
`/reload-plugins`. No version bump, no copy step.

**Tests.** After every change:

```sh
bash bash-guard/hooks/guard_bash_probe.sh   # ends: ok: <n> guard checks passed
python3 tools/probes.py bash-guard          # the same, as a recipe
claude plugin validate bash-guard           # manifest and hooks.json
python3 tools/scrub_check.py                # must pass before any push
```

The probe sets its own HOME and clears `SEAMUX_BACKEND` and the pane
variables, so a run inside the app never puts a held command on the Dock. If
you wrap it, keep that. [CLAUDE.md](../CLAUDE.md) lists the rest of the repo's
checks. There is no SKILL.md, so the skill lint and eval rules do not apply.

## Check it works

Test a rule by piping a PreToolUse payload to the hook. The hook only reads
the command, so nothing runs. Use a throwaway directory:

```sh
H=~/code/seamux/bash-guard/hooks/guard_bash.sh   # your checkout
try() { printf '{"cwd":"%s","tool_input":{"command":"%s"}}' "$PWD" "$1" | bash "$H"; echo "exit $?"; }
try 'git push --force origin main'
try 'gh pr merge 12 --squash'
try 'git push origin --delete old'
try 'git status'
```

Expected:

- force push: `Blocked by bash-guard: git push --force`, then `exit 2`
- merge: `Blocked by bash-guard: gh pr merge`, then `exit 2`
- remote branch delete: a JSON line with `"permissionDecision": "ask"`, `exit 0`
- `git status`: no output, `exit 0`

To test the force-push setting, set it for one call:

```sh
BASH_GUARD_FORCE_PUSH_BRANCHES='(dev|feature)/.+' try 'git push --force-with-lease=dev/a:0123456789abcdef0123456789abcdef01234567 origin dev/a:dev/a'
```

Expect `exit 0` and no output. The same line aimed at `main` still exits 2.
To see the hook-bypass refusal, read the "hook / signing bypass" section of
the cases file and run the probe: typing such a line yourself gets it refused
by the guard in your own session first.

### What the person sees

- **In the regatta app** (`SEAMUX_BACKEND=tmux`): a banner over Claude's
  prompt and a *needs you* Dock card with the command. **Run in chat** types
  it into Claude's prompt as a `!` command, **Run in ⌘J** runs it in the
  companion shell, and there are **Copy** and **Dismiss**. Run is offered only
  for a one-line git command and a held `gh pr merge`. Anything else, such as
  `curl | sh`, can only be copied, and a hook or signing bypass gets no
  banner. The app reads the command from `held-<pane>.json` at click time.
- **In a plain terminal or Claude desktop:** Claude gets the refusal text, the
  command does not run, and the person runs it themselves if they mean it.
  Under cmux, a `cmux notify` is sent too.

## Pitfalls

- **The guard refuses your own setup text.** A script or heredoc that names
  `--no-verify`, `--no-gpg-sign`, `HUSKY=0` or `commit.gpgsign=false` is
  refused even as data. Fix: write it with a file tool, or reword.
- **A loose force-push regex matches `main`.** Fix: anchor to a prefix such as
  `(dev|feature)/.+`.
- **A force push that is not the exact leased shape is still refused.** It
  needs a full 40-hex sha, remote `origin`, and the same branch on both sides.
- **No python3 means a weaker reader.** The guard falls back to plain shell
  and says so on stderr; an unreadable payload goes through with a warning.
- **The Bash hook refuses on timeout (15 s).** Fix: keep any new rule linear;
  the probe times a long heredoc.
- **A changed rule without its cases.** Fix: edit the cases file in the same
  change, both a command to refuse and a near miss to allow.
- **Running the probe in a pane with the pane variables set** puts a block on
  the person's Dock. Fix: leave `SEAMUX_BACKEND` and `SEAMUX_PANE_ID` unset.

### Limits

bash-guard stops accidents, not a determined agent. It is a discipline tool,
not a security boundary. A PreToolUse hook can be gotten around: the session
allow file is one Claude could write, and an agent that set out to could
build that path from pieces. Say so plainly; do not call it a sandbox. See
the README's [Limits](README.md#limits) and the root
[security notes](../README.md#security-notes).

## Related

- [bash-guard README](README.md): what it refuses, the held-command flow, limits.
- [guard_bash_cases.txt](hooks/guard_bash_cases.txt): what must be refused and
  what must pass.
- ADRs [0053](../docs/adr/0053-bash-guard-reports-a-block-by-writing-blocked-key-json-into-.md),
  [0094](../docs/adr/0094-a-held-command-runs-only-from-a-person-s-click-and-its-text-c.md),
  [0095](../docs/adr/0095-run-is-offered-for-git-blocks-only-other-blocks-are-copy-onl.md),
  [0096](../docs/adr/0096-a-force-push-allow-covers-one-branch-for-one-claude-session.md),
  [0097](../docs/adr/0097-keep-blocked-pane-json-for-the-banner-and-add-held-pane-json-b.md).
- [Adopting regatta](../ADOPTING.md): the root guide.
- [restack](../restack/README.md): its push lines fit the leased-push setting.
- [deep-plan](../deep-plan/SKILL.md): its ship watch sets `SEAMUX_WATCH`.
