# What the running app costs

Measured with `tools/app_bench.py` on an M1 Pro, in 120 s runs, as % of one
core. Other sessions were working throughout, so compare ranges and not single
runs. `children` is the CPU of the processes the app and the board server
started and reaped.

Targets (plan app-idle-cost): under 2% visible and idle, under 0.5% hidden,
children included, and a page footprint under 150 MB.

## Around PR #315 (2026-11-30)

| Build | Window | Runs | Own CPU | Children | Page MB |
|---|---|---|---|---|---|
| before #315 | on screen | 4 | 10.4 to 13.2 | 14.2 to 29.2 | 354 to 383 |
| #315, first build | on screen | 3 | 12.2 to 15.8 | 10.3 to 15.0 | 359 to 376 |
| #315, board feed left open | hidden | 2 | 4.3 to 4.5 | 13.1 to 14.4 | 327 to 335 |
| #315, board feed closed | hidden | 2 | 2.4 to 2.5 | 8.9 to 9.2 | 286 to 333 |

There is no hidden run from before #315. None of these builds had #315's last
commit.

The app's wakeups and the page's CPU were higher on screen after #315 than
before it. Not traced: that needs both builds run through the same steps, each
an install that restarts the person's app.

## What the children are (2026-11-30, on screen, one run with `--spawns`)

The CPU is a floor: a child is sampled while it lives.

| Started by | Command | A minute | CPU, at least |
|---|---|---|---|
| app | `seamux crew-sync` | 0.5 | 4.10 |
| board server | `git status` | 55 | 2.17 |
| app | `git branch` | 69 | 1.26 |
| board server | `git branch` | 55 | 1.03 |
| app | `lookout gh sync` | 5.5 | 0.76 |
| app | `tmux list-sessions` | 74.5 | 0.67 |
| app | `deep-plan status` | 2 | 0.66 |
| board server | `git rev-parse` | 22 | 0.44 |
| board server | an adapter (Python) | 3 | 0.41 |
| board server | `deep-plan status` | 1 | 0.38 |
| app | `git rev-parse` | 18.5 | 0.34 |

One run of `crew-sync` was seen in the two minutes, so its figure rests on a
single launch. It includes what that run started and reaped. The `tmux` polling
this plan first set out to remove is a small part of the whole. The page stood
at 644 MB in this run and 460 MB in one two minutes earlier, above any run in
the first table.

## After app-idle-cost (2026-12-02)

Each build was installed on the same machine, and other sessions kept working.
Main is `4a3e09d4`. `6ed7d7be` has the watcher, the hub, git read from files
and the board in the page. `11a29996` adds the quieter crew-sync, the page's
terminals and side column waiting to be told, and the page dialogs.

**Hidden**

| Build | Runs | Own CPU | Children | Total | App wakeups/s | Page MB |
|---|---|---|---|---|---|---|
| main | 2 | 3.4 to 4.3 | 7.9 to 8.8 | 12.2 to 12.3 | 16 | 718 to 720 |
| `6ed7d7be` | 2 | 1.7 to 2.3 | 6.0 to 6.5 | 7.7 to 8.8 | 15 to 17 | 332 to 335 |
| `11a29996` | 3 | 1.3 to 2.3 | 0.4 to 3.1 | 1.7 to 4.4 | 11 to 13 | 395 to 397 |

Hidden, crew-sync and lookout's PR rounds wait ten minutes instead of two, so
most two-minute runs see neither. The 3.1% run is the one that caught a sync.

**On screen and idle**

| Build | Reduce Motion | Runs | Own CPU | Children | App wakeups/s | Page MB |
|---|---|---|---|---|---|---|
| `6ed7d7be` | on | 2 | 4.9 to 7.4 | 6.4 to 8.1 | 66 to 85 | 268 to 272 |
| `11a29996` | on | 3 | 6.0 to 6.9 | 4.8 to 9.6 | 101 to 105 | 297 to 334 |
| `11a29996` | off | 3 | 11.8 to 15.9 | 4.6 to 8.4 | 146 to 148 | 309 |

With Reduce Motion on, CPU on screen is the same as at `6ed7d7be`. The app's
and the page's wakeups are higher, from 66 to 85 a second to about 103, and
from 20 to about 35. That rise is not traced. With motion on, the board's
and the panes' animations double the page's CPU and quadruple the GPU's.

Before the plan, runs on screen came to 22.5 to 42% in all.

**One crew-sync run**, a dry run started by hand and counted by command,
release builds, three runs each:

| Build | CPU in all | `git branch` | `git rev-parse` |
|---|---|---|---|
| main | 2.43 to 2.79 s | 101 to 103 | 42 to 44 |
| `11a29996` | 1.05 to 1.64 s | 13 | 3 |

**Against the targets**, none is met yet. Hidden, the total is 1.7 to 4.4%
against 0.5%. On screen and idle, it is 11 to 16% against 2%. The page holds
about 300 to 400 MB against 150 MB. What is left:

- crew-sync on screen, every two minutes: 2.6 to 4.6%, mostly git and gh.
- The board server's `git status`, kept 10 s while the board shows.
- The page itself: about 2.6% CPU and 300 MB on screen with Reduce Motion on.

PR #315's rise in wakeups and page CPU was not traced; the person chose to
skip the two installs it needs.

**What a native terminal could still save.** The page's own CPU on screen,
about 2.6%, and the GPU's 0.7% are the most a native terminal and native
pages could save together, and only with motion off. Hidden, the page is
already 0.3 to 0.7%. Its memory, about 300 MB, is the larger prize, and a
native terminal alone would save only xterm's share of it, which these runs
do not measure.
