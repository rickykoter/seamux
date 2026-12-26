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
    // A page that runs scripts never opens a window outside the sandbox.
    assert!(!head.contains("allow-popups-to-escape-sandbox"), "{head}");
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
    l.lock().unwrap().push(PageRef { kind: "ask".into(), id: "20261205-101010-ab12".into(), label: "Expired codes".into(), state: "waiting".into(), ..Default::default() });
    l.lock().unwrap().push(PageRef { kind: "pr".into(), id: "card".into(), label: "#328".into(), state: "pass".into(), html: Some(pr_card(&card)), ..Default::default() });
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


/// The temp folders behind the host's switch, and the Wake rows that name
/// them (plan share-guest-pages). Set once for this test binary, with
/// DEEP_PLAN_SEALED_DIR and DEEP_PLAN_STATE_DIR pointed at them.
struct Extras {
    slugs: Vec<String>,
    wake: Vec<seamux_app::share::extras::WakeItem>,
    png: PathBuf,
    mp4: PathBuf,
    root: PathBuf,
}

fn extras_fixture() -> &'static Extras {
    use seamux_app::share::extras::WakeItem;
    static E: OnceLock<Extras> = OnceLock::new();
    E.get_or_init(|| {
        let (plans, _) = dirs();
        let root = plans.parent().unwrap().to_path_buf();
        let sealed = root.join("sealed");
        let state = root.join("state");
        let media = root.join("media");
        for d in [&sealed, &state, &media] {
            std::fs::create_dir_all(d).unwrap();
        }
        // SAFETY of set_var: once, before any extras test reads them.
        std::env::set_var("DEEP_PLAN_SEALED_DIR", &sealed);
        std::env::set_var("DEEP_PLAN_STATE_DIR", &state);
        // A plan's scenarios, verdicts, page key and the judge's evidence.
        let sa = sealed.join("alpha");
        std::fs::create_dir_all(sa.join("evidence-20261205101010/s1")).unwrap();
        std::fs::write(sa.join("scenarios.json"), r#"{"scenarios":[{"id":"s1","title":"Guests <b>see</b> it","body":"A guest opens the page <script>alert(1)</script>","expect":"the page renders"}]}"#).unwrap();
        std::fs::write(sa.join("verdicts.json"), r#"{"lastFull":{"at":"2026-12-05T10:10:10Z","pass":true,"threshold":0.8,"scores":[{"id":"s1","score":0.9,"reason":"it <i>rendered</i>","evidenceRun":"20261205101010","evidence":[{"path":"s1/clip.mp4"},{"path":"s1/shot.png","at":1.5},{"path":"s1/shots/deep.png"},{"path":"s1/page.html"}]}]}}"#).unwrap();
        std::fs::write(sa.join("page.key"), "PAGEKEY-SECRET-0123456789abcdef").unwrap();
        std::fs::write(sa.join("evidence-20261205101010/s1/shot.png"), b"\x89PNG judge").unwrap();
        std::fs::write(sa.join("evidence-20261205101010/s1/clip.mp4"), b"judge video").unwrap();
        std::fs::create_dir_all(sa.join("evidence-20261205101010/s1/shots")).unwrap();
        std::fs::write(sa.join("evidence-20261205101010/s1/shots/deep.png"), b"\x89PNG deeper").unwrap();
        std::fs::write(sa.join("evidence-20261205101010/s1/page.html"), "<script>evil</script>").unwrap();
        // A browser check's replay in the plan's runs folder.
        let run = plans.join("alpha.runs/inc1-flow-1");
        std::fs::create_dir_all(&run).unwrap();
        std::fs::write(run.join("run.png"), b"\x89PNG replay").unwrap();
        std::fs::write(run.join("trace.jsonl"), "{\"typed\":\"secret\"}").unwrap();
        // The plan's attached artifact.
        std::fs::write(state.join("alpha.json"), r#"{"artifact":{"url":"https://claude.ai/artifact/abc-123"}}"#).unwrap();
        // A chart as chartroom writes it (store.mjs addVersion, ops.mjs
        // pick): two versions, the host's pick in the latest, and a pane
        // entry that points out of the chart's folder.
        let chart = media.join("chart-a");
        std::fs::create_dir_all(chart.join("v1")).unwrap();
        std::fs::create_dir_all(chart.join("v2")).unwrap();
        std::fs::write(
            chart.join("chart.json"),
            r#"{"title":"Latency by route","status":"chosen",
                "chosen":{"version":2,"pane":"b","at":"2026-12-07T10:00:00Z","by":"human"},
                "versions":[
                  {"n":1,"panes":[{"key":"a","label":"Option A","role":"option","file":"v1/a.html"}]},
                  {"n":2,"panes":[{"key":"a","label":"Option A","role":"option","file":"v2/a.html"},
                                  {"key":"b","label":"Option B","role":"option","file":"v2/b.html"},
                                  {"key":"out","label":"Out","role":"option","file":"../../secret.html"}]}],
                "published":[{"url":"https://claude.ai/artifact/chart-9"},{"url":"https://evil.example/x"}]}"#,
        )
        .unwrap();
        std::fs::write(chart.join("v1/a.html"), "<p>old version</p>").unwrap();
        std::fs::write(chart.join("v2/a.html"), "<p>pane a</p>").unwrap();
        std::fs::write(chart.join("v2/b.html"), "<p>pane b, chosen</p>").unwrap();
        // Pictures, a recording, and files that must never be media.
        let png = media.join("login.png");
        let mp4 = media.join("proof.mp4");
        std::fs::write(&png, b"\x89PNG login").unwrap();
        std::fs::write(&mp4, (0..100_000u32).map(|i| (i % 251) as u8).collect::<Vec<_>>()).unwrap();
        std::fs::write(media.join("draw.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>").unwrap();
        std::fs::write(media.join("notes.txt"), "not a picture").unwrap();
        std::fs::write(media.join("photo.heic"), "heic").unwrap();
        let item = |kind: &str, title: &str, path: &PathBuf, at: &str| WakeItem { kind: kind.into(), title: title.into(), path: path.to_string_lossy().into_owned(), url: String::new(), at: at.into() };
        let wake = vec![
            item("chart", "latency", &chart, "1"),
            item("image", "login screen", &png, "3"),
            // The same file recorded twice in the Wake: listed once, the newest.
            item("image", "login again", &png, "0"),
            item("chart", "latency again", &chart, "0"),
            item("video", "proof run", &mp4, "4"),
            item("image", "a drawing", &media.join("draw.svg"), "2"),
            item("image", "notes", &media.join("notes.txt"), "5"),
            item("image", "photo", &media.join("photo.heic"), "6"),
            WakeItem { kind: "artifact".into(), title: "Dashboard".into(), url: "https://claude.ai/code/artifact/dash-1".into(), ..Default::default() },
            WakeItem { kind: "artifact".into(), title: "Elsewhere".into(), url: "https://example.com/artifact/x".into(), ..Default::default() },
        ];
        // A picture saved outside the workspace: never offered.
        let outside = root.join("desktop");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("personal.png"), b"\x89PNG personal").unwrap();
        let mut wake = wake;
        wake.push(item("image", "personal", &outside.join("personal.png"), "9"));
        // Links planted to point out of their folders: a chart pane, a run's
        // replay and a picture, each linked to a file outside.
        let secret = root.join("secret.html");
        let evil = media.join("chart-evil");
        std::fs::create_dir_all(evil.join("v1")).unwrap();
        std::fs::write(evil.join("chart.json"), r#"{"title":"Linked out"}"#).unwrap();
        std::os::unix::fs::symlink(&secret, evil.join("v1/a.html")).unwrap();
        wake.push(item("chart", "linked out", &evil, "0"));
        let run2 = plans.join("alpha.runs/inc1-linked-2");
        std::fs::create_dir_all(&run2).unwrap();
        std::os::unix::fs::symlink(&secret, run2.join("run.png")).unwrap();
        std::os::unix::fs::symlink(outside.join("personal.png"), media.join("alias.png")).unwrap();
        wake.push(item("image", "alias", &media.join("alias.png"), "8"));
        // A second name for login.png inside the workspace: one page.
        std::os::unix::fs::symlink(&png, media.join("latest.png")).unwrap();
        wake.push(item("image", "latest", &media.join("latest.png"), "1"));
        Extras { slugs: vec!["alpha".into()], wake, png, mp4, root }
    })
}

fn start_with_extras(t: &Tmux) -> Share {
    let x = extras_fixture();
    let mut o = Options::new(Target { socket: t.1.clone(), session: "s".into() });
    o.knock_wait = Duration::from_secs(5);
    let list = listing();
    o.pages = Some(Arc::new(move || list.lock().unwrap().clone()));
    let (slugs, wake) = (x.slugs.clone(), x.wake.clone());
    let roots = vec![x.root.join("media")];
    o.extra_pages = Some(Arc::new(move || seamux_app::share::extras::extra_pages(&slugs, &wake, &roots)));
    Share::start(o).unwrap()
}

fn list_of(port: u16, key: &str) -> Vec<Value> {
    serde_json::from_str(&req(port, "GET", &format!("/pages/{key}/list")).2).unwrap()
}

/// A request with a Range header: (status line, headers, body bytes).
fn req_range(port: u16, path: &str, range: &str) -> (String, String, Vec<u8>) {
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    c.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nRange: {range}\r\n\r\n").as_bytes()).unwrap();
    let mut out = Vec::new();
    let _ = c.read_to_end(&mut out);
    let at = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&out[..at]).into_owned();
    (head.lines().next().unwrap_or("").to_string(), head, out[at + 4..].to_vec())
}

#[test]
fn the_switch_off_lists_and_serves_none_of_the_extra_kinds() {
    use seamux_app::share::pages::file_id;
    if !have_tmux() {
        return;
    }
    let t = Tmux::new();
    let s = start_with_extras(&t);
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap().to_string();
    assert!(!s.extras(), "off for each new share");
    let kinds: Vec<String> = list_of(s.port(), &key).iter().map(|p| p["kind"].as_str().unwrap().to_string()).collect();
    assert!(kinds.iter().all(|k| ["plan", "review"].contains(&k.as_str())), "{kinds:?}");
    let png = file_id(&std::fs::canonicalize(&extras_fixture().png).unwrap());
    for path in [format!("/pages/{key}/media/{png}"), format!("/pages/{key}/scenarios/alpha"), format!("/pages/{key}/artifacts/links"), format!("/pages/{key}/chart/x")] {
        assert!(req(s.port(), "GET", &path).0.contains("403"), "{path}");
    }
    s.set_extras(true);
    assert!(req(s.port(), "GET", &format!("/pages/{key}/media/{png}")).0.contains("200"));
    s.set_extras(false);
    assert!(req(s.port(), "GET", &format!("/pages/{key}/media/{png}")).0.contains("403"), "off again: refused again");
}

#[test]
fn with_the_switch_on_each_extra_kind_is_served_safely() {
    use seamux_app::share::pages::file_id;
    if !have_tmux() {
        return;
    }
    let x = extras_fixture();
    let t = Tmux::new();
    let s = start_with_extras(&t);
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap().to_string();
    s.set_extras(true);
    let list = list_of(s.port(), &key);
    let raw = serde_json::to_string(&list).unwrap();
    assert!(!raw.contains(x.root.to_str().unwrap()) && !raw.contains("/Users/"), "no paths in the list: {raw}");
    let of = |kind: &str| list.iter().filter(|p| p["kind"] == kind).cloned().collect::<Vec<_>>();

    // Media: newest first; only pictures, video and PDF.
    let media = of("media");
    let labels: Vec<&str> = media.iter().map(|p| p["label"].as_str().unwrap()).collect();
    assert_eq!(labels, ["proof run", "login screen", "a drawing"], "newest first; no text or HEIC; nothing outside the workspace; one page per real file");
    assert_eq!(media[0]["state"], "video");
    let (st, head, body) = req(s.port(), "GET", &format!("/pages/{key}/media/{}", file_id(&std::fs::canonicalize(&x.png).unwrap())));
    assert!(st.contains("200") && head.contains("image/png") && head.contains("sandbox") && body.contains("login"), "{head}");
    let svg = media.iter().find(|p| p["label"] == "a drawing").unwrap()["id"].as_str().unwrap().to_string();
    let (_, head, _) = req(s.port(), "GET", &format!("/pages/{key}/media/{svg}"));
    assert!(head.contains("image/svg+xml") && head.contains("Content-Security-Policy: sandbox;") && head.contains("nosniff"), "an SVG can't run: {head}");
    // A recording plays in ranges.
    let mp4 = file_id(&std::fs::canonicalize(&x.mp4).unwrap());
    let (st, head, body) = req_range(s.port(), &format!("/pages/{key}/media/{mp4}"), "bytes=10-19");
    assert!(st.contains("206") && head.contains("Content-Range: bytes 10-19/100000"), "{head}");
    assert_eq!(body, (10..20u32).map(|i| (i % 251) as u8).collect::<Vec<_>>());
    assert!(req_range(s.port(), &format!("/pages/{key}/media/{mp4}"), "bytes=200000-").0.contains("416"));
    // Without a range, the whole recording, streamed.
    let mut c = TcpStream::connect(("127.0.0.1", s.port())).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    c.write_all(format!("GET /pages/{key}/media/{mp4} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n", s.port()).as_bytes()).unwrap();
    let mut whole = Vec::new();
    let _ = c.read_to_end(&mut whole);
    let at = whole.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&whole[..at]).into_owned();
    assert!(head.starts_with("HTTP/1.1 200") && head.contains("Content-Length: 100000") && head.contains("video/mp4"), "{head}");
    assert_eq!(whole.len() - at - 4, 100_000);
    // A chart: every version and pane, once though the Wake recorded it
    // twice, oldest version first; never the pane that points out of it.
    let charts = of("chart");
    let at: Vec<String> = charts.iter().map(|p| format!("v{}:{}", p["version"], p["pane"].as_str().unwrap())).collect();
    assert_eq!(at, ["v1:Option A", "v2:Option A", "v2:Option B"], "{charts:?}");
    assert!(charts.iter().all(|p| p["chart"] == charts[0]["chart"] && p["label"] == "Latency by route"), "one chart: {charts:?}");
    assert!(!charts[0]["chart"].as_str().unwrap().contains('/'), "the chart's id is no path");
    // The host's pick, as chartroom records it ({version, pane}), is marked.
    let picked: Vec<&Value> = charts.iter().filter(|p| p["picked"] == true).collect();
    assert_eq!((picked.len(), picked[0]["state"].as_str()), (1, Some("v2 · Option B")), "{charts:?}");
    let (_, head, body) = req(s.port(), "GET", &format!("/pages/{key}/chart/{}", picked[0]["id"].as_str().unwrap()));
    assert!(body.contains("pane b, chosen") && head.contains("sandbox allow-scripts") && head.contains("connect-src 'none'"), "{head}");
    // chartroom's own pane policy: its CDNs, and nothing leaves the sandbox.
    assert!(head.contains("https://cdn.jsdelivr.net") && !head.contains("allow-popups"), "no windows at all: {head}");
    let v1 = charts.iter().find(|p| p["version"] == 1).unwrap();
    assert!(req(s.port(), "GET", &format!("/pages/{key}/chart/{}", v1["id"].as_str().unwrap())).2.contains("old version"));

    // Evidence: the check's replay and the judge's listed picture and video,
    // grouped under its scenario with the still's moment; never the judge's
    // HTML or the trace.
    let ev: Vec<&str> = of("evidence").iter().map(|p| p["label"].as_str().unwrap().to_string()).map(|l| Box::leak(l.into_boxed_str()) as &str).collect();
    assert!(ev.iter().any(|l| l.contains("inc1-flow-1")) && ev.iter().any(|l| l.ends_with("shot.png")) && ev.iter().any(|l| l.ends_with("clip.mp4")), "{ev:?}");
    assert!(!ev.iter().any(|l| l.contains("page.html") || l.contains("trace")), "{ev:?}");
    assert!(!ev.iter().any(|l| l.contains("inc1-linked-2")), "a replay linked out of the runs folder: {ev:?}");
    assert!(ev.iter().any(|l| l.ends_with("shots/deep.png")), "a picture a folder down in the evidence: {ev:?}");
    let judged: Vec<Value> = of("evidence").into_iter().filter(|p| p["group"] == "alpha/s1").collect();
    assert_eq!(judged.len(), 3, "the video and two stills, grouped: {judged:?}");
    assert!(judged[0]["state"] == "video" && judged[0]["label"].as_str().unwrap().ends_with("clip.mp4"), "the video first: {judged:?}");
    assert!(judged.iter().any(|p| p["label"].as_str().unwrap().ends_with("shot.png") && p["at"] == 1.5), "a still with its moment: {judged:?}");
    assert!(judged.iter().all(|p| p["groupLabel"].as_str().is_some_and(|l| l.contains("s1") && l.contains("0.90"))), "{judged:?}");
    assert_eq!(of("chart").len(), 3, "a chart pane linked out of its folder is not listed");

    // Scenarios: in full, escaped, never the page key.
    let (_, head, body) = req(s.port(), "GET", &format!("/pages/{key}/scenarios/alpha"));
    assert!(body.contains("Guests &lt;b&gt;see&lt;/b&gt; it") && body.contains("&lt;script&gt;") && !body.contains("<script>alert"), "escaped");
    assert!(body.contains("0.90") && body.contains("it &lt;i&gt;rendered&lt;/i&gt;") && body.contains("sealed from the agent"));
    assert!(!body.contains("PAGEKEY-SECRET"), "no key");
    // One script, its own: the evidence link posts to the guest page. The
    // sandbox still fetches nothing.
    assert_eq!(body.matches("<script>").count(), 1, "only the page's own script");
    assert!(body.contains("data-group=\"alpha/s1\"") && head.contains("sandbox allow-scripts") && head.contains("connect-src 'none'"), "{head}");

    // Artifacts: claude.ai artifact links only, each once.
    let (_, head, body) = req(s.port(), "GET", &format!("/pages/{key}/artifacts/links"));
    // claude.ai's opener policy refuses a sandboxed window: its links open
    // a normal one, and the page itself runs no scripts.
    assert!(head.contains("allow-popups-to-escape-sandbox") && !head.contains("allow-scripts"), "{head}");
    assert!(body.contains("https://claude.ai/artifact/abc-123") && body.contains("https://claude.ai/artifact/chart-9") && body.contains("https://claude.ai/code/artifact/dash-1"), "{body}");
    assert!(!body.contains("evil.example") && !body.contains("example.com"), "other links dropped");

    // Nothing rendered names a folder.
    for (kind, id) in [("scenarios", "alpha".to_string()), ("artifacts", "links".to_string())] {
        let b = req(s.port(), "GET", &format!("/pages/{key}/{kind}/{id}")).2;
        assert!(!b.contains(x.root.to_str().unwrap()), "{kind}");
    }
}

#[test]
fn ranges_are_read_as_one_range_inside_the_file() {
    use seamux_app::share::pages::parse_range;
    assert_eq!(parse_range("bytes=0-9", 100), Some((0, 9)));
    assert_eq!(parse_range("bytes=90-", 100), Some((90, 99)));
    assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
    assert_eq!(parse_range("bytes=50-500", 100), Some((50, 99)));
    for bad in ["bytes=100-", "bytes=5-2", "bytes=0-1,5-6", "items=0-1", "bytes=x-y"] {
        assert_eq!(parse_range(bad, 100), None, "{bad}");
    }
}


#[test]
fn a_folder_above_a_listed_picture_swapped_for_a_link_is_not_served() {
    use seamux_app::share::extras::{extra_pages, WakeItem};
    use seamux_app::share::pages::file_id;
    if !have_tmux() {
        return;
    }
    dirs();
    let ws = std::env::temp_dir().join(format!("seamux-share-swap-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&ws);
    let outside = ws.with_extension("outside");
    let _ = std::fs::remove_dir_all(&outside);
    std::fs::create_dir_all(ws.join("shots")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(ws.join("shots/a.png"), b"\x89PNG inside").unwrap();
    std::fs::write(outside.join("a.png"), b"\x89PNG OUTSIDE").unwrap();
    let wake = vec![WakeItem { kind: "image".into(), title: "a".into(), path: ws.join("shots/a.png").to_string_lossy().into_owned(), at: "1".into(), ..Default::default() }];
    let roots = vec![ws.clone()];
    let t = Tmux::new();
    let mut o = Options::new(Target { socket: t.1.clone(), session: "s".into() });
    o.knock_wait = Duration::from_secs(5);
    o.extra_pages = Some(Arc::new(move || extra_pages(&[], &wake, &roots)));
    let s = Share::start(o).unwrap();
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap().to_string();
    s.set_extras(true);
    let id = file_id(&std::fs::canonicalize(ws.join("shots/a.png")).unwrap());
    let (st, _, body) = req(s.port(), "GET", &format!("/pages/{key}/media/{id}"));
    assert!(st.contains("200") && body.contains("inside"));
    // Within the 2 s the list is reused: the folder becomes a link outside.
    std::fs::rename(ws.join("shots"), ws.join("shots-old")).unwrap();
    std::os::unix::fs::symlink(&outside, ws.join("shots")).unwrap();
    let (st, _, body) = req(s.port(), "GET", &format!("/pages/{key}/media/{id}"));
    assert!(st.contains("404") && !body.contains("OUTSIDE"), "{st}");
    let _ = std::fs::remove_dir_all(&ws);
    let _ = std::fs::remove_dir_all(&outside);
}

/// A share for the headless-browser drive of the guest's tabs (plan
/// share-guest-pages, increment 3): the ask, PR card, plan and review, and
/// every switched kind from the extras fixture, with a real picture and
/// recording put in. Files in SEAMUX_GUEST_HOST steer it: `extras-on`,
/// `extras-off`, `capture` (the pane into pane.txt) and `stop`.
#[test]
#[ignore]
fn tabs_host() {
    use seamux_app::share::server::assets_from_dir;
    let out = PathBuf::from(std::env::var("SEAMUX_GUEST_HOST").expect("SEAMUX_GUEST_HOST"));
    let x = extras_fixture();
    std::fs::copy(std::env::var("SEAMUX_REAL_PNG").unwrap(), &x.png).unwrap();
    let webm = x.root.join("media/proof.webm");
    std::fs::copy(std::env::var("SEAMUX_REAL_WEBM").unwrap(), &webm).unwrap();
    let mut wake = x.wake.clone();
    wake.push(seamux_app::share::extras::WakeItem { kind: "video".into(), title: "proof recording".into(), path: webm.to_string_lossy().into_owned(), at: "7".into(), ..Default::default() });
    let t = Tmux::new();
    let mut o = Options::new(Target { socket: t.1.clone(), session: "s".into() });
    let list = listing_with_ask_and_pr();
    o.pages = Some(Arc::new(move || list.lock().unwrap().clone()));
    let (slugs, roots) = (x.slugs.clone(), vec![x.root.join("media")]);
    o.extra_pages = Some(Arc::new(move || seamux_app::share::extras::extra_pages(&slugs, &wake, &roots)));
    o.assets = Some(assets_from_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../dist")));
    o.title = "seamux · alpha".into();
    let s = Share::start(o).unwrap();
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(out.join("host.json"), json!({"port": s.port(), "rw": s.tokens().0}).to_string()).unwrap();
    let end = Instant::now() + Duration::from_secs(240);
    while Instant::now() < end && !out.join("stop").exists() {
        for k in s.state().knocks {
            let _ = s.answer(k.id, true);
        }
        for (f, on) in [("extras-on", true), ("extras-off", false)] {
            if std::fs::remove_file(out.join(f)).is_ok() {
                s.set_extras(on);
            }
        }
        if std::fs::remove_file(out.join("capture")).is_ok() {
            let o = Command::new(tmux_bin()).args(["-S", &t.1, "capture-pane", "-p", "-t", "=s:"]).output().unwrap();
            std::fs::write(out.join("pane.txt"), o.stdout).unwrap();
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn a_page_a_guest_reads_has_the_hosts_paths_and_session_ids_cut() {
    if !have_tmux() {
        return;
    }
    let (plans, _) = dirs();
    let home = std::env::var("HOME").unwrap();
    std::fs::write(
        plans.join("scrubbed.working.html"),
        format!("<!doctype html><p>run: {home}/.asdf/bin/node log {home}/.claude/plans/alpha.runs/x.log</p><p>/private/tmp/claude-501/-x-/246d4ee5-6b1d-419a-929a-d4f2592c678e/scratchpad</p>"),
    )
    .unwrap();
    let t = Tmux::new();
    let s = start(&t, Arc::new(Mutex::new(vec![PageRef { kind: "plan".into(), id: "scrubbed".into(), label: format!("{home}/scrubbed"), ..Default::default() }])));
    let (_c, v) = admitted(&s);
    let key = v["pageKey"].as_str().unwrap();
    let (st, _, body) = req(s.port(), "GET", &format!("/pages/{key}/plan/scrubbed"));
    assert!(st.contains("200"), "{st}");
    let (_, _, list) = req(s.port(), "GET", &format!("/pages/{key}/list"));
    assert!(list.contains("~/scrubbed") && !list.contains(&home), "a label is scrubbed too: {list}");
    assert!(!body.contains(&home) && !body.contains("claude-501") && !body.contains("246d4ee5"), "{body}");
    assert!(body.contains("~/.asdf/bin/node") && body.contains("&lt;tmp&gt;") && !body.contains("<tmp>"), "{body}");
}

/// Prints a real page as a guest would read it (SEAMUX_SCRUB_FILE), for a
/// look by hand: no HOME override here.
#[test]
#[ignore]
fn scrub_a_real_page() {
    let f = std::env::var("SEAMUX_SCRUB_FILE").unwrap();
    print!("{}", seamux_app::share::pages::scrub(&std::fs::read_to_string(f).unwrap()));
}

#[test]
fn pictures_stop_at_media_max_newest_first() {
    use seamux_app::share::extras::{extra_pages, WakeItem, MEDIA_MAX};
    let dir = std::env::temp_dir().join(format!("seamux-share-many-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let wake: Vec<WakeItem> = (0..MEDIA_MAX + 20)
        .map(|i| {
            let f = dir.join(format!("p{i:04}.png"));
            std::fs::write(&f, b"\x89PNG").unwrap();
            WakeItem { kind: "image".into(), title: format!("p{i:04}"), path: f.to_string_lossy().into_owned(), at: format!("{i:04}"), ..Default::default() }
        })
        .collect();
    let got = extra_pages(&[], &wake, std::slice::from_ref(&dir));
    let media: Vec<&str> = got.iter().filter(|p| p.kind == "media").map(|p| p.label.as_str()).collect();
    assert_eq!(media.len(), MEDIA_MAX);
    assert_eq!(media[0], format!("p{:04}", MEDIA_MAX + 19));
    let _ = std::fs::remove_dir_all(&dir);
}
