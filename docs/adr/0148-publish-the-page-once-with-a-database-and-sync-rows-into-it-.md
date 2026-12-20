# 0148. Publish the page once with a database, and sync rows into it with one document per row

Date: 2026-12-20

## Status

Accepted

## Context

A claude.ai page can declare the db capability and read it live with claude.use("db"). Only Claude can write it: the headless claude -p run's built-in Artifact tool has write_db and read_db, and a publish takes a capabilities declaration. Every write to an existing document needs its version.

## Decision

the page's own database lets a sync change rows without republishing the page, and a document per row means a sync sends only the rows that changed, which keeps Claude's output, and the cost, small as a voyage grows

## Consequences

The published page is fixed and its data moves: meta/page (title, strip, summary, synced time), rows/<id> for each decision, review, plan, quiz and settled item, and meta/activity with the last 20 entries. The app keeps each document's hash and version in a new voyage_docs table, and a sync writes only documents whose hash moved. Rules let signed-in viewers read and only the owner write. Changing a row's shape means changing the page and the app together.
