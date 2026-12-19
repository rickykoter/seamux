//! The Wake: the Artifact Log's page (crew-board-intent's Wake). crew-store
//! owns the store; this serves /artifacts (the page, token injected),
//! /artifacts/data (rows as JSON), /artifacts/open (a click), POST
//! /artifacts/keep and /artifacts/publish, and opens the Wake in the default
//! browser (the seamux app frames it in its Dock itself).
//!
//! The page names row ids, never paths: what gets opened is resolved here
//! from the row the id names, so a page cannot point this server at a file
//! the indexer never recorded.

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::act::{run_ok, spawn_wait, targets, which};
use crate::plans::{plan_asset, realpath, slug_ok, uuid_ok};
use crate::server::{crew_file, log, quote};

pub const WAKE_VIEW: &str = "wake-view"; // the tab files and pages open in, beside the Wake
pub const WAKE_TAB: &str = "wake"; // the tab the Wake itself lives in
pub const WAKE_LIMIT: usize = 2000; // rows per answer; the page says when it is cut
/// Kinds the Wake never loses to WAKE_LIMIT: few, and what the person
/// navigates by. A worktree whose temp files fill the read still shows every
/// review, plan, ask, pull request and issue.
pub const WAKE_KEEP: [&str; 6] = ["review", "plan", "ask", "pr", "issue", "chart"];
const WAKE_KEEP_LIMIT: usize = 10_000;
const VIEW_IN_WAKE: [&str; 13] = [
    ".html", ".htm", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".mp4", ".m4v", ".mov", ".webm",
];

/// Whether `path` is a file only the app draws (a BPMN diagram, with its
/// bundled bpmn-js): outside the app there is no viewer for it, so there it
/// opens in the editor.
pub fn app_draws(path: &str) -> bool {
    crew_store::classify::is_bpmn(path)
}
const BROWSER_HOSTS: [&str; 2] = ["claude.ai", "github.com"];
const ARTIFACTS_SLOT: &str = r#"<script id="boot" type="application/json">__BOOT__</script>"#;
const PUBLISHABLE: [&str; 10] = [".html", ".htm", ".md", ".markdown", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"];
const PUBLISH_KINDS: [&str; 4] = ["temp", "image", "doc", "file"];

/// Show url, the Wake or a page it opens, in the default browser. `keep_name`
/// and `select` named the tab and workspace it once went to; a browser
/// needs neither.
pub fn wake_tab(_keep_name: &str, url: &str, _select: &str) -> (bool, String) {
    match crate::companion::open_in_browser(url) {
        Ok(_) => (true, format!("opened {url} in the browser")),
        Err(e) => (false, e),
    }
}

/// A claude.ai or GitHub URL in the default browser; nothing else.
/// A URL a browser cannot read differently from this check: https, no
/// backslash, whitespace, control character or userinfo, and a host on the
/// allowlist. Rows come from transcripts, so their URLs are not trusted.
pub fn browser_url_ok(url: &str) -> bool {
    if url.chars().any(|c| c == '\\' || c.is_whitespace() || c.is_control()) {
        return false;
    }
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') {
        return false;
    }
    let host = authority.split(':').next().unwrap_or("").to_lowercase();
    BROWSER_HOSTS.contains(&host.as_str())
}

fn browser(url: &str) -> (bool, String) {
    let ok_url = browser_url_ok(url);
    if !ok_url {
        return (false, "not a claude.ai or GitHub URL".into());
    }
    let ok = run_ok("open", &[url], None);
    (ok, if ok { format!("opened {url}") } else { "the browser did not open".into() })
}

/// One commit's view-only lookout review, built in the workspace it was made
/// in but opened nowhere: the review id, or "" when lookout is missing or failed.
fn lookout_commit(ws: &str, sha: &str) -> String {
    let rid = format!("wake-{}", sha.chars().take(12).collect::<String>());
    lookout_view(ws, &["--range", &format!("{sha}^..{sha}")], rid, &sha.chars().take(7).collect::<String>())
}

/// One agent turn's view-only lookout review, from its snapshots (ADR 0071):
/// the review id wake-t<session8>-<n>, or "" when lookout is missing or failed.
fn lookout_turn(ws: &str, sid: &str, n: u64) -> String {
    let rid = turn_review_id(sid, n);
    lookout_view(ws, &["--turn", &format!("{sid}/{n}")], rid, &format!("turn {sid}/{n}"))
}

/// The id of the review the Wake opens for a turn; both indexers skip it.
pub fn turn_review_id(sid: &str, n: u64) -> String {
    format!("wake-t{}-{n}", sid.chars().take(8).collect::<String>().to_lowercase())
}

/// A turn row's locator, <session>/<n>, as lookout's turns.mjs writes it.
fn turn_locator(loc: &str) -> Option<(&str, u64)> {
    let (sid, n) = loc.rsplit_once('/')?;
    let sid_ok = (1..=80).contains(&sid.len()) && sid.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    // Digits only: u64's parse would take "+3", and "03" is not how a turn is named.
    let num: u64 = n.parse().ok().filter(|v: &u64| *v > 0 && v.to_string() == n)?;
    let n = num;
    sid_ok.then_some((sid, n))
}

fn lookout_view(ws: &str, target: &[&str], rid: String, what: &str) -> String {
    let Some((node, engine)) = crate::act::lookout_engine() else { return String::new() };
    let mut cmd = std::process::Command::new(node);
    cmd.arg(engine.as_str()).arg("open").args(target).args(["--view-only", "--at", ws, "--id", &rid, "--no-open"]).current_dir(ws);
    match spawn_wait(cmd, Duration::from_secs(90)) {
        Some((0, _, _)) => rid,
        Some((_, out, err)) => {
            let why = if err.trim().is_empty() { out } else { err };
            let tail: String = why.trim().chars().rev().take(160).collect::<Vec<_>>().into_iter().rev().collect();
            log(&format!("FAIL lookout open {what}: {tail}"));
            String::new()
        }
        None => String::new(),
    }
}

const CODE_APP: &str = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code";

/// A file in an editor: crew-code-open (a repo's own window), then VS Code on
/// the bare file, then the default TEXT editor. Never plain `open`.
fn open_in_editor(path: &str) -> (bool, String) {
    let mut cmd = std::process::Command::new("bash");
    cmd.args([crew_file("bin/crew-code-open").to_string_lossy().as_ref(), path]);
    if let Some((0, _, _)) = spawn_wait(cmd, Duration::from_secs(20)) {
        return (true, format!("opened {path}"));
    }
    let code = crew_core::py::env_or("CREW_CODE_BIN").or_else(|| {
        use std::os::unix::fs::PermissionsExt;
        let exec = std::fs::metadata(CODE_APP).map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(false);
        if exec { Some(CODE_APP.to_string()) } else { which("code") }
    });
    if let Some(c) = code {
        if run_ok(&c, &[path], None) {
            return (true, format!("opened {path} in VS Code"));
        }
    }
    if run_ok("open", &["-t", path], None) {
        return (true, format!("opened {path} in the text editor"));
    }
    (false, format!("no editor would open {path}"))
}

fn has_commit(ws: &str, sha: &str) -> bool {
    let mut cmd = std::process::Command::new("git");
    cmd.args(["-C", ws, "cat-file", "-e", &format!("{sha}^{{commit}}")]);
    matches!(spawn_wait(cmd, Duration::from_secs(5)), Some((0, _, _)))
}

fn ext(path: &str) -> String {
    Path::new(path).extension().map(|e| format!(".{}", e.to_string_lossy().to_lowercase())).unwrap_or_default()
}

fn publishable(r: &crew_store::Row) -> bool {
    PUBLISH_KINDS.contains(&r.kind.as_str()) && PUBLISHABLE.contains(&ext(&r.path).as_str()) && Path::new(&r.path).is_file()
}

/// A row as the page sees it: the store's fields plus its state now.
fn wake_row(r: &crew_store::Row) -> Value {
    let present = !r.path.is_empty() && Path::new(&r.path).exists();
    let state = if r.kept_at.as_deref().map(|k| !k.is_empty()).unwrap_or(false) {
        if present { "kept" } else { "gone" }
    } else if r.kind == "commit" || r.kind == "artifact" {
        "ok"
    } else if r.kind == "chart" {
        // A chart is a folder: there or gone, never a file to keep.
        if present { "ok" } else { "gone" }
    } else if !r.path.is_empty() && !present {
        "gone"
    } else if present && crew_store::is_temp(&r.path) {
        "risk"
    } else {
        "ok"
    };
    let mut m = Map::new();
    m.insert("id".into(), json!(r.id));
    m.insert("kind".into(), json!(r.kind));
    m.insert("title".into(), json!(r.title));
    m.insert("path".into(), json!(r.path));
    m.insert("was_path".into(), json!(r.was_path));
    m.insert("url".into(), json!(r.url));
    m.insert("sha".into(), json!(r.sha.chars().take(7).collect::<String>()));
    m.insert("created_at".into(), json!(r.created_at));
    m.insert("session_id".into(), json!(r.session_id));
    m.insert("branch".into(), json!(r.branch));
    m.insert("prompt".into(), json!(r.prompt));
    m.insert("source".into(), json!(r.source));
    m.insert("locator".into(), json!(if ["plan", "review", "ask", "chart"].contains(&r.kind.as_str()) { r.locator.clone() } else { String::new() }));
    m.insert("state".into(), json!(state));
    m.insert("published".into(), json!(r.url.starts_with("https://claude.ai/")));
    m.insert("publishable".into(), json!(state != "gone" && publishable(r)));
    m.insert("ws".into(), json!(r.ws));
    Value::Object(m)
}

pub fn wake_data(ws: &str, q: &str, kind: &str) -> Result<Value, String> {
    wake_data_in(ws, &[], q, kind)
}

/// `wake_data` for `ws` together with more directories (`also`): the app's
/// Wake reads a workspace's cwd with its pages' roots. `ws` stays the one
/// directory the answer names and the picker selects. The board's
/// /artifacts/data route calls `wake_data`, which searches `ws` alone.
pub fn wake_data_in(ws: &str, also: &[String], q: &str, kind: &str) -> Result<Value, String> {
    let dirs: Vec<&str> = if ws.is_empty() { Vec::new() } else { std::iter::once(ws).chain(also.iter().map(String::as_str)).collect() };
    let mut rows = crew_store::search_in(q, &dirs, (!kind.is_empty()).then_some(kind), WAKE_LIMIT)
        .map_err(|e| e.to_string())?;
    let truncated = rows.len() >= WAKE_LIMIT;
    // Cut at the limit: the kinds the person navigates by come back whole.
    if truncated && kind.is_empty() {
        let mut more = Vec::new();
        for k in WAKE_KEEP {
            more.extend(crew_store::search_in(q, &dirs, Some(k), WAKE_KEEP_LIMIT).map_err(|e| e.to_string())?);
        }
        rows = with_kept(rows, more);
    }
    let wss = crew_store::workspaces().map_err(|e| e.to_string())?;
    let key = if ws.is_empty() { String::new() } else { crew_store::wskey(ws) };
    Ok(json!({
        "ws": key,
        "rows": rows.iter().map(wake_row).collect::<Vec<_>>(),
        "limit": WAKE_LIMIT,
        "truncated": truncated,
        "workspaces": wss.iter().map(|w| {
            let base = w.ws.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string();
            json!({"ws": w.ws, "n": w.n, "last": w.last.clone().unwrap_or_default(),
                   "name": if base.is_empty() { w.ws.clone() } else { base },
                   "here": Path::new(&w.ws).is_dir()})
        }).collect::<Vec<_>>(),
    }))
}

/// `rows` with the rows of `more` it lacks, newest first as the read orders
/// them (created_at, then id).
fn with_kept(mut rows: Vec<crew_store::Row>, more: Vec<crew_store::Row>) -> Vec<crew_store::Row> {
    let have: std::collections::HashSet<i64> = rows.iter().map(|r| r.id).collect();
    rows.extend(more.into_iter().filter(|r| !have.contains(&r.id)));
    rows.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
    rows
}

fn row_by(rid: &str) -> Result<crew_store::Row, (bool, String)> {
    let Some(id) = crate::pyval::parse_int(rid) else { return Err((false, "bad id".into())) };
    match crew_store::row(id) {
        Ok(Some(r)) => Ok(r),
        Ok(None) => Err((false, "no such row".into())),
        Err(e) => Err((false, format!("could not open: {e}"))),
    }
}

/// What a row opens to: a page on this server, a file shown in the Wake's
/// tab, a URL for the browser, or a file for the editor.
#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    /// A path on the intent server: /plan/<slug>[suffix], /review/<id>, /ask/<id>.
    Page(String),
    /// A local file the Wake's tab can show (HTML, SVG, an image, a video, a PDF).
    File(String),
    Browser(String),
    Editor(String),
    /// A folder to show in Finder (a chart's).
    Folder(String),
}

/// Where a row leads, by kind, without opening anything. `sub` picks a
/// plan's surface: "" or "working", "review", "md".
pub fn resolve_row(r: &crew_store::Row, sub: &str) -> Result<Target, String> {
    let loc = r.locator.as_str();
    match r.kind.as_str() {
        "plan" if sub == "scenarios" => {
            // The Sheet adds the page's key (crew_board::scenarios).
            if slug_ok(loc) && crate::scenarios::standing(loc).is_some() {
                Ok(Target::Page(format!("/scenarios/{loc}")))
            } else {
                Err(format!("no sealed scenarios for {loc}"))
            }
        }
        "plan" => {
            let suffix = match sub {
                "" | "working" => Some(""),
                "review" => Some(".review.html"),
                "md" => Some(".md"),
                _ => None,
            };
            let Some(suffix) = suffix.filter(|_| slug_ok(loc)) else { return Err("unknown plan surface".into()) };
            if !suffix.is_empty() && plan_asset(&format!("{loc}{suffix}")).is_none() {
                return Err(format!("no {sub} for {loc}"));
            }
            Ok(Target::Page(format!("/plan/{loc}{suffix}")))
        }
        "review" => match crate::review::review_path(loc, ".html") {
            Some(_) => Ok(Target::Page(format!("/review/{loc}"))),
            None => Err("the review page is gone".into()),
        },
        "ask" => match crate::ask::ask_path(loc, ".html") {
            Some(_) => Ok(Target::Page(format!("/ask/{loc}"))),
            None => Err("the ask page is gone".into()),
        },
        "commit" => {
            let sha = if r.sha.is_empty() { loc.to_string() } else { r.sha.clone() };
            let ws = r.ws.as_str();
            let sha_ok = (7..=40).contains(&sha.len()) && sha.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c));
            if !ws.is_empty() && Path::new(ws).is_dir() && sha_ok && has_commit(ws, &sha) && has_commit(ws, &format!("{sha}^")) {
                let rid = lookout_commit(ws, &sha);
                if !rid.is_empty() && crate::review::review_path(&rid, ".html").is_some() {
                    return Ok(Target::Page(format!("/review/{rid}")));
                }
            }
            if !r.url.is_empty() {
                return Ok(Target::Browser(r.url.clone()));
            }
            Err("the worktree is gone and no GitHub remote was recorded".into())
        }
        "turn" => {
            let Some((sid, n)) = turn_locator(loc) else { return Err("not a turn".into()) };
            let ws = r.ws.as_str();
            if ws.is_empty() || !Path::new(ws).is_dir() {
                return Err("the worktree is gone".into());
            }
            let rid = lookout_turn(ws, sid, n);
            if !rid.is_empty() && crate::review::review_path(&rid, ".html").is_some() {
                return Ok(Target::Page(format!("/review/{rid}")));
            }
            Err("the turn's snapshots are gone".into())
        }
        "artifact" => Ok(Target::Browser(r.url.clone())),
        // A chartroom chart: its studio (`chartroom open`), its latest
        // publish, or its folder.
        "chart" => {
            if r.path.is_empty() || !Path::new(&r.path).is_dir() {
                return Err("the chart's folder is gone".into());
            }
            match sub {
                "folder" => Ok(Target::Folder(r.path.clone())),
                "published" if r.url.starts_with("https://claude.ai/") => Ok(Target::Browser(r.url.clone())),
                "published" => Err("this chart has not been published".into()),
                _ => studio_url(loc).map(Target::Browser),
            }
        }
        _ => {
            if !r.path.is_empty() && Path::new(&r.path).is_file() {
                if VIEW_IN_WAKE.contains(&ext(&r.path).as_str()) || app_draws(&r.path) {
                    return Ok(Target::File(r.path.clone()));
                }
                return Ok(Target::Editor(r.path.clone()));
            }
            if !r.url.is_empty() {
                return Ok(Target::Browser(r.url.clone()));
            }
            Err(format!("gone: {}", if r.path.is_empty() { loc } else { r.path.as_str() }))
        }
    }
}

/// `resolve_row` for the row an id names.
pub fn resolve_artifact(rid: &str, sub: &str) -> Result<Target, (bool, String)> {
    let r = row_by(rid)?;
    resolve_row(&r, sub).map_err(|e| (false, e))
}

/// Open what a row leads to: pages in the browser, local files in their
/// default app (a browser for HTML), URLs in the browser, other files in the
/// editor.
pub fn open_target(t: &Target, port: u16) -> (bool, String) {
    let base = format!("http://127.0.0.1:{port}");
    match t {
        Target::Page(p) => wake_tab(WAKE_VIEW, &format!("{base}{p}"), ""),
        Target::File(f) if app_draws(f) => open_in_editor(f),
        Target::File(f) => open_local(f),
        Target::Browser(u) => browser(u),
        Target::Editor(f) => open_in_editor(f),
        Target::Folder(d) => {
            if !d.starts_with('/') || d.chars().any(|c| c.is_control()) || !Path::new(d).is_dir() {
                return (false, format!("not a folder to open: {d:?}"));
            }
            if run_ok("open", &[d], None) { (true, format!("opened {d}")) } else { (false, format!("could not open {d}")) }
        }
    }
}

/// A chart card's facts, from the chart folder `folder` (its chart.json and
/// threads.json): kind, title, purpose, status, the option picked, how many
/// versions and panes, open threads, and its latest publish. None unless the
/// folder is a chart in a room chartroom lists, so a page cannot name any
/// folder it likes.
pub fn chart_card(folder: &str) -> Option<Value> {
    let home = crew_store::paths::Paths::from_env().chartroom;
    chart_card_in(&home, folder)
}

pub fn chart_card_in(home: &str, folder: &str) -> Option<Value> {
    let dir = Path::new(folder).parent()?.to_string_lossy().into_owned();
    let id = Path::new(folder).file_name()?.to_string_lossy().into_owned();
    // A chart id as chartroom makes them (ID_OK): a folder chartroom could
    // not have made is no chart, whatever a page names.
    let id_ok = !id.is_empty() && id.len() <= 64 && !id.starts_with('-')
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if !id_ok {
        return None;
    }
    let room = crew_store::stores::chart_rooms(home).into_iter().find(|(_, d, _)| d.trim_end_matches('/') == dir)?;
    let read = |n: &str| std::fs::read(Path::new(folder).join(n)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    let c = read("chart.json").filter(Value::is_object)?;
    let t = read("threads.json").unwrap_or(Value::Null);
    let str_of = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let versions = c.get("versions").and_then(Value::as_array).cloned().unwrap_or_default();
    let latest = versions.last().cloned().unwrap_or(Value::Null);
    let panes = latest.get("panes").and_then(Value::as_array).cloned().unwrap_or_default();
    // The option picked, with its label from the version it was picked on.
    let chosen = c.get("chosen").filter(|v| v.is_object()).map(|ch| {
        let n = ch.get("version").and_then(Value::as_i64).unwrap_or(0);
        let key = str_of(ch, "pane");
        let label = versions.iter().find(|v| v.get("n").and_then(Value::as_i64) == Some(n))
            .and_then(|v| v.get("panes").and_then(Value::as_array))
            .and_then(|ps| ps.iter().find(|p| p.get("key").and_then(Value::as_str) == Some(key.as_str())))
            .map(|p| str_of(p, "label")).unwrap_or_default();
        json!({ "version": n, "key": key, "label": label })
    });
    let threads = t.get("threads").and_then(Value::as_array).cloned().unwrap_or_default();
    let open: Vec<&Value> = threads.iter().filter(|x| x.get("resolved").and_then(Value::as_bool) != Some(true)).collect();
    // An open thread whose last word is the person's waits on the session.
    let waiting = open.iter().filter(|x| {
        x.get("messages").and_then(Value::as_array).and_then(|m| m.iter().rev().find(|m| str_of(m, "kind") != "status"))
            .map(|m| str_of(m, "by") == "human").unwrap_or(false)
    }).count();
    // Each pane of a version as the chat card draws it: key, label, role.
    let panes_of = |v: &Value| -> Value {
        if v.is_null() {
            return Value::Null;
        }
        let ps: Vec<Value> = v.get("panes").and_then(Value::as_array).into_iter().flatten()
            .map(|p| json!({ "key": str_of(p, "key"), "label": str_of(p, "label"), "role": str_of(p, "role") }))
            .collect();
        json!({ "n": v.get("n").and_then(Value::as_i64).unwrap_or(0), "panes": ps })
    };
    let previous = if versions.len() >= 2 { versions[versions.len() - 2].clone() } else { Value::Null };
    // The threads as the chat card lists them, the newest CARD_THREADS. `waits`
    // is chartroom's own word (ops.mjs waitsOnPerson): "person" when Claude
    // spoke last on an open thread, "claude" when the person did.
    let newest = |v: &[Value], n: usize| v[v.len().saturating_sub(n)..].to_vec();
    let list: Vec<Value> = newest(&threads, CARD_THREADS).iter().map(|x| {
        let all = x.get("messages").and_then(Value::as_array).cloned().unwrap_or_default();
        let msgs: Vec<Value> = newest(&all, CARD_MESSAGES).iter()
            .map(|m| json!({ "id": str_of(m, "id"), "by": str_of(m, "by"), "text": clip(&str_of(m, "text"), CARD_TEXT),
                "kind": str_of(m, "kind"), "to": str_of(m, "to"), "at": str_of(m, "at") }))
            .collect();
        let resolved = x.get("resolved").and_then(Value::as_bool) == Some(true);
        let last = msgs.iter().rev().find(|m| m["kind"] != "status").map(|m| m["by"].as_str().unwrap_or("").to_string()).unwrap_or_default();
        let waits = if resolved { "" } else if last == "agent" { "person" } else if last == "human" { "claude" } else { "" };
        let pin = x.get("pin").filter(|p| p.is_object())
            .map(|p| json!({ "text": clip(&str_of(p, "text"), 120), "path": str_of(p, "path") }))
            .unwrap_or(Value::Null);
        json!({ "id": str_of(x, "id"), "version": x.get("version").and_then(Value::as_i64).unwrap_or(0),
            "pane": str_of(x, "pane"), "pin": pin, "resolved": resolved, "waits": waits, "messages": msgs })
    }).collect();
    let published = c.get("published").and_then(Value::as_array)
        .and_then(|a| a.iter().rev().find_map(|p| p.get("url").and_then(Value::as_str)))
        .filter(|u| u.starts_with("https://claude.ai/")).unwrap_or("");
    Some(json!({
        "path": folder, "room": room.0, "id": id,
        "kind": str_of(&c, "kind"), "title": str_of(&c, "title"), "purpose": str_of(&c, "purpose"),
        "status": str_of(&c, "status"), "decision": str_of(&c, "decision"), "chosen": chosen,
        "versions": versions.len(), "panes": panes.len(),
        "role": panes.first().map(|p| str_of(p, "role")).unwrap_or_default(),
        "open": open.len(), "waiting": waiting, "threads": threads.len(),
        "published": published,
        "latest": panes_of(&latest), "previous": panes_of(&previous), "threadList": list,
    }))
}

/// The most threads, messages a thread and characters a message a chart card
/// carries: about 1 MB at worst, read again on each hub:charts.
const CARD_THREADS: usize = 50;
const CARD_MESSAGES: usize = 20;
const CARD_TEXT: usize = 1000;

/// `s` cut to `max` characters, on a character boundary.
fn clip(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// chartroom's CLI, the first that exists: $CHARTROOM_CLI; beside the
/// deep-plan engine (both plugins run from the same seamux checkout); the
/// plugin root chartroom's own server recorded in serve.json (an install
/// that is not a checkout, once chartroom has served a studio).
pub fn chartroom_cli() -> Option<std::path::PathBuf> {
    let from_env = std::env::var_os("CHARTROOM_CLI").filter(|s| !s.is_empty()).map(std::path::PathBuf::from);
    let beside = crew_core::dp_engine::root().parent().map(|p| p.join("chartroom").join("chartroom.mjs"));
    let home = crew_store::paths::Paths::from_env().chartroom;
    let served = std::fs::read(Path::new(&home).join("serve.json")).ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("root").and_then(Value::as_str).map(|r| Path::new(r).join("chartroom.mjs")));
    [from_env, beside, served].into_iter().flatten().find(|p| p.is_file())
}

/// chartroom's anchor script (page/anchor.js beside its CLI), as the studio
/// puts it in every pane: the chat's chart frames load the same one, so
/// pins and compare speak the studio's anchor contract.
pub fn chartroom_anchor() -> Option<String> {
    let cli = chartroom_cli()?;
    std::fs::read_to_string(cli.parent()?.join("page").join("anchor.js")).ok()
}

/// `node <chartroom> <args>` in `cwd`, with `env` added: (code, stdout,
/// stderr), or why it could not run. A CHARTROOM_CLI in `env` names the CLI
/// (a test's checkout copy), so no test leans on the process's own.
pub fn chartroom_run(cwd: &Path, args: &[&str], env: &[(&str, &str)], timeout: Duration) -> Result<(i32, String, String), String> {
    let named = env.iter().find(|(k, _)| *k == "CHARTROOM_CLI").map(|(_, v)| std::path::PathBuf::from(v)).filter(|p| p.is_file());
    let cli = named.or_else(chartroom_cli).ok_or("chartroom was not found: run chartroom open once, or set CHARTROOM_CLI")?;
    let node = crate::act::node().unwrap_or_else(|| "node".into());
    let mut cmd = std::process::Command::new(node);
    cmd.arg(&cli).args(args).current_dir(cwd);
    for (k, v) in env {
        cmd.env(k, v);
    }
    spawn_wait(cmd, timeout).ok_or_else(|| format!("chartroom {} did not finish", args.first().unwrap_or(&"")))
}

/// The studio's URL for chart `loc` (<room>/<id>): `chartroom open <id>
/// --no-open --json` run in the worktree the room was opened from, which
/// starts the studio's server when it is not running.
fn studio_url(loc: &str) -> Result<String, String> {
    let (room, id) = loc.split_once('/').ok_or("not a chart")?;
    let ok = |s: &str, max: usize| !s.is_empty() && s.len() <= max && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if !ok(room, 64) || !ok(id, 64) || id.starts_with('-') {
        return Err("not a chart".into());
    }
    let home = crew_store::paths::Paths::from_env().chartroom;
    let top = crew_store::stores::chart_rooms(&home).into_iter().find(|(r, _, _)| r == room).map(|(_, _, t)| t)
        .ok_or("chartroom no longer lists this chart's room")?;
    if !Path::new(&top).is_dir() {
        return Err("the chart's worktree is gone".into());
    }
    let cli = chartroom_cli().ok_or("chartroom was not found: run chartroom open once, or set CHARTROOM_CLI")?;
    let node = crate::act::node().unwrap_or_else(|| "node".into());
    let mut cmd = std::process::Command::new(node);
    cmd.arg(&cli).args(["open", id, "--no-open", "--json"]).current_dir(&top);
    let (code, out, err) = spawn_wait(cmd, Duration::from_secs(20)).ok_or("chartroom open did not run")?;
    if code != 0 {
        return Err(format!("chartroom open: {}", err.trim().lines().last().unwrap_or("failed")));
    }
    let url = serde_json::from_str::<Value>(&out).ok().and_then(|v| v.get("url").and_then(Value::as_str).map(String::from)).unwrap_or_default();
    if url.starts_with("http://127.0.0.1:") && !url.chars().any(|c| c.is_control() || c == ' ') {
        Ok(url)
    } else {
        Err("chartroom gave no studio here (a remote host has none)".into())
    }
}

/// `open <path>` for a file a Wake row names: an absolute path to a file
/// that is there, so `open` never reads it as a flag or a URL.
fn open_local(f: &str) -> (bool, String) {
    if !local_ok(f) {
        return (false, format!("not a file to open: {f:?}"));
    }
    if crate::act::run_ok("open", &[f], None) {
        (true, format!("opened {f}"))
    } else {
        (false, format!("could not open {f}"))
    }
}

fn local_ok(f: &str) -> bool {
    f.starts_with('/') && !f.chars().any(|c| c.is_control()) && Path::new(f).is_file()
}

/// Open the row an id names, by kind.
pub fn open_artifact(rid: &str, port: u16, sub: &str) -> (bool, String) {
    match resolve_artifact(rid, sub) {
        Ok(t) => open_target(&t, port),
        Err(e) => e,
    }
}

/// The workspace the board lists for a directory, or "".
fn workspace_for(ws: &str) -> String {
    let want = realpath(Path::new(ws));
    for (wid, row) in targets() {
        if let Some(cwd) = row.get("cwd").and_then(Value::as_str).filter(|c| !c.is_empty()) {
            if realpath(Path::new(cwd)) == want {
                return wid;
            }
        }
    }
    String::new()
}

/// `shlex.quote`.
fn shlex_quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "@%+=:,./-_".contains(c)) {
        return s.to_string();
    }
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

/// Publish one row's file to claude.ai: a terminal in the row's workspace
/// runs an interactive claude limited to Artifact and Read, prompt given.
pub fn publish_artifact(rid: i64) -> (bool, String) {
    let r = match crew_store::row(rid) {
        Ok(Some(r)) => r,
        Ok(None) => return (false, "no such row".into()),
        Err(e) => return (false, format!("publish failed: {e}")),
    };
    if !publishable(&r) {
        return (false, "only a present HTML, markdown or image file can be published".into());
    }
    let path = r.path.as_str();
    if path.chars().any(|c| (c as u32) < 32) {
        return (false, "a path with control characters is not sent to a terminal".into());
    }
    let cwd = if !r.ws.is_empty() && Path::new(&r.ws).is_dir() { r.ws.clone() } else { crew_core::py::home().to_string_lossy().into_owned() };
    let prompt = format!("Publish the file {path} to claude.ai with the Artifact tool, exactly as it is: read it \
first and do not edit or rewrite it. Then reply with only the URL.");
    let name = Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    publish_in_terminal(&cwd, &prompt, &name)
}

/// Run a publish where the person sees it: a terminal in `cwd`'s workspace
/// (else a new workspace) runs an interactive claude limited to the
/// Artifact and Read tools, with `prompt`. `name` is what the answer calls
/// the thing being published. The URL reaches the store through the
/// transcript index, as any Artifact publish does.
pub fn publish_in_terminal(cwd: &str, prompt: &str, name: &str) -> (bool, String) {
    if prompt.chars().any(|c| (c as u32) < 32) {
        return (false, "a prompt with control characters is not sent to a terminal".into());
    }
    let cmd = format!("claude --tools Artifact Read --strict-mcp-config {}", shlex_quote(prompt));
    let wid = workspace_for(cwd);
    // A pane in the workspace, else a new workspace, brought forward in the app.
    let b = crate::backend::tmux();
    let started = if crew_core::ident::is_uuid(&wid) {
        b.start_session(&wid, cwd, &cmd).map(|pane| (wid.clone(), Some(pane)))
    } else {
        b.open_workspace(Path::new(cwd), &cmd).map(|(r, id)| (id.unwrap_or(r), None))
    };
    match started {
        Ok((ws, pane)) => {
            crew_core::focus::open(&ws, pane.as_deref());
            (true, format!("publishing {name} in a terminal; the URL lands here when it finishes"))
        }
        Err(e) => (false, format!("could not open a terminal: {}", e.chars().take(160).collect::<String>())),
    }
}

/// POST /artifacts/keep {t, id} | {t, ws, all: true}: (code, reply).
pub fn keep(body: &Map<String, Value>) -> (u16, Value) {
    if body.get("all") == Some(&Value::Bool(true)) {
        let Some(ws) = body.get("ws").and_then(Value::as_str).filter(|w| !w.is_empty()) else {
            return (400, json!({"error": "no workspace"}));
        };
        return match crew_store::keep_all(ws) {
            Ok(res) => {
                let kept = res.iter().filter(|r| r.ok).count();
                log(&format!("OK   artifacts keep all {ws}: {kept} kept, {} refused", res.len() - kept));
                (200, json!({"ok": true, "results": res.iter().map(|r| r.to_json()).collect::<Vec<_>>()}))
            }
            Err(e) => {
                log(&format!("FAIL artifacts keep: {e}"));
                (500, json!({"error": format!("keep failed: {e}")}))
            }
        };
    }
    let Some(rid) = body.get("id").and_then(|v| if v.is_i64() || v.is_u64() { v.as_i64() } else { None }) else {
        return (400, json!({"error": "bad id"}));
    };
    match crew_store::keep(rid) {
        Ok(res) => {
            log(&format!("{} artifacts keep {rid}: {}", if res.ok { "OK  " } else { "FAIL" },
                         res.path.clone().filter(|p| !p.is_empty()).or(res.why.clone()).unwrap_or_default()));
            (if res.ok { 200 } else { 400 }, res.to_json())
        }
        Err(e) => {
            log(&format!("FAIL artifacts keep: {e}"));
            (500, json!({"error": format!("keep failed: {e}")}))
        }
    }
}

/// The Wake's page: the template with the token and workspace in its boot block.
pub fn wake_page(ws: &str, token: &str) -> std::io::Result<String> {
    let tmpl = std::fs::read_to_string(crew_file("board/artifacts.tmpl.html"))?;
    let boot = crew_core::pyjson::dumps(&json!({"t": token, "ws": ws}))
        .replace('<', "\\u003c").replace('>', "\\u003e").replace('&', "\\u0026");
    Ok(tmpl.replace(ARTIFACTS_SLOT, &ARTIFACTS_SLOT.replace("__BOOT__", &boot)))
}

/// The wake chip: the Wake for a row's workspace, in its own tab.
pub fn for_row(cwd: &str, wsid: &str, r: &str, port: u16) -> (bool, String) {
    let url = format!("http://127.0.0.1:{port}/artifacts?ws={}", quote(cwd, ""));
    wake_tab(WAKE_TAB, &url, if uuid_ok(wsid) { wsid } else { r })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_absolute_existing_file_opens_locally() {
        let here = file!();
        let abs = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/wake.rs");
        assert!(local_ok(abs.to_str().unwrap()));
        assert!(!local_ok(here), "relative");
        assert!(!local_ok("/no/such/file.html"));
        assert!(!local_ok(env!("CARGO_MANIFEST_DIR")), "a directory");
        assert!(!local_ok("/tmp/a\nb"));
    }

    #[test]
    fn only_plain_claude_and_github_urls_open() {
        assert!(browser_url_ok("https://claude.ai/public/artifacts/x") && browser_url_ok("https://github.com/o/r/pull/1"));
        assert!(!browser_url_ok("https://evil.example\\@claude.ai/x"));
        assert!(!browser_url_ok("https://user@claude.ai/x") && !browser_url_ok("http://claude.ai/x"));
        assert!(!browser_url_ok("https://claude.ai.evil.example/x") && !browser_url_ok("https://claude.ai/a b"));
    }

    #[test]
    fn shlex_quotes_like_python() {
        assert_eq!(shlex_quote("plain-word_1.txt"), "plain-word_1.txt");
        assert_eq!(shlex_quote("it's here"), "'it'\"'\"'s here'");
        assert_eq!(shlex_quote(""), "''");
    }

    fn row(kind: &str, locator: &str, path: &str, url: &str) -> crew_store::Row {
        crew_store::Row {
            id: 1,
            ws: String::new(),
            repo: String::new(),
            kind: kind.into(),
            title: String::new(),
            locator: locator.into(),
            path: path.into(),
            url: url.into(),
            sha: String::new(),
            was_path: String::new(),
            created_at: String::new(),
            updated_at: String::new(),
            session_id: String::new(),
            branch: String::new(),
            prompt: String::new(),
            source: String::new(),
            kept_at: None,
        }
    }

    /// A chart card reads only a folder in a room chartroom lists, and says
    /// the pick by its label, the open threads and those waiting on Claude.
    #[test]
    fn a_chart_card_says_its_pick_and_its_open_threads() {
        let root = std::env::temp_dir().join(format!("wake-chart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (home, dir) = (root.join("home"), root.join("repo/.chartroom"));
        let folder = dir.join("checkout");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("rooms.json"), json!({ "r1": { "dir": dir, "top": root.join("repo") } }).to_string()).unwrap();
        std::fs::write(folder.join("chart.json"), json!({
            "kind": "ux", "title": "Checkout layout", "purpose": "Pick the payment page", "status": "chosen",
            "chosen": { "version": 1, "pane": "b" },
            "versions": [
                { "n": 1, "panes": [{ "key": "a", "label": "Single column", "role": "option" }, { "key": "b", "label": "Two columns", "role": "option" }] },
                { "n": 2, "panes": [{ "key": "a", "label": "Single column", "role": "option" }] }],
            "published": [{ "url": "https://claude.ai/artifact/x" }],
        }).to_string()).unwrap();
        std::fs::write(folder.join("threads.json"), json!({ "threads": [
            { "id": "t1", "resolved": false, "messages": [{ "by": "human", "text": "bigger" }] },
            { "id": "t2", "resolved": false, "messages": [{ "by": "human", "text": "?" }, { "by": "agent", "text": "done" }] },
            { "id": "t3", "resolved": true, "messages": [{ "by": "human", "text": "ok" }] }] }).to_string()).unwrap();
        let h = home.to_string_lossy();
        let c = chart_card_in(&h, &folder.to_string_lossy()).expect("a card");
        assert_eq!(c["chosen"], json!({ "version": 1, "key": "b", "label": "Two columns" }));
        assert_eq!((c["versions"].as_u64(), c["panes"].as_u64(), c["open"].as_u64(), c["waiting"].as_u64()), (Some(2), Some(1), Some(2), Some(1)));
        assert_eq!((c["room"].as_str(), c["published"].as_str(), c["role"].as_str()), (Some("r1"), Some("https://claude.ai/artifact/x"), Some("option")));
        // What the chat card draws: both versions' panes, and the threads.
        assert_eq!(c["latest"], json!({ "n": 2, "panes": [{ "key": "a", "label": "Single column", "role": "option" }] }));
        assert_eq!(c["previous"]["n"], 1);
        assert_eq!(c["previous"]["panes"][1]["key"], "b");
        let t = c["threadList"].as_array().unwrap();
        assert_eq!(t.iter().map(|x| x["waits"].as_str().unwrap()).collect::<Vec<_>>(), vec!["claude", "person", ""], "chartroom's word: Claude spoke last waits on the person");
        assert_eq!((t[1]["messages"][1]["by"].as_str(), t[1]["messages"][1]["text"].as_str(), t[2]["resolved"].as_bool()), (Some("agent"), Some("done"), Some(true)));
        assert!(t[0]["pin"].is_null(), "no pin: the whole pane");
        assert!(chart_card_in(&h, &root.join("elsewhere/checkout").to_string_lossy()).is_none(), "a folder in no room");
        std::fs::create_dir_all(dir.join("Not_An_Id")).unwrap();
        std::fs::write(dir.join("Not_An_Id/chart.json"), "{}").unwrap();
        assert!(chart_card_in(&h, &dir.join("Not_An_Id").to_string_lossy()).is_none(), "a folder chartroom could not have made is no chart");
        assert!(chart_card_in(&h, &dir.join("..").to_string_lossy()).is_none(), "nor the room's parent");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A read cut at its limit takes back the kept kinds it lacked, once
    /// each, in the read's order.
    #[test]
    fn a_cut_read_takes_back_the_kept_kinds() {
        let at = |id: i64, kind: &str, when: &str| crew_store::Row { id, created_at: when.into(), ..row(kind, "", "", "") };
        let read = vec![at(9, "temp", "2026-11-27T10:00:00Z"), at(8, "temp", "2026-11-27T09:00:00Z")];
        let more = vec![at(8, "temp", "2026-11-27T09:00:00Z"), at(3, "plan", "2026-11-25T08:00:00Z"), at(5, "review", "2026-11-27T09:30:00Z")];
        let ids: Vec<i64> = with_kept(read, more).iter().map(|r| r.id).collect();
        assert_eq!(ids, vec![9, 5, 8, 3], "newest first, no row twice");
        assert!(WAKE_KEEP.contains(&"plan") && WAKE_KEEP.contains(&"review") && WAKE_KEEP.contains(&"pr") && WAKE_KEEP.contains(&"ask"));
    }

    /// resolve_row names what open_artifact opens, for every row kind,
    /// without opening anything.
    #[test]
    fn a_row_resolves_to_what_it_opens() {
        let dir = std::env::temp_dir().join(format!("crew-board-resolve-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let html = dir.join("page.html");
        let code = dir.join("main.rs");
        std::fs::write(&html, "<p>x</p>").unwrap();
        std::fs::write(&code, "fn main() {}").unwrap();
        let (h, c) = (html.to_string_lossy().into_owned(), code.to_string_lossy().into_owned());
        let video = dir.join("demo.mp4");
        std::fs::write(&video, b"\0\0\0\x18ftypmp42").unwrap();
        let v = video.to_string_lossy().into_owned();
        assert_eq!(resolve_row(&row("video", "v", &v, ""), ""), Ok(Target::File(v.clone())), "a video previews in the Wake");

        assert_eq!(resolve_row(&row("plan", "seamux-views", "", ""), ""), Ok(Target::Page("/plan/seamux-views".into())));
        assert_eq!(resolve_row(&row("plan", "seamux-views", "", ""), "working"), Ok(Target::Page("/plan/seamux-views".into())));
        assert!(resolve_row(&row("plan", "../x", "", ""), "").is_err());
        assert!(resolve_row(&row("plan", "p", "", ""), "pdf").is_err());
        assert!(resolve_row(&row("review", "no-such-review-xyz", "", ""), "").unwrap_err().contains("gone"));
        assert_eq!(resolve_row(&row("artifact", "a", "", "https://claude.ai/a/1"), ""), Ok(Target::Browser("https://claude.ai/a/1".into())));
        assert_eq!(resolve_row(&row("image", "i", &h, ""), ""), Ok(Target::File(h.clone())));
        assert_eq!(resolve_row(&row("file", "f", &c, ""), ""), Ok(Target::Editor(c.clone())));
        assert_eq!(resolve_row(&row("doc", "d", "/no/such/file.md", "https://example.com/d"), ""), Ok(Target::Browser("https://example.com/d".into())));
        assert!(resolve_row(&row("doc", "d", "/no/such/file.md", ""), "").unwrap_err().starts_with("gone"));
        assert!(resolve_row(&row("commit", "abc", "", ""), "").is_err(), "no worktree and no remote");
        assert_eq!(resolve_row(&row("commit", "abc", "", "https://github.com/o/r/commit/abc"), ""), Ok(Target::Browser("https://github.com/o/r/commit/abc".into())));
        assert!(resolve_row(&row("turn", "../x/1", "", ""), "").unwrap_err().contains("not a turn"));
        assert!(resolve_row(&row("turn", "s-1/1", "", ""), "").unwrap_err().contains("worktree is gone"), "a turn row with no worktree");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A turn row's locator and the review id the Wake gives it, which both
    /// indexers skip (crew-store's wake_review, the retired artifacts.py's WAKE_REVIEW).
    #[test]
    fn a_turn_locator_and_its_review_id() {
        assert_eq!(turn_locator("0b9c2f1e-aaaa-bbbb/12"), Some(("0b9c2f1e-aaaa-bbbb", 12)));
        for bad in ["", "s", "s/", "/3", "s/0", "s/-1", "s/+3", "s/03", "a.b/1", "s/1x", &format!("{}/1", "x".repeat(81))] {
            assert_eq!(turn_locator(bad), None, "{bad}");
        }
        assert_eq!(turn_review_id("0B9C2F1E-aaaa", 3), "wake-t0b9c2f1e-3");
        assert_eq!(turn_review_id("ab", 7), "wake-tab-7");
    }
}
