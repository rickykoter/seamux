# 0126. crew-sync's workspace renames and the speaking Claude session's task list (the checklist cmux showed, read from ~/.claude/tasks) move to the tmux registry: renames through TmuxBackend::set_title, the task items as a registry todo fact the board card shows when unfolded. The 'claude' status pill is dropped.

Date: 2026-12-04

## Status

Accepted

## Context

cmux held a workspace's title, progress and todo list in its own sidebar, and crew-sync wrote them there. The tmux registry held only description and PR facts.

## Decision

The person chose renames and the todo list. The board card already shows the plan's dial and the app's tab shows a working Claude's task count, so the pill would repeat them.

## Consequences

workspaces.json gains a todo fact that crew-sync owns, and a custom_title field for a title the person gives, which every reader shows before `title`; crew-sync and the SessionStart hook rename only a workspace with no custom_title or a crew-named one, as on cmux; readers that ignore unknown fields are unaffected. crew-sync no longer writes a synced: stamp, so the registry changes only when a fact does. The progress bar, lane status and 'claude' pill have no tmux form.
