# 0158. The Artifacts place lists this Mac's for free and searches claude.ai from a row

Date: 2026-12-28

## Status

Accepted. Adds a place to [ADR 0157](0157-an-online-place-in-the-at-menu-is-searched-by-claude-only-when-pressed.md).

## Context

The person asked to find artifacts, their own and those shared with them, from a chat's `@` menu. Claude's public API has no search for them: its Compliance API lists an organization's artifacts for an admin, with no words to search by. Claude Code has a built-in MCP server, `claude-artifacts`, whose `list_artifacts` tool searches titles and descriptions. Through the held session the first search took about 4 seconds and 0.4¢, and later ones under 2 seconds and about 0.1¢.

regatta's own index already has the artifacts that sessions published from this Mac. On the machine this was built on it held 17 of about 30. Most of the rest were made on claude.ai. The index also missed any published through the `claude-artifacts` server's own tools, and records those from now on.

## Decision

Artifacts is a third online place. As you type, it lists the matches from regatta's index, under "Published from this Mac". Nothing is sent for these.

**The search is a row below them.** With matches listed, Enter has to mean "take this one", so the search cannot also be on Enter. Its row is last and never the one lit at first. With no match on this Mac, the place asks the way Notion does. What the search finds comes first, and a match already listed is not shown twice.

**The guard allows one more tool.** Claude Code loads the artifacts' server only when `Artifact` is among `--tools`. That also brings tools that publish, edit and delete artifacts. The `search` guard refuses all of them, listed or not. It allows `list_artifacts` only with the exact input the app wrote.

**Two calls for several words.** `list_artifacts` matches the words only as typed, in order, so "coupon dashboard" would miss "Coupon launch dashboard". With several words Claude also searches for the longest one, and the app keeps those whose titles have the rest. Each call asks for 100, the highest limit, because the limit also sets how much of the list is looked through. When claude.ai says there is more, the menu says so instead of "none".

There is nothing to sign in to, so the place is not in the sign-in check. A Claude Code without the server says so when searched.

## Consequences

The search reads titles and descriptions, not what a page says.

`list_artifacts` is not a documented interface. If its answer changes, the search says that it made no sense and the free list still works.

An artifact deleted on claude.ai stays in the list for this Mac, since the index does not hear of it. Its link then says it is gone.
