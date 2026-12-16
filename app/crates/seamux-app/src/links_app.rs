//! A file a native pane links to, shown in the Dock instead of VS Code when
//! it is something to look at: an image, a PDF, or Markdown (rendered here,
//! shown with scripts off). panelinks.ts decides which links come here.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use base64::Engine;
use serde::Serialize;

use crate::wake_app::{byte_range, show_kind, Shown, SHOW_MAX};

/// Markdown as a whole HTML page, in the app's light and dark colours.
pub fn markdown_page(title: &str, md: &str) -> String {
    use pulldown_cmark::{html, Options, Parser};
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES;
    let mut body = String::new();
    html::push_html(&mut body, Parser::new_ext(md, opts));
    let title = title.replace('&', "&amp;").replace('<', "&lt;");
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title><style>\
:root{{--bg:#fdf6e3;--fg:#5c6a72;--mute:#939f91;--line:#e6e2cc;--code:#f4f0d9;--link:#3a94c5}}\
@media (prefers-color-scheme:dark){{:root{{--bg:#2d353b;--fg:#d3c6aa;--mute:#859289;--line:#475258;--code:#343f44;--link:#7fbbb3}}}}\
body{{background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,system-ui,sans-serif;max-width:52em;margin:0 auto;padding:20px 24px}}\
h1,h2{{border-bottom:1px solid var(--line);padding-bottom:.3em}}a{{color:var(--link)}}\
code,pre{{font:12.5px ui-monospace,Menlo,monospace;background:var(--code);border-radius:4px}}code{{padding:.1em .3em}}\
pre{{padding:10px 12px;overflow:auto}}pre code{{padding:0;background:none}}\
blockquote{{margin:0;padding-left:1em;border-left:3px solid var(--line);color:var(--mute)}}\
table{{border-collapse:collapse}}td,th{{border:1px solid var(--line);padding:4px 8px}}img{{max-width:100%}}\
</style></head><body>{body}</body></html>"
    )
}

/// How the Dock shows `path`, if it shows it at all: image, pdf, bpmn or
/// markdown. Anything else stays VS Code's.
pub fn dock_kind(path: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if matches!(ext.as_str(), "md" | "markdown") {
        return Some("markdown");
    }
    match show_kind(path)? {
        ("image", _) => Some("image"),
        ("bpmn", _) => Some("bpmn"),
        ("pdf", _) => Some("pdf"),
        _ => None,
    }
}

/// The file at `path` (absolute, found by pty_paths), for the Dock.
#[tauri::command]
pub async fn link_file(path: String) -> Result<Shown, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let kind = dock_kind(&path).ok_or("the Dock does not show this kind of file")?;
        let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        if meta.len() > SHOW_MAX {
            return Err(format!("{} MB is too big to show here", meta.len() / (1024 * 1024)));
        }
        let title = std::path::Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let b64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        if kind == "markdown" {
            let md = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
            let page = markdown_page(&title, &md);
            return Ok(Shown { kind: "html", title, data: format!("data:text/html;base64,{}", b64(page.as_bytes())) });
        }
        let (kind, mime) = show_kind(&path).ok_or("not shown")?;
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        Ok(Shown { kind, title, data: format!("data:{mime};base64,{}", b64(&bytes)) })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The URL scheme local image/video previews from Chat stream from:
/// `linkmedia://localhost/<token>` (`http://linkmedia.localhost/<token>` off macOS).
pub const MEDIA_SCHEME: &str = "linkmedia";

/// A local image or video registered for in-app Sheet preview via `linkmedia:`.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct MediaRef {
    pub kind: &'static str,
    pub title: String,
    pub token: String,
}

#[derive(Default)]
struct MediaRegistry {
    next: u64,
    by_token: HashMap<String, PathBuf>,
    by_path: HashMap<PathBuf, String>,
    order: VecDeque<String>,
}

const MEDIA_MAX_ENTRIES: usize = 256;
const WHOLE_MAX: u64 = 64 * 1024 * 1024;

fn registry() -> &'static Mutex<MediaRegistry> {
    static REG: OnceLock<Mutex<MediaRegistry>> = OnceLock::new();
    REG.get_or_init(Default::default)
}

fn register_media(path: PathBuf) -> String {
    let mut reg = registry().lock().unwrap();
    if let Some(tok) = reg.by_path.get(&path) {
        return tok.clone();
    }
    reg.next += 1;
    let tok = reg.next.to_string();
    reg.by_token.insert(tok.clone(), path.clone());
    reg.by_path.insert(path, tok.clone());
    reg.order.push_back(tok.clone());
    while reg.order.len() > MEDIA_MAX_ENTRIES {
        if let Some(old) = reg.order.pop_front() {
            if let Some(p) = reg.by_token.remove(&old) {
                reg.by_path.remove(&p);
            }
        }
    }
    tok
}

/// Register a local image or video path so the Sheet can stream it over `linkmedia:`.
#[tauri::command]
pub async fn link_media(path: String) -> Result<MediaRef, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if !p.is_absolute() || !p.is_file() {
            return Err(format!("not a file here: {path:?}"));
        }
        let (kind, _) = show_kind(&path).filter(|(k, _)| *k == "image" || *k == "video").ok_or("not an image or video")?;
        let canon = p.canonicalize().unwrap_or(p);
        let title = canon.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let token = register_media(canon);
        Ok(MediaRef { kind, title, token })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Answer a `linkmedia:` request: streams a registered local image or video with Range support.
pub fn linkmedia(req: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    use tauri::http::{header, Response, StatusCode};
    let fail = |code: StatusCode, why: String| {
        Response::builder().status(code).header(header::CONTENT_TYPE, "text/plain").body(why.into_bytes()).unwrap_or_default()
    };
    let tok = req.uri().path().trim_matches('/');
    if tok.is_empty() || !tok.bytes().all(|b| b.is_ascii_digit()) {
        return fail(StatusCode::BAD_REQUEST, "not a media token".into());
    }
    let Some(path) = registry().lock().unwrap().by_token.get(tok).cloned() else {
        return fail(StatusCode::NOT_FOUND, "media preview expired".into());
    };
    let path_s = path.to_string_lossy();
    let Some((_, mime)) = show_kind(&path_s).filter(|(k, _)| *k == "image" || *k == "video") else {
        return fail(StatusCode::FORBIDDEN, "not an image or video".into());
    };
    let mut f = match std::fs::File::open(&path) {
        Ok(f) => f,
        Err(e) => return fail(StatusCode::NOT_FOUND, e.to_string()),
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let asked = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok());
    let b = Response::builder().header(header::CONTENT_TYPE, mime).header(header::ACCEPT_RANGES, "bytes");
    match byte_range(asked, len) {
        Err(()) => b
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Vec::new())
            .unwrap_or_default(),
        Ok(Some((first, last))) => {
            let mut buf = vec![0; (last - first + 1) as usize];
            if let Err(e) = f.seek(SeekFrom::Start(first)).and_then(|_| f.read_exact(&mut buf)) {
                return fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            b.status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {first}-{last}/{len}"))
                .header(header::CONTENT_LENGTH, buf.len())
                .body(buf)
                .unwrap_or_default()
        }
        Ok(None) if len > WHOLE_MAX => fail(StatusCode::PAYLOAD_TOO_LARGE, format!("{} MB is too big to preview: open it elsewhere", len / (1024 * 1024))),
        Ok(None) => {
            let mut buf = Vec::with_capacity(len as usize);
            if let Err(e) = f.read_to_end(&mut buf) {
                return fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            b.status(StatusCode::OK).header(header::CONTENT_LENGTH, buf.len()).body(buf).unwrap_or_default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dock_shows_images_pdfs_and_markdown() {
        assert_eq!(dock_kind("/a/shot.PNG"), Some("image"));
        assert_eq!(dock_kind("/a/spec.pdf"), Some("pdf"));
        assert_eq!(dock_kind("/a/README.md"), Some("markdown"));
        assert_eq!(dock_kind("/a/loan.bpmn"), Some("bpmn"));
        assert_eq!(dock_kind("/a/timer-loop.v1.bpmn20.xml"), Some("bpmn"));
        assert_eq!(dock_kind("/a/main.rs"), None);
        assert_eq!(dock_kind("/a/page.html"), None, "HTML source is code to edit");
        assert_eq!(dock_kind("/a/clip.mov"), None);
    }

    #[test]
    fn markdown_renders_with_its_title_escaped() {
        let p = markdown_page("a<b", "# Hi\n\n| x |\n|---|\n| 1 |\n");
        assert!(p.contains("<h1>Hi</h1>"));
        assert!(p.contains("<table>"));
        assert!(p.contains("<title>a&lt;b</title>"));
    }

    #[test]
    fn raw_script_in_markdown_is_left_to_the_sandbox() {
        // pulldown-cmark passes raw HTML through; the Dock frames the page
        // with sandbox="" (no scripts), as sheet.ts does for every HTML file.
        let p = markdown_page("x", "<script>alert(1)</script>");
        assert!(p.contains("<script>"));
    }
}
