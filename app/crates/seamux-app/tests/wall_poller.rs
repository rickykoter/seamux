//! The wall's poller against a fake source shaped like the tmux feed
//! (tmux_feed::TmuxSource): its cadence, an event pulling a read forward,
//! the pane files' state over the source's, and reply reaching a pane only
//! by a live surface UUID.

use std::collections::HashMap;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use seamux_app::wall::{Frame, Source, SourceError, Wall};
use serde_json::{json, Value};

const A: &str = "088AC8B3-C1B1-4EB9-9A88-1DA89CDBFF76";
const B: &str = "7C47DD0A-7A85-4389-A705-ACEF3DD0A71E";
const C: &str = "5D2E7A10-1B2C-4D3E-8F40-A1B2C3D4E5F6";
const WS: &str = "68A92708-B9BD-4D9D-9043-A55FD88A17AA";

#[derive(Default)]
struct Fake {
    text: Mutex<HashMap<String, String>>,
    reads: Mutex<Vec<(String, Instant)>>,
    sent: Mutex<Vec<(String, String)>>,
    /// Surfaces current.list reports; closing one drops it.
    live: Mutex<Vec<&'static str>>,
    /// The source knows nothing of these sessions: every agent is `unknown`.
    unknown: Mutex<bool>,
    /// The source calls every agent `ended`.
    ended: Mutex<bool>,
}

impl Fake {
    fn new() -> Arc<Fake> {
        let f = Fake::default();
        *f.live.lock().unwrap() = vec![A, B];
        f.text.lock().unwrap().insert(A.into(), "hello\n? Allow edit\n".into());
        f.text.lock().unwrap().insert(B.into(), "$ cargo test\n".into());
        Arc::new(f)
    }
    fn reads_of(&self, s: &str) -> Vec<Instant> {
        self.reads.lock().unwrap().iter().filter(|(x, _)| x == s).map(|(_, t)| *t).collect()
    }
}

impl Source for Fake {
    fn current(&self) -> Result<Value, SourceError> {
        let items: Vec<Value> = self
            .live
            .lock()
            .unwrap()
            .iter()
            .map(|s| {
                let agents = match *s {
                    _ if *self.unknown.lock().unwrap() => json!([{"kind": "claude", "state": "unknown"}]),
                    _ if *self.ended.lock().unwrap() => json!([{"kind": "claude", "state": "ended"}]),
                    A => json!([{"kind": "claude", "state": "needs_input"}]),
                    C => json!([]),
                    _ => json!([{"kind": "claude", "state": "working"}]),
                };
                json!({"kind": "terminal", "lifecycle": "running", "label": s, "cwd": "/w",
                       "agents": agents, "projections": [{"panel_id": s, "workspace_id": WS}]})
            })
            .collect();
        Ok(json!({"items": items}))
    }
    fn workspaces(&self) -> Result<Value, SourceError> {
        Ok(json!({"workspaces": [{"id": WS, "title": "port-store"}]}))
    }
    fn read(&self, surface: &str, _lines: u32) -> Result<String, SourceError> {
        self.reads.lock().unwrap().push((surface.to_string(), Instant::now()));
        Ok(self.text.lock().unwrap().get(surface).cloned().unwrap_or_default())
    }
    fn send_raw(&self, surface: &str, text: &str) -> Result<(), SourceError> {
        self.sent.lock().unwrap().push((surface.to_string(), text.to_string()));
        Ok(())
    }
}

/// An empty home for every test here: a tick reads deep-plan's state and
/// crew's pane files, and the person's own (lessons L10) make the first one
/// take a third of a second, each test waiting on the last.
fn own_home() {
    static HOME: std::sync::Once = std::sync::Once::new();
    HOME.call_once(|| {
        let d = std::env::temp_dir().join("sx-wall-poller-home");
        std::fs::create_dir_all(&d).unwrap();
        for k in ["HOME", "XDG_CACHE_HOME", "CREW_DURABLE_DIR"] {
            std::env::set_var(k, &d);
        }
    });
}

fn wall(fake: &Arc<Fake>, interval: Duration) -> Arc<Wall> {
    own_home();
    let pool: Vec<Arc<dyn Source>> = vec![fake.clone(), fake.clone()];
    Arc::new(Wall::new(pool, interval))
}

#[test]
fn first_tick_frames_every_terminal_then_only_changes() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_secs(1));
    let f = w.tick().expect("first tick frames");
    assert_eq!(f.tiles.len(), 2);
    assert_eq!(f.tiles[0].workspace_title, "port-store");
    assert_eq!(f.tiles[0].lines, vec!["hello", "? Allow edit"]);
    assert_eq!(f.tiles[0].state, "needs_input");
    assert!(w.tick().is_none(), "nothing changed, nothing sent");
    fake.text.lock().unwrap().insert(B.into(), "$ cargo test\nok\n".into());
    let f = w.tick().expect("a change frames again");
    assert_eq!(f.tiles[1].lines, vec!["$ cargo test", "ok"]);
}

#[test]
fn an_unknown_state_comes_from_the_hint_when_it_has_one() {
    let fake = Fake::new();
    *fake.unknown.lock().unwrap() = true;
    let w = wall(&fake, Duration::from_secs(1));
    let f = w.tick().unwrap();
    assert_eq!((f.tiles[0].state.as_str(), f.tiles[1].state.as_str()), ("unknown", "unknown"));
    w.set_state_hint(Box::new(|| {
        HashMap::from([(A.to_uppercase(), "working".to_string()), (B.to_uppercase(), "shell".to_string())])
    }));
    let f = w.tick().expect("the hint changes the frame");
    assert_eq!((f.tiles[0].state.as_str(), f.tiles[1].state.as_str()), ("working", "shell"));
    assert!(f.tiles[0].agent.is_some() && f.tiles[1].agent.is_none(), "a gone agent leaves a terminal");
}

/// The truth probe stands in for crew_core::status::live_states: the panes
/// whose pane file names a session with a live pid. A dead pid is not in it.
#[test]
fn a_live_pane_file_beats_the_sources_ended() {
    let fake = Fake::new();
    *fake.ended.lock().unwrap() = true;
    let w = wall(&fake, Duration::from_secs(1));
    let f = w.tick().unwrap();
    assert_eq!(f.tiles[1].state, "ended", "the source's own word");
    // B's pane file says working and its pid is alive; A's pid is dead, so A is not listed.
    w.set_truth_probe(Box::new(|| HashMap::from([(B.to_uppercase(), "working".to_string())])));
    let f = w.tick().expect("the pane file changes the frame");
    assert_eq!((f.tiles[0].state.as_str(), f.tiles[1].state.as_str()), ("ended", "working"));
    assert_eq!(f.tiles[1].agent.as_deref(), Some("claude"));
    assert_eq!(w.state_of(B).unwrap().0, "working", "a fresh look judges it the same way");
}

#[test]
fn the_sources_needs_input_is_kept_over_the_pane_file() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_secs(1));
    // A's file is older: the source says it waits on you now, and that stands.
    w.set_truth_probe(Box::new(|| HashMap::from([(A.to_uppercase(), "working".to_string())])));
    let f = w.tick().unwrap();
    assert_eq!(f.tiles[0].state, "needs_input");
}

/// crew's pane files decide working (ADR): a source's "working" can outlive
/// a turn that crew's Stop already closed, and the file's idle stands over it.
#[test]
fn a_pane_file_saying_idle_beats_the_sources_working() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_secs(1));
    assert_eq!(w.tick().unwrap().tiles[1].state, "working", "the source's own word with no file");
    w.set_truth_probe(Box::new(|| HashMap::from([(B.to_uppercase(), "idle".to_string())])));
    assert_eq!(w.tick().expect("the file changes the frame").tiles[1].state, "idle");
}

/// An Esc fires no Stop: a pane crew left working, quiet for over 30s, whose
/// screen shows no spinner, goes idle in its file; a busy one stays working.
#[test]
fn a_quiet_working_pane_whose_screen_shows_no_turn_is_settled_idle() {
    let dir = std::env::temp_dir().join(format!("wall-interrupt-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for s in [A, B] {
        crew_core::status::update(&dir, WS, s, "s", 1_000, |p| p.state = "working".into());
    }
    let fake = Fake::new();
    fake.text.lock().unwrap().insert(A.into(), "done it\n\n✻ Worked for 34s\n".into());
    fake.text.lock().unwrap().insert(B.into(), "on it\n\n✽ Thinking… (12s · ↓ 300 tokens)\n".into());
    let w = wall(&fake, Duration::from_secs(1));
    w.set_crew_dirs(dir.clone(), dir.join("history"));
    w.tick();
    assert_eq!(crew_core::status::read(&dir, A).unwrap().state, "idle");
    assert_eq!(crew_core::status::read(&dir, B).unwrap().state, "working");
    let h = crew_core::history::read_since(&dir.join("history"), 0);
    assert!(h.iter().any(|e| e.source == "interrupt" && e.surface == A), "{h:?}");
}

#[test]
fn the_pane_file_comes_before_the_history_hint() {
    let fake = Fake::new();
    *fake.unknown.lock().unwrap() = true;
    let w = wall(&fake, Duration::from_secs(1));
    w.set_truth_probe(Box::new(|| HashMap::from([(A.to_uppercase(), "needs_input".to_string())])));
    w.set_state_hint(Box::new(|| HashMap::from([(A.to_uppercase(), "working".to_string()), (B.to_uppercase(), "idle".to_string())])));
    let f = w.tick().unwrap();
    assert_eq!((f.tiles[0].state.as_str(), f.tiles[1].state.as_str()), ("needs_input", "idle"));
}

#[test]
fn a_pane_the_source_sees_no_agent_in_is_claude_when_its_file_is_live() {
    let fake = Fake::new();
    fake.live.lock().unwrap().push(C);
    let w = wall(&fake, Duration::from_secs(1));
    w.set_truth_probe(Box::new(|| HashMap::from([(C.to_uppercase(), "needs_input".to_string())])));
    let f = w.tick().unwrap();
    let c = f.tiles.iter().find(|t| t.surface == C).unwrap();
    assert_eq!((c.agent.as_deref(), c.state.as_str()), (Some("claude"), "needs_input"));
}

#[test]
fn polls_every_terminal_at_the_interval() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_millis(50));
    let (tx, rx) = mpsc::channel::<String>();
    let runner = {
        let w = w.clone();
        std::thread::spawn(move || w.run(rx, |_| true))
    };
    std::thread::sleep(Duration::from_millis(520));
    drop(tx);
    runner.join().unwrap();
    // What the poll promises: every terminal is read on every tick, ticks keep
    // coming, and none comes sooner than the interval. Not a tick count by
    // the wall clock: macOS stretches short timers (Low Power Mode makes a
    // 50ms sleep take ~125ms), so 520ms may hold 4 ticks or 11.
    let (a, b) = (fake.reads_of(A), fake.reads_of(B));
    assert!(a.len() >= 3, "{A} read only {} times in 520ms", a.len());
    assert!(a.len().abs_diff(b.len()) <= 1, "{A} read {} times, {B} {}", a.len(), b.len());
    for s in [A, B] {
        let ts = fake.reads_of(s);
        for w in ts.windows(2) {
            let gap = w[1] - w[0];
            assert!(gap >= Duration::from_millis(45), "{s} read again after {gap:?}, sooner than the 50ms interval");
        }
    }
}

#[test]
fn an_event_pulls_one_read_forward() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_secs(30));
    let frames: Arc<Mutex<Vec<(Instant, Frame)>>> = Arc::default();
    let (tx, rx) = mpsc::channel::<String>();
    let runner = {
        let (w, frames) = (w.clone(), frames.clone());
        std::thread::spawn(move || {
            w.run(rx, move |f| {
                frames.lock().unwrap().push((Instant::now(), f));
                true
            })
        })
    };
    // The first tick runs at once; wait for it.
    let t0 = Instant::now();
    while frames.lock().unwrap().is_empty() && t0.elapsed() < Duration::from_secs(15) {
        std::thread::sleep(Duration::from_millis(5));
    }
    let before_b = fake.reads_of(B).len();
    fake.text.lock().unwrap().insert(A.into(), "hello\n? Allow edit\n> yes\n".into());
    let sent = Instant::now();
    tx.send(A.into()).unwrap();
    tx.send("8F1C2D3E-0000-4000-8000-000000000000".into()).unwrap(); // unknown: ignored
    let t1 = Instant::now();
    while frames.lock().unwrap().len() < 2 && t1.elapsed() < Duration::from_secs(15) {
        std::thread::sleep(Duration::from_millis(5));
    }
    drop(tx);
    runner.join().unwrap();
    let frames = frames.lock().unwrap();
    assert_eq!(frames.len(), 2, "the pull framed the change");
    assert!(frames[1].0.duration_since(sent) < Duration::from_secs(15), "the pulled read came at once, not at the 30s tick");
    assert_eq!(frames[1].1.tiles[0].lines.last().map(String::as_str), Some("> yes"));
    assert_eq!(fake.reads_of(B).len(), before_b, "only the named surface was re-read");
}

#[test]
fn reply_goes_only_to_a_live_surface_uuid() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_secs(1));
    w.tick();
    // A positional ref is refused before anything reaches the pane.
    let e = w.reply("surface:3", "yes").unwrap_err();
    assert!(e.contains("UUID"), "{e}");
    // A UUID that is no longer a live terminal is refused too.
    fake.live.lock().unwrap().retain(|s| *s != B);
    let e = w.reply(B, "yes").unwrap_err();
    assert!(e.contains("not a live terminal"), "{e}");
    assert!(w.reply(A, "  ").is_err(), "empty reply refused");
    assert!(fake.sent.lock().unwrap().is_empty());
    // A plain shell takes no reply: the text would run as a command.
    fake.live.lock().unwrap().push(C);
    let e = w.reply(C, "rm -rf ~").unwrap_err();
    assert!(e.contains("no running agent"), "{e}");
    assert!(fake.sent.lock().unwrap().is_empty());
    // The live agent gets the text as typed, control characters dropped,
    // line breaks flattened, then Enter.
    w.reply(A, "use \\n literally\nplease\x03").unwrap();
    assert_eq!(*fake.sent.lock().unwrap(), vec![(A.to_string(), "use \\n literally please\r".to_string())]);
}

#[test]
fn a_stream_of_events_never_starves_the_poll() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_millis(100));
    let (tx, rx) = mpsc::channel::<String>();
    let runner = {
        let w = w.clone();
        std::thread::spawn(move || w.run(rx, |_| true))
    };
    // Events for A far faster than a read takes, until the poll has ticked
    // six times (only ticks read B). A starved poll never gets there; a busy
    // machine only takes longer.
    let t0 = Instant::now();
    while fake.reads_of(B).len() < 6 && t0.elapsed() < Duration::from_secs(60) {
        let _ = tx.send(A.into());
        std::thread::sleep(Duration::from_millis(2));
    }
    drop(tx);
    runner.join().unwrap();
    let took = t0.elapsed();
    let b = fake.reads_of(B).len();
    assert!(b >= 6, "B is only read by ticks; it was read {b} times in {took:?}");
    // A is read once a tick, and by at most one pull each PULL_GAP.
    let a = fake.reads_of(A).len();
    let most = b + 1 + (took.as_millis() / seamux_app::wall::PULL_GAP.as_millis()) as usize + 1;
    assert!(a <= most, "pulls of A are throttled; it was read {a} times in {took:?}, at most {most} expected");
}

#[test]
fn a_failed_emit_is_sent_again() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_millis(40));
    let (tx, rx) = mpsc::channel::<String>();
    let calls: Arc<Mutex<u32>> = Arc::default();
    let runner = {
        let (w, calls) = (w.clone(), calls.clone());
        std::thread::spawn(move || {
            w.run(rx, move |_| {
                let mut n = calls.lock().unwrap();
                *n += 1;
                *n > 1 // the first emit fails
            })
        })
    };
    // Wait for the retry with a deadline, not a fixed sleep: under load the
    // first emit can land late. Then give it ten more ticks to show it stops.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while *calls.lock().unwrap() < 2 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(400));
    drop(tx);
    runner.join().unwrap();
    assert_eq!(*calls.lock().unwrap(), 2, "the unchanged frame went again once, then stopped");
}

#[test]
fn a_slow_pace_holds_the_tick_until_an_empty_pull_asks_for_it() {
    let fake = Fake::new();
    let w = wall(&fake, Duration::from_millis(20));
    w.set_pace(Box::new(|| Duration::from_secs(60)));
    let (tx, rx) = mpsc::channel::<String>();
    let runner = {
        let w = w.clone();
        std::thread::spawn(move || w.run(rx, |_| true))
    };
    let until = |n: usize| {
        let end = Instant::now() + Duration::from_secs(5);
        while fake.reads_of(B).len() < n && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(5));
        }
        fake.reads_of(B).len()
    };
    assert_eq!(until(1), 1, "the first tick runs at once");
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(fake.reads_of(B).len(), 1, "the pace, not the 20 ms interval, says when the next one is");
    tx.send(String::new()).unwrap();
    assert_eq!(until(2), 2, "the window came back: a tick now");
    drop(tx);
    runner.join().unwrap();
}

/// A bell asks for the person until it is heard; a command that ended stays
/// noted until they go to its workspace.
#[test]
fn a_bell_asks_and_an_ended_command_waits_for_a_visit() {
    let f = Fake::new();
    let w = Wall::new(vec![f], Duration::from_secs(3600));
    let now: Arc<Mutex<seamux_app::pty::PaneSignals>> = Default::default();
    let n = now.clone();
    w.set_signals_probe(Box::new(move || HashMap::from([(B.to_uppercase(), n.lock().unwrap().clone())])));
    let tile = |f: Option<Frame>| f.expect("a changed frame").tiles.into_iter().find(|t| t.surface == B).unwrap();
    let working = tile(w.tick()).since;
    std::thread::sleep(Duration::from_millis(5));
    *now.lock().unwrap() = seamux_app::pty::PaneSignals { running: Some("npm run".into()), bell: true, topic: Some("Fix it".into()) };
    let t = tile(w.tick());
    assert_eq!((t.state.as_str(), t.running.as_deref(), t.topic.as_deref()), ("needs_input", Some("npm run"), Some("Fix it")));
    assert!(t.since > working, "it has asked since the bell, not since the turn began");
    *now.lock().unwrap() = Default::default();
    let t = tile(w.tick());
    assert_eq!(t.state, "working", "the bell was heard");
    assert_eq!(t.exited.as_ref().map(|e| e.command.as_str()), Some("npm run"));
    let ws = t.workspace.clone();
    assert!(!w.heard("another"), "someone else's visit");
    assert!(w.heard(&ws));
    assert!(tile(w.tick()).exited.is_none());
    assert!(!w.heard(&ws), "nothing left to hear");
}
