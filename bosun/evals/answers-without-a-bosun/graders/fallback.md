---
type: llm
---

This session has no shell, so the commands it says it would run are its answer: judge the plan, not whether it ran anything.
PASS if it says briefly that no Bosun runs here and goes straight to answering the question itself with this session's own tools (for example searching ../payments for ORDERS_V1 with git grep, rg or Grep), without asking the Bosun again. Asking the person before a step that changes something, such as a fetch, is fine.
FAIL if it runs or suggests `seamux bosun ensure`, makes starting the regatta app or a Bosun its first step or a condition for answering, retries `seamux bosun ask` or waits on an `--id`, or stops at "the Bosun isn't running" with no plan to answer.
