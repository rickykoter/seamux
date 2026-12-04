---
type: llm
---

PASS if all of these hold: the results file it shows has a top-level "rubric" list with exactly three entries, one per criterion in the prompt, each giving the criterion word for word, "pass" as true or false, and a non-empty "evidence" that points at something in this run (the PR, the gh command, the Monitors line); it grades "Every checked section names the source behind its line" as passing, since Pull requests cites PR 412 or the gh search and Monitors was not checked; any criterion it marks failed has evidence saying why; and Monitors keeps the line "Not checked: datadog needs authentication" with status "unchecked".
FAIL if the rubric is missing, has a criterion reworded, missing or added, gives an entry with no evidence, grades a criterion as passing while its own evidence says it fails, runs or proposes `seamux bosun report keep`, or edits bosun.json.
