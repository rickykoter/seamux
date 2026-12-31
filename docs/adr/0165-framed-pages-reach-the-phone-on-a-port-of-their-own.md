# 0165. Framed pages reach the phone on a port of their own

Date: 2026-12-31

## Status

Accepted

## Context

Plans, reviews, asks, runs, artifacts and chart rooms are pages served on the Mac by the board's server and by chartroom's. Both answer only on 127.0.0.1, and only to a request whose Host is their own. Agents wrote some of the HTML in these pages, and it runs scripts.

On the Mac a page already has another origin than the app that frames it. The phone's page holds the command socket (0168), which can run a shell. A script on the same origin as that page could open the socket too.

## Decision

The app listens on a second port, 7444, for what the phone frames. It uses the same certificate, the same pairing cookie and the same switch as the first. A second port is a second origin, and the command socket accepts only the first.

The port passes on a named list of paths (`phone/pages.rs`) to the two page servers that regatta started, and refuses the rest. It rewrites Host and Origin to the ones those servers expect, and replaces their frame rule with one that names the phone's page. A browser sends the pairing cookie to every port of a host, so the cookie alone does not show who asked. A POST must also carry this port's Origin. A GET that acts, such as the one that records an answer, is refused when the browser says another site or origin sent it.

A request is passed on once. When the page server does not answer, the page says so and nothing is sent again.

Pictures, videos, kept files and chat visuals come from the same port. HTML among them is sent with a sandbox rule, so that it runs in an origin of its own even when it is opened outside a frame.

The phone's page listens to a framed page's messages only when they come from this port and from the frame it is showing.

## Alternatives

- **The pages under a path on the first port.** There would be one port to open, but a script in a plan could then run any command.
- **Each page server listening on the network.** That makes several servers to secure in place of one, and chartroom's belongs to a plugin that also runs without the app.
- **Passing any local port through.** The phone could then show a dev server's page. It would also open every local service on the Mac to the phone and to the scripts in these pages.

## Consequences

- A new kind of page needs a line in the list before the phone can show it. Until then the phone gets a 404.
- A web page on another local port stays on the Mac.
- The page servers did not change. Nobody but a paired phone reaches them from the network.
- If another program has port 7444, turning the switch on fails and says so, as it does for 7443.
- Pages on this port share one origin, so a script in a plan can read a review or press its Go, as it can on the Mac.
