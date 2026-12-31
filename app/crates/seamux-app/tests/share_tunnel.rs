//! The quick tunnel against fake cloudflareds: shell scripts that print
//! what the real one prints (or don't), so no test reaches Cloudflare. Each
//! test's files live in its own temp dir, and the crash record is written
//! there, never under the person's cache (lesson L10).

use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use seamux_app::share::tunnel::{self, find_url, locate, Tunnel};
use seamux_app::share::tunnel_dns::{self, wait_on, Waited};

/// What cloudflared 2024.x prints on stderr for a quick tunnel.
const SAMPLE_OK: &str = r#"2026-12-04T10:00:00Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out. However, be aware that these account-less Tunnels have no uptime guarantee, are subject to the Cloudflare Online Services Terms of Use (https://www.cloudflare.com/website-terms/), and Cloudflare reserves the right to investigate your use of Tunnels for violations of such terms. If you intend to use Tunnels in production you should use a pre-created named tunnel by following: https://developers.cloudflare.com/cloudflare-one/connections/connect-apps
2026-12-04T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...
2026-12-04T10:00:01Z INF +--------------------------------------------------------------------------------------------+
2026-12-04T10:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |
2026-12-04T10:00:01Z INF |  https://seasonal-deck-organisms-sf.trycloudflare.com                                      |
2026-12-04T10:00:01Z INF +--------------------------------------------------------------------------------------------+
2026-12-04T10:00:01Z INF Cannot determine default configuration path. No file [config.yml config.yaml] in [~/.cloudflared ~/.cloudflare-warp ~/cloudflare-warp /etc/cloudflared /usr/local/etc/cloudflared]
2026-12-04T10:00:02Z INF Registered tunnel connection connIndex=0 connection=0a1b ip=198.41.200.13 location=sjc07 protocol=quic"#;

/// An older cloudflared rate-limited (429 and error 1015 on the response
/// line), then failing to reach the API: a rate limit, whatever comes after.
/// SAMPLE_OFFLINE is the no-network case alone.
const SAMPLE_FAIL: &str = r#"2026-12-04T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...
2026-12-04T10:00:01Z ERR Error unmarshaling QuickTunnel response: error code: 1015 error="invalid character 'e' looking for beginning of value" status_code="429 Too Many Requests"
failed to unmarshal quick Tunnel: invalid character 'e' looking for beginning of value
2026-12-04T10:00:01Z ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host"#;

/// What it prints with no network: no rate limit in it.
const SAMPLE_OFFLINE: &str = r#"2026-12-04T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...
2026-12-04T10:00:01Z ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host"#;

/// cloudflared 2026.12.0 turned away by Cloudflare's rate limit, as seen in the app.
const SAMPLE_429: &str = r#"2026-12-04T12:29:58Z INF Requesting new quick Tunnel on trycloudflare.com...
quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed"#;

#[test]
fn the_url_is_found_in_recorded_output_and_api_and_other_hosts_are_not_it() {
    let found: Vec<String> = SAMPLE_OK.lines().filter_map(find_url).collect();
    assert_eq!(found, ["https://seasonal-deck-organisms-sf.trycloudflare.com"]);
    assert!(SAMPLE_FAIL.lines().all(|l| find_url(l).is_none()), "api.trycloudflare.com is not a tunnel");
    assert_eq!(find_url("see https://a.b.trycloudflare.com"), None, "one label only");
    assert_eq!(find_url("https://trycloudflare.com"), None);
    assert_eq!(find_url("https://x.trycloudflare.com.evil.example"), None);
    assert_eq!(find_url("https://-x.trycloudflare.com"), None);
    assert_eq!(find_url("url=https://Two-Words.TryCloudflare.com/"), Some("https://two-words.trycloudflare.com".into()));
}

/// A temp dir of its own, removed when dropped.
struct Dir(PathBuf);

impl Dir {
    fn new(tag: &str) -> Dir {
        static N: AtomicUsize = AtomicUsize::new(0);
        let d = std::env::temp_dir().join(format!("seamux-tunnel-{tag}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Dir(d)
    }

    /// An executable script `name` with `body` after the shebang.
    fn script(&self, name: &str, body: &str) -> PathBuf {
        let p = self.0.join(name);
        std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn group_alive(pgid: i32) -> bool {
    unsafe { libc::killpg(pgid, 0) == 0 }
}

fn gone_within(pgid: i32, d: Duration) -> bool {
    let until = Instant::now() + d;
    while group_alive(pgid) {
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    true
}

/// A fake that records its arguments, starts a helper of its own (so the
/// group has two members), prints the sample to stderr, and runs on.
fn good_fake(d: &Dir) -> PathBuf {
    let args = d.0.join("args");
    let out = d.0.join("sample");
    std::fs::write(&out, SAMPLE_OK).unwrap();
    d.script(
        "cloudflared",
        &format!("echo \"$@\" > '{}'\nsleep 300 &\ncat '{}' >&2\nwait", args.display(), out.display()),
    )
}

#[test]
fn a_tunnel_gives_its_url_and_stop_takes_its_whole_group() {
    let d = Dir::new("ok");
    let bin = good_fake(&d);
    let state = d.0.join("state/tunnel.json");
    let t = Tunnel::start_with(&bin, 4321, Duration::from_secs(10), Some(state.clone())).unwrap();
    assert_eq!(t.url(), "https://seasonal-deck-organisms-sf.trycloudflare.com");
    assert_eq!(t.host(), "seasonal-deck-organisms-sf.trycloudflare.com");
    let args = std::fs::read_to_string(d.0.join("args")).unwrap();
    assert!(args.contains("tunnel") && args.contains("--url http://127.0.0.1:4321"), "{args}");
    assert!(state.is_file(), "a running tunnel is recorded for a crash");
    let pgid = t.pgid();
    assert!(t.running() && group_alive(pgid));
    t.stop();
    assert!(gone_within(pgid, Duration::from_secs(3)), "the helper went with cloudflared");
    assert!(!t.running());
    assert!(!state.exists(), "a stopped tunnel leaves no record");
    t.stop(); // twice is fine
}

#[test]
fn dropping_a_tunnel_stops_it() {
    let d = Dir::new("drop");
    let t = Tunnel::start_with(&good_fake(&d), 1, Duration::from_secs(10), None).unwrap();
    let pgid = t.pgid();
    drop(t);
    assert!(gone_within(pgid, Duration::from_secs(3)));
}

#[test]
fn no_url_in_time_is_an_error_and_leaves_nothing_running() {
    let d = Dir::new("slow");
    let pid = d.0.join("pid");
    let bin = d.script("cloudflared", &format!("echo $$ > '{}'\necho 'INF Requesting new quick Tunnel' >&2\nexec sleep 300", pid.display()));
    let state = d.0.join("tunnel.json");
    let t0 = Instant::now();
    let err = Tunnel::start_with(&bin, 1, Duration::from_secs(2), Some(state.clone())).err().unwrap();
    assert!(t0.elapsed() < Duration::from_secs(8));
    assert!(err.contains("no tunnel URL") && err.contains("Nothing was shared"), "{err}");
    assert!(err.contains("Requesting new quick Tunnel"), "it says what cloudflared said last: {err}");
    let pgid: i32 = std::fs::read_to_string(&pid).unwrap().trim().parse().unwrap();
    assert!(gone_within(pgid, Duration::from_secs(3)));
    assert!(!state.exists());
}

#[test]
fn cloudflared_exiting_without_a_url_says_why() {
    let d = Dir::new("fail");
    let out = d.0.join("sample");
    std::fs::write(&out, SAMPLE_OFFLINE).unwrap();
    let bin = d.script("cloudflared", &format!("cat '{}' >&2\nexit 1", out.display()));
    let err = Tunnel::start_with(&bin, 1, Duration::from_secs(10), None).err().unwrap();
    assert!(err.contains("stopped before giving a tunnel URL") && err.contains("no such host"), "{err}");
}

#[test]
fn a_rate_limited_tunnel_says_to_wait_whichever_line_said_it() {
    use seamux_app::share::tunnel::{rate_limited, RATE_LIMITED};
    assert!(SAMPLE_429.lines().any(rate_limited));
    assert!(SAMPLE_FAIL.lines().any(rate_limited), "429 Too Many Requests and error 1015");
    assert!(!SAMPLE_OFFLINE.lines().any(rate_limited) && !SAMPLE_OK.lines().any(rate_limited));
    assert!(!rate_limited("2026-12-04T10:00:03Z ERR origin answered 429 Too Many Requests"), "a 429 not about the quick tunnel request");
    let d = Dir::new("limited");
    for (name, sample) in [("a", SAMPLE_429), ("b", SAMPLE_FAIL)] {
        let out = d.0.join(name);
        std::fs::write(&out, sample).unwrap();
        let bin = d.script(&format!("cloudflared-{name}"), &format!("cat '{}' >&2\nexit 1", out.display()));
        let err = Tunnel::start_with(&bin, 1, Duration::from_secs(10), None).err().unwrap();
        assert_eq!(err, RATE_LIMITED, "{name}");
    }
    assert!(RATE_LIMITED.contains("Wait a few minutes") && RATE_LIMITED.contains("Nothing was shared"));
}

#[test]
fn a_missing_cloudflared_is_a_clear_error() {
    let d = Dir::new("missing");
    let err = Tunnel::start_with(&d.0.join("cloudflared"), 1, Duration::from_secs(1), None).err().unwrap();
    assert!(err.contains("isn't installed") && err.contains("brew install cloudflared"), "{err}");
    // The lookup: the override wins when it is a file, PATH is searched,
    // and a missing override is missing (never a fallback to PATH).
    let fake = d.script("cloudflared", "exit 0");
    assert_eq!(locate(Some(fake.to_str().unwrap()), ""), Some(fake.clone()));
    assert_eq!(locate(None, &format!("/nonexistent:{}", d.0.display())), Some(fake));
    assert_eq!(locate(Some("/nonexistent/cloudflared"), &d.0.display().to_string()), None);
}

#[test]
fn a_tunnel_left_by_a_crash_is_stopped_at_the_next_launch() {
    let d = Dir::new("crash");
    let state = d.0.join("tunnel.json");
    let t = Tunnel::start_with(&good_fake(&d), 1, Duration::from_secs(10), Some(state.clone())).unwrap();
    let pgid = t.pgid();
    // A crash: the Tunnel is never dropped. Reap its leader on another
    // thread as init would, so a zombie doesn't hold the group open.
    std::mem::forget(t);
    std::thread::spawn(move || unsafe {
        let mut st = 0;
        libc::waitpid(pgid, &mut st, 0);
    });
    assert!(group_alive(pgid));
    tunnel::stop_left_over_at(&state);
    assert!(gone_within(pgid, Duration::from_secs(3)), "the left-over tunnel stopped");
    assert!(!state.exists());
}

#[test]
fn a_record_whose_pid_is_someone_elses_now_is_left_alone() {
    let d = Dir::new("reused");
    let state = d.0.join("tunnel.json");
    let mut other = std::process::Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
    let pgid = other.id() as i32;
    std::fs::write(&state, format!(r#"{{"pgid":{pgid},"start":"Thu Jan  1 00:00:00 1970"}}"#)).unwrap();
    tunnel::stop_left_over_at(&state);
    assert!(matches!(other.try_wait(), Ok(None)), "not ours: not signalled");
    assert!(!state.exists());
    let _ = other.kill();
    let _ = other.wait();
}

#[test]
fn the_watch_stops_the_tunnel_when_the_share_ends_and_reports_a_drop() {
    let d = Dir::new("watch");
    // The share ends: the tunnel goes, and no drop is reported.
    let t = Arc::new(Tunnel::start_with(&good_fake(&d), 1, Duration::from_secs(10), None).unwrap());
    let pgid = t.pgid();
    let ended = Arc::new(AtomicBool::new(false));
    let dropped = Arc::new(AtomicBool::new(false));
    let (e, dr) = (ended.clone(), dropped.clone());
    tunnel::watch(t.clone(), move || e.load(Ordering::SeqCst), move || dr.store(true, Ordering::SeqCst));
    ended.store(true, Ordering::SeqCst);
    assert!(gone_within(pgid, Duration::from_secs(4)));
    std::thread::sleep(Duration::from_millis(400));
    assert!(!dropped.load(Ordering::SeqCst));

    // cloudflared exits on its own: the drop is reported.
    let t = Arc::new(Tunnel::start_with(&good_fake(&d), 1, Duration::from_secs(10), None).unwrap());
    let pgid = t.pgid();
    let dropped = Arc::new(AtomicBool::new(false));
    let dr = dropped.clone();
    tunnel::watch(t.clone(), || false, move || dr.store(true, Ordering::SeqCst));
    unsafe { libc::killpg(pgid, libc::SIGKILL) };
    let until = Instant::now() + Duration::from_secs(4);
    while !dropped.load(Ordering::SeqCst) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(dropped.load(Ordering::SeqCst), "a dropped tunnel is reported");
}

/// A nameserver on loopback. It answers for the zone, and for any other name
/// from the `after`th time it is asked; `authority` false is a resolver's
/// reply. Returns its address and how often another name was asked for.
fn nameserver(authority: bool, after: usize) -> (std::net::SocketAddr, Arc<AtomicUsize>) {
    let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let at = s.local_addr().unwrap();
    let asked = Arc::new(AtomicUsize::new(0));
    let n = asked.clone();
    std::thread::spawn(move || {
        let mut b = [0u8; 512];
        while let Ok((len, from)) = s.recv_from(&mut b) {
            let zone = b[12..len].starts_with(b"\x0dtrycloudflare\x03com\0");
            let found = zone || n.fetch_add(1, Ordering::SeqCst) + 1 >= after;
            let mut r = b[..len].to_vec();
            r[2] = if authority { 0x84 } else { 0x80 };
            r[3] = if found { 0 } else { 3 };
            r[7] = found as u8;
            let _ = s.send_to(&r, from);
        }
    });
    (at, asked)
}

const NAME: &str = "two-words.trycloudflare.com";
const LONG: Duration = Duration::from_secs(20);
const SHORT: Duration = Duration::from_millis(300);

#[test]
fn a_link_waits_until_every_nameserver_has_its_record() {
    let ((a, asked_a), (b, asked_b)) = (nameserver(true, 1), nameserver(true, 3));
    assert_eq!(wait_on(&[a, b], NAME, LONG, LONG, || true), Waited::Live);
    assert_eq!(asked_a.load(Ordering::SeqCst), 1, "one that has it is not asked again");
    assert_eq!(asked_b.load(Ordering::SeqCst), 3);
}

#[test]
fn a_resolver_answering_in_a_nameservers_place_is_never_asked_for_the_new_name() {
    let (r, asked) = nameserver(false, 1);
    assert_eq!(wait_on(&[r], NAME, LONG, SHORT, || true), Waited::Blind);
    assert_eq!(asked.load(Ordering::SeqCst), 0, "asking would make it keep the miss");
}

#[test]
fn a_link_is_not_held_for_ever_nor_after_a_stop() {
    let (never, _) = nameserver(true, usize::MAX);
    assert_eq!(wait_on(&[never], NAME, SHORT, LONG, || true), Waited::TimedOut);
    assert_eq!(wait_on(&[never], NAME, LONG, LONG, || false), Waited::Stopped);
    let t0 = Instant::now();
    assert_eq!(wait_on(&[], NAME, LONG, SHORT, || true), Waited::Blind);
    assert!(t0.elapsed() >= SHORT, "with none to ask it waits the fixed time");
    assert_eq!(wait_on(&[], NAME, LONG, LONG, || false), Waited::Stopped);
}

/// The manual check's tool, never run by the suite: a real cloudflared
/// tunnel to a share server (its tmux target is never attached: /health
/// needs none), held open for SEAMUX_TUNNEL_HOLD_S seconds (default 300).
/// Run it with:
///   cargo test -p seamux-app --test share_tunnel real_tunnel -- --ignored --nocapture
/// then open <url>/health from a phone on cellular.
#[test]
#[ignore]
fn real_tunnel_reaches_health() {
    use seamux_app::pty::{tmux_bin, Target};
    use seamux_app::share::{Options, Share};
    // A real session to share: a share ends when its session is gone.
    let d = Dir::new("real");
    let sock = d.0.join("s.sock").to_string_lossy().into_owned();
    std::process::Command::new(tmux_bin()).args(["-S", &sock, "-f", "/dev/null", "new-session", "-d", "-s", "s", "sh"]).status().unwrap();
    let share = Share::start(Options::new(Target { socket: sock.clone(), session: "s".into() })).unwrap();
    let t = Tunnel::start(share.port()).unwrap();
    share.allow_host(t.host());
    // As the app does; then this machine's own first lookup must succeed.
    let t0 = Instant::now();
    let waited = tunnel_dns::wait(t.host(), || t.running());
    println!("\n  {waited:?} after {:?} for {}", t0.elapsed(), t.host());
    let looked = std::net::ToSocketAddrs::to_socket_addrs(&(t.host(), 443)).map(|mut a| a.next());
    assert!(matches!(looked, Ok(Some(_))), "the first lookup failed after the wait: {looked:?}");
    let hold: u64 = std::env::var("SEAMUX_TUNNEL_HOLD_S").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
    println!("\n  open {}/health from another network (held {hold}s)\n", t.url());
    let until = Instant::now() + Duration::from_secs(hold);
    while Instant::now() < until && t.running() {
        std::thread::sleep(Duration::from_millis(250));
    }
    assert!(t.running(), "the tunnel dropped while held");
}
