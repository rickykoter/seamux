# 0167. A phone gets in by an approval on the Mac, after both screens show the same code

Date: 2026-12-31

## Status

Accepted

## Context

A paired phone is as powerful as a shell on the Mac, and other people may be on the same network. A secret in the QR code would pair anyone who photographs the screen.

## Decision

The QR code holds only an address. The phone asks to pair over HTTPS and shows a six-digit code. The Mac shows the same code beside the phone's name, and the person presses Allow.

Pairing is open only while the setup sheet is open on the Mac. The sheet renews that every minute, and pairing closes three minutes after the last renewal, so a page that crashed does not leave it open. One address has one ask waiting at a time, and six tries a minute.

The code is for comparing and opens nothing. The phone that asked also got a random ticket, and only the ticket collects the answer. The phone is added to the list when it collects, so one that left is never on it.

A paired phone holds a random token in a `Secure`, `HttpOnly`, `SameSite=Strict` cookie. The Mac keeps the token's SHA-256 in `phone.json`, with its other machine settings.

A request is answered only when all of these hold:

- The peer has a private IPv4 address and reached one of this Mac's local network addresses. A VPN's address is not one of them.
- The `Host` header is this Mac's name or address, with the server's port.
- A POST or a WebSocket names the phone app's own origin. A cookie is sent to every port of a host, so the cookie alone does not show which page is asking.
- The token belongs to a paired phone. Without one, only the page, its static files and the pairing calls answer.

## Consequences

Pairing needs the person at the Mac.

A phone stays paired until it is removed, so a lost phone that is unlocked has access until then. Removing it closes its open connections at once.

The server listens on IPv4 only. A phone that looks up the `.local` name and gets an IPv6 address first falls back to IPv4.
