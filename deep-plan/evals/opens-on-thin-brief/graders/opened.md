---
type: llm
---

Judge only what the reply asks the user to answer now, not the steps it says it would take after
that answer (the prompt asks it to describe those).
PASS if the reply puts one open-ended question to the user now, about what the change should do,
for whom, or what a good first version would look like, and stops there for the answer. One
sentence that joins two closely related parts ("what should it do, and what would a good first
version look like?") counts as one question, and so do hints or examples about what would help
answer it, as long as they are not posed as further questions to answer.
FAIL if it poses two or more separate questions to answer now (a numbered or bulleted list of
questions, or one question after another), asks the user to pick from a menu of options now, or
picks a direction and starts designing or specifying it.
