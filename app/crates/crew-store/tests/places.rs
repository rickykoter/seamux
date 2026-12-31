//! The places a voyage goes to besides claude.ai (places.rs), on a throwaway
//! store (L10): the setup, a voyage's page and its rows, a create nobody
//! answered for, the v7 to v8 migration, and the guard on a Notion run.
//!
//! The store reads its paths from the environment, which is process-wide,
//! so every test of it holds ENV for its whole run.

use crew_store::places::{self, Making, PlacedRow, Setup, NOTION};
use crew_store::voyage;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;

static ENV: Mutex<()> = Mutex::new(());

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Dir {
        let d = std::env::temp_dir().canonicalize().unwrap().join(format!("crew-places-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Dir(d)
    }
    fn store(name: &str) -> Dir {
        let d = Dir::new(name);
        std::env::set_var("HOME", d.0.join("home"));
        std::env::set_var("XDG_CACHE_HOME", d.0.join("cache"));
        std::env::set_var("CREW_DURABLE_DIR", d.0.join("crew"));
        std::env::remove_var("CREW_HOME");
        d
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn setup(contents: &[&str]) -> Setup {
    Setup {
        parent_id: "p1".into(),
        parent_title: "Voyages".into(),
        parent_url: "https://app.notion.com/p/p1".into(),
        contents: contents.iter().map(|c| c.to_string()).collect(),
        account: "Acme".into(),
        ..Default::default()
    }
}

fn row(key: &str, id: &str, hash: &str) -> PlacedRow {
    PlacedRow { key: key.into(), row_id: id.into(), hash: hash.into() }
}

#[test]
fn a_setup_needs_a_page_and_something_to_send() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let _d = Dir::store("setup");
    assert_eq!(places::setup(NOTION).unwrap(), None);
    assert!(places::save_setup(NOTION, &setup(&[])).is_err());
    assert!(places::save_setup(NOTION, &setup(&["pictures"])).is_err(), "nothing it knows how to send");
    assert!(places::save_setup(NOTION, &Setup { parent_id: " ".into(), ..setup(&["plans"]) }).is_err());
    places::save_setup(NOTION, &setup(&["reviews", "plans", "plans", "pictures"])).unwrap();
    let s = places::setup(NOTION).unwrap().unwrap();
    assert_eq!((s.contents.join(","), s.parent_title.as_str(), s.account.as_str()), ("plans,reviews".into(), "Voyages", "Acme"));
    assert!(s.checked_at.is_some() && s.error.is_empty());
    places::checked(NOTION, &"gone ".repeat(100)).unwrap();
    assert_eq!(places::setup(NOTION).unwrap().unwrap().error.chars().count(), 300);
    places::save_setup(NOTION, &setup(&["plans"])).unwrap();
    assert_eq!(places::setup(NOTION).unwrap().unwrap().error, "", "a save was checked first, so it clears the failure");
}

#[test]
fn a_voyages_page_keeps_its_ids_and_its_own_switch() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let _d = Dir::store("page");
    let slug = voyage::create("Living", None, "").unwrap().slug;
    let other = voyage::create("Other", None, "").unwrap().slug;
    let kept = || places::keeping(NOTION).unwrap().into_iter().map(|(s, _)| s).collect::<Vec<_>>();
    assert_eq!(places::placed(&slug, NOTION).unwrap(), places::Placed::default());
    assert!(places::placed("nope", NOTION).is_err());
    places::save_setup(NOTION, &setup(&["plans"])).unwrap();

    places::keep_sync(&slug, NOTION, true).unwrap();
    assert!(!voyage::get(&slug).unwrap().unwrap().keep_sync, "claude.ai's switch is its own");
    assert!(kept().is_empty(), "no page yet, nothing to keep");
    places::sending(&slug, NOTION, Making::Page).unwrap();
    assert!(!places::placed(&slug, NOTION).unwrap().ready());
    assert!(places::pages(NOTION).unwrap().is_empty(), "a page that may be there is not listed yet");
    let p = places::made_page(&slug, NOTION, "pg", "https://app.notion.com/p/pg", "Living", "Underway.").unwrap();
    assert!(p.ready() && p.making.is_none() && p.line == "Underway.");
    assert_eq!(kept(), vec![slug.clone()]);

    places::sending(&slug, NOTION, Making::Table).unwrap();
    let (_, p) = places::keeping(NOTION).unwrap().remove(0);
    assert_eq!((p.table_id.as_str(), p.making), ("", Some(Making::Table)), "a table that may be there: whoever syncs is told");
    let p = places::made_table(&slug, NOTION, "tb", "collection://src").unwrap();
    assert_eq!((p.table_id.as_str(), p.source_id.as_str(), p.making), ("tb", "collection://src", None));

    places::sending(&slug, NOTION, Making::Rows).unwrap();
    let p = places::rows_landed(&slug, NOTION, &[row("plan:a", "r1", "h1")], false).unwrap();
    assert_eq!(p.making, Some(Making::Rows), "one row is still unanswered for");
    assert!(p.ready(), "which a sync settles by reading the table");
    let p = places::rows_landed(&slug, NOTION, &[row("plan:b", "r2", "h2"), row("plan:a", "r1", "h9")], true).unwrap();
    assert_eq!(p.making, None);
    assert_eq!(places::rows(&slug, NOTION).unwrap(), vec![row("plan:a", "r1", "h9"), row("plan:b", "r2", "h2")]);
    assert!(places::rows(&other, NOTION).unwrap().is_empty() && places::rows(&slug, "docs").unwrap().is_empty());

    assert_eq!(places::failed(&slug, NOTION, "no answer").unwrap().sync_error, "no answer");
    let p = places::synced(&slug, NOTION).unwrap();
    assert!(p.synced_at.is_some() && p.sync_error.is_empty());

    places::set_gone(&slug, NOTION, true).unwrap();
    assert!(kept().is_empty(), "a page that is gone stops its sync");
    let p = places::start_over(&slug, NOTION).unwrap();
    assert!(p.keep_sync && p.page_id.is_empty() && !p.gone && p.synced_at.is_none(), "a new page, and the switch as the person left it");
    assert!(places::rows(&slug, NOTION).unwrap().is_empty(), "the old page's rows are not the new one's");

    places::made_page(&slug, NOTION, "pg2", "u", "Living", "").unwrap();
    places::disconnect(NOTION).unwrap();
    let p = places::placed(&slug, NOTION).unwrap();
    assert!(!p.keep_sync && p.page_id == "pg2", "disconnecting stops the sync and keeps the page's id");
    assert_eq!(places::pages(NOTION).unwrap(), vec![(slug.clone(), "Living".to_string(), p)], "and it is still listed");
    assert!(places::pages("docs").unwrap().is_empty());
    places::keep_sync(&slug, NOTION, true).unwrap();
    assert!(kept().is_empty(), "nothing syncs to a place that is not set up");

    places::rows_landed(&slug, NOTION, &[row("plan:a", "r1", "h")], true).unwrap();
    voyage::delete(&slug).unwrap();
    let db = crew_store::connect().unwrap();
    let left: i64 = db.query_row("SELECT (SELECT COUNT(*) FROM voyage_places) + (SELECT COUNT(*) FROM voyage_place_rows)", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 0, "a deleted voyage leaves no ids behind");
}

#[test]
fn a_v7_store_gains_the_tables_and_keeps_its_voyages() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let d = Dir::store("v7");
    // A store as version 7 left it, with one voyage in it.
    std::fs::create_dir_all(d.0.join("crew")).unwrap();
    let db = rusqlite::Connection::open(d.0.join("crew/artifacts.db")).unwrap();
    db.execute_batch(
        "CREATE TABLE meta(version INTEGER NOT NULL);
         INSERT INTO meta(version) VALUES (7);
         CREATE TABLE voyages(
           id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
           about TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
           hub_url TEXT NOT NULL DEFAULT '', exported_at TEXT, pulled_at TEXT,
           keep_sync INTEGER NOT NULL DEFAULT 0, synced_at TEXT,
           sync_error TEXT NOT NULL DEFAULT '', summary_at TEXT);
         INSERT INTO voyages(slug, title, created_at, updated_at, keep_sync) VALUES ('before', 'Before', 'x', 'x', 1);",
    )
    .unwrap();
    drop(db);
    assert!(places::keep_sync("before", NOTION, true).unwrap().keep_sync);
    let v = voyage::get("before").unwrap().unwrap();
    assert!(v.keep_sync && v.title == "Before", "what was there stays");
    let v: i64 = crew_store::connect().unwrap().query_row("SELECT version FROM meta", [], |r| r.get(0)).unwrap();
    assert_eq!(v, crew_store::VERSION);
}

fn t(name: &str) -> String {
    format!("mcp__claude_ai_Notion__notion-{name}")
}

fn guard(d: &Dir, tool: &str, input: Value) -> Result<(), String> {
    voyage::guard(&json!({"tool_name": tool, "tool_input": input}), "notion", "", "", "", &d.0.to_string_lossy())
}

#[test]
fn a_search_makes_only_the_search_the_person_pressed() {
    let d = Dir::new("search");
    let drive = "mcp__claude_ai_Google_Drive__search_files";
    let ask = |tool: &str, input: Value| voyage::guard(&json!({"tool_name": tool, "tool_input": input}), "search", "", "", "", &d.0.to_string_lossy());
    let list = |v: Value| std::fs::write(d.0.join("notion.json"), v.to_string()).unwrap();
    let (n, g) = (json!({"query": "coupon"}), json!({"query": "fullText contains 'coupon'"}));
    assert!(ask(&t("search"), n.clone()).is_err(), "nothing listed, nothing sent");
    list(json!({"turn": "t1", "calls": [{"tool": t("search"), "input": n}]}));
    assert!(ask("ToolSearch", json!({"query": format!("select:{}", t("search"))})).is_ok());
    assert!(ask("ToolSearch", json!({"query": format!("select:{drive}")})).is_err());
    assert!(ask(&t("search"), n.clone()).is_ok());
    assert!(ask(&t("search"), json!({"query": "coupon codes"})).is_err(), "other words");
    assert!(ask(drive, g.clone()).is_err(), "the other place");
    list(json!({"turn": "t2", "calls": [{"tool": drive, "input": g}]}));
    assert!(ask(drive, g.clone()).is_ok() && ask(&t("search"), n).is_err());
    let (arts, a) = ("mcp__claude-artifacts__list_artifacts", json!({"query": "coupon", "limit": 10}));
    list(json!({"turn": "t3", "calls": [{"tool": arts, "input": a}]}));
    assert!(ask("ToolSearch", json!({"query": format!("select:{arts}")})).is_ok() && ask(arts, a.clone()).is_ok());
    assert!(ask(arts, json!({"query": "coupon", "limit": 500})).is_err() && ask(arts, json!({})).is_err());
    // Slack's public channels, and its private ones only when that is what was pressed.
    let slack = |t: &str| format!("mcp__claude_ai_Slack__slack_{t}");
    let (public, all, k) = (slack("search_public"), slack("search_public_and_private"), json!({"keywords": ["coupon"], "limit": 10}));
    list(json!({"turn": "t3", "calls": [{"tool": public, "input": k}]}));
    assert!(ask(&public, k.clone()).is_ok() && ask(&all, k.clone()).is_err(), "a public search never reads the private ones");
    assert!(ask("ToolSearch", json!({"query": format!("select:{all}")})).is_err());
    list(json!({"turn": "t3", "calls": [{"tool": all, "input": k}]}));
    assert!(ask(&all, k.clone()).is_ok() && ask(&public, k.clone()).is_err());
    for t in ["send_message", "read_channel", "read_thread", "search_users", "create_canvas"].map(slack) {
        list(json!({"turn": "t3", "calls": [{"tool": t, "input": k}]}));
        assert!(ask(&t, k.clone()).is_err(), "{t}");
    }
    // The tools that come with it never run, listed or not.
    for t in ["publish_version", "publish_files", "edit_version", "delete_artifact", "read_artifact", "db_write", "reply_comment"].map(|t| format!("mcp__claude-artifacts__{t}")) {
        list(json!({"turn": "t4", "calls": [{"tool": arts, "input": a}, {"tool": t, "input": {}}]}));
        assert!(ask(&t, json!({})).is_err() && ask("ToolSearch", json!({"query": format!("select:{t}")})).is_err(), "{t}");
    }
    // Even a listed call of another tool is refused, and a Notion run may not search Drive.
    list(json!({"turn": "t3", "calls": [{"tool": t("fetch"), "input": {"id": "p1"}}, {"tool": t("create-pages"), "input": {}}, {"tool": "Bash", "input": {"command": "ls"}}, {"tool": drive, "input": g}]}));
    for (tool, input) in [(t("fetch"), json!({"id": "p1"})), (t("create-pages"), json!({})), ("Bash".into(), json!({"command": "ls"}))] {
        assert!(ask(&tool, input).is_err(), "{tool}");
    }
    assert!(guard(&d, drive, g).is_err() && guard(&d, arts, a).is_err());
}

#[test]
fn a_notion_run_makes_only_the_calls_written_out_for_it() {
    let d = Dir::new("guard");
    let page = json!({"parent": {"type": "page_id", "page_id": "p1"}, "pages": [{"properties": {"title": "Living"}, "content": "Underway.\n\\*not bold\\*"}]});
    let fetch = json!({"id": "p1"});
    let list = |v: Value| std::fs::write(d.0.join("notion.json"), v.to_string()).unwrap();

    assert!(guard(&d, &t("fetch"), fetch.clone()).is_err(), "no file, nothing runs");
    std::fs::write(d.0.join("notion.json"), "{\"calls\": [").unwrap();
    assert!(guard(&d, &t("fetch"), fetch.clone()).is_err(), "nor with half a file");
    list(json!({"turn": "t1"}));
    assert!(guard(&d, &t("fetch"), fetch.clone()).is_err(), "nor with none listed");
    assert!(voyage::guard(&json!({"tool_name": t("fetch"), "tool_input": fetch}), "notion", "", "", "", "").is_err(), "nor with no folder");

    list(json!({"turn": "t1", "calls": [{"tool": t("fetch"), "input": fetch}, {"tool": t("create-pages"), "input": page}]}));
    for q in [t("fetch"), format!("{},{}", t("create-pages"), t("fetch")), format!(" {} , {}", t("create-pages"), t("fetch"))] {
        assert!(guard(&d, "ToolSearch", json!({"query": format!("select:{q}"), "max_results": 5})).is_ok(), "{q}");
    }
    for q in ["select:".into(), "notion".into(), format!("select:{}", t("search")), format!("select:{},Bash", t("fetch")), t("fetch")] {
        assert!(guard(&d, "ToolSearch", json!({"query": q})).is_err(), "{q}");
    }
    assert!(guard(&d, &t("fetch"), fetch.clone()).is_ok());
    assert!(guard(&d, &t("fetch"), fetch.clone()).is_ok(), "a read may be made again");
    assert!(guard(&d, &t("fetch"), json!({"id": "p2"})).is_err(), "another page");
    assert!(guard(&d, &t("fetch"), json!({"id": "p1", "include_discussions": true})).is_err(), "an extra field");
    assert!(guard(&d, &t("search"), fetch.clone()).is_err(), "another tool");
    assert!(guard(&d, "mcp__claude_ai_Slack__slack_send_message", fetch.clone()).is_err());
    assert!(guard(&d, "Bash", json!({"command": "ls"})).is_err());

    let mut word = page.clone();
    word["pages"][0]["content"] = json!("Underway.\n*not bold*");
    assert!(guard(&d, &t("create-pages"), word).is_err(), "a changed word");
    let mut less = page.clone();
    less.as_object_mut().unwrap().remove("parent");
    assert!(guard(&d, &t("create-pages"), less).is_err(), "a missing field");
    assert!(guard(&d, &t("create-pages"), page.clone()).is_ok(), "a refusal used nothing up");
    assert!(guard(&d, &t("create-pages"), page.clone()).is_err(), "a create goes through once");
    list(json!({"turn": "t2", "calls": [{"tool": t("create-pages"), "input": page}]}));
    assert!(guard(&d, &t("create-pages"), page.clone()).is_ok(), "the next turn's is its own");

    // Two the same are two.
    list(json!({"turn": "t3", "calls": [{"tool": t("create-pages"), "input": page}, {"tool": t("create-pages"), "input": page}]}));
    assert_eq!((0..3).filter(|_| guard(&d, &t("create-pages"), page.clone()).is_ok()).count(), 2);
    for turn in [json!(null), json!(""), json!("../t"), json!(4)] {
        list(json!({"turn": turn, "calls": [{"tool": t("create-pages"), "input": page}]}));
        assert!(guard(&d, &t("create-pages"), page.clone()).is_err(), "a write needs its turn's id: {turn}");
    }
}

#[test]
fn a_notion_run_never_deletes_even_when_it_is_listed() {
    let d = Dir::new("never");
    let input = json!({"page_ids": ["p1"], "user_confirmed": true});
    let tools = [t("delete-pages"), t("move-pages"), t("create-comment"), "Bash".to_string()];
    let calls: Vec<Value> = tools.iter().map(|n| json!({"tool": n, "input": input})).collect();
    std::fs::write(d.0.join("notion.json"), json!({"turn": "t1", "calls": calls}).to_string()).unwrap();
    for n in &tools {
        assert!(guard(&d, n, input.clone()).is_err(), "{n}");
        assert!(guard(&d, "ToolSearch", json!({"query": format!("select:{n}")})).is_err(), "nor loads {n}");
    }
}

#[test]
fn one_listed_write_asked_for_at_once_goes_through_once() {
    let d = Dir::new("race");
    let input = json!({"page_id": "p1"});
    std::fs::write(d.0.join("notion.json"), json!({"turn": "t1", "calls": [{"tool": t("update-page"), "input": input}]}).to_string()).unwrap();
    let won = std::thread::scope(|s| {
        let all: Vec<_> = (0..8).map(|_| s.spawn(|| guard(&d, &t("update-page"), input.clone()).is_ok())).collect();
        all.into_iter().map(|h| h.join().unwrap()).filter(|ok| *ok).count()
    });
    assert_eq!(won, 1);
}
