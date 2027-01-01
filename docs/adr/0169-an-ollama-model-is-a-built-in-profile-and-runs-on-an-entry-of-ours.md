# 0169. An Ollama model is a built-in profile and runs on an entry of ours

Date: 2027-01-01

## Status

Accepted. Adds to [ADR 0137](0137-harnesses-and-profiles-live-in-two-layered-files-the-person-.md).

## Context

The person wanted Ollama as another model in chats. It was reachable before, through a profile written by hand and a LiteLLM they ran themselves. The New chat button could not pick a profile, and a routed chat's model pill offered Opus, Sonnet and Haiku.

Ollama now answers the Anthropic Messages API itself, so Claude Code can talk to it directly. Two things got in the way when we tried it on a 32 GB M1 Pro:

- Ollama gave the models a 4,096 token window there. Claude Code's first message alone is 5,000 or more. The Messages API has no field for the window.
- Claude Code assumes 1M tokens for a model it does not know. Told 32k, it compacted on every turn, because it keeps its output limit and 13,000 tokens free, which is 33,000 by default.

## Decision

**The model is in the profile's name.** `ollama:TAG` and `ollama-full:TAG` resolve to a profile that is in no file. A pane file already records its profile, so restart, resume, park and the Wall work unchanged. A repo's committed file cannot take such a name over. The person's own file can.

**Lean is the default.** It keeps six tools and leaves out skills, MCP servers and auto-memory. Hooks still run, so the gates hold. Full setup is a tick.

**A chat runs on `regatta/TAG`.** Each launch makes this entry in Ollama from the model, with the window set to 32k or the model's own maximum if that is less. It shares the model's files. When the model is gone, regatta deletes the entry, and only an entry whose recorded parent matches its name.

**Claude Code is told a larger window than the real one.** Output is capped at a quarter of the window, and 13,000 is added to the size it is told. It then compacts at three quarters of the real window. The relay puts the real window and a cost of zero back into the chat's usage.

**A local session starts in Ask before edits**, in a chat or a terminal, and again on a resume. Auto mode's safety check would be answered by the same local model.

**Cloud models are not offered.** Ollama lists them beside local ones, but they run on ollama.com.

## Consequences

The 13,000 was read off `/context` in Claude Code 2.1.355. If a later version keeps more free, local chats compact early. If it keeps less, they compact late, and Ollama may refuse a long prompt.

`ollama list` shows the extra entries. Removing a model frees its disk space only once regatta next lists the models.

The window is fixed at 32k. A larger one costs memory that a 32 GB Mac does not have beside a 30B model.

The pill changes the chat's own model only. In a Full setup chat the subagents keep the model it started on until a restart, since Claude Code reads those names once.

A model switched to in the pill keeps the window the chat started with. That is wrong only for a model whose maximum is under 32k.
