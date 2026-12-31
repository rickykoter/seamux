//! The setup page: plain HTTP, only while the Mac's setup sheet is open. A
//! phone cannot trust the HTTPS server until it has the certificate, so this
//! is where it gets it.
//!
//! Someone on the network could change what this page says or hands out. So
//! it holds nothing secret, it takes nothing in, and it has the person check
//! the installed certificate's fingerprint against the one on the Mac's
//! screen, which is where they are told what it should be.

use std::io::Write;
use std::net::TcpStream;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::server::{read_request, respond, Sock, MAX_BODY};
use super::Inner;

pub(crate) fn accept(inner: &Arc<Inner>, sock: TcpStream) {
    let Some(place) = inner.admit(&sock) else { return };
    let inner = inner.clone();
    let _ = std::thread::Builder::new().name("phone-setup-conn".into()).spawn(move || {
        let _ = serve(&inner, sock);
        drop(place);
    });
}

fn serve(inner: &Arc<Inner>, mut sock: TcpStream) -> std::io::Result<()> {
    sock.set_write_timeout(Some(Duration::from_secs(15)))?;
    let Some(req) = read_request(&mut Sock::new(sock.try_clone()?, Instant::now() + inner.opts.hello_wait), MAX_BODY) else { return Ok(()) };
    let host = req.header("host");
    if !inner.own_host(host, inner.setup_port()) {
        return respond(&mut sock, 403, "text/plain", b"unknown host", "");
    }
    let Some(authority) = inner.authority() else { return Ok(()) };
    let name = host.rsplit_once(':').map_or(host, |(n, _)| n);
    let r = match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/") => respond(&mut sock, 200, "text/html; charset=utf-8", page(&format!("https://{name}:{}/", inner.port())).as_bytes(), HEADERS),
        ("GET", "/regatta.crt") => respond(&mut sock, 200, "application/x-x509-ca-cert", authority.cert(), "Content-Disposition: attachment; filename=\"regatta.crt\"\r\n"),
        _ => respond(&mut sock, 404, "text/plain", b"not found", ""),
    };
    let _ = sock.flush();
    r
}

const HEADERS: &str = "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\n";

/// `app` is the phone app's address: this Mac's name or address and a port,
/// checked against its own, so it needs no escaping.
fn page(app: &str) -> String {
    PAGE.replace("{app}", app)
}

const PAGE: &str = r#"<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Set up Regatta on this phone</title>
<style>
:root { color-scheme: light dark; --ink: #1c2430; --quiet: #566070; --paper: #f7f8fa; --line: #d5dae1; --go: #1f5fbf; --on: #fff; }
@media (prefers-color-scheme: dark) { :root { --ink: #e8ecf2; --quiet: #a4aebc; --paper: #14181f; --line: #323a46; --go: #8ab6ff; --on: #10151c; } }
body { margin: 0 auto; max-width: 34rem; padding: 24px 20px 40px; background: var(--paper); color: var(--ink); font: 17px/1.5 system-ui, sans-serif; }
h1 { font-size: 1.5rem; line-height: 1.25; margin: 0 0 8px; }
h2 { font-size: 1.1rem; margin: 0 0 6px; }
p { margin: 0 0 10px; }
ol { list-style: none; margin: 24px 0 0; padding: 0; }
li { border-top: 1px solid var(--line); padding: 20px 0; }
.quiet { color: var(--quiet); }
.path { font-weight: 600; }
a.button { display: block; margin-top: 12px; padding: 14px 18px; border-radius: 10px; background: var(--go); color: var(--on); font-weight: 600; text-align: center; text-decoration: none; }
a.button:focus-visible { outline: 3px solid var(--ink); outline-offset: 2px; }
</style>
<h1>Set up Regatta on this phone</h1>
<p class="quiet">Do this once. It lets this phone reach your Mac over an encrypted connection on your own network.</p>
<ol>
<li>
<h2>1. Download the certificate</h2>
<p>Chrome may ask whether to keep the file. Keep it.</p>
<a class="button" href="/regatta.crt">Download certificate</a>
</li>
<li>
<h2>2. Install it</h2>
<p>Open Android's Settings and search for <span class="path">CA certificate</span>. On most phones it is under Security and privacy, More security settings, Encryption and credentials, Install a certificate.</p>
<p>Android warns that your data won't be private. That is true of a certificate from a stranger. This one was made by your Mac, for your Mac only.</p>
<p>Choose Install anyway, then the file <span class="path">regatta.crt</span>.</p>
</li>
<li>
<h2>3. Check it against your Mac</h2>
<p>In the same settings, open <span class="path">Trusted credentials</span>, then User, then Regatta. Compare its SHA-256 fingerprint with the one on your Mac's screen.</p>
<p>If they differ, remove the certificate and stop. Someone on this network may have changed the file.</p>
</li>
<li>
<h2>4. Open Regatta</h2>
<p>This phone shows a code. Press Allow on your Mac when it shows the same one.</p>
<a class="button" href="{app}">Open Regatta</a>
</li>
</ol>
</html>
"#;
