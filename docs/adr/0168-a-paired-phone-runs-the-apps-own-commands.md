# 0168. The phone runs the app's own commands, all but a short refused list

Date: 2026-12-31

## Status

Accepted

## Context

The person asked for full control of regatta from their phone. The app's page calls about 230 commands and hears about 25 events. A share guest has its own small set of commands, and each new thing a guest may do has to be written twice.

The app's chat, terminal and view modules import `@tauri-apps/api`. In the Mac's window Tauri puts an interface under it. A phone's browser has none.

## Decision

A phone's command runs through the same handler as the window's. The phone's page puts Tauri's page interface over one WebSocket (`app/ui/phone_ipc.ts`), and the server passes each command to the app with Tauri's `on_message` and its invoke key. Streamed messages carry an id the server chose, and a channel interceptor sends those to the phone before Tauri hands them to the Mac's window.

Every command is in one of two lists in `phone/ipc.rs`, allowed or refused. The refused ones act on the Mac's own screen, clipboard or window, or decide who may get in. A command in neither list is refused, and a test fails until someone puts it in one.

A chat or terminal attached for a phone is marked with the phone's connection. A reload of the Mac's page skips it, and it ends when the connection does.

A command is sent once. When the connection is lost before its answer came, the page says that it is not known whether it ran, and sends nothing again. A command given with no connection fails after three seconds and is not sent later. Chats are followed again from the last line the page had.

A connected phone whose screen is on counts as someone looking, so the app keeps its board up to date while the Mac's window is hidden.

## Alternatives

- **A separate set of commands for phones.** It would be smaller to review, and would fall behind the app with each new feature.
- **Sending an unanswered command again after a reconnect.** A message or a terminal command could run twice.
- **Tauri's own remote access to a page on another host.** It lets a page in a window of the app call commands. A phone's browser is not one.

## Consequences

- A paired phone can do nearly all that a person at the Mac can, shells included. Pairing (0167) and the certificate (0166) are what stand in front of it.
- A new command needs a line in one of the lists before the tests pass.
- `on_message`, the invoke key and the channel interceptor are public in Tauri 2.13, but few apps use them. A Tauri upgrade has to pass the bridge tests, which run a phone against the app's real handler.
