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
//! media, and a chart pane (written by an agent) only as a sandboxed page:
//! every version of a chart, each of its panes a page of its own.
//! A file the Wake records more than once is listed once.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::pages::{artifact_url_ok, artifacts_page, file_id, scenarios_page, ChartPane, PageRef};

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
    super::pages::dir_or(std::env::var_os("DEEP_PLAN_SEALED_DIR"), || crew_core::py::home().join(".claude/deep-plan/sealed"))
}

/// deep-plan's state folder (lib/state.mjs STATE_DIR), the env override first.
pub fn state_dir() -> PathBuf {
    super::pages::dir_or(std::env::var_os("DEEP_PLAN_STATE_DIR"), || crew_core::py::home().join(".claude/deep-plan/state"))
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

/// A file page, if the file is there and its real path (every link
/// followed) is inside one of `within`: a link planted in a chart, a runs
/// folder or the workspace can't point a guest at anything else. The real
/// path is what is kept and served.
fn file_page(kind: &str, label: &str, state: &str, path: PathBuf, mime: &str, within: &[PathBuf]) -> Option<PageRef> {
    let real = std::fs::canonicalize(&path).ok()?;
    if !real.is_file() || !within.iter().any(|w| real.starts_with(w)) {
        return None;
    }
    Some(PageRef {
        kind: kind.into(),
        id: file_id(&real),
        label: label.into(),
        state: state.into(),
        html: None,
        mime: mime.into(),
        file: Some(real),
        pane: None,
    })
}

/// Folders as real paths, leaving out any that is the home folder or holds
/// it: a pane whose folder is ~ or / is no workspace to show files from.
pub fn real_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    let home = std::fs::canonicalize(crew_core::py::home()).ok();
    roots
        .iter()
        .filter(|r| !r.as_os_str().is_empty())
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .filter(|r| home.as_ref().is_none_or(|h| !h.starts_with(r)))
        .collect()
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

/// The most panes one chart offers a guest: past it, the oldest versions go.
pub const CHART_PANES_MAX: usize = 60;

/// Every version of each chart, each pane a page, oldest version first and
/// each version's panes in chartroom's order. The pane the host picked
/// (chart.json `chosen`: {version, pane}) is marked.
fn charts(wake: &[WakeItem]) -> Vec<PageRef> {
    let mut seen = std::collections::HashSet::new();
    wake.iter()
        .filter(|w| w.kind == "chart" && seen.insert(w.path.clone()))
        .flat_map(|w| chart_panes(w).unwrap_or_default())
        .collect()
}

/// One chart's panes. The versions come from chart.json's `versions`
/// (chartroom store.mjs addVersion); a chart.json without them falls back
/// to the v<n> folders, each .html in one a pane named by its file.
fn chart_panes(w: &WakeItem) -> Option<Vec<PageRef>> {
    let dir = Path::new(&w.path);
    let real_dir = std::fs::canonicalize(dir).ok()?;
    let meta: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("chart.json")).ok()?).ok()?;
    let title = meta["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(&w.title).to_string();
    let chosen = (meta["chosen"]["version"].as_u64(), meta["chosen"]["pane"].as_str());
    // (version, key, label, file)
    let mut panes: Vec<(u64, String, String, PathBuf)> = Vec::new();
    if let Some(vs) = meta["versions"].as_array().filter(|v| !v.is_empty()) {
        for v in vs {
            let Some(n) = v["n"].as_u64() else { continue };
            for p in v["panes"].as_array().into_iter().flatten() {
                let (Some(key), Some(file)) = (p["key"].as_str(), p["file"].as_str()) else { continue };
                let label = p["label"].as_str().filter(|l| !l.is_empty()).unwrap_or(key);
                panes.push((n, key.into(), label.into(), dir.join(file)));
            }
        }
    } else {
        for e in std::fs::read_dir(dir).ok()?.flatten() {
            let Some(n) = e.file_name().to_str().and_then(|n| n.strip_prefix('v')).and_then(|n| n.parse::<u64>().ok()) else { continue };
            let mut files: Vec<PathBuf> = std::fs::read_dir(e.path()).into_iter().flatten().flatten().map(|f| f.path()).filter(|p| p.extension().is_some_and(|x| x == "html")).collect();
            files.sort();
            for f in files {
                let key = f.file_stem()?.to_string_lossy().into_owned();
                panes.push((n, key.clone(), key, f));
            }
        }
    }
    // Oldest version first; within one, the order chartroom gave.
    panes.sort_by_key(|p| p.0);
    let skip = panes.len().saturating_sub(CHART_PANES_MAX);
    let chart = file_id(&real_dir);
    let within = [real_dir];
    // A page's id is its real file's: two entries naming one file are one
    // page, the first (chartroom gives each version its own files).
    let mut ids = std::collections::HashSet::new();
    Some(
        panes
            .into_iter()
            .skip(skip)
            .filter_map(|(n, key, label, file)| {
                let mut page = file_page("chart", &title, &format!("v{n} · {label}"), file, "text/html; charset=utf-8", &within)?;
                if !ids.insert(page.id.clone()) {
                    return None;
                }
                page.pane = Some(ChartPane { chart: chart.clone(), version: n, picked: chosen == (Some(n), Some(key.as_str())), pane: label });
                Some(page)
            })
            .collect(),
    )
}

/// The files under `dir`, down to `depth` folders.
fn files_under(dir: &Path, depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for p in std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()) {
        if p.is_dir() {
            if depth > 1 {
                out.extend(files_under(&p, depth - 1));
            }
        } else {
            out.push(p);
        }
    }
    out
}

/// The most pictures and recordings a guest is offered, newest first: the
/// Wake keeps up to 2000 rows, and each would be a page and a thumbnail.
pub const MEDIA_MAX: usize = 100;

/// The Wake's pictures and recordings, newest first, at most MEDIA_MAX.
fn media(wake: &[WakeItem], roots: &[PathBuf]) -> Vec<PageRef> {
    // Real paths, so a link out of the workspace doesn't pass for inside
    // it (file_page checks each file's real path against these).
    let roots = real_roots(roots);
    let mut rows: Vec<&WakeItem> = wake.iter().filter(|w| w.kind == "image" || w.kind == "video").collect();
    rows.sort_by(|a, b| b.at.cmp(&a.at));
    // Newest first, each path once: a file the Wake recorded twice is one page.
    let mut seen = std::collections::HashSet::new();
    rows.retain(|w| seen.insert(w.path.clone()));
    let mut seen_real = std::collections::HashSet::new();
    rows.into_iter()
        .filter_map(|w| {
            let path = PathBuf::from(&w.path);
            let mime = media_mime(&path)?;
            let label = if w.title.is_empty() { path.file_name()?.to_string_lossy().into_owned() } else { w.title.clone() };
            file_page("media", &label, kind_of(mime), path, mime, &roots)
        })
        // Once per real file: two links to one picture are one page.
        .filter(|p| seen_real.insert(p.id.clone()))
        .take(MEDIA_MAX)
        .collect()
}

/// A plan's check evidence: each browser check's replay (or its last
/// frame), and the judge's pictures and recordings from its latest run.
fn evidence(slug: &str) -> Vec<PageRef> {
    let mut out = Vec::new();
    let runs = super::pages::plans_dir().join(format!("{slug}.runs"));
    let in_runs: Vec<PathBuf> = std::fs::canonicalize(&runs).into_iter().collect();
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
        if let Some(p) = shot.and_then(|p| file_page("evidence", &format!("{slug} · {name}"), "image", p, "image/png", &in_runs)) {
            out.push(p);
        }
    }
    let sealed = sealed_dir().join(slug);
    let in_sealed: Vec<PathBuf> = std::fs::canonicalize(&sealed).into_iter().collect();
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
            // deep-plan keeps a run's evidence with its folders, so a picture
            // may sit a level or two down (shots/a.png).
            for f in files_under(&s, 3) {
                // The judge's output: pictures and video only, never its text, HTML or SVG.
                let Some(mime) = media_mime(&f).filter(|m| *m != "image/svg+xml") else { continue };
                let name = f.strip_prefix(&s).unwrap_or(&f).to_string_lossy().into_owned();
                files.push((format!("{slug} · scenario {sid} · {name}"), f, mime));
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        out.extend(files.into_iter().filter_map(|(label, f, mime)| file_page("evidence", &label, kind_of(mime), f, mime, &in_sealed)).take(MEDIA_MAX));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_home_folder_and_above_are_never_a_workspace_folder() {
        let home = crew_core::py::home();
        let tmp = std::env::temp_dir();
        let kept = real_roots(&[PathBuf::from("/"), home.clone(), PathBuf::new(), tmp.clone(), PathBuf::from("/no/such/dir")]);
        assert_eq!(kept, vec![std::fs::canonicalize(&tmp).unwrap()], "only a real folder that does not hold home");
        if let Some(parent) = home.parent() {
            assert!(real_roots(&[parent.to_path_buf()]).is_empty());
        }
    }

    fn chart_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("seamux-chart-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn row(d: &Path) -> WakeItem {
        WakeItem { kind: "chart".into(), title: "t".into(), path: d.to_string_lossy().into_owned(), ..Default::default() }
    }

    #[test]
    fn a_chart_without_a_versions_list_shows_its_version_folders() {
        let d = chart_dir("folders");
        for (v, f) in [("v1", "x.html"), ("v2", "a.html"), ("v2", "b.html"), ("v2", "notes.txt")] {
            std::fs::create_dir_all(d.join(v)).unwrap();
            std::fs::write(d.join(v).join(f), "<p>pane</p>").unwrap();
        }
        std::fs::write(d.join("chart.json"), r#"{"title":"Old","chosen":null}"#).unwrap();
        let got: Vec<(u64, String, bool)> = charts(&[row(&d)]).into_iter().map(|p| p.pane.map(|c| (c.version, c.pane, c.picked)).unwrap()).collect();
        assert_eq!(got, vec![(1, "x".into(), false), (2, "a".into(), false), (2, "b".into(), false)]);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn two_entries_naming_one_file_are_one_page() {
        let d = chart_dir("same");
        std::fs::create_dir_all(d.join("v1")).unwrap();
        std::fs::write(d.join("v1/a.html"), "<p>a</p>").unwrap();
        let pane = serde_json::json!({"key": "a", "label": "A", "file": "v1/a.html"});
        std::fs::write(d.join("chart.json"), serde_json::json!({"title": "Same", "versions": [{"n": 1, "panes": [pane]}, {"n": 2, "panes": [pane]}]}).to_string()).unwrap();
        let got = charts(&[row(&d)]);
        assert_eq!(got.iter().map(|p| p.pane.as_ref().unwrap().version).collect::<Vec<_>>(), vec![1]);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_long_chart_keeps_its_newest_panes() {
        let d = chart_dir("long");
        let mut versions = Vec::new();
        for n in 1..=CHART_PANES_MAX as u64 + 10 {
            std::fs::create_dir_all(d.join(format!("v{n}"))).unwrap();
            std::fs::write(d.join(format!("v{n}/a.html")), "<p>a</p>").unwrap();
            versions.push(serde_json::json!({"n": n, "panes": [{"key": "a", "label": "A", "file": format!("v{n}/a.html")}]}));
        }
        std::fs::write(d.join("chart.json"), serde_json::json!({"title": "Long", "versions": versions}).to_string()).unwrap();
        let got = charts(&[row(&d)]);
        assert_eq!(got.len(), CHART_PANES_MAX);
        assert_eq!(got.first().and_then(|p| p.pane.as_ref()).map(|c| c.version), Some(11), "the oldest go first");
        assert_eq!(got.last().and_then(|p| p.pane.as_ref()).map(|c| c.version), Some(CHART_PANES_MAX as u64 + 10));
        std::fs::remove_dir_all(&d).unwrap();
    }
}
