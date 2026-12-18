# 0146. The working page draws a Raised section from a new /plan-raised endpoint, and crew-board reads the review files itself for the Dock badge

Date: 2026-12-18

## Status

Accepted

## Context

(context not recorded)

## Decision

The working page is static HTML that only re-renders on deep-plan writes, and a lookout close does not write deep-plan state. A fetch keeps it live. crew-board already resolves the reviews folder (review.rs) and has a file watcher, so it can count raised findings without a node call on every board build.

## Consequences

deep-plan serves GET /plan-raised?slug=, answered from lookout list --json and cached on the reviews folder's stamp; crew-board's proxy forwards it. crew-board reads lookout's review files for one field, raised, beside the reviews folder it already resolves. A lookout close clears the page section at its next poll and the Dock chip at the watcher's next wake.
