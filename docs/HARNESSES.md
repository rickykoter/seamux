# Other vendors' agents in regatta

regatta can run an agent from another vendor in a pane, beside your Claude
sessions. It works in two ways:

- **A native harness.** OpenCode or Antigravity (`agy`) runs as itself, with
  its own login and its own models. regatta reads its state from that CLI's
  hooks or event stream, so the board knows when it is working or waiting
  on you.
- **A router profile.** Claude Code runs as usual, but its env points it at a
  router you run, such as LiteLLM or claude-code-router, which forwards to
  another vendor's model. Claude Code's hooks, skills and plugins all still
  apply.

A model in Ollama on this Mac needs neither: see
[Ollama's models](#ollamas-models).

Codex has no harness of its own: reach OpenAI's models, Codex included,
through a router profile.

## The models file

Harnesses and profiles live in two layered files, both with the schema
`seamux.models/1`:

- `~/.config/seamux/models.json`, yours;
- `.seamux/models.json` in a repo, committed and shared with the team.

Your entry wins when both name the same thing. `seamux models list` shows
every entry and which file it came from, `seamux models show NAME` one entry,
and `seamux models doctor` checks each CLI: whether it is on PATH, whether it
answers `--version`, and whether it is signed in where it can say so. It does the
same check for Claude Code in each configDir profile's own folder. It also checks
that every `$NAME` a profile needs is set in your shell. It prints whether and how
a CLI is signed in, never the account's email, a key or a token.

A pane's file records what it ran: harness, profile and session id. Every
resume path builds its line from that record: the Dock's restart after a lost tmux
server, `crew doctor`'s reopen, resume and restart, the Wall, park, and
restoring an archived workspace. An agy or OpenCode workspace comes back on agy or OpenCode,
and a profile comes back with its env.

```json
{
  "schema": "seamux.models/1",
  "harnesses": {
    "aider": { "command": "aider --no-auto-commits", "promptArg": "--message",
               "resume": "aider --restore-chat-history" }
  },
  "profiles": {
    "local": {
      "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:4000",
               "ANTHROPIC_AUTH_TOKEN": "$LITELLM_MASTER_KEY" },
      "model": "qwen3",
      "slots": { "haiku": "qwen3", "sonnet": "qwen3", "opus": "qwen3" },
      "thinking": false
    }
  }
}
```

`claude`, `opencode` and `agy` are built in; list one under `harnesses` only
to change its `command`. Any other name is a generic harness: `command` is the
whole command, `promptArg` the flag that passes an opening prompt, and
`resume` the command that brings a session back (`{id}` takes the session id).

A profile always runs Claude Code. Its fields:

| Field | What it does |
|---|---|
| `env` | Variables the launch exports. A value is a literal, or `$NAME` to read it from your shell when the pane starts. |
| `model` | The main session's model (`ANTHROPIC_MODEL`). |
| `slots` | `opus`, `sonnet`, `haiku`, `fable` and `default`, each mapped to a router model name, so a subagent asking for `haiku` gets yours. |
| `thinking` | `false` sets `MAX_THINKING_TOKENS=0`, for a model that can't take extended thinking. |
| `configDir` | A separate `CLAUDE_CONFIG_DIR`, to keep the routed sessions' login and history apart. Claude Code reads user settings and plugins only from its config folder, so before each launch regatta links your `~/.claude/settings.json` and `~/.claude/plugins` into it: your hooks, plugins and deep-plan's gate run there too. A file or folder already there by those names is moved aside to `<name>.before-regatta`. |

**No keys in the file.** A value that looks like a key (a vendor's prefix
such as `sk-`, `AIza`, `xai-` or `gsk_`, or a long token) is refused when the
file loads, in either layer, before anything else in it is checked. So is a
key inside a longer value: a harness command's `--api-key …`, a header line
such as `x-api-key: …` or `Authorization: Bearer …`, or a URL's password or
`?key=…`. The refusal names the file and where in it the key sits, never the
key itself, and every command that reads the file stops with it: `seamux
models`, a launch, `delegate`, and the app's New workspace and review forms.
`seamux models env NAME --json`, which deep-plan's and lookout's headless
runs read, keeps each `$NAME` as written and exits 1 when one is unset, so a
key never reaches its output: the caller reads the name from its own
environment. `seamux models doctor` prints a refused file as a `bad` line and exits 1, and `crew
doctor` counts it as a failure. A key written as a name is refused the same
way. Write `"$NAME"` and export `NAME` in your shell, or keep the key in the
router's own environment. regatta stores no key anywhere.

## Starting a pane

```sh
seamux workspace-open <worktree> --harness opencode --prompt "…"
seamux workspace-open <worktree> --profile local
seamux workspace-open <worktree> --pane --harness agy   # beside the panes already there
```

The New workspace form has the same choice in its Model row. The pane
remembers its harness and profile: resuming it, or restarting the app, brings
it back on the same one.

Two things change with a router profile. Remote Control is turned off,
because Claude Code refuses it when `ANTHROPIC_BASE_URL` isn't Anthropic's.
And a sandboxed workspace refuses both a profile and a non-Claude harness for
now, since the sandbox starts plain Claude Code on Anthropic's API. That holds
however the launch comes in: the New workspace form, `seamux workspace-open`,
`delegate` and a resume all refuse in a worktree crew-sandbox holds.

On the board and the Dock tab, a pane that isn't plain Claude wears a small
glyph for its vendor in place of its state dot. Its tooltip names the model
and, for a profile, the slot map.

## Signing in

Each harness signs in its own way, and the first run of each is yours to
answer: regatta never drives a terms screen or a login.

- **agy:** run `agy` once in a terminal. It walks through Google's terms and
  a data-use choice, then signs in with your Google account.
- **OpenCode:** `opencode auth login`, in a real terminal. The
  `opencode/*-free` models need no login, but they may keep your prompts, so
  use them for throwaway work.
- **A router profile:** the router holds the vendor's key; the profile holds
  only the router's own key, as a `$NAME` reference.

## Ollama's models

When Ollama runs on this Mac, regatta offers each of its models that can call
tools, with nothing to set up: in the New workspace form's Model row, under
New local chat in a pane's menu, and in a local chat's model pill. Claude Code
talks to Ollama directly, without a router. Cloud models, which Ollama lists
beside the local ones, are left out: a chat on one would send your code to
ollama.com.

On the command line each is a profile, `ollama:TAG` or `ollama-full:TAG`:

```sh
seamux workspace-open <worktree> --profile ollama:qwen3:8b
seamux delegate ollama:qwen3:8b --wait "Explain what src/lookup.js does"
```

- **Lean or full.** `ollama:` keeps the file and shell tools and leaves out
  skills, MCP servers and auto-memory. In this repo that makes Claude Code's
  first request a quarter of the size, and a local model reads slowly.
  `ollama-full:` (Full setup in the app) loads everything. Your hooks run in
  both, so bash-guard and deep-plan's gate hold.
- **It asks before edits.** Auto mode's safety check would be the local
  model's own to make, so a local session starts in Ask before edits,
  whatever mode your settings name. A chat's mode pill changes it.
- **Switching model in the pill** changes the chat's own model. In a Full setup
  chat, subagents keep the model the chat started on, which can hold two models
  in memory. Restart the chat to move them too.
- **The context window is 32k**, or the model's own if that is smaller.
  Ollama's default can be 4,096 tokens, less than Claude Code's first message.
  So the chat runs on an entry regatta makes in Ollama, `regatta/TAG`, which
  shares the model's files and sets the window. It shows in `ollama list` and
  takes about 40 KB. After `ollama rm TAG`, the files stay on disk until
  regatta next lists the models and removes its entry too. An older Ollama (0.24,
  for one) doesn't say which model an entry came from, so regatta leaves it:
  run `ollama rm regatta/TAG` yourself.
- **Memory.** A model holds its whole size in memory while loaded, and Ollama
  unloads it after five idle minutes. The app marks a model that takes more
  than half the Mac's memory.

Measured on an M1 Pro with 32 GB (January 2027, Ollama 0.30.8, Claude Code
2.1.355), on a lean chat asked to find and fix a one-line bug:

| Model | In memory | Reads | Writes | Whole task |
|---|---|---|---|---|
| `qwen3-coder:30b` | 20 GB | about 250 tokens/s | about 21 tokens/s | 41 s, loading included |
| `qwen3:8b` | 7.7 GB | about 150 tokens/s | about 11 tokens/s | over 110 s |

`qwen3-coder:30b` is a mixture of experts: it runs about 3B of its parameters
for each token, which is why the larger model is the faster one. It also pushed
that Mac about 6 GB into swap with other apps open, so close what you can first.

## A router profile with LiteLLM

Run LiteLLM yourself (`pip install 'litellm[proxy]'` or its Docker image)
with a config that names your models:

```yaml
model_list:
  - model_name: qwen3
    litellm_params:
      model: ollama_chat/<tag>
      api_base: http://127.0.0.1:11434
  - model_name: gpt
    litellm_params:
      model: openai/<model>
      api_key: os.environ/OPENAI_API_KEY
litellm_settings:
  drop_params: true
```

```sh
LITELLM_MASTER_KEY=<key> litellm --config config.yaml --host 127.0.0.1 --port 4000
```

LiteLLM 1.112 won't start without a master key, even on 127.0.0.1. Make a
random one and export it in the shell that starts the router and the one
that opens the pane; the profile reads it as `$LITELLM_MASTER_KEY`.

Then a profile points at it, as in the example above: `ANTHROPIC_BASE_URL`
is the router's address, `ANTHROPIC_AUTH_TOKEN` is `$LITELLM_MASTER_KEY`, and
`model` and `slots` use the `model_name`s from the config. Two things to
check before you rely on a model:

- **Thinking.** Claude Code always asks for extended thinking, and a model
  without it fails with `does not support thinking`. Set `"thinking": false`.
- **Real tool calls.** Some models write a tool call as plain text instead of
  making it, and Claude Code can't act on that. Try one Write before you name
  a model in a profile.

A local model needs no router ([Ollama's models](#ollamas-models)). Through
one, expect it to be slow: on qwen3:8b, a one-sentence `delegate --wait` took
a minute to six, and one `lookout bench` case six minutes.

Three things you'll see in a routed session:

- **First-run screens.** A new `configDir` is a new Claude Code folder, so
  its first pane shows Claude Code's theme and trust screens once. Answer
  them in the pane; regatta doesn't.
- **`[claude-code:unrecognized_model]`** on stderr, for a router's model
  name. Claude Code carries on.
- **Auto mode's notice.** Claude Code says auto mode's safety checks go
  through the gateway for now, and that sessions like this one will later
  ask you to approve each action those checks would have cleared.

## A router profile with claude-code-router

claude-code-router (`npm install -g @musistudio/claude-code-router`) runs a
local gateway on `http://127.0.0.1:3456` by default. You set up its providers
in its own UI (`ccr ui`), start it with `ccr start`, and make a client key on
its API Keys page. A profile then sets `ANTHROPIC_BASE_URL` to the gateway
and `ANTHROPIC_AUTH_TOKEN` to a `$NAME` reference for that key, such as
`$CCR_KEY`.
These details come from its documentation (December 2026); regatta was tested
live with LiteLLM only.

## Delegating from a Claude session

`seamux delegate <harness|profile> [--wait] [--model M] [--ungated] "<prompt>"`
hands a prompt to another harness from the caller's worktree.

- `--wait` runs it headless in that CLI's read-only mode (Claude's plan
  permission mode, OpenCode's `plan` agent, agy's `--mode plan`) and prints
  only the final answer, or exits 1 when there is none. It stops a run
  after 600 seconds (`--timeout` changes that). A Claude session calls it
  through Bash the way it would start a subagent: for a second opinion from
  another model family, a question a cheaper or local model can answer, or
  a read of the code that Claude's own context shouldn't carry.
- Without `--wait` a pane opens in the caller's workspace and the harness
  works there interactively, with its own edits. Use that for work the
  person wants to watch or steer.

A delegated run reads the repo but does not share the caller's context, so
the prompt has to carry what the other model needs to know.

Each plan mode was checked in print mode by asking for a file to be made
(December 2026: Claude Code 2.1.337, OpenCode v2.4.5, agy 1.5.25; check
again after an upgrade).
OpenCode's plan agent refused ("I can't create files in Plan mode"). agy
wrote an implementation plan into its own `~/.gemini/antigravity-cli/brain`
folder and asked for approval. Claude refused the Write and wrote only its
plan file. In each case no file appeared in the worktree.

## Asking a local model one question

`seamux ask-local "<claim>" --grep <pattern> [--in <path>] [--model <tag>] [--json]`
checks one claim about the repo's code on a model in your Ollama. regatta
finds the code with `git grep` and sends it along with the claim, so the model
reads and answers once. Nothing leaves the Mac, unless your `OLLAMA_HOST`
names another machine: then the code goes there. You can leave `--model` out
when Ollama has only one model that can call tools.

```sh
seamux ask-local "delegate --wait stops a run after 300 seconds by default" \
  --grep WAIT_SECS --in app/crates/crew-core/src/delegate.rs --model qwen3-coder:30b
```

It prints confirmed, refuted or unconfirmed, and the lines that rests on. A
verdict that cites no line it was sent becomes unconfirmed. So does a search
that finds nothing, or more than the model can read at once.

Treat the answer as a lead. On an M1 Pro with 32 GB, `qwen3-coder:30b` took
about ten seconds a claim and got 22 of 26 right (January 2027). Two of the 13
claims it confirmed were not shown by the code. The cited line gave both away,
so read the line.

deep-plan can check its plan facts this way before it starts Claude scouts:
`deep-plan scout local qwen3-coder:30b`, and `off` to stop. It settles only
what the model confirms. lookout's reviews don't use local models: given the
diffs of lookout's two planted-bug cases, the same model found none of the
four bugs.

## What's ungated

deep-plan's edit gate and bash-guard are Claude Code hooks. OpenCode and agy
don't load them, so in a worktree a live deep-plan guards, regatta refuses to
start either one, or delegate to it, unless you pass `--ungated`. Passing it
means you take responsibility for that agent's edits. Such a pane wears an
outlined warning mark on the board and the Dock tab until it closes. A
router profile runs Claude Code, hooks included, so it is never refused.

## regatta's own headless runs on a profile

The Claude runs regatta makes for itself can take a profile too. Each merges
the profile's env into its run and records the profile beside the model:

- deep-plan's scenario writer, reviser and judge: `"profile"` in the repo's
  `.seamux/scenarios.json`;
- lookout's bench and replay: `--profile NAME` (a bench baseline is recorded
  on Claude, so `bench record` refuses one);
- the app's review form: each profile is listed after Claude's models.

Runs that start subagents inside your own session, such as lookout's agent
reviewer, follow that session's slots and need nothing here.

## Sharing a pane

Share mirrors any pane's terminal, so a guest sees and drives an OpenCode,
agy or profile pane like any other. The history a guest scrolls back
through is thinner for some of them. For a full-screen program, Share
shows the Claude transcript, and OpenCode and agy write none, so the guest
sees only the current screen. A profile pane's history works: Share looks
for its transcript under the profile's `configDir` when it sets one, and
under `~/.claude/projects` otherwise. A profile's
router key is exported into the pane's shell, so a guest you let in could
read it there.

## What each CLI does: the spike's findings

These are the findings from the spike that opened the `harness-vendors`
plan, run by hand on 2026-12-05 before any regatta code depended on them.
Versions drift (agy updates itself in the background), so re-check a
finding against the version named before you build on it.

| | agy 1.5.25 | OpenCode v2.4.5 | Claude Code 2.1.337 via LiteLLM 1.112.2 |
|---|---|---|---|
| Install | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `brew install anomalyco/tap/opencode-v2` | `pip install 'litellm[proxy]'` (or its Docker image) |
| Sign-in | Google OAuth on first `agy`, kept in the Keychain | `opencode auth login` (needs a TTY); `opencode/*-free` models need none | the router's master key in `ANTHROPIC_AUTH_TOKEN` |
| State | hooks from `.agents/hooks.json` in the working folder | the background service's event stream | Claude Code's own hooks, unchanged |
| Approval wait | no event | `permission.asked` | Claude Code's own |
| Headless | `agy -p … --output-format json` | `opencode run … --format json` | `claude -p` with the profile's env |
| Resume | `agy -r <conversationId>` | `opencode -s <sessionID>` | `claude --resume <id>` with the profile's env |

### agy (Antigravity CLI)

**Install and sign-in.** The installer writes `~/.local/bin/agy` and appends a
PATH line to both `~/.zshrc` and `~/.zprofile`. A second run does nothing;
agy updates itself. The first interactive run walks through a color scheme,
then Google's terms and a data-use checkbox that starts ticked. That screen is
the person's to answer, so regatta must not drive it. After sign-in, `agy -p`
works without a TTY.

**Skills.** `./install.sh` detects `agy` alongside `claude` (or alone, with
`--no-claude`) and registers the selected seamux skills (`deep-plan`,
`restack`, `lookout`, `humanize`, `chartroom`, `spyglass`, `bosun`) in
`~/.gemini/config/skills.json` pointing at the checkout, plus `~/.local/bin`
shims for `deep-plan`, `restack`, `lookout` and `chartroom`. Edits in the
checkout take effect in the next `agy` session.

**Hooks need a file in the working folder.** `--settings <json|file>` applies
settings to one session without saving them, but it refuses hooks:

```
Error: --settings: unknown setting "hooks"
```

A workspace file, `.agents/hooks.json`, does load (agy's log says `loaded 1
named hooks from 1 hooks.json file(s)`). For a pane, regatta writes that file
into the worktree and lists it in `.git/info/exclude`. Parse errors show up
only in `~/.gemini/antigravity-cli/cli.log`.

The schema differs from what the docs suggest. The four events without a
matcher take the command directly; the two tool events wrap it:

```json
{
  "seamux": {
    "SessionStart":   [{"type": "command", "command": "… SessionStart", "timeout": 10}],
    "PreInvocation":  [{"type": "command", "command": "… PreInvocation", "timeout": 10}],
    "PostInvocation": [{"type": "command", "command": "… PostInvocation", "timeout": 10}],
    "Stop":           [{"type": "command", "command": "… Stop", "timeout": 10}],
    "PreToolUse":  [{"matcher": ".*", "hooks": [{"type": "command", "command": "… PreToolUse"}]}],
    "PostToolUse": [{"matcher": ".*", "hooks": [{"type": "command", "command": "… PostToolUse"}]}]
  }
}
```

Nesting a matcher-less event's command under `hooks` fails with `command hook
must specify 'command'`.

**A hook must print nothing.** A PreToolUse hook that prints `{}` denies the
tool (`tool call denied by pre-tool hook`). Empty stdout means no opinion.

**Events and payloads.** A turn runs SessionStart, then for each step
PreInvocation, PreToolUse, PostToolUse, PostInvocation, and ends with Stop.
Every payload is JSON on stdin and carries `conversationId`,
`rootConversationId`, `modelName`, `transcriptPath`, `cwd`, `workspacePaths`
and `hookEventName`. Tool events add `toolCall {id, name, args}`; Stop adds
`terminationReason` (`NO_TOOL_CALL` at a normal end), `fullyIdle: true` and
`continuationActive`.

**No event marks an approval wait.** With a rule that asks first, PreToolUse
fired, agy showed `Requesting permission for:` / `Run this command?`, nothing
fired while it waited, and PostToolUse fired after the answer (22 s later in
the run). regatta reads a PreToolUse with no PostToolUse, while the pane shows
that prompt, as needs_input, and falls back to working, never to idle.
Per-session permission rules do work through `--settings`, for example
`{"permissions": {"ask": ["command(touch)"]}}`.

**A new folder asks for trust first.** In a folder agy hasn't seen, it asks
"Do you trust the contents of this project?" and loads `.agents/hooks.json`
only after the answer. A prompt given on the command line starts its turn
before that, so the first turn in a new worktree fires no hooks and the pane
reads idle until the next turn.

**Modes.** Interactive sessions start in `auto` mode (edits and safe commands
run without asking). `--mode` takes `accept-edits`, `auto` or `plan`. In print
mode, a tool that would need approval is declined and the run still exits 0.

**Headless.** `agy -p "<prompt>" --output-format json` prints one object:
`{conversation_id, status, response, duration_seconds, num_turns, usage}`.
`status` is `SUCCESS` on a good run. `--print-timeout` bounds the run.

**Resume.** `agy -r <conversationId>` in a pane brought back the conversation
(it remembered the file it had made), and so did `agy -p … --conversation
<id>`. A resumed session fires no SessionStart; its first event is
PreInvocation. Conversations belong to the folder they started in.

### OpenCode v2

**Install and sign-in.** The Homebrew formula pulls in ripgrep.
`opencode auth login` needs a real terminal. Google's sign-in method is an API
key only (`Available: key`), and a key on a Google Cloud project with
prepaid billing and no credit fails every model with `provider.quota`. The
`opencode/*-free` models (for example `opencode/deepseek-v4.1-flash-free`) ran
with no sign-in at all; they may keep prompts, so use them for throwaway work.
A folder's `opencode.json` can set `"model"` and `"permission"`.

**State needs no plugin.** OpenCode runs a background service
(`opencode service status` prints its URL). Raw HTTP to it returns 401;
`opencode api <method> <path>` signs the request. Its event stream,
`opencode api GET /api/event`, is server-sent events covering every session
on the machine. Each event has `type`, `location.directory` and, for session
events, `data.sessionID`. The ones that matter:

| Event | Pane state |
|---|---|
| `session.execution.started` | working |
| `permission.asked` (`action`, `resources`, `sessionID`) | needs_input |
| `permission.replied` | working |
| `session.execution.succeeded` | idle |

By default OpenCode runs shell commands without asking; `"permission":
{"bash": "ask"}` makes it ask (Allow once, Always allow, Reject).

**Headless.** `opencode run -m <provider/model> --format json [--archived]
"<prompt>"` prints one JSON object per line: `step_start`, `tool_use`
(`part.tool`, `part.state.status`), `text` (`part.text`), `step_finish`, and
`error` (`error.type`, such as `provider.quota`). Every line carries
`sessionID`. It exits 0 on success and 1 on an error.

**Resume.** `opencode -s <sessionID>` in a pane and `opencode run -s <id>`
both brought the session back. `-s` also creates a session with that id when
none exists.

### Claude Code through a router (LiteLLM)

The router ran without Docker, from a Python venv:

```sh
LITELLM_MASTER_KEY=<key> litellm --config config.yaml --host 127.0.0.1 --port 4000
```

```yaml
model_list:
  - model_name: qwen3
    litellm_params:
      model: ollama_chat/<tag>
      api_base: http://127.0.0.1:11434
      num_ctx: 32768
litellm_settings:
  drop_params: true
```

A profile's env, with a throwaway `CLAUDE_CONFIG_DIR` so no login was needed:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:4000
ANTHROPIC_AUTH_TOKEN=<the router's master key>
ANTHROPIC_MODEL=qwen3
ANTHROPIC_DEFAULT_HAIKU_MODEL=qwen3   # and _SONNET_, _OPUS_
```

What happened:

- The main session made a real Write tool call, and an `Agent` call with
  `model: "haiku"` started a subagent on the same routed model, which
  answered (`result: "done, 42"`).
- Claude Code prints `[claude-code:unrecognized_model]` to stderr for a
  routed name and carries on.
- Claude Code always asks for extended thinking. A model without it fails
  with `400 … does not support thinking`, and LiteLLM's `drop_params` does
  not strip it. `MAX_THINKING_TOKENS=0` fixes it, so a profile has a
  `thinking: false` setting.
- Some models write tool calls as plain text instead of making them
  (`qwen2.5-coder:14b` did), which leaves Claude Code unable to act. Check
  that a model makes real tool calls before naming it in a profile.
- Local models are heavy. A 36B Ollama model took 23.5 GB of a 32 GB Mac's
  memory and stalled every other session on the machine. Name a model of
  about 8B parameters or less in a local profile.

The same profile shape reaches OpenAI's models, Codex models included, by
pointing a LiteLLM `model_name` at an `openai/…` model with the person's own
key in the router's environment. regatta stores no key.
