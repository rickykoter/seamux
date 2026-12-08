# 0138. Orca is a fifth host, orca, detected by ORCA_WORKTREE_ID

Date: 2026-12-08

## Status

Accepted

## Context

In an Orca terminal the plugins fall back to the terminal host: doctor says host: terminal, and pages are only printed as links, though Orca sets TERM_PROGRAM=Orca, ORCA_WORKTREE_ID and ORCA_CLI_BIN_DIR and its CLI can open a tab beside the terminal.

## Decision

Orca is a fifth host, orca, detected by ORCA_WORKTREE_ID. It comes after SEAMUX_HOST, SEAMUX_PANE_ID and CLAUDE_CODE_REMOTE and before the desktop entrypoints. SEAMUX_HOST=orca forces it. All three copies of the rule (deep-plan, lookout, chartroom) and the three hook scripts that parse SEAMUX_HOST change together. The person picked ORCA_WORKTREE_ID: Orca sets it only in a terminal it manages, and it names the worktree the tab should open in. TERM_PROGRAM=Orca is shown in doctor's reason but not required, since a shell that leaves Orca can keep it. The regatta app's tmux and the cloud come first because a session inside them is theirs even if it was started from an Orca terminal.

## Consequences

detectHost returns orca for a session with ORCA_WORKTREE_ID and no stronger signal; SEAMUX_HOST accepts orca; the gate's, news and comments hooks list orca with the hosts whose state is ~/.claude. Plan state stays in ~/.claude, as on terminal and desktop. Pages open in Orca tabs (D2), except sealed scenarios (D3).
