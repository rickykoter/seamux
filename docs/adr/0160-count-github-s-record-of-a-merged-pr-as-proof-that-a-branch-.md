# 0160. Count GitHub's record of a merged PR as proof that a branch landed

Date: 2026-12-31

## Status

Accepted

## Context

git's safe branch delete refuses a squash-merged branch, so removing 104 worktrees would leave about 104 local branches behind.

## Decision

A squash merge puts the work on main as one new commit, so HEAD is never an ancestor of main. Today's fallback merges HEAD into main and looks for no change, which stops working once main edits the same lines. GitHub records the PR's last commit and its merge commit. The branch landed when the merge commit is in the default branch and HEAD is the PR's last commit, or an ancestor of it.

## Consequences

A worktree whose PR merged into another branch, or was closed without merging, still counts as not merged. A local branch is deleted only when its last commit is exactly the one the merged PR recorded, because GitHub keeps that commit and it can be fetched back. With no network and nothing cached, the check falls back to today's git-only test.
