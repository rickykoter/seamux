# restack: rebase a stack without merging generated files

Part of [regatta](../README.md). Install and setup are in the [main README](../README.md#setup).

Want it for your own repo? Send your agent to [restack's adopting guide](ADOPTING.md).

> **In short**
> - **What:** rebases a stack of branches onto a moved base and regenerates checked-in generated files (schemas, clients, lockfiles) instead of making you merge them. Then it runs the staleness and breaking-change checks CI would run, and stops before the push.
> - **Use it:** ask Claude to "restack this", or run `restack run` yourself.
> - **The rule that matters:** restack never pushes. `restack push` prints leased force-push lines and a person runs them. `restack abort` puts everything back at any point before that.
> - **Needs:** git and node, plus a per-repo `.seamux/restack.json`. Graphite is optional. Works without the regatta app.

[![restack: the stack rebased onto a moved main, with the route table regenerated](../docs/img/film/restack-stack.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/restack.mp4)

**restack up close** (45 s). Click the poster to play it: two stacked branches rebased onto a moved main, the route table regenerated instead of merged, and a push that is printed, never run. The run is shown in a Claude Code terminal and in a chat pane.

![restack's run in a terminal and the same run as a chat](../docs/img/film/restack-chat-vs-terminal.jpg)

A two-branch stack after `main` moved. Both sides added a GraphQL type, so the
generated `schema.graphql` conflicts, and both changed the tax rate in
`app/billing.rb`. restack regenerates the schema and stops only for the tax
rate:

```text
$ restack plan
plan · git rebase --onto, bottom first · base origin/main (1 behind)
  • feat/invoices — 1 commit(s) onto origin/main
  • feat/invoice-emails — 1 commit(s) onto feat/invoices

  generated artifacts both sides touched (re-derived on replay, conflict or not):
    graphql-schema — resolve regen, cheap

  next: restack run

$ restack run
  rebasing feat/invoices onto origin/main

stopped on feat/invoices at 1/1 — invoices: Invoice type, tax from the rate table
  resolved for you (generated):
    graphql-schema — regenerated (1 file)
  yours to resolve:
    app/billing.rb — 1 hunk

  then: restack continue

$ git add app/billing.rb && restack continue
  rebasing feat/invoice-emails onto feat/invoices

  ok   feat/invoices 884adda0b16c
  ok   feat/invoice-emails efa6ce0691ab

  then: restack verify
        restack check
        git push --force-with-lease=feat/invoices:ed2acdaa98e7356fab1b1e345cced7a05907a49a origin feat/invoices:feat/invoices
        git push --force-with-lease=feat/invoice-emails:0882267f18ef81dcaca923d689c06eaacc46a220 origin feat/invoice-emails:feat/invoice-emails
  (push lines are printed, never run — see PUSH in the skill)

$ restack verify
  ok   feat/invoices — 1 regenerated, 1 you resolved, 0 unexplained
  ok   feat/invoice-emails — 1 regenerated, 0 you resolved, 0 unexplained

  nothing of yours moved that this run does not explain.

$ restack check
  staleness: graphql-schema …
  ok   graphql-schema

  then:
        restack push

$ restack push
  run these yourself (the stack must go up bottom-first):
    git push --force-with-lease=feat/invoices:ed2acdaa98e7356fab1b1e345cced7a05907a49a origin feat/invoices:feat/invoices
    git push --force-with-lease=feat/invoice-emails:0882267f18ef81dcaca923d689c06eaacc46a220 origin feat/invoice-emails:feat/invoice-emails
```

## How it works

```mermaid
flowchart TD
  A["restack plan"] --> B["rebase each branch, bottom first"]
  B --> C{"conflict?"}
  C -- "generated, cheap" --> D["regenerate"]
  C -- "generated, expensive" --> E["take base copy, mark stale"]
  C -- "yours" --> F["exit 2: you resolve"]
  F --> G["restack continue"]
  D --> B
  E --> B
  G --> B
  B -- "stack done" --> H["restack check (--deep)"]
  H -- "refuses while stale" --> I["restack push prints leased lines"]
  I --> J["a person runs them"]
```

`.seamux/restack.json` lists each generated file, the command that rebuilds
it, and whether rebuilding is cheap (a code generator) or expensive (a
container, a migrated database). Cheap ones are regenerated inside the walk,
even when git merged them cleanly, since a clean merge of a generated file can
still be wrong. Expensive ones are set to the base's copy and marked stale with
the command that fixes them; `restack check` and `restack push` refuse until a
regen clears the mark. A conflict in a file you wrote stops the walk with exit
code 2 and a hunk count per file.

## Commands

| command | what it does |
|---|---|
| `restack status` | where this worktree stands |
| `restack plan` | what would be restacked, and which artifacts will collide |
| `restack run [--deep] [--branch B]` | walk the stack; stop only for conflicts a person owns |
| `restack continue` | carry on after you resolved one |
| `restack abort` | put everything back; always safe before a push |
| `restack regen [--only NAME] [--deep]` | rebuild generated artifacts and clear their stale marks |
| `restack verify [--branch B]` | check with `git range-diff` that your changes survived the restack |
| `restack check [--deep]` | the staleness and breaking-change checks, locally, against a freshly fetched base |
| `restack clear-stale --only NAME` | assert an artifact is fine as committed, without checking (logged) |
| `restack push` | print the push lines; never runs them |
| `restack doctor` | check the config, what each glob matches, and the tools |
| `restack init [--force]` | write a starting `.seamux/restack.json` from what it detects |
| `restack setup` | install a `~/.local/bin/restack` shim for your own shell |
| `restack engine` | print which copy of the engine runs |

Flags: `--json` for machine-readable output (exit 2 means a person has to
resolve something), `--deep` to also run the expensive tier, `--dry-run` to
print commands and change nothing, `--no-fetch` to trust the base ref already
on disk, `--at DIR` to work on another worktree, and `--no-judge` to skip the
judgment layer. `restack help` lists them all.

## Pushing

A restacked stack only goes up with a force push. Each printed line leases the
remote tip restack recorded when it planned the walk
(`--force-with-lease=<branch>:<sha>`), so the push fails if anyone pushed to
that branch since. Branches never pushed get a plain `git push -u`.

regatta's [bash-guard](../bash-guard/README.md) refuses force pushes from Claude by
default. It lets a leased push through when you click **Run and allow
`<branch>` this session** in the app, when `BASH_GUARD_FORCE_PUSH` is set to
`leased` (or `ask` / `off`), or when the branch matches
`BASH_GUARD_FORCE_PUSH_BRANCHES` in your settings' `env` block
([ADR 0096](../docs/adr/0096-a-force-push-allow-covers-one-branch-for-one-claude-session.md)).
restack's push lines are in the shape those exceptions accept.

## Configuration

Copy [examples/example.restack.json](examples/example.restack.json) to
`.seamux/restack.json` and replace the commands with the ones CI runs, or run
`restack init` and fill in the regen commands it leaves empty on purpose.
[references/config.md](references/config.md) covers every field: `resolve`
(`regen`, `take-base`, `take-branch`, `union`, `manual`), `tier`, `checks`,
and `stack.tool` (`auto`, `graphite` or `git`). To write a config right after
a rebase that hurt, give Claude [examples/setup-prompt.md](examples/setup-prompt.md).

Where the config is read from: a copy git tracks on your branch wins. In a
worktree with an untracked copy, restack reads the main checkout's copy
instead ([ADR 0068](../docs/adr/0068-seamux-files-resolve-to-the-branch-when-tracked-else-the-main-checkout.md)).
`RESTACK_CONFIG` overrides both.

The `regen` and `run` commands are shell read from the repo, so running
restack trusts that repo's config the way you trust its Makefile.

## Stacks, Graphite and plans

restack finds the chain from `stack.branches` in the config, then Graphite,
then your open PRs, then branch topology; `plan` prints which one it used. In
a Graphite repo it leaves the rebase to `gt restack` and resolves between
Graphite's stops.

If a [deep-plan](../deep-plan/README.md) plan is in flight and the base changed
a surface the plan declared in its contracts, that is a plan amendment: amend
the spec rather than resolve the conflict and move on.

## The judgment layer

When a TypeSafe client is on the machine, restack asks it whether a file a
glob claimed really reads as generated, whether a commit that became empty
matters, and whether `verify`'s leftovers change behavior. An answer can only
send something to you; it never lets restack resolve, clear or push anything
it otherwise would not. `--no-judge` turns it off. Details and tuning:
[references/judgment.md](references/judgment.md).

## Developing

The agent's instructions are in [SKILL.md](SKILL.md). Design decisions, known
gaps and the probe are in [DEVELOPING.md](DEVELOPING.md). Run
`node restack/probe.mjs` after a change.
