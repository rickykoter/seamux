# 0124. tmux, run by the seamux app, is the only backend. The backend pick, Kind::Cmux, the cmux crate and every cmux branch go, and SEAMUX_BACKEND=cmux or SEAMUX_HOST=cmux is ignored with a one-line note.

Date: 2026-12-04

## Status

Accepted

## Context

ADR 0047 picked one backend per process: SEAMUX_BACKEND, else cmux when its socket answers, else tmux. The app's tmux backend has since grown its own notifier, crew-sync timer, doctor and registry, and the person no longer runs cmux.

## Decision

The person runs only on tmux and wants cmux gone, not deprecated. A second backend doubles every view's sources and id spaces (ADR 0047's own reason for picking one per process), and keeping it costs a fake in every probe.

## Consequences

Supersedes ADRs 0047, 0050, 0051, 0110 and 0112, and in part 0004, 0005, 0022, 0027, 0041, 0046, 0052, 0053, 0054, 0080, 0085 and 0087. A machine still running Claude in cmux loses crew's hooks there without an error. Board Feed allow/deny chips, screen text on Wall tiles, the pane-frame colour, cmux's command palette and the migration offers from cmux are gone, not ported.
