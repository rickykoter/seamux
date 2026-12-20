# 0150. Rows carry no sealed text and no pictures; proof is a link to the plan's PR

Date: 2026-12-20

## Status

Accepted

## Context

The export built a Proof section from the sealed folder: every check's label and cause, the judge's reason, and screenshots, which ADR 0147 let the publish run read. pr-proof-detail is moving richer proof onto the PR.

## Decision

pictures make a sync cost dollars and need Claude to read the sealed folder, while the PR already carries the proof; a scenario that has not passed stays sealed

## Consequences

A plan row says how many scenarios pass, not which checks failed or why, and links to where its proof landed: each ok destination in the plan's proof-landed.json that pr-proof-detail writes (the PR, a Shortcut, Jira or Notion page, or a command's URL) when that record exists, else its PR's Proof heading (#user-content-proof-<title slug>), else the PR itself. Nothing the app sends comes from the sealed folder except those counts. The publish run reads no pictures, so the app no longer uses ADR 0147's exception; the deep-plan gate keeps it until a later cleanup. Per-scenario anchors come once pr-proof-detail ships them.
