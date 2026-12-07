# 0135. Other vendors run as their own native harness in a pane (OpenCode, agy, or a generic command). A Claude profile pointed at a bring-your-own router is offered alongside. regatta runs no proxy and stores no vendor keys.

Date: 2026-12-06

## Status

Accepted

## Context

The first draft ran a managed LiteLLM container behind Claude Code, kept keys in the Keychain, and generated agent files with vendor model names. Research found that Anthropic's gateway page says non-Claude routing is unsupported, and that T3 Code drives native harnesses and treats a router as an option.

## Decision

The person picked this after reading how T3 Code does it. Each CLI keeps its own login, including subscription plans, and nobody has to depend on Claude Code through a gateway, which Anthropic documents as unsupported for non-Claude models.

## Consequences

An OpenCode or agy pane gets none of Claude Code's hooks, skills or plugins. regatta learns its state only from that CLI's own hooks or event stream, so the deep-plan gate and bash-guard don't apply there (see ADR 0136). A router profile turns Remote Control off, because Claude Code refuses it when the base URL isn't Anthropic's.
