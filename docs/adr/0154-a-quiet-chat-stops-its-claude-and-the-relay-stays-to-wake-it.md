# 0154. A quiet chat stops its claude, and the relay stays to wake it

Date: 2026-12-22

## Status

Accepted

## Context

Every open chat keeps a `claude -p` running, 110 to 150 MB each at rest. On one machine 38 of 59 chats were idle, 31 of them for more than a day, and the Mac was swapping. Closing the panes would free the memory but lose the open chats.

## Decision

A chat's relay can stop its claude and stay up itself, with the socket, the replay and every window on it. The app's watcher asks for this (`{"op":"sleep","after_ms":N}`) after a day without use, or 10 minutes when the worktree is tucked or snoozed. The relay decides, because only it knows whether a turn, a card, a queued message, a background task or a scheduled prompt still needs claude.

An op that needs claude (a message, a setting, Remote Control on) starts it again with `--resume` on the same session, then sets back the permission mode, model, effort and Remote Control it had. Opening or reading the chat does not wake it.

While a chat sleeps, `asleep-<pane>` beside its pane file holds the relay's pid. Crew's end hook, the doctor, the sweeps and a park read it, and count it only while that process runs.

## Consequences

The first message after a sleep waits for claude to start and resume, one to four seconds in three tries. Remote Control goes off with claude, so a sleeping chat cannot be woken from a phone; that was the person's choice. The Bosun, ACP agents and terminal panes never sleep. A relay started before this change refuses the op as unknown and stays awake until its chat is restarted.
