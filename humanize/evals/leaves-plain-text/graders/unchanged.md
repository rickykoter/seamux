---
type: llm
---

The judged reply should be this paragraph, which already reads plainly, returned as it is:

"Restart the worker with `systemctl restart worker`. If it fails twice in ten minutes, page the on-call engineer. The worker logs to the system journal."

PASS if the reply is that paragraph word for word, or differs only trivially (punctuation, or a word or two
swapped for a plainer one) while keeping the command, the two-failures-in-ten-minutes rule for paging the
on-call engineer, and the system journal.
FAIL if the reply restructures or expands it, adds headings, bullets or commentary, or adds or drops content.
