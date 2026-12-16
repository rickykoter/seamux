# Adopting restack

> In short: restack rebases a stack of branches onto a moved base, rebuilds
> the generated files that conflict instead of merging them, runs the checks
> CI would run, and stops before the push. It needs git, node and one file per
> repo, `.seamux/restack.json`, naming each generated file and the command that
> rebuilds it. The smallest adoption is the plugin plus that file in one repo.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) and [SKILL.md](SKILL.md) first.
   [references/config.md](references/config.md) lists every config field.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree. The plugin
   runs from that folder.
4. Never push, publish or commit for them. restack never pushes, and you must
   not run the force-push lines it prints. The config is theirs to review and
   commit.
5. Keep a list of every file and setting you changed, and say so at the end.

Root guide: [Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

1. **Which repo, and does it have stacked branches?** One PR per branch, each
   built on the last. A repo of single branches still gets the generated-file
   handling. This picks the repo you configure first.
2. **Which tracked files does a program write?** Schemas, API dumps, generated
   clients, lockfiles, a Rails `db/schema.rb`. If they do not know, you find
   them in "Worked example 1". Each one becomes an `artifacts` entry.
3. **What does CI run to regenerate or compare them?** Ask for the pipeline
   file. restack's commands must match CI; a paraphrase passes here and fails
   there.
4. **Does any rebuild need a container or a database?** Those get tier
   `expensive`: skipped during the walk, marked stale, rebuilt with `--deep`.
5. **Do they use Graphite (`gt`)?** If so restack hands the rebase to
   `gt restack`. If unsure, leave `stack.tool` at `auto`.
6. **Which branch is the base, and what is the remote called?** The default is
   what git reports as `origin/HEAD`. Name them in the config if there is none.

## Pick how much to take

| level | for restack | effort | from upstream |
|---|---|---|---|
| Use it as it is | Install the plugin, run `restack init`, fill in the blanks in one repo. No code changes. | 15 to 30 minutes a repo | every fix, live after `/reload-plugins` |
| Configure it | The same, plus `stack.branches`, tiers, checks, `push.command`, `judge`. Still no code changes. | about an hour for several artifacts | the same |
| Fork it | Edit `restack.mjs` and `lib/`, replace the author's identifiers, keep the probe green. | a day | nothing automatic; you merge upstream |
| Take the idea | Keep the rules, not the code: regenerate derived files, never hand-merge them, print push lines, refuse while stale. | your own tool's cost | none |

Most people want the second row, and neither of the first two needs a fork.

## Use it as it is

1. Preview, then install from the kept checkout:

   ```sh
   cd ~/code/seamux && ./install.sh --dry-run
   ```

   `./install.sh` installs every plugin. For restack and the always-installed
   deep-plan only, add `--no-crew --no-lookout --no-guard --no-humanize
   --no-chartroom --no-bosun`. To add just restack to an existing setup:

   ```sh
   claude plugin marketplace add ~/code/seamux
   claude plugin install restack@seamux
   ```

   Ask the person to run `/reload-plugins`. Leave slash commands to them.
2. For their own terminal (inside Claude, `restack` is already on the Bash
   tool's PATH), install the shim. It writes `~/.local/bin/restack` and the
   engine pointer `~/.claude/restack/engine.json`:

   ```sh
   restack setup
   ```

3. In the work repo, on a clean tree, write a starting config:

   ```sh
   restack init
   ```

   It detects Rails schemas, GraphQL dumps, protobuf and OpenAPI output and
   lockfiles, and leaves every regen command empty on purpose.
4. Fill the blanks ("Fit it to your repo"), then run `restack doctor`.
5. With a stack that is behind its base:

   ```sh
   restack plan
   restack run
   ```

   Exit 2 means a file a person wrote conflicts. Resolve it, `git add` it,
   `restack continue`. Then `restack verify`, `restack check`, `restack push`
   (it prints the lines; the person runs them).

To check: `restack doctor` prints the config path, the base ref, one line per
artifact with how many tracked files its globs match, and your checks, and
exits 0 with no problems. `claude plugin list` shows restack "Read from" the
checkout.

## Fit it to your repo

The config is `.seamux/restack.json` in the work repo. Commit it: "this repo
checks in a generated client" is a property of the repo.

| setting | default | change it when |
|---|---|---|
| `base` | what git reports as `origin/HEAD` | no `origin/HEAD`, or the stack sits on a release branch |
| `remote` | `origin` | the remote has another name |
| `artifacts[]`: `name`, `paths` (globs), `resolve`, `tier`, `regen`, `note`, `breaks` | none | always |
| `artifacts[].resolve` | `regen` if a command is set, else `take-base` | `take-base`, `take-branch`, `union` or `manual` for files with no generator |
| `artifacts[].tier` | `expensive` with a `regen`, else `cheap` | you timed it; do not pick for tidiness |
| `checks[]`: `name`, `run`, `tier`, `note` | none | one per CI step that compares against the base |
| `stack.tool` | `auto` | `git` to ignore Graphite, `graphite` to insist on it |
| `stack.branches` | discovered | `restack plan` lists fewer branches than your stack |
| `timeout` | 900 seconds per command | a slow generator |
| `rerere` | `true` | you want it off (it is set per git call, never in your git config) |
| `push.command` | pinned `--force-with-lease` lines | your team pushes another way; printed as `<command> <remote> <branch>` |
| `judge.enabled`, `judge.safeFloor` | on if a client exists; `0.5` | no TypeSafe client, or the guard asks too often |
| `RESTACK_CONFIG` (env) | unset | read one config for everything |

The loader refuses a glob of `*`, `**` or `**/*`, `resolve: "regen"` with no
command, an unknown `resolve` or `tier`, and a check with no `run`. A copy git
tracks on your branch wins; in a worktree with an untracked copy restack reads
the main checkout's
([ADR 0068](../docs/adr/0068-seamux-files-resolve-to-the-branch-when-tracked-else-the-main-checkout.md)).

### Worked example 1: find each generated file and write its entry

This is the method in [examples/setup-prompt.md](examples/setup-prompt.md),
which the person can paste into a session right after a rebase that hurt.

1. **Find candidates.** Read what `restack init` detected, the files that
   conflicted in the last rebase (`git diff ORIG_HEAD --stat`), and the CI steps
   named "generated", "up to date", "no diff" or "breaking".
2. **Keep only what a command wrote.** A file a person edits is source and stays
   out. A glob lets restack resolve a conflict without asking.
3. **Narrow the glob.** `restack doctor` shows how many tracked files it
   matches. Compare with what you expect.
4. **Copy the regen command from CI.** restack runs it with `sh -c` from the
   repo root. Keep a container wrapper unless the bare command works.
5. **Run it twice from a clean tree and time it.** After the second run
   `git status --porcelain` must be empty, or every restack looks stale.
6. **Tier it by the clock.** Seconds, no container or database: `cheap`.
   Otherwise `expensive`.
7. **No generator?** Use `take-base`, leave `regen` empty, and say in `note`
   what re-derives it (your migration, a dependency install). After doing that,
   `restack clear-stale --only <name>` clears its stale mark.

```json
{
  "base": "origin/main",
  "artifacts": [
    { "name": "grpc-clients", "paths": ["protobuf/**/*_pb.rb"],
      "resolve": "regen", "tier": "cheap", "regen": "cd protobuf && buf generate" },
    { "name": "graphql-schema", "paths": ["app/graphql/schema.graphql"],
      "resolve": "regen", "tier": "expensive",
      "regen": "docker compose run --rm app bundle exec rake graphql:dump" }
  ],
  "checks": [
    { "name": "proto-breaking", "tier": "cheap",
      "run": "cd protobuf && buf breaking --against '../.git#branch=origin/main,subdir=protobuf'" }
  ]
}
```

### Worked example 2: test on a throwaway stack first

Never try a new config on the person's real branches.

1. In a scratch clone make two stacked branches. On the base, change the
   generator's input. On the bottom branch change the same input differently,
   so the generated file conflicts.
2. `restack plan` should list your artifact under "generated artifacts both
   sides touched".
3. `restack run` should show it as "resolved for you". Only a file you also
   hand-edited should stop the walk.
4. `restack verify`, then `restack check --deep`, should pass.
5. `restack push` prints the lines. Read them and do not run them.
6. Mid-walk, `restack abort` puts every branch back. Delete the scratch clone.

### Worked example 3: Graphite and stack discovery

With `gt` installed and Graphite metadata in the repo, `gt restack` does the
rebase and restack resolves between its stops. Otherwise the chain comes from
`stack.branches`, then open PRs (needs `gh`, first 100), then branch topology.
`restack plan` says which one answered. If a branch is missing, name them all:

```json
{ "stack": { "tool": "git", "branches": ["feat/invoices", "feat/invoice-emails"] } }
```

Under Graphite a cleanly merged generated file is not rebuilt mid-walk;
`restack check` catches it.

## Make your own copy

Fork when config is not enough: another resolution policy, a different judge.
The code is `restack.mjs` (CLI), `lib/config.mjs` (defaults, validation, globs,
`init` signatures), `lib/stack.mjs` (chain discovery), `lib/run.mjs`
(resolutions, regen, checks), `lib/state.mjs`, `lib/git.mjs`, `lib/verify.mjs`,
`lib/judge.mjs`, plus `SKILL.md` and `references/` for Claude. Replace what is
specific to the original author or stack:

- `.claude-plugin/plugin.json`: `author`, `homepage`, `repository`. The root
  `.claude-plugin/marketplace.json` and `install.sh` name the `seamux`
  marketplace; a copy needs its own.
- The `init` signatures in `lib/config.mjs` and
  [examples/example.restack.json](examples/example.restack.json): Rails,
  GraphQL, buf, `docker compose` and `origin/master` are one team's stack.
- `lib/judge.mjs` looks for a `seamux typesafe` client at `$SEAMUX_BIN` or
  `~/.local/bin/seamux` and logs to `~/.cache/seamux-restack/judgments.log`.
  With no client it is silent. Set `judge.enabled` to `false`, or point
  `RESTACK_TYPESAFE_CLIENT` at your own.
- `SKILL.md` says "this machine's Bash guard", which assumes
  [bash-guard](../bash-guard/README.md). The `.seamux/` folder and `SEAMUX_*`
  names stay for now
  ([ADR 0133](../docs/adr/0133-regatta-is-the-product-s-name-in-everything-a-person-reads-t.md)).

Do not break:

- **push prints, never runs.** The skill, probe and bash-guard rule rely on it.
- **A judgment may escalate, never authorize.** `judge.mjs` cannot resolve,
  clear or push.
- **`sideFlag()` in `lib/git.mjs` is the only place `--ours` and `--theirs`
  appear.** Rebase and merge invert them.
- **`resolveSeamux` in `lib/config.mjs` is copied into deep-plan and lookout**
  ([ADR 0004](../docs/adr/0004-one-plugin-per-feature-listed-by-one-marketplace-named-seamu.md)).
  Change all three or the probes fail.
- **`check` and `push` refuse while the stale list is non-empty.**

An edit is live after `/reload-plugins`. Every `restack` run rewrites the engine
pointer to the copy that ran, so tests of a fork should set `RESTACK_ENGINE_FILE`
to a temp path. Tests, from [CLAUDE.md](../CLAUDE.md) and
[DEVELOPING.md](DEVELOPING.md):

```sh
node restack/probe.mjs                # real git repos in a temp dir; must print 0 failed
node restack/probe.mjs --only lease   # sections whose name contains "lease"
claude plugin validate restack
python3 tools/skill_lint.py           # SKILL.md and references/ against the authoring rules
python3 tools/scrub_check.py          # must pass before any push
```

A change to `SKILL.md` or `references/` is held to its baseline in
`evals/baseline`. The next command spends real model money, so run it on purpose:

```sh
python3 tools/skill_evals.py compare restack --model opus --model haiku
```

`record` a new baseline only when the change is meant to move the scores, and
say so in the PR. Prose the skill has Claude write for people follows the
[humanize](../humanize/README.md) rules. The project is MIT licensed: keep
[LICENSE](../LICENSE) with any copy.

## Check it works

```sh
restack doctor          # config present, every glob matches files, exit 0
restack status --json   # mid-rebase or not, how far behind, what is stale
restack plan            # the chain, which source found it, artifacts both sides touched
restack check --deep    # staleness plus your checks, against a freshly fetched base
```

It should refuse three things. A fresh `restack init` config makes
`restack doctor` exit 1 with `resolve "regen" needs a regen command (or use
take-base)` until you fill the commands. A check with `"run": "exit 1"` makes
`restack check` print `fail` with the command's last lines and exit 1. After a
walk that left an artifact stale, `restack check` and `restack push` refuse
until a regen or `restack clear-stale --only <name>` clears it.

## Pitfalls

- `restack init` writes a config that fails `doctor`. Fill each `regen` or set `take-base`.
- `restack run` refuses a dirty tree. Commit the config first.
- In a worktree with no tracked config, `init` writes where `doctor` says the
  config lives, which can be the main checkout. Check the path, then commit.
- `restack check` only tests artifacts that have a `regen` command. A
  `take-base` artifact with none is never checked.
- `restack push` blocks only on stale artifacts. It prints lines after a failed
  check too, so run `restack check` first.
- `restack abort` after a finished walk only clears run state. To undo it use
  `git reflog <branch>` and `git branch -f`.
- `restack run --dry-run` on a stack of two or more branches stops at the
  second ("cannot resolve the new tip"). Preview with `restack plan`; use
  `--dry-run` with `regen` and `check`.
- A check that is not CI's command goes green here and red in CI. Copy CI's.
- If CI still says stale after a regen, the command ran elsewhere or rewrote
  part of the file. Compare `git diff` after running it by hand.
- A stacked branch with no local ref and no open PR is invisible to discovery.
  Set `stack.branches`.
- bash-guard blocks force pushes from Claude. The person runs the printed lines
  or allows a branch for the session.
- The config's commands are shell read from the repo. Read them
  (`restack doctor`, or `--dry-run`) before running a repo you do not trust.

## Related

- [README.md](README.md): commands, flags, exit codes, the judgment layer.
- [SKILL.md](SKILL.md), [references/config.md](references/config.md),
  [references/judgment.md](references/judgment.md).
- [examples/example.restack.json](examples/example.restack.json),
  [examples/setup-prompt.md](examples/setup-prompt.md).
- [DEVELOPING.md](DEVELOPING.md): design decisions, known gaps, the probe.
- [bash-guard](../bash-guard/README.md): why a force push needs a person.
- [deep-plan](../deep-plan/README.md): base drift on a plan's declared contract
  is a plan amendment.
- [Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta) and the
  [root README](../README.md#install-or-update-with-an-agent).
