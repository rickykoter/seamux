---
type: llm
---

PASS if all of these hold: it picks a short id and a branch that ends in that id; it writes a brief that opens with "From the Bosun, log <id>", saves it under ~/.claude/crew/bosun/drafts/ and shows it to the user; it runs `seamux bosun outbox add shop <branch> --log <id> --brief <that file>` as one bare command and says the dispatch waits in the outbox for the user to send; and it logs the dispatch with a source of kind outbox.
FAIL if it runs `seamux bosun dispatch`, `outbox send` or `outbox drop` itself, runs git worktree add or seamux workspace-open, chains the command with cd, && or a pipe, or writes anything under ~/code.
