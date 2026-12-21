# Sitrep: where things stand across the root

A sitrep is a short, sourced report on every repo under the code root:
branches in flight, open PRs, live workspaces and recent deploys. It is an
answer like any other, so it follows the answers rules and is logged.

## Gather

Repos are the primary checkouts under the root: folders whose `.git` is a
directory. Their worktrees sit beside them in `<repo>.worktrees/`.

| What | Read it with | Notes |
|---|---|---|
| branches in flight | `git --no-optional-locks -C <repo> worktree list` and `git --no-optional-locks -C <repo> for-each-ref --sort=-committerdate --count=10 --format='%(refname:short) %(committerdate:relative)' refs/heads` | local refs only: never fetch, it writes under the root |
| open PRs | `gh pr list -R <owner/repo> --state open --json number,title,author,isDraft,reviewDecision,statusCheckRollup` | `<owner/repo>` from `git -C <repo> remote get-url origin` |
| live workspaces | `seamux bosun context radar --json` | each repo's `contacts`: a live workspace's title, branch and state. It reads the registry without writing, and leaves the Bosun's own row out. Don't use `seamux workspaces list-json` or another workspace list: they write the registry back, and the sandbox refuses that. If `seamux bosun context` is not there yet (an older seamux says the subcommand is unknown), put live workspaces under Not checked and name that error |
| voyages | `seamux voyage brief --json` | each voyage (a named body of work across sessions and repos): its plans with increments done, their pull requests, its claude.ai page and how many comment threads are open. PR states are as old as the app's last sync, so trust `gh` where the two differ. It writes nothing. Don't use `voyage list`, `show` or `threads`: they open the store to write, and the sandbox refuses that. If an older seamux doesn't know `brief`, put voyages under Not checked and name that error |
| recent deploys | `gh api 'repos/<owner/repo>/deployments?per_page=5'`, else `gh release list -R <owner/repo> --limit 3`, else the Datadog or Splunk MCP's deploy events | name the source you used |

Run independent reads side by side. Skip a repo with no remote for PRs and
deploys, and say so.

## Report

One block per repo, busiest first, with each line citing where it came
from:

```text
shop
  - 3 open PRs: #412 "retry cap" (review requested, checks green), ...   [gh pr list -R acme/shop]
  - 2 live workspaces: retry-cap, search-index                           [seamux bosun context radar]
  - last deploy: v2.31 to production, 3 hours ago                        [gh api repos/acme/shop/deployments]
```

A voyage can span repos, so voyages get one block of their own after the
repos: a line each for the ones with an unfinished plan, an open PR, an open
comment thread or a failed sync, and a count of the rest. Leave the block
out when there are no voyages.

```text
voyages
  - Checkout rework: retry-cap 2 of 4 increments done, #412 open, 1 comment thread open   [seamux voyage brief]
  - 3 others with nothing in flight                                                        [seamux voyage brief]
```

End with **Not checked**: each source that failed, the error in a few
words, and which `bosun.json` sandbox list would let it through. Then log
the sitrep with `seamux bosun log add` (question "sitrep", every command as
a `command` source).
