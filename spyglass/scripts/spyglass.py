#!/usr/bin/env python3
"""Spyglass: deterministic, token-frugal video inspection for Claude Code.

Backends (chosen automatically, or forced with --backend):
  1. ffmpeg        When `ffmpeg` and `ffprobe` are on PATH (scene detection,
                   mpdecimate, fast seeking, contact sheets).
  2. avfoundation  Native macOS AVFoundation + CoreGraphics via swift/swiftc
                   (zero external dependencies; compiled binary cached in /tmp).
  3. fallback      macOS `mdls` + `qlmanage` poster thumbnail if neither ffmpeg
                   nor swift is available.

Subcommands:
  probe <video>
  sheet <video> [--max-frames 16] [--cols 4] [--tile-width 400] [--dedup 0.015] [--out PATH]
  frame <video> (--at 1.5,4.2 | --from 2.0 --to 4.0 --count 4) [--max-edge 1568] [--out-dir DIR]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SWIFT_SRC = SCRIPT_DIR / "avframes.swift"
WORK_ROOT = Path(tempfile.gettempdir()) / "seamux-spyglass"


def die(msg: str, code: int = 1) -> None:
    print(f"spyglass: {msg}", file=sys.stderr)
    sys.exit(code)


def fmt_ts(seconds: float) -> str:
    tenths = round(max(0.0, float(seconds)) * 10)
    mins, rem_tenths = divmod(tenths, 600)
    return f"{mins}:{rem_tenths / 10.0:04.1f}"


def video_work_dir(video: Path) -> Path:
    st = video.stat()
    key = hashlib.sha256(f"{video.resolve()}:{st.st_size}:{st.st_mtime_ns}".encode()).hexdigest()[:12]
    d = WORK_ROOT / key
    d.mkdir(parents=True, exist_ok=True)
    return d


def detect_backend(requested: str = "auto") -> str:
    has_ffmpeg = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
    has_swift = sys.platform == "darwin" and bool(shutil.which("swiftc") or shutil.which("swift"))
    if requested != "auto":
        if requested == "ffmpeg" and not has_ffmpeg:
            die("requested --backend ffmpeg, but ffmpeg/ffprobe were not found on PATH")
        if requested == "avfoundation" and not has_swift:
            die("requested --backend avfoundation, but macOS swift was not found")
        return requested
    if has_ffmpeg:
        return "ffmpeg"
    if has_swift:
        return "avfoundation"
    return "fallback"


def run(cmd: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, text=True, capture_output=True, check=check)


# ---- Tier 1: ffmpeg + ffprobe ----

def _parse_fps(rate: str) -> float:
    if not rate or rate in ("0/0", "N/A"):
        return 0.0
    if "/" in rate:
        num, den = rate.split("/", 1)
        try:
            d = float(den)
            return round(float(num) / d, 2) if d > 0 else 0.0
        except ValueError:
            return 0.0
    try:
        return round(float(rate), 2)
    except ValueError:
        return 0.0


def ffmpeg_probe(video: Path) -> dict:
    p = run([
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(video),
    ], check=False)
    if p.returncode != 0:
        die(f"ffprobe failed: {p.stderr.strip()}")
    data = json.loads(p.stdout)
    streams = data.get("streams", [])
    v = next((s for s in streams if s.get("codec_type") == "video"), None)
    if not v:
        die(f"no video stream in {video}")
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    dur = float(data.get("format", {}).get("duration") or v.get("duration") or 0.0)
    w = int(v.get("width") or 0)
    h = int(v.get("height") or 0)
    # Respect 90/270-degree rotation metadata on phone recordings.
    rot = 0
    for sd in v.get("side_data_list") or []:
        if "rotation" in sd:
            rot = int(sd["rotation"])
    if abs(rot) % 180 == 90:
        w, h = h, w
    fps = _parse_fps(v.get("avg_frame_rate") or v.get("r_frame_rate") or "")
    return {
        "backend": "ffmpeg",
        "path": str(video),
        "duration_s": round(dur, 3),
        "width": w,
        "height": h,
        "fps": fps,
        "has_audio": has_audio,
        "size_bytes": video.stat().st_size,
    }


def ffmpeg_sheet(video: Path, out: Path, max_frames: int, cols: int, tile_w: int, dedup: float) -> dict:
    info = ffmpeg_probe(video)
    dur = info["duration_s"]
    if dur <= 0:
        die(f"invalid duration for {video}")
    safe_end = max(0.0, dur - 0.05)

    # Extract candidate timestamps (uniformly spaced) or scene-change timestamps
    # when dedup > 0, then tile them into one compact contact sheet.
    timestamps: list[float] = []
    if dedup > 0 and dur > 1.0:
        # Ask ffmpeg's scene detector for visual transitions; cap total tiles.
        scene_thresh = min(0.4, max(0.05, dedup * 10.0))
        p = run([
            "ffmpeg", "-hide_banner", "-i", str(video),
            "-vf", f"select='eq(n,0)+gt(scene,{scene_thresh:.3f})',showinfo",
            "-vsync", "vfr", "-f", "null", "-",
        ], check=False)
        for m in re.finditer(r"pts_time:([0-9.]+)", p.stderr):
            timestamps.append(float(m.group(1)))

    # If scene detection found too few frames (e.g. smooth scroll or subtle UI change),
    # fall back to deterministic uniform sampling across the clip.
    if len(timestamps) < min(3, max_frames):
        timestamps = [
            0.0 if max_frames == 1 else (i / (max_frames - 1)) * safe_end
            for i in range(max_frames)
        ]
    elif len(timestamps) > max_frames:
        picked = []
        for i in range(max_frames):
            idx = round(i * (len(timestamps) - 1) / max(1, max_frames - 1))
            picked.append(timestamps[min(idx, len(timestamps) - 1)])
        timestamps = picked

    tmp_dir = video_work_dir(video) / "tiles"
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)

    actual_cols = min(cols, len(timestamps))
    rows = math.ceil(len(timestamps) / actual_cols)

    tile_paths: list[Path] = []
    manifest = []
    for ts in timestamps:
        next_idx = len(tile_paths)
        tpath = tmp_dir / f"t-{next_idx:03d}.jpg"
        label = fmt_ts(ts)
        badge = f"#{next_idx + 1} {label}".replace(":", r"\:")
        vf_badge = (
            f"scale={tile_w}:-2,"
            f"drawtext=text='{badge}':x=6:y=6:fontsize=14:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=4"
        )
        p = run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-ss", f"{ts:.3f}", "-i", str(video), "-frames:v", "1",
            "-vf", vf_badge, "-q:v", "4", str(tpath),
        ], check=False)
        if p.returncode != 0 or not tpath.exists():
            # Retry without drawtext in case ffmpeg was built without libfreetype.
            tpath.unlink(missing_ok=True)
            p = run([
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-ss", f"{ts:.3f}", "-i", str(video), "-frames:v", "1",
                "-vf", f"scale={tile_w}:-2", "-q:v", "4", str(tpath),
            ], check=False)
        if p.returncode == 0 and tpath.exists():
            tile_paths.append(tpath)
            manifest.append({"index": len(tile_paths), "timestamp_s": round(ts, 2), "label": label})

    if not tile_paths:
        die(f"ffmpeg could not extract any frames from {video}")

    actual_cols = min(cols, len(tile_paths))
    rows = math.ceil(len(tile_paths) / actual_cols)
    out.parent.mkdir(parents=True, exist_ok=True)
    p = run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(tmp_dir / "t-%03d.jpg"),
        "-vf", f"tile={actual_cols}x{rows}:padding=4:margin=4:color=0x141417",
        "-frames:v", "1", "-q:v", "4", str(out),
    ], check=False)
    if p.returncode != 0 or not out.exists():
        die(f"ffmpeg tile failed: {p.stderr.strip()}")

    return {
        "backend": "ffmpeg",
        "video": str(video),
        "duration_s": dur,
        "sheet_path": str(out),
        "cols": actual_cols,
        "rows": rows,
        "frames": manifest,
    }


def ffmpeg_frame(video: Path, out_dir: Path, max_edge: int, timestamps: list[float]) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    dur = ffmpeg_probe(video)["duration_s"]
    safe_max = max(0.0, dur - 0.02) if dur > 0 else None
    frames = []
    vf = f"scale='min({max_edge},iw)':'min({max_edge},ih)':force_original_aspect_ratio=decrease"
    for idx, raw_ts in enumerate(timestamps, 1):
        ts = min(max(0.0, raw_ts), safe_max) if safe_max is not None else max(0.0, raw_ts)
        fpath = out_dir / f"frame-{idx:02d}-{ts:.2f}s.jpg"
        p = run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-ss", f"{ts:.3f}", "-i", str(video),
            "-frames:v", "1", "-vf", vf, "-q:v", "3", str(fpath),
        ], check=False)
        if p.returncode != 0 or not fpath.exists():
            die(f"ffmpeg failed at {ts}s: {p.stderr.strip()}")
        # Read resulting dimensions via ffprobe.
        dim = run([
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", str(fpath),
        ], check=False)
        w, h = 0, 0
        if dim.returncode == 0 and "x" in dim.stdout:
            parts = dim.stdout.strip().split("x")
            w, h = int(parts[0]), int(parts[1])
        frames.append({"timestamp_s": round(ts, 2), "path": str(fpath), "width": w, "height": h})
    return {"backend": "ffmpeg", "video": str(video), "frames": frames}


# ---- Tier 2: native macOS AVFoundation (avframes.swift) ----

def swift_env() -> dict[str, str]:
    cache = WORK_ROOT / "module-cache"
    cache.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["CLANG_MODULE_CACHE_PATH"] = str(cache)
    env["SWIFT_MODULECACHE_PATH"] = str(cache)
    return env


def swift_binary() -> list[str]:
    """Return a cached compiled avframes binary if swiftc succeeds, else `swift <src>`."""
    WORK_ROOT.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(SWIFT_SRC.read_bytes()).hexdigest()[:12]
    bin_path = WORK_ROOT / f"avframes-{digest}"
    if bin_path.exists() and os.access(bin_path, os.X_OK):
        return [str(bin_path)]
    cache = WORK_ROOT / "module-cache"
    cache.mkdir(parents=True, exist_ok=True)
    swiftc = shutil.which("swiftc")
    if swiftc:
        tmp_bin = WORK_ROOT / f"avframes-{digest}.{os.getpid()}"
        p = subprocess.run(
            [swiftc, "-O", "-module-cache-path", str(cache), str(SWIFT_SRC), "-o", str(tmp_bin)],
            text=True, capture_output=True, check=False, env=swift_env(),
        )
        if p.returncode == 0 and tmp_bin.exists():
            os.replace(tmp_bin, bin_path)
            return [str(bin_path)]
        tmp_bin.unlink(missing_ok=True)
    return ["swift", "-module-cache-path", str(cache), str(SWIFT_SRC)]


def avfoundation_run(subargs: list[str]) -> dict:
    cmd = swift_binary() + subargs
    p = subprocess.run(cmd, text=True, capture_output=True, check=False, env=swift_env())
    if p.returncode != 0:
        die(p.stderr.strip() or f"avframes failed with exit {p.returncode}")
    return json.loads(p.stdout)


# ---- Tier 3: mdls + qlmanage fallback ----

def fallback_probe(video: Path) -> dict:
    dur, w, h = 0.0, 0, 0
    if shutil.which("mdls"):
        p = run([
            "mdls", "-raw",
            "-name", "kMDItemDurationSeconds",
            "-name", "kMDItemPixelWidth",
            "-name", "kMDItemPixelHeight",
            str(video),
        ], check=False)
        if p.returncode == 0:
            vals = p.stdout.split("\0")
            if len(vals) >= 3:
                try:
                    dur = round(float(vals[0]), 3)
                except ValueError:
                    pass
                try:
                    w = int(float(vals[1]))
                    h = int(float(vals[2]))
                except ValueError:
                    pass
    return {
        "backend": "fallback",
        "degraded": True,
        "note": "Neither ffmpeg nor macOS swift was available; install ffmpeg (`brew install ffmpeg`) or Xcode Command Line Tools for frame slicing.",
        "path": str(video),
        "duration_s": dur,
        "width": w,
        "height": h,
        "fps": 0.0,
        "has_audio": False,
        "size_bytes": video.stat().st_size,
    }


def fallback_poster(video: Path, out_dir: Path, sheet_out: Path | None = None) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    if not shutil.which("qlmanage"):
        die("no video backend available (install ffmpeg or Xcode Command Line Tools)")
    p = run(["qlmanage", "-t", "-s", "1024", "-o", str(out_dir), str(video)], check=False)
    thumb = out_dir / f"{video.name}.png"
    if p.returncode != 0 or not thumb.exists():
        die("qlmanage could not generate a poster thumbnail; install ffmpeg (`brew install ffmpeg`)")
    if sheet_out is not None:
        sheet_out.parent.mkdir(parents=True, exist_ok=True)
        if sheet_out.suffix.lower() in (".jpg", ".jpeg") and shutil.which("sips"):
            conv = run(["sips", "-s", "format", "jpeg", str(thumb), "--out", str(sheet_out)], check=False)
            if conv.returncode != 0 or not sheet_out.exists():
                shutil.copy2(thumb, sheet_out)
        else:
            shutil.copy2(thumb, sheet_out)
        return {
            "backend": "fallback",
            "degraded": True,
            "note": "Only a single QuickLook poster thumbnail was extracted; install ffmpeg (`brew install ffmpeg`) or Xcode Command Line Tools for timestamped frames.",
            "video": str(video),
            "duration_s": fallback_probe(video)["duration_s"],
            "sheet_path": str(sheet_out),
            "cols": 1,
            "rows": 1,
            "frames": [{"index": 1, "timestamp_s": 0.0, "label": "0:00.0"}],
        }
    return {
        "backend": "fallback",
        "degraded": True,
        "note": "Only a single QuickLook poster thumbnail was extracted; install ffmpeg (`brew install ffmpeg`) or Xcode Command Line Tools for timestamped frames.",
        "video": str(video),
        "frames": [{"timestamp_s": 0.0, "path": str(thumb), "width": 0, "height": 0}],
    }


# ---- CLI ----

def parse_timestamps(at: str | None, start: float | None, end: float | None, count: int) -> list[float]:
    if at:
        out: list[float] = []
        for raw in at.split(","):
            raw = raw.strip()
            if not raw:
                continue
            if ":" in raw:
                parts = raw.split(":")
                if len(parts) == 2:
                    out.append(float(parts[0]) * 60.0 + float(parts[1]))
                elif len(parts) == 3:
                    out.append(float(parts[0]) * 3600.0 + float(parts[1]) * 60.0 + float(parts[2]))
                else:
                    die(f"invalid timestamp: {raw}")
            else:
                out.append(float(raw.rstrip("s")))
        if not out:
            die("--at needs at least one timestamp")
        return out
    if start is not None and end is not None:
        if end < start:
            die("--to must be >= --from")
        n = max(1, min(20, count))
        if n == 1:
            return [start]
        return [start + (end - start) * i / (n - 1) for i in range(n)]
    die("frame requires --at <t1,t2,...> or --from <t1> --to <t2>")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="spyglass", description="Deterministic, token-frugal video inspection.")
    ap.add_argument("--backend", choices=["auto", "ffmpeg", "avfoundation", "fallback"], default="auto")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_probe = sub.add_parser("probe", help="Inspect video duration, dimensions, fps, audio, and size.")
    p_probe.add_argument("video", type=Path)

    p_sheet = sub.add_parser("sheet", help="Build a single timestamped contact sheet JPEG for overview.")
    p_sheet.add_argument("video", type=Path)
    p_sheet.add_argument("--max-frames", type=int, default=16)
    p_sheet.add_argument("--cols", type=int, default=4)
    p_sheet.add_argument("--tile-width", type=int, default=400)
    p_sheet.add_argument("--dedup", type=float, default=0.015, help="Frame-diff threshold (0 disables dedup)")
    p_sheet.add_argument("--out", type=Path, default=None)

    p_frame = sub.add_parser("frame", help="Extract full-res JPEG frame(s) at exact timestamp(s).")
    p_frame.add_argument("video", type=Path)
    p_frame.add_argument("--at", type=str, default=None, help="Comma-separated timestamps in seconds or M:SS.s")
    p_frame.add_argument("--from", dest="start", type=float, default=None)
    p_frame.add_argument("--to", dest="end", type=float, default=None)
    p_frame.add_argument("--count", type=int, default=4)
    p_frame.add_argument("--max-edge", type=int, default=1568)
    p_frame.add_argument("--out-dir", type=Path, default=None)

    args = ap.parse_args(argv)
    video: Path = args.video.expanduser()
    if not video.is_file():
        die(f"file not found: {video}")

    backend = detect_backend(args.backend)

    if args.cmd == "probe":
        if backend == "ffmpeg":
            res = ffmpeg_probe(video)
        elif backend == "avfoundation":
            res = avfoundation_run(["probe", str(video)])
        else:
            res = fallback_probe(video)
    elif args.cmd == "sheet":
        out = args.out or (video_work_dir(video) / "sheet.jpg")
        out.parent.mkdir(parents=True, exist_ok=True)
        if backend == "ffmpeg":
            res = ffmpeg_sheet(video, out, args.max_frames, args.cols, args.tile_width, args.dedup)
        elif backend == "avfoundation":
            res = avfoundation_run([
                "sheet", str(video), str(out),
                str(args.max_frames), str(args.cols), str(args.tile_width), str(args.dedup),
            ])
        else:
            res = fallback_poster(video, video_work_dir(video), sheet_out=out)
    elif args.cmd == "frame":
        ts = parse_timestamps(args.at, args.start, args.end, args.count)
        out_dir = args.out_dir or (video_work_dir(video) / "frames")
        if backend == "ffmpeg":
            res = ffmpeg_frame(video, out_dir, args.max_edge, ts)
        elif backend == "avfoundation":
            res = avfoundation_run(["frame", str(video), str(out_dir), str(args.max_edge)] + [f"{t:.3f}" for t in ts])
        else:
            res = fallback_poster(video, out_dir)
    else:
        die(f"unknown command: {args.cmd}")

    print(json.dumps(res, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
