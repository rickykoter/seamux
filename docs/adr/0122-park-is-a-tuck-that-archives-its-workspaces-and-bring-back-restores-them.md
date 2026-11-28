# 0122. Park is a tuck that archives its workspaces, and bringing it back restores them

Date: 2026-11-28

## Status

Accepted

## Context

Hide "until you bring it back" (tuck) takes a worktree off the Dock but leaves its terminal and Claude running. Archive (ADR 0022) closes a workspace and keeps its session ids, but lives only on the Doctor's All workspaces page, and a worktree whose terminal was closed came back from hidden with nothing open. The person wanted to put a workspace away with nothing running, and get it back resumed from the same hidden shelf.

## Decision

Park is a new item in the Hide menu, beside the tuck. It writes a tuck entry in tucked.json marked `"park": "pending"` with the ids of the worktree's live workspaces, and archives each one through crew-core's archive_with once its turn ends. When none is left open the mark becomes `"closed"`. The app's park watcher (park_watch.rs, every 4 seconds) closes the workspaces a running turn held up. Bringing back a tucked worktree with nothing open restores every archive record in it (on tmux under the old workspace id, with `claude --resume`). With no archive record it opens one workspace on the newest transcript written there, or a fresh `claude`.

## Consequences

The park reuses tucked.json's lock and the board's reader (ADR 0069), and archive.json's records and guards (ADR 0022, 0031, 0033), so the Doctor lists a parked workspace as archived and its Restore also ends the park. Park refuses up front, with nothing changed, when a workspace runs a job besides its shell and Claude, or a plan protects the worktree. A park that later cannot close (a job started, a plan took it) drops its mark, stays a plain tuck with what it did not close still running, and posts a banner; it keeps the ids of what it closed, so bringing it back reopens those. Bring-back reopens only the park's own archive records, not older ones in the same worktree, and the Doctor's Restore of one parked workspace brings back its whole park. The board adds a shelf row for a closed park, since no workspace row carries it, with one menu item: Bring back and resume. An older app reads a parked entry as a plain tuck and drops the mark on its next save. archive.json keeps one record per directory, so two workspaces parked in the same directory come back as one, on the first one's session.
