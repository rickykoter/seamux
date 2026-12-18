# 0144. On a plan review, a finding of any severity that the agent never touched holds the gate; a minor or nit passes once it is addressed, raised or closed

Date: 2026-12-18

## Status

Accepted

## Context

ADR 0015 gates a review check on blocker and major findings only, so minor and nit findings can stay open and untouched. Under auto-go (ADR 0056) that means nobody ever looks at them again.

## Decision

The person wants minors and nits dug into, and skill text alone does not stop an agent from skipping them. Passing a minor or nit on the agent's own disposition keeps ADR 0015's point that nits never hold an increment hostage waiting on a person's click.

## Consequences

On a review with source.plan, lookout gate exits 1 while any finding is open with no address, no raise and no close. Its why names each such finding and the two ways out. Standalone reviews keep the old rule. A reply alone is not a disposition. Blockers and majors still need the person's close, raised or not. Partly supersedes ADR 0015.
