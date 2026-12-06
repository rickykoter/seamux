# Harnesses: what each CLI actually does

These are the findings from the spike that opens the `harness-vendors` plan,
run by hand on 2026-12-05 before any seamux code depended on them. Each
section says how the CLI was installed and signed in, how seamux can see its
state, how it runs headless, and how it resumes. Versions drift (agy updates
itself in the background), so re-check a finding against the version named
before you build on it.

Codex was dropped from the plan during the spike. Its CLI is not a built-in
harness; OpenAI's Codex models are reached through a Claude router profile on
LiteLLM instead (see the last section).

| | agy 1.5.25 | OpenCode v2.4.5 | Claude Code 2.1.337 via LiteLLM 1.112.2 |
|---|---|---|---|
| Install | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `brew install anomalyco/tap/opencode-v2` | `pip install 'litellm[proxy]'` (or its Docker image) |
| Sign-in | Google OAuth on first `agy`, kept in the Keychain | `opencode auth login` (needs a TTY); `opencode/*-free` models need none | the router's master key in `ANTHROPIC_AUTH_TOKEN` |
| State | hooks from `.agents/hooks.json` in the working folder | the background service's event stream | Claude Code's own hooks, unchanged |
| Approval wait | no event | `permission.asked` | Claude Code's own |
| Headless | `agy -p … --output-format json` | `opencode run … --format json` | `claude -p` with the profile's env |
| Resume | `agy -r <conversationId>` | `opencode -s <sessionID>` | `claude --resume <id>` with the profile's env |

## agy (Antigravity CLI)

**Install and sign-in.** The installer writes `~/.local/bin/agy` and appends a
PATH line to both `~/.zshrc` and `~/.zprofile`. A second run does nothing;
agy updates itself. The first interactive run walks through a color scheme,
then Google's terms and a data-use checkbox that starts ticked. That screen is
the person's to answer, so seamux must not drive it. After sign-in, `agy -p`
works without a TTY.

**Hooks need a file in the working folder.** `--settings <json|file>` applies
settings to one session without saving them, but it refuses hooks:

```
Error: --settings: unknown setting "hooks"
```

A workspace file, `.agents/hooks.json`, does load (agy's log says `loaded 1
named hooks from 1 hooks.json file(s)`). For a pane, seamux writes that file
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
the run). seamux reads a PreToolUse with no PostToolUse, while the pane shows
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

## OpenCode v2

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

## Claude Code through a router (LiteLLM)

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
key in the router's environment. seamux stores no key.

## Delegating from a Claude session

`seamux delegate <harness|profile> [--wait] [--model M] [--ungated] "<prompt>"`
hands a prompt to another harness from the caller's worktree.

- `--wait` runs it headless in that CLI's read-only mode (Claude's plan
  permission mode, OpenCode's `plan` agent, agy's `--mode plan`) and prints
  only the final answer, or exits 1 when there is none. It stops a run
  after 600 seconds (`--timeout` changes that). A Claude session calls it through Bash the way it
  would start a subagent, for a second opinion from another model family,
  a question a cheaper or local model can answer, or a read of the code
  that Claude's own context shouldn't carry.
- Without `--wait` a pane opens in the caller's workspace and the harness
  works there interactively, with its own edits. Use that for work the
  person wants to watch or steer.
- In a worktree a live deep-plan guards, a non-Claude harness is refused
  unless `--ungated` is passed: the plan's edit gate is a Claude Code hook
  the other CLIs don't run. A profile runs Claude Code, so it is never
  refused there.

A delegated run reads the repo but does not share the caller's context, so
the prompt has to carry what the other model needs to know.

Each plan mode was checked in print mode by asking for a file to be made
(December 2026: Claude Code 2.1.337, OpenCode v2.4.5, agy 1.5.25; check
again after an upgrade).
OpenCode's plan agent refused ("I can't create files in Plan mode"). agy
wrote an implementation plan into its own `~/.gemini/antigravity-cli/brain`
folder and asked for approval. Claude refused the Write and wrote only its
plan file. In each case no file appeared in the worktree.
