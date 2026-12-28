//! Notion's calls and answers (voyage_notion.rs), and the session that makes
//! them (voyage_session's `permit` and `send`), against the stand-in for
//! claude with the real guard as its hook. The answers here are the
//! connector's own, taken down on 27 December 2026.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use seamux_app::voyage_notion::{self as notion, Call, Fault, Got, Hit, Row};
use seamux_app::voyage_session::{Job, Launch, Sent, Session, Who};
use serde_json::{json, Value};

/// The guard, as the stand-in's PreToolUse hook: this test binary runs
/// itself with the tool call on stdin, and exits as `seamux voyage guard`
/// does.
#[test]
fn guard_hook() {
    if std::env::var("GUARD_HOOK").is_err() {
        return;
    }
    let mut raw = String::new();
    std::io::Read::read_to_string(&mut std::io::stdin(), &mut raw).unwrap();
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    let ok = crew_store::voyage::guard(&serde_json::from_str(&raw).unwrap(), &env("VOYAGE_GUARD"), "", "", "", &env("VOYAGE_DIR"));
    std::process::exit(if ok.is_ok() { 0 } else { 2 });
}

struct Rig {
    s: Arc<Session>,
    dir: PathBuf,
    told: Arc<Mutex<Vec<String>>>,
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.s.stop();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn rig(what: &str) -> Rig {
    rig_in(what, false)
}

/// `world` gives the stand-in a Notion that remembers.
fn rig_in(what: &str, world: bool) -> Rig {
    static N: AtomicU32 = AtomicU32::new(0);
    let dir = std::env::temp_dir().join(format!("vy-notion-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).unwrap();
    let (log, cwd, what) = (dir.join("log"), dir.clone(), what.to_string());
    let start = move || {
        let hook = format!("GUARD_HOOK=1 '{}' --exact guard_hook --nocapture", std::env::current_exe().unwrap().display());
        let settings = json!({"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": hook}]}]}}).to_string();
        let mut a = vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-sync-claude.py").to_string_lossy().into_owned()];
        a.extend(notion::args(&settings));
        let mut env = notion::env(&cwd);
        env.extend([("FAKE_LOG".into(), log.to_string_lossy().into_owned()), ("FAKE_DO".into(), what.clone())]);
        if world {
            env.push(("FAKE_WORLD".into(), cwd.join("world.json").to_string_lossy().into_owned()));
        }
        Ok(Launch { bin: "python3".into(), args: a, env, cwd: cwd.clone() })
    };
    let told: Arc<Mutex<Vec<String>>> = Default::default();
    let t = told.clone();
    let s = Arc::new(Session::new(Box::new(start), Box::new(move |v| t.lock().unwrap().push(v["state"].as_str().unwrap().to_string()))));
    Rig { s, dir, told }
}

fn who(slug: &str) -> Who {
    Who { slug: slug.into(), title: "T".into(), url: String::new(), rows: 2 }
}

impl Rig {
    fn send(&self, calls: &[Call]) -> Sent {
        self.s.send(&Job { who: &who("a"), dir: &self.dir, calls, limit: Duration::from_secs(30), still: &|| true, quit: false, called: &|| {} })
    }
    fn ask(&self, slug: &'static str, still: Arc<AtomicBool>) -> std::thread::JoinHandle<bool> {
        let s = self.s.clone();
        std::thread::spawn(move || s.permit(&who(slug), "Let the sync write to Notion?", &|| still.load(Ordering::Relaxed)))
    }
    fn card(&self) -> Value {
        let t = Instant::now();
        while !self.s.waiting() {
            assert!(t.elapsed() < Duration::from_secs(20), "no card came: {}", self.s.state());
            std::thread::sleep(Duration::from_millis(5));
        }
        self.s.state()
    }
    fn approve(&self) {
        let t = self.ask("a", Arc::new(AtomicBool::new(true)));
        self.s.answer(self.card()["id"].as_str().unwrap(), true).unwrap();
        assert!(t.join().unwrap());
    }
    fn log(&self, kind: &str) -> Vec<Value> {
        let t = std::fs::read_to_string(self.dir.join("log")).unwrap_or_default();
        t.lines().map(|l| serde_json::from_str::<Value>(l).unwrap()).filter(|v| v["kind"] == kind).collect()
    }
    /// The files the guard reads or marks: none between turns.
    fn left(&self) -> Vec<String> {
        std::fs::read_dir(&self.dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("notion")).collect()
    }
}

fn page() -> Call {
    notion::page_call("443df6d9-6c59-8125-b3a8-c85863aad0b1", "Living *page*", "Underway. 1 of 2 plans done.")
}

fn refused(g: &Got) -> bool {
    matches!(g, Got::NotSent(_))
}

#[test]
fn nothing_is_written_before_the_person_approves() {
    let r = rig("");
    assert!(!r.s.approved());
    let s = r.send(&[page()]);
    assert!(refused(&s.got[0]) && s.error.is_some());
    assert!(r.log("start").is_empty(), "claude did not even start");
    // A read needs no approval, and goes on behind a card that waits.
    let t = r.ask("a", Arc::new(AtomicBool::new(true)));
    let c = r.card();
    assert_eq!((&c["slug"], &c["rows"], &c["text"]), (&json!("a"), &json!(2), &json!("Let the sync write to Notion?")));
    let s = r.send(&[notion::self_call()]);
    assert_eq!(notion::account(&s.got[0].json().unwrap()).as_deref(), Some("Acme"));
    assert_eq!(r.s.state(), c, "the card stays as it was");
    r.s.answer(c["id"].as_str().unwrap(), true).unwrap();
    assert!(t.join().unwrap() && r.s.approved());
    assert!(r.s.permit(&who("b"), "", &|| true), "one yes covers every voyage: no second card");
}

#[test]
fn approved_calls_land_and_claude_code_is_answered_for_the_person() {
    let r = rig("");
    r.approve();
    let rows = notion::rows_call("443df6d9-6c59-8185-8603-000b4018887a", &[Row { key: "plan-x".into(), item: "X".into(), kind: "Plan".into(), ..Default::default() }]);
    let s = r.send(&[page(), rows, notion::title_call("p1", "New")]);
    assert_eq!(s.error, None);
    let made = notion::made(&s.got[1].json().unwrap()).unwrap();
    assert_eq!((made[0].0.as_str(), made[0].2.as_str()), ("443df6d9-6c59-8155-937f-000000000000", "plan-x"));
    r.send(&[page()]);
    assert_eq!(r.log("answer").len(), 2, "one ask a tool, not one a call: {:?}", r.log("answer"));
    assert!(r.log("answer").iter().all(|a| a["behavior"] == "allow" && a["same"] == true));
    assert_eq!((r.log("called").len(), r.log("start").len()), (4, 1));
    assert!(r.left().is_empty(), "no list and no marks between turns: {:?}", r.left());
    let states = r.told.lock().unwrap().clone();
    assert_eq!(states.iter().filter(|s| *s == "waiting").count(), 1, "one card in all: {states:?}");
    let a: Vec<String> = r.log("start")[0]["args"].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect();
    assert!(!a.iter().any(|x| x == "--strict-mcp-config"), "connectors load only without it");
    let allowed = &a[a.iter().position(|x| x == "--allowedTools").unwrap() + 1..];
    assert!(allowed.iter().any(|x| x.ends_with("notion-fetch")) && !allowed.iter().any(|x| x.contains("create") || x.contains("update") || x.contains("delete")));
}

#[test]
fn a_call_that_is_not_listed_never_leaves() {
    let r = rig("changed");
    r.approve();
    let s = r.send(&[page()]);
    assert!(refused(&s.got[0]), "{:?}", s.got);
    assert!(r.log("called").is_empty() && r.log("answer").is_empty(), "the guard stops it before anyone is asked");

    let r = rig("unlisted");
    r.approve();
    let s = r.send(&[page()]);
    assert!(matches!(&s.got[0], Got::Said { failed: false, .. }), "the listed one still goes: {:?}", s.got);
    assert_eq!(r.log("called").len(), 1);
    assert_eq!(r.log("answer")[0]["behavior"], "deny", "an ask for a call nobody listed is refused, approved or not");

    // The person's own settings may allow the tools: the guard still holds.
    let r = rig("noask");
    let s = r.send(&[page()]);
    assert!(refused(&s.got[0]) && r.log("called").is_empty(), "and nothing goes before the app's own card");
}

#[test]
fn what_came_of_each_call_is_the_tools_own_word() {
    let r = rig("again");
    r.approve();
    let s = r.send(&[page(), notion::self_call()]);
    assert_eq!(r.log("called").iter().filter(|c| c["tool"].as_str().unwrap().ends_with("create-pages")).count(), 1, "a create goes once");
    assert!(notion::made(&s.got[0].json().unwrap()).is_some(), "and its first answer stands: {:?}", s.got);

    let r = rig("silent");
    r.approve();
    let s = r.send(&[page(), notion::title_call("p1", "New")]);
    assert_eq!(s.got[0], Got::NoAnswer, "let through, never answered: it may have landed");
    assert!(refused(&s.got[1]) && s.error.is_some());
    assert!(matches!(s.got[0].json(), Err(Fault::Unknown(_))));
    assert!(r.s.approved(), "the next claude is answered the same");
    assert!(r.left().is_empty());

    for (what, fault) in [("missing", Fault::Missing), ("strange", Fault::Unknown("upstream connect error".into()))] {
        let r = rig(what);
        r.approve();
        assert_eq!(r.send(&[page()]).got[0].json(), Err(fault));
    }
    let r = rig("lazy");
    r.approve();
    let s = r.send(&[page()]);
    assert!(refused(&s.got[0]), "claude's DONE is not taken for a page: {:?}", s.got);
    assert_eq!(r.s.server(notion::SERVER).as_deref(), Some("needs-auth"), "and the session knows why");
    assert_eq!(r.s.server("claude.ai Jira").as_deref(), Some(""));

    let r = rig("unloaded");
    assert_eq!(r.s.server(notion::SERVER), None);
    r.approve();
    let s = r.send(&[page(), notion::self_call()]);
    assert!(notion::made(&s.got[0].json().unwrap()).is_some(), "a call that never left may be made again: {:?}", s.got);
    assert!(s.got[1].json().is_ok());

    let r = rig("askread");
    assert!(r.send(&[notion::self_call()]).got[0].json().is_ok(), "a listed read is allowed, asked for or not");
}

#[test]
fn not_now_rests_and_a_card_can_be_taken_back() {
    let r = rig("");
    let on = Arc::new(AtomicBool::new(true));
    let t = r.ask("a", on.clone());
    let id = r.card()["id"].as_str().unwrap().to_string();
    r.s.withdraw("b");
    assert!(r.s.waiting(), "another voyage's switch leaves this card alone");
    r.s.withdraw("a");
    assert!(!t.join().unwrap() && !r.s.waiting() && !r.s.resting() && !r.s.approved());
    assert!(r.s.answer(&id, true).is_err() && !r.s.approved(), "a late click allows nothing");

    let t = r.ask("a", on.clone());
    r.s.answer(r.card()["id"].as_str().unwrap(), false).unwrap();
    assert!(!t.join().unwrap() && r.s.resting() && !r.s.approved());
    assert!(!r.s.permit(&who("a"), "", &|| true), "no card while it rests");
    assert!(r.s.wake());

    let t = r.ask("a", on.clone());
    r.card();
    on.store(false, Ordering::Relaxed);
    assert!(!t.join().unwrap() && !r.s.waiting(), "a page that is gone takes its card with it");
}

#[test]
fn a_turn_no_longer_wanted_sends_nothing_more() {
    let r = rig("slow");
    r.approve();
    let calls = [notion::title_call("p1", "One"), notion::title_call("p1", "Two")];
    let s = r.s.send(&Job { who: &who("a"), dir: &r.dir, calls: &calls, limit: Duration::from_secs(30), still: &|| r.log("called").is_empty(), quit: false, called: &|| {} });
    assert!(s.got[0].json().is_ok() && refused(&s.got[1]), "{:?}", s.got);
    assert_eq!(r.log("called").len(), 1);
    assert!(r.left().is_empty());

    // Turned off while claude writes its next call, with no line from it.
    let r = rig("thinks");
    r.approve();
    assert!(r.send(&calls[..1]).got[0].json().is_ok(), "the tool is allowed from here on, unasked");
    let from = Instant::now();
    let s = r.s.send(&Job { who: &who("a"), dir: &r.dir, calls: &calls[..1], limit: Duration::from_secs(30), still: &|| from.elapsed() < Duration::from_millis(300), quit: false, called: &|| {} });
    assert!(refused(&s.got[0]), "{:?}", s.got);
    assert_eq!(r.log("called").len(), 1);

    let s = r.s.send(&Job { who: &who("a"), dir: &r.dir, calls: &calls[..1], limit: Duration::from_millis(1500), still: &|| true, quit: false, called: &|| {} });
    assert!(refused(&s.got[0]) && s.error.unwrap().contains("did not finish"), "the limit holds across the looks");
}

#[test]
fn text_goes_as_written_and_only_https_links_go() {
    let row = Row { key: "plan-a_b".into(), item: "Fix *stars* [x](https://e.com)\n<b> $5 :smile: a\\b".into(), kind: "Plan".into(), status: "1 of 3 & on".into(), link: Some("http://plain.example".into()), updated: None };
    let new = &notion::rows_call("443df6d9-6c59-8185-8603-000b4018887a", std::slice::from_ref(&row)).input["pages"][0]["properties"];
    assert_eq!(new["Item"], r"Fix \*stars\* \[x\](https\://e.com) \<b\> \$5 \:smile\: a\\b");
    assert_eq!((&new["Status"], &new["Key"]), (&json!(r"1 of 3 \& on"), &json!(r"plan-a\_b")));
    assert!(new.get("Link").is_none() && new.get("date:Updated:start").is_none());
    let old = &notion::row_call("r1", &row).input["properties"];
    assert!(old["Link"].is_null() && old.get("Link").is_some(), "an update empties a link that is gone");
    assert!(old.get("Key").is_none());
    let linked = Row { link: Some("https://github.com/a/b/pull/1".into()), updated: Some("2026-12-27".into()), ..row.clone() };
    assert_eq!(notion::row_call("r1", &linked).input["properties"]["Link"], "https://github.com/a/b/pull/1");
    assert_ne!(row.hash(), linked.hash());
    assert_eq!(row.hash(), Row { link: None, ..row.clone() }.hash(), "a link that never goes moves nothing");
    assert_eq!(notion::rows_call("s", &vec![row; 40]).input["pages"].as_array().unwrap().len(), notion::ROWS_MAX);
    assert!(notion::escape(&"x".repeat(900), 300).len() == 300);
    let p = notion::prompt(&[page(), notion::self_call()]);
    assert!(p.contains("exactly the 2 tool calls") && p.contains(&page().input.to_string()) && p.contains("select:mcp__claude_ai_Notion__notion-create-pages,mcp__claude_ai_Notion__notion-get-self"));
}

#[test]
fn notion_links_give_their_page() {
    let id = "443df6d9-6c59-8125-b3a8-c85863aad0b1";
    for l in [
        id,
        "443df6d96c598125b3a8c85863aad0b1",
        "https://app.notion.com/p/443df6d96c598125b3a8c85863aad0b1?pvs=204",
        "https://www.notion.so/acme/Eng-Voyages-443DF6D96C598125b3a8c85863aad0b1#x",
        " https://acme.notion.site/Voyages-443df6d96c598125b3a8c85863aad0b1/ ",
        "collection://443df6d9-6c59-8125-b3a8-c85863aad0b1",
    ] {
        assert_eq!(notion::id_of(l).as_deref(), Some(id), "{l}");
    }
    for l in ["", "Voyages", "https://app.notion.com/", "https://evil.example/p/443df6d96c598125b3a8c85863aad0b1", "https://notnotion.so/443df6d96c598125b3a8c85863aad0b1", "http://notion.so/443df6d96c598125b3a8c85863aad0b1", "éé443df6d96c598125b3a8c85863aad0"] {
        assert_eq!(notion::id_of(l), None, "{l}");
    }
}

#[test]
fn notions_answers_are_read_as_it_gives_them() {
    let said = |t: Value, failed: bool| Got::Said { text: t.to_string(), failed };
    let table = json!({"result": "Created database: <database url=\"https://app.notion.com/p/443df6d96c59819f8196c91b4c3eec67\" inline=\"true\">\nThe title of this Database is: Voyage items\n<data-sources>\n<data-source url=\"collection://443df6d9-6c59-8185-8603-000b4018887a\" database-url=\"https://app.notion.com/p/443df6d96c59819f8196c91b4c3eec67\">\n"});
    let want = Some(("443df6d9-6c59-819f-8196-c91b4c3eec67".to_string(), "443df6d9-6c59-8185-8603-000b4018887a".to_string()));
    assert_eq!(notion::table(&table), want);
    let page = json!({"metadata": {"type": "page"}, "title": "Living", "url": "https://app.notion.com/p/443df6d96c5981f08248e7966f0fecc9?pvs=204",
        "text": "<content>\nUnderway.\n\n<database url=\"https://app.notion.com/p/143df6d96c59819f8196c91b4c3eec67\" data-source-url=\"collection://143df6d9-6c59-8185-8603-000b4018887a\" inline=\"true\">\nSomeone's own\n</database>\n<database url=\"https://app.notion.com/p/443df6d96c59819f8196c91b4c3eec67\" data-source-url=\"collection://443df6d9-6c59-8185-8603-000b4018887a\" inline=\"true\">\nVoyage items\n</database>\n</content>"});
    assert_eq!(notion::table(&page), want, "a page's table is found by its title");
    let o = notion::opened(&page).unwrap();
    assert_eq!((o.title.as_str(), o.kind.as_str(), o.url.as_str()), ("Living", "page", "https://app.notion.com/p/443df6d96c5981f08248e7966f0fecc9"));
    assert_eq!(notion::table(&json!({"text": "<content>\nNo table\n</content>"})), None);

    let keys = json!({"results": [{"Key": "plan-a\\_b", "url": "https://app.notion.com/p/443df6d96c598155937fd974bee68513"}, {"Key": "", "url": "https://app.notion.com/p/443df6d96c59818aa6b2e98036cdcc8d"}], "has_more": true, "next_cursor": "c2"});
    assert_eq!(notion::keys(&keys), Some((vec![("plan-a_b".into(), "443df6d9-6c59-8155-937f-d974bee68513".into())], Some("c2".into()))));
    assert_eq!(notion::keys(&json!({"results": [], "has_more": false})), Some((vec![], None)));

    let hits = notion::hits(&json!({"results": [{"id": "443df6d9-6c59-8125-b3a8-c85863aad0b1", "title": "Voyages", "url": "https://app.notion.com/p/443df6d96c598125b3a8c85863aad0b1?pvs=204", "type": "page", "timestamp": "2026-12-27T14:17:00.000Z"}]})).unwrap();
    assert_eq!(hits, vec![Hit { id: "443df6d9-6c59-8125-b3a8-c85863aad0b1".into(), title: "Voyages".into(), url: "https://app.notion.com/p/443df6d96c598125b3a8c85863aad0b1".into(), kind: "page".into(), edited: "2026-12-27T14:17:00.000Z".into() }]);

    let fault = |code: &str, m: &str| said(json!({"code": code, "message": m}), true).json().unwrap_err();
    assert_eq!(fault("validation_error", "No matches found for Underway."), Fault::Edited);
    assert!(matches!(fault("validation_error", "Bad schema"), Fault::Refused(_)));
    assert!(matches!(fault("internal_server_error", "Try later"), Fault::Unknown(_)), "it may still have landed");
    assert_eq!(notion::made(&json!({"async_task": {"id": "t"}})), None, "a page still being made is not a page yet");
}

// ---- a voyage's page, kept up to date (voyage_notion_sync)

use crew_store::places::{self, Making, Setup, NOTION};
use seamux_app::voyage_live::Doc;
use seamux_app::voyage_notion_sync::{self as nsync, End, Want, With};

const PARENT: &str = "443df6d9-6c59-8125-b3a8-c85863aad0b1";

/// One store for the whole binary: each test has a voyage of its own.
fn voyage(title: &str) -> String {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let d = std::env::temp_dir().join(format!("vy-notion-store-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::env::set_var("CREW_DURABLE_DIR", &d);
        places::save_setup(NOTION, &setup()).unwrap();
    });
    crew_store::voyage::create(title, None, "").unwrap().slug
}

fn setup() -> Setup {
    Setup { parent_id: PARENT.into(), parent_title: "Eng".into(), parent_url: "https://app.notion.com/p/x".into(), contents: vec!["plans".into()], ..Default::default() }
}

impl Rig {
    /// The stand-in's Notion, holding the parent page to start with.
    fn world(&self) -> Value {
        std::fs::read_to_string(self.dir.join("world.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({"n": 0, "pages": {PARENT: {"title": "Eng", "text": ""}}, "rows": {}, "did": []}))
    }
    fn edit(&self, f: impl FnOnce(&mut Value)) {
        let mut w = self.world();
        f(&mut w);
        std::fs::write(self.dir.join("world.json"), w.to_string()).unwrap();
    }
    fn sync(&self, slug: &str, title: &str, rows: &[Row]) -> Result<End, String> {
        self.sync_with(slug, title, rows, false, "")
    }
    fn sync_with(&self, slug: &str, title: &str, rows: &[Row], anew: bool, error: &str) -> Result<End, String> {
        let line = nsync::line(rows);
        let with = With { session: &self.s, dir: &self.dir, setup: &Setup { error: error.into(), ..setup() }, today: "2026-12-27", card: "Let the sync write to Notion?", still: &|| true };
        nsync::sync(&with, &Want { slug, title, rows, line: &line, anew })
    }
    /// Approved, with the parent page there.
    fn ready(what: &str) -> Rig {
        let r = rig_in(what, true);
        r.edit(|_| {});
        r.approve();
        r
    }
    fn writes(&self) -> usize {
        self.log("called").iter().filter(|c| ["create", "update"].iter().any(|w| c["tool"].as_str().unwrap().contains(w))).count()
    }
    /// The voyage's own page: the one that is not the parent.
    fn page(&self) -> Value {
        let w = self.world();
        let mut all = w["pages"].as_object().unwrap().iter().filter(|(k, _)| *k != PARENT).map(|(_, p)| p.clone());
        let p = all.next().unwrap_or(Value::Null);
        assert!(all.next().is_none(), "one page a voyage: {w}");
        p
    }
    /// Each row's Key, Item and Status.
    fn table(&self) -> Vec<(String, String, String)> {
        let s = |v: &Value, k: &str| v[k].as_str().unwrap_or("").to_string();
        let mut t: Vec<_> = self.world()["rows"].as_object().unwrap().values().map(|r| (s(r, "Key"), s(r, "Item"), s(r, "Status"))).collect();
        t.sort();
        t
    }
}

fn plan(key: &str, item: &str, status: &str) -> Row {
    Row { key: format!("plan-{key}"), item: item.into(), kind: "Plan".into(), status: status.into(), ..Default::default() }
}

fn cells(k: &str, i: &str, s: &str) -> (String, String, String) {
    (format!("plan-{k}"), i.into(), s.into())
}

#[test]
fn a_voyages_page_is_made_once_and_then_only_what_moved_goes() {
    let r = Rig::ready("");
    let slug = voyage("Living page");
    let mut rows = vec![plan("a", "Fix *stars* [x](https://e.com)", "Underway, 1 of 3"), plan("b", "B_b", "Done, 2 of 2")];
    assert_eq!(r.sync(&slug, "Living *page*", &rows), Ok(End::Synced { rows: 2 }));
    assert_eq!(r.page()["title"], "Living *page*");
    assert!(r.page()["text"].as_str().unwrap().starts_with("Underway. 1 of 2 plans done.\n"), "{}", r.page());
    assert_eq!(r.table(), vec![cells("a", "Fix *stars* [x](https://e.com)", "Underway, 1 of 3"), cells("b", "B_b", "Done, 2 of 2")]);
    let p = places::placed(&slug, NOTION).unwrap();
    assert!(p.ready() && p.making.is_none() && p.synced_at.is_some() && p.url.starts_with("https://app.notion.com/p/"));
    assert_eq!(r.writes(), 3, "page, table, rows");

    assert_eq!(r.sync(&slug, "Living *page*", &rows), Ok(End::Synced { rows: 0 }));
    assert_eq!(r.writes(), 3, "nothing moved, nothing written");

    // One row moves, one comes, one goes. A teammate wrote a note meanwhile.
    r.edit(|w| {
        for (k, p) in w["pages"].as_object_mut().unwrap() {
            if k != PARENT {
                p["text"] = json!(format!("{}\nA teammate's note", p["text"].as_str().unwrap()));
            }
        }
    });
    rows[0].status = "Done, 3 of 3".into();
    rows[1] = plan("c", "C", "Planning, 0 of 1");
    assert_eq!(r.sync(&slug, "Living", &rows), Ok(End::Synced { rows: 3 }));
    assert_eq!(r.table(), vec![cells("a", "Fix *stars* [x](https://e.com)", "Done, 3 of 3"), cells("b", "B_b", notion::REMOVED), cells("c", "C", "Planning, 0 of 1")]);
    assert_eq!(r.page()["title"], "Living");
    assert!(r.page()["text"].as_str().unwrap().ends_with("A teammate's note") && r.page()["text"].as_str().unwrap().starts_with("Underway. 1 of 2 plans done.\n"));
    let n = r.writes();
    r.sync(&slug, "Living", &rows).unwrap();
    assert_eq!(r.writes(), n, "a removed row is marked once");
    // It comes back: the same row, not a second.
    rows.push(plan("b", "B_b", "Done, 2 of 2"));
    r.sync(&slug, "Living", &rows).unwrap();
    assert_eq!(r.table().len(), 3);
    assert_eq!(r.table()[1].2, "Done, 2 of 2");
    assert_eq!(r.log("answer").len(), 3, "one ask a tool in all");
}

#[test]
fn many_rows_go_in_turns_of_25() {
    let r = Rig::ready("");
    let slug = voyage("Many");
    let rows: Vec<Row> = (0..60).map(|i| plan(&format!("{i:02}"), "x", "Planning, 0 of 1")).collect();
    assert_eq!(r.sync(&slug, "Many", &rows), Ok(End::Synced { rows: 60 }));
    assert_eq!((r.table().len(), r.writes()), (60, 5));
}

#[test]
fn what_was_sent_and_not_answered_is_never_made_twice() {
    let rows = [plan("a", "A", "Done, 1 of 1"), plan("b", "B", "Done, 1 of 1"), plan("c", "C", "Done, 1 of 1")];
    // The page: only a person can tell.
    let r = Rig::ready("lost:create-pages");
    let slug = voyage("Lost page");
    assert!(r.sync(&slug, "P", &rows).is_err());
    assert_eq!(places::placed(&slug, NOTION).unwrap().making, Some(Making::Page));
    let n = r.writes();
    assert!(r.sync(&slug, "P", &rows).unwrap_err().contains("Look under Eng"));
    assert_eq!(r.writes(), n);

    // The table: found on the page, and used.
    let r = Rig::ready("lost:create-database");
    let slug = voyage("Lost table");
    assert!(r.sync(&slug, "P", &rows).is_err());
    assert_eq!(places::placed(&slug, NOTION).unwrap().making, Some(Making::Table));
    assert_eq!(r.sync(&slug, "P", &rows), Ok(End::Synced { rows: 3 }));
    assert_eq!(r.log("called").iter().filter(|c| c["tool"].as_str().unwrap().ends_with("create-database")).count(), 1);
    assert_eq!(r.table().len(), 3);

    // The rows: the page lands first, so only the second create is lost.
    let r = Rig::ready("");
    let slug = voyage("Lost rows");
    assert_eq!(r.sync(&slug, "P", &rows[..1]), Ok(End::Synced { rows: 1 }));
    r.edit(|w| {
        // As if the answer to b and c had been lost.
        let src = w["rows"].as_object().unwrap().values().next().unwrap()["source"].clone();
        for (i, k) in ["b", "c"].iter().enumerate() {
            w["rows"][format!("443df6d9-6c59-8155-937f-00000000ff0{i}")] = json!({"source": src, "Key": format!("plan-{k}"), "Item": "old", "Status": "old"});
        }
    });
    places::sending(&slug, NOTION, Making::Rows).unwrap();
    assert_eq!(r.sync(&slug, "P", &rows), Ok(End::Synced { rows: 2 }));
    assert_eq!(r.table(), vec![cells("a", "A", "Done, 1 of 1"), cells("b", "B", "Done, 1 of 1"), cells("c", "C", "Done, 1 of 1")], "taken in and written over");

    // An odd failure counts as maybe landed too.
    let r = Rig::ready("fail:create-pages");
    let slug = voyage("Odd");
    assert!(r.sync(&slug, "P", &rows).is_err());
    assert_eq!(places::placed(&slug, NOTION).unwrap().making, Some(Making::Page));
}

#[test]
fn a_page_someone_deleted_stops_and_a_row_stays_deleted() {
    let r = Rig::ready("");
    let slug = voyage("Deleted");
    let mut rows = vec![plan("a", "A", "Underway, 1 of 3"), plan("b", "B", "Underway, 1 of 3")];
    r.sync(&slug, "P", &rows).unwrap();
    let trash = |what: &str, on: bool| {
        r.edit(|w| {
            for (k, p) in w[what].as_object_mut().unwrap() {
                if k != PARENT && p["Key"] != "plan-a" {
                    p["trashed"] = json!(on);
                }
            }
        })
    };
    trash("rows", true);
    rows[0].status = "Underway, 2 of 3".into();
    rows[1].status = "Underway, 2 of 3".into();
    assert_eq!(r.sync(&slug, "P", &rows), Ok(End::Synced { rows: 2 }), "a deleted row is no failure");
    let n = r.writes();
    assert_eq!((r.sync(&slug, "P", &rows), r.writes()), (Ok(End::Synced { rows: 0 }), n), "nor is it made again");

    trash("pages", true);
    rows[0].status = "Done, 3 of 3".into();
    assert!(r.sync(&slug, "P", &rows).unwrap_err().contains("gone from Notion"));
    assert_eq!(r.writes(), n, "nothing is sent to it");
    assert!(places::placed(&slug, NOTION).unwrap().gone);
    trash("pages", false);
    assert_eq!(r.sync(&slug, "P", &rows), Ok(End::Synced { rows: 1 }), "put back, it carries on");
    trash("pages", true);
    let _ = r.sync(&slug, "P", &rows);
    trash("pages", false);
    assert!(places::placed(&slug, NOTION).unwrap().gone);
    assert_eq!(r.sync_with(&slug, "P", &rows, true, ""), Ok(End::Synced { rows: 0 }), "asked for a new one, but the old one is back");
    assert_eq!(r.world()["pages"].as_object().unwrap().len(), 2, "so there is one");
    trash("pages", true);
    assert_eq!(r.sync_with(&slug, "P", &rows, true, ""), Ok(End::Synced { rows: 2 }), "a new page, on the person's word");
    assert_eq!(r.world()["pages"].as_object().unwrap().len(), 3);
}

#[test]
fn a_summary_line_whose_answer_was_lost_is_not_written_twice() {
    let at = |s: &str| [plan("a", "A", s)];
    for moved_on in [false, true] {
        let r = Rig::ready("lost:update-page");
        let slug = voyage("Line");
        r.sync(&slug, "P", &at("Underway, 1 of 3")).unwrap();
        // The line lands and its answer is lost.
        let two = [plan("a", "A", "Underway, 1 of 3"), plan("b", "B", "Underway, 1 of 3")];
        assert!(r.sync(&slug, "P", &two).is_err());
        let done = [plan("a", "A", "Underway, 1 of 3"), plan("b", "B", "Done, 3 of 3")];
        let rows = if moved_on { &done } else { &two };
        r.sync(&slug, "P", rows).unwrap();
        let text = r.page()["text"].as_str().unwrap().to_string();
        assert_eq!(text.matches("Underway.").count(), 1, "one line, the newest: {text}");
        assert!(text.starts_with(&nsync::line(rows)), "{text}");
        assert_eq!(places::placed(&slug, NOTION).unwrap().line, nsync::line(rows));
    }
}

#[test]
fn a_table_someone_deleted_is_not_a_page_gone() {
    let r = Rig::ready("");
    let slug = voyage("No table");
    r.sync(&slug, "P", &[plan("a", "A", "Underway, 1 of 3")]).unwrap();
    let n = r.writes();
    let mut table = Value::Null;
    r.edit(|w| {
        for (k, p) in w["pages"].as_object_mut().unwrap() {
            if k != PARENT {
                table = p["table"].take();
            }
        }
    });
    let rows = [plan("a", "A", "Done, 3 of 3")];
    assert!(r.sync(&slug, "P", &rows).unwrap_err().contains("table is gone"));
    assert_eq!((r.writes(), places::placed(&slug, NOTION).unwrap().gone), (n, false));
    // As the app keeps it: with nothing moved, the failure still asks for a look.
    let kept = places::failed(&slug, NOTION, "no table").unwrap();
    assert!(nsync::due(&Default::default(), &kept));
    r.edit(|w| {
        for (k, p) in w["pages"].as_object_mut().unwrap() {
            if k != PARENT {
                p["table"] = table.clone();
            }
        }
    });
    assert_eq!(r.sync(&slug, "P", &rows), Ok(End::Synced { rows: 1 }), "put back, it carries on");
    assert!(!nsync::due(&Default::default(), &places::placed(&slug, NOTION).unwrap()), "and is settled");
}

#[test]
fn a_line_someone_edited_is_theirs_and_regattas_goes_on_top() {
    let r = Rig::ready("");
    let slug = voyage("Edited");
    r.sync(&slug, "P", &[plan("a", "A", "Underway, 1 of 3")]).unwrap();
    r.edit(|w| {
        for (k, p) in w["pages"].as_object_mut().unwrap() {
            if k != PARENT {
                p["text"] = json!("My own words");
            }
        }
    });
    r.sync(&slug, "P", &[plan("a", "A", "Done, 3 of 3")]).unwrap();
    assert_eq!(r.page()["text"], "Done. 1 of 1 plan done.\nMy own words");
}

#[test]
fn a_parent_that_is_gone_and_a_not_now_make_nothing() {
    let r = rig_in("", true);
    r.edit(|_| {});
    let slug = voyage("No");
    let rows = [plan("a", "A", "Done, 1 of 1")];
    std::thread::scope(|t| {
        let h = t.spawn(|| r.sync(&slug, "P", &rows));
        let c = r.card();
        assert_eq!((&c["slug"], &c["rows"], &c["text"]), (&json!(slug), &json!(1), &json!("Let the sync write to Notion?")));
        r.s.answer(c["id"].as_str().unwrap(), false).unwrap();
        assert_eq!(h.join().unwrap(), Ok(End::Held));
    });
    assert_eq!(r.writes(), 0);
    assert_eq!(places::placed(&slug, NOTION).unwrap().making, None);

    r.s.wake();
    r.approve();
    r.edit(|w| w["pages"] = json!({}));
    assert!(r.sync(&slug, "P", &rows).unwrap_err().contains("Pick another page"));
    assert_eq!(places::placed(&slug, NOTION).unwrap().making, None, "Notion said no page was made");
}

fn doc(id: &str, data: Value) -> Doc {
    Doc { collection: "rows".into(), id: id.into(), data }
}

#[test]
fn only_what_the_setup_allows_becomes_a_row() {
    let pr = json!({"number": 461, "title": "Keep in sync", "state": "merged", "url": "https://github.com/Acme/App/pull/461"});
    let prs = vec![pr];
    let docs = vec![
        Doc { collection: "meta".into(), id: "page".into(), data: json!({"title": "V"}) },
        doc("plan-a", json!({"kind": "plan", "title": "A", "phase": "implementing", "done": 1, "total": 3, "prs": [], "proof": [{"label": "PR", "url": "https://github.com/Acme/App/pull/461#proof"}], "scenarios": {"pass": 7, "total": 9}})),
        doc("decision-chart-x", json!({"kind": "decision", "title": "Layout", "url": null})),
        doc("settled-chart-y", json!({"kind": "settled", "title": "Name", "picked": "Regatta", "url": "https://claude.ai/x"})),
        doc("review-r", json!({"kind": "review", "title": "Round 3", "open": 2, "pr": {"number": 461, "state": "merged", "url": "https://github.com/acme/app/pull/461"}})),
        doc("quiz-a-q1", json!({"kind": "quiz", "prompt": "Secret?"})),
        doc("page-p", json!({"kind": "page", "title": "Private page", "url": "https://claude.ai/p"})),
    ];
    let of = |c: &[&str]| nsync::rows(&docs, &prs, &c.iter().map(|x| x.to_string()).collect::<Vec<_>>());
    let all = of(&["plans", "decisions", "pull_requests", "reviews"]);
    let short: Vec<(&str, &str, &str, &str)> = all.iter().map(|r| (r.key.as_str(), r.item.as_str(), r.status.as_str(), r.link.as_deref().unwrap_or(""))).collect();
    assert_eq!(short, vec![
        ("plan-a", "A", "Underway, 1 of 3", "https://github.com/Acme/App/pull/461#proof"),
        ("decision-chart-x", "Layout", "Open", ""),
        ("decision-chart-y", "Name", "Picked: Regatta", "https://claude.ai/x"),
        ("review-r", "Round 3", "2 findings open", "https://github.com/acme/app/pull/461"),
        ("pr-acme-app-461", "#461 Keep in sync", "Merged", "https://github.com/Acme/App/pull/461"),
    ], "no quiz, no page, and one row for a PR two things name");
    assert_eq!(nsync::line(&all), "Underway. 0 of 1 plan done. 1 decision to make.");
    let plans = of(&["plans"]);
    assert_eq!((plans.len(), plans[0].link.as_deref()), (1, None), "a proof link goes with the reviews");
    assert_eq!(of(&["pull_requests"]).len(), 1);
    assert_eq!(nsync::line(&[]), "Nothing here yet.");
    let l = nsync::line(&all);
    assert_eq!(notion::escape(&l, 300), l, "the line has nothing to escape, so it is found again");
}

#[test]
fn a_plan_or_a_pick_goes_now_and_the_rest_waits() {
    let had = places::Placed { page_id: "p".into(), title: "T".into(), line: "L.".into(), ..Default::default() };
    let of = |rows: &[Row], known: &[places::PlacedRow]| nsync::change(&Want { slug: "s", title: "T", rows, line: "L.", anew: false }, &had, known);
    let a = plan("a", "A", "Done, 1 of 1");
    let kept = places::PlacedRow { key: a.key.clone(), row_id: "r".into(), hash: a.hash() };
    assert!(of(std::slice::from_ref(&a), std::slice::from_ref(&kept)).is_empty());
    let c = of(&[], std::slice::from_ref(&kept));
    assert!(!c.is_empty() && !c.now() && c.rows() == 1);
    assert!(of(std::slice::from_ref(&a), &[]).now());
    let review = Row { kind: "Review".into(), key: "review-r".into(), status: "Nothing open".into(), ..a.clone() };
    let c = of(&[a.clone(), review.clone()], std::slice::from_ref(&kept));
    assert!(!c.now());
    assert_ne!(c.print(), of(&[a.clone(), Row { status: "1 finding open".into(), ..review }], std::slice::from_ref(&kept)).print());
    assert!(of(&[a.clone(), Row { kind: "Decision".into(), key: "decision-d".into(), status: "Picked: b".into(), ..a }], &[kept]).now());
}

#[test]
fn a_sync_that_works_clears_signed_out() {
    let r = Rig::ready("");
    let slug = voyage("Signed in again");
    let rows = [plan("a", "A", "Underway, 1 of 3")];
    r.sync(&slug, "P", &rows).unwrap();
    places::checked(NOTION, "signed-out").unwrap();
    r.sync_with(&slug, "P", &rows, false, "signed-out").unwrap();
    // The store is shared: another test may have said "missing" since.
    assert_ne!(places::setup(NOTION).unwrap().unwrap().error, "signed-out");
}

#[test]
fn every_pull_request_of_a_plan_goes() {
    let prs: Vec<Value> = (1..=8).map(|n| json!({"n": n, "title": "T", "state": "merged", "url": format!("https://github.com/a/b/pull/{n}")})).collect();
    let input = seamux_app::voyage_live::Input { prs: [("p".to_string(), prs)].into(), ..Default::default() };
    let rows = nsync::rows(&[], &seamux_app::voyage_live::all_prs(&input), &["pull_requests".into()]);
    assert_eq!(rows.iter().map(|r| r.item.as_str()).collect::<Vec<_>>(), (1..=8).map(|n| format!("#{n} T")).collect::<Vec<_>>());
}
