# 0050. Without cmux, the app posts macOS notifications itself when a pane's status file changes

Date: 2026-10-31

## Status

Superseded by [0124](0124-tmux-run-by-the-seamux-app-is-the-only-backend-the-backend-p.md): with cmux gone, the app's notifier is the only one and posts on every session.

## Context

Hooks are separate processes and cannot reach the app. Pane-status files are already the record of state.

## Decision

Without cmux, the app posts macOS notifications itself when a pane's status file changes

## Consequences

No notification appears while the app is not running. Under cmux the app posts nothing, because the hooks already notify through cmux. A notification is posted when a pane moves to needs_input, or when a turn ends with working going to idle.
