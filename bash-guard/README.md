# bash-guard: refuse what destroys work, then hand it to you

Part of [seamux](../README.md). Install and setup are in the [main README](../README.md#setup).

Want it for your own repo? Send your agent to [bash-guard's adopting guide](ADOPTING.md).

> **In short**
> - **What:** refuses Bash commands that destroy work or rewrite shared history, says what a refused git command would have done, and holds PR merges and approvals for you.
> - **Use it:** nothing to invoke. It runs on every Bash and file-write tool call once the plugin is on.
> - **The rule that matters:** it stops accidents, not a determined agent. It is a discipline tool, not a security boundary.
> - **Needs:** bash (macOS's `/bin/bash` 3.2 is enough) and git; python3 when present. Works without the seamux app; the banner and Dock card are the app's extras.

[![the app tour: bash-guard holds a merge, and the Dock card shows the held command](../docs/img/film/app-tour-held-command.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/app-tour.mp4)

In the app tour (96 s, click the poster) bash-guard holds a `gh pr merge`: the workspace's card moves to *needs you* and shows the command for you to allow. In a chat pane the refusal is a card; in a terminal it is the hook's message.

A real refusal, from a throwaway repo with three uncommitted files:

```text
Blocked by bash-guard: git reset --hard
Command: git reset --hard HEAD
It would have: discard uncommitted changes in 3 files
   M app.rb
   M cart.rb
  A  notes.txt
3 files changed, 3 insertions(+). Uncommitted changes are not in git, so nothing brings them back.
If this is intentional, ask the user to run it manually.
```

Claude reads that text and the command doesn't run. The files stay as they were.

## How it works

```mermaid
flowchart LR
  A["Bash tool call"] --> B["guard_bash.sh"]
  B -->|allow| C["command runs"]
  B -->|ask| D["Claude Code's permission prompt"]
  B -->|"refuse, exit 2"| E["guard_measure.sh"]
  E --> F["refusal text to Claude"]
  E -->|"app's tmux"| G["banner and Dock card"]
  G --> H["Run in chat"]
  G --> I["Run in ⌘J"]
  G --> J["Run and allow this session"]
  G --> K["Copy"]
```

Two PreToolUse hooks, set in [hooks/hooks.json](hooks/hooks.json).
`guard_bash.sh` reads each Bash command before it runs and lets it through,
asks you in Claude Code's own permission prompt, or refuses it with exit 2.
Before a refusal, `guard_measure.sh` works out what a git command would have
done. Claude gets the refusal and is told to ask you. In a pane of the seamux
app's own tmux, you also get a banner over Claude's prompt and a *needs you*
Dock card with the same command. `guard_write.sh` covers Edit, Write,
MultiEdit and NotebookEdit, and refuses any write into the session allow
folder, `~/.cache/cmux-crew/allow/`.

## What it refuses

- `rm -r` (with or without `-f`) on the root, a home folder, the parent or
  everything (`/`, `~`, `$HOME`, `..`, `*`), and `find -delete` (or `-exec
  rm`) starting there. `find . -name '*.pyc' -delete` goes through; a bare
  `find . -delete` does not.
- Force pushes in every spelling: `--force`, `--force-with-lease`, `-f`, a
  `+refspec`, `--mirror`.
- Commands that throw work away: `git reset --hard`, `git checkout -- .` and
  `git restore` that discard changes, `git switch --discard-changes`, `git
  clean -f`, `git branch -D`.
- Hook and signing bypasses (`--no-verify`, `--no-gpg-sign`, a
  `core.hooksPath` pointed elsewhere, `HUSKY=0`, `commit.gpgsign=false`).
  These are matched in the whole command text, so a heredoc or a commit
  message that only names the flag is refused too.
- `curl | sh`, `wget | sh`, `chmod 777`, destructive SQL (`DROP TABLE`,
  `TRUNCATE TABLE` and the like) and `rails db:drop` or `db:reset`.
- Any command that names the session allow folder, reads included.

It asks instead of refusing when it can't tell what a command deletes or
closes: an `rm -r` fed by `xargs`, an `rm -r` on a bare `"$DIR"/` that an
empty variable would turn into `/`, and deleting or renaming a branch on the
remote, which closes any open PR on it.

The full list of what must be refused and what must go through is
[hooks/guard_bash_cases.txt](hooks/guard_bash_cases.txt).

## Merges and approvals are yours

In every Claude session, bash-guard holds:

- `gh pr merge` with any flags, `--auto` included. `--disable-auto` alone
  goes through, since it only stops an auto-merge.
- A merge through `gh api` or `curl`: a PUT on a pull's merge endpoint, or
  GraphQL's `mergePullRequest` or `enablePullRequestAutoMerge`, even with
  the PR, the endpoint or the query in a variable or a file.
- An approval: `gh pr review --approve` (or `-a`), or an approving review
  through the API.

A held merge can be allowed for its PR for the rest of the session (below).
An approval is only ever copied.

## What a refused git command would have done

`guard_measure.sh` measures a refused git command without running it: the
files a hard reset or a whole-tree checkout would discard (from `git
status`), what `git clean -n` lists, the commits a `git branch -D` or a force
push would lose. It runs git itself with fixed arguments and never runs text
from the command. It gives up after 1.5 seconds and the refusal then says it
wasn't measured.

It skips a command with anything but `cd <folder>` ahead of it on the line,
one with `$` expansions, backticks or quoted words with spaces, and a root
or home target. In those cases the line doesn't say what it would touch.

## In the seamux app's tmux

When the pane runs in the app's own tmux (`SEAMUX_BACKEND=tmux`), bash-guard
writes `blocked-<pane>.json` and `held-<pane>.json` into crew's state folder.
The app shows a banner over Claude's prompt and moves the workspace's Dock
card to *needs you*, with:

- **Run in chat** types the command into Claude's prompt as a `!` command.
  It runs as you and Claude sees the output. It waits for Claude's turn to
  end and for an empty prompt.
- **Run in ⌘J** runs it in the companion shell, in the folder Claude was
  refused in.
- **Run and allow `<branch>` this session**, for a force push, also lets a
  leased push to that branch through for the rest of the Claude session. For
  a held merge it reads **Run and allow PR `#n` this session**.
- **Copy** and **Dismiss**.

Run is offered only for a one-line git command (and a held `gh pr merge`),
kept whole. Everything else, such as `rm -rf ~` or `curl | sh`, can only be
copied. A hook or signing bypass, or a command that names the allow folder,
gets no banner at all. The app reads the command from `held-<pane>.json` at
the moment you click, so a page can't make it run text of its own.

Under cmux instead, a refusal sends a `cmux notify`. With neither, Claude
gets the refusal text and nothing else happens. bash-guard never calls the
app.

## Configuration

Two environment variables in your Claude Code settings' `env` block configure
the force-push check (outside a ship watch, where force pushes always stay
refused):

- `BASH_GUARD_FORCE_PUSH`: sets the force-push policy.
  - `block` (default, or unset/invalid): refuse every force push unless
    `BASH_GUARD_FORCE_PUSH_BRANCHES` or a session allow permits it.
  - `leased`: allow clean `--force-with-lease` pushes (with safe flags such as
    `--force-if-includes`, `-u`, `-q`, `-v`, `--progress`) to any branch other
    than `main` or `master`. Pushes to `main`/`master` (including `HEAD` or
    no-refspec pushes targeting them), raw `-f`/`--force`, `+refspec` and
    `--mirror` are still refused.
  - `ask`: turn force pushes to non-default branches into Claude Code's
    permission prompt instead of a hard refusal. Pushes to `main`/`master`,
    `--mirror`, or pushes whose destination branch cannot be resolved stay
    refused.
  - `off`: disable the force-push check completely (outside a ship watch).
    Other checks (such as `--no-verify` or `git push --delete`) still apply.
- `BASH_GUARD_FORCE_PUSH_BRANCHES`: an extended regex for branch names, for
  example `deploy-[0-9]+`, to always allow a pinned leased push to matching
  branches even under `block` or `ask`. Only this exact shape passes:

```text
git push --force-with-lease=<branch>:<40-hex sha> origin <ref>:<branch>
```

The lease and the destination must be the same matching branch, and the
remote must be origin. `-f`, a bare lease, a `+refspec` or extra arguments
are still refused. Unset or empty, every force push follows
`BASH_GUARD_FORCE_PUSH`.

## Limits

- **It is not a security boundary.** A determined process or agent can get
  past a PreToolUse hook. The session allow file
  (`~/.cache/cmux-crew/allow/<session>.json`) is one Claude could write:
  bash-guard refuses commands and edits that name that folder, but an agent
  that set out to could build the path from pieces. See the main README's
  [security notes](../README.md#security-notes).
- Without python3, the guard reads the command with a plain-shell fallback
  and says so on stderr. A payload it can't read at all goes through
  unchecked, with a warning.
- The Bash hook has a 15 s timeout and refuses the command if it runs out;
  the write hook has 5 s.
- Inside a ship watch session (`SEAMUX_WATCH` set), it also holds the
  session to its PR's branch: no pushes elsewhere, no closing or retargeting
  the PR, no taking one side of every conflict.

Design decisions: ADRs [0053](../docs/adr/0053-bash-guard-reports-a-block-by-writing-blocked-key-json-into-.md),
[0094](../docs/adr/0094-a-held-command-runs-only-from-a-person-s-click-and-its-text-c.md),
[0095](../docs/adr/0095-run-is-offered-for-git-blocks-only-other-blocks-are-copy-onl.md),
[0096](../docs/adr/0096-a-force-push-allow-covers-one-branch-for-one-claude-session.md) and
[0097](../docs/adr/0097-keep-blocked-pane-json-for-the-banner-and-add-held-pane-json-b.md).

## Developing

The hooks are bash, written for `/bin/bash` 3.2: no `${var,,}`, no
associative arrays. After any change, run the probe:

```sh
bash bash-guard/hooks/guard_bash_probe.sh
# or, as the bash-guard-probe recipe beside the other quick probes:
python3 tools/probes.py bash-guard
```

Each line of [guard_bash_cases.txt](hooks/guard_bash_cases.txt) is a
`block`, `allow` or `ask` case followed by the command as a JSON string body.
The probe feeds every case to the guard twice, once read by python3 and once
by the plain-shell fallback. It
also checks `guard_write.sh` and times a long heredoc against the hook's
timeout. Add a case for every new check, both a command it must refuse and a
near miss it must let through.

To see a refusal by hand, pipe a PreToolUse payload into the hook from a
throwaway repo (`~/seamux` is your checkout). The hook only reads the
command; nothing runs:

```sh
echo '{"cwd":"'"$PWD"'","tool_input":{"command":"git branch -D old"}}' \
  | bash ~/seamux/bash-guard/hooks/guard_bash.sh; echo "exit $?"
```
