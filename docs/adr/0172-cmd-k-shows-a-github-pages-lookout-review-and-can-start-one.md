# 0172. ⌘K shows a GitHub page's Lookout review, and can start one

Date: 2027-01-01

## Status

Accepted. Builds on [ADR 0171](0171-cmd-k-searches-the-same-places-as-the-at-menu-and-opens-what-it-finds.md), and adds commits to [ADR 0164](0164-the-github-place-goes-through-gh-and-is-free.md).

## Context

The person searches GitHub in ⌘K and wants to know whether a pull request, branch or commit was reviewed. If it was, they want to go to the review. If it was not, they want to start one there and watch it.

Most reviews are opened from a terminal, and many belong to worktrees that have since been deleted. The Lookout tab lists the newest twelve. GitHub's list had no commits, and the app could not review one.

## Decision

**The right pane says it, under the page.** It shows the newest review's title, open findings and age, then up to two earlier ones. ⌘↵ or the button opens the review in the Lookout tab. The answer comes from the review records on this Mac, so the words typed are not sent. For a pull request found by searching, `gh` is asked for its branch, once. If it cannot say, only the reviews linked to the pull request are found.

**How a review is matched.**

- A pull request: by the number `lookout gh sync` linked, or by its branch when the review has no link yet.
- A branch: by its name, in the same repo. A deleted worktree's repo is read from the checkout it belonged to.
- A commit: by the last commit the review read. A squash commit also matches the review of the pull request its first line ends with, and the pane names that pull request.

A review of uncommitted work does not count as one of the commit it sits on. A review of `main` against `origin/main` does not count as one of the branch.

**Starting one is a press.** It runs Claude, so the pane says that first. It uses the Lookout form's own settings: one reviewer, high depth, the default model. ⌘K closes and the Lookout tab opens on the run. If it cannot start, the reason shows in ⌘K.

**Commits are listed, and can be reviewed.** They come from the last fetch, as branches do. A review of one compares it with its first parent. It has no branch, so its fixes stay local.

**A merged pull request can be reviewed too.** Its branch is often deleted, so the app fetches GitHub's own ref for it, and compares with the base as it was.

## Consequences

The default branch and issues offer no review.

A commit older than the 40 newest of its repo is not listed.

The `@` menu lists commits too, but does not show reviews. ⌘↵ there already means "add and pick another".
