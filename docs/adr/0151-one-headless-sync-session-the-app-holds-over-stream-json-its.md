# 0151. One headless sync session the app holds over stream-json, its database-write approval answered in the app

Date: 2026-12-22

## Status

Accepted

## Context

Claude Code asks a person to approve every artifact database write, and a headless claude -p has nobody to answer. Neither --allowedTools, a PreToolUse allow nor bypassPermissions gets past it. A stream-json claude with --permission-prompt-tool stdio sends the prompt as a can_use_tool control request with requires_user_interaction true. Live spikes showed one allow covering later batches and deletes in the same process, while --resume in a new process and /clear each asked again.

## Decision

an approval lasts as long as the process that asked for it, so only a process that outlives one sync can be approved once; held over stream-json, the request reaches the app as data and each sync's answer comes back as the turn's result, with no pane to type into or screen to read

## Consequences

The person approves once per app run, the first time a kept-in-sync voyage changes. A sync can now wait on a person, so the scheduler, Sync now and publish stop assuming a sync ends in minutes. The session runs with no pane, no persistence on disk and no SEAMUX_PANE_ID, so the Dock and Radar never list it. Its context grows with each sync until it is compacted.
