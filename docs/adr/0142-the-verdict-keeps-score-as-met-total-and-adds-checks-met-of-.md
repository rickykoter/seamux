# 0142. The verdict keeps score as met/total and adds checks, met, of and pass; a reader that decides pass or fail reads pass

Date: 2026-12-14

## Status

Accepted

## Context

(context not recorded)

## Decision

The app's Wake chip, crew-board and the share page read verdicts.json. Keeping score as a number between 0 and 1 leaves every reader working. Only readers that compare score with threshold would be wrong, since a failing 4 of 5 is 0.80. Those few read the new pass.

## Consequences

A score entry for a checklist scenario has score (met/of), met, of, pass and checks [{id, label, met, cause?, evidence}]. A legacy entry has no checks; pass is written for both. Readers that compare score with threshold (the scenarios page, scenarios list, the status summary, proof, the share page) use pass when it is present. Wake's tooltip still prints the number until a later change.
