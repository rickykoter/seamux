# 0145. Raised is a field on an open finding, raised: {why, at}, not a fifth status

Date: 2026-12-18

## Status

Accepted

## Context

ADR 0016 gives a finding four states. Scouting found no reader that validates the set, but several that count exact values and would drop a new one silently.

## Decision

Every reader of a finding's status treats anything not resolved or dismissed as open. A few readers check exact values: lookout's summary, the app's views and chat cards, and the page pill. A field breaks none of them, and the person still closes a raised finding with resolve or dismiss.

## Consequences

lookout raise <id> <f#> "<why unsure>" sets the field on an open or addressed finding and leaves a status-kind message in its thread; it is refused on a closed one. address on a raised finding clears the field. The person's resolve or dismiss takes it off every raised list. lookout's summary lists open raised findings and puts their ids in closeIds, so needsPerson turns true and the app's Wake shows the review with no app change.
