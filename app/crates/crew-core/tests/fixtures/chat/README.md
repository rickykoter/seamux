# Chat fixtures

What `claude -p --output-format stream-json` printed for one short session
each, recorded from claude 2.1.337 on Haiku by `record.py`. `chat::model`
(`app/crates/crew-core/src/chat/model.rs`) is tested against them in
`tests/chat_model.rs`.

| Fixture | What the session did |
|---|---|
| `permission-turn` | initialize, then a Bash command that needs a permission; allowed |
| `interrupt-stream` | an interrupt on the first streamed text, then one more turn |
| `interrupt-permission` | an interrupt while a permission request waits |
| `hook-deny` | a PreToolUse hook (the recorder's demo guard) refuses a Bash command |
| `ask-question` | an AskUserQuestion, answered through the permission prompt |
| `subagent` | an Agent call whose subagent runs a command in the background |
| `workflow` | a Workflow run of two phases, one agent each (its agents' steps stay in their transcripts; the stream carries `workflow_progress`) |
| `compact` | one turn, then `/compact` |
| `suggestion` | two turns, then the prompt_suggestion after the second (claude skips one while its prompt cache is cold) |

Each fixture has three files:

- `<name>.jsonl`: every line claude printed, scrubbed (paths, ids, account
  and connector names replaced with stand-ins).
- `<name>.sent.jsonl`: what the recorder sent.
- `<name>.events.jsonl`: the golden events chat::model makes from it, without
  raw lines. Each event carries `at`, the time claude wrote its line, when
  the line has one. `UPDATE_GOLDEN=1 cargo test -p crew-core --test chat_model`
  rewrites them, so a parser change shows up as a diff here.

The sessions run in a throwaway folder with no setting sources, so the
person's plugins, hooks and skills stay out. The only hook is the recorder's
demo guard, which refuses a Bash command that names DENYME.

## Re-recording

```
python3 record.py --write                 # every fixture (a few Haiku turns)
python3 record.py --write --only compact  # one
python3 record.py --check                 # record to a temp folder, check the model still knows every line
```

`--check` is the `chat-real` recipe in `.seamux/verify.json`. It spends real
usage, so it runs only when named. After `--write`, regenerate the golden
files and read their diff.
