# 0125. A report in bosun.json may carry a rubric of up to six pass/fail criteria, and the starters get defaults. The Bosun grades each criterion in its results with evidence, and `report done` refuses a missing verdict. `seamux bosun report keep <run>` saves a run as known-good. When a later run fails a criterion the kept run passed, that shows as a Rubric section that needs the person.

Date: 2026-11-30

## Status

Accepted

## Context

launch-your-agent grades each run against 3-6 binary criteria and keeps a golden set to re-run after a change. The Bosun's reports had only report done's shape checks, so a report that got worse at its job looked the same as a good one.

## Decision

The person chose code checks plus the Bosun's own grade, with no extra model spend. Showing the result as a section reuses the rail's section cards, so this increment needs no app change.

## Consequences

The person picked code checks plus the Bosun's own grade. It costs no extra model call per run. The grade comes from the same model that wrote the run, so it is weaker than a separate judge. A kept run that a person marked good is what a later run is held to.
