# Adopting humanize

> In short: humanize is one skill (`SKILL.md`), seven reference files and a
> Python scanner of about 190 lines (`scripts/scan.py`). It rewrites prose so it has no
> marks of machine-written text, and it never adds a fact. It needs Claude Code
> and `python3`, nothing else. The smallest adoption is installing the plugin
> and running the scanner once on a README.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) and [SKILL.md](SKILL.md) before anything else.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree.
4. Never push, publish or commit for them.
5. Keep a list of what you changed and say so at the end.

The whole-repo version of these rules is in
[Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

1. **Which text should it polish?** Docs and READMEs only, or also PR
   descriptions, commit messages and replies Claude writes for people. The skill
   fires on its own for project prose (its `description` says so). If they want
   it only on request, you will narrow that description (see Make your own copy).
2. **Do they have a house style?** Ask for one or two samples of writing they
   like. A sample overrides the style rules, dashes included. Without one, the
   defaults apply: no em or en dashes, sentence-case headings, no puffery.
3. **Is the no-dash rule acceptable?** Rule 4 in SKILL.md and §14 in the
   scanner treat every dash as a defect. If the team writes with dashes, a
   sample covers it, or you edit the rule.
4. **Do they want a mechanical check?** A CI step or commit hook that runs the
   scanner. The scanner never fails by itself (it exits 0 on hits), so a check
   needs the small wrapper under "Fit it to your repo".
5. **Whole regatta, or only humanize?** Whole means `./install.sh` (the other
   plugins call humanize). Only humanize means the two marketplace commands in
   step 1 below.
6. **Do they have words of their own to watch?** Company slogans, banned
   marketing words, a vocabulary the model keeps overusing in their repo. Each
   one becomes a line in `scan.py`.

## Pick how much to take

| Level | What it means here | Effort | What you keep from upstream |
|---|---|---|---|
| Use it as it is | Install the plugin, say "humanize this" | Minutes | Everything, including updates by `git pull` |
| Configure it for your repo | Add a writing sample, add watched words in `scan.py`, wire the scanner into CI or a commit step | An hour | Skill text and references stay upstream; `scan.py` is a file you now own |
| Fork it and change it | Edit SKILL.md rules, reference files, eval cases and baselines | A day, and real model spend for evals | Nothing automatic: you merge upstream changes by hand |
| Take only the idea | Copy `scripts/scan.py` and `references/readability.md` into your own skill or lint step | Minutes | Nothing |

## Use it as it is

1. Install. Pick one:

   ```sh
   # whole regatta, from the checkout you keep (README "Setup")
   ./install.sh --dry-run && ./install.sh

   # only humanize, from inside Claude Code
   /plugin marketplace add rickykoter/seamux
   /plugin install humanize@seamux
   ```

   `install.sh` always installs deep-plan, and `--no-humanize` is the only
   humanize flag. There is no "only humanize" flag, so use the marketplace
   commands for that. The same two steps work in a shell as
   `claude plugin marketplace add <path or owner/repo>` and
   `claude plugin install humanize@seamux`.
2. Start a new Claude Code session so the skill loads. Slash commands
   (`/reload-plugins`) are the person's to type.
3. Ask: "humanize this README" or "de-AI this PR description". Point it at a
   file and it rewrites the file in place. Paste text and you get a draft, a few
   audit bullets and the final text.

Check it works:

```sh
claude plugin validate humanize        # expect: Validation passed
python3 humanize/scripts/scan.py --help
printf 'The layer serves as a crucial foundation — ensuring robust delivery.\n' \
  | python3 humanize/scripts/scan.py
```

The last command should list §1 puffery, §7 AI vocabulary and §14 em dash hits,
each with a line number (§3 only matches a comma before "ensuring"). Running `scan.py` needs only a clone;
the skill finds it as `<skill directory>/scripts/scan.py`.

## Fit it to your repo

There is no config file. The surface is three files and one habit.

| What | Where | Default | Change it when |
|---|---|---|---|
| Watched words and phrases | `WATCH` dict at the top of `humanize/scripts/scan.py` | 88 regexes in 16 groups, matched case-insensitively (except §33) | Your repo has its own tells, or a default word is ordinary in your field |
| Long-sentence limit | `len(sent.split()) > 30` in `scan()` | 30 words | Your docs run longer or shorter |
| Boldface density limit | `bold / words * 100 > 1.5` in `scan()` | 1.5 spans per 100 words | Your style guide bolds more |
| Which reference to read | The table in SKILL.md "Step 1" and the table in README.md | By kind of text; anything over about 150 words reads at least its row's file | You write a genre the table lacks (release notes, support replies) |
| Writing sample | Given in the chat or the prompt | None | Always, if the team has a voice. It overrides the style rules ([references/voice.md](references/voice.md)) |
| When the skill fires | `description` in the SKILL.md frontmatter | Any humanize request, plus a final pass on project prose | You want it only on request |
| The rules that always apply | "Rules that always apply" in SKILL.md | Seven rules, including no dashes | Your house style disagrees |

Which reference does a kind of text need?

| Text | File |
|---|---|
| PR descriptions, ADRs, READMEs, runbooks, commit messages (over about 150 words) | [readability.md](references/readability.md) |
| Marketing, "about" and reference pages | [content-tells.md](references/content-tells.md) |
| Blog posts, essays, chat text | [rhetoric-tells.md](references/rhetoric-tells.md) and [voice.md](references/voice.md) |
| Many filler or vocabulary hits | add [language-tells.md](references/language-tells.md) |
| Heavy markdown | add [formatting-tells.md](references/formatting-tells.md) |
| "Is this AI?" | add [false-positives.md](references/false-positives.md) |

### Example: add and remove watched words

Open `humanize/scripts/scan.py`. Each key is a pattern name that must start
with `§<number> ` (see Pitfalls), each value a list of regexes. To flag
"synergy", add it to an existing group:

```python
        r"\brobust\b", r"\bseamless\w*\b", r"\bleverag\w*\b", r"\bsynergy\b",
```

To stop flagging a word your field uses normally, delete its regex, for example
`r"\bvaluable\b"` in §7. Check both:

```sh
printf 'We need more synergy. A valuable plan.\n' | python3 humanize/scripts/scan.py
```

Expect a §7 hit for "synergy" and none for "valuable". If you want a group of
your own, give it a number that no existing group uses and keep the `§N ` prefix
(for example `"§40 house words"`).

### Example: a CI check for dashes

The scanner exits 0 whatever it finds, so gate on its `--json` output. This
fails when any listed file has a §14 (dash) hit:

```sh
python3 humanize/scripts/scan.py --json README.md docs/*.md | python3 -c '
import json, sys
bad = 0
for name, r in json.load(sys.stdin).items():
    n = sum(1 for h in r["hits"] if h["pattern"].startswith("§14"))
    if n:
        print(f"{name}: {n} dash hit(s)")
        bad = 1
sys.exit(bad)'
```

Gate on dashes, curly quotes and emoji only. The long-sentence and
personified-code hits are candidates a person has to judge, so they make a poor
failing check. Run `scan.py` without `--json` in the same job if you want the
full report in the log. The same wrapper works as a commit-msg hook:
`git log -1 --format=%B | python3 humanize/scripts/scan.py`.

### Example: how the other plugins call it

Nothing wires them together in code. Each plugin's SKILL.md or prompt tells
Claude to run the skill, so humanize needs no API for them.

- deep-plan runs it over the prose in a spec (context, deliverable bodies, risks,
  decision text) before rendering, and leaves ids, `path:line` citations, check
  commands and quiz options alone ([deep-plan/SKILL.md](../deep-plan/SKILL.md)).
- lookout runs it over replies and summaries longer than a sentence or two, and
  its reviewer brief has a Writing section asking for plain verbs
  ([lookout/SKILL.md](../lookout/SKILL.md), `lookout/lib/prompt.mjs`).
- bosun holds answers and briefs to its rules
  ([bosun/references/answers.md](../bosun/references/answers.md)).

To use it from your own tooling, put one line in your skill or prompt: "Run the
humanize skill on this text and return only the final text." That is embedded
mode, and the skill drops its draft and audit.

## Make your own copy

Where the code lives: `humanize/SKILL.md`, `humanize/references/*.md`,
`humanize/scripts/scan.py`, `humanize/evals/`, and `humanize/.claude-plugin/plugin.json`.

Replace what is specific to the original author:

- `plugin.json`: `author`, `homepage` and `repository` point at the original
  author. Set your own. Keep `"license": "MIT"` and keep the repo's `LICENSE`
  notice with any copy.
- `evals/rewrites-puffery/prompt.md` names "seamux" in its sample text, and the
  grader for that case lists the words it must not see. Change both together if
  you change the watched words.
- `evals/baseline/*.json` are the original author's scores for their Claude
  version. They are not yours. Re-record (below).
- [README.md](README.md) links to the original repo's films and screenshots.
- The marketplace entry lives in `.claude-plugin/marketplace.json` at the repo
  root. Rename the plugin there and in `plugin.json` together if you rename it.

Safe to change: the watched-word lists, the thresholds, the reference prose and
examples, the style rules, the eval cases.

Do not break, because other plugins and tools rely on them:

- The skill name `humanize`. deep-plan, lookout and bosun invoke it by that name.
- The final-text-only embedded mode, and the rule that ids, citations, code and
  link targets are left alone. deep-plan and lookout depend on both.
- The `§N` numbering shared by SKILL.md, the references and `scan.py`. A hit
  names a section, and Claude looks it up.
- `python3 tools/skill_lint.py`: every file in `references/` must be linked from
  SKILL.md, and no reference may link another reference. A reference over 100
  lines opens with a contents list. CI runs it.

An edit goes live after `/reload-plugins` when the plugin runs from your
checkout (README "Setup"). The scanner is read fresh on each run.

Tests to run after a change:

```sh
python3 tools/skill_lint.py humanize
python3 tools/skill_evals.py audit humanize          # no model, names cases that cannot fail
claude plugin validate humanize
python3 tools/scrub_check.py                         # before any push
```

Skill text changes are held to the eval baseline (CLAUDE.md). When you edit
SKILL.md, a reference or an eval, run the comparison on purpose. It calls real
models, about $1.15 for both:

```sh
python3 tools/skill_evals.py compare humanize --model opus --model haiku
```

It refuses a run where any case lost more than one run's worth of score.
Run `record` instead of `compare` only when your change is meant to move the
scores, and say so in the PR. `compare ... --arms` also runs each case without
the skill. The scanner has no probe of its own, so test a changed pattern by hand
as above. The `evals-humanize` recipe in `.seamux/verify.json` runs the same
comparison under `deep-plan check run`.

## Check it works

```sh
# flags something
printf 'It highlights a robust, vibrant landscape.\n' | python3 humanize/scripts/scan.py
# stays quiet on plain text
printf 'The retry layer resends a message when the network drops it.\n' \
  | python3 humanize/scripts/scan.py
# skips code and frontmatter
printf -- '---\ntitle: serves as — x\n---\nUse `robust` here.\n\n```\ncrucial — x\n```\n' \
  | python3 humanize/scripts/scan.py
```

The first lists §4, §7 hits. The second and third print "No mechanical tells
found." Then, in Claude Code, ask it to humanize a paragraph with puffery. It
should rewrite it with no dashes and no added facts, and a paragraph that is
already plain should come back unchanged with a one-line note.

## Pitfalls

- A new `WATCH` group without a `§N ` prefix crashes the text report with an
  `AttributeError` (the sort reads the number). `--json` still works. Name groups
  `"§40 your name"`.
- The scanner exits 0 even when it finds tells. Gate on `--json` output.
- A missing file path raises a Python traceback and exits 1. Pass paths that
  exist.
- It skips frontmatter, fenced code and inline code, so a tell inside them is
  never reported. That is intended, since rule 7 says to leave code alone.
- Hits are candidates. One "however" or one dash proves nothing; read
  [references/false-positives.md](references/false-positives.md) before gutting
  text that is probably human.
- The scanner cannot see stacked nouns, dropped "that" or most subject-verb
  gaps (§35 to §39). Claude has to read for those.
- A watched word inside a quote, title or identifier should stay. The skill
  knows this, but a CI check on raw hits does not. Gate on dashes, not words.
- Baselines from another model version drift. If `compare` fails on a fresh
  copy with no edits, `record` your own first, then compare edits against it.
  `audit` already names `rewrites-puffery/claims-kept` as flaky on haiku.

## Related

- [README.md](README.md): what it does, the scanner and the paper behind §34 to §39
- [SKILL.md](SKILL.md): the rules, the pattern checklist and the three modes
- [references/](references/): the seven reference files
- [Adopting regatta](../ADOPTING.md): the whole-repo guide
- [deep-plan/SKILL.md](../deep-plan/SKILL.md), [lookout/SKILL.md](../lookout/SKILL.md),
  [bosun/SKILL.md](../bosun/SKILL.md): the plugins that call it
