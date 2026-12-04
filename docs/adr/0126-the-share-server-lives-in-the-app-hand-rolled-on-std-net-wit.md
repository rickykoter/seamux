# 0126. The share server lives in the app, hand-rolled on std::net with a hand-written WebSocket

Date: 2026-12-04

## Status

Accepted

## Context

Guests need HTTP for the page and a WebSocket for the terminal. axum, tungstenite and tokio-tungstenite are not in app/Cargo.lock. frames::pump is blocking and thread-based. ADR 0003 and 0041 say a page acts on a session only through the intent server, typing a verified option number.

## Decision

This is how crew's intent server is built: std::net, a thread per connection, arc4random tokens, ct_eq. sha1_smol and base64 are already in the lockfile, so the server adds no new crates. The person picked it over tokio-tungstenite and axum.

## Consequences

We own about 300 lines of RFC 6455 framing, with tests: handshake, masking, fragments, ping and close. This server is a second way into a session, alongside 0003 and 0041. It is a full terminal for an approved guest, so this ADR narrows those two ADRs to pages, not shared panes. It binds 127.0.0.1 only, on a random port. It checks that a WebSocket's Origin matches its Host, and it caps connections.
