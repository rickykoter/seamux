//! The pages port (plan phone-access, ADR 0163): what a phone's framed page
//! can reach, what it can't, and that an action is passed on once.

mod phone_client;

use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use phone_client::{soon, Client};
use seamux_app::phone::cert::{MemoryBox, Names};
use seamux_app::phone::pages::{Kept, Local, PageHost};
use seamux_app::phone::store::Store;
use seamux_app::phone::{Options, Phone};
use serde_json::json;

const NAME: &str = "studio.local";
const ROOM: &str = "0123456789ab";

/// A page server: it notes each request whole, and answers by its path.
#[derive(Clone)]
struct Fake {
    port: u16,
    got: Arc<Mutex<Vec<String>>>,
}

impl Fake {
    fn new() -> Fake {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Fake { port: l.local_addr().unwrap().port(), got: Arc::default() };
        let got = f.got.clone();
        std::thread::spawn(move || {
            for c in l.incoming() {
                let (mut c, got) = (c.unwrap(), got.clone());
                std::thread::spawn(move || {
                    let mut raw = Vec::new();
                    let mut b = [0u8; 4096];
                    loop {
                        let n = c.read(&mut b).unwrap_or(0);
                        raw.extend_from_slice(&b[..n]);
                        let t = String::from_utf8_lossy(&raw).into_owned();
                        let Some((head, body)) = t.split_once("\r\n\r\n") else {
                            if n == 0 {
                                return;
                            }
                            continue;
                        };
                        let want = head.lines().find_map(|l| l.strip_prefix("Content-Length: ")).map_or(0, |n| n.parse().unwrap());
                        if body.len() >= want || n == 0 {
                            got.lock().unwrap().push(t.clone());
                            break;
                        }
                    }
                    let t = String::from_utf8_lossy(&raw).into_owned();
                    let path = t.split(' ').nth(1).unwrap_or("");
                    if path.starts_with("/inc") && path.contains("n=9") {
                        // It acted, and died before it could say so.
                        return;
                    }
                    if path.contains("/events") {
                        let _ = c.write_all(b"HTTP/1.0 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: one\n\n");
                        // Open until the phone leaves.
                        while c.write_all(b": ping\n\n").is_ok() {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        got.lock().unwrap().push("the stream ended".into());
                        return;
                    }
                    if path.contains("video") {
                        let _ = c.write_all(b"HTTP/1.0 206 Partial Content\r\nContent-Type: video/webm\r\nContent-Range: bytes 0-3/10\r\nAccept-Ranges: bytes\r\n\r\nWEBM");
                        return;
                    }
                    let _ = c.write_all(b"HTTP/1.0 200 OK\r\nContent-Type: text/html\r\nX-Frame-Options: SAMEORIGIN\r\nContent-Security-Policy: frame-ancestors 'self' tauri:\r\nContent-Security-Policy: default-src 'self'; frame-ancestors 'none'\r\nSet-Cookie: a=b\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 9\r\n\r\n<p>it</p>");
                });
            }
        });
        f
    }
    fn got(&self) -> Vec<String> {
        self.got.lock().unwrap().clone()
    }
}

struct Mac {
    crew: Fake,
    charts: Fake,
    kept: Mutex<Vec<(Kept, String, Option<String>)>>,
    down: Mutex<bool>,
}

impl PageHost for Mac {
    fn crew(&self) -> Result<u16, String> {
        if *self.down.lock().unwrap() { Err("The page server on your Mac is not running.".into()) } else { Ok(self.crew.port) }
    }
    fn charts(&self, room: &str) -> Result<u16, String> {
        assert!(room.is_empty() || room == ROOM);
        Ok(self.charts.port)
    }
    fn kept(&self, kind: Kept, path: &str, range: Option<&str>) -> Local {
        self.kept.lock().unwrap().push((kind, path.into(), range.map(String::from)));
        Local { code: if range.is_some() { 206 } else { 200 }, headers: vec![("content-type".into(), if kind == Kept::Media { "image/svg+xml" } else { "text/html" }.into()), ("access-control-allow-origin".into(), "*".into())], body: b"kept".to_vec() }
    }
}

struct Rig {
    dir: std::path::PathBuf,
    mac: Arc<Mac>,
    p: Phone,
}

impl Rig {
    fn new() -> Rig {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("seamux-pages-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let mac = Arc::new(Mac { crew: Fake::new(), charts: Fake::new(), kept: Mutex::default(), down: Mutex::default() });
        let mut o = Options::new(Store::at(dir.join("phone.json")), Arc::new(MemoryBox::default()));
        let addr = Ipv4Addr::new(192, 168, 1, 20);
        o.names = Arc::new(move || Names { local: NAME.into(), addrs: vec![addr] });
        o.ends = Arc::new(move |_| Some(("192.168.1.7".parse().unwrap(), addr.into())));
        (o.port, o.pages_port, o.setup_port) = (0, 0, 0);
        o.pages = Some(mac.clone());
        let p = Phone::new(o);
        p.set_on(true).unwrap();
        assert_eq!(p.view().status, "on", "{}", p.view().message);
        p.setup(true);
        Rig { dir, mac, p }
    }
    /// A paired phone, and the same phone at the pages port.
    fn paired(&self) -> (Client, Client) {
        let mut app = Client::new(&self.p);
        app.pair(&self.p, "Pixel 9");
        let pages = Client { config: app.config.clone(), port: self.p.pages_port(), cookie: app.cookie.clone(), name: app.name.clone() };
        (app, pages)
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn a_page_comes_through_with_the_macs_own_host_and_the_phones_frame_rule() {
    let rig = Rig::new();
    let (app, pages) = rig.paired();
    let r = pages.get("/plan/coupons?x=1&y=a%20b");
    assert_eq!((r.code, r.body.as_str()), (200, "<p>it</p>"));
    assert!(r.head.contains(&format!("frame-ancestors 'self' https://{NAME}:{}\r\n", app.port)), "{}", r.head);
    let low = r.head.to_lowercase();
    assert!(low.matches("frame-ancestors").count() == 1 && low.contains("default-src 'self'\r\n"), "{}", r.head);
    for gone in ["x-frame-options", "set-cookie", "access-control-allow-origin"] {
        assert!(!low.contains(gone), "{gone}: {}", r.head);
    }
    let got = rig.mac.crew.got();
    assert_eq!(got.len(), 1);
    assert!(got[0].starts_with("GET /plan/coupons?x=1&y=a%20b HTTP/1.0\r\n") && got[0].contains(&format!("Host: 127.0.0.1:{}\r\n", rig.mac.crew.port)), "{}", got[0]);
    assert!(!got[0].to_lowercase().contains("cookie"), "the phone's token goes no further: {}", got[0]);
    assert_eq!(pages.get(&format!("/room/{ROOM}/")).code, 200);
    assert_eq!(rig.mac.charts.got().len(), 1, "a chart room comes from chartroom's server");
    // The app's page may frame this port, and no other.
    let page = app.get("/").head;
    assert!(page.contains(&format!("frame-src https://{NAME}:{};", pages.port)), "{page}");
}

#[test]
fn unlisted_paths_other_hosts_and_unpaired_phones_are_refused() {
    let rig = Rig::new();
    let (app, mut pages) = rig.paired();
    for path in ["/", "/health", "/do?a=jump", "/board", "/usage", "/artifacts/open", "/scenarios/coupons", "/plan/../do", "/plan/%2e%2e/do", "/room/x/", "/api/me", "/assets/phone-1.js", "/ws"] {
        assert_eq!(pages.get(path).code, 404, "{path}");
    }
    for path in ["/plan/coupons", "/do", "/pair/ask", "/artifacts/publish"] {
        assert_eq!(pages.post(path, json!({})).code, 404, "{path}");
    }
    let host = format!("{NAME}:{}", pages.port);
    assert_eq!(pages.send("PUT", "/review/r1", &host, &pages.origin(), "").unwrap().code, 405);
    for h in [format!("evil.example:{}", pages.port), format!("{NAME}:{}", app.port), format!("127.0.0.1:{}", rig.mac.crew.port)] {
        assert_eq!(pages.send("GET", "/plan/coupons", &h, "", "").unwrap().code, 403, "{h}");
    }
    // What opens on the Mac says so, and nothing is asked of it.
    assert_eq!(pages.get("/open?path=/etc/hosts").json()["ok"], false);
    assert_eq!(pages.post("/runs/s1/open", json!({})).json()["ok"], false);
    for cookie in ["", "__Host-regatta-phone=guess"] {
        let mut other = Client { config: pages.config.clone(), port: pages.port, cookie: cookie.into(), name: pages.name.clone() };
        assert_eq!(other.get("/plan/coupons").code, 401);
        assert_eq!(other.get("/media/1").code, 401);
        assert_eq!(other.post("/review/r1", json!({})).code, 401);
        other.port = app.port;
        assert_eq!(other.get("/plan/coupons").code, 401);
    }
    assert_eq!(app.get("/plan/coupons").code, 404, "the app's own port serves no pages");
    assert!(rig.mac.crew.got().is_empty() && rig.mac.charts.got().is_empty() && rig.mac.kept.lock().unwrap().is_empty(), "none of it reached a page server");
    let id = rig.p.view().phones[0].id.clone();
    rig.p.remove(&id).unwrap();
    assert_eq!(pages.get("/plan/coupons").code, 401, "nor does a removed phone's");
    pages.cookie.clear();
    rig.p.set_on(false).unwrap();
    assert!(phone_client::tcp(pages.port).is_err(), "off closes this port too");
}

#[test]
fn a_page_cannot_open_the_command_socket_or_act_as_the_app() {
    let rig = Rig::new();
    let (app, pages) = rig.paired();
    // A script in a framed page: the browser sends the phone's cookie, and
    // names the page's origin.
    assert!(app.socket(&pages.origin()).1.contains("403"));
    assert!(app.socket("null").1.contains("403"), "nor a sandboxed one");
    let host = format!("{NAME}:{}", app.port);
    assert_eq!(app.send("POST", "/pair/ask", &host, &pages.origin(), "{}").unwrap().code, 403);
    assert!(app.socket(&app.origin()).1.contains("101"));
    // And the other way: only this port's own pages act here.
    let host = format!("{NAME}:{}", pages.port);
    for origin in [app.origin(), "null".into(), String::new(), "https://evil.example".into()] {
        assert_eq!(pages.send("POST", "/review/r1", &host, &origin, "{}").unwrap().code, 403, "{origin}");
    }
    assert!(rig.mac.crew.got().is_empty());
}

#[test]
fn a_posted_go_arrives_once() {
    let rig = Rig::new();
    let (_, pages) = rig.paired();
    assert_eq!(pages.get("/inc?t=tok&slug=coupons&n=1&a=go").code, 200);
    let body = json!({"t": "tok", "op": "comment", "text": "x".repeat(20_000)});
    assert_eq!(pages.post("/review/r1", body.clone()).code, 200);
    assert_eq!(pages.post(&format!("/room/{ROOM}/api/op"), json!({"t": "tok"})).code, 200);
    let got = rig.mac.crew.got();
    assert_eq!(got.len(), 2, "each once");
    assert!(got[1].contains(&format!("Origin: http://127.0.0.1:{}\r\n", rig.mac.crew.port)) && got[1].ends_with(&body.to_string()));
    assert_eq!(rig.mac.charts.got().len(), 1);
    // The page server went away before it answered: it may have acted, so the
    // request is not sent again, and the page is told.
    let r = pages.get("/inc?t=tok&slug=coupons&n=9&a=go");
    assert!(r.code == 502 && r.body.contains("did not answer"), "{} {}", r.code, r.body);
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(rig.mac.crew.got().len(), 3);
    // Another site's link to an action: the browser says where it came from.
    let mut s = pages.tls();
    write!(s, "GET /inc?n=1 HTTP/1.1\r\nHost: {NAME}:{}\r\nCookie: {}\r\nSec-Fetch-Site: same-site\r\n\r\n", pages.port, pages.cookie).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    assert!(out.starts_with("HTTP/1.1 403"), "{out}");
    assert_eq!(rig.mac.crew.got().len(), 3);
    *rig.mac.down.lock().unwrap() = true;
    let r = pages.get("/plan/coupons");
    assert!(r.code == 502 && r.body.contains("not running"));
}

#[test]
fn events_come_as_they_happen_and_end_with_the_phone() {
    let rig = Rig::new();
    let (_, pages) = rig.paired();
    let mut s = pages.tls();
    write!(s, "GET /run/s1/r1/events?t=tok HTTP/1.1\r\nHost: {NAME}:{}\r\nCookie: {}\r\n\r\n", pages.port, pages.cookie).unwrap();
    let (mut text, mut b) = (String::new(), [0u8; 512]);
    while !text.contains("data: one") {
        let n = s.read(&mut b).unwrap();
        assert!(n > 0, "{text}");
        text.push_str(&String::from_utf8_lossy(&b[..n]));
    }
    let id = rig.p.view().phones[0].id.clone();
    rig.p.remove(&id).unwrap();
    soon("removing the phone ends its stream", || rig.mac.crew.got().iter().any(|g| g == "the stream ended"));
}

#[test]
fn files_the_app_keeps_come_in_ranges_and_as_no_page_of_this_origin() {
    let rig = Rig::new();
    let (_, pages) = rig.paired();
    let ranged = |path: &str, range: &str| {
        let mut s = pages.tls();
        write!(s, "GET {path} HTTP/1.1\r\nHost: {NAME}:{}\r\nCookie: {}\r\nRange: {range}\r\n\r\n", pages.port, pages.cookie).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    };
    let v = ranged("/plan-evidence/coupons/video", "bytes=0-3");
    assert!(v.starts_with("HTTP/1.1 206") && v.contains("bytes 0-3/10") && v.ends_with("WEBM"), "{v}");
    assert!(rig.mac.crew.got()[0].contains("Range: bytes=0-3\r\n"));
    assert!(ranged("/media/12", "bytes=0-").starts_with("HTTP/1.1 206"));
    ranged("/kept/7", "bytes=0-1,4-5");
    let visual = pages.get("/visual/0123456789abcdef.chart");
    assert!(visual.body == "kept" && visual.head.contains("sandbox allow-scripts\r\n") && !visual.head.contains("allow-same-origin") && !visual.head.to_lowercase().contains("access-control"), "{}", visual.head);
    assert!(pages.get("/kept/7").head.contains("Content-Security-Policy: sandbox allow-scripts\r\n"), "a kept HTML page too");
    assert!(pages.get("/media/12").head.contains("Content-Security-Policy: sandbox; default-src 'none'"));
    let kept = rig.mac.kept.lock().unwrap();
    assert_eq!(kept[0], (Kept::Media, "12".into(), Some("bytes=0-".into())));
    assert_eq!(kept[1], (Kept::File, "7".into(), None), "only a single range is passed on");
    assert_eq!(kept[2], (Kept::Visual, "0123456789abcdef.chart".into(), None));
}
