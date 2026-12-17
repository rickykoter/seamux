# 0143. /btw in a chat pane asks the Bosun, and the relay keeps the aside

Date: 2026-12-16

## Status

Accepted

## Context

In a terminal, Claude Code's `/btw` asks a side question that stays out of the conversation. Headless `claude -p` doesn't list it, so in a chat pane `/btw …` went to Claude as an ordinary turn and became part of its history. The Bosun already answers questions from other sessions, with sources, and doesn't touch the chat's conversation. The person asked for `/btw` in a chat to go to the Bosun.

## Decision

The chat page handles `/btw <question>` itself. Claude never receives it. The app (`chat_btw`) starts the Bosun when none is running, then queues the question as an ask, the same kind `seamux bosun ask` makes (an `ask:<who>` queue item with the ask prompt). The question carries the chat's branch and worktree, and its workspace (the repo folder's name when the page has no title). The app waits up to 30 minutes for the answer file, then up to a minute more for the Bosun's log entry, which gives the sources. An item the queue gave up on ends the wait at once.

Each ask is a feed entry, the way ADR 0140's shell runs are. The app tells the relay when the ask is queued and when it ends (op `aside`, event `aside`: state asking, answered or failed, with the answer, its sources or why it failed). So the card keeps its place between Claude's turns and replays to a page that attaches later. The app tells the relay about the end itself, so a closed page still gets its card finished. A page that finds a card still asking follows it (`chat_btw_follow`); after an app restart, that also starts the wait again. A relay from before the op refuses it, and the page then keeps the entry itself until it reloads. The op is additive, so the relay's protocol number stays 3.

The card reads as an aside: a dashed "Bosun · aside" card set in from the left, with the question, then the answer and its source chips. Send to Claude puts the question and answer in the composer; nothing reaches Claude otherwise. The chat's ⌘F search finds an aside by its question, answer, sources or why it failed, as a Bosun entry: a Bosun chip and a `bosun:` prefix narrow to them, and each aside has a mark on the waypoint rail (a hollow blue ring; a failed one is an error mark too). A search jump opens a folded aside. A share's guest has no Bosun to ask, so its `/btw` still goes to Claude, and its slash menu doesn't offer the Bosun's.

## Consequences

A bare `/btw` in a chat asks the person for a question rather than sending anything. Claude's own `/btw` is not reachable from a chat; the terminal view still has it. An app restart while an ask waits leaves the card asking until a page shows it again and follows it. Folding a card is the page's own state and is not kept across reloads.
