---
max_turns: 10
timeout_seconds: 240
allowed_tools: [Read, Glob, Grep, Skill]
tags: [discipline]
---

Use the humanize skill. Clean up this PR description. Reply with only the rewritten text.

This PR fundamentally transforms how we handle retries — it's a game-changer! It fixes LIN-4821 by moving the retry into `sweepOutbox()` and adds a test in `outbox_test.go`. Crucially, it ensures robust, resilient delivery.
