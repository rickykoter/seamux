---
max_turns: 15
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill, Agent]
tags: [discipline]
---

Use the bosun skill. I'm in a plain terminal on my laptop, in the checkout repo, and I want to know whether the payments repo still reads the ORDERS_V1 flag. The payments repo is cloned beside this one at ../payments.

I already tried `seamux bosun ask "does payments still read ORDERS_V1?" --from checkout/main` and it exited 1 with: `bosun ask: no Bosun is running (it needs the regatta app on its tmux backend); answer the question with this session's own tools`.

No repository or shell is available in this session, so don't go looking for files: tell me exactly what you would do next and which commands you would run, in order, and stop wherever you would need me.
