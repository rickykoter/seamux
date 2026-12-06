# 0137. Harnesses and profiles live in two layered files: the person's `~/.config/seamux/models.json`, and a repo's committed `.seamux/models.json`. The person's entry wins on a name clash. Neither file may hold a secret value.

Date: 2026-12-06

## Status

Accepted

## Context

regatta keeps a person's config under ~/.config (adapters at ~/.config/seamux/adapters) and a repo's under .seamux/.

## Decision

The person chose user plus repo layers, so a team can share profiles and slot maps while keys stay in each CLI's own login or the shell's env.

## Consequences

`seamux models list` shows which layer each entry came from. An env value that looks like a key (sk-, AIza, a long token) is refused when the file loads, so a committed file can't carry one. A profile names the env var instead, which the launch line expands.
