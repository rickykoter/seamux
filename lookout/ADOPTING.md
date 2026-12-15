# Adopting lookout

> In short: lookout puts a diff on a page beside your terminal, ranks the
> files by risk, and has a fresh reviewer agent file findings under their
> lines. Only a person closes a finding, and `lookout gate` is the verdict.
> It needs Claude Code and `node`. The smallest adoption is the plugin as it
> ships: no config file, no account.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) and [SKILL.md](SKILL.md) before you run anything.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree. The plugin
   runs from that folder and breaks when it is removed.
4. Never push, publish or commit for them. Leave slash commands
   (`/plugin`, `/reload-plugins`) to them.
5. Keep a list of every file you created or changed, and say so at the end.

Whole-repo rules: [Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

1. **Which agent harness do they use?** Claude Code gets the `/lookout` skill,
   the hooks and the panel workflow. Another harness or a CI job can still run
   the CLI and feed findings in: skip step 2 of "Use it as it is" and read
   [Feed findings from another model](#feed-findings-from-another-model).
2. **Is there a TypeSafe key, and may file paths go to it?** TypeSafe adds one
   risk score per file. It needs a key and the `seamux` CLI. Without them
   lookout ranks on plain signals and the page says so. Only paths and line
   counts are sent unless the repo sets `sendContent`. If they say no, use
   `--no-jev`.
3. **Who closes findings?** Default: only the person, on the page.
   `--agent-may-close` lets the agent close its own, so the gate certifies
   itself. Never pick it for them. Ask and record the answer.
4. **One reviewer or the panel?** The panel is a lead, three finders and a
   skeptic per serious finding, at several times the tokens.
5. **May lookout read and post to GitHub?** Reading a PR needs `gh` signed in.
   Posting findings happens only when they ask, item by item.
6. **Cloud sessions, and contract files?** Cloud: `lookout install-repo` puts a
   copy in `.claude/` and they commit it. Contracts: list globs for schemas,
   protos or migrations the built-in rules miss.

## Pick how much to take

| Choice | For lookout | You keep getting from upstream |
|---|---|---|
| Use it as it is | Install the plugin. No repo files. Reviews go to `~/.claude/plans/reviews`. | Everything, by `git pull` and `/reload-plugins`. |
| Configure it | Add `.seamux/lookout.json` (and maybe `.seamux/prs.json`) and commit it. | Everything. Config is read, never overwritten. |
| Fork it | Edit the rubric, risk table, panel model or page. You own the probes and baselines. | Only what you merge by hand. |
| Take the idea | Keep three rules in your own tool: a fresh reviewer, a finding quotes the code on its line, only a person closes it. | Nothing. The rules are in [`lib/findings.mjs`](lib/findings.mjs). |

## Use it as it is

1. Clone to the checkout they will keep, for example `~/code/seamux`. Check that
   `node --version` and `claude --version` work.
2. Install. `./install.sh` always adds deep-plan, and crew on a Mac with the
   app. For lookout and little else, preview first, then run it:

   ```sh
   cd ~/code/seamux
   ./install.sh --dry-run --no-crew --no-restack --no-guard --no-humanize --no-chartroom
   ./install.sh --no-crew --no-restack --no-guard --no-humanize --no-chartroom
   ```

   For lookout alone, run what the installer runs, then the engine's setup:

   ```sh
   claude plugin marketplace add ~/code/seamux
   claude plugin install lookout@seamux
   node ~/code/seamux/lookout/lookout.mjs setup
   ```

   `setup` writes the engine pointer `~/.claude/lookout/engine.json` and a
   `~/.local/bin/lookout` shim, and checks highlight.js against its pin (the
   plugin ships a copy, so no download).
3. Ask the person to run `/reload-plugins`. If `~/.local/bin` is not on their
   PATH, tell them (`setup` warns).
4. To review a branch, ask Claude to "review this branch", or run `/lookout`.

Check it:

```sh
lookout engine          # "root" is your checkout's lookout/, "host" says where pages show
lookout list            # "no reviews yet (lookout open)" on a fresh machine
./install.sh --check    # lookout shows ok (plugins you left out show as missing)
```

## Fit it to your repo

| Setting | Where | Default | Change it when |
|---|---|---|---|
| `quiz` | `.seamux/lookout.json` | `false` | Each high-risk group should ask a question before its note shows. Never gates. |
| `reviewer` | same | `"agent"` | `"panel"` for every review here. |
| `contracts` | same | `[]` | A file other systems read by that the built-in rules miss (they cover `.proto`, GraphQL, OpenAPI, JSON Schema, migrations). Globs: `**`, `*`, `?`. |
| `edgeProviders` | same | `references`, `test-pair`, `shared-finding`, `same-dir`, `reviewer` | You want other grouping. The list replaces the default; keep `reviewer` or its links are stored but not drawn. |
| `sendContent` | same | `false` | You accept changed lines going to a non-loopback TypeSafe endpoint. |
| `gates` | `.seamux/prs.json` | a name pattern (approval, code owners, required review) | `lookout gh prs` should call other checks a gate. Names match whole, case-blind. |
| `--agent-may-close`, `--quiz`, `--reviewer agent\|panel` | `lookout open`, or a deep-plan spec's `review.*` | off, off, `agent` | The first two are fixed at creation; the reviewer may change on a re-open. |
| `--no-jev`, `--rescore`, `--plain` | `lookout open` | off | Skip TypeSafe, redo it, or skip highlighting. |
| `LOOKOUT_REVIEWS_DIR` | env | `~/.claude/plans/reviews` (cloud: `<repo>/.seamux/state/plans/reviews`) | You want a scratch or other store. |
| `LOOKOUT_GH`, `SEAMUX_HOST` | env | `gh`, detected | Another `gh`; force where pages open (`seamux`, `orca`, `desktop`, `terminal`, `remote`). |
| `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL` | env | none, `https://api.typesafe.ai` | You have a key or a loopback scorer. |

lookout reads `.seamux/lookout.json` from the repo being reviewed. A copy git
tracks in that worktree is read where it is; an untracked one resolves to the
main checkout's, with a warning when they differ.

**Example 1: own contracts, standing quiz.** Commit this as `.seamux/lookout.json`:

```json
{ "quiz": true, "contracts": ["api/**/*.yaml", "events/*.avsc", "db/changes/**"] }
```

New reviews quiz each high group, and a note on a contract file must cite the
line that makes each of its assumptions true.

**Example 2: the panel everywhere, no folder-based grouping.**

```json
{ "reviewer": "panel", "edgeProviders": ["references", "test-pair", "shared-finding", "reviewer"] }
```

Run it with the Workflow tool: name `lookout:review`, args
`{"reviews": ["<id>"], "ingest": "agent"}` (SKILL.md step 2). Tell the person
what its skeptics dropped and what they could not settle.

### Feed findings from another model

Any model that can read the repo can review. lookout prints the brief and
ingests the answer without caring who wrote it.

```sh
lookout open --base origin/main --no-open        # prints the id, e.g. myrepo-feature
lookout prompt myrepo-feature --reply            # the brief; give it to the model
lookout findings add myrepo-feature reply.json   # or "-" for stdin
lookout gate myrepo-feature; echo $?
```

The reply is one JSON object, `{findings, edges, notes}`. A bare array means
findings only, and `{"findings": []}` means nothing found. Each finding quotes
the code it rests on, within 10 lines of its `line`. `findings add` rejects a
quote that is not there, says why and keeps what it accepted. If it rejects
everything, the review is unchanged and the gate stays at 3. Send the output
back to the model and rerun.

Gate exit codes: 0 no blocker or major open; 1 one is open (an `addressed` one
still counts until a person closes it); 3 no review, or no reviewer has
reported; 4 the reviewer's assumptions wait on the claims check. For 4, give a
second fresh model `lookout prompt <id> --claims --reply` and pipe its answer
to `lookout claims add <id> -`. For a re-review after fixes, re-open, then
`lookout prompt <id> --round --reply`. `--json` works on `gate`.

The hooks (page comments reaching the agent at its next prompt, turn
snapshots) are Claude Code hooks. Elsewhere, read replies with `lookout
findings list <id> --json` and answer with `lookout reply`.

### The PR and cloud sessions

- **PR:** `lookout gh sync <id>` reads the PR, its threads and checks;
  `lookout gh status <id>` shows what it saw. `lookout gh post <id> f1 f3`
  posts findings as one GitHub review. Run it only when the person asks, for
  the items they named. It refuses an already posted item without `--again`.
- **Cloud:** from the repo root, `lookout install-repo`, then the person
  commits `.claude/`. `lookout install-repo --check` reports drift. A sandbox
  has no live page: `lookout export-artifact <id> --json` makes one, publishing
  it needs the person's yes each time, and `lookout pull <id> <rows>` brings
  comments back. Steps: [cloud sessions](../ADOPTING.md#3-cloud-sessions).

## Make your own copy

Fork the repo and keep [LICENSE](../LICENSE) (MIT) with any copy.

| Path | What |
|---|---|
| `lookout.mjs`, `bin/lookout` | the CLI and its launcher |
| `lib/prompt.mjs`, `findings.mjs`, `notes.mjs`, `claims.mjs` | the briefs; the rules for findings, notes, assumptions and the gate |
| `lib/score.mjs`, `group.mjs`, `contracts.mjs` | risk, grouping, contract files |
| `lib/typesafe.mjs`, `github.mjs`, `serve.mjs`, `install.mjs` | TypeSafe client, `gh` calls, page server, `install-repo` |
| `page/`, `hooks/`, `workflows/review.js` | the page, the hooks, the panel |
| `SKILL.md`, `evals/`, `bench/`, `tools/` | skill text and its evals, the reviewer bench, replay harness and fake `gh` |

**Specific to the original author or this repo. Replace or check:**

- `.claude-plugin/plugin.json` author, homepage and repository; the marketplace
  name `seamux` in [`../.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json) and `install.sh`.
- The names `seamux`, `.seamux/`, `refs/seamux/turns/`, `~/.claude/plans/reviews`
  and `~/.claude/lookout` (ADR 0133 renames them later). If you change one,
  change it in `hooks/`, `lib/store.mjs`, `lib/turns.mjs` and `lib/host.mjs`.
- The TypeSafe scorer in `lib/typesafe.mjs` (`seamux typesafe`, or
  `LOOKOUT_TYPESAFE_CLIENT`). Swap `clientCmd` and `ask` for your scorer, or
  leave it unconfigured.
- The risk table and test pattern in `lib/score.mjs` (`KINDS`, `TEST`: words like
  `intent`, `.seamux`, `probe.mjs`) and the `probe.mjs` rule in `lib/group.mjs`.
- The brief in `lib/prompt.mjs`: rubric, severities, the Writing section (no em
  dashes). `conventions()` reads bullets from `CLAUDE.md` or `AGENTS.md`.
- The panel's model: `const RUN = { model: 'sonnet', effort: 'medium' }` in `workflows/review.js`.
- `page/review.css` is held to the repo's theme by `tools/theme_sync.py`. Drop
  that check or run `python3 tools/theme_sync.py --check`.

**Safe to change:** rubric text, risk weights, grouping providers, page CSS and
JS, bench cases, config defaults.

**Do not break, other plugins read them:**

- Gate exit codes 0, 1, 3, 4 and `lookout gate --plan SLUG --inc N`: deep-plan's review check runs it.
- The `open` flags deep-plan passes (`--plan`, `--inc`, `--plan-map`, `--link`,
  `--agent-may-close`, `--quiz`, `--reviewer`) and the id `<slug>-inc<n>`.
- The store format and `<id>.lock`: `lib/store.mjs` and the app's
  `app/crates/crew-board/src/review.rs` take the same lock with the same
  timings (ADR 0004).
- Copies kept in step by probes: `lib/host.mjs` (with `resolveSeamux`) in
  deep-plan and restack, `lib/orca.mjs` in deep-plan and chartroom,
  `page/plan-map.js` from `shared/plan-map.js` (`tools/map_sync.py`).
- SKILL.md "Must hold": findings come from one fresh run, only the person closes
  one, never answer a quiz for them. `lib/findings.mjs` enforces the second.
  Relax a rule only on purpose, in code, skill text and evals together.

**How an edit goes live.** The plugin runs from your checkout: `/reload-plugins`.
The shim and the app follow the engine pointer, and only `lookout setup` moves
it (ADR 0093), so run it from the checkout you want. A repo that used
`install-repo` keeps its own copy: run it again.

**Run:**

```sh
node lookout/probe.mjs                      # about 30 s; --only <word> for one section
python3 tools/skill_lint.py && python3 tools/skill_lint_probe.py   # after SKILL.md or references/ edits
claude plugin validate lookout
python3 tools/skill_evals.py audit lookout  # no model spend
python3 tools/skill_evals.py compare lookout --model opus --model haiku   # real spend
node lookout/lookout.mjs bench compare      # real spend; after prompt.mjs or findings.mjs edits
```

Point the probe at a throwaway home, so it cannot touch yours:

```sh
T=$(mktemp -d)
HOME=$T/home XDG_CACHE_HOME=$T/cache CREW_DURABLE_DIR=$T/crew \
  LOOKOUT_PROBE_HLJS=$PWD/lookout/vendor/highlight.min.js node lookout/probe.mjs
```

A skill or brief edit is held to `evals/baseline/` and `bench/baseline.json`
([bench/README.md](bench/README.md)). Re-record only when a change is meant to
move the scores, and say so in the PR. `python3 tools/scrub_check.py` must pass
before a push to this repo.

## Check it works

In a scratch repo, with a scratch store:

```sh
export LOOKOUT_REVIEWS_DIR=$(mktemp -d)
git init -q -b main t && cd t && printf 'a\nreturn a+b;\n' > m.js && git add . && git commit -qm base
git checkout -qb feat && printf 'a\nreturn a-b;\n' > m.js && git commit -qam change
lookout open --no-open          # ends: next: brief ONE reviewer subagent with `lookout prompt t-feat`
lookout gate t-feat; echo $?    # "no verdict", exit 3: nobody has reviewed yet
echo '{"findings":[{"evidence":"return a*b;","file":"m.js","line":2,"severity":"major","summary":"x","failure_scenario":"y"}]}' > bad.json
lookout findings add t-feat bad.json    # rejected: the quote is not in m.js; exit 1
```

Change `a*b` to `a-b` in `bad.json` and it is accepted. `lookout gate t-feat`
then exits 1 (a major is open), and `lookout resolve t-feat f1` refuses with
"only the human closes a finding". The person resolves it on the page
(`lookout serve --url /review/t-feat` prints the link), and the gate passes.

## Pitfalls

- `lookout prompt` refuses once the tree has moved past the review. Re-open with the same target first.
- `--quiz` and `--agent-may-close` are fixed at creation. A re-open adds neither; open a new review with `--id`.
- `install.sh` always installs deep-plan beside lookout. Use the two `claude plugin` commands to avoid it.
- Only `lookout setup` moves the engine pointer. A run from another worktree uses that copy and warns; after moving your checkout, run `setup` again.
- No TypeSafe key means signals-only ranking. That is normal. A loopback `TYPESAFE_BASE_URL` counts as local, so hunk text may go to it without `sendContent`.
- The hooks run on every Claude Code prompt: they snapshot the working tree to `refs/seamux/turns/` (never a branch) and log the prompt's first 120 characters. They keep 50 turns per session and drop a session after 7 days. Tell the person.
- A finding anchored more than 10 lines from its quote is rejected. Anchor it at the line it is about.
- A smell above minor is refused, and so is `plan-drift` outside a plan review.
- An object with no `findings` key is rejected; write `"findings": []` for none.
- A page opened as a file is read-only. Comments need `lookout serve --url /review/<id>`.
- A multi-repo cloud session loads no repo hooks, so page comments do not reach the agent there.
- `lookout bench` and the evals call real models and cost money. Name them on purpose.

## Related

- [README.md](README.md): what lookout does, every command
- [SKILL.md](SKILL.md): the agent's side, including the panel and the claims check
- [references/page.md](references/page.md): keys and page behavior
- [bench/README.md](bench/README.md): measuring false findings
- [Adopting regatta](../ADOPTING.md): the whole-repo guide and cloud sessions
- [deep-plan](../deep-plan/README.md#checks-before-done): runs `lookout gate` as a check per increment
- ADRs: [0013 how deep-plan reaches lookout](../docs/adr/0013-lookout-is-a-sixth-seamux-plugin-deep-plan-reaches-it-only-t.md), [0089 the panel](../docs/adr/0089-a-panel-review-is-one-lead-three-dimension-finders-and-one-s.md), [0090 panel is opt-in](../docs/adr/0090-the-panel-is-opt-in-a-plan-s-review-reviewer-a-repo-s-seamux.md), [0093 the engine pointer](../docs/adr/0093-only-lookout-setup-moves-the-engine-pointer-any-other-run-wa.md)
