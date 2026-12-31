//! A phone's browser, for tests: TLS that trusts what the setup page hands
//! out, the pairing calls and the live socket. The phone server's tests use
//! it, and the bridge's, on the app's own start (lesson L30).
#![allow(dead_code)]

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use seamux_app::phone::Phone;
use seamux_app::share::ws::{self, Message};
use serde_json::{json, Value};

/// The Mac's .local name, from the address phones open.
fn name_of(p: &Phone) -> String {
    p.view().url.trim_start_matches("https://").split(':').next().unwrap().to_string()
}

pub fn tcp(port: u16) -> std::io::Result<TcpStream> {
    let s = TcpStream::connect(("127.0.0.1", port))?;
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    Ok(s)
}

pub type Tls = StreamOwned<ClientConnection, TcpStream>;

/// The certificate, as a phone downloads it from the setup page.
pub fn certificate(p: &Phone) -> Vec<u8> {
    let port = p.ports().1.expect("the setup page listens");
    let mut s = tcp(port).unwrap();
    write!(s, "GET /regatta.crt HTTP/1.1\r\nHost: {}:{port}\r\n\r\n", name_of(p)).unwrap();
    let mut b = Vec::new();
    s.read_to_end(&mut b).unwrap();
    let at = b.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    assert!(b.starts_with(b"HTTP/1.1 200"));
    b[at + 4..].to_vec()
}

/// A phone: what it trusts, its cookie, and where it connects.
pub struct Client {
    pub config: Arc<ClientConfig>,
    pub port: u16,
    pub cookie: String,
    pub name: String,
}

pub struct Reply {
    pub code: u16,
    pub head: String,
    pub body: String,
}

impl Reply {
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|e| panic!("{e}: {}", self.body))
    }
}

impl Client {
    pub fn new(p: &Phone) -> Client {
        Client::trusting(certificate(p), p.ports().0.unwrap(), &name_of(p))
    }
    pub fn trusting(cert: Vec<u8>, port: u16, name: &str) -> Client {
        let mut roots = RootCertStore::empty();
        roots.add(CertificateDer::from(cert)).unwrap();
        let config = ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        Client { config: Arc::new(config), port, cookie: String::new(), name: name.into() }
    }
    pub fn tls(&self) -> Tls {
        StreamOwned::new(ClientConnection::new(self.config.clone(), ServerName::try_from(self.name.clone()).unwrap()).unwrap(), tcp(self.port).unwrap())
    }
    pub fn origin(&self) -> String {
        format!("https://{}:{}", self.name, self.port)
    }
    pub fn send(&self, method: &str, path: &str, host: &str, origin: &str, body: &str) -> std::io::Result<Reply> {
        let mut s = self.tls();
        let origin = if origin.is_empty() { String::new() } else { format!("Origin: {origin}\r\n") };
        write!(s, "{method} {path} HTTP/1.1\r\nHost: {host}\r\n{origin}Cookie: other=1; {}\r\nContent-Length: {}\r\n\r\n{body}", self.cookie, body.len())?;
        let mut all = Vec::new();
        s.read_to_end(&mut all)?;
        let text = String::from_utf8_lossy(&all).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").ok_or(std::io::ErrorKind::UnexpectedEof)?;
        Ok(Reply { code: head[9..12].parse().unwrap(), head: head.into(), body: body.into() })
    }
    pub fn get(&self, path: &str) -> Reply {
        self.send("GET", path, &format!("{}:{}", self.name, self.port), "", "").unwrap()
    }
    pub fn post(&self, path: &str, body: Value) -> Reply {
        self.send("POST", path, &format!("{}:{}", self.name, self.port), &self.origin(), &body.to_string()).unwrap()
    }
    /// Open the live socket with `origin`, and return it with the status line.
    pub fn socket(&self, origin: &str) -> (Tls, String) {
        let mut s = self.tls();
        write!(
            s,
            "GET /ws HTTP/1.1\r\nHost: {}:{}\r\nOrigin: {origin}\r\nCookie: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            self.name, self.port, self.cookie
        )
        .unwrap();
        let mut head = Vec::new();
        let mut b = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            if s.read(&mut b).unwrap_or(0) == 0 {
                break;
            }
            head.push(b[0]);
        }
        let head = String::from_utf8_lossy(&head);
        let status = head.lines().next().unwrap_or("").to_string();
        (s, status)
    }
    /// Ask, have the person allow it, and collect the token.
    pub fn pair(&mut self, p: &Phone, name: &str) {
        let a = self.post("/pair/ask", json!({ "name": name })).json();
        let seen = p.view().asks.pop().expect("the Mac shows the phone");
        assert_eq!((seen.name.as_str(), &json!(seen.code)), (name, &a["code"]));
        p.answer(seen.id, true).unwrap();
        self.collect(&a["ticket"]);
    }
    pub fn collect(&mut self, ticket: &Value) {
        let r = self.post("/pair/wait", json!({ "ticket": ticket }));
        assert_eq!(r.json()["state"], "paired");
        let set = r.head.lines().find_map(|l| l.strip_prefix("Set-Cookie: ")).unwrap();
        for part in ["__Host-", "Secure", "HttpOnly", "SameSite=Strict", "Path=/"] {
            assert!(set.contains(part), "{set}");
        }
        self.cookie = set.split(';').next().unwrap().into();
    }
}

pub fn soon(what: &str, f: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(5);
    while !f() {
        assert!(Instant::now() < end, "{what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

pub fn say(s: &mut Tls, v: Value) {
    ws::write_frame(s, ws::OP_TEXT, v.to_string().as_bytes(), Some([1, 2, 3, 4])).unwrap();
}

pub fn hear(s: &mut Tls) -> Message {
    ws::read_message(s, false, &mut None).unwrap()
}

pub fn hear_json(s: &mut Tls) -> Value {
    match hear(s) {
        Message::Text(t) => serde_json::from_str(&t).unwrap(),
        m => panic!("not text: {m:?}"),
    }
}
