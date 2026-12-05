//! The pages a guest gets only while the host's switch is on (plan
//! share-guest-pages): the workspace's charts, its pictures and recordings,
//! its plans' check evidence, its plans' scenarios in full with the judge's
//! verdicts, and links to the claude.ai artifacts it published.
//!
//! Each comes from a record on disk the app already keeps: the Wake's rows
//! for the workspace (charts, pictures, recordings, artifacts), deep-plan's
//! runs folder (browser-check frames), its sealed folder (scenarios,
//! verdicts, the judge's evidence) and its state (a plan's artifact).
//! A file-backed page carries its path and type only inside the app; a
//! guest names it by `file_id`. Only pictures and recordings are served as
//! media, and a chart pane (written by an agent) only as a sandboxed page.
//! A file the Wake records more than once is listed once.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::pages::{artifact_url_ok, artifacts_page, file_id, scenarios_page, PageRef};

/// A Wake row as this module needs it.
#[derive(Clone, Debug, Default)]
pub struct WakeItem {
    pub kind: String,
    pub title: String,
    pub path: String,
    pub url: String,
    pub at: String,
}

/// deep-plan's sealed folder (lib/state.mjs SEALED_DIR), the env override first.
pub fn sealed_dir() -> PathBuf {
    std::env::var_os("DEEP_PLAN_SEALED_DIR").map(PathBuf::from).unwrap_or_else(|| crew_core::py::home().join(".claude/deep-plan/sealed"))
}

/// deep-plan's state folder (lib/state.mjs STATE_DIR), the env override first.
pub fn state_dir() -> PathBuf {
    std::env::var_os("DEEP_PLAN_STATE_DIR").map(PathBuf::from).unwrap_or_else(|| crew_core::py::home().join(".claude/deep-plan/state"))
}

/// The MIME type for a picture or a recording, by extension; None for
/// anything else (HEIC and TIFF too, which browsers don't draw).
pub fn media_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        _ => return None,
    })
}

fn kind_of(mime: &str) -> &'static str {
    if mime.starts_with("video/") {
        "video"
    } else {
        "image"
    }
}

/// A file page, if the file is there.
fn file_page(kind: &str, label: &str, state: &str, path: PathBuf, mime: &str) -> Option<PageRef> {
    path.is_file().then(|| PageRef {
        kind: kind.into(),
        id: file_id(&path),
        label: label.into(),
        state: state.into(),
        html: None,
        mime: mime.into(),
        file: Some(path),
    })
}

/// Every extra page for a workspace whose plans are `slugs` and whose Wake
/// rows are `wake`, newest pictures first. Pictures and recordings count
/// only inside `roots`, the workspace's folders: a session can save a file
/// anywhere, and one outside the workspace is never offered.
pub fn extra_pages(slugs: &[String], wake: &[WakeItem], roots: &[PathBuf]) -> Vec<PageRef> {
    let mut out = Vec::new();
    out.extend(charts(wake));
    out.extend(media(wake, roots));
    for slug in slugs.iter().filter(|s| super::pages::id_ok(s)) {
        out.extend(evidence(slug));
        if let Some(p) = scenarios(slug) {
            out.push(p);
        }
    }
    if let Some(p) = artifacts(slugs, wake) {
        out.push(p);
    }
    out
}

/// Each chart's latest version: its chosen pane, else its first.
fn charts(wake: &[WakeItem]) -> Vec<PageRef> {
    let mut seen = std::collections::HashSet::new();
    wake.iter()
        .filter(|w| w.kind == "chart" && seen.insert(w.path.clone()))
        .filter_map(|w| {
            let dir = Path::new(&w.path);
            let meta: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("chart.json")).ok()?).ok()?;
            let latest = std::fs::read_dir(dir)
                .ok()?
                .flatten()
                .filter_map(|e| {
                    let n = e.file_name().to_str()?.strip_prefix('v')?.parse::<u32>().ok()?;
                    e.path().is_dir().then_some((n, e.path()))
                })
                .max_by_key(|(n, _)| *n)?;
            let mut panes: Vec<PathBuf> = std::fs::read_dir(&latest.1).ok()?.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "html")).collect();
            panes.sort();
            let chosen = meta["chosen"].as_str().unwrap_or("");
            let pane = panes.iter().find(|p| p.file_stem().is_some_and(|s| s == chosen)).or(panes.first())?.clone();
            let title = meta["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(&w.title).to_string();
            file_page("chart", &title, &format!("v{}", latest.0), pane, "text/html; charset=utf-8")
        })
        .collect()
}

/// The Wake's pictures and recordings, newest first.
fn media(wake: &[WakeItem], roots: &[PathBuf]) -> Vec<PageRef> {
    // Real paths, so a link out of the workspace doesn't pass for inside it.
    let roots: Vec<PathBuf> = roots.iter().filter(|r| !r.as_os_str().is_empty()).filter_map(|r| std::fs::canonicalize(r).ok()).collect();
    let inside = |p: &str| std::fs::canonicalize(p).is_ok_and(|real| roots.iter().any(|r| real.starts_with(r)));
    let mut rows: Vec<&WakeItem> = wake.iter().filter(|w| (w.kind == "image" || w.kind == "video") && inside(&w.path)).collect();
    rows.sort_by(|a, b| b.at.cmp(&a.at));
    // Newest first, each path once: a file the Wake recorded twice is one page.
    let mut seen = std::collections::HashSet::new();
    rows.retain(|w| seen.insert(w.path.clone()));
    rows.into_iter()
        .filter_map(|w| {
            let path = PathBuf::from(&w.path);
            let mime = media_mime(&path)?;
            let label = if w.title.is_empty() { path.file_name()?.to_string_lossy().into_owned() } else { w.title.clone() };
            file_page("media", &label, kind_of(mime), path, mime)
        })
        .collect()
}

/// A plan's check evidence: each browser check's replay (or its last
/// frame), and the judge's pictures and recordings from its latest run.
fn evidence(slug: &str) -> Vec<PageRef> {
    let mut out = Vec::new();
    let runs = super::pages::plans_dir().join(format!("{slug}.runs"));
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(&runs).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    for d in dirs {
        let name = d.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let replay = d.join("run.png");
        let shot = if replay.is_file() {
            Some(replay)
        } else {
            let mut frames: Vec<PathBuf> = std::fs::read_dir(&d).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("frame-") && n.ends_with(".png"))).collect();
            frames.sort();
            frames.pop()
        };
        if let Some(p) = shot.and_then(|p| file_page("evidence", &format!("{slug} · {name}"), "image", p, "image/png")) {
            out.push(p);
        }
    }
    let sealed = sealed_dir().join(slug);
    let latest = std::fs::read_dir(&sealed)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("evidence-")))
        .max();
    if let Some(run) = latest {
        let mut files = Vec::new();
        for s in std::fs::read_dir(&run).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()) {
            let sid = s.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            for f in std::fs::read_dir(&s).into_iter().flatten().flatten().map(|e| e.path()) {
                // The judge's output: pictures and video only, never its text, HTML or SVG.
                let Some(mime) = media_mime(&f).filter(|m| *m != "image/svg+xml") else { continue };
                let name = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                files.push((format!("{slug} · scenario {sid} · {name}"), f, mime));
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        out.extend(files.into_iter().filter_map(|(label, f, mime)| file_page("evidence", &label, kind_of(mime), f, mime)));
    }
    out
}

/// A plan's scenarios page, if it has scenarios.
fn scenarios(slug: &str) -> Option<PageRef> {
    let dir = sealed_dir().join(slug);
    let scen: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("scenarios.json")).ok()?).ok()?;
    let verdicts: Value = std::fs::read_to_string(dir.join("verdicts.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    let n = scen["scenarios"].as_array().map(Vec::len).unwrap_or(0);
    Some(PageRef {
        kind: "scenarios".into(),
        id: slug.into(),
        label: slug.into(),
        state: format!("{n} scenarios"),
        html: Some(scenarios_page(slug, &scen, &verdicts)),
        ..Default::default()
    })
}

/// The Artifacts page: a plan's attached artifact, each chart's published
/// links, and the Wake's artifact rows; only claude.ai artifact URLs, each
/// once.
fn artifacts(slugs: &[String], wake: &[WakeItem]) -> Option<PageRef> {
    let mut links: Vec<(String, String)> = Vec::new();
    let mut add = |title: String, url: &str| {
        if artifact_url_ok(url) && !links.iter().any(|(_, u)| u == url) {
            links.push((title, url.to_string()));
        }
    };
    for slug in slugs.iter().filter(|s| super::pages::id_ok(s)) {
        let st: Option<Value> = std::fs::read_to_string(state_dir().join(format!("{slug}.json"))).ok().and_then(|t| serde_json::from_str(&t).ok());
        if let Some(url) = st.as_ref().and_then(|v| v["artifact"]["url"].as_str()) {
            add(format!("Plan {slug}"), url);
        }
    }
    for w in wake.iter().filter(|w| w.kind == "chart") {
        let meta: Option<Value> = std::fs::read_to_string(Path::new(&w.path).join("chart.json")).ok().and_then(|t| serde_json::from_str(&t).ok());
        for p in meta.as_ref().and_then(|m| m["published"].as_array()).into_iter().flatten() {
            if let Some(url) = p["url"].as_str() {
                add(format!("Chart {}", w.title), url);
            }
        }
    }
    for w in wake.iter().filter(|w| w.kind == "artifact") {
        add(if w.title.is_empty() { "Artifact".into() } else { w.title.clone() }, &w.url);
    }
    (!links.is_empty()).then(|| PageRef {
        kind: "artifacts".into(),
        id: "links".into(),
        label: format!("{} published", links.len()),
        state: String::new(),
        html: Some(artifacts_page(&links)),
        ..Default::default()
    })
}
