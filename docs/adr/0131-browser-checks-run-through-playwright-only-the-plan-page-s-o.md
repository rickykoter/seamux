# 0131. Browser checks run through Playwright only. The plan page's 'open tab' becomes 'watch', which opens a Dock pane on a new deep-plan page that shows the run's latest frame and step while it runs and lets you scrub through the frames after it ends.

Date: 2026-12-04

## Status

Accepted

## Context

ADR 0034 ran browser checks through cmux's browser repl, and ADR 0042 added Playwright beside it for every other host. Only the repl had a live tab, the `tab` verb and the run.png replay.

## Decision

The person wanted a live view kept and picked the frame view over a headed browser kept open or the page under test reloaded in the Dock. It reuses the frames and trace.jsonl Playwright already writes, so nothing new is launched.

## Consequences

Supersedes ADR 0034 and the repl half of 0042. run.png and the repl's file sandbox go. The `tab` check verb is replaced by a frames page that works on every host that can show a URL.
