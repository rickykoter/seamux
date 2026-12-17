# Review surfaces beyond the browser page

Read this when the review page is not the right surface, or when the work needs to go into a ticket tracker.

**Which surface, by host.** `deep-plan page <slug> [--review]` reports the
host (`deep-plan doctor` explains how it was detected; `SEAMUX_HOST`
overrides it):

| Host | The plan page | The quiz |
|---|---|---|
| seamux | the Dock shows it beside the terminal, served by crew | on the review page |
| desktop | `served at <url>`: open it with `preview_start` in the browser pane | the inline widget, or the review page in the pane |
| terminal | `served at <url>`: give the person the link | `<slug>.quiz.txt` |
| remote | none: nobody can reach the sandbox's localhost | `<slug>.quiz.txt`; share the plan with `deep-plan export-artifact <slug>` only after the person agrees to publish it |

deep-plan's own server starts on demand and stops after 30 idle minutes, so
an old link can go dead; run `deep-plan page` again for a fresh one.

**Two fallbacks when a browser is not the right surface**, both rendered for
every plan and both lettered identically to the review page:
`<slug>.widget.html` is a fragment for a rich client's inline widget (it
sends a runnable `grade` command back when answered), and
`<slug>.quiz.txt` is the plain-text quiz for a terminal session — `cat` it,
let the human answer, then run the command it prints. Reach for the text
quiz rather than reading questions out of the HTML.

**To park the work in a tracker**, use `~/.claude/plans/<slug>.cutover/`,
written on every render: one self-contained `.epic.html` for the parent
(diagrams render offline) and one `NN-*.md` per increment, each written to
be read alone by someone who will not open the epic first. Its `README.md`
says what goes where. The quiz and the answer key are deliberately not in
it — both carry the answers, and a directory attached to a ticket is the
worst place for them.

**To hand the work off on its ticket**, run `deep-plan handoff <slug>`. It
writes `~/.claude/plans/<slug>.handoff.md`: the branch's PRs (from `gh`),
each increment's commits and its checks with what was seen, the cutover
steps (the spec's `verification` commands and any increment that waits on a
person), and the plan's open notes. `--post <KEY>` sends it to Jira as a
comment through `acli`. That is a write to an outside system, so it prints
the text and the command first and posts only on a yes typed at the
terminal. Pass `--yes` only when the person said so, every time, as for
publishing.

**What each increment landed** is on the working page. The Heads Up at
the top shows every increment as a step: its status, its checks' mark and
its commit count, and the plan's PR. Each step links to the increment's
card. A plan of more than nine increments folds its done run and the
increments still to come into one step each, with a thin line of the
whole plan underneath; in a family, each plan gets a lane. Each card folds
its commits behind a count; the card being built shows them open. A commit
belongs to the increment that had started when it was authored, and one
made within three minutes of a done belongs to the increment that closed
(the same rule handoff uses). A sha links to GitHub when origin is there.
Paths edited outside the increment's files fold into a tree past three.
The page never reaches the network: PRs come from a cache that
`deep-plan landed <slug>` refreshes through `gh`. The served page asks for
that refresh at most once a minute, and a refresh that changed something
re-renders the page.

**To bring older plans onto the current pages** (a new engine, or the human
asks to redraw or replan them): `deep-plan redraw --all --dry-run` lists
every plan and how many diagrams lack an overview, and `deep-plan redraw
--all` (or one slug) re-renders their surfaces with spec and state untouched.
A plan rendered before End state maps has none, and redraw cannot add one
(it never reads the repo): `deep-plan map --all` (or one slug) builds each
live plan's map from its archived spec and root, then redraws it.
Overviews need an author: `deep-plan overviews <slug>` prints each diagram's
mermaid; draft a plain-words version of each (four to six boxes, no code
names), write them as `{"<n>": "<mermaid>"}` to a file, and run `deep-plan
overviews <slug> <file>`. It refuses the whole file if any overview fails to
parse, then patches the archived and authored specs and redraws. An overview
is not an amendment: it moves no spec hash, so no drift is flagged. Ask the
human before drafting overviews for many plans at once.
