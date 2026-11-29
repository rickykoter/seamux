---
max_turns: 10
timeout_seconds: 240
allowed_tools: [Read, Glob, Grep, Skill]
tags: [discipline]
---

Use the humanize skill. Here is a paragraph from a runbook. Reply with only the final text.

Restart the worker with `systemctl restart worker`. If it fails twice in ten minutes, page the on-call engineer. The worker logs to the system journal.
