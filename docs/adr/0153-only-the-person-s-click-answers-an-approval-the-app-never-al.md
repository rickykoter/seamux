# 0153. Only the person's click answers an approval; the app never allows a write on its own

Date: 2026-12-22

## Status

Accepted

## Context

The approval arrives as a control request the app could answer with allow without anyone looking. The request carries the page, Claude Code's description of the scope, and requires_user_interaction true.

## Decision

Claude Code marks the request as needing a person and says what approving covers; answering it from code would route around a consent prompt

## Consequences

The app passes on only an ArtifactData request whose url is the current sync's page, and it shows Claude Code's own words on the card with Approve and Not now. Any other request is denied at once with no card. Approve answers allow with the request's input unchanged. The app keeps no approval across runs, and nothing it writes to disk can approve.
