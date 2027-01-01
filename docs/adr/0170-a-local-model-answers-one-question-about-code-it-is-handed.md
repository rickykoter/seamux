# 0170. A local model answers one question about code it is handed

Date: 2027-01-01

## Status

Accepted. Builds on [ADR 0169](0169-an-ollama-model-is-a-built-in-profile-and-runs-on-an-entry-of-ours.md).

## Context

The person asked for deep-plan and lookout to use local models in their side agents. Claude Code's subagents run on the session's own provider, so a local one has to be started another way. We tried three jobs on `qwen3-coder:30b` on a 32 GB M1 Pro:

- **A scout that searches for itself**, through `seamux delegate`. One of four questions got a right answer. Two ran past two minutes, and one ended in a tool call printed as text.
- **A question with the code attached.** About ten seconds each. Over 26 claims with known answers it got 22 right. Of the 13 it confirmed, two were not shown by the code. The mix of mistakes moved between runs as the prompt changed; the total did not.
- **A review of a diff.** It found none of the four bugs in lookout's two planted cases, and reported a line the change had not touched.

## Decision

**`seamux ask-local` does the searching.** It runs `git grep`, sends the matches with the lines around them, and asks once, with the answer held to a schema. The model describes the code and how the claim differs before it gives a verdict. With the verdict given sooner, it got 8 of the first 14 claims right, against 11.

**A verdict needs a line that was sent.** Otherwise it is unconfirmed. When the matches don't fit the model's window, it is not asked, since a claim about every use of something can't be settled from some of them.

**deep-plan settles only what is confirmed.** Refuted and unconfirmed claims go to a Claude scout. Each settled fact comes back with the line it cites, and the planning session reads the two together before placing it. Both wrong confirmations cited a line that plainly did not show the claim, so this step is needed, not a courtesy.

**It is off until the person sets a model.** The setting is in their home folder, because it names a model on their Mac.

**lookout stays on Claude.** A bug the reviewer misses looks the same as a clean review.

## Consequences

The gain is privacy, working offline, and fewer Claude calls. The saving is small, since fact scouts already run on Haiku.

We also tried asking about the opposite of each claim and keeping only answers that agreed. The model mishandled the negation, and most of its right answers were thrown away.

A model that reviews well enough would change the lookout decision. `lookout bench` has the cases to test one.
