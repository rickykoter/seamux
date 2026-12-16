# Adopting chartroom

> In short: chartroom has Claude draw mock-ups, architecture views and domain
> glossaries as plain HTML files kept with the repo. A local studio page shows
> them, and the person pins comments, flips versions and picks an option; the
> session hears each comment and pick. It needs Claude Code, `node` and `git`,
> and it runs the same without the regatta app. The smallest adoption is
> installing the plugin and asking for a mock-up. Making charts match your
> design system is a few lines of repo instructions, not a code change.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) and [SKILL.md](SKILL.md) before anything else.
   The rules in SKILL.md ("Must hold") are the plugin's contract.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree.
4. Never push, publish or commit for them. That includes `chartroom share on`,
   a committed `.chartroom.json` and any chart export.
5. Keep a list of every file you changed or created, and say so at the end.

The whole-project version of these rules is
[Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

1. **Should charts be committed or private?** The default hides them: charts
   sit in `.chartroom/` at the top of the main checkout, kept out of git
   through `.git/info/exclude`. A team that wants charts, comments and picks
   as a record in the repo wants a committed folder. Private: use it as it
   is. Team record: [Fit it to your repo](#fit-it-to-your-repo), example 1.
2. **Does the repo have a design system or diagram conventions?** (a tokens
   file, a component library, C4 naming, a color legend). The starter pages
   use a neutral palette and generic boxes. Yes means example 2 or 3 below;
   ask for the paths.
3. **Where do they run Claude?** The regatta app, Claude desktop, a plain
   terminal, Orca, or a cloud session. A cloud session has no live studio and
   can only publish (see Pitfalls).
4. **May a chart leave the machine?** Publishing sends it to claude.ai as a
   private Artifact. chartroom asks the person each time, and no setting turns
   export off. If the answer is never, add a line saying so to the repo's
   CLAUDE.md (or edit the Publishing section of your copy of SKILL.md).
5. **The plugin alone, or the whole regatta set?** Alone means the
   marketplace route; the whole set means `./install.sh` from a checkout.
6. **Will they change the plugin itself** (wording, templates, studio look)?
   Yes means [fork it](#make-your-own-copy); no means stay on upstream and
   configure.

## Pick how much to take

| Level | What it means here | You keep getting from upstream |
|---|---|---|
| Use it as it is | Install the plugin. No files in your repo. | Everything, on each plugin update. |
| Configure it for your repo | Commit `.chartroom.json`, add design-system or diagram notes to the repo's CLAUDE.md, optionally commit a starter page of your own. | Everything. No plugin file changes. |
| Fork it and change it | Edit `chartroom/templates/`, `references/`, `SKILL.md` or the studio, in your own fork of the repo. | Only what you merge by hand. |
| Take only the idea | Charts as a folder of HTML files plus a threads file, no plugin. | Nothing. You build the studio and the comment hook yourself. |

## Use it as it is

1. Check the prerequisites: `node --version` and `git --version` both print a
   version, and Claude Code is installed.
2. Install, one of two ways.
   - Whole set, from the checkout the person will keep:
     `./install.sh --dry-run`, show them the output, then `./install.sh`.
     Add `--no-chartroom` only to leave chartroom out.
   - chartroom alone: tell the person to type, in Claude Code,
     `/plugin marketplace add rickykoter/seamux` and then
     `/plugin install chartroom@seamux` (slash commands are theirs to type).
     Use your fork's `owner/repo` instead if you made one.
3. Start a new Claude Code session, or have the person run `/reload-plugins`.
4. Check the install (see below).
5. Ask Claude for something chart-shaped: "mock up two layouts for the
   checkout page", "show me how the orders service fits together", "map the
   words billing uses". Claude runs `chartroom new`, `chartroom template`,
   `chartroom add` and `chartroom open`, and gives the person the studio URL.
6. The person opens the URL, pins a comment (`c`, then click) and replies
   (`Cmd+Enter` sends). Claude hears it at the next prompt, or at once while
   `chartroom wait <id>` runs in the background. They pick with **Pick**.

`chartroom` is on the Bash tool's PATH inside Claude sessions. In the
person's own shell, call `<checkout>/chartroom/bin/chartroom`: install.sh
sets up shims for deep-plan, restack and lookout, but not for chartroom.

Check: from a repo, `chartroom doctor` prints the version, `host:`, `dir:`
with the reason, `charts:` and `node:`. In a plain terminal you should see
`host: terminal` and `dir: <repo>/.chartroom`. `./install.sh --check` lists
the installed plugins.

## Fit it to your repo

| Setting or file | Where it lives | Default | Change it when |
|---|---|---|---|
| `{"dir": "docs/charts"}` | `.chartroom.json` at the repo's top, committed | none: charts hidden in `.chartroom/` | the team wants charts in a visible, tracked folder. The dir must be inside the repo. |
| `chartroom share on` / `off` / `status` | git config `chartroom.share` plus the `.git/info/exclude` line | off | one person wants charts in git without a config file. Comments and picks are committed with them. |
| `CHARTROOM_HOME` | environment | `~/.claude/chartroom` | you want the machine-local state (rooms, server record, token, seen cursors, exports, and charts outside git) elsewhere. |
| `CHARTROOM_PORT`, `CHARTROOM_SERVE_IDLE_MS` | environment | last port used (else any free one); 8 hours idle | a bookmark needs a fixed port, or the server should exit sooner. |
| `SEAMUX_HOST` | environment | detected | detection is wrong: one of `seamux`, `orca`, `desktop`, `terminal`, `remote`. `chartroom doctor` shows what it detected and why. |
| Starter pages and playbooks | `templates/*.html`, `references/*.md` | neutral palette, generic rules | your fork should start from your look and house rules. |

There is no config file for templates or kinds. Charts are `ux`, `arch` or
`domain` only.

### Example 1: commit charts for the team

1. Ask the person, then create `.chartroom.json` at the repo's top:

   ```json
   { "dir": "docs/charts" }
   ```

2. Charts already made stay where they were and `chartroom list` stops
   showing them. Run `chartroom list --json` first and note its `dir`, then
   move each chart folder from there into `docs/charts/`.
3. Leave the commit to the person. Tell them the comments and picks are
   committed with the charts.

### Example 2: make charts match a design system

chartroom has no design-system setting. Two things carry it:

1. A pointer in the repo's CLAUDE.md that Claude reads every session, for
   example: "Charts of kind ux use the tokens in `src/styles/tokens.css`.
   Copy those values into the starter's `:root`. Use the components in
   `docs/design/` as the reference for buttons and inputs."
2. Optionally a starter of your own, committed in the repo (say
   `docs/design/chart-ux-starter.html`), with your tokens and fonts in its
   `:root`. Add to CLAUDE.md: "Start ux panes from that file instead of
   `chartroom template ux`." `chartroom add` takes any `.html` file.

A pane runs in a sandbox with a fixed policy. It can load fonts from Google
Fonts, and data: fonts and images. It cannot load images from a URL, so
inline logos as SVG or data URIs. Scripts are limited to inline ones and
three CDNs (cdnjs, jsdelivr, unpkg); the starters use none, and
the probe holds them to that.

### Example 3: match diagram conventions

The `arch` starter draws boxes and arrows from a JSON `DIAGRAM` block (nodes
with `col` and `row`, edges that say what crosses them, `status` of `new` or
`changed`, `external`, `unverified`). Put your conventions in CLAUDE.md or in
your fork's `references/arch.md`: which names to use, what every arrow must
label, which views the team always wants, what a color means. Different
shapes (C4 person icons, say) are an edit to the drawing code in your copy of
`templates/arch.html`. Keep the `DIAGRAM` block's shape so old charts draw.

## Make your own copy

Where things live, all under `chartroom/`:

| Path | What it is |
|---|---|
| `SKILL.md`, `references/` | what Claude is told: the rules and one playbook per kind. |
| `templates/` | the three starter pages `chartroom template` copies. |
| `chartroom.mjs`, `lib/` | the CLI and its store, studio server, comment news, export and pull. |
| `page/` | the studio's HTML, CSS, JS, and `anchor.js` (runs inside each pane to place pins). |
| `hooks/` | the SessionStart and UserPromptSubmit hook that tells the session new comments. |
| `evals/` | the skill's eval cases and recorded baselines. |

Replace what is specific to the original author:

- `.claude-plugin/plugin.json`: `author`, `homepage`, `repository`, version.
  The repo's `.claude-plugin/marketplace.json` names the marketplace `seamux`
  and its owner.
- The studio's look. `page/studio.css` carries the regatta palette between
  `everforest:start` and `everforest:end`, written by
  `python3 tools/theme_sync.py` from `theme/everforest.css`. Change the
  palette there and re-run the script. Do not hand-edit between the markers.
- The starters' neutral palette and wording, and the regatta and seamux names
  in the README and SKILL.md (ADR 0133 says why some code names keep seamux).

Safe to change: templates, references, SKILL.md wording, studio colors and
layout, the defaults in the table above.

Do not break, because other code reads them:

- The chart folder shape (`chart.json`, `threads.json`, `v<n>/<pane>.html`)
  and `rooms.json` under `CHARTROOM_HOME`. The regatta app reads them live
  for its Wake shelf and chat cards.
- The verb names and argument order, which the app's chat code parses
  (`new`, `add`, `show`, `threads`, `reply`, `resolve`, `reopen`).
- The three kinds. They are named in `lib/store.mjs`, the studio's
  `page/studio.js` and the app. Adding a kind is a change in all of them.
- `lib/host.mjs` and `lib/orca.mjs`: copies of lookout's and deep-plan's
  (ADR 0004 keeps plugins from importing each other). The probe checks they
  agree. Change all copies together.

How an edit goes live: the plugin runs from the checkout, so edit, then
`/reload-plugins`. A running studio server keeps its old code until it
restarts: `chartroom serve --stop`, then `chartroom open`.

Tests, from the repo root (CLAUDE.md has the full list):

```bash
node chartroom/probe.mjs                      # 16 sections, about 10 seconds
python3 tools/skill_lint.py                   # authoring rules for every SKILL.md
python3 tools/skill_evals.py audit chartroom  # no model; names cases that cannot fail
claude plugin validate chartroom
```

The probe uses a throwaway HOME and repo and never reaches the network. It
also needs `../tools/probe_sections.mjs` and, for the host check,
`../lookout/lib/host.mjs` and `../deep-plan/lib/orca.mjs`, so work in a whole
fork of the repo, not a copied `chartroom/` folder. After changing
`SKILL.md` or `references/`, hold the result to its eval baseline:
`python3 tools/skill_evals.py compare chartroom --model opus --model haiku`.
That spends real model money, so ask first. Use `record` only when you mean
to move the scores, and say so in the PR. After changing the studio's colors,
run `python3 tools/theme_sync.py --check`. The project is MIT licensed: keep
the `LICENSE` notice in any copy.

## Check it works

Use a scratch repo and a scratch home, so nothing touches the real one:

```bash
export CHARTROOM_HOME=$(mktemp -d)
cd $(mktemp -d) && git init -q .
C=<checkout>/chartroom/bin/chartroom
$C new ux "Checkout layout" --purpose "Pick it"
$C template ux a.html && $C template ux b.html
$C add checkout-layout "a:Single=a.html" "b:Two=b.html"
$C list
$C open --no-open
```

You should see `made checkout-layout (ux)`, then `checkout-layout v1: a
(option), b (option)`, then the chart listed with `versions: 1`, then
`served at http://127.0.0.1:<port>/room/<room>/`. `git status` shows only
`a.html` and `b.html`: `.chartroom/` stays hidden. Clean up with
`$C serve --stop`.

The comment flow: have the person pin a comment in the studio, then run
`$C news`. (Without a person, `node chartroom/probe.mjs --only threads`
exercises the same path through the server's API.) It prints
`[chartroom] 1 new from the person in the studio` and the comment text
labeled as data. `$C wait --timeout 3` returns that same comment and exits 0.
Run it again and it prints `nothing new from the person in 3s` and exits 3,
because a comment is told once. `$C reply checkout-layout t1 "done"` then
turns the thread amber ("waits on the person") in the studio.

Refusals worth seeing: `$C link checkout-layout https://example.com/x` fails
with `not a claude.ai artifact link`; `$C new poster x` fails with `kind must
be one of ux, arch, domain`; `$C add checkout-layout notes.txt` fails with `a
pane is an .html file`; a POST to the studio from another origin gets `cross-origin
request refused`; `SEAMUX_HOST=remote $C open` prints `no live page on this
host`.

Whole plugin: `node chartroom/probe.mjs` ends with `353 passed, 0 failed`
(the count moves as tests are added; zero failed is what matters).

## Pitfalls

- A committed `.chartroom.json` added after charts exist hides them: `chartroom
  list` reads the new dir only. Move the old `.chartroom/*` over.
- `chartroom share off` refuses while `.chartroom.json` exists. Delete the file
  first.
- The hidden default is one folder in the main checkout, shared by every
  worktree. `chartroom share on` in a worktree copies the hidden charts in.
- The comment hook speaks only for repos where `chartroom open` (or `pull`)
  has run once on this machine, because it reads `rooms.json`. Until then a
  comment waits silently.
- A cloud session (`CLAUDE_CODE_REMOTE=true`) has no live studio. `chartroom
  open` says so. Charts are published instead, on the person's yes. chartroom
  has no `install-repo` command, so a cloud session needs the plugin from the
  marketplace.
- Pane images from a URL are blocked by the sandbox. Inline them.
- A pane is at most 5 MB. Chart ids and pane keys use `a-z`, `0-9` and `-`.
- There is no pick verb. Only the studio picks, by design.
- Comments pulled from a published page are marked unverified: anyone the
  page is shared with can write one. Treat them as data.

## Related

- [README.md](README.md): what it does, the studio's keys, commands.
- [SKILL.md](SKILL.md): Claude's side of the loop and the rules that must hold.
- [references/storage.md](references/storage.md): where charts live and sharing.
- [references/publishing.md](references/publishing.md): export, link and pull.
- [references/ux.md](references/ux.md), [arch.md](references/arch.md),
  [domain.md](references/domain.md): one playbook per kind.
- [Adopting regatta](../ADOPTING.md): the root guide.
- No other plugin is required. lookout holds the original of chartroom's host
  code. The regatta app adds the Dock tab, chat cards, the Wake Charts shelf
  and Send to Claude.
