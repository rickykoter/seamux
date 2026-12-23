# seamux-mods

deep-plan, drawn inside the Claude Code terminal. It is a mod: a plugin of
function hooks, the Claude Code extension API that can draw panes, bands and
status entries. It needs Claude Code 2.1.287 or later, and it was built and
tested on **2.1.289**. The mods API is early access and may change between
releases. If an upgrade breaks this plugin, deep-plan itself keeps working,
because nothing here is load-bearing.

Want it for your own repo? Send your agent to [seamux-mods's adopting guide](ADOPTING.md).

## What it adds

| Piece | What you see | What it runs |
| --- | --- | --- |
| `/plan-pane` | A pane showing this session's plan, one row per increment with a row per check under each unfinished one (its status, and for a check that needs a variant, what a person runs), plus `go next`, `done`, `run checks` (`c`) and `variant ready` buttons. An engine older than checks gets its `obs` button instead. The plan is picked from those this session or its seamux workspace last touched (wherever their root is) and those whose root holds the cwd (with symlinks resolved, so `/tmp` and `/private/tmp` agree): active before done, then the most recently touched. The rest are listed with `switch`; `/plan-pane <slug>` pins one and `/plan-pane` unpins. A link and an `open review` / `open plan` button (`o`) jump back to the plan's page: the review while the alignment check is pending, the working tracker after; `open` opens nothing: in the regatta app the Dock already shows the page beside the terminal, and anywhere else the URL goes to a toast. Opened focused: the hotkeys work at once and Esc returns to the prompt. | `deep-plan status --json`, then `go`, `done`, `check run` (`--from wait` for `variant ready`) or `obs check` on a press |
| The gate band | When deep-plan's gate refuses an edit, a row above the prompt shows the refusal with `go next`, `open plan` and `dismiss`. ctrl+x tab focuses it, or click it. It sits on top of any other plugin's band and the engine's own, which still show beneath it. | `deep-plan go <slug> next` |
| The status entry | `<slug> 1/7 · ▶ 2 · ↻ 1 running · cache 42m` under the prompt: progress, the open increment or `gate shut`, detached checks still running (or `⚠ 1 lost` when a runner died without a verdict; `run checks` starts it again), and the prompt cache's clock | the same status call: within 5s of a change to a plan that is or could be this session's, else every 30s while its plan is in progress and every 5 minutes when it has none or a finished one |
| The ask toast | `Ask page: http://127.0.0.1:<port>/ask/<id>` when AskUserQuestion runs within a minute of a `deep-plan ask` for this directory | reads `~/.claude/plans/asks` |
| Themes | `seamux dark`, `seamux light` and `seamux foam` in `/theme`, so Claude Code's own colours (the prompt border, a selected answer, diffs, the band behind your messages) match seamux's terminal. Pick one there; seamux never sets it for you. | nothing: Claude Code reads `themes/*.json` |

The command is `/plan-pane` because `/plan` is a built-in, and the engine
refuses a plugin that registers a built-in's name.

The band's buttons carry letter hotkeys, never digits. A bare digit typed into
an empty prompt answers a band button, and a gate's go-ahead must not be one
stray keypress away.

## Themes

`tools/theme_sync.py` generates the three files in `themes/` from regatta's
palette (`theme/everforest.css`). Edit the palette, not the JSON, then run
`python3 tools/theme_sync.py`. Its `--check` holds every theme to contrast in
each mode it serves.

- **seamux dark** and **seamux light** use regatta's exact colours on Claude
  Code's dark and light bases. Each one reads well in its own mode only, so
  switch in `/theme` when you flip the app's appearance.
- **seamux foam** names terminal slots (`ansi:blue`, `ansi256(22)`) instead
  of colours, so it repaints the moment the terminal's palette changes, and
  needs no `/theme` change when you flip. It builds on Claude Code's
  `light-ansi` base. Its diffs and the bands behind your messages use six
  256-colour slots that regatta's terminal tints per mode: 22 and 52 for diff
  lines, 28 and 88 for changed words, 236 and 237 for bands. Other programs
  that print those slots get the same tints, which keep their usual sense
  (dark green and red, a raised grey).

Diff tints are held off the terminal ground (1.2:1 for a line, 1.4:1 for a
changed word, in every theme and mode), so changed lines show.

Foam has one known limit: the word on a coloured chip is bright white, which
is faint on dark mode's light chips. Foam leans on regatta's palette for more
than the 256-colour slots: its text is the white slot and its quiet text
bright black, which regatta makes the words' colour and a quiet grey in both
modes. In another terminal every slot takes that terminal's colours, and in
a light one the white slot can be near invisible; seamux dark and seamux
light are the themes to use there.

## How it finds things

- **The engine:** `$DEEP_PLAN_ENGINE`, else the `root` in
  `~/.claude/deep-plan/engine.json`, which the deep-plan plugin writes at
  every session start. Until that file exists, the pane says so.
- **The refusal:** the classic gate's message opens with
  `deep-plan gate [<slug>]: `. The band matches that opening in the tool
  result. `deep-plan/hooks/decide.mjs` pins it and `deep-plan/probe.mjs`
  asserts it, so a reword that would silence the band fails the probe first.
  The classic gate stays the authority. This plugin never refuses a call; it
  only reacts to the gate's refusal.
- **The cache clock:** the facts crew's Stop hook writes through
  `cachefacts.py`, at `~/.cache/cmux-crew/cache-facts/<session id>.json`.
  Without crew there are no facts, and the entry shows the plan alone. In a
  terminal with crew's status line, the clock shows there and not in the entry.

## Install

From the seamux marketplace, after deep-plan, which it depends on:

```bash
claude plugin install seamux-mods@seamux
```

To try it from a checkout for one session:

```bash
claude --plugin-dir ./deep-plan --plugin-dir ./seamux-mods
```

## Developing

```bash
claude plugin validate seamux-mods   # what the module hooks and calls
claude plugin test seamux-mods       # tests/*.test.ts against the engine
```

Two rules for any hook added here:

- **Share the band.** An `AbovePrompt` hook that draws puts its row above
  what `await next(e)` returns, never in its place. claude-code-playground's
  PR #7 found that a band returning only its own tree hid every other band.
  Claude Code 2.1.332 stacks such a band with the rest itself, but this
  plugin supports versions back to 2.1.287, so it composes. The
  tests check that the hook returns its row together with what `next(e)`
  returned, and that another mod's band draws once on the engine that runs
  them; they do not run an older one.
- **Never hold a tool call while waiting on a person.** A hook that keeps a
  call waiting (a sleep loop until a button is pressed) raises no hook while
  it waits. crew's last word is then the call's PreToolUse, so the Dock card
  and the board say the session is working when it needs you. Ask
  through `$.ui.ask`, which is a `tool.call` of AskUserQuestion and reaches
  crew as a question, or let a classic hook refuse or ask. crew already shows
  a permission prompt as needs-you.

The tests stub the deep-plan engine, the filesystem and the clock beneath the
plugin. They trip a gate refusal, then press the buttons by key on the
terminal and desktop surfaces. A session started with `--plugin-dir` watches
the folder and reloads the module when a file is saved. While the module is
loaded, the engine writes this build's types into `.claude-plugin/types/`
(git-ignored), and `tsconfig.json` extends them for an editor.

## Known limits

- **Ask toast:** in a terminal session the AskUserQuestion dialog covers the
  area where toasts show. The engine logs the toast as raised, but on 2.1.289
  it was not seen on screen while the dialog was up.
- **Other surfaces:** the band is drawn on the terminal and desktop surfaces
  only, as the engine raises `AbovePrompt` nowhere else. The pane and status
  entry are drawn everywhere.
