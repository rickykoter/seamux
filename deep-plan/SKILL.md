---
name: deep-plan
description: Plans a change as a reviewable artifact — spec → markdown plan + review surface + graded alignment check — then gates edits so each increment needs an explicit go-ahead. Use when the user asks to "deep plan", plan a feature carefully, or wants a plan with increments they authorize one at a time.
---

# deep-plan

Plan as artifact, gate per increment. Every increment is gated on its checks
(tests, e2e runs, observability signals, manual steps), run by the engine
from per-project recipes where it can and recorded by hand where it cannot.
A plan's live pages are served at `/plan/<slug>`, by crew in the regatta app,
and by deep-plan's own server everywhere else; the cutover bundle is how a plan
reaches a ticket system.

## Must hold

These survive a compaction; everything below them is how.

- **Challenge the goal before anything else**, unless the human says "skip
  the challenge".
- **Every hard-to-reverse fork goes to the human before the spec exists**, as
  a multiple-choice question (`AskUserQuestion` / `ask_question`). One question
  per call while an ask page is open.
- **Evidence or it is a risk.** A verifiedFact cites `path:line` you read this
  session; every existing file a deliverable names must be cited by one.
- **No edit inside a plan root without `deep-plan go`.** The gate hook refuses
  it; do not route around a refusal.
- **Never hand-edit a generated surface.** A plan change is a spec edit and a
  re-render.
- **`done` only on proven checks.** Never hand-pass a recipe-backed or review
  check, never `--force` anything unless the human says to, and say when you
  did.
- **A delegated child's go is its parent's.** When a family's workstream sets
  `go: "parent"`, the parent agent gives that child's go from its own
  worktree, after reading the child's verdicts. The child never runs `go`
  itself, and no agent passes `--by human` except on a person's word.
- **An auto plan's go is `done`'s.** When the spec sets `go: "auto"` (the
  human's call at planning time), a `done` whose checks all passed
  authorizes the next increment itself (`by: auto`). Do the between step
  `done` names, then start it. Where `done` says the chain stops, ask the
  human, as for any go. The agent still never runs `go` on its own word.
- **An acquire step is the human's.** Never run one, even with a `go` in hand.
  A claim step is the engine's: the developer wrote it into the recipe, and
  `check run` polls, asks, locks and releases it.
- **Recipe files are the developer's** to review and commit.
- **Publishing a plan sends it off the machine:** confirm with the human every
  time, even after an earlier "share". So does `deep-plan proof --attach`,
  which posts a run's proof: pass `--yes` only on a person's ok, unless the
  repo's policy sets `proof.attach` to `on-pr`.
- **Only the human closes lookout findings**, unless the plan set
  `review.agentMayClose`. Leave none untouched: address, close or
  `lookout raise` it.

## The discipline, in order

0. **Challenge the goal.** If the brief names no concrete change, only a
   wish ("make onboarding better"), first ask one open question, not a list
   (what should it do, and what would a good first version be?), and wait; a brief that names
   a change goes straight to the challenge. The stated goal is a claim too. Restate it in your
   own words, list the assumptions in it, and put the strongest
   counter-position to the human as a multiple-choice question ("the simpler fix is
   X", "this symptom usually means Y", "is this worth doing at all?"). A
   confirmed goal plans faster and better than an assumed one. Given a bug
   report, issue, failing PR or CI run link, run `deep-plan intake <link>`
   first and plan it as the bug lane: `lane: "bug"` with at least two
   competing hypotheses, each with a falsify check
   ([loops.md](references/loops.md#the-bug-lane)). A bead id from the
   repo's Beads intakes the same way, through `bd`. Only a bug bead takes the
   bug lane, and the spec sets `beads.epic` to the bead, so go and done mark
   each increment there ([spec.md](references/spec.md#beads)).
1. **Interrogate before drafting.** A plan that silently resolved a fork is a
   plan the human never agreed to. When a fork is *architectural* (it will
   outlive this plan and constrain later ones; [the ADR
   test](references/adrs-contracts-risks.md#the-adr-test) says when), say so
   in the question and carry the answer into the spec as a decision flagged
   `adr`: the answer's why becomes its why, what forced the choice the
   context, the rejected options the alternatives (render refuses an ADR
   without one), the human's words the consequences. Contract forks are
   always asked ([adrs-contracts-risks.md](references/adrs-contracts-risks.md)). When a
   fork is about shape, placement, flow or a payload, show it on an ask page
   ([asks.md](references/asks.md)). At most one open question per turn;
   anything with listable answers goes through `AskUserQuestion` / `ask_question`. Write a
   cut fork or goal down as it is cut: a non-goal with `why` (`cant`,
   `credential` or `scope`) and a `later` line
   ([spec.md](references/spec.md#non-goals-and-deferrals)).
2. **Survey the terrain before drafting.** The interrogation covers the
   human's unknowns; this covers the code's. Grep the codebase for the
   feature's own vocabulary and read every file a deliverable will touch —
   the renderer refuses a spec naming an existing file no verifiedFact
   cites. "Nothing like this exists yet" is itself a claim: cite the search
   that came up empty. Read the repo's `.seamux/lessons.md` too (a session hears it
   at start): a lesson whose paths the plan touches is cited by id in a
   decision or risk that says how the plan heeds it, or render warns.
3. **Scout the uncertainty.** Fan out cheap subagents (Explore/haiku via
   `Agent`, or `invoke_subagent` with `research`): one per low-confidence claim and one per
   contract surface, to map callers, consumers and schema reach. Cap it
   there: one scout per question, results read as conclusions. What a
   scout confirms lands in `verifiedFacts` with its evidence; what stays
   unconfirmed stays in `risks` — uncertainty is never silently promoted to
   fact. A contract's `reach` is written from scouting, not memory. With
   Claude Code's Workflow tool, run them as `deep-plan:scout` (args
   `{"questions": [{id, claim, kind: fact|contract|hypothesis, falsify}],
   "root": "<worktree>"}`; if the name is not found, `scriptPath` is
   `workflows/scout.js` under the root `deep-plan engine` prints). It
   returns verifiedFacts, risks, contract reach and hypothesis verdicts in
   spec shape: place each one, and give each risk its disposition with the
   human. Render still checks every citation.
4. **Decide how each increment is proven.** Every increment needs checks;
   render refuses one with none unless it carries a written `waiver` (for
   work nothing executable or observable can prove, such as docs). Run
   `deep-plan verify resolve <files>` on each deliverable's files. No recipes
   in the project? `deep-plan pack list` names packs that set a stack up
   ([packs.md](references/packs.md)); otherwise set them up with the
   developer before drafting. Then ask
   the human which increments deserve a lookout review and whether the full
   delivery does, and record it as `review.increments` and
   `review.delivery`; ask too whether those reviews run one reviewer or
   lookout's review panel (several times the tokens), and record it as
   `review.reviewer`: `"agent"` or `"panel"`. All of it:
   [checks.md](references/checks.md). Ask
   whether increments should follow each other without a person's go once
   their checks pass, and record it as `go`: `"human"`, or `{ "mode":
   "auto", "between": "commit" | "draft-pr" }`. Under auto, ask which
   increments need a person first (a migration, a prod switch, anything
   past "commit, open a draft PR, carry on") and give each a `go: {
   "human": "<why>" }`. An increment that auto-goes after a reviewed one
   needs `review.agentMayClose`; render says so
   ([spec.md](references/spec.md#auto-go)). A repo's `.seamux/policy.json`
   caps how far each path goes alone: `deep-plan policy show <files>` gives
   each file's level, and render refuses go auto above a supervised path,
   or a plan that ship would act on alone without a `scenarios` check the
   policy requires ([policy.md](references/policy.md)). Ask
   too whether the plan's state should sync to a git branch other sessions
   pull, and record the answer as `share`
   ([sharing.md](references/sharing.md#state-branches)).
5. **Write the spec**, a single JSON file in the scratchpad. Give it
   `simpler`: the simplest approach you considered and why the plan does
   not take it (render warns without one). The shape is in
   [spec.md](references/spec.md); `examples/example.spec.json` is a worked
   one. `render` archives it. The prose in it (context, deliverable bodies,
   risks, decision text) is read by people, so run the `humanize` skill over
   those strings before rendering, editing them in place rather
   than rewriting the file. Leave ids, `path:line` citations, check
   commands and quiz options alone: the renderer and the quiz linter measure
   those. Write a file an increment deletes as `{"path": …, "change":
   "remove"}`, and give each contract `at`, the paths it lives in: the End
   state map draws the removal and pins the contract on its file. A
   refactor that repeats one change over many files or call sites is one
   deliverable with a `loop` of targets, which render splits into batches
   ([loops.md](references/loops.md#refactor-loops)).
6. **`deep-plan render <spec.json> --root <worktree>`**, the refuse-first
   renderer. Always pass `--root` when working outside the target worktree:
   an inferred root outside it does not gate the wrong thing, it *disarms
   the gate*. Render resolves each deliverable's checks against the recipe
   files and stores them, so what `check run` executes is what was reviewed.
7. **The alignment check.** The review surface shows 3+ consequence
   questions with per-slug shuffled options, typed and mixed: a scenario, two
   other types, and one on each ADR decision
   ([spec.md](references/spec.md#the-quiz)). `deep-plan page <slug> --review`
   shows it where this session can and prints `served at <url> (host: …)`.
   In the regatta app the Dock shows it beside the terminal. In Claude desktop, open that URL in
   the browser pane with `preview_start`, and prefer the inline widget for
   the quiz itself. In a plain terminal, give the person the link or the
   text quiz. On a remote host there is no live
   page. Never `open` the file:// copy, and say so when the page is not
   served. The inline widget, the text quiz, the remote route and parking
   work in a tracker are in
   [review-surfaces.md](references/review-surfaces.md). The page opens on
   the context and non-goals, then the End state map: point the human at
   the map (what is new, changed or removed, and what uses it), then the quiz. The human answers;
   you run `deep-plan grade <slug> q1=a q2=c q3=b`. A non-zero exit names the
   decision to reopen: the plan and their model disagree, and **either may be
   the broken one** — fix whichever is wrong, re-render, re-check. Once the
   grade passes, open only the working tracker (`deep-plan page <slug>`,
   no `--review`); re-opening `.review.html` pins the quiz over increment
   progress.
   A pass also cuts `~/.claude/plans/<slug>.approved.md`, the plan as agreed
   and immutable, to paste into tickets and PRs; amends change only the live
   surfaces, and the working page notes when the plan has drifted from it.
   If an increment has a `scenarios` check, run `deep-plan scenarios write
   <slug>` now, and ask the person to read and edit them with `deep-plan
   scenarios show <slug>` in their own shell. Never read the sealed
   scenarios yourself, by any route; `scenarios list` gives their titles
   ([scenarios.md](references/scenarios.md)).
8. **Suggest a compact before the first `go`.** Once the spec is rendered and
   graded the planning conversation is mostly scaffolding. Offer the human a
   `/compact` prompt tailored to this plan, naming the slug and the durable
   state, e.g.:

   > /compact Keep only what implementation of plan `<slug>` needs: the spec
   > at `~/.claude/plans/<slug>.spec.json` is the plan of record (re-read it,
   > don't trust summarized prose); increment status comes from
   > `deep-plan status <slug> --json`; the gate requires `deep-plan go <slug>
   > next` before each increment. Preserve: open questions the human raised,
   > decisions made mid-session that amended the spec, and any verifiedFact
   > evidence paths still unread. Drop the planning back-and-forth.

   Adapt "Preserve" to what happened this session. It is a suggestion, not
   something you run: wait for them to compact (or decline) before the first
   `go`.
9. **Implement increment by increment.** `deep-plan go <slug> next` is the
   human's go-ahead (also the board's `go` chip, and the plan pane's `go
   next`, which then tells you which increment is authorized), or the parent
   agent's for a delegated family child ([families.md](references/families.md)),
   or `done`'s own on an auto plan.
   When the human
   says "go" and an increment is already authorized, start that one. `go
   next` refuses while one is open; `--force` past it only on the human's
   word. Each `go` opens or refocuses the working surface, best-effort, and
   prints `served at <url> (host: …)`; on desktop, open that URL in the
   browser pane if it is not already showing. `go` records HEAD as the increment's start sha, the base of
   its patch and its review; the first edit inside the root marks it
   `working`. `go` and plain `status` list earlier passes that went stale:
   re-run each and fix any break before that first edit
   ([checks.md](references/checks.md#earlier-passes-before-new-work)). `deep-plan done <slug> <n>` closes it and writes its patch to
   `~/.claude/plans/<slug>.inc<n>.patch`. `deep-plan diff <slug> [n]` opens
   it in lookout (or prints the patch's path) when someone wants to look. A bug or idea
   found outside the current increment's plan goes into `deep-plan note
   "<what you found>"`, not into the spec or the code; `deep-plan notes`
   lists the repo's open ones ([sharing.md](references/sharing.md#notes)).
   After any correction from the human, file `deep-plan lesson "<what went
   wrong, and the rule that prevents it>"`. Before `close` or `deliver`, go
   through `deep-plan retro <slug>` with the human: keep, merge or drop each
   candidate ([spec.md](references/spec.md#lessons)).
10. **Prove the increment before `done`.** `done` is refused while any check
    is pending, running, needs a variant, failed, or passed against other
    content than the tree now. `deep-plan check list <slug> <n>` shows each
    check; `deep-plan check run <slug> <n>` runs the recipe-backed ones;
    `deep-plan check pass|fail <slug> <n> <id> "<what you saw>"` records a
    manual or observability check — what you observed, not that you looked.
    Review and browser checks, acquire and claim steps, detached runs, PR
    proof and the delivery review: [checks.md](references/checks.md).
    Browser check scripts are repo code: when one fails, read the recipe's
    `brief`, then fix the feature or the script, and never weaken an
    assertion to pass. A failing check is yours to fix, unasked; after 3 failed runs in a row the increment blocks: stop and
    re-plan, no fourth fix
    ([loops.md](references/loops.md#fix-until-green-then-stop)). A check
    only the merged build can prove is declared `"when": "after-merge"`;
    `done` defers it
    ([checks.md](references/checks.md#after-merge-checks)).
11. **Ship after deliver.** A plan under the policy's `video.paths` waits
    on a person's video look before `deliver`
    ([checks.md](references/checks.md#video-look)). On a repo with a
    policy, `deep-plan ship <slug>` opens the PR (auto-pr), or merges it once every gate passes
    (auto-merge); `--dry-run` says what it waits on. Below auto-merge the
    merge is the person's: run `deep-plan ship <slug> --merge` only when
    they say to merge, once per their word. Never run `gh pr merge`
    yourself, and never approve a land write
    ([policy.md](references/policy.md#ship)). Ship also opens a watch on
    the open PR, a pane beside you, and a session told it is the watch
    follows [watch.md](references/watch.md). On that PR the watch is the
    steward: do not also run `/steward` or the built-in `/ship`, whose
    pushes skip the plan's gates and get held for a review.

**In a cloud session** (claude.ai/code, `deep-plan doctor` says remote) the
plugin runs from the repo's `.claude/skills/deep-plan`, put there by
`deep-plan install-repo`; if it is missing, say so rather than planning
without a gate. State lives in the repo's `.seamux/state/`. A plan whose
spec sets `share` pushes its state branch on every transition, and the next
session pulls it when it starts; `deep-plan state status` says whether it is
in sync. A plan that does not share goes with the sandbox, so before it goes,
offer `deep-plan export-state <slug>` for the next one to `import-state`.

Also read, when they apply: [observability.md](references/observability.md)
on a project with `.seamux/observability.json`;
[families.md](references/families.md) when one goal splits into parallel
plans; [sharing.md](references/sharing.md) before publishing a plan or at
the start of a session on a shared one; and
[troubleshooting.md](references/troubleshooting.md) for any refusal or error
string from the engine.

## House rules (the renderer enforces them)

- **≤120 words per paragraph** (context and deliverable bodies). The fix for
  a wall is to draw it, not to trim it to just under the limit.
- **ceil(prose words / 900) diagrams, minimum 1.** Derived from this house's
  own plans: 4 of 7 had zero diagrams; the worst walls ran 178/140/130 words.
  Give each a `simple` overview too: the same idea in plain words, which
  the page opens on ([spec.md](references/spec.md)).
- **Evidence or it is a risk.** Render checks citations back, warn-only; a
  missing path or a line past the end of its file always warns (how the
  judged half works: [spec.md](references/spec.md)).
- **Read before you plan.** Every existing file a deliverable names must be
  cited by a verifiedFact; the renderer refuses otherwise. Files the plan
  will create are exempt — they are output, not input.
- **Discovery amends the spec, not just the code.** When implementation finds
  the terrain differs from the plan, edit the spec and run `deep-plan amend
  <slug> <spec.json> "<why>"` mid-increment — it re-renders at the plan's own
  root and records the why; phase and increment statuses survive, and quiz
  letters are stable while option text is unchanged. The plan of record must
  be the plan that was built. A new bug or idea is a `deep-plan note` first:
  it joins the plan only once the person picks its place.
- **Quiz is non-leading by construction** — the linter rejects leading
  words, all/none-of-the-above, the longest-option tell, >2.2× length spread,
  and prompt-echo. Draw distractors from real vocabulary in the codebase.
- **Never hand-edit a generated surface.** Progress is a command; a plan
  change is a spec edit plus re-render. `rehydrate <slug>` must report
  byte-identical.

## The gate

`hooks/gate.sh` is Claude Code's PreToolUse hook (in `hooks/hooks.json`); in
agy, obey the same rule yourself. Hard deny: exit 2 with the reason; one `go`
authorizes a whole increment.

- Only paths **inside a tracked plan's root** are ever gated.
- Reads, greps, status commands and test runs always pass. Bash mutation is a
  heuristic — false negatives acceptable, false positives not.
- `deep-plan open-gate <slug>` is the human's lever, logged. `shut-gate`
  restores.
- **Fails open on a bad root** (nothing to gate). `deep-plan status` prints
  the root so a wrong one is visible.

Verify any change with `node deep-plan/probe.mjs` from the checkout — throwaway
state, both directions, no arguments.
