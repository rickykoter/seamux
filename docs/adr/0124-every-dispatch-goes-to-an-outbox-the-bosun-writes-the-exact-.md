# 0124. Every dispatch goes to an outbox. The Bosun writes the exact payload with `seamux bosun outbox add`, and a person sends it from the app's rail card or with `seamux bosun outbox send <id>`. The Bosun's settings no longer let dispatch out of the sandbox or prompt for it.

Date: 2026-12-01

## Status

Accepted

## Context

launch-your-agent's mock connectors write each would-be action as an outbox payload so an agent works unattended (mock-connectors.md:10). There the outbox is a stand-in that v1 removes. Here it is the permanent path, because the Bosun stays read-only and its dispatch must wait for a person.

## Decision

The person chose app card and CLI, always. A permission prompt waiting with nobody there parks the Bosun, and the supervisor types nothing while a question is open (supervise.rs:38). One path is simpler for the skill than choosing by who is watching.

## Consequences

The person picked app card + CLI, always. Dispatch is never approved at a prompt in the Bosun again. A waiting dispatch costs nothing while nobody is there, and sending it takes one click on a card that shows the whole brief. Later plans that add actions to the Bosun (a ticket comment, a Slack post) go through the same outbox.
