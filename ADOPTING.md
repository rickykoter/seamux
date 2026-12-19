# Adopting regatta

regatta is MIT licensed. You can install it as it is, configure it for your
repos, fork it and change it, or take only the ideas and build your own. This
guide is for all four, and for the agent you send to do the work: point it
here, tell it to adopt regatta for you, and it has a walkthrough.

Each plugin has its own guide with the same shape, so an agent adopting one
plugin reads that file and this one:

| plugin | what you take | guide |
|---|---|---|
| deep-plan | plans you approve one increment at a time, with a gate on edits | [deep-plan/ADOPTING.md](deep-plan/ADOPTING.md) |
| lookout | a diff beside the terminal, riskiest first, with a fresh reviewer's findings | [lookout/ADOPTING.md](lookout/ADOPTING.md) |
| restack | rebases a stack and regenerates generated files instead of merging them | [restack/ADOPTING.md](restack/ADOPTING.md) |
| humanize | prose with no AI tells, and a scanner for them | [humanize/ADOPTING.md](humanize/ADOPTING.md) |
| bash-guard | refuses commands that destroy work, holds merges for you | [bash-guard/ADOPTING.md](bash-guard/ADOPTING.md) |
| chartroom | charts kept with the repo and reviewed beside the terminal | [chartroom/ADOPTING.md](chartroom/ADOPTING.md) |
| spyglass | video contact sheets and exact frame extraction for screen recordings | [spyglass/ADOPTING.md](spyglass/ADOPTING.md) |
| bosun | a read-only session that answers questions across your repos | [bosun/ADOPTING.md](bosun/ADOPTING.md) |
| crew | the board and CLI layer under the regatta app | [crew/ADOPTING.md](crew/ADOPTING.md) |
| seamux-mods | deep-plan drawn inside the terminal | [seamux-mods/ADOPTING.md](seamux-mods/ADOPTING.md) |

## Contents

- [For an agent sent to adopt regatta](#for-an-agent-sent-to-adopt-regatta)
- [Pick what to take](#pick-what-to-take)
- [Make it yours](#make-it-yours)
- [Roll it out](#roll-it-out)
  - [1. One person, one machine](#1-one-person-one-machine)
  - [2. A team](#2-a-team)
  - [3. Cloud sessions](#3-cloud-sessions)
  - [4. Families: parallel workstreams](#4-families-parallel-workstreams)
  - [5. Shared plan state](#5-shared-plan-state)
- [Without the regatta app](#without-the-regatta-app)
- [Hosts in detail](#hosts-in-detail)
- [Machine-local overlay (crew)](#machine-local-overlay-crew)

## For an agent sent to adopt regatta

You were sent here to take regatta for someone and make it theirs. Work in
this order.

1. **Read first.** Read the [README](README.md) (the plugin table, Plugins and
   Setup) and the `ADOPTING.md` of each plugin the person wants. Do not guess
   from names: the plugins are small and their READMEs are accurate.
2. **Ask before you decide.** Put the questions below to the person and wait
   for the answers. Leaving a plugin or an integration off is fine; adding one
   they did not want is not.
3. **Work in a checkout they will keep.** The plugins run from the folder you
   install from, so never install from a git worktree. If they want to change
   regatta itself, fork it on their own account first and clone the fork
   (see [Make it yours](#make-it-yours)).
4. **Preview, then act.** Run `./install.sh --dry-run` with the flags you
   chose, read what it would do, then run it for real. Verify with
   `./install.sh --check`, and with `crew doctor` if crew is installed.
5. **Stay inside what is theirs to decide.** Do not push, publish, log in to
   anything, or put a token or key in the repo or in a `.seamux/` file
   (integrations read the environment). Slash commands such as `/plugin` and
   `/reload-plugins` are for the person to type.
6. **Keep a list of what you changed**: files created, settings chosen, flags
   used. Say so at the end, along with anything you could not check.

### Ask first

| question | why it matters | what the answer changes |
|---|---|---|
| Which plugins do you want? | Each stands alone, and most need only Claude Code and `node`. | The `--no-...` flags, and which plugin guides you read. |
| Use it as it is, or make it yours? | Forking costs you the upgrades unless you keep merging. | [Pick what to take](#pick-what-to-take): the level you work at. |
| Are you on macOS, and do you want the app? | crew, bosun and the regatta app are Mac-only and need `tmux`, `cargo`, `node` and the Xcode command line tools. | Whether `./install.sh --app` runs, or you take the plugins alone. |
| Which trackers and monitors do you use: Jira, GitHub Issues, Shortcut, Beads, Datadog, Splunk, Grafana? | crew and the planner read them when turned on. | The `--with-...` flags. Leave off any you do not name. |
| One person or a team, and do cloud sessions work in your repos? | A team commits `.seamux/` files; cloud sessions need the repo to carry the plugins. | The [roll-out](#roll-it-out) steps you take. |
| What commands test and lint your repo, and how long do they take? | deep-plan runs reviewed recipes as a plan's checks. | The recipes in `.seamux/verify.json`. |
| Does your repo have generated files (schemas, clients, lockfiles)? | restack regenerates them instead of merging them. | `.seamux/restack.json`. |
| Who may close a review finding, merge, or approve? | bash-guard holds merges and approvals; lookout lets only a person close a finding by default. | Review policy, and whether any agent may close findings. |
| Do you need a different name, or to keep your changes private? | Scripts depend on the `seamux` name for now. | Whether you fork, and what you rename (see below). |

## Pick what to take

| level | what you do | what you keep getting | cost |
|---|---|---|---|
| **Use it as it is** | `./install.sh`, then ask Claude for a "deep plan" of a real change. | Every upstream fix, with `git pull --ff-only` and `./install.sh`. | Minutes. |
| **Configure it for your repo** | Commit your own `.seamux/verify.json`, `.seamux/restack.json`, `.seamux/lookout.json` and `.seamux/adr.json`. | The same upstream fixes. Your files are yours. | An hour per plugin. |
| **Fork it and change it** | Fork, change a plugin's behavior, wording or defaults, run its probes. | Only what you merge from upstream. | Ongoing: you own the merges. |
| **Take the idea** | Build your own from a plugin's design. deep-plan's [ADAPTING.md](deep-plan/ADAPTING.md) is a recipe for an equivalent skill, written as questions with the original's answers beside them. | Nothing automatic. | Days. |

Most people should stop at the second level. This repo does the same to
itself: its own [`.seamux/`](.seamux) folder holds the recipes, policy and
lessons regatta is developed under, and is a worked example.

## Make it yours

Do this only if you chose to fork.

1. Fork `rickykoter/seamux` on your own account and clone your fork to the
   checkout you will keep. `./install.sh` adds that checkout as the `seamux`
   marketplace, so the plugins run from your copy and an edit is live after
   `/reload-plugins`. Without a forked checkout, `--github` installs the
   published copy instead, which you cannot edit.
2. Add the upstream as a second remote (`git remote add upstream ...`) so you
   can merge its fixes later. Resolve each conflicting hunk by hand; do not
   take one side's whole file.
3. Replace what belongs to the original:
   - [`CLAUDE.md`](CLAUDE.md) holds this project's working rules. Write your
     own.
   - [`.seamux/lessons.md`](.seamux/lessons.md) holds misses from this
     project's own plans. Start your own file; the rule ids there mean
     nothing to your repos.
   - `docs/adr/` is this project's decision history. Keep it as reading, or
     start your own numbering.
   - [`tools/scrub_check.py`](tools/scrub_check.py) refuses a push that
     carries this project's internal identifiers. Replace its patterns with
     yours, or drop the check from CI.
   - `LICENSE` stays as it is, with your copyright added. Keep it with every
     copy.
4. Names. The product is regatta, but the `seamux` command, `SEAMUX_*`
   variables, `.seamux/` folders, the `seamux` marketplace and the
   `seamux-mods` plugin keep their old name for now, with a fallback planned
   for the new one ([ADR 0133](docs/adr/0133-regatta-is-the-product-s-name-in-everything-a-person-reads-t.md)).
   Do not rename them in a fork unless you rename every consumer: the hooks,
   the Rust crates, the probes and the installer all read them.
5. Keep the checks. They are what makes a change safe to take:

   ```sh
   python3 tools/probes.py --changed     # only the probes your branch touches
   python3 tools/skill_lint.py           # skill text rules
   python3 tools/scrub_check.py          # before any push
   ```

   A change to a skill's text is held to its eval baseline
   (`python3 tools/skill_evals.py compare <plugin> --model opus --model haiku`
   spends real model money, so run it on purpose). `CLAUDE.md` lists every
   probe and when to run it.
6. Say so in your README when you publish a fork. A repository's pull request
   or issue text is yours to write; nothing in regatta phones home.

## Roll it out

How to roll regatta out, one step at a time: one person on one machine, then
a team, then cloud sessions, then families of plans and plans shared across
machines. Each step builds on the one before and is useful on its own. For
what each plugin does, start with the [README](README.md).

### 1. One person, one machine

Install from the checkout you will keep, never a git worktree:

```sh
git clone https://github.com/rickykoter/seamux ~/code/seamux
cd ~/code/seamux && ./install.sh
```

`./install.sh` detects `claude` and `agy` on your PATH and wires whichever are
installed (`--no-claude` and `--no-agy` skip one). For `agy`, it registers the
selected skills in `~/.gemini/config/skills.json` pointing at this checkout
and installs the `~/.local/bin` shims.

deep-plan, lookout, restack, humanize and chartroom need only Claude Code or
`agy` and `node`, and run in a terminal, Claude desktop or the regatta app.
spyglass needs Claude Code or `agy` and `python3` (using `ffmpeg` when
installed, or native macOS AVFoundation).
bash-guard needs only `bash`. crew needs macOS and the `seamux` CLI, which
`./install.sh --app` builds with `cargo` and the Xcode command line tools;
without them, install skips crew and bosun and installs the rest. The app
runs your sessions in its own tmux. `./install.sh --check` and `deep-plan doctor` confirm the install
and say which host the session is on. [Without the regatta
app](#without-the-regatta-app) lists what changes when you skip it.

Then ask Claude for a "deep plan" of a real change, and let it run every
station once: plan, quiz, go, build, checks, review, deliver. The first plan
in a repo also asks to set up its check recipes in `.seamux/verify.json`.
Those recipes are yours to review and commit.

### 2. A team

Each developer installs the plugins the same way. What a team adds lives in
the repo, so everyone gets it from git:

- `.seamux/verify.json`: the check recipes. Commit them; a plan's checks run
  the reviewed recipe, not one an agent wrote on the spot.
- `.seamux/adr.json`, if your ADRs live somewhere other than the default.
- `playwright` in the repo's dev dependencies, for browser checks (`npm i -D playwright && npx playwright install
  chromium`). Without it they stop at needs-variant rather than failing.
- CI can run the same recipes headless with `deep-plan check run`, and
  `deep-plan proof --attach` puts a browser run's frames on the PR when a
  person says yes.
- Land recipes (`kind: "land"` in the same file) say what runs after a
  merge. The regatta app starts them by itself. Without it, a watch that
  waits on a landing says, 10 minutes after the merge, which `deep-plan
  land run` commands to run by hand.

A plan, its pages and its reviews stay on the machine that made them until
you choose to share them (steps 3 and 5).

### 3. Cloud sessions

A claude.ai/code cloud session does not install the plugins a repo enables,
so the repo carries them. Once per repo:

```bash
deep-plan install-repo
```

```bash
lookout install-repo
```

Then commit `.claude/`. Each command copies its plugin into
`.claude/skills/<plugin>/` (the skill and its references where skills load
from, the engine, hooks and `bin/` beside them) and merges its hooks into
`.claude/settings.json`, with a SessionStart hook that puts `bin/` on the
Bash tool's PATH. deep-plan's copy carries the pinned mermaid, since a cloud
sandbox may not reach the CDN.

Every hook starts with a guard, so it runs only when `CLAUDE_CODE_REMOTE=true`
or `SEAMUX_REPO_HOOKS=1`. A local session keeps running the installed
plugins' own hooks. A multi-repo cloud session loads no repo hooks, so it
gets no gate. `install-repo --check` reports when the repo's copy is behind
the plugin; a CI job can run it after the plugins update.

In a sandbox, plan state and reviews live in the repo under
`.seamux/state/`, kept out of git through `.git/info/exclude`. A review has
no live page there: `lookout export-artifact` publishes it as an Artifact on
a person's yes, and `lookout pull` brings the comments and closes back as
data, marked unverified. A plan leaves the sandbox through its state branch
(step 5) or, for a plan that does not share, `deep-plan export-state <slug>`
and `import-state <file>` in the next one.

What a sandbox needs to push its state: the Claude GitHub App installed on
the repo, or GitHub reconnected in claude.ai settings. Without it the
sandbox's git proxy answers a push with a 403, while fetching still works.

### 4. Families: parallel workstreams

When one goal splits into parts that can run side by side, plan it as a
family. Each part is a child plan with its own worktree, agent and gate. The
parent plan names them in a `workstreams` block: the files each one owns,
the contracts it owns or consumes, the parent increments it waits on, and
whether its go is the parent's (`go: "parent"`).

- A child's go waits on the parent increments it names in `after`.
- With `go: "parent"`, the parent agent gives each child its go once the
  child's last increment is done, checks and review included. A person can
  still give a go, hold a child, or take its go back.
- Each member hears what its siblings finished at its next prompt, and an
  edit into a sibling's files is flagged and recorded.
- The parent checks the whole once every child is in, and a family review
  reads each member's delivery.

The skill's [families reference](deep-plan/references/families.md) has
the details.

### 5. Shared plan state

When a plan is worked from more than one place (a laptop and a cloud
sandbox, two people, a family's children on different machines), set
`share` in its spec. The planner asks about it while planning.

```json
"share": true
```

The plan then keeps its state on a git branch of its own,
`seamux-state/<slug>`, on the repo's own remote, or on another remote that
`share.remote` names. Every transition pushes it, and a session pulls it at
start. A child waiting for its parent's go pulls while it waits. When two
writers race, the later one merges by rule and pushes again. `deliver` and
`close` archive the branch as `seamux-state-archive/<slug>`.

Before you turn it on:

- The branch carries the plan's quiz answers. Anyone who can read the
  remote can read them.
- Exempt `seamux-state/*` from branch protection, or set a prefix that is
  not protected (`share.prefix`).
- Cloud sandboxes need the Claude GitHub App on the repo to push (step 3).
- A push that fails never fails the transition. It is said once, and
  `deep-plan status` shows the plan as unsynced until a push lands.
  `deep-plan state status` compares every plan with its branch.
- On one machine, `SEAMUX_STATE_REMOTE`, `SEAMUX_STATE_PREFIX` and
  `SEAMUX_STATE_SYNC` (`transitions`, `manual` or `off`) override a plan's
  setting.

More in [deep-plan's README](deep-plan/README.md#sharing-a-plans-state)
and the skill's [sharing reference](deep-plan/references/sharing.md#state-branches).

## Without the regatta app

Every skill but bosun works with no app running and no `seamux` CLI
installed: in a terminal, Claude desktop, or a cloud session.

| skill | without the app |
|---|---|
| deep-plan | all of it. Pages come from its own server. Post-merge landings run only by hand (`deep-plan land run`), and the watch says when one is due. |
| deep-plan:scout | all of it; it needs only the Workflow or Agent tool |
| lookout, lookout:review | all of it. Pages come from its own server. Files rank on plain signals, since ranking by TypeSafe goes through the `seamux` CLI. |
| chartroom | all of it. The studio comes from its own server, and comments reach the session at its next prompt or through `chartroom wait`. |
| restack, humanize, spyglass, bash-guard | all of it. Restack's optional judgment step goes through the `seamux` CLI and is skipped without it. |
| bosun | nothing to ask: the Bosun is a session the app runs. An asking session says so and answers the question itself. |

What only the app adds: the Dock and the Wake, notifications, PR and CI chips on the board, landings that start on merge,
and TypeSafe's judgment calls.

## Hosts in detail

| host | detected by | pages | who answers an ask | plan state |
|---|---|---|---|---|
| the regatta app's own tmux | `SEAMUX_PANE_ID` | crew's server; the app's Dock lists the page beside the terminal | the page types the answer into the pane through tmux | `~/.claude` |
| Claude desktop | `CLAUDE_CODE_ENTRYPOINT` is `claude-desktop`, `claude-desktop-3p` or `local-agent` | the plugin's own server; Claude opens the URL in the browser pane | the chat prompt | `~/.claude` |
| a terminal | none of the others | the plugin's own server; a printed `served at` link | the terminal prompt | `~/.claude` |
| cloud | `CLAUDE_CODE_REMOTE=true` | none live; a review goes out as an Artifact | the chat prompt | the repo, under `.seamux/state/` |

`SEAMUX_HOST=seamux|desktop|terminal|remote` overrides detection.
`SEAMUX_HOST=cmux` is ignored, with a note that cmux was retired. The plugin servers bind 127.0.0.1 and keep crew's guards: the Host
header must name the server, a POST needs the server's own Origin and a
token compared in constant time.

What has been checked in a real cloud session (2026-10-28 and 2026-10-29):
hooks in a repo's committed `.claude/settings.json` run in a single-repo
session, with `CLAUDE_CODE_REMOTE=true`; `CLAUDE_PROJECT_DIR` is set for
hooks but empty in the Bash tool's shell, so the engine falls back to the
current directory's repo; skills in `.claude/skills/` load, and plugins named
in the repo's settings do not install. A sandbox's clone is partial, so
deep-plan reads state branches through a full cache of its own. Two
sandboxes shared a plan: one gave a go, the other saw it at start.

## Machine-local overlay (crew)

The package genericizes everything company-shaped: `crew-spec` is a stack
detector rather than one repo's test harness, and billing defaults to a
subscription. That is correct for a public package and wrong for the machine it came
off. The overlay is how a real install keeps its own answers without either
carrying them in the repo or losing them on the next `crew apply`.

It lives at `~/.config/cmux/crew-local/`, overridable with `$CREW_LOCAL`, and
deliberately a **sibling** of `~/.config/cmux/crew/`, not a child. `crew apply`
moves the whole crew tree aside when it installs a new copy from the plugin, and
the drift check (`crew drift`) only compares the plugin root with that tree. A
sibling therefore survives the move and stays silent in the check: there is no entry
to whitelist, no `live-only` line to learn to ignore. Nothing in it is ever in
the repo.

What it can hold:

| File | Shape | What it does |
|---|---|---|
| `crew-spec` | executable | `crew/bin/crew-spec` `exec`s it and never runs its own detection |
| `config.json` | JSON | crew's own machine-local settings (`billing`, `monthBudget`) read by the status line and the intent server |
| `ccusage-pricing.json` | JSON | this machine's own model prices, over the package's table |

Older installs may also have `cmux.json` and `dock.json` here. They were merged
into cmux's config, which crew no longer writes, so nothing reads them now.

`crew doctor` reports the overlay and its file count, `note`s its absence (a
machine without one is the normal case, not a symptom), and hard-fails on two
things that would otherwise be silent: a `crew-spec` that is present but not
executable (`[ -x ]` makes that a no-op, the same shape as the go chip that
sent `workspace_id` to a reader expecting `workspaceId`), and an overlay JSON
file that will not parse.

**The trap:** `chmod +x` your `crew-spec`. A copy made with `cp` from a
non-executable source is silently skipped, which is why doctor checks for it.

For a second machine, make the directory a symlink into a private repo:

```sh
ln -s ~/code/dotfiles-private/cmux/crew-local ~/.config/cmux/crew-local
```

No extra code: crew resolves the path through `${CREW_LOCAL:-...}`, so a
symlink is indistinguishable from a directory. There are deliberately no example
overlay files in this repo: anything tracked under `crew/` gets copied into
`$DEST` and compared by `drift_check`, which is noise for nothing.
