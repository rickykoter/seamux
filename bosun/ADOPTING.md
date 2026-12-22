# Adopting bosun

> In short: bosun is a Claude skill plus a long-running, read-only Claude session that the
> regatta app keeps open over your code root. It answers cross-repo questions with a source
> on every fact, runs timed reports, and takes questions from your other sessions with
> `seamux bosun ask`. It needs macOS, the regatta app (tmux backend) and the `seamux` CLI.
> The smallest adoption is `./install.sh --app`, then open the Bosun tab and run one report by hand.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) and [SKILL.md](SKILL.md) before anything else. The README
   is accurate; do not guess from the name.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree. The plugin runs from
   that folder.
4. Never push, publish or commit for them. Do not log in to GitHub, Jira, Datadog or any
   other source for them, and never put a token in `bosun.json`. Slash commands
   (`/plugin`, `/reload-plugins`) are theirs to type.
5. Keep a list of what you changed (files, settings, flags) and say so at the end.

Root guide: [Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

| Question | Why it matters | What it changes |
|---|---|---|
| Are you on macOS, and will you run the regatta app? | The Bosun is a pane the app starts in its own tmux. In a plain terminal, Claude desktop or a cloud session there is no Bosun, and `ask` exits 1. | No: take only [the ask fallback](#pick-how-much-to-take) and stop. Yes: continue. |
| Which folder holds your repos? | That folder is the Bosun's root and the only place it may not write. It treats folders whose `.git` is a directory as repos, with worktrees in `<repo>.worktrees/`. | The `root` key, or `CREW_CODE_ROOT` (default `~/code`). See [Fit it to your repo](#fit-it-to-your-repo). |
| Which sources should it read? Name each: GitHub, Jira, Snowflake, Datadog, Splunk, Linear, Sentry, PagerDuty, Slack. | Each is a separate login that is theirs to do. GitHub also needs a sandbox host and lets `gh` act with their token. | Which MCP servers you check with `claude mcp list`, whether `api.github.com` goes into `sandbox.allowedDomains`, and which report sections exist. |
| Do you want scheduled reports, and when? Doc, banner or both? | Reports are the Bosun's only unattended work. The doc needs the Claude Docs connector. | `reports` in `bosun.json`: times, days, `to`. Leave them off if the person says no. |
| Chat feed or terminal for the Bosun's Claude? | It sets how the Bosun looks and how it restarts each morning. | `view` in `bosun.json`. |
| Will other sessions ask it questions? On which machines? | Only sessions on the machine running the app can reach it. | Whether bosun is installed everywhere, or only beside the app. |

## Pick how much to take

| Level | What it means for bosun | Effort | What you keep getting |
|---|---|---|---|
| Use it as it is | `./install.sh --app`, open the Bosun tab, edit nothing. The first run writes starter loops and reports. | Minutes, plus your source logins | Every upstream fix: `git pull --ff-only`, `./install.sh`, `./install.sh --app` |
| Configure it for your repo | Edit `~/.claude/crew/bosun/bosun.json`: root, sandbox hosts, reports, rubric. No repo file changes. | An hour | The same upstream fixes. `bosun.json` is yours and is never overwritten |
| Fork it and change it | Change the skill text, the starter prompts, the brief or the Rust supervisor in your fork. | Ongoing | Only what you merge |
| Take only the idea | Keep the pattern: a read-only session, a queue folder in and an answers folder out, an outbox a person must send. Build it on your own harness. | Days | Nothing |
| Ask fallback only (no app) | Keep [references/ask.md](references/ask.md) in your sessions so they answer cross-repo questions themselves when `seamux bosun ask` exits 1 or 127. | Minutes | Nothing from the app |

## Use it as it is

1. Preview, then install from your kept checkout. `--app` needs `cargo`, `node` and the Xcode
   command line tools.

   ```bash
   ./install.sh --dry-run
   ./install.sh --app --dry-run
   ./install.sh
   ./install.sh --app
   ```

   `./install.sh` installs bosun together with crew; `--no-bosun` leaves it out. `--app`
   builds `~/Applications/Regatta.app` and links `seamux` into `~/.local/bin`.
2. Tell the person to run `/reload-plugins` in their Claude sessions.
3. Ask the person to open the regatta app and open the Bosun tab (`⌘4`, or `⌘B` from any
   tab). That starts it. After that the app brings it back at launch. The Bosun lives in
   the tmux server, so it keeps running while the app is closed.
4. Have the person log in to each source they named, in Claude Code. Then check which ones
   work:

   ```bash
   claude mcp list
   seamux bosun report check
   ```

   `report check` writes the starter reports on its first run if `bosun.json` has none.
   If `cmd:gh` reads down, GitHub is not on yet. Decide that with the person (see
   [Fit it to your repo](#fit-it-to-your-repo)).
5. Run each report once by hand before trusting its schedule:

   ```bash
   seamux bosun report list
   seamux bosun report run morning --dry-run
   ```

   The dry run leaves the doc, the bookmarks and the banner alone and titles its card
   "Morning report (dry run)".
6. Ask it something from a workspace, as in [Check it works](#check-it-works).

## Fit it to your repo

All of it is in `~/.claude/crew/bosun/bosun.json` (the folder moves with `CREW_DURABLE_DIR`).
Every key is optional. The Bosun reads the file at start, so after a change run
`seamux bosun stop` then `seamux bosun ensure`. The Bosun cannot edit this file; its
settings deny it.

| Setting | Default | Change it when |
|---|---|---|
| `root` | `CREW_CODE_ROOT`, else `~/code` | Your repos live elsewhere. Prefer `root`: an app opened from the Finder does not read your shell profile, so the variable may not reach it. `~/` works. A first start fails if the folder does not exist |
| `resetHour` | `4` (0 to 23) | A new conversation each morning should start earlier or later |
| `view` | `chat` or `terminal`, else the app's new-session setting | You want one fixed. The tab's Switch button sets it |
| `model` | `sonnet`, the latest Sonnet | You want another model: an alias (`opus`) or a full id |
| `sandbox.allowedDomains` | none: no host is reachable | A CLI needs a host. `api.github.com` for `gh`; a `cmd:` section names the host it lacks |
| `sandbox.allowWrite` | only the Bosun's own folder | A CLI keeps a cache outside it. MCP servers run outside the sandbox and need nothing here |
| `reports` | two starters, written once | You want other sections or times. An empty list stays empty |
| `loops` | three starters, written once. They are switched off when the starter reports cover them | You want a timed free-form prompt. `seamux bosun loops` lists them |

A report:

```json
{"id": "morning", "title": "Morning report", "at": ["09:00"], "days": "weekdays",
 "sections": [{"title": "Pull requests", "via": ["cmd:gh"], "ask": "PRs waiting on my review, oldest first"}],
 "to": ["doc", "banner"], "rubric": ["Every checked section names its source"]}
```

`via` takes `mcp:<word>` (matched against `claude mcp list` names) or `cmd:<name>` (on PATH
plus its host in the sandbox list). `to` takes `doc` and `banner`. A rubric holds one to six
one-line criteria.

**Turn on GitHub.** Add the host, restart, check. Tell the person that `gh` then acts with
their token, so a poisoned ticket could make it write (a gist, a PR comment). It is their
call ([ADR 0120](../docs/adr/0120-github-stays-opt-in-and-a-gh-section-names-the-host-it-lacks.md)).

```json
{"sandbox": {"allowedDomains": ["api.github.com"]}}
```

**A CLI regatta does not know** (gcloud, aws, snowsql) needs a `hosts` list on its section
and the same hosts in `sandbox.allowedDomains`:

```json
{"title": "Deploys", "via": ["cmd:gcloud"], "hosts": ["run.googleapis.com"],
 "ask": "failed Cloud Run deploys since this section's last read"}
```

Write asks relative to the run ("since this section's last read"), not as a date. Behind a
proxy that swaps in your company's certificate, point `SSL_CERT_FILE` at a bundle that
includes it where the app sees it (`launchctl setenv`), then restart the app and the
Bosun ([README](README.md#the-sandbox)).

## Make your own copy

Fork `rickykoter/seamux` and clone your fork to the checkout you keep (the root guide's
[Make it yours](../ADOPTING.md#make-it-yours) covers this). Where things live:

| Part | Path | How an edit goes live |
|---|---|---|
| Skill text and references | `SKILL.md`, `references/*.md` | `/reload-plugins` |
| The Bosun's system prompt | `app/crates/crew-core/src/bosun/brief.md`, compiled in with `include_str!` | `./install.sh --app`, then restart the Bosun |
| Settings, sandbox and deny rules | `app/crates/crew-core/src/bosun/launch.rs` | same |
| Starter loops and reports, known MCP servers, known CLI hosts | `loops.rs` (`starters`), `reports.rs` (`KNOWN`, `starters`), `sources.rs` (`HOSTS`) | same |
| The `seamux bosun` CLI, queue, outbox, log | `mod.rs`, `queue.rs`, `outbox.rs`, `log.rs` | same |
| Evals | `evals/` and `evals/baseline/` | `tools/skill_evals.py` |

**Replace what is the original author's:**

- `.claude-plugin/plugin.json`: `author`, `homepage`, `repository`. Keep the `license` and
  the repo's `LICENSE` (MIT) with any copy.
- The sample names in the references and evals (`acme/shop`, `SHOP-12`, "checkout's error
  rate") are fiction. Swap them for your own so the examples match your stack.
- `KNOWN` in `reports.rs` and the starter `systems` loop assume Datadog, Splunk, Jira,
  Linear, Sentry, PagerDuty and Slack. The skill names Snowflake in `SKILL.md` and
  `references/ask.md` but no starter reads it. Edit both lists to your tools.
- The branch prefix for dispatched work is `dev/`. Set `CREW_BRANCH_PREFIX` rather than
  editing code.
- `sitrep.md` assumes GitHub remotes (`gh pr list`, `gh api .../deployments`). Replace those
  rows if you use GitLab or another host, and add that host to the sandbox list.

**Do not break:**

- The read-only rules in `launch.rs`: the `Edit` deny on the root, the sandbox `denyWrite`,
  the protected files (`bosun.json`, `settings.json`, `brief.md`, `state.json`, `reset-day`)
  and the denied commands `dispatch`, `outbox send`, `outbox drop`, `report keep`
  ([ADR 0115](../docs/adr/0115-read-only-is-a-settings-edit-deny-on-the-root-plus-claude-co.md),
  [ADR 0124](../docs/adr/0124-every-dispatch-goes-to-an-outbox-the-bosun-writes-the-exact-.md)).
  The send's `--sha` check is what stops the Bosun swapping a brief after you read it.
- The exit codes of `seamux bosun ask` (0, 1, 2, 3). `references/ask.md` and the evals
  rely on them.
- The names `seamux bosun answer`, `log add`, `outbox add`, `report done`. `SKILL.md`, the
  references, the brief and the app's rail all use them.
- The `seamux` command name and `.seamux/` folders. Do not rename them in a fork.

**Tests.** Run the ones your change touches, from the root of your clone:

```bash
python3 tools/skill_lint.py
python3 tools/skill_evals.py audit bosun
claude plugin validate bosun
cargo test --manifest-path app/Cargo.toml -p crew-core bosun
python3 tools/probes.py --changed
```

A change to `SKILL.md` or `references/` is held to its eval baseline. Run
`python3 tools/skill_evals.py compare bosun --model opus --model haiku` (real model spend).
Re-record only when the change is meant to move the scores, and say so in the PR. Prose the
skill has the Bosun write goes through the [humanize](../humanize/README.md) rules. See
[CLAUDE.md](../CLAUDE.md) for the full list.

## Check it works

```bash
seamux bosun status
seamux bosun report list
seamux bosun report check
seamux bosun outbox list
./install.sh --check
crew doctor
```

`status` says `bosun: running` once the tab has started it. `report check` prints each
section as `ok` or `down` with the reason. `./install.sh --check` warns when crew is
installed without bosun, and `crew doctor` has a bosun part.

A real ask, from a workspace's Bash tool with `run_in_background`:

```bash
seamux bosun ask "Does any other repo still call /v1/orders? I checked shop/main." --from "shop/main"
```

Expect `bosun ask <id>: queued; waiting up to 900s` on stderr, then the answer with
citations on stdout and exit 0. The answer shows in the app's answer log.

**See it refuse.** With no Bosun running:

```text
$ seamux bosun ask "anything"
bosun ask: no Bosun is running (it needs the regatta app on its tmux backend); answer the question with this session's own tools
exit 1
```

With a section whose host is missing, `report check` reads
`down Pull requests  cmd:gh: api.github.com is not in sandbox.allowedDomains`. An ask that
names a date gets a `cadence` warning. In the Bosun itself, a request to edit a file under
the root is denied, and real work goes to the outbox, where it waits until you run
`seamux bosun outbox send <id> --sha <sha>` or press Send on the rail.

## Pitfalls

- The Bosun does not start itself the first time. Open the tab or press `⌘B`. Only after that
  does the app bring it back at launch.
- Exit 3 means keep waiting: `seamux bosun ask --id <id>`, in the background, at most twice.
  Exit 1 or 127 means answer it yourself. An asking session never runs `seamux bosun ensure`.
- A change to `bosun.json` does nothing until `seamux bosun stop` then `ensure`. The source
  check reads the `settings.json` the Bosun launched with.
- A run with no Claude Docs connector in `claude mcp list` cannot write the doc: `report
  check` shows `doc down`, and the results carry a `docWhy`. Use `"to": ["banner"]` or
  connect it.
- `report done` refuses results with no top-level `answer`, no `doc` or `docWhy`, or an
  `ok` or `needs` section with no `sources`. Fix the file; do not loosen the check.
- Repos are folders whose `.git` is a directory. A root of worktrees, or a repo with no
  remote, is skipped by the sitrep's PR and deploy reads.
- A report that asks for "the last 24 hours" on weekdays never reads the weekend. Ask "since
  this section's last read".
- `gh` failing with `x509:` is a certificate problem, not a missing host. Set `SSL_CERT_FILE` as above.
- GitHub Enterprise: the built-in host check names `api.github.com`. Give the section a
  `hosts` list for yours.

## Related

- [README.md](README.md) and [SKILL.md](SKILL.md)
- [references/ask.md](references/ask.md), [answers.md](references/answers.md),
  [dispatch.md](references/dispatch.md), [report.md](references/report.md),
  [sitrep.md](references/sitrep.md)
- Root guide: [Adopting regatta](../ADOPTING.md)
- [crew](../crew/README.md) (the app and CLI layer bosun runs on) and
  [humanize](../humanize/README.md) (the Bosun's writing rules)
- Decisions: [ADR 0118](../docs/adr/0118-the-bosun-is-a-registry-workspace-marked-kind-bosun-and-tmux.md),
  [0117](../docs/adr/0117-work-reaches-the-bosun-through-a-queue-folder-and-answers-co.md),
  [0121](../docs/adr/0121-a-report-section-names-the-hosts-its-cmd-sources-need.md)
