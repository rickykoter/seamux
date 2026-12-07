//! A turn ended with Esc fires no hook: the server finds it by its screen,
//! whether or not any page is listening to the board. A real server and a real
//! tmux, in folders of their own. One test: it sets this process's environment.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crew_core::backend::{tmux::TmuxBackend, Backend};

/// The server, home and tmux gone when the test ends, however it ends. The
/// socket is set once HOME is the test's own and its socket is inside it:
/// before that, the default socket is the person's, and a panic there must
/// not kill their server.
struct Home(PathBuf, Option<String>);
impl Drop for Home {
    fn drop(&mut self) {
        if let Some(sock) = &self.1 {
            let _ = crew_core::backend::tmux::tmux(sock, &["kill-server"]);
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A pane of `ws` showing `screen`, its pane file working and quiet a minute.
fn pane(b: &TmuxBackend, home: &Path, ws: &str, name: &str, screen: &str) -> String {
    let f = home.join(format!("{name}.txt"));
    std::fs::write(&f, screen).unwrap();
    let p = b.start_session(ws, &home.to_string_lossy(), &format!("cat {}; sleep 600", f.display())).unwrap();
    let t = b.target(&p).unwrap().unwrap();
    let end = Instant::now() + Duration::from_secs(20);
    let shown = || String::from_utf8_lossy(&crew_core::backend::tmux::tmux(&t.socket, &["capture-pane", "-p", "-t", &crew_core::backend::tmux::pane_of(&t)]).unwrap().stdout).contains("ran a thing");
    while !shown() {
        assert!(Instant::now() < end, "{name} never drew its screen");
        std::thread::sleep(Duration::from_millis(50));
    }
    let quiet = crew_core::history::now_ms() - 60_000;
    crew_core::status::update(&crew_board::state::state_dir(), ws, &p, name, quiet, |x| x.state = "working".into());
    p
}

fn get(port: u16, path: &str, secs: u64) -> Option<String> {
    use std::io::{Read, Write};
    let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(secs))).ok()?;
    write!(s, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").ok()?;
    let (mut out, mut buf) = (Vec::new(), [0u8; 4096]);
    while let Ok(n) = s.read(&mut buf) {
        if n == 0 { break }
        out.extend_from_slice(&buf[..n]);
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

#[test]
fn a_turn_ended_with_esc_is_found_with_nobody_listening() {
    let have = std::process::Command::new("tmux").arg("-V").output().is_ok_and(|o| o.status.success());
    if !have {
        assert!(std::env::var("SEAMUX_REQUIRE_TMUX").is_err(), "tmux is not installed and SEAMUX_REQUIRE_TMUX is set");
        eprintln!("skipped: no tmux");
        return;
    }
    let mut home = Home(PathBuf::from(format!("/tmp/sx-esc-{}", std::process::id())), None);
    let _ = std::fs::remove_dir_all(&home.0);
    std::fs::create_dir_all(&home.0).unwrap();
    for k in ["XDG_STATE_HOME", "XDG_CACHE_HOME", "SEAMUX_PANE_ID", "SEAMUX_WORKSPACE_ID", "CREW_INTENT_TAKEOVER", "CREW_HISTORY_DIR"] {
        std::env::remove_var(k);
    }
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    for (k, v) in [("SEAMUX_BACKEND", "tmux"), ("SHELL", "/bin/sh"), ("CREW_BOARD_HEARTBEAT", "1")] {
        std::env::set_var(k, v);
    }
    std::env::set_var("HOME", &home.0);
    std::env::set_var("CREW_DURABLE_DIR", home.0.join("durable"));
    std::env::set_var("CREW_INTENT_PORT", port.to_string());
    let dir = crew_board::state::state_dir();
    assert!(dir.starts_with(&home.0), "{dir:?}: never the person's own");

    let b = TmuxBackend::default();
    assert!(Path::new(&b.socket()).starts_with(&home.0), "{}: never the person's own socket", b.socket());
    home.1 = Some(b.socket());
    let (ws, _) = b.open_workspace(&home.0, "sleep 600").unwrap();
    let done = "  ⎿  ran a thing\n\n✻ Worked for 34s\n\n────\n❯ \n────\n  ⏵⏵ auto mode on\n";
    let busy = "  ⎿  ran a thing\n\n✽ Bloviating… (34s · ↓ 1.9k tokens)\n\n────\n❯ \n────\n  ⏵⏵ auto mode on\n";
    let never = pane(&b, &home.0, &ws, "never", done);
    let runs = pane(&b, &home.0, &ws, "runs", busy);
    let state = |p: &str| crew_core::status::read(&dir, p).map(|x| x.state).unwrap_or_default();
    let settles = |p: &str| {
        let end = Instant::now() + Duration::from_secs(20);
        while state(p) == "working" && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(100));
        }
        state(p)
    };
    assert_eq!((state(&never).as_str(), state(&runs).as_str()), ("working", "working"));

    std::thread::spawn(crew_board::server::serve);
    let end = Instant::now() + Duration::from_secs(20);
    while !get(port, "/health", 2).is_some_and(|r| r.contains("200")) {
        assert!(Instant::now() < end, "the server never answered");
        std::thread::sleep(Duration::from_millis(50));
    }
    // No page has ever listened (a server restarted while the window is hidden).
    assert_eq!(settles(&never), "idle", "ended with Esc, and no page has listened");
    // A page listens and goes, as the app's does when its window is hidden.
    let token = std::fs::read_to_string(dir.join("board-intent.token")).unwrap();
    let heard = get(port, &format!("/board/events?t={}", token.trim()), 3).unwrap_or_default();
    assert!(heard.contains("event: state"), "the board was listened to: {heard:.200}");
    // The server learns the page is gone when a ping to it fails: the second
    // after it went, and they are 15 s apart. Any sooner and the feed still
    // builds for it, and this proves nothing.
    std::thread::sleep(Duration::from_secs(45));
    let left = pane(&b, &home.0, &ws, "left", done);
    assert_eq!(settles(&left), "idle", "ended with Esc after the page went");
    assert_eq!(state(&runs), "working", "a turn that runs is left alone");
}
