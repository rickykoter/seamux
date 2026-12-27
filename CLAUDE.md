# regatta (the seamux repo)

**Setting up or updating regatta for someone?** Follow
[README.md → Install or update with an agent](README.md#install-or-update-with-an-agent).
In short: install from the checkout the person will keep (never a git
worktree), ask them which plugins and integrations they want instead of
guessing, preview with `./install.sh --dry-run`, verify with
`./install.sh --check` and `crew doctor`, and leave slash commands
(`/plugin`, `/reload-plugins`) to them.

**Changing regatta itself?**

- Each plugin is a folder: `deep-plan/`, `restack/`, `crew/`, `bash-guard/`,
  `lookout/`, `humanize/`, `chartroom/`, `spyglass/`, `seamux-mods/`. Start with its `SKILL.md` or `README.md` (bash-guard is
  only `hooks/`); deep-plan and restack also have a `DEVELOPING.md`. A
  skill's detail lives in `references/` beside its SKILL.md, each file linked
  straight from it; `python3 tools/skill_lint.py` holds every skill to
  Anthropic's authoring rules (ADR 0019), and CI runs it.
- The plugins run from this checkout, so an edit is live after
  `/reload-plugins`. crew is the exception: `crew apply` copies it to
  `~/.config/cmux/crew` (see `docs/SYNCING.md`).
- Tests: `node deep-plan/probe.mjs`, `node restack/probe.mjs`,
  `node crew/board/board_probe.mjs`, `python3 crew/tools/family_sync_probe.py`,
  `claude plugin test seamux-mods`, `python3 tools/skill_lint_probe.py`,
  `python3 tools/skill_evals_probe.py`, and for `app/`
  `cargo test --manifest-path app/Cargo.toml --workspace`,
  `cargo clippy --manifest-path app/Cargo.toml --workspace --all-targets -- -D warnings` and
  `cd app && npm ci && npm run build`. `.seamux/verify.json` holds each as a
  recipe matched to the files it tests, so `deep-plan check run` picks them.
- Before opening a PR, on a Mac: `python3 tools/probes.py --changed --all`
  must pass. It runs every probe, cargo test and clippy recipe that covers the
  files changed. CI runs the macOS jobs (`app`, `probes (macos-latest)`) only
  on main, so on a PR nothing else runs the Rust suite. If main goes red after
  a merge, fix that first. No Mac at hand: `gh workflow run probes.yml --ref <branch>`.
- `python3 tools/probes.py` runs the quick probes side by side (about 4
  minutes on a busy laptop, where one after another takes over 35);
  `--changed` runs only the ones whose files your branch touched, and words
  pick by recipe id. It runs each section of the deep-plan, restack, lookout
  and chartroom probes as a job of its own, and builds seamux once for the
  crew probes. Those probes also run alone (`node deep-plan/probe.mjs`), side
  by side, and take `--only <word>`; each section stands alone, so a new one
  must not lean on another's state. CI splits the jobs with `--shard K/N` by
  `tools/probe_times.json`; when a probe's time moves a lot, refresh it
  from the macOS parts' `probe-times-*` CI artifacts. A probe never reaches the network or the person's app:
  mocks on 127.0.0.1, a throwaway HOME, and no pane.
- `app/` is the regatta app (Tauri: Rust in `app/crates`, Vite + TypeScript
  pages in `app/ui`). Unlike the plugins it is not live from the checkout:
  `./install.sh --app` builds it and copies the bundle to `~/Applications`.
  To try an app change before it merges, `./install.sh --app --from <worktree
  or commit>` installs that build and restarts the app; `--app` alone from
  the kept checkout goes back. The never-a-worktree rule is for the plugins.
- A change to a skill's text is held to its eval baseline:
  `python3 tools/skill_evals.py compare <plugin> --model opus --model haiku`
  (the `evals-<plugin>` recipes; real model spend, so name them on purpose).
  Re-record with `record` only when a change is meant to move the scores,
  and say so in the PR. `compare ... --arms` also runs each case without
  the skill and reports the delta, holding nothing (about twice the spend);
  `audit <plugin>` runs no model and names cases that can't fail.
- Type-check seamux-mods after changing it: copy
  `~/.claude/plugins/cache/seamux/seamux-mods/<version>/.claude-plugin/types`
  to `seamux-mods/.claude-plugin/types` (git ignores the copy), then
  `npx -y -p typescript@5 tsc -p seamux-mods`. The plugin tests do not
  type-check.
- bash-guard refuses any Bash command containing `--no-verify` or a signing
  bypass, even inside a heredoc or script, and even a commit message that
  only names the flag. Don't route around it: let a
  commit's hooks run, including a commit the code itself makes.
- `python3 tools/scrub_check.py` must pass before any push; CI runs it first.
- Prose a skill has Claude write for people (deep-plan spec text, lookout
  replies and its reviewer brief's Writing section) goes through the
  `humanize` skill or follows its rules. It never touches ids, citations,
  quiz options or the brief's schema. The skill is the `humanize/` plugin.
  Deterministic text (the board's news, the news hook) is not model-written
  and stays out of it.
- Architecture decisions live in `docs/adr/`.
