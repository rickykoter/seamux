//! The sync session, started as the app starts it (voyage_session::args)
//! against a stand-in for claude (fixtures/fake-sync-claude.py).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use seamux_app::voyage_live as live;
use seamux_app::voyage_session::{args, Ask, Launch, Session, Turn};

const A: &str = "https://claude.ai/artifact/aaa";
const B: &str = "https://claude.ai/artifact/bbb";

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

fn rig(what: &str, tokens: u64) -> Rig {
    static N: AtomicU32 = AtomicU32::new(0);
    let dir = std::env::temp_dir().join(format!("vy-session-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).unwrap();
    let (log, cwd, what) = (dir.join("log"), dir.clone(), what.to_string());
    let start = move || {
        let (tools, env) = live::sync_launch(&cwd);
        let fake = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-sync-claude.py");
        let mut a = vec![fake.to_string_lossy().into_owned()];
        a.extend(args(tools, "{}"));
        let mut env: Vec<(String, String)> = env.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
        env.extend([("FAKE_LOG", log.to_string_lossy().into_owned()), ("FAKE_DO", what.clone()), ("FAKE_TOKENS", tokens.to_string())].map(|(k, v)| (k.to_string(), v)));
        Ok(Launch { bin: "python3".into(), args: a, env, cwd: cwd.clone() })
    };
    let told: Arc<Mutex<Vec<String>>> = Default::default();
    let t = told.clone();
    let s = Arc::new(Session::new(Box::new(start), Box::new(move |v| t.lock().unwrap().push(v["state"].as_str().unwrap().to_string()))));
    Rig { s, dir, told }
}

impl Rig {
    fn sync_with(&self, url: &'static str, limit: Duration, still: Arc<AtomicBool>) -> std::thread::JoinHandle<Turn> {
        let (s, dir) = (self.s.clone(), self.dir.clone());
        std::thread::spawn(move || {
            let doc = live::Doc { collection: "rows".into(), id: "plan-x".into(), data: json!({"n": 1}) };
            let plan = live::Plan { writes: vec![(doc, "set", None)], deletes: vec![("rows/old".into(), None)], summary: false };
            let prompt = live::sync_prompt(url, &dir, &plan);
            s.turn(&Ask { slug: &url[url.len() - 3..], title: "T", url, rows: 2, prompt: &prompt, limit, still: &|| still.load(Ordering::Relaxed) })
        })
    }
    fn sync(&self, url: &'static str) -> std::thread::JoinHandle<Turn> {
        self.sync_with(url, Duration::from_secs(30), Arc::new(AtomicBool::new(true)))
    }
    /// The ask on the card, once it is up.
    fn asked(&self) -> Value {
        let t = Instant::now();
        while !self.s.waiting() {
            assert!(t.elapsed() < Duration::from_secs(20), "no ask came: {}", self.s.state());
            std::thread::sleep(Duration::from_millis(10));
        }
        self.s.state()
    }
    fn log(&self, kind: &str) -> Vec<Value> {
        let t = std::fs::read_to_string(self.dir.join("log")).unwrap_or_default();
        t.lines().map(|l| serde_json::from_str::<Value>(l).unwrap()).filter(|v| v["kind"] == kind).collect()
    }
    fn yes(&self) {
        let id = self.asked()["id"].as_str().unwrap().to_string();
        self.s.answer(&id, true).unwrap();
    }
}

fn landed(t: Turn) {
    assert!(!t.declined);
    let got = live::parse_synced(&t.answer.unwrap()).unwrap();
    assert_eq!((got.versions["rows/plan-x"], got.deleted), (1, vec!["rows/old".to_string()]));
}

#[test]
fn one_yes_covers_every_later_sync_of_any_voyage() {
    let r = rig("", 22_000);
    assert_eq!(r.s.state()["state"], "off");
    let t = r.sync(A);
    let card = r.asked();
    assert_eq!((&card["state"], &card["slug"], &card["url"], &card["rows"]), (&json!("waiting"), &json!("aaa"), &json!(A), &json!(2)));
    assert!(card["text"].as_str().unwrap().contains("Approving covers data edits this session"), "Claude Code's own words");
    std::thread::sleep(Duration::from_millis(100));
    assert!(r.log("wrote").is_empty() && !t.is_finished(), "nothing is written before the person's click");
    r.yes();
    landed(t.join().unwrap());
    landed(r.sync(B).join().unwrap());
    landed(r.sync(A).join().unwrap());
    assert_eq!(r.log("start").len(), 1, "one process for all of them");
    assert_eq!(r.log("answer").len(), 1, "one ask");
    assert_eq!(r.log("answer")[0]["same"], true, "allowed with the request's input unchanged");
    assert_eq!(r.log("wrote").iter().map(|w| w["url"].as_str().unwrap().to_string()).collect::<Vec<_>>(), [A, B, A]);
    assert_eq!(r.s.state()["state"], "ready");
    assert_eq!(r.told.lock().unwrap()[..4], ["running", "waiting", "running", "ready"]);
    let start = &r.log("start")[0];
    assert_eq!((&start["guard"], &start["pane"], &start["workspace"]), (&json!("sync"), &Value::Null, &Value::Null), "under the guard, in no pane or workspace");
    assert_eq!(start["dir"], r.dir.to_string_lossy().into_owned());
    let a: Vec<&str> = start["args"].as_array().unwrap().iter().map(|x| x.as_str().unwrap()).collect();
    assert!(a.windows(2).any(|w| w == ["--permission-prompt-tool", "stdio"]) && a.contains(&"--no-session-persistence") && a.contains(&"--settings"));
}

#[test]
fn not_now_rests_until_woken_and_keeps_the_session() {
    let r = rig("twice", 22_000);
    let t = r.sync(A);
    let id = r.asked()["id"].as_str().unwrap().to_string();
    r.s.answer(&id, false).unwrap();
    assert!(r.s.resting(), "at once, before the turn ends");
    let t = t.join().unwrap();
    assert!(t.declined);
    assert_eq!(r.log("answer").iter().map(|a| a["behavior"].as_str().unwrap().to_string()).collect::<Vec<_>>(), ["deny", "deny"], "a second ask in that turn shows no card");
    assert!(r.log("wrote").is_empty());
    assert_eq!(r.s.state()["state"], "resting");
    assert!(r.s.answer(&id, true).is_err(), "a late click on a card that is gone allows nothing");
    assert!(r.s.wake() && !r.s.wake());
    let t = r.sync(A);
    r.yes();
    landed(t.join().unwrap());
    assert_eq!(r.log("start").len(), 1);
}

#[test]
fn a_request_for_anything_else_is_denied_with_no_card() {
    for (what, tool) in [("other", "ArtifactData"), ("bash", "Bash")] {
        let r = rig(what, 22_000);
        let t = r.sync(A);
        let card = r.asked();
        assert_eq!(card["url"], A, "the card is for this sync's page");
        let first = &r.log("answer")[0];
        assert_eq!((&first["tool"], &first["behavior"]), (&json!(tool), &json!("deny")), "{what}");
        assert!(!r.told.lock().unwrap().iter().take_while(|s| *s != "waiting").any(|s| s == "resting"));
        r.yes();
        landed(t.join().unwrap());
        assert_eq!(r.told.lock().unwrap().iter().filter(|s| *s == "waiting").count(), 1);
    }
}

#[test]
fn a_waiting_ask_outlives_the_limit_and_goes_when_its_page_does() {
    let r = rig("", 22_000);
    let t = r.sync_with(A, Duration::from_secs(3), Arc::new(AtomicBool::new(true)));
    r.asked();
    std::thread::sleep(Duration::from_secs(4));
    assert!(r.s.waiting(), "a person's time is not claude's");
    r.yes();
    landed(t.join().unwrap());

    let r = rig("", 22_000);
    let still = Arc::new(AtomicBool::new(true));
    let t = r.sync_with(A, Duration::from_secs(30), still.clone());
    r.asked();
    still.store(false, Ordering::Relaxed);
    assert!(t.join().unwrap().declined);
    assert_eq!(r.s.state()["state"], "ready", "taken back, with no rest");

    let t = r.sync_with(A, Duration::from_secs(30), still);
    assert!(t.join().unwrap().declined);
    assert_eq!(r.told.lock().unwrap().iter().filter(|s| *s == "waiting").count(), 1, "switched off before it asked: no card at all");

    let t = r.sync(A);
    r.asked();
    r.s.withdraw("bbb");
    assert!(r.s.waiting(), "another voyage's switch leaves it");
    r.s.withdraw("aaa");
    assert!(t.join().unwrap().declined && !r.s.resting() && r.log("wrote").is_empty());
}

#[test]
fn a_session_that_breaks_is_replaced_and_asks_again() {
    let r = rig("die", 22_000);
    let t = r.sync(A).join().unwrap();
    assert!(!t.declined && t.answer.unwrap_err().contains("stopped"));
    assert_eq!(r.s.state()["state"], "off");
    let _ = r.sync(A).join();
    assert_eq!(r.log("start").len(), 2, "the next sync starts another");

    let r = rig("hang", 22_000);
    let t = r.sync_with(A, Duration::from_secs(1), Arc::new(AtomicBool::new(true))).join().unwrap();
    assert!(t.answer.unwrap_err().contains("did not finish in 1s"));
    assert_eq!(r.s.state()["state"], "off");

    // Claude's own failure (a usage limit) is an answer: the process stays.
    let r = rig("error", 22_000);
    assert!(r.sync(A).join().unwrap().answer.unwrap_err().contains("out of credit"));
    assert_eq!(r.s.state()["state"], "ready");

    let r = rig("", 22_000);
    let t = r.sync(A);
    r.yes();
    landed(t.join().unwrap());
    r.s.stop();
    let t = r.sync(A);
    r.yes();
    landed(t.join().unwrap());
    assert_eq!(r.log("answer").len(), 2, "an approval ends with its process");
}

#[test]
fn a_request_claude_takes_back_closes_the_card() {
    let r = rig("cancel", 22_000);
    let t = r.sync(A).join().unwrap();
    assert!(!t.declined && live::parse_synced(&t.answer.unwrap()).unwrap_err().contains("withdrawn"));
    assert!(!r.s.waiting());
}

#[test]
fn a_long_session_compacts_once_and_keeps_its_approval() {
    let r = rig("", 90_000);
    let t = r.sync(A);
    r.yes();
    landed(t.join().unwrap());
    r.s.tidy(100_000);
    assert_eq!(r.log("turn").len(), 1, "under the size: left alone");
    r.s.tidy(80_000);
    r.s.tidy(80_000);
    assert_eq!(r.log("turn").iter().filter(|t| t["text"] == "/compact").count(), 1);
    landed(r.sync(B).join().unwrap());
    assert_eq!((r.log("start").len(), r.log("answer").len()), (1, 1));
}
