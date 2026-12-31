//! The pages regatta frames, on a port of their own (ADR 0165): plans,
//! reviews, asks, agents and runs from the crew server, chart rooms from
//! chartroom's, and what the app itself keeps (a local picture or video, a
//! workspace's kept file, a chat's visual).
//!
//! Another port is another origin to the browser, so a page here cannot open
//! the phone's command socket or read the app's page. The phone's cookie goes
//! to both ports, and nothing here answers without it.
//!
//! Only the paths `route` names are passed on. The page servers answer their
//! own loopback Host and Origin alone, so both are rewritten, and only after
//! this port has checked the phone's. A request is passed on once: one that
//! got no answer may have acted, and is never sent again.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpStream};
use std::sync::Arc;
use std::time::Duration;

use super::server::{phone_of, reason, respond, Request, TlsReader, TlsWriter};
use super::{Inner, Place};

/// A review comment is the largest body: the page servers' own limit.
pub(crate) const MAX_BODY: usize = 64 * 1024;
/// A plan's proof can take minutes; an event stream pings more often.
const ANSWER_WAIT: Duration = Duration::from_secs(330);
/// A page server's head is far smaller.
const MAX_HEAD: u64 = 32 * 1024;

/// Something the app itself serves.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kept {
    /// A picture or video `link_media` gave a token for.
    Media,
    /// A workspace's file, by its row in the Wake.
    File,
    /// A chat's visual, or one pane of a chart.
    Visual,
}

/// An answer of the app's.
pub struct Local {
    pub code: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// The app, as the pages port needs it.
pub trait PageHost: Send + Sync {
    /// The crew server's port, started when it isn't running.
    fn crew(&self) -> Result<u16, String>;
    /// The port of chartroom's server, started in room `room`'s repo when
    /// it isn't running.
    fn charts(&self, room: &str) -> Result<u16, String>;
    /// `path` is what follows /media/, /kept/ or /visual/.
    fn kept(&self, kind: Kept, path: &str, range: Option<&str>) -> Local;
}

#[derive(Debug, PartialEq)]
enum To<'a> {
    Crew,
    Charts(&'a str),
    Kept(Kept, &'a str),
    /// It opens an editor, a browser or Finder, which only the Mac has.
    OnMac,
}

/// Pages, and the data and actions their scripts ask for.
const CREW_GET: &[&str] = &[
    "/usage", "/plan-stamp", "/plan-raised", "/mermaid.min.js", "/answer", "/inc", "/check/run", "/check/answer", "/check/evidence", "/check/proof",
];
const CREW_UNDER: &[&str] = &["/plan/", "/plan-evidence/", "/ask/", "/review/", "/agent/", "/run/", "/runs/"];
/// GETs that change something. Each carries its page's token too.
const ACTS: &[&str] = &["/answer", "/inc", "/check/run", "/check/answer", "/check/proof"];

fn room_ok(id: &str) -> bool {
    id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// A path as a page here writes one. No server gets the chance to read it as
/// another: no dot segments, however spelled, and no empty ones.
fn plain(path: &str) -> bool {
    let low = path.to_ascii_lowercase();
    path.starts_with('/')
        && path.bytes().all(|b| b.is_ascii_graphic() && !matches!(b, b'\\' | b'#' | b'?'))
        && !["%2f", "%5c", "%00", "//"].iter().any(|x| low.contains(x))
        && !low.replace("%2e", ".").split('/').any(|s| s == "." || s == "..")
}

fn route<'a>(method: &str, path: &'a str) -> Option<To<'a>> {
    if !plain(path) {
        return None;
    }
    let room = path.strip_prefix("/room/").and_then(|r| r.split_once('/')).filter(|(id, _)| room_ok(id));
    match method {
        "GET" => {
            if path == "/open" {
                return Some(To::OnMac);
            }
            if CREW_GET.contains(&path) || CREW_UNDER.iter().any(|p| path.len() > p.len() && path.starts_with(p)) {
                return Some(To::Crew);
            }
            if let Some((id, _)) = room {
                return Some(To::Charts(id));
            }
            // The studio's styles and code, the same for every room.
            if path == "/static/studio.css" || path == "/static/studio.js" {
                return Some(To::Charts(""));
            }
            [("/media/", Kept::Media), ("/kept/", Kept::File), ("/visual/", Kept::Visual)]
                .into_iter()
                .find_map(|(p, k)| path.strip_prefix(p).filter(|r| !r.is_empty()).map(|r| To::Kept(k, r)))
        }
        "POST" => match room {
            Some((id, "api/op")) => Some(To::Charts(id)),
            _ if path.starts_with("/runs/") && path.ends_with("/open") => Some(To::OnMac),
            _ if path.len() > "/review/".len() && path.starts_with("/review/") => Some(To::Crew),
            _ => None,
        },
        _ => None,
    }
}

/// One byte range, digits only: a video's player asks for its parts.
fn range(req: &Request) -> Option<&str> {
    let r = req.header("range");
    let (a, b) = r.strip_prefix("bytes=")?.split_once('-')?;
    (r.len() <= 64 && !(a.is_empty() && b.is_empty()) && a.bytes().chain(b.bytes()).all(|c| c.is_ascii_digit())).then_some(r)
}

pub(crate) fn answer(inner: &Arc<Inner>, place: &Place, req: &Request, _rd: TlsReader, w: &mut TlsWriter) -> std::io::Result<()> {
    let host = req.header("host");
    if !inner.own_host(host, inner.pages_port()) {
        return respond(w, 403, "text/plain", b"unknown host", "");
    }
    if phone_of(place, req).is_none() {
        return respond(w, 401, "text/plain", b"not paired", "");
    }
    let ours = req.header("origin").eq_ignore_ascii_case(&format!("https://{host}"));
    let site = req.header("sec-fetch-site");
    // A page of this port acts here, and no other: not even the app's own,
    // which has its commands, nor a link to an action.
    if (req.method == "POST" && !ours) || (ACTS.contains(&req.path.as_str()) && !matches!(site, "" | "same-origin")) {
        return respond(w, 403, "text/plain", b"wrong origin", "");
    }
    let to = match route(&req.method, &req.path) {
        Some(t) => t,
        None if !matches!(req.method.as_str(), "GET" | "POST") => return respond(w, 405, "text/plain", b"not allowed", ""),
        None => return respond(w, 404, "text/plain", b"This page is only on your Mac.", ""),
    };
    let Some(pages) = &inner.opts.pages else { return respond(w, 404, "text/plain", b"not found", "") };
    let own = framing(host, inner.port());
    let port = match to {
        To::OnMac => return respond(w, 200, "application/json", br#"{"ok":false,"detail":"That opens on your Mac only.","error":"That opens on your Mac only."}"#, ""),
        To::Kept(kind, path) => {
            let l = pages.kept(kind, path, range(req));
            // These are files and pages from anywhere, a session's own HTML
            // included. Sandboxed, one opened by itself is still no page of
            // this origin, and can't read a plan's token.
            let html = l.headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("content-type") && v.starts_with("text/html"));
            let sandbox = if html { "sandbox allow-scripts" } else { "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'" };
            let mut head = head(l.code, l.headers.iter().map(|(k, v)| (k.as_str(), v.as_str())), &own);
            head.push_str(&format!("Content-Security-Policy: {sandbox}\r\nContent-Length: {}\r\n\r\n", l.body.len()));
            w.write_all(head.as_bytes())?;
            w.write_all(&l.body)?;
            return w.flush();
        }
        To::Crew => pages.crew(),
        To::Charts(room) => pages.charts(room),
    };
    match port.and_then(|p| ask(p, req).map_err(|e| format!("The page's server on your Mac did not answer: {e}"))) {
        Ok((code, headers, body)) => pass_on(code, &headers, body, &own, w),
        Err(why) => respond(w, 502, "text/plain; charset=utf-8", why.as_bytes(), ""),
    }
}

/// Send `req` to the page server on `port`, once: its status, its headers,
/// and its body as it comes.
fn ask(port: u16, req: &Request) -> std::io::Result<(u16, Vec<(String, String)>, impl Read)> {
    let mut s = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), Duration::from_secs(2))?;
    s.set_read_timeout(Some(ANSWER_WAIT))?;
    s.set_write_timeout(Some(Duration::from_secs(10)))?;
    let query = if req.query.is_empty() { String::new() } else { format!("?{}", req.query) };
    let mut head = format!("{} {}{query} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n", req.method, req.path);
    if let Some(r) = range(req) {
        head.push_str(&format!("Range: {r}\r\n"));
    }
    if req.method == "POST" {
        head.push_str(&format!("Origin: http://127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n", req.body.len()));
    }
    head.push_str("\r\n");
    s.write_all(head.as_bytes())?;
    s.write_all(&req.body)?;
    let bad = |why| std::io::Error::new(std::io::ErrorKind::InvalidData, why);
    // Byte by byte to the head's end, and no further: the rest is the body.
    let mut r = std::io::BufReader::new(s);
    let mut raw = Vec::new();
    while !raw.ends_with(b"\r\n\r\n") {
        if raw.len() as u64 >= MAX_HEAD || r.by_ref().take(1).read_to_end(&mut raw)? == 0 {
            return Err(bad("it closed without one"));
        }
    }
    let text = String::from_utf8_lossy(&raw);
    let mut lines = text.split("\r\n");
    let code = lines.next().and_then(|l| l.split(' ').nth(1)).and_then(|c| c.parse().ok()).ok_or_else(|| bad("its answer was not HTTP"))?;
    let headers = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
    Ok((code, headers, r))
}

fn pass_on(code: u16, headers: &[(String, String)], mut body: impl Read, own: &str, w: &mut TlsWriter) -> std::io::Result<()> {
    let mut head = head(code, headers.iter().map(|(k, v)| (k.as_str(), v.as_str())), own);
    if let Some((_, n)) = headers.iter().find(|(k, _)| k == "content-length") {
        head.push_str(&format!("Content-Length: {n}\r\n"));
    }
    head.push_str("\r\n");
    w.write_all(head.as_bytes())?;
    // As it comes: a run's events are read while the run goes on.
    let mut buf = [0u8; 16 * 1024];
    loop {
        match body.read(&mut buf) {
            Ok(0) => return w.flush(),
            Ok(n) => w.write_all(&buf[..n])?,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
}

/// Who may frame a page here: another of these, and the phone's app.
fn framing(host: &str, app: u16) -> String {
    let name = host.rsplit_once(':').map_or(host, |(n, _)| n);
    format!("frame-ancestors 'self' https://{name}:{app}")
}

/// An answer's head, up to what the caller adds: the headers worth keeping,
/// and this port's own in place of the server's rule on framing.
fn head<'a>(code: u16, headers: impl Iterator<Item = (&'a str, &'a str)>, own: &str) -> String {
    let mut out = format!(
        "HTTP/1.1 {code} {}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nCross-Origin-Resource-Policy: same-site\r\nContent-Security-Policy: {own}\r\nConnection: close\r\nCache-Control: no-store\r\n",
        reason(code)
    );
    for (k, v) in headers {
        match k.to_ascii_lowercase().as_str() {
            "content-type" | "content-range" | "accept-ranges" => out.push_str(&format!("{k}: {v}\r\n")),
            // Another page of the same server: its path is the same here.
            "location" if v.starts_with('/') && !v.starts_with("//") => out.push_str(&format!("{k}: {v}\r\n")),
            "content-security-policy" => {
                let kept: Vec<&str> = v.split(';').map(str::trim).filter(|d| !d.is_empty() && !d.to_ascii_lowercase().starts_with("frame-ancestors")).collect();
                if !kept.is_empty() {
                    out.push_str(&format!("{k}: {}\r\n", kept.join("; ")));
                }
            }
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_named_paths_have_somewhere_to_go() {
        for p in ["/plan/coupons", "/plan/coupons.review.html", "/plan-stamp", "/inc", "/ask/a1", "/review/r1", "/review/r1.json", "/agent/s/a", "/run/s/r/events", "/runs/s"] {
            assert_eq!(route("GET", p), Some(To::Crew), "{p}");
        }
        assert_eq!(route("GET", "/room/0123456789ab/"), Some(To::Charts("0123456789ab")));
        assert_eq!(route("POST", "/room/0123456789ab/api/op"), Some(To::Charts("0123456789ab")));
        assert_eq!(route("GET", "/static/studio.js"), Some(To::Charts("")));
        assert_eq!(route("GET", "/visual/chart/0123456789ab/c/1/a"), Some(To::Kept(Kept::Visual, "chart/0123456789ab/c/1/a")));
        assert_eq!(route("POST", "/review/r1"), Some(To::Crew));
        assert_eq!(route("GET", "/open"), Some(To::OnMac));
        assert_eq!(route("POST", "/runs/s/open"), Some(To::OnMac));
        for p in [
            "/", "/plan/", "/health", "/do", "/board", "/board/events", "/usage/x", "/artifacts", "/artifacts/open", "/scenarios/x", "/scenarios-edit/x", "/static/x.js",
            "/room/0123456789AB/", "/room/short/", "/room/0123456789ab", "/media/", "/plan/../do", "/plan/%2e%2E/do", "/plan/.%2e/do", "/plan/..%2fdo", "/plan//do", "/plan/a\\b", "plan/x",
        ] {
            assert_eq!(route("GET", p), None, "{p}");
        }
        for p in ["/plan/x", "/inc", "/do", "/artifacts/publish", "/room/0123456789ab/api/state", "/visual/x"] {
            assert_eq!(route("POST", p), None, "{p}");
        }
        assert_eq!(route("PUT", "/review/r1"), None);
    }

    #[test]
    fn a_pages_own_rules_stay_and_who_may_frame_it_is_replaced() {
        let had = [("Content-Security-Policy", "sandbox allow-scripts; Frame-Ancestors 'none'"), ("content-security-policy", "frame-ancestors *"), ("X-Frame-Options", "DENY"), ("Set-Cookie", "a=b"), ("Location", "https://elsewhere.example/")];
        let h = head(200, had.into_iter(), &framing("mac.local:7444", 7443));
        assert!(h.contains("frame-ancestors 'self' https://mac.local:7443\r\n") && h.contains(": sandbox allow-scripts\r\n"), "{h}");
        assert_eq!(h.to_lowercase().matches("frame-ancestors").count(), 1);
        assert!(!h.contains("DENY") && !h.contains("a=b") && !h.contains("elsewhere"), "{h}");
    }
}
