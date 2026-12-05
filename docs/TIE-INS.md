# deep-plan ↔ cmux: the tie-ins

> **History.** This guide describes how deep-plan tied into the cmux Dock.
> seamux no longer uses cmux: the seamux app's tmux is the only backend (ADR
> 0124), and the app's Dock lists a plan's pages beside the terminal. It is kept
> as history.

`deep-plan` is a Claude Code skill that plans a change as a reviewable artifact and
refuses edits until you authorize the next increment. It works entirely on its own.
This bundle carries the **integration** between it and the cmux Dock, plus
[ADAPTING.md](ADAPTING.md) — the recipe for building an equivalent skill if you do
not have one.

**The short version.** With the deep-plan plugin installed (`install.sh` does it, or
`/plugin install deep-plan@seamux`), every tie-in below is satisfied, the gate
included: the plugin carries it in its own `hooks/hooks.json`. Without it, everything
below is inert: the board has no plan rows and the plan chips are never rendered, and
nothing errors. Neither state needs any code change.

crew finds the engine the way every caller outside Claude does: through
`~/.claude/deep-plan/engine.json` (`{root, version, mermaid?}`), which the plugin writes
at every session start and every run (`seamux`'s crew-core `dp_engine` reads it). `$DEEP_PLAN_ENGINE`
overrides it, and the old `~/.claude/skills/deep-plan` is the last fallback.

## The six integration points

Each one lives in the crew tree in this bundle, not in the skill, so they arrive
with the install.

**1 · Plan rows on the board.** `seamux crew-board` reads `~/.claude/deep-plan/state/*.json`
and renders one row per tracked plan, carrying its gate state — so a shut gate is
visible without opening anything. No state directory means no rows.

**2 · `plan →` serves the working surface.** `seamux crew-board-intent` has a `/plan/<slug>`
route that serves the plan's live HTML into a Dock tab from `http://127.0.0.1:<port>`.
Serving rather than opening the file buys three things: the page can reference one
cached copy of mermaid instead of embedding 3.4MB (4.86MB → ~100KB), its controls become
same-origin with the endpoint that runs them, and the tab gets a URL the Dock restores
across launches. `/plan-stamp` is the change probe the page polls; `/mermaid.min.js` is
the shared library.

**3 · Increment controls.** The `/inc` route runs `node <engine root>/deep_plan.mjs
<action> <slug> <n>`, the root read from the engine pointer on each request. The page renders `go` / `start` / `done` / `block` disabled on disk
and enabled when served, because the transport is injected at serve time — the generator
emits meaning, the server supplies the ability. `go` posts the same notification RPC the
Swift sidebar used, so `seamux triage` stays the single place that decides what those
verbs do, including its confirm-before-delete on reclaim.

**4 · File paths open in VS Code.** The `/open` route opens a path from a plan in the
window that owns that plan's worktree, handing off to the same binary cmux uses for
Cmd-click in a terminal. Which paths are click targets is the actual design work, and it
lives in the skill: declared files are targets even before they exist, prose mentions only
if they resolve to a real file, anything naming another repo stays plain text.

**5 · The gate.** A `PreToolUse` hook on `Edit|Write|MultiEdit|NotebookEdit|Bash`, shipped
in the deep-plan plugin's `hooks/hooks.json` and run from the plugin's root. Nothing in
crew wires it, and nothing writes it into `settings.json` any more: it exists exactly
when the plugin is installed, so it can never point at a missing script. The optional
seamux-mods plugin adds a `go next` band in the terminal when it refuses, keyed off the
refusal's opening `deep-plan gate [<slug>]: `.

**6 · One identity colour.** cmux's per-workspace colour reaches the VS Code title bar
through Peacock (`bin/crew-code-open`), rings the current card on the board, paints the
focused pane's frame (`bin/crew-frame`), and tints the Claude Code status line
(`seamux statusline`). Following the selection needs the workspace id out of the event
payload rather than a lookup: `workspace.selected` fires about 151ms before the selection
is queryable, so asking lands everything one switch behind.

## Two tie-ins that live in the skill, not here

These are in `deep_plan.mjs`, which this bundle does not ship. If the machine's
deep-plan predates them, they are simply absent — nothing here depends on them.

- **The increment diff.** `deep-plan done` writes a patch of everything that happened
  since the increment started — committed, uncommitted and untracked — and prints its
  path. It does not open a viewer: `done` is a state transition, and opening a browser
  split from one stole focus on every increment and, because `cmux diff` targets
  `$CMUX_WORKSPACE_ID` by default, landed somewhere unrelated whenever `done` arrived
  from the board chip or a detached process.
- **`deep-plan diff [slug] [n]`** is what opens it — in `cmux diff`, titled with the
  increment and the sha it starts from, degrading to printing the patch path and a
  `git diff` command when cmux is missing or fails.

## Checking the tie-ins

```bash
crew doctor                              # includes "intent server routes + mermaid swap"
curl -s "http://127.0.0.1:$(cat ~/.cache/cmux-crew/board-intent.port)/health"
deep-plan status                         # the skill's own view; must agree with the board
```

A plan row on the board and no `plan →` chip means the intent server is not running
(`crew listen on`, or open the board once). A chip that does nothing means the port moved:
the page holds whatever port it was pushed with, so a restarted server needs the next push
to re-inject it.

## If this machine has no deep-plan plugin

Two honest options.

**Run without it.** Everything else in the bundle works. You lose plan rows, the gate, and
the plan surface. Nothing to configure — the absence is the no-op.

**Build one from [ADAPTING.md](ADAPTING.md).** That document is the recipe, not the skill:
it walks the design decisions and the traps, and expects the agent following it to write
the code. Budget hours, not minutes, and read its "Repo conventions this bakes in" section
first — a few choices (branch naming, the ticket-key shape, where plans live) are baked in
and worth changing deliberately rather than inheriting.

**Install it.** It ships in this repo as the `deep-plan` plugin: `claude plugin install
deep-plan@seamux` once the marketplace is added, then `deep-plan setup` for the shim and
the pinned mermaid.
