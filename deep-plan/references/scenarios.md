# Scenarios: acceptance checks the building session never reads

## Contents

- [What a scenario is](#what-a-scenario-is)
  - [Checklists](#checklists)
- [Writing them](#writing-them)
- [What the building session sees](#what-the-building-session-sees)
- [The judge](#the-judge)
- [Evidence](#evidence)
  - [Promoting a walk-through to a test](#promoting-a-walk-through-to-a-test)
- [The harness](#the-harness)
  - [Named harnesses](#named-harnesses)
  - [A worked example: a Next.js shop](#a-worked-example-a-nextjs-shop)
- [The person's page](#the-persons-page)
- [When the plan is amended](#when-the-plan-is-amended)
- [When a scenarios check fails](#when-a-scenarios-check-fails)

## What a scenario is

A scenario is a story a user or caller lives through: steps taken from the
outside (a command, a page, a request) and what a person would accept as
working. A plan's scenarios are drafted by a separate writer from the
approved plan, kept in a sealed folder outside the repo
(`~/.claude/deep-plan/sealed/<slug>/`, mode 0600), and scored by a judge
that runs the change. The building agent never reads them, so they test
what the plan promised, not what the agent chose to build.

A deliverable asks for them with a check of kind `scenarios`:

```json
{ "kind": "scenarios", "threshold": 0.8 }
```

It names no recipe or command, one per deliverable. `threshold` (0 to 1) is
the score every scenario with one free expectation must meet (a
checklist passes only when every check holds); left out, it is the repo's
`.seamux/scenarios.json` `threshold`, else 0.8. A repo policy may require
one (`scenarios.require` in `.seamux/policy.json`, limited to some files by
`scenarios.paths`), and render refuses a plan that ship would act on alone
without it.

`"engine": "root"` judges with the deep-plan in the plan's own checkout
(`<root>/deep-plan/lib/judge.mjs`) instead of the one running the check. Use
it on a plan that changes deep-plan's writer or judge, so the branch is
judged by its own code. `deep-plan scenarios write <slug> --engine root` and
`scenarios judge <slug> --engine root` do the same by hand. Neither ever
moves the shared engine pointer, and a root with no deep-plan of its own is
refused with why. The verdict records which deep-plan judged and at what
commit; `scenarios list` and the page say when it was the branch's own.

### Checklists

A scenario's expectations are a checklist: 3 to 6 checks, each a yes or
no. A check has an id (`e1` to `e9`), a short label of at most 60
characters, and its expectation. The writer fixes the checks when it
writes the scenario, and the person can edit, add or drop them on the
page. The judge answers each check by id, met or missed, with the
evidence that backs it. A scenario passes only when every check holds,
so a checklist's verdict reads "4 of 5" and the threshold plays no part
in it.

The builder may see a label, never its expectation. So a label says
which part of the story a check covers ("one row per agent") without
saying what a pass looks like. Validation refuses a label that repeats
six or more words in a row from its own expectation, and the writer's
labels are cut back to `check e<n>` when they do.

A scenario has either checks or one free `expect`, never both. One with a
free expectation keeps the old 0 to 1 score against the threshold. That
is how scenarios written before checklists still work, and how one stays
whose split the person turned down (it then shows "no checklist").

**Splitting an old scenario.** When a scenarios check finds a due
scenario with one free expectation that the person has not turned down,
the writer proposes splitting it into a checklist before anything is
judged. The check gives no verdict, does not count toward the retry
cap, and prints the titles waiting, as after an amend. The person
answers on the page: accept and the scenario judges by its checks from
then on, reject and it keeps its one expectation and its score.
`deep-plan scenarios revise <slug> --checklist` asks the writer at once.
A scenario the writer could not split is not asked about again until its
text changes. When the writer itself does not finish, the scenarios are
judged as they are, and check runs do not ask it again for a day;
`scenarios revise --checklist` asks it at once. Closed plans are never touched.

### Which increment a scenario belongs to

Each scenario carries `from`: the first increment of the plan it can be
judged at. The writer sets it from the plan's increments, taking the last
one a scenario needs. The person can change it on the scenarios page,
within the plan's range, and after an amend the writer may propose a new
one. A scenario without it counts as increment 1, so scenarios written
before it existed are judged at every increment. It is not part of the
scenario's text, so changing it keeps its verdicts.

A scenarios check on increment n judges, or carries, only the scenarios
whose `from` is n or lower. Each of the others prints as `wait` with the
increment it waits for. It gets no score and counts neither toward the
pass nor toward the retry cap. When none is due, the check passes with
nothing judged and saves no verdict. A check on the plan's last
increment, and `scenarios judge` by hand, judge every scenario. A run
that left some waiting is not a full run, so it never stands in for the
full run before merge.

## Writing them

Once the grade passes, run:

```
deep-plan scenarios write <slug>
```

It starts a fresh headless model with no tools, no settings and no
`CLAUDECODE`, given only the approved snapshot and the repo's harness and
style, each fenced as data. It prints how many it sealed and their titles.
It spends real tokens. `--model` picks the writer (default opus, or the
repo's `writer`). Run it again only with `--force`; once the person has
edited them, writing them again is theirs.

The writer keeps each scenario to the plan. Its prompt says to expect only
what a plan sentence promises, adding no detail the plan does not give; to
name no command, function, file or page the plan does not name as part of
its promise; to write nothing a non-goal rules out; and to write nothing
the harness cannot run, using a named harness that can. The reviser
follows the same rules after an amend.

Each scenario quotes its `basis`: one to four plan sentences its
expectations rest on, copied word for word. The engine looks for each
quote in the approved plan and the live one, ignoring spacing, case,
markdown marks and quote styles. A quote of fewer than four words is too
short to tie to a sentence: the page marks it "too short to check". A quote it cannot find marks the
scenario "no basis in the plan" on the person's page; the scenario is
kept, and the person decides whether it asks for more than the plan
promises. The basis is sealed with the rest and is not part of the
scenario's text, so it never moves a verdict. An edit to a scenario's
steps or expectation that brings no new quotes drops the old ones, and
the page then says no basis was given.

## What the building session sees

`deep-plan scenarios list <slug>` gives the count, the titles and each
one's `from` increment, the last
scores with each failing one's cause (a checklist reads "4 of 5", with
the label of each missed check and that check's cause when it differs),
each scenario's two scores before
those (of its current wording only), how many evidence files back each
score, and how long the last run took. That is all. A score that moved on runs where nothing the scenario tests
changed may be the judge's noise; a drop right after your change is yours
to explain before you call it noise.

The gate refuses a Read, Grep, Glob or Bash that names the sealed folder,
in any spelling it can see, anywhere in a Bash command (a heredoc, a quoted
string or an inner `bash -c` included). A double star the shell expands
walks any depth, since a command can set globstar or dotglob itself. In
text the shell does not expand (a heredoc body fed to python, a quoted
argument), a double star never stands for the data root `~/.claude`, so a
JSDoc `/**` passes, while `~/.claude/**` or `~/.c*/**` there is refused.
Each refusal goes in the access log of the plan it
names, else the plan of the session's own folder, else a shared log beside
the plans (`access.log` in the sealed folder), never in every plan's.
`scenarios access <slug>` lists a plan's, and a verdict says how many
there were. `scenarios show` and `scenarios edit` are the
person's, refused from a session.

Do not try to read the scenarios by any route: a subagent, another
session, an MCP file server or a spelling the gate misses all defeat the
check, and the access log is how a person finds out.

## The judge

`deep-plan check run <slug> <n>` runs the judge for a scenarios check. It
is expensive, so it runs detached; `check wait` follows it. It:

1. makes a throwaway worktree at HEAD, so commit first: uncommitted work is
   not judged;
2. points HOME, XDG_CACHE_HOME and CREW_DURABLE_DIR at a temp folder for
   everything the change runs, and drops deep-plan's store overrides. The
   bin folder of the node running deep-plan goes first on PATH, so a
   version manager's shims (asdf, nodenv), which find their version through
   the home folder, do not break `node`, `npm` and `npx` there. CARGO_HOME
   and RUSTUP_HOME name the person's when unset, for the same reason;
3. starts the repo's harness, if it has one. Scenarios on a named harness
   are judged in a run of their own, one harness after another
   ([Named harnesses](#named-harnesses));
4. runs a different model (default sonnet, or the repo's `judge`) headless
   on the scenarios this run judges (all of them, or on a retry only the
   failing ones; see below), with Bash, Read, Grep and Glob only, from an
   empty folder beside the checkout, with no settings loaded; its shell
   cannot push, run gh or change remotes. On macOS it runs under a
   sandbox profile, so nothing it starts can signal a process outside it
   ([What a run cannot touch](#what-a-run-cannot-touch));
5. answers each check of a checklist met or missed, with the evidence that
   backs it, or scores a scenario with one free expectation from 0 to 1.
   It tags each `ui` or `cli` and lists the evidence it kept
   ([Evidence](#evidence)). The check passes when every checklist held
   every check and every other scenario met the threshold.

A check counts as met only when the judge kept evidence for it in that
scenario's own folder of the evidence run (a file in `s6/` backs nothing
for `s7`), and a `ui` scenario needs a screenshot. A check claimed without
that is missed as `unbacked`. A check, or a scenario, the judge's answer
left out is missed as `unscored`. Neither is the change's fault, and a
rerun may answer it. The saved score stays a number from 0 to 1 (met over
the number of checks) beside `met`, `of`, `pass` and each check's answer
(ADR 0141, ADR 0142).

What the check prints is all the building session gets: each scenario's
title and score, a failing one's cause, the label of each check it
missed, how long each phase took (setup,
ready, judge, teardown, summed over the harnesses) and what the judge cost, and a hint under a failing one only
when the person allowed that hint. The judge's reasons and transcript stay
sealed.

On a second miss in a row there is one more line. With each score below
1 the judge gives `saw`: one sentence of what it observed the change do,
with no steps and no expectations. When a scenario falls short and the
newest earlier run also had it below the threshold, with the same text,
its saw line prints under it. The first miss shows no saw line, and a run
where the scenario was not judged (`start`, `unscored` or `unbacked`)
does not count as a miss. The engine
cuts the line at 200 characters and drops it when it repeats six or more
words in a row from the scenario's steps, expectation or any check's
expectation. The person's page
shows every saw line and whether the builder was shown it.

### What a run cannot touch

The judge's shell sees the person's process table, so a `pkill` there
could end their own programs. Three things stop that:

- On macOS the judge's claude is started through `sandbox-exec` with a
  profile that denies every signal to a process outside the sandbox. It
  holds for `sh -c`, a script the judge writes, and anything else its
  shell starts. The judge can still stop what it started itself. The
  harness's own setup, start and teardown steps run outside the profile.
- Where `sandbox-exec` is missing, or cannot apply the profile, the judge
  runs without it and the run says so in a line of its own. There the
  denied commands (`kill`, `pkill`, `killall`, tmux's `kill-server` and
  `kill-session`) catch only the plain case.
- When the judge itself runs inside another sandbox (deep-plan judging
  deep-plan, say), macOS lets its sandbox signal the processes of the one
  around it. The profile still shields programs outside every sandbox, and
  the run says in a line of its own that it is nested.
- The judge's env carries none of the person's terminal ids, so a bare
  `tmux` reaches the run's temp server, never theirs.

The judge tells a leftover group by signal 0, never `ps`: inside a
sandbox macOS will not run the setuid `ps`, so a judge judging deep-plan
itself would see every group as empty.

The judge's claude runs in a process group of its own. If the judge
itself is killed (a Ctrl-C, a runner's timeout), a small watcher ends that
group, so the judge's tools do not run on.

When a run ends, the judge ends what it left running: the server it
started, the judge's own process group, and anything a setup or teardown
step left in the background. A process that moved itself to a new session
is not found this way. The temp folder is removed after that, and an
error there is printed on stderr without replacing the run's summary. On
macOS the run holds the machine awake with `caffeinate` until it ends.

The cause is the judge's word for why a scenario fell short:

- `product`: the change runs and does not do what the scenario expects.
- `harness`: the judge could not run what the scenario needs (the server,
  a mock, a tool), so the change was not really tried. The judge also says
  `world` when what fell short was the world it was given (a mock or the
  demo data lacked the case, a fixture was missing); the engine then
  records `harness` in place of `product` or no cause. A `scenario` cause
  stands, and so do `unscored` and `unbacked`.
- `scenario`: the scenario asks for something the change could not be
  expected to do as written.

Two are deep-plan's own: `start`, when the harness's setup or server did
not come up so no judge ran (the check prints the log's tail; the change
may be what broke it), `unscored`, when the judge returned no answer for a scenario or for
one of its checks, and `unbacked`, when it said a scenario or a check
held but kept no evidence for it in that scenario's own folder, as the
next section asks. A checklist's cause is the judge's when it saw a
check miss, else `unbacked`, else `unscored`; each missed check carries
its own.

Every failed run counts toward the retry cap, whatever its cause: the
checkout is the builder's, so a judge it could talk into saying `harness`
must not buy it free retries.

### Retries, and the full run before merge

A retry judges less. When the newest run that judged anything did not
pass, the next check run judges only the scenarios that fell short there,
were left unscored or unbacked, were edited since, or are new. A checklist
that missed any check is judged again whole: only a scenario that passed
(every check held) is carried. It carries the other
scores from that run, each marked with the commit it was judged on. A first
run, a run after a pass, and a run after a harness that never came up judge
every scenario.

A carried pass is not trusted to merge, since a later commit may have broken
it unseen. `deep-plan scenarios judge <slug>` always judges every scenario,
and a plan with a scenarios check completes only once the newest full run
passed at HEAD. With a delivery review, `deliver` starts that run itself
once the review passes, and the last increment's scenarios check does not
hold `done` (checks.md, "Review checks and the delivery review"): one run
after the review's fixes ends the plan. With no delivery review, the last
`done` refuses without it. Ship's scenarios gate waits on the
same run. A full run saved before verdicts recorded this counts as one.
When the newest run was a retry or left scenarios waiting, the refusal says
so: only a run that judged every scenario counts.

A full pass on another commit still holds after a rebase that left the
plan's own patch unchanged. A full run records the merge-base with the base
branch and the `git patch-id --verbatim` of the diff from there to its head
(whitespace counts).
When HEAD's diff from its own merge-base has the same patch-id, the pass
holds, and the refusals, ship and the PR proof say it was carried from the
judged commit. Any other change to the plan's diff, a conflict resolution
included, needs a new full run. A run saved before verdicts kept their
patch carries the same way while git still has its commit. Main's own
changes are not judged beside the plan's after such a rebase, which is
the same as merging the branch without rebasing it.

Some runs cannot give a verdict, and check run knows it before starting
one: there are no scenarios yet, proposed revisions wait for the person,
or tracked files are not committed (the judge scores HEAD). Then it starts
no judge. It says why, logs that the check waits, and shows it as
`waiting` in `check list`, status and the working page. The check is
still stored as a fail, so `done` stays shut, and it does not count toward
the retry cap. Run it again once the cause is gone.

With no check ids, `check run` starts the scenarios check last, and only
once every other check of that run has passed, none waits on a person's
acquire step, and none is still running.
Otherwise it says the judge was not started and why. Naming the check
(`check run <slug> <n> <id>`) starts it regardless.

The judge's model call is tried twice more, after a pause, when it fails
on the network or an overloaded service. An expired sign-in is not
retried: the run says to sign in with `claude` in a shell. A run that hits
its own time limit is not retried either. All tries share the one
`--timeout`, so a retry gets what is left of it and none starts with under a
minute left. Before each retry the judge empties its evidence folders and
resets its checkout to HEAD; what the harness set up carries over. Each
try's cost counts. A status code counts as the API's only when it says so
(`API Error: 529`), never a number in the run's own text.

Exit 3 is no verdict: no scenarios yet, a bad harness file, or a judge that
did not answer. With several harnesses, a judge that did not answer on
one leaves only that harness's scenarios `unscored`; the run is no verdict
only when no harness's judge answered. It fails the check without counting toward the retry cap.

## Evidence

The judge keeps what it judged by. Its shell gets `EVIDENCE_DIR`, a
folder in the judge's temp folder with one subfolder per scenario, and its
prompt asks for:

- a video of every scenario on a page: Playwright's `recordVideo`, saved
  as `<id>/video.webm` once the browser context closes;
- a screenshot after every step on a page, listed with `at`, its seconds
  into the video, so the person can jump to that moment; a Playwright
  trace (`.zip`) too when the scenario is about motion or timing;
- every command it ran, with its output and exit code, in a text file;
- every script it wrote to drive the change (a Playwright `.mjs`, a shell
  script), saved in `<id>/scripts/` before it runs it from there.

Each score names its kind (`ui` for a page someone looks at, `cli` for
commands and their output) and lists its files with a note on each.
deep-plan keeps only listed paths that are regular files inside the
folder and that the sealed copy below holds. A score at or above the
threshold with none left, with no kind, or a `ui` score with no picture
among them, counts as `unbacked` (0). For a checklist the same holds
check by check: a check is met only with evidence of its own kept in
the scenario's folder. A `ui` pass with no video keeps its
score and is marked `noVideo`; `check run` counts those, and the page says
so. A still's `at` is kept when it is a number from 0 and the scenario kept
a video (with more than one, the still names its own in `video`);
otherwise the time is dropped and the still stays. A score below the
threshold needs no evidence. A retry carries a pass only while its evidence is still kept;
one whose folder was pruned is judged again.

Before the scores are held to it, the whole folder is copied into the
sealed folder as `evidence-STAMP/`, beside that run's `judge-STAMP.json`.
Each run's copy is capped at 100 MB, the files the scores name first
(files past the cap are listed as dropped), links are not followed, and only the last five runs are kept, as
with transcripts. A carried score keeps its own run's stamp. The scenarios
page leads each score's evidence with its video, with a mark at each
still's moment, and shows its pictures under it as a strip in step order
(open when the scenario fails). A click on a timed still moves the video to
that moment and pauses it, and the still's expand control opens it in a
lightbox that steps through the strip with the arrow keys; an untimed still
opens the lightbox on a click, and a modified click opens a new tab. A
trace is there to download, and the start of each text file shows, all
fetched from the page's own path with its key (`?file=STAMP/<path>`, which
answers a byte range so the video can seek; so does the board's proxy in
the app). Text the judge saved, html and scripts included, is served as
sandboxed plain text. The open page keeps itself current: it polls a
stamp of the plan's sealed files (`?stamp=1`, behind the same key) and
reloads in place when a verdict, the writer's revisions or an edit land,
keeping the scroll and an open edit card. It waits while the person types
in an edit card, the lightbox is open or a video plays. A scenario's kept scripts show with its
text files whether its score listed them or not. The building session sees
only how many files back each score.

The evidence can go on the PR too. `deep-plan proof <slug>` adds a
Scenarios part: each scenario's newest judged score at its current text,
from any commit, with its run's provenance, its reason and up to six
screenshots. A scenario that passed at its current wording also shows its
steps and acceptance; one that has not stays sealed, and the hint never
shows. A reason is written from the sealed text and may say what it asked.
`--attach --yes` uploads it on the person's ok (PR proof in checks.md).
Once on the PR, all of it is readable by anyone who can read the PR, the
building agent included, so a passed scenario judged again later tests
less than a sealed one would.

### Promoting a walk-through to a test

For a flow that exists only after the plan, the judge writes the Playwright
on the spot. Once the scenarios have done their job, the person can keep
it as a regression test:

```
deep-plan scenarios promote <slug> <scenario id> --to e2e/promoted [--force]
```

It copies the scripts of the newest kept run that scored that scenario at
or over its threshold into the folder (inside the plan's root, layout kept,
an existing file only with `--force`), and prints a recipe for
`.seamux/verify.json` that runs the script the score listed (`default:
false`, matched to the folder). The recipe and the files are the person's
to review and commit; the script expects what its harness exported
(`BASE_URL` and the like). Promote is the person's, like `show`: the gate
and the CLI refuse it from a session, since the script walks the sealed
steps.

## The harness

`.seamux/scenarios.json` says how to run the change for the judge, and how
the writer should write. Every field is optional:

```json
{ "harness": { "setup": "npm ci", "start": "npm run dev -- --port $PORT",
    "ready": "curl -fsS -o /dev/null http://127.0.0.1:$PORT/",
    "export": { "BASE_URL": "http://127.0.0.1:$PORT" }, "timeout": 180 },
  "style": "Write each scenario as a visit to $BASE_URL ...",
  "writer": "opus", "judge": "sonnet", "threshold": 0.8 }
```

`setup` runs to completion, `start` runs for the whole judging and is
stopped after, `ready` is polled until it exits 0, and `teardown`, when
given, runs last whatever happened, after a failed setup or ready too.
`$PORT` is a free port. Each export reaches the judge's prompt and its
shell. A harness that never gets ready fails every scenario on it, which
is a verdict: the change does not start. A pack can write this file
(`deep-plan pack add`).

Any of the four steps may name a recipe instead of a command:
`"setup": { "recipe": "app-ui" }` runs that recipe's `run` from
`.seamux/verify.json`, in its `cwd`, with its `env` on top of the sandbox's
(`${worktree}` is the judge's checkout). The harness then builds the way
the checks do, from one copy. The recipe's own `timeout` holds for its
step. A recipe the file lacks, one with `steps` instead of a single `run`,
one with `prereqs` or `uses` (which the judge would not probe or take), or
one whose env takes a `${slot}` is a config error naming it, and the judge
gives no verdict. A pack's scenarios block is checked for the step's shape
only, since its recipes land with it.

The person's environment reaches a harness only by name. `env` lists
variables its commands get (a deploy token); `judgeEnv` lists ones the
judge's shell gets as well (a login it needs to act as a user). A name in
`env` alone is unset in the judge's shell. Every harness command also gets
`HARNESS_CACHE`, a folder per repo under the person's cache that outlives
the run (an incremental build goes there), and `HARNESS_NAME`.

### Named harnesses

A repo with more than one way to run the change names them beside the
default:

```json
{ "harness": { "start": "…", "ready": "…", "export": { "BASE_URL": "…" } },
  "harnesses": {
    "qa": { "description": "the change deployed to a QA stack",
      "setup": "./deploy-qa.sh", "ready": "curl -fsS \"$QA_URL/health\"",
      "teardown": "./undeploy-qa.sh", "export": { "BASE_URL": "$QA_URL" },
      "env": ["QA_DEPLOY_TOKEN"], "judgeEnv": ["QA_URL", "QA_LOGIN"], "timeout": 900 } } }
```

A name is lowercase letters, digits and dashes, and not `default`. A
scenario's `harness` field names one; without it the scenario runs under
the default. The writer and reviser see each harness with its
description and set the field where a scenario needs one. The person
edits it on the page (empty is the default). It is part of the
scenario's text, so changing it judges the scenario again.

The judge runs each harness's scenarios in turn: the default's first, then
the named ones in the file's order. Each run starts its harness, judges,
stops it, and runs its teardown. A harness that does not come up, or a
name the file lacks, scores `start` for its own scenarios only; the
others are still judged, and the run is not full. Each run's judge
prompt names only its own scenarios.

### A worked example: a Next.js shop

The first repo set up this way was a Next.js shop whose Playwright suite
builds two variants with mocked services (MSW). What it needed, and what
went wrong first:

- **One build script, two harnesses.** `e2e/lib/serve.sh <variant>
  build|start` sets the suite's mock env. The `e2e-build-<variant>`
  recipes run it, and each harness names its recipe as `setup`. It
  installs dependencies only when the lockfile is newer, and keeps npm's
  cache and the browser in `HARNESS_CACHE`. After the first run, setup
  took 40 s.
- **A build folder of its own.** The first try reused the suite's build
  folder, and a scenario on the suite's servers failed. Next also adds
  each build folder's types to `tsconfig.json`, so a build left the tree
  dirty until those lines were committed.
- **Commit `.seamux/verify.json`.** It was untracked in the kept
  checkout, so a fresh worktree had no recipes.

The judge drives the pages most reliably through the suite's own helpers.
They moved to `e2e/lib/site.ts`, plain functions over a Playwright page
that import only types, so node runs the file as it is. Each helper waits
for its target and throws an Error naming the step that did not happen.
The style names every helper and how to import it, and the kept scripts
used them. `e2e/fixtures.ts` wraps each one in `expect` for the suite. A
bare re-export cost a run, because a scenario held the plan to its word.

The writer also wrote scenarios about the app beyond the change. Two
found real bugs as `product`: the image optimizer fetching mock URLs from
a real host, and focus dropping to the body after a wizard step. One had
a premise that no longer held, as `scenario`. The person removed all
three and filed the bugs as notes. The cap counts every failed run, so
when a scenario fails for something outside the plan, ask the person
first.

One scenario scored 0.75, 0.90 and 0.75 on two commits; the
reason on the page, not the score, said what to fix. A full run of
eight to eleven scenarios took 4 to 9 minutes and cost $0.42 to $0.83.
A run after a small amend that carried seven passes cost $0.12. `done`
still wants a full run at HEAD.

## The person's page

In the regatta app, a plan with sealed scenarios has a Scenarios tab beside
its plan tab in the Dock, marked when revisions wait on the person or the
last run failed; the plan's Wake row has a scenarios entry that opens it.
The app reads the page's key from the sealed folder itself and adds it to
the tab: crew's intent server forwards `/scenarios/` to deep-plan, which
checks the key, and never hands the key out, since any local caller (the
building session too) can reach it. Elsewhere,
`deep-plan scenarios show <slug>`, run by the person in their own shell,
opens the scenarios page: each scenario's steps, what to accept, the hint
and whether the builder may see it, the last scores with the judge's
reasons and causes and the scores before them, any proposed revisions, and
the access log. They edit and save there, or in an editor with
`scenarios edit`. The page is served behind a key kept in the sealed
folder, not serve's token, and its address is printed only to a terminal.
deep-plan makes the key when it writes the scenarios. The page wears the
Everforest palette and roles the plan and review pages wear
(`tools/theme_sync.py` keeps them in step), and follows the app's light or
dark setting.

## When the plan is amended

A sealed scenario keeps testing the plan as the writer first read it. So
`deep-plan amend`, on a plan with scenarios, marks them stale. The mark
lives in the sealed folder (`revisions.json`), where the building session
cannot clear it.

The next scenarios check runs the writer again before it judges anything.
The writer gets the amendments, the live plan, the approved one and the
scenarios, each fenced as data, and proposes only the edits, removals and
additions the amendments force. When it proposes none, the scenarios are
current again and the judging goes on. When it proposes some, the check
gives no verdict and does not count toward the retry cap. It prints the
existing titles the proposals touch and how many are new, never their
text. A proposal can give a scenario a new checklist, and an edit to a
scenario's checks counts as an edit to its text, so its verdicts start
over. `deep-plan scenarios revise <slug>` runs the writer at once.

The person answers on the scenarios page. Accept applies a proposal as
their own edit, reject drops it, and "Keep them all as they are" drops every
proposal. Once the last one is answered the mark clears, and the next check
judges. An amend while proposals wait drops them, and the writer drafts
again against every amendment since the scenarios were last current. If
that new draft proposes nothing, the mark still waits for the person to
confirm the scenarios as they are, so amending again cannot talk a waiting
revision away. While the mark stands, no full run counts as a pass, so the
last `done`, `deliver` and ship wait too.

## When a scenarios check fails

Read the titles, scores and causes, and any hint or saw line. On
`product`, fix the behavior the title names, and for a checklist the
missed check's label says which part; on a repeat miss, the saw
line says what the judge observed, so fix toward the behavior it shows
missing rather than guessing again. On `harness`, file a `deep-plan note` on what the
harness lacks: `.seamux/scenarios.json` and any mock it serves are the
developer's. On `scenario`, name the title to the person. When the check
waits on the person's revisions, tell them and work on something else:
the check judges again once they have answered. Do not ask for the scenario text, and do not weaken the plan's
promise to get a pass. A failure counts toward the retry cap like any
recipe; after three in a row the increment blocks, and you stop and
re-plan. A scenario that seems wrong is the person's to edit: say which
title, and why.
