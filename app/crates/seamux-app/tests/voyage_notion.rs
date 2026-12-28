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
        self.s.send(&Job { who: &who("a"), dir: &self.dir, calls, limit: Duration::from_secs(30), still: &|| true })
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
    let s = r.s.send(&Job { who: &who("a"), dir: &r.dir, calls: &calls, limit: Duration::from_secs(30), still: &|| r.log("called").is_empty() });
    assert!(s.got[0].json().is_ok() && refused(&s.got[1]), "{:?}", s.got);
    assert_eq!(r.log("called").len(), 1);
    assert!(r.left().is_empty());

    // Turned off while claude writes its next call, with no line from it.
    let r = rig("thinks");
    r.approve();
    assert!(r.send(&calls[..1]).got[0].json().is_ok(), "the tool is allowed from here on, unasked");
    let from = Instant::now();
    let s = r.s.send(&Job { who: &who("a"), dir: &r.dir, calls: &calls[..1], limit: Duration::from_secs(30), still: &|| from.elapsed() < Duration::from_millis(300) });
    assert!(refused(&s.got[0]), "{:?}", s.got);
    assert_eq!(r.log("called").len(), 1);

    let s = r.s.send(&Job { who: &who("a"), dir: &r.dir, calls: &calls[..1], limit: Duration::from_millis(1500), still: &|| true });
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
