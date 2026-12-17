#!/usr/bin/env python3
"""Self-contained probe for spyglass: tests CLI helpers, generates a tiny real
.mov clip natively via macOS AVAssetWriter, and verifies probe, sheet, and frame
end-to-end without requiring ffmpeg or network access."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SCRIPT = ROOT / "scripts" / "spyglass.py"

sys.path.insert(0, str(ROOT / "scripts"))
import spyglass  # noqa: E402

PASS = 0
FAIL = 0


def ok(name: str, cond: bool, extra: object = None) -> None:
    global PASS, FAIL
    if cond:
        PASS += 1
    else:
        FAIL += 1
        msg = f"  FAIL {name}"
        if extra is not None:
            msg += f"  :: {extra!r}"
        print(msg)


# ---- Pure helper tests ----
ok("fmt_ts formats seconds and minutes", spyglass.fmt_ts(0) == "0:00.0" and spyglass.fmt_ts(65.4) == "1:05.4" and spyglass.fmt_ts(59.96) == "1:00.0")
ok("parse_timestamps handles seconds and M:SS.s", spyglass.parse_timestamps("1.5, 0:04.2, 10s", None, None, 4) == [1.5, 4.2, 10.0])
ok("parse_timestamps handles --from/--to/--count", spyglass.parse_timestamps(None, 2.0, 5.0, 4) == [2.0, 3.0, 4.0, 5.0])
ok("_parse_fps handles fractions", spyglass._parse_fps("30000/1001") == 29.97 and spyglass._parse_fps("60/1") == 60.0 and spyglass._parse_fps("0/0") == 0.0)


# ---- End-to-end test on macOS using a synthetic 2-second .mov ----
MAKE_MOV_SWIFT = r"""
import AVFoundation
import CoreGraphics
import CoreVideo
import Foundation

let outPath = CommandLine.arguments[1]
let url = URL(fileURLWithPath: outPath)
try? FileManager.default.removeItem(at: url)

let w = 320, h = 180
let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
let settings: [String: Any] = [
    AVVideoCodecKey: AVVideoCodecType.jpeg,
    AVVideoWidthKey: w,
    AVVideoHeightKey: h,
]
let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
let adaptor = AVAssetWriterInputPixelBufferAdaptor(
    assetWriterInput: input,
    sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: w,
        kCVPixelBufferHeightKey as String: h,
    ]
)
writer.add(input)
writer.startWriting()
writer.startSession(atSourceTime: .zero)

// 2 seconds at 10 fps = 20 frames, switching color halfway so dedup keeps >= 2 frames.
let colors: [(UInt8, UInt8, UInt8)] = [(20, 80, 220), (220, 60, 40), (40, 200, 90)]
for i in 0..<20 {
    while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.005) }
    var pb: CVPixelBuffer?
    CVPixelBufferCreate(kCFAllocatorDefault, w, h, kCVPixelFormatType_32BGRA, nil, &pb)
    let buf = pb!
    CVPixelBufferLockBaseAddress(buf, [])
    let base = CVPixelBufferGetBaseAddress(buf)!.assumingMemoryBound(to: UInt8.self)
    let bpr = CVPixelBufferGetBytesPerRow(buf)
    let c = colors[min(i / 7, colors.count - 1)]
    for y in 0..<h {
        let row = base + y * bpr
        for x in 0..<w {
            row[x * 4 + 0] = c.2
            row[x * 4 + 1] = c.1
            row[x * 4 + 2] = c.0
            row[x * 4 + 3] = 255
        }
    }
    CVPixelBufferUnlockBaseAddress(buf, [])
    adaptor.append(buf, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: 10))
}
input.markAsFinished()
let sem = DispatchSemaphore(value: 0)
writer.finishWriting { sem.signal() }
sem.wait()
if writer.status != .completed {
    fputs("writer failed: \(String(describing: writer.error))\n", stderr)
    exit(1)
}
"""

if sys.platform == "darwin" and shutil.which("swift"):
    tmp = Path(tempfile.mkdtemp(prefix="spyglass-probe-"))
    try:
        gen_swift = tmp / "make_mov.swift"
        gen_swift.write_text(MAKE_MOV_SWIFT)
        mov = tmp / "sample.mov"
        cache = tmp / "module-cache"
        cache.mkdir(parents=True, exist_ok=True)
        env = os.environ.copy()
        env["CLANG_MODULE_CACHE_PATH"] = str(cache)
        env["SWIFT_MODULECACHE_PATH"] = str(cache)
        mk = subprocess.run(["swift", "-module-cache-path", str(cache), str(gen_swift), str(mov)], text=True, capture_output=True, env=env)
        ok("synthetic .mov generated", mk.returncode == 0 and mov.is_file(), mk.stderr)
        if mk.returncode == 0 and mov.is_file():
            p = subprocess.run([sys.executable, str(SCRIPT), "probe", str(mov)], text=True, capture_output=True)
            ok("probe exits 0", p.returncode == 0, p.stderr)
            if p.returncode == 0:
                info = json.loads(p.stdout)
                ok("probe reports 320x180 and ~2s duration", info["width"] == 320 and info["height"] == 180 and 1.5 <= info["duration_s"] <= 2.5, info)

            sheet_out = tmp / "sheet.jpg"
            s = subprocess.run([sys.executable, str(SCRIPT), "sheet", str(mov), "--max-frames", "6", "--cols", "3", "--out", str(sheet_out)], text=True, capture_output=True)
            ok("sheet exits 0 and writes JPEG", s.returncode == 0 and sheet_out.is_file() and sheet_out.read_bytes().startswith(b"\xff\xd8\xff"), s.stderr)
            if s.returncode == 0:
                sdata = json.loads(s.stdout)
                ok("sheet manifest has deduplicated frames with timestamps", len(sdata["frames"]) >= 2 and sdata["sheet_path"] == str(sheet_out), sdata)

            frames_dir = tmp / "frames"
            f = subprocess.run([sys.executable, str(SCRIPT), "frame", str(mov), "--at", "0.1,1.5", "--out-dir", str(frames_dir)], text=True, capture_output=True)
            ok("frame exits 0", f.returncode == 0, f.stderr)
            if f.returncode == 0:
                fdata = json.loads(f.stdout)
                ok("frame returns 2 valid JPEGs", len(fdata["frames"]) == 2 and all(Path(fr["path"]).read_bytes().startswith(b"\xff\xd8\xff") for fr in fdata["frames"]), fdata)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

print(f"spyglass probe: {PASS} passed, {FAIL} failed")
sys.exit(1 if FAIL else 0)
