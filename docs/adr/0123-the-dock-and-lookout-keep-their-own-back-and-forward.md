# 0123. The Dock and Lookout keep their own Back and Forward

Date: 2026-11-30

## Status

Accepted

## Context

A link followed in a plan, a review or an agent's page had no way back. The webview's own history does not fit: every frame shares one list, the app cannot see what is in it, setting a frame's address adds to it, and pages that show a new place with `replaceState` (lookout's files, deep-plan's sections) add nothing. The pages are on another origin than the app, so it cannot read where they are either.

## Decision

The Dock's side column and the Lookout tab each hold a list of stops (navstack.ts): a tab or review, a path in its page, and how far down it was. The intent server adds inject/nav.js to the pages it serves under /plan/, /review/, /ask/, /agent/, /run/ and /runs/. Framed, it tells the app where the page is, and moves the page when the app asks. ⌘[ and ⌘] and a mouse's side buttons go back and forward; stepping through the tabs moves to ⌃Tab and ⌃⇧Tab.

## Consequences

A report is taken only from a frame's own window and origin, and only a path under those pages, so a message cannot point a frame anywhere else. A link into another workspace keeps the list, so Back returns from it; a workspace picked on the board starts the list again. A web tab (a dev server's page) reports nothing: Back leaves and returns to the tab, not to a page within it. The list is not kept over a restart.
