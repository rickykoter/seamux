# 0157. An online place in the @ menu is searched by Claude, only when pressed

Date: 2026-12-28

## Status

Accepted. Adds to the places of [ADR 0156](0156-the-at-menu-lists-places-and-a-session-goes-to-claude-as-a-pointer.md).

## Context

The person asked to find Notion, Google Drive, Jira and Shortcut pages from a chat's `@` menu. They also asked that anything that leaves the machine and costs money be clear and meant.

regatta holds no password or token for these services. Claude does, through the connectors the person signed in to on claude.ai, and only a running Claude can use them. So each search is a small Claude turn. Measured with Haiku on one held process, the first search took about 5 seconds and 0.4¢ and later ones 2 to 3 seconds and under 0.2¢.

## Decision

Notion and Google Drive are places in the menu, below a line. Their icon joins Claude's sparkle with an arrow going out.

**A search needs a press.** Typing, or opening the place, sends nothing. The menu shows the words that would go, where to, and about what it costs. Enter or the button sends them. While it runs the menu shows each step with its time, and Escape stops it. So does closing the menu. The results say how long it took and what it used. A failed search is never repeated by itself. The one exception is a call that never left because the connector was still loading: it is made once more, and both turns are in the cost shown.

**The app writes the call, and Claude copies it.** This is the held session of [ADR 0152](0152-one-shared-session-for-every-voyage-the-guard-reads-the-page.md), but a separate one, with nothing it could write with. Its guard mode, `search`, allows two tools, Notion's search and Drive's, and only with the exact input the app listed for that turn. Finds are read from the tool's own answer. Only https links on the service's own hosts are kept.

**A pick is a chip with a link.** The chip's name opens the page in the browser, as ⌥↵ does from the results. Claude gets the link and which connector tool reads it, not the page's text. ⌘↵ keeps the results open, since they were paid for. They are kept for 10 minutes, so the same words do not cost twice.

Whether Claude is signed in comes from `claude mcp list`, which uses no model. It runs when an online place is opened, and when the Connections page is, which lists Google Drive with its sign-in. There is no switch there, since nothing is sent without a press.

A guest in a shared chat gets none of this: the search would spend the host's usage and read what the host can.

## Consequences

The search's Claude stays up for 10 minutes after the last search, so the next is quick. A stopped or timed-out search ends that process, and since only the end of a turn says what it used, the menu then says the cost is not known.

The costs shown are Claude's list prices. On a subscription they count against its limits instead of a bill.

Jira can be added the same way once its connector is signed in: one more tool in the guard, one more call, and how to read its answer. Shortcut has no connector on claude.ai.
