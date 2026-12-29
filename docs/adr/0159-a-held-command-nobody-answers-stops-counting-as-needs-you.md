# 0159. A held command nobody answers stops counting as "needs you"

Date: 2026-12-28

## Status

Accepted. Adds to [ADR 0094](0094-a-held-command-runs-only-from-a-person-s-click-and-its-text-c.md).

## Context

When bash-guard refuses a command, the pane's card moves to "needs you" until the person runs, copies or dismisses it. Often nobody does. Claude finds another way, the turn ends, and the card stays amber for days. On the machine this was built on, six of the seven cards that needed the person were holds from 5 hours to 3 days old, and the seventh was a real question.

The board also showed one reason per card. That one question hid a landing that had failed.

## Decision

**A hold goes old.** Two hours after bash-guard refused the command, and once the turn it was refused in has ended, the hold no longer counts as needing the person. Both have to be true. A new turn in the pane does not make it fresh again: the state history says whether the pane went idle after the hold. After a day the hold is old without asking the history. A question from Claude never goes old, because Claude is still waiting on it.

**It moves and is not deleted.** With nothing else going on, the workspace goes to the board's "Unanswered" section, with a dismiss on each row and one for all of them. A workspace with something else going on keeps that state and names the hold on an "Also" line. The pane's banner still offers the command.

**Dismissing there stays where you are.** The page names each record by pane and time, as ADR 0094 has it, and the app clears those records without opening the pane. Run, copy and allow still go through the pane's own banner.

**Every reason is named.** The board collects everything that asks for the person or is broken. The most pressing sets the card's state, and each of the others gets an "Also" line with its buttons.

## Consequences

⌘. and the wall use the same rule, so they no longer stop at old holds.

A merged worktree with an old hold stays in "Unanswered" until the hold is dismissed. Only then does it settle.

Two hours is a constant in `crew_core::held`, not a setting.
