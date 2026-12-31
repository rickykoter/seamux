# Changelog

Notable changes to regatta (called seamux before 2026-12). Dates are release dates; the repo is the source of
truth. Since 0.3.0 the plugins run from the checkout (a folder marketplace), so
an entry is live after `/reload-plugins`, and crew's after `crew apply`.

## Unreleased

- **"Needs you" on the board means it again.** A command bash-guard held stops
  counting two hours on, once its turn has ended. It moves to an Unanswered
  section with a dismiss on each row and a Dismiss all, and ⌘. no longer stops
  there. A question from Claude never goes old.
- **A card names everything that is wrong.** Under its state, an "Also" line
  for each other thing (a failed landing, red checks, a held command) carries
  the buttons that answer it.
- **Badges say how long.** "Needs you · 19h", "Uncommitted · 5h", "Idle · 11d",
  and of two cards that ask alike, the one waiting longer comes first.
- **Clear out merged worktrees in one go.** A Merged shelf on the board counts
  every worktree GitHub says landed, with a workspace or without. Its Reclaim…
  opens a window that checks them all, ticks the ready ones and says why the
  others wait. Force… gets past what holds one: changes go to a stash, ignored
  files move to `~/.claude/crew/reclaimed`, unmerged branches stay, and each
  unfinished plan it overrides is named first.
- **Reclaim knows a squash merge.** It goes by the merged pull request, and
  then deletes the local branch when GitHub has its last commit.
- **`deep-plan protects` names every live plan at a folder.** A finished plan
  no longer hides one still going.
- **Pin up to three workspaces to the top of the board.** Pin to top is in each
  card's ⋯ menu. Drag to reorder.
- **Long chats open much faster.** A chat shows as soon as its newest turns
  are drawn, and the older ones fill in behind them, holding off while you type
  or scroll. Search, the outline and jumps still reach every turn, and the
  marks beside the chat show once it is all there.
- **Swapping chats leaves nothing of the old one behind.** While a chat loads,
  the last one's cards, notices, queue and status go, and Stop and the pills
  are off; the box is ready with the new chat's draft. Esc no longer stops the
  chat still loading, and a message on its way when you swap no longer comes
  back as a draft or holds up the other chat. Enter, or an image added, while
  a chat loads goes to that chat.
- **A call blocked because auto mode's check didn't answer says so.** Its card
  no longer calls that a refusal by auto mode.
- **Checking pull requests costs much less in the background.** Every few
  minutes the app started one GitHub command per workspace. It now asks about
  a repo's branches together, and picks the same pull request for each.
- **The board no longer checks every worktree for uncommitted work over and
  over.** It looks again only where something changed.
- **A running background command costs almost nothing to keep track of.** The
  app searched every open file on the Mac every ten seconds to see whether it
  was still going. It now looks again only when the command's process ends.
- **A working chat uses far less CPU.** The sea, the crew and a running
  agent's border look the same, but moving them no longer redraws the whole
  window on every frame.
- **Terminals run on xterm.js 6.** Find in a pane (⌘F) now shows the current
  match in the selection's colour, apart from the other matches. A selection
  clears when the pane's height changes.
- **A pane's bell, topic and shell are noticed again.** A pane that rings the
  terminal bell counts as waiting on you until you look at it. Search and the
  palette find a terminal session by the topic Claude gave it. When a command
  in a pane's ⌘J shell ends, ⌘. takes you there until you visit. (Only a
  command the app had seen running counts: a short one can be missed.)
- **Quiet chats sleep.** A chat nobody has used for a day, or for 10 minutes
  in a tucked or snoozed worktree, stops its Claude and gives back the memory
  it held (about 200 MB in one try). It stays open and readable; your next
  message wakes it on the same session, with the mode, model, effort and
  Remote Control it had. Remote Control is off while it sleeps. A chat opened
  before this update can sleep only once it is restarted.
- **Many open sessions cost much less in the background.** An idle session's
  status entry asked deep-plan about its plan every 30 seconds, and whenever
  any plan on the machine moved. It now asks when a plan of its own moves,
  and every 5 minutes when it has none in progress. A worktree waiting to
  park no longer starts three processes per open pane every 4 seconds, and a
  turn's diff no longer starts git once per remote branch.
- **The chat's divider catches where the chat is full.** Dragging it, the
  divider stops where the chat's reading column reaches its full width
  (813px), holds until you pull about 20px past, then catches up. Left there,
  the chat keeps that width as the window resizes. Arrow keys and a trackpad
  stroke stop on it too.
- **Lookout and deep-plan pages fit the pane beside a full-width chat** (about
  575px on a 16-inch Mac, 360 on a 14-inch). Lookout's file list folds to one
  bar with the file's place and a step each way, line numbers take less room,
  a wrapped line of code hangs under its own indent, and the Overview's
  headlines get two lines. A plan's wide diagrams keep a readable size and
  scroll, its End state map opens on the plan's own files, and lists lose
  half their indent.
- **Refs in chat replies are chips.** A GitHub `#412` (the chat's own repo)
  or `owner/repo#412`, a Shortcut `sc-1234` and a Jira `ABC-123` in a
  chat reply show as small pills that open in the browser, and so does a
  link to a pull request, issue, story or ticket whose text only names it.
  A GitHub chip takes its state's colour (open, merged, closed, draft) and
  shows the pull request card on hover. Jira keys need `jira_site`; Shortcut
  needs the new crew option `shortcut_workspace` (or `./install.sh
  --with-shortcut=SLUG`). Look-alikes such as `UTF-8`, `SHA-256` and a
  list's `option #2` stay text.
- **Dependencies upgraded.** CI runs on Node 24, and its actions moved to
  the releases that run on Node 24 (checkout, setup-node, setup-python and
  upload-artifact, all v7). The app's pages build with TypeScript 7 and
  Vite 8, and bpmn-js is at 18.33.1 in the app and in lookout's vendored
  viewer. The Rust crates take ureq 3, rusqlite 0.43, crossterm 0.29,
  sha2 0.11, pulldown-cmark 0.13, base64 0.23 and tauri 2.13, with a fresh
  lockfile. xterm.js stays on 5.5: 6.0 rewrote the viewport the panes
  measure, so it gets a change of its own.
- **seamux is now regatta.** The name changes in everything a person reads:
  the app installs as `~/Applications/Regatta.app` with a rowing-eight icon,
  its window, tray and banners say Regatta, and the docs, skills and
  deep-plan, lookout and restack messages say the regatta app. The board's
  sprite shelf gains a rowing crew and a pirate. The machine names stay
  seamux for now: the `seamux` command, `SEAMUX_*` variables, `.seamux/`,
  the bundle id `dev.seamux.app`, the marketplace and repo, and seamux-mods
  (ADR 0133, ADR 0134). `install.sh --app` moves an old `seamux.app` aside;
  re-add a Dock pin or Login Item once.
- **cmux support is removed.** The seamux app's tmux is the only backend
  (ADR 0130). `SEAMUX_BACKEND=cmux` and `SEAMUX_HOST=cmux` are ignored with
  a one-line note, and the hosts are seamux, desktop, terminal and remote.
  Browser checks run only on Playwright, and a run is watched on its frames
  page (`/plan/<slug>/check/<n>/<id>`, `deep-plan check watch`, or the plan
  page's "watch" link); `check tab` and the run.png replay are gone (ADR
  0125). On tmux, crew-sync renames a workspace for its ticket and keeps the
  session's task list, shown on an open board card (ADR 0132). Gone with
  cmux: crew's `listen`, `timer` and `demo` verbs, crew-frame, crew-feed,
  triage, crew-native, crew-cmux-bin, crew-watch, `config/cmux.jsonc`, the
  Dock configs, the Swift sidebar, the board's Feed chips, and the app's
  "Open in cmux" and "Move to native". `crew apply` no longer writes cmux's
  config, and leaves a `cmux.json` or Dock file an earlier apply wrote as it
  is; delete those by hand. crew's folders keep their names under
  `~/.config/cmux` and `~/.cache`. Claude desktop, a terminal and a cloud
  session keep their own paths, and no skill needs the app.
- **Every skill checked without the app.** deep-plan, lookout, chartroom,
  restack, humanize and bash-guard were run with no seamux app, cmux, crew
  or `seamux` on PATH. A watch on a merge whose landing never starts, as
  happens without the app, now names the `deep-plan land run` commands to
  run by hand after 10 minutes instead of waiting forever. The deep-plan,
  lookout and chartroom hooks find node outside PATH, as their `bin/`
  scripts do, so the gate holds in a Claude desktop session started from
  the GUI. With no Bosun running, `seamux bosun ask --id` stops at once,
  and an asking session answers the question itself. lookout's page and
  README no longer say comments need crew, and a cloud session's panel
  hint names the workflow's script. docs/ADOPTING.md has a new section on
  what works without the app.
- **Park a workspace.** The Hide menu has a new item, Park: close it,
  resume on return. It hides the row and closes the workspace's terminal
  and Claude, at once or when the running turn ends, and keeps the
  session. The row stays on the hidden shelf as parked. Bring back and
  resume, the palette, or the Doctor's Restore reopens it with
  `claude --resume`, on tmux under the same workspace id. Bringing back
  any hidden worktree whose terminal was closed now reopens it on its
  newest session instead of showing nothing.
- **Who gives each go, and the plan's policies.** A plan's working page
  draws a line before each increment: a bar where it waits for a person's
  go (or the family's parent agent's, dashed) with the reason, an arrow
  where it follows on by itself. A new Policies block says the plan's go,
  the repo policy's level for each increment's files, its lookout reviews
  and its scenarios. The Wake's plan card draws the same bars and lines in
  its increment strip, with a line for the go, the policy levels and the
  reviews. `deep-plan status --json` gives each plan `go` and `review`, and
  each increment its `go` ({by: person, auto or parent, why}).
- **Charts in the Wake.** chartroom's charts get their own shelf, after
  Plans and asks, and are never folded away. Each is a card with its kind,
  status, purpose, the option picked (by name) or its panes, its version and
  its open threads (saying how many wait on Claude), and chips for its
  Studio (in the Dock), its published page and its folder. The store reads
  them from the rooms chartroom has served (`~/.claude/chartroom/rooms.json`),
  and a new chart keeps the session it was made in, so Timeline puts it on
  that turn's card.
- **The Wake at real scale.** Judged on a worktree of over a thousand rows,
  most of them temp files long gone. Gone files and pictures now wait
  behind a "▸ N gone" fold after what is at risk and what lasts, and a turn
  that left only gone files is one line. A background task's notification
  no longer titles a Timeline card: its rows join the prompt you typed
  before it, as "+N background tasks". An increment has one name
  everywhere ("wake-shelves · increment 7"). The header counts what is
  left. The risk tile says how many files and pictures will be lost and a
  click shows them; keeping them all is its button. A failing pull request
  the board files elsewhere is named under Needs you. Folds and day
  headings are stops on the j/k walk, keys that can't act say why, and the
  keys help is grouped.
- **Reviews, plans, asks and pull requests are never hidden.** The Wake
  shows them all, unfolded, on Shelves and in Timeline cards, and the
  store's read brings them back whole when a worktree's rows pass its limit
  (`WAKE_KEEP` in crew-board).
- **Plan cards.** Each plan on Plans and asks is a card: its phase, the
  increment it is on and that increment's checks still to run, a strip of
  its increments, and chips for its Plan, Scenarios, Review and Markdown
  pages. The Scenarios chip says how the last run went ("12/13 ✗ s8", or
  how many revisions wait for you). `s` opens a picked plan's scenarios.
  `deep-plan status --json` gives each plan a `scenarios` summary for it:
  the count, the last run's titles and scores, and revisions waiting.

- **The Wake, on shelves.** The Wake now opens on shelves in a fixed order:
  Needs you, Reviews, Plans and asks, Pull requests and landings, Pictures
  and recordings, Files, and Commits. Reviews shows each lookout review in
  the workspace with its stage (finding, claims left to check, a round of a
  re-review, rounds used up and your call, fixing, or closing), its open
  findings by severity, and a search over past reviews. It reads `lookout
  list --json --root`, which now gives a summary of each review. Needs you
  gathers what waits on a person: a review to close or to decide on, an
  open pull request the board files under you (failing checks, a
  conflict, changes requested), a landing step to approve, and files at
  risk. Asks stay on Plans and asks, not in Needs you: an ask answered in
  Claude's terminal still reads as waiting on its page. A shelf with
  nothing on it is not drawn. `t` switches to Timeline, where each turn is
  a card split into the same sections and named after its plan increment;
  `deep-plan status --json` now gives each plan's title and when each
  increment was authorized and done. In either mode `j` and `k` walk the
  items drawn on the page in the order it shows them (folded ones wait
  until you unfold them), and the pick carries across. The kind chips and
  the separate PR block are gone.
- **Videos show a frame in the Wake.** A video on Pictures and recordings
  shows a muted frame of itself as its poster, and its length when the file
  states it, read only once it scrolls into view. One whose file is inside
  the worktree's folder is marked `repo`; that says where it is, not that
  git tracks it. A video that will not load keeps its play tile after one
  retry.
- **Videos in the Wake.** A recording is now a `video` row, wherever it is
  saved: the repo, `/tmp`, or the session's scratchpad. Before, one in the
  workspace was dropped and one in `/tmp` was filed as `temp`. Since ffmpeg,
  playwright and `screencapture -v` write their own files, the indexer also
  reads the video and image paths a Bash command names, and keeps one only
  when the file changed while that command ran, so a command that only
  reads a video adds nothing. The Wake has a `video` filter, and an at-risk
  video in `/tmp` can be kept.

- **Diagrams in patch-file reviews.** `lookout open --patch` now draws an
  added or deleted `.bpmn` or `.bpmn20.xml` file, rebuilt from the patch's
  own lines. A changed diagram in a patch still shows as XML, since a patch
  holds only part of each side.
- **Flowable's BPMN files render too.** A `.bpmn20.xml` file, the name
  Flowable and Activiti use, is treated as a diagram wherever a `.bpmn` is:
  the Wake, the Dock and lookout. Flowable files written in code usually
  store no diagram positions, so seamux lays them out with bpmn.io's
  bpmn-auto-layout 1.3.0 and labels each unnamed step with its id; a note in
  the corner says the layout is seamux's. Flowable's own attributes and
  extension elements do not get in the way. In lookout, an arrow that is
  added or removed no longer marks the steps at its ends as changed.
- **chartroom: charts you review beside the terminal.** A new plugin for the
  UX mocks, architecture views and domain maps you would otherwise ask an
  Artifact for. Claude draws each as HTML files kept in a hidden folder of
  the repo (`chartroom share on` lets git see it), and `chartroom open`
  shows them in a local studio: options on tabs, hold Space to compare with
  the previous version, pin a comment on any element, reply in threads, pick
  an option. The session hears each comment and pick at its next prompt, or
  at once through `chartroom wait`. On your yes, `chartroom export` makes a
  page to publish as an Artifact, and `chartroom pull` brings its comments
  back. It needs only node and git, and installs alone with
  `/plugin install chartroom@seamux`; `./install.sh --no-chartroom` leaves
  it out.
- **BPMN diagrams render.** A `.bpmn` file now shows as its diagram instead
  of raw XML in three places: the Wake's preview and its tab, and the Dock
  when you click a pane's link to the file. A `.bpmn` that Claude writes in
  the workspace also gets a Wake row. In lookout, a changed `.bpmn` opens on
  Before and After diagrams with added, changed and removed elements marked,
  and "XML diff" switches back to the text. Both use bpmn.io's bpmn-js
  18.31.1: the app bundles it from npm, and lookout ships a sha256-pinned
  copy. Under cmux or tmux, which have no viewer, a `.bpmn` opens in the
  editor.
- **Scenarios that stay true to the plan.** A scenarios failure names its
  cause (product, harness, scenario, or deep-plan's own start and
  unscored), and each run prints how long each phase took and what the
  judge cost. `scenarios list` and the page show each scenario's earlier
  scores. A retry judges only the scenarios that fell short and carries the
  rest; a full run that passed at HEAD then gates the last `done`,
  `deliver` and ship. An amend marks the scenarios stale, the separate
  writer proposes revisions, and the person accepts or rejects them on the
  scenarios page (`deep-plan scenarios revise` runs the writer at once). A
  policy's `scenarios.paths` limits where scenarios are required, and the
  seamux pack (1.3.0) requires them on `app/ui/**`. In the seamux app, the
  Dock has a Scenarios tab beside the plan, and the Wake a scenarios entry
  on the plan's row; the app adds the page's key itself. The page now
  wears Everforest and follows the app's appearance. The gate's
  sealed-folder test logs a refusal under the plan it names or the
  session's own, not under every plan with scenarios, and the refusal
  says how to make an edit it caught by mistake (the Edit tool, or a
  script file).
- **A bosun plugin.** It is the skill for the Bosun, the read-only Claude
  session the seamux app keeps over your code root. In the Bosun it gives a
  sitrep across the repos, cites a source for every fact, answers a queued
  question with `seamux bosun answer`, and logs each answer with
  `seamux bosun log add`. It hands real work to a new workspace with
  `seamux bosun dispatch`, which you approve each time, and the new
  worktree's folder ends in the log entry's id. In any other session it
  asks the Bosun with `seamux bosun ask`. `./install.sh` installs it with
  crew, and `--no-bosun` skips it.

- **deep-plan's CI waits listen instead of polling.** A `ci` check and
  `deep-plan ship`'s merge-when-green wait now block on `gh event listen`
  (gh 2.105+, GitHub Event Streams) between looks. They read the checks
  again as soon as a check suite finishes, the head moves, or the PR is
  merged or closed; ship's wait also wakes when the PR hits a conflict. The old poll interval stays the
  longest wait, so a listener that goes quiet or hangs is no slower than
  polling. An older gh, an account outside the Event Streams preview, or
  `DEEP_PLAN_GH_EVENTS=0` falls back to the plain poll, and the wait says
  so once.

- **A factory policy for seamux.** The `seamux` pack (1.1.0) and this
  repo's `.seamux/` now let `deep-plan ship` merge app and crew changes on
  green checks. Dependency manifests, the land watcher, the plugins and
  tools stop at a PR for a person to merge, and the factory's own guards
  (the gate, policy, scenarios, judge and bash-guard) stay supervised. A
  scenarios harness serves the app's pages against the demo mock, so a
  judge can click through them. The judge's sandbox puts node's own bin
  folder first on PATH: under its temp HOME, asdf's shims exited 126 and
  no harness that ran npm could start.

- **Hidden scenarios, a policy per path, and packs.** After the grade,
  `deep-plan scenarios write` has a separate model draft acceptance
  scenarios from the approved plan. They are kept in a sealed folder that
  the gate refuses to the building session, and it logs each attempt. A
  check of kind `scenarios` has a different model judge them in a
  throwaway worktree with temp stores, and the builder sees only titles,
  scores and the hints you allowed. `.seamux/policy.json`, read from the
  base branch, sets each path's level (supervised, auto-go, auto-pr,
  auto-merge). Render refuses an auto plan above an increment's ceiling,
  and `deep-plan ship` opens the PR at auto-pr or merges it at auto-merge
  once every gate passes. The Lookout tab's Merge stage shows the level and
  what ship waits on. `deep-plan pack add` sets a repo up from a pack (this
  repo's `seamux`, `node-web`, `github-actions`, a folder or a git URL) and
  stamps what it merged, so `pack check` shows drift. ADRs 0106 to 0109.
- **The Dock shows a landing's move at once.** The board now rebuilds when
  a landing's index or state file changes, so a stage moving or a Retry
  shows on the card within a moment. Before, it waited for the board's
  30-second heartbeat.
- **A landing finds your tools, and notices a merge without waiting for a
  turn.** Landings run with your login shell's PATH ahead of the app's, so
  a step that needs cargo, gh or jq finds them when the app was opened from
  Finder. The first landing of #232 failed with "cargo is required". On the
  tmux backend, the watcher now starts crew-sync when a workspace's PR list
  is past its refresh. Before, only the end of a Claude turn ran it, so a
  merge made while every session sat idle waited.
- **A merged PR lands itself, and Lookout follows it from review to
  release.** A project writes `kind: "land"` recipes in
  `.seamux/verify.json`: stages to run after a merge (wait for the deploy,
  check the live version, open a rollout notebook), matched to the files
  the merge changed. When a workspace's PR merges, the app runs them in the
  repo's kept checkout, one landing per repo at a time, in a process that
  outlives an app restart. The Lookout tab's new rail (Review, PR, Merge,
  Land) shows each recipe's stages and times, the live version against the
  merge, and its links. A step that writes to an outside system waits for
  your approval the first time, and again after the recipe changes. The
  Dock card says "landing · <stage>", then "live ✓", and asks when a
  landing needs you or fails; a banner says when it is live. seamux lands
  itself the same way: pull, `crew apply`, `install.sh --app`, then wait
  until the running app was built from the merge. `deep-plan land` runs a
  landing by hand, and two templates (a GitHub deployment, a Datadog
  notebook) start a recipe. The app's build now carries its commit
  (`seamux --version`). ADRs 0098 to 0105.
- **A `!` command that wraps onto the next row is offered whole.** When
  Claude's inline `! command` ran past the pane's edge, its hover menu
  offered only the part on the first row, and widening the pane was the only
  way round it. The menu now follows the command's colour onto the rows it
  wrapped to, on whichever row you hover.
- **A command bash-guard refuses is handed to you to run.** In a pane of
  the app's tmux, bash-guard keeps a record of the refused command. A banner
  over Claude's prompt shows it whole with the reason, and the workspace's
  Dock card moves to *needs you*. A one-line git command can run in the
  chat (typed as a `!` command, so Claude sees the output) or in the ⌘J
  shell, in the folder it was refused in. Anything else, a git command of
  more than one line or with a control character included, is copy only,
  and a hook or signing bypass gets no banner. A force push can also be
  allowed for its branch for the rest of the Claude session; with no
  refspec, its branch is where git would push it (`@{push}`). The app
  writes that allow, and bash-guard refuses commands and edits that touch
  it. Dock buttons name the pane and the record's time, and
  the app reads the command again from the record before it types.
  bash-guard's state folder now follows `XDG_CACHE_HOME`, as the app's does.
  ADRs 0094 to 0097.
- **The reclaim wizard helps clear what blocks a reclaim.** A failed guard
  lists what is behind it (the changed files, the ignored files, the commits
  not in the base, the other workspaces) and offers its fixes: stash or
  discard the changes, move the ignored files aside to
  `~/.cache/cmux-crew/reclaimed/` or delete them, stop the sandbox, close the
  other workspaces. Discard and Delete ask first and name how many. Each
  fix re-checks every guard, so the wizard goes on to Reclaim once they pass.
  A mid-turn agent is re-checked every 15 seconds until its turn ends. "Sort
  it out with Claude" opens a Claude in the workspace, told what failed. It
  asks before it loses work, and the reclaim stays with you. At a terminal,
  the same fixes are `crew-reclaim --fix <action>`.
- **A native pane does more with what Claude prints and what you paste.**
  - A `! command` that Claude suggests gets a menu on hover or click: run it
    in the chat, which types it as bash mode would, run it in the ⌘J shell,
    or copy it. The chat runs it only when Claude's prompt is empty, so a
    draft is never touched. A `!` you type in the prompt gets a "Run in ⌘J
    shell" chip (⇧⌘↩).
  - A paste of files or an image is read from the Mac pasteboard by the app.
    Files paste as their paths. An image is saved as a PNG in
    `$TMPDIR/seamux-paste` and its path is pasted, which Claude attaches.
    Before, Claude read the clipboard itself, and a Finder copy gave the
    file's icon or a blank picture.
  - Links: seamux's pages (plans, reviews, asks, agents, runs, and lookout's
    own port) and other localhost pages (a dev server) open in the Dock.
    Images, PDFs and Markdown files preview there too; other files open in
    VS Code. Shift-click or ⌘-click sends a link to the browser, or a file
    to VS Code.
  - Claude's background shells show in a strip under the terminal, with each
    one's last output and a Stop button. The Dock card lists them, read from
    the session's transcript, and an idle pane's card includes them.
- **seamux retries a turn that an API error stopped.** StopFailure now
  records every error Claude Code names, not only the limits. An overload,
  a server error or a dropped connection is retried by itself, armed or not,
  30 seconds, 90 seconds and 5 minutes after the stop, using the resume
  watcher's checks before typing. The pane shows a banner with the countdown
  and buttons for Retry now and Don't retry; a lost login gets Log in. The
  Dock card names the error. Run `crew apply` for the new hook matcher.
- **crew's probes build the seamux they test.** A crew probe used whatever
  `app/target/debug/seamux` was on disk, so on a fresh worktree it failed
  with "seamux does not register …" when it ran before the build, and on an
  old one it tested stale Rust. `crew/tools/crew_impl` now runs
  `cargo build -q -p seamux-cli` once per process (well under a second when
  nothing changed) and fails with cargo's output when the build does. Set
  `SEAMUX_BIN` to skip it (ADR 0083).
- **The board's cat has company: five sprites on 2px cells.** The tuxedo cat
  is redrawn (soft-yellow eyes, a real tail, a 4-frame walk), and a sandy cat,
  a penguin, an owl and a little robot join it. All five have the same 18
  frames, kept as JSON in `crew/board/sprites/`. `seamux sprites` writes them
  into the board as CSS sprite sheets and into `app/ui/sprites.gen.ts`, and
  `--check` fails if either is stale (ADRs 0081 and 0082). The shelf walks in
  bursts at 8 fps instead of a constant 1 Hz. In the app, a click on the
  shelf opens a Tray of all five; the pick is saved in the app and shown on
  the shelf, in the pane peek and in search's empty state. `seamux
  cat_poses` and the board's link to crew.swift's cat are gone; the Swift
  sidebar keeps its cat, and cmux's Dock outside the app shows the tuxedo.
- **The board's news footer is now a log of the notifications seamux sent.**
  Every banner seamux posts, and every one it skipped because you were looking
  at that pane, is one line in `~/.claude/crew/notifications/<day>.jsonl`
  (ADRs 0079 and 0080). The footer lists the last five hours, newest first,
  with skipped ones greyed, and a click goes to the pane. `seamux news`, the
  rows' `commits` and `subject` fields and `CREW_NEWS_HOURS` are gone, and the
  rank goldens are re-recorded without those two fields.
- **crew: the Python is gone, and the probes test seamux.** crew's Python
  board, hooks, crew/bin tools and status line, the bash hook copies and
  `docs/demo/board-demo.py` are deleted (about 16k lines); every crew tool
  has run as `seamux <tool>` since the cutover. The probes stay Python and
  node and drive this checkout's `seamux` only, never the installed one on
  PATH. Checks that only compared Rust with Python now compare against golden
  files recorded from the Python (`crew/tools/golden/`). The tmux backend's
  cases (registry reclaim, two panes in one workspace, a usage-limit stop)
  run every time instead of only under `CREW_IMPL`. restack's TypeSafe judge
  now finds `seamux typesafe`, `seamux cat_poses --from-swift` redraws the
  board's cat from crew.swift, and CI runs the crew probes in the macOS app
  job after building seamux (ADRs 0077, 0078).

- **deep-plan: plan pages lead with the bottom line, and the map is easier
  to browse.** The context and non-goals now come before the End state map.
  The map's folders start folded, each drawn as a stacked row that keeps
  its links, its increments and its counts. A chevron on each header, or
  **Expand all**, opens and folds them. A clicked card's details stay in
  view: beside the map when the pane is wide, and pinned to the bottom of
  the window when it is narrow, with a button that shrinks them to their
  title. lookout's Map view gets the same panel and section toggles; its
  compare groups still start open.

- **deep-plan: an End state map opens every plan page.** The review and
  working pages now start with a map of what the plan will leave behind: its
  files in the middle, marked new, changed or removed, with the code that
  uses them on the left and the code they use on the right. Each card shows
  its increments, the facts that cite it and the contracts placed on it.
  Hover lights its links, and a click lists them. The map is built when the
  plan renders and kept with the plan, so it doesn't shift as the code
  lands. A spec can now declare a removal (`{"path": …, "change":
  "remove"}`) and place a contract on its files with `at`. Plans made before
  this get a map with `deep-plan map --all`. ADRs 0057-0060.

- **lookout: a Map view for plan reviews.** A review deep-plan opens carries
  the plan's map (`lookout open --plan-map`), and `m` shows it against the
  diff: files touched as planned, planned but untouched, and touched but
  never planned. Each card flags the review's findings on its file, coloured
  by the worst one still open. Click a card to read its details and
  findings, click a finding to jump to its line, and click the card again
  to open its diff.

- **app: banner clicks work, and the hotkey shows a covered window.** Clicks
  on the tmux backend's banners never reached the app: notify-rust's
  NSUserNotificationCenter path reported each banner dismissed about 0.7 s
  after posting. The app now posts through UNUserNotificationCenter (it asks
  for permission once), so a click brings the app forward on the pane and an
  option button answers. A click that activated seamux without showing its
  window also made the hotkey hide that unseen window, so it took two presses.
  The hotkey now hides the window only when some of it is on screen, and a
  click always brings it forward. A covered window on the current Space is
  raised in place instead of blinking out and back. ADR 0055.

- **app: tmux notifications show more and interrupt less.** On the tmux
  backend the app's banners now show the open question, or whether a finished
  turn left changes to review. Each title starts with the workspace's
  crew-color as a dot, and each kind of banner has its own sound. A click
  brings the app forward on that pane. A single-choice question's options are
  buttons, and a pick is typed only while that question is still open and on
  screen. Nothing is posted about the pane you are in. A finished turn waits
  3 s so a question right after it replaces it, banners that land together
  merge ("3 agents finished"), and a pane that has waited 5 minutes gets one
  reminder. cmux's notifications are unchanged. ADR 0054.

- **bash-guard: an opt-in exception for a leased force-push to named branches.**
  The guard blocked every force-push, which is wrong for a branch that is
  rewritten on every deploy. Setting `BASH_GUARD_FORCE_PUSH_BRANCHES` to an
  extended regex of branch names (for example `deploy-[0-9]+`, in the
  `settings.json` `env` block) now allows one form: `git push
  --force-with-lease=<branch>:<40-hex sha> origin <ref>:<branch>`, where the
  branch matches the regex and is the same on both sides. With the variable
  unset or empty nothing changes. A bare lease, `-f`, a `+refspec`,
  `--mirror`, a quoted or short sha, git global options (`-C`, `-c`), another
  remote or another branch are still blocked, and so is a second command
  chained after it. The guard cannot check who owns the branch; that stays
  with whoever runs the push.

- **deep-plan: `--root .` no longer takes over other worktrees.** `render
  --root` stored the path exactly as it was typed, and the gate resolves a
  root against the directory the hook runs in. A plan rendered with `--root .`
  therefore claimed whatever worktree the agent was standing in, and its
  closed gate refused edits there. The refusal named that plan, even when the
  worktree belonged to another plan with an increment open. `--root` is now
  stored as an absolute path. A relative root already in state is reported as
  broken, and the gate fails open on it with its usual warning.

- **humanize: a new plugin for readable prose.** A skill that removes AI
  writing tells and untangles hard-to-parse syntax, with seven reference
  files and `scripts/scan.py`, a scanner for the mechanical tells. Its
  readability rules follow Clark, Martin and Mahowald (arXiv:2610.29162).
  deep-plan now runs it over a spec's prose before rendering, and lookout
  runs it over the agent's replies and adds a Writing section to the
  reviewer brief. `install.sh` installs it; `--no-humanize` skips it.

- **lookout: group notes, and an optional quiz before them.** The reviewer
  now writes one object: its findings, links between files the grouping
  rules missed (one more edge provider, `reviewer`, under the six-file cap),
  and a note per risky group saying why it is risky, the direction it takes
  the design, what to watch at which lines, and which fundamentals it
  touches. Notes are keyed by their files, so they follow a regroup, and
  are marked stale when those files change. The page opens on an Overview
  of every group riskiest first (`o`), and each file shows its group's note
  above the diff. `lookout open --quiz`, a repo's `.seamux/lookout.json`
  `quiz`, or a plan's `review.quiz` asks one linted multiple-choice question
  per high-risk group and hides its note until answered; crew's intent
  server records answers (op `answer`), the comments hook hands wrong ones
  to the agent, and nothing gates on it. In a plan review a `plan-drift`
  finding is always major.

- **lookout: a code review you and the agent hold in a browser tab.** A new
  plugin. `lookout open` shows a diff (this branch against its base, the
  working tree, a range or a patch file) beside the terminal in VS Code's
  Source Control layout, split or unified, highlighted with a pinned
  highlight.js over each side's whole file, with word-level change marks. It
  never touches the git index. The file list sorts by path or by risk: each
  file's risk blends deterministic signals with one Jev score (paths and line
  counts only, unless `.seamux/lookout.json` sets `sendContent`), and related
  files are grouped by pluggable edge providers, each edge with its reason.
  `lookout prompt` briefs one fresh reviewer subagent; its findings, in
  `/code-review`'s shape plus severity, sit under their lines as threads. With
  crew's intent server the page is live: comments and closes go to the agent
  at its next prompt through a prompt hook, its replies arrive by polling, and
  only the human closes a finding unless the review was opened with
  `--agent-may-close`. The intent server gains its first POST route for this
  (token, JSON-only, Origin-checked, 64KB cap). deep-plan gains a `review`
  check kind gated on `lookout gate` (no blocker or major open), `deep-plan
  review`, spec `review.agentMayClose`, `DEEP_PLAN_ROOT` and
  `DEEP_PLAN_START_SHA` in recipe env, and `deep-plan diff` through lookout.
  `./install.sh` installs it (`--no-lookout` skips) and runs `lookout setup`.

- **The crew board has a news footer.** A paragraph pinned to the bottom of
  the Dock board: one sentence per workspace, or per family, in the board's
  own priority order. It covers shut gates and untaken alignment checks, red
  CI and failed checks, work in progress, merged and finished plans, and
  commits from the last five hours (`CREW_NEWS_HOURS`). It is a native
  `<details>`: collapsed to its first sentence, it stays open across pushes
  once opened. Composed by `board/news.py` from the ranked rows on every
  push, so it never contradicts them. No model writes it, and it adds no
  network calls. `crew-digest` opens with the same sentences, and
  `crew-digest --paragraph` prints them as one line. Also: a deep-plan check
  that failed or lost its runner now ranks its row broken ("check failed").

- **Plan families: parallel workstreams under one parent plan.** A parent
  spec's `workstreams` block names existing child plans, each in its own
  worktree, and what each owns as (repo, glob) claims; membership lives only
  in the parent, so a plan mid-increment joins without a re-render, and
  `deep-plan family init` drafts a parent from existing plans with an overlap
  report. The gate's family guard never refuses: an edit into a sibling's
  claim goes through, the agent gets a factual note, and the overlap is
  recorded (`family check` catches shell writes from git). A workstream's
  `after` holds its `go` until the parent lands what it waits on. Each
  member's session gets family news at its next prompt (sibling progress,
  base-ref commits touching its claims, contract changes), pulled through a
  new UserPromptSubmit hook, never typed in. `status --json` rows and the plan
  pane show the family; the crew board and sidebar group it under the parent,
  at its most urgent member's tier, in shades of the parent's color, and a
  member's old color comes back when the family closes. Also: the gate now
  resolves a new file in a new directory under a symlinked root (it failed
  open there). ADRs 0010–0012.

- **Every deep-plan increment is gated on its checks, and the engine runs
  them.** A deliverable's checks (test, e2e, observability, manual) gate
  `done`: it is refused until each has passed against the tree being closed,
  and an edit after a pass makes it stale (a commit of what passed does not).
  Recipes live in `.seamux/verify.json` beside each project — the nearest
  ancestor wins, the root's are inherited unless redefined — and a
  `default: true` recipe whose `match` covers an increment's files becomes a
  check without being written down. `deep-plan check run` runs them: cheap
  ones in the foreground, expensive ones detached (`check status`, `check
  wait`). Remote QA is acquire, wait and run steps: the acquire (a push, a
  preview channel) is always the human's, then `--from wait` polls for the
  variant and tests it. `deep-plan verify init` drafts recipes from the
  scripts, CI steps and configs a repo already has, with templates for Vercel,
  Firebase, RWX and GitHub deployments (all marked unverified until proven
  against a real preview) and a guided setup prompt. The plan pane shows each
  check, with `run checks` and `variant ready`. **Breaking:** re-rendering a
  plan whose increments have no checks is refused until each gets one or a
  written `waiver` (`render --force` is the logged way past); `deep-plan obs`
  keeps working as an alias. ADRs 0006–0009.
- **Plans record who owns them, and `/plan-pane` finds yours wherever it is.**
  deep-plan read the session id from `CLAUDE_SESSION_ID`, which Claude Code
  never sets (it exports `CLAUDE_CODE_SESSION_ID`), so every plan's `session`
  was empty. Every state write made from inside a session now stamps
  `owner {session, workspace, at}` from `CLAUDE_CODE_SESSION_ID` and
  `CMUX_WORKSPACE_ID`, and `status --json` carries `owner` and `touchedAt`.
  The pane no longer needs the cwd inside the plan's root: it shows the
  newest active plan this session or workspace owns, lists the others with
  `switch`, and `/plan-pane <slug>` pins one. Back-to-back plans in one
  workspace resolve to the newest, across `/clear`.
- **`/plan-pane` links back to the plan's page.** A clickable link and an
  `open review` / `open plan` button (`o`) under the increments: the review
  page while the alignment check is pending, the working tracker after it, so
  a graded plan never puts the quiz back in front. `open` runs `cmux open`,
  which lands as a tab in this workspace; without cmux the URL is toasted, and
  without the intent server the link is the page's file.
- **restack re-derives a generated file git merged cleanly.** Only conflicted
  artifacts were regenerated, so two sides adding types in different places
  merged into a schema whose header undercounted them, and `restack check`
  failed after the walk said ok. Every artifact both sides touched is now
  regenerated in each replayed commit that changes it (the expensive tier is
  recorded stale, as for a conflict). Graphite walks are not covered yet.
- **restack says why the guard sent you a generated file.** A path the
  judgment layer escalated was listed under "yours to resolve" with no reason
  outside `--json`; the line now reads e.g. `schema.graphql — 1 hunk (sent to
  you: only 42% likely to be generated; --no-judge skips this check)`.
- **`/plan-pane` finds a plan rooted through a symlink.** It matched the cwd
  against the root as written, so on macOS a plan rooted at `/tmp/x` was not
  found from `/private/tmp/x`, though the gate resolved it. `deep-plan status
  --json` now also reports `realRoot`, and the pane and status entry match
  either.
- **A detached check whose runner died shows as lost, not running.** The pane
  and status entry said `↻ N running` until a `check` verb reaped it.
  `deep-plan status --json` now reports such a check as `lost` (judged on
  read; it still writes nothing), and the pane shows `⚠ lost` with its `run
  checks` button.
- **restack's glob guard sees what makes a file look generated.** Against a
  remote endpoint it was sent the path alone, and rated a file headed "THIS
  FILE IS GENERATED. DO NOT EDIT." 30–42% likely to be generated. It now also
  gets the artifact's regen command and, off-machine, only the head line that
  declares the file generated; on loopback, the first lines from the base
  side, with no conflict markers. The safe floor is unchanged.

## 0.3.0 — 2026-10-04

- **Every feature is a Claude Code plugin, listed by one marketplace.**
  deep-plan, restack, bash-guard and crew each install on their own
  (`claude plugin install deep-plan@seamux`), so restack can be adopted
  without the mac-only crew layer and the skills keep their names. Each plugin
  carries its own hooks in `hooks/hooks.json`; `settings.json` no longer holds
  any of seamux's hook entries. Decision records: `docs/adr/0004` and `0005`.
- **`install.sh` is a bootstrap over `claude plugin`.** It adds the checkout
  as a folder marketplace, so the plugins run from the repo itself and an
  edit plus `/reload-plugins` is live with no version bump (`--github`
  installs the published copy instead). Then each engine's `setup`, then
  `crew apply`. A machine set up by the old installer is migrated: the
  `~/.claude/skills` copies, the old shims and the hook entries move into
  `~/.claude/seamux-migrated/<time>/`, each only once the plugin replacing it
  is installed and enabled, and a failed install stops before any of it.
  `--check` reports the marketplace, each plugin and where it runs from,
  leftovers, and crew drift.
- **Engine pointers.** deep-plan and restack write
  `~/.claude/{deep-plan,restack}/engine.json` at every session start and run.
  The board, the intent server, triage's go chip and the `~/.local/bin`
  shims find the engine through it, since none of them can see the plugin's
  location. `deep-plan setup` and `restack setup` install the shims;
  `deep-plan engine` and `restack engine` say which copy runs.
- **mermaid lives in the data tree.** `deep-plan setup`, or the first render
  that finds none, fetches the pinned build into `~/.claude/deep-plan/vendor`
  and refuses any other bytes. A plugin root is replaced on every update; the
  data tree is not. CI uses the same step.
- **crew installs from its plugin.** `crew apply` copies the plugin root into
  `~/.config/cmux/crew` (the path cmux and launchd need), bakes the main repo,
  and records the source; run from the live tree it re-copies first, so a
  plugin update lands. `crew doctor` compares the two and flags an update not
  yet applied, and every verb but `apply` run from the plugin root goes to the
  live tree.
- **crew's integrations are plugin options.** `jira_site`, `github_issues`,
  `observability_stack` and `main_repo`, set with `/plugin`. `hooks/options.py`
  renders them into `integrations.json` at session start and at `crew apply`,
  writing only on change and leaving the old installer's answers alone until
  an option is set. The status line and the settings merge moved under
  `crew/claude/`; the merge sets only `statusLine` and the push flags.
- **seamux-mods (optional, Claude Code 2.1.287+).** deep-plan inside the
  terminal: `/plan-pane` with go, done and obs buttons; a band with `go next`
  when the gate refuses an edit; the plan and the prompt-cache clock in the
  status line. The gate's refusal now opens with a pinned
  `deep-plan gate [<slug>]: `, which the probe holds.
- **Fixes found on the way.** `restack --help` printed the status. `crew
  uninstall` exited 1 after succeeding when no settings backup existed. A
  folder marketplace's `installPath` names a cache snapshot, not the folder
  Claude reads; `crew/bin/crew-plugin-root` resolves the real one.

- **deep-plan's evidence check reads the answer's distribution, not its
  `confidence`.** The gate was written against Jev; the local model this
  machine now uses reports `confidence` as the margin between its top two
  options, so a citation verdict torn between "contradicts" and
  "says_nothing" arrives under the floor with almost all of its mass against
  the claim — and a verdict splitting that mass evenly (0.35/0.35 against 0.30
  supports) has a margin of zero, a shape no confidence number can express.
  `verdict()` now warns on `1 - p(supports)` and takes its wording from
  whichever alarming option holds more mass; an answer without probabilities
  keeps the old path byte for byte. Measured: on clear-cut citations both
  rules agree, so this removes a latent trap rather than rescuing a broken
  check. Still warn-only, still a real floor — uncertainty does not warn here,
  unlike restack's guard, because the two gate very different things.

- **restack verify — did the rebase change anything of yours?** A rebase
  reports success when every commit applied, not when every commit still
  says what it said. `verify` range-diffs each branch against the tips the
  walk recorded before it moved anything, and buckets every difference:
  regenerated artifacts and files you resolved at a stop are expected,
  everything else is residue worth reading. Two bugs found building it were
  the check lying in the safe direction — `git range-diff` refuses an empty
  range, which is exactly the "every commit was dropped" case, and an
  unreadable range coerced to zero looked like "every commit is new". Both
  are handled, and a branch that could not be checked now exits non-zero:
  an unrunnable safety check is not a pass.
- **An optional judgment layer over the same client crew uses**, which on
  this machine is a local Kev. Three narrow questions — is this file the
  tool is about to rebuild really generated, did a commit that became empty
  claim more than a regeneration, is a leftover patch change benign — under
  one rule enforced in code: **a judgment may escalate, never authorize.**
  No answer can make restack resolve something it would not have resolved.
  The bar is asymmetric on purpose: it asks whether the model is positively
  confident the automatic action is SAFE, not whether it is confident in the
  alarm. Measured reason — Kev reports confidence as the margin between its
  top two options, so a file scored {generated 0.14, handwritten 0.48,
  unclear 0.38} arrived with confidence 0.21 and sailed through the naive
  rule, losing a branch's change and then dropping the commit as empty.
  Content questions are sent only to a loopback endpoint; anything else
  degrades to paths and subjects. No client, no key, a failed call or an
  unreadable answer is silence and today's behaviour. `--no-judge` is
  explicit, `judge.safeFloor` is the knob, and every answer lands in
  `~/.cache/seamux-restack/judgments.log` with its probabilities, because
  these numbers are untuned for this model and deserve to be tuned from real
  runs.

- **restack — a companion skill for landing a stack.** `~/.claude/skills/restack`
  plus a `restack` shim. It walks a stack bottom-first with `git rebase --onto`
  (tips recorded before anything moves, so nothing replays twice), resolves
  every conflict in a *generated* artifact by rebuilding it rather than merging
  it, and stops only for conflicts a human owns — exit code 2, with the files
  and a hunk count each. Artifacts and their generators are declared per repo
  in `.seamux/restack.json` and tiered: cheap generators run inside the walk,
  expensive ones (a container, a migrated database) resolve to the base copy
  and are recorded **stale** with the command that fixes them. `check` runs the
  staleness and breaking-change comparisons CI would run, locally, against a
  freshly fetched base, and both `check` and `push` refuse while anything is
  stale. `push` prints the lines and never runs one. Graphite is detected and
  keeps ownership of its own rebase; without it the chain comes from open PRs
  or from topology, and which source answered is always reported. Two things
  it refuses to do quietly: a commit that becomes empty once its generated
  file is re-derived is reported as dropped, with its subject, and a
  `take-base` resolution records the branch copy it discarded (cleared with
  `restack clear-stale --only <name>`, which is logged). Probe:
  `node restack/probe.mjs` — real repositories in a temp dir, wired into CI.

- **Ask surfaces.** `deep-plan ask <file.json>` renders a question with
  per-option mermaid and examples, served by the intent server at
  `/ask/<id>` in a Dock tab. A pick on the page types the option number
  into the terminal the ask was created in and reads the screen back to
  prove the prompt took it (the number key submits on its own; Enter is
  sent only if the pointer moved without resolving, never blind), and
  otherwise tells you which key to press. The terminal question stays the answer of record; asks
  work with or without a tracked plan. ADR 0003 records the channel.
- **Risk triage.** Every spec risk carries a disposition — accept,
  mitigate (a deliverable here or a filed ticket), spike (a named check),
  promote (a quiz question) — chosen on the review page per card and
  applied through the copy-back blob as `- [risk N] …` lines. `grade`
  refuses while any risk has none, the same way it refuses an uncovered
  contract decision. Plain-string risks in older specs are not
  grandfathered.
- **Optional TypeSafe check for questions at turn end.** A turn that ends on
  a question used to file as finished, because only Notification opened
  "Needs you". With a TypeSafe key present, Stop asks Jev in the background
  whether the last message leaves the agent blocked on you, and if so publishes
  `phase:waiting` with the question as the banner. With no key, disabled in
  `integrations.json`, or on any error, behavior is unchanged. `crew doctor`
  reports the state.
- **One TypeSafe client, under CI.** Config, key resolution and the 429/529
  retry moved from `asked.py` into `crew/hooks/typesafe.py`; question text
  stays with each feature. The client grew an `ask` CLI mode (JSON on
  stdin/stdout) so node callers reuse it. `typesafe_probe.py` runs a local
  mock of `/v1/systemone` in CI — happy path, retry, 4xx/5xx, unreachable,
  no-key and `enabled:false` all asserted, the failure paths as "no
  judgment, old behavior". The doctor's package list also learned about
  `asked.py`/`asked.sh`, which increment 0 forgot to add.
- **Board ranking from turn-end judgments.** The Stop-time TypeSafe request
  grew two questions over the same last message: "did the agent stop on an
  error it couldn't get past" and a 4-level urgency score. `asked.sh` caches
  all three answers per worktree in `~/.cache/cmux-crew/judgments.json`; the
  board reads only the cache (`board/judgments.py`, costs.py-shaped, pure and
  probed). Policy in code: stuck ≥ `typesafe.stuck_threshold` (0.8,
  provisional) files an idle row as wilt/`stuck` — hard signals like red CI
  still outrank it — and urgency orders rows within a tier; tiers never move.
  Mid-turn rows, stale entries (6h TTL), and machines without a key rank
  byte-identically to before. Scores land in `asked.log` for tuning; the
  doctor line now prints both thresholds.
- **deep-plan now checks the citations back.** `verifiedFacts` evidence was
  printed verbatim and verified by nothing — the read-before-plan floor only
  ran the other way. `deep-plan/lib/evidence.mjs` warns at render when a
  cited path is missing or its line is out of range (always on, pure code),
  and with a TypeSafe key asks Jev per fact whether the cited lines support
  the claim — the citation-check pattern; `contradicts`/`says_nothing` warn,
  low confidence is silence. Warn-only by decision: never a refusal, never
  the gate. The probe covers both halves with a scripted client stand-in,
  and a probe render can never reach the real client
  (`DEEP_PLAN_TYPESAFE_CLIENT` is authoritative, empty means none).

## 0.2.0 — 2026-09-15

- **Scrubbed internal identifiers from the tree and from all history.** Five
  names (one product, four repos) rode in with the 0.1.0 seed. `main` was
  rewritten with `git filter-repo` and force-pushed, the `v0.1.0` tag
  re-pointed, and nine stale remote branches deleted; a mirror backup was taken
  and verified first. Every blob hash outside the affected files is unchanged.
- **`tools/scrub_check.py`** refuses internal identifiers in tracked files and
  runs first in CI, before the network. The previous check lived only in the
  export script that built the retired crew-dock bundle, so it never saw this
  repo. Its own patterns hide one character each (`lending[h]ome`) so the file
  is covered by its own check and survives a text rewrite.
- **Machine-local overlay** (`~/.config/cmux/crew-local`, `$CREW_LOCAL`):
  an executable `crew-spec` replaces the stack detector outright, and
  `cmux.json` / `dock.json` / `dock.global.json` fragments deep-merge over the
  package's templates, with `controls` lists merging by `id`. A sibling of the
  crew tree, so it survives `install.sh`'s move-aside and stays invisible to
  `drift_check`. No overlay means byte-identical output as before; a broken
  overlay fails loudly rather than shipping an unmerged config. `crew doctor`
  reports it and hard-fails on the two silent cases.
- **`render` no longer crashes without the vendored mermaid.** It was a bare
  `readFileSync` on a gitignored file, so the probe suite was red on any fresh
  clone with an ENOENT trace out of `node:fs`. It now refuses with the file and
  the fix named.
- **`docs/SYNCING.md`**: per-path ownership, the traps that have actually bitten
  (`--main-repo` must be shell-expanded; a dry run cannot prove the
  substitution; `crew apply` takes no backup once it has run on a machine), and
  what to check before installing over a live tree that has files the repo never
  had.
- Un-staled three claims: `probes.yml`'s "draft, not enabled" header (CI has
  been live and green since the push), `docs/ADOPTION.md`'s matching CI note,
  and `crew/README.md`'s "not tracked in git yet".
- Probes: board 65 → 76, deep-plan 128 → 129. The assertion count is no longer
  written down in prose; three places recorded it and all three disagreed.

- crew-dock bundle retired; its one unique doc preserved as `docs/TIE-INS.md`.
- `crew doctor` runs the repo drift check automatically (`.seamux-source`
  provenance marker) and reports Computer Use setup (warn-only).
- Board go chip fixed end-to-end: notification workspace key mismatch,
  triage fire-chain logging (`~/.cache/cmux-crew/triage.log`), PATH for the
  deep-plan shim, and a shim that resolves node without a version manager.
- deep-plan hardening: loud fail-open on a vanished plan root (BROKEN ROOT in
  status + a hook warning), single-writer state lock, `/dev/null` redirects no
  longer read as writes by the Bash gate heuristic.
- `deep-plan grade` prompts on a TTY when no answers are given — quiz letters
  stay out of shell history.
- `install.sh --uninstall`: crew unwired and moved aside, skill and shim
  removed, settings entries removed; guard_bash.sh and plan state kept.
- Review surface is interactive: answerable quiz, per-increment comments,
  highlight-to-comment (select text to pin a quoted comment), and a "Copy for
  session" paste-back blob.
- Adoption prep: `docs/ADOPTION.md` (portability + security audit), draft CI
  workflow (not yet enabled).

## 0.1.0 — 2026-09-13

- Initial repo, seeded from the live install on this machine: the crew Dock
  layer, the deep-plan skill, the Claude-side pieces (statusline, guards,
  settings merge), `install.sh` with `--check` drift reporting, and both
  probes (board 54, deep-plan 52 at seed time).
