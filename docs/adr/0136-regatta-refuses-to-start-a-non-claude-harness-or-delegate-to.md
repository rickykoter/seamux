# 0136. regatta refuses to start a non-Claude harness, or delegate to one, in a worktree an active deep-plan guards, unless `--ungated` is passed. The board marks such a pane ungated.

Date: 2026-12-06

## Status

Accepted

## Context

The gate is a Claude Code PreToolUse hook (deep-plan/hooks), and no other CLI loads it.

## Decision

The edit gate and bash-guard are Claude Code hooks, so an OpenCode or agy pane in a plan root could edit while the gate is shut. The person chose to refuse, with an override, over a warning or a forced read-only mode.

## Consequences

To use OpenCode or agy beside a plan, you pass `--ungated` and take responsibility for its edits. A pane opened that way wears an ungated mark on the board until it closes.
