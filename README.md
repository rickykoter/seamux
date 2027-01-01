# regatta

regatta helps you run many Claude Code agents at once and keep track of them.
It is a set of Claude Code plugins. Take the one you came for, or all of them.

> **Want to steal it?** Send your agent to [ADOPTING.md](ADOPTING.md). It
> walks an agent through what to ask you first, how much of regatta to take,
> how to fit it to your repo and how to keep a fork of your own. Each plugin
> has its own guide, linked in the table below: take one skill without the
> rest.

**How it knows it's done.** This is what's getting most of our development
right now: work you can hand off, because the agent has to prove it. A
different model judges the change by using it
([sealed scenarios](deep-plan/README.md#scenarios-a-judge-that-uses-the-change)),
a pass has to leave evidence you can watch, and a policy says how far a change
may go without you. Click to play the film (5 min 26 s, technical).

[![How it knows it's done: the judge's own recording of a checkout run, with its screenshots and log](docs/img/film/proof.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/proof.mp4)

regatta was called seamux, and the names that scripts and installs depend on
still say so: the `seamux` command, `SEAMUX_*` variables, a repo's `.seamux/`
folder, the seamux marketplace and repo, and the seamux-mods plugin. They
change in a later step, with a fallback for the old name
([ADR 0133](docs/adr/0133-regatta-is-the-product-s-name-in-everything-a-person-reads-t.md)).

| plugin | what it does | runs on | adopt |
|---|---|---|---|
| **crew** | A board in the regatta app's Dock that ranks your worktrees by which one needs you next. | macOS, with the regatta app | [guide](crew/ADOPTING.md) |
| **deep-plan** | Turns "make a plan" into a page you review, with a short quiz. The agent can't edit until you approve each increment, and can't call an increment done until its checks pass. | Claude Code or agy | [guide](deep-plan/ADOPTING.md) |
| **restack** | Rebases a stack of branches onto a moved base and regenerates conflicting generated files instead of making you merge them. | Claude Code or agy | [guide](restack/ADOPTING.md) |
| **lookout** | Opens a diff beside the terminal, riskiest files first, with a reviewer's findings on their lines for you and the agent to talk through. A plan can make an increment wait on its review. | Claude Code or agy | [guide](lookout/ADOPTING.md) |
| **humanize** | Rewrites prose so it reads like a careful human wrote it: strips AI writing tells and untangles sentences that are hard to parse. Other regatta skills use it on the text they write. | Claude Code or agy | [guide](humanize/ADOPTING.md) |
| **chartroom** | Draws the UX mocks, architecture views and domain maps you'd otherwise ask an Artifact for, keeps them with the repo, and shows them in a studio beside the terminal, where you pin comments, flip versions and pick an option. Publishes only on your yes. | Claude Code or agy | [guide](chartroom/ADOPTING.md) |
| **spyglass** | Inspects local video files and screen recordings by rendering one timestamped contact sheet first, then pulling full-resolution frames only at the moments that matter. Uses `ffmpeg` when installed and degrades to native macOS AVFoundation with no extra installs. | macOS (or anywhere with `ffmpeg`) | [guide](spyglass/ADOPTING.md) |
| **bosun** | A skill for the Bosun, a read-only Claude session the regatta app keeps over your code root. It gives sitreps, answers with a source on every fact, and hands real work to a new workspace. Any other session can ask it a question. | macOS, with the regatta app on tmux | [guide](bosun/ADOPTING.md) |
| **seamux-mods** *(optional)* | Draws deep-plan inside the terminal: a plan pane, a `go next` prompt when the gate blocks an edit, and the plan in the status line. | Claude Code 2.1.287+ | [guide](seamux-mods/ADOPTING.md) |

deep-plan and lookout don't need the regatta app. They serve their own pages in Claude
desktop or a terminal, a repo can carry them into claude.ai/code cloud
sessions, and a plan can sync through git so several machines and people
work it together. See [Where it runs](#where-it-runs) and
[Working as a team](#working-as-a-team).

Both work through plain files, commands and exit codes, so other tools,
models and harnesses can feed them or read what they produce:

| | deep-plan | lookout |
|---|---|---|
| takes | a sentence in chat, a JSON spec any tool can write, or a link to an issue, PR, failed CI run or Jira key (`deep-plan intake`) | a branch, a commit range, the working tree, or a `.patch` file with no repository; a plan's map with `--plan-map` |
| gives | the plan as markdown, `<slug>.approved.md` as the agreed snapshot, the end-state map as `<slug>.map.json`, `status --json`, and lessons in `.seamux/lessons.md` | findings as JSON, and `lookout gate` exit codes: 0 clear, 1 held, 3 not reviewed yet |
| you configure | recipes in `.seamux/verify.json`: any shell command as a test, plus e2e, browser, review and CI checks, matched to paths | `.seamux/lookout.json`: the quiz, edge providers, and what System-1 sees (`sendContent`) |
| other agents | its verbs are a node CLI that any agent or script can call; the gate that holds edits is a Claude Code hook | `lookout prompt` prints the reviewer brief for any model, and `lookout findings add` takes its JSON back |

Neither needs a service. Where there is no browser, the quiz comes as text,
and plan state can live in the repo or on a git branch.

Out of the box you only need git and GitHub. If your team uses Jira, GitHub
Issues, Datadog, Splunk or Grafana, turn those on in the crew plugin's options and the
board and the planner will use them. With Remote Control on, the same board
shows up in the Claude phone app.

**Quick start**

```sh
git clone https://github.com/rickykoter/seamux ~/code/seamux
cd ~/code/seamux && ./install.sh
```

Then ask Claude for a "deep plan" of any change. [Setup](#setup) has the
details and the options. Rolling it out to a team, or to cloud sessions?
Read [ADOPTING.md](ADOPTING.md).

**Setting up with an agent?** Point it at
[Install or update with an agent](#install-or-update-with-an-agent). It
covers a first install and an update, and what to ask you along the way.

**Contents:** [Tour](#tour) ·
[How a change runs](#how-a-change-runs) ·
[Where it runs](#where-it-runs) ·
[Working as a team](#working-as-a-team) ·
[Plugins](#plugins) ·
[Other vendors' agents](#other-vendors-agents) ·
[Setup](#setup) ·
[Configuration](#configuration) ·
[Security notes](#security-notes) ·
[Layout](#layout)

## Tour

Eight short films of regatta, and a [longer one](https://github.com/rickykoter/seamux/releases/download/site-media/proof.mp4) on how
deep-plan knows a change is done. The windows are the real regatta app running
against a demo backend and a small demo shop repo. The Claude sessions in
them are scripted; the restack and humanize runs, the scanner output and
lookout's findings come from real runs. Click a poster to play the film (an
mp4 in the repo's `site-media` release).

Where a film shows a session, it shows the same work twice: in a Claude Code
terminal and in a [chat pane](#chat-panes).

| | |
|---|---|
| [![the app tour: a Claude Code terminal and a chat pane side by side, running the same restack](docs/img/film/app-tour-chat-vs-terminal.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/app-tour.mp4)<br>**The app tour** (96 s). A workspace from one form, ready work from Beads, a session as a terminal or as a chat, subagent lanes, a held command. | [![families: the parent's Claude Code terminal beside the Dock, where the parent plan and its two children share one card](docs/img/film/families-parent.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/families.mp4)<br>**Families and the cloud** (70 s). One goal split into workstreams, each a terminal or a chat, and how a workstream in a cloud session joins through the plan's git branch. |
| [![deep-plan: a plan's review page with its section rail](docs/img/film/deep-plan-review.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/deep-plan.mp4)<br>**deep-plan up close** (73 s). Argue the goal first, forks as questions, the plan as a page, the gate and its refusals, checks, and scenarios sealed before the code and judged by a separate agent. | [![lookout: the same review's findings printed in a terminal and drawn as cards in a chat](docs/img/film/lookout-print-vs-chat.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/lookout.mp4)<br>**lookout up close** (57 s). Findings as cards or as printed text, files sorted by risk, group notes with their assumptions, and only you close a finding. |
| [![restack: one run in a terminal and in a chat](docs/img/film/restack-chat-vs-terminal.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/restack.mp4)<br>**restack up close** (45 s). Two stacked branches rebased onto a moved main, the route table regenerated instead of merged, and a push that is printed, never run. | [![humanize: the scan, rewrite and rescan in a terminal and in a chat](docs/img/film/humanize-chat-vs-terminal.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/humanize.mp4)<br>**humanize up close** (41 s). A 77-word pull request description scanned, rewritten to 35 words with the same facts, and scanned again. |
| [![where it runs: the host cards for Claude desktop and Orca](docs/img/film/where-it-runs.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/where.mp4)<br>**Where it runs** (62 s). The same pages in the regatta app, a terminal, Claude desktop, Orca and a cloud session, and how to tell which one you are in. | [![the crew board: a question card, a held command and a family](docs/img/film/board-cards.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/board.mp4)<br>**The board** (48 s). Every worktree as a card, why each one needs you, a family nested in its parent, and what Reclaim removes after a merge. |

| | |
|---|---|
| ![the Dock: the board on the left, checkout-flow's Claude and its question in the middle, and the plan page beside it](docs/demo/media/app-dock.png) | ![a chat pane: a hook's refusal and bash-guard's block as cards, the plan's checks, and the plan page beside it](docs/demo/media/app-chat-plan.png) |
| The Dock. The card that needs you comes first, and the page beside the terminal follows the workspace. | The same session as a chat. The gate's refusal and bash-guard's block are cards with buttons. |

## How a change runs

You ask Claude for a deep plan. From there a change moves down one line, and
each station leaves something you can check before the next one starts.

| station | who | command | leaves |
|---|---|---|---|
| **Intake** *(for a bug)* | the agent | `deep-plan intake <link>` | a seed from the issue, PR, CI run or Jira key: the report, failing checks, log tails and the tests they name |
| **Plan** | the agent asks, you answer | `deep-plan render <spec> --root <worktree>` | a plan page with a map of the end state, decisions, cited facts, risks and diagrams |
| **Align** | you | `deep-plan grade <slug> q1=a q2=c …` | a short quiz passed, and the plan as agreed in `<slug>.approved.md` |
| **Go** | you, a family's parent agent, or auto-go once the last increment's checks pass | `deep-plan go <slug> next` | one open increment; the gate refuses every edit outside it |
| **Build** | the agent | edits inside the increment | commits, one increment at a time |
| **Prove** | the engine, and you for manual checks | `deep-plan check run <slug> <n>` | a verdict per check; `done` waits for all of them, and three failed runs in a row block the increment for a re-plan |
| **Review** | a fresh reviewer agent; you close what matters | `lookout gate --plan <slug> --inc <n>` | findings on their lines, and the plan's map held against the diff; an open blocker or major holds the gate |
| **Ship** | you, or `deep-plan ship` as far as the repo's policy allows | `deep-plan deliver <slug>`, then `deep-plan ship <slug>` | a reviewed branch, its evidence, and tickets if you want them; a PR opened, or merged once every gate passes |
| **Retro** | you, with the agent | `deep-plan retro <slug>` | the plan's misses kept, merged or dropped as rules in `.seamux/lessons.md` |
| **Land** | the app, after the merge | `kind: "land"` recipes in `.seamux/verify.json` | each recipe's stages timed, the live version against the merge, links such as a rollout notebook, in the Lookout tab |

You give each go yourself unless the plan opts into auto-go
(`"go": "auto"` in its spec). Then a `done` whose checks all passed gives
the next increment its go. Each increment is committed first, and a plan
can also have the branch pushed to a draft PR between them. The first go is still yours, and an increment can be
marked to stop the chain and wait for you.

When a check fails, the agent fixes the cause and runs it again without
asking you how. A check can also wait on the PR's CI. After three failed
runs in a row (or the spec's `retry.max`) the increment blocks and the
agent has to re-plan, since three missed fixes mean the plan has the
problem wrong. Only your go moves it again, and that also restarts the
count.

A big goal does not have to run down one line. A parent plan splits it into
workstreams, each its own plan, worktree and agent, and they join at the end
(see [Families](#families-one-goal-parallel-workstreams)). restack moves a
branch onto its moved base without hand-merging generated files, and in the
regatta app the crew board shows every worktree on the line, ranked by which one needs
you next.

**deep-plan up close** (63 s). A live agent plans a coupon feature from
scratch: it reads the code, asks the forks, and renders the plan. Then each
section of the page and why it is there, the recipes in
`.seamux/verify.json`, and `check run` with unit tests and a real browser.

[![a plan's review page with its section rail](docs/img/film/deep-plan-review.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/deep-plan.mp4)

**deep-plan up close** (73 s). Click the poster to play it.

## A software factory: hidden scenarios, a policy per path, packs

Three gates let a repo hand more of the line to the agents without
trusting the agent that builds a change to grade it.

**Scenarios.** After the grade, `deep-plan scenarios write <slug>` has a
separate model draft acceptance scenarios from the approved plan. They are
kept outside the repo, where the gate refuses the building session's
reads and logs each attempt. You read and edit them with `deep-plan
scenarios show <slug>` in your own shell. A check of kind `scenarios` has
a different model judge them by running the change in a throwaway
worktree, with the person's stores swapped for temp folders. The builder
learns only each title, its score and the hints you allowed.

**What the judge kept.** The judge saves what it judged by: screenshots,
logs, and for a scenario about a page, a video of the whole session. Each
screenshot records its moment in that video. A page scenario that passes
with no video still passes, and the check run counts how many kept none.
On the scenarios page each score's video comes first, with a mark at each
screenshot's moment; a click on a screenshot moves the video there and
pauses it, and its expand button opens it full size. The page refreshes
itself when a new verdict or revision lands. `deep-plan proof --attach`
puts the same video and screenshots on the PR, each screenshot captioned
with its time; a video over 10 MB is left out with a note.

![the scenarios page for a passing scenario, "A saved note survives a reload": the judge's video of the session first, paused at 0:03 with the note saved, four marks under it, then the four screenshots at 0:00, 0:02, 0:03 and 0:03, the third outlined as the one the video is at](docs/img/scenarios-video.png)

**A policy per path.** `.seamux/policy.json` sets how far work on each
path goes alone: `supervised`, `auto-go`, `auto-pr` or `auto-merge`. It is
read from the base branch, so a branch cannot raise its own level, and a
change takes the lowest level of its files. Render refuses an auto plan
above an increment's ceiling. After deliver, `deep-plan ship <slug>` opens
the PR at auto-pr. At auto-merge it merges once the delivery review is
closed, the scenarios pass, the PR checks are green and the branch leaves
`.seamux/` alone. A landing's write steps still wait for you at every
level. A repo with no policy works as before.

**Packs.** `deep-plan pack add node-web` (or `github-actions`, or a
folder, or a git URL) merges a stack's recipes, land recipes, scenarios
harness, policy draft, MCP servers and skills into the repo, and stamps
each item in `.seamux/packs.json`. It adds policy entries only for paths
your policy does not cover, at most at its default. `pack check` shows
what drifted, and `pack update` re-merges only what nobody edited. This
repo carries its own `seamux` pack.

Details: [scenarios](deep-plan/references/scenarios.md),
[policy and ship](deep-plan/references/policy.md),
[packs](deep-plan/references/packs.md).

The plugins in detail: [deep-plan](deep-plan/README.md),
[lookout](lookout/README.md), [restack](restack/README.md),
[humanize](humanize/README.md), [chartroom](chartroom/README.md), [spyglass](spyglass/README.md), [crew](crew/README.md),
[bosun](bosun/README.md) and [seamux-mods](seamux-mods/README.md).


## Where it runs

Each plugin works out where Claude is running and sends every page somewhere
that host can show it.

| host | detected by | pages | plan state |
|---|---|---|---|
| the regatta app's own tmux | `SEAMUX_PANE_ID` | crew's server; the app's Dock lists the plan, reviews and questions beside the terminal, so nothing opens, and a pick on a question page is typed into the pane through tmux | `~/.claude` |
| an Orca terminal or agent pane | `ORCA_WORKTREE_ID` or `ORCA_AGENT_SESSION_ID` | the plugin's own server; the page opens in an Orca browser tab beside the terminal, one tab each for plans, reviews, questions and charts, so a later page of the same kind loads in its tab | `~/.claude` |
| Claude desktop | `CLAUDE_CODE_ENTRYPOINT` | the plugin's own server; Claude opens it in the app's browser pane | `~/.claude` |
| a terminal | none of the others | the plugin's own server; you open the printed link | `~/.claude` |
| claude.ai/code cloud | `CLAUDE_CODE_REMOTE=true` | no live page; a review is shared as an Artifact | the repo, under `.seamux/state/` (kept out of git) |
| CI | no signal, or `SEAMUX_HOST=terminal` | none; checks and verdicts are the output | whatever the job restores |

Outside the regatta app, deep-plan and lookout each start a small server on 127.0.0.1
when a page is first wanted and stop it after 30 idle minutes. Every verb
that opens a page prints `served at <url> (host: …)`. `deep-plan doctor`
says which host it detected, and `SEAMUX_HOST=seamux|orca|desktop|terminal|remote`
overrides it. Browser checks run through Playwright and headless Chromium
on every host.

A cloud session does not install the plugins a repo enables, so the repo
carries them. Run these once and commit `.claude/`:

```bash
deep-plan install-repo
```

```bash
lookout install-repo
```

Each copies its plugin into `.claude/skills/<plugin>/` and merges its hooks
into `.claude/settings.json`. The hooks run only in a cloud session (or with
`SEAMUX_REPO_HOOKS=1`), so your own machine keeps using the installed
plugins, and `install-repo --check` says when the repo's copy is behind.
[ADOPTING.md](ADOPTING.md) covers the rollout, including what a
cloud session needs to push.

[![where it runs: the host cards for Claude desktop and Orca, with the host line deep-plan doctor prints](docs/img/film/where-it-runs.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/where.mp4)

A 62-second film of the same pages in the regatta app, a terminal, Claude desktop, Orca and a cloud session. The host lines on screen are real `deep-plan doctor` and `lookout` output.

## Working as a team

### Families: one goal, parallel workstreams

A parent plan names its workstreams in a `workstreams` block. Each one is a
plan of its own, in its own worktree, with its own agent and gate, and each
claims the files it owns. A child waits on the parent increments it depends
on, hears what its siblings finished at its next prompt, and is flagged when
it edits a sibling's files. With `go: "parent"`, the parent agent gives a
child its go once the child's checks pass, so you are not needed for every
increment; you can still hold a child or take its go back. The parent
checks the whole at the end, and one review reads every member's delivery.
More in [deep-plan's README](deep-plan/README.md#families-parallel-workstreams-with-one-goal).

[![families: the parent in a terminal beside the Dock, where the family is one card](docs/img/film/families-parent.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/families.mp4)

**Families and the cloud** (70 s). Click the poster to play it.

### Shared plan state

A plan whose spec sets `share` keeps its state on a git branch of its own,
`seamux-state/<slug>`, so a laptop, a teammate's machine and a cloud sandbox
all see the same plan. Every transition pushes the branch, and a session
pulls it when it starts. When two sessions push at the same moment, the
later one merges and pushes again, so a go or a verdict is never lost. A
family child shares through its parent, on a branch of its own, and a child
waiting for its go pulls while it waits. `deliver` and `close` turn the
branch into an archive tag. A plan that does not share stays on its machine,
and `deep-plan export-state` and `import-state` still carry it by hand.

The branch carries the plan's quiz answers, so share with people who may
see them. Exempt `seamux-state/*` from branch protection, and in cloud
sessions make sure the Claude GitHub App has access to the repo: without it
the sandbox can pull but not push. Details: [deep-plan's README](deep-plan/README.md#sharing-a-plans-state).

### Notes: side findings that outlive the increment

A bug or idea found mid-increment that belongs to no part of the plan goes
into `deep-plan note "..."`, filed under the plan and increment it came
from. Notes travel with the plan's state (its branch, or `export-state`),
every session in the repo hears new ones once at its next prompt, and
`deep-plan notes` lists the open ones. A plan cannot end while it has open
notes: each is closed with a reason or moved into a live plan. Details:
[deep-plan's README](deep-plan/README.md#notes-side-findings).

### Lessons: a plan's misses reach the next plan

When you correct the agent, it files the miss with `deep-plan lesson
"..."`. The engine files its own at a failed quiz, a `done --force`, a
review held by a blocker or major, and the retry cap. Before a plan closes
or delivers, `deep-plan retro` walks you through each one: keep it as a
rule with the paths it applies to, merge it into an existing rule, or drop
it. The rules live in the repo's committed `.seamux/lessons.md`, at most 30
of them. Every session hears the file at start, and render warns when a
plan touches a lesson's paths without saying how it heeds it. Details:
[deep-plan's README](deep-plan/README.md#lessons-misses-that-reach-the-next-plan).

### Reviews across machines

lookout's review page works the same in the regatta app, desktop and a terminal. A
cloud session has no live page, so its review is published as an Artifact
on your say-so, and `lookout pull` brings the comments and closes back as
data, marked unverified. Only a person closes a blocker or a major, unless
the plan lets the agent.

## Plugins

### crew: the board

#### Board

One row per worktree, sorted by urgency: needs you, broken, working,
done, quiet. Each row shows its plan's gate, a progress dial, the branch and
PR (both clickable), today's spend, and one-tap chips. `go 3`, for example,
approves a plan increment without leaving the Dock. When nothing needs you,
the cat naps.

A deep-plan family is one card: the parent's row, with each workstream
nested inside it as a compact bar with its dial, gate, a line of status and
its `go` chip. Click a bar to open the workstream's full card and jump to
its session.

![the crew board: a family card whose parent waits on an answer, with its two workstreams nested inside (auth-ui opened, its gate shut, with go chips; auth-api collapsed and done), and a quiet row below](docs/img/board.png)

[![the crew board: a card that needs you, a card holding a command bash-guard stopped, and the family card nested below](docs/img/film/board-cards.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/board.mp4)

A 48-second film of the board in the regatta app: the question and the held command on their cards, a family nested in its parent, and what Reclaim would remove. The windows are the real app on a demo backend, and the session is scripted.

#### Notifications

The board's footer lists what regatta told you in the last five hours, newest
first: each question, block, finished turn, limit stop and resume that gave up.
Banners regatta skipped because you were already looking at that pane are there
too, greyed, so you can tell what you missed. Collapsed, it shows the newest.
Click one to go to its pane. The app's search (⌘K) shows the newest three as
well, and `crew-digest` opens with them. They all read one log in
`~/.claude/crew/notifications`, and no model writes it. More in
[the board README](crew/board/README.md#the-notifications-footer).

#### Hide, settle and resume when the limit resets

Ways a row gets out of your way until it needs you. They live in the app:
the board's ⋯ menu offers them only in the app's Dock. Hidden rows sit
in one collapsed "hidden" shelf at the foot of the rail, each saying why.

- **Hide** a row until it needs you, for 1 hour, for 3 hours, until
  tomorrow 9am, until Monday 9am, or until you bring it back. A timed row
  says when it comes back. A question, a shut gate or a review brings it
  back early. Red CI or a conflict waits until the time is up.
- **Park** a row to hide it with nothing running. Its terminal and Claude
  close now, or when the turn ends if one is running, and the session is
  kept. Show it again from the hidden shelf or the search palette and the
  workspace reopens with Claude resumed. Park refuses when something else
  (a dev server, a build) runs in the workspace, or a plan holds it. Bringing back
  any hidden row whose terminal was closed reopens it on its newest session.
- **Settle** needs no click. A row whose PR merged, with no agent working
  and no pane activity for 2 hours, moves to the hidden shelf as "merged
  and idle". Any new activity brings it back. `"settleHours"` in
  `~/.config/cmux/crew-local/config.json` changes the wait.
- **Resume when the limit resets.** When a usage limit stops a session, its row says
  which limit and when it resets, and you get a notification. Arm the
  worktree from the ⋯ menu, and when the limit resets the app types
  `continue` into that session. It reads the screen first and refuses if a
  turn is running or a question is open, types once, and checks that the
  turn started. On usage billing an armed session that got a rate limit is
  retried at 2, 5 and 15 minutes; a spend cap is never retried. An unarmed
  stopped row moves to needs-you. `"resumePrompt"` in the same config file
  changes the text. Reset times come from crew's status line, so with
  another status line a stop has no reset time and nothing is typed.
- **Claude Code updates.** When a session shows Claude Code's update
  notice, a card at the top of the Dock offers the upgrade. Only its
  Upgrade button runs `brew upgrade claude-code@latest`, and it runs once.
  A running session keeps the old build until it restarts, so the app then
  restarts each one with `claude --resume`, one at a time, but only when
  the session is fully at rest and its prompt cache has gone cold. At
  rest means idle, with no background task of any kind (monitors
  included), no background shell running and no question open. The app
  also skips the pane you are in. Cold means nothing has happened in the
  pane for longer than its cache lasts: 5 minutes when its transcript
  shows 5-minute cache writes, otherwise `"updateColdMinutes"` in the same
  config file (60 by default). Each restart goes in the notification log,
  and the card lists the sessions still waiting and why. Chat panes are
  not restarted.

Snoozed and settled rows stay out of the tallies.

#### Usage

Tokens against your 5-hour and weekly budgets, a 21-day history, and dollars
per workspace, so a worktree that is quietly burning money stands out.

![the /usage dashboard: window budget, daily bars, weekly budget by model, per-workspace dollars](docs/img/usage.png)

#### Cache

Every prompt uses a server-side cache. When it expires, the next prompt
writes your whole context back into it at a premium. Most expiries are a
session left idle past the cache's lifetime (five minutes or an hour,
depending on how you pay), and you normally don't notice until the bill.
crew makes it visible:

- The status line shows the time left: `🧊 cache 42m`, then
  `🧊 cache cold in 8m` for the last 10 minutes, then `🧊 cache cold`.
- An idle session holding over 200k tokens posts a desktop notification 10
  minutes before its cache goes cold. A chat shows its Compact button then too.
- When a turn re-writes the cache, you're told once how many tokens were
  re-cached and why (it had gone cold, the model changed, Claude Code was
  updated). A compaction is left out, since you'd know.
- `/usage` keeps the weekly tally: re-cached tokens, their causes, and the
  sessions that cost the most.

Detection reads your local transcripts, not the API, and the cache lifetime
comes from your settings and billing mode, or, when those say nothing, from
what your last request wrote.

![the Cache re-writes panel on /usage: tokens re-cached this week, counts by cause, and the sessions that re-cached the most](docs/img/cache-usage.png)

What to do with a warning:

- A break you already took is a sunk cost. You only pay for the re-cache if
  you prompt again, so a session that was nearly done can just lapse.
- A cold cache is the cheap time for disruptive changes like switching
  model, toggling a plugin or upgrading, since each of those breaks the cache
  anyway.
- If you're coming back to a big session later, compact it before the cache
  goes cold: that reads the context at about a tenth of the normal input price,
  where a cold re-read costs up to double it.
- Otherwise, answer a warning only with a prompt you meant to send. Prompting
  just to keep the cache warm spends real tokens to protect hypothetical ones.

More in [crew's README](crew/README.md).

### deep-plan: plans you approve one step at a time

The agent questions your goal, asks about every fork that would be hard to
undo, and checks what it isn't sure of before it writes a plan. The plan
opens as a page with a short quiz. The agent can't edit until the quiz
passes and you say `go`, one increment at a time, and can't call an
increment done until its checks pass. A plan can opt into auto-go, where
each increment that passes its checks gives the next its go. The page opens
with the plan's context and non-goals, then an End state map: the plan's
files grouped by folder and marked new, changed or removed, with what uses
them on one side and what they use on the other. Plans split into families
of workstreams, sync through git, and keep notes of side findings for any
plan in the repo to read. A plan can start from a bug link, split a
refactor's call sites into batched increments, and leave lessons for the
next plan.
[deep-plan's README](deep-plan/README.md) has the pages, checks, contracts,
risks, ADRs, families, loops and lessons.

![a deep-plan review page: context, decisions, diagrams and the quiz](docs/demo/media/dp-review.png)

### lookout: review a diff with the agent

In the regatta app, the Lookout tab runs a change from review to release. A
rail over the selected change shows four stages: Review, PR (its checks),
Merge (read-only: what stands in the way, or what it merged into) and Land.
When a workspace's PR merges, the app runs the land recipes whose `match`
covers what it changed, in the repo's kept checkout. Land shows each
recipe's stages with their times, the live version against the merge, and
its links. A step that writes to an outside system waits for your approval
the first time; Approve, Skip and Retry sit on its line, and the Dock card
asks too. A PR with no review gets a row of its own. Recipe format and
templates: [deep-plan's checks.md](deep-plan/references/checks.md#land-recipes).

Opens a branch, a commit range or the working tree as a review page, files
ranked by risk. A fresh reviewer agent files findings on their lines, each
with a failure scenario, and you and the agent talk them through in
threads. A plan can make an increment wait on its review. A review
deep-plan opens also has a Map view (`m`), with the plan's End state map
held against the diff: files the plan named that the diff never touched,
and files it touched that the plan never named, are flagged, and each card
carries its open findings.
Every turn is kept too. A hook snapshots the working tree when you send a
prompt and when the turn ends, under `refs/seamux/turns/` and never on a
branch, so `lookout open --turn last` reviews just what the last turn did,
and `lookout open --since-prompt` everything since your last prompt. Each
turn that changed files is also a row in the Wake.
[lookout's README](lookout/README.md).

**lookout up close** (77 s). How lookout scores risk before any reviewer:
path and churn signals, plus a System-1 judgment from TypeSafe's Jev. How it
groups related files and says why. Then one prompt that has the agent loop
review, fix, test and review again with a fresh reviewer each round, until a
round comes back clean. Only you close the findings, and the gate passes.

[![lookout: one review's findings printed in a terminal and drawn as cards in a chat](docs/img/film/lookout-print-vs-chat.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/lookout.mp4)

**lookout up close** (57 s). Click the poster to play it.

### restack: rebase without merging generated files

Rebases a stack of branches onto a moved base. Where a conflict is in a
generated file (a schema, a client, a lockfile), it regenerates the file
instead of making you merge it, then runs the staleness and breaking-change
checks CI would, and stops before the push.
[restack's README](restack/README.md).

[![restack: one run in a terminal and in a chat](docs/img/film/restack-chat-vs-terminal.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/restack.mp4)

**restack up close** (45 s). Click the poster to play it.

### bash-guard: refuse what destroys work, then hand it to you

A PreToolUse hook on every Bash call. It refuses commands that destroy work
or rewrite shared history, and tells Claude to ask you instead:
`rm -rf` on a home or root folder, a force push, `git reset --hard`, `curl |
sh`, `--no-verify`, destructive SQL and more. `find -delete` from a home,
root or parent folder is refused like `rm -rf` there. An `rm -r` whose
targets the command doesn't name (fed by `xargs`, or a bare `"$DIR"/` that
an empty variable turns into `/`) is asked about in Claude Code's own
permission prompt instead.

A refused git command says what it would have done. bash-guard measures
it first, without running it: the files a hard reset or a whole-tree
checkout would discard (from `git status`), what `git clean` would remove
(`git clean -n`), the commits a `git branch -D` or a force push would lose.
Claude reads that in the refusal, and the banner below shows it. The
measurement runs git itself with its own arguments, never anything from the
command, and gives up after 1.5 seconds. A command with something other
than `cd` ahead of it on the line, or with `$` expansions, is not measured,
since what it would touch isn't on the line.

PR merges and approvals are yours too, in every Claude session. bash-guard
holds:

- `gh pr merge` with any flags, `--auto` included (`--disable-auto` alone
  goes through: it only stops an auto-merge);
- a merge through `gh api` or `curl` at GitHub's API: a PUT on a pull's
  merge endpoint, or GraphQL's `mergePullRequest` or
  `enablePullRequestAutoMerge`, with the PR, the endpoint or the query in a
  variable or a file too;
- an approval: `gh pr review --approve` (or `-a`), or an approving review
  through the API.

At auto-merge the merge is `deep-plan ship`'s, whose own `gh` calls are no
Bash command, so no hook holds them; below it the merge is yours, on GitHub
or with `deep-plan ship <slug> --merge`. A held merge can be allowed for its
PR for the rest of the session (below); an approval only ever copies.

In a pane of the regatta app's own tmux, a refused command doesn't stop
there. A banner over Claude's prompt shows the whole command and why it was
refused, and the workspace's Dock card moves to *needs you* with the same
choices (two hours on, once that turn has ended, it moves to *Unanswered*):

- **Run in chat** types it into Claude's prompt as a `!` command. It runs as
  you, and Claude sees its output. It waits for Claude's turn to end and for
  an empty prompt.
- **Run in ⌘J** runs it in the companion shell, in the folder Claude was
  refused in, out of the conversation.
- **Run and allow `<branch>` this session**, for a force push, also lets a
  leased push to that branch through for the rest of the Claude session.
  For a held PR merge it is **Run and allow PR `#n` this session**, and a
  merge of that PR in that repo goes through after. An approval is copy only.
- **Copy** and **Dismiss**.

Run is offered for one-line git commands only. Anything else, including a
git command of more than one line, is copy only, and a hook or signing
bypass gets no banner at all. To relax or opt out of the force-push check,
set `BASH_GUARD_FORCE_PUSH` (`leased`, `ask`, or `off`; `main`/`master` stay
blocked unless `off`) or `BASH_GUARD_FORCE_PUSH_BRANCHES` in your settings'
`env` block. ADRs 0094 to 0097 have the details.
[bash-guard's README](bash-guard/README.md).

### humanize: prose that reads like a person wrote it

Rewrites prose to remove AI writing tells and untangle sentences that are
hard to parse. The other skills run it over the text they write for people.
[humanize's README](humanize/README.md).

[![humanize: scan, rewrite and rescan in a terminal and in a chat](docs/img/film/humanize-chat-vs-terminal.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/humanize.mp4)

**humanize up close** (41 s). Click the poster to play it.

### chartroom: charts you review beside the terminal

Ask for a mock-up, an architecture or a domain map, and Claude draws it as a
chart: HTML files kept in a hidden folder of the repo, shown in a studio page
beside the terminal. You flip between options and versions, pin comments on
any element, and pick an option; the session hears each comment and pick as
you make them. It runs on its own on any laptop, and publishes a chart to
claude.ai only when you say yes. [chartroom's README](chartroom/README.md).

### spyglass: scan a recording, then zoom in on exact frames

Drop or paste a screen recording into chat (or point Claude at any `.mov`,
`.mp4`, `.webm`, `.m4v` or `.mkv` file), and Claude inspects it in two steps
instead of dumping dozens of frames into context: one timestamped contact
sheet to scan the whole clip, then full-resolution stills only at the moments
that matter. It uses `ffmpeg` and `ffprobe` when they are on `PATH`, and
degrades cleanly to native macOS AVFoundation (or QuickLook) with no extra
installs. [spyglass's README](spyglass/README.md).

### bosun: questions across your repos, answered with sources

The Bosun is one Claude session the regatta app keeps running over your code
root, off the board and read-only on files. The bosun skill tells it how to
give a sitrep, cite every fact, log each answer, and hand real work to a new
workspace through its outbox, which you send from the app or a shell. In
any other session the same skill asks it a question with `seamux bosun ask`.
It installs with crew. [bosun's README](bosun/README.md).

### seamux-mods: deep-plan in the terminal

An optional plugin that draws deep-plan inside Claude Code, so you can steer
a plan without leaving the session. It needs Claude Code 2.1.287 or later;
install it with `./install.sh --mods`.

`/plan-pane` opens a pane with the plan's increments and each one's checks,
with buttons for `go next`, `done`, `run checks` and `variant ready`. The
status line under the prompt shows the plan's progress, the open increment,
and how many checks are running in the background.

![the plan pane beside a Claude Code session: increment 1 with five checks (waiting on a preview, pending, passed, failed, running), and the plan in the status line](docs/img/plan-pane.png)

When the gate blocks an edit, a band appears above the prompt with the
reason and a `go next` button, so approving the next increment is one key
away.

![the gate band above the prompt after a blocked edit: the reason, go next, open plan and dismiss](docs/img/gate-band.png)

### The regatta app: your agents on a hotkey

A small Mac app for running your Claude sessions. It runs each session in
its own tmux server and keeps a list of workspaces and panes itself. Press
⌥Space (or ⌃⌥Space) from anywhere, a full-screen app included, and an overlay drops in
over whatever you're doing; press it again, or Esc, and it's gone. Click
another app and that app comes in front; the hotkey brings the overlay back.
It has no Dock icon; a tray icon carries Show, Quit and the hotkey.

The first tab is the **Dock**: the crew board on the left, the chosen
workspace's Claude in the middle, and its Wake and open pages (its plan,
reviews and questions) on the right. The middle is a real terminal: click
into it and type. The other tabs are [Voyages](#voyages), Lookout, Radar and
the Bosun; Doctor, Usage and [Connections](#connections) sit behind the More
menu.

The **Wake** is what a workspace's sessions left behind, on shelves: Needs
you, Reviews (each lookout review's stage and open findings, and past
reviews to search), Plans and asks, Charts, Pull requests and landings,
Pictures and recordings, Files, and Commits. A shelf with nothing on it is not drawn, and
when nothing waits on you the page says so in one line (a search hides it).
Reviews, plans, asks, charts and pull requests are never folded away; files
and pictures that are gone wait behind a "▸ N gone" fold. Each plan is a card
with its increments and one click to its plan, scenarios (with how the last
run went), review and markdown pages. Its strip puts a bar before an
increment that waits for a person's go and a line where it follows on by
itself, and a line under it says the plan's go, policy levels and reviews.
Each chartroom chart is a card with its status, the option picked or its
open threads, and one click to its studio, published page and folder. A video shows a frame of itself once
it scrolls into view. `t` switches to Timeline: one card per turn, split
into the same sections, and named after the plan increment it worked on.
`j` and `k` walk the items drawn on the page in the order it shows them,
folds included, Enter opens the picked one, Space opens its turn's whole
prompt, `s` a picked plan's scenarios, and `?` lists the rest.

The app also posts a notification when a Claude waits on you, finishes a
turn, or is blocked by bash-guard, and when a voyage's page needs your OK. crew-sync keeps PR, CI and Jira chips on
the board's rows. After a restart it offers to bring back each session that was running in its tmux, with the
same conversation.

**Share a pane** with people on other machines, as tmate did. Share this
pane… in a pane's ⋯ menu (or the person icon in the Bosun's header) starts a
share and a Cloudflare quick tunnel, then gives you two links: one that can type and one that can only watch.
The links take a few seconds to appear: the app holds them until the tunnel's name can be looked up.
Guests open a link in any browser, give a name, and wait. Each join asks you
first, as a banner in the pane (or a notification with Allow and Deny when
the app is in the background), because a guest who can type runs commands as
you. Once in, they see the terminal live, at your size, beside the
workspace's plan and review pages, which they can read but not act on. The
shared pane wears an amber ring, a Sharing chip and a LIVE count, the popover lists who is
in with Kick, and New links retires the old ones. A share ends on Stop, when
the app quits, after 12 hours, or if the tunnel drops. It needs `cloudflared`
(`brew install cloudflared`), and Cloudflare carries the traffic. ADRs
0126 to 0129 say why it works this way.

| The host | A guest |
|---|---|
| ![a shared pane in the Dock: an amber ring and a LIVE 1 pill, the Share popover with the read-write and read-only links, Sam Lee listed as a guest who can type, and a banner at the foot of the pane asking whether to let Ana Ruiz watch](docs/img/share-host.png) | ![the guest page in a browser: the shared terminal on the left showing git log, and on the right the workspace's share-session plan page; the top bar shows the share's name, two guests' initials and a READ-WRITE badge](docs/img/share-guest.png) |

**Use all of it from your own phone**, at home. The phone button in the
window's top bar opens Regatta on your phone, which is off until you turn it
on. It works with an Android phone and Chrome, on the same network as the Mac:

1. Scan the code with the phone's camera. It opens a page on your Mac.
2. Install the certificate that page offers, once for each phone. Android
   shows its SHA-256 fingerprint under Trusted credentials, User. Compare it
   with the one on the Mac, and if they differ, remove it and stop.
3. Open Regatta on the phone. Both screens show a six-digit code. If they
   match, press Allow on the Mac.

A paired phone can do almost anything you can do in the window. It has the
board with what needs you on top, chats, terminals, plans and their Go,
reviews and new workspaces. The Bosun and Lookout have tabs of their own, and
Radar, Voyages, Connections, Usage and Doctor are under More. A terminal
keeps the Mac's width until you press Fit to phone. Opening something in
VS Code or Finder, and pairing or removing other phones, stays on the Mac.
The phone hears nothing while its page is closed, and the Mac has to be
awake.

To remove a phone, press Remove beside its name on the Mac, or open More,
This phone, Unpair on the phone. It loses access at once. Turning the switch
off closes the ports and keeps your phones paired for next time. ADRs 0165 to
0168 say why it works this way.

Install it with `./install.sh --app` (see [Install](#install)). It needs
`tmux` on your PATH.

#### Chat panes

A workspace's Claude can run as a chat pane instead of a terminal. Tick
**Open as chat** under More in the New workspace form, or use the Chat tab
beside a Claude Code terminal; **Switch to chat** moves a session across. A
chat drives headless `claude -p` through a relay and draws each turn as
cards. The tour above shows the same session both ways. A new chat starts in
auto mode on the latest Opus; the pills under the composer change either, and
a profile keeps its own model.

- **A turn reads as a feed.** Tool calls fold into one row. A turn that
  edited files carries a card with its diff, **Review in Lookout** and
  **Revert**. A permission question is a card with numbered answers.
- **A phase rail** above the feed shows Plan, Build, Review and Ship, and the
  page beside the chat follows it: the plan page, the review page, then a Ship
  panel with the pull request, its checks and the plan's watch. The merge
  stays yours.
- **Hooks show as cards.** deep-plan's gate refusal and bash-guard's block
  are cards with buttons (Amend the plan, File a note, Open the gate). The
  plan's checks arrive as a card with Run checks. A message from another
  Claude session and a Bosun answer with its sources are cards too.
- **Lanes.** Subagents and Workflow runs draw as lanes: a state ring, a
  label, an elapsed time and the last action. A lane opens to the agent's
  transcript.
- **Refs are chips.** A GitHub `#412`, a Shortcut `sc-1234` and a Jira
  `ABC-123` in a reply open in the browser.
- **`@` finds files.** It searches this worktree as you type, leading with
  files you picked, files Claude used and files that changed, and shows the
  picked one by the list. The places to search are down the side: ⇥ moves on
  to every repo in your code folder, then to your whole Mac. If this worktree
  has no match, the other repos are searched for you. Type several words in any
  order: `@field coupon` finds `CouponField.js`. If they match nothing, the menu
  folds to the row of places and Enter sends your message. → opens a folder,
  and `@~/` and `@../` walk any folder.
  `@chat.ts:12-40` sends just those lines, ⌘↵ adds a file and picks another,
  and ⌥↵ opens it. The path goes into your sentence, so Claude knows which
  file each word is about. Plans, reviews, charts, PRs and other sessions are
  below the files ([ADR 0155](docs/adr/0155-an-at-file-pick-goes-into-the-message-as-text-and-the-app-does-the-search.md)).

  ![the @ menu over the composer: files matching "coupon" with their changes marked, and the picked file's code with lines 10 to 16 lit](docs/demo/media/app-chat-files.png)
- **`@` finds sessions too.** **Sessions**, the place after
  This Mac, lists the sessions open in other workspaces, with which are working
  or waiting for you, and your past ones. Type any words of a title or a
  prompt, spaces and all. A pick becomes a chip: Claude can message an open
  session, and gets the path of a past or sleeping one's transcript to read. ⌥↵ goes to an
  open one ([ADR 0156](docs/adr/0156-the-at-menu-lists-places-and-a-session-goes-to-claude-as-a-pointer.md)).

  ![the @ menu's Sessions place: an open session waiting for you and three past ones that match "coupon", with what the picked one last said](docs/demo/media/app-chat-sessions.png)
- **`@` finds pull requests, issues, branches and commits.** **GitHub** lists
  the recent ones from every repo in your code folder. Type a number, words
  from a title, repo, author or branch, or the start of a commit's sha. The
  last row searches GitHub for older pull requests and issues, and for repos
  you haven't cloned. All of it goes through your own `gh`, so no Claude runs
  and it costs nothing. ⌥↵ opens one in your browser
  ([ADR 0164](docs/adr/0164-the-github-place-goes-through-gh-and-is-free.md)).

  ![the @ menu's GitHub place: a draft pull request and an issue from two repos that match "coupon", a branch, and a row that searches GitHub for free](docs/demo/media/app-chat-github.png)
- **`@` searches Notion and Google Drive.** Claude does it, through the
  connectors you signed in to on claude.ai, so it uses a little of your Claude
  usage: about 1¢ for the first search, less after. Nothing is sent as you
  type. The menu shows the words and the cost, and waits for Enter. Escape
  stops a search. ⌥↵ opens a result in your browser, and so does its chip
  once you pick it. Claude gets the link and reads the page itself ([ADR 0157](docs/adr/0157-an-online-place-in-the-at-menu-is-searched-by-claude-only-when-pressed.md)).

  ![the @ menu's Notion place: four results for "coupon launch" with the time and cost of the search, and the picked page's text with an Open in Notion button](docs/demo/media/app-chat-online.png)
- **`@` searches Slack.** It works as the Notion search does. Enter searches
  public channels. Your private channels and direct messages are searched only
  when you press ⌘↵ or the button for them. `from:sam`, `in:checkout`,
  `after:2026-12-01` and quoted phrases work as they do in Slack. A picked
  message goes to Claude as a link, and Claude reads its thread
  ([ADR 0163](docs/adr/0163-slack-is-searched-in-public-channels-first-and-at-words-may-have-spaces.md)).

  ![the @ menu's Slack place: three messages from public channels for "coupon launch", then a row that searches private channels and direct messages too, with its cost](docs/demo/media/app-chat-slack.png)
- **`@` finds your artifacts.** **Artifacts** lists the ones sessions
  published from this Mac as you type, for free. The last row searches
  claude.ai for the rest, by title and description: yours, and those shared
  with you. That row works as the Notion search does and costs about the
  same. Enter on a match never sends anything ([ADR 0158](docs/adr/0158-the-artifacts-place-lists-this-mac-s-for-free-and-searches-claude-ai-from-a-row.md)).

  ![the @ menu's Artifacts place: two artifacts published from this Mac that match "coupon", then a row that searches claude.ai, with its cost](docs/demo/media/app-chat-artifacts.png)
- **⌘K searches the same places.** It opens on your sessions, as before. Tab
  goes to GitHub, Notion, Google Drive, Slack and your artifacts, and keeps
  what you typed. Enter opens the picked result in your browser, and ⌥↵ opens
  it and leaves ⌘K up. What is free and what waits for a press is the same as
  in the `@` menu, and what Claude found in one shows in the other for ten
  minutes at no extra cost ([ADR 0171](docs/adr/0171-cmd-k-searches-the-same-places-as-the-at-menu-and-opens-what-it-finds.md)).

  ![⌘K on its Notion place: the places down the side, four results for "coupon launch" with what the search cost, and the picked page's text with an Open in Notion button](docs/demo/media/app-palette-online.png)
- **⌘K shows a pull request's Lookout review.** Pick a pull request, branch or
  commit on the GitHub place, and the right side says whether this Mac has a
  review of it, with its open findings. ⌘↵ opens it in the Lookout tab. With
  none, ⌘↵ starts one and opens it there as it runs. A review uses your Claude
  usage, so it waits for that press
  ([ADR 0172](docs/adr/0172-cmd-k-shows-a-github-pages-lookout-review-and-can-start-one.md)).

  ![⌘K on its GitHub place: a merged pull request with its Lookout review on the right, one minor finding open, and a button that opens it](docs/demo/media/app-palette-lookout.png)
- **↑ brings back what you sent.** In an empty composer, ↑ and ↓ walk your
  earlier prompts. A queued message has an **Edit** button that takes it back
  into the composer.
- **Compact before the cache goes cold.** In a chat over 200k tokens, a
  Compact button shows by the context ring for the last 10 minutes of the
  prompt cache, and stays until you send.
- **Pictures on an answer.** Paste or drop a file into a question's Other
  field, and Claude gets its path with your answer.
- **Split terminal** (⌘J) opens the chat's own shell under the feed. A
  command you run there is the app's, not Claude's: Claude sees a run only
  when you press **Send to Claude** ([ADR 0140](docs/adr/0140-a-chat-pane-s-command-mode-runs-in-its-companion-shell-and-the-relay-keeps-the-runs.md)).
- **`/btw` asks the Bosun.** A side question typed as `/btw <question>`
  goes to the Bosun, not Claude, and its answer lands as an aside card
  with its sources and a mark on the waypoint rail; ⌘F finds it under
  **Bosun**. Claude sees it only when you press **Send to Claude**
  ([ADR 0143](docs/adr/0143-btw-in-a-chat-pane-asks-the-bosun-and-the-relay-keeps-the-aside.md)).
- **"You should know" notes show above the composer.** Turn on Claude
  Code's built-in plugin with
  `/plugin enable cc-plugin-you-should-know@builtin` in a Claude Code
  terminal. In chats started after that, its notes (Learn more, Know this
  already, Dismiss) appear in a band above the composer. A digit typed in the empty composer presses a choice. The
  band takes room from the feed and never covers it. Any other mod that
  draws above the prompt shows there too
  ([ADR 0148](docs/adr/0148-the-chat-relay-attaches-as-a-desktop-surface-and-draws-the-band-mods-fill.md)).
- **Quiet chats sleep.** After a day without use, or 10 minutes in a
  worktree you tucked or snoozed, a chat's Claude stops and gives back its
  memory. The chat stays open and readable, and says "Asleep since Tue 14:10 ·
  send to wake" above the composer. Your next message starts Claude again on
  the same session, with the mode, model, effort and Remote Control it had.
  While it sleeps, Remote Control is off, so your phone can't wake it. A chat
  never sleeps with a turn running, a card or message waiting, a background
  task running or a scheduled prompt set
  ([ADR 0154](docs/adr/0154-a-quiet-chat-stops-its-claude-and-the-relay-stays-to-wake-it.md)).

| | |
|---|---|
| ![the New workspace form with More open: Ready in Beads work, Open as chat ticked, and the permission mode](docs/demo/media/app-newws-chat.png) | ![the same session as a Claude Code terminal, with its Chat tab beside it and a held command's banner above the prompt](docs/demo/media/app-terminal-pair.png) |
| The form: work already filed in Beads, and Open as chat. | The same session as a terminal, with the Chat tab beside it. |
| ![a chat at Review: a review's findings, a peer session's message and the Bosun's answer with its sources, with the plan page beside it](docs/demo/media/app-chat-peer.png) | ![a chat at Ship: a turn's diff card with Review in Lookout and Revert, a pull request chip, and the Ship panel with the watch](docs/demo/media/app-chat-ship.png) |
| Review: other sessions and the Bosun answer in the feed. | Ship: the pull request, its watch, and a merge that stays yours. |
| ![a Workflow run in a chat: one lane running, with its state ring, label and elapsed time](docs/demo/media/app-chat-lanes.png) | ![a chat with its split terminal open under the feed](docs/demo/media/app-chat-drawer.png) |
| A Workflow run as lanes. | The split terminal under a chat. |

[![the app tour: a chat's features, each turn's diff, revert, lanes and chips](docs/img/film/app-tour-chat-features.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/app-tour.mp4)

**The app tour** (96 s). Click the poster to play it.

#### Voyages

A voyage collects everything one piece of work produced: its plans, reviews,
charts and pages, across sessions and workspaces. Make one in the Voyages
tab (⌘2) and add rows from the Wake, or feed it from a session or a workspace
so new work joins as it appears. The tab shows each plan's progress and how
its scenarios scored.

**Publish to claude.ai** turns a voyage into a living page, so teammates can
see where the work stands and what waits on them. The page is private until
you share it on claude.ai, and the app shows what will leave before anything
does. Screenshots, recordings and scenario text stay on your machine. When
someone comments on the page, **Pull comments** brings the threads back to
the tab.

**Keep in sync** updates the page as the work moves. A finished increment or
a picked chart goes at once; any other change goes two minutes after it
settles. **Sync now** sends what changed right away.

Claude Code asks a person before it writes to a page's data, so the first
sync after the app starts waits for you:

- A card opens in the voyage's Living page box, the Voyages tab gets a dot,
  and you get one notification. The card names the page, says how many
  changes are ready, and quotes what Claude Code says you are approving.
- **Approve** covers every voyage's syncs until the app restarts. It leaves
  out a page that is public or shared outside your organization: Claude Code
  asks about that one separately.
- **Not now** stops syncing until you press Sync now or restart the app. Keep
  in sync stays on.

![the Voyages tab: a voyage's charts, plans and scenarios, and in its Living page box a card asking whether to let Claude write to the page, with Approve and Not now](docs/demo/media/app-voyages-approve.png)

A voyage can go to **Notion** too, beside its claude.ai page or without one.
Set Notion up once in [Connections](#connections); after that, each voyage's
Living page box has a Notion part:

- **Preview** shows what would go, and **Send to Notion** makes the page: one
  line on where the work stands, and a table of its plans, decisions, pull
  requests and reviews. Quiz questions, screenshots, recordings and scenario
  text stay on your machine.
- The first write after the app starts waits for your **Approve**, separately
  from claude.ai's. **Not now** holds every Notion sync until you ask again.
- After that the page has its own Keep in sync and Sync now. A sync writes only
  what changed.
- Notes your teammates add to the page stay. Their edits to a row last until
  that row next changes, and a row they delete stays deleted.
- If someone deletes the page, syncing stops and the box offers **Make a new
  page**. If the old page has been put back by then, regatta carries on with
  that one.

#### Connections

Connections, under More, is where you choose what regatta connects to. Pick
one on the left to see it in full on the right.

- **Notion** goes through Claude's own Notion connector, so there is no token
  to paste. If Claude isn't signed in to Notion yet, **Sign in** opens the
  right page on claude.ai. Then find the page that new ones go under and tick
  which kinds of rows go. The pages regatta has made are listed there.
- **Google Drive** and **Slack** are only searched, from a chat's `@` menu. The
  page says whether Claude is signed in to each, and **Sign in** opens the
  right page on claude.ai. `@` searches Notion too, with none of the setup above.
- **Ticket links** (Jira, Shortcut, GitHub Issues and Beads) are the crew
  plugin's options, the same ones `/plugin` shows. Turn one on here and its
  tickets become chips on the board.

![the Connections page: claude.ai, Notion, Google Drive, Slack and four ticket trackers listed on the left, and on the right Notion set up under Engineering / Voyages with the two pages regatta made](docs/demo/media/app-connections.png)

## Other vendors' agents

A pane can run an agent from another vendor beside your Claude sessions:
OpenCode or Antigravity (`agy`) as itself, or Claude Code pointed at a
router you run (LiteLLM, claude-code-router) that forwards to another
vendor's model. Pick one in the New workspace form's Model row, or with
`seamux workspace-open --harness opencode` or `--profile <name>`. The
board and the Dock tab mark such a pane with its vendor's glyph.

Profiles live in `~/.config/seamux/models.json` and a repo's
`.seamux/models.json`, which never hold a key: a value is a `$NAME` read
from your shell. A Claude session can hand work to one with `seamux
delegate`. OpenCode and agy don't run deep-plan's gate or bash-guard, so
regatta starts them in a plan's worktree only with `--ungated`.
[docs/HARNESSES.md](docs/HARNESSES.md) is the guide: the models file, each
harness's sign-in, router setup, delegating, and what each CLI was found to
do.

## Setup

### Install or update with an agent

If you're an agent setting this up for someone, follow these steps in order.
Stop and ask the person wherever a step says to.

**First install**

1. Clone to the checkout the person will keep, such as `~/code/seamux`.
   Never install from a git worktree: the plugins run from the folder you
   install from, and break when that folder is removed.
2. Ask the person which parts they want (every plugin, or just
   deep-plan, restack, lookout, chartroom, spyglass or crew), and whether they use Jira, GitHub Issues, or
   Datadog, Splunk or Grafana. For crew, also ask which repo their worktrees
   come from. Don't guess any of these; leaving them off is fine.
3. Preview with `./install.sh --dry-run` plus the flags from step 2
   (`--no-crew`, `--mods`, `--with-jira=SITE`, `--main-repo PATH`; see
   [Install](#install)), then run the same command without `--dry-run`.
4. Verify with `./install.sh --check` and, if crew is installed, `crew
   doctor`. Both must be clean. crew doctor's **bosun** lines are the
   exception: they list what the Bosun's reports still need on this machine
   (an MCP login, which the person gives with `/mcp` in the Bosun; the
   Claude Docs connector, from their claude.ai login; a host such as
   `api.github.com` in `~/.claude/crew/bosun/bosun.json`'s
   `sandbox.allowedDomains`). Pass each one on to the person. Don't log in
   or edit bosun.json for them.
5. Tell the person to start a new Claude Code session. Running sessions
   don't pick up the plugins' hooks. Slash commands like `/plugin` and
   `/reload-plugins` are theirs to type, not yours.

**Update**

1. In the checkout the plugins run from (`claude plugin list` shows it),
   run `git pull --ff-only`.
2. Run `./install.sh` again. It's safe to re-run, and it re-applies crew.
3. Run `./install.sh --check` and `crew doctor`, then ask the person to run
   `/reload-plugins` in open sessions. Pass on any bosun lines as in a first
   install.

An install made with `--github` runs a cached copy instead, and updates only
when a plugin's version changes.

**Don't:** edit `~/.config/cmux/crew` directly (`crew apply` overwrites it;
machine-local changes go in `~/.config/cmux/crew-local`), put tokens or keys
in this repo or a `.seamux/` file (integrations read them from the
environment), or push anything.

### What you need

| | why | without it |
|---|---|---|
| macOS | the regatta app and its Dock are Mac-only | no crew or app; the other plugins still run |
| `tmux` | the regatta app runs every session in its own tmux server | no app; crew's files install and nothing shows |
| `cargo`, `node` + Xcode CLT | build the regatta app and its `seamux` CLI, which every crew tool and hook runs as | install refuses |
| `python3` | crew apply's and the bash tools' JSON helpers, and the probes | install refuses |
| Claude Code or `agy` | at least one agent CLI to wire plugins or skills into | install refuses |
| `gh` *(optional)* | PR and checks chips on rows | those chips stay blank |
| `ccusage` *(optional)* | spend on rows and `/usage` | cost surfaces are absent |
| [TypeSafe](https://typesafe.ai) key *(optional)* | judgment calls: turn-end questions, board ranking, plan citation checks | those judgments don't happen |
| Rust (`cargo`) + Xcode command line tools *(optional)* | building the regatta app with `./install.sh --app` | no app; everything else works |

deep-plan, lookout, restack, humanize and chartroom need only Claude Code or `agy` and `node`;
spyglass needs only Claude Code or `agy` and `python3` (using `ffmpeg` when installed or native macOS AVFoundation);
the macOS and tmux rows are for crew and the app.

### Install

```sh
git clone https://github.com/rickykoter/seamux ~/code/seamux
cd ~/code/seamux
./install.sh
```

`install.sh` detects `claude` and `agy` on your PATH and wires whichever are
installed (`--no-claude` and `--no-agy` skip one). It:

1. for Claude Code, adds this checkout as the `seamux` marketplace and
   installs deep-plan, restack, bash-guard, lookout, humanize, chartroom,
   spyglass, crew and bosun (add `--mods` for seamux-mods),
2. for `agy`, registers the selected skills in `~/.gemini/config/skills.json`
   pointing straight at this checkout,
3. runs each engine's `setup`, which downloads a pinned, checksum-verified
   `mermaid.min.js` and `highlight.min.js` and installs `~/.local/bin` shims
   for `deep-plan`, `restack`, `lookout` and `chartroom`,
4. runs `crew apply` (when Claude Code and crew are installed).

Because both Claude Code's folder marketplace and `agy`'s `skills.json` point
straight at this checkout, edits take effect without bumping a version: run
`/reload-plugins` in Claude Code or start a new `agy` session. `--github`
installs the published Claude plugins from GitHub instead.

To install without the script, from inside Claude Code:

```text
/plugin marketplace add rickykoter/seamux
/plugin install deep-plan@seamux
```

then run `deep-plan setup` (and `crew apply` if you installed crew).

On a machine set up by the old installer, the first run migrates it. The
`~/.claude/skills` copies, their shims, and the `settings.json` hook entries
the plugins now carry are moved into `~/.claude/seamux-migrated/<time>/`.
Nothing is deleted, and each item moves only once the plugin replacing it is
installed and enabled. `--dry-run` prints every command and the migration
list without changing anything.

The app installs on its own, after the plugins:

```sh
./install.sh --app        # add --dry-run to see each step first
```

It checks for `cargo`, `node` and the Xcode command line tools, builds the
pages and the release binaries, puts the bundle in `~/Applications/Regatta.app`
and links the `seamux` CLI inside it to `~/.local/bin/seamux`. The bundle is a
copy, so unlike the plugins an edit to `app/` is not live: run `--app` again
to rebuild. A previous bundle is moved to `$TMPDIR`, not deleted, and a
running app restarts on the new one.

The bundle is signed with a self-signed certificate, "Regatta Local
Signing". The first `--app` install creates it in a keychain of its own,
`~/.config/seamux/signing`, and leaves your login keychain alone. macOS
records your privacy answers against that certificate, so it keeps them
when you reinstall. With the old ad-hoc signature each install counted as a
new app, and macOS asked again.

Everything the app starts (shells, tmux and the Claude sessions in it,
crew-sync) asks macOS for folder access in the app's name, so without Full
Disk Access macOS prompts for Downloads, Documents, Photos or a network
volume whenever one of them touches it. macOS has no dialog for Full Disk
Access, so at launch the Dock shows a card that opens System Settings,
where you turn Regatta on once. Until you do, or press Not now, the app's
background work waits, so no folder prompt comes up meanwhile. Not now is
kept in `~/.config/cmux/crew-local/disk-access-later`; delete that file to
see the card again. Full Disk Access reaches everything the app starts,
the way it does for a terminal app you give it to.

To try an app change before it merges, build it from a worktree or a commit:

```sh
./install.sh --app --from ../seamux.worktrees/my-change   # the folder as it is, edits included
./install.sh --app --from origin/my-branch                # any branch or sha; fetches if needed
./install.sh --app                                        # back to the checkout you keep
```

A commit is exported to `~/.cache/seamux/app-from/`, and those builds share
one cargo folder, so the next one rebuilds only what changed.
`./install.sh --check` names the commit the installed app was built from.
`--from` is for the app alone: the plugins run from the folder `install.sh`
is in, so they stay on the checkout you keep.

For scripted installs, `--main-repo PATH`, `--with-jira=SITE`, `--with-shortcut=SLUG`,
`--with-github-issues` and `--with-observability=STACK` set the crew plugin's
options, `--no-claude` and `--no-agy` target one harness, and `--no-crew`,
`--no-restack`, `--no-guard`, `--no-lookout`, `--no-humanize`,
`--no-chartroom`, `--no-spyglass` and `--no-bosun` skip plugins. bosun installs only with crew.

### Without the app: Claude desktop, Orca, a terminal, the cloud

crew needs the regatta app, which runs your sessions on its own tmux, as
[The regatta app](#the-regatta-app-your-agents-on-a-hotkey)
describes. The other plugins don't.

Without the app there is nothing more to install: deep-plan and lookout serve their
own pages, as [Where it runs](#where-it-runs) describes. A repo that cloud sessions work in
runs `deep-plan install-repo` and `lookout install-repo` once and commits
`.claude/`; [ADOPTING.md](ADOPTING.md) walks through it.

[Orca](https://orca.dev) runs the real `claude` binary in each worktree's
terminal and in its agent panes, so it loads the plugins you installed with
`./install.sh --no-crew`. An agent pane sets `ORCA_AGENT_SESSION_ID` but not
`ORCA_WORKTREE_ID`, and counts as Orca too
([ADR 0139](docs/adr/0139-an-orca-agent-pane-is-the-orca-host-detected-by-orca-agent-se.md)).
Pages open through Orca's own `orca` CLI, which it puts on the terminal's
`PATH`; `deep-plan doctor` names the copy it found. Orca starts Claude with
`--dangerously-skip-permissions` by default, and the deep-plan gate and
bash-guard still refuse there, since their hooks run before any tool does.
`deep-plan scenarios show` still opens in your default browser, never in an
Orca tab: the agent can read every Orca tab, and the scenarios are kept from
it ([ADR 0138](docs/adr/0138-orca-is-a-fifth-host-orca-detected-by-orca-worktree-id.md)).

### If you used cmux before

regatta no longer works with cmux, and crew no longer touches it. Earlier
versions of `crew apply` wrote `~/.config/cmux/cmux.json`, `.cmux/dock.json`
in your repos, `~/.config/cmux/dock.json` and
`~/.config/cmux/sidebars/crew.swift`. A new apply leaves those files
as they are, so delete them by hand if you don't want them. crew's own
folders keep their names: `~/.config/cmux/crew`, `~/.config/cmux/crew-local`
and `~/.cache/cmux-crew`.

### Integrations

All of these are optional.

| integration | what you get | turn it on |
|---|---|---|
| Jira | A ticket key in your branch name becomes a chip on the row, colored by the ticket's state. Click it to open the ticket. `crew doctor` checks `acli` only if this is on. | crew plugin option |
| GitHub Issues | The issue a PR closes (or a `123-…` branch names) gets its own chip, using the `gh` poll crew already makes. | crew plugin option |
| Beads | A bead id at the start of your branch name (`dev/repo-687-fix`, with your repo's own Beads prefix) becomes a chip on the row, colored by the bead's status. That branch stays out of the Jira lookup, so `repo-687` is never read as `REPO-687`. It reads through the `bd` CLI; with no `bd` installed, Beads is skipped and `crew doctor` only notes it. | crew plugin option `beads`, or `./install.sh --with-beads` |
| Datadog, Splunk or Grafana | deep-plan reads your monitors, dashboards and runbooks before drafting a plan. What exists gets cited; what's missing becomes plan work, like new instrumentation, a monitor definition you import, or a runbook section. It only reads: changes come as files you review and apply, never as API writes. | crew plugin option `observability_stack`, or a per-repo `.seamux/observability.json` |
| TypeSafe | Three judgment calls plain code can't make (below), and lookout's file ranking. | a key in `$TYPESAFE_API_KEY` or the first line of `~/.config/typesafe/api-key`, plus the `seamux` CLI that `./install.sh --app` builds, which makes every call |

Set the crew plugin's options in the app under More, [Connections](#connections),
with `/plugin` inside Claude Code, or with `claude plugin configure
crew@seamux`. If you skip them, nothing nags you and no chips sit empty.

**TypeSafe** isn't asked about at setup. A key on the machine turns it on and
removing the key turns it off. It answers three questions:

- When a turn ends on "should I do A or B?", crew files the row under "Needs
  you" instead of treating it as finished.
- The board learns which rows matter most. A session stuck on an error it
  couldn't get past drops in rank, and rows in the same tier are ordered by
  how urgently the last message needs you.
- When deep-plan renders a plan, each cited `path:line` is checked against
  the file it names, and a citation that contradicts its claim gets a
  warning.

TypeSafe answers in the background, so nothing waits on the network, and on
any failure everything behaves as it would without it. What leaves the
machine is the last 4,000 characters of a finished turn's closing message, or
a plan claim with the few lines it cites. Thresholds live in
`integrations.json`, scores are logged to `~/.cache/cmux-crew/asked.log`,
and `{"typesafe": {"enabled": false}}` turns it off with the key in place.

### Check it worked

```sh
./install.sh --check                             # plugins, the app, leftovers, crew drift
crew doctor                                      # everything green
seamux --version                                 # with the app: its CLI, through ~/.local/bin
claude plugin list                               # each plugin, "Read from" this checkout
node deep-plan/probe.mjs && node restack/probe.mjs && node crew/board/board_probe.mjs
python3 tools/skill_lint.py                      # every skill against the authoring rules
```

Open the board with Option-Space (the regatta app's Dock tab). New Claude Code sessions pick up the plugins' hooks;
sessions already running don't.

Then ask Claude for a "deep plan" of any change. You'll get the review page,
the quiz, and the per-increment gate. In a repo with no `.seamux/verify.json`
yet, `deep-plan verify init` shows the checks it would draft.

### Uninstall

```sh
./install.sh --uninstall
```

This moves the crew folder to a timestamped backup,
uninstalls the plugins, and removes the marketplace and the shims. It keeps
your plan state (`~/.claude/deep-plan`, `~/.claude/plans`), each repo's
`.seamux/restack.json`, and `~/.config/cmux/crew-local`. It leaves the app:
quit it from the tray, then move `~/Applications/Regatta.app` to the Trash,
remove the `~/.local/bin/seamux` link and, if you like, the app's signing
keychain (`~/.config/seamux/signing`).

## Configuration

### Edits go live from the checkout

Claude runs deep-plan, restack, bash-guard, lookout and seamux-mods straight from this
checkout, so there is nothing to sync: edit, then `/reload-plugins`.

crew is the exception. The app, launchd and the board run it from
`~/.config/cmux/crew`, a path that never moves, so `crew apply` copies the
plugin there. `crew doctor` compares the two copies every time, so drift
shows up as a failed check. (The five `crew/bin` files that contain your
main-repo path are compared with that path swapped back to
`__MAIN_REPO__`.)

### Usage-based billing

By default the board, `/usage` and the status line assume a subscription,
where the limit that matters is the 5-hour window and money isn't the
question. If you pay per token, there is no window limit and the monthly
spend is what matters. Set:

```json
// ~/.config/cmux/crew-local/config.json
{ "billing": "usage", "monthBudget": 3500 }
```

The status line then shows month-to-date spend against that budget with a
pace figure, and `/usage` leads with the month and uses dollars instead of
tokens. Without the file, nothing changes.

It's a file because the status line and intent server never read your shell
startup files (see `crew/board/README.md`). `CREW_BILLING` and
`CREW_MONTH_BUDGET` override it for a one-off, and `crew doctor` reports the
active mode.

### Your machine-local files

Two things are yours and are never synced:

- `integrations.json`
- the overlay at `~/.config/cmux/crew-local`: an executable `crew-spec`
  and `config.json`. That's the place for a company test harness or your
  billing settings, and it survives every reinstall.

`docs/SYNCING.md` covers the rest: which path belongs to whom, and the traps
that have actually caused problems (`--main-repo` must be expanded by the
shell; a dry run can't prove the path substitution). It also lists what to check before
installing over a live setup that has files the repo never had.

## Security notes

Read these before you rely on regatta.

- **The deep-plan gate is a discipline tool, not a security boundary.** It
  blocks the normal ways an agent edits files, so the agent can't get ahead
  of your go-ahead. A determined process, or a determined agent, can get
  around a PreToolUse hook. Use the gate to keep honest work honest, not to
  contain something you don't trust.
- **A shared pane is a shell on your Mac.** A guest you let in with the
  read-write link types into the pane as you, so anything you can run, they
  can: Claude Code, its shell, your credentials. Every join needs your Allow,
  and the name a guest gives is only what they typed, so allow only people
  you expect. The links travel in the URL fragment, which browsers don't send
  to servers, but anyone holding one can knock. Cloudflare terminates TLS
  for the tunnel and can see the traffic.
- **A paired phone is a shell on your Mac too.** Anyone holding the unlocked
  phone, on your network, can do what you can. Remove a lost phone on the
  Mac. The QR code holds only an address, so a photo of it lets nobody in.
  While it is on, phone access opens ports 7443 and 7444 to your local
  network, and 7442 too while its setup sheet is open.
  The certificate you install makes the phone trust what your Mac's key
  signs. The key stays in your Keychain, and the certificate names only this
  Mac and private addresses. Take it off a phone you stop using.
- **bash-guard's session allow is a file Claude could write.** The app
  writes `~/.cache/cmux-crew/allow/<session>.json` when you allow a force
  push for a session, and bash-guard trusts it. bash-guard refuses commands
  and edits that name that folder, but an agent that sets out to could
  still build the path from pieces. The allow covers only a leased push to
  the branches you named, and only for that session.
- **`crew-sandbox` copies your Claude login out of the macOS Keychain into
  the sandbox as a plaintext `.credentials.json`.** That's the only way a
  sandboxed session can be signed in, and it's deliberate, but it's a real
  trade-off. Anything that can read that sandbox's files can read the token,
  and a token rotated inside the sandbox doesn't update the Keychain copy.
  Skip the sandbox feature if that bothers you.
- **The board's intent server listens only on `127.0.0.1`** and requires a
  per-boot token (file mode 0600) on every request that changes anything.
  Any local process running as you can read that token, but such a process
  could drive your tmux sessions directly anyway. Don't expose the server beyond
  localhost.
- **The review page writes through the same server.** `POST /review/<id>`
  stores your comments and closes as data; it never types into a terminal.
  It takes the token, a JSON body (which a page on another site can't send
  without a preflight the server never answers), only its own Origin, and at
  most 64KB. By default lookout sends TypeSafe only file paths and line
  counts, never code.

## Layout

| path | what |
|---|---|
| `CLAUDE.md` | where an agent installing, updating or changing regatta should start |
| `.claude-plugin/marketplace.json` | the `seamux` marketplace, one entry per plugin below |
| `deep-plan/` | plugin: the skill, its gate hook and `bin/deep-plan` (see its `README.md` and `SKILL.md`); `verify/` holds the remote QA templates and the setup prompt |
| `restack/` | plugin: the skill and `bin/restack` (see its `README.md` and `SKILL.md`) |
| `lookout/` | plugin: the review skill, `bin/lookout`, the page and the comments hook (see its `README.md` and `SKILL.md`) |
| `humanize/` | plugin: the prose skill other skills run over their text (see its `README.md`) |
| `chartroom/` | plugin: charts kept with the repo and reviewed in a local studio; the skill, `bin/chartroom`, the studio page, the comments hook and the starter templates (see its `README.md` and `SKILL.md`) |
| `spyglass/` | plugin: deterministic video inspection via contact sheets and exact frame extraction; the skill, `scripts/spyglass.py` and the native macOS `scripts/avframes.swift` helper (see its `README.md` and `SKILL.md`) |
| `bosun/` | plugin: the Bosun's skill, for sitreps, cited answers, dispatch and asking (see its `README.md`) |
| `bash-guard/` | plugin: blocks destructive commands on every Bash call |
| `crew/` | plugin: Claude hooks and options; `crew apply` copies it to `~/.config/cmux/crew` (see `crew/README.md`) |
| `crew/claude/` | the status line, and the settings merge `crew apply` runs |
| `seamux-mods/` | optional plugin: deep-plan drawn in the terminal (see its `README.md`) |
| `app/` | the regatta app and the `seamux` CLI: a cargo workspace (`crates/seamux-app`, the Tauri window; `crates/seamux-cli`; the crew ports) and the pages in `ui/`; built by `./install.sh --app` |
| `ADOPTING.md` | the guide for taking regatta as your own: what to ask first, how much to take, how to fork it and roll it out; each plugin has its own `ADOPTING.md` |
| `docs/` | the public-release checklist (`RELEASE-PREP.md`), dev history, test notes, ADRs and README images; not installed |
| `docs/SYNCING.md` | who owns which path, and how a change moves between the repo and your machine |
| `tools/scrub_check.py` | refuses internal identifiers in tracked files; the first step in CI |
| `tools/skill_lint.py` | holds every root SKILL.md and its `references/` to Anthropic's authoring rules; CI runs it after the scrub |
| `tools/skill_evals.py` | runs a skill's `evals/` suite and holds it to the committed baseline in `evals/baseline/`; `compare --arms` also runs it without the skill and reports what the skill adds, and `audit` names the cases that measure nothing |

Never committed: deep-plan state and keys, the mermaid
and highlight.js files, reviews, and your `~/.claude/settings.json`.
