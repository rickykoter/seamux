# Ask the Bosun, from any other session

The Bosun is a read-only Claude session over the whole code root, with the
person's MCP servers (Snowflake, Datadog, Splunk, Jira). Ask it when a
question cuts across repos or needs those lookups, and no code here has to
change: "does any other service still call this endpoint?", "what did
checkout's error rate do after yesterday's deploy?", "is SHOP-12 still
open?". Questions about this repo's own code you can answer yourself.

## Write the question so it stands alone

The Bosun can't see this session. Name the repo, the branch, what you
already checked, and what the answer is for. One question per ask.

## Ask, without blocking

```bash
seamux bosun ask "<question>" --from "<repo>/<branch>"
```

`ask` queues the question, waits for the answer and prints it. It waits up
to 15 minutes by default, far longer than a shell call's usual limit, so run
it in the background (`run_in_background` in Claude Code, or a low
`WaitMsBeforeAsync` in agy's `run_command`) and go on with other work. You
are told when it ends.

| Exit | What it means | Then |
|---|---|---|
| 0 | the answer is on stdout | use it |
| 3 | still waiting; stderr names the id (`bosun ask <id>: ...`) | `seamux bosun ask --id <id>`, again in the background, at most twice |
| 1 | no Bosun is running, so nothing was queued or the wait stopped | answer it yourself (below) |
| 127 | `seamux` is not installed here | answer it yourself (below) |
| 2 | bad arguments | fix the call |

## When there is no Bosun

The Bosun runs only in the regatta app, on its tmux backend. In a plain
terminal, Claude desktop or a cloud session there is usually none. Then say
so in one line and answer the question now, with this session's own tools:
the repos you can read, and any MCP servers this session has. Don't make the
answer wait on a Bosun, and don't start one with `seamux bosun ensure` or ask
the person to start the app first. After two re-waits with no answer, stop
and tell the person the id, so they can look in the Bosun.

## Use the answer

The answer cites its sources (`path:line`, commands, queries, links). Pass
the citations along when you repeat a fact, and check the one or two your
next step depends on. Asking the Bosun to change code doesn't work: it is
read-only, and it would hand the work to a new workspace instead of yours.
