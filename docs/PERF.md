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

## What motion costs (2027-01-01)

Measured in a bare `WKWebView` on macOS 27.3, on the built-in 120 Hz display,
with the chat's own CSS and `ChatSea`, in runs of 3.5 to 6 s. "Host" is the
process that holds the web view, which for the app is `seamux-app` itself.

| The page | Host wakeups/s | Host CPU % | Page CPU % |
|---|---|---|---|
| nothing moves | 0 to 2 | 0.0 to 0.1 | 0.0 to 0.1 |
| one pulsing dot | 286 to 293 | 2.1 to 3.3 | 0.0 to 0.1 |
| the sea, `run` | 285 to 295 | 2.0 to 5.0 | 0.0 to 0.5 |
| the quiet sea, `run` | 288 to 291 | 1.9 to 2.4 | 0.1 |
| a lanes block scrolled out of view | 293 to 310 | 4.1 to 4.7 | 0.1 to 0.7 |
| the same block, paused (`.unseen`) | 3 to 25 | 0.1 | 0.1 |
| the sea, stepped by script 10 times a second | 290 | 1.4 to 2.1 | 2.1 to 3.9 |
| text that changes once a second | 179 | 0.4 | 0.2 |
| a 0.6 s pulse every 3 s | 115 | 0.5 | 0.3 |
| a 0.6 s pulse every 6 s | 59 | 0.3 | 0.1 |

- While any animation runs, WebKit keeps a display link at full rate in the
  host. How many run, and how big they are, hardly matters. The quiet sea does
  not wake the host any less than the full one.
- Being out of sight does not help: scrolled away, `visibility: hidden` and
  `opacity: 0` all cost the same as in view. `display: none` and a paused
  animation cost nothing.
- The link stays on for about half a second after any change to the page, so a
  one-second ticker costs over half the wakeups of constant motion. Tickers
  that change the page in the same frame share that (`everyShown` in
  `app/ui/seen.ts`).
- `steps()` and a lower frame rate by script do not let the link rest, and the
  script makes the page repaint. Only motion that stops saves anything.
- Animating inside an SVG costs the page more: a radar sweep took 3.7% in the
  page and 2.9% in the GPU process, on top of the link.

The app at `b759ed9c`, in 120 s runs, window on screen, other sessions
working. Whether the window had focus was not recorded; behind another app its
animations are paused, which every run but the fourth looks like.

| Run | Own CPU | Children | App wakeups/s | Page MB |
|---|---|---|---|---|
| 1 | 8.5 | 4.0 | 58 | 810 |
| 2 | 3.4 | 2.0 | 31 | 824 |
| 3 | 2.2 | 2.6 | 30 | 784 |
| 4 | 17.5 | 7.5 | 136 | 810 |
| 5 | 7.8 | 2.8 | 53 | 779 |

One more run with `--spawns`: `crew-sync` used at least 2.0% (one launch), the
Python adapter 0.9% (6 a minute), `deep-plan status` 0.6% and `lookout gh sync`
0.2%. `git status` ran once in the two minutes, against 55 a minute in
November, and nothing else reached 0.1%.

The page's memory is the furthest from its target: 806 MB 18 minutes after
launch, 686 MB of it WebKit's own heap (JavaScript objects and the DOM) and
75 MB graphics.

**This branch (`b759ed9c` and the timer changes), 60 s runs, other sessions
working.** In front is read from the app's focus log, which shows no loss of
focus in those minutes.

| Window | Runs | Own CPU | Children | App wakeups/s | Page MB |
|---|---|---|---|---|---|
| in front | 3 | 12.3 to 13.4 | 0.1 to 5.4 | 163 to 169 | 170 to 195 |
| hidden | 3 | 1.2 to 2.0 | 0.1 to 0.7 | 8 to 9 | 523 to 547 |

There is no in-front or hidden run of `b759ed9c` itself, so these do not say
what the timer changes saved. Whether a turn ran in front was not recorded.

**What the page kept was the text of scripts.** It held 164 to 201 MB at rest
after a launch, went from 174 to 470 MB in the minute a long chat was opened,
and kept 450 to 550 MB after the window was hidden. WebKit's low-memory signal
(`notifyutil -p org.WebKit.lowMemory`) took it from 459 to 265 MB in 12 s.

The shell handed every payload to the page inside a script
(`evaluateJavaScript`), and WebKit keeps the text of the scripts it runs: a
garbage collection does not free it, only memory pressure does. It now passes
them as data to one fixed script (`hand` in `app/macos/WebShell.swift`).
Measured with the real `WebShell` in a bare window, on 50,000 events (40 of 50
batches, 32 MB, sent while it showed and the rest as it came back):

| Payloads | Page before | 3 s after | 11 s after |
|---|---|---|---|
| inside a script | 12 MB | 94 MB | 92 MB |
| as data | 12 MB | 12 MB | 12 MB |

Small messages cost about 5 microseconds more each in the page.

In the app, one session of each build, 7 to 15 minutes after launch, with long
chats opened by hand and not the same ones:

| | Inside a script | As data |
|---|---|---|
| Highest reading | 547 MB | 362 MB |
| After the first climb | stayed at 450 MB or more | 335 MB, then about 240 MB by itself |
| WebKit's heap, before and after the low-memory signal | 301, 129 MB | 228, 141 MB |
| The page, before and after it | 459, 265 MB | 351, 250 MB |

So less is left behind (87 MB of heap against 172), and some still is. What
that is has not been traced. After the signal the page holds about 250 MB with
a long chat open, 88 MB of it graphics, against the target of 150 MB.

So whatever shows that something runs moves for about six seconds and then
holds still, plugged in or not, until the next change: the sea and its letters
(`chat_sea_model.ts` `REST_MS`), the running dots, the lanes, the rail's beads,
the Bosun's whistle, a running review, the radar's sweep. Each has a still look
no finished or waiting one shares: a dot in a ring, a second ring, a glow,
drawn sound. A new one needs both, an end and that look. What loads for a
moment (a spinner, typing dots) may loop: its end takes it away.

One panel in a small WebKit host, on the release styles: the strip, a live lane
block, a running dot, a bead, a held message and a caret at once.

|  | the app's CPU | its wakeups/s |
|---|---:|---:|
| moving | 5.8% | 318 |
| at rest | 0.05% | 1 to 3 |
| the quiet look, moving | 5.2% | 316 |
| the quiet look, at rest | 0.05% | 1 |

No clock ticked in that panel. While an agent's lane counts its seconds, the
one-second ticker above still keeps the link on for over half the time, at
about a tenth of the CPU.
