# Adopting seamux-mods

> In short: seamux-mods draws deep-plan inside the Claude Code terminal. It adds a
> `/plan-pane` pane, a `go next` band when deep-plan's gate refuses an edit, a plan
> entry in the status line, and three Claude Code colour themes. It needs deep-plan,
> Claude Code 2.1.287 or later, and nothing else. The smallest adoption is one
> install command and a new session.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) before anything else. This plugin has no SKILL.md.
2. Ask the person the questions below before you change anything.
3. Install from the checkout the person will keep, never from a git worktree. The
   plugin runs from the folder you install from.
4. Never push, publish or commit for them.
5. Keep a list of what you changed and say so at the end.

The whole-repo version of these rules is
[Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

1. **Is deep-plan already installed, or will they install it?** seamux-mods does
   nothing without it: `plugin.json` lists it under `dependencies`, and every button
   runs the deep-plan engine. If they do not want deep-plan, stop here; take only
   the themes if they want colours.
2. **What does `claude --version` print?** Below 2.1.287 the plugin installs but
   will not load. The mods API is early access, so a much newer Claude Code can
   also break it. Say so before you install.
3. **Do they run the regatta app and crew?** In the app, the pane's `open` button
   says the Dock already shows the page. Without it, `open` puts the URL in a toast.
   The status entry's cache clock needs crew's Stop hook; without crew it is
   left out.
4. **Do they want the themes?** Picking one is theirs to do in `/theme`. The
   plugin never sets one. `seamux foam` follows the terminal's palette; `seamux
   dark` and `seamux light` use fixed colours for one mode each.
5. **Will they change the plugin or only run it?** If they will edit the module,
   use the fork steps and the type-check step in "Make your own copy".

## Pick how much to take

| Level | What it means here | Effort | Upstream updates |
| --- | --- | --- | --- |
| Use it as it is | Install the plugin from this checkout. | One command | `git pull`, then `/reload-plugins` |
| Configure it | There is almost nothing to set. A few env vars move where it looks (table below); a theme is picked in `/theme`. | Minutes | Same as above |
| Fork it | Edit `hooks/register.tsx` (the whole plugin, about 630 lines), the tests, or the palette the themes come from. | An hour to learn the mods API from the existing code | You merge by hand |
| Take the idea | Write your own mod for a different engine. Keep the gate-band and status-entry rules in "Make your own copy". | Open-ended | None |

## Use it as it is

1. Check the engine is there and new enough.

   ```bash
   claude --version        # 2.1.287 or later
   claude plugin list      # deep-plan must be listed, enabled
   ```

2. Install. From the kept checkout, preview first.

   ```bash
   ./install.sh --dry-run --mods
   ./install.sh --mods
   ```

   `--mods` adds seamux-mods to the install; it warns if Claude Code is older than
   2.1.287. To install only this plugin from the marketplace instead (deep-plan
   must already be there):

   ```bash
   claude plugin install seamux-mods@seamux
   ```

3. Ask the person to start a new Claude Code session, or type `/reload-plugins`
   in an open one. Slash commands are theirs to type.
4. To try it for one session without installing:

   ```bash
   claude --plugin-dir ./deep-plan --plugin-dir ./seamux-mods
   ```

Check it:

```bash
./install.sh --check      # seamux-mods listed as enabled, with where it runs from
```

Then in a session, with a deep-plan plan tracked for the directory, type
`/plan-pane`. You should see the plan's increments and buttons. With no plan, the
pane says no plan tracks the directory.

## Fit it to your repo

There is no config file. These are the real inputs:

| Setting | Where | Default | Change it when |
| --- | --- | --- | --- |
| `DEEP_PLAN_ENGINE` | env var | unset: the `root` in `~/.claude/deep-plan/engine.json` | the engine lives outside the usual place |
| `DEEP_PLAN_STATE_DIR` | env var | `~/.claude/deep-plan/state` | deep-plan keeps state elsewhere (the status entry watches this folder) |
| `DEEP_PLAN_PLANS_DIR` | env var | `~/.claude/plans` | plan pages and `asks/` are elsewhere |
| `SEAMUX_BACKEND=tmux` | set by the regatta app's panes | unset | never by hand; it makes `open` say the Dock shows the page |
| `SEAMUX_WORKSPACE_ID` | set by the app | unset | never by hand; it lets the pane find plans the workspace touched |
| `/theme` | Claude Code | the person's current theme | they want `seamux dark`, `seamux light` or `seamux foam` |
| `/plan-pane <slug>` | in a session | automatic pick | pin one plan; `/plan-pane` alone unpins |

The pane picks the plan this session or workspace last touched, plus plans whose
root holds the cwd. Active plans come before done ones, then the most recently
touched. The rest are listed with `switch`.

Worked examples:

- **A second deep-plan checkout.** Export `DEEP_PLAN_ENGINE=/path/to/deep-plan`
  (the folder holding `deep_plan.mjs`) before starting `claude`. The pane then
  runs that engine instead of the pointer file's.
- **Plans kept on a shared disk.** Set `DEEP_PLAN_STATE_DIR` and
  `DEEP_PLAN_PLANS_DIR` for deep-plan and for the session. Set the same values in
  both places, or the pane watches one folder while the engine writes another.
- **Terminal themes.** In Claude Code, run `/theme` and pick `seamux foam` if the
  terminal is regatta's own; pick `seamux dark` or `seamux light` for any other
  terminal, matching its mode.

## Make your own copy

Where the code lives:

| Path | What it is |
| --- | --- |
| `hooks/register.tsx` | the whole module: command, pane, band, status entry, ask toast |
| `hooks/hooks.json` | `{ "modules": ["./register.tsx"] }` and nothing else |
| `types/index.d.ts` | this plugin's own types, mirroring one row of `deep-plan status --json` |
| `themes/*.json` | generated by `python3 tools/theme_sync.py` from `theme/everforest.css` |
| `tests/register.test.ts` | 32 tests against a stubbed engine, filesystem and clock |
| `.claude-plugin/plugin.json` | name, version, `dependencies`, the `types` path |

Specific to the original author or this repo. Replace these in a fork:

- `plugin.json`: `name`, `author`, `homepage`, `repository`, and the marketplace
  entry in the root `.claude-plugin/marketplace.json`. Also the `plugin: 'seamux-mods'`
  key on the four atoms at the top of `register.tsx`.
- The themes. Their colours are regatta's Everforest palette in
  `theme/everforest.css`. Edit that file, not the JSON, then
  `python3 tools/theme_sync.py`. The script also writes regatta's pages, so a fork
  that drops regatta's palette edits the JSON by hand and stops running it.
- Paths under `~/.cache/cmux-crew/`: `board-intent.port` (the page server's port)
  and `cache-facts/<session id>.json` (the cache clock). Both belong to crew. A
  fork without crew loses the clock and falls back to `file://` links.
- The `SEAMUX_BACKEND` and `SEAMUX_WORKSPACE_ID` checks, which only the regatta app
  sets.
- The `/plan-pane` name. `/plan` is a built-in, and the engine refuses a plugin
  that registers a built-in's name.

Safe to change: the layout and wording of the pane, the polling intervals (5 s
and 30 s in `tick`, `OTHERS_SHOWN`), the themes.

Do not break:

- **The refusal match.** The band keys off the text `deep-plan gate [<slug>]: `.
  `deep-plan/hooks/decide.mjs` pins it and `deep-plan/probe.mjs` asserts it. Reword
  the gate and the band goes silent.
- **The engine contract.** Every button runs `node <engine>/deep_plan.mjs` with
  `status --json`, `go <slug> next --by human`, `done`, `check run` or `obs check`.
  The types in `types/index.d.ts` mirror the fields it reads from `status --json`;
  if deep-plan renames one, update both.
- **Never refuse a call.** The classic gate stays the authority. The plugin only
  reacts to its refusal.
- **Share the band.** The `AbovePrompt` hook puts its row above what `await next(e)`
  returned, never in its place.
- **Never hold a tool call waiting on a person.** Ask through `$.ui.ask`.
- **Letter hotkeys only, never digits.** A bare digit in an empty prompt answers a
  band button, and a go-ahead must not be one stray keypress away.

How an edit goes live: a session started with `--plugin-dir` reloads the module when
you save. Otherwise run `/reload-plugins`. There is no build step and no copy.

Tests, from [CLAUDE.md](../CLAUDE.md):

```bash
claude plugin validate seamux-mods
claude plugin test seamux-mods
python3 tools/theme_sync.py --check     # after any palette or theme change
```

The plugin tests do not type-check. After changing the module, copy the types
Claude Code wrote for the installed version, then run `tsc`. They exist once the
plugin has been installed or loaded:

```bash
cp -R "$(ls -d ~/.claude/plugins/cache/seamux/seamux-mods/*/ | sort -V | tail -1).claude-plugin/types" seamux-mods/.claude-plugin/
npx -y -p typescript@5 tsc -p seamux-mods
```

The copied folder carries its own `.gitignore`, so git leaves it out. If your fork
is not published under the `seamux` marketplace, change the cache path to match.
`.seamux/verify.json` holds this as the `seamux-mods-tsc` recipe.

There is no skill text, so the lint and eval rules in CLAUDE.md do not apply.
Prose you write for people in the pane is short and plain; run the `humanize`
skill over any longer copy. The project is MIT licensed: keep the
[LICENSE](../LICENSE) notice with any copy.

## Check it works

```bash
claude plugin validate seamux-mods    # ends with "Validation passed"
claude plugin test seamux-mods        # ends with "32 pass", "0 fail"
python3 tools/theme_sync.py --check   # "3 Claude themes match", with foam's known limit listed
```

Run the tests with a throwaway home so they touch nothing real:

```bash
T=$(mktemp -d); HOME=$T XDG_CACHE_HOME=$T/c CREW_DURABLE_DIR=$T/d claude plugin test seamux-mods
```

To watch the plugin flag something, run the tests that cover the gate band. One
shows a refusal raising the band (`a failed Bash whose output quotes a refusal
raises no band; the hook-error result of a refused call does`), and another shows
an ordinary tool error raising none (`an ordinary tool error raises no band`). Both
should read `(pass)`.

In a live session, edit a file in a deep-plan root while no increment is
authorized. The gate refuses with `deep-plan gate [<slug>]: ...`, and a row above
the prompt shows `go next`, `open plan` and `dismiss`.

## Pitfalls

- **The pane says `~/.claude/deep-plan/engine.json is missing`.** deep-plan writes
  that file at session start. Start a session with the deep-plan plugin, or run
  `deep-plan setup`.
- **Installed, but nothing draws.** Claude Code is older than 2.1.287, or the mods
  API changed. `./install.sh --mods` warns on the first.
- **`seamux dark` looks wrong after you flip the OS to light.** It reads well in
  its own mode only. Switch in `/theme`, or use `seamux foam`.
- **`seamux foam` in a non-regatta terminal.** It names palette slots, so a light
  terminal can show the white slot as near invisible. Use `seamux dark` or `seamux
  light` there.
- **Foam's chip text is faint on dark mode.** That is the known limit
  `inverseText dark`, listed in `FOAM_LIMITS`.
- **Editing a theme JSON.** The next `python3 tools/theme_sync.py` overwrites it,
  and `--check` fails while it differs. Edit the palette.
- **A change that type-checks nowhere.** The tests do not run `tsc`. Run the copy
  and `tsc` step above.
- **The `go next` button submits a prompt.** It runs `deep-plan go` as the person,
  then sends a turn telling the session the go is given. Keep that if you change
  `goNext`, or a "go" typed later authorizes a second increment.
- **The ask toast may hide.** In a terminal session, the AskUserQuestion dialog
  covers the toast area (README, Known limits).
- **A band that returns only its own tree.** It hides every other band on Claude
  Code older than 2.1.332. Return it with `next(e)`'s result.

## Related

- [seamux-mods README](README.md): what each piece does, the themes in detail, known limits
- [deep-plan](../deep-plan/README.md): the engine this plugin drives, and its gate
- [crew](../crew/README.md): supplies the cache clock and the page server, both optional
- [Adopting deep-plan](../deep-plan/ADOPTING.md)
- [Adopting regatta](../ADOPTING.md), the root guide
- [CLAUDE.md](../CLAUDE.md): tests and the type-check step
- [ADR 0004](../docs/adr/0004-one-plugin-per-feature-listed-by-one-marketplace-named-seamu.md): why the mods layer is its own plugin
