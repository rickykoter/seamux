# Adopting deep-plan

> In short: deep-plan makes the agent plan a change as a reviewable page, pass a
> short quiz, and then edit only the increment a person has authorized, with
> `done` refused until the increment's checks pass. It needs Claude Code and
> `node`. The smallest adoption is the plugin as it ships, plus one reviewed
> `.seamux/verify.json` so increments have checks to run. Everything else
> (policy, scenarios, families, shared state) is opt-in and can wait.

Want to build your own equivalent from scratch instead of taking this one?
[ADAPTING.md](ADAPTING.md) is a stage-by-stage recipe for that, written with one
machine's decisions filled in. This file is for taking the plugin itself.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) and [SKILL.md](SKILL.md) before anything else.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree. The plugin
   runs from the folder you install from.
4. Never push, publish or commit for them. Recipes, policy and lessons are
   files the person reviews and commits.
5. Keep a list of every file and setting you changed, and say so at the end.

The root guide has the rest: [Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

1. **Which parts do you want?** The gate and plan pages alone, or also checks,
   shipping, sealed scenarios, families and shared state? Answers pick a row in
   the table below. Leave anything they do not ask for off.
2. **What proves a change in your repo?** Test, build, e2e, CI on GitHub? Is
   `gh` logged in? This decides the recipes in `.seamux/verify.json` and whether
   a `ci` check or a pack (`node-web`, `github-actions`) fits.
3. **Who merges, and how much may run alone?** If a person merges everything,
   write no policy. If some paths (docs, say) may merge on green checks, you
   write `.seamux/policy.json`, and shipping reads it.
4. **Where do your ADRs live?** Folder, file naming, Nygard or MADR or your own
   template. This sets `.seamux/adr.json`. A wrong numbering pattern writes a
   second ADR 1 beside the real one.
5. **One person, a team, or cloud sessions?** A team commits `.seamux/` files. Cloud
   sessions need `deep-plan install-repo`. Sharing a plan's state means pushing
   its quiz answers to a remote, so ask who can read that remote.
6. **Do you want sealed scenarios?** A separate model writes and judges
   walk-throughs of your running app. It spends real tokens and needs a way to
   start the app headless. If the answer is no, skip it entirely.

## Pick how much to take

| level | what it means here | effort | what you keep getting from upstream |
|---|---|---|---|
| Use as is | install the plugin, run it on a real change | minutes | every update, by `git pull` in the kept checkout |
| Configure for your repo | add `.seamux/verify.json`, optionally `adr.json`, `policy.json`, `scenarios.json`, a pack | an hour for recipes | updates; your files live in your repo, not the plugin |
| Fork and change | edit the engine, hooks, floors, skill text in your own copy | days, plus eval and probe upkeep | only what you merge by hand |
| Take only the idea | build your own with [ADAPTING.md](ADAPTING.md) | a project | nothing |

## Use it as it is

1. Clone to the checkout you will keep and install only deep-plan:

   ```sh
   git clone https://github.com/rickykoter/seamux ~/code/seamux
   cd ~/code/seamux
   ./install.sh --dry-run --no-crew --no-restack --no-guard --no-lookout --no-humanize --no-chartroom --no-bosun
   ```

   Read the plan it prints, then run the same command without `--dry-run`.
   Plain `./install.sh` installs the other plugins too (add `--mods` for
   seamux-mods). It runs `deep-plan setup`, which fetches a pinned mermaid bundle
   (network) and puts `deep-plan` on your PATH. Details:
   [Install](../README.md#install).
2. Ask the person to start a new Claude Code session. Hooks load at session
   start. Slash commands such as `/reload-plugins` are theirs to type.
3. In the repo, draft check recipes from what it already runs, then review them:

   ```sh
   deep-plan verify init            # a dry run
   deep-plan verify init --write    # writes drafts, never over an existing file
   ```

   Walk every TODO with the person using [verify/setup-prompt.md](verify/setup-prompt.md).
   They commit `.seamux/verify.json`, not you.
4. Ask Claude for a "deep plan" of a small real change. It should challenge the
   goal, ask about forks, render a page, and wait for the quiz and your `go`.

Check it: `deep-plan doctor` prints the host and the engine copy. Then
`deep-plan status` lists tracked plans, and a rendered, ungraded plan shows
`GATE SHUT`.

## Fit it to your repo

| setting or file | where | default | change it when |
|---|---|---|---|
| check recipes | `.seamux/verify.json` (nearest ancestor wins in a monorepo; [format](references/checks.md#recipe-format)) | none: render refuses an increment with no checks unless it has a written `waiver` | always; this is the main knob |
| land recipes | same file, `"kind": "land"` ([checks.md](references/checks.md#land-recipes)) | none | a merge should deploy or verify something |
| ADR style | `.seamux/adr.json`: `template`, `dir`, `filePattern`, `numberScan` | Nygard, nearest ADR folder else `docs/adr`, `{nnnn}-{kebab}.md` | your ADRs are named or numbered differently |
| policy | `.seamux/policy.json` ([policy.md](references/policy.md)) | no file: pre-policy behavior, every path `auto-go` | you want `ship` to open or merge PRs, or to require scenarios |
| scenarios harness | `.seamux/scenarios.json`: `harness`, `harnesses`, `style`, `writer`, `judge`, `threshold` | none; judge default sonnet, writer opus, threshold 0.8 | you use sealed scenarios |
| lessons | `.seamux/lessons.md`, written only by `deep-plan retro`, at most 30 rules | absent | commit it so every session hears it at start |
| packs | `deep-plan pack list`, `add`, `check`, `update`, `remove`; stamps in `.seamux/packs.json` | none added | a stack matches `node-web` or `github-actions` |
| state sharing | a spec's `share`; `SEAMUX_STATE_REMOTE`, `SEAMUX_STATE_PREFIX`, `SEAMUX_STATE_SYNC` (`transitions`, `manual`, `off`) | off; branch `seamux-state/<slug>` on `origin` | two machines or a cloud sandbox work one plan |
| host | `SEAMUX_HOST=seamux\|desktop\|terminal\|remote` | detected; `deep-plan doctor` says how | it picks the wrong host |
| cloud sessions | `deep-plan install-repo` in the repo, then commit `.claude/` | not installed | the repo is used from claude.ai/code |

Where state lives (all under `~/.claude`, or the repo's `.seamux/state/` on the
remote host): plan state `deep-plan/state/<slug>.json`, quiz answer key and
archived spec `deep-plan/keys/`, rendered pages and `<slug>.quiz.txt` in
`plans/`, sealed scenarios `deep-plan/sealed/`. Keep keys out of the building
agent's reach: the gate refuses reads there.

Families and shared state: the rollout steps are in
[Adopting regatta, step 4](../ADOPTING.md#4-families-parallel-workstreams) and
[step 5](../ADOPTING.md#5-shared-plan-state). The behavior is in
[families.md](references/families.md) and [sharing.md](references/sharing.md#state-branches).
Each family member needs its own worktree.

Worked examples:

- **Test and build recipes for a Node repo.** `deep-plan pack add node-web`
  merges recipes, a land recipe, a scenarios harness, a policy draft and a
  Playwright MCP entry. Run `deep-plan pack show node-web` first, then review
  every file it wrote (`.seamux/*`, `.mcp.json`, `.claude/skills`).
- **ADRs named `adr_013_snake_case.md`.** In `.seamux/adr.json` set
  `"filePattern": "adr_{nnn}_{snake}.md"` and a `numberScan` with one capture
  group, such as `"^adr_(\\d{3})_.+\\.md$"`. Render and `adr apply` warn when the
  scan misses files in the folder.
- **Docs merge alone, everything else is yours.** `{"default": "supervised",
  "paths": [{"match": ["docs/**", "*.md"], "level": "auto-merge"}]}`, then
  `deep-plan policy check` and `deep-plan policy show docs/x.md src/y.ts`.

## Make your own copy

Fork the repo, or copy these folders: `deep-plan/` (the engine is
self-contained, it imports nothing outside the folder), plus for the probe
`tools/probe_sections.mjs`, `lookout/lib/host.mjs` and `lookout/tools/fake-gh`.
Keep [LICENSE](../LICENSE) (MIT) with any copy.

**Replace what is the original author's:**

- `.claude-plugin/plugin.json` (author, homepage, repository) and the root
  `.claude-plugin/marketplace.json`.
- `packs/seamux/`: this repo's own recipes, harness and policy. Do not add it to
  yours; write your own pack or `.seamux/` files.
- This repo's `.seamux/` files and `.seamux/lessons.md` (28 rules about this
  codebase). Start your lessons empty.
- Names: `seamux-state/` branches, `SEAMUX_*` variables, the `.seamux/` folder,
  `~/.local/bin/seamux`. They stay `seamux` while the rename is pending (ADR
  0133). lookout and restack read `.seamux/` too, so rename all or none.
- House floors: at most 120 words a paragraph and `ceil(words/900)` diagrams,
  `PARA_CEILING` in `deep_plan.mjs`. They came from the author's own plans.
- Wording in SKILL.md and the pages that names the regatta app, the Dock, the crew
  board and TypeSafe. Optional integrations: `seamux typesafe` (evidence
  judging; without it only path and line checks run), `acli` (Jira intake),
  `bd` (Beads intake), the app's watch pane.
- `evals/baseline/*.json` are scores for the author's skill text. Re-record
  after you change the text.

**Safe to change:** SKILL.md and references wording, the floors, recipe and ADR
defaults, packs, `verify/templates`, page styling.

**Others depend on these, do not break them:** the gate's refusal text opens
`deep-plan gate [<slug>]: ` (seamux-mods and the probe match it). `status --json`
rows feed the board and the app. `lib/host.mjs` has twins in lookout and
restack that probes compare. Both are listed under
[Integration seams in DEVELOPING.md](DEVELOPING.md#integration-seams-change-these-and-the-board-breaks).
The gate hooks must still exit 2 on a refusal and fail open on garbage input.

**How an edit goes live.** An installed folder-marketplace plugin runs from the
checkout, so run `/reload-plugins` (the person types it). A change to
`hooks/` needs a new session to be sure.

**Test it:**

```sh
HOME=$(mktemp -d) DEEP_PLAN_VENDOR_DIR=<dir holding mermaid.min.js> node deep-plan/probe.mjs --only gate
python3 tools/skill_lint.py
claude plugin validate deep-plan
```

The probe runs 82 sections in throwaway state, no network, no pane. It needs
the pinned `mermaid.min.js` (`deep-plan setup` fetches it into
`~/.claude/deep-plan/vendor`, or point `DEEP_PLAN_VENDOR_DIR` at a copy).
`--only <word>` runs the sections whose name contains it, `--serial` runs one
process. Run the whole probe before you call a change done. Skill text edits are
held to `tools/skill_lint.py` and the eval baseline:
`python3 tools/skill_evals.py compare deep-plan --model opus --model haiku`
(real model spend). See [DEVELOPING.md](DEVELOPING.md) and the root
[CLAUDE.md](../CLAUDE.md) for the rest.

## Check it works

```sh
deep-plan doctor            # host: ..., engine: <your checkout>/deep-plan (0.3.0)
deep-plan status            # a rendered, ungraded plan: GATE SHUT
deep-plan policy check      # ".seamux/policy.json is valid", or the reason it is not
deep-plan pack check        # "no drift" after a pack add
deep-plan install-repo --check   # only if you installed into a repo for cloud sessions
```

To watch it refuse, render a plan and try an edit before the quiz passes. In a
scratch repo, `deep-plan render <spec.json> --root <repo>` on
[examples/example.spec.json](examples/example.spec.json) (edit its paths to
files your repo has, and cite each in a verifiedFact) leaves the plan in
review. Then pipe a Write payload to the gate:

```sh
echo '{"tool_name":"Write","tool_input":{"file_path":"<repo>/app/x.rb","content":"x"},"cwd":"<repo>"}' | bash deep-plan/hooks/gate.sh; echo $?
```

You should see `deep-plan gate [<slug>]: Alignment check not taken...` and exit
2. A spec that plans a file it never cites is refused at render with
`files planned but not read`. Use a throwaway `HOME` for all of it.

## Pitfalls

- Render without `--root` from outside the target worktree can infer a wrong
  root, and the gate then guards nothing. Always pass `--root`; `deep-plan status`
  prints the root it uses.
- The gate fails open on a bad root and on unreadable input, and its Bash
  write detection is a heuristic. It is a seatbelt for an agent, not a sandbox.
- A policy is read from the base branch (`origin/<base>`), never the worktree.
  Your first policy takes effect after it merges, and an unreadable one means
  supervised.
- No policy file means every path counts as `auto-go`. Write a `supervised`
  default if you want the opposite. A branch that changes `.seamux/` is capped
  at `auto-pr` by ship.
- `pack add` writes shell commands your repo will run. A pack from a git URL is
  someone else's code: `pack show` it first. Its policy draft is a draft.
- A shared plan's branch carries the quiz answers. Exempt `seamux-state/*` from
  branch protection or set `share.prefix`. A cloud sandbox needs the Claude
  GitHub App on the repo to push.
- In a repo that ignores `.seamux`, the files resolve to the main checkout (ADR
  0068). `deep-plan seamux consolidate` shows which worktree copies differ, and
  `--export` / `--import` carry them to a teammate.
- A scenarios check judges HEAD in a throwaway worktree: commit first. It
  spends tokens, needs `claude` logged in, and the judge's score is not a test.
- Inside a session, `find` or `grep` over deep-plan's state folder is refused
  (it holds the sealed scenarios). Use `deep-plan search <words>`.
- `hooks/hooks.json` is the truth for the gate's matcher (it also covers `Read|Grep|Glob`
  for the sealed scenarios); SKILL.md's prose names fewer tools.
- Copying only `deep-plan/` leaves its probe unable to run (it imports the
  lookout twin and `tools/probe_sections.mjs`).
- `lessons.md` holds at most 30 rules; render is refused above that until
  `deep-plan retro <slug> retire L<n> "<why>"` or a merge.

## Related

- [README.md](README.md), [SKILL.md](SKILL.md), [DEVELOPING.md](DEVELOPING.md), [ADAPTING.md](ADAPTING.md)
- References: [checks](references/checks.md), [policy](references/policy.md),
  [packs](references/packs.md), [scenarios](references/scenarios.md),
  [families](references/families.md), [sharing](references/sharing.md),
  [adrs-contracts-risks](references/adrs-contracts-risks.md),
  [troubleshooting](references/troubleshooting.md)
- The scout skill: `deep-plan:scout`, a read-only Workflow in
  [workflows/scout.js](workflows/scout.js). It takes
  `{questions: [{id, claim, kind: fact|contract|hypothesis, falsify}], root}`
  and returns spec-shaped facts, risks and contract reach; it needs the
  Workflow or Agent tool and edits nothing.
- Facts can be checked on your own Ollama model first, off by default:
  [local-scout](references/local-scout.md).
- Other plugins it uses: [lookout](../lookout/README.md) for review checks and
  `deep-plan diff`, [humanize](../humanize/SKILL.md) over spec prose,
  [bash-guard](../bash-guard) holding an agent's `gh pr merge`, seamux-mods for the
  in-terminal plan pane.
- [Adopting regatta](../ADOPTING.md)
