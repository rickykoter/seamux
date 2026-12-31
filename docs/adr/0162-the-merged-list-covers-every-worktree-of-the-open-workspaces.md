# 0162. The merged list covers every worktree of the open workspaces' repos

Date: 2026-12-31

## Status

Accepted

## Context

The board's data describes workspaces only. 85 of the 151 merged worktrees have none.

## Decision

More than half of the leftovers have no workspace, so a list built from the board's cards would miss them. A worktree the person hid, snoozed or parked, one with an agent working, and one whose workspace was used in the last two hours are left out.

## Consequences

The board's data gains a merged list that is not made of workspace rows, so its readers must not count it as cards. Repos with no open workspace are not listed. The list is as old as crew-sync's last read, at most 15 minutes, and the window checks each worktree again.
