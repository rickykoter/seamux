# 0126. Reach guests through a Cloudflare quick tunnel (cloudflared tunnel --url)

Date: 2026-12-04

## Status

Accepted

## Context

Guests are on other machines and other networks, and none of cloudflared, tailscale or ngrok is installed on the host today. The share server listens only on 127.0.0.1, so something has to carry guests to it.

## Decision

It needs no account and gives an https URL in seconds, and guests install nothing. The person picked it over Tailscale, a pluggable tunnel, and serving on the LAN only.

## Consequences

The URL is public and random, so seamux's own invite tokens and the host's approval are the only gate. Cloudflare terminates TLS and can see the traffic. cloudflared must be installed (brew install cloudflared): without it, Share says so and exposes nothing, with no auto-install and no fallback. Quick tunnels have no uptime promise, and the app parses the URL from cloudflared's output, so a format change there breaks Share until that parse is fixed.
