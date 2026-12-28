# Checks: how an increment is proven

Read this while deciding how each increment is proven (discipline step 4) and before `done` (step 10).

## Contents

- [Choosing checks](#choosing-checks)
- [What counts as a deliverable's checks](#what-counts-as-a-deliverables-checks)
- [Recipe format](#recipe-format)
- [Land recipes](#land-recipes)
- [Browser checks](#browser-checks)
- [Claim steps](#claim-steps)
- [PR proof](#pr-proof)
- [Review checks and the delivery review](#review-checks-and-the-delivery-review)
- [CI checks](#ci-checks)
- [Scenarios checks](#scenarios-checks)
- [After-merge checks](#after-merge-checks)
- [Video look](#video-look)
- [Proving an increment before done](#proving-an-increment-before-done)

## Choosing checks

Run `deep-plan verify resolve <files>` on each deliverable's files: it
prints the `.seamux/verify.json` each file lands on (nearest ancestor;
the root's recipes are inherited unless redefined) and the recipes that
apply. A `default: true` recipe whose `match` covers the files becomes a
check by itself; name any other recipe in the deliverable's `checks`, and
add observability and manual checks for what no command can prove.
**No recipes in the project?** Stop and set them up with the developer
before drafting: `deep-plan verify init` (a dry run) drafts recipes from
the scripts, CI steps and configs already there, `--write` writes the
drafts, and `verify/setup-prompt.md` in the engine root walks every TODO
with them — confirm against CI, run twice, tier on the stopwatch. Remote
QA (a preview to test against) is a template (`verify init --template
vercel-preview|firebase-channel|rwx-run|github-deployment`); its
`acquire` step is the human's. Recipe files are the repo's, reviewed and
committed by the developer — never commit one yourself. A `waiver` is for
an increment nothing executable or observable can prove (docs only), and
says why.

**Then ask which increments deserve a lookout review**, and whether the
full delivery does: one multiple-choice question (`AskUserQuestion` with `multiSelect` or `ask_question` with `is_multi_select`) over the
increments (each option the increment's title and what it touches), and
one with the delivery as a yes or no — a review of every increment's
work together, after the last one, that the plan cannot close without.
Recommend from the risk (auth, data, contracts, cross-system seams lean
yes; docs and scaffolding lean no); the human decides. Record the answer
as `review.increments` and `review.delivery`; render refuses a spec
without them.

## What counts as a deliverable's checks

A deliverable's checks are its declared `checks`, plus every `default: true`
recipe whose `match` covers its `files` (inferred at render), plus two legacy
fields still read: `observability.checks` (as observability checks) and
`verification` strings (as manual checks). Render refuses an increment that
ends up with none and no `waiver`; `render --force` is the logged way past.

## Recipe format

A recipe in `.seamux/verify.json` (in the project directory; `match` and
`cwd` are relative to it):

```json
{ "recipes": [
  { "id": "unit", "kind": "test", "run": "npm test", "match": ["src/**"], "default": true },
  { "id": "preview-e2e", "kind": "e2e", "tier": "expensive", "steps": [
    { "acquire": "git push -u origin HEAD", "note": "a person runs this" },
    { "wait": "scripts/preview-url.sh", "export": "BASE_URL", "timeout": 1200, "interval": 20 },
    { "run": "npx playwright test" } ] } ] }
```

Acquire steps come first. Claim, wait and run steps follow in any order (claim
an environment, deploy it, wait on the deploy job), and a browser step, if
there is one, comes last. A wait polls until it exits 0 (and prints a value
when it exports one); an export reaches every later step. A recipe with
acquire, claim or wait steps must be `expensive`. `check run --from wait` (or
`--from claim`) resumes after the acquire steps.

### Shared resources, env, prereqs and side effects

Six more fields say what a run needs and what it does. A recipe that sets
none of them behaves as before and keeps its hash.

```json
{ "id": "ops-rspec", "kind": "test", "run": "bin/rspec",
  "uses": [{ "resource": "port:5432", "mode": "exclusive" }],
  "env": { "TEST_ENV_NUMBER": "${slot}", "LOG_DIR": "/tmp/${worktree}" },
  "prereqs": [{ "name": "Postgres", "probe": "pg_isready -h localhost" }],
  "sideEffects": ["writes-db", { "effect": "kills-process", "scope": "this worktree's puma" }],
  "noFix": false,
  "evidence": "CI runs bin/rspec: .rwx/ci.yml:612" }
```

- `uses` lists shared resources. `check run` locks each one before the first
  run step and releases it on any verdict. `exclusive` waits for every other
  holder; `shared` runs beside other shared holders and waits for an
  exclusive one. A lock clash waits; it never asks which run goes first.
- `env` reaches every step. `${worktree}` expands to the checkout's folder
  name and `${slot}` to a small number held while the run lasts, so a recipe
  can give each worktree its own database or port where the project allows.
- `prereqs` are probed before the first run step. A probe that exits non-zero
  fails the check with the prereq's name, instead of a confusing test failure.
- `sideEffects` come from a fixed list: `writes-db`, `kills-process`,
  `network`, `writes-qa`, `writes-files`. `kills-process` needs a `scope`
  saying what it kills. `check list` shows them, with the prereqs and locks,
  so you know what a run does before you start it.
- `noFix: true` marks a check that must not rewrite files (a linter run
  without `--fix`): a run that changes tracked files fails, naming them.
- `evidence` (a string, or a list of strings) says where the command came
  from. It is for people, and is never hashed.

Any other field is a warning that names the file and recipe, never a silent
drop. Keys starting with `$` are comments.

## Land recipes

A recipe of `"kind": "land"` is not a check. It says what happens after a
merge, and the regatta app runs it when a workspace's PR merges: in the
repo's kept checkout, never a feature worktree. Plan check resolution never
picks one, and a check cannot name one.

```json
{ "id": "deploy", "kind": "land", "match": ["services/api/**"], "steps": [
    { "stage": "deploy", "wait": "scripts/deployed.sh 2>/dev/null", "export": "URL", "timeout": 3600, "interval": 30 },
    { "stage": "live", "wait": "curl -fsS \"$URL/version\" 2>/dev/null", "export": "LIVE", "interval": 20 },
    { "stage": "notebook", "writes": true, "run": "scripts/dd-notebook.sh", "export": "NOTEBOOK" } ],
  "outputs": { "version": { "expect": "$MERGE_SHA", "live": "$LIVE" },
               "links": [ { "label": "Rollout notebook", "url": "$NOTEBOOK" } ] } }
```

- **Steps are run and wait only**, each a `stage` the engine times. Every
  step sees `MERGE_SHA`, `PR` and `REPO` (the kept checkout), and what
  earlier steps exported. No acquire, claim, browser or `uses`: a hold
  would end with each stage.
- **A step that writes to an outside system** (a deploy, a notebook, a
  ticket) is marked `"writes": true`. A recipe's first writing run waits
  until the person approves the recipe as it is now, from the Lookout tab
  or the Dock (`deep-plan land approve --by human` at their own terminal).
  An edit to the recipe asks again. The agent never approves.
- **`outputs`** maps exports onto what the Lookout tab draws: `version`
  (`expect` against `live`; commit shas match on a common prefix) and
  `links` (http and https only). Nothing else is drawn; put more behind a
  link.
- **Recipes are read from the kept checkout as it is**, before any pull a
  recipe does. A recipe a merge adds or changes takes effect for the next
  merge; land the first one by hand.
- `deep-plan land plan|run|status --repo DIR --merge SHA` runs the same by
  hand; `land skip` leaves a waiting recipe for that merge. Each merge's
  state is one file under `~/.claude/crew/landings/`.
- Templates: `deep-plan verify init --template land-github-deployment` (a
  deploy wait, a live-version wait, a smoke) and `land-datadog-notebook`
  (a rollout notebook, marked writes).

## Browser checks

A recipe of kind `browser` ends with a `browser` step naming a script in the
repo. The exit code is the verdict: the script passes by finishing and fails
by throwing. The engine runs it through Playwright and headless Chromium on
every host (seamux, desktop, terminal, remote, CI), when `playwright`
resolves from the repo, the global npm root or npx's cache. `deep-plan
doctor` says whether it does. A run keeps frames, key frames and a trace
(console, page errors, navigations). When Playwright does not resolve, the
check needs a variant and says to `npm i -D playwright && npx playwright
install chromium`, or to record it as a manual check.

```json
{ "id": "sign-in", "kind": "browser",
  "brief": "The shop's sign-in flow on a local dev server. Add a step per new screen.",
  "scripts": ["e2e/seed-user.spec.ts"],
  "match": ["web/src/auth/**"], "default": true,
  "steps": [
    { "run": "npm run dev:bg && npx wait-on http://localhost:5173" },
    { "run": "npx playwright test e2e/seed-user.spec.ts && echo .auth/user.json", "export": "STORAGE_STATE" },
    { "browser": "e2e/sign-in.js" } ] }
```

- **`brief`** is for the agent: what the check runs against and how to
  extend or repair its scripts. `check list` shows it, and a failure prints
  it.
- **`scripts`** lists the setup files the steps depend on (a repo's existing
  Playwright or Hurl scripts). Seed state with them rather than driving every
  step through the page: it is faster and more deterministic. The plan page
  flags edits to them, and to the browser script, made in the increment.
- **The script** runs inside a prelude that gives it `env` (earlier exports
  and `DEEP_PLAN_*`), `step(label, fn)` (labels
  the frames, names the step a failure happened in, and saves an annotated key
  frame), and a small `expect` for locators and the page (`toBeVisible`,
  `toBeHidden`, `toHaveText`, `toContainText`, `toHaveCount`, `toHaveValue`,
  `toHaveURL`, `toHaveTitle`, each with `.not`). When an earlier step exported
  `STORAGE_STATE`, that session is loaded first. The script runs as node
  with the run's evidence directory as its cwd. Keep scripts to `page`,
  `env`, `step`, `expect`, `sleep` and `fs`.

```js
await step("open the shop", async () => { await page.goto(env.BASE_URL); });
await step("sign in", async () => {
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Signed in")).toBeVisible();
});
```

Each run keeps its frames and `trace.jsonl` under
`~/.claude/plans/<slug>.runs/`, for the last three runs of each check.
`deep-plan check evidence <slug> <n> <id>` lists them. Each run also has a
frames page at `/plan/<slug>/check/<n>/<id>`: it follows a live run, with
the script's steps down the side, and once the run ends a slider or the
arrow keys step back through its frames. `deep-plan check watch <slug> <n>
<id>` prints its link. On the served plan page a browser check gets a run
button, a "watch" link to that page, and a filmstrip that fills while the
run goes on.

## Claim steps

A claim acquires something the run needs, and the engine runs it because the
developer wrote it into the recipe. What it does is each repo's own config:
poll a bot for a free QA environment, wait for another test to free port 5432,
or ask a person which variant to use.

```json
{ "claim": "scripts/qa-claim.sh", "export": "QA_ENV",
  "ask": "Which QA env?", "choices": "scripts/qa-free.sh",
  "lock": "qa-env", "release": "scripts/qa-release.sh $QA_ENV",
  "interval": 15, "timeout": 1800 }
```

- The `claim` command is polled until it exits 0 and prints a value.
- With `ask`, a person may answer while polling goes on (on the plan page's
  picker, or `check run <slug> <n> <id> --set QA_ENV=qa-2`); whichever lands
  first wins. A claim with `"claim": null` and an `ask` has nothing to poll:
  the check parks at `needs-value` until someone answers.
- `lock` holds a machine-wide lock while the run goes on, so two checks that
  both need port 5432 take turns.
- `release` runs when the run ends, pass or fail, and on SIGTERM, SIGINT or
  SIGHUP sent to a detached run. A SIGKILL, a crash, or a Ctrl-C on a run
  started by hand with `--inline` leaves the claim held: `check status` and
  the plan page name it, a new run is refused, and `deep-plan check release
  <slug> <n> <id>` gives it back. A release that fails stays held too.

## PR proof

`deep-plan proof <slug>` builds `~/.claude/plans/<slug>.proof/` from every
passed browser check in the plan: one captioned key frame per step of each
run, and `proof.md`. Nothing is committed. `--attach [<pr>]` posts it to
the repo's proof destinations: the PR description by default, through `gh
pr edit --attach` (gh 2.99 or newer), which uploads the files, 50 a command; running it
again replaces its own section. It sends files off the machine, so it runs
only with `--yes`, which you pass only on a person's ok, unless the repo's
policy sets `proof.attach` to `on-pr` (policy.md). Then ship
posts it when it opens the PR and after each push, and the plan page's
"attach to PR" button posts without asking.

A ticket or page destination (Shortcut, Jira, Notion, or a repo command)
gets a plain summary, each scenario's title and result with no steps or
reasons, and, when the PR is a destination and its post worked, a link to
the PR's proof for the media. Its ticket is the
spec's `tickets` field (`{ "shortcut": "sc-123", "jira": "KEY-1" }`), else
the branch name's `sc-123` or `KEY-1`; a plan with neither skips that
destination. Each destination keeps one copy: a later post (ship's, after
each push) leaves it alone when the summary has not changed, edits the
Shortcut comment and replaces the Notion page's content when it has, and
sends Jira or the command a new post. `--again` posts anew everywhere. Where each
post landed goes to `~/.claude/plans/<slug>.proof-landed.json`, one entry
per destination; a failure never hides a post that worked.

A check render inferred from a default recipe (one the spec did not name,
added because its match covers the increment's files) is a guard run, not
the change's proof: it sits in a closed "Also ran" fold, one line each with
its recipe and the file that matched, and its frames stay out.

A plan with a scenarios check adds a Scenarios part. Each current scenario
shows the newest score the judge gave it at its current text, from any run
and any commit. The table names the commit each score came from, flagged
"not HEAD" when it is older, and the part says whether a full run has
passed at HEAD (the merge gate's question, which does not change). Each
judged scenario folds under its score, with a mark per kind of evidence the
judge kept and its count (🎬 videos, 🖼️ images, 📜 logs, 📝 other text). The
fold opens with the run's provenance: run id, commit, judge model and
profile, the engine's commit, the scenario's revision, threshold, time,
duration, and whether it was a full run. Then the judge's reason, the video
of its session, and up to six screenshots in step order (past six, the
first five and the last), each captioned with its moment in the video. A
scenario below the threshold starts open. A video over 10 MB is left out
with a line saying so, and a page scenario that kept no video says that
instead.

Each kept log (`.log`, `.out`, `.err` or `.txt`) shows its key lines in the
fold: the lines that name an error, a failure, an assertion, an exception
or a pass mark, and the last five, at most twelve, each cut at 200
characters. The whole log, its last megabyte past that, goes into the proof
folder; an empty log is named in the fold and left out. GitHub's
`--attach` takes only images and video, so `--attach` puts the logs in one
secret gist (unlisted, but anyone with its link can read it), and each fold
links its file there. A repo not known to be public sends them only on a
person's `--yes`, never by `on-pr` alone. The next post to the same PR
replaces the last gist and deletes it. If gh can't make the gist (a token
without the gist permission), the proof goes without the logs, and each
fold says why.

Every text the proof carries, its logs included, passes through
`lib/scrub.mjs` first: the home folder becomes `~`, the user and host names
placeholders, and token shapes, private key blocks, secret-named
assignments and the values of secret-named environment variables
`[redacted]`. It does not know a repo's own internal names.

A scenario whose score passed at its current wording also shows its steps
and acceptance (or its checks): it has done its job as a sealed test. One
that has not passed stays sealed, and an edit seals a passed one again
until it passes at the new wording. The hint never shows. The judge's
reason, written from the sealed text, may still say what it asked: read
the reasons before you attach. A scenario not judged at its current text
has a row and no fold. A plan with scenarios and no browser check still
gets a proof. You run `proof`, but don't open the Scenarios part of
`proof.md` yourself: show the person the folder and let them read it
before `--attach`.

## Review checks and the delivery review

A `review` check takes no recipe, run or command (`name` defaults to "code
review"; one per deliverable): deep-plan runs `lookout gate` for it.
Top-level `review.agentMayClose` (default false) is decided with the human
at interrogation time: true lets the agent resolve and dismiss findings too,
instead of only replying and marking them addressed. `review.quiz` (default
false) opens each review with lookout's ownership quiz: a question before
each high-risk group's note. It never gates. `review.reviewer` says who
reviews: `"agent"`, one fresh subagent, or `"panel"`, lookout's
`/lookout:review` workflow (a lead, three dimension finders and a skeptic on
each blocker or major, several times the tokens). Left out, it is the
repo's `.seamux/lookout.json` `reviewer`, else `"agent"`; deep-plan passes
the resolved value on every open, so a re-open follows a change to it.

`review.increments` and `review.delivery` are required, and are the human's
answer to a planning question (step 4): which increments get a lookout
review (a list of numbers, `"all"` or `"none"`; each listed increment
carries a review check), and whether the full delivery does (`true` puts
the plan in a `delivery` phase after its last increment, closed by
`deep-plan deliver`). Render refuses a spec that does not say.

On a plan with a delivery review, the scenarios check on the last
increment waits for deliver. `done` does not hold on it while it has no
verdict (or holds a pass gone stale), and `check run` with no ids skips
it. A run that failed or is running still holds. Once the review passes
(the claims check included), `deliver` starts the plan's one full judge
itself: a detached run of that check, every scenario at HEAD, carrying
nothing. It says so first, since it is 4 to 6 minutes of real model spend.
`deep-plan check wait <slug> <n>` follows it, and the next `deliver`
completes the plan on a pass. A full run that failed at HEAD is not
started again until a commit moves HEAD, and after `retry.max` failed runs
in a row deliver refuses and asks for a re-plan. `deliver --dry-run` names
the next step and takes none of them.

A fix committed for a delivery finding moves the tree past the review,
and lookout then refuses its claims and round briefs. Before `deliver`
names either step it re-opens the review on the tree now, keeping its
findings, threads and rounds, so the next brief reads what changed.

## CI checks

A `ci` check takes no recipe or command (`name` defaults to "pr checks";
one per deliverable): deep-plan waits on the branch's PR checks through
gh. Its run fails at once when the branch has no PR, or when the PR head
is not local HEAD, since a verdict must be about the tree being closed and
the engine never pushes. Otherwise it reads `gh pr checks` until nothing is
pending, up to `timeout` seconds (1800 by default). Between reads it waits
on `gh event listen` (gh 2.105+) for the PR's next check suite, push or
state change, but no longer than the poll interval (30 seconds unless
`DEEP_PLAN_CI_INTERVAL_S` sets it), so a listener that goes quiet is no
slower than polling. A listener that hangs past its own timeout is killed
15 seconds later. Where gh refuses to listen (an older gh, an account
without the Event Streams preview, or `DEEP_PLAN_GH_EVENTS=0`), the wait
says so once and polls on the interval. Other listener errors poll for one
interval and then listen again, until three in a row also turn it off. It
passes when every
check passed or was skipped. A failure names each failing check and prints
the failed Actions job's log tail. A red CI run counts toward the retry
cap; no PR, an unpushed head, gh failing or a timeout fails the check
without counting, since no CI run went red. A hand pass needs `--force`.

It runs detached (`check wait` follows it), so put it on an increment the
branch is pushed for: on an auto plan, one whose between step is
`draft-pr`, or the last increment after its push.

## Scenarios checks

A `scenarios` check takes no recipe or command (`name` defaults to
"scenarios"; one per deliverable; `threshold` from 0 to 1, default 0.8):
deep-plan runs its judge on the plan's sealed scenarios. They are written
after the grade by `deep-plan scenarios write <slug>`, and the building
session sees only their titles. The run makes a throwaway worktree at HEAD
(commit first), points HOME and the crew and cache stores at a temp
folder, starts the repo's harness from `.seamux/scenarios.json`, and has a
different model score each scenario from 0 to 1. It passes when every one
meets the threshold, and prints titles, scores and the hints the person
allowed; the reasons stay sealed. Below the plan's last increment it
judges only the scenarios whose `from` increment is reached, and prints
the rest as waiting (scenarios.md, "Which increment a scenario belongs
to"). It runs detached (`check wait` follows
it). With no check ids it starts last, once the others of the run have
passed. When it cannot give a verdict (no scenarios yet, revisions
waiting on the person, tracked files not committed) it starts no judge
and shows as `waiting`. A bad harness file or a judge that did not answer
is exit 3. Neither counts toward the retry cap. A hand pass needs
`--force`. Both the writer and the judge spend real tokens.

## After-merge checks

Some checks only the merged code can prove: the app installed from a build
of main, a plugin hook run from the kept checkout, a real device. Declare
such a check with `"when": "after-merge"` from the start. It works on
`test`, `e2e`, `browser`, `manual` and `observability` checks, and render
refuses it on `review`, `ci` and `scenarios`. A `manual` one also needs
`steps`: a list of short sentences, the ones a person follows to do it.

```json
{ "kind": "manual", "name": "the card in the installed app", "when": "after-merge",
  "steps": ["Install the app built from main", "Open a chat and look at the card"] }
```

While it is pending, `done` defers it without `--force`: the log says
"deferred until after the merge", and done prints what is owed. A failed
one still holds `done`. Keep `--force` for when something went wrong;
an after-merge check is not that.

What is owed is said plainly in three places. `deep-plan owed [slug]`
lists each check done increments still owe (after-merge ones, failed or
forced ones) and the command that records it. The PR body ship writes has
an "Owed after the merge" section, and the session-start news names them
too.

After the merge, the watch hands them over (watch.md says how). It runs
one with a recipe once, at the merge commit, in a temporary worktree, and
records the result. For the rest it hands the session each check with its
steps, and the session walks the person through them and records what they
saw. A fail files a deep-plan note and says so on the PR. Nothing is
reverted: the fix goes on a new branch off the base. With no watch, record
it yourself: `deep-plan check pass|fail <slug> <n> <id> "<what you saw>"`,
or for a recipe, `deep-plan check run <slug> <n> <id> --merge <the merge
commit>`.

A check that a re-render adds to an increment already done is marked
"added after done" and set aside while pending, so it neither holds the
increment nor counts as owed.

## Video look

When the repo's policy sets `video.paths` (policy.md, "The file")
and a plan's files touch one of those globs, a person looks at a video of
the behavior before the delivery review opens. `deliver` refuses until the
look is recorded. A plan with no delivery review is held at its last `done`
instead.

Make the video from the demo mock (`docs/demo/app/shoot.mjs`, with
Playwright's `recordVideo`) or take a judge video from `deep-plan proof
<slug>`. Show it to the person, then record their words:
`deep-plan video <slug> <file> --seen "<what they said about it>"`. When
they ask for a live demo instead, record what they saw:
`deep-plan video <slug> --live "<what they saw>"`. The look is kept with
HEAD and the files under `video.paths`. A later commit that changes those
files makes it stale, and `deliver` asks for a new one.

## Proving an increment before done

`done` is refused while any check is pending, running, needs a variant,
failed, or passed against other content than the tree now (an edit after a
pass makes it stale; a commit of what passed does not). `deep-plan check list <slug> <n>` shows each
check and what it runs.
- **Recipe-backed checks run themselves:** `deep-plan check run <slug>
  <n>` runs every one not yet passed. Cheap recipes run in the foreground;
  expensive ones detach (a deploy wait plus e2e outlasts a foreground
  command) — follow them with `check status`, block on them with `check
  wait` (exits 2 if still running at its timeout; wait again). The
  verdict is the exit code, and the log is kept.
- **A check parked on a person** (`needs-value`) blocks `done` like any
  other: answer it with `--set`, or ask the person to pick on the plan page.
- **An acquire step is the human's.** A remote check stops at
  `needs-variant` and prints what to run (a push, a channel deploy).
  Never run it yourself, even with a `go` in hand: ask the human to, then
  `check run <slug> <n> <id> --from wait` polls for the variant and tests
  it.
- **Manual and observability checks are recorded by hand:**
  `deep-plan check pass|fail <slug> <n> <id> "<what you saw>"`. Record
  what you actually observed, not that you looked — the note is the only
  durable evidence. Passing a recipe-backed check by hand is refused
  without `--force`, which is logged; use it only when the human says to.
- **A review check is lookout's verdict.** Every increment the human
  chose in `review.increments` carries one (a deliverable may also
  declare `{ "kind": "review" }`). Its command is synthesized — `lookout
  gate --plan <slug> --inc <n>` — and it passes when no blocker or major
  finding is open on the increment's review and every other finding has
  been addressed, raised or closed. An untouched minor or nit holds it,
  and the check's note names each one. With no reviewer yet,
  `check run` opens the review itself (with the plan's
  `review.agentMayClose` and `review.quiz`) and ends with `review: spawn a reviewer —
  lookout prompt <slug>-inc<n>`: then spawn one fresh reviewer subagent
  whose prompt is that command's output, and run the check again. On a
  panel plan it ends with `review: run the review panel — /lookout:review
  <slug>-inc<n>`: run Claude Code's Workflow tool with the name and args it prints
  (lookout's skill says how, and what to do without it, including in agy)
  (`deep-plan review <slug> <n>` opens it by hand). Its base is the start
  sha `go` recorded; an increment authorized before go recorded one has
  none, and `review`, `diff` and `deliver` then take `--base <sha>`, which
  is recorded as that start sha, so the check run after it needs no flag
  (refused beside a recorded sha). Fix what it finds and `lookout
  address` each finding. When you are unsure whether a minor or nit is
  real, or how to fix it, `lookout raise <id> <f#> "<why unsure>"` puts it
  to the person instead: it no longer holds the gate, and `deep-plan
  raised <slug>` lists it at the next human stop (a done that stops or
  ends the chain, any go, plain status and deliver), on the working page's
  Raised section and as a chip on the plan's Dock card, until the person
  closes it. A blocker or major waits for the human to resolve or dismiss
  it on the page, raised or not, and only then does the check pass. Never pass it by hand, and never close
  findings yourself unless the plan set `review.agentMayClose`. Like any
  check it goes stale after an edit: re-run it (it reads statuses).
  Addressed findings wait on a re-review: once the fixes are in, re-open
  the review (`deep-plan review <slug> <n>`; a brief of a tree that has
  moved on is refused), then spawn ONE fresh reviewer with `lookout prompt
  <id> --round`, which looks only at their hunks. A round is one reviewer
  on a panel plan too. A review gets two such rounds; after that, stop and ask the
  person.
- **The delivery review** (`review.delivery: true`): when the last
  increment is done the plan enters a `delivery` phase instead of
  finishing. Run `deep-plan deliver <slug>`: with no reviewer yet it
  opens lookout's review of every increment's work together (since the
  first increment's start sha, or, once the branch is rebased onto a newer
  default branch, since the merge-base with it, so the default branch's
  commits are not taken for the plan's; its brief carries every
  increment's description) and ends with `review: spawn a reviewer — lookout prompt
  <slug>-delivery` (on a panel plan, `review: run the review panel —
  /lookout:review <slug>-delivery`). Spawn one fresh reviewer, or run the
  panel, then fix and `lookout address`
  what it finds, and run `deliver` again; it completes the plan once the
  human has closed every blocker and major. The gate stays open in this
  phase, so fixes need no `go`.
- **The family review** (`review.family: true`, opt-in, on a parent with
  `review.delivery: true`): the parent's delivery reviews every member
  instead of only itself. `deep-plan deliver <parent>` is refused until
  every member is done, naming the ones that are not. Then it opens one
  review per member, `<parent>-family-<member>`, over that member's work
  since its first start sha, at its root. Each brief carries the family's
  members and the parent's contracts, so the reviewer looks at the seams.
  Spawn one fresh reviewer per review it names, side by side in one
  message, or on a panel plan run the one `/lookout:review` run it names
  over all of them; fix and `lookout address` what they find, and run
  `deliver` again. The parent is done once every
  member's review passes. It costs one reviewer per member, which is why it
  is opt-in.
- `done --force` overrides the whole gate and writes that to the log; use
  it only when the human says to, and say that you did. `deep-plan reset`
  on an increment returns every verdict to `pending` — a check passed
  against the previous attempt proves nothing about the new one.

`deep-plan obs check|pass|fail|reset` still works, on the observability
checks only.

### Earlier passes, before new work

`done` proves an increment on the tree it sees, and anything that changes
the tree afterwards can undo that: a rebase, a merge, or a later
increment's edits. After a `go` (a person's, or auto-go's after `done`),
deep-plan lists each earlier recipe-backed pass that no longer holds,
with what changed and the command that re-runs it. Plain `deep-plan status`
shows the same list while an increment is authorized and not yet
started, which covers a go given from the board or the plan pane.

The list leaves out checks with no recipe, and any pass a later done
increment re-proved with the same recipe. It runs nothing and refuses
nothing. Before the first edit, run each `deep-plan check run <slug> <n>`
it names and wait for it to finish. If one fails, fix the break first,
inside the current increment (amend the spec if the fix touches files it
does not name).
