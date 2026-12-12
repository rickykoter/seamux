# 0140. A chat pane's command mode runs in its companion shell, and the relay keeps the runs

Date: 2026-12-12

## Status

Accepted

## Context

A chat pane drives headless `claude -p`, which has no bash mode: a message that starts with `!` goes to the model, which then runs it through its Bash tool. That costs a model turn and a permission check. Claude's replies also suggest commands (a bash block, `! gh auth login`, `git log -3` in backticks), and before this the person had to copy each one into a terminal. The person asked for a terminal mode in the chat: run any command, and run Claude's suggestions in it.

## Decision

The app runs the commands, not Claude. They go to the pane's companion shell (the ⌘J shell of a terminal pane): a tmux pane split under the relay's and zoomed away, so `cd` and exported variables carry from one command to the next. tmux pipe-pane copies the shell's output to a file. A private OSC sequence (`ESC ] 7701 ; C` before a command's output, `ESC ] 7701 ; D ; <status>` after) marks each command's start and end. zsh and bash print the marks from hooks typed into them once (preexec and precmd; PS0 and PROMPT_COMMAND), so their history shows the command as typed. Any other shell gets the marks typed around the command. A program that switches to the alternate screen opens the shell as a drawer under the chat, where the person types into it directly.

Each run is a feed entry. The app tells the relay when a run starts and when it ends (op `shell`, event `shell`), with the end carrying the output's tail (at most 400 lines, 48 KB). So a run keeps its place between Claude's turns and replays to a page that attaches later. The app tells the relay about the end itself, so a run still gets its card finished when the page closes mid-run. A relay from before the op refuses it, and the page then keeps the entry itself until it reloads. The op is additive, so the relay's protocol number stays 3.

Claude never sees a run unless the person presses Send to Claude. That puts the command, how it ended and the output's last 120 lines in the composer as a console block.

## Consequences

The companion shell is the session's active tmux pane while the drawer shows it. The chat's handover code (open in terminal, quit) now targets the relay's own pane rather than the session's active one, and leaving the chat zooms the relay's pane back. A command that never prints its end mark (a server, or a shell closed under it) keeps its card running until the shell pane goes. One command runs at a time per chat: a second is refused until the first ends or is stopped.
