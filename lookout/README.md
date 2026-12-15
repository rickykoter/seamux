# lookout: review a diff with the agent

Part of [regatta](../README.md). Install and setup are in the [main README](../README.md#setup).

Want it for your own repo? Send your agent to [lookout's adopting guide](ADOPTING.md).

> **In short**
> - **What:** puts a diff on a page beside the terminal, files ranked by
>   risk, and has a fresh reviewer agent file findings under their lines.
>   You and the agent talk them through in threads.
> - **Use it:** ask Claude to "review this branch", or run `/lookout`.
>   `lookout open` takes a branch, `--range A..B`, `--worktree`, `--patch
>   FILE`, or one agent turn (`--turn last`).
> - **The rule that matters:** only you close a finding. `lookout gate`
>   passes when no blocker or major is open, and a deep-plan increment can
>   wait on it.
> - **Needs:** Claude Code and `node`. It runs in a terminal, Claude
>   desktop, the regatta app or a cloud session, with no app needed.
>   Opening a review never touches your git index.

![a lookout review: files by risk on the left, the group's note above a split diff of the checkout route, and a minor finding under the line it names](../docs/demo/media/lo-risk.png)

## How it works

```mermaid
flowchart TD
  A["lookout open"] --> B["rank files by risk and group them"]
  B --> C["fresh reviewer (one agent or the panel)"]
  C --> D["findings, notes, assumptions"]
  D --> E["claims check: a second agent"]
  E --> F["you and the agent in threads"]
  F --> G["agent fixes, marks addressed"]
  G --> H{"you resolve or dismiss"}
  H --> I["lookout gate passes"]
```

The agent that wrote the code never reviews it. `lookout prompt <id>`
prints the brief for one fresh subagent: the diff, the files riskiest first,
the rubric and the JSON to write. Each finding quotes the code it rests on
and names a failure scenario, and `lookout findings add` rejects a quote
that is not on that line. A second fresh agent then tries to break each
assumption the reviewer wrote down. You read it all on the page and close
what is done.

[![lookout: one review's findings printed in a terminal and drawn as cards in a chat](../docs/img/film/lookout-print-vs-chat.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/lookout.mp4)

**lookout up close** (57 s): the same review as printed findings in a terminal and as cards in a chat, files sorted by risk, group notes with the assumptions the change makes, and the rule that only you close a finding. Click the poster to play it.

| | |
|---|---|
| ![the review page: files by risk, a major finding under its line with a failing scenario and evidence](../docs/img/film/lookout-review.jpg) | ![a group's note: why it is risky, what it assumes, and the files it covers](../docs/img/film/lookout-notes.jpg) |
| Files sorted by risk, findings under their lines. | A group's note and the assumptions it lists. |


## The page

The layout is VS Code's Source Control view: changed files on the left, one
file's diff on the right, split or unified (`v`), `j`/`k` between files and
`n`/`p` between findings. Highlighting covers each side's whole file, and
changed words are marked. Lockfiles, generated and very large files start
collapsed. Keys and the rest of the page: [references/page.md](references/page.md).

The file list has two orders. **Path** is a folder tree. **Risk** puts the
riskiest files first, in high, medium and low bands, with related files
grouped: one imports the other, a test and its source, a finding that names
both. The reason a group holds together is in its tooltip and on the
Overview. Risk blends plain signals (how much changed, whether the path is
auth, a schema, a server or config, whether it is only tests) with one Jev
score per file from TypeSafe. Only paths and line counts go to TypeSafe
unless `.seamux/lookout.json` has `{"sendContent": true}`. TypeSafe needs a
key and the `seamux` CLI; without them the page says it ranks on the
signals alone.

The page is live when a server serves it: lookout's own, started on demand,
or crew's in the regatta app. Click a line number to comment, reply
under a finding, resolve or dismiss it. What you write reaches the agent at
its next prompt, and its replies show without a reload. Opened as a file,
the page is read-only; `lookout serve --url /review/<id>` prints a live
link.

## Findings

The reviewer looks for correctness, security, performance and
maintainability defects, plus code smells (minor or nit only, judged
against the repo's CLAUDE.md or AGENTS.md) and broken cross-system
assumptions. Each finding has a severity: blocker, major, minor or nit.

Only you close a finding. The agent can reply and mark one addressed. It
can resolve or dismiss only when the review was opened with
`--agent-may-close`, which a plan sets with `review.agentMayClose`.

After fixes, `lookout prompt <id> --round` briefs one fresh agent to
re-review what was addressed.

**The review panel.** `lookout open --reviewer panel` (or `reviewer` in
`.seamux/lookout.json`, or a plan's `review.reviewer`) runs the
`/lookout:review` workflow instead of one agent: a lead, three finders that
each take one dimension, a skeptic that tries to refute each blocker or
major, and the claims check. It reports what the skeptics dropped and what
they could not settle. It costs several times the tokens of one reviewer.

## Group notes and the claims check

Alongside findings, the reviewer writes a note for each risky group: why it
is risky, the direction it moves the design, what to check by hand at which
lines, and which fundamentals it touches. A review with notes opens on an
**Overview** (`o`) that lists the groups riskiest first.

![the Overview: each group's note with what to watch, and a quiz question waiting for an answer](../docs/demo/media/lo-overview.png)

A note also lists what the change assumes about code outside the diff, each
assumption cited to the line that makes it true, anywhere in the repo. A
note on a contract file (a message schema, a .proto, an OpenAPI document, a
migration, or a glob in `.seamux/lookout.json` `contracts`) must carry one.
`lookout findings add` refuses a citation to a missing file or a line past
its end.

A reviewer is not trusted on its own assumptions. `lookout gate` exits 4
until a second fresh agent has tried to break each one (`lookout prompt
<id> --claims`, stored with `lookout claims add`). Each ends up held, broken
(a CONFIRMED `cross-system` finding) or unchecked (a PLAUSIBLE one).

**The quiz.** `lookout open --quiz` (or `{"quiz": true}` in
`.seamux/lookout.json`, or a plan's `review.quiz`) puts a question on each
high-risk group and hides its note until you answer, so you form your own
reading first. It never gates. A wrong answer reaches the agent at your next
prompt.

## Reviewing one agent turn

A hook snapshots the working tree when you send a prompt and when a turn
ends, under `refs/seamux/turns/`, never on a branch. `lookout open --turn
last` reviews only what the last turn did, `--since-prompt` everything since
your last prompt, and `lookout turns` lists the snapshots.

## In a plan

deep-plan opens a review for each increment you chose (`--plan <slug> --inc
<n>`), and the increment cannot be done until its gate passes. The page then
has a **Map** view (`m`): the plan's End state map held against the diff,
flagging files the plan named but the diff never touched, and files the
diff touched that the plan never named. A group that heads somewhere the
increment does not say is filed as a `plan-drift` finding, major or worse.
See [Checks before done](../deep-plan/README.md#checks-before-done).

On a plain branch nothing gates on the review: it is a conversation.

## Following a pull request

When the branch has an open pull request, a strip under the page header
shows it, how far its head is past the review, and its checks. GitHub's
review threads sit on their lines beside lookout's findings, and a finding
whose code changed on the PR's head is marked stale. `lookout gh post <id>
f1 f3` posts findings as one GitHub review, only when you ask. lookout
never answers or resolves GitHub's threads itself.

In the regatta app, the Lookout tab follows a change from review to release:
Review, PR, Merge and Land, and raises a banner for someone else's comment
or a red check.

## In a cloud session

Nobody can reach a sandbox's localhost, so there is no live page. Run
`lookout install-repo` once and commit `.claude/` so cloud sessions have
lookout ([ADOPTING.md](../ADOPTING.md#3-cloud-sessions)). There,
`lookout export-artifact` makes the review a private Artifact page,
published only when you say yes, and `lookout pull` brings your comments
and closes back.

## Commands

```text
lookout open [--base REF | --worktree | --range A..B | --patch FILE | --turn last | --since-prompt]
             [--reviewer agent|panel] [--quiz] [--agent-may-close] [--plan SLUG --inc N]
lookout prompt <id> [--round | --claims]      the brief for one fresh agent
lookout findings add|list <id>                lookout claims add <id> <file>
lookout reply <id> <f#|t#> <text>             lookout address <id> <f#> [note]
lookout gate <id>        0 pass, 1 blocker or major open, 3 no review, 4 claims check owed
lookout gh link|sync|status|post <id>         lookout turns
lookout serve --url /review/<id>              lookout export-artifact | pull | install-repo
lookout setup | engine                        the ~/.local/bin shim, the engine in use
```

`lookout help` has every flag. The agent's side is [SKILL.md](SKILL.md).
