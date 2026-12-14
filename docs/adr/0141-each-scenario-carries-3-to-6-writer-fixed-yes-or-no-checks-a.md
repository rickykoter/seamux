# 0141. Each scenario carries 3 to 6 writer-fixed yes-or-no checks, and passes only when every one holds

Date: 2026-12-14

## Status

Accepted

## Context

A free 0-1 score against a threshold of 0.8 moved by up to 0.23 between runs with no code change in view, and it told the builder only that a scenario fell short.

## Decision

Checks the writer fixes once are the same on every run, so the judge's wobble shrinks to a yes or no per check. A pass that needs every check matches what the person reviews: each check is a promise. The threshold stays for scenarios that keep one free expectation, and it means nothing for a checklist.

## Consequences

A scenario with 5 checks and one miss fails; there is no partial pass. The threshold applies only to legacy scenarios with one free expectation; a check has none. The writer's prompt and schema change, and so does the reviser's. A run's builder output reads 'n of m' per scenario.
