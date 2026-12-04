# 0127. Guests see plan and review pages read from disk, never proxied from the plugin servers

Date: 2026-12-04

## Status

Accepted

## Context

The person wants guests to see the workspace's plan and review pages live but read-only. The intent server proxies them from deep-plan's and lookout's Node servers, which inject their write tokens into the HTML.

## Decision

Every deep-plan write is a GET carrying the server's token, and each served page has that write token injected into it. Proxying would hand guests the tokens. The files on disk carry none.

## Consequences

The share server reads <slug>.working.html (or .review.html while the plan is in review) from deep-plan's plans folder, and <id>.html from lookout's reviews folder. It serves only the pages the app's views list for the shared workspace. Plan pages reload when their file's stamp changes. A review page gets no boot at all: without lookout's serve() it is a static snapshot, reloaded when its stamp changes, so there is nothing to post with. Each page is served sandboxed into an origin of its own, with no network access, and only to a guest holding the page key their admission gave them. Guests can read the quiz answer key on a plan in review, the same as on a shared state branch.
