//! The Voyages tab's commands: crew-store's voyages (crew_store::voyage), read
//! in this process, with what only the app adds to an item.
//!
//! A plan item carries its scenarios' last verdict from deep-plan's sealed
//! folder (each scenario's pass, checks met of total, the failing checks'
//! labels and causes, and whether a recording and shots were kept), and a
//! chart item its card (status, the option picked). Those are the person's:
//! the `seamux voyage` CLI a Claude session runs never reads the sealed
//! folder, so a building session cannot see scenario text through it.

use std::path::Path;

use serde_json::{json, Value};

fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> impl std::future::Future<Output = Result<T, String>> {
    async move { tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())? }
}

/// Every voyage with its item and feed counts, the most recently changed first.
#[tauri::command]
pub async fn voyage_list() -> Result<Value, String> {
    blocking(|| {
        let v = crew_store::voyage::list().map_err(|e| e.to_string())?;
        Ok(Value::Array(v.iter().map(|l| l.to_json()).collect()))
    })
    .await
}

/// One voyage: its feeds' new rows brought in, then its items, each plan
/// with its scenarios and each chart with its card.
#[tauri::command]
pub async fn voyage_show(slug: String) -> Result<Value, String> {
    blocking(move || shown(&slug)).await
}

/// A voyage as the tab reads it: the store's, each item enriched.
fn shown(slug: &str) -> Result<Value, String> {
    let s = crew_store::voyage::show(slug, false).map_err(|e| e.to_string())?;
    let mut v = s.to_json();
    let sealed = crew_board::scenarios::sealed_dir();
    if let Some(items) = v["items"].as_array_mut() {
        for it in items.iter_mut() {
            enrich(it, &sealed);
        }
    }
    Ok(v)
}

/// The voyage's hub page, built as an export would send it.
fn hub_of(slug: &str) -> Result<(Value, seamux_app::voyage_hub::Hub), String> {
    let v = shown(slug)?;
    let home = crew_core::py::home().to_string_lossy().trim_end_matches('/').to_string();
    let real = std::fs::canonicalize(&home).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let hub = seamux_app::voyage_hub::build(&v, &crew_board::scenarios::sealed_dir(), &[&real, &home]);
    Ok((v, hub))
}

/// What an export would send, for the ask before it: the item count, each
/// picture and recording with its size, what stays behind past the caps,
/// the total, and the page it would update (hub_url) if any. Sends nothing.
#[tauri::command]
pub async fn voyage_export_preview(slug: String) -> Result<Value, String> {
    blocking(move || {
        let (v, hub) = hub_of(&slug)?;
        Ok(json!({
            "title": v["title"], "url": v["hub_url"], "items": hub.items,
            "media": hub.media.iter().map(|m| json!({
                "name": m.published.trim_start_matches("media/"), "bytes": m.bytes, "video": m.video,
            })).collect::<Vec<_>>(),
            "kept": hub.kept, "recordings": hub.recordings, "bytes": hub.bytes(), "key": hub.key(),
        }))
    })
    .await
}

/// Export after the person said yes to the ask whose `key` they saw: write
/// the hub page to the voyage's hub folder, then publish it with a
/// background claude -p limited to Artifact and Read, which the guard holds
/// to that page, its files map and the pictures it names (in place when the
/// voyage has a URL). Answers once the page has landed, with its URL.
#[tauri::command]
pub async fn voyage_export(slug: String, key: String) -> Result<Value, String> {
    blocking(move || {
        let (v, hub) = hub_of(&slug)?;
        // What leaves is what the ask showed: a voyage that changed since asks again.
        if hub.key() != key {
            return Err("the voyage changed since you looked; press Export again to see what would be sent".into());
        }
        let dir = crew_store::voyage::hub_dir(&slug);
        let index = seamux_app::voyage_hub::write(&hub, &dir).map_err(|e| format!("the hub page could not be written: {e}"))?;
        let url = v["hub_url"].as_str().unwrap_or("").to_string();
        let to = if url.starts_with("https://claude.ai/") { url.clone() } else { String::new() };
        let prompt = seamux_app::voyage_hub::publish_prompt(&index, hub.media.len(), &to);
        let dirs = dir.to_string_lossy().into_owned();
        let ran = run_claude(&prompt, PUBLISH_TOOLS, PUBLISH_TOOLS, &[("VOYAGE_GUARD", "publish"), ("VOYAGE_URL", &to), ("VOYAGE_DIR", &dirs)], PUBLISH_LIMIT, true)
            .and_then(|answer| seamux_app::voyage_hub::published_url(&answer, &to));
        let landed = match ran {
            Ok(u) => u,
            Err(why) => {
                let _ = std::fs::remove_file(&index);
                let _ = std::fs::remove_file(dir.join("files.json"));
                return Err(format!("not published: {why}"));
            }
        };
        crew_store::voyage::published(&slug, &landed).map_err(err)?;
        Ok(json!({"url": landed, "media": hub.media.len(), "kept": hub.kept.len()}))
    })
    .await
}

/// The tools a publish run has, all of them allowed: the guard holds each.
const PUBLISH_TOOLS: &str = "Artifact Read";

fn err(e: crew_store::voyage::Refused) -> String {
    e.to_string()
}

/// The sources a hand add may name: where it was made, so the tab can say
/// it and an undo can find it. Anything else is stored as "app".
fn source_ok(s: &str) -> &str {
    if ["wake", "chat", "tab"].contains(&s) { s } else { "app" }
}

/// Make a voyage, fed from `feed_kind` (session or workspace) `feed_value`
/// when both are given. Answers the voyage as voyage_show does.
#[tauri::command]
pub async fn voyage_new(title: String, about: Option<String>, feed_kind: Option<String>, feed_value: Option<String>) -> Result<Value, String> {
    blocking(move || {
        let v = crew_store::voyage::create(&title, None, about.as_deref().unwrap_or("")).map_err(err)?;
        if let (Some(k), Some(val)) = (feed_kind.filter(|k| !k.is_empty()), feed_value.filter(|v| !v.trim().is_empty())) {
            if let Err(e) = crew_store::voyage::feed(&v.slug, &k, &val) {
                // A voyage half made is no use: take it back.
                let _ = crew_store::voyage::delete(&v.slug);
                return Err(err(e));
            }
        }
        let mut out = crew_store::voyage::show(&v.slug, false).map_err(err)?.to_json();
        let sealed = crew_board::scenarios::sealed_dir();
        if let Some(items) = out["items"].as_array_mut() {
            for it in items.iter_mut() {
                enrich(it, &sealed);
            }
        }
        Ok(out)
    })
    .await
}

/// Add a store row (a Wake row's id) to a voyage. Answers {item, new,
/// restored}: what an Undo needs (voyage_unadd).
#[tauri::command]
pub async fn voyage_add(slug: String, row_id: i64, source: String) -> Result<Value, String> {
    blocking(move || Ok(crew_store::voyage::add_row(&slug, row_id, source_ok(&source)).map_err(err)?.to_json())).await
}

/// Undo an add: a new item is forgotten; one that came back from removed
/// is removed again.
#[tauri::command]
pub async fn voyage_unadd(slug: String, item_id: i64, restored: bool) -> Result<(), String> {
    blocking(move || {
        if restored {
            crew_store::voyage::remove(&slug, item_id).map(|_| ()).map_err(err)
        } else {
            crew_store::voyage::forget(&slug, item_id).map_err(err)
        }
    })
    .await
}

/// Take an item out of a voyage; a feed will not bring it back.
#[tauri::command]
pub async fn voyage_remove(slug: String, item_id: i64) -> Result<Value, String> {
    blocking(move || Ok(crew_store::voyage::remove(&slug, item_id).map_err(err)?.to_json())).await
}

/// Undo a remove: the item is back as it was.
#[tauri::command]
pub async fn voyage_restore(slug: String, item_id: i64) -> Result<Value, String> {
    blocking(move || Ok(crew_store::voyage::restore(&slug, item_id).map_err(err)?.to_json())).await
}

/// Feed a voyage from a session or a workspace. Answers {feed, new}: `new`
/// is false when that feed was already running, so there is nothing to undo.
#[tauri::command]
pub async fn voyage_feed(slug: String, kind: String, value: String) -> Result<Value, String> {
    blocking(move || {
        let was = crew_store::voyage::feeding(&slug, &kind, &value).map_err(err)?;
        // Undo forgets only what the feed brings from here on, and puts a
        // stopped feed's stop back where it was.
        let key = crew_store::voyage::feed_value(&kind, &value);
        let stopped = crew_store::voyage::show(&slug, false).map_err(err)?.feeds.into_iter()
            .find(|f| f.kind == kind && f.value == key)
            .and_then(|f| f.stopped_at);
        let since = crew_store::voyage::clock();
        let f = crew_store::voyage::feed(&slug, &kind, &value).map_err(err)?;
        Ok(json!({"feed": f.to_json(), "new": !was, "since": since, "stopped": stopped}))
    })
    .await
}

/// Undo a feed started at `since` (voyage_feed's answer): the items it
/// brought since go, and a feed that ran before goes back to stopped.
#[tauri::command]
pub async fn voyage_unfeed(slug: String, kind: String, value: String, since: String, stopped: Option<String>) -> Result<(), String> {
    blocking(move || crew_store::voyage::forget_feed(&slug, &kind, &value, &since, stopped.as_deref()).map_err(err)).await
}

/// Undo a voyage just made, with the one item and the feed the making
/// added; refused once it holds more than that.
#[tauri::command]
pub async fn voyage_unmake(slug: String, item_id: Option<i64>, feed_kind: Option<String>, feed_value: Option<String>) -> Result<(), String> {
    blocking(move || {
        let feed = feed_kind.as_deref().zip(feed_value.as_deref());
        crew_store::voyage::unmake(&slug, item_id, feed).map_err(err)
    })
    .await
}

/// The threads pulled from the voyage's page, the newest activity first.
#[tauri::command]
pub async fn voyage_threads(slug: String) -> Result<Value, String> {
    blocking(move || {
        let ts = crew_store::voyage::threads(&slug).map_err(err)?;
        Ok(Value::Array(ts.iter().map(|t| t.to_json()).collect()))
    })
    .await
}

/// How long a pull or reply run of claude may take before it is stopped.
const RUN_LIMIT: std::time::Duration = std::time::Duration::from_secs(240);
/// How long a publish may take: it reads every picture before it sends.
const PUBLISH_LIMIT: std::time::Duration = std::time::Duration::from_secs(900);

/// A pull or reply: claude -p limited to the comment tool.
fn run_guarded(prompt: &str, env: &[(&str, &str)]) -> Result<String, String> {
    use seamux_app::voyage_comments as vc;
    run_claude(prompt, vc::TOOLS, vc::ALLOWED, env, RUN_LIMIT, false)
}

/// Run `claude -p` in the home folder with only `tools`, `allowed` of them
/// without asking, and the guard hook reading `env`; give its answer or why
/// it failed. Nothing opens: no pane, no workspace, no trust prompt.
/// `publish` reads the answer even after a refused call (vc::answer).
fn run_claude(prompt: &str, tools: &str, allowed: &str, env: &[(&str, &str)], limit: std::time::Duration, publish: bool) -> Result<String, String> {
    use seamux_app::voyage_comments as vc;
    use std::io::Read;
    use std::process::{Command, Stdio};
    let home = crew_core::py::home();
    let texts: Vec<String> = vc::settings_files(&home).iter().filter_map(|p| std::fs::read_to_string(p).ok()).collect();
    if vc::hooks_off(&texts) {
        return Err("your Claude settings turn hooks off, and this runs only with the guard hook on".into());
    }
    let seamux = crew_core::bosun::launch::seamux_bin();
    let mut cmd = Command::new("claude");
    cmd.args(["-p", prompt, "--model", "sonnet", "--output-format", "json", "--strict-mcp-config", "--settings", &vc::settings(&seamux)])
        .arg("--tools")
        .args(tools.split(' '))
        .arg("--allowedTools")
        .args(allowed.split(' '))
        .current_dir(&home)
        .env("PATH", crate::shell::login_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (k, v) in env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().map_err(|e| format!("could not run claude: {e}"))?;
    let mut out = child.stdout.take().ok_or("claude gave no output")?;
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() >= limit => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("claude did not finish in {}s", limit.as_secs()));
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(200)),
            Err(e) => return Err(e.to_string()),
        }
    }
    let out = reader.join().unwrap_or_default();
    if publish { vc::answer(&out) } else { vc::outcome(&out) }
}

/// Pull the page's comments: a guarded claude run reads every thread, and
/// each comment new to the voyage is kept once. Answers {new, threads}.
#[tauri::command]
pub async fn voyage_pull(slug: String) -> Result<Value, String> {
    blocking(move || {
        let v = crew_store::voyage::show(&slug, false).map_err(err)?.voyage;
        if !v.hub_url.starts_with("https://claude.ai/") {
            return Err("this voyage has no page on claude.ai yet: export it first".into());
        }
        let answer = run_guarded(&seamux_app::voyage_comments::pull_prompt(&v.hub_url), &[("VOYAGE_GUARD", "read"), ("VOYAGE_URL", &v.hub_url)])?;
        let pulled = seamux_app::voyage_comments::parse_pulled(&answer)?;
        let new = crew_store::voyage::pull(&slug, &pulled).map_err(err)?;
        let ts = crew_store::voyage::threads(&slug).map_err(err)?;
        Ok(json!({"new": new, "threads": ts.iter().map(|t| t.to_json()).collect::<Vec<_>>()}))
    })
    .await
}

/// Post the person's reply, as written, to a thread someone sent to Claude
/// on the page. Only the person's Send calls this; the guard lets the run
/// post nothing else.
#[tauri::command]
pub async fn voyage_reply(slug: String, thread: String, text: String) -> Result<Value, String> {
    blocking(move || {
        let text = text.trim().to_string();
        if text.is_empty() || text.chars().count() > 4000 {
            return Err("a reply is 1 to 4000 characters".into());
        }
        let v = crew_store::voyage::show(&slug, false).map_err(err)?.voyage;
        if !v.hub_url.starts_with("https://claude.ai/") {
            return Err("this voyage has no page on claude.ai".into());
        }
        crew_store::voyage::can_reply(&slug, &thread).map_err(err)?;
        let answer = run_guarded(
            &seamux_app::voyage_comments::reply_prompt(&v.hub_url, &thread, &text),
            &[("VOYAGE_GUARD", "reply"), ("VOYAGE_URL", &v.hub_url), ("VOYAGE_THREAD", &thread), ("VOYAGE_TEXT", &text)],
        )?;
        seamux_app::voyage_comments::posted(&answer).map_err(|why| format!("not posted: {why}"))?;
        crew_store::voyage::replied(&slug, &thread, &text).map_err(err)?;
        Ok(json!({"posted": true}))
    })
    .await
}

/// The workspaces the store knows, most recent first, for New voyage's
/// feed: each directory and its name. At most 30.
#[tauri::command]
pub async fn voyage_workspaces() -> Result<Value, String> {
    blocking(|| {
        let ws = crew_store::workspaces().map_err(|e| e.to_string())?;
        Ok(Value::Array(
            ws.into_iter()
                .filter(|w| !w.ws.is_empty())
                .take(30)
                .map(|w| {
                    let name = Path::new(&w.ws).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| w.ws.clone());
                    json!({"ws": w.ws, "name": name, "last": w.last})
                })
                .collect(),
        ))
    })
    .await
}

/// What the app adds to one item, in place.
fn enrich(it: &mut Value, sealed: &Path) {
    match it["kind"].as_str().unwrap_or("") {
        "plan" => {
            let slug = it["locator"].as_str().unwrap_or("").to_string();
            if let Some(s) = scenarios_in(sealed, &slug) {
                it["scenarios"] = s;
            }
        }
        "chart" => {
            let path = it["path"].as_str().unwrap_or("").to_string();
            if !path.is_empty() && it["gone"] != Value::Bool(true) {
                if let Some(c) = crew_board::wake::chart_card(&path) {
                    it["chart"] = json!({
                        "status": c["status"], "decision": c["decision"],
                        "chosen": c["chosen"]["label"], "versions": c["versions"],
                    });
                }
            }
        }
        _ => {}
    }
}

const VIDEO: [&str; 3] = [".mp4", ".webm", ".mov"];
const IMAGE: [&str; 4] = [".png", ".jpg", ".jpeg", ".webp"];

fn ends_any(p: &str, exts: &[&str]) -> bool {
    let l = p.to_ascii_lowercase();
    exts.iter().any(|e| l.ends_with(e))
}

/// A plan's last scenarios verdict as the tab shows it, from `sealed`/<slug>/verdicts.json:
/// the full run's when there is one, else the last. None when the plan has
/// no verdict yet. Each scenario: id, title, score, pass, checks met of
/// total, its failing checks (label and cause), the judge's reason, and how
/// many recordings and shots the run kept.
pub fn scenarios_in(sealed: &Path, slug: &str) -> Option<Value> {
    if !crew_board::plans::slug_ok(slug) {
        return None;
    }
    let dir = sealed.join(slug);
    let verdicts: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("verdicts.json")).ok()?).ok()?;
    let last = if verdicts["lastFull"].is_object() { &verdicts["lastFull"] } else { &verdicts["last"] };
    let scores = last["scores"].as_array()?;
    let threshold = last["threshold"].as_f64().unwrap_or(0.8);
    let items: Vec<Value> = scores
        .iter()
        .filter_map(|sc| {
            let id = sc["id"].as_str()?;
            let checks = sc["checks"].as_array();
            let failing: Vec<Value> = checks
                .into_iter()
                .flatten()
                .filter(|c| c["met"] != Value::Bool(true))
                .map(|c| json!({"label": c["label"].as_str().unwrap_or(""), "cause": c["cause"].as_str().unwrap_or("")}))
                .collect();
            let score = sc["score"].as_f64();
            let pass = match sc["pass"].as_bool() {
                Some(p) => p,
                None => score.is_some_and(|s| s >= threshold),
            };
            // Only what the run kept: a listed file deleted since is not counted.
            let run = sc["evidenceRun"].as_str().filter(|r| r.chars().all(|c| c.is_ascii_digit()));
            let kept = |rel: &str| {
                run.is_some_and(|r| {
                    !rel.split('/').any(|p| p.is_empty() || p == "." || p == "..")
                        && dir.join(format!("evidence-{r}")).join(rel).is_file()
                })
            };
            let paths: Vec<&str> = sc["evidence"].as_array().into_iter().flatten().filter_map(|e| e["path"].as_str()).filter(|p| kept(p)).collect();
            Some(json!({
                "id": id,
                "title": sc["title"].as_str().unwrap_or(id),
                "score": score,
                "pass": pass,
                "met": sc["met"].as_i64(),
                "of": sc["of"].as_i64().or(checks.map(|c| c.len() as i64)),
                "failing": failing,
                "reason": crew_store::py_prefix(sc["reason"].as_str().unwrap_or(""), 400),
                "video": paths.iter().any(|p| ends_any(p, &VIDEO)),
                "shots": paths.iter().filter(|p| ends_any(p, &IMAGE)).count(),
                // For the hub page: every check, and the kept pictures and
                // recordings as paths under the plan's sealed folder.
                "checks": checks.into_iter().flatten().map(|c| json!({
                    "label": c["label"].as_str().unwrap_or(""), "met": c["met"] == Value::Bool(true), "cause": c["cause"].as_str().unwrap_or(""),
                })).collect::<Vec<_>>(),
                "media": paths.iter().filter(|p| ends_any(p, &VIDEO) || ends_any(p, &IMAGE))
                    .map(|p| format!("evidence-{}/{p}", run.unwrap_or_default())).collect::<Vec<_>>(),
            }))
        })
        .collect();
    Some(json!({
        "at": last["at"].as_str().unwrap_or(""),
        "pass": last["pass"].as_bool().unwrap_or(false),
        "full": verdicts["lastFull"].is_object(),
        "threshold": threshold,
        "items": items,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plans_verdict_reads_as_the_tab_shows_it() {
        let d = std::env::temp_dir().join(format!("voyage-sealed-{}", std::process::id()));
        let p = d.join("chat-search");
        std::fs::create_dir_all(p.join("evidence-20261201101010/s1/shots")).unwrap();
        std::fs::write(p.join("evidence-20261201101010/s1/clip.mp4"), b"x").unwrap();
        std::fs::write(p.join("evidence-20261201101010/s1/shots/1.png"), b"x").unwrap();
        std::fs::write(p.join("evidence-20261201101010/s1/shots/2.png"), b"x").unwrap();
        let v = json!({"lastFull": {"at": "2026-12-01T10:10:10Z", "pass": false, "threshold": 0.8, "scores": [
            {"id": "s1", "title": "Find in a long chat", "score": 0.86, "met": 6, "of": 7, "pass": false,
             "reason": "the tick lands two turns early", "evidenceRun": "20261201101010",
             "evidence": [{"path": "s1/clip.mp4"}, {"path": "s1/shots/1.png"}, {"path": "s1/shots/2.png"},
                          {"path": "s1/shots/gone.png"}, {"path": "../escape.png"}],
             "checks": [{"id": "c1", "label": "The bar docks", "met": true},
                        {"id": "c2", "label": "The tick lands on the matched turn", "met": false, "cause": "unbacked"}]},
            {"id": "s2", "title": "Waypoint jump", "score": 0.95}
        ]}});
        std::fs::write(p.join("verdicts.json"), v.to_string()).unwrap();
        let s = scenarios_in(&d, "chat-search").unwrap();
        assert_eq!(s["pass"], json!(false));
        assert_eq!(s["full"], json!(true));
        let a = &s["items"][0];
        assert_eq!((a["met"].as_i64(), a["of"].as_i64()), (Some(6), Some(7)));
        assert_eq!(a["failing"], json!([{"label": "The tick lands on the matched turn", "cause": "unbacked"}]));
        assert_eq!((a["video"].as_bool(), a["shots"].as_u64()), (Some(true), Some(2)));
        assert_eq!(a["checks"][1], json!({"label": "The tick lands on the matched turn", "met": false, "cause": "unbacked"}));
        assert_eq!(a["media"], json!(["evidence-20261201101010/s1/clip.mp4", "evidence-20261201101010/s1/shots/1.png", "evidence-20261201101010/s1/shots/2.png"]));
        let b = &s["items"][1];
        assert_eq!(b["pass"], json!(true), "a score at or over the threshold passes");
        assert_eq!((b["video"].as_bool(), b["shots"].as_u64()), (Some(false), Some(0)));
        assert!(scenarios_in(&d, "no-such-plan").is_none());
        assert!(scenarios_in(&d, "../chat-search").is_none());
        std::fs::remove_dir_all(&d).ok();
    }
}
