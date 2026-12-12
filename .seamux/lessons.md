# Lessons

Rules this repo's plans learned from their misses. `deep-plan retro` adds,
merges and retires them, at most 30. Each names the paths it applies to;
a plan that touches them says how it heeds the rule (cite its id).

<!-- next: L32 -->

## L1
applies: **
from: seamux-additions inc 2 (correction cd84e8a97), 2026-11-05; seamux-additions inc 14 (correction ca4fddbf5), 2026-11-05

Never edit a plan root while any check run, detached ones included, is still going. Before the first edit, run deep-plan status: the increment you edit must be the authorized one, and the one before it done.

## L2
applies: **/probe.mjs, app/**
from: seamux-additions inc 1 (retry c4fdba2a8), 2026-11-05; chat-pane inc 1 (retry c471173b1), 2026-12-09

When a full probe or Rust suite fails, rerun the failing section alone and on main before counting it as yours; timing tests fail under load, and a run killed for a hang still counts toward the three-failure block. A test that fails only beside others may share a temp path with one of them: give each test its own.

## L3
applies: **
from: dock-density-and-hopping (correction c6c47c382), 2026-11-06

A bug or idea found mid-plan becomes a deep-plan note first. It joins a plan only when the person picks its place, through deep-plan amend with the why.

## L4
applies: **
from: dock-density-and-hopping (grade c03e73c60), 2026-11-06; landing-latency (grade c6243f494), 2026-11-22; window-keeps-focus (grade c768b8e3e), 2026-11-22; scenarios-true (grade cb8a68459), 2026-11-23; gate-leftovers (grade c6bcbfc5a), 2026-11-26; skill-evals-arms (grade c571269a0), 2026-11-29; plan-interview (grade c26589ef8), 2026-11-29; ship-watch (grade c0937e28c), 2026-11-27; judge-evidence (grade c48f785c5), 2026-12-02; judge-evidence (grade c7dec9f3e), 2026-12-02; remove-cmux (grade cd1d25b23), 2026-12-04; rebrand-regatta (grade c0aebee47), 2026-12-04; judge-retro-core (grade ce4f5d40b), 2026-12-11

A quiz question names the change it asks about, never an increment number, and states every input its answer depends on. After adding an increment or changing a decision, re-read each question whose answer it can move before the quiz is taken. When a grade fails and the person confirms the plan, the question is the broken one: reword it to state the input it left out.

## L5
applies: app/**, crew/**
from: dock-density-and-hopping inc 1 (retry c1396a3f9), 2026-11-06

When a check fails in files the increment did not touch, find that cause and record it as a risk before retrying. Run crew's probes outside the sandbox, with SEAMUX_BACKEND, SEAMUX_PANE_ID and SEAMUX_WORKSPACE_ID unset.

## L6
applies: **
from: search-preview (correction c7fd214ad), 2026-11-06; lookout-pr-window inc 1 (correction c51db7aba), 2026-11-11

When lookout says addressed findings wait on a re-review, run the --round reviewer before resolving them; resolving first skips the round. Re-open the review on the current tree (lookout open … --base <start sha>) before lookout prompt --round: the brief seals the round on whatever tree the review last saw.

## L7
applies: app/**, crew/**, lookout/**
from: board-snooze inc 3 (force cdc2dae79), 2026-11-06; turn-ckpt inc 1 (force cd7725391), 2026-11-06; turn-ckpt inc 3 (force c06141138), 2026-11-06; notification-log (correction c16682d39), 2026-11-08; sprite-switcher inc 2 (force c42c7ea9a), 2026-11-08; sprite-switcher inc 3 (force cca2f4efe), 2026-11-08; agent-runs inc 7 (force c5af3b920), 2026-11-08; bash-guard-escalations inc 5 (correction c666e5e90), 2026-11-13; remove-cmux inc 10 (force cbaafb756), 2026-12-05

A manual check that needs the merged code waits for the merge: an app change needs the app built from main, and a plugin hook or the board's page files (board.html, render.js, intent.js, served from crew's live tree) run only from the kept checkout. A branch app install (install.sh --app --from) does not carry the board's page files either, so an in-app check that needs them is planned as after-merge from the start. install.sh --app does not refresh them even from main: before the first in-app check of a board page change, run crew apply from the kept checkout, restart the app (the board does not reload itself), and confirm the live tree has the change. A plan runs those checks after its PR merges and records them then. deep-plan has no after-merge state, so the last increment closes with done --force on the person's yes, naming the deferred check. In a plan family, a child's wait for the parent's merge increment, and the child closes with a note naming each deferred check.

## L8
applies: deep-plan/**, tools/**
from: tmux-standalone inc 12 (retry cc6c529fc), 2026-11-11

When a timing check fails, read the load average during the run before retrying; a retry at the same load fails the same way.

## L9
applies: lookout/workflows/**, deep-plan/workflows/**
from: review-workflows inc 3 (review ccfe44dd6), 2026-11-11

In a workflow script, model-written text passed into another agent's prompt is fenced and named as data at every hand-off, not only the first. A merge of agents' outputs never drops a more severe or a distinct item without logging it.

## L10
applies: app/crates/**, crew/**
from: dock-many-prs (correction c4a0e799c), 2026-11-13

Code a branch's checks run never opens the person's real stores: point CREW_DURABLE_DIR, XDG_CACHE_HOME and HOME at a temp dir, or a branch build can migrate the live store before merge. After a schema change, verify it on the real store once the merged build is installed.

## L12
applies: app/ui/**
from: window-keeps-focus inc 2 (correction cd45e903e), 2026-11-22

A focus change moves where every key lands, Escape and Cmd-digits included: before planning one, try each key a non-goal names on the page as built, and ask the person about any that changes.

## L13
applies: **
from: bosun inc 4 (correction cc2b6929b), 2026-11-22

When resolving a merge conflict, resolve each conflicting hunk by hand. Never use git checkout --ours or --theirs on a file both sides changed: it takes one side's whole file and silently drops the other side's edits, and a probe can still pass with the loss.

## L14
applies: app/crates/**, crew/**
from: bosun (correction ce543aeae), 2026-11-23

A live check on a temp store also runs the background passes the app runs (seamux crew-sync, the doctor scan) and a person's input in the pane, or it misses what they change. A workspace kept out of the lists is checked against every reader that keeps its own list.

## L15
applies: **
from: bosun-gh-tls (correction c9ae3487e), 2026-11-23

At the start of a plan, run deep-plan notes and read every open note filed under its slug: the session-start hook's note list can be cut off, and a note placed on the plan can go unread until the person asks.

## L16
applies: **
from: links-open-in-place (correction cfd5ec4ef), 2026-11-23

The scenarios judge scores every scenario of the plan at each check: put the scenarios check on the last increment only, and prove earlier increments by recipes and a try on the harness.

## L17
applies: **/page/**, **/serve.mjs, app/ui/**
from: chartroom (correction cf3e45ed2), 2026-11-25; chartroom (correction c62fdcbf1), 2026-11-25

Before handing the person a page for a manual check, fetch its link to confirm it answers, and drive it in a real browser (headless Brave over its debugging port works here), using every new control the ways a person can: mouse, touch and keys. A server that prints links for people keeps them working across an idle exit.

## L18
applies: .seamux/verify.json, deep-plan/packs/**
from: chartroom inc 7 (retry ca94ce4f9), 2026-11-25

A recipe in .seamux/verify.json with a pack mark is the pack's: change the pack's copy too (bump its version and re-stamp with pack update, dropping a stale stamp so it is re-adopted), or the deep-plan probe's pack check fails.

## L19
applies: **
from: ship-and-land inc 7 (retry c8222cfe3), 2026-11-26; share-guest-pages inc 3 (retry c8293a381), 2026-12-05; chat-pane (correction cd5c00217), 2026-12-09

When a scenarios check misses a scenario for a product cause and prints no hint, ask the person for the judge's reason before the next try, and check whether the scenario asks for more than the plan promises. If it does, amend the plan to state what it promises, then run deep-plan scenarios revise so the writer proposes the scenario edit for the person. A fix that looks clean on your own data proves little: the judge builds its own world (a temp HOME, /private/var paths, system tools).

## L20
applies: **
from: ship-and-land (correction ceb39cb67), 2026-11-26

Commit the increment before running a scenarios check: the judge scores a throwaway worktree at HEAD, not the working tree.

## L21
applies: **
from: review-sharper inc 2 (correction c1810475a), 2026-11-29

Before planning a new harness, benchmark or tool, grep for what it measures by role words too (replay, harness, headless, recall, hit rate), not only by the metric's name, and cite what you find.

## L22
applies: **
from: plan-interview (correction cb1303c25), 2026-11-29

Join an increment's commit and done with &&, never ';', and confirm HEAD moved and the tree is clean before done or the next go: after done the gate refuses git commit, and go stamps HEAD as the next increment's start.

## L23
applies: bash-guard/**
from: ship-watch inc 16 (retry c92027456), 2026-11-28

A change to bash-guard is compared with the version before it over generated commands, in and out of a watch, on the whole decision (refused, asked or allowed). Every command that became looser is listed and tied to a line in the plan before the increment is done.

## L24
applies: **
from: guard-dry-run (correction c35524361), 2026-11-29

When the person asks Claude to answer a plan's alignment quiz, answer it on their word, but say so in the summary, and ask them to read the decisions and non-goals before the first go: a quiz Claude answers checks the plan against its own key, not the person's model.

## L25
applies: app/**, crew/**
from: bosun-unattended inc 4 (retry cfd281ec7), 2026-11-29

When comparing a flaky test on main and the branch, run it the way the check runs it, with the same HOME and stores: a run on an empty home can't show a failure that comes from the person's real stores, and a test that reads them gets its own home.

## L26
applies: app/crates/**, crew/**
from: remove-cmux inc 10 (retry cd1a45226), 2026-12-05

When a behavior moves off a retired backend, carry over how that backend recorded the fact it acts on (cmux's custom_title for a person's title), not a guess from other fields. A guess fails on records written without the mark.

## L27
applies: **
from: harness-vendors inc 10 (correction c8fddd218), 2026-12-06

deep-plan check run <slug> <n> with no check id also starts that increment's scenarios check, which spends real tokens. While a scenarios check waits on the person's review or word, run the other checks by id.

## L28
applies: **
from: tmux-server-survival (correction cba01f5cf), 2026-12-07

Before editing a file the increment did not list, run deep-plan policy show <file>; on an auto-go increment, a supervised path stops for the person's go first.

## L29
applies: app/ui/**
from: multiplayer-prompts inc 5 (retry c0c10604d), 2026-12-08

A visual state on the xterm terminal (a dimmed cursor, a highlight) can't be styled with CSS, because WebGL draws it: set it through the theme, and check it by comparing pixels. 'Dimmer' means less contrast against the background, measured, not just a different colour.

## L30
applies: app/crates/**
from: chat-pane inc 8 (retry c2add044a), 2026-12-09

Test a long-running process through the path that starts it for real (its CLI main), not only its library entry: setup there, like a blocked signal mask that a child inherits, changes behavior library tests never see.

## L31
applies: app/ui/**, docs/demo/**
from: chat-workflow inc 6 (retry c1752d886), 2026-12-09

Before a scenarios check, drive each scenario's promise on the demo as the person meets it: what is gone after an action, what covers what, where focus lands, and that the demo holds every case the promise names. Check what is drawn against the spec's words, not the design chart.
