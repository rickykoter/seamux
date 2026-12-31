# 0164. The GitHub place goes through gh and is free

Date: 2026-12-31

## Status

Accepted. Adds a place to [ADR 0156](0156-the-at-menu-lists-places-and-a-session-goes-to-claude-as-a-pointer.md).

## Context

The person asked to find branches, pull requests and issues across their repos from a chat's `@` menu. The menu already listed the pull requests of the chat's own repo, and nothing from any other.

`gh` is already signed in on a machine that runs regatta. It answers in under a second and uses no Claude.

## Decision

**GitHub sits between the sessions and the paid places.** It is below the line, since it leaves the machine. It has no sparkle, since no Claude runs.

**The recent ones are listed at once.** Opening the place reads the latest 30 pull requests and 30 issues of each repo in the code folder, up to 30 repos. Only the repos' names are sent. What is typed is matched here, against the number, title, repo, state, author and branch. The app keeps the list for a minute.

**Branches come from the last fetch.** GitHub's API cannot sort branches by date, and the checkout already knows them. The heading says "as last fetched". Only branches with plain names are listed, because Claude is told to run git with the name.

**A search is a row, and a press.** It costs nothing, but it sends the person's words, so it waits like the others. It covers every repo of the owners whose repos are in the code folder, cloned or not. Words like `is:open` or `repo:owner/name` pass through. GitHub finds pull requests or issues in one search, not both, so a search is two calls. If either fails, the menu shows the error, because half an answer would read as "no issue has it".

**A pick is a link and the `gh` command that reads it.** Links are built from the repo and the number, not copied from the answer.

## Consequences

A shared chat's guest does not get this place: it reads what the person's `gh` can.

A repo whose origin is not github.com is not listed. A branch pushed since the last fetch is missing until the next one. If `gh` is missing or signed out, the branches still list, under a line with what `gh` said.
