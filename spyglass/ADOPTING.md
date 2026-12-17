# Adopting spyglass

> In short: spyglass is one skill (`SKILL.md`), a Python driver (`scripts/spyglass.py`)
> and a native macOS AVFoundation helper (`scripts/avframes.swift`). It lets Claude
> inspect screen recordings and video files by rendering one timestamped contact sheet
> first, then pulling full-resolution stills only at the timestamps that matter. It
> needs Claude Code and `python3` on macOS, uses `ffmpeg` and `ffprobe` when they are
> on `PATH`, and degrades automatically to AVFoundation or QuickLook with no extra
> installs.

## If you are an agent sent here to adopt this

1. Read [README.md](README.md) and [SKILL.md](SKILL.md) before anything else.
2. Ask the person the questions below before you change anything.
3. Install from the checkout they will keep, never a git worktree.
4. Never push, publish or commit for them.
5. Keep a list of what you changed and say so at the end.

The whole-repo version of these rules is in
[Adopting regatta](../ADOPTING.md#for-an-agent-sent-to-adopt-regatta).

### Ask first

1. **Which backend do they expect to run?** On macOS with Xcode Command Line Tools,
   `avfoundation` works out of the box with no extra installs. On Linux, or on macOS
   when you want `ffmpeg` scene-change detection, install `ffmpeg` (which includes
   `ffprobe`). Ask before installing Homebrew packages.
2. **Whole regatta, or only spyglass?** Whole regatta means `./install.sh` (which
   includes spyglass by default, and pairs with the regatta app's video chips in chat).
   Only spyglass means the marketplace command in step 1 below.
3. **What kinds of recordings do they inspect?** Long screen recordings benefit from
   more contact-sheet tiles (`--max-frames 24` or `32`) and static-frame deduplication
   (the default `--dedup 0.015`). Short animation or flicker captures work better with
   uniform sampling (`--dedup 0`) and `--from ... --to ... --count`.
4. **Should spyglass fire automatically on any video path?** Its `description` fires
   whenever the user attaches a video (`Attached video: ...`) or links a `.mov`, `.mp4`,
   `.webm`, `.m4v` or `.mkv` file. If they want it only on explicit request, narrow the
   `description` in `SKILL.md` (see Make your own copy).

## Pick how much to take

| Level | What it means here | Effort | What you keep from upstream |
|---|---|---|---|
| Use it as it is | Install the plugin, drop or link a recording in chat | Minutes | Everything, including updates by `git pull` |
| Configure it for your repo | Tune default `--max-frames`, `--tile-width` or `--dedup` in `SKILL.md`, or install `ffmpeg` for scene-change detection | Minutes | Scripts stay upstream; `SKILL.md` is yours if edited |
| Fork it and change it | Edit `scripts/spyglass.py` or `scripts/avframes.swift` (custom tile layouts, OCR presets, audio transcription) | Half a day | Nothing automatic: you merge upstream changes by hand |
| Take only the idea | Copy `scripts/spyglass.py` and `scripts/avframes.swift` into your own skill or CLI | Minutes | Nothing |

## Use it as it is

1. Install. Pick one:

   ```sh
   # whole regatta, from the checkout you keep (README "Install")
   ./install.sh --dry-run && ./install.sh

   # only spyglass, from inside Claude Code
   /plugin install spyglass --marketplace rickykoter/seamux
   ```

   `install.sh` includes spyglass by default, and `--no-spyglass` skips it. To install
   only spyglass from a shell, run `claude plugin marketplace add <path or owner/repo>`
   followed by `claude plugin install spyglass@seamux`.
2. Start a new Claude Code session so the skill loads. Slash commands
   (`/reload-plugins`) are the person's to type.
3. Drop or paste a video into Regatta chat (which attaches it as a clickable video chip
   and sends `Attached video: /path/to/recording.mov`), or paste a local video path in
   any Claude Code session and ask Claude to inspect it.

Check it works:

```sh
claude plugin validate spyglass        # expect: Validation passed
python3 spyglass/probe.py              # expect: spyglass probe: 11 passed, 0 failed
```

On macOS, `probe.py` generates a 2-second synthetic `.mov` using `AVAssetWriter` and
exercises `probe`, `sheet` and `frame` end-to-end without requiring `ffmpeg` or
network access. On the first run with the `avfoundation` backend, `spyglass.py`
compiles `avframes.swift` once and caches the binary under `/tmp/seamux-spyglass/`.

## Fit it to your repo

There is no config file. Every knob is a CLI flag on `scripts/spyglass.py` or a rule
in `SKILL.md`.

| What | Where | Default | Change it when |
|---|---|---|---|
| Backend selection | `--backend auto\|ffmpeg\|avfoundation\|fallback` | `auto` (`ffmpeg` first, then `avfoundation`, then `fallback`) | You want to force native macOS AVFoundation or test fallback mode |
| Contact-sheet frame budget | `--max-frames` on `sheet` | `16` (capped at `64`) | Clips are several minutes long and need denser sampling |
| Grid layout | `--cols` and `--tile-width` on `sheet` | `4` columns, `400` px per tile | Wide ultrawide recordings need wider tiles to read UI text |
| Static-frame dedup | `--dedup` on `sheet` | `0.015` (mean luma diff) | A recording has a subtle spinner or cursor change you want kept (`--dedup 0`) |
| Zoomed frame resolution | `--max-edge` on `frame` | `1568` px (Claude's vision ceiling) | You need smaller files for bandwidth or higher resolution for tiny text |
| Cache location | `WORK_ROOT` in `scripts/spyglass.py` | `/tmp/seamux-spyglass` | Your environment uses a different temp directory |
| When the skill fires | `description` in `SKILL.md` frontmatter | Any attached or linked video recording | You want it only when asked by name |

### Example: inspect a bug recording from the shell

```sh
# 1. Check duration, dimensions, fps and active backend
python3 spyglass/scripts/spyglass.py probe ~/Desktop/bug-repro.mov

# 2. Build one timestamped contact sheet
python3 spyglass/scripts/spyglass.py sheet ~/Desktop/bug-repro.mov --max-frames 16

# 3. Pull full-resolution frames around a glitch at 0:04.2
python3 spyglass/scripts/spyglass.py frame ~/Desktop/bug-repro.mov --from 3.8 --to 4.6 --count 5
```

### Example: how Regatta chat pairs with spyglass

When you drag or paste a video file into Regatta chat, the app probes its duration and
dimensions with `ffprobe` (or macOS `mdls`) without reading the file into memory, shows
a clickable preview chip in the composer, and sends a single line:

```text
Attached video: /Users/you/Desktop/demo.mov (0:14, 1920x1080, 12.4 MB)
```

With spyglass installed, Claude sees that line, runs `sheet` to scan the clip in one
image read, and calls `frame` only on the moments that need a closer look.

## Make your own copy

If you fork spyglass into your own plugin or repo:

1. Copy `spyglass/` and update `name`, `homepage` and `repository` in
   `.claude-plugin/plugin.json`.
2. Keep `SKILL.md` within the authoring checks in `tools/skill_lint.py` (lowercase
   name, third-person description with no `<` or `>`, body under 500 lines and 20,000
   characters).
3. Run `python3 spyglass/probe.py` after any edit to `spyglass.py` or `avframes.swift`.
   Because `swift_binary()` hashes `avframes.swift`, edits automatically recompile and
   cache a new binary.

## Pitfalls

- **Linux without `ffmpeg`.** The `avfoundation` and `fallback` (`mdls` / `qlmanage`)
  tiers are macOS-only. On Linux, install `ffmpeg` (which provides `ffprobe`) so the
  `ffmpeg` tier is active.
- **First-run compile time on `avfoundation`.** The first call compiles `avframes.swift`
  with `swiftc -O` (a few seconds) and caches the binary in `/tmp/seamux-spyglass/`.
  Later calls reuse that binary and finish in milliseconds.
- **Sandboxed environments.** `spyglass.py` sets `CLANG_MODULE_CACHE_PATH` and
  `SWIFT_MODULECACHE_PATH` inside `/tmp/seamux-spyglass/module-cache` so `swiftc` does
  not fail on read-only system cache folders. Strict macOS sandboxes that block
  CoreMedia or VideoToolbox Mach services still need `ffmpeg` or unsandboxed execution
  for hardware decoding.
- **`ffmpeg` builds without `libfreetype`.** If `ffmpeg` lacks the `drawtext` filter,
  `spyglass.py` retries each tile without timestamp badges and still prints the full
  timestamp manifest in JSON.

## Related

- [spyglass README](README.md): quick reference and backend table
- [spyglass SKILL.md](SKILL.md): the instructions Claude follows
- [Adopting regatta](../ADOPTING.md): whole-repo adoption guide
