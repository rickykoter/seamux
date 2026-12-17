# spyglass

Deterministic, token-frugal video inspection for Claude Code.

When you drop or paste a video recording into Regatta chat (or point Claude at any `.mov`, `.mp4`, `.webm`, `.m4v`, or `.mkv` file), `spyglass` gives Claude a three-step workflow:

1. **`probe`** — read duration, dimensions (respecting rotation), fps, and audio presence.
2. **`sheet`** — build one timestamped contact sheet JPEG (deduplicating static frames) so Claude scans the whole recording in a single image read.
3. **`frame`** — extract full-resolution stills (capped at 1568px long edge) only at the exact timestamps or short window that matter.

## Zero hard dependencies on macOS

`spyglass` picks the best backend available on the machine automatically:

| Tier | Backend | Requirements | Capabilities |
|---|---|---|---|
| 1 | `ffmpeg` | `ffmpeg` + `ffprobe` on `PATH` | Scene-change detection, contact sheets, exact seeking |
| 2 | `avfoundation` | macOS built-in `swift` (AVFoundation + CoreGraphics) | Hardware-accelerated frame extraction, luma-diff dedup, timestamped contact sheets (compiled binary cached in `/tmp/seamux-spyglass`) |
| 3 | `fallback` | macOS built-in `mdls` + `qlmanage` | Metadata probe + single QuickLook poster thumbnail |

## Install

```
/plugin install spyglass --marketplace rickykoter/seamux
```

## Usage

```bash
python3 spyglass/scripts/spyglass.py probe /path/to/demo.mov
python3 spyglass/scripts/spyglass.py sheet /path/to/demo.mov --max-frames 16
python3 spyglass/scripts/spyglass.py frame /path/to/demo.mov --at 1.5,4.2
python3 spyglass/scripts/spyglass.py frame /path/to/demo.mov --from 2.0 --to 3.5 --count 4
```

## Testing

```bash
python3 spyglass/probe.py
```
