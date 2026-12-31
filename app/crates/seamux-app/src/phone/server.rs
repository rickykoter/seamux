//! The phone app's HTTPS server: std::net and rustls, a thread for each
//! connection, as the share server is. The checks a request passes, in
//! order: the peer is on the local network (Inner::admit, before a byte is
//! read), the Host is this Mac's, a POST or a socket comes from this origin,
//! and then the phone's token. Without a token there is the page, its
//! static files, and the pairing calls. Everything else is refused. A paired
//! phone's socket carries the app's commands (ipc.rs).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use rustls::ServerConnection;
use serde_json::{json, Value};

use super::ipc::{self, Out, Wire};
use super::{Inner, Place, Verdict};
use crate::share::server::asset_name;
use crate::share::ws::{self, Message};

/// A request head larger than this is refused, and a body larger than that.
const MAX_HEAD: usize = 8 * 1024;
pub(crate) const MAX_BODY: usize = 4 * 1024;
/// How long one write may block before the peer loses its connection.
const WRITE_WAIT: Duration = Duration::from_secs(15);
/// A phone's socket that says nothing for this long, not even a pong to the
/// ping every 30 seconds, is gone.
const SILENT_FOR: Duration = Duration::from_secs(75);
/// The token's cookie. The __Host- prefix makes the browser hold it to this
/// host, over HTTPS only.
const COOKIE: &str = "__Host-regatta-phone";
/// The longest a browser keeps a cookie (400 days); each visit renews it.
const COOKIE_LIFE: u64 = 400 * 24 * 3600;

type OnConn = Arc<dyn Fn(TcpStream) + Send + Sync>;

/// A listening port and its accept loop.
pub(crate) struct Listener {
    id: u64,
    port: u16,
    stop: Arc<AtomicBool>,
    thread: JoinHandle<()>,
}

impl Listener {
    /// Listen on `port` on every IPv4 address: the Mac's address changes as
    /// it moves, and who may talk is decided for each connection. `take` runs
    /// on the accept thread, so it must hand the connection on.
    pub(crate) fn open(name: &str, port: u16, take: OnConn) -> Result<Listener, String> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let l = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).map_err(|e| match e.kind() {
            std::io::ErrorKind::AddrInUse => format!("Port {port} is used by another program, so the phone server could not start."),
            _ => format!("The phone server could not listen on port {port}: {e}"),
        })?;
        let port = l.local_addr().map_err(|e| e.to_string())?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let s = stop.clone();
        let thread = std::thread::Builder::new()
            .name(name.into())
            .spawn(move || {
                for c in l.incoming() {
                    if s.load(Ordering::SeqCst) {
                        return;
                    }
                    match c {
                        Ok(c) => take(c),
                        // Out of files, say: wait rather than spin.
                        Err(_) => std::thread::sleep(Duration::from_millis(100)),
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Listener { id: NEXT.fetch_add(1, Ordering::Relaxed), port, stop, thread })
    }

    pub(crate) fn port(&self) -> u16 {
        self.port
    }

    pub(crate) fn id(&self) -> u64 {
        self.id
    }

    /// Stop listening. When this returns the port is free.
    pub(crate) fn close(self) {
        self.stop.store(true, Ordering::SeqCst);
        // A connection of our own wakes the loop. Without one it wakes at the
        // next caller, whom it drops.
        if TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, self.port).into(), Duration::from_secs(1)).is_ok() {
            let _ = self.thread.join();
        }
    }
}

/// A socket whose reads end by a deadline, then after a silence.
pub(crate) struct Sock {
    sock: TcpStream,
    until: Option<Instant>,
}

impl Sock {
    pub(crate) fn new(sock: TcpStream, until: Instant) -> Sock {
        Sock { sock, until: Some(until) }
    }
}

impl Read for Sock {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let left = self.until.map_or(SILENT_FOR, |u| u.saturating_duration_since(Instant::now()));
        if left.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        self.sock.set_read_timeout(Some(left))?;
        self.sock.read(buf)
    }
}

/// One TLS connection that is read on one thread and written on others.
/// Records must reach the socket in the order rustls made them, so whoever
/// takes some out holds `out` until they are written. `out` is taken before
/// `conn`, never after; `conn` is never held across socket I/O.
pub(crate) struct Tls {
    sock: TcpStream,
    conn: Mutex<ServerConnection>,
    out: Mutex<()>,
}

impl Tls {
    /// Send what rustls has ready. The caller holds `out`.
    fn send_ready(&self) -> std::io::Result<()> {
        loop {
            let mut buf = Vec::new();
            {
                let mut c = self.conn.lock().unwrap();
                while c.wants_write() {
                    c.write_tls(&mut buf)?;
                }
            }
            if buf.is_empty() {
                return Ok(());
            }
            (&self.sock).write_all(&buf)?;
        }
    }

    /// What the reader owes the peer: the handshake, an alert, a key update.
    fn flush_reader(&self) -> std::io::Result<()> {
        if !self.conn.lock().unwrap().wants_write() {
            return Ok(());
        }
        let _out = self.out.lock().unwrap();
        self.send_ready()
    }

    fn close(&self) {
        let _out = self.out.lock().unwrap();
        self.conn.lock().unwrap().send_close_notify();
        let _ = self.send_ready();
        let _ = self.sock.shutdown(Shutdown::Write);
    }
}

pub(crate) struct TlsReader {
    tls: Arc<Tls>,
    raw: Sock,
}

impl Read for TlsReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        // Under rustls's limit on decrypted bytes waiting to be read, since
        // none are left when more is taken in.
        let mut raw = [0u8; 8 * 1024];
        loop {
            match self.tls.conn.lock().unwrap().reader().read(buf) {
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                r => return r,
            }
            self.tls.flush_reader()?;
            let n = self.raw.read(&mut raw)?;
            if n == 0 {
                return Ok(0);
            }
            let bad = {
                let mut c = self.tls.conn.lock().unwrap();
                let mut left = &raw[..n];
                let mut bad = None;
                while !left.is_empty() && bad.is_none() {
                    // 0 after the peer said goodbye: the rest is not TLS.
                    if c.read_tls(&mut left)? == 0 {
                        break;
                    }
                    bad = c.process_new_packets().err();
                }
                bad
            };
            self.tls.flush_reader()?;
            if let Some(e) = bad {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, e));
            }
        }
    }
}

pub(crate) struct TlsWriter(Arc<Tls>);

impl Write for TlsWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let _out = self.0.out.lock().unwrap();
        let n = self.0.conn.lock().unwrap().writer().write(buf)?;
        self.0.send_ready()?;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        let _out = self.0.out.lock().unwrap();
        self.0.send_ready()
    }
}

pub(crate) struct Request {
    pub(crate) method: String,
    pub(crate) path: String,
    /// What followed the ?, or "".
    pub(crate) query: String,
    headers: HashMap<String, String>,
    pub(crate) body: Vec<u8>,
}

impl Request {
    pub(crate) fn header(&self, k: &str) -> &str {
        self.headers.get(k).map(String::as_str).unwrap_or("")
    }
}

/// Read one request: its head, and the body its Content-Length gives (what
/// was read past the head, when it gives none).
pub(crate) fn read_request(r: &mut impl Read, max_body: usize) -> Option<Request> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    let mut more = |buf: &mut Vec<u8>| {
        let n = r.read(&mut chunk).ok().filter(|n| *n > 0)?;
        buf.extend_from_slice(&chunk[..n]);
        Some(())
    };
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > MAX_HEAD {
            return None;
        }
        more(&mut buf)?;
    };
    let mut body = buf.split_off(end + 4);
    let head = std::str::from_utf8(&buf[..end]).ok()?;
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, target) = (first.next()?.to_string(), first.next()?);
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let (path, query) = (path.to_string(), query.to_string());
    let headers: HashMap<String, String> = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
    if let Some(n) = headers.get("content-length") {
        let n: usize = n.parse().ok().filter(|n| *n <= max_body)?;
        while body.len() < n {
            more(&mut body)?;
        }
        body.truncate(n);
    }
    Some(Request { method, path, query, headers, body })
}

pub(crate) fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        206 => "Partial Content",
        302 => "Found",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        416 => "Range Not Satisfiable",
        429 => "Too Many Requests",
        502 => "Bad Gateway",
        _ => "Error",
    }
}

pub(crate) fn respond(w: &mut impl Write, code: u16, ctype: &str, body: &[u8], extra: &str) -> std::io::Result<()> {
    let mut out = format!(
        "HTTP/1.1 {code} {}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nCross-Origin-Resource-Policy: same-origin\r\n{extra}Connection: close\r\n\r\n",
        reason(code),
        body.len()
    )
    .into_bytes();
    out.extend_from_slice(body);
    w.write_all(&out)?;
    w.flush()
}

/// Answers one request: this port's `answer`, or the pages port's.
pub(crate) type Answering = fn(&Arc<Inner>, &Place, &Request, TlsReader, &mut TlsWriter) -> std::io::Result<()>;

/// A new connection, on the accept thread: taken in or dropped, then served
/// on a thread of its own.
pub(crate) fn accept(inner: &Arc<Inner>, sock: TcpStream, max_body: usize, answer: Answering) {
    let Some(place) = inner.admit(&sock) else { return };
    let inner = inner.clone();
    let _ = std::thread::Builder::new().name("phone-conn".into()).spawn(move || {
        let _ = serve(&inner, &place, sock, max_body, answer);
    });
}

fn serve(inner: &Arc<Inner>, place: &Place, sock: TcpStream, max_body: usize, answer: Answering) -> std::io::Result<()> {
    let Some(config) = inner.config() else { return Ok(()) };
    sock.set_nodelay(true)?;
    sock.set_write_timeout(Some(WRITE_WAIT))?;
    let conn = ServerConnection::new(config).map_err(std::io::Error::other)?;
    let raw = Sock::new(sock.try_clone()?, Instant::now() + inner.opts.hello_wait);
    let tls = Arc::new(Tls { sock, conn: Mutex::new(conn), out: Mutex::new(()) });
    let mut rd = TlsReader { tls: tls.clone(), raw };
    let mut w = TlsWriter(tls.clone());
    let r = match read_request(&mut rd, max_body) {
        Some(req) => answer(inner, place, &req, rd, &mut w),
        None => Ok(()),
    };
    tls.close();
    r
}

fn say(w: &mut impl Write, code: u16, v: Value) -> std::io::Result<()> {
    respond(w, code, "application/json", v.to_string().as_bytes(), "")
}

pub(crate) fn answer(inner: &Arc<Inner>, place: &Place, req: &Request, rd: TlsReader, w: &mut TlsWriter) -> std::io::Result<()> {
    let host = req.header("host");
    if !inner.own_host(host, inner.port()) {
        return respond(w, 403, "text/plain", b"unknown host", "");
    }
    // A page on another origin can send a POST or open a socket here with
    // the phone's cookie. The browser names that page, and it is refused.
    let ours = req.header("origin").eq_ignore_ascii_case(&format!("https://{host}"));
    if (req.method == "POST" || req.path == "/ws") && !ours {
        return respond(w, 403, "text/plain", b"wrong origin", "");
    }
    let token = cookie(req.header("cookie"));
    let phone = phone_of(place, req);
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/") => {
            let page = inner.opts.assets.as_ref().and_then(|a| a("phone.html")).map(|(b, _)| b).unwrap_or_else(|| PLACEHOLDER.into());
            let mut extra = page_headers(host, inner.pages_port());
            if let (Some(_), Some(t)) = (&phone, token) {
                extra.push_str(&set_cookie(t));
            }
            respond(w, 200, "text/html; charset=utf-8", &page, &extra)
        }
        ("GET", "/api/me") => say(w, 200, json!({"paired": phone.is_some(), "name": phone.as_ref().map(|p| p.name.as_str()).unwrap_or(""), "pairedAt": phone.as_ref().map(|p| p.paired_at), "pairing": inner.pairing()})),
        ("POST", "/pair/ask") => {
            let name = body(req)["name"].as_str().unwrap_or("").to_string();
            match inner.ask(&name, place.peer) {
                Ok((code, ticket)) => say(w, 200, json!({"code": code, "ticket": ticket, "waitS": inner.opts.ask_wait.as_secs()})),
                Err(why) => say(w, if why == "closed" { 409 } else { 429 }, json!({"error": why})),
            }
        }
        ("POST", "/pair/wait") => match inner.verdict(body(req)["ticket"].as_str().unwrap_or("")) {
            Ok(Verdict::Paired(t)) => respond(w, 200, "application/json", br#"{"state":"paired"}"#, &set_cookie(&t)),
            Ok(v) => say(w, 200, json!({"state": match v { Verdict::Waiting => "waiting", Verdict::Denied => "denied", _ => "gone" }})),
            Err(_) => say(w, 500, json!({"state": "failed"})),
        },
        // The page's code and styles. They are the same in every copy of
        // regatta and say nothing about this Mac.
        ("GET", p) if p.starts_with("/assets/") => match asset_name(p).and_then(|n| inner.opts.assets.as_ref().and_then(|a| a(&format!("assets/{n}")))) {
            Some((b, mime)) => respond(w, 200, &mime, &b, ""),
            None => respond(w, 404, "text/plain", b"not found", ""),
        },
        _ if phone.is_none() => respond(w, 401, "text/plain", b"not paired", ""),
        // A phone may leave by itself. Only the Mac takes another one off.
        ("POST", "/api/unpair") => match place.leave(&phone.expect("checked above").id) {
            Ok(()) => say(w, 200, json!({"ok": true})),
            Err(e) => say(w, 500, json!({"error": e})),
        },
        ("GET", "/ws") => socket(place, req, inner.pages_port(), rd, w),
        ("GET", _) => respond(w, 404, "text/plain", b"not found", ""),
        _ => respond(w, 405, "text/plain", b"not allowed", ""),
    }
}

fn body(req: &Request) -> Value {
    serde_json::from_slice(&req.body).unwrap_or(Value::Null)
}

/// The paired phone a request comes from.
pub(crate) fn phone_of(place: &Place, req: &Request) -> Option<super::store::Paired> {
    cookie(req.header("cookie")).and_then(|t| place.identify(t))
}

/// The phone's token among its cookies.
fn cookie(header: &str) -> Option<&str> {
    header.split(';').filter_map(|c| c.trim().split_once('=')).find(|(k, _)| *k == COOKIE).map(|(_, v)| v).filter(|v| !v.is_empty())
}

fn set_cookie(token: &str) -> String {
    format!("Set-Cookie: {COOKIE}={token}; Path=/; Max-Age={COOKIE_LIFE}; Secure; HttpOnly; SameSite=Strict\r\n")
}

/// Only the pages port's pages may be framed, and its pictures shown.
fn page_headers(host: &str, pages: u16) -> String {
    let pages = format!("https://{}:{pages}", host.rsplit_once(':').map_or(host, |(n, _)| n));
    format!(
        "Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: {pages}; media-src 'self' blob: {pages}; font-src 'self' data:; connect-src 'self' wss://{host}; frame-src {pages}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\nX-Frame-Options: DENY\r\n"
    )
}

/// Without the built page, / says what this is.
const PLACEHOLDER: &str = "<!doctype html><meta charset=utf-8><title>Regatta</title><p>Regatta on this Mac. This build has no phone page.</p>";

/// The paired phone's live socket.
fn socket(place: &Place, req: &Request, pages: u16, mut rd: TlsReader, w: &mut TlsWriter) -> std::io::Result<()> {
    let key = req.header("sec-websocket-key");
    if !req.header("upgrade").eq_ignore_ascii_case("websocket") || req.header("sec-websocket-version") != "13" || key.is_empty() {
        return respond(w, 400, "text/plain", b"expected a websocket", "");
    }
    w.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n", ws::accept_key(key)).as_bytes())?;
    let (link, tls) = (place.link(), w.0.clone());
    let out = link.clone();
    std::thread::Builder::new().name("phone-write".into()).spawn(move || drain(&tls, &out))?;
    link.send(Out::Text(json!({"t": "hello", "pages": pages}).to_string()));
    let _live = place.live(&link);
    // From here silence ends it, not the request's deadline.
    rd.raw.until = None;
    let mut rd = std::io::Cursor::new(req.body.clone()).chain(rd);
    let mut partial = None;
    loop {
        let goes_on = match ws::read_message_max(&mut rd, true, &mut partial, ipc::MAX_CALL) {
            // What a phone sent just before it was removed may still be here.
            Ok(_) if !place.paired() => false,
            Ok(Message::Text(t)) => ipc::take(&link, place.host(), &t),
            Ok(Message::Ping(p)) => link.send(Out::Pong(p)),
            Ok(Message::Close(_)) | Err(_) => false,
            Ok(_) => true,
        };
        if !goes_on {
            return Ok(());
        }
        place.looked();
    }
}

/// Write a phone's queue to its socket. A write that fails ends the
/// connection, which the reading side then sees.
fn drain(tls: &Arc<Tls>, link: &Wire) {
    let mut w = TlsWriter(tls.clone());
    while let Some(m) = link.next() {
        let sent = match m {
            Out::Text(s) => ws::write_frame(&mut w, ws::OP_TEXT, s.as_bytes(), None),
            Out::Bytes(b) => ws::write_frame(&mut w, ws::OP_BINARY, &b, None),
            Out::Ping => ws::write_frame(&mut w, ws::OP_PING, b"", None),
            Out::Pong(p) => ws::write_frame(&mut w, ws::OP_PONG, &p, None),
        };
        if sent.is_err() {
            break;
        }
    }
    link.close();
    let _ = tls.sock.shutdown(Shutdown::Both);
}
