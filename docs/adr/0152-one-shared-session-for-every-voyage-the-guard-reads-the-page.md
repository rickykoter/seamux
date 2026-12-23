# 0152. One shared session for every voyage: the guard reads the page from the sync file, and a run with no tools writes the summary

Date: 2026-12-22

## Status

Accepted

## Context

The guard is set by environment at launch (VOYAGE_URL, VOYAGE_DIR), which a session serving several voyages can't change between syncs. The session also keeps its context, since /clear loses the approval, so a summary written inside it could draw on what other voyages moved.

## Decision

the person picked one approval for all voyages over one per voyage, and moving the summary out keeps one voyage's changes out of another's summary while dropping the guard's only free-text write

## Consequences

In sync mode the guard takes the page's url from sync.json in the session's folder, which the app writes before each sync and removes after it. With no file, every call is refused. The summary comes from a one-shot claude -p with --tools "" fed the title, counts and what moved. The app caps it at SUMMARY_MAX and puts it in meta/page's file, so the session sends only files the app wrote. A failed summary run keeps the last summary and the sync goes on.
