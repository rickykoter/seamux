# 0171. ⌘K searches the same places as the @ menu, and opens what it finds

Date: 2027-01-01

## Status

Accepted. Builds on [ADR 0156](0156-the-at-menu-lists-places-and-a-session-goes-to-claude-as-a-pointer.md), [0158](0158-the-artifacts-place-lists-this-mac-s-for-free-and-searches-claude-ai-from-a-row.md), [0163](0163-slack-is-searched-in-public-channels-first-and-at-words-may-have-spaces.md) and [0164](0164-the-github-place-goes-through-gh-and-is-free.md).

## Context

The chat's `@` menu searches GitHub, Notion, Google Drive, Slack and artifacts. The person wanted that search in ⌘K too, where no chat is needed, to open what it finds. ⌘K listed sessions and notifications only.

## Decision

**The places go down ⌘K's side.** The person picked this over a row of tabs, and over one list with the places at its end. It is the `@` menu's own list, without the file places. ⌘K still opens on the sessions, with nothing typed.

**Tab goes to the next place, and the words come along.** Tab used to reach the links and panes in a session's preview. → at the end of the words now goes to them, and Escape comes back.

**Enter opens the page in the browser and closes ⌘K.** ⌥Enter opens it and stays, to open another. Putting a page into a session's chat is for later.

**The rule about sending words is unchanged.** Typing, or going to a place, sends none of them. A press does, and says what it costs first. Escape stops a search before it closes ⌘K, and closing ⌘K stops its search.

**Both menus share one search.** `chat_online.ts` holds the search that is out, the answers and the sign-ins, and `chat_online_view.ts` draws them. One search runs at a time across both. What Claude found is kept for ten minutes, so the same words in the other menu cost nothing. A GitHub search is free, and which repos it covers goes by the chat's folder, so its answers are not shared.

## Consequences

⌘K has no chat, so GitHub lists the repos last used first, with none put ahead of them.

Files are not a place here. The `@` menu still finds them.
