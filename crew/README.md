# crew

A layer over the regatta app that answers one question at a glance: **which of my agents needs
me, and what was it doing?**

Want it for your own repo? Send your agent to [crew's adopting guide](ADOPTING.md).

Twelve worktrees of one Ruby monolith, a dozen Claude sessions, and a habit of
walking away mid-turn. The app runs all of that; crew fills in what it
cannot know on its own — which branch's ticket a workspace belongs to, how far
through its plan Claude is, and whether a finished turn actually left something
worth looking at.

```
  Claude Code hooks ──▶ seamux-hook.sh ──▶ seamux crew-hook ──▶ pane files + the app's registry
       │                                                  ▲           │
       └── ~/.claude/tasks/<session>/*.json ──────────────┘           ▼
              (authoritative plan state, read not parsed)     regatta app: Dock tab,
                                                              agent wall (/board, SSE)
```

**Since the seamux-inversion cutover every crew tool is Rust, run as
`seamux <tool>`** (`app/crates`; `seamux --tools` lists them), hooks included.
`install.sh` builds the regatta app and links its CLI at `~/.local/bin/seamux`,
and `crew apply` links each tool's old name (`crew-sync`, `crew-resume`, …) to
it. crew's Python implementations are gone (plan sunset-crew-python); the
probes in `tools/` are still Python and node, and drive this checkout's
`seamux` from outside. crew used to drive cmux; it no longer touches it, and
the app's tmux is the only backend (ADR 0130). Below, a name such as
`workspaces` is the `seamux` tool of that name.

## Why these things and not others

Built against measured usage, not guesses. From `~/.claude/usage-data`
(67 sessions, 19.3M output tokens):

| Signal | Measured | What crew does about it |
|---|---|---|
| Time to answer Claude | median 203s, **40% >5min**, 76 >20min | Notification triage + the board, so coming back is cheap |
| Session length | median 238 min | Long-lived workspaces earn real names and progress bars |
| Worktrees | 12+ on one repo | Ticket naming, stable per-ticket color, group icons |
| Tool mix | Bash 2382, Edit 1130, Task\* 152 | the plan and its checks sit beside the terminal; the session's task list goes on the board card |
| Subagents | 73 `Agent` calls | `suppressSubagentNotifications` on |

Everything is reversible in one command, and nothing here can fail a Claude
turn: every hook exits 0 and every registry write is fire-and-forget.

## Opening the board

The board is the page the intent server serves at `/board`: ranked, live over
server-sent events, its buttons acting on the same origin.

| How | What it does |
|---|---|
| **Option-Space** (or Control-Option-Space) | summons the regatta app's overlay; its **Dock** tab is the board |
| `open http://127.0.0.1:7345/board` | the same page in any browser on this machine |

The port is `CREW_INTENT_PORT` (default 7345). The regatta app keeps the
intent server up; `crew doctor` reports whether it runs the installed code.

## Layers

| Layer | What it does |
|---|---|
| `hooks/seamux-hook.sh` | One entry point for every Claude hook event; `seamux crew-hook` does the work |
| `seamux crew-board` + `board/` | The board: ranked state, served at `/board` with `render.js` and `intent.js` |
| `bin/crew-diff` | Turn / branch / PR / per-commit diffs, each opened in lookout |
| `bin/crew-code` | The VS Code desktop app, one window per worktree |
| `bin/crew-worktree` | New worktree in any repo, able to commit, + Claude |
| `bin/crew-spec` | The repo's test suite (npm, pytest, cargo or go), or your crew-local harness |

## What each Claude hook event does

| Event | Effect |
|---|---|
| `SessionStart` | Workspace → `PROJ-961 · graphql-db-schema-updates`, tab → `dir · branch`, color hashed from the ticket |
| `PreToolUse` | Release any lane override; after a turn-end ask, also `phase:working` |
| `PreToolUse` on `AskUserQuestion` | `phase:waiting` + `needs-attention` the moment a question goes up, with the question as the banner — no Notification fires for this, so without it the row sat in Idle under an open prompt. A `question-<ws>` marker tells crew-sync to keep the phase while the pane still shows a running Claude |
| `PostToolUse` on `AskUserQuestion` | Answered or dismissed: drop the marker, release the lane, `phase:working` |
| `PostToolUse` on `Task*` | progress, and a pill naming the task in flight; crew-sync carries the session's task list to the registry as a `todo` fact (ADR 0132) |
| `Notification` | `phase:waiting` — the *only* thing that opens "Needs you" — lane → `needs-attention`, banner |
| `Stop` | Clear `phase`, so the row leaves "Needs you"; lane → `review` **only if** the tree is dirty or ahead of upstream; clear the pill. With TypeSafe on, a background check may then promote the turn to waiting (below) |
| `UserPromptSubmit` | You replied: drop a turn-end ask, release the lane, `phase:working` |
| `SessionEnd` | Release the lane, clear the pill |

Each event that changes an agent's state (ask, answered, prompt,
notification, stop, end, and a turn-end ask) also appends a line to
`~/.claude/crew/history/<day>.jsonl`, and an ask keeps its questions and
options in `question-<ws>.json` beside its marker. The regatta app's views
read both.

## Diffs

`crew-diff` opens every diff as a lookout review beside the pane it runs
from, with files ranked by risk and threads on their lines (ADR 0112).
lookout's own sources cover the turn, the branch and a commit range; unstaged,
staged and the PR go in as a patch file kept in crew's cache, so a second run
refreshes the same review. Ranges work in the picker too: `2-4` diffs the
4th-newest commit through the 2nd.

```
crew-diff                  the picker
crew-diff turn             since the last agent turn
crew-diff branch [base]    vs merge base (default origin/HEAD)
crew-diff pr               the open PR, vs its own base
crew-diff commit <ref>     one commit
crew-diff range <a> <b>
crew-diff <n>              the nth commit in the picker list
```

It refuses to open an empty review on a clean tree, and `turn` still works
from a shell beside Claude: lookout's `--turn` reads the session from
`CLAUDE_CODE_SESSION_ID`, which that shell lacks, so `crew-diff` reads the
session from the pane's file.

## Sessions

`crew-resume`. The search bar is the picker's second line; start typing.

A finder over workspaces, not transcripts. Claude keeps one JSONL transcript
per session under `~/.claude/projects/`, and there are hundreds of them here;
what you are usually after is one of a dozen workspaces. So the picker shows
**one row per workspace directory**, in one of four states:

| Mark | State | `⏎` does |
|---|---|---|
| `●` | **live**: open in the app now | jump to it |
| `◒` | **archived**: closed by crew's archive, and remembered | restore it with its title and color, resuming its Claude |
| `○` | **past**: the directory exists, nothing is open | resume its latest session in a new workspace |
| `✕` | **gone**: the worktree was removed | print the transcript path; nothing can resume there |

```
crew-resume              this repo family's workspaces
crew-resume --all        every project
crew-resume moto         open pre-filtered
crew-resume --reindex    force a full rebuild of the transcript cache
```

| Key | Does |
|---|---|
| type | fuzzy filter: each space-separated term has to match, in any order |
| `⏎` | by state, as above |
| `^T` | resume the row's latest session **here**, in the current tab |
| `→` | open the row's sessions: `⏎` resumes one in a new workspace, `^T` resumes it here, `←` goes back |
| `^A` | archive a live row |
| `^X` | forget an archived row's record (the row becomes past) |
| `⇥` | toggle this-repo / all-projects |
| `^R` | reindex |
| `esc` | out |

The search is a fuzzy score per term, taken against the workspace's name, its
directory's name and its branch separately: the letters of a term have to
appear in order, and consecutive letters and word starts score higher, so
`dkorg` finds `dock-organization`. The latest session's title and the full path
match only a term as written, and a session id prefix of four or more
characters finds its row. Rows are ordered by that score,
then by state (live first), then by recency. Nothing on this path talks to the
network.

**Archive** is the third way off the board, between closing a workspace
for good and reclaiming its worktree (ADR 0022). It closes the app's workspace,
and `~/.cache/cmux-crew/archive.json` keeps what a close loses: the title, the
color, the branch and the Claude session id. The worktree, branch and transcript
already survive a close. Archive refuses while the agent is mid-turn or waiting
on a prompt, or while a terminal there runs a foreground job that is not its
shell or the agent, and force-closes an idle one. Deleting the file only turns archived
rows into past ones.

Scoping is by **repo family**, not directory: from a worktree you still see its
siblings and the primary checkout.

Indexing 324 transcripts takes **0.39s** cold and 0.01s warm; the cache is keyed
on mtime and size, so only changed transcripts are re-read. Transcripts run to
tens of megabytes, so each is read as a slice from each end — the fields worth
having sit in the opening records (cwd, branch, first prompt) and near the close
(`ai-title`, `last-prompt`).

## Sweep

`crew-sweep`. A once-a-day pass over everything that
could be put away, one card at a time.

It looks machine-wide: every live workspace in the app, every archive record, and every worktree of each repo those point at. A card is
one of:

| | |
|---|---|
| **merged** | the branch is in the default branch, or its PR merged |
| **dormant** | idle at least `sweep_dormant_days` (a crew plugin option, default 5), not mid-turn, no open deep-plan |
| **orphaned** | an archive record whose worktree is gone |

```
 3/9  seamux · dev/dock-organization   idle 6d · PR #41 merged
 merged
 last: "Done: the endpoint is in and tested."
 jev: finished 0.91 · abandoned 0.12
 [r]eclaim [a]rchive [s]kip [o]pen [q]uit
```

| Key | Does |
|---|---|
| `r` | runs `crew-reclaim` on it, with its full report and its `y/N` (linked worktrees only) |
| `a` | archives the live workspace (see [Sessions](#sessions)) |
| `f` | forgets an archive record |
| `o` | jumps to the live workspace and stops |
| `s` / `q` | skip / quit |

Each key shows only where it applies. The sweep deletes nothing itself: the one
delete is `crew-reclaim`'s, behind its own guards and its own question.

**Jev orders the cards** (ADR 0023). It is asked two questions per card, *is this
finished?* and *was this abandoned?*, over Claude's last message, the last
prompt, the workspace title, the branch, the PR state, the idle days and the
plan phase. The card ranks by the higher of the two. The answers are cached in
`~/.cache/cmux-crew/sweep-judgments.json` by transcript size, so the next sweep
asks only about what moved. It goes through `seamux typesafe` like every
other judgment, so a local Jev reached by overriding the TypeSafe config needs
nothing extra. With TypeSafe off or not answering, the order is orphaned and
merged first, then the longest idle. The finder never asks Jev anything.

## The Wake

The Wake is a workspace's Artifact Log: the regatta app shows it beside the
terminal and as its own tab. Sessions leave things all over the place: scratch scripts and screenshots in
`/private/tmp` scratchpads, plans and reviews in `~/.claude/plans`, docs in the
worktree, claude.ai artifacts behind a URL, and commits. The Wake ties each one
back to when it was made, in which session and on which branch, and the prompt
it was answering. Rows sit under day headers, and a prompt appears once above
everything it produced.

What gets indexed:

| Kind | From |
|---|---|
| `temp` | a Write into a temp directory, a literal `> /tmp/…` redirect, and every file in the session's scratchpad (listed, so files made through `$S/x` count too) |
| `image` | the same, for images, anywhere |
| `video` | an `.mp4`, `.m4v`, `.mov` or `.webm` anywhere, the workspace included. Recorders write their own output, so a Bash command that names a video or image path also counts, if the file's mtime falls between the call and its result (`ffprobe in.mp4` adds nothing). The preview plays it |
| `doc` | a `.md` or `.html` Write inside the workspace (other source code is git's job) |
| `file` | a Write anywhere else under `~` |
| `artifact` | a claude.ai publish, with its URL |
| `commit` | a commit's `[branch sha]` line, a trailing `git log --oneline`, or HEAD's time after a `git commit -q`; opens as a lookout diff while the worktree exists, on GitHub after |
| `plan`, `review`, `ask` | deep-plan state, lookout reviews and asks, keyed by their root or cwd |

Nothing is copied when a row is indexed. A row is a pointer plus its context, so
when a scratchpad gets cleaned out, its rows remain, ghosted, with their prompts.

**Keep** is the exception, and it only happens when you click it. A row whose
file is still in a temp directory says *at risk*. Keep (the row's button, or
`K`) copies the file to `~/.claude/crew/kept/<workspace>/`, keeps its mtime,
and points the row at the copy, which shows where the file used to be.
**keep all** does every at-risk row in the workspace and asks for a second click
first. Keep refuses symlinks, directories and anything over 50MB.

**Publish** works on a present HTML, markdown or image row. The first click asks
you to confirm and names the file. The second opens a terminal in that workspace
running an interactive `claude --tools Artifact Read`, which reads the file and
publishes it. It's an interactive run because headless `claude -p` doesn't have
the Artifact tool. The URL appears on the row once that session is indexed.

Keys: `/` searches as you type (titles, paths and prompts), `j`/`k` move
between rows, `⏎` opens, space shows the whole prompt, `c` copies the path,
`r` copies `claude --resume` for the row's session, and `?` lists them all.

From a shell:

```
crew-artifacts search <words> [--ws <dir>] [--kind <k>] [--json]
crew-artifacts keep <id>
crew-artifacts backfill        index every transcript once (about 5–15s here)
crew-artifacts index           what the Stop hook runs, detached, at each turn end
```

Each turn's Stop hook indexes every transcript that has grown since the last
run, so sessions run outside the app show up at the next turn end in it. If a
transcript is pruned before any run reads it, its rows are lost for good.

## VS Code

```
crew-code           open or focus the window for this worktree
crew-code <path>    the same, for a specific worktree
crew-code status    whether this worktree has a window, and what else is open
crew-code windows   one open window folder per line (machine readable)
```

The **desktop app**, one window per worktree. There is no server, no port, and
nothing to stop — closing the window is the whole teardown.

**Why not `serve-web`.** crew used to run `code serve-web` in a browser
pane, which kept the editor beside the agent terminal. It cost too much:
serve-web runs out of its own extension directory carrying only VS Code's
built-in extensions, so every marketplace plugin was missing, and its
workspace-trust store shares nothing with the app, so every worktree asked to
be trusted again. Both are structural, not configuration. See FINDINGS.md.

**One call does everything:**

```sh
code <worktree-root> --goto <file>
```

No window on that root and a new one opens there; a window already has it and
that window is focused with the file added as a tab — no duplicate window, no
reload. ~1.2s either way.

Naming the root is not optional. `code --goto <file>` alone routes correctly
only when some window already contains the file; for a worktree with no window
it silently drops the file into whatever window was last active, so you get the
right file with another branch's Source Control beside it.

**Folder and branch.** `crew-code` resolves the worktree root, so running it
from `gems/core` still opens the whole repo. A git worktree carries its own
HEAD, so the folder is what selects the branch — open the PROJ-961 worktree and
VS Code's Source Control is on `dev/…-proj-961`, with no extra wiring. Routing is
path-exact rather than basename-matched: the primary checkout's `Rakefile` and a
worktree's `Rakefile` each land in their own window.

**Opening a file.** A file the board or the Wake opens from a worktree goes
through `crew-code-open`, which opens it in that worktree's window. It also
accepts a `:line` or `:line:col` suffix and carries it through to `--goto`.

Files outside any git repo fall through to the macOS default app, on purpose:
`crew-code-open` exits nonzero for them, and the caller falls back.

### Trust `~/code` once

Every worktree is a path VS Code has never seen, so an untrusted parent means a
**trust modal on every new worktree** — and declining leaves the window in
Restricted Mode with extensions disabled, which is the problem this was meant to
solve. Open any worktree once and choose:

> **Trust the authors of all files in the parent folder `code`**

That covers every worktree ever created under `~/code`. `crew doctor` checks for
it and warns while it is missing.

### Reclaimed worktrees leave their window behind

`crew-reclaim` deletes the directory, and any VS Code window still on it stays
open showing an empty tree. Nothing can close it from the CLI: VS Code ships no
`code --close`, and the osascript route needs accessibility access. So reclaim
warns and you close it by hand.

## One color per worktree

With twenty worktrees open, "which window am I looking at?" should be answerable
from across the room rather than by reading a title bar. So each worktree gets a
color and wears it in all three places you look at it:

| Where | How |
|---|---|
| regatta app | the workspace's color, read from crew-color's registry |
| crew board | a 3pt sliver down the row's leading edge |
| VS Code window | title bar, activity bar and status bar, via Peacock |

**crew-color's registry is the source of truth**: one file per worktree under
`~/.cache/cmux-crew/colors/`. The palette is sixteen named workspace colors
(`Amber` is `#7D6608`). There are twenty worktrees and sixteen colors, so
allocation prefers a hash-derived slot when it is free, and otherwise takes the
least-used one rather than piling onto whichever the hash liked.

**crew only ever fills a blank.** An entry already in the registry wins and is
never overruled, and it propagates out to VS Code like any other. To move one
on purpose: `crew color free`, then sync.

**The exception is a deep-plan family.** A family is a parent plan and the
child plans it coordinates, each in its own worktree. Its members wear one hue:
the parent keeps its color, and each child takes a lighter or darker shade of it.
Joining a family is deliberate, so it is the one time crew recolors a worktree
that already had a color. The old color is kept in the registry (`PREV=`), and
leaving the family, or the family closing, gives it back on the next sync. A
worktree that had no color before goes back to none. Peacock follows only where it
already colors that worktree.

Peacock has no CLI and `code` cannot invoke an extension command, so the only way
in is `<worktree>/.vscode/settings.json`. That is safe because `.vscode/` is
gitignored by the monolith itself, inside worktrees too — the settings never dirty
the tree. `crew-code` writes them before launching, so a new window comes up
already colored, and VS Code picks the change up live on a window already open.

```
crew color list          the map — every color, who holds it, what was hand-set
crew color show [path]   this worktree's color and whether Peacock has it
crew color apply [path]  write the Peacock settings
crew color free [path]   release the color and remove the Peacock settings
crew color prune         drop entries whose worktree is gone
crew color family <parent-root> <child-root>...   shades for a family (crew-sync calls it)
crew color unfamily <root> | --stale [<parent-root>...]   put the color from before back
```

On the board a family sits together: the parent row first,
its children indented beneath it, and the whole family in the section of its most
urgent member. A child that needs you brings its parent and siblings into Needs
you with it.

## Whimsy

These touches began on the old sidebar board. The page that replaced it keeps
the breathing dot, the wilt, the color sliver and the merged twinkles;
[board/README.md](board/README.md) describes what it draws today.

| | |
|---|---|
| **Breathing dot** | only a *working* row's dot breathes, so any motion on the board means something is genuinely running |
| **Wilt** | a row that needs you fades as it ages — full for 5min, easing to a 0.72 floor over the next hour. Tuned to measured reply times so an ordinary reply never wilts and only forgotten rows reach bottom |
| **Progress ring** | `.trim` arc around the dot, replacing the old 150pt bar; reads at a glance and gives the row's width back to the message |
| **Idle recedes** | idle rows desaturate to grey at 50% so the board foregrounds what matters |
| **Color sliver** | the worktree's identity color down the row's leading edge. Applied *after* the idle desaturation on purpose — idle rows are exactly where you hunt for a worktree, so the sliver keeps its hue and only dims |
| **Tick spinner** | the ⠋⠙⠹ cycle on working rows. At 1Hz it ticks rather than spins — more heartbeat than throbber |
| **Planning diamond** | `◇` plan mode, `◈` a pending deep-plan — in the spinner's slot, not beside it. Both answer "what is this row doing" and planning is the more specific answer |
| **Merged twinkles, then nags** | ✦✧·✧ on shipped rows, decaying into "reclaim this worktree" after an hour |
| **Time of day** | header glyph and tint drift ★ → ☀ → ◑ → ☾ with `clock.hour` |
| **Refresh button** | `↻` in the header forces a full reconcile. It ticks continuously — the only "still alive" feedback available without `@State` |
| **Freshness** | the age beside `↻` is how long ago signals were last reconciled, tinted grey/amber/red as it drifts. See *How stale can the board be* |
| **Chime** | whimsy's own `chime.wav`, on good news only — CI back to green, approved, merged. Bad news already arrives as a banner, and a pleasant sound on a failure trains you to dread it |

Nothing wilts or breathes below full opacity zero: a view at opacity 0 is not
reliably hit-testable, which would punch holes in the click target.

## Signals on the board

crew publishes CI, review state and the agent's phase as tokens in each
workspace's `description` in the app's registry, and the board decodes them
into badges.

### Planning rather than doing

A row shows a diamond in place of its spinner when the agent is thinking instead
of typing. Two independent sources, one glyph:

| Glyph | Token | Means |
|---|---|---|
| `◇` | `plan:mode` | Claude Code is in plan mode — proposing, not editing |
| `◈` | `plan:deep` | a `/deep-plan` is rendered and its alignment check has not passed |

`plan:mode` is read from the session transcript, where Claude Code appends a
`{"type":"permission-mode",...}` line every turn. It carries no timestamp, so the
*last* one is the current mode; crew tail-reads 256KB rather than the whole file,
because these transcripts reach 8MB and this runs on every turn end. It is gated
on the session being alive — the transcript keeps its last value forever, so
without that gate every session that ever planned would still look like it was.

`plan:deep` cannot be read from anything Claude Code exposes, so
`render_plan.mjs` leaves a marker in `~/.claude/deep-plan/active/` and
`grade_quiz.mjs` removes it when the check passes. That makes the badge's lifetime
exactly *a plan is on the table and nobody has signed off*. The marker records
both the session id and the git root, and crew matches either: the session id is
exact but dies on restart, the root survives `/compact` but is wrong if the
renderer ran from outside the worktree.

Two workspaces open on the same worktree both show the badge, which is correct —
the plan belongs to the worktree, not the pane.

Both states get their own section, **Planning · not editing yet**, sitting between
"Needs you" and "Working". They are exactly the two states where nothing is being
edited: plan mode is read-only by construction, and a deep-plan blocks edits until
its check passes. `plan:gate` and `plan:work` do *not* go there — those are
post-agreement, the plan is signed off and increments are being authorized, so
those rows belong with the work.

It outranks `phase:working` and not `phase:waiting`. An agent blocked on a
question is the more urgent fact, and the ◇/◈ glyph still rides along on the row
wherever it lands.

**A planning worktree cannot be reclaimed.** Both the section and the guard fall
out of the same rule: an open plan is unfinished work that `git status` cannot
see, and in the deep-plan case the plan outlives the worktree — delete the tree
and what you lose is the thing you were about to build, not the build.

```
  ✗ a deep-plan is awaiting its alignment check — sync-order-status-oms-to-erp (0/3 increments done)
    finish it, or if it is abandoned remove: …/deep-plan/active/sync-… …/deep-plan/state/sync-….json
  ✗ a session here is in plan mode: handle-status-change (workspace:19)
    leave plan mode there, or close it — crew-sync drops the token within 120s
```

Plan mode comes off the board's own `plan:mode` token, so it is at most one sync
stale. The deep-plan check reads `~/.claude/deep-plan` directly, from **two**
places, because each covers the other's blind spot: `active/<slug>` is written at
render time and its `CWD` is wherever the renderer ran — for a spec rendered from
the keys directory that is not the worktree at all — while `state/<slug>.json`
carries the plan's real `root`. One plan, one blocker: a plan in review has both
files, and they are merged by slug rather than reported twice.

Nothing is forced past it. If a plan really is abandoned the blocker names the
files to remove, because nothing prunes them today — a dropped plan otherwise
badges its worktree forever.

### What puts a row in "Needs you"

Exactly one thing: `phase:waiting`, which the crew hook (`seamux crew-hook`) publishes on
Claude's own **Notification** event and clears on **Stop**. Nothing else opens
that bucket.

**Optional: questions at turn end.** Notification fires for permission prompts,
not for a turn that ends "should I use A or B?" — that is a plain Stop, and the
row files as finished. With a [TypeSafe](https://typesafe.ai) key on the machine
(`$TYPESAFE_API_KEY`, or the first line of `~/.config/typesafe/api-key`), Stop
also runs `seamux asked-hook` in the background, which asks TypeSafe's
Jev model one yes/no question about Claude's last message, whether the agent is
blocked on you or is just offering optional follow-ups. At or above the
threshold (0.7) it publishes the same `phase:waiting`, lane and banner as
Notification, with the question as the banner text. Your next tool use takes
the phase back.

It stays out of the way: the turn never waits on the network. A judgment is
dropped if the transcript grew before it arrived, and any failure means no
judgment, so behavior is exactly the pre-TypeSafe one. What goes to TypeSafe is
the turn's context, the same kind the sweep sends: the last 4000 characters of
Claude's final message and of your last prompt, the workspace's label and
branch, its plan's phase, and its `pr:`, `ci:` and `review:` tokens. Tool
output and earlier turns stay on the machine. Tune or turn it off in
`integrations.json`: `{"typesafe": {"threshold": 0.8}}` or
`{"typesafe": {"enabled": false}}`. Scores land in
`~/.cache/cmux-crew/asked.log`; `crew doctor` says whether it is on.

**The same request also ranks the board.** Two more questions ride along over
the same text: whether the agent stopped on an error it could not get past,
and a 0–3 urgency score. The answers are cached per pane in
`~/.cache/cmux-crew/judgments.json`, with the pane's workspace and worktree;
the board only ever reads that file — a push never touches the network.
Policy stays in code: stuck at or above `typesafe.stuck_threshold` (default
0.8, provisional) files an *idle* row as wilt with a `stuck` badge — red CI,
conflicts and blocked increments still outrank it, and a row mid-turn is never
judged, because the judgment is about a turn that already ended. A pane that
is working again stops counting its judgment for the same reason.

Within a tier, rows sort by one priority, 0 to 1: 0.6 × the larger of blocked
and urgency/3, plus 0.2 × stuck, plus 0.2 × how long the row has waited (an
hour or more is the whole term; a running row has none). Quiet rows sort by
when their panes last did anything. ⌘. in the app and its session search use
the same priority. Tier order never moves. Entries expire after 6h
(`CREW_JUDGMENT_TTL`). No key, no cache, or any error: rows sort by how long
they have waited, and nothing else changes.

Two things used to, and both were wrong:

- **cmux's `needsInput` lifecycle** (when crew ran on cmux). It only meant
  "Claude is sitting at its prompt", equally true of an agent blocked on a
  question and one that finished an hour ago. It re-added the very token Stop
  had just cleared, so every idle Claude session parked itself in "Needs you"
  until you closed the terminal. Only the hooks mint `phase:waiting` now.
- **The workspace's unread count.** Any pane can raise it — a shell bell, a
  finished command, output in a background split — none of which is Claude
  asking you anything. It no longer affects bucketing; it still shows as the
  header badge.

The `needs-attention` lane follows the same rule now: no `phase:waiting`, no
lane. Previously only a mid-turn agent released it, so a session that got
answered and then went quiet kept the lane indefinitely.

| Badge | From |
|---|---|
| `✗ CI` / `● CI` / `✓ CI` | the PR's check rollup — RWX, Buildkite, mergefreeze, all of it |
| `✓ approved` / `↻ changes` | `reviewDecision` |
| `⚠ conflicts` | `mergeable: CONFLICTING` |
| `draft` | `isDraft` |
| `⊙ in progress` / `⊙ in review` / `⊘ blocked` / `⊙ done` | the ticket's Jira status, via `acli` |
| `⇣ parent open` | stacked on a branch that has not merged yet |

Everything on a row is clickable, and each one **acts on that row's workspace,
not on the one you are standing in** — the workspace id rides along on the
notification and the hook resolves the worktree from it before firing anything.
Otherwise a tap on row 3 would act on whichever row you happen to be standing on:

| Tap | Does |
|---|---|
| the branch name | opens that worktree in the VS Code app — a new window, or focus for the one already on it |
| `#51158` | the PR, in your default browser |
| `✗ CI` | that PR's checks page, in your default browser |
| `▣ sandbox` / `▢ sandbox` | stops / starts the sandbox |
| `shipped · reclaim this worktree` | opens a terminal where you are, dry-runs the reclaim in it, and asks. In the regatta app's Dock it opens the reclaim wizard instead: the same report (`crew-reclaim --json`), every guard, what would go, and a Reclaim button that enables only once every guard passes |
| `archive` on a quiet row | closes the workspace and remembers it, for `crew-resume` to bring back |
| `↻` in the header | forces a full reconcile |
| anywhere else on the row | selects the workspace |

Links open in your default browser, which is already signed into GitHub.
These are also the only taps that do **not** select the row's workspace first:
a browser handoff has no workspace, so the select would only pull you out of
whatever you were working in.

### Archive from the board

A quiet row, one that is not mid-turn and has nothing to say, carries an
`archive` chip. The tap closes that workspace and records it in
`~/.cache/cmux-crew/archive.json` (see [Sessions](#sessions)), and the row
leaves the board on the next push. Nothing is deleted, so unlike reclaim it
does not ask.

A refusal comes back as a banner and a success says nothing. It refuses when the agent is mid-turn, when a terminal in the workspace
is running something other than its shell or the agent (a dev server, a test
run: the close is forced, and would kill it), and when the close does not take.

### The one tap that asks first

Every other chip performs its verb. `shipped · reclaim this worktree` does not:
it opens a terminal split in **the workspace you are looking at**, runs the dry
run there, and leaves a `y/N` at the bottom.

```
→ checking ~/code/main-repo.worktrees/auto-reconnect-db-failover
→ fetching origin
→ asking sbx about the sandbox

reclaim dev/auto-reconnect-db-failover
  worktree  …/main-repo.worktrees/auto-reconnect-db-failover
  branch    dev/auto-reconnect-db-failover
  size      715M
  sandbox   registered (absent)

  ✓ linked worktree, not the primary checkout
  ✓ merged: HEAD is an ancestor of origin/master
  ✓ clean tree, nothing uncommitted
  ✓ no plan is open on this worktree
  ✓ this shell is not inside it
  ✓ no other workspace is open here
  ✓ sandbox is not running (absent)

Would remove
  · worktree   …/auto-reconnect-db-failover (715M)
  · branch     dev/auto-reconnect-db-failover (safe delete; kept if git declines)
  · sandbox    the microVM and its image cache

Proceed? [y/N]
```

Three reasons it works this way rather than deleting on the tap:

- **A chip is one stray click from a gigabyte.** The row is tappable too, and
  the two targets are millimetres apart.
- **Every guard is worth seeing even when it passes.** `crew-reclaim` used to
  print the first reason it refused and exit; now it evaluates all of them and
  reports the lot, so "why won't it?" is answered in one pass instead of by
  fixing one thing at a time and re-tapping.
- **The terminal has to be somewhere else.** Reclaiming *closes* the workspace
  before it deletes the directory, so a prompt living inside it would be
  SIGHUPed halfway through. The hook picks the focused workspace, and falls back
  to any other one if that happens to be the target.

Same thing by hand, and the same report either way:

```bash
crew-reclaim --dry-run <path|workspace-id>   # report only, exit 1 if blocked
crew-reclaim <path|workspace-id>             # report, then ask
crew-reclaim --yes <path|workspace-id>       # report, then go
crew-reclaim --no-fetch …                    # ask nothing over the network
crew-reclaim --force dirty,ignored …         # get past those guards, keeping a copy
```

A squash merge puts the work on main as one new commit, so git alone cannot
always tell that a branch landed. `crew-reclaim` asks `seamux merged <worktree>`,
which reads GitHub's record of the branch's merged PR through `gh`: the work
landed when the PR's merge commit is in the default branch and the worktree ends
at the PR's last commit, or at one before it
(ADR 0160).
The local branch is deleted too when it ends exactly there, because GitHub keeps
that commit. Answers are kept in `~/.cache/cmux-crew/landed.json`.

`--force` gets past only the guards it names, and keeps what each one held:

| guard | what is kept |
|---|---|
| `dirty` | uncommitted and untracked files, in a git stash of the shared repo |
| `ignored` | ignored files, moved to a folder of their own under `~/.claude/crew/reclaimed` |
| `merged` | the local branch, when it has commits that did not land |
| `plan:<slug>` | the plan's own files, which are not touched; the override is logged |

`manifest.json` in that folder says what was kept and where. If a copy fails, the
worktree stays. Nothing deletes these folders, so clear them when you no longer
want them. No flag gets past the other guards, and an agent's session cannot use
`--force` at all. With no terminal, only the app can, from its own confirm
(ADR 0161).

Without a tty there is nobody to ask, so it reports and proceeds — which is what
any script or detached caller still gets.

The pane is respawned into the command rather than typed into a shell: this zsh
takes ~3s to be ready, and text sent before that gets echoed raw and then redrawn
under the prompt, so the command appears twice and reads like a bug. It `exec`s
a login shell when the reclaim finishes, so the output stays on screen and you
have a prompt for whatever the report told you to do next.

### Telling clickable from decorative

The board draws the affordance, and the rule is uniform:

| looks like | means |
|---|---|
| a **chip** — tinted rounded rectangle | tapping it does something |
| **underlined** text — the branch, `#51158` | tapping it opens something outside the board |
| bare coloured text — `✓ approved`, `⚠ conflicts`, the Jira badges | status only, inert |

Every tappable also has a tooltip naming the action, so hovering still tells you
what a tap will do. Tooltips are not a click signal, though: the inert badges
carry them too, because `⇣ stacked` and `↻ changes` need explaining. The one place
with no tooltip is the row background itself — a whole-row tooltip would fire
whenever the pointer rested anywhere on the board.

### Which section a row lands in

The row lands in exactly one section, first match wins:

| Section | What puts a row there |
|---|---|
| **Needs you** | `phase:waiting`, from the Notification hook and nothing else |
| **Planning · not editing yet** | `plan:mode` or `plan:deep` — see *Planning rather than doing* |
| **Working** | `phase:working`, or any activity in the last 90s |
| **Review** | an open PR, a dirty tree, or a plan at 100% |
| **Merged · can clean up** | PR merged/closed, or the branch is already an ancestor of the default branch (`origin/HEAD`, else `origin/main` or `origin/master`) |
| **Idle** | none of the above |

Merged is the cleanup signal for a worktree fleet: the branch shipped, so
the worktree is safe to remove. Worth having — 94 of the Claude sessions on this
machine already point at directories that were removed without anything noticing.

Jira rides one **batched** JQL search covering every ticket on the board —
~1.5s regardless of count, versus ~0.9s each one at a time — on a 15-minute
clock (`CREW_JIRA_INTERVAL`). The ticket key already lives in every branch name,
so nothing extra has to be configured.

The rest comes from **one** `gh pr view --json` call per PR (checks, review,
draft and mergeable together — no second `gh pr checks`). It costs ~1.6s, so it
runs only for workspaces that have a PR, on a 5-minute clock of its own
(`CREW_GH_INTERVAL`), in parallel. A full sync with GitHub lands around 3.5s;
without it, well under one.

**Notifications fire on transitions only** — green→red, a review landing,
conflicts appearing, the PR merging. Steady state is silent, which is the point:
with a dozen worktrees, "notify while bad" would fire constantly and get muted.
The first observation seeds the baseline without shouting. A failed refresh
keeps the previous signals rather than reading as "CI went green".

## The morning digest

`cmd+k m`, or `crew-digest`. Where the fleet stands, in one screen.

```
crew-digest              since 17:00 yesterday
crew-digest --hours 4
crew-digest --week
crew-digest --size       include the disk total (adds ~12s; du walks 20GB)
crew-digest --notify     post a one-line summary as a notification
```

It opens with **what pinged you**: the notification log's last five hours,
newest first, the same entries as the Dock board's footer. Each is a banner
regatta posted, or one it skipped because you were looking at that pane, marked
"not shown". It reads `~/.claude/crew/notifications` directly, so it works with
the board closed (see `board/README.md`, "The notifications footer").

The rest are sections, each degrading to silence rather than failing the run: commits grouped
by branch, PRs merged / red / approved / awaiting review, sessions that still
need you, with how long, and worktrees that shipped and can be reclaimed.

It runs in ~10s. Three things got it there from 64s:

- **One `git log --all`, not one per worktree.** Worktrees share an object store
  and a ref namespace, so `--all` from the primary checkout already sees every
  branch. The 22-way fan-out was 22 scans of the same history for the same
  answer — 8s versus 0.4s.
- **`git status --untracked-files=no`** for the reclaimable check: 137ms per
  worktree instead of 613ms. Deliberately looser than `crew-reclaim`, which does
  the strict check and refuses — the digest lists candidates, not promises.
- **`du` is opt-in.** Walking 20GB of monolith checkouts was ~12s of the
  original 64.

## When state gets stuck

crew publishes on hook events, so anything that stops the events arriving leaves
published state pinned — and the event that would fix it is exactly the one that
never comes:

| Stuck | Because |
|---|---|
| pill and lane never clear | the agent was killed, hibernated, or crashed, so `Stop` never fired |
| progress sits at 3/7 forever | the plan was abandoned, or its task files were cleared while the session kept running |
| workspace named a raw path | the session predates `crew apply` |
| name is a lie | you checked out a different branch |

`crew sync` reconciles every workspace against state that is true regardless of
hooks: each pane's file and the Claude process on its terminal (ADR 0085), the
task directory, and git. Every write is conditional on the current value being wrong, so a converged
system produces no output and no calls.

```sh
crew sync              reconcile now
crew sync --dry-run    say what would change
crew sync --prune      also drop stale crew state files
```

**It runs itself.** The `Stop` hook triggers a throttled background sync at most
once every 120s. That is hung off turn-end rather than the `PreToolUse` hot
path — `Stop` fires once per turn instead of thousands of times, and because
sync reconciles *every* workspace, one active agent unsticks all the others. The
only gap is "everything idle and something is stuck", where nothing is changing
anyway; the app's tick (below) closes that.

### The reconciler

The regatta app runs crew-sync itself (ADR 0110): at once when a workspace
opens or closes, and on a tick for everything crew can only learn by asking,
such as CI, review and Jira. The tick slows to every 10 minutes while the
app's window is hidden. The watcher and the Stop hook share one sync stamp,
so they never run crew-sync twice inside the throttle. While the app is
closed, only a turn's Stop hook runs it.

### Why badges used to flicker

Signals disappearing and coming back was one bug with three faces, all in how
crew-sync decided whether to *ask*:

- **It only asked gh when cmux already thought there was a PR** (when crew ran
  on cmux). cmux's `pr` field came from its own watch; when it blipped to
  `none`, crew skipped the probe, published a description with every `ci:`/`review:`/`pr:`
  token missing, and — because skipping also stopped the cache refreshing — stayed
  wrong until the field came back. Measured: 11 lost-then-restored cycles over two
  days, one gap of 17 minutes. It now asks whenever the cwd is a git checkout.
- **A failed fetch refreshed the cache timestamp.** One blip pinned the stale
  answer for another full TTL, and since the next run then read it as fresh it
  never retried. Found at five days old. Only a real answer earns a fresh
  timestamp now; a failure backs off to a 60s retry.
- **"No PR on this branch" was read as a failure**, which fell back to the
  previous cache — so a merged or deleted PR haunted its branch forever. That is
  how `master` wore a `gone:merged` badge from a PR closed days earlier. `gh` exits
  1 for both cases, so crew reads the message, not the exit code.

The rule underneath all three: **"I could not find out" is never published as
"there is nothing".** When a probe genuinely fails, crew now carries the previous
signal tokens forward and says so in the change log.

### How stale can the board be

Three different clocks, and telling them apart is the difference between reading
the board correctly and trusting a badge that has not moved in an hour:

| what | cadence | source |
|---|---|---|
| `phase:working` / `phase:waiting` | **immediate** | Claude's own hook events, no sync needed |
| **CI, review, Jira, sandbox, `gone:merged`** | **only when `crew-sync` runs** | crew |

And `crew-sync` runs on turn-end (≥120s apart), and on the app's tick while
the app runs. So with the app closed, on a quiet afternoon with no agent finishing a turn, the
bottom row of that table simply stops moving.

Even when it does run, two caches sit behind it: GitHub results are cached for
`CREW_GH_INTERVAL` (**300s**) and Jira for `CREW_JIRA_INTERVAL` (**900s**). A
fresh sync can legitimately serve CI state five minutes old and a Jira status
fifteen minutes old.

The board's header shows when something last changed, not when crew-sync
last ran. crew-sync writes the registry only when a title, signal, PR or task
list changes, so a quiet sync leaves the file and its time alone. (The old
cmux sidebar showed a sync age read from a `synced:` stamp; crew-sync no
longer writes one, and drops an old one once.)

Two rules keep it from doing harm:

- **It never renames a workspace you named.** A title you give is kept in
  the registry as `custom_title` and shows before crew's `title`. crew-sync
  renames only a workspace with no `custom_title`, or one that is a ticket
  title of its own kind (`PROJ-12 · …`), as it did on cmux (ADR 0132). The
  SessionStart hook follows the same rule.
- **It never creates duplicate names.** Two workspaces can legitimately sit on
  the same branch; the second keeps its existing title rather than becoming a
  second row with an identical name. A workspace in a subdirectory gets the
  subdirectory appended (`PROJ-961 · graphql-db-schema-updates / playwright`).

## A session that started before crew

Claude Code binds hooks **at session start**. A session already running when
`crew apply` ran will never publish anything — no name, no progress, no lane —
and it fails silently, which is worse than failing loudly.

`crew status` tells you which case you are in:

```
this session
  hooks: not live — this session predates crew apply.
         run crew adopt to back-fill it now, or restart it
```

Two ways out:

```sh
crew adopt      # back-fill this workspace once: name, colour, plan, progress
crew-resume     # pick the session, ^T to restart it in place — hooks bind
```

`crew adopt` is a one-shot catch-up. It cannot make *future* turns publish;
only a restart does that, and `--resume` keeps the conversation, so restarting
costs almost nothing. Adopt deliberately skips the notification and lane events
— back-filling should not fire a banner or claim the workspace is blocked on
you.

## Commands

`crew apply` symlinks these into `~/.local/bin`, which is already on your PATH,
so they are plain commands — no shell-config edit. The bash tools link into the
package; the ported ones (`crew-sync`, `crew-resume`, `crew-board`, …) link to
`seamux`, which runs the tool it was started as. `crew uninstall` removes only
the links that point back into the package or at seamux, and leaves `seamux`
itself, which is install.sh's.

```
crew status      what is installed and live right now
crew doctor      check the install; non-zero exit if something is wrong
crew apply       install the live tree from the plugin, link its commands, and
                 set the status line; --dry-run says what it would do
crew on | off    runtime kill switch (hooks stay wired, become no-ops)
crew uninstall   unlink crew's commands, remove the status line and any legacy
                 hook entries (the plugin itself: claude plugin uninstall crew)
crew color       list | show | assign | apply | free | prune — identity colors
```

`crew-spec [test-runner args]` and
`crew-worktree [--repo <name|path>] [branch] [base]` are usable on their own.

### Which repo

`crew-worktree` is no longer monolith-only. It picks a repo in this order:

1. `--repo <name|path>` — a bare name resolves under `$CREW_CODE_ROOT` (`~/code`)
2. the current directory, when it is a **primary checkout**
3. a picker listing every checkout under `$CREW_CODE_ROOT`

Rule 2 means a shell in a repo's primary checkout gets a worktree for *that*
repo with no prompt. A worktree is never
offered as a base for another worktree — its `.git` is a file rather than a
directory, which is how the two are told apart.

Worktrees land in `<repo>.worktrees`, the convention already on disk.
`CREW_WORKTREES` still overrides it for the monolith so existing setups keep
working, and is deliberately ignored for every other repo — otherwise choosing a
different repo would drop its worktrees into the monolith's directory.

The base branch comes from `origin/HEAD` rather than a hardcoded `master`, then
falls back to `origin/main` and `origin/master`. Some repos here default to
`main`, most to `master`.

The commit-hook fixups stay guarded, so they no-op for repos that do not use
husky or node_modules — and the "run npm install" warning now fires only when a
repo *has* `.husky` but is missing its generated directory, which is the failure
it was written for.

### From the app's Dock

The regatta app's Dock has a **New** button above the board (⌘N in the app).
It asks for a repo, a branch and an optional first prompt for Claude, and
then does what `crew-worktree` does without a terminal: it fetches, adds the
worktree, copies the commit-hook fixups, opens a workspace, starts
Claude there in the app's tmux, and selects it in the Dock. Each step shows as it runs. If one fails,
the form stays open with the reason, and a worktree that was already added is
kept. A blank branch is named from the prompt. Base branch, Remote Control and
the sandbox are under **More**. A sandboxed workspace doesn't take a first
prompt yet.

The rules are the same as above, ported to Rust in
`app/crates/crew-core/src/worktree.rs`. A change to one belongs in the other.

## Sandboxed worktrees

`crew-worktree --sandbox [branch] [base]` builds the worktree exactly as usual,
then runs the agent — and its service stack — inside a Docker Sandboxes microVM
instead of on the host. Without the flag nothing changes.

```
crew-sandbox up      [path]      create if absent, register
crew-sandbox attach  [path]      run the agent inside (the workspace command)
crew-sandbox exec    [path] -- … run a command inside
crew-sandbox status  [path]      state + the mount set, or --json
crew-sandbox down    [path]      stop, keep the sandbox and its state
crew-sandbox rm      [path]      destroy it
crew-sandbox base                build/refresh the template image
crew-sandbox prune               drop registry entries and config dirs with no worktree
```

Requires `sbx` — the standalone CLI, **not** the deprecated `docker sandbox`
Desktop plugin:

```sh
brew tap docker/tap && brew trust docker/tap
brew install --cask docker/tap/sbx
sbx login
crew-sandbox base                # once, or every sandbox pays a full bundle install
```

Two things worth knowing, both measured in `FINDINGS.md`:

**The primary checkout is mounted read-write, on purpose.** A worktree's `.git` is
a pointer file into it, so without it the agent has no git at all — and sbx
v0.38.0 refuses to mount the monolith `:ro`. So the agent can write the primary
checkout and every worktree's history. The boundary that does hold is the outer
one: unmounted paths (other repos, `~/.ssh`, `~/.aws`) are invisible.

**`~/.claude` is never mounted read-write.** It would come back writable, letting
a sandboxed agent rewrite the hook entries the *host* Claude runs. Each sandbox
gets its own config directory at `~/.cache/cmux-crew/sandbox/claude/<name>`,
wired up through `CLAUDE_CONFIG_DIR` — which is needed regardless, since `$HOME`
inside is `/home/agent`.

### Carrying your Claude setup in

`crew-worktree --sandbox` asks; `crew-sandbox --claude=<mode>` sets it directly;
`CREW_SANDBOX_CLAUDE` changes the default for non-interactive runs.

| Mode | What the sandbox gets |
|---|---|
| `link` *(default)* | your `CLAUDE.md`, `commands/`, `skills/`, `agents/`, `plugins/`, and your login |
| `isolated` | nothing of yours; a clean Claude that has to `/login` on first use |

`link` mounts `~/.claude` as a **read-only** workspace and symlinks the
read-only parts of it into the per-sandbox config dir. Verified from inside: a
write there fails with `Read-only file system`, so the escape vector that ruled
out an rw mount is closed, and edits you make on the host show up inside with no
re-seed. Everything Claude writes — `projects/`, history, todos — stays in the
per-sandbox directory.

`settings.json` is copied and filtered rather than linked: `hooks` and
`statusLine` name host paths that do not exist inside, and a dangling hook makes
Claude report an error on *every* event. `mcpServers` goes for the same reason —
those are host processes.

The mode is fixed when the sandbox is created, because that is when its mounts
are. `crew-sandbox up` on an existing sandbox keeps the recorded mode and says
so; `rm` then `up` is how you change it. Sandboxes predating the flag report
`isolated (predates --claude)`.

**What `link` costs.** Your login is extracted from the macOS Keychain and
written to `<config-dir>/.credentials.json`, mode 600. That is the only way to
carry it — there is no credential file on disk to mount — and it means a working
OAuth token sits in plaintext on the host, readable by any process running as
you, and inside a sandbox whose agent could send it anywhere. `crew-sandbox rm`
deletes it; `prune` collects it with the directory. Subtler: Claude refreshes
that token in place when it expires and the Keychain never learns about the
rotation, so a long-lived sandbox can log you out on the host.
`--claude=isolated` never creates the file.

The board shows `▣ sandbox` when one is running and `▢ sandbox` when it is
stopped; both are tappable and toggle it through the notification-hook RPC.
The sandbox has its own Docker daemon, so a test stack run inside it brings
Postgres up per-worktree and parallel worktrees stop fighting over 5432.
`crew-spec` does not move into the sandbox on its own: it runs on the host
unless a machine-local harness at `~/.config/cmux/crew-local/crew-spec` runs
the suite in there. `crew-reclaim` refuses while a sandbox is still running.

## The one thing to know if it misbehaves

```sh
crew off
```

Hooks stay wired but become no-ops immediately — no reload, no restart, no
Claude restart. To go further back:

```sh
crew uninstall     # unlinks crew's commands and clears its state
```

It clears crew's state except `sandbox/`: the registry and
the sandboxed agents' transcripts stay until `crew-sandbox rm` or `prune`.

The destructive-command guard is **not** part of crew and neither command
touches it: it is the separate `bash-guard` plugin (or, on a machine the old
installer set up, `~/.claude/hooks/cmux/guard_bash.sh`). It blocks force-pushes, `--no-verify`, `rm -rf`, and destructive SQL,
and `crew doctor` fails loudly if neither is wired.

`crew uninstall` does **not** re-wire the v1 cmux bridge crew superseded. Those
scripts are untouched at `~/.claude/hooks/cmux/` — `on_session_start.sh`,
`on_stop_notify.sh`, `on_notification.sh`, `set_status_running.sh`,
`clear_status.sh`, `flash_on_edit.sh` — so restoring them is a matter of adding
their entries back to `settings.json`. crew intentionally does not do it for
you: it strips the legacy hook entries surgically rather than restoring
settings.json wholesale, because that file also accumulates permissions over
time. crew's own hooks leave with the plugin: `claude plugin uninstall crew`.

## Cost

| Hook path | Cost | Fires |
|---|---|---|
| `pretool`, nothing to release | 9.1 ms | every tool use |
| `session` | 193 ms | once per session |
| `set_status_running.sh` (what crew replaces) | 51.5 ms | every tool use |

crew is ~5.7× cheaper per tool use than the bridge it replaces: the old hook
made an unconditional socket call every time, crew makes none unless a lane
override is actually outstanding. The `pretool` path returns from
`hooks/seamux-hook.sh` without starting the binary when no lane is held — see
FINDINGS.md.

## Deliberate choices

**Workspace names are deterministic.** With a dozen worktrees of one repo, a
`PROJ-961 · …` name beats a prose summary: you can find a ticket by scanning,
and the name doesn't drift between turns.

**The `review` lane is conditional.** Pinning `review` on every `Stop` would park
question-answering turns in review. crew checks for a dirty tree or unpushed
commits first.

**The board reads a phase crew publishes, not the lane.** crew mirrors the
phase into the workspace's `description`, and the board buckets on that.

**`flash_on_edit` is gone.** At 1130 Edits per sample it fired constantly, which
trains you to ignore the flash — the opposite of the point.

## Where this lives

This layer is tracked: it ships as the `crew` plugin, and `crew apply` copies
the plugin's root here, to a path that never moves, because the app, launchd
and the intent server address it by path. The path keeps its old `cmux` name. Claude's hooks run from the plugin root
itself (its `hooks/hooks.json`); `settings.json` carries none of crew's. The
plugin is the source of truth: edit it (with the folder marketplace, that is the
checkout's `crew/`) and re-apply, never edit this tree in place. `crew doctor`
compares this tree with the plugin root every time, and says when Claude has
installed a newer crew that `crew apply` has not landed yet.

Two exceptions that are yours and are never synced: `integrations.json` beside
this file, and the machine-local overlay at `~/.config/cmux/crew-local`
(`crew-spec` and `config.json`; see `docs/SYNCING.md`).

State lives in two places. `~/.cache/cmux-crew` holds what can be rebuilt:
board targets, judgments, crew-resume's index. Deleting it costs labels and
nothing else. `~/.claude/crew` (mode 0700) holds what has to outlast what it
points at: the Wake's `artifacts.db` and the `kept/` copies. It keeps prompt
excerpts and copies of temp files, so it stays on this machine.

### Options

The plugin's options are where integrations are chosen: `/plugin` in Claude, or

```bash
claude plugin configure crew@seamux
```

| Option | What it turns on |
| --- | --- |
| `jira_site` | Jira: ticket chips on board rows and Jira keys in chat replies link to the site, and doctor checks `acli`. Blank is off. |
| `shortcut_workspace` | Shortcut: `sc-1234` in chat replies links to the story in this workspace (`app.shortcut.com/<slug>`). Blank is off. |
| `github_issues` | GitHub issue links on board rows |
| `beads` | Beads status chips on board rows whose branch names a bead, read with `bd`. With no `bd` installed, Beads is skipped and doctor notes it. |
| `observability_stack` | `datadog`, `splunk` or `grafana` for plans' observability checks; `none` is off |
| `main_repo` | the repo your worktrees come from, baked into `crew-worktree` and the helpers by `crew apply` |

`seamux options` renders the first five into `integrations.json` at every
session start, and `crew apply` does the same from `settings.json` for a
machine where no session has run since. It writes only when the content
changes, keeps every other key of the file, and leaves answers the old
installer recorded alone until an option is set.

`~/.config/ghostty/whimsy` is still not under version control. If you make a
dotfiles repo, take it then.

## Remote Control — the crew from your phone

Every `crew-worktree` session starts with `--remote-control "<repo>/<branch>"`
(added 2026-09-12; `CREW_REMOTE=0` opts out). That attaches the local session to
your claude.ai account: execution stays on this machine, the phone is a window.

What you get, with zero custom code:

- **claude.ai/code and the Claude iOS/Android app** list your sessions by
  worktree name — the session list reads like the board's ranking, minus the cat.
- From the phone you can **send prompts, approve permission prompts, stop
  tasks, view uncommitted diffs, and switch model/effort**.
- Phone pushes when an agent needs you: `agentPushNotifEnabled` (task done) and
  `inputNeededNotifEnabled` (permission prompts / questions), both wired by
  `seamux merge_settings`. Pushes are skipped while you are at the terminal.
- Sessions started before this change: type `/remote-control` in them.
- **Chat panes** have it too. A new chat's relay turns it on when the
  session would have had it (`seamux chat-relay --remote <repo>/<branch>`,
  through claude's `remote_control` control request, since `--remote-control`
  does nothing in `claude -p`). The Remote button among the chat's pills turns
  it on or off at any time and holds the claude.ai link (Copy link, Open).
- On another machine, `claude --teleport` resumes one of your remote sessions.

Limits, measured against the docs rather than hoped: there is **no API** for
listing or driving Remote Control sessions, so the crew board cannot act as a
remote controller — the claude.ai app is the remote surface. Sandboxed
workspaces (`crew-worktree --sandbox`) do not get the flag: the sandbox mounts
~/.claude read-only and remote control needs the host login; crew says so at
create time. Requires a claude.ai subscription login on this machine.

Plan sharing is a separate feature: see the deep-plan skill's "Share for
annotation" step — a plan published as a claude.ai artifact that invited
colleagues can annotate, with annotations pulled back into the working surface.
