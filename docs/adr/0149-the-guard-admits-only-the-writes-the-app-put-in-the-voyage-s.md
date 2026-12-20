# 0149. The guard admits only the writes the app put in the voyage's sync file, plus the summary

Date: 2026-12-20

## Status

Accepted

## Context

seamux voyage guard already fences the pull, reply and publish runs by mode (VOYAGE_GUARD). A sync is a fourth run that writes off the machine with nobody watching.

## Decision

the sync run is headless and auto-allowed, so the hook is the only fence: it holds Claude to exactly what the app decided to send, the way reply mode holds a reply to the person's text

## Consequences

Mode sync lets through ToolSearch for Artifact, read_db on the page's own paths, and write_db on the voyage's URL whose every op matches an entry in the sync file the app wrote (op, path, and the document file the app wrote, sent as file_path), except the summary of meta/page, which may be any text up to 600 characters. Any other inline data is refused, so Claude never retypes a row. Publish mode accepts the one capabilities declaration the app builds and no files. A run with hooks off is refused before it starts, as today.
