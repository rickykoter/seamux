# 0133. regatta is the product's name in everything a person reads. The machine names keep seamux until a later plan decides: the `seamux` CLI and its subcommands, SEAMUX_* env vars, the .seamux/ repo folder and its files, crate and package names, the bundle id dev.seamux.app, the seamux:// URL scheme, the seamux marketplace and the rickykoter/seamux repo, seamux-mods and its `seamux dark/light/foam` themes, the ship watch's GitHub comments, `/seamux stop` and the `seamux/ship` status, and crew's paths ~/.config/cmux/crew and ~/.cache/cmux-crew. Living prose says regatta and still shows `seamux …` in commands and paths.

Date: 2026-12-05

## Status

Accepted

## Context

seamux is being renamed regatta. The name appears about 3,400 times in 462 tracked files. Most of those are names that scripts, other repos, installed plugins and stored state depend on, not words a person reads.

## Decision

The person chose the visible phase now and a decision on the deep rename later, once the visible phase has settled. The machine names reach other repos' .seamux/ folders, shared state branches, installed plugin keys (deep-plan@seamux) and the live stores, so moving them is a migration and not a text change.

## Consequences

The person sees regatta, and a developer still types `seamux`. Docs explain the split once, in the README. A later plan can take each machine name on its own (CLI alias, SEAMUX_* fallbacks, a .seamux/ migration, the marketplace and repo, crew's paths), and this ADR is what it supersedes.
