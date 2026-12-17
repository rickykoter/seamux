#!/usr/bin/env swift
// Native macOS video frame extractor and contact-sheet builder for spyglass.
// Zero external dependencies: uses AVFoundation, CoreGraphics, CoreText, and ImageIO.
//
// Usage:
//   avframes probe <video>
//   avframes sheet <video> <out.jpg> <max_frames> <cols> <tile_width> <dedup_threshold>
//   avframes frame <video> <out_dir> <max_edge> <ts1> [ts2 ...]

import AVFoundation
import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct ProbeOut: Codable {
    let backend: String
    let path: String
    let duration_s: Double
    let width: Int
    let height: Int
    let fps: Double
    let has_audio: Bool
    let size_bytes: Int64
}

struct SheetFrame: Codable {
    let index: Int
    let timestamp_s: Double
    let label: String
}

struct SheetOut: Codable {
    let backend: String
    let video: String
    let duration_s: Double
    let sheet_path: String
    let cols: Int
    let rows: Int
    let frames: [SheetFrame]
}

struct ExtractedFrame: Codable {
    let timestamp_s: Double
    let path: String
    let width: Int
    let height: Int
}

struct FramesOut: Codable {
    let backend: String
    let video: String
    let frames: [ExtractedFrame]
}

func fail(_ msg: String) -> Never {
    fputs("avframes: \(msg)\n", stderr)
    exit(1)
}

func emitJSON<T: Encodable>(_ value: T) {
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .sortedKeys]
    guard let data = try? enc.encode(value), let str = String(data: data, encoding: .utf8) else {
        fail("failed to encode JSON")
    }
    print(str)
}

func formatTimestamp(_ seconds: Double) -> String {
    let tenths = Int((max(0.0, seconds) * 10.0).rounded())
    let mins = tenths / 600
    let rem = Double(tenths % 600) / 10.0
    return String(format: "%d:%04.1f", mins, rem)
}

func fileSize(_ path: String) -> Int64 {
    let attrs = try? FileManager.default.attributesOfItem(atPath: path)
    return (attrs?[.size] as? NSNumber)?.int64Value ?? 0
}

func orientedSize(_ track: AVAssetTrack) -> (Int, Int) {
    let transformed = track.naturalSize.applying(track.preferredTransform)
    return (Int(abs(transformed.width).rounded()), Int(abs(transformed.height).rounded()))
}

func writeJPEG(_ image: CGImage, to path: String, quality: Double = 0.82) -> Bool {
    let url = URL(fileURLWithPath: path) as CFURL
    guard let dest = CGImageDestinationCreateWithURL(url, UTType.jpeg.identifier as CFString, 1, nil) else {
        return false
    }
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
    CGImageDestinationAddImage(dest, image, opts as CFDictionary)
    return CGImageDestinationFinalize(dest)
}

/// Downsample a CGImage into a tiny 32x18 grayscale buffer for fast frame-diff dedup.
func lumaThumb(_ img: CGImage) -> [UInt8] {
    let w = 32
    let h = 18
    var buf = [UInt8](repeating: 0, count: w * h)
    let cs = CGColorSpaceCreateDeviceGray()
    guard let ctx = CGContext(
        data: &buf,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) else {
        return buf
    }
    ctx.interpolationQuality = .low
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    return buf
}

func meanAbsDiff(_ a: [UInt8], _ b: [UInt8]) -> Double {
    guard a.count == b.count, !a.isEmpty else { return 1.0 }
    var sum: Int = 0
    for i in 0..<a.count {
        sum += abs(Int(a[i]) - Int(b[i]))
    }
    return Double(sum) / (Double(a.count) * 255.0)
}

func drawBadge(in ctx: CGContext, text: String, x: CGFloat, y: CGFloat) {
    let font = CTFontCreateWithName("Menlo-Bold" as CFString, 13, nil)
    let attrs: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: 1, green: 1, blue: 1, alpha: 1),
    ]
    let attrStr = NSAttributedString(string: text, attributes: attrs)
    let line = CTLineCreateWithAttributedString(attrStr)
    let bounds = CTLineGetBoundsWithOptions(line, [])
    let padX: CGFloat = 6
    let padY: CGFloat = 3
    let boxW = ceil(bounds.width) + padX * 2
    let boxH = ceil(bounds.height) + padY * 2

    ctx.saveGState()
    ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 0.72))
    let rect = CGRect(x: x + 6, y: y + 6, width: boxW, height: boxH)
    ctx.fill(rect)
    ctx.textMatrix = .identity
    ctx.textPosition = CGPoint(x: rect.minX + padX, y: rect.minY + padY - bounds.origin.y)
    CTLineDraw(line, ctx)
    ctx.restoreGState()
}

func makeGenerator(_ asset: AVURLAsset, maxEdge: Int) -> AVAssetImageGenerator {
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.requestedTimeToleranceBefore = .zero
    gen.requestedTimeToleranceAfter = .zero
    if maxEdge > 0 {
        gen.maximumSize = CGSize(width: maxEdge, height: maxEdge)
    }
    return gen
}

func copyFrame(_ gen: AVAssetImageGenerator, at seconds: Double) -> CGImage? {
    let time = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
    if let img = try? gen.copyCGImage(at: time, actualTime: nil) {
        return img
    }
    // Some codecs refuse zero-tolerance seek near the very end; relax tolerance once.
    let relaxed = AVAssetImageGenerator(asset: gen.asset)
    relaxed.appliesPreferredTrackTransform = true
    relaxed.maximumSize = gen.maximumSize
    return try? relaxed.copyCGImage(at: time, actualTime: nil)
}

func cmdProbe(_ videoPath: String) {
    let url = URL(fileURLWithPath: videoPath)
    let asset = AVURLAsset(url: url)
    let duration = CMTimeGetSeconds(asset.duration)
    guard duration.isFinite, duration >= 0 else {
        fail("could not read duration for \(videoPath)")
    }
    let videoTracks = asset.tracks(withMediaType: .video)
    guard let vt = videoTracks.first else {
        fail("no video track in \(videoPath)")
    }
    let (w, h) = orientedSize(vt)
    let fps = Double(vt.nominalFrameRate)
    let hasAudio = !asset.tracks(withMediaType: .audio).isEmpty
    emitJSON(ProbeOut(
        backend: "avfoundation",
        path: videoPath,
        duration_s: (duration * 1000).rounded() / 1000,
        width: w,
        height: h,
        fps: (fps * 100).rounded() / 100,
        has_audio: hasAudio,
        size_bytes: fileSize(videoPath)
    ))
}

func cmdSheet(_ args: [String]) {
    guard args.count >= 6 else {
        fail("sheet requires <video> <out.jpg> <max_frames> <cols> <tile_width> <dedup_threshold>")
    }
    let videoPath = args[0]
    let outPath = args[1]
    let maxFrames = max(1, min(64, Int(args[2]) ?? 16))
    let cols = max(1, min(8, Int(args[3]) ?? 4))
    let tileW = max(120, min(800, Int(args[4]) ?? 400))
    let dedup = max(0.0, Double(args[5]) ?? 0.015)

    let asset = AVURLAsset(url: URL(fileURLWithPath: videoPath))
    let duration = CMTimeGetSeconds(asset.duration)
    guard duration.isFinite, duration > 0 else {
        fail("invalid duration for \(videoPath)")
    }
    guard let vt = asset.tracks(withMediaType: .video).first else {
        fail("no video track in \(videoPath)")
    }
    let (natW, natH) = orientedSize(vt)
    let aspect = natW > 0 ? Double(natH) / Double(natW) : 9.0 / 16.0
    let tileH = max(68, Int((Double(tileW) * aspect).rounded()))

    // Oversample candidates (up to 3x maxFrames, capped at 72) so static
    // stretches can be deduplicated while still keeping visual transitions.
    let candCount = dedup > 0 ? min(72, max(maxFrames, maxFrames * 3)) : maxFrames
    let safeEnd = max(0.0, duration - 0.05)
    let gen = makeGenerator(asset, maxEdge: tileW * 2)

    var kept: [(Double, CGImage, [UInt8])] = []
    for i in 0..<candCount {
        let frac = candCount == 1 ? 0.0 : Double(i) / Double(candCount - 1)
        let ts = frac * safeEnd
        guard let img = copyFrame(gen, at: ts) else { continue }
        let thumb = lumaThumb(img)
        if let last = kept.last, dedup > 0, meanAbsDiff(last.2, thumb) < dedup {
            continue
        }
        kept.append((ts, img, thumb))
    }

    // If dedup left more than maxFrames, downsample evenly across kept frames
    // while always preserving first and last.
    var picked: [(Double, CGImage)] = []
    if kept.count <= maxFrames {
        picked = kept.map { ($0.0, $0.1) }
    } else {
        for i in 0..<maxFrames {
            let idx = Int((Double(i) * Double(kept.count - 1) / Double(max(1, maxFrames - 1))).rounded())
            let item = kept[min(idx, kept.count - 1)]
            picked.append((item.0, item.1))
        }
    }
    guard !picked.isEmpty else {
        fail("could not extract any frames from \(videoPath)")
    }

    let actualCols = min(cols, picked.count)
    let rows = (picked.count + actualCols - 1) / actualCols
    let pad = 4
    let sheetW = actualCols * tileW + (actualCols + 1) * pad
    let sheetH = rows * tileH + (rows + 1) * pad

    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: sheetW,
        height: sheetH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        fail("could not create CGContext")
    }
    ctx.setFillColor(CGColor(red: 0.08, green: 0.08, blue: 0.09, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: sheetW, height: sheetH))
    ctx.interpolationQuality = .high

    var manifest: [SheetFrame] = []
    for (idx, (ts, img)) in picked.enumerated() {
        let col = idx % actualCols
        let row = idx / actualCols
        let x = CGFloat(pad + col * (tileW + pad))
        // CoreGraphics origin is bottom-left; draw row 0 at the top.
        let y = CGFloat(sheetH - pad - (row + 1) * tileH - row * pad)
        ctx.draw(img, in: CGRect(x: x, y: y, width: CGFloat(tileW), height: CGFloat(tileH)))
        let label = formatTimestamp(ts)
        drawBadge(in: ctx, text: "#\(idx + 1) \(label)", x: x, y: y)
        manifest.append(SheetFrame(index: idx + 1, timestamp_s: (ts * 100).rounded() / 100, label: label))
    }

    guard let outImg = ctx.makeImage(), writeJPEG(outImg, to: outPath, quality: 0.82) else {
        fail("could not write contact sheet to \(outPath)")
    }

    emitJSON(SheetOut(
        backend: "avfoundation",
        video: videoPath,
        duration_s: (duration * 1000).rounded() / 1000,
        sheet_path: outPath,
        cols: actualCols,
        rows: rows,
        frames: manifest
    ))
}

func cmdFrame(_ args: [String]) {
    guard args.count >= 4 else {
        fail("frame requires <video> <out_dir> <max_edge> <ts1> [ts2 ...]")
    }
    let videoPath = args[0]
    let outDir = args[1]
    let maxEdge = max(256, min(2048, Int(args[2]) ?? 1568))
    let timestamps = args[3...].compactMap { Double($0) }
    guard !timestamps.isEmpty else {
        fail("no valid timestamps given")
    }

    try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
    let asset = AVURLAsset(url: URL(fileURLWithPath: videoPath))
    let duration = CMTimeGetSeconds(asset.duration)
    let safeMax = duration.isFinite && duration > 0 ? max(0.0, duration - 0.02) : 0.0
    let gen = makeGenerator(asset, maxEdge: maxEdge)

    var out: [ExtractedFrame] = []
    for (idx, rawTs) in timestamps.enumerated() {
        let ts = duration.isFinite && duration > 0 ? min(max(0.0, rawTs), safeMax) : max(0.0, rawTs)
        guard let img = copyFrame(gen, at: ts) else {
            fail("could not extract frame at \(ts)s")
        }
        let fname = String(format: "frame-%02d-%.2fs.jpg", idx + 1, ts)
        let fpath = (outDir as NSString).appendingPathComponent(fname)
        guard writeJPEG(img, to: fpath, quality: 0.88) else {
            fail("could not write \(fpath)")
        }
        out.append(ExtractedFrame(
            timestamp_s: (ts * 100).rounded() / 100,
            path: fpath,
            width: img.width,
            height: img.height
        ))
    }

    emitJSON(FramesOut(backend: "avfoundation", video: videoPath, frames: out))
}

let argv = Array(CommandLine.arguments.dropFirst())
guard let sub = argv.first else {
    fail("usage: avframes <probe|sheet|frame> ...")
}
let rest = Array(argv.dropFirst())
switch sub {
case "probe":
    guard let v = rest.first else { fail("probe requires <video>") }
    cmdProbe(v)
case "sheet":
    cmdSheet(rest)
case "frame":
    cmdFrame(rest)
default:
    fail("unknown command: \(sub)")
}
