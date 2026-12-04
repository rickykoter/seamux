# Testing crew on a real changeset

A walkthrough on a fresh worktree in the seamux app. Roughly 15 minutes, and
you end up with a real branch you can throw away.

**The one thing that matters:** Claude Code binds hooks at session start, and
crew's hooks come from the crew plugin. A session already running when the
plugin was installed is still on the old wiring, and it fails silently — no
name, no progress, no lane. Everything below assumes a **new** session.

`crew status` says which case any session is in. For one that predates crew,
`crew adopt` back-fills it once (name, colour, plan, progress) and
`crew-resume` + `^T` restarts it in place so hooks actually bind.

---

## 1. New worktree

The **New** button above the board in the app's Dock (⌘N), or from any
terminal:

```sh
crew-worktree crew-smoke-test-proj-999
```

It fetches, creates `dev/crew-smoke-test-proj-999`, copies `.husky/_`, symlinks
`node_modules`, and opens a workspace with Claude already running.

**Look for:** the workspace is named **PROJ-999 · crew-smoke-test**, not a file
path, and its board card has a colour.

> No ticket in the branch name falls back to the directory name — that is
> intended, not a failure.

## 2. Give Claude a multi-step task

In that new session, something that will produce a plan and touch files:

```
Add a spec for a trivial new PORO in gems/core, then run it. Use a task list.
```

**Look for, as it works:**

- the app's tab shows a working Claude's task count
- a pill naming the task in flight, e.g. `Writing the spec`
- the card's task list (open the card) matching Claude's plan

## 3. Walk away

Switch to another workspace, or another app, for a minute.

**Look for:**

- if Claude needs permission or asks a question: a banner **immediately**
- when Claude finishes a turn: a banner, unless you were already looking at
  that pane
- the board's notifications footer lists both, the skipped ones greyed

## 4. The board

Option-Space, then the **Dock** tab.

**Look for:** your workspaces ranked, waiting on you first, each card with its
branch, PR, progress and time since the last message. Click a card and it
selects that workspace.

## 5. Diffs

```sh
crew-diff          # the picker
crew-diff turn     # just what Claude changed in its last turn
crew-diff branch   # the whole branch vs origin/HEAD
crew-diff unstaged
crew-diff pr       # the open PR
```

Each opens as a lookout review beside the pane. In the picker, type a
**number** for one commit, or `2-4` for a range.

**Look for:** `crew-diff turn` after a Claude turn shows only that turn's
edits. On a clean tree, `crew-diff unstaged` says "nothing unstaged" instead of
opening an empty review.

## 5b. Resume an old session

```sh
crew-resume
```

Type to filter — try a ticket (`proj-938`), a tool (`moto`), or a phrase you
remember from a prompt. `⇥` widens from this repo to all projects.

**Look for:** sessions, newest first, each with age, branch and a title. `⏎`
opens the selected one in a new workspace with `claude --resume` already
running; `^T` resumes in the current tab instead.

**Also look for:** rows marked gone. Sessions that point at worktrees you have
since deleted print their transcript path rather than handing you a broken
resume.

## 6. VS Code

`crew-code`.

**Look for:** the VS Code **desktop app** comes forward with a window on **this
worktree**, Source Control showing **this branch**, and your usual extensions
loaded. Run it again — the same window is focused, not a second one.

```sh
crew-code status    # folder, branch, whether this worktree has a window
crew-code windows   # every open window folder
```

A brand-new worktree may ask you to trust it. If it does, `~/code` is not
trusted yet. crew's README says how to trust it, and `crew doctor` flags it.

## 7. Undo it

```sh
crew off          # instant: hooks stay wired but do nothing. No restart.
crew on
```

Further:

```sh
crew uninstall    # unlinks crew's commands and clears its state
```

**Check afterwards:** a force-push is still blocked. bash-guard does not
belong to crew, and `crew doctor` fails loudly if it ever stops being wired.

## 8. Clean up the test branch

Close the workspace in the app, then:

```sh
git -C ~/code/main-repo worktree remove \
  ~/code/main-repo.worktrees/crew-smoke-test-proj-999 --force
git -C ~/code/main-repo branch -D dev/crew-smoke-test-proj-999
```

---

## If something looks wrong

```sh
crew doctor       # every check, non-zero exit if anything fails
crew status       # runtime state and this session's hooks
crew-code status  # which worktree window VS Code thinks it has
```
