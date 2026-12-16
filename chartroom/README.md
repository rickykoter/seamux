# chartroom: charts you review beside the terminal

Part of [regatta](../README.md). Install and setup are in the [main README](../README.md#setup).

Want it for your own repo? Send your agent to [chartroom's adopting guide](ADOPTING.md).

> **In short**
> - **What:** Claude draws your mockups, architectures and domain glossaries as charts: plain HTML files kept with the repo. A local studio shows them, and there you flip options and versions, pin comments on any element and pick an option. The session hears each comment and pick.
> - **Use it:** ask in plain words ("mock up two layouts for the checkout page", "show me how the orders service fits together", "map the words billing uses").
> - **The rule that matters:** nothing leaves the machine unless you say yes to publishing that chart, and only you pick an option.
> - **Needs:** Claude Code, `node` and `git`. It has no tie to the rest of seamux and works the same without the regatta app.

![The chartroom studio: a checkout chart on version 2, its two options as tabs, and a pinned comment on the Pay button whose thread waits on you in amber](../docs/demo/media/chart-studio.png)

## How it works

```mermaid
flowchart LR
  A["You ask for a mockup"] --> B["Claude: chartroom new, template, add (v1 options)"]
  B --> C[Studio]
  C --> D["You pin a comment, reply or pick"]
  D --> E["Hook or chartroom wait"]
  E --> F["Claude replies or adds v2"]
  F --> C
  C --> G["You compare versions"]
  G --> H["Pick: chosen, decision recorded"]
  H -. "export on your yes" .-> I[claude.ai Artifact]
  I -. "chartroom pull" .-> C
```

Claude makes the chart with `chartroom new`, writes each option from the
kind's starter page (`chartroom template`) and adds them as version 1. You
open the studio, pin comments and reply in threads. Your words reach the
session at your next prompt (a `UserPromptSubmit` and `SessionStart` hook),
or at once when Claude has `chartroom wait` running in the background. Claude
answers in the thread and adds the next version; a pick marks the chart
chosen and records the decision.

## Install it alone

On any machine, in Claude Code:

```
/plugin marketplace add rickykoter/seamux
/plugin install chartroom@seamux
```

Then start a new session. With regatta's own `./install.sh`, chartroom comes
with the rest; `--no-chartroom` leaves it out. The `chartroom` command and the
comments hook find `node` on `PATH`, or under asdf or Homebrew when a session
started from an app has none. `chartroom doctor` shows the host, where charts
live and the node it uses.

## What it draws

| ask for | chartroom draws | you | playbook |
|---|---|---|---|
| "mock up three layouts for the settings page" | a **UX** chart: two to four whole options on tabs | compare, pin comments, pick one | [ux.md](references/ux.md) |
| "show me how the orders service fits together" | an **architecture** chart: context, containers, a sequence, a data flow | pin questions on a box or an arrow | [arch.md](references/arch.md) |
| "map the words billing uses" | a **domain** chart: a searchable glossary, each term with its source, and a map of how terms relate | correct definitions in comments | [domain.md](references/domain.md) |

Each kind has a playbook Claude reads and a starter page it copies, so charts
come out with real content, stable ids to pin on, and nothing loaded from the
network.

## The studio

`chartroom open` prints the studio's address. In the regatta app, clicking the link opens it in the Dock; in Claude
desktop it opens in the browser pane; anywhere else, open it in a browser.
The regatta app's Wake also lists every chart the studio has served on its
Charts shelf. A chart keeps the Claude Code session it was made in
(`session` in chart.json), so the Wake's Timeline shows it on that turn.

The register on the left lists the repo's charts. The stage in the middle
shows one option or view at a time. Threads and notes are on the right.

| key | does |
|---|---|
| `1` to `9` | show that option or view |
| hold `Space` | show the previous version, with what changed outlined |
| `[` and `]` | previous or next version |
| `j` and `k` | next or previous chart |
| `c` | pin a comment: the next click on the chart drops the pin |
| `Cmd+Enter` | save the comment or send the reply you are writing |
| `Esc` | stop pinning, close the keys panel, or (pressed twice) drop what you wrote |
| `?` | the keys |

On a phone or in a pane narrower than 700px, a bottom bar takes the place of
the keys: **Compare** (hold it with the mouse, a finger, Space or Enter),
**Pin**, **Pick** and **Threads**, which opens the threads as a sheet.

![Holding Space on version 2 shows version 1, with the part that changed outlined](../docs/demo/media/chart-compare.png)

A thread that waits on you (Claude spoke last) is amber, and amber means
nothing else. A pin follows its element into later versions while the
element keeps its id; when the element is gone, the thread says so instead
of landing on something else. **Pick** marks the chart chosen and records
the decision.

### In the regatta app's chat

A chart also shows in the chat. When Claude makes, changes or reads a chart,
or you name one with `@`, its card draws the latest version with a tab per
option or view. Hold **Compare** (or `Space` on the preview) to see the
version before. The card lists the threads, and you can reply, resolve or
reopen them there. **Comment** pins the next click on the preview. What you
do on the card is recorded as yours, the same as in the studio. Only the
newest mention of a chart draws in full; earlier ones shrink to a line.
Picking still happens only in the studio.

When Claude answers in a thread, the chat shows a line naming the thread
and its pin. When you comment in the studio while the chat is idle, a chip
above the composer offers **Send to Claude**. Clicking it sends what you
wrote (`chartroom news --claim`) as your message. Nothing is sent until you
click. A visual Claude drew in the chat has **Keep as chart**, which asks
for a kind and a title and makes it a chart.

## Where charts live

In a git repo, charts sit in a hidden `.chartroom/` folder at the top of the
main checkout. `.git/info/exclude` keeps git from seeing it, so a work repo
shows no change, and every worktree of the repo uses the same folder.

- `chartroom share on` makes the folder visible to git, so you can commit it
  and pull it on another laptop. Comments and picks are committed with the
  charts. `chartroom share off` hides it again.
- A team can commit `.chartroom.json` with `{"dir": "docs/charts"}` to keep
  charts in a visible folder instead.
- Outside git, charts sit under `~/.claude/chartroom/`.

Each chart is a folder: `chart.json`, `threads.json`, and one HTML file per
option or view in each version folder (`v1/`, `v2/`, ...). The details are
in [references/storage.md](references/storage.md).

## Publishing

To look at a chart on your phone or show it to someone, Claude asks first,
every time. On your yes it runs `chartroom export`, publishes the page to
claude.ai as a private Artifact, and records the link with `chartroom link`.
The published page is the same studio, with pins, threads and picks. Its
comments come back with `chartroom pull`, marked as coming from the published
page, since anyone you share it with can write there. Someone with view-only
access sees no comment or pick controls, because their copy can't save. See
[references/publishing.md](references/publishing.md).

## Commands

```
chartroom new <ux|arch|domain> <title> [--purpose TEXT] [--id ID]
chartroom template <kind> [file.html]        a starter page to edit
chartroom add <id> <pane>... [--option|--view] [--note TEXT]
                                             a pane is FILE.html, KEY=FILE.html or KEY:Label=FILE.html
chartroom open [id] [--no-open]              the studio's address
chartroom wait [id] [--timeout SECONDS]      wait for the next comment or pick (exit 3: nothing yet)
chartroom news [id] [--claim]               what the person said that no session heard yet; --claim marks it heard
chartroom threads <id> [--open]              chartroom reply <id> <t#> <text>
chartroom resolve|reopen <id> <t#> [text]    chartroom status <id> <exploring|chosen|superseded> [--decision TEXT]
chartroom list | show <id>                   chartroom share [on|off|status]
chartroom export <id>                        chartroom link <id> <url> [--version N]
chartroom pull <id> <rows>                   chartroom serve [--status|--stop|--foreground]
chartroom doctor
```

Every command takes `--json`. Claude's side of the loop is in
[SKILL.md](SKILL.md).

## Developing it

`node chartroom/probe.mjs` tests the store, the server and its guards, the
comment hook, export and pull, and the templates, in a throwaway home and
repo. The skill's evals are the `evals-chartroom` recipe
(`python3 tools/skill_evals.py compare chartroom --model opus --model haiku`),
which costs real model spend. `node docs/demo/reel/chartroom.mjs` remakes the
screenshots above from a throwaway repo and home.
