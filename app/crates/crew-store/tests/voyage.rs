//! Voyages on a throwaway store (L10: HOME, CREW_DURABLE_DIR and
//! XDG_CACHE_HOME point into a temp dir, never the person's store): hand
//! adds and removes, feeds that never bring a removed item back, snapshots
//! that outlive their row, the kinds a voyage refuses, the CLI's verbs, and
//! the v3 to v4, v4 to v5 and v6 to v7 migrations, and the guard's modes.
//!
//! The store reads its paths from the environment, which is process-wide,
//! so every test holds ENV for its whole run.

use crew_store::voyage;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::Mutex;

static ENV: Mutex<()> = Mutex::new(());

struct Fixture {
    root: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Fixture {
        let base = std::env::temp_dir().canonicalize().unwrap();
        let root = base.join(format!("crew-voyage-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("home")).unwrap();
        std::fs::create_dir_all(root.join("faketmp")).unwrap();
        std::env::set_var("HOME", root.join("home"));
        std::env::set_var("XDG_CACHE_HOME", root.join("cache"));
        std::env::set_var("CREW_DURABLE_DIR", root.join("crew"));
        std::env::set_var("CREW_TEMP_ROOTS", format!("{}/", root.join("faketmp").display()));
        std::env::remove_var("CREW_HOME");
        Fixture { root }
    }

    /// A workspace directory under the fixture, made, as the store keys it.
    fn ws(&self, name: &str) -> String {
        let p = self.root.join("home/code").join(name);
        std::fs::create_dir_all(&p).unwrap();
        p.to_string_lossy().into_owned()
    }

    fn write(&self, rows: Vec<Value>) {
        let db = crew_store::connect().unwrap();
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        let rows: Vec<Map<String, Value>> = rows.into_iter().map(|v| v.as_object().unwrap().clone()).collect();
        crew_store::schema::write_rows(&db, &rows).unwrap();
        db.execute_batch("COMMIT").unwrap();
    }

    fn row_id(&self, kind: &str, locator: &str) -> i64 {
        crew_store::search("", None, Some(kind), 1000)
            .unwrap()
            .into_iter()
            .find(|r| r.locator == locator)
            .unwrap_or_else(|| panic!("no {kind} row {locator}"))
            .id
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn titles(s: &voyage::Shown) -> Vec<String> {
    s.items.iter().map(|i| i.to_json()["title"].as_str().unwrap_or("").to_string()).collect()
}

fn cli(args: &[&str]) -> i32 {
    crew_store::cli::voyage_main(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>())
}

/// The four kinds of rows a voyage holds, and two it does not, in one workspace.
fn seed(f: &Fixture, ws: &str, session: &str) {
    f.write(vec![
        json!({"ws": ws, "kind": "plan", "locator": "chat-search", "title": "Chat search", "session_id": session,
               "path": format!("{ws}/plan.md"), "created_at": "2026-12-01T10:00:00.000Z"}),
        json!({"ws": ws, "kind": "chart", "locator": "room/search-layout", "title": "Search layout",
               "session_id": session, "created_at": "2026-12-01T11:00:00.000Z"}),
        json!({"ws": ws, "kind": "artifact", "locator": "https://claude.ai/public/artifacts/abc",
               "url": "https://claude.ai/public/artifacts/abc", "title": "Search explainer",
               "session_id": session, "created_at": "2026-12-01T12:00:00.000Z"}),
        json!({"ws": ws, "kind": "review", "locator": "rv-1", "title": "Search review",
               "created_at": "2026-12-01T13:00:00.000Z"}),
        json!({"ws": ws, "kind": "doc", "locator": format!("{ws}/notes.md"), "title": "notes.md",
               "session_id": session, "created_at": "2026-12-01T14:00:00.000Z"}),
        json!({"ws": ws, "kind": "commit", "locator": "abc1234", "title": "Add search",
               "session_id": session, "created_at": "2026-12-01T15:00:00.000Z"}),
    ]);
}

#[test]
fn hand_added_items_stay_and_removed_ones_drop() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("hand");
    let ws = f.ws("shop");
    seed(&f, &ws, "s-1");
    let v = voyage::create("Chat search", None, "the search work").unwrap();
    assert_eq!(v.slug, "chat-search");
    assert_eq!(voyage::create("Chat search", None, "").unwrap().slug, "chat-search-2");

    let a = voyage::add_row("chat-search", f.row_id("plan", "chat-search"), "cli").unwrap();
    assert!(a.new && !a.restored);
    let b = voyage::add_key("chat-search", &ws, "chart", "room/search-layout", "wake").unwrap();
    assert!(b.new);
    // Adding again changes nothing.
    let again = voyage::add_row("chat-search", f.row_id("plan", "chat-search"), "chat").unwrap();
    assert!(!again.new && !again.restored);
    assert_eq!(again.item.source, "cli");

    let s = voyage::show("chat-search", false).unwrap();
    assert_eq!(titles(&s), vec!["Chat search", "Search layout"]);
    assert_eq!(s.items[1].source, "wake");

    voyage::remove("chat-search", a.item.id).unwrap();
    assert_eq!(titles(&voyage::show("chat-search", false).unwrap()), vec!["Search layout"]);
    let all = voyage::show("chat-search", true).unwrap();
    assert_eq!(all.items.len(), 2);
    assert!(all.items.iter().any(|i| i.removed_at.is_some()));

    // Restore puts it back; a hand add of a removed item does too.
    voyage::restore("chat-search", a.item.id).unwrap();
    assert_eq!(voyage::show("chat-search", false).unwrap().items.len(), 2);
    voyage::remove("chat-search", a.item.id).unwrap();
    let back = voyage::add_row("chat-search", f.row_id("plan", "chat-search"), "tab").unwrap();
    assert!(back.restored);
    assert_eq!(back.item.source, "tab");

    // The list counts live items.
    let l = voyage::list().unwrap();
    let mine = l.iter().find(|x| x.voyage.slug == "chat-search").unwrap();
    assert_eq!((mine.items, mine.feeds), (2, 0));
}

#[test]
fn a_voyage_refuses_other_kinds_and_unknown_names() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("kinds");
    let ws = f.ws("shop");
    seed(&f, &ws, "s-1");
    voyage::create("Kinds", None, "").unwrap();
    let doc = f.row_id("doc", &format!("{ws}/notes.md"));
    assert!(matches!(voyage::add_row("kinds", doc, "cli"), Err(voyage::Refused::Kind(k)) if k == "doc"));
    assert!(matches!(voyage::add_key("kinds", &ws, "commit", "abc1234", "cli"), Err(voyage::Refused::Kind(_))));
    assert!(matches!(voyage::add_row("nope", doc, "cli"), Err(voyage::Refused::NoVoyage(_))));
    assert!(matches!(voyage::add_row("kinds", 99999, "cli"), Err(voyage::Refused::NoRow(_))));
    assert!(matches!(voyage::remove("kinds", 42), Err(voyage::Refused::NoItem(42))));
    assert!(matches!(voyage::feed("kinds", "branch", "main"), Err(voyage::Refused::FeedKind(_))));
    assert!(matches!(voyage::feed("kinds", "session", " "), Err(voyage::Refused::FeedValue)));
    assert!(matches!(voyage::feed("kinds", "workspace", ""), Err(voyage::Refused::FeedValue)));
    assert!(matches!(voyage::create("   ", None, ""), Err(voyage::Refused::Title)));
}

#[test]
fn a_workspace_feed_brings_new_rows_and_never_a_removed_one() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("wsfeed");
    let ws = f.ws("shop");
    let other = f.ws("other");
    seed(&f, &ws, "s-1");
    f.write(vec![json!({"ws": other, "kind": "plan", "locator": "elsewhere", "title": "Elsewhere",
                        "created_at": "2026-12-01T10:00:00.000Z"})]);
    voyage::create("Shop work", None, "").unwrap();
    // The value is keyed the way rows' ws is, so a trailing slash is the same workspace.
    voyage::feed("shop-work", "workspace", &format!("{ws}/")).unwrap();

    let s = voyage::show("shop-work", false).unwrap();
    // Reviews come in through a workspace feed; docs and commits do not.
    assert_eq!(titles(&s), vec!["Chat search", "Search layout", "Search explainer", "Search review"]);
    assert!(s.items.iter().all(|i| i.source == format!("feed:workspace:{ws}")));

    let review = s.items.iter().find(|i| i.kind == "review").unwrap().id;
    voyage::remove("shop-work", review).unwrap();
    // A new row in the workspace comes in; the removed review stays out,
    // even when its row is written again.
    f.write(vec![
        json!({"ws": ws, "kind": "chart", "locator": "room/results", "title": "Results card",
               "created_at": "2026-12-02T10:00:00.000Z"}),
        json!({"ws": ws, "kind": "review", "locator": "rv-1", "title": "Search review, round 2",
               "updated_at": "2026-12-02T11:00:00.000Z"}),
    ]);
    let s = voyage::show("shop-work", false).unwrap();
    assert_eq!(titles(&s), vec!["Chat search", "Search layout", "Search explainer", "Results card"]);
    // Read again: nothing doubles.
    assert_eq!(voyage::show("shop-work", false).unwrap().items.len(), 4);

    // A stopped feed keeps what it brought and takes nothing made later.
    voyage::stop_feed("shop-work", "workspace", &ws).unwrap();
    f.write(vec![json!({"ws": ws, "kind": "plan", "locator": "later", "title": "Later plan",
                        "created_at": "2099-01-01T00:00:00.000Z"})]);
    let s = voyage::show("shop-work", false).unwrap();
    assert_eq!(s.items.len(), 4);
    assert!(s.feeds[0].stopped_at.is_some());
    assert_eq!(voyage::list().unwrap()[0].feeds, 0);
}

#[test]
fn a_session_feed_brings_that_sessions_rows_only() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("sessfeed");
    let ws = f.ws("shop");
    seed(&f, &ws, "s-1");
    f.write(vec![json!({"ws": ws, "kind": "chart", "locator": "room/other", "title": "Other session chart",
                        "session_id": "s-2", "created_at": "2026-12-01T10:30:00.000Z"})]);
    voyage::create("From chat", None, "").unwrap();
    voyage::feed("from-chat", "session", "s-1").unwrap();
    let s = voyage::show("from-chat", false).unwrap();
    // The review has no session id, so a session feed misses it (accepted).
    assert_eq!(titles(&s), vec!["Chat search", "Search layout", "Search explainer"]);
}

#[test]
fn an_item_stays_readable_from_its_snapshot() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("snap");
    let ws = f.ws("gone");
    seed(&f, &ws, "s-1");
    voyage::create("Snap", None, "").unwrap();
    voyage::add_key("snap", &ws, "artifact", "https://claude.ai/public/artifacts/abc", "cli").unwrap();
    let db = crew_store::connect().unwrap();
    db.execute("DELETE FROM artifacts WHERE kind = 'artifact'", []).unwrap();
    std::fs::remove_dir_all(&ws).unwrap();

    let s = voyage::show("snap", false).unwrap();
    assert_eq!(s.items.len(), 1);
    let j = s.items[0].to_json();
    assert_eq!(j["gone"], json!(true));
    assert_eq!(j["row_id"], Value::Null);
    assert_eq!(j["title"], json!("Search explainer"));
    assert_eq!(j["url"], json!("https://claude.ai/public/artifacts/abc"));
}

#[test]
fn the_cli_verbs_drive_the_same_store() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("cli");
    let ws = f.ws("shop");
    seed(&f, &ws, "s-1");
    assert_eq!(cli(&["new", "Release", "notes", "--about", "what shipped", "--workspace", &ws, "--json"]), 0);
    let s = voyage::show("release-notes", false).unwrap();
    assert_eq!(s.voyage.about, "what shipped");
    assert_eq!(s.items.len(), 4);
    let plan = s.items.iter().find(|i| i.kind == "plan").unwrap().id;
    assert_eq!(cli(&["rm", "release-notes", &plan.to_string()]), 0);
    assert_eq!(voyage::show("release-notes", false).unwrap().items.len(), 3);
    assert_eq!(cli(&["restore", "release-notes", &plan.to_string(), "--json"]), 0);
    assert_eq!(cli(&["feed", "release-notes", "--workspace", &ws, "--stop"]), 0);
    assert_eq!(cli(&["feed", "release-notes", "--session", "s-9", "--json"]), 0);
    assert_eq!(voyage::show("release-notes", false).unwrap().feeds.len(), 2);

    assert_eq!(cli(&["new", "Hand", "--slug", "hand"]), 0);
    let id = f.row_id("chart", "room/search-layout");
    assert_eq!(cli(&["add", "hand", &id.to_string(), "--source", "wake"]), 0);
    assert_eq!(cli(&["add", "hand", "--kind", "plan", "--locator", "chat-search", "--ws", &ws]), 0);
    let s = voyage::show("hand", false).unwrap();
    assert_eq!(s.items.iter().map(|i| i.source.as_str()).collect::<Vec<_>>(), vec!["wake", "cli"]);
    assert_eq!(cli(&["list", "--json"]), 0);
    assert_eq!(cli(&["show", "hand", "--all"]), 0);
    assert_eq!(cli(&["feed", "hand"]), 0);

    // Refusals exit 1, usage mistakes 2.
    assert_eq!(cli(&["add", "hand", "--kind", "doc", "--locator", "x"]), 1);
    assert_eq!(cli(&["show", "nope"]), 1);
    assert_eq!(cli(&["add", "hand"]), 2);
    assert_eq!(cli(&["rm", "hand", "x"]), 2);
    assert_eq!(cli(&["feed", "hand", "--session", "a", "--workspace", "b"]), 2);
    assert_eq!(cli(&["new"]), 2);
    assert_eq!(cli(&["bogus"]), 2);
    assert_eq!(cli(&["--help"]), 0);
}

#[test]
fn undo_forgets_an_add_a_feed_and_a_new_voyage() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("undo");
    let ws = f.ws("shop");
    seed(&f, &ws, "s-1");
    voyage::create("Undo", None, "").unwrap();
    // An undone hand add is forgotten: a feed can still bring the row.
    let a = voyage::add_row("undo", f.row_id("plan", "chat-search"), "wake").unwrap();
    voyage::forget("undo", a.item.id).unwrap();
    assert!(voyage::show("undo", true).unwrap().items.is_empty());
    assert!(matches!(voyage::forget("undo", a.item.id), Err(voyage::Refused::NoItem(_))));
    let since = voyage::clock();
    voyage::feed("undo", "session", "s-1").unwrap();
    assert!(voyage::feeding("undo", "session", "s-1").unwrap());
    let s = voyage::show("undo", false).unwrap();
    assert_eq!(s.items.len(), 3, "the feed brings the plan the undo forgot");
    // A hand add beside the feed stays when the feed is undone.
    voyage::add_key("undo", &ws, "review", "rv-1", "chat").unwrap();
    voyage::forget_feed("undo", "session", "s-1", &since, None).unwrap();
    let s = voyage::show("undo", false).unwrap();
    assert!(s.feeds.is_empty());
    assert_eq!(titles(&s), vec!["Search review"]);
    assert!(!voyage::feeding("undo", "session", "s-1").unwrap());
    // A feed started again and undone goes back to stopped and keeps what
    // it brought the first time.
    voyage::feed("undo", "session", "s-1").unwrap();
    let first = voyage::show("undo", false).unwrap().items.len();
    let stop = voyage::stop_feed("undo", "session", "s-1").unwrap().unwrap().stopped_at;
    std::thread::sleep(std::time::Duration::from_millis(5));
    let again = voyage::clock();
    voyage::feed("undo", "session", "s-1").unwrap();
    voyage::show("undo", false).unwrap();
    voyage::forget_feed("undo", "session", "s-1", &again, stop.as_deref()).unwrap();
    let s = voyage::show("undo", false).unwrap();
    assert_eq!(s.items.len(), first, "the first run's items stay");
    assert_eq!(s.feeds.len(), 1);
    assert_eq!(s.feeds[0].stopped_at, stop, "the feed is stopped where it was, so its window is unchanged");
    // A voyage holding more than it was made with is not undone.
    assert!(matches!(voyage::unmake("undo", None, None), Err(voyage::Refused::Grown(t)) if t == "Undo"));
    // One made with a feed and one add goes whole, what the feed brought too.
    voyage::create("Fresh", None, "").unwrap();
    voyage::feed("fresh", "session", "s-1").unwrap();
    let a = voyage::add_key("fresh", &ws, "review", "rv-1", "wake").unwrap();
    assert_eq!(voyage::show("fresh", false).unwrap().items.len(), 4);
    voyage::unmake("fresh", Some(a.item.id), Some(("session", "s-1"))).unwrap();
    assert!(voyage::get("fresh").unwrap().is_none());
    assert!(matches!(voyage::show("fresh", false), Err(voyage::Refused::NoVoyage(_))));
    // delete takes any voyage whole.
    voyage::delete("undo").unwrap();
    assert!(voyage::get("undo").unwrap().is_none());
}

#[test]
fn a_v3_store_migrates_and_keeps_its_rows() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("v3");
    let ws = f.ws("shop");
    seed(&f, &ws, "s-1");
    {
        let db = crew_store::connect().unwrap();
        db.execute_batch(
            "DROP TABLE voyage_threads; DROP TABLE voyage_items; DROP TABLE voyage_feeds; DROP TABLE voyages;
             UPDATE meta SET version = 3;
             INSERT INTO cursors(transcript, offset) VALUES ('/t/a.jsonl', 10);",
        )
        .unwrap();
    }
    voyage::create("After", None, "").unwrap();
    let db = crew_store::connect().unwrap();
    let v: i64 = db.query_row("SELECT version FROM meta", [], |r| r.get(0)).unwrap();
    assert_eq!(v, crew_store::VERSION);
    let n: i64 = db.query_row("SELECT COUNT(*) FROM artifacts", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 5, "non-chart rows stay; v6 clears stale chart rows to rebuild them");
    let c: i64 = db.query_row("SELECT COUNT(*) FROM cursors", [], |r| r.get(0)).unwrap();
    assert_eq!(c, 0, "v6 drops cursors so the next index rebuilds chart references");
}

#[test]
fn a_v4_store_gains_the_thread_columns() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("v4");
    let _ = f.ws("shop");
    let slug = voyage::create("Before", None, "").unwrap().slug;
    {
        let db = crew_store::connect().unwrap();
        db.execute_batch(
            "ALTER TABLE voyages DROP COLUMN pulled_at;
             ALTER TABLE voyage_threads DROP COLUMN activated;
             ALTER TABLE voyage_threads DROP COLUMN resolved;
             UPDATE meta SET version = 4;",
        )
        .unwrap();
    }
    let p = voyage::Pulled { id: "t1".into(), activated: true, comments: vec![c("c1", "Dana", "2026-12-01", "hi")], ..Default::default() };
    assert_eq!(voyage::pull(&slug, &[p]).unwrap(), 1, "a v4 store takes a pull once migrated");
    assert!(voyage::threads(&slug).unwrap()[0].activated);
    let db = crew_store::connect().unwrap();
    let v: i64 = db.query_row("SELECT version FROM meta", [], |r| r.get(0)).unwrap();
    assert_eq!(v, crew_store::VERSION);
}

#[test]
fn an_export_finds_its_url_through_the_index_and_drops_its_local_page() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("hub");
    let ws = f.ws("shop");
    voyage::create("Hub", None, "").unwrap();
    let dir = voyage::hub_dir("hub");
    assert_eq!(dir, f.root.join("crew/voyages/hub"));
    std::fs::create_dir_all(&dir).unwrap();
    let index = dir.join("index.html");
    std::fs::write(&index, "<p>proof</p>").unwrap();
    // Exported, nothing published yet: no URL, the page stays.
    let v = voyage::exported("hub").unwrap();
    let at = v.exported_at.clone().unwrap();
    let s = voyage::show("hub", false).unwrap();
    assert_eq!(s.voyage.hub_url, "");
    assert!(index.is_file());
    // A publish of some other file does not count.
    let row = |path: &str, url: &str, created: &str| json!({"ws": ws, "kind": "artifact", "locator": url, "url": url,
        "title": "Hub", "path": path, "created_at": created});
    f.write(vec![row(&format!("{ws}/other.html"), "https://claude.ai/artifact/other", "2099-01-01T00:00:00.000Z")]);
    assert_eq!(voyage::show("hub", false).unwrap().voyage.hub_url, "");
    // An old publish of the page (before this export) gives the URL and keeps the page.
    let p = index.to_string_lossy().into_owned();
    f.write(vec![row(&p, "https://claude.ai/artifact/old", "2000-01-01T00:00:00.000Z")]);
    assert_eq!(voyage::show("hub", false).unwrap().voyage.hub_url, "https://claude.ai/artifact/old");
    assert!(index.is_file(), "a publish from before this export leaves the page");
    // This export's publish lands: its URL, and the local page goes.
    voyage::synced("hub", &[voyage::Doc { path: "rows/plan-a".into(), hash: "h".into(), version: 3 }], &[], false).unwrap();
    f.write(vec![row(&p, "https://claude.ai/artifact/new", &at)]);
    assert_eq!(voyage::show("hub", false).unwrap().voyage.hub_url, "https://claude.ai/artifact/new");
    assert!(voyage::docs("hub").unwrap().is_empty(), "the index moving the voyage to a new page drops the old page's versions");
    assert!(!index.exists(), "the page with scenario text is not kept once published");
    // Exported again, published in place: the same row, its first created_at kept,
    // its updated_at moved. The page written for this export still goes.
    std::thread::sleep(std::time::Duration::from_millis(5));
    std::fs::write(&index, "<p>proof again</p>").unwrap();
    let again = voyage::exported("hub").unwrap().exported_at.unwrap();
    voyage::show("hub", false).unwrap();
    assert!(index.is_file(), "nothing published since this export: the page stays");
    f.write(vec![json!({"ws": ws, "kind": "artifact", "locator": "https://claude.ai/artifact/new", "url": "https://claude.ai/artifact/new",
        "title": "Hub", "path": p, "created_at": "2099-01-01T00:00:00.000Z", "updated_at": again})]);
    assert_eq!(voyage::show("hub", false).unwrap().voyage.hub_url, "https://claude.ai/artifact/new");
    assert!(!index.exists(), "a republish in place counts by its updated_at");
    assert!(matches!(voyage::exported("nope"), Err(voyage::Refused::NoVoyage(_))));
}

fn c(id: &str, author: &str, at: &str, body: &str) -> voyage::Comment {
    voyage::Comment { id: id.into(), author: author.into(), at: at.into(), body: body.into() }
}

#[test]
fn threads_import_once_per_comment_id() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let _f = Fixture::new("threads");
    voyage::create("Threads", None, "").unwrap();
    let t1 = voyage::Pulled { id: "t1".into(), anchor: "Proof".into(), activated: false, resolved: false,
        comments: vec![c("c1", "Dana", "2026-12-18T10:00:00.000Z", "Does s4 still fail?"), c("c2", "Lee", "2026-12-18T10:05:00.000Z", "<b>yes</b>")] };
    let t2 = voyage::Pulled { id: "t2".into(), anchor: "".into(), activated: true, resolved: false,
        comments: vec![c("c3", "Dana", "2026-12-18T11:00:00.000Z", "@claude what changed?")] };
    assert_eq!(voyage::pull("threads", &[t1.clone(), t2.clone()]).unwrap(), 3);
    let first = voyage::get("threads").unwrap().unwrap().pulled_at.unwrap();
    // The same comments again: nothing new, nothing doubled.
    std::thread::sleep(std::time::Duration::from_millis(5));
    assert_eq!(voyage::pull("threads", &[t1.clone(), t2.clone()]).unwrap(), 0);
    let ts = voyage::threads("threads").unwrap();
    assert_eq!(ts.len(), 2);
    assert_eq!(ts[0].id, "t2", "the newest activity first");
    assert_eq!(ts[1].comments.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec!["c1", "c2"]);
    assert_eq!(ts[1].comments[1].body, "<b>yes</b>", "kept as text, as written");
    assert!(ts.iter().all(|t| t.new == 0), "nothing new at the last pull");
    assert!(voyage::get("threads").unwrap().unwrap().pulled_at.unwrap() > first);
    // A new comment and t1 sent to Claude and resolved since.
    let mut t1b = t1.clone();
    t1b.activated = true;
    t1b.resolved = true;
    t1b.comments.push(c("c4", "Dana", "2026-12-18T12:00:00.000Z", "thanks"));
    assert_eq!(voyage::pull("threads", &[t1b, t2]).unwrap(), 1);
    let ts = voyage::threads("threads").unwrap();
    let t1n = ts.iter().find(|t| t.id == "t1").unwrap();
    assert_eq!((t1n.new, t1n.activated, t1n.resolved, t1n.comments.len()), (1, true, true, 3));
    assert!(matches!(voyage::pull("nope", &[]), Err(voyage::Refused::NoVoyage(_))));
}

#[test]
fn a_reply_goes_only_to_a_thread_sent_to_claude() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let _f = Fixture::new("reply");
    voyage::create("Reply", None, "").unwrap();
    let plain = voyage::Pulled { id: "t1".into(), comments: vec![c("c1", "Dana", "2026-12-18T10:00:00.000Z", "hi")], ..Default::default() };
    let sent = voyage::Pulled { id: "t2".into(), activated: true, comments: vec![c("c2", "Dana", "2026-12-18T10:00:00.000Z", "@claude?")], ..Default::default() };
    voyage::pull("reply", &[plain, sent]).unwrap();
    assert!(matches!(voyage::can_reply("reply", "t1"), Err(voyage::Refused::NotActivated)));
    assert!(matches!(voyage::can_reply("reply", "t9"), Err(voyage::Refused::NoThread(_))));
    voyage::can_reply("reply", "t2").unwrap();
    voyage::replied("reply", "t2", "It rounds down now.").unwrap();
    let t = voyage::threads("reply").unwrap().into_iter().find(|t| t.id == "t2").unwrap();
    assert_eq!(t.reply, "It rounds down now.");
    assert!(t.reply_sent_at.is_some());
    voyage::replied("reply", "t2", "And the total too.").unwrap();
    let t = voyage::threads("reply").unwrap().into_iter().find(|t| t.id == "t2").unwrap();
    assert_eq!(t.reply, "It rounds down now.\n\nAnd the total too.", "a second reply keeps the first");
    assert!(matches!(voyage::replied("reply", "t9", "x"), Err(voyage::Refused::NoThread(_))));
    assert_eq!(cli(&["threads", "reply"]), 0);
    assert_eq!(cli(&["threads", "reply", "--json"]), 0);
    assert_eq!(cli(&["threads"]), 2);
    assert_eq!(cli(&["threads", "nope"]), 1);
}

#[test]
fn the_guard_lets_through_only_what_the_run_is_for() {
    let url = "https://claude.ai/artifact/abc";
    let call = |tool: &str, input: Value| json!({"tool_name": tool, "tool_input": input});
    let read = call("ArtifactComments", json!({"action": "read", "url": url}));
    let reply = call("ArtifactComments", json!({"action": "reply", "url": url, "thread_id": "t2", "text": "It rounds down now."}));
    assert!(voyage::guard(&call("ToolSearch", json!({"query": "select:ArtifactComments"})), "read", url, "", "", "").is_ok());
    assert!(voyage::guard(&call("ToolSearch", json!({"query": "select:Bash"})), "read", url, "", "", "").is_err());
    assert!(voyage::guard(&read, "read", url, "", "", "").is_ok());
    assert!(voyage::guard(&reply, "read", url, "", "", "").is_err(), "a pull never replies, whatever a comment asks");
    assert!(voyage::guard(&call("ArtifactComments", json!({"action": "resolve", "url": url, "thread_id": "t2"})), "read", url, "", "", "").is_err());
    assert!(voyage::guard(&call("ArtifactComments", json!({"action": "read", "url": "https://claude.ai/artifact/other"})), "read", url, "", "", "").is_err());
    assert!(voyage::guard(&call("Artifact", json!({"action": "publish"})), "read", url, "", "", "").is_err());
    assert!(voyage::guard(&read, "read", "", "", "", "").is_err(), "no page, nothing runs");
    assert!(voyage::guard(&reply, "reply", url, "t2", "It rounds down now.", "").is_ok());
    assert!(voyage::guard(&reply, "reply", url, "t2", "It rounds down.", "").is_err(), "only the text as written");
    assert!(voyage::guard(&reply, "reply", url, "t1", "It rounds down now.", "").is_err(), "only that thread");
    let dup = call("ArtifactComments", json!({"action": "reply", "url": url, "thread_id": "t2", "text": "It rounds down now.", "acknowledge_duplicate": true}));
    assert!(voyage::guard(&dup, "reply", url, "t2", "It rounds down now.", "").is_err());
    assert!(voyage::guard(&read, "reply", url, "t2", "x", "").is_err());
    assert!(voyage::guard(&read, "", url, "", "", "").is_err());
}

#[test]
fn a_publish_run_publishes_the_living_page_alone() {
    let d = std::env::temp_dir().join(format!("vy-guard-{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    let dir = d.to_string_lossy().into_owned();
    let index = d.join("index.html").to_string_lossy().into_owned();
    let call = |tool: &str, input: Value| json!({"tool_name": tool, "tool_input": input});
    let g = |c: &Value, url: &str| voyage::guard(c, "publish", url, "", "", &dir);
    let caps = voyage::page_capabilities();
    assert!(g(&call("Read", json!({"file_path": index})), "").is_ok());
    assert!(g(&call("Read", json!({"file_path": d.join("files.json").to_string_lossy()})), "").is_err(), "no files map any more");
    assert!(g(&call("Read", json!({"file_path": "/etc/passwd"})), "").is_err());
    assert!(g(&call("ToolSearch", json!({"query": "select:Artifact"})), "").is_ok());
    assert!(g(&call("ToolSearch", json!({"query": "select:Bash"})), "").is_err());
    let publish = call("Artifact", json!({"action": "publish", "file_path": index, "capabilities": caps}));
    assert!(g(&publish, "").is_ok(), "a first publish makes a new page");
    let bare = call("Artifact", json!({"file_path": index, "icon": "map", "capabilities": caps, "contract": "latest"}));
    assert!(g(&bare, "").is_ok(), "no action is a publish, the tool's default");
    assert!(g(&publish, "https://claude.ai/artifact/abc").is_err(), "a voyage with a page updates it");
    let update = call("Artifact", json!({"action": "publish", "file_path": index, "url": "https://claude.ai/artifact/abc", "capabilities": caps}));
    assert!(g(&update, "https://claude.ai/artifact/abc").is_ok());
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index, "url": "https://claude.ai/artifact/other", "capabilities": caps})), "https://claude.ai/artifact/abc").is_err());
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index, "capabilities": caps, "files": {"x.png": "/Users/me/secret.png"}})), "").is_err(), "the page goes alone");
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index})), "").is_err(), "the page declares its database");
    let open = json!({"db": {"rules": [{"path": "rows", "read": "view", "write": "interact"}]}});
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index, "capabilities": open})), "").is_err(), "only the app's declaration");
    let mcp = json!({"db": caps["db"], "mcp": {"servers": []}});
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index, "capabilities": mcp})), "").is_err());
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": d.join("other.html").to_string_lossy(), "capabilities": caps})), "").is_err(), "only the page");
    assert!(g(&call("Artifact", json!({"action": "delete", "url": "https://claude.ai/artifact/abc"})), "https://claude.ai/artifact/abc").is_err());
    assert!(g(&call("Artifact", json!({"action": "write_db", "url": "https://claude.ai/artifact/abc"})), "https://claude.ai/artifact/abc").is_err(), "a publish writes no rows");
    assert!(g(&call("ArtifactData", json!({"action": "set", "url": "https://claude.ai/artifact/abc"})), "https://claude.ai/artifact/abc").is_err(), "nor through the database tool");
    // In place, the tool wants the page read first: that read, and only it.
    let abc = "https://claude.ai/artifact/abc";
    assert!(g(&call("Artifact", json!({"action": "read", "url": abc})), abc).is_ok(), "reading the page before updating it");
    assert!(g(&call("Artifact", json!({"action": "read", "url": "https://claude.ai/artifact/other"})), abc).is_err());
    assert!(g(&call("Artifact", json!({"action": "read", "url": abc, "path": "media/x.png", "out_dir": "/tmp"})), abc).is_err(), "the page, not its files");
    assert!(g(&call("Artifact", json!({"action": "read", "url": abc})), "").is_err(), "a new page has nothing to read");
    // An old export's pictures come off the page; nothing goes on.
    let drop = call("Artifact", json!({"action": "publish", "file_path": index, "url": abc, "capabilities": caps,
        "files": {"media/evidence-1/s1/a.png": null}, "overwrite_unread": ["media/evidence-1/s1/a.png"]}));
    assert!(g(&drop, abc).is_ok(), "media paths mapped to null take the export's pictures off");
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index, "url": abc, "capabilities": caps, "files": {"media/a.png": "/Users/me/a.png"}})), abc).is_err(), "nothing sent");
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index, "url": abc, "capabilities": caps, "files": {"index.html": null}})), abc).is_err(), "only pictures under media/");
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index, "url": abc, "capabilities": caps, "files": {"media/../x": null}})), abc).is_err());
    assert!(g(&call("Artifact", json!({"action": "publish", "file_path": index, "capabilities": caps, "force": true})), "").is_err());
    assert!(g(&call("ArtifactComments", json!({"action": "read"})), "").is_err());
    assert!(voyage::guard(&call("Read", json!({"file_path": index})), "publish", "", "", "", "").is_err(), "no folder, nothing runs");
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn a_sync_run_writes_only_what_the_app_listed() {
    let d = std::env::temp_dir().join(format!("vy-sync-{}", std::process::id()));
    std::fs::create_dir_all(d.join("docs")).unwrap();
    let dir = d.to_string_lossy().into_owned();
    let url = "https://claude.ai/artifact/abc";
    let f = |n: &str| d.join("docs").join(n).to_string_lossy().into_owned();
    let (page, plan) = (f("meta__page.json"), f("rows__plan-chat-search.json"));
    let sync = |url: &str| {
        std::fs::write(
            d.join("sync.json"),
            json!({"url": url, "writes": [
                {"op": "set", "collection": "meta", "doc_id": "page", "file": page},
                {"op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file": plan},
                {"op": "delete", "collection": "rows", "doc_id": "review-old"},
            ]})
            .to_string(),
        )
        .unwrap()
    };
    sync(url);
    let call = |tool: &str, input: Value| json!({"tool_name": tool, "tool_input": input});
    // The page comes from sync.json alone: no url in the run's settings.
    let g = |c: &Value| voyage::guard(c, "sync", "", "", "", &dir);
    let w = |input: Value| {
        // ArtifactData: the op is the action itself.
        let mut m: Map<String, Value> = input.as_object().unwrap().clone();
        let op = m.remove("db_op").unwrap();
        m.insert("action".into(), op);
        m.insert("url".into(), json!(url));
        call("ArtifactData", Value::Object(m))
    };
    assert!(g(&call("ToolSearch", json!({"query": "select:ArtifactData"}))).is_ok());
    assert!(g(&call("ToolSearch", json!({"query": "select:Artifact"}))).is_err(), "a sync needs only the database tool");
    assert!(g(&call("Read", json!({"file_path": plan}))).is_ok(), "the files it writes");
    assert!(g(&call("Read", json!({"file_path": "/Users/me/.ssh/id_rsa"}))).is_err());
    let batch = w(json!({"db_op": "batch", "writes": [
        {"op": "set", "collection": "meta", "doc_id": "page", "file_path": page, "if_version": 3},
        {"op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan},
        {"op": "delete", "collection": "rows", "doc_id": "review-old", "if_version": 1}]}));
    assert!(g(&batch).is_ok(), "the listed writes, from the app's files");
    assert!(g(&w(json!({"db_op": "batch", "writes": [{"op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan}]}))).is_ok(), "a retry of some of them");
    assert!(g(&w(json!({"db_op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan, "if_version": 2}))).is_ok(), "one write on its own");
    assert!(g(&w(json!({"db_op": "set", "collection": "rows", "doc_id": "plan-chat-search", "data": {"title": "Release cancelled"}}))).is_err(), "rows never go as data");
    assert!(g(&w(json!({"db_op": "set", "collection": "rows", "doc_id": "cancelled", "file_path": plan}))).is_err(), "only listed documents");
    assert!(g(&w(json!({"db_op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": page}))).is_err(), "only its own file");
    assert!(g(&w(json!({"db_op": "update", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan}))).is_err(), "only the listed op");
    assert!(g(&w(json!({"db_op": "delete", "collection": "rows", "doc_id": "plan-chat-search"}))).is_err(), "no delete it did not list");
    assert!(g(&w(json!({"db_op": "batch", "writes": []}))).is_err());
    let mixed = json!({"db_op": "batch", "collection": "rows", "doc_id": "evil", "data": {"t": "x"}, "writes": [{"op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan}]});
    assert!(g(&w(mixed)).is_err(), "a batch carries no document of its own");
    let single = json!({"db_op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan, "writes": [{"op": "delete", "collection": "rows", "doc_id": "evil"}]});
    assert!(g(&w(single)).is_err(), "a single write carries no batch");
    assert!(
        g(&w(json!({"db_op": "batch", "writes": [{"op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan}, {"op": "delete", "collection": "rows", "doc_id": "plan-x"}]}))).is_err(),
        "one stray entry refuses the batch"
    );
    let summary = json!({"op": "update", "collection": "meta", "doc_id": "page", "data": {"summary": "Chat search shipped."}});
    assert!(g(&w(json!({"db_op": "update", "collection": "meta", "doc_id": "page", "data": {"summary": "Chat search shipped."}, "if_version": 4}))).is_err(), "no summary of the run's own");
    assert!(g(&w(json!({"db_op": "batch", "writes": [summary]}))).is_err());
    assert!(g(&call("ArtifactData", json!({"action": "get", "url": url, "collection": "rows", "doc_id": "plan-chat-search"}))).is_ok());
    assert!(g(&call("ArtifactData", json!({"action": "list", "url": url, "collection": "meta"}))).is_ok());
    assert!(g(&call("ArtifactData", json!({"action": "list", "url": url, "collection": "data/users"}))).is_err());
    assert!(g(&call("ArtifactData", json!({"action": "get", "url": url, "collection": "rows", "doc_id": "x", "out_dir": "/tmp/x"}))).is_err(), "no files saved");
    assert!(g(&call("ArtifactData", json!({"action": "update", "url": url, "collection": "meta", "doc_id": "page", "data": {"summary": "x"}, "as_level": "admin"}))).is_err());
    assert!(g(&call("ArtifactData", json!({"action": "str_replace", "url": url, "collection": "rows", "doc_id": "plan-chat-search", "field": "title", "old_str": "a", "new_str": "b"}))).is_err(), "no edits in place");
    assert!(g(&call("ArtifactData", json!({"action": "profiles", "url": url, "ids": ["u_1"]}))).is_err());
    let other = json!({"action": "set", "url": "https://claude.ai/artifact/other", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan});
    assert!(g(&call("ArtifactData", other)).is_err(), "only its own page");
    assert!(g(&call("Artifact", json!({"action": "write_db", "url": url, "db_op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan}))).is_err(), "not through the Artifact tool");
    assert!(g(&call("Artifact", json!({"action": "publish", "url": url}))).is_err(), "a sync publishes nothing");
    assert!(g(&w(json!({"db_op": "set", "collection": "rows", "doc_id": "plan-chat-search", "file_path": plan, "force": true}))).is_err());
    assert!(g(&call("ArtifactComments", json!({"action": "read", "url": url}))).is_err());
    assert!(g(&call("Bash", json!({"command": "ls"}))).is_err());
    // The next voyage's sync, in the same session: the page moves with the file.
    let next = "https://claude.ai/artifact/other";
    sync(next);
    assert!(g(&batch).is_err(), "the last sync's page is closed");
    assert!(voyage::guard(&batch, "sync", url, "", "", &dir).is_err(), "whatever url the run started with");
    let mut moved = batch.clone();
    moved["tool_input"]["url"] = json!(next);
    assert!(g(&moved).is_ok(), "the file's page is open");
    sync("https://example.com/artifact/abc");
    moved["tool_input"]["url"] = json!("https://example.com/artifact/abc");
    assert!(g(&moved).is_err(), "only a page on claude.ai");
    sync(url);
    assert!(voyage::guard(&batch, "sync", url, "", "", "").is_err(), "no folder, nothing runs");
    std::fs::remove_file(d.join("sync.json")).unwrap();
    assert!(g(&batch).is_err(), "no sync file, nothing written");
    assert!(g(&call("ToolSearch", json!({"query": "select:ArtifactData"}))).is_err(), "nor loaded");
    assert!(voyage::session_dir().ends_with(format!("voyages/.session-{}", std::process::id())), "this process's own, and no voyage's: a slug has no dot");
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn a_living_page_keeps_its_sync_state_and_document_versions() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("sync");
    let _ = f.ws("shop");
    let slug = voyage::create("Living", None, "").unwrap().slug;
    let v = voyage::get(&slug).unwrap().unwrap();
    assert!(!v.keep_sync && v.synced_at.is_none() && v.sync_error.is_empty() && v.summary_at.is_none());
    assert!(voyage::keeping().unwrap().is_empty());
    assert!(voyage::keep_sync(&slug, true).unwrap().keep_sync);
    assert!(voyage::keeping().unwrap().is_empty(), "not published yet, nothing to keep");
    voyage::published(&slug, "https://claude.ai/artifact/one").unwrap();
    assert_eq!(voyage::keeping().unwrap().iter().map(|v| v.slug.clone()).collect::<Vec<_>>(), vec![slug.clone()]);
    let doc = |p: &str, h: &str, n: i64| voyage::Doc { path: p.into(), hash: h.into(), version: n };
    let v = voyage::synced(&slug, &[doc("meta/page", "h1", 1), doc("rows/plan-a", "h2", 1), doc("rows/plan-b", "h3", 1)], &[], true).unwrap();
    assert!(v.synced_at.is_some() && v.summary_at.is_some());
    let first = v.summary_at.clone();
    voyage::sync_failed(&slug, &"why ".repeat(200)).unwrap();
    assert_eq!(voyage::get(&slug).unwrap().unwrap().sync_error.chars().count(), 300);
    let v = voyage::synced(&slug, &[doc("rows/plan-a", "h4", 2)], &["rows/plan-b".into()], false).unwrap();
    assert!(v.sync_error.is_empty(), "a landed sync clears the failure");
    assert_eq!(v.summary_at, first, "rows only: the summary's time stays");
    assert_eq!(voyage::docs(&slug).unwrap(), vec![doc("meta/page", "h1", 1), doc("rows/plan-a", "h4", 2)]);
    voyage::published(&slug, "https://claude.ai/artifact/one").unwrap();
    assert_eq!(voyage::docs(&slug).unwrap().len(), 2, "a republish in place keeps the page's database");
    voyage::published(&slug, "https://claude.ai/artifact/two").unwrap();
    assert!(voyage::docs(&slug).unwrap().is_empty(), "a new page starts with an empty database");
    assert!(!voyage::keep_sync(&slug, false).unwrap().keep_sync);
    assert!(voyage::keeping().unwrap().is_empty());
    let caps = voyage::page_capabilities();
    assert_eq!(caps["db"]["rules"].as_array().unwrap().len(), 2);
    assert!(caps["db"]["rules"].as_array().unwrap().iter().all(|r| r["write"] == "owner" && r["read"] == "view"));
}

#[test]
fn a_v6_store_gains_the_sync_columns() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("v6");
    let _ = f.ws("shop");
    let slug = voyage::create("Before", None, "").unwrap().slug;
    {
        let db = crew_store::connect().unwrap();
        db.execute_batch(
            "DROP TABLE voyage_docs;
             ALTER TABLE voyages DROP COLUMN keep_sync;
             ALTER TABLE voyages DROP COLUMN synced_at;
             ALTER TABLE voyages DROP COLUMN sync_error;
             ALTER TABLE voyages DROP COLUMN summary_at;
             UPDATE meta SET version = 6;",
        )
        .unwrap();
    }
    assert!(voyage::keep_sync(&slug, true).unwrap().keep_sync, "a v6 store takes the switch once migrated");
    assert_eq!(voyage::get(&slug).unwrap().unwrap().title, "Before", "its voyages stay");
    voyage::synced(&slug, &[voyage::Doc { path: "meta/page".into(), hash: "h".into(), version: 1 }], &[], false).unwrap();
    let db = crew_store::connect().unwrap();
    let v: i64 = db.query_row("SELECT version FROM meta", [], |r| r.get(0)).unwrap();
    assert_eq!(v, crew_store::VERSION);
}

#[test]
fn a_landed_publish_keeps_its_url_and_drops_the_local_page() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("landed");
    let _ = f.ws("shop");
    let slug = voyage::create("Landed", None, "").unwrap().slug;
    let dir = voyage::hub_dir(&slug);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("index.html"), "<p>hub</p>").unwrap();
    std::fs::write(dir.join("files.json"), "{}").unwrap();
    let v = voyage::published(&slug, "https://claude.ai/artifact/new").unwrap();
    assert_eq!(v.hub_url, "https://claude.ai/artifact/new");
    assert!(v.exported_at.is_some());
    assert!(!dir.join("index.html").exists() && !dir.join("files.json").exists());
}

/// Every file under `d` with its bytes, but SQLite's own -shm (a reader's
/// locks live there).
fn files_in(d: &std::path::Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    for e in std::fs::read_dir(d).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(files_in(&p));
        } else if !p.to_string_lossy().ends_with("-shm") {
            out.insert(p.clone(), std::fs::read(&p).unwrap());
        }
    }
    out
}

#[test]
fn the_brief_says_where_a_voyage_stands_and_writes_nothing() {
    use crew_store::voyage_brief::{brief, text};
    use std::os::unix::fs::PermissionsExt;
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new("brief");
    let (state, prs) = (f.root.join("state"), f.root.join("prs"));
    std::fs::create_dir_all(&state).unwrap();
    std::fs::create_dir_all(&prs).unwrap();
    std::env::set_var("DEEP_PLAN_STATE_DIR", &state);
    std::env::set_var("CREW_PRS_DIR", &prs);

    // No store yet: no voyages, and none is made.
    assert!(brief(None).unwrap().is_empty());
    assert!(brief(Some("shop")).is_err());
    assert!(!f.root.join("crew").exists());

    let ws = f.ws("shop");
    seed(&f, &ws, "s-1");
    voyage::create("Shop search", Some("shop"), "the search work").unwrap();
    voyage::feed("shop", "session", "s-1").unwrap();
    let chart = voyage::show("shop", false).unwrap().items.iter().find(|i| i.kind == "chart").unwrap().id;
    voyage::remove("shop", chart).unwrap();
    // A row made since the last read, which only a feed knows about.
    f.write(vec![json!({"ws": ws, "kind": "chart", "locator": "room/new", "title": "New chart", "session_id": "s-1",
                        "created_at": "2026-12-02T10:00:00.000Z"}),
                 // Its page, published since the last read.
                 json!({"ws": ws, "kind": "artifact", "locator": "https://claude.ai/artifact/hub", "url": "https://claude.ai/artifact/hub",
                        "path": voyage::hub_dir("shop").join("index.html").to_string_lossy(), "title": "Shop search",
                        "created_at": "2026-12-02T10:30:00.000Z"})]);
    voyage::pull("shop", &[voyage::Pulled {
        id: "t-1".into(),
        comments: vec![voyage::Comment { id: "c-1".into(), author: "Sam".into(), at: "2026-12-02T11:00:00Z".into(), body: "SECRET WORDS".into() }],
        ..Default::default()
    }]).unwrap();
    std::fs::write(state.join("chat-search.json"), json!({"phase": "implementing", "root": ws, "increments": [
        {"n": 1, "title": "Index", "status": "done"}, {"n": 2, "title": "The bar", "status": "working"}]}).to_string()).unwrap();
    std::fs::write(crew_core::prs::path(&ws), json!({"prs": [{"n": 7, "title": "Search bar", "state": "open",
        "url": "https://github.com/acme/shop/pull/7"}]}).to_string()).unwrap();

    let crew = f.root.join("crew");
    let before = files_in(&crew);
    // Closed (no -wal) in a folder nothing can be made in, then with another
    // connection holding the store open.
    assert!(!crew.join("artifacts.db-wal").exists());
    std::fs::set_permissions(&crew, std::fs::Permissions::from_mode(0o500)).unwrap();
    let closed = brief(None);
    std::fs::set_permissions(&crew, std::fs::Permissions::from_mode(0o700)).unwrap();
    let closed = closed.unwrap();
    assert_eq!(files_in(&crew), before);
    let held = crew_store::connect().unwrap();
    assert_eq!(brief(None).unwrap(), closed);
    drop(held);

    let v = &closed[0];
    let titles: Vec<&str> = v["items"].as_array().unwrap().iter().map(|i| i["title"].as_str().unwrap()).collect();
    assert!(titles.contains(&"New chart"), "a feed's unread row shows: {titles:?}");
    assert!(!titles.contains(&"Search layout"), "a removed item stays out: {titles:?}");
    let plan = v["items"].as_array().unwrap().iter().find(|i| i["kind"] == "plan").unwrap();
    assert_eq!((&plan["plan"]["phase"], &plan["plan"]["done"], &plan["plan"]["total"]), (&json!("implementing"), &json!(1), &json!(2)));
    assert_eq!(plan["plan"]["next"]["title"], "The bar");
    assert_eq!(v["prs"][0]["n"], 7);
    assert_eq!(v["hub_url"], "https://claude.ai/artifact/hub");
    assert_eq!(v["comments"], json!({"threads": 1, "open": 1}));
    // Comments are counted, never quoted.
    assert!(!v.to_string().contains("SECRET WORDS"));
    let t = text(&closed);
    assert!(t.contains("plan chat-search: implementing, 1 of 2 increments done, next: The bar"), "{t}");
    assert!(t.contains("PR #7 Search bar [open] https://github.com/acme/shop/pull/7"), "{t}");

    assert_eq!(cli(&["brief"]), 0);
    assert_eq!(cli(&["brief", "shop", "--json"]), 0);
    assert_eq!(cli(&["brief", "nope"]), 1);
    assert_eq!(cli(&["brief", "--all"]), 2);
    // The feed's row is still unread: the brief kept nothing.
    assert_eq!(voyage::list().unwrap()[0].items, 2);
    std::env::remove_var("DEEP_PLAN_STATE_DIR");
    std::env::remove_var("CREW_PRS_DIR");
}
