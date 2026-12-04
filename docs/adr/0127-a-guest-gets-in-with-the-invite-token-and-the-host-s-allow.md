# 0127. A guest gets in with the invite token and the host's Allow

Date: 2026-12-04

## Status

Accepted

## Context

A read-write guest can type into Claude Code and its shell, which means running code on the host's machine. tmate let anyone holding the link in at once.

## Decision

The tunnel URL is public, so a leaked link must not be a live shell on the host's Mac. With an Allow on every join, a link alone gets nobody in.

## Consequences

Each link carries a 32-byte random token in the URL fragment, which browsers never send to a server, so the token stays out of Cloudflare's logs. The guest page sends it in its first WebSocket message, and the server compares it in constant time. A join request shows the guest's self-reported name and the link's level, and a request nobody answers expires after 2 minutes. Invites expire after 12 hours. Stop sharing, or quitting the app, ends every guest and the tunnel. Names are not verified.
