# 0155. An @ file pick goes into the message as text, and the app does the search

Date: 2026-12-27

## Status

Accepted

## Context

`@` in a chat's composer listed the worktree's plans, reviews, charts, PRs and the other sessions, but no files. Claude Code's own `@` menu lives in its terminal, which a chat pane does not have. The person asked for a file finder that starts in the current worktree, can search wider, and does more than the terminal's.

A pick can reach Claude in two ways: as a chip above the message, as plans and PRs do, or as text in the sentence. Headless `claude -p` reads `@path` in a message just as the terminal does. We checked `@a.txt#L4-5`, `@"my dir/b c.txt"`, `@~/x` and absolute paths, and each one arrived with the file's content.

## Decision

A file goes into the sentence as `@path`, quoted when the path has a space or anything past plain ASCII letters and marks, with `#L4-9` for lines. "Compare @a with @b" then says which file is which. The text also survives the queue, steering, the stash and ↑ with no code of its own. Plans, reviews, charts, PRs and sessions stay chips, because Claude Code has no `@` form for them.

The app does the search (crew-core's `filefind`), in three scopes:

- **This worktree** is git's list, tracked and untracked, read again when it is 2 seconds old. Files git ignores are listed last.
- **All repos** adds every repo in the code folder and each open workspace's worktree. A file that several worktrees of one repo hold is listed once.
- **This Mac** adds what Spotlight finds by name under the home folder. The app does not walk the home folder itself, because macOS would ask for permission to Documents, Desktop and the rest one at a time.

Every new `@` starts in the worktree. When nothing there matches, the other repos are searched too, with no row picked, so Enter still sends the message as typed.

A guest in a shared chat searches only that chat's worktree, without the files git ignores. The app refuses the wider scopes, typed paths and a look at any file outside that list. When the chat's folder is outside git, nothing says which files are private, so a guest there searches none.

## Consequences

Spotlight takes up to 2.5 seconds, so the repos' matches show first and the Mac's join them. It matches part of a name, not scattered letters, and finds nothing in folders it does not index. An agent other than Claude Code gets `@path` as plain text and has to read the file itself. The first all-repos search reads every checkout once, which takes about a second with ninety of them.
