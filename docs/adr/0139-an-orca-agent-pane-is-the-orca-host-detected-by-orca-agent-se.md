# 0139. An Orca agent pane is the orca host, detected by ORCA_AGENT_SESSION_ID

Date: 2026-12-09

## Status

Accepted. Extends 0138.

## Context

Orca also runs Claude in agent panes (CLAUDE_CODE_ENTRYPOINT=orca), not only in worktree terminals. An agent pane sets ORCA_AGENT_SESSION_ID and ORCA_CLI_BIN_DIR but not ORCA_WORKTREE_ID, so detectHost returned terminal there: `lookout open` printed a link and never opened the review tab, though `orca tab list --worktree current` works from the pane.

## Decision

ORCA_AGENT_SESSION_ID is a second orca signal, checked right after ORCA_WORKTREE_ID, so the order of hosts is unchanged. It is Orca's own variable, so it covers any harness Orca starts, where CLAUDE_CODE_ENTRYPOINT=orca would cover only Claude. All three copies of the rule change together. openInOrca already falls back to `--worktree current` without ORCA_WORKTREE_ID, so nothing else changes.

## Consequences

`lookout open`, deep-plan and chartroom pages open in Orca tabs from an agent pane, and doctor says host: orca (ORCA_AGENT_SESSION_ID is set). The hooks need no change: they already treat orca like terminal.
