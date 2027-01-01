# Checking facts on a local model first

`deep-plan scout local <model>` names a model in the person's Ollama, and
`deep-plan scout local off` turns it off. It is their setting, kept in
`~/.claude/deep-plan/settings.json`, and off until they set it. Never set it
for them unasked. It needs the regatta app's `seamux`.

With a model set, in Planning step 3:

1. Write the scout questions as the `deep-plan:scout` workflow takes them.
   Give each fact question a `grep`: an extended regular expression that finds
   the code the claim is about. Add `in`, a list of paths, when the word is
   common. A search that matches too much to read at once is not asked.
2. Run `deep-plan scout <questions.json> --root <worktree>`. Each fact takes
   about ten seconds, and the first also loads the model, so give Bash a
   timeout to match.
3. Read each fact in `verifiedFacts`. Its `says` is the cited line. If that
   line does not show the claim, scout the claim as usual. The model sometimes
   confirms a claim by repeating it, and the line gives that away. Leave
   `says` out of the spec.
4. Scout what is in `questions` with Claude, as if nothing had been asked.

Only a confirmed fact with a cited line comes back settled. Refuted ones,
contracts and hypotheses always go to a Claude scout. If Ollama does not
answer, every question comes back.
