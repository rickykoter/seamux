//! `seamux voyage brief [<slug>] [--json]`: where each voyage stands, read
//! without writing anything, for the Bosun, whose sandbox refuses writes
//! outside its own folder.
//!
//! `voyage list` and `voyage show` open the store to write: they set WAL,
//! migrate, and bring in a feed's new rows. This opens it read-only and
//! works out the rows a feed would bring in without keeping them, so it
//! shows what the app's tab would.
//!
//! Beside each voyage's items it gives its plans (phase and increments, from
//! deep-plan's state files) and the pull requests of those plans' worktrees
//! (crew's kept list, as old as its last sync). It never opens deep-plan's
//! sealed scenarios. Page comments are counted, not quoted: other people
//! wrote them, and the Bosun has broad tools.

use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};

use crate::voyage::{self, Refused, Res, Voyage};
use crate::Paths;

/// The store, read-only; None when there is none yet.
///
/// A WAL store needs its -wal and -shm files, which a read-only open cannot
/// make. The last connection to close removes them, after moving everything
/// into the db file, so with no -wal there is nothing else to read and
/// `immutable` is safe.
fn open_ro(p: &Paths) -> Res<Option<Connection>> {
    if !std::path::Path::new(&p.db).exists() {
        return Ok(None);
    }
    let at = |immutable: bool| -> rusqlite::Result<Connection> {
        let mut path = String::new();
        for c in p.db.chars() {
            match c {
                '%' => path.push_str("%25"),
                '?' => path.push_str("%3f"),
                '#' => path.push_str("%23"),
                c => path.push(c),
            }
        }
        let uri = format!("file:{path}?mode=ro{}", if immutable { "&immutable=1" } else { "" });
        let db = Connection::open_with_flags(uri, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI)?;
        db.busy_timeout(Duration::from_secs(5))?;
        // The open is lazy: the first read is what fails.
        db.query_row("SELECT COUNT(*) FROM sqlite_master", [], |_| Ok(()))?;
        Ok(db)
    };
    match at(false) {
        Ok(db) => Ok(Some(db)),
        // Which of the two it answers depends on what refused: a sandbox's
        // rule, or a folder's own permissions.
        Err(e) if matches!(e.sqlite_error_code(), Some(rusqlite::ErrorCode::CannotOpen | rusqlite::ErrorCode::ReadOnly))
            && !std::path::Path::new(&format!("{}-wal", p.db)).exists() => Ok(Some(at(true)?)),
        Err(e) => Err(e.into()),
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// A plan's state file: its phase and increments. None for a slug that is
/// not a file name, or a plan with no state here.
fn plan(slug: &str) -> Option<Value> {
    if slug.is_empty() || slug.starts_with('.') || slug.contains('/') {
        return None;
    }
    let file = crew_core::plan_rows::folders().0.join(format!("{slug}.json"));
    let st: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    let incs = st["increments"].as_array().cloned().unwrap_or_default();
    let done = incs.iter().filter(|i| s(i, "status") == "done").count();
    let next = incs.iter().find(|i| s(i, "status") != "done").map(|i| json!({"n": i["n"], "title": s(i, "title"), "status": s(i, "status")}));
    Some(json!({"phase": s(&st, "phase"), "root": s(&st, "root"), "done": done, "total": incs.len(), "next": next}))
}

/// One pull request from crew's kept list.
fn pr(v: &Value) -> Value {
    let url = s(v, "url");
    json!({
        "n": crew_core::prs::number(v), "title": s(v, "title"), "state": s(v, "state"),
        "group": crew_core::prs::group(v), "checks": crew_core::prs::worst(v),
        "url": if url.starts_with("https://") { url } else { "" },
    })
}

fn one(db: &Connection, v: &Voyage) -> Res<Value> {
    let mut items: Vec<Value> = Vec::new();
    let mut counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut prs: Map<String, Value> = Map::new();
    let mut roots: HashSet<String> = HashSet::new();
    for it in voyage::peek_items(db, v)? {
        *counts.entry(s(&it, "kind").to_string()).or_insert(0) += 1;
        let mut row = json!({
            "kind": it["kind"], "title": it["title"], "locator": it["locator"], "ws": it["ws"], "branch": it["branch"],
            "url": it["url"], "path": it["path"], "updated_at": it["updated_at"], "gone": it["gone"],
        });
        if s(&it, "kind") == "plan" {
            if let Some(p) = plan(s(&it, "locator")) {
                let root = if s(&p, "root").is_empty() { s(&it, "ws") } else { s(&p, "root") }.to_string();
                if !root.is_empty() && roots.insert(crew_core::prs::key(&root)) {
                    for x in crew_core::prs::list(&root) {
                        let x = pr(&x);
                        let key = if s(&x, "url").is_empty() { format!("{root}#{}", x["n"]) } else { s(&x, "url").to_string() };
                        prs.entry(key).or_insert(x);
                    }
                }
                row["plan"] = p;
            }
        }
        items.push(row);
    }
    let (threads, open): (i64, i64) = db.query_row(
        "SELECT COUNT(DISTINCT parent_id), COUNT(DISTINCT CASE WHEN resolved = 0 THEN parent_id END) FROM voyage_threads WHERE voyage_id = ?",
        [v.id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut out = v.to_json();
    // A page published since the voyage was last shown, as show would find it.
    if let Some((url, _)) = voyage::hub_found(db, &v.slug)? {
        out["hub_url"] = url.into();
    }
    out["counts"] = json!(counts);
    out["items"] = Value::Array(items);
    out["prs"] = Value::Array(prs.into_iter().map(|(_, x)| x).collect());
    out["comments"] = json!({"threads": threads, "open": open});
    Ok(out)
}

/// Every voyage, the most recently changed first, or only `slug`.
pub fn brief(slug: Option<&str>) -> Res<Vec<Value>> {
    let none = |x: &str| Refused::NoVoyage(x.to_string());
    let Some(db) = open_ro(&Paths::from_env())? else {
        return slug.map_or(Ok(vec![]), |x| Err(none(x)));
    };
    // One read transaction, so the counts and the items agree.
    db.execute_batch("BEGIN")?;
    let mut all = voyage::voyages_in(&db)?;
    if let Some(x) = slug {
        all.retain(|v| v.slug == x);
        if all.is_empty() {
            return Err(none(x));
        }
    }
    all.iter().map(|v| one(&db, v)).collect()
}

/// The brief as text: one block a voyage.
pub fn text(all: &[Value]) -> String {
    if all.is_empty() {
        return "no voyages".into();
    }
    let mut out = Vec::new();
    for v in all {
        out.push(format!("{} ({}), changed {}", s(v, "title"), s(v, "slug"), s(v, "updated_at")));
        if !s(v, "about").is_empty() {
            out.push(format!("  {}", s(v, "about")));
        }
        let counts: Vec<String> = v["counts"].as_object().into_iter().flatten().map(|(k, n)| format!("{n} {k}")).collect();
        out.push(format!("  holds: {}", if counts.is_empty() { "nothing yet".into() } else { counts.join(", ") }));
        for it in v["items"].as_array().into_iter().flatten() {
            let p = &it["plan"];
            if p.is_object() {
                let next = if p["next"].is_object() { format!(", next: {}", s(&p["next"], "title")) } else { String::new() };
                out.push(format!("  plan {}: {}, {} of {} increments done{next}", s(it, "locator"), s(p, "phase"), p["done"], p["total"]));
            }
        }
        for x in v["prs"].as_array().into_iter().flatten() {
            out.push(format!("  PR #{} {} [{}] {}", x["n"], s(x, "title"), s(x, "state"), s(x, "url")));
        }
        if !s(v, "hub_url").is_empty() {
            let sync = match (v["keep_sync"].as_bool(), v["synced_at"].as_str()) {
                (Some(true), Some(t)) => format!("kept in sync, last {t}"),
                (Some(true), None) => "kept in sync, none landed yet".into(),
                _ => "not kept in sync".into(),
            };
            out.push(format!("  page: {} ({sync})", s(v, "hub_url")));
            if !s(v, "sync_error").is_empty() {
                out.push(format!("  last sync failed: {}", s(v, "sync_error")));
            }
            out.push(format!("  comments: {} threads, {} open", v["comments"]["threads"], v["comments"]["open"]));
        }
    }
    out.join("\n")
}
