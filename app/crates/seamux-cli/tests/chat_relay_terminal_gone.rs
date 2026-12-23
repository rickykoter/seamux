//! A chat pane closed under its relay: the terminal the relay prints to is
//! gone, and the relay still ends. Its println! once panicked in the thread
//! that reads claude, and the relay then waited for good (seven were found
//! running days after their panes closed).

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The relay, killed with the test when an assertion fails.
struct Running(std::process::Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn a_relay_whose_terminal_is_gone_still_ends_when_told_to() {
    let dir = PathBuf::from(format!("/tmp/crg-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let sock = dir.join("s");
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../crew-core/tests/fixtures/chat/fake-claude.py");
    let mut c = Command::new(env!("CARGO_BIN_EXE_seamux"));
    // No pane named, so nothing is told to crew; a HOME of its own besides.
    for k in ["SEAMUX_PANE_ID", "SEAMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_WORKSPACE_ID"] {
        c.env_remove(k);
    }
    c.env("HOME", &dir).env("CREW_DURABLE_DIR", dir.join("crew")).env("XDG_CACHE_HOME", dir.join("cache"));
    c.args(["chat-relay", "--socket"]).arg(&sock).args(["--", "python3"]).arg(&fake);
    let mut relay = Running(c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap());
    let end = Instant::now() + Duration::from_secs(10);
    let mut s = loop {
        match UnixStream::connect(&sock) {
            Ok(s) => break s,
            Err(e) if Instant::now() > end => panic!("no socket: {e}"),
            Err(_) => std::thread::sleep(Duration::from_millis(20)),
        }
    };
    // The terminal goes: both of the relay's outputs lose their reader.
    drop(relay.0.stdout.take());
    drop(relay.0.stderr.take());
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    writeln!(s, r#"{{"op":"hello"}}"#).unwrap();
    writeln!(s, r#"{{"op":"send","text":"hi"}}"#).unwrap();
    let mut r = BufReader::new(s.try_clone().unwrap());
    let mut line = String::new();
    while !line.contains("turn_end") {
        line.clear();
        assert!(r.read_line(&mut line).expect("the chat goes on without its terminal") > 0, "the relay hung up");
    }
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe { kill(relay.0.id() as i32, 15) };
    let end = Instant::now() + Duration::from_secs(8);
    let ended = loop {
        if relay.0.try_wait().unwrap().is_some() {
            break true;
        }
        if Instant::now() > end {
            break false;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let _ = std::fs::remove_dir_all(&dir);
    assert!(ended, "the relay was still running 8 s after a TERM");
}
