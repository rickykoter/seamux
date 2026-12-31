# 0161. Force from the window keeps a copy of everything and may override a plan the person named

Date: 2026-12-31

## Status

Accepted

## Context

ADR 0033 lets only a person at a terminal close a workspace that holds live plan or family work.

## Decision

Force is for work that a guard holds but the person no longer needs. A copy makes a wrong click recoverable. Nine of the twelve plans in the way are only waiting on delivery, and typing yes in a terminal for each one defeats a bulk window.

## Consequences

This changes ADR 0033: a click in the app's confirm, which names each plan and family, now counts as the person's yes, and each override is logged. Uncommitted changes go to a git stash, ignored files move to ~/.claude/crew/reclaimed, and a branch with commits that did not land is kept. Kept files still take up disk space, and nothing deletes them automatically. crew-reclaim refuses force inside an agent's session, and without a terminal unless the app ran it from its own confirm.
