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

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    seamux_ipc::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Every voyage with its item and feed counts, the most recently changed first.
#[seamux_ipc::command]
pub async fn voyage_list() -> Result<Value, String> {
    blocking(|| {
        let v = crew_store::voyage::list().map_err(|e| e.to_string())?;
        Ok(Value::Array(v.iter().map(|l| l.to_json()).collect()))
    })
    .await
}

/// One voyage: its feeds' new rows brought in, then its items, each plan
/// with its scenarios and each chart with its card.
#[seamux_ipc::command]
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

use seamux_app::voyage_live as live;
use seamux_app::voyage_session::{self, Ask, Launch, Session};

/// The voyage's page documents as a sync would build them now.
fn built(slug: &str) -> Result<(Value, Vec<live::Doc>), String> {
    built_with_prs(slug).map(|(v, docs, _)| (v, docs))
}

/// The same, with every pull request of the voyage's plans (live::all_prs).
pub fn built_with_prs(slug: &str) -> Result<(Value, Vec<live::Doc>, Vec<Value>), String> {
    // gather keeps only each scenario's pass flag (live::pass_flags_only).
    let v = shown(slug)?;
    let node = crew_board::act::node().unwrap_or_else(|| "node".into());
    // Without deep-plan's rows every plan would read 0 of 0 and the sync
    // would send that as news: fail instead, and the page keeps what it had.
    let rows = crew_core::plan_rows::rows(&node).map_err(|e| format!("deep-plan's plans could not be read: {e}"))?;
    let input = live::gather(&v, &rows, &crew_store::voyage::clock());
    Ok((v, live::docs(&input), live::all_prs(&input)))
}

/// What leaves with a publish, as a key the ask carries: the documents'
/// paths (which rows go), not their text, which moves all day.
fn publish_key(url: &str, docs: &[live::Doc]) -> String {
    let mut paths: Vec<String> = docs.iter().map(|d| d.path()).collect();
    paths.sort();
    live::Doc { collection: "key".into(), id: "key".into(), data: json!({"url": url, "paths": paths}) }.hash()
}

/// What a publish would send, for the ask before it: the page it updates
/// (url, empty for a new page), how many rows of each kind, and the key the
/// publish must be given back. Sends nothing.
#[seamux_ipc::command]
pub async fn voyage_publish_preview(slug: String) -> Result<Value, String> {
    blocking(move || {
        let (v, docs) = built(&slug)?;
        let url = v["hub_url"].as_str().unwrap_or("").to_string();
        let mut kinds: std::collections::BTreeMap<String, u64> = Default::default();
        for d in docs.iter().filter(|d| d.collection == "rows") {
            *kinds.entry(d.data["kind"].as_str().unwrap_or("").to_string()).or_default() += 1;
        }
        Ok(json!({"title": v["title"], "url": url, "rows": kinds, "key": publish_key(&url, &docs), "keep": v["keep_sync"]}))
    })
    .await
}

/// Publish after the person said yes to the ask whose `key` they saw: the
/// living page, alone, with its database declared (in place when the
/// voyage has a page, and taking an export's pictures off it). A first
/// publish as a living page turns Keep in sync on. Answers {url} once the
/// page lands; its rows follow in a sync of their own, which may wait on
/// the person (voyage_session).
#[seamux_ipc::command]
pub async fn voyage_publish(slug: String, key: String) -> Result<Value, String> {
    blocking(move || {
        let (v, docs) = built(&slug)?;
        let url = v["hub_url"].as_str().unwrap_or("").to_string();
        let to = if url.starts_with("https://claude.ai/") { url.clone() } else { String::new() };
        if publish_key(&url, &docs) != key {
            return Err("the voyage changed since you looked; press Publish again to see what would be sent".into());
        }
        let guard = lock_unless_asking()?.ok_or("a sync is waiting for your OK; answer it, then publish")?;
        let dir = crew_store::voyage::hub_dir(&slug);
        std::fs::create_dir_all(&dir).map_err(|e| format!("the page could not be written: {e}"))?;
        let index = dir.join("index.html");
        std::fs::write(&index, live::PAGE).map_err(|e| format!("the page could not be written: {e}"))?;
        // An export's map of pictures: the publish takes them off the page.
        let old: Vec<String> = std::fs::read_to_string(dir.join("files.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Map<String, Value>>(&t).ok())
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        let (tools, env) = live::publish_launch(&to, &dir);
        let ran = run_claude(&live::publish_prompt(&index, &to, &old), tools, tools, &env_ref(&env), PUBLISH_LIMIT, true)
            .and_then(|answer| live::published_url(&answer, &to));
        let landed = ran.map_err(|why| format!("not published: {why}"))?;
        let _ = std::fs::remove_file(dir.join("files.json"));
        if landed != url {
            // A new page holds no documents: the next sync writes them all.
            let _ = std::fs::remove_file(dir.join("last.json"));
        }
        crew_store::voyage::published(&slug, &landed).map_err(err)?;
        // A page becoming a living page (a new page, or one moved) keeps
        // itself in sync from then on; a republish in place leaves the
        // person's choice as it was.
        if url.is_empty() || landed != url {
            crew_store::voyage::keep_sync(&slug, true).map_err(err)?;
        }
        drop(guard);
        std::thread::spawn(move || {
            let _ = sync(&slug, true, true);
            crate::voyage_sync::poke();
        });
        Ok(json!({"url": landed}))
    })
    .await
}

/// One sync at a time, app-wide: two would race on the same versions.
static SYNCING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The sync lock, or None while a sync waits on the person: whoever holds it
/// then may hold it all night, so a command says so instead of waiting.
fn lock_unless_asking() -> Result<Option<std::sync::MutexGuard<'static, ()>>, String> {
    loop {
        match SYNCING.try_lock() {
            Ok(g) => return Ok(Some(g)),
            Err(std::sync::TryLockError::Poisoned(_)) => return Err("a sync broke; restart the app".into()),
            Err(std::sync::TryLockError::WouldBlock) if session().waiting() => return Ok(None),
            Err(std::sync::TryLockError::WouldBlock) => std::thread::sleep(std::time::Duration::from_millis(100)),
        }
    }
}

static SESSION: std::sync::OnceLock<Session> = std::sync::OnceLock::new();
static APP: std::sync::OnceLock<crate::rt::AppHandle> = std::sync::OnceLock::new();

/// The one session every sync goes through. Its claude starts at the first
/// sync, and each state change goes to the pages as voyage:session.
fn session() -> &'static Session {
    SESSION.get_or_init(|| {
        Session::new(
            Box::new(|| {
                let home = crew_core::py::home();
                let settings = seamux_app::voyage_comments::settings(&crew_core::bosun::launch::seamux_bin());
                let (tools, env) = live::sync_launch(&crew_store::voyage::session_dir());
                let mut env: Vec<(String, String)> = env.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
                env.push(("PATH".into(), crate::shell::login_path()));
                // Headless claude leaves the artifact tools out unless asked.
                env.push(("CLAUDE_CODE_ARTIFACT".into(), "1".into()));
                Ok(Launch { bin: "claude".into(), args: voyage_session::args(tools, &settings), env, cwd: home })
            }),
            Box::new(|state| {
                if let Some(app) = APP.get() {
                    use seamux_ipc::Emitter;
                    let _ = app.emit("voyage:session", state);
                    // One banner a run of the app; the tab's dot says the rest.
                    static TOLD: std::sync::Once = std::sync::Once::new();
                    if state["state"] == "waiting" {
                        TOLD.call_once(|| {
                            let s = |k: &str| state[k].as_str().unwrap_or("");
                            crate::notify_app::post_note(app, &crate::notify_app::voyage_note(s("slug"), s("title"), "claude.ai"));
                        });
                    }
                }
            }),
        )
    })
}

/// The app, once it runs.
pub fn app() -> Option<&'static crate::rt::AppHandle> {
    APP.get()
}

/// Give the session the app its state goes to.
pub fn session_start(app: crate::rt::AppHandle) {
    let _ = APP.set(app);
}

/// Whether Not now is resting the session: no sync goes until Sync now.
pub fn resting() -> bool {
    session().resting()
}

/// The sync session's state (voyage_session::Session::state).
#[seamux_ipc::command]
pub async fn voyage_session_state() -> Result<Value, String> {
    blocking(|| Ok(session().state())).await
}

/// The person's click on the card: Approve (`allow`) or Not now, to the ask
/// `id` it showed. Only the page's buttons call this.
#[seamux_ipc::command]
pub async fn voyage_session_answer(id: String, allow: bool) -> Result<Value, String> {
    blocking(move || {
        // The guard hook must still be on for what an approval lets through:
        // with it off the ask is taken back.
        if let (true, Err(why)) = (allow, hooks_on()) {
            let s = session().state();
            if s["id"] == id.as_str() {
                session().withdraw(s["slug"].as_str().unwrap_or(""));
            }
            return Err(why);
        }
        session().answer(&id, allow)?;
        Ok(session().state())
    })
    .await
}

/// The env pairs as run_claude takes them.
fn env_ref<'a>(env: &'a [(&'static str, String)]) -> Vec<(&'static str, &'a str)> {
    env.iter().map(|(k, v)| (*k, v.as_str())).collect()
}

/// Sync a voyage's page now: what changed since the last sync is written
/// in one turn of the session. It blocks while the person is asked. Answers
/// {written, deleted, summary, failed}, or {held: true} when the person said
/// Not now (now or before), which is no failure; a failure is kept on the
/// voyage for the tab. `by_hand` is a sync the person started (Sync now, a
/// publish); any other goes only while Keep in sync is on. Turning that off
/// takes the voyage's ask back whoever started its sync: nothing is written
/// that the person may have meant to stop, and Sync now asks again.
pub fn sync(slug: &str, force_summary: bool, by_hand: bool) -> Result<Value, String> {
    let _guard = SYNCING.lock().map_err(|_| "a sync broke; restart the app".to_string())?;
    let r = sync_run(slug, force_summary, by_hand);
    if let Err(why) = &r {
        let _ = crew_store::voyage::sync_failed(slug, why);
    }
    // Once what landed is on record.
    session().tidy(voyage_session::COMPACT_AT);
    r
}

/// What a sync of a voyage starts from: its documents now, the record of
/// the last sync, the versions the store kept, and what moved.
struct Prep {
    v: Value,
    built: Vec<live::Doc>,
    url: String,
    dir: std::path::PathBuf,
    last: live::Last,
    versions: std::collections::HashMap<String, i64>,
    change: live::Change,
}

fn prepare(slug: &str) -> Result<Prep, String> {
    let (v, built) = built(slug)?;
    let url = v["hub_url"].as_str().unwrap_or("").to_string();
    if !url.starts_with("https://claude.ai/") {
        return Err("this voyage has no page on claude.ai yet: publish it first".into());
    }
    let dir = crew_store::voyage::hub_dir(slug);
    let last = live::Last::read(&dir);
    let stored = crew_store::voyage::docs(slug).map_err(err)?;
    let hashes: std::collections::HashMap<String, String> = stored.iter().map(|d| (d.path.clone(), d.hash.clone())).collect();
    let versions: std::collections::HashMap<String, i64> = stored.iter().map(|d| (d.path.clone(), d.version)).collect();
    let change = live::compare(&last.docs, &hashes, &built);
    Ok(Prep { v, built, url, dir, last, versions, change })
}

/// What a sync would send now, without sending it, for the scheduler:
/// None when the page is up to date, else a fingerprint of the change (a
/// new one means it moved again) and whether it should go now.
pub fn pending(slug: &str) -> Result<Option<(String, bool)>, String> {
    let p = prepare(slug)?;
    if p.change.write.is_empty() && p.change.delete.is_empty() {
        return Ok(None);
    }
    let mut parts: Vec<String> = p.change.write.iter().map(|d| format!("{}={}", d.path(), d.hash())).collect();
    parts.extend(p.change.delete.iter().map(|d| format!("-{d}")));
    let print = live::Doc { collection: "c".into(), id: "c".into(), data: json!(parts) }.hash();
    Ok(Some((print, p.change.now)))
}

fn sync_run(slug: &str, force_summary: bool, by_hand: bool) -> Result<Value, String> {
    if resting() {
        return Ok(json!({"held": true}));
    }
    // The scheduler's list may be older than the switch: an ask before this
    // one can have waited for hours, and an approved session asks no more.
    if !by_hand && !crew_store::voyage::get(slug).map_err(|e| e.to_string())?.is_some_and(|v| v.keep_sync) {
        return Ok(json!({"held": true}));
    }
    // The guard hook is what fences the session, and a running claude reads
    // its settings again: with hooks off it ends.
    if let Err(why) = hooks_on() {
        session().stop();
        return Err(why);
    }
    let Prep { v, built, url, dir, mut last, versions, mut change } = prepare(slug)?;
    last.owe(&mut change, &built);
    let at = crew_store::voyage::clock();
    let mut activity = last.activity.clone();
    for l in change.lines.iter().rev() {
        activity.insert(0, (at.clone(), l.clone()));
    }
    activity.truncate(live::ACTIVITY_MAX);
    let act = (!change.lines.is_empty()).then(|| live::activity_doc(&activity));
    // A page with no summary yet gets one, whichever sync is its first (the
    // publish's own may have met a Not now).
    let plan = live::plan(&change, &built, &versions, act, force_summary || last.owed.is_some() || last.summary.is_empty());
    if plan.writes.is_empty() && plan.deletes.is_empty() {
        return Ok(json!({"written": 0, "deleted": 0, "summary": false, "failed": []}));
    }
    let counts = built.iter().find(|d| d.path() == "meta/page").map(|d| d.data["counts"].clone()).unwrap_or(Value::Null);
    // The summary first, in a run of its own: it goes in meta/page's file.
    // One that fails keeps the last summary and is owed to the next sync,
    // and the rows still go.
    let moves = last.moves(&change.lines);
    let fresh = if plan.summary { summarize(v["title"].as_str().unwrap_or(""), &moves, &counts) } else { None };
    let folder = crew_store::voyage::session_dir();
    let prompt = live::sync_prompt(&url, &dir, &plan);
    // A minute more for each batch past the first.
    let batches = (plan.writes.len() + plan.deletes.len()).div_ceil(live::BATCH) as u64;
    let limit = RUN_LIMIT + std::time::Duration::from_secs(60 * batches.saturating_sub(1));
    let still = || crew_store::voyage::get(slug).ok().flatten().is_some_and(|v| v.hub_url == url && (by_hand || v.keep_sync));
    // The summary can take a minute and a half: ask again before sending.
    if !still() {
        return Ok(json!({"held": true}));
    }
    let file = live::write_sync(&folder, &dir, &url, &plan, fresh.as_deref().unwrap_or(&last.summary)).map_err(|e| format!("the sync's files could not be written: {e}"))?;
    let turn = session().turn(&Ask {
        slug,
        title: v["title"].as_str().unwrap_or(""),
        url: &url,
        rows: plan.writes.len() + plan.deletes.len(),
        prompt: &prompt,
        limit,
        still: &still,
    });
    // Between syncs the guard has no page to open.
    let _ = std::fs::remove_file(&file);
    let _ = std::fs::remove_dir(&folder);
    let got = match turn.answer.and_then(|a| live::parse_synced(&a)) {
        Ok(got) if !turn.declined || !got.versions.is_empty() || !got.deleted.is_empty() => got,
        // Not now, and nothing landed before it.
        _ if turn.declined => return Ok(json!({"held": true})),
        Ok(got) => got,
        Err(why) => return Err(why),
    };
    // What landed: a write the run gave a version for, a listed delete it named.
    let written: Vec<crew_store::voyage::Doc> = plan
        .writes
        .iter()
        .filter_map(|(d, _, _)| got.versions.get(&d.path()).map(|n| crew_store::voyage::Doc { path: d.path(), hash: d.hash(), version: *n }))
        .collect();
    let deleted: Vec<String> = plan.deletes.iter().map(|(p, _)| p.clone()).filter(|p| got.deleted.contains(p)).collect();
    let summary = fresh.is_some() && got.versions.contains_key("meta/page");
    crew_store::voyage::synced(slug, &written, &deleted, summary).map_err(err)?;
    // The record of what the page holds: a write that did not land keeps
    // its old data, so the next sync tells its move again.
    let landed: std::collections::HashSet<String> = written.iter().map(|d| d.path.clone()).collect();
    for (d, _, _) in &plan.writes {
        if landed.contains(&d.path()) {
            last.docs.insert(d.path(), d.data.clone());
        }
    }
    for p in &deleted {
        last.docs.remove(p);
    }
    if summary {
        last.summary = fresh.unwrap_or_default();
        last.owed = None;
    } else if plan.summary {
        last.owed = Some(moves);
    }
    if landed.contains("meta/activity") {
        last.activity = activity;
        // Rows the cap left for the next run: their move is already in the
        // activity that landed, so the record takes their new state now and
        // the next run sends them without telling it twice.
        let sent: std::collections::HashSet<String> = plan.writes.iter().map(|(d, _, _)| d.path()).collect();
        for d in change.write.iter().filter(|d| !sent.contains(&d.path())) {
            last.docs.insert(d.path(), d.data.clone());
        }
        let gone: std::collections::HashSet<String> = plan.deletes.iter().map(|(p, _)| p.clone()).collect();
        for p in change.delete.iter().filter(|p| !gone.contains(*p)) {
            last.docs.remove(p);
        }
    }
    let _ = last.write(&dir);
    let missing: Vec<String> = plan.writes.iter().map(|(d, _, _)| d.path()).filter(|p| !landed.contains(p)).chain(plan.deletes.iter().map(|(p, _)| p.clone()).filter(|p| !deleted.contains(p))).collect();
    if !missing.is_empty() && turn.declined {
        return Ok(json!({"held": true}));
    }
    if !missing.is_empty() {
        let why = got.failed.first().map(|(p, w)| format!("{p}: {w}")).unwrap_or_else(|| format!("{} not written", missing.join(", ")));
        let why = format!("{} of {} writes did not land ({why})", missing.len(), plan.writes.len() + plan.deletes.len());
        let _ = crew_store::voyage::sync_failed(slug, &why);
        return Ok(json!({"written": written.len(), "deleted": deleted.len(), "summary": summary, "failed": missing, "error": why}));
    }
    Ok(json!({"written": written.len(), "deleted": deleted.len(), "summary": summary, "failed": []}))
}

/// A new summary from a claude run with no tools, given one voyage's title,
/// counts and what moved. None when it failed or said nothing.
fn summarize(title: &str, lines: &[String], counts: &Value) -> Option<String> {
    let answer = run_claude(&live::summary_prompt(title, lines, counts), "", "", &[], SUMMARY_LIMIT, false).ok()?;
    live::summary_text(&answer)
}

/// The voyages whose Sync now has a sync under way or queued: a second press
/// adds none.
static BY_HAND: std::sync::Mutex<std::collections::BTreeSet<String>> = std::sync::Mutex::new(std::collections::BTreeSet::new());

/// How long Sync now after a rest waits for a sync that needs no ask (up to
/// date, or refused) before it says an ask is coming.
const SOON: std::time::Duration = std::time::Duration::from_secs(3);

/// Sync the voyage's page now, from the tab's Sync now (`by_hand`).
#[seamux_ipc::command]
pub async fn voyage_sync_now(slug: String) -> Result<Value, String> {
    blocking(move || by_hand(slug, session(), &BY_HAND, |s| sync(s, false, true))).await
}

/// Run a sync the person asked for. Answers as `sync` does, or {waiting:
/// true} as soon as the person is needed: while a sync waits on the card
/// (this one queues behind it), and after a rest, which this ends (the sync
/// goes on by itself and asks again). `queue` holds the voyages it is under
/// way or queued for: a second press adds none.
pub fn by_hand(slug: String, session: &'static Session, queue: &'static std::sync::Mutex<std::collections::BTreeSet<String>>, sync: fn(&str) -> Result<Value, String>) -> Result<Value, String> {
    let queued = move |s: &str, on: bool| {
        let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
        if on { q.insert(s.to_string()) } else { q.remove(s) }
    };
    let asked = session.state();
    if asked["state"] == "waiting" && asked["slug"] == slug.as_str() {
        return Ok(json!({"waiting": true}));
    }
    // A press that ends a rest always syncs: the one queued before it may
    // be the declined turn, still winding down.
    let rested = session.wake();
    if !queued(&slug, true) && !rested {
        return Ok(json!({"waiting": session.waiting(), "queued": true}));
    }
    let from = std::time::Instant::now();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let r = sync(&slug);
        queued(&slug, false);
        let _ = tx.send(r);
        // The scheduler learns the page is up to date, or tries again later.
        crate::voyage_sync::poke();
    });
    loop {
        match rx.recv_timeout(std::time::Duration::from_millis(200)) {
            Ok(r) => return r,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) if session.waiting() || (rested && from.elapsed() > SOON) => return Ok(json!({"waiting": true})),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return Err("the sync broke; restart the app".into()),
        }
    }
}

/// Turn Keep in sync on or off for a voyage; answers the voyage.
#[seamux_ipc::command]
pub async fn voyage_keep_sync(slug: String, on: bool) -> Result<Value, String> {
    blocking(move || {
        let v = crew_store::voyage::keep_sync(&slug, on).map_err(err)?;
        if on {
            crate::voyage_sync::poke();
        } else {
            session().withdraw(&slug);
        }
        Ok(v.to_json())
    })
    .await
}

pub fn err(e: crew_store::voyage::Refused) -> String {
    e.to_string()
}

/// The sources a hand add may name: where it was made, so the tab can say
/// it and an undo can find it. Anything else is stored as "app".
fn source_ok(s: &str) -> &str {
    if ["wake", "chat", "tab"].contains(&s) { s } else { "app" }
}

/// Make a voyage, fed from `feed_kind` (session or workspace) `feed_value`
/// when both are given. Answers the voyage as voyage_show does.
#[seamux_ipc::command]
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
#[seamux_ipc::command]
pub async fn voyage_add(slug: String, row_id: i64, source: String) -> Result<Value, String> {
    blocking(move || Ok(crew_store::voyage::add_row(&slug, row_id, source_ok(&source)).map_err(err)?.to_json())).await
}

/// Undo an add: a new item is forgotten; one that came back from removed
/// is removed again.
#[seamux_ipc::command]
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
#[seamux_ipc::command]
pub async fn voyage_remove(slug: String, item_id: i64) -> Result<Value, String> {
    blocking(move || Ok(crew_store::voyage::remove(&slug, item_id).map_err(err)?.to_json())).await
}

/// Undo a remove: the item is back as it was.
#[seamux_ipc::command]
pub async fn voyage_restore(slug: String, item_id: i64) -> Result<Value, String> {
    blocking(move || Ok(crew_store::voyage::restore(&slug, item_id).map_err(err)?.to_json())).await
}

/// Feed a voyage from a session or a workspace. Answers {feed, new}: `new`
/// is false when that feed was already running, so there is nothing to undo.
#[seamux_ipc::command]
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
#[seamux_ipc::command]
pub async fn voyage_unfeed(slug: String, kind: String, value: String, since: String, stopped: Option<String>) -> Result<(), String> {
    blocking(move || crew_store::voyage::forget_feed(&slug, &kind, &value, &since, stopped.as_deref()).map_err(err)).await
}

/// Undo a voyage just made, with the one item and the feed the making
/// added; refused once it holds more than that.
#[seamux_ipc::command]
pub async fn voyage_unmake(slug: String, item_id: Option<i64>, feed_kind: Option<String>, feed_value: Option<String>) -> Result<(), String> {
    blocking(move || {
        let feed = feed_kind.as_deref().zip(feed_value.as_deref());
        crew_store::voyage::unmake(&slug, item_id, feed).map_err(err)
    })
    .await
}

/// The threads pulled from the voyage's page, the newest activity first.
#[seamux_ipc::command]
pub async fn voyage_threads(slug: String) -> Result<Value, String> {
    blocking(move || {
        let ts = crew_store::voyage::threads(&slug).map_err(err)?;
        Ok(Value::Array(ts.iter().map(|t| t.to_json()).collect()))
    })
    .await
}

/// How long a pull or reply run of claude may take before it is stopped.
const RUN_LIMIT: std::time::Duration = std::time::Duration::from_secs(240);
/// How long a summary may take; a sync waits for it.
const SUMMARY_LIMIT: std::time::Duration = std::time::Duration::from_secs(90);
/// How long a publish may take.
const PUBLISH_LIMIT: std::time::Duration = std::time::Duration::from_secs(600);

/// A pull or reply: claude -p limited to the comment tool.
fn run_guarded(prompt: &str, env: &[(&str, &str)]) -> Result<String, String> {
    use seamux_app::voyage_comments as vc;
    run_claude(prompt, vc::TOOLS, vc::ALLOWED, env, RUN_LIMIT, false)
}

/// Refuses when the person's settings turn off the hook that guards a run.
pub fn hooks_on() -> Result<(), String> {
    use seamux_app::voyage_comments as vc;
    let texts: Vec<String> = vc::settings_files(&crew_core::py::home()).iter().filter_map(|p| std::fs::read_to_string(p).ok()).collect();
    if vc::hooks_off(&texts) {
        return Err("your Claude settings turn hooks off, and this runs only with the guard hook on".into());
    }
    Ok(())
}

/// Run `claude -p` in the home folder with only `tools`, `allowed` of them
/// without asking, and the guard hook reading `env`; give its answer or why
/// it failed. Nothing opens: no pane, no workspace, no trust prompt.
/// Empty `tools` is a run with none. `publish` reads the answer even after
/// a refused call (vc::answer).
fn run_claude(prompt: &str, tools: &str, allowed: &str, env: &[(&str, &str)], limit: std::time::Duration, publish: bool) -> Result<String, String> {
    use seamux_app::voyage_comments as vc;
    use std::io::Read;
    use std::process::{Command, Stdio};
    let home = crew_core::py::home();
    hooks_on()?;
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
#[seamux_ipc::command]
pub async fn voyage_pull(slug: String) -> Result<Value, String> {
    blocking(move || {
        let v = crew_store::voyage::show(&slug, false).map_err(err)?.voyage;
        if !v.hub_url.starts_with("https://claude.ai/") {
            return Err("this voyage has no page on claude.ai yet: publish it first".into());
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
#[seamux_ipc::command]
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
#[seamux_ipc::command]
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
