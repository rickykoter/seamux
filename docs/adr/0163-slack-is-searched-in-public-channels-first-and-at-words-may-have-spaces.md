# 0163. Slack is searched in public channels first, and @ words may have spaces

Date: 2026-12-31

## Status

Accepted. Adds a place to [ADR 0157](0157-an-online-place-in-the-at-menu-is-searched-by-claude-only-when-pressed.md) and changes how [ADR 0155](0155-an-at-file-pick-goes-into-the-message-as-text-and-the-app-does-the-search.md) ends an `@` word.

## Context

The person asked to find Slack messages from a chat's `@` menu, and for the menu to handle spaces between search terms better.

Claude's Slack connector has two searches. One reads public channels. The other also reads private channels, group messages and direct messages. A search for a common word in the second can show Claude things that have nothing to do with the chat.

A space used to end an `@` word when searching files, so `@coupon field` could not find `CouponField.js`. Only the Sessions and online places kept spaces. Moving from files to one of those lost every word but the first, because the menu had already closed.

## Decision

**Enter searches public channels.** Private channels and direct messages have their own button, ⌘↵. After a public search they are a row under the results, or the button if nothing was found. The two are separate places to the guard, so a press for one cannot run the other. What each search found is kept apart, and the heading says which one it was.

**Slack's filters are typed as words.** `from:`, `in:`, `after:` and the others Slack knows go in the connector's own filter field, and a quoted phrase stays whole. Everything else is a word to find.

**A picked message goes in as a link and an id.** Claude reads the thread itself, as it does with a Notion page. The rest of what was found does not go into the chat.

**A space no longer ends the word.** Each word has to be somewhere in a file's path, in any order. A word of one or two letters has to begin a part of it, or nearly every path would match. The exact phrase still ranks first.

**A sentence is told from a search by whether it matches.** With several words and no match, the menu folds to the row of places and a line that says so. Only ⇥ and Escape are the menu's then. Enter sends the message, and the arrows move in the text. ⇥ takes all the words to the next place. The menu closes for good after five words, after punctuation and a space, and after a finished path or a line number and a space.

## Consequences

"fix @coupon field" and Enter now takes the file it found, where before the menu had closed at the space and Enter sent the message. The lit row shows this, and Escape closes the menu.

The connector answers in Markdown, not JSON. The app reads only the headings it knows, checks that each link is a slack.com message, and refuses an answer with more or fewer results than it says it has. A line somebody wrote in a message can then not pass for a result.

The answer for private channels and direct messages was not looked at while building this, since that would have read someone's messages. It is assumed to have the same shape as the public one. If it does not, the search says that it could not be read, not that nothing was found.

On the whole Mac, several words are two Spotlight searches: names with every word, then names with any of them, since Spotlight cannot search folder names in a path.
