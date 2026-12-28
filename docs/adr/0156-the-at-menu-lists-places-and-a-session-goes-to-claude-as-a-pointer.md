# 0156. The @ menu lists places, and a session goes to Claude as a pointer

Date: 2026-12-27

## Status

Accepted. Changes how [ADR 0155](0155-an-at-file-pick-goes-into-the-message-as-text-and-the-app-does-the-search.md)'s scopes are shown and which keys move between them.

## Context

The person asked for other sessions in a chat's `@` menu, and later for Notion, Drive, Jira and Shortcut. Three file scopes fit in a row of buttons above the list. Eight places do not. From drawn options they picked a list of places down the menu's side.

The menu already listed open sessions, but only below this worktree's files, and an `@` word stops at a space while a session's title rarely does. Past sessions were not listed at all.

## Decision

The menu has places down its side: This worktree, All repos, This Mac and Sessions. ⇥ goes to the next and ⇧⇥ to the one before. → at the end of the word opens a folder, which ⇥ did until now. On a typed path, and for a guest, ⇥ still opens it. A menu too narrow for the list shows the places in a row on top.

**Sessions** has two parts:

- **Open** are the other workspaces with a session running, each with whether it is working, waiting for the person or idle. A pick tells Claude to find it with `ListAgents` and ask it with `SendMessage`. A chat that has gone to sleep ([ADR 0154](0154-a-quiet-chat-stops-its-claude-and-the-relay-stays-to-wake-it.md)) is listed as asleep, and since nobody would answer, a pick gives its transcript instead.
- **Past** are the ones in the index of transcripts that the app already keeps for resuming, found by title, first and last prompt, repo and branch. A pick gives Claude the transcript's path and says to search it, since one can be far longer than a context window.

Neither puts the other conversation into this one. The search does not read whole transcripts either, so words said only in the middle of a session do not find it. Sessions that ran in a temporary folder are left out: they are tests' and scripts'.

A search here runs from the `@` to the caret, spaces included. When its words match nothing and hold a space, the menu closes, because the person is writing the sentence.

Typing that pauses counts the matches in this worktree and in Sessions. All repos and This Mac get a count once they are searched, because each search reads far more.

A guest in a shared chat gets no places and no sessions: the share server refuses `chat_sessions`.

## Consequences

⇥ no longer takes the first file when the search widened by itself. ↓ then Enter does.

The first Sessions search after the app starts reads the ends of every new transcript, so the menu asks in the background as soon as an `@` is typed. Later answers come from memory. A list of past sessions older than 20 seconds is still shown, and read again for the next search; one older than 5 minutes is read again first. Open sessions are at most 3 seconds old.

An online place, when one is added, goes in the same list. It has to wait for a press before it sends anything, which these places do not need.
