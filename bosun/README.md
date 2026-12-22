# bosun: one read-only session for questions across your repos

Part of [regatta](../README.md). Install and setup are in the [main README](../README.md#setup).

Want it for your own repo? Send your agent to [bosun's adopting guide](ADOPTING.md).

> **In short**
> - **What:** one Claude session over your whole code root. It answers questions that need no code change, with a source on every fact: is a claim true, where does a project stand, what do Snowflake, Datadog, Splunk or Jira say.
> - **Use it:** "sitrep" in the Bosun, or from any other session, `seamux bosun ask "<question>"`. Scheduled reports run on their own.
> - **The rule that matters:** the Bosun never writes under the code root. Real work goes to its outbox, and a new workspace opens only when you send it.
> - **Needs:** the regatta app on its tmux backend. Anywhere else there is no Bosun (cmux, a plain terminal, Claude desktop, a cloud session). There, `ask` exits 1 or 127 and the asking session answers the question itself.

![The Bosun tab in the regatta app: the answer log on the left, the morning report open on the right with one section that needs you, one fine and one not checked](../docs/demo/media/app-bosun.png)

## How it works

```mermaid
flowchart LR
  WS["workspace session"] --> ASK["seamux bosun ask (background)"]
  ASK --> Q["queue"]
  Q --> B["Bosun gets [Ask ID from WHO]"]
  B --> R["reads repos and MCP sources (sandbox)"]
  R --> ANS["bosun answer id + bosun log add"]
  ANS --> OK["asker's wait exits 0"]
  ASK -- "exit 3" --> RE["ask --id, at most twice"]
  ASK -- "exit 1 or 127" --> SELF["asker answers itself"]
  R -- "real work" --> D["bosun outbox add"]
  D --> SEND["you send it from the rail or a shell"]
  SEND --> NEW["new worktree and workspace"]
```

A session asks in the background and keeps working. The Bosun reads what it
needs, sends the answer back to that one ask, and logs it, which is what the
app's answer log shows. When the answer turns into work, the Bosun writes a
brief to its outbox, where it waits until you send it to a new workspace. When
no Bosun runs, nothing waits on one: the asking session says so and answers
with its own tools.

## In the Bosun

The skill ([SKILL.md](SKILL.md)) covers four jobs:

- **Sitrep**: branches in flight, open PRs, live workspaces and recent
  deploys for every repo under the root, each line with its source
  ([references/sitrep.md](references/sitrep.md)). Live workspaces come from
  `seamux bosun context radar`, which also says what each one waits on you
  for: a permission prompt, a question at the end of its turn, a finished
  turn to review. Voyages come from `seamux voyage brief`: each one's plans,
  their pull requests, and its page's open comment threads.
- **Answers**: every fact cites a file and line, a command, a query, a
  ticket or a link. A queued ask is answered with `seamux bosun answer <id>`,
  and every answer is logged with `seamux bosun log add`
  ([references/answers.md](references/answers.md)).
- **Dispatch**: when an answer turns into real work, the Bosun writes a
  brief to its outbox with `seamux bosun outbox add`. It never dispatches
  itself, so a dispatch written while you are away just waits. The rail
  pins each waiting one above the feed with its whole brief, and Send
  makes the worktree and opens the workspace. From a shell,
  `seamux bosun outbox list`, `show <id>`, `send <id> --sha <sha>` and
  `drop <id> --sha <sha>` do the same. Send takes the sha of what you read
  and refuses if the Bosun changed the brief after. The new worktree's
  folder, and so its card on the board, ends in the log entry's id
  ([references/dispatch.md](references/dispatch.md)).
- **Reports**: timed runs of the sections in `bosun.json`'s `reports`
  ([references/report.md](references/report.md), below).

## Asking from another session

```bash
seamux bosun ask "<question>" --from "<repo>/<branch>"
```

Run it with the Bash tool's `run_in_background`; it waits up to 15 minutes.

| Exit | Then |
|---|---|
| 0 | the answer is on stdout |
| 3 | still waiting: `seamux bosun ask --id <id>`, at most twice. `--id` needs a live Bosun unless the answer is already in |
| 1 | no Bosun runs: answer it yourself |
| 127 | no `seamux` here: answer it yourself |

An asking session never starts a Bosun with `seamux bosun ensure` and never
asks you to open the app first. Details are in
[references/ask.md](references/ask.md).

## Reports

```mermaid
flowchart LR
  T["timer"] --> C["source checks"]
  C --> RUN["Bosun run"]
  RUN --> DOC["Claude Doc + report done"]
  DOC --> CARD["rail card"]
  DOC --> BAN["banner when a section needs you"]
```

Before each run the supervisor checks every section's sources
(`claude mcp list` for `mcp:` ones, PATH and the sandbox's hosts for `cmd:`
ones). A section whose source is down reads "Not checked: <why>" instead of
a guess. The Bosun adds the run to the report's Claude Doc, newest on top,
and sends the results with `seamux bosun report done <run>`.

`report done` refuses a results file that lacks a top-level `answer`, lacks
both `doc` and `docWhy`, or has an `ok` or `needs` section without `sources`
(each with a `kind` and a `ref`). A section may carry a markdown `detail` of
up to 6000 characters.

In the app, each run is a card on the Bosun rail. Open it and each section
shows its one line; a section with detail expands to show it, tables
included, and **Expand all** opens every section at once.

The supervisor writes starter reports the first time it runs: `morning`
covers your PRs, where your open workspaces stand, and a section per MCP
server you have; `afternoon` covers PRs. A report looks like this:

```json
"reports": [{"id": "morning", "title": "Morning report", "at": ["09:00"], "days": "weekdays",
             "sections": [{"title": "Pull requests", "via": ["cmd:gh"], "ask": "PRs waiting on my review, oldest first"},
                          {"title": "Monitors", "via": ["mcp:datadog"], "ask": "monitors alerting or warning"}],
             "to": ["doc", "banner"]}]
```

regatta knows the hosts of a few CLIs that always call one API (`gh`,
`vercel`, `netlify`, `fly`, `heroku`, `doctl`, `stripe`, `circleci`). For
any other CLI, or to change those, give the section a `hosts` list and add
the same hosts to `sandbox.allowedDomains`. An empty list turns the check
off:

```json
{"title": "Deploys", "via": ["cmd:gcloud"], "hosts": ["oauth2.googleapis.com", "run.googleapis.com"],
 "ask": "failed Cloud Run deploys today"}
```

Each section keeps a bookmark in `reports-state.json`: the time its source
was last read, and the line it reported then. The next run's prompt gives
both, so the Bosun reads from then on and marks the section `new` or
`still`. A bookmark moves only when the run read that section's source, so
a day when Datadog needed a login is read the next day, not skipped. A
section with no bookmark yet looks at the last 24 hours. Write asks
relative to the run ("since this section's last read"), not with a date.

A report can carry a `rubric` of up to six pass/fail criteria, and the
starter reports get three: every checked section names its source, a
section marked needs says what waits on you, and no line repeats another.
The Bosun grades each run against them, with evidence. When a run reads
well, keep it with `seamux bosun report keep <run>`. A later run that fails
a criterion the kept run passed gets a Rubric section that needs you, so a
report that got worse shows on its card and in a banner. The Bosun can't
keep a run itself.

```json
"rubric": ["Every checked section names the source behind its line",
           "A section marked needs says what waits on the person"]
```

| Command | What it does |
|---|---|
| `seamux bosun report list` | each report and its next run |
| `seamux bosun report run <id>` | runs one now |
| `seamux bosun report run <id> --dry-run` | runs one end to end but leaves the doc, the bookmarks and the banner alone, and titles its card "<title> (dry run)" |
| `seamux bosun report keep <run>` | keeps a finished run as the report's known-good one |
| `seamux bosun report check [<id>]` | which sources work right now |

Fire a new report by hand once before you trust its schedule. `report check`
and `crew doctor` also flag an ask that names a date, and a fixed window
shorter than the longest gap between runs: a weekday report that asks for
"the last 24 hours" never reads the weekend.

## Chat or terminal

The Bosun's Claude runs as a chat (a feed and a composer, like a chat pane
in the Dock) or in a terminal. `view` in `~/.claude/crew/bosun/bosun.json`
says which (`"chat"` or `"terminal"`); without it, the Bosun does what new
sessions open as in the app. The Bosun tab's Switch to chat or Switch to
terminal sets `view` and, while the Bosun is idle, restarts its Claude on
the same conversation. A chat opens on its earlier turns.

Either way it runs in auto mode on the latest Sonnet. `model` in `bosun.json`
picks another: an alias (`"opus"`, `"haiku"`) or a full model id. A model
picked in the chat's own menu lasts until the Bosun's Claude next restarts.

A link followed in the Bosun opens in a side column beside it, in the tab and
in the ⌘B drop-down; the column's Dock button moves the page to the Dock.

When the Bosun waits on you, the app posts a banner, and a click opens its
tab. In a chat, a permission or question card in a turn nobody started (a
report, a loop, a queued ask) is declined after 10 minutes, so it can't hold
up what is queued behind it; the Bosun is told to say what it could not check.
A card in a turn you started or steered waits for you. A terminal Bosun only
gets the banner.

Each morning after `resetHour` the Bosun starts a fresh conversation. In a
terminal it types `/clear`. A chat has no `/clear`, so the Bosun restarts its
Claude on a new session instead.

## The sandbox

The Bosun's sandbox lets out only the hosts and folders listed in
`~/.claude/crew/bosun/bosun.json` (`sandbox.allowedDomains`,
`sandbox.allowWrite`). It reads them when it starts, so restart it after a
change (`seamux bosun stop`, then `seamux bosun ensure`). Add the folders a
CLI keeps its cache in to `sandbox.allowWrite`. MCP servers run outside the
sandbox.

GitHub is off until you add it. Put `api.github.com` in
`sandbox.allowedDomains` for `gh`; until then a report's `cmd:gh` section
reads Not checked and names that host. `gh` acts with your token, so once
GitHub is on, a ticket or page that talks the Bosun into it could have `gh`
write there too (a gist, a PR comment).

The Bosun points `gh` at macOS's certificate file
(`SSL_CERT_FILE=/etc/ssl/cert.pem`). Behind a proxy that swaps in your
company's certificate, that file lacks it: set `SSL_CERT_FILE` to a bundle
that includes it where the app will see it (an app opened from the Finder
doesn't read your shell profile; `launchctl setenv` reaches it), then
restart the app and the Bosun.

## Checking the setup

- `crew doctor` shows a **bosun** part: each report section that can't be
  checked yet and why, an MCP server you set up that no section uses, and a
  warning when the bosun plugin is not installed or is turned off (the
  Bosun then runs reports without its skill, and `report done` refuses the
  results). Run inside the Bosun's sandbox, it lists MCP sources as
  unchecked rather than down.
- `./install.sh --check` warns when crew is installed without bosun.
  `./install.sh` installs bosun with crew; `--no-bosun` leaves it out.

## Developing

| File | What |
|---|---|
| `SKILL.md` | which session this is, the rules, and which reference to read |
| `references/sitrep.md` | what a sitrep reads and how it reports |
| `references/answers.md` | citing, answering a queued ask, and the log entry |
| `references/dispatch.md` | naming, the brief, the outbox, logging it |
| `references/report.md` | running a report: the checked sections, the doc and `report done` |
| `references/ask.md` | asking from a workspace without blocking, and answering without a Bosun |
| `evals/` | eleven cases, held to the baselines in `evals/baseline` |

The eval suite covers when the skill fires (sitrep, dispatch, a workspace
ask, and staying quiet on a unit-test request), citing every fact, asking
without blocking, answering without a Bosun, dispatching instead of editing,
asking before a dispatch and linking it, and running a report. Run
`python3 tools/skill_evals.py compare bosun --model opus --model haiku`
after changing the skill's text.
