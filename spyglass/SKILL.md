---
name: "spyglass"
description: "Inspects local video files and screen recordings deterministically without wasting vision tokens: probes duration and dimensions, renders one timestamped contact sheet to scan the whole clip, and extracts full-resolution frames only at the moments that matter. Uses ffmpeg/ffprobe when available and degrades automatically to native macOS AVFoundation with zero external dependencies. Use whenever the user attaches a video (such as 'Attached video: ...'), links a .mov/.mp4/.webm/.m4v/.mkv recording, or asks to inspect a screen recording, UI bug repro, animation glitch, or demo video."
---

# Spyglass

Scan the horizon first, then zoom in on the exact moment. One contact sheet costs roughly the same tokens as a single screenshot and shows the entire recording with timestamps, so you almost never need to extract dozens of full-resolution frames.

## Workflow

Run the bundled script with `python3`:

```bash
SPYGLASS="<this skill's directory>/scripts/spyglass.py"
```

### 1. Probe the clip

Get duration, resolution, frame rate, audio presence, and which backend is active (`ffmpeg`, `avfoundation`, or `fallback`):

```bash
python3 "$SPYGLASS" probe /path/to/recording.mov
```

### 2. Scan with one contact sheet

Generate a single tiled JPEG with `#index M:SS.s` timestamp badges and static-frame deduplication, then inspect it with your file-reading tool (`Read` / `read_file`):

```bash
python3 "$SPYGLASS" sheet /path/to/recording.mov
```

Useful flags:
- `--max-frames 16` (default 16, up to 64 for long clips)
- `--cols 4` (grid columns)
- `--tile-width 400` (pixels per tile)
- `--dedup 0.015` (frame-diff threshold; pass `0` to sample uniformly even during subtle animations)

The command prints JSON with `sheet_path` and a `frames` array mapping every tile `#index` to its `timestamp_s`. Read `sheet_path` first before extracting any individual frames.

### 3. Zoom in on specific moments

Once the contact sheet shows where the bug, transition, or state change happens, pull full-resolution frames (capped at 1568px on the long edge) only for those timestamps:

```bash
# Specific timestamps (seconds or M:SS.s)
python3 "$SPYGLASS" frame /path/to/recording.mov --at 2.4,5.1,11.8

# Or scrub a short window (e.g. a 1.5s animation or flicker)
python3 "$SPYGLASS" frame /path/to/recording.mov --from 3.0 --to 4.5 --count 5
```

Read only the returned frame paths you need to confirm text, layout, or transient glitches.

## Rules

1. **Always start with `sheet` before `frame`.** Do not dump every frame of a video into context.
2. **Never write ad-hoc ffmpeg pipelines first.** Use `spyglass.py` so backend selection, rotation metadata, deduplication, and token-safe sizing are handled deterministically.
3. **Respect backend degradation.** If `probe` or `sheet` returns `"backend": "fallback"` (`degraded: true`), report what was visible in the poster thumbnail and mention that installing `ffmpeg` (`brew install ffmpeg`) or Xcode Command Line Tools unlocks full frame slicing.
4. **Cite timestamps in your answer.** Reference the `M:SS.s` moments you inspected so the user can jump straight to them in the video preview.
