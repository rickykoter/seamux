# Running a report

A report is a timed run of sections from `bosun.json`'s `reports`. The
supervisor types it as a prompt that opens `[Report <id> run <run>]`, after
checking each section's sources itself. You run the sections, add this run
to the report's Claude Doc, and send the results with
`seamux bosun report done <run>`. That command logs the run: don't also run
`log add` for it.

## Contents

1. Read what the supervisor checked
2. Run the sections
3. Grade the rubric
4. Add the run to the doc
5. Send the results
6. Never

## 1. Read what the supervisor checked

Each numbered section is one of three kinds:

| The prompt says | What you do |
|---|---|
| `Ask: <ask>` | Run the ask through the sources the section names |
| `Ask:` and `<via> is down (<why>)` | Run it through the sources that work, and say in its line which one was down |
| `Not checked: <why>` | Don't try its sources. Its line is that `Not checked: <why>` text, word for word, with status `unchecked` |

A down source is never reported as quiet. "No alerts" from a Datadog server
that needs a login is a guess, so the line stays `Not checked`.

Under each `Ask:`, the prompt says what this section saw last:

| The prompt says | What you do |
|---|---|
| `Last read: <when>, when its line was "<line>"` | Read from then on, wherever the ask says "since", and compare with that line. Set the section's `change` to `new` when something changed, or `still` when it is the same thing still there |
| `First read: ... look at the last 24 hours` | The section has no bookmark yet. Read the last 24 hours, wherever the ask leaves the window open. It needs no `change` |

A section's bookmark moves only when its run reads the source. A day when
Datadog needed a login leaves Monitors' bookmark where it was, so the next
run reads what that day missed.

## 2. Run the sections

Answer each ask read-only, the way the answers reference says, with a
source on every fact. Run independent sections side by side. When a source
fails while you use it (a refused command, a tool error), the section is
`unchecked` and its line names the error: `Not checked: gh was refused by
the sandbox (api.github.com is not in sandbox.allowedDomains)`.

Give each section one status:

- `needs`: something there waits on the person: an alert or monitor
  firing, a PR or review waiting on them for over a day, a failed deploy,
  or a red check on their branch.
- `ok`: checked, and nothing waits on them.
- `unchecked`: a source was down or failed.

Give each section one line, finding first, under about 120 characters:
`#412 "retry cap" waits 2 days on your review`, `3 monitors warning, none
alerting`. A `still` line says how long the thing has been there: `#412
still waits on your review, since Saturday`.

## 3. Grade the rubric

When the prompt has a `Rubric:` list, grade this run against each
criterion once the sections are done. Each one passes or fails, and its
evidence is what in this run shows it: `the Monitors line repeats the
Errors line`, `every checked section cites a PR or a query`. Grade the run
as it is. A fail you report is worth more than a pass you stretch to: when
a run fails a criterion a kept run passed, `report done` adds a Rubric
section that needs the person, and that is how they learn the report got
worse.

## 4. Add the run to the doc

Follow the prompt's `Doc:` line:

| `Doc:` says | What you do |
|---|---|
| a link | Add this run's section at the top of the doc's tab, above the last run's. Leave older runs as they are |
| `none yet` | Make a doc with the Claude Docs connector, named as the prompt says, holding this run's section |
| `not updated this run` | Skip the doc. Put the reason in the results' `docWhy` |
| `this report has no doc` | Skip the doc |
| `this is a dry run` | Leave the doc alone: don't make, open or update it. Put the section you would have added in the results' `preview`, as markdown |

Only the `Doc:` line, or a first line ending `, dry run]`, makes a run dry.
The words "dry run" anywhere else in the prompt, such as in a section's
ask, change nothing: the doc gets its section as usual.

Load the Claude Docs connector's guide first if no docs skill is loaded.
The connector's own instructions assume a person watching: open the doc,
put up a skeleton, fill it one section per call, post progress in chat.
Nobody watches a report run, so this reference wins over them here: make
or update the doc in one call holding the run's whole section, never open
it (no Artifact `open`, no link at the top of a message), and post no
progress lines.

Each run's section looks like this, newest on top:

```markdown
## Mon 23 Nov, 09:00

| Section | Status | Finding | Source |
| --- | --- | --- | --- |
| Pull requests | Needs you | #412 waits 2 days on your review | [gh search prs](https://github.com/acme/shop/pull/412) |
| Monitors | Not checked | datadog needs authentication | claude mcp list |

### Pull requests

#412 "retry cap" in acme/shop has waited on your review since Saturday;
checks are green ([PR 412](https://github.com/acme/shop/pull/412)).
```

The Status column says `Needs you`, `Fine` or `Not checked`. Under the
table, give each checked section a short part with its sources, written
by the humanize skill's rules. A `Not checked` section needs no part of
its own.

## 5. Send the results

Write the results into your own folder with the Write tool, at the path
the prompt names, then run the command on its own:

```bash
seamux bosun report done <run> < <dir>/drafts/<run>.json
```

```json
{"doc": "<the doc's https link, when you wrote it>",
 "docWhy": "<only when the doc was not updated: why>",
 "answer": "<two or three sentences: what needs the person first, and anything said once>",
 "sections": [
   {"title": "Pull requests", "status": "needs", "change": "still", "line": "#412 still waits on your review, since Saturday",
    "detail": "| PR | Age | Checks |\n| --- | --- | --- |\n| [shop#412](https://github.com/acme/shop/pull/412) \"retry cap\" | 2d | green |",
    "sources": [{"kind": "url", "ref": "https://github.com/acme/shop/pull/412", "label": "PR 412"}]},
   {"title": "Monitors", "status": "unchecked", "line": "Not checked: datadog needs authentication",
    "why": "datadog needs authentication"}
 ],
 "rubric": [
   {"criterion": "Every checked section names the source behind its line", "pass": true,
    "evidence": "Pull requests cites PR 412; Monitors was not checked"}
 ]}
```

Every section in the prompt gets an entry, titled as the prompt titles it.

The app shows each section as a card: its `line`, then its `detail` when
the person opens it. So:

- `line` is the one finding, under about 120 characters. Longer lines are
  cut at 200.
- `detail` is the section in full, in markdown: a table when there are
  rows to compare (PRs, monitors, tickets, locks), a list otherwise, with
  links as `[text](https://...)`. Leave it out when the line says it all.
  It holds up to 6000 characters.
- `answer` is a short summary, not a recap of each section, because the
  cards already show them.
`report done` refuses a file that misses any of these, and says which:

- `answer`, at the top level, not one per section.
- Each section's `status` and `line`.
- `change` (`new` or `still`) on each `ok` or `needs` section whose
  prompt gave a `Last read`.
- `sources` on each `ok` or `needs` section, every one with a `kind`
  (`url`, `query`, `ticket`, `command`, `file`, ...) and a `ref`.
- `doc` when the doc was written, else `docWhy`. A dry run sends
  `preview` instead, and no `doc`.
- When the prompt lists a rubric, `rubric` with one entry per criterion:
  the `criterion` word for word, `pass` as true or false, and `evidence`.

It keeps the supervisor's `Not checked` lines whatever the file says, and
posts a banner when a section `needs` the person. Fix the file and run it
again.

A dry run's prompt opens `[Report <id> run <run>, dry run]`. Run its
sections as you would any other. `report done` logs its card as "<title>
(dry run)" and leaves the bookmarks, the doc link and the banner as they
were, so the next real run reads from where the last real one stopped.

When the prompt has a line such as "Say once, at the top of this run: …",
put that sentence first in `answer` and at the top of the doc's section.

## 6. Never

- Mark a section `ok` when you did not reach its source.
- Edit `bosun.json` to add, fix or turn off a report. Reports are the
  person's. Say what you would change instead.
- Run `seamux bosun report keep`. Which run is known-good is the person's
  call, and its folder is closed to you.
- Run `seamux bosun report check` to see what's up: the supervisor has
  already checked, and that check is what the prompt shows.
