//! A paired phone runs the app's own commands (plan phone-access, ADR 0168).
//! Its page speaks this over one WebSocket, as text unless said:
//!
//!   → {"t":"call","n":7,"cmd":"chat_send","args":{…}}   n is the page's own
//!   ← {"t":"ok","n":7,"v":…} or {"t":"err","n":7,"v":…}
//!   ← {"t":"event","event":"wall:frame","payload":…}    see EVENTS
//!   ← {"t":"chan","c":3,"i":0,"m":…}                    a streamed message
//!   ← binary: c and i as big-endian u32, then the bytes (a terminal's)
//!   ← {"t":"end","c":3,"i":5}                           that stream is over
//!   → {"t":"look","on":false}                           its screen went off
//!   → {"t":"ping"}  ← {"t":"pong"}
//!
//! A stream is a Tauri Channel. The page names one "__CHANNEL__:<c>" in its
//! arguments, as Tauri's own page does; here it gets an id of the server's,
//! so a phone's never meets the Mac page's, and `deliver` catches what the
//! app sends on it before Tauri hands it to the Mac's window.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};

use serde_json::{json, Value};

/// What a phone may not run, and what it is told.
pub const REFUSED: &[(&str, &str)] = &[
    // They open something on the Mac's own screen, or use its clipboard.
    ("open_url", ON_MAC),
    ("open_away", ON_MAC),
    ("open_in_editor", ON_MAC),
    ("open_in_vscode", ON_MAC),
    ("open_in_finder", ON_MAC),
    ("wake_open", ON_MAC),
    ("copy_text", ON_MAC),
    ("clip_read", ON_MAC),
    ("disk_access_open", ON_MAC),
    // They are about the Mac's window: what it shows, and what has focus.
    ("hide_overlay", ON_MAC),
    ("focus_away", ON_MAC),
    ("focus_tab", ON_MAC),
    ("notify_looking", ON_MAC),
    ("notify_review_looking", ON_MAC),
    ("notify_take_link", ON_MAC),
    // Who may get in is decided at the Mac. phone_state holds pairing codes.
    ("phone_state", AT_MAC),
    ("phone_on", AT_MAC),
    ("phone_setup", AT_MAC),
    ("phone_answer", AT_MAC),
    ("phone_remove", AT_MAC),
    ("phone_new_certificate", AT_MAC),
];
const ON_MAC: &str = "This works only on the Mac itself.";
const AT_MAC: &str = "Phones are managed on the Mac.";

/// Everything else the app's page can call. A command in neither list is
/// refused, and a test fails until it is put in one.
pub const ALLOWED: &[&str] = &[
    "backend_status", "disk_access", "disk_access_later", "intent_server", "scenarios_key", "intent_page", "wall_frame", "wall_heard",
    "workspace_sessions", "session_last_exchange", "session_resume", "desk_cleanup_plan", "desk_cleanup_run", "review_jobs", "review_start",
    "review_profiles", "review_findings", "review_fix", "review_post", "review_push", "review_remove", "review_stop_orphan", "review_suggest",
    "review_others", "review_of", "review_other_findings", "review_other_post", "chat_read_images", "bg_shells", "bg_stop", "pane_stop", "pane_stop_cancel",
    "pane_held", "held_act", "landing_get", "land_act", "landing_prs", "landing_log", "ship_view", "ship_merge", "ship_watch_stop", "link_file",
    "link_media", "term_look", "chat_start", "chat_attach", "chat_detach", "chat_reset", "chat_resume", "chat_to_terminal", "chat_from_terminal",
    "chat_restart", "flow_plan", "flow_open_gate", "flow_check_run", "flow_grade", "flow_review", "flow_finding_op", "flow_chart", "chat_chart_news",
    "flow_chart_op", "chat_chart_send", "chart_keep", "chat_cache", "chat_send", "chat_steer", "chat_answer", "chat_cancel", "chat_send_now",
    "chat_interrupt", "chat_band", "chat_set", "chat_remote", "chat_color", "chat_shell_run", "chat_shell_follow", "chat_shell_running", "chat_btw",
    "chat_btw_follow", "chat_shell_stop", "chat_shell_show", "chat_shell_known", "chat_diff", "chat_review_turn", "chat_refs", "chat_usage",
    "chat_revert", "chat_visual_put", "chat_prompt_engineer", "chat_run", "chat_files", "chat_file_peek", "chat_sessions", "chat_online", "chat_github", "chat_github_search",
    "chat_artifacts", "chat_online_state", "chat_online_stop", "pty_native", "pty_attach", "pty_write", "pty_resize", "pty_detach",
    "pty_leave_scroll", "pty_paths", "pty_scroll", "pty_seen", "pty_shell", "pty_shell_run", "pty_line_key", "pty_workspace", "pty_fit", "pty_history", "migrate_offers",
    "migrate_apply", "migrate_forget", "gh_card", "chat_ticket_refs", "chat_resolve_paths", "doctor_scan", "doctor_fix", "doctor_fix_safe",
    "doctor_rows", "doctor_archive", "doctor_restore", "doctor_forget", "doctor_resume", "board_diff", "reclaim_check", "reclaim_run", "reclaim_fix",
    "reclaim_claude", "reclaims_list", "reclaims_fetch", "pty_reset", "native_session", "views_frame", "board_state", "board_act", "radar_frame", "wake_data", "wake_prs",
    "wake_reviews", "wake_plans", "wake_charts", "connections_state", "connections_set", "notion_state", "notion_check", "notion_find", "notion_save",
    "notion_disconnect", "notion_voyage", "notion_preview", "notion_sync", "notion_new_page", "notion_keep", "notion_session_state",
    "notion_session_answer", "voyage_list", "voyage_show", "voyage_new", "voyage_add", "voyage_unadd", "voyage_remove", "voyage_restore",
    "voyage_feed", "voyage_unfeed", "voyage_unmake", "voyage_publish_preview", "voyage_publish", "voyage_sync_now", "voyage_keep_sync",
    "voyage_session_state", "voyage_session_answer", "voyage_threads", "voyage_pull", "voyage_reply", "voyage_workspaces", "wake_keep",
    "wake_publish", "home_dir", "wake_file", "tuck_set", "resume_set", "claude_update_card", "claude_update_go", "claude_update_later",
    "claude_update_stop", "resume_list", "tuck_restore", "tuck_unmute_all", "new_ws_options", "new_session_view_get", "new_session_view_set",
    "new_ws_models", "ollama_models", "new_ws_beads_ready", "new_ws_create", "workspace_rename", "bosun_status", "bosun_view_set", "bosun_ensure", "bosun_log",
    "bosun_send", "bosun_report_run", "bosun_outbox", "bosun_outbox_send", "bosun_outbox_drop", "share_start", "share_stop", "share_state",
    "share_answer", "share_kick", "share_drop", "share_channel_restart", "share_turn_clear", "share_extras", "share_new_links",
];

/// What a board card may do from a phone (board_act). The board's other
/// actions open a page or an app on the Mac's screen.
pub const BOARD_ACTS: &[&str] = &["diff", "reclaim", "archive", "sync", "go", "close plan", "sandbox-up", "sandbox-down", "adapter"];

/// What a page hears, passed on to phones.
pub const EVENTS: &[&str] = &[
    "wall:frame", "views:frame", "review:frame", "hub:board", "hub:panes", "hub:acts", "hub:reg", "hub:landings", "hub:reviews", "hub:charts",
    "share:state", "chat:online", "claude-update", "voyage:session", "voyage:notion",
];
/// What is about the Mac's own window, and stays there: its focus and keys,
/// a banner clicked on it, and the setup sheet with its codes.
pub const MAC_EVENTS: &[&str] = &[
    "app:summoned", "app:activity", "search:open", "sheet:key", "notify:jump", "notify:review", "notify:bosun", "notify:voyage", "phone:state",
];

/// Whether an event is a whole new picture, so an older one still waiting to
/// be sent is not worth sending.
fn whole(event: &str) -> bool {
    event.ends_with(":frame") || event == "hub:board" || event == "share:state"
}

/// Terminals and chats wait for the phone past this many unsent bytes, so one
/// that prints faster than the network carries is slowed, not dropped.
const STREAM_BEHIND: usize = 1 << 20;
/// A phone this far behind on everything is ended.
const MAX_BEHIND: usize = 64 << 20;
/// The largest message a phone may send: a chat message with its images.
pub const MAX_CALL: usize = 32 << 20;

/// What is sent down a phone's socket.
#[derive(Debug, PartialEq)]
pub enum Out {
    Text(String),
    Bytes(Vec<u8>),
    Ping,
    Pong(Vec<u8>),
}

impl Out {
    fn len(&self) -> usize {
        // Each has a cost of its own, so many small ones count too.
        64 + match self {
            Out::Text(s) => s.len(),
            Out::Bytes(b) | Out::Pong(b) => b.len(),
            Out::Ping => 0,
        }
    }
}

/// A streamed message, as Tauri hands it over.
pub enum Body<'a> {
    Json(&'a str),
    Raw(&'a [u8]),
}

/// A command's answer, as JSON, or its error.
pub type Answer = Box<dyn FnOnce(Result<String, Value>) + Send>;

/// The app, as a phone's socket needs it.
pub trait Host: Send + Sync {
    /// Run `cmd` as the app's own page would.
    fn run(&self, cmd: &str, args: Value, answer: Answer);
    /// The page on socket `link` said `pty_reset` or `chat_reset`: end the
    /// terminals or the chats it attached, and only those.
    fn reset(&self, link: u64, cmd: &str);
    /// Socket `link` closed: end all it attached.
    fn gone(&self, link: u64);
    /// Some phone began to look, or none looks any more.
    fn looks(&self, on: bool);
}

#[derive(Default)]
struct Queue {
    items: VecDeque<(Option<String>, Out)>,
    bytes: usize,
    closed: bool,
}

/// One phone's live socket: what waits to be sent on it.
pub struct Wire {
    pub id: u64,
    looking: AtomicBool,
    queue: Mutex<Queue>,
    moved: Condvar,
}

impl Wire {
    pub fn new(id: u64) -> Arc<Wire> {
        Arc::new(Wire { id, looking: AtomicBool::new(true), queue: Mutex::default(), moved: Condvar::new() })
    }

    pub fn looking(&self) -> bool {
        self.looking.load(Ordering::Relaxed)
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn put(&self, mut q: MutexGuard<'_, Queue>, event: Option<&str>, out: Out) -> bool {
        if q.closed {
            return false;
        }
        q.bytes += out.len();
        let old = event.and_then(|e| q.items.iter().position(|(k, _)| k.as_deref() == Some(e)));
        match old {
            Some(n) => {
                q.bytes -= q.items[n].1.len();
                q.items[n].1 = out;
            }
            None => q.items.push_back((event.map(str::to_string), out)),
        }
        q.closed = q.bytes > MAX_BEHIND;
        self.moved.notify_all();
        !q.closed
    }

    /// Queue `out` without waiting. False when the socket is closed, or was
    /// so far behind that it is now.
    pub fn send(&self, out: Out) -> bool {
        self.put(self.lock(), None, out)
    }

    /// Queue an event. One that is a whole picture takes the place of an
    /// older one that still waits.
    pub fn tell(&self, event: &str, payload: &str) -> bool {
        let text = format!(r#"{{"t":"event","event":{},"payload":{}}}"#, json!(event), if payload.is_empty() { "null" } else { payload });
        self.put(self.lock(), whole(event).then_some(event), Out::Text(text))
    }

    /// Queue a stream's message once the phone has caught up.
    fn paced(&self, out: Out) -> bool {
        let mut q = self.lock();
        while q.bytes > STREAM_BEHIND && !q.closed {
            q = self.moved.wait(q).unwrap_or_else(|p| p.into_inner());
        }
        self.put(q, None, out)
    }

    /// The next thing to send, or None once the socket is closed.
    pub fn next(&self) -> Option<Out> {
        let mut q = self.lock();
        loop {
            if q.closed {
                return None;
            }
            if let Some((_, out)) = q.items.pop_front() {
                q.bytes -= out.len();
                self.moved.notify_all();
                return Some(out);
            }
            q = self.moved.wait(q).unwrap_or_else(|p| p.into_inner());
        }
    }

    pub fn close(&self) {
        let mut q = self.lock();
        *q = Queue { closed: true, ..Queue::default() };
        self.moved.notify_all();
        drop(q);
        for s in streams().values_mut().filter(|s| s.link == self.id) {
            s.to = None;
        }
    }
}

/// A stream a phone's page opened.
struct Stream {
    link: u64,
    /// None once its socket closed: what still comes for it is dropped here,
    /// never shown to the Mac's page.
    to: Option<Arc<Wire>>,
    /// The page's own id for it.
    page: u32,
    sent: usize,
    /// Whether its sender may be made to wait: see `attach`.
    paced: bool,
}

fn streams() -> MutexGuard<'static, HashMap<u32, Stream>> {
    static S: OnceLock<Mutex<HashMap<u32, Stream>>> = OnceLock::new();
    S.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

const CHANNEL: &str = "__CHANNEL__:";

/// Give each stream named in `args` an id of the server's, and list it in
/// `opened`.
fn open_streams(link: &Arc<Wire>, args: &mut Value, opened: &mut Vec<u32>) {
    match args {
        Value::String(s) => {
            let Some(page) = s.strip_prefix(CHANNEL).and_then(|n| n.parse().ok()) else { return };
            let mut all = streams();
            let id = loop {
                // SAFETY: takes no pointers and cannot fail.
                let id = unsafe { libc::arc4random() };
                if !all.contains_key(&id) {
                    break id;
                }
            };
            all.insert(id, Stream { link: link.id, to: Some(link.clone()), page, sent: 0, paced: false });
            opened.push(id);
            *s = format!("{CHANNEL}{id}");
        }
        Value::Array(a) => a.iter_mut().for_each(|v| open_streams(link, v, opened)),
        Value::Object(o) => o.values_mut().for_each(|v| open_streams(link, v, opened)),
        _ => {}
    }
}

/// Take message `index` of stream `id` if it is a phone's. False leaves it to
/// the Mac's page. An attached one waits while the phone is behind.
pub fn deliver(id: u32, index: usize, body: Body) -> bool {
    let (to, page, paced) = {
        let mut all = streams();
        let Some(s) = all.get_mut(&id) else { return false };
        s.sent = s.sent.max(index + 1);
        (s.to.clone(), s.page, s.paced)
    };
    if let Some(to) = to {
        let out = match body {
            Body::Json(m) => Out::Text(format!(r#"{{"t":"chan","c":{page},"i":{index},"m":{m}}}"#)),
            Body::Raw(b) => Out::Bytes([&page.to_be_bytes()[..], &(index as u32).to_be_bytes()[..], b].concat()),
        };
        if paced {
            to.paced(out);
        } else {
            to.send(out);
        }
    }
    true
}

/// The socket stream `id` belongs to, for a terminal or a chat that attaches.
/// None: it is the Mac page's own. From here on its sender waits while the
/// phone is behind, so it must send from a thread of its own, holding no
/// lock: the Mac's window must never wait for a phone.
pub fn attach(id: u32) -> Option<u64> {
    streams().get_mut(&id).map(|s| {
        s.paced = true;
        s.link
    })
}

/// Whether the phone stream `id` goes to has much to receive yet. A sender
/// that may not wait keeps the rest back until it has caught up. Never so for
/// the Mac page's.
pub fn behind(id: u32) -> bool {
    let to = streams().get(&id).and_then(|s| s.to.clone());
    to.is_some_and(|l| l.lock().bytes > STREAM_BEHIND)
}

/// Whether stream `id` can still reach someone. What attaches to a pane asks
/// after it is on the list of attachments: the socket may have closed, and
/// the list been cleared, in between.
pub fn open(id: u32) -> bool {
    streams().get(&id).is_none_or(|s| s.to.as_ref().is_some_and(|l| !l.lock().closed))
}

/// Nothing more comes on stream `id`. Every command that streams says so when
/// it is done: Tauri tells only the Mac's page. One that failed need not.
pub fn ended(id: u32) {
    let Some(s) = streams().remove(&id) else { return };
    if let Some(to) = s.to {
        to.send(Out::Text(json!({"t": "end", "c": s.page, "i": s.sent}).to_string()));
    }
}

/// Why `cmd` is not run for a phone, or None when it is.
fn refusal(cmd: &str, args: &Value) -> Option<&'static str> {
    static OK: OnceLock<HashSet<&str>> = OnceLock::new();
    if OK.get_or_init(|| ALLOWED.iter().copied().collect()).contains(cmd) {
        let opens = cmd == "board_act" && !args["action"].as_str().is_some_and(|a| BOARD_ACTS.contains(&a));
        return opens.then_some(ON_MAC);
    }
    Some(REFUSED.iter().find(|(c, _)| *c == cmd).map_or("Regatta has no such command for a phone.", |(_, why)| why))
}

/// One message from the phone. False ends the socket: it made no sense.
pub fn take(link: &Arc<Wire>, host: Option<&Arc<dyn Host>>, text: &str) -> bool {
    let Ok(mut m) = serde_json::from_str::<Value>(text) else { return false };
    match m["t"].as_str() {
        Some("ping") => link.send(Out::Text(r#"{"t":"pong"}"#.into())),
        Some("look") => {
            link.looking.store(m["on"].as_bool().unwrap_or(true), Ordering::Relaxed);
            true
        }
        Some("call") => {
            let (Some(n), Some(cmd)) = (m["n"].as_u64(), m["cmd"].as_str().map(str::to_string)) else { return false };
            let to = link.clone();
            let answer: Answer = Box::new(move |r| {
                let (t, v) = match r {
                    Ok(v) if v.is_empty() => ("ok", "null".into()),
                    Ok(v) => ("ok", v),
                    Err(e) => ("err", e.to_string()),
                };
                to.send(Out::Text(format!(r#"{{"t":"{t}","n":{n},"v":{v}}}"#)));
            });
            let Some(host) = host else {
                answer(Err(json!("Regatta is still starting.")));
                return true;
            };
            if let Some(why) = refusal(&cmd, &m["args"]) {
                answer(Err(json!(why)));
                return true;
            }
            // A page says these as it loads, to end what the page before it
            // left. A phone's page ends its own socket's, never the Mac's.
            // Each module says its own, and the other's may be in use.
            if cmd == "pty_reset" || cmd == "chat_reset" {
                host.reset(link.id, &cmd);
                answer(Ok(String::new()));
                return true;
            }
            let mut args = match m["args"].take() {
                Value::Null => json!({}),
                a => a,
            };
            let mut opened = vec![];
            open_streams(link, &mut args, &mut opened);
            host.run(
                &cmd,
                args,
                Box::new(move |r| {
                    let failed = r.is_err();
                    answer(r);
                    if failed {
                        opened.into_iter().for_each(ended);
                    }
                }),
            );
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The names in lib.rs's canonical dispatch handler list.
    fn commands() -> Vec<String> {
        let src = include_str!("../lib.rs");
        let list = src.split("dispatch_handlers![").nth(1).unwrap().split(']').next().unwrap();
        list.split(',').map(|c| c.trim().rsplit("::").next().unwrap().to_string()).filter(|c| !c.is_empty()).collect()
    }

    #[test]
    fn every_command_is_allowed_or_refused_and_none_is_both() {
        let all = commands();
        assert!(all.len() > 150, "the list was found: {}", all.len());
        let refused: Vec<&str> = REFUSED.iter().map(|(c, _)| *c).collect();
        for c in &all {
            let (a, r) = (ALLOWED.contains(&c.as_str()), refused.contains(&c.as_str()));
            assert!(a != r, "{c}: put it in ALLOWED or in REFUSED (phone/ipc.rs), and in one only");
        }
        assert!(BOARD_ACTS.iter().all(|a| crew_board::act::ACTIONS.contains(a) && !crew_board::act::DESKTOP_ACTIONS.contains(a)));
        assert!(refusal("board_act", &json!({"action": "pr"})).is_some() && refusal("board_act", &json!({"action": "go"})).is_none());
        for c in ALLOWED.iter().chain(&refused) {
            assert!(all.iter().any(|x| x == c), "{c} is no longer a command");
        }
    }

    #[test]
    fn every_event_the_app_sends_is_passed_on_or_kept() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut found = 0;
        for f in std::fs::read_dir(dir).unwrap().flatten().filter(|f| f.path().extension().is_some_and(|e| e == "rs")) {
            let src = std::fs::read_to_string(f.path()).unwrap();
            for name in src.split(".emit(\"").skip(1).map(|s| s.split('"').next().unwrap()).chain(src.split("push(\"hub:").skip(1).map(|s| s.split('"').next().unwrap())) {
                let name = if src.contains(&format!("push(\"hub:{name}\"")) { format!("hub:{name}") } else { name.to_string() };
                let (e, m) = (EVENTS.contains(&name.as_str()), MAC_EVENTS.contains(&name.as_str()));
                assert!(e != m, "{name}: put it in EVENTS or in MAC_EVENTS (phone/ipc.rs)");
                found += 1;
            }
        }
        assert!(found > 15, "the events were found: {found}");
    }

    fn text(o: Option<Out>) -> Value {
        match o {
            Some(Out::Text(s)) => serde_json::from_str(&s).unwrap(),
            o => panic!("not text: {o:?}"),
        }
    }

    /// Answers with what it was asked, and keeps the channel it was given.
    #[derive(Default)]
    struct Echo(Mutex<Vec<String>>);
    impl Host for Echo {
        fn run(&self, cmd: &str, args: Value, answer: Answer) {
            answer(if cmd == "pty_shell" { Err(json!("no")) } else { Ok(args.to_string()) });
        }
        fn reset(&self, link: u64, cmd: &str) {
            self.0.lock().unwrap().push(format!("{link} {cmd}"));
        }
        fn gone(&self, _: u64) {}
        fn looks(&self, _: bool) {}
    }

    #[test]
    fn a_call_is_answered_refused_or_ends_the_socket() {
        let (l, echo) = (Wire::new(1), Arc::new(Echo::default()));
        let host: Arc<dyn Host> = echo.clone();
        let say = |s: &str| take(&l, Some(&host), s);
        assert!(say(r#"{"t":"call","n":1,"cmd":"home_dir"}"#));
        assert_eq!(text(l.next()), json!({"t": "ok", "n": 1, "v": {}}));
        assert!(say(r#"{"t":"call","n":2,"cmd":"pty_shell","args":{"id":1}}"#));
        assert_eq!(text(l.next()), json!({"t": "err", "n": 2, "v": "no"}));
        for cmd in ["open_url", "phone_answer", "plugin:event|emit", "no_such"] {
            assert!(say(&json!({"t": "call", "n": 3, "cmd": cmd}).to_string()));
            assert_eq!(text(l.next())["t"], "err", "{cmd}");
        }
        assert!(say(r#"{"t":"call","n":4,"cmd":"chat_reset"}"#));
        assert_eq!((text(l.next())["t"].as_str(), echo.0.lock().unwrap().as_slice()), (Some("ok"), &["1 chat_reset".to_string()][..]), "its own chats only");
        assert!(!say("nonsense") && !say(r#"{"t":"call","cmd":"home_dir"}"#) && !say("{}"));
    }

    #[test]
    fn a_stream_goes_to_its_phone_in_its_own_name_and_never_to_the_mac() {
        let (l, host) = (Wire::new(2), Arc::new(Echo::default()) as Arc<dyn Host>);
        assert!(take(&l, Some(&host), r#"{"t":"call","n":1,"cmd":"chat_attach","args":{"surfaceId":"S","onEvent":"__CHANNEL__:77"}}"#));
        let v = text(l.next());
        let id: u32 = v["v"]["onEvent"].as_str().unwrap().strip_prefix(CHANNEL).unwrap().parse().unwrap();
        assert_eq!((attach(id), open(id)), (Some(2), true));
        assert!(deliver(id, 0, Body::Json(r#"{"op":"hello"}"#)));
        assert_eq!(text(l.next()), json!({"t": "chan", "c": 77, "i": 0, "m": {"op": "hello"}}));
        assert!(deliver(id, 1, Body::Raw(b"\x1b[m")));
        assert_eq!(l.next(), Some(Out::Bytes(b"\0\0\0\x4d\0\0\0\x01\x1b[m".to_vec())));
        l.close();
        assert!(!open(id) && deliver(id, 2, Body::Json("1")), "still not the Mac's once the phone is gone");
        ended(id);
        assert!(attach(id).is_none() && !deliver(id, 3, Body::Json("1")) && open(id), "an id that is no phone's is left alone");
        assert_eq!(l.next(), None);
    }

    #[test]
    fn only_what_attached_waits_and_a_command_that_failed_leaves_no_stream() {
        let l = Wire::new(5);
        let mut args = json!({"onOut": "__CHANNEL__:7"});
        let mut opened = vec![];
        open_streams(&l, &mut args, &mut opened);
        // Far behind: this would wait for ever if a shell's stream did.
        assert!(l.send(Out::Bytes(vec![0; STREAM_BEHIND + 1])));
        assert!(deliver(opened[0], 0, Body::Json("1")));
        assert!(behind(opened[0]) && !behind(1), "its sender can ask, and the Mac's never is");
        l.next();
        assert!(!behind(opened[0]));
        assert_eq!(text(l.next())["c"], 7);
        ended(opened[0]);
        assert_eq!(text(l.next()), json!({"t": "end", "c": 7, "i": 1}));
        let host: Arc<dyn Host> = Arc::new(Echo::default());
        assert!(take(&l, Some(&host), r#"{"t":"call","n":1,"cmd":"pty_shell","args":{"c":"__CHANNEL__:8"}}"#));
        assert_eq!(text(l.next())["t"], "err");
        assert_eq!(text(l.next()), json!({"t": "end", "c": 8, "i": 0}));
        assert!(!streams().values().any(|s| s.link == 5));
    }

    #[test]
    fn a_slow_phone_holds_a_stream_back_and_gets_only_the_newest_picture() {
        let l = Wire::new(3);
        for n in 0..5 {
            assert!(l.tell("wall:frame", &n.to_string()) && l.tell("hub:reg", ""));
        }
        assert_eq!(text(l.next()), json!({"t": "event", "event": "wall:frame", "payload": 4}));
        for _ in 0..5 {
            assert_eq!(text(l.next())["event"], "hub:reg");
        }
        assert!(l.paced(Out::Bytes(vec![0; STREAM_BEHIND + 1])));
        let (l2, done) = (l.clone(), Arc::new(AtomicBool::new(false)));
        let d = done.clone();
        let t = std::thread::spawn(move || {
            let ok = l2.paced(Out::Ping);
            d.store(true, Ordering::SeqCst);
            ok
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(!done.load(Ordering::SeqCst), "it waits");
        assert!(l.send(Out::Ping), "an answer does not");
        l.next();
        assert!(t.join().unwrap(), "and goes on once there is room");
        // One waiting on a socket that closes is let go.
        assert!(l.send(Out::Bytes(vec![0; STREAM_BEHIND + 1])));
        let l2 = l.clone();
        let t = std::thread::spawn(move || l2.paced(Out::Ping));
        std::thread::sleep(std::time::Duration::from_millis(20));
        l.close();
        assert!(!t.join().unwrap());
        let far = Wire::new(4);
        assert!(!far.send(Out::Bytes(vec![0; MAX_BEHIND])), "too far behind is the end of it");
        assert_eq!(far.next(), None);
    }
}
