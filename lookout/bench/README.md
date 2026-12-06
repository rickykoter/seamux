# lookout bench

A measure of how often lookout's reviewer briefs report findings that are
wrong. lookout's skill evals (`lookout/evals`) grade the SKILL.md workflow in
a session with no shell, so the brief that `lookout prompt` prints never runs
there. The bench runs it.

```
node lookout/lookout.mjs bench run       # print the scores
node lookout/lookout.mjs bench record    # write baseline.json from this brief
node lookout/lookout.mjs bench compare   # exit 1 when a case does worse
```

Options: `--case NAME`, `--runs N` (3), `--model M` (sonnet), `--effort E`
(medium), `--jobs N` (4 runs at once), `--baseline FILE`, `--json`, and
`--engine DIR` to run another copy of lookout, such as a worktree of main, and
`--keep` to leave the temp folder of case repos and reviews in place. The
`lookout-bench` recipe in `.seamux/verify.json` runs `compare`. Every run is
a headless `claude -p` session, so it costs real money and needs claude
signed in; the report prints the total cost.

## Cases

Each folder under `cases/` holds one `key.json`.

A **reviewer** case carries a small repo: `base` (path to text) is committed
first, and `change` over it. `defects` are bugs a careful reviewer finds
from the code, and `traps` are things a reviewer should leave alone: code
that looks wrong but holds, a bug on lines the change did not touch, a style
choice a linter owns, or a rule the code silences on purpose. Each names its
file and its line range on the new side. A run opens the change as a lookout
review, sends the `lookout prompt --reply` brief to the model, passes the
reply through `lookout findings add`, and scores what was kept. A finding on
a planted item, or within two lines of it, counts for that item. One on
neither is a stray: a false finding, or a real one the key does not list,
which the report quotes so a person can tell which. Items are matched by
line, not by what a finding says, so a finding about something else on a
trap's lines counts as that trap; the report quotes those too. A reviewer
whose reply findings add rejects gets one repair round in the same session,
as the regatta app gives it.

A **skeptic** case names a reviewer case as its `repo` and lists findings,
each with the verdict a skeptic should reach: `holds`, `refuted` or `unsure`.
A run sends each one after the `lookout prompt --skeptic` brief, the way
`lookout/workflows/review.js` does.

## Changing a case

Line numbers in a key must match its `change` text. The lookout probe's
`bench` section checks that every planted line exists and is not blank. A
changed case makes the baseline stale: record it again, and say so in the PR.

## How compare decides

For each case it compares the mean over the runs with the baseline's mean.
A case is worse when hits or right verdicts fall, or traps or strays rise, by
more than half the baseline's own min-to-max range. The margin is never less
than half a finding, so noise from three runs does not fail it.
