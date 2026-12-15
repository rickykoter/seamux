# Adopting crew

> In short: crew is the board and the command layer under the regatta app. It
> ranks your worktrees by which one needs you next, names and colors them,
> adds PR, CI and ticket chips, and carries a few helper commands
> (`crew-worktree`, `crew-spec`, `crew-diff`). It needs macOS, the regatta app
> (built with `./install.sh --app`), `tmux`, `python3` and `git`. The smallest
> adoption is `./install.sh` and `crew doctor`, with every integration left off.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) before anything else. It is long, so read its
   Options, Integrations (root README), Commands and Remote Control parts
   closely. crew has no `SKILL.md`.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree.
4. Never push, publish or commit for them. Slash commands (`/plugin`,
   `/reload-plugins`) are theirs to type.
5. Keep a list of what you changed and say so at the end.

Do not set up cmux. The cmux backend is being phased out and crew no longer
touches it. The app's own tmux is the only backend (ADR 0130). The whole-repo
rules are in [Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

1. **Are you on macOS, and do you want the regatta app?** crew's board lives in
   the app's Dock, and every crew tool and hook runs as the app's `seamux` CLI.
   On Linux or without the app, skip crew (`--no-crew`) or take only the bash
   helpers (see "Pick how much to take"). If yes, check `cargo`, `npm` and the
   Xcode command line tools exist, and `tmux` (`brew install tmux`).
2. **Which repo do your worktrees come from?** `crew apply` bakes one path into
   `crew-worktree` and the other helpers as their default. Without an answer
   it picks the only git repo under `~/code`, or leaves a placeholder.
   Answer with `--main-repo "$HOME/code/<repo>"`.
3. **Which trackers and monitors do you use?** Jira (and its site), Shortcut
   (and its workspace slug), GitHub Issues, Beads, Datadog, Splunk or Grafana.
   Each is off until named. Do not turn one on for them.
4. **Do you pay per token, or have a subscription?** A per-token account needs a
   machine-local `config.json` so `/usage` and the status line lead with the
   month in dollars. Subscription is the default and needs nothing.
5. **Does your repo have its own test harness?** `crew-spec` detects npm,
   pytest, cargo or go. Anything else (a database to bring up, a pinned
   toolchain) goes in an overlay script.
6. **Do you want sandboxed worktrees or phone control?** Sandboxes need Docker's
   `sbx` CLI and a template image for your stack. Remote Control is on by
   default and needs a claude.ai login.

## Pick how much to take

| Level | What it means for crew | Effort | What you keep from upstream |
|---|---|---|---|
| Use it as it is | `./install.sh`, then `./install.sh --app` if the app is not there yet | Minutes, plus the app's first build | Everything, through `git pull --ff-only` and `./install.sh` |
| Configure it | Plugin options, a `crew-local` overlay, `CREW_*` variables | An hour | Everything. Options and the overlay live outside the repo |
| Fork it and change it | Edit `crew/` (bash, board page) and `app/crates` (Rust) | Days, with a cargo build per Rust change | Only what you merge |
| Take only the idea | Copy `crew/bin/crew-spec`, `crew-worktree` or `crew-diff`, or write an [adapter](../docs/adapters.md) | Minutes | Nothing |

Most people stop at "Configure it".

## Use it as it is

1. Clone to the checkout you will keep, then preview:

   ```sh
   git clone https://github.com/rickykoter/seamux ~/code/seamux
   cd ~/code/seamux && ./install.sh --dry-run --main-repo "$HOME/code/<repo>"
   ```

2. Run the same command without `--dry-run`. With no `~/.local/bin/seamux` yet
   and the toolchain present, it builds the app first. Without the toolchain it
   skips crew and bosun with a reason and installs the rest. Then
   `./install.sh --app` builds `~/Applications/Regatta.app` and links the CLI.
   Ask before you run `--app` on a machine that already has the app: it
   restarts a running one.
3. Pass the integration flags the person chose (all optional):
   `--with-jira=yourco.atlassian.net`, `--with-shortcut=<slug>`,
   `--with-github-issues`, `--with-beads`,
   `--with-observability=datadog|splunk|grafana`.
4. `crew apply` ran inside `install.sh` (skip it with `--no-apply`). It copies
   the plugin to `~/.config/cmux/crew`, links the commands into `~/.local/bin`,
   renders `integrations.json` from the options, and sets the status line and
   the two phone-push flags in `~/.claude/settings.json` only where absent.
5. Tell the person to open the app, press Option-Space, and start a new Claude
   session. Running sessions keep their old hooks.

Check it:

```sh
./install.sh --check     # plugins, the app, drift in the crew tree
crew doctor              # exits non-zero on a problem; ends "all good"
crew status              # inside an app pane: "hooks: live"
```

Expect `crew doctor` to end `all good`. Its **bosun** lines and a missing
`SEAMUX_WORKSPACE_ID` outside an app pane are warnings, not failures. Pass the
bosun lines to the person.

## Fit it to your repo

| Setting | Where | Default | Change it when |
|---|---|---|---|
| `jira_site` | plugin option (`/plugin`, `claude plugin configure crew@seamux`, or `--with-jira=SITE`) | blank, off | You use Jira. Needs `acli` logged in; doctor checks it |
| `shortcut_workspace` | plugin option | blank, off | You use Shortcut. Makes `sc-1234` in chat replies a link |
| `github_issues` | plugin option | false | You want issue chips (uses `gh`) |
| `beads` | plugin option | false | Your branches start with a Beads id. Needs `bd`; without it Beads is skipped |
| `observability_stack` | plugin option | `none` | Plans should read `datadog`, `splunk` or `grafana`. Keys come from the environment. A repo can use `.seamux/observability.json` instead |
| `sweep_dormant_days` | plugin option | 5 | You want `crew-sweep` to flag idle workspaces sooner or later |
| `main_repo` | plugin option or `--main-repo` | one git repo under `~/code`, else a placeholder | Your worktrees come from another repo. Re-run `crew apply` |
| `config.json` (`billing`, `monthBudget`) | `~/.config/cmux/crew-local/` | subscription | You pay per token |
| `crew-spec` | same folder, executable | the stack detector | Your tests need a harness |
| `ccusage-pricing.json` | same folder | none | ccusage has a wrong or missing price |
| `CREW_CODE_ROOT`, `CREW_BRANCH_PREFIX`, `CREW_WORKTREES`, `CREW_REMOTE` | environment | `~/code`, `dev/`, `<repo>.worktrees`, on | Your layout or branch naming differs; `CREW_REMOTE=0` skips Remote Control |
| `CREW_INTENT_PORT` | environment | 7345 | Another process holds the port |
| `CREW_GH_INTERVAL`, `CREW_JIRA_INTERVAL` | environment | 300 and 900 seconds | Chips lag too much, or you hit API limits |
| `integrations.json` `typesafe` | `~/.config/cmux/crew/` | on only if a key exists | You want TypeSafe off with the key in place: `{"typesafe": {"enabled": false}}` |

`seamux options` renders the options into `~/.config/cmux/crew/integrations.json`
at each session start and during `crew apply`. That file is yours: no sync
touches it. Put no tokens in it or in the repo.

**Billing mode.** The overlay lives in `~/.config/cmux/crew-local/`, a sibling
of the crew tree so `crew apply` never moves it. Its full story is in
[Machine-local overlay (crew)](../ADOPTING.md#machine-local-overlay-crew); do
not copy it here. For per-token billing:

```json
{ "billing": "usage", "monthBudget": 3500 }
```

Save that as `~/.config/cmux/crew-local/config.json`. `CREW_BILLING` and
`CREW_MONTH_BUDGET` override it for one run. `crew doctor` prints which mode is
in force. A file that does not parse fails doctor, and billing falls back to
subscription.

**A test harness.** `crew-spec` runs `npm test` (needs a `test` script),
`pytest` (pyproject.toml, pytest.ini or setup.cfg), `cargo test` or
`go test ./...`, and passes its arguments on. An executable at
`~/.config/cmux/crew-local/crew-spec` replaces all of it, even for `--help`:

```sh
mkdir -p ~/.config/cmux/crew-local
printf '#!/usr/bin/env bash\nexec make test "$@"\n' > ~/.config/cmux/crew-local/crew-spec
chmod +x ~/.config/cmux/crew-local/crew-spec
```

**Another orchestrator's background work.** Copy
`~/.config/cmux/crew/adapters/template` to `~/.config/seamux/adapters/<name>`
and follow [the adapter guide](../docs/adapters.md).

**Remote Control.** `crew-worktree` sessions start with
`--remote-control "<repo>/<branch>"`, so claude.ai and the phone app can steer
them. It needs a claude.ai login and is skipped in sandboxed workspaces. Opt
out with `CREW_REMOTE=0`. The README's Remote Control section has the limits.

## Make your own copy

Where the code lives:

| Path | What | How an edit goes live |
|---|---|---|
| `crew/bin/` | `crew`, `crew-worktree`, `crew-diff`, `crew-spec`, `crew-sandbox`, `crew-reclaim`, `crew-code` (bash) | `crew apply` copies it to `~/.config/cmux/crew` |
| `crew/hooks/` | `hooks.json` and `seamux-hook.sh`, which hand each event to `seamux crew-hook` | `/reload-plugins`, then a new session. Hooks bind at session start |
| `crew/board/` | the board page (`board.html`, `render.js`, `intent.js`) and `board_probe.mjs` | `crew apply`, then `crew doctor`, which says if the intent server runs old code |
| `app/crates/crew-*` | the Rust every crew tool runs as: hooks, sync, board server, options | `./install.sh --app`. Not live from the checkout |
| `crew/adapters/` | run adapters (template, lookout, explore, scout) | `crew apply` |

Never edit `~/.config/cmux/crew` in place. `crew doctor` reports it as drift,
and the next `crew apply` moves it aside (it keeps the newest 5 backups, or
`CREW_KEEP_BACKUPS`). To try an app change before it merges, use
`./install.sh --app --from <worktree or commit>`. Ask the person first: it
installs that build and restarts the running app.

Replace what is specific to the original author or their stack:

- `plugin.json` names the author, the `rickykoter` homepage and repository, and
  the `seamux` marketplace. `install.sh` has `GITHUB_REPO` and the marketplace
  name too. Change them only in a fork you publish. Leave the `cmux`-named
  paths (`~/.config/cmux/crew`, `crew-local`, `~/.cache/cmux-crew`) alone: the
  app, doctor and the probes all use them.
- `crew-worktree` assumes `~/code`, a `dev/` branch prefix, `<repo>.worktrees`,
  and a Node repo with husky: it copies `.husky/_` and symlinks `node_modules`
  from the primary checkout. Its Rust twin is
  `app/crates/crew-core/src/worktree.rs`. Change both together.
- The `CREW_MONOLITH` variable and `__MAIN_REPO__` placeholder assume one main
  repo. The five baked files (`crew`, `crew-worktree`, `crew-sandbox`,
  `crew-reclaim`, `crew-digest`) are compared with the path swapped back, so
  keep the placeholder spelled in two halves where `bin/crew` compares it.
- `crew-sandbox base` builds `crew/monolith-base:latest` for a Ruby monolith:
  asdf, `bundle install`, `docker-compose-dev.yml`, rubygems in the network
  policy. Rewrite `cmd_base` for your stack, or set `CREW_SBX_TEMPLATE`.
- `crew-code` and doctor expect the VS Code CLI and the Peacock extension,
  and doctor warns when `~/code` is not a trusted folder.
- The TypeSafe service (`api.typesafe.ai`) is a third party's. Without a key it
  is off and nothing changes.
- Ticket keys are generic (letters, a dash, digits), so `PROJ-961` in the docs
  is only an example.

Do not break these, because other pieces read them: the hook event names in
`hooks.json` (each must be a `seamux crew-hook` event), the keys in
`integrations.json` (`jira`, `shortcut`, `github_issues`, `beads`,
`observability`, `sweep`, `typesafe`, `managedBy`), the tool names `crew doctor`
requires of the `seamux` CLI, and the pane files under `~/.cache/cmux-crew`.
bosun, lookout and deep-plan's go chip run through the same CLI and files.

Run what your change touches (from [CLAUDE.md](../CLAUDE.md)):

```sh
python3 tools/probes.py --changed        # recipes matched to your files
node crew/board/board_probe.mjs          # the board's render path and server
python3 crew/tools/family_sync_probe.py
python3 crew/tools/install_probe.py      # crew apply, uninstall, doctor
cargo test --manifest-path app/Cargo.toml --workspace
```

The crew probes build `seamux` from your checkout, or use `SEAMUX_BIN`. Run
them with a throwaway `HOME`. crew has no skill, so the lint and eval rules do
not apply. Run `python3 tools/scrub_check.py` before any push. The project is
MIT licensed: keep [LICENSE](../LICENSE) with any copy.

## Check it works

```sh
crew doctor                     # ends "all good", or lists each failure
crew-spec --help                # names the stack it detects, or your overlay
crew-worktree --dry-run <name>  # in a repo's primary checkout: prints repo, trees, branch, base, path; changes nothing
```

To see crew refuse something, make the overlay script non-executable:

```sh
chmod -x ~/.config/cmux/crew-local/crew-spec && crew doctor
```

Doctor prints `crew-local/crew-spec is not executable` and fails, because the
override would otherwise be ignored in silence. Likewise `crew apply` with no
`~/.local/bin/seamux` stops with `nothing changed` instead of replacing a
working tree with one that does nothing.

## Pitfalls

- `--main-repo` must be expanded by the shell. A literal `$HOME/...` is baked
  as those characters. Use `"$HOME/code/<repo>"`.
- A dry run cannot prove the main-repo bake. After a real apply, check that
  `grep -rl __MAIN_REPO__ ~/.config/cmux/crew` finds nothing.
- Hooks bind when a session starts. An older session fails silently. Use
  `crew status`, `crew adopt` (one back-fill), then `crew-resume` to restart it.
- `crew apply` with the crew plugin not enabled writes no hooks and says so.
  Run `claude plugin enable crew@seamux`, then apply again.
- The board goes stale with the app closed. Only the Stop hook reconciles.
  `crew doctor` says whether the app is running.
- Doctor fails when no destructive-command guard is wired. Keep bash-guard
  installed, or pass `--no-guard` knowingly.
- A folder marketplace follows the folder. Installing from a worktree breaks
  the plugins when it is removed.
- `crew-sandbox --claude=link` copies your login out of the Keychain into a
  plaintext file (mode 600). Prefer `isolated` unless the person agrees.
- `crew uninstall` keeps the sandbox registry; `crew-sandbox rm` clears it.

## Related

- [crew README](README.md) and the [board README](board/README.md)
- [Adopting regatta](../ADOPTING.md), including
  [Machine-local overlay (crew)](../ADOPTING.md#machine-local-overlay-crew)
- [docs/SYNCING.md](../docs/SYNCING.md): who owns which path, and the traps
- [docs/adapters.md](../docs/adapters.md) and [docs/RUNS.md](../docs/RUNS.md)
- Plugins crew leans on: deep-plan (a declared dependency), bash-guard (doctor
  requires it), lookout (`crew-diff`). bosun installs with crew.
