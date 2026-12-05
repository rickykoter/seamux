//! The workspace's pages as a guest reads them through the share server
//! (pages.rs): only to an admitted guest, only what the app lists, only by
//! GET, never a file outside the plugins' folders, and never a token. Plan
//! and review folders are temp dirs (DEEP_PLAN_PLANS_DIR and
//! LOOKOUT_REVIEWS_DIR, lesson L10), and tmux runs on a temp socket.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use seamux_app::pty::{tmux_bin, Target};
use seamux_app::share::pages::PageRef;
use seamux_app::share::ws::{self, Message};
use seamux_app::share::{Options, Share};
use serde_json::{json, Value};

/// The temp plugin folders, set once for this test binary.
fn dirs() -> &'static (PathBuf, PathBuf) {
    static D: OnceLock<(PathBuf, PathBuf)> = OnceLock::new();
    D.get_or_init(|| {
        let root = std::env::temp_dir().join(format!("seamux-share-pages-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (plans, reviews) = (root.join("plans"), root.join("reviews"));
        std::fs::create_dir_all(&plans).unwrap();
        std::fs::create_dir_all(&reviews).unwrap();
        std::fs::write(plans.join("alpha.working.html"), "<!doctype html><title>alpha plan</title><p>working</p>").unwrap();
        std::fs::write(plans.join("beta.review.html"), "<!doctype html><title>beta review surface</title>").unwrap();
        std::fs::write(plans.join("gamma.working.html"), "<!doctype html><title>gamma, another workspace's</title>").unwrap();
        std::fs::write(reviews.join("alpha-inc1.html"), "<!doctype html><title>alpha inc 1 review</title>").unwrap();
        std::fs::write(root.join("secret.html"), "outside both folders").unwrap();
        // Claude's open question, as deep-plan writes it: the page with its
        // buttons disabled, and a .json holding paths and a socket. In the
        // folder the views read asks from, under HOME (a temp one here).
        let home = root.join("home");
        let asks = home.join(".claude/plans/asks");
        std::fs::create_dir_all(&asks).unwrap();
        std::fs::write(asks.join("20261205-101010-ab12.html"), "<!doctype html><title>Expired codes</title><h1>Should expired codes return 422?</h1><button disabled title=\"pick 1 - available when served\">422</button>").unwrap();
        std::fs::write(asks.join("20261205-101010-ab12.json"), "{\"cwd\":\"/Users/someone/repo\",\"tmux\":{\"socket\":\"/tmp/s.sock\"}}").unwrap();
        std::fs::write(asks.join("20261205-111111-cd34.html"), "<!doctype html><title>another workspace's question</title>").unwrap();
        // SAFETY of set_var: once, before any test here reads the env.
        std::env::set_var("DEEP_PLAN_PLANS_DIR", &plans);
        std::env::set_var("LOOKOUT_REVIEWS_DIR", &reviews);
        std::env::set_var("HOME", &home);
        (plans, reviews)
    })
}

fn have_tmux() -> bool {
    Command::new(tmux_bin()).arg("-V").output().is_ok()
}

/// A tmux server on a temp socket, killed when dropped.
struct Tmux(PathBuf, String);

impl Tmux {
    fn new() -> Tmux {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("seamux-pages-tmux-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("s.sock").to_string_lossy().into_owned();
        Command::new(tmux_bin()).args(["-S", &sock, "-f", "/dev/null", "new-session", "-d", "-s", "s", "-x", "80", "-y", "24", "sh"]).status().unwrap();
        Tmux(dir, sock)
    }
}

impl Drop for Tmux {
    fn drop(&mut self) {
        let _ = Command::new(tmux_bin()).args(["-S", &self.1, "kill-server"]).status();
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The pages the "app" lists: alpha's plan and review, and beta's plan.
/// gamma has a file but is not listed.
fn listing() -> Arc<Mutex<Vec<PageRef>>> {
    let p = |kind: &str, id: &str| PageRef { kind: kind.into(), id: id.into(), label: id.into(), state: "working".into(), ..Default::default() };
    Arc::new(Mutex::new(vec![p("plan", "alpha"), p("review", "alpha-inc1"), p("plan", "beta")]))
}

fn start(t: &Tmux, list: Arc<Mutex<Vec<PageRef>>>) -> Share {
    dirs();
    let mut o = Options::new(Target { socket: t.1.clone(), session: "s".into() });
    o.knock_wait = Duration::from_secs(5);
    o.pages = Some(Arc::new(move || list.lock().unwrap().clone()));
    Share::start(o).unwrap()
}

/// A raw request: (status line, headers, body).
fn req(port: u16, method: &str, path: &str) -> (String, String, String) {
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    c.write_all(format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\n\r\n").as_bytes()).unwrap();
    let mut out = Vec::new();
    let _ = c.read_to_end(&mut out);
    let out = String::from_utf8_lossy(&out).into_owned();
    let (head, body) = out.split_once("\r\n\r\n").unwrap_or((&out, ""));
    (head.lines().next().unwrap_or("").to_string(), head.to_string(), body.to_string())
}

/// A guest let in: its socket (kept open: the key lasts while it is in)
/// and the admitted message.
fn admitted(s: &Share) -> (TcpStream, Value) {
    let port = s.port();
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    c.write_all(format!("GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: http://127.0.0.1:{port}\r\n\r\n").as_bytes()).unwrap();
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") && c.read(&mut b).unwrap_or(0) == 1 {
        head.push(b[0]);
    }
    assert!(head.starts_with(b"HTTP/1.1 101"));
    let knock = json!({"t": "knock", "name": "Sam", "token": s.tokens().1, "cols": 80, "rows": 24});
    ws::write_frame(&mut c, ws::OP_TEXT, knock.to_string().as_bytes(), Some([1, 2, 3, 4])).unwrap();
    let end = Instant::now() + Duration::from_secs(5);
    while s.state().knocks.is_empty() {
        assert!(Instant::now() < end, "no knock");
        std::thread::sleep(Duration::from_millis(20));
    }
    s.answer(s.state().knocks[0].id, true).unwrap();
    let mut partial = None;
    loop {
        if let Message::Text(t) = ws::read_message(&mut c, false, &mut partial).unwrap() {
            let v: Value = serde_json::from_str(&t).unwrap();
            if v["t"] == "admitted" {
                return (c, v);
            }
        }
    }
}

#[test]
fn only_an_admitted_guest_reads_pages_and_only_by_get() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new();
    let s = start(&t, listing());
    let port = s.port();
    assert!(req(port, "GET", "/pages/nope/list").0.contains("403"), "a made-up key");
    assert!(req(port, "GET", "/pages//list").0.contains("403"), "no key");
    assert!(req(port, "GET", "/pages/nope/plan/alpha").0.contains("403"));
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().expect("a page key").to_string();
    assert!(key.len() >= 32);
    assert!(req(port, "POST", &format!("/pages/{key}/list")).0.contains("405"), "a POST");
    assert!(req(port, "GET", &format!("/pages/{key}/list")).0.contains("200"));
    // Kicked: the key goes with the guest.
    let id = s.state().guests[0].id;
    s.kick(id).unwrap();
    let end = Instant::now() + Duration::from_secs(5);
    while !s.state().guests.is_empty() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(req(port, "GET", &format!("/pages/{key}/list")).0.contains("403"), "a kicked guest's key");
}

#[test]
fn only_listed_pages_inside_the_plugin_folders_are_served() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new();
    let s = start(&t, listing());
    let port = s.port();
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap().to_string();
    let (_, _, body) = req(port, "GET", &format!("/pages/{key}/list"));
    let list: Vec<Value> = serde_json::from_str(&body).unwrap();
    let names: Vec<String> = list.iter().map(|p| format!("{}:{}", p["kind"].as_str().unwrap(), p["id"].as_str().unwrap())).collect();
    assert_eq!(names, ["plan:alpha", "review:alpha-inc1", "plan:beta"]);
    assert!(list.iter().all(|p| !p["stamp"].as_str().unwrap().is_empty()));

    let (st, head, body) = req(port, "GET", &format!("/pages/{key}/plan/alpha"));
    assert!(st.contains("200") && body.contains("alpha plan"), "{st}");
    assert!(head.contains("Content-Security-Policy: sandbox allow-scripts") && head.contains("connect-src 'none'"), "{head}");
    assert!(req(port, "GET", &format!("/pages/{key}/plan/beta")).2.contains("beta review surface"), "a plan in review serves its review surface");
    assert!(req(port, "GET", &format!("/pages/{key}/review/alpha-inc1")).2.contains("alpha inc 1 review"));
    for bad in [
        format!("/pages/{key}/plan/gamma"),
        format!("/pages/{key}/plan/../secret"),
        format!("/pages/{key}/plan/..%2fsecret"),
        format!("/pages/{key}/review/../../secret"),
        format!("/pages/{key}/scenarios/alpha"),
        format!("/pages/{key}/plan/alpha/extra/bits"),
    ] {
        let (st, _, body) = req(port, "GET", &bad);
        assert!(st.contains("404") || st.contains("403"), "{bad}: {st}");
        assert!(!body.contains("outside both folders") && !body.contains("gamma"), "{bad}");
    }
}

#[test]
fn no_token_reaches_a_guest_and_the_stamp_follows_the_file() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new();
    let s = start(&t, listing());
    let port = s.port();
    let (rw, ro) = s.tokens();
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap().to_string();
    for path in [format!("/pages/{key}/list"), format!("/pages/{key}/plan/alpha"), format!("/pages/{key}/review/alpha-inc1"), format!("/pages/{key}/plan/alpha/stamp")] {
        let (_, head, body) = req(port, "GET", &path);
        for secret in [&rw, &ro, &key] {
            assert!(!body.contains(secret.as_str()) && !head.contains(secret.as_str()), "{path} carries a token");
        }
    }
    let stamp = || req(port, "GET", &format!("/pages/{key}/plan/alpha/stamp")).2;
    let before = stamp();
    assert!(!before.is_empty());
    std::thread::sleep(Duration::from_millis(20));
    std::fs::write(dirs().0.join("alpha.working.html"), "<!doctype html><title>alpha plan</title><p>working, inc 2 now</p>").unwrap();
    assert_ne!(stamp(), before, "the stamp changes with the file");
}

#[test]
fn a_page_dropped_from_the_list_is_no_longer_served() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new();
    let list = listing();
    let s = start(&t, list.clone());
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap().to_string();
    assert!(req(s.port(), "GET", &format!("/pages/{key}/review/alpha-inc1")).0.contains("200"));
    list.lock().unwrap().retain(|p| p.kind != "review");
    assert!(req(s.port(), "GET", &format!("/pages/{key}/review/alpha-inc1")).0.contains("404"));
}

/// The manual check's host, never run by the suite: a loopback share that
/// serves the built guest page and two real pages, copied into this
/// binary's temp folders from $SEAMUX_PAGES_PLAN (a working.html) and
/// $SEAMUX_PAGES_REVIEW (a lookout <id>.html). It allows every knock,
/// writes {port, rw} to $SEAMUX_GUEST_HOST/host.json, touches the plan page
/// when $SEAMUX_GUEST_HOST/touch appears, and stops on $SEAMUX_GUEST_HOST/stop.
#[test]
#[ignore]
fn pages_host() {
    use seamux_app::share::server::assets_from_dir;
    let out = PathBuf::from(std::env::var("SEAMUX_GUEST_HOST").expect("SEAMUX_GUEST_HOST"));
    let (plans, reviews) = dirs();
    std::fs::copy(std::env::var("SEAMUX_PAGES_PLAN").unwrap(), plans.join("real.working.html")).unwrap();
    std::fs::copy(std::env::var("SEAMUX_PAGES_REVIEW").unwrap(), reviews.join("real-inc1.html")).unwrap();
    let t = Tmux::new();
    let p = |kind: &str, id: &str, label: &str| PageRef { kind: kind.into(), id: id.into(), label: label.into(), state: "working inc 5/5".into(), ..Default::default() };
    let mut o = Options::new(Target { socket: t.1.clone(), session: "s".into() });
    o.pages = Some(Arc::new(move || vec![p("plan", "real", "share-session"), p("review", "real-inc1", "share-session inc 1")]));
    o.assets = Some(assets_from_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../dist")));
    o.title = "seamux · share-session".into();
    let s = Share::start(o).unwrap();
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(out.join("host.json"), json!({"port": s.port(), "rw": s.tokens().0}).to_string()).unwrap();
    let end = Instant::now() + Duration::from_secs(180);
    while Instant::now() < end && !out.join("stop").exists() {
        for k in s.state().knocks {
            let _ = s.answer(k.id, true);
        }
        if out.join("touch").exists() {
            let _ = std::fs::remove_file(out.join("touch"));
            let mut html = std::fs::read_to_string(plans.join("real.working.html")).unwrap();
            html = html.replacen("<body", "<body data-touched=\"yes\"", 1);
            std::fs::write(plans.join("real.working.html"), html).unwrap();
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The always-on pages: alpha's open question and its PR card, beside the
/// plan and review (plan share-guest-pages).
fn listing_with_ask_and_pr() -> Arc<Mutex<Vec<PageRef>>> {
    use seamux_app::share::pages::{pr_card, PrCard};
    let l = listing();
    let card = PrCard { n: "328".into(), url: "https://github.com/o/r/pull/328".into(), state: "open".into(), ci: "pass".into(), review: "".into(), branch: "dev/<alpha>".into() };
    l.lock().unwrap().push(PageRef { kind: "ask".into(), id: "20261205-101010-ab12".into(), label: "Expired codes".into(), state: "waiting".into(), html: None });
    l.lock().unwrap().push(PageRef { kind: "pr".into(), id: "card".into(), label: "#328".into(), state: "pass".into(), html: Some(pr_card(&card)) });
    l
}

#[test]
fn claudes_open_question_is_served_read_only_and_its_json_never() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new();
    let s = start(&t, listing_with_ask_and_pr());
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap().to_string();
    let (st, head, body) = req(s.port(), "GET", &format!("/pages/{key}/ask/20261205-101010-ab12"));
    assert!(st.contains("200") && body.contains("Should expired codes return 422?"), "{st}");
    assert!(body.contains("disabled") && !body.contains("__TOKEN__") && !body.contains("ask.js"), "read-only: no token, no boot");
    assert!(head.contains("sandbox allow-scripts"), "sandboxed like the other pages");
    for bad in [
        format!("/pages/{key}/ask/20261205-101010-ab12.json"),
        format!("/pages/{key}/ask/20261205-111111-cd34"),
        format!("/pages/{key}/ask/../alpha.working"),
    ] {
        let (st, _, body) = req(s.port(), "GET", &bad);
        assert!(st.contains("404"), "{bad}: {st}");
        assert!(!body.contains("/Users/someone") && !body.contains("s.sock"), "{bad}");
    }
}

#[test]
fn the_pr_card_is_rendered_listed_and_stamped() {
    if !have_tmux() {
        return;
    }
    let t = Tmux::new();
    let list = listing_with_ask_and_pr();
    let s = start(&t, list.clone());
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap().to_string();
    let (_, _, body) = req(s.port(), "GET", &format!("/pages/{key}/list"));
    let pages: Vec<Value> = serde_json::from_str(&body).unwrap();
    let pr = pages.iter().find(|p| p["kind"] == "pr").expect("the card is listed");
    assert_eq!((pr["id"].as_str(), pr["label"].as_str()), (Some("card"), Some("#328")));
    assert!(!body.contains("html") && !body.contains("/Users/"), "the listing carries no page body and no paths");
    let (st, head, card) = req(s.port(), "GET", &format!("/pages/{key}/pr/card"));
    assert!(st.contains("200") && card.contains("#328") && card.contains("passing") && card.contains("dev/&lt;alpha&gt;"), "{card}");
    assert!(head.contains("allow-popups-to-escape-sandbox") && !head.contains("allow-scripts"), "no scripts in the card: {head}");
    let stamp = req(s.port(), "GET", &format!("/pages/{key}/pr/card/stamp")).2;
    assert_eq!(stamp, pr["stamp"].as_str().unwrap());
    // CI goes red: the card and its stamp change.
    {
        use seamux_app::share::pages::{pr_card, PrCard};
        let mut l = list.lock().unwrap();
        let p = l.iter_mut().find(|p| p.kind == "pr").unwrap();
        p.html = Some(pr_card(&PrCard { n: "328".into(), ci: "fail".into(), ..Default::default() }));
    }
    assert_ne!(req(s.port(), "GET", &format!("/pages/{key}/pr/card/stamp")).2, stamp);
    assert!(req(s.port(), "GET", &format!("/pages/{key}/pr/card")).2.contains("failing"));
}
