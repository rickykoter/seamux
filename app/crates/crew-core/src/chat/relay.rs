//! `seamux chat-relay`: runs a chat pane's `claude -p` and serves it on a
//! unix socket.
//!
//! The relay runs in the pane's tmux session (ADR: tmux holds chat panes as
//! it holds terminals). It starts claude with the command line it is given,
//! holds its stdin and stdout, and turns every line claude prints into
//! chat::model events. Clients (the app, `seamux chat-send`) connect to the
//! socket and speak JSON lines:
//!
//! ```text
//! -> {"op":"hello","after":41,"role":"full"|"read","client":"dock"}
//!    ("replay":false: no events replayed, for a client that only sends)
//! <- {"op":"hello","protocol":2,"model":1,"next_seq":57,"session_id":..,"pending":[..],"queue":[..],"running":true,
//!     "turn_sender":{"name":"dock"},"waited_ms":{"<request_id>":61000}}
//! <- {"op":"event","event":{seq,kind,..}}   (the replay after `after`, then live)
//! -> {"op":"send","text":"..","sender":{..}}  queued while a turn runs
//!    (+ "images":[{"media_type":"image/png","data":"<base64>","name":".."}])
//! -> {"op":"steer","text":"..","images":[..]}  into the running turn, now
//! -> {"op":"answer","request_id":"..","response":{"behavior":"allow",..},"by":"board"}
//! -> {"op":"cancel","id":"q3"} | {"op":"send_now","id":"q3"}
//! -> {"op":"interrupt"} | {"op":"set","model":".."} | {"op":"set","permission_mode":".."}
//!    | {"op":"set","effort":"high"}   (hello says "effort": the level claude
//!      applies, read with get_settings; an effort event follows each change)
//! -> {"op":"remote","enabled":true,"name":".."}  Remote Control on or off;
//!    remote events follow, and hello says "remote":{state,url,detail}
//! -> {"op":"quit"}   stop claude and the relay (a hand-over to a terminal)
//! -> {"op":"sleep","after_ms":600000}  stop claude and keep the relay, when
//!    the chat has been quiet that long and nothing needs claude (else an
//!    error says what does); a sleep event follows, and hello says "asleep":
//!    <ms since the epoch>. The next op that needs claude starts it again on
//!    the same session (relay/sleep.rs)
//! -> {"op":"band","action":"press"|"input","plugin":"..","handle":3,"key":".."}
//!    a press or typing in the band a mod drew (chat::band); band events
//!    carry the tree, and hello says "band"
//! <- {"op":"prompt_fill","text":"..","mode":"replace"|"append"|"insert"}
//!    a mod filled the composer: live only, never in a replay
//! <- {"op":"ok","ref":"answer"} | {"op":"error","ref":"answer","error":"already answered"}
//! ```
//!
//! The relay keeps a replay log of finished events plus the deltas of the
//! blocks still streaming, so a client that attaches mid-message sees the
//! reply so far. It keeps the permission and question requests still
//! waiting; the first answer to one wins and every client hears it. It holds
//! messages sent while a turn runs and sends the next when the turn
//! completes; a stopped turn holds them until the person sends or cancels.
//!
//! With `--stdio` the relay also passes claude's lines through: what it reads
//! on stdin goes to claude, and every line claude prints is copied to
//! stdout (the log goes to stderr). record.py drives claude this way to
//! check the relay changes nothing on the way.
//!
//! On its tty the relay prints a readable log: one line per event, each
//! control request and its answer, and any error. It exits when claude does,
//! and stops claude (and removes its socket) when it is hung up or killed.

use super::model::{Body, Event, Parser, TurnStatus, VERSION};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};

mod sleep;

/// The socket protocol's version, sent in hello beside the model's.
/// 2 added the quit op; 3 the remote op. Additive ops (shell, aside, band,
/// sleep) and lines (prompt_fill) keep the number: an older relay just lacks them.
/// A client takes an older relay (it reads the same lines) and offers to
/// restart it; it refuses a newer one.
pub const PROTOCOL: u32 = 3;

/// macOS caps a unix socket path at 104 bytes (sun_path), Linux at 108.
const SUN_PATH_MAX: usize = 103;

/// Where a pane's relay listens: short, so it fits sun_path under a long HOME.
pub fn socket_path(pane: &str) -> PathBuf {
    let short: String = pane.chars().filter(|c| c.is_ascii_alphanumeric()).take(12).collect();
    crate::backend::tmux::state_dir().join("chat").join(format!("{short}.sock"))
}

/// Which protocol `chat-relay` speaks to its child process.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Protocol {
    #[default]
    Claude,
    Acp {
        resume: Option<String>,
        model: Option<String>,
    },
}

/// What a relay runs and where it listens.
#[derive(Clone, Debug)]
pub struct Opts {
    pub socket: PathBuf,
    /// The claude command line, program first.
    pub argv: Vec<String>,
    pub cwd: Option<PathBuf>,
    /// Where the readable log goes: the tty (stdout), or stderr.
    pub log_to_stderr: bool,
    /// Turn off the readable log (tests).
    pub quiet: bool,
    /// Pass claude's lines through stdin and stdout as well (record.py).
    pub stdio: bool,
    /// Where crew hears what a turn did, in a workspace's pane; None
    /// outside one (tests, a relay run by hand).
    pub crew: Option<Crew>,
}

/// How a relay in a pane tells crew what its turns do: `hook` is the
/// command that takes `crew-hook chat`'s payload on stdin (seamux crew-hook
/// chat), and a chat that ends on its own leaves a note in `notes` for the
/// app to post.
#[derive(Clone, Debug)]
pub struct Crew {
    pub hook: Vec<String>,
    pub notes: PathBuf,
    pub ws: String,
    pub pane: String,
    /// Where crew's pane files are (status::pane_dir).
    pub panes: PathBuf,
}

impl Crew {
    /// In a pane: SEAMUX_WORKSPACE_ID and SEAMUX_PANE_ID set.
    pub fn from_env() -> Option<Crew> {
        let ws = crate::ident::workspace_id()?;
        Some(Crew {
            hook: vec![crate::bosun::launch::seamux_bin(), "crew-hook".into(), "chat".into()],
            notes: crate::home::home_cache(),
            ws,
            pane: crate::ident::pane_id(),
            panes: crate::status::pane_dir(),
        })
    }

    /// `crew-hook chat` with `state`, off the caller's thread: a slow hook
    /// never holds the relay's lock. One worker runs them in order, one at
    /// a time: they arrive in the order the turns went, and no two hook
    /// children are forked at once (macOS marks a pipe close-on-exec after
    /// making it, so a child forked between the two would hold the other's
    /// stdin open and neither would see its end).
    fn tell(&self, session: &str, state: &str, detail: &str) {
        self.queue(session, state, detail, None, None);
    }

    /// chat turns: the background tasks running now, as crew-hook chat's
    /// `background` state with a hook payload's background_tasks.
    fn tell_background(&self, session: &str, tasks: Value) {
        self.queue(session, "background", "", Some(tasks), None);
    }

    /// `tell_background`, waiting until the hook has run: an empty list,
    /// for a chat that is ending.
    fn clear_background_now(&self, session: &str) {
        let (tx, rx) = std::sync::mpsc::channel();
        self.queue(session, "background", "", Some(Value::Array(Vec::new())), Some(tx));
        let _ = rx.recv_timeout(HOOK_WAIT + std::time::Duration::from_secs(1));
    }

    /// `tell`, waiting until the hook has run (or HOOK_WAIT passes): for the
    /// relay's last word, which the process must not exit before.
    fn tell_now(&self, session: &str, state: &str, detail: &str) {
        let (tx, rx) = std::sync::mpsc::channel();
        self.queue(session, state, detail, None, Some(tx));
        let _ = rx.recv_timeout(HOOK_WAIT + std::time::Duration::from_secs(1));
    }

    fn queue(&self, session: &str, state: &str, detail: &str, tasks: Option<Value>, done: Option<std::sync::mpsc::Sender<()>>) {
        use std::sync::mpsc::{sync_channel, SyncSender};
        use std::sync::OnceLock;
        type Job = (Vec<String>, String, Option<std::sync::mpsc::Sender<()>>);
        static WORKER: OnceLock<Mutex<SyncSender<Job>>> = OnceLock::new();
        let tx = WORKER.get_or_init(|| {
            // Bounded: a hook that hangs can hold HOOK_QUEUE turns' news, and
            // newer news is dropped past that rather than kept forever.
            let (tx, rx) = sync_channel::<Job>(HOOK_QUEUE);
            std::thread::spawn(move || {
                for (argv, payload, done) in rx {
                    run_hook(&argv, &payload);
                    if let Some(d) = done {
                        let _ = d.send(());
                    }
                }
            });
            Mutex::new(tx)
        });
        let mut p = json!({"session_id": session, "state": state, "detail": detail});
        if let Some(t) = tasks {
            p["background_tasks"] = t;
        }
        let payload = format!("{p}\n");
        let _ = tx.lock().map(|t| t.try_send((self.hook.clone(), payload, done)));
    }
}

/// How long one `crew-hook chat` may run before it is killed.
const HOOK_WAIT: std::time::Duration = std::time::Duration::from_secs(10);
/// How many hook runs may wait their turn.
const HOOK_QUEUE: usize = 64;

/// Run one hook with `payload` on its stdin, killed past HOOK_WAIT.
fn run_hook(argv: &[String], payload: &str) {
    let Some((prog, args)) = argv.split_first() else { return };
    let Ok(mut c) = Command::new(prog).args(args).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return };
    if let Some(mut i) = c.stdin.take() {
        let _ = i.write_all(payload.as_bytes());
    }
    let end = std::time::Instant::now() + HOOK_WAIT;
    loop {
        match c.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) if std::time::Instant::now() >= end => {
                let _ = c.kill();
                let _ = c.wait();
                return;
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
        }
    }
}

#[derive(Clone, Debug)]
struct Queued {
    id: String,
    text: String,
    sender: Option<Value>,
    held: bool,
    /// chat turns: images that go with it, in memory only.
    images: Vec<super::turns::Image>,
}

impl Queued {
    fn metas(&self) -> Vec<super::model::ImageMeta> {
        self.images.iter().map(super::turns::Image::meta).collect()
    }
}

/// The most lines a client may fall behind by before the relay drops it: a
/// window that stops reading must not stall claude.
const CLIENT_BACKLOG: usize = 20_000;
/// The most finished events the replay keeps; older ones live in the
/// session's transcript, and hello says where the replay starts.
const LOG_MAX: usize = 50_000;
/// The most bytes of event lines the replay keeps, whatever their count.
const LOG_MAX_BYTES: usize = 256 * 1024 * 1024;
/// How many answered or withdrawn request ids are remembered.
const CLOSED_MAX: usize = 4_096;

/// A connected client. Lines go through a channel to its own writer thread,
/// so a slow or stuck reader never holds the state lock.
struct Client {
    id: u64,
    /// A line, and whether it counts toward the backlog limit: hello's
    /// replay does not, so a long session can still be attached to.
    /// Lines are shared, not copied: a replay only counts references.
    tx: std::sync::mpsc::Sender<(Arc<str>, bool)>,
    backlog: Arc<std::sync::atomic::AtomicUsize>,
    conn: UnixStream,
}

impl Client {
    /// Queue a line; false when the client is gone or too far behind.
    fn push(&self, line: Arc<str>) -> bool {
        use std::sync::atomic::Ordering;
        if self.backlog.fetch_add(1, Ordering::SeqCst) >= CLIENT_BACKLOG {
            let _ = self.conn.shutdown(std::net::Shutdown::Both);
            return false;
        }
        self.tx.send((line, true)).is_ok()
    }

    /// Queue a replay line: bounded by the replay log, not the backlog.
    fn push_replay(&self, line: Arc<str>) -> bool {
        self.tx.send((line, false)).is_ok()
    }
}

fn writer(mut out: UnixStream, rx: std::sync::mpsc::Receiver<(Arc<str>, bool)>, backlog: Arc<std::sync::atomic::AtomicUsize>) {
    for (line, counted) in rx {
        if counted {
            backlog.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        }
        if writeln!(out, "{line}").is_err() {
            let _ = out.shutdown(std::net::Shutdown::Both);
            break;
        }
    }
}

#[derive(Default)]
struct State {
    parser: Parser,
    /// Finished events, in seq order, each with its line as sent: a replay
    /// copies the lines, never encoding them again under the lock.
    log: std::collections::VecDeque<(Event, Arc<str>)>,
    /// The bytes of the log's lines.
    log_bytes: usize,
    /// The deltas of blocks still streaming: a finished block drops its own.
    streaming: Vec<(Event, Arc<str>)>,
    /// The first seq the replay still holds (0 until the log is trimmed).
    log_from: u64,
    /// When this relay started (ms since the epoch), in hello: a page that
    /// sees another value knows it reached a new relay, whatever its seq.
    started: u64,
    /// Requests waiting for an answer, by request id.
    pending: HashMap<String, Event>,
    /// When each of those was asked (hello's `waited_ms`). An Instant stands
    /// still while the Mac sleeps, so a night's sleep is no wait.
    asked: HashMap<String, std::time::Instant>,
    /// Who the running turn is for: its message's sender, or the last person
    /// to steer it. None between turns.
    turn_sender: Option<Value>,
    /// The status line each plugin shows, with its event's seq: the replay
    /// keeps only that one (`status_same`, `record`).
    status_lines: HashMap<String, (u64, String)>,
    /// Request ids already answered or withdrawn: a late answer is refused.
    closed: std::collections::HashSet<String>,
    closed_order: std::collections::VecDeque<String>,
    queue: Vec<Queued>,
    queue_next: u64,
    /// A turn is running: a send is queued, not written.
    running: bool,
    session_id: String,
    clients: Vec<Client>,
    client_next: u64,
    /// claude has exited.
    ended: bool,
    /// Control requests the relay sent claude, by id: what each was for.
    sent_requests: HashMap<String, String>,
    crew: Option<Crew>,
    /// claude's pid (its process group), for the quit op.
    pid: i32,
    /// A client asked the relay to quit: claude's exit then is no news.
    quit: bool,
    /// Turn snapshots (chat::turns): what the hooks below keep.
    turns: super::turns::Turns,
    /// Remote Control as the last remote event left it.
    remote: Remote,
    /// The remote request still unanswered: its id, and whether it turns
    /// Remote Control on.
    remote_asked: Option<(String, bool)>,
    /// The permission-mode change still unanswered: its id and the mode.
    mode_asked: Option<(String, String)>,
    /// Present when this relay drives an ACP agent (`agy acp`) instead of Claude.
    acp: Option<super::acp::Acp>,
    /// The band above the prompt that mods draw into (chat::band).
    band: super::band::Band,
    /// Sleep: whether claude is stopped, and what waking it takes.
    nap: sleep::Nap,
}

/// Remote Control's state, for hello: "off" until asked.
#[derive(Clone, Debug)]
struct Remote {
    state: String,
    url: Option<String>,
    detail: Option<String>,
}

impl Default for Remote {
    fn default() -> Remote {
        Remote { state: "off".into(), url: None, detail: None }
    }
}

/// A running relay: claude, its socket and the threads that serve them.
pub struct Relay {
    state: Arc<Mutex<State>>,
    ended: Arc<(Mutex<Option<i32>>, Condvar)>,
    /// Set by stop(): claude's exit then is the relay's doing, not news.
    stopping: Arc<std::sync::atomic::AtomicBool>,
    socket: PathBuf,
    stdin: Arc<Mutex<ChildStdin>>,
    log: Arc<dyn Fn(&str) + Send + Sync>,
    zz: Arc<sleep::Sleeper>,
}

/// Keeps the Mac awake while a chat turn (or a background task it started)
/// runs, as an interactive claude's own keep-awake plugin does: headless
/// claude leaves that plugin out. One `caffeinate -i -w <relay pid>` while
/// wanted, so it also ends with the relay, however the relay ends.
pub struct KeepAwake {
    cmd: Vec<String>,
    child: Option<std::process::Child>,
}

impl KeepAwake {
    /// `caffeinate -i -w <this process>`, or None where there is no
    /// caffeinate (not macOS).
    pub fn caffeinate() -> Option<KeepAwake> {
        let bin = Path::new("/usr/bin/caffeinate");
        bin.exists().then(|| KeepAwake::with(vec![bin.display().to_string(), "-i".into(), "-w".into(), std::process::id().to_string()]))
    }

    /// Holding `cmd` while wanted (tests give their own).
    pub fn with(cmd: Vec<String>) -> KeepAwake {
        KeepAwake { cmd, child: None }
    }

    /// Hold or let go: starts the command when wanted and not held (or when
    /// the held one has exited), stops it when not wanted.
    pub fn set(&mut self, want: bool) {
        if let Some(c) = self.child.as_mut() {
            if !want || !matches!(c.try_wait(), Ok(None)) {
                let _ = c.kill();
                let _ = c.wait();
                self.child = None;
            }
        }
        if want && self.child.is_none() {
            if let Some((prog, args)) = self.cmd.split_first() {
                self.child = Command::new(prog).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok();
            }
        }
    }

    /// The held command's pid, if one runs.
    pub fn held(&self) -> Option<u32> {
        self.child.as_ref().map(|c| c.id())
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        self.set(false);
    }
}

fn uuid() -> String {
    let mut b = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = std::io::Read::read_exact(&mut f, &mut b);
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// Print a line, or don't: println! panics once the pane's terminal is
/// gone, and a panic in the thread that reads claude left the relay (and
/// claude's exit) waiting for good.
fn say(out: &mut dyn Write, s: &str) {
    let _ = writeln!(out, "{s}");
}

fn clock() -> String {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let tt = t as libc::time_t;
    unsafe { libc::localtime_r(&tt, &mut tm) };
    format!("{:02}:{:02}:{:02}", tm.tm_hour, tm.tm_min, tm.tm_sec)
}

/// Text with no control characters, so tool output cannot drive the pane's
/// terminal (an escape sequence would retitle it, write the clipboard or move
/// the cursor over a PERMISSION line).
fn printable(s: &str) -> String {
    s.chars().map(|c| if c.is_control() && c != ' ' { if c.is_whitespace() { ' ' } else { '?' } } else { c }).collect()
}

fn clip(s: &str, n: usize) -> String {
    let s = printable(s);
    let one: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() <= n {
        one
    } else {
        one.chars().take(n).collect::<String>() + "…"
    }
}

/// The part of an answer a card shows once it is answered: not the tool's
/// input, which can be a whole file.
fn answer_kept(r: &Value) -> Value {
    let mut o = serde_json::Map::new();
    for k in ["behavior", "message", "updatedPermissions"] {
        if let Some(v) = r.get(k) {
            o.insert(k.into(), v.clone());
        }
    }
    if let Some(a) = r.get("updatedInput").and_then(|u| u.get("answers")) {
        o.insert("answers".into(), a.clone());
    }
    Value::Object(o)
}

/// One readable line for an event, or None for one not worth a line (deltas).
fn log_line(e: &Event) -> Option<String> {
    let s = match &e.body {
        Body::TextDelta { .. } | Body::ThinkingDelta { .. } | Body::MessageStart { .. } | Body::Status { .. } => return None,
        Body::Init { model, permission_mode, session_id, .. } => format!("init {model} mode={permission_mode} session={session_id}"),
        Body::Commands { commands } => format!("commands: {}", commands.len()),
        Body::ControlAck { request_id, ok, error } => format!("control ack {request_id} {}{}", if *ok { "ok" } else { "error" }, error.as_deref().map(|e| format!(": {e}")).unwrap_or_default()),
        Body::StatusLine { plugin, text } => format!("status line {plugin}: {}", text.as_deref().unwrap_or("")),
        Body::Band { tree } => format!("band {}", if tree.is_some() { "drawn" } else { "empty" }),
        Body::Text { text, .. } => format!("text: {}", clip(text, 100)),
        Body::Thinking { text, .. } => format!("thinking: {}", clip(text, 80)),
        Body::ToolCall { name, input, .. } => format!("tool {name} {}", clip(&input.to_string(), 100)),
        Body::ToolResult { is_error, content, .. } => format!("result{} {}", if *is_error { " (error)" } else { "" }, clip(content, 80)),
        Body::HookOutcome { decision, reason, .. } => format!("hook {decision}: {}", clip(reason, 100)),
        Body::PermissionDenied { tool, by, reason, .. } => format!("denied {tool} ({by}): {}", clip(reason, 100)),
        Body::Hook { phase, name, .. } => format!("hook {name} {phase}"),
        Body::Permission { request_id, tool, input, .. } => format!("PERMISSION {request_id} {tool} {}", clip(&input.to_string(), 100)),
        Body::Question { request_id, .. } => format!("QUESTION {request_id}"),
        Body::Cancelled { request_id } => format!("withdrawn {request_id}"),
        Body::Answered { request_id, by, .. } => format!("answered {request_id}{}", by.as_deref().map(|b| format!(" by {b}")).unwrap_or_default()),
        Body::Sent { text, .. } => format!("sent: {}", clip(text, 100)),
        Body::Queued { id, text, held, .. } => format!("{} {id}: {}", if *held { "held" } else { "queued" }, clip(text, 80)),
        Body::Unqueued { id, sent } => format!("{} {id}", if *sent { "dequeued" } else { "cancelled" }),
        Body::Note { text, .. } => format!("note: {}", clip(text, 100)),
        Body::Informational { content, level } => format!("info{}: {}", level.as_deref().map(|l| format!(" ({l})")).unwrap_or_default(), clip(content, 100)),
        Body::Shell { id, cmd, state, code, .. } => format!("shell {id} {state}{}: {}", code.map(|c| format!(" ({c})")).unwrap_or_default(), clip(cmd, 80)),
        Body::Aside { id, state, question, .. } => format!("aside {id} {state}: {}", clip(question, 80)),
        Body::Task { phase, task_id, description, .. } => format!("task {phase} {task_id} {}", clip(description, 60)),
        Body::Background { count, .. } => format!("background tasks: {count}"),
        Body::Compact { trigger, pre_tokens, post_tokens } => format!("compact ({trigger}) {pre_tokens} -> {post_tokens} tokens"),
        Body::RateLimit { status, .. } => format!("rate limit {status}"),
        Body::ApiRetry { attempt, max_retries, error_status, .. } => format!("api retry {attempt}/{max_retries}{}", error_status.map(|s| format!(" after {s}")).unwrap_or_default()),
        Body::ApiError { error, status, .. } => format!("api error {error}{}", status.map(|s| format!(" {s}")).unwrap_or_default()),
        Body::Command { command_uuid, state } => format!("message {} {state}", clip(command_uuid, 8)),
        Body::Usage { input_tokens, output_tokens, cost_usd, .. } => format!("usage in={input_tokens} out={output_tokens} ${cost_usd:.4}"),
        Body::TurnEnd { status, reason, .. } => format!("turn end {status:?} ({reason})"),
        Body::Checkpoint { phase, commit, error, .. } => match (commit, error) {
            (Some(c), _) => format!("snapshot {phase} {}", clip(c, 12)),
            (None, e) => format!("no snapshot {phase}: {}", e.as_deref().unwrap_or("")),
        },
        Body::Suggestion { text } => format!("suggestion {}", clip(text, 60)),
        Body::ToolProgress { tool_name, tool_use_id, elapsed_s, heartbeat, .. } => format!("{} {tool_name} {} {elapsed_s:.0}s", if *heartbeat { "heartbeat" } else { "progress" }, clip(tool_use_id, 12)),
        Body::Sleep { asleep, .. } => (if *asleep { "asleep: claude is stopped until the next message" } else { "awake" }).to_string(),
        Body::Effort { level } => format!("effort is {level}"),
        Body::Remote { state, url, detail } => format!("remote control {state}{}{}", url.as_deref().map(|u| format!(" {u}")).unwrap_or_default(), detail.as_deref().map(|d| format!(" ({d})")).unwrap_or_default()),
        Body::History { phase, turns, earlier, .. } => format!("history {phase}: {turns} turns from the transcript ({earlier} older left out)"),
        Body::Raw { line } => format!("raw: {}", clip(line, 120)),
    };
    Some(format!("{} #{} {}", clock(), e.seq, printable(&s)))
}

impl State {
    /// Whether `b` is a status line saying what its plugin's line says
    /// already. A plugin may redraw on a timer: a chat left open for days
    /// kept 41,000 of these (15 MB), sent to every window that opened it.
    fn status_same(&self, b: &Body) -> bool {
        let Body::StatusLine { plugin, text } = b else { return false };
        self.status_lines.get(plugin).map(|x| x.1.as_str()).unwrap_or("") == text.as_deref().unwrap_or("")
    }

    /// Record an event: the replay log, pending requests, broadcast.
    fn record(&mut self, e: Event) {
        if self.status_same(&e.body) {
            return;
        }
        self.nap.note(&e.body);
        match &e.body {
            Body::StatusLine { plugin, text } => {
                // The newest replaces the one before it in the replay.
                if let Some((seq, _)) = self.status_lines.insert(plugin.clone(), (e.seq, text.clone().unwrap_or_default())) {
                    let at = self.log.partition_point(|x| x.0.seq < seq);
                    if self.log.get(at).is_some_and(|x| x.0.seq == seq) {
                        if let Some((_, l)) = self.log.remove(at) {
                            self.log_bytes -= l.len();
                        }
                    }
                }
            }
            Body::Permission { request_id, .. } | Body::Question { request_id, .. } => {
                self.asked.insert(request_id.clone(), std::time::Instant::now());
                self.pending.insert(request_id.clone(), e.clone());
            }
            Body::Cancelled { request_id } | Body::Answered { request_id, .. } => {
                self.pending.remove(request_id);
                self.asked.remove(request_id);
                if self.closed.insert(request_id.clone()) {
                    self.closed_order.push_back(request_id.clone());
                    if self.closed_order.len() > CLOSED_MAX {
                        if let Some(old) = self.closed_order.pop_front() {
                            self.closed.remove(&old);
                        }
                    }
                }
            }
            Body::Init { session_id, .. } => self.session_id = session_id.clone(),
            Body::Remote { state, url, detail } => {
                if !state.is_empty() {
                    self.remote.state = state.clone();
                    self.remote.detail = detail.clone();
                }
                if state == "off" {
                    self.remote.url = None;
                } else if url.is_some() {
                    self.remote.url = url.clone();
                }
            }
            Body::TurnEnd { .. } if !self.streaming.is_empty() => {
                // Blocks a stopped turn left unfinished: their deltas are
                // all there is of them, so they join the log (and its cap).
                let first = self.streaming.iter().map(|d| d.0.seq).min().unwrap_or(0);
                let at = self.log.partition_point(|x| x.0.seq < first);
                let mut tail: Vec<(Event, Arc<str>)> = self.log.drain(at..).collect();
                self.log_bytes -= tail.iter().map(|x| x.1.len()).sum::<usize>();
                tail.append(&mut self.streaming);
                tail.sort_by_key(|x| x.0.seq);
                self.log_bytes += tail.iter().map(|x| x.1.len()).sum::<usize>();
                self.log.extend(tail);
            }
            Body::Text { message_id, index, .. } | Body::Thinking { message_id, index, .. } => {
                // The finished block replaces its deltas.
                let (m, i) = (message_id.clone(), *index);
                self.streaming.retain(|(x, _)| match &x.body {
                    Body::TextDelta { message_id, index, .. } | Body::ThinkingDelta { message_id, index, .. } => !(*message_id == m && *index == i),
                    _ => true,
                });
            }
            _ => {}
        }
        let line: Arc<str> = json!({"op": "event", "event": e}).to_string().into();
        self.clients.retain(|c| c.push(line.clone()));
        if matches!(e.body, Body::TextDelta { .. } | Body::ThinkingDelta { .. }) {
            self.streaming.push((e, line));
            return;
        }
        self.log_bytes += line.len();
        self.log.push_back((e, line));
        while self.log.len() > 1 && (self.log.len() > LOG_MAX || self.log_bytes > LOG_MAX_BYTES) {
            if let Some((old, l)) = self.log.pop_front() {
                self.log_bytes -= l.len();
                self.log_from = old.seq + 1;
                // A trimmed status line is said again when it next comes.
                if let Body::StatusLine { plugin, .. } = &old.body {
                    if self.status_lines.get(plugin).is_some_and(|x| x.0 == old.seq) {
                        self.status_lines.remove(plugin);
                    }
                }
            }
        }
    }

    /// The replay for a client that has seen up to `after`: finished events
    /// and the deltas still streaming, merged in seq order.
    fn replay(&self, after: Option<u64>) -> Vec<Arc<str>> {
        let from = after.map_or(0, |a| a.saturating_add(1));
        let start = self.log.partition_point(|e| e.0.seq < from);
        let mut out: Vec<&(Event, Arc<str>)> = self.log.range(start..).collect();
        out.extend(self.streaming.iter().filter(|e| e.0.seq >= from));
        out.sort_by_key(|e| e.0.seq);
        out.into_iter().map(|e| e.1.clone()).collect()
    }

    fn stamp(&mut self, body: Body) -> Event {
        let e = self.parser.stamp(body);
        self.record(e.clone());
        e
    }

    fn pending_list(&self) -> Vec<&Event> {
        let mut v: Vec<&Event> = self.pending.values().collect();
        v.sort_by_key(|e| e.seq);
        v
    }
}

/// Stop a child whose startup handshake failed or timed out, and wait for its
/// stdout reader thread to reap it and finish before removing the socket.
fn reap_failed_start(pid: i32, stopping: &std::sync::atomic::AtomicBool, ended: &(Mutex<Option<i32>>, Condvar), sock: &Path) {
    stopping.store(true, std::sync::atomic::Ordering::SeqCst);
    unsafe { libc::kill(-pid, libc::SIGTERM) };
    let (m, cv) = ended;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut g = m.lock().unwrap();
    while g.is_none() {
        let Some(rem) = deadline.checked_duration_since(std::time::Instant::now()) else {
            break;
        };
        let (ng, _) = cv.wait_timeout(g, rem).unwrap();
        g = ng;
    }
    if g.is_none() {
        drop(g);
        unsafe { libc::kill(-pid, libc::SIGKILL) };
        let mut g = m.lock().unwrap();
        while g.is_none() {
            g = cv.wait(g).unwrap();
        }
    }
    let _ = std::fs::remove_file(sock);
}

fn write_claude(stdin: &Mutex<ChildStdin>, v: &Value) -> Result<(), String> {
    let mut w = stdin.lock().map_err(|_| "claude's stdin is poisoned".to_string())?;
    writeln!(w, "{v}").and_then(|_| w.flush()).map_err(|e| format!("claude's stdin: {e}"))
}

impl Relay {
    /// Start claude and the socket. Refuses when another relay answers on
    /// the socket; removes a stale one.
    pub fn start(opts: Opts) -> Result<Relay, String> {
        Self::start_with(opts, Protocol::Claude)
    }

    /// Start the child process under `protocol` and serve its chat socket.
    pub fn start_with(opts: Opts, protocol: Protocol) -> Result<Relay, String> {
        if opts.argv.is_empty() {
            return Err("chat-relay: no claude command line after --".into());
        }
        let sock = &opts.socket;
        if sock.as_os_str().len() > SUN_PATH_MAX {
            return Err(format!("chat-relay: socket path is {} bytes, past the {SUN_PATH_MAX} a unix socket allows: {}", sock.as_os_str().len(), sock.display()));
        }
        if let Some(dir) = sock.parent() {
            if !dir.exists() {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|e| format!("chat-relay: {}: {e}", dir.display()))?;
            }
        }
        if sock.exists() {
            if UnixStream::connect(sock).is_ok() {
                return Err(format!("chat-relay: another relay answers on {}", sock.display()));
            }
            std::fs::remove_file(sock).map_err(|e| format!("chat-relay: stale socket {}: {e}", sock.display()))?;
        }
        let listener = bind_private(sock)?;

        let mut child = sleep::spawn_claude(&opts.argv, opts.cwd.as_deref()).inspect_err(|_| {
            let _ = std::fs::remove_file(sock);
        })?;
        let stdin = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let pid = child.id() as i32;
        let child = Arc::new(Mutex::new(child));
        let started = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        // turns hook: snapshots run in the chat's folder, when it has one
        // (main gives a pane's own); off otherwise (tests).
        let snaps = opts.cwd.clone();
        let mut turns = super::turns::Turns::new(snaps);
        let acp_state = match &protocol {
            Protocol::Claude => {
                turns.effort = super::turns::effort_of(&opts.argv);
                None
            }
            Protocol::Acp { resume, model } => {
                let cwd_str = opts
                    .cwd
                    .clone()
                    .or_else(|| std::env::current_dir().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| ".".into());
                Some(super::acp::Acp::new(cwd_str, resume.clone(), model.clone()))
            }
        };
        let is_acp = acp_state.is_some();
        let nap = sleep::Nap { touched: started, effort_said: turns.effort.is_some(), ..Default::default() };
        let state = Arc::new(Mutex::new(State { crew: opts.crew.clone(), pid, started, turns, acp: acp_state, nap, ..State::default() }));
        let stopping = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ended = Arc::new((Mutex::new(None), Condvar::new()));
        let acp_ready = Arc::new((Mutex::new(None::<Result<(), String>>), Condvar::new()));
        // A chat in a workspace pane keeps the Mac awake while it works.
        if opts.crew.is_some() {
            if let Some(mut awake) = KeepAwake::caffeinate() {
                let state = state.clone();
                std::thread::spawn(move || loop {
                    let (want, done) = {
                        let st = state.lock().unwrap();
                        (st.running || st.turns.background_open().is_some(), st.ended || st.quit)
                    };
                    awake.set(want && !done);
                    if done {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_secs(2));
                });
            }
        }

        let log: Arc<dyn Fn(&str) + Send + Sync> = {
            let (quiet, err) = (opts.quiet, opts.log_to_stderr);
            Arc::new(move |s: &str| {
                if quiet {
                    return;
                }
                if err {
                    say(&mut std::io::stderr(), s);
                } else {
                    say(&mut std::io::stdout(), s);
                }
            })
        };
        log(&format!("{} chat-relay: this pane is a chat; open it in the Dock. socket {}", clock(), sock.display()));

        // A resumed Claude session: its earlier turns, from its transcript,
        // before claude's first line, so every window's replay starts with them.
        // (ACP sessions replay their history natively during session/load.)
        if !is_acp {
            let earlier = super::history::for_argv(&opts.argv, opts.cwd.as_deref());
            if !earlier.is_empty() {
                let mut st = state.lock().unwrap();
                let mut said = None;
                for b in earlier {
                    let e = st.stamp(b);
                    if said.is_none() && matches!(e.body, Body::History { .. }) {
                        said = log_line(&e);
                    }
                }
                if let Some(l) = said {
                    log(&l);
                }
            }
        }

        // Child stderr: onto the readable log, as it comes.
        let read_err = {
            let log = log.clone();
            let who = if is_acp { "acp" } else { "claude" };
            move |stderr: std::process::ChildStderr| {
                let log = log.clone();
                std::thread::spawn(move || {
                    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                        log(&format!("{} {who}: {}", clock(), printable(&line)));
                    }
                });
            }
        };
        read_err(stderr);

        // Send the opening handshake message.
        let init_msg = if is_acp {
            state.lock().unwrap().acp.as_mut().unwrap().initialize_request()
        } else {
            let init_id = uuid();
            state.lock().unwrap().sent_requests.insert(init_id.clone(), "initialize".into());
            json!({"type": "control_request", "request_id": init_id, "request": {"subtype": "initialize"}})
        };
        if let Err(e) = write_claude(&stdin, &init_msg) {
            unsafe { libc::kill(pid, libc::SIGKILL) };
            let _ = child.lock().unwrap().wait();
            let _ = std::fs::remove_file(sock);
            return Err(format!("chat-relay: child did not take its first message ({e})"));
        }

        // Child stdout: events. Started again for each claude a wake starts.
        let read_out = {
            let (state, stdin, ended, log, sock, stopping, acp_ready) =
                (state.clone(), stdin.clone(), ended.clone(), log.clone(), sock.clone(), stopping.clone(), acp_ready.clone());
            let through = opts.stdio;
            move |stdout: std::process::ChildStdout, child: Arc<Mutex<std::process::Child>>| {
                let (state, stdin, ended, log, sock, stopping, acp_ready) =
                    (state.clone(), stdin.clone(), ended.clone(), log.clone(), sock.clone(), stopping.clone(), acp_ready.clone());
                std::thread::spawn(move || {
                    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                        if through {
                            let mut o = std::io::stdout().lock();
                            let _ = writeln!(o, "{line}");
                            let _ = o.flush();
                        }
                        let mut st = state.lock().unwrap();
                        if st.acp.is_some() {
                            let step = st.acp.as_mut().unwrap().handle_line(&line);
                            if let Some(effort) = st.acp.as_ref().and_then(|a| a.effort.clone()) {
                                st.turns.effort = Some(effort);
                            }
                            for b in step.bodies {
                                let e = st.stamp(b);
                                if let Some(l) = log_line(&e) {
                                    log(&l);
                                }
                            }
                            for out in step.send {
                                if let Err(e) = write_claude(&stdin, &out) {
                                    log(&format!("{} chat-relay: could not write to acp: {e}", clock()));
                                }
                            }
                            if let Some((crew_s, detail)) = step.crew_state {
                                if let Some(c) = &st.crew {
                                    c.tell(&st.session_id, crew_s, &detail);
                                }
                            }
                            if step.ready || step.init_error.is_some() {
                                let res = match step.init_error {
                                    Some(e) => Err(e),
                                    None => Ok(()),
                                };
                                let (m, cv) = &*acp_ready;
                                let mut g = m.lock().unwrap();
                                if g.is_none() {
                                    *g = Some(res);
                                    cv.notify_all();
                                }
                            }
                            if let Some((status, detail)) = step.turn_end {
                                tell_turn(&st, status, &detail);
                                let settle = st.turns.ended();
                                after_turn(&mut st, status, &stdin, &*log);
                                if let Some((cwd, turn)) = settle {
                                    turn_settle(state.clone(), stdin.clone(), log.clone(), cwd, turn, status == TurnStatus::Completed);
                                }
                            }
                            continue;
                        }
                        // chat band: a mod fills the composer; the pages hear it,
                        // and claude hears whether a window took it.
                        if let Some((id, req)) = super::band::fill_request(&line) {
                            band_fill(&mut st, &stdin, id, &req, &*log);
                            continue;
                        }
                        if super::band::is_invalidate(&line) {
                            st.band.again = true;
                        }
                        if let Some(m) = sleep::mode_said(&line) {
                            st.nap.set_mode(&m);
                        }
                        let local_window = crate::ollama::relayed_window();
                        st.parser.local = local_window.is_some();
                        let events = st.parser.line(&line);
                        for mut e in events {
                            if let Some(w) = local_window {
                                true_usage(&mut e.body, w);
                            }
                            if st.status_same(&e.body) {
                                continue;
                            }
                            if let Some(l) = log_line(&e) {
                                log(&l);
                            }
                            let unknown_request = matches!(&e.body, Body::Raw { .. })
                                && serde_json::from_str::<Value>(&line).is_ok_and(|v| v.get("type").and_then(Value::as_str) == Some("control_request") && v.get("request_id").is_some_and(Value::is_string));
                            // turns hook: an effort change takes hold once acknowledged.
                            let mut remote_after = None;
                            let mut effort_after = None;
                            let mut band_after = None;
                            if let Body::ControlAck { request_id, ok, error } = &e.body {
                                if let Some((_, level)) = st.turns.effort_asked.clone().filter(|(id, _)| *ok && id == request_id) {
                                    st.nap.effort = Some(level);
                                }
                                if let (Some(m), Some(c)) = (st.nap.acked(request_id, *ok), st.crew.clone()) {
                                    // Asks Ollama, so not under the chat's lock.
                                    std::thread::spawn(move || {
                                        if let Some(tag) = local_tag(&m) {
                                            keep_local_model(&c, &tag);
                                        }
                                    });
                                }
                                st.turns.acked(request_id, *ok);
                                band_after = band_acked(&mut st, request_id, *ok, error.as_deref(), &line, &stdin, &*log);
                                // chat turns: the effort claude applies. Asked
                                // once claude is set up and after a model change
                                // (a model can carry its own effort setting).
                                match st.sent_requests.get(request_id).map(String::as_str) {
                                    Some("initialize" | "set_model") if *ok => ask_settings(&mut st, &stdin, &*log),
                                    Some("get_settings") => {
                                        st.sent_requests.remove(request_id);
                                        st.nap.applied_model(&line);
                                        if let Some(level) = applied_effort(&line).filter(|l| st.turns.effort.as_ref() != Some(l)) {
                                            st.turns.effort = Some(level.clone());
                                            effort_after = Some(Body::Effort { level });
                                        }
                                    }
                                    _ => {}
                                }
                                // Remote Control's answer: a refusal says why;
                                // turning it off has no event of claude's own.
                                // A mode claude refused (auto where it isn't
                                // set up): the chat says why.
                                if st.mode_asked.as_ref().is_some_and(|(id, _)| id == request_id) {
                                    let (_, mode) = st.mode_asked.take().unwrap();
                                    if *ok {
                                        st.nap.set_mode(&mode);
                                    }
                                    if !*ok {
                                        let why = error.clone().unwrap_or_else(|| "Claude Code refused it".into());
                                        remote_after = Some(Body::Note { text: format!("Permission mode {mode} is not available here: {why}. The chat stays in the mode it had."), parent: None });
                                    }
                                }
                                if st.remote_asked.as_ref().is_some_and(|(id, _)| id == request_id) {
                                    let (_, on) = st.remote_asked.take().unwrap();
                                    remote_after = match (*ok, on) {
                                        (false, true) => Some(Body::Remote { state: "failed".into(), url: None, detail: error.clone() }),
                                        // A refused turn-off leaves it as it was: say so.
                                        (false, false) => Some(Body::Note { text: format!("Remote Control stays on: {}", error.clone().unwrap_or_else(|| "Claude Code refused to turn it off".into())), parent: None }),
                                        (true, false) => Some(Body::Remote { state: "off".into(), url: None, detail: None }),
                                        (true, true) => None,
                                    };
                                }
                            }
                            // turns hook: a steer that came too late for its turn
                            // starts the next one: a turn runs again.
                            if let Body::Command { command_uuid, state } = &e.body {
                                if st.turns.steer_state(command_uuid, state).is_some() && state == "started" && !st.running && !st.ended {
                                    st.running = true;
                                    if let Some(c) = &st.crew {
                                        c.tell(&st.session_id, "working", "");
                                    }
                                }
                            }
                            // turns hook: claude -p waits for its subagents, so
                            // the Stop hook never lists them: crew hears the
                            // background list from here, for the board's rows.
                            // Only a changed list is told.
                            if let Body::Background { tasks, .. } = &e.body {
                                if let Some(list) = st.turns.background_news(tasks) {
                                    if let Some(c) = &st.crew {
                                        c.tell_background(&st.session_id, list);
                                    }
                                }
                            }
                            let turn_end = match &e.body {
                                Body::TurnEnd { status, reason, result, .. } => Some((*status, result.clone().filter(|r| !r.is_empty()).unwrap_or_else(|| reason.clone()))),
                                _ => None,
                            };
                            st.record(e);
                            if let Some(b) = effort_after {
                                let e = st.stamp(b);
                                if let Some(l) = log_line(&e) {
                                    log(&l);
                                }
                            }
                            if let Some(b) = remote_after {
                                let e = st.stamp(b);
                                if let Some(l) = log_line(&e) {
                                    log(&l);
                                }
                            }
                            if let Some(b) = band_after {
                                let e = st.stamp(b);
                                if let Some(l) = log_line(&e) {
                                    log(&l);
                                }
                            }
                            if unknown_request {
                                // A request the relay cannot serve: say so, so
                                // claude does not wait on it.
                                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                                    let id = v.get("request_id").cloned().unwrap_or(Value::Null);
                                    let _ = write_claude(&stdin, &json!({"type": "control_response", "response": {"subtype": "error", "request_id": id, "error": "chat-relay does not serve this request"}}));
                                }
                            }
                            if let Some((status, detail)) = turn_end {
                                tell_turn(&st, status, &detail);
                                // chat turns: /effort or /model in the turn may
                                // have moved the effort.
                                ask_settings(&mut st, &stdin, &*log);
                                // turns hook: a list still open at the turn's end
                                // is told again, in case a hook run was dropped.
                                if let (Some(list), Some(c)) = (st.turns.background_open(), &st.crew) {
                                    c.tell_background(&st.session_id, list);
                                }
                                // turns hook: the turn's after snapshot, off the
                                // lock; a queued message waits for it.
                                let settle = st.turns.ended();
                                after_turn(&mut st, status, &stdin, &*log);
                                if let Some((cwd, turn)) = settle {
                                    turn_settle(state.clone(), stdin.clone(), log.clone(), cwd, turn, status == TurnStatus::Completed);
                                }
                                // turns hook: a steer claude queued holds the
                                // queue for a grace period, not for good.
                                if status == TurnStatus::Completed && !st.turns.settling && st.turns.steer_waits() && !st.queue.is_empty() {
                                    steer_grace(state.clone(), stdin.clone(), log.clone());
                                }
                            }
                        }
                        // chat band: asked again after a ui_invalidate, or when a
                        // turn started or ended.
                        band_ask(&mut st, &stdin, &*log);
                    }
                    // claude closed its stdout: it is gone or going.
                    let status = child.lock().unwrap().wait().ok();
                    // Told to sleep: the relay, its socket and windows stay.
                    if sleep::fell(&mut state.lock().unwrap(), stopping.load(std::sync::atomic::Ordering::SeqCst), &*log) {
                        return;
                    }
                    let code = status.and_then(|s| s.code()).unwrap_or(1);
                    let signal = status.and_then(|s| std::os::unix::process::ExitStatusExt::signal(&s));
                    let (crew, session, mid_turn, quit, settle, bg_open) = {
                        let mut st = state.lock().unwrap();
                        let mid_turn = st.running;
                        // turns hook: a turn claude died in keeps its snapshots.
                        let settle = st.turns.ended();
                        st.ended = true;
                        st.running = false;
                        for c in st.clients.drain(..) {
                            let _ = c.conn.shutdown(std::net::Shutdown::Both);
                        }
                        (st.crew.clone(), st.session_id.clone(), mid_turn, st.quit, settle, st.turns.background_open().is_some())
                    };
                    // Only its before ref, in one quick git call: the relay is
                    // going, and a stop or hangup must not wait on a snapshot.
                    if let Some((cwd, turn)) = settle {
                        super::turns::keep_before(&cwd, &turn, &session);
                    }
                    let how = signal.map_or(format!("code {code}"), |s| format!("signal {s}"));
                    log(&format!("{} chat-relay: claude exited ({how}); closing the socket", clock()));
                    if let Some(c) = crew {
                        if !c.pane.is_empty() {
                            crate::status::set_asleep(&c.panes, &c.pane, false);
                        }
                        // A turn it died in has no end to say so: the pane is
                        // not left working (crew never reads a chat's screen).
                        if mid_turn {
                            c.tell_now(&session, "idle", &format!("claude exited mid-turn ({how})"));
                        }
                        // turns hook: its subagents went with it.
                        if bg_open {
                            c.clear_background_now(&session);
                        }
                        // A chat that ended on its own is news: the app posts it,
                        // and the doctor offers to bring the chat back. Not when
                        // someone stopped it: the relay's own stop (a closed
                        // pane), or a TERM, HUP or INT sent to claude (the
                        // doctor's restart, a kill by hand).
                        let asked = quit || stopping.load(std::sync::atomic::Ordering::SeqCst)
                            || signal.is_some_and(|s| [libc::SIGTERM, libc::SIGHUP, libc::SIGINT].contains(&s));
                        if !asked {
                            let body = format!("claude exited ({how}). Open the workspace to resume it as a chat or a terminal.");
                            crate::notifications::write_note(&c.notes, "chat", "A chat ended", &body, &c.ws, &c.pane);
                        }
                    }
                    let _ = std::fs::remove_file(&sock);
                    {
                        let (m, cv) = &*acp_ready;
                        let mut g = m.lock().unwrap();
                        if g.is_none() {
                            *g = Some(Err(format!("ACP agent exited before ready ({how})")));
                            cv.notify_all();
                        }
                    }
                    let (m, cv) = &*ended;
                    *m.lock().unwrap() = Some(code);
                    cv.notify_all();
                });
            }
        };
        read_out(stdout, child);
        let zz = Arc::new(sleep::Sleeper {
            argv: opts.argv.clone(),
            cwd: opts.cwd.clone(),
            pane: opts.crew.as_ref().filter(|c| !c.pane.is_empty()).map(|c| (c.panes.clone(), c.pane.clone())),
            socket: sock.clone(),
            able: !is_acp && !opts.stdio,
            stopping: stopping.clone(),
            ended: ended.clone(),
            read_out: Box::new(read_out),
            read_err: Box::new(read_err),
        });

        // Wait for the ACP handshake (initialize + session/new or session/load)
        // so session_id, models, efforts and replayed history are ready before
        // run_first sends --mode / --prompt or clients attach.
        if is_acp {
            let (m, cv) = &*acp_ready;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
            let mut g = m.lock().unwrap();
            while g.is_none() {
                let Some(rem) = deadline.checked_duration_since(std::time::Instant::now()) else {
                    break;
                };
                let (ng, _) = cv.wait_timeout(g, rem).unwrap();
                g = ng;
            }
            match g.as_ref() {
                Some(Ok(())) => {}
                Some(Err(e)) => {
                    let err = e.clone();
                    drop(g);
                    reap_failed_start(pid, &stopping, &ended, sock);
                    return Err(format!("chat-relay: {err}"));
                }
                None => {
                    drop(g);
                    reap_failed_start(pid, &stopping, &ended, sock);
                    return Err("chat-relay: ACP agent did not finish handshake within 30s".into());
                }
            }
        }

        // Clients.
        {
            let (state, stdin, log, zz) = (state.clone(), stdin.clone(), log.clone(), zz.clone());
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    let Ok(conn) = conn else { continue };
                    if state.lock().unwrap().ended {
                        break;
                    }
                    let (state, stdin, log, zz) = (state.clone(), stdin.clone(), log.clone(), zz.clone());
                    std::thread::spawn(move || serve(conn, state, stdin, log, zz));
                }
            });
        }

        Ok(Relay { state, ended, stopping, socket: sock.clone(), stdin, log, zz })
    }

    /// Wait for claude to exit; its exit code.
    pub fn wait(&self) -> i32 {
        let (m, cv) = &*self.ended;
        let mut g = m.lock().unwrap();
        while g.is_none() {
            g = cv.wait(g).unwrap();
        }
        g.unwrap()
    }

    /// Whether claude has exited.
    pub fn ended(&self) -> bool {
        self.ended.0.lock().unwrap().is_some()
    }

    /// Stop claude (a hangup or kill of the relay): TERM, then KILL after a
    /// grace period; the socket goes once claude does.
    pub fn stop(&self) {
        self.stopping.store(true, std::sync::atomic::Ordering::SeqCst);
        // Asleep, there is no claude to stop: the relay closes by itself.
        if sleep::close(&self.state, &self.zz, &*self.log) {
            return;
        }
        let pid = self.claude_pid();
        // It closed while asleep already. Never signal group 0: that is
        // this process's own.
        if pid <= 1 {
            self.wait();
            return;
        }
        // The group: claude and the tools it started, which a pane's hangup
        // no longer reaches now that claude has a group of its own.
        unsafe { libc::kill(-pid, libc::SIGTERM) };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !self.ended() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if !self.ended() {
            unsafe { libc::kill(-pid, libc::SIGKILL) };
        }
        self.wait();
        let _ = std::fs::remove_file(&self.socket);
    }

    /// Send `text` as a person's message, as a client's send op does: the
    /// first prompt a chat started with (--prompt).
    pub fn send(&self, text: &str) -> Result<(), String> {
        handle("send", &json!({"text": text}), &self.state, &self.stdin, &*self.log).map(|_| ())
    }

    /// Change the permission mode, as the set op does.
    pub fn mode(&self, mode: &str) -> Result<(), String> {
        handle("set", &json!({"permission_mode": mode}), &self.state, &self.stdin, &*self.log).map(|_| ())
    }

    /// Turn Remote Control on, named `name`, as the remote op does.
    pub fn remote(&self, name: &str) -> Result<(), String> {
        handle("remote", &json!({"enabled": true, "name": name}), &self.state, &self.stdin, &*self.log).map(|_| ())
    }

    /// Write one line the relay read on its stdin to claude (--stdio).
    pub fn forward(&self, v: &Value) -> Result<(), String> {
        write_claude(&self.stdin, v)
    }

    /// claude's pid, which is also its process group's id.
    /// 0 while the chat sleeps.
    pub fn claude_pid(&self) -> i32 {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).pid
    }

    /// The number the next event will get.
    pub fn next_seq(&self) -> u64 {
        self.state.lock().unwrap().parser.next_seq()
    }
}

/// Tell crew how a turn ended where the agent fires no Stop hook: a stopped,
/// failed or limited turn for Claude, and every turn end for ACP (which has no
/// Claude Stop hook).
fn tell_turn(st: &State, status: TurnStatus, detail: &str) {
    let Some(c) = &st.crew else { return };
    let state = match status {
        TurnStatus::Completed if st.acp.is_some() => "idle",
        TurnStatus::Completed => return,
        TurnStatus::Interrupted => "idle",
        TurnStatus::Failed => "failed",
        TurnStatus::Limited => "limited",
    };
    c.tell(&st.session_id, state, detail);
}

/// Ask claude for its settings; the answer's applied effort lands as an
/// effort event when it changed. Not when claude has gone.
fn ask_settings(st: &mut State, stdin: &Mutex<ChildStdin>, log: &dyn Fn(&str)) {
    if st.ended {
        return;
    }
    let id = uuid();
    match write_claude(stdin, &json!({"type": "control_request", "request_id": id, "request": {"subtype": "get_settings"}})) {
        Ok(()) => {
            st.sent_requests.insert(id, "get_settings".into());
        }
        Err(e) => log(&format!("{} get_settings not sent: {e}", clock())),
    }
}

/// The effort a get_settings answer says claude applies, when it is one of
/// the levels the chat offers.
fn applied_effort(line: &str) -> Option<String> {
    let v: Value = serde_json::from_str(line).ok()?;
    let level = v.pointer("/response/response/applied/effort")?.as_str()?;
    super::turns::EFFORTS.contains(&level).then(|| level.to_string())
}

/// chat band: ask claude to draw the band now, when it is due.
fn band_ask(st: &mut State, stdin: &Mutex<ChildStdin>, log: &dyn Fn(&str)) {
    if st.ended || st.acp.is_some() || !st.band.due(st.running) {
        return;
    }
    let id = uuid();
    let running = st.running;
    match write_claude(stdin, &json!({"type": "control_request", "request_id": id, "request": super::band::render_request(running)})) {
        Ok(()) => {
            st.sent_requests.insert(id.clone(), "ui_render".into());
            st.band.asking = Some(id);
            st.band.asked_at = Some(std::time::Instant::now());
            st.band.again = false;
            st.band.working = running;
        }
        Err(e) => log(&format!("{} band not asked: {e}", clock())),
    }
}

/// chat band: claude's answer to one of the band's requests (or to
/// initialize, which the attach follows). The band event to send, when
/// the tree changed.
fn band_acked(st: &mut State, id: &str, ok: bool, error: Option<&str>, line: &str, stdin: &Mutex<ChildStdin>, log: &dyn Fn(&str)) -> Option<Body> {
    let what = st.sent_requests.get(id).cloned()?;
    match what.as_str() {
        "initialize" if ok && st.acp.is_none() && !st.band.attached && !st.band.off => {
            let aid = uuid();
            match write_claude(stdin, &json!({"type": "control_request", "request_id": aid, "request": super::band::attach_request()})) {
                Ok(()) => {
                    st.sent_requests.insert(aid, "ui_attach".into());
                }
                Err(e) => log(&format!("{} band not attached: {e}", clock())),
            }
            None
        }
        "ui_attach" => {
            st.sent_requests.remove(id);
            if ok {
                st.band.attached = true;
                st.band.again = true;
            } else {
                // An older Claude Code: no band, and nothing more is asked.
                st.band.off = true;
                log(&format!("{} band: claude draws none here ({})", clock(), error.unwrap_or("refused")));
            }
            None
        }
        "ui_render" => {
            st.sent_requests.remove(id);
            if st.band.asking.as_deref() == Some(id) {
                st.band.asking = None;
            }
            if !ok {
                // A refused ask is not asked again until something changes,
                // and the band it would have redrawn goes: a stale note must
                // not stay up with buttons claude no longer answers.
                log(&format!("{} band: ui_render refused ({})", clock(), error.unwrap_or("")));
                return st.band.answered(None).map(|tree| Body::Band { tree });
            }
            let v: Value = serde_json::from_str(line).ok()?;
            st.band.answered(super::band::response_of(&v)).map(|tree| Body::Band { tree })
        }
        "ui_band" => {
            st.sent_requests.remove(id);
            // The press may have changed what the band draws; claude's
            // ui_invalidate says so too, but a missed one costs a stale band.
            st.band.again = true;
            if !ok {
                log(&format!("{} band: a press was refused ({})", clock(), error.unwrap_or("")));
            }
            None
        }
        _ => None,
    }
}

/// chat band: a mod's `$.prompt.fill`. Every window hears the text (not
/// kept for a replay); claude hears it was placed when one is attached.
fn band_fill(st: &mut State, stdin: &Mutex<ChildStdin>, id: Value, req: &Value, log: &dyn Fn(&str)) {
    let line = super::band::fill_line(req);
    let filled = match line {
        Some(l) if !st.clients.is_empty() => {
            let l: Arc<str> = l.to_string().into();
            st.clients.retain(|c| c.push(l.clone()));
            !st.clients.is_empty()
        }
        _ => false,
    };
    log(&format!("{} band: prompt fill {}", clock(), if filled { "sent to the windows" } else { "not placed (no window)" }));
    let _ = write_claude(stdin, &json!({"type": "control_response", "response": {"subtype": "success", "request_id": id, "response": {"filled": filled}}}));
}

/// After a turn ends: send the next queued message when it completed; hold
/// the queue when it was stopped.
fn after_turn(st: &mut State, status: TurnStatus, stdin: &Mutex<ChildStdin>, log: &dyn Fn(&str)) {
    st.running = false;
    st.turn_sender = None;
    if let Some(acp) = st.acp.as_mut() {
        acp.clear_pending_perms();
    }
    if status != TurnStatus::Completed {
        // A stopped or failed turn: claude's waiting steers hold nothing more.
        st.turns.steers.clear();
    }
    let open: Vec<String> = st.pending.keys().cloned().collect();
    for id in open {
        // A turn's end leaves no request waiting.
        st.stamp(Body::Cancelled { request_id: id });
    }
    if st.queue.is_empty() {
        return;
    }
    if status == TurnStatus::Completed {
        // A turn being snapshotted sends its queue when the snapshot is done;
        // a steer claude has not started yet runs as the next turn, so the
        // queue waits for that one (chat turns).
        if !st.turns.settling && !st.turns.steer_waits() {
            send_next(st, stdin, log);
        }
    } else {
        let held: Vec<Queued> = st.queue.iter_mut().filter(|q| !q.held).map(|q| {
            q.held = true;
            q.clone()
        }).collect();
        for q in held {
            let e = st.stamp(Body::Queued { images: q.metas(), id: q.id, text: q.text, held: true, sender: q.sender });
            if let Some(l) = log_line(&e) {
                log(&l);
            }
        }
    }
}

/// Send the first queued message, as a completed turn does; one that
/// cannot be written is held.
fn send_next(st: &mut State, stdin: &Mutex<ChildStdin>, log: &dyn Fn(&str)) {
    // The first message still waiting goes; held ones (a Stop held them)
    // wait for the person, however many turns end meanwhile.
    let Some(at) = st.queue.iter().position(|q| !q.held) else { return };
    let q = st.queue.remove(at);
    if !send_now(st, q.clone(), stdin, log) {
        let q = Queued { held: true, ..q };
        st.queue.insert(at, q.clone());
        st.stamp(Body::Queued { images: q.metas(), id: q.id, text: q.text, held: true, sender: q.sender });
    }
}

/// turns hook: a send that will start a turn takes the before snapshot
/// first, outside the lock and within its budget.
fn turn_prepare(state: &Mutex<State>) -> u64 {
    // The last turn's after snapshot comes first: a send that arrives while
    // it is being taken waits for it, then goes as it would have.
    // Past AFTER_BUDGET it goes anyway: a send is never stuck behind a
    // snapshot.
    let end = std::time::Instant::now() + super::turns::AFTER_BUDGET;
    while state.lock().unwrap().turns.settling && std::time::Instant::now() < end {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let cwd = {
        let st = state.lock().unwrap();
        if st.running || st.ended {
            return 0;
        }
        match &st.turns.cwd {
            Some(c) => c.clone(),
            None => return 0,
        }
    };
    let snap = super::turns::snapshot(&cwd, super::turns::BEFORE_BUDGET);
    let mut st = state.lock().unwrap();
    st.turns.prepared_next += 1;
    let token = st.turns.prepared_next;
    st.turns.prepared = Some((token, snap));
    token
}

/// After [`super::turns::STEER_GRACE`], a steer claude queued but did not
/// start as its own turn stops holding the queue: the next message goes.
/// Started only once no after snapshot is being taken: from a turn's end
/// when there is none, else from the snapshot's own end (turn_settle), so
/// a slow snapshot never outlasts it.
fn steer_grace(state: Arc<Mutex<State>>, stdin: Arc<Mutex<ChildStdin>>, log: Arc<dyn Fn(&str) + Send + Sync>) {
    std::thread::spawn(move || {
        std::thread::sleep(super::turns::STEER_GRACE);
        let mut st = state.lock().unwrap();
        if st.running || st.ended || st.turns.settling || !st.turns.drop_waiting_steers() {
            return;
        }
        log(&format!("{} chat-relay: a queued steer never started; the queue goes on", clock()));
        send_next(&mut st, &stdin, &*log);
    });
}

/// turns hook: a turn's after snapshot, on its own thread; then its
/// Checkpoint, and the queued message a completed turn left waiting.
fn turn_settle(state: Arc<Mutex<State>>, stdin: Arc<Mutex<ChildStdin>>, log: Arc<dyn Fn(&str) + Send + Sync>, cwd: PathBuf, turn: super::turns::Turn, completed: bool) {
    std::thread::spawn(move || {
        let session = state.lock().unwrap().session_id.clone();
        // A panic in the git work still settles the turn: a queued message
        // never waits on a snapshot that will not come.
        let commit = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| super::turns::finish(&cwd, &turn, &session)))
            .unwrap_or_else(|_| Err("the snapshot failed".into()));
        if let Err(e) = &commit {
            log(&format!("{} chat-relay: no snapshot after the turn: {e}", clock()));
        }
        let mut st = state.lock().unwrap();
        let b = st.turns.settled(&turn, &commit);
        st.stamp(b);
        if completed && !st.running && !st.ended {
            if !st.turns.steer_waits() {
                send_next(&mut st, &stdin, &*log);
            } else if !st.queue.is_empty() {
                // The steer's grace starts now that no snapshot runs.
                drop(st);
                steer_grace(state.clone(), stdin.clone(), log.clone());
            }
        }
    });
}

fn send_now(st: &mut State, q: Queued, stdin: &Mutex<ChildStdin>, log: &dyn Fn(&str)) -> bool {
    let payload = if let Some(acp) = st.acp.as_mut() {
        acp.prompt_request(&q.text, &q.images)
    } else {
        super::turns::user_line(&q.text, &q.images, None)
    };
    if write_claude(stdin, &payload).is_err() {
        log(&format!("{} chat-relay: could not write to child", clock()));
        return false;
    }
    if q.id.starts_with('q') {
        st.stamp(Body::Unqueued { id: q.id.clone(), sent: true });
    }
    st.turn_sender = q.sender.clone();
    let sent_id = q.id.clone();
    let e = st.stamp(Body::Sent { images: q.metas(), id: q.id, text: q.text, sender: q.sender, steer: false });
    if let Some(l) = log_line(&e) {
        log(&l);
    }
    // turns hook: the turn's before snapshot, as a Checkpoint.
    let session = st.session_id.clone();
    if let Some(b) = st.turns.started(&sent_id, &session) {
        st.stamp(b);
    }
    st.running = true;
    if let Some(c) = &st.crew {
        c.tell(&st.session_id, "working", "");
    }
    true
}

/// A reply to one client: through its writer once it has said hello.
fn send(chan: &Option<Client>, out: &mut UnixStream, v: Value) {
    match chan {
        Some(c) => {
            c.push(v.to_string().into());
        }
        None => {
            let _ = writeln!(out, "{v}");
        }
    }
}

/// Holds the chat awake while a request that needs claude is served.
struct Using(Arc<Mutex<State>>);

impl Using {
    fn new(state: &Arc<Mutex<State>>) -> Using {
        state.lock().unwrap().nap.using += 1;
        Using(state.clone())
    }
}

impl Drop for Using {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).nap.using -= 1;
    }
}

/// Whether Remote Control is off only because the chat sleeps.
fn forget_remote(state: &Mutex<State>) -> bool {
    state.lock().unwrap().nap.asleep.is_some()
}

/// One client: hello, then its requests.
fn serve(conn: UnixStream, state: Arc<Mutex<State>>, stdin: Arc<Mutex<ChildStdin>>, log: Arc<dyn Fn(&str) + Send + Sync>, zz: Arc<sleep::Sleeper>) {
    let Ok(mut out) = conn.try_clone() else { return };
    // Replies before hello are written here; after hello every line goes
    // through the client's writer, so replies and events keep their order.
    let mut chan: Option<Client> = None;
    let mut me: Option<(u64, bool)> = None;
    for line in BufReader::new(conn).lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            send(&chan, &mut out, json!({"op": "error", "error": "not JSON"}));
            continue;
        };
        let op = v.get("op").and_then(Value::as_str).unwrap_or("").to_string();
        if op == "hello" {
            if me.is_some() {
                send(&chan, &mut out, json!({"op": "error", "ref": op, "error": "already said hello"}));
                continue;
            }
            let after = v.get("after").and_then(Value::as_u64);
            let replay = v.get("replay").and_then(Value::as_bool) != Some(false);
            let full = v.get("role").and_then(Value::as_str) != Some("read");
            let (tx, rx) = std::sync::mpsc::channel::<(Arc<str>, bool)>();
            let backlog = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let Ok(w) = out.try_clone() else { return };
            let Ok(conn2) = out.try_clone() else { return };
            {
                let backlog = backlog.clone();
                std::thread::spawn(move || writer(w, rx, backlog));
            }
            // A local chat's pill offers what Ollama has now. Asked before the
            // lock: a slow answer must not hold the chat.
            let local = local_models();
            let mut st = state.lock().unwrap();
            let id = st.client_next;
            st.client_next += 1;
            let mine = Client { id, tx: tx.clone(), backlog: backlog.clone(), conn: conn2 };
            let pending: Vec<Value> = st.pending_list().into_iter().map(|e| json!(e)).collect();
            let queue: Vec<Value> = st.queue.iter().map(|q| json!({"id": q.id, "text": q.text, "held": q.held, "sender": q.sender, "images": q.metas()})).collect();
            let mut hello = json!({"op": "hello", "protocol": PROTOCOL, "model": VERSION, "next_seq": st.parser.next_seq(),
                "replay_from": st.log_from, "started": st.started, "session_id": st.session_id, "pending": pending, "queue": queue, "running": st.running,
                "effort": st.turns.effort,
                "turn_sender": st.turn_sender,
                "waited_ms": st.asked.iter().map(|(k, t)| (k.clone(), json!(t.elapsed().as_millis() as u64))).collect::<serde_json::Map<_, _>>(),
                "remote": {"state": st.remote.state, "url": st.remote.url, "detail": st.remote.detail},
                "band": st.band.tree,
                "asleep": st.nap.asleep});
            if !local.is_empty() {
                hello["models"] = json!(local);
            }
            if let Some(acp) = &st.acp {
                if !acp.models.is_empty() {
                    hello["models"] = json!(acp.models);
                }
                if !acp.efforts.is_empty() {
                    hello["efforts"] = json!(acp.efforts);
                }
            }
            mine.push(hello.to_string().into());
            // Replay and registration under one lock, so no event falls
            // between them; the lines only go into the client's channel here.
            // The lines were encoded when each event came: shared here.
            let kept = if replay { st.replay(after) } else { Vec::new() };
            for l in kept {
                mine.push_replay(l);
            }
            let Ok(conn3) = mine.conn.try_clone() else { return };
            st.clients.push(Client { id, tx, backlog, conn: conn3 });
            drop(st);
            chan = Some(mine);
            me = Some((id, full));
            continue;
        }
        let Some((_, full)) = me else {
            send(&chan, &mut out, json!({"op": "error", "ref": op, "error": "say hello first"}));
            continue;
        };
        if !full {
            send(&chan, &mut out, json!({"op": "error", "ref": op, "error": "this client is read-only"}));
            continue;
        }
        if op == "sleep" {
            let r = sleep::fall(&state, &zz, v.get("after_ms").and_then(Value::as_u64).unwrap_or(0), &*log);
            send(&chan, &mut out, match r {
                Ok(()) => json!({"op": "ok", "ref": op}),
                Err(e) => json!({"op": "error", "ref": op, "error": e}),
            });
            continue;
        }
        // What claude itself must take: a chat asleep wakes for it, and one
        // awake does not fall asleep under it.
        let using = matches!(op.as_str(), "send" | "send_now" | "set" | "remote" | "band").then(|| Using::new(&state));
        // Turning off a Remote Control that sleep already turned off only
        // forgets to turn it back on.
        let forget = op == "remote" && v.get("enabled").and_then(Value::as_bool) != Some(true) && forget_remote(&state);
        if op == "remote" {
            // This op says what it should be, not what it was before.
            state.lock().unwrap().nap.remote_back = false;
        }
        if forget {
            send(&chan, &mut out, json!({"op": "ok", "ref": op}));
            continue;
        }
        if using.is_some() {
            if let Err(e) = sleep::wake(&state, &stdin, &zz, &*log) {
                send(&chan, &mut out, json!({"op": "error", "ref": op, "error": e}));
                continue;
            }
        }
        // turns hook: the before snapshot for a send that starts a turn;
        // one the send did not use (it was queued) is let go.
        let token = if matches!(op.as_str(), "send" | "send_now") { turn_prepare(&state) } else { 0 };
        // Asks Ollama, so before handle takes the chat's lock.
        let ready = match v.get("model").and_then(Value::as_str) {
            Some(m) if op == "set" => make_local(m),
            _ => Ok(()),
        };
        let r = ready.and_then(|()| handle(&op, &v, &state, &stdin, &*log));
        band_ask(&mut state.lock().unwrap(), &stdin, &*log);
        if token != 0 {
            let mut st = state.lock().unwrap();
            if st.turns.prepared.as_ref().is_some_and(|(k, _)| *k == token) {
                st.turns.prepared = None;
            }
        }
        match r {
            Ok(extra) => {
                let mut ok = json!({"op": "ok", "ref": op});
                if let (Some(o), Some(e)) = (ok.as_object_mut(), extra) {
                    o.insert("result".into(), e);
                }
                send(&chan, &mut out, ok)
            }
            Err(e) => send(&chan, &mut out, json!({"op": "error", "ref": op, "error": e})),
        }
        if op == "quit" {
            // Asleep, no claude's exit will end the relay. A moment later,
            // as quit does: the ok goes out first.
            let (state, zz, log) = (state.clone(), zz.clone(), log.clone());
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(150));
                sleep::close(&state, &zz, &*log);
            });
        }
    }
    if let Some((id, _)) = me {
        state.lock().unwrap().clients.retain(|c| c.id != id);
    }
}

fn handle(op: &str, v: &Value, state: &Mutex<State>, stdin: &Mutex<ChildStdin>, log: &dyn Fn(&str)) -> Result<Option<Value>, String> {
    let mut st = state.lock().unwrap();
    if st.ended {
        return Err("claude has exited".into());
    }
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    match op {
        "send" => {
            let images = super::turns::images(v.get("images"))?;
            let text = s("text").filter(|t| !t.trim().is_empty() || !images.is_empty()).ok_or("send needs text")?;
            let sender = v.get("sender").cloned();
            if st.running || st.queue.iter().any(|q| !q.held) {
                let waiting: usize = st.queue.iter().flat_map(|q| &q.images).map(|i| i.size).sum::<usize>() + images.iter().map(|i| i.size).sum::<usize>();
                if !images.is_empty() && waiting > super::turns::QUEUED_IMAGES_MAX {
                    return Err("the queue already holds 100 MB of images: send this once the turn ends".into());
                }
                st.queue_next += 1;
                let q = Queued { id: format!("q{}", st.queue_next), text, sender, held: false, images };
                st.queue.push(q.clone());
                let e = st.stamp(Body::Queued { images: q.metas(), id: q.id.clone(), text: q.text, held: false, sender: q.sender });
                if let Some(l) = log_line(&e) {
                    log(&l);
                }
                return Ok(Some(json!({"queued": q.id})));
            }
            let id = format!("m{}", st.parser.next_seq());
            if !send_now(&mut st, Queued { id: id.clone(), text, sender, held: false, images }, stdin, log) {
                return Err("could not write to claude".into());
            }
            Ok(Some(json!({"sent": id})))
        }
        // chat turns: a message into the running turn, which claude takes at
        // its next step; the queue and the turn's snapshots are untouched.
        "steer" => {
            if st.acp.is_some() {
                return Err("this chat does not support steering mid-turn; queue the message instead".into());
            }
            let images = super::turns::images(v.get("images"))?;
            let text = s("text").filter(|t| !t.trim().is_empty() || !images.is_empty()).ok_or("steer needs text")?;
            if !st.running {
                return Err("no turn is running: send it instead".into());
            }
            let id = format!("s{}", st.parser.next_seq());
            let u = uuid();
            write_claude(stdin, &super::turns::user_line(&text, &images, Some(&u)))?;
            st.turns.steers.push((u, id.clone(), false));
            let metas = images.iter().map(super::turns::Image::meta).collect();
            // Whoever steers a turn is here for it.
            st.turn_sender = v.get("sender").cloned();
            let e = st.stamp(Body::Sent { id: id.clone(), text, sender: v.get("sender").cloned(), images: metas, steer: true });
            if let Some(l) = log_line(&e) {
                log(&format!("{l} (steer)"));
            }
            Ok(Some(json!({"sent": id})))
        }
        "send_now" | "cancel" => {
            let id = s("id").ok_or("needs id")?;
            let i = st.queue.iter().position(|q| q.id == id).ok_or("no such queued message")?;
            if op == "cancel" {
                st.queue.remove(i);
                st.stamp(Body::Unqueued { id, sent: false });
                return Ok(None);
            }
            if st.running {
                return Err("a turn is running; it goes when the turn ends".into());
            }
            // chat turns: serve waited out the last turn's after snapshot
            // (turn_prepare, up to AFTER_BUDGET); past that it goes anyway, as
            // a send does.
            let q = st.queue.remove(i);
            if !send_now(&mut st, q, stdin, log) {
                return Err("could not write to claude".into());
            }
            Ok(None)
        }
        "answer" => {
            let id = s("request_id").ok_or("answer needs request_id")?;
            if st.closed.contains(&id) {
                return Err("already answered".into());
            }
            if !st.pending.contains_key(&id) {
                return Err("no such request".into());
            }
            let response = v.get("response").cloned().ok_or("answer needs response")?;
            if let Some(acp) = st.acp.as_mut() {
                let rpc = acp.permission_response(&id, &response)?;
                write_claude(stdin, &rpc)?;
                if let Some(c) = &st.crew {
                    c.tell(&st.session_id, "working", "");
                }
            } else {
                write_claude(stdin, &json!({"type": "control_response", "response": {"subtype": "success", "request_id": id, "response": response}}))?;
            }
            let by = s("by");
            let e = st.stamp(Body::Answered { request_id: id, by, answer: Some(answer_kept(&response)) });
            if let Some(l) = log_line(&e) {
                log(&format!("{l} {}", response.get("behavior").and_then(Value::as_str).unwrap_or("")));
            }
            Ok(None)
        }
        "quit" => {
            // claude's group gets TERM, as the relay's own stop sends; its
            // exit closes the socket and the relay, and leaves the pane's
            // shell for whatever is typed next.
            st.quit = true;
            let pid = st.pid;
            if pid > 0 {
                // A moment later: the ok goes out first, before claude's
                // exit closes every client.
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(150));
                    unsafe { libc::kill(-pid, libc::SIGTERM) };
                    // As stop does: a claude that ignores TERM goes after
                    // 3 seconds.
                    let end = std::time::Instant::now() + std::time::Duration::from_secs(3);
                    while unsafe { libc::kill(pid, 0) } == 0 && std::time::Instant::now() < end {
                        std::thread::sleep(std::time::Duration::from_millis(20));
                    }
                    if unsafe { libc::kill(pid, 0) } == 0 {
                        unsafe { libc::kill(-pid, libc::SIGKILL) };
                    }
                });
            }
            log(&format!("{} chat-relay: asked to quit; stopping claude", clock()));
            Ok(None)
        }
        "remote" => {
            if st.acp.is_some() {
                return Err("Remote Control is only available for Claude Code".into());
            }
            let on = v.get("enabled").and_then(Value::as_bool).ok_or("remote needs enabled: true or false")?;
            let mut request = json!({"subtype": "remote_control", "enabled": on});
            if let Some(n) = s("name").filter(|n| !n.trim().is_empty()) {
                request["name"] = json!(n);
                st.nap.remote_name = Some(n);
            }
            let id = uuid();
            st.sent_requests.insert(id.clone(), "remote_control".into());
            write_claude(stdin, &json!({"type": "control_request", "request_id": id, "request": request}))?;
            st.remote_asked = Some((id.clone(), on));
            if on && st.remote.state != "connected" {
                st.stamp(Body::Remote { state: "connecting".into(), url: None, detail: None });
            }
            log(&format!("{} remote control {}", clock(), if on { "on" } else { "off" }));
            Ok(Some(json!({"request_id": id})))
        }
        // chat band: a press or typing in the band, back to the mod that
        // drew it.
        "band" => {
            if st.acp.is_some() || !st.band.attached || st.band.off {
                return Err("this chat's Claude Code draws no band".into());
            }
            let request = super::band::page_request(v)?;
            let id = uuid();
            st.sent_requests.insert(id.clone(), "ui_band".into());
            write_claude(stdin, &json!({"type": "control_request", "request_id": id, "request": request}))?;
            Ok(Some(json!({"request_id": id})))
        }
        // Asleep, nothing runs to stop.
        "interrupt" if st.nap.asleep.is_some() => Ok(None),
        "interrupt" => {
            if let Some(acp) = &st.acp {
                write_claude(stdin, &acp.cancel_notification())?;
            } else {
                let id = uuid();
                st.sent_requests.insert(id.clone(), "interrupt".into());
                write_claude(stdin, &json!({"type": "control_request", "request_id": id, "request": {"subtype": "interrupt"}}))?;
            }
            log(&format!("{} interrupt sent", clock()));
            Ok(None)
        }
        "set" => {
            if let Some(acp) = st.acp.as_mut() {
                if let Some(m) = s("model") {
                    let req = acp.set_config_request("model", &m);
                    write_claude(stdin, &req)?;
                    log(&format!("{} set_model {m}", clock()));
                    return Ok(None);
                } else if let Some(m) = s("permission_mode") {
                    let req = acp.set_mode_request(&m);
                    write_claude(stdin, &req)?;
                    log(&format!("{} set_permission_mode {m}", clock()));
                    return Ok(None);
                } else if let Some(level) = s("effort") {
                    let req = acp.set_config_request("thought_level", &level);
                    write_claude(stdin, &req)?;
                    log(&format!("{} effort {level}", clock()));
                    return Ok(None);
                } else {
                    return Err("set needs model, permission_mode or effort".into());
                }
            }
            let (sub, key, val) = if let Some(m) = s("model") {
                ("set_model", "model", m)
            } else if let Some(m) = s("permission_mode") {
                ("set_permission_mode", "mode", m)
            } else if let Some(level) = s("effort") {
                // chat turns: effort, through claude's apply_flag_settings.
                let request = super::turns::effort_request(&level)?;
                let id = uuid();
                st.sent_requests.insert(id.clone(), "apply_flag_settings".into());
                write_claude(stdin, &json!({"type": "control_request", "request_id": id, "request": request}))?;
                st.turns.effort_asked = Some((id.clone(), level.clone()));
                log(&format!("{} effort {level}", clock()));
                // The level holds once claude acknowledges this request.
                return Ok(Some(json!({"request_id": id})));
            } else {
                return Err("set needs model, permission_mode or effort".into());
            };
            let id = uuid();
            st.sent_requests.insert(id.clone(), sub.into());
            write_claude(stdin, &json!({"type": "control_request", "request_id": id, "request": {"subtype": sub, key: val}}))?;
            if sub == "set_permission_mode" {
                st.mode_asked = Some((id.clone(), val.clone()));
            } else {
                st.nap.model_asked = Some((id.clone(), val.clone()));
            }
            log(&format!("{} {sub} {val}", clock()));
            Ok(None)
        }
        "shell" => {
            // A command the person ran from the chat's command mode: the app
            // runs it and says when it starts and ends; the relay keeps it
            // in the feed. Claude is not told.
            let id = s("id").filter(|i| !i.is_empty() && i.len() <= 64).ok_or("shell needs an id")?;
            let cmd = s("cmd").filter(|c| !c.trim().is_empty()).ok_or("shell needs a cmd")?;
            let state = s("state").filter(|x| matches!(x.as_str(), "run" | "done" | "lost")).ok_or("shell's state is run, done or lost")?;
            let code = v.get("code").and_then(Value::as_i64).map(|c| c as i32);
            let n = |k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
            let out = s("out").unwrap_or_default();
            if out.len() > SHELL_OUT_MAX || cmd.len() > SHELL_OUT_MAX {
                return Err("a shell entry keeps at most 64 KB of output".into());
            }
            st.stamp(Body::Shell { id, cmd, state, cwd: s("cwd").unwrap_or_default(), code, out, more: n("more"), ms: n("ms") });
            Ok(None)
        }
        "aside" => {
            // A side question to the Bosun (/btw): the app asks it and says
            // when the answer comes; the relay keeps it in the feed. Claude
            // is not told.
            let id = s("id").filter(|i| !i.is_empty() && i.len() <= 64).ok_or("aside needs an id")?;
            let question = s("question").filter(|q| !q.trim().is_empty()).ok_or("aside needs a question")?;
            let state = s("state").filter(|x| matches!(x.as_str(), "asking" | "answered" | "failed")).ok_or("aside's state is asking, answered or failed")?;
            let answer = s("answer").unwrap_or_default();
            let sources = v.get("sources").and_then(Value::as_array).cloned().unwrap_or_default();
            if question.len() + answer.len() + Value::Array(sources.clone()).to_string().len() > SHELL_OUT_MAX {
                return Err("an aside keeps at most 64 KB".into());
            }
            st.stamp(Body::Aside { id, question, state, answer, sources, why: s("why").unwrap_or_default() });
            Ok(None)
        }
        _ => Err(format!("unknown op {op:?}")),
    }
}

/// The most of a shell entry's output (and command) the relay keeps.
pub const SHELL_OUT_MAX: usize = 64 * 1024;

/// A HUP, TERM or INT that reached the thread starting claude (the one
/// thread with them unblocked, for the moment it runs): kept, so run acts
/// on it once claude has started, instead of the default action ending the
/// relay mid-start. 0 for none.
static EARLY_SIGNAL: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

extern "C" fn note_signal(sig: libc::c_int) {
    EARLY_SIGNAL.store(sig, std::sync::atomic::Ordering::SeqCst);
}

/// Run until claude exits or the relay is hung up, then clean up: what
/// `seamux chat-relay` does. Its exit code is claude's, or 0 after a quit.
pub fn run(opts: Opts) -> i32 {
    run_with(opts, None)
}

/// `run`, sending `prompt` first as the person's message when given.
pub fn run_with(opts: Opts, prompt: Option<String>) -> i32 {
    run_first(opts, prompt, None, None)
}

/// `run_with`, first asking for permission mode `mode` (none for claude's
/// own) and turning Remote Control on, named `remote`, when given.
pub fn run_first(opts: Opts, prompt: Option<String>, remote: Option<String>, mode: Option<String>) -> i32 {
    run_first_with(opts, Protocol::Claude, prompt, remote, mode)
}

/// `run_first`, choosing `protocol` (Claude stream-json or ACP).
pub fn run_first_with(opts: Opts, protocol: Protocol, prompt: Option<String>, remote: Option<String>, mode: Option<String>) -> i32 {
    let stdio = opts.stdio;
    // Hangups and kills go to one thread, so the relay stops claude and
    // removes its socket instead of dying mid-write.
    let mut set: libc::sigset_t = unsafe { std::mem::zeroed() };
    unsafe {
        libc::sigemptyset(&mut set);
        for s in [libc::SIGHUP, libc::SIGTERM, libc::SIGINT] {
            libc::sigaddset(&mut set, s);
        }
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        // A handler, not the default: one that lands on the start thread is
        // noted (EARLY_SIGNAL). exec puts handled signals back to their
        // default, so claude still dies on a TERM.
        for s in [libc::SIGHUP, libc::SIGTERM, libc::SIGINT] {
            libc::signal(s, note_signal as extern "C" fn(libc::c_int) as libc::sighandler_t);
        }
    }
    let relay = match Relay::start_with(opts, protocol) {
        Ok(r) => Arc::new(r),
        Err(e) => {
            say(&mut std::io::stderr(), &e);
            return 1;
        }
    };
    if let Some(m) = mode.filter(|m| !m.trim().is_empty()) {
        if let Err(e) = relay.mode(&m) {
            say(&mut std::io::stderr(), &format!("chat-relay: permission mode {m} was not asked for: {e}"));
        }
    }
    if let Some(name) = remote.filter(|n| !n.trim().is_empty()) {
        if let Err(e) = relay.remote(&name) {
            say(&mut std::io::stderr(), &format!("chat-relay: Remote Control was not turned on: {e}"));
        }
    }
    if let Some(p) = prompt.filter(|p| !p.trim().is_empty()) {
        if let Err(e) = relay.send(&p) {
            say(&mut std::io::stderr(), &format!("chat-relay: the first prompt was not sent: {e}"));
        }
    }
    if stdio {
        // Lines in go to claude as they are; the end of stdin ends claude.
        let relay = relay.clone();
        std::thread::spawn(move || {
            // record.py's lines go straight to claude: the relay's own
            // running, queue and cards don't follow them (no socket client
            // sends while it records).
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                match serde_json::from_str::<Value>(&line) {
                    Ok(v) => {
                        if relay.forward(&v).is_err() {
                            break;
                        }
                    }
                    Err(e) if !line.trim().is_empty() => say(&mut std::io::stderr(), &format!("chat-relay: stdin line is not JSON, not sent ({e}): {}", clip(&line, 120))),
                    Err(_) => {}
                }
            }
            relay.stop();
        });
    }
    {
        let relay = relay.clone();
        std::thread::spawn(move || {
            // One that came while claude was starting stops it now; any later
            // one waits, blocked, for sigwait.
            if EARLY_SIGNAL.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                let mut sig: libc::c_int = 0;
                unsafe { libc::sigwait(&set, &mut sig) };
            }
            relay.stop();
        });
    }
    let code = relay.wait();
    if relay.state.lock().unwrap().quit {
        0
    } else {
        code
    }
}

/// The models a chat on Ollama can switch to; none for any other chat.
fn local_models() -> Vec<super::acp::ModelOption> {
    if std::env::var_os(crate::ollama::MARK).is_none() {
        return Vec::new();
    }
    let Ok(have) = crate::ollama::models() else {
        // Its own model only: with none, the page would offer Claude's.
        let id = std::env::var("ANTHROPIC_MODEL").unwrap_or_default();
        return vec![super::acp::ModelOption { name: crate::ollama::shown(&id).to_string(), id }];
    };
    have.into_iter().map(|m| super::acp::ModelOption { id: crate::ollama::ours(&m.tag), name: m.tag }).collect()
}

/// A local chat's usage as it is: the model's own window, not the larger one
/// Claude Code was told (crate::ollama), and no price, since none is paid.
fn true_usage(b: &mut Body, window: u64) {
    if let Body::Usage { context_window, cost_usd, .. } = b {
        *context_window = window;
        *cost_usd = 0.0;
    }
}

/// A local chat is about to switch to `id`: its entry has to be in Ollama.
fn make_local(id: &str) -> Result<(), String> {
    if std::env::var_os(crate::ollama::MARK).is_none() {
        return Ok(());
    }
    match crate::ollama::models()?.iter().find(|m| crate::ollama::ours(&m.tag) == id) {
        Some(m) => crate::ollama::make(m),
        None => Err(format!("this chat runs on Ollama's local models, and {id} isn't one of them")),
    }
}

/// The installed model that entry `id` was made from.
fn local_tag(id: &str) -> Option<String> {
    std::env::var_os(crate::ollama::MARK)?;
    crate::ollama::models().ok()?.into_iter().map(|m| m.tag).find(|t| crate::ollama::ours(t) == id)
}

/// After a local chat's model changes, its pane file names the new one's
/// profile, so a restart or a resume comes back on it.
fn keep_local_model(c: &Crew, tag: &str) {
    let Some(was) = crate::status::read(&c.panes, &c.pane) else { return };
    let Some(name) = was.profile.as_deref().and_then(|p| crate::ollama::renamed(p, tag)) else { return };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    crate::status::update(&c.panes, &c.ws, &c.pane, "", now, |p| {
        p.profile = Some(name);
        p.model = Some(crate::ollama::ours(tag));
    });
}

/// `seamux chat-relay [--socket PATH | --pane ID] [--cwd DIR] [--quiet] [--protocol claude|acp] [--resume ID] [--model MODEL] [--prompt TEXT] [--remote NAME] [--mode MODE] -- CMD ARGS..`
pub fn main(args: &[String]) -> i32 {
    let mut socket = None;
    let mut prompt = None;
    let mut remote = None;
    let mut mode = None;
    let mut cwd = None;
    let mut protocol_name = None;
    let mut resume = None;
    let mut model = None;
    let mut quiet = false;
    let mut log_to_stderr = false;
    let mut stdio = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" => {
                i += 1;
                socket = args.get(i).map(PathBuf::from);
            }
            "--pane" => {
                i += 1;
                socket = args.get(i).map(|p| socket_path(p));
            }
            "--cwd" => {
                i += 1;
                cwd = args.get(i).map(PathBuf::from);
            }
            "--protocol" => {
                i += 1;
                protocol_name = args.get(i).cloned();
            }
            "--resume" => {
                i += 1;
                resume = args.get(i).cloned();
            }
            "--model" => {
                i += 1;
                model = args.get(i).cloned();
            }
            "--prompt" => {
                i += 1;
                prompt = args.get(i).cloned();
            }
            "--remote" => {
                i += 1;
                remote = args.get(i).cloned();
            }
            "--mode" => {
                i += 1;
                mode = args.get(i).cloned();
            }
            "--quiet" => quiet = true,
            "--stdio" => stdio = true,
            "--log-stderr" => log_to_stderr = true,
            "-h" | "--help" => {
                println!("usage: seamux chat-relay [--socket PATH | --pane ID] [--cwd DIR] [--quiet] [--log-stderr] [--stdio] [--protocol claude|acp] [--resume ID] [--model MODEL] [--prompt TEXT] [--remote NAME] [--mode MODE] -- CMD ARGS..");
                return 0;
            }
            "--" => {
                i += 1;
                break;
            }
            other => {
                eprintln!("chat-relay: unknown argument {other:?}");
                return 2;
            }
        }
        i += 1;
    }
    let protocol = match protocol_name.as_deref() {
        None | Some("claude") => Protocol::Claude,
        Some("acp") => Protocol::Acp { resume, model },
        Some(other) => {
            eprintln!("chat-relay: unknown --protocol {other:?} (expected claude or acp)");
            return 2;
        }
    };
    let argv = args[i.min(args.len())..].to_vec();
    let socket = socket.or_else(|| crate::py::env_or("SEAMUX_PANE_ID").map(|p| socket_path(&p)))
        // Out of a pane, --stdio needs no name: a socket of its own.
        .or_else(|| stdio.then(|| socket_path(&format!("stdio{}", std::process::id()))));
    let Some(socket) = socket else {
        eprintln!("chat-relay: say --socket or --pane (or run in a pane, with SEAMUX_PANE_ID set)");
        return 2;
    };
    // chat turns: a relay in a pane snapshots its turns in the pane's folder.
    let crew = Crew::from_env();
    let cwd = cwd.or_else(|| crew.as_ref().and_then(|_| std::env::current_dir().ok()));
    run_first_with(Opts { socket, argv, cwd, log_to_stderr: log_to_stderr || stdio, quiet, stdio, crew }, protocol, prompt, remote, mode)
}

/// Bind `sock` so no other user can connect before it is private: in a
/// fresh 0700 folder beside it, made 0600 there, then renamed into place.
/// Not by setting the umask, which is the whole process's and would change
/// the mode of anything another thread creates meanwhile. When the folder's
/// path would not fit a socket, bind in place: `sock`'s own folder is then
/// the only guard, which `start` makes 0700 when it creates it.
fn bind_private(sock: &Path) -> Result<UnixListener, String> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    let err = |e: std::io::Error| format!("chat-relay: bind {}: {e}", sock.display());
    let private = |p: &Path| -> Result<(), String> {
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600)).map_err(|e| format!("chat-relay: could not make {} private: {e}", p.display()))
    };
    let dir = sock.parent().unwrap_or(Path::new("."));
    let tmp = dir.join(format!(".b{}{}", std::process::id(), &uuid()[..6]));
    let at = tmp.join("s");
    if !fits(&at) {
        // Only where no other user can reach the socket before its chmod:
        // a folder of the relay's user that only that user can enter.
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(dir).map_err(err)?;
        if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::getuid() } {
            return Err(format!("chat-relay: {} is long enough that the socket must be made in place, and {} is not private (0700): give a shorter --socket", sock.display(), dir.display()));
        }
        let l = UnixListener::bind(sock).map_err(err)?;
        if let Err(e) = private(sock) {
            let _ = std::fs::remove_file(sock);
            return Err(e);
        }
        return Ok(l);
    }
    std::fs::DirBuilder::new().mode(0o700).create(&tmp).map_err(err)?;
    let done = (|| {
        let l = UnixListener::bind(&at).map_err(err)?;
        private(&at)?;
        std::fs::rename(&at, sock).map_err(err)?;
        Ok(l)
    })();
    let _ = std::fs::remove_file(&at);
    let _ = std::fs::remove_dir(&tmp);
    done
}

/// A path's length check, for callers that build their own socket path.
pub fn fits(path: &Path) -> bool {
    path.as_os_str().len() <= SUN_PATH_MAX
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applied_effort_is_read_from_a_get_settings_answer() {
        let answer = |effort: &str| json!({"type": "control_response", "response": {"subtype": "success", "request_id": "r1", "response": {"effective": {"effortLevel": "low"}, "applied": {"model": "claude-fable-5-2", "effort": effort}}}}).to_string();
        // The applied level, not the settings file's: a model's own setting wins.
        assert_eq!(applied_effort(&answer("medium")).as_deref(), Some("medium"));
        assert_eq!(applied_effort(&answer("xhigh")).as_deref(), Some("xhigh"));
        assert_eq!(applied_effort(&answer("auto")), None, "a level the pill doesn't offer");
        assert_eq!(applied_effort(r#"{"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{}}}"#), None);
        assert_eq!(applied_effort("not json"), None);
    }

    #[test]
    fn the_tty_log_shows_no_control_characters() {
        let osc = "title \u{1b}]0;pwned\u{7}then \u{1b}[2Aup\r\nnext";
        let s = clip(osc, 200);
        assert!(!s.chars().any(|c| c.is_control()), "{s:?}");
        assert!(s.contains("title") && s.contains("next"));
        assert_eq!(printable("a\u{1b}b"), "a?b");
    }

    #[test]
    fn keep_awake_holds_one_command_while_wanted_and_lets_go_after() {
        let alive = |pid: u32| unsafe { libc::kill(pid as i32, 0) } == 0;
        let mut k = KeepAwake::with(vec!["sleep".into(), "30".into()]);
        k.set(false);
        assert_eq!(k.held(), None);
        k.set(true);
        let pid = k.held().expect("held while wanted");
        k.set(true);
        assert_eq!(k.held(), Some(pid), "one command, not a new one each poll");
        k.set(false);
        assert_eq!(k.held(), None);
        assert!(!alive(pid), "stopped once not wanted");
        // A held command that exits on its own is started again.
        let mut short = KeepAwake::with(vec!["true".into()]);
        short.set(true);
        let first = short.held().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(200));
        short.set(true);
        assert!(short.held().is_some_and(|p| p != first));
        // Dropping it lets go too.
        let mut d = KeepAwake::with(vec!["sleep".into(), "30".into()]);
        d.set(true);
        let pid = d.held().unwrap();
        drop(d);
        assert!(!alive(pid));
    }
}

#[cfg(test)]
mod local_tests {
    use super::*;

    #[test]
    fn a_local_turn_says_its_real_window_and_costs_nothing() {
        let mut p = Parser::starting_at(1);
        p.local = true;
        p.line(r#"{"type":"assistant","message":{"id":"m","role":"assistant","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":6100}}}"#);
        let end = r#"{"type":"result","subtype":"success","total_cost_usd":0.12,"usage":{"input_tokens":15110,"output_tokens":9},"modelUsage":{"regatta/a:1":{"inputTokens":15110,"contextWindow":45768}}}"#;
        let mut of = |w: u64| {
            let mut e = p.line(end).remove(0).body;
            true_usage(&mut e, w);
            match e {
                Body::Usage { context_tokens, context_window, cost_usd, .. } => (context_tokens, context_window, cost_usd),
                b => panic!("{b:?}"),
            }
        };
        assert_eq!(of(32_768), (6100, 32_768, 0.0), "the last request, not the turn's sum");
        assert_eq!(of(32_768).0, 0, "a turn that asked nothing says nothing");
    }

    #[test]
    fn a_local_chats_pane_follows_its_model() {
        let d = std::env::temp_dir().join(format!("relay-local-{}", std::process::id()));
        let c = |pane: &str| Crew { hook: vec![], notes: d.clone(), ws: "W".into(), pane: pane.into(), panes: d.clone() };
        for (pane, profile) in [("A", "ollama-full:a:1"), ("B", "lab")] {
            crate::status::update(&d, "W", pane, "", 1, |p| p.profile = Some(profile.into()));
            keep_local_model(&c(pane), "b:2");
        }
        let of = |pane: &str| crate::status::read(&d, pane).unwrap();
        assert_eq!((of("A").profile.as_deref(), of("A").model.as_deref()), (Some("ollama-full:b:2"), Some("regatta/b:2")));
        assert_eq!((of("B").profile.as_deref(), of("B").model), (Some("lab"), None), "a router profile keeps its own");
        let _ = std::fs::remove_dir_all(&d);
    }
}
