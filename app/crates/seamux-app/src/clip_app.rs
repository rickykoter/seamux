//! A paste into a native pane, read from the Mac pasteboard itself.
//!
//! Claude Code reads an image off the clipboard on Ctrl-V with AppleScript's
//! `«class PNGf»`, which takes whatever PNG is there: for a file copied in
//! Finder that is the file's icon, and an app that offers only TIFF (or a
//! picture the webview offers in its own form) comes back blank. So the pane
//! never leaves it to Claude: files on the pasteboard paste as their paths,
//! and an image is written to a PNG file whose path is pasted. Claude Code
//! takes a pasted path to an image as an attachment, as it does a drop.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, SystemTime};

use base64::Engine;
use serde::Serialize;

/// What the pasteboard holds, as the pane should paste it.
#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Clip {
    /// Files copied in Finder (or another app that copies files): their paths.
    Files { paths: Vec<String> },
    /// An image with no file behind it, written to `path`.
    Image { path: String },
    /// Text: the pane pastes it as any terminal does.
    Text { text: String },
    Empty,
}

/// Where pasted images are written, and how long they stay.
fn paste_dir() -> PathBuf {
    std::env::temp_dir().join("seamux-paste")
}
const KEEP: Duration = Duration::from_secs(24 * 3600);

/// Images pasted more than a day ago: Claude has long since read them.
fn sweep(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    for e in rd.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| now.duration_since(t).ok()).is_some_and(|d| d > KEEP);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// A file:// URL as the local path it names (percent-decoded), else None.
pub fn file_url_path(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    if !rest.starts_with('/') {
        return None;
    }
    let b = rest.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    let p = String::from_utf8(out).ok()?;
    // A folder's URL ends in a slash; its path does not need one.
    Some(if p.len() > 1 { p.trim_end_matches('/').to_string() } else { p })
}

/// Whether `url` is a file reference URL (`file:///.file/id=…`), which names
/// a file by its volume and inode, not its path. Finder copies these.
pub fn is_file_reference(url: &str) -> bool {
    url.strip_prefix("file://").map(|r| r.strip_prefix("localhost").unwrap_or(r)).is_some_and(|r| r.starts_with("/.file/id="))
}

/// A file URL off the pasteboard as the path it names. A file reference
/// URL is resolved by Foundation to the file's path now (None if the file
/// is gone); any other file URL is decoded as written.
#[cfg(target_os = "macos")]
fn local_path(url: &str) -> Option<String> {
    if !is_file_reference(url) {
        return file_url_path(url);
    }
    use objc2_foundation::{NSString, NSURL};
    let u = NSURL::URLWithString(&NSString::from_str(url))?;
    let p = u.filePathURL()?.path()?.to_string();
    p.starts_with('/').then_some(p)
}

/// A new file name for a pasted image, unique across concurrent calls.
static NEXT_TEMP: AtomicU32 = AtomicU32::new(1);

fn image_name(n: u32) -> String {
    let ms = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let seq = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
    format!("pasted-{ms}-{}-{n}-{seq}.png", std::process::id())
}

/// TIFF bytes as PNG bytes, by sips (every Mac has it).
fn tiff_to_png(tiff: &[u8], dir: &Path) -> Result<Vec<u8>, String> {
    let src = dir.join(format!(".{}.tiff", image_name(0)));
    let dst = src.with_extension("png");
    std::fs::write(&src, tiff).map_err(|e| e.to_string())?;
    let st = std::process::Command::new("/usr/bin/sips")
        .args(["-s", "format", "png"])
        .arg(&src)
        .arg("--out")
        .arg(&dst)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    let _ = std::fs::remove_file(&src);
    let out = std::fs::read(&dst).map_err(|e| e.to_string());
    let _ = std::fs::remove_file(&dst);
    match st {
        Ok(s) if s.success() => out,
        Ok(s) => Err(format!("sips exited {s}")),
        Err(e) => Err(e.to_string()),
    }
}

/// What the pasteboard holds now. For a terminal (`prefer_image = false`),
/// files come first (Finder puts their icon and name on too), then text
/// (a spreadsheet's cells come with a picture of themselves), then an image.
/// For chat image pastes (`prefer_image = true`), files still come first, then
/// PNG/TIFF image data before plain text (so Copy Image from a browser or
/// Slack attaches the image rather than its URL/alt text).
#[cfg(target_os = "macos")]
fn read(prefer_image: bool) -> Result<Clip, String> {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypePNG, NSPasteboardTypeString, NSPasteboardTypeTIFF};

    let pb = NSPasteboard::generalPasteboard();
    let mut paths = Vec::new();
    if let Some(items) = pb.pasteboardItems() {
        for item in items.iter() {
            if let Some(u) = item.stringForType(unsafe { NSPasteboardTypeFileURL }) {
                if let Some(p) = local_path(&u.to_string()) {
                    paths.push(p);
                }
            }
        }
    }
    if !paths.is_empty() {
        return Ok(Clip::Files { paths });
    }
    if !prefer_image {
        if let Some(s) = pb.stringForType(unsafe { NSPasteboardTypeString }) {
            let text = s.to_string();
            if !text.is_empty() {
                return Ok(Clip::Text { text });
            }
        }
    }
    let png = pb.dataForType(unsafe { NSPasteboardTypePNG }).map(|d| d.to_vec());
    let tiff = if png.is_none() { pb.dataForType(unsafe { NSPasteboardTypeTIFF }).map(|d| d.to_vec()) } else { None };
    if png.is_none() && tiff.is_none() {
        if prefer_image {
            if let Some(s) = pb.stringForType(unsafe { NSPasteboardTypeString }) {
                let text = s.to_string();
                if !text.is_empty() {
                    return Ok(Clip::Text { text });
                }
            }
        }
        return Ok(Clip::Empty);
    }
    let dir = paste_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    sweep(&dir);
    let bytes = match (png, tiff) {
        (Some(p), _) => p,
        (None, Some(t)) => tiff_to_png(&t, &dir)?,
        (None, None) => unreachable!(),
    };
    if bytes.is_empty() {
        return Ok(Clip::Empty);
    }
    let path = dir.join(image_name(1));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(Clip::Image { path: path.to_string_lossy().into_owned() })
}

#[cfg(not(target_os = "macos"))]
fn read(_prefer_image: bool) -> Result<Clip, String> {
    Ok(Clip::Empty)
}

/// The pasteboard, as a native pane or chat composer should paste it (see Clip).
#[seamux_ipc::command]
pub async fn clip_read(prefer_image: Option<bool>) -> Result<Clip, String> {
    let pref = prefer_image.unwrap_or(false);
    // AppKit's pasteboard is safe off the main thread for reading.
    seamux_ipc::async_runtime::spawn_blocking(move || read(pref)).await.map_err(|e| e.to_string())?
}

/// Largest decoded image Claude accepts (matches crew_core::chat::turns::IMAGE_MAX).
const CHAT_IMAGE_MAX: usize = crew_core::chat::turns::IMAGE_MAX;
/// Cap raw file reads so dropping a huge non-image file cannot OOM the app.
const RAW_FILE_MAX: u64 = 50 * 1024 * 1024;

/// One file read for the chat composer: either a ready-to-send base64 image,
/// a local video path reference, or why it was skipped.
#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ReadImage {
    Image { name: String, media_type: String, size: usize, data: String },
    Video { name: String, path: String, size: u64, duration_s: Option<f64>, width: Option<u32>, height: Option<u32> },
    Error { name: String, error: String },
}

/// Sniff the four image formats Claude takes directly from magic bytes.
pub fn sniff_image(h: &[u8]) -> Option<&'static str> {
    if h.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if h.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if h.starts_with(b"GIF8") {
        Some("image/gif")
    } else if h.len() >= 12 && &h[..4] == b"RIFF" && &h[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn file_ext(path: &Path) -> String {
    path.extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()).unwrap_or_default()
}

pub fn is_video_ext(ext: &str) -> bool {
    matches!(ext, "mp4" | "mov" | "m4v" | "webm" | "mkv" | "avi" | "wmv" | "flv" | "ogv")
}

/// Formats macOS's `sips` can turn into a PNG for Claude (HEIC, TIFF, BMP, etc.).
pub fn is_convertible_image(h: &[u8], ext: &str) -> bool {
    let magic = h.starts_with(&[0x49, 0x49, 0x2A, 0x00])
        || h.starts_with(&[0x4D, 0x4D, 0x00, 0x2A])
        || h.starts_with(b"BM")
        || (h.len() >= 12
            && &h[4..8] == b"ftyp"
            && matches!(&h[8..12], b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1" | b"avif" | b"avis"));
    magic || matches!(ext, "tiff" | "tif" | "heic" | "heif" | "avif" | "bmp" | "ico" | "icns" | "jp2" | "psd" | "tga")
}

#[cfg(target_os = "macos")]
fn sips_convert(src: &Path, dir: &Path, args: &[&str], out_ext: &str) -> Result<Vec<u8>, String> {
    let dst = dir.join(format!(".{}.{out_ext}", image_name(2)));
    let st = std::process::Command::new("/usr/bin/sips")
        .args(args)
        .arg(src)
        .arg("--out")
        .arg(&dst)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    let out = std::fs::read(&dst).map_err(|e| e.to_string());
    let _ = std::fs::remove_file(&dst);
    match st {
        Ok(s) if s.success() => out,
        Ok(s) => Err(format!("sips exited {s}")),
        Err(e) => Err(e.to_string()),
    }
}

/// Downscale/recompress an oversized image (such as a 5K Retina screenshot)
/// so it fits under Claude's 5 MB limit while staying crisp for vision.
#[cfg(target_os = "macos")]
fn shrink_image(bytes: &[u8], src_ext: &str, dir: &Path) -> Option<(&'static str, Vec<u8>)> {
    let ext = if src_ext.is_empty() { "img" } else { src_ext };
    let src = dir.join(format!(".{}.{ext}", image_name(3)));
    if std::fs::write(&src, bytes).is_err() {
        return None;
    }
    let tries: &[(&[&str], &str, &str)] = &[
        (&["-Z", "2048", "-s", "format", "png"], "png", "image/png"),
        (&["-Z", "2048", "-s", "format", "jpeg", "-s", "formatOptions", "85"], "jpg", "image/jpeg"),
        (&["-Z", "1568", "-s", "format", "jpeg", "-s", "formatOptions", "75"], "jpg", "image/jpeg"),
    ];
    let mut found = None;
    for (args, out_ext, mt) in tries {
        if let Ok(out) = sips_convert(&src, dir, args, out_ext) {
            if !out.is_empty() && out.len() <= CHAT_IMAGE_MAX && sniff_image(&out) == Some(*mt) {
                found = Some((*mt, out));
                break;
            }
        }
    }
    let _ = std::fs::remove_file(&src);
    found
}

/// Best-effort video metadata (duration, width, height): tries `ffprobe` when
/// installed, then macOS `/usr/bin/mdls` (Spotlight metadata, zero decoding).
fn probe_video_meta(path: &Path) -> (Option<f64>, Option<u32>, Option<u32>) {
    if let Ok(out) = std::process::Command::new("ffprobe")
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .output()
    {
        if out.status.success() {
            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                let dur = v.pointer("/format/duration").and_then(|d| d.as_str()).and_then(|s| s.parse::<f64>().ok()).filter(|d| d.is_finite() && *d > 0.0);
                let vs = v.get("streams").and_then(|s| s.as_array()).and_then(|a| a.iter().find(|s| s.get("codec_type").and_then(|c| c.as_str()) == Some("video")));
                let w = vs.and_then(|s| s.get("width")).and_then(|n| n.as_u64()).map(|n| n as u32);
                let h = vs.and_then(|s| s.get("height")).and_then(|n| n.as_u64()).map(|n| n as u32);
                if dur.is_some() || w.is_some() {
                    return (dur, w, h);
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("/usr/bin/mdls")
            .args(["-raw", "-name", "kMDItemDurationSeconds", "-name", "kMDItemPixelWidth", "-name", "kMDItemPixelHeight"])
            .arg(path)
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout);
                let mut parts = s.split('\0');
                let dur = parts.next().and_then(|x| x.parse::<f64>().ok()).filter(|d| d.is_finite() && *d > 0.0);
                let w = parts.next().and_then(|x| x.parse::<f64>().ok()).filter(|n| *n > 0.0).map(|n| n as u32);
                let h = parts.next().and_then(|x| x.parse::<f64>().ok()).filter(|n| *n > 0.0).map(|n| n as u32);
                return (dur, w, h);
            }
        }
    }
    (None, None, None)
}

/// Read one local file as a chat image attachment.
pub fn read_image_file(path: &Path) -> ReadImage {
    let name = path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string_lossy().into_owned());
    let err = |msg: String| ReadImage::Error { name: name.clone(), error: msg };
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) => return err(format!("couldn't read file: {e}")),
    };
    if meta.is_dir() {
        return err("folders can't be attached as images".into());
    }
    let ext = file_ext(path);
    if is_video_ext(&ext) {
        if meta.len() == 0 {
            return err("that video is empty".into());
        }
        let (duration_s, width, height) = probe_video_meta(path);
        return ReadImage::Video { name, path: path.to_string_lossy().into_owned(), size: meta.len(), duration_s, width, height };
    }
    if meta.len() == 0 {
        return err("that image is empty".into());
    }
    if meta.len() > RAW_FILE_MAX {
        return err("that file is too large (over 50 MB)".into());
    }
    let raw = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) => return err(format!("couldn't read file: {e}")),
    };
    let (mut media_type, mut bytes) = if let Some(mt) = sniff_image(&raw) {
        (mt, raw)
    } else if cfg!(target_os = "macos") && is_convertible_image(&raw, &ext) {
        #[cfg(target_os = "macos")]
        {
            let dir = paste_dir();
            if let Err(e) = std::fs::create_dir_all(&dir) {
                return err(format!("couldn't convert image: {e}"));
            }
            sweep(&dir);
            match sips_convert(path, &dir, &["-s", "format", "png"], "png") {
                Ok(png) if sniff_image(&png) == Some("image/png") => ("image/png", png),
                Ok(_) => return err("couldn't convert image to PNG".into()),
                Err(e) => return err(format!("couldn't convert image: {e}")),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            return err("is not an image Claude takes: PNG, JPEG, GIF or WebP".into());
        }
    } else {
        return err("is not an image Claude takes: PNG, JPEG, GIF or WebP".into());
    };

    if bytes.len() > CHAT_IMAGE_MAX {
        #[cfg(target_os = "macos")]
        {
            let dir = paste_dir();
            if std::fs::create_dir_all(&dir).is_ok() {
                sweep(&dir);
                if let Some((mt, shrunk)) = shrink_image(&bytes, &ext, &dir) {
                    media_type = mt;
                    bytes = shrunk;
                }
            }
        }
    }
    if bytes.len() > CHAT_IMAGE_MAX {
        return err(format!("{:.1} MB: an image is at most 5 MB", bytes.len() as f64 / (1024.0 * 1024.0)));
    }
    if bytes.is_empty() {
        return err("that image is empty".into());
    }
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    ReadImage::Image { name, media_type: media_type.to_string(), size: bytes.len(), data }
}

/// Read local image files (from a drag-and-drop or clipboard paste) as base64
/// attachments for the chat composer.
#[seamux_ipc::command]
pub async fn chat_read_images(paths: Vec<String>) -> Result<Vec<ReadImage>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        paths.iter().map(|p| read_image_file(Path::new(p))).collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_url_is_its_decoded_path() {
        assert_eq!(file_url_path("file:///Users/me/My%20Shot.png").as_deref(), Some("/Users/me/My Shot.png"));
        assert_eq!(file_url_path("file://localhost/tmp/a").as_deref(), Some("/tmp/a"));
        assert_eq!(file_url_path("file:///Users/me/dir/").as_deref(), Some("/Users/me/dir"));
        assert_eq!(file_url_path("file:///").as_deref(), Some("/"));
        assert_eq!(file_url_path("file:///caf%C3%A9.txt").as_deref(), Some("/café.txt"));
        assert_eq!(file_url_path("https://example.com/a"), None);
        assert_eq!(file_url_path("file://host/a"), None);
    }

    #[test]
    fn a_file_reference_is_told_from_a_path() {
        assert!(is_file_reference("file:///.file/id=6571367.39877705"));
        assert!(is_file_reference("file://localhost/.file/id=1.2"));
        assert!(!is_file_reference("file:///Users/me/a.png"));
        assert!(!is_file_reference("https://x/.file/id=1"));
    }

    /// A real file's reference URL resolves to its path, as Finder's copy needs.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_file_reference_resolves_to_its_path() {
        use objc2_foundation::{NSString, NSURL};
        let dir = std::env::temp_dir().join(format!("seamux-ref-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("shot one.png");
        std::fs::write(&f, b"x").unwrap();
        let real = std::fs::canonicalize(&f).unwrap().to_string_lossy().into_owned();
        let url = NSURL::fileURLWithPath(&NSString::from_str(&real));
        let reference = url.fileReferenceURL().and_then(|r| r.absoluteString()).map(|s| s.to_string()).unwrap();
        assert!(is_file_reference(&reference), "{reference}");
        assert_eq!(local_path(&reference).as_deref(), Some(real.as_str()));
        assert_eq!(local_path("file:///tmp/plain%20name.png").as_deref(), Some("/tmp/plain name.png"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stray_percent_stays() {
        assert_eq!(file_url_path("file:///a%zz").as_deref(), Some("/a%zz"));
        assert_eq!(file_url_path("file:///a%2").as_deref(), Some("/a%2"));
    }

    #[test]
    fn old_pastes_are_swept() {
        let d = std::env::temp_dir().join(format!("seamux-clip-test-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("x.png");
        std::fs::write(&f, b"x").unwrap();
        sweep(&d);
        assert!(f.exists(), "a fresh paste stays");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn read_image_file_accepts_png_and_rejects_video_and_non_images() {
        let d = std::env::temp_dir().join(format!("seamux-read-img-test-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();

        // 1x1 valid PNG
        let png: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D', b'R',
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
            0x89, 0x00, 0x00, 0x00, 0x0A, b'I', b'D', b'A', b'T', 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
            0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE,
            0x42, 0x60, 0x82,
        ];
        let p_png = d.join("shot.png");
        std::fs::write(&p_png, png).unwrap();
        match read_image_file(&p_png) {
            ReadImage::Image { name, media_type, size, data } => {
                assert_eq!(name, "shot.png");
                assert_eq!(media_type, "image/png");
                assert_eq!(size, png.len());
                assert_eq!(base64::engine::general_purpose::STANDARD.decode(&data).unwrap(), png);
            }
            other => panic!("expected Image, got {other:?}"),
        }

        let p_mov = d.join("demo.mov");
        std::fs::write(&p_mov, b"not a real mov").unwrap();
        match read_image_file(&p_mov) {
            ReadImage::Video { name, path, size, .. } => {
                assert_eq!(name, "demo.mov");
                assert_eq!(path, p_mov.to_string_lossy());
                assert_eq!(size, 14);
            }
            other => panic!("expected Video, got {other:?}"),
        }

        let p_txt = d.join("notes.txt");
        std::fs::write(&p_txt, b"hello").unwrap();
        match read_image_file(&p_txt) {
            ReadImage::Error { name, error } => {
                assert_eq!(name, "notes.txt");
                assert!(error.contains("PNG, JPEG, GIF or WebP"), "{error}");
            }
            other => panic!("expected Error, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&d);
    }
}
