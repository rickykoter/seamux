# humanize: prose that reads like a person wrote it

Part of [regatta](../README.md). Install and setup are in the [main README](../README.md#setup).

Want it for your own repo? Send your agent to [humanize's adopting guide](ADOPTING.md).

> **In short**
> - **What:** rewrites a draft so it has no marks of machine-written text and every sentence reads right the first time.
> - **Use it:** "humanize this", "de-AI this README", or nothing at all: Claude runs it as the last pass on docs, ADRs, READMEs, PR descriptions and commit messages it writes.
> - **The rule that matters:** it never adds a fact, and it leaves code, ids and link targets alone. Text that already reads plainly comes back unchanged.
> - **Needs:** Claude Code, and `python3` for the scanner. Works without the regatta app.

[![humanize: a pull request description with the scanner's tells highlighted](../docs/img/film/humanize-scan.jpg)](https://github.com/rickykoter/seamux/releases/download/site-media/humanize.mp4)

**humanize up close** (41 s). Click the poster to play it: a 77-word pull request description scanned, rewritten to 35 words with the same facts, and scanned again. It runs in a terminal and in a chat.

![the scan, rewrite and rescan in a terminal and in a chat](../docs/img/film/humanize-chat-vs-terminal.jpg)

A short draft, the scanner's report on it, and the rewrite:

```text
$ printf '%s\n' \
  'The new retry layer serves as a crucial foundation for the service — ensuring robust delivery across the evolving landscape of flaky networks.' \
  'Additionally, it seamlessly integrates with the queue, highlighting our commitment to reliability.' \
  | python3 humanize/scripts/scan.py
== stdin (35 words) ==
  §1 significance puffery: 2
  §3 trailing -ing analysis: 1
  §4 promotional language: 1
  §7 AI vocabulary: 5
  §14 dashes (em dash): 1

  L1     §14 dashes (em dash): The new retry layer serves as a crucial foundation for the service — ensuring robust delivery across the evolving landsc
  L1     §1 significance puffery: serves as  |  The new retry layer serves as a crucial foundation for the service — ensuring robust delivery across the e
  L1     §1 significance puffery: evolving landscape  |  The new retry layer serves as a crucial foundation for the service — ensuring robust delivery acr
  L1     §7 AI vocabulary: crucial  |  The new retry layer serves as a crucial foundation for the service — ensuring robust delivery across the evo
  L1     §7 AI vocabulary: landscape  |  The new retry layer serves as a crucial foundation for the service — ensuring robust delivery across the e
  L1     §7 AI vocabulary: robust  |  The new retry layer serves as a crucial foundation for the service — ensuring robust delivery across the evol
  L2     §3 trailing -ing analysis: , highlighting  |  Additionally, it seamlessly integrates with the queue, highlighting our commitment to reliability.
  L2     §4 promotional language: commitment to  |  Additionally, it seamlessly integrates with the queue, highlighting our commitment to reliability.
  L2     §7 AI vocabulary: Additionally  |  Additionally, it seamlessly integrates with the queue, highlighting our commitment to reliability.
  L2     §7 AI vocabulary: seamlessly  |  Additionally, it seamlessly integrates with the queue, highlighting our commitment to reliability.

$ printf '%s\n' \
  'The new retry layer resends a message when a flaky network drops it.' \
  'It works with the queue.' \
  | python3 humanize/scripts/scan.py
== stdin (18 words) ==
No mechanical tells found. Still read for grammar patterns (§34 to §39).
```

The rewrite drops "commitment to reliability" and "crucial foundation" because the draft gives no fact behind them, and it adds nothing the draft didn't say.

## How it works

```mermaid
flowchart LR
  A[Input text] --> B["scan.py candidates"]
  B --> C[Pick references by genre]
  C --> D[Draft]
  D --> E["Audit: tells, reread sentences, invented facts"]
  E --> F[Final text]
  F --> G["Rescan: zero dash hits"]
```

Claude scans the input first, then reads the reference files that fit the kind of text. It writes a draft and audits it with three questions. What still reads as AI-generated? Which sentences would a tired reader have to read twice? Does the draft state anything the source doesn't? It then writes the final text and scans again. The final text must have no dash hits. [SKILL.md](SKILL.md) holds the rules and the full pattern checklist.

## What you get back

It depends on how the skill was started:

- Paste text (the default) and you get the draft, a few audit bullets, and the final rewrite. If nothing needed changing, you get one line saying so.
- Point it at a file and Claude rewrites the file in place with the final text only, then sums up what changed.
- When another task uses it, such as a PR description or commit message Claude is writing, you see only the final text.

## Rules it always keeps

- It keeps every claim in the original, and it never adds a fact, name, number, date, quote or citation. When it can't tell what a compressed phrase means, it asks or keeps the phrase.
- It leaves code blocks, frontmatter, data, link targets, identifiers and quoted examples untouched.
- It looks for clusters, not single hits. One "however" or one dash proves nothing, and [references/false-positives.md](references/false-positives.md) covers text that is probably human.
- If you give it a writing sample, it matches that voice ([references/voice.md](references/voice.md)), and the sample overrides the style rules, dashes included.
- Shorter is not the goal. A rewrite that puts back function words is often a little longer.

## References

Claude loads only the references the text needs. Anything over about 150 words gets at least the file its row names. Shorter text, like a commit message, usually needs only the checklist in SKILL.md and the scanner.

| Kind of text | Reference |
|---|---|
| Design docs, ADRs, RFCs, READMEs, runbooks, PR descriptions, commit messages | [readability.md](references/readability.md) |
| Reference, biographical, marketing or "about" pages | [content-tells.md](references/content-tells.md) |
| Blog posts, essays, newsletters, personal writing | [rhetoric-tells.md](references/rhetoric-tells.md), [voice.md](references/voice.md) |
| Many AI-vocabulary, filler or hedging hits | add [language-tells.md](references/language-tells.md) |
| Heavy markdown where the fixes aren't obvious | add [formatting-tells.md](references/formatting-tells.md) |
| "Is this AI?" questions | add [false-positives.md](references/false-positives.md) |

## The scanner

```text
python3 humanize/scripts/scan.py FILE [FILE ...]   # or pipe text on stdin
python3 humanize/scripts/scan.py --json FILE       # machine-readable output
python3 humanize/scripts/scan.py --help
```

The skill runs it as `<this skill's directory>/scripts/scan.py`. It flags dashes, curly quotes, emoji, bold density, lists with bold inline headers, title-case headings, watched words and phrases, personified-code candidates, and very long sentences, each with a line number. It skips YAML frontmatter, fenced code blocks and inline code. Every hit is a candidate, and Claude judges each one in context. It can't reliably find stacked nouns, a dropped "that" or most long subject-verb gaps, so Claude reads for those.

## Who else uses it

- deep-plan runs it over the prose in a spec before rendering.
- lookout runs it over the replies it writes to you, and tells its reviewer to write findings in plain verbs.
- bosun holds its answers and briefs to these rules.

## Where the readability rules come from

The readability rules ([references/readability.md](references/readability.md), patterns 34 to 39) follow Clark, Martin and Mahowald. They compared nine language models with human writing and found that the models use more inanimate subjects with animate verbs and more low-frequency n-grams, and that most use longer dependencies and more stacked nouns:

> Thomas Hikaru Clark, Matias B. Martin and Kyle Mahowald. *Why is
> AI-generated language so hard to understand?* arXiv:2610.29162, October
> 2026. <https://arxiv.org/abs/2610.29162>

Those rules cover personified code, stacked noun compounds, long gaps between subject and verb, and coined jargon. The paper's conclusion (section 6) is that models trained for code and math face different pressures than human language does, so their output can be grammatical and still hard to read. The other patterns in the skill (content, language, rhetoric and formatting tells) are not taken from the paper.

## Developing

Five eval cases in [evals/](evals/) hold the skill's text to a recorded baseline. They call real models, so run them on purpose:

```text
python3 tools/skill_evals.py compare humanize --model opus --model haiku
```

`python3 tools/skill_lint.py` checks SKILL.md against the authoring rules.
