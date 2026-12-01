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
