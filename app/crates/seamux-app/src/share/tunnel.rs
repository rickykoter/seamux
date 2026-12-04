//! The way in from other networks: a Cloudflare quick tunnel
//! (`cloudflared tunnel --url http://127.0.0.1:<port>`), which needs no
//! account and gives a random https://<words>.trycloudflare.com URL (ADR:
//! Cloudflare quick tunnel). The share server still listens only on
//! loopback; cloudflared carries guests to it.
//!
//! cloudflared runs in a process group of its own, stopped on Stop, when the
//! share ends, and when the app quits (stop_all, from RunEvent::Exit). A
//! crash skips all three, so the running group and its leader's start time
//! are saved to a file, and the next launch stops that group if it is still
//! the same run (stop_left_over). If cloudflared is missing, exits, or
//! prints no URL in time, start fails, nothing stays running, and nothing
//! was exposed.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long cloudflared gets to print its URL.
pub const URL_WAIT: Duration = Duration::from_secs(20);

/// Where cloudflared usually lives when the app's PATH (a GUI app's, which
/// is short) does not name it.
const USUAL_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];

/// The program to run: `SEAMUX_CLOUDFLARED` when set (tests point it at a
/// fake), else the first `cloudflared` in `path` or the usual Homebrew dirs.
pub fn locate(env_override: Option<&str>, path: &str) -> Option<PathBuf> {
    if let Some(p) = env_override.filter(|p| !p.is_empty()) {
        let p = PathBuf::from(p);
        return p.is_file().then_some(p);
    }
    path.split(':')
        .filter(|d| !d.is_empty())
        .chain(USUAL_DIRS)
        .map(|d| Path::new(d).join("cloudflared"))
        .find(|p| p.is_file())
}

/// The quick tunnel's URL in a line of cloudflared's output: an
/// https://<name>.trycloudflare.com with exactly one label before the
/// domain. api.trycloudflare.com, which cloudflared names when the request
/// for a tunnel fails, is not one.
pub fn find_url(line: &str) -> Option<String> {
    const DOMAIN: &str = ".trycloudflare.com";
    let mut rest = line;
    while let Some(at) = rest.find("https://") {
        let tail = &rest[at + 8..];
        let host: String = tail.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '.').collect();
        let host = host.to_ascii_lowercase();
        if let Some(label) = host.strip_suffix(DOMAIN) {
            let one_label = !label.is_empty() && !label.contains('.') && !label.starts_with('-') && !label.ends_with('-');
            if one_label && label != "api" {
                return Some(format!("https://{host}"));
            }
        }
        rest = tail;
    }
    None
}

/// The groups this app has running, for stop_all: (pgid, leader start).
static RUNNING: Mutex<Vec<(i32, String)>> = Mutex::new(Vec::new());

/// The file that remembers a running tunnel across a crash.
pub fn state_file() -> PathBuf {
    crew_core::home::xdg_cache().join("seamux/share/tunnel.json")
}

/// A running quick tunnel. Dropping it stops it.
pub struct Tunnel {
    url: String,
    pgid: i32,
    start: String,
    child: Mutex<Option<Child>>,
    state: Option<PathBuf>,
}

impl Tunnel {
    /// Start a tunnel to the share server on `port`, the real way: the
    /// located cloudflared, URL_WAIT (SEAMUX_TUNNEL_WAIT_MS shortens it), and
    /// the crash file under the cache dir.
    pub fn start(port: u16) -> Result<Tunnel, String> {
        let over = std::env::var("SEAMUX_CLOUDFLARED").ok();
        let path = std::env::var("PATH").unwrap_or_default();
        let bin = locate(over.as_deref(), &path).ok_or_else(missing)?;
        let wait = std::env::var("SEAMUX_TUNNEL_WAIT_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .map(Duration::from_millis)
            .unwrap_or(URL_WAIT);
        Tunnel::start_with(&bin, port, wait, Some(state_file()))
    }

    /// Start `bin` as cloudflared toward 127.0.0.1:`port`, wait up to `wait`
    /// for its URL, and record the run in `state` (None: nowhere).
    pub fn start_with(bin: &Path, port: u16, wait: Duration, state: Option<PathBuf>) -> Result<Tunnel, String> {
        use std::os::unix::process::CommandExt;
        if !bin.is_file() {
            return Err(missing());
        }
        let mut child = Command::new(bin)
            .args(["tunnel", "--no-autoupdate", "--url", &format!("http://127.0.0.1:{port}")])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Its own group: stop takes whatever it started with it.
            .process_group(0)
            .spawn()
            .map_err(|e| format!("couldn't start cloudflared: {e}. Nothing was shared."))?;
        let pgid = child.id() as i32;
        let start = started_at(pgid);
        if let Ok(mut r) = RUNNING.lock() {
            r.push((pgid, start.clone()));
        }
        if let Some(p) = &state {
            save(p, pgid, &start);
        }
        // Both streams are drained for as long as cloudflared runs: a full
        // pipe would stall it. Lines go to the channel until the URL is seen.
        let (tx, rx) = mpsc::channel::<String>();
        for s in [child.stdout.take().map(|o| Box::new(o) as Box<dyn Read + Send>), child.stderr.take().map(|e| Box::new(e) as Box<dyn Read + Send>)]
            .into_iter()
            .flatten()
        {
            let tx = tx.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(s).lines().map_while(Result::ok) {
                    let _ = tx.send(line);
                }
            });
        }
        drop(tx);
        let mut t = Tunnel { url: String::new(), pgid, start, child: Mutex::new(Some(child)), state };
        let until = Instant::now() + wait;
        let mut last = String::new();
        // Cloudflare refused the tunnel for too many requests, said on any line.
        let mut limited = false;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                t.stop();
                if limited {
                    return Err(RATE_LIMITED.into());
                }
                return Err(format!(
                    "cloudflared gave no tunnel URL within {}s{}. Nothing was shared.",
                    wait.as_secs().max(1),
                    said(&last)
                ));
            }
            match rx.recv_timeout(left) {
                Ok(line) => {
                    if let Some(url) = find_url(&line) {
                        t.url = url;
                        return Ok(t);
                    }
                    limited |= rate_limited(&line);
                    if !line.trim().is_empty() {
                        last = line;
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                // Both streams closed: it exited (or is about to).
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    t.stop();
                    if limited {
                        return Err(RATE_LIMITED.into());
                    }
                    return Err(format!("cloudflared stopped before giving a tunnel URL{}. Nothing was shared.", said(&last)));
                }
            }
        }
    }

    /// The public https URL guests open.
    pub fn url(&self) -> &str {
        &self.url
    }

    /// The URL's host, for the share server's Host allowlist.
    pub fn host(&self) -> &str {
        self.url.trim_start_matches("https://")
    }

    /// cloudflared's process group.
    pub fn pgid(&self) -> i32 {
        self.pgid
    }

    /// Whether cloudflared is still running. A tunnel that dropped (its
    /// process exited) is not, and its share should end.
    pub fn running(&self) -> bool {
        let mut g = self.child.lock().unwrap_or_else(|e| e.into_inner());
        match g.as_mut() {
            Some(c) => matches!(c.try_wait(), Ok(None)),
            None => false,
        }
    }

    /// Stop cloudflared and everything in its group: SIGTERM, then SIGKILL
    /// after a grace. Safe to call more than once.
    pub fn stop(&self) {
        let child = self.child.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(mut c) = child {
            stop_group(self.pgid, &self.start, Some(&mut c), Duration::from_millis(1500));
        }
        if let Ok(mut r) = RUNNING.lock() {
            r.retain(|(g, _)| *g != self.pgid);
        }
        if let Some(p) = &self.state {
            // Only our own record: a later tunnel may have replaced it.
            if read(p).is_some_and(|(g, s)| g == self.pgid && s == self.start) {
                let _ = std::fs::remove_file(p);
            }
        }
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Stop `tunnel` when `share_ended` says the share is over, or call
/// `on_drop` if cloudflared exits first (the share should end then: nobody
/// can reach it). Polls every 250ms on a thread of its own.
pub fn watch(tunnel: Arc<Tunnel>, share_ended: impl Fn() -> bool + Send + 'static, on_drop: impl FnOnce() + Send + 'static) {
    std::thread::spawn(move || loop {
        if share_ended() {
            tunnel.stop();
            return;
        }
        if !tunnel.running() {
            tunnel.stop();
            on_drop();
            return;
        }
        std::thread::sleep(Duration::from_millis(250));
    });
}

/// Stop every tunnel this app started: it is quitting.
pub fn stop_all() {
    let groups = RUNNING.lock().map(|r| r.clone()).unwrap_or_default();
    for (g, s) in groups {
        stop_group(g, &s, None, Duration::from_millis(1000));
    }
    if let Ok(mut r) = RUNNING.lock() {
        r.clear();
    }
    let _ = std::fs::remove_file(state_file());
}

/// Stop a tunnel a crashed launch left running, as recorded in the cache
/// dir. Runs ps, so call it off the main thread.
pub fn stop_left_over() {
    stop_left_over_at(&state_file());
}

/// stop_left_over with the record at `path`. The group is signalled only
/// while its leader is the run that was saved (same start time): a pid the
/// system has since given to someone else is left alone.
pub fn stop_left_over_at(path: &Path) {
    if let Some((g, s)) = read(path) {
        if !s.is_empty() && started_at(g) == s {
            stop_group(g, &s, None, Duration::from_millis(1500));
        }
    }
    let _ = std::fs::remove_file(path);
}

fn missing() -> String {
    "cloudflared isn't installed. Install it (brew install cloudflared) and share again. Nothing was shared.".into()
}

/// What Share says when Cloudflare turns the tunnel away for too many
/// requests: quick tunnels are rate-limited per network, and each new try
/// counts, so waiting is the fix.
pub const RATE_LIMITED: &str = "Cloudflare is limiting new quick tunnels from your network right now (too many in a short time). Wait a few minutes, then share again: each try counts against the limit. Nothing was shared.";

/// Whether a line of cloudflared's output is Cloudflare refusing a quick
/// tunnel for too many requests: a line about requesting the quick tunnel
/// (its provisioning, its response, the Tunnelstore) that carries HTTP 429
/// or Cloudflare's error 1015. A 429 on any other line is not this.
pub fn rate_limited(line: &str) -> bool {
    let l = line.to_ascii_lowercase();
    let about_request = l.contains("quick tunnel") || l.contains("quicktunnel") || l.contains("tunnelstore");
    let refused = l.contains("too many requests") || l.contains("status 429") || l.contains("status_code=\"429") || l.contains("error code: 1015");
    about_request && refused
}

/// ": <what cloudflared said last>", or nothing.
fn said(last: &str) -> String {
    let l = last.trim();
    if l.is_empty() {
        String::new()
    } else {
        let short: String = l.chars().take(200).collect();
        format!(" (it said: {short})")
    }
}

fn save(path: &Path, pgid: i32, start: &str) {
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let body = serde_json::json!({ "pgid": pgid, "start": start }).to_string();
    let _ = std::fs::write(path, body);
}

fn read(path: &Path) -> Option<(i32, String)> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let g = i32::try_from(v.get("pgid")?.as_i64()?).ok()?;
    Some((g, v.get("start")?.as_str()?.to_string()))
}

/// When process `pid` started, as ps says it in C locale and UTC, or "" when
/// it is gone. The same reading review_app saves for its agents.
fn started_at(pid: i32) -> String {
    if pid <= 1 {
        return String::new();
    }
    Command::new("/bin/ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .stderr(Stdio::null())
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

fn group_alive(pgid: i32) -> bool {
    // SAFETY: signal 0 only asks whether the group exists.
    pgid > 1 && unsafe { libc::killpg(pgid, 0) == 0 }
}

/// Whether group `pgid` may be signalled: its leader is the run that started
/// at `start`, or (with `held`) the leader is still ours to reap, so its pid
/// cannot have been reused. A leader gone with members left is still our
/// group: a group id is not reused while it has members.
fn ours(pgid: i32, start: &str, held: Option<&mut Child>) -> bool {
    if pgid <= 1 {
        return false;
    }
    if let Some(c) = held {
        if matches!(c.try_wait(), Ok(None)) {
            return true;
        }
    }
    match started_at(pgid) {
        now if now.is_empty() => true,
        now => !start.is_empty() && now == start,
    }
}

/// SIGTERM group `pgid`, wait up to `grace` for it to go (reaping `held`,
/// our own leader), then SIGKILL what is left.
fn stop_group(pgid: i32, start: &str, mut held: Option<&mut Child>, grace: Duration) {
    if !group_alive(pgid) {
        if let Some(c) = held {
            let _ = c.wait();
        }
        return;
    }
    if ours(pgid, start, held.as_deref_mut()) {
        // SAFETY: our group, checked just above.
        unsafe { libc::killpg(pgid, libc::SIGTERM) };
    } else {
        return;
    }
    let until = Instant::now() + grace;
    loop {
        let leader_open = held.as_deref_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None)));
        if (!leader_open && !group_alive(pgid)) || Instant::now() >= until {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    if group_alive(pgid) && ours(pgid, start, held.as_deref_mut()) {
        // SAFETY: as above, checked again.
        unsafe { libc::killpg(pgid, libc::SIGKILL) };
    }
    if let Some(c) = held {
        let _ = c.wait();
    }
}
