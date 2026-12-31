//! The phone server over real sockets and TLS, driven as a phone's browser
//! drives it. Each test has its own phone.json in a temp dir, a stand-in for
//! Keychain, and free ports (lesson L10): nothing of the person's is opened.

use std::io::{Read, Write};
use std::net::{IpAddr, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use seamux_app::phone::cert::{KeyBox, MemoryBox, Names};
use seamux_app::phone::ipc::{self, Answer, Body, Host};
use seamux_app::phone::store::Store;
use seamux_app::phone::{Options, Phone, ASKS_PER_WINDOW, MAX_CONNS_EACH, MAX_PHONES};
use seamux_app::pty::{tmux_bin, window_size, Fit, Pty, Target};
use seamux_app::share::ws::{self, Message};
use serde_json::{json, Value};

#[path = "phone_client/mod.rs"]
mod phone_client;
use phone_client::*;

const NAME: &str = "studio.local";

struct Rig {
    dir: std::path::PathBuf,
    keys: Arc<MemoryBox>,
    names: Arc<Mutex<Names>>,
    /// What the server takes each peer's address (and its own) to be.
    ends: Arc<Mutex<(IpAddr, IpAddr)>>,
    ask_wait: Duration,
    hello_wait: Duration,
    app: Arc<App>,
}

/// A stand-in app: it answers with what it was asked, and notes the rest.
#[derive(Default)]
struct App {
    ran: Mutex<Vec<String>>,
    streams: Mutex<Vec<u32>>,
    gone: Mutex<Vec<u64>>,
    looks: Mutex<Vec<bool>>,
    /// What the phone holds of a terminal, let go as the app does.
    fit: Mutex<Option<Fit>>,
}

impl Host for App {
    fn run(&self, cmd: &str, args: Value, answer: Answer) {
        self.ran.lock().unwrap().push(cmd.into());
        if let Some(id) = args["onData"].as_str().and_then(|s| s.rsplit(':').next()).and_then(|s| s.parse().ok()) {
            self.streams.lock().unwrap().push(id);
        }
        answer(Ok(args.to_string()));
    }
    fn reset(&self, _: u64, _: &str) {}
    fn gone(&self, link: u64) {
        self.gone.lock().unwrap().push(link);
        self.fit.lock().unwrap().take();
    }
    fn looks(&self, on: bool) {
        self.looks.lock().unwrap().push(on);
    }
}

impl Rig {
    fn new() -> Rig {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("seamux-phone-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        Rig {
            dir,
            keys: Arc::default(),
            names: Arc::new(Mutex::new(Names { local: NAME.into(), addrs: vec![[192, 168, 1, 20].into()] })),
            ends: Arc::new(Mutex::new(("192.168.1.7".parse().unwrap(), "192.168.1.20".parse().unwrap()))),
            ask_wait: Duration::from_secs(60),
            hello_wait: Duration::from_secs(5),
            app: Arc::default(),
        }
    }
    fn store(&self) -> Store {
        Store::at(self.dir.join("phone.json"))
    }
    /// A Phone on this rig, as a launch of the app makes it.
    fn phone(&self) -> Phone {
        let mut o = Options::new(self.store(), self.keys.clone());
        let (n, e) = (self.names.clone(), self.ends.clone());
        o.names = Arc::new(move || n.lock().unwrap().clone());
        o.ends = Arc::new(move |_| Some(*e.lock().unwrap()));
        (o.port, o.pages_port, o.setup_port) = (0, 0, 0);
        o.host = Some(self.app.clone());
        (o.ask_wait, o.hello_wait) = (self.ask_wait, self.hello_wait);
        o.assets = Some(Arc::new(|p: &str| match p {
            "phone.html" => Some((b"<title>phone app</title>".to_vec(), "text/html".into())),
            "assets/phone-1.js" => Some((b"js".to_vec(), "text/javascript".into())),
            _ => None,
        }));
        Phone::new(o)
    }
    fn from(&self, peer: &str, local: &str) {
        *self.ends.lock().unwrap() = (peer.parse().unwrap(), local.parse().unwrap());
    }
    /// On, with the setup sheet open.
    fn open(&self) -> Phone {
        let p = self.phone();
        p.set_on(true).unwrap();
        assert_eq!(p.view().status, "on", "{}", p.view().message);
        p.setup(true);
        p
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// The socket ends (closed or reset) rather than staying open.
fn ends(s: &mut Tls) -> bool {
    let mut partial = None;
    loop {
        match ws::read_message(s, false, &mut partial) {
            Ok(_) => {}
            Err(e) => return !matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut),
        }
    }
}

#[test]
fn nothing_listens_while_the_switch_is_off() {
    let rig = Rig::new();
    let p = rig.phone();
    p.launch();
    p.setup(true);
    assert_eq!(p.ports(), (None, None));
    assert_eq!(p.view().status, "off");

    p.set_on(true).unwrap();
    let port = p.ports().0.unwrap();
    assert_eq!(p.ports().1, None, "the setup page waits for the sheet");
    p.setup(true);
    let setup = p.ports().1.unwrap();
    assert!(tcp(port).is_ok() && tcp(setup).is_ok());

    p.setup(false);
    assert!(tcp(setup).is_err());
    p.setup(true);
    let setup = p.ports().1.unwrap();
    p.set_on(false).unwrap();
    assert!(tcp(port).is_err() && tcp(setup).is_err());
    assert_eq!((p.ports(), p.view().status.as_str()), ((None, None), "off"));
}

#[test]
fn the_switch_and_the_phones_outlast_a_restart_and_quitting_closes_the_port() {
    let rig = Rig::new();
    let p = rig.open();
    let cert = certificate(&p);
    let mut c = Client::new(&p);
    c.pair(&p, "Pixel 9");
    let port = c.port;
    p.stop();
    assert!(tcp(port).is_err());
    drop(p);

    let p = rig.phone();
    p.launch();
    assert_eq!(p.view().status, "on");
    // The same authority, so the phone installs nothing again.
    c.config = Client::trusting(cert, 0, NAME).config;
    c.port = p.ports().0.unwrap();
    let me = c.get("/api/me").json();
    assert_eq!(me, json!({"paired": true, "name": "Pixel 9", "pairedAt": p.view().phones[0].paired_at, "pairing": false}));
    let file = std::fs::read_to_string(rig.store().path()).unwrap();
    assert!(!file.contains(c.cookie.split_once('=').unwrap().1), "only a hash of the token is kept");
}

#[test]
fn an_unpaired_phone_gets_the_pairing_page_and_nothing_else() {
    let rig = Rig::new();
    let p = rig.open();
    let mut c = Client::new(&p);
    let page = c.get("/");
    assert_eq!((page.code, page.body.as_str()), (200, "<title>phone app</title>"));
    assert!(page.head.contains("frame-ancestors 'none'") && !page.head.contains("Set-Cookie"));
    assert_eq!(c.get("/assets/phone-1.js").code, 200);
    assert_eq!(c.get("/assets/../phone.html").code, 404);
    assert_eq!(c.get("/api/me").json(), json!({"paired": false, "name": "", "pairedAt": null, "pairing": true}));
    for cookie in ["", "__Host-regatta-phone=", "__Host-regatta-phone=guess"] {
        c.cookie = cookie.into();
        assert_eq!(c.get("/anything").code, 401);
        assert_eq!(c.post("/anything", json!({})).code, 401);
        assert!(c.socket(&c.origin()).1.contains("401"));
    }
    c.pair(&p, "Pixel 9");
    assert_eq!(c.get("/anything").code, 404);
    assert!(c.get("/").head.contains("Set-Cookie"), "a visit renews the cookie");
    let (mut s, status) = c.socket(&c.origin());
    assert!(status.contains("101"), "{status}");
    assert_eq!(ws::read_message(&mut s, false, &mut None).unwrap(), Message::Text(json!({"t": "hello", "pages": p.pages_port()}).to_string()));
    soon("the Mac shows it online", || p.view().phones[0].online);
    ws::write_frame(&mut s, ws::OP_PING, b"hi", Some([1, 2, 3, 4])).unwrap();
    assert_eq!(ws::read_message(&mut s, false, &mut None).unwrap(), Message::Pong(b"hi".to_vec()));
    drop(s);
    soon("and then offline", || !p.view().phones[0].online);
}

#[test]
fn a_paired_phone_runs_commands_hears_events_and_its_streams_end_with_it() {
    let rig = Rig::new();
    let p = rig.open();
    let mut c = Client::new(&p);
    c.pair(&p, "Pixel 9");
    assert!(!p.looking());
    let (mut s, _) = c.socket(&c.origin());
    assert_eq!(hear_json(&mut s)["t"], "hello");
    say(&mut s, json!({"t": "call", "n": 1, "cmd": "home_dir", "args": {"a": 1}}));
    assert_eq!(hear_json(&mut s), json!({"t": "ok", "n": 1, "v": {"a": 1}}));
    assert!(p.looking());
    // Refused ones never reach the app.
    say(&mut s, json!({"t": "call", "n": 2, "cmd": "phone_answer", "args": {"id": 1, "allow": true}}));
    assert_eq!(hear_json(&mut s)["t"], "err");
    assert_eq!(*rig.app.ran.lock().unwrap(), ["home_dir"]);

    p.tell("hub:reg", "null");
    assert_eq!(hear_json(&mut s), json!({"t": "event", "event": "hub:reg", "payload": null}));
    say(&mut s, json!({"t": "look", "on": false}));
    soon("the app hears that nobody looks", || *rig.app.looks.lock().unwrap() == [true, false]);
    assert!(!p.looking());

    say(&mut s, json!({"t": "call", "n": 3, "cmd": "pty_attach", "args": {"onData": "__CHANNEL__:5"}}));
    hear_json(&mut s);
    let id = rig.app.streams.lock().unwrap()[0];
    assert!(ipc::deliver(id, 0, Body::Raw(b"hi")));
    assert_eq!(hear(&mut s), Message::Binary(b"\0\0\0\x05\0\0\0\0hi".to_vec()));
    drop(s);
    soon("the app hears that it left", || rig.app.gone.lock().unwrap().len() == 1);
    assert!(!ipc::open(id) && ipc::deliver(id, 1, Body::Raw(b"late")), "what comes late is not the Mac's");
}

#[test]
fn a_phone_whose_message_makes_no_sense_is_cut_off() {
    let rig = Rig::new();
    let p = rig.open();
    let mut c = Client::new(&p);
    c.pair(&p, "Pixel 9");
    let (mut s, _) = c.socket(&c.origin());
    say(&mut s, json!({"t": "what"}));
    assert!(ends(&mut s));
}

#[test]
fn a_removed_phone_is_cut_off_at_once() {
    let rig = Rig::new();
    let p = rig.open();
    let (mut a, mut b) = (Client::new(&p), Client::new(&p));
    a.pair(&p, "Pixel 9");
    b.pair(&p, "Old phone");
    let (mut sa, _) = a.socket(&a.origin());
    let (mut sb, _) = b.socket(&b.origin());
    soon("both are online", || p.view().phones.iter().all(|r| r.online));
    let id = p.view().phones.iter().find(|r| r.name == "Old phone").unwrap().id.clone();
    p.remove(&id).unwrap();
    assert!(ends(&mut sb), "its open socket ends");
    assert_eq!(b.get("/api/me").json()["paired"], false);
    assert!(b.socket(&b.origin()).1.contains("401"));
    // The other one is untouched, on its socket too.
    ws::write_frame(&mut sa, ws::OP_PING, b"", Some([1, 2, 3, 4])).unwrap();
    let mut partial = None;
    assert!(matches!(ws::read_message(&mut sa, false, &mut partial).unwrap(), Message::Text(_)));
    assert!(matches!(ws::read_message(&mut sa, false, &mut partial).unwrap(), Message::Pong(_)));
    assert_eq!(rig.store().load().unwrap().phones.len(), 1);
}

#[test]
fn a_phone_can_unpair_itself_and_no_other() {
    let rig = Rig::new();
    let p = rig.open();
    let (mut a, mut b) = (Client::new(&p), Client::new(&p));
    a.pair(&p, "Pixel 9");
    b.pair(&p, "Old phone");
    let (mut sb, _) = b.socket(&b.origin());
    let host = b.origin().trim_start_matches("https://").to_string();
    assert_eq!(b.send("POST", "/api/unpair", &host, "https://evil.example", "").unwrap().code, 403);
    assert_eq!(b.send("POST", "/api/unpair", &host, &b.origin(), "").unwrap().code, 200);
    assert!(ends(&mut sb), "its open socket ends");
    assert_eq!(b.get("/api/me").json()["paired"], false);
    assert_eq!(b.send("POST", "/api/unpair", &host, &b.origin(), "").unwrap().code, 401);
    assert_eq!(a.get("/api/me").json()["paired"], true);
    assert_eq!(rig.store().load().unwrap().phones.len(), 1);
}

#[test]
fn another_host_or_origin_is_refused_even_with_the_cookie() {
    let rig = Rig::new();
    let p = rig.open();
    let mut c = Client::new(&p);
    c.pair(&p, "Pixel 9");
    let port = c.port;
    let ours = format!("{NAME}:{port}");
    for host in ["evil.example", &format!("evil.example:{port}"), NAME, "studio.local:1", &format!("192.168.1.99:{port}"), ""] {
        assert_eq!(c.send("GET", "/api/me", host, "", "").unwrap().code, 403, "{host}");
    }
    assert_eq!(c.send("GET", "/api/me", &format!("192.168.1.20:{port}"), "", "").unwrap().code, 200);
    // The setup page and the pages port are other origins on this same host.
    for origin in ["", "null", "https://evil.example", &format!("http://{ours}"), &format!("https://{NAME}:7444"), &format!("https://{NAME}")] {
        assert_eq!(c.send("POST", "/pair/ask", &ours, origin, "{}").unwrap().code, 403, "{origin}");
        assert!(c.socket(origin).1.contains("403"), "{origin}");
    }
    assert!(p.view().asks.is_empty());
}

#[test]
fn a_peer_from_outside_the_local_network_gets_no_answer() {
    let rig = Rig::new();
    let p = rig.open();
    let mut c = Client::new(&p);
    c.pair(&p, "Pixel 9");
    let ours = format!("{NAME}:{}", c.port);
    // From the internet, from a carrier's network, and through a VPN.
    for (peer, local) in [("8.8.8.8", "192.168.1.20"), ("100.64.1.1", "192.168.1.20"), ("10.8.0.7", "10.8.0.2")] {
        rig.from(peer, local);
        assert!(c.send("GET", "/api/me", &ours, "", "").is_err(), "{peer}");
        let mut s = tcp(p.ports().1.unwrap()).unwrap();
        let _ = write!(s, "GET / HTTP/1.1\r\nHost: {NAME}:{}\r\n\r\n", p.ports().1.unwrap());
        assert_eq!(s.read(&mut [0; 16]).unwrap_or(0), 0, "{peer}");
    }
    rig.from("192.168.1.7", "192.168.1.20");
    assert_eq!(c.get("/api/me").json()["paired"], true);
}

#[test]
fn a_phone_pairs_only_while_the_sheet_is_open_and_the_person_allows_it() {
    let rig = Rig::new();
    let p = rig.open();
    let mut c = Client::new(&p);
    p.setup(false);
    assert_eq!(c.post("/pair/ask", json!({"name": "Pixel"})).json()["error"], "closed");
    p.setup(true);

    // Denied.
    let a = c.post("/pair/ask", json!({"name": "Pixel"})).json();
    assert_eq!(a["code"].as_str().unwrap().len(), 6);
    assert_eq!(c.post("/pair/wait", json!({"ticket": a["ticket"]})).json()["state"], "waiting");
    let id = p.view().asks[0].id;
    p.answer(id, false).unwrap();
    assert!(p.answer(id, true).is_err(), "an answer is final");
    assert_eq!(c.post("/pair/wait", json!({"ticket": a["ticket"]})).json()["state"], "denied");
    assert_eq!(c.post("/pair/wait", json!({"ticket": a["ticket"]})).json()["state"], "gone");

    // Allowed, and the sheet closed before the phone came back. The code on
    // both screens is no key: only the ticket collects, and only once.
    let a = c.post("/pair/ask", json!({"name": "Pixel\u{202e}\n 9"})).json();
    let ask = p.view().asks[0].clone();
    assert_eq!((ask.name.as_str(), ask.address.as_str()), ("Pixel 9", "192.168.1.7"));
    p.answer(ask.id, true).unwrap();
    p.setup(false);
    assert!(p.view().phones.is_empty(), "nothing is paired until the phone collects");
    for t in [json!(ask.code), json!(ask.id), Value::Null] {
        assert_eq!(c.post("/pair/wait", json!({ "ticket": t })).json()["state"], "gone");
    }
    c.collect(&a["ticket"]);
    assert_eq!(c.post("/pair/wait", json!({"ticket": a["ticket"]})).json()["state"], "gone");
    assert_eq!(p.view().phones.len(), 1);

    // Left waiting when the sheet closed.
    p.setup(true);
    let a = c.post("/pair/ask", json!({"name": "Late"})).json();
    let id = p.view().asks[0].id;
    p.setup(false);
    assert!(p.answer(id, true).is_err());
    assert_eq!(c.post("/pair/wait", json!({"ticket": a["ticket"]})).json()["state"], "gone");
}

#[test]
fn asks_are_limited_and_run_out() {
    let mut rig = Rig::new();
    rig.ask_wait = Duration::from_millis(700);
    let p = rig.open();
    let c = Client::new(&p);
    for _ in 0..ASKS_PER_WINDOW {
        assert_eq!(c.post("/pair/ask", json!({"name": "A"})).code, 200);
    }
    assert_eq!(p.view().asks.len(), 1, "one waits for each address");
    assert_eq!(c.post("/pair/ask", json!({"name": "A"})).json()["error"], "slow");
    soon("nobody answered", || p.view().asks.is_empty());
    for n in 0..5 {
        rig.from(&format!("192.168.1.{}", 30 + n), "192.168.1.20");
        let r = c.post("/pair/ask", json!({"name": "B"}));
        assert_eq!(r.code, if n < 4 { 200 } else { 429 });
    }
}

#[test]
fn one_address_cannot_take_every_place_and_a_silent_one_is_dropped() {
    let mut rig = Rig::new();
    rig.hello_wait = Duration::from_millis(800);
    let p = rig.open();
    let c = Client::new(&p);
    let idle: Vec<TcpStream> = (0..MAX_CONNS_EACH).map(|_| tcp(c.port).unwrap()).collect();
    let ours = format!("{NAME}:{}", c.port);
    assert!(c.send("GET", "/api/me", &ours, "", "").is_err());
    rig.from("192.168.1.8", "192.168.1.20");
    assert_eq!(c.get("/api/me").code, 200, "another phone still gets in");
    rig.from("192.168.1.7", "192.168.1.20");
    soon("the silent ones time out", || c.send("GET", "/api/me", &ours, "", "").is_ok());
    drop(idle);
}

#[test]
fn a_new_address_is_served_and_a_rename_asks_for_a_new_certificate() {
    let rig = Rig::new();
    let p = rig.open();
    let c = Client::new(&p);
    let first = p.view();
    assert!(!first.outdated && first.url.starts_with("https://studio.local:"));
    *rig.names.lock().unwrap() = Names { local: NAME.into(), addrs: vec![[10, 0, 0, 4].into()] };
    rig.from("10.0.0.7", "10.0.0.4");
    p.setup(true);
    assert_eq!(c.get("/api/me").code, 200);
    assert_eq!(p.view().fingerprint, first.fingerprint);

    *rig.names.lock().unwrap() = Names { local: "studio-2.local".into(), addrs: vec![[10, 0, 0, 4].into()] };
    p.setup(true);
    let v = p.view();
    assert!(v.outdated && v.url.starts_with("https://10.0.0.4:"), "{v:?}");
    p.new_certificate().unwrap();
    let v = p.view();
    assert!(!v.outdated && v.url.starts_with("https://studio-2.local:"), "{v:?}");
    assert_ne!(v.fingerprint, first.fingerprint);
}

#[test]
fn a_certificate_that_cannot_be_read_can_be_made_again() {
    // Not JSON, then a key and a certificate that decode and are neither.
    let good = Rig::new();
    drop(good.open());
    let saved: serde_json::Value = serde_json::from_slice(&good.keys.read().unwrap().unwrap()).unwrap();
    let damaged = |part: &str| {
        let mut s = saved.clone();
        s[part] = "AAAA".into();
        serde_json::to_vec(&s).unwrap()
    };
    for bytes in [b"nonsense".to_vec(), damaged("key"), damaged("cert")] {
        let rig = Rig::new();
        rig.keys.write(&bytes).unwrap();
        let p = rig.phone();
        let _ = p.set_on(true);
        let v = p.view();
        assert!(v.status == "error" && v.outdated && v.message.contains("Make a new one"), "{v:?}");
        p.new_certificate().unwrap();
        let v = p.view();
        assert!(v.status == "on" && !v.outdated && v.message.is_empty(), "{v:?}");
    }
}

#[test]
fn a_taken_port_or_a_broken_file_is_said_and_nothing_is_lost() {
    let rig = Rig::new();
    let held = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
    let mut o = Options::new(rig.store(), rig.keys.clone());
    let n = rig.names.clone();
    o.names = Arc::new(move || n.lock().unwrap().clone());
    o.port = held.local_addr().unwrap().port();
    let p = Phone::new(o);
    p.set_on(true).unwrap();
    let v = p.view();
    assert_eq!((v.on, v.status.as_str()), (true, "error"));
    assert!(v.message.contains("used by another program"), "{}", v.message);
    drop(p);

    std::fs::write(rig.store().path(), "{").unwrap();
    let p = rig.phone();
    assert_eq!(p.view().status, "error");
    assert!(p.set_on(true).is_err());
    assert!(p.set_on(false).is_err());
    assert_eq!(p.view().status, "error");
    assert_eq!(std::fs::read_to_string(rig.store().path()).unwrap(), "{");
    // Mended by hand: its phones are kept when access goes on.
    std::fs::write(rig.store().path(), r#"{"on":false,"phones":[{"id":"a","name":"Pixel","hash":"00","pairedAt":1}]}"#).unwrap();
    for on in [false, true] {
        p.set_on(on).unwrap();
        assert_eq!((p.view().on, p.view().phones.len()), (on, 1));
        assert_eq!(rig.store().load().unwrap().phones.len(), 1);
    }
}

#[test]
fn quitting_does_not_wait_on_keychains_password_dialog() {
    /// Keychain with its dialog open: a read that waits until told.
    struct Asking(Mutex<std::sync::mpsc::Receiver<()>>);
    impl seamux_app::phone::cert::KeyBox for Asking {
        fn read(&self) -> Result<Option<Vec<u8>>, String> {
            let _ = self.0.lock().unwrap().recv();
            Err("The person pressed Deny.".into())
        }
        fn write(&self, _: &[u8]) -> Result<(), String> {
            panic!("a refused read must not make a new authority")
        }
    }
    let rig = Rig::new();
    let (answer, asked) = std::sync::mpsc::channel();
    let mut o = Options::new(rig.store(), Arc::new(Asking(Mutex::new(asked))));
    o.names = Arc::new(|| Names { local: NAME.into(), addrs: Vec::new() });
    o.port = 0;
    let p = Arc::new(Phone::new(o));
    let q = p.clone();
    let on = std::thread::spawn(move || q.set_on(true));
    soon("the start waits", || p.view().status == "starting");
    let at = Instant::now();
    p.quit();
    assert!(at.elapsed() < Duration::from_secs(1));
    answer.send(()).unwrap();
    on.join().unwrap().unwrap();
    let v = p.view();
    assert_eq!((v.status.as_str(), v.message.as_str()), ("error", "The person pressed Deny."));
}

#[test]
fn an_allow_at_the_last_moment_still_pairs() {
    let mut rig = Rig::new();
    rig.ask_wait = Duration::from_millis(1500);
    let p = rig.open();
    let mut c = Client::new(&p);
    let a = c.post("/pair/ask", json!({"name": "Pixel"})).json();
    std::thread::sleep(Duration::from_millis(900));
    p.answer(p.view().asks[0].id, true).unwrap();
    // Past the ask's own end, and past the watch's next look.
    std::thread::sleep(Duration::from_millis(1200));
    c.collect(&a["ticket"]);
}

#[test]
fn phones_allowed_together_stay_within_the_limit() {
    let rig = Rig::new();
    let phones: Vec<Value> = (1..MAX_PHONES).map(|n| json!({"id": n.to_string(), "name": "P", "hash": "00", "pairedAt": 1})).collect();
    std::fs::create_dir_all(&rig.dir).unwrap();
    std::fs::write(rig.store().path(), json!({"on": false, "phones": phones}).to_string()).unwrap();
    let p = rig.open();
    let c = Client::new(&p);
    for ip in ["192.168.1.7", "192.168.1.8"] {
        rig.from(ip, "192.168.1.20");
        assert_eq!(c.post("/pair/ask", json!({"name": "New"})).code, 200);
    }
    let asks = p.view().asks;
    p.answer(asks[0].id, true).unwrap();
    assert!(p.answer(asks[1].id, true).unwrap_err().contains("Remove one first"));
    p.answer(asks[1].id, false).unwrap();
}

#[test]
fn a_removal_that_could_not_be_written_still_stands() {
    use std::os::unix::fs::PermissionsExt;
    let rig = Rig::new();
    let p = rig.open();
    let mut c = Client::new(&p);
    c.pair(&p, "Lost phone");
    let mode = |m| std::fs::set_permissions(&rig.dir, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o500);
    assert!(p.remove(&p.view().phones[0].id).is_err());
    assert_eq!(c.get("/api/me").json()["paired"], false);
    mode(0o700);
    // The switch writes the file next, and must not bring the phone back.
    p.set_on(false).unwrap();
    p.set_on(true).unwrap();
    assert!(p.view().phones.is_empty());
    assert!(rig.store().load().unwrap().phones.is_empty());
}

/// A tmux server of the test's own, with one session the Mac shows.
struct Tmux {
    dir: std::path::PathBuf,
    t: Target,
}

impl Tmux {
    /// None on a machine without tmux.
    fn new(name: &str) -> Option<Tmux> {
        std::process::Command::new(tmux_bin()).arg("-V").output().ok()?;
        let dir = std::env::temp_dir().join(format!("seamux-fit-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let x = Tmux { t: Target { socket: dir.join("s.sock").to_string_lossy().into_owned(), session: "w".into() }, dir };
        x.run(&["-f", "/dev/null", "new-session", "-d", "-s", "w", "-x", "100", "-y", "30", "sh"]);
        Some(x)
    }
    fn run(&self, args: &[&str]) -> String {
        let o = std::process::Command::new(tmux_bin()).arg("-S").arg(&self.t.socket).args(args).env_remove("TMUX").output().unwrap();
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }
    /// Whether the window comes to be `cols` wide.
    fn width(&self, cols: u16) -> bool {
        let end = Instant::now() + Duration::from_secs(10);
        while Instant::now() < end {
            if window_size(&self.t).is_ok_and(|s| s.0 == cols) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        false
    }
    /// Whether the window comes to have nothing on it that would keep a size:
    /// it is given back in steps, the size first.
    fn free(&self) -> bool {
        let end = Instant::now() + Duration::from_secs(10);
        while Instant::now() < end {
            if self.run(&["show-options", "-w", "-t", "=w:"]).lines().all(|l| !l.starts_with("window-size") && !l.starts_with("@seamux_phone_fit")) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        false
    }
}

impl Drop for Tmux {
    fn drop(&mut self) {
        self.run(&["kill-server"]);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn a_phone_leaves_the_macs_width_until_it_asks_and_gives_it_back() {
    let Some(x) = Tmux::new("ask") else { return };
    let mac = Pty::attach(&x.t, 120, 40, true).unwrap();
    assert!(x.width(120), "the Mac's window");
    let mut phone = Pty::attach_guest(&x.t, 48, 30, false).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    phone.write(b"echo hi\r").unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(window_size(&x.t).unwrap().0, 120, "attaching and typing on the phone change nothing");
    let mut fit = Fit::new(&x.t, 48, 30).unwrap();
    assert!(x.width(48));
    // The Mac's own size changing does not take it away.
    mac.resize(130, 40).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(window_size(&x.t).unwrap().0, 48);
    fit.set(60, 30).unwrap();
    assert!(x.width(60), "the phone turned on its side");
    drop(fit);
    assert!(x.width(130) && x.free(), "off: the Mac's again, at the size it has now");
}

#[test]
fn the_width_comes_back_with_the_last_phone_and_when_the_mac_has_no_window_on_it() {
    let Some(x) = Tmux::new("last") else { return };
    let (a, b) = (Fit::new(&x.t, 48, 30).unwrap(), Fit::new(&x.t, 50, 30).unwrap());
    drop(a);
    assert_eq!(window_size(&x.t).unwrap().0, 50, "the other phone still has it");
    let mut c = Fit::new(&x.t, 70, 30).unwrap();
    drop(b);
    c.set(72, 30).unwrap();
    let d = Fit::new(&x.t, 40, 30).unwrap();
    c.set(72, 30).unwrap();
    assert_eq!(window_size(&x.t).unwrap().0, 40, "asking for the same again takes nothing from the newer one");
    drop(d);
    assert_eq!(window_size(&x.t).unwrap().0, 72, "the newer one gone, the older has what it asked for");
    drop(c);
    assert_eq!((window_size(&x.t).unwrap().0, x.free()), (100, true), "nobody shows it: the size it had");
    // An app that ended without giving it back: the next attach does.
    x.run(&["set-option", "-w", "-t", "=w:", "@seamux_phone_fit", "100x30"]);
    x.run(&["resize-window", "-t", "=w:", "-x", "48", "-y", "30"]);
    let _mac = Pty::attach(&x.t, 120, 40, true).unwrap();
    assert!(x.width(120) && x.free());
}

#[test]
fn a_phone_alone_on_a_terminal_leaves_its_width_and_gives_it_back() {
    let Some(x) = Tmux::new("alone") else { return };
    let mut phone = Pty::attach_phone(&x.t).unwrap();
    std::thread::sleep(Duration::from_millis(400));
    phone.write(b"echo hi\r").unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let (cols, rows, status) = window_size(&x.t).unwrap();
    assert_eq!((cols, rows), (100, 30), "no window on the Mac shows it, and opening it changes nothing");
    // Fitted and off again, in the app's order.
    let fit = Fit::new(&x.t, 48, 20).unwrap();
    phone.resize(48, 20 + status).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(fit.was(), (100, 30));
    phone.resize(100, 30 + status).unwrap();
    drop(fit);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(window_size(&x.t).unwrap(), (100, 30, status));
    assert!(x.free());
    // Fitted, and its client killed, as when the connection goes.
    let fit = Fit::new(&x.t, 48, 20).unwrap();
    phone.resize(48, 20 + status).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    phone.close();
    drop(fit);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(window_size(&x.t).unwrap(), (100, 30, status));
    assert!(x.free());
}

#[test]
fn the_width_comes_back_when_the_phones_connection_drops() {
    let Some(x) = Tmux::new("drop") else { return };
    let _mac = Pty::attach(&x.t, 120, 40, true).unwrap();
    assert!(x.width(120));
    let r = Rig::new();
    let p = r.open();
    let mut c = Client::new(&p);
    c.pair(&p, "Pixel 9");
    let (mut s, _) = c.socket(&c.origin());
    assert_eq!(hear_json(&mut s)["t"], "hello");
    *r.app.fit.lock().unwrap() = Some(Fit::new(&x.t, 48, 30).unwrap());
    assert!(x.width(48));
    drop(s);
    assert!(x.width(120) && x.free());
}
