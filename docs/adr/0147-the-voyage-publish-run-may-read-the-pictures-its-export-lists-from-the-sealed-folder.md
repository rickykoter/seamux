# 0147. The voyage publish run may read the pictures its export lists from the sealed folder

Date: 2026-12-19

## Status

Accepted. Narrows ADR 0106's rule that no Claude session reads the sealed folder.

## Context

A voyage's export sends the scenario judge's screenshots with its page. Those pictures live in deep-plan's sealed folder, beside the scenarios, verdicts and judge transcripts. The publish is a headless `claude -p` the regatta app starts (voyage_app.rs `voyage_export`), and the Artifact tool sends only files Claude has read, so the run reads each picture first. The deep-plan gate refused every one of those reads, and the first real export from the installed app published nothing.

The owner chose an exception in the gate over the alternatives: copying the pictures out of the folder on Send, using only the copies `deep-plan proof` makes, or exporting without pictures.

## Decision

The gate lets through one kind of call into the sealed folder: a Read of a picture (png, jpg, gif, webp) whose real path a voyage's files.json lists, made by a run started with `VOYAGE_GUARD=publish` and a `VOYAGE_DIR` inside a `voyages` folder (lib/scenarios.mjs `voyagePicture`, checked in hooks/decide.mjs). Every other call into the folder stays refused, that run's included: Grep, Glob, Bash, any file that isn't a picture, a picture the map doesn't name, and a link dressed as a picture, since the check uses the real path.

## Consequences

A session that builds a plan still can't read its scenarios. The pictures a judge took can reach a page the owner asked to export, after the export ask has named them. The publish run's own guard (`seamux voyage guard`) already holds its reads to the hub page, its files map and the sources that map names, so the two hooks agree. These reads are not written to the access log, which records refusals and which the judge counts. Something that can write a voyage's files.json and start Claude with those two variables could read the folder's pictures, but not its text.
