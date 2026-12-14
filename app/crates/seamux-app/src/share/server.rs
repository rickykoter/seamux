//! The share server: HTTP and WebSocket on std::net, bound to 127.0.0.1 on
//! a random port, a thread per connection, as crew's intent server is
//! (crew-board/src/server.rs). A tunnel carries guests to it; nothing else
//! can reach it.
//!
//! A guest's way in: GET /ws upgrades (the Host must be one this share
//! answers to, and a browser's Origin must match it), then the first message
//! is a knock {t:"knock", name, token, cols, rows}. A token that is neither
//! invite is refused at once. A good one waits, as a knock the host sees,
//! until the host allows or denies it or `knock_wait` passes. An allowed
//! guest gets a tmux client of its own (Pty::attach_guest): its redraws go
//! down as binary messages, its keys come up as binary messages, and a
//! {t:"resize"} sizes only its own client. A read-only guest's connection
//! holds no writer to its client at all, so it types nothing: this server
//! is what enforces read-only, since tmux's own read-only flag is off by
//! default (Options::tmux_read_only says why).
//!
//! A read-write guest may also send a whole prompt ({t:"prompt", text}).
//! It waits in the share's queue (prompts.rs), logged with who sent it, and
//! a thread of its own delivers it to the pane, one at a time and in order,
//! through `Options::deliver`: by default a bracketed paste of
//! "[Name] text" and Enter. Every guest and the host see the queue.
//!
//! Raw keys (a permission prompt's digits, Esc, a menu) go one guest at a
//! time: a read-write guest's keys reach their tmux client only while they
//! hold the turn. {t:"turn", take:true} claims it only when it is free;
//! it lapses after TURN_LAPSE without a key, on {t:"turn", release:true},
//! when its holder leaves, or when the host clears it. Every guest hears
//! {t:"turn", holder} on each change. The host's own keys never need it.
//!
//! When the pane's Claude runs with the share channel (crew-core's
//! share_channel, `Options::channel` names its socket), a thread keeps a
//! connection to it and sends a probe; once Claude's reply carries the
//! probe's nonce back, the channel is live and prompts go through it, with
//! the sender as meta, instead of the paste. Claude Code queues a channel
//! message itself and leaves its dialogs alone, so a live channel holds
//! nothing. Any error on the channel ends it, and that prompt and the rest
//! go by paste again.
//!
//! Every guest has a queue its own writer thread drains, so a slow guest
//! stalls nobody else; a full queue ends that guest. Presence (who is in,
//! who is typing) goes to every guest and, through `on_change`, to the host.
//! The share ends on stop(), when the invites expire, or when the app quits.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::io::BufRead;
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use serde_json::{json, Value};

use super::invite::{clean_name, Invites, Level};
use super::pages::{self, PageList};
use super::prompts::{self, PromptView, Queue};
use super::ws::{self, Message};
use crate::pty::{Pty, Target};

/// At most this many connections at once (guests, knocks, page loads).
pub const MAX_CONNS: usize = 32;
/// At most this many knocks waiting on the host at once.
pub const MAX_KNOCKS: usize = 8;
/// A request head larger than this is refused.
const MAX_HEAD: usize = 8 * 1024;
/// How long a connection has, in all, to send its request head, and then a
/// socket its knock (Options::hello_wait's default): one deadline each, not
/// a timeout per read, so a peer that trickles bytes or pings cannot hold a
/// slot without a token.
const HELLO_WAIT: Duration = Duration::from_secs(10);
/// The largest knock: a name, a token, a size.
const KNOCK_MAX: usize = 4096;
/// How often a waiting knock looks whether its guest has gone.
const KNOCK_LOOK: Duration = Duration::from_millis(500);
/// A guest's outgoing queue: past this many messages behind, it is ended.
const QUEUE: usize = 256;
/// A guest counts as typing for this long after a key.
const TYPING_FOR: Duration = Duration::from_secs(2);
/// The turn for raw keys lapses after this long without a key from its holder.
pub const TURN_LAPSE: Duration = Duration::from_secs(20);
/// A guest without the turn hears who holds it at most this often.
const TURN_NEEDED_GAP: Duration = Duration::from_secs(2);
/// How long one write to a peer may block: a peer that stops reading loses
/// its connection, and its slot, after this.
const WRITE_WAIT: Duration = Duration::from_secs(15);
/// How often each guest is pinged: an idle terminal sends nothing, and a
/// tunnel or proxy drops a socket that stays silent (Cloudflare's idle limit
/// is about 100 seconds). A guest gone without a word fails the write.
const PING_EVERY: Duration = Duration::from_secs(30);
/// How often the shared session is looked for: when it is gone, the share ends.
const SESSION_LOOK: Duration = Duration::from_secs(3);
/// How many of a chat guest's commands may run at once (plan chat-share).
pub const CHAT_OPS_AT_ONCE: usize = 4;
/// How many chat attaches a guest may make in ATTACH_WINDOW: each opens a
/// relay connection and replays the chat, and a page attaches only when it
/// loads, reconnects or reattaches.
pub const ATTACHES_PER_WINDOW: usize = 8;
const ATTACH_WINDOW: Duration = Duration::from_secs(10);

/// The most history rows one request may ask for: the history-limit the app
/// sets on its sessions (pty.rs).
pub const HISTORY_MAX_LINES: u64 = 10_000;
/// The least time between one guest's history requests: one sooner is dropped.
pub const HISTORY_GAP: Duration = Duration::from_millis(250);
/// The most bytes of history in one reply, as sent (JSON-escaped): past it,
/// the oldest rows go. Small beside a frame's 4 MiB cap, so one reply holds
/// the writer only briefly while the pane's redraws queue behind it.
pub const HISTORY_MAX_BYTES: usize = 512 << 10;

/// Knock and guest ids, unique across every share this process runs: a
/// banner left from an earlier share names an id no later knock can have.
static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub type OnChange = Arc<dyn Fn() + Send + Sync>;

/// The guest page's files, by path under the built UI ("guest.html",
/// "assets/guest-1a2b.js"): bytes and MIME type. The app reads them from
/// its bundle; a test reads app/dist.
pub type Assets = Arc<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

/// Assets read from a built UI folder on disk (app/dist), for tests and
/// for a dev build whose bundle has no copy.
pub fn assets_from_dir(dir: std::path::PathBuf) -> Assets {
    Arc::new(move |path: &str| {
        let bytes = std::fs::read(dir.join(path)).ok()?;
        Some((bytes, mime_of(path).to_string()))
    })
}

/// The MIME type for a built asset's name.
pub fn mime_of(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

pub struct Options {
    pub target: Target,
    /// How long the invites (and so the share) last.
    pub ttl: Duration,
    /// How long a knock waits for the host before it is turned away.
    pub knock_wait: Duration,
    /// How long a connection has for its request head, and then its knock.
    pub hello_wait: Duration,
    /// Called (off the lock) whenever what `state()` returns may have changed.
    pub on_change: OnChange,
    /// Attach read-only guests with tmux's read-only flag. Off by default:
    /// tmux runs a command from outside any client (seamux's own send-keys,
    /// answering Claude from a notification, say) through an attached
    /// client, and with a read-only one attached it can refuse it ("client
    /// is read-only"). A read-only guest still types nothing: the server
    /// drops every key they send.
    pub tmux_read_only: bool,
    /// The guest page's files. None serves a placeholder at /.
    pub assets: Option<Assets>,
    /// What guests see the share called (the workspace's title).
    pub title: String,
    /// The workspace's plan and review pages guests may read. None: none.
    pub pages: Option<PageList>,
    /// The shared pane's Claude transcript, looked up on each history
    /// request (a new session or /clear changes it). None: tmux's only.
    pub transcript: Option<TranscriptOf>,
    /// The pages only the host's switch lets guests read (extras.rs):
    /// charts, pictures and recordings, evidence, scenarios, artifact links.
    /// Built only while `extras` is on.
    pub extra_pages: Option<PageList>,
    /// The host's switch, off for each new share (Share::set_extras).
    pub extras: Arc<std::sync::atomic::AtomicBool>,
    /// The folder the share's prompt log goes in (crew's state folder).
    /// None: the prompts are kept in memory only.
    pub prompt_log: Option<std::path::PathBuf>,
    /// The pane the log is named for (its surface id; the session's name
    /// by default).
    pub log_key: String,
    /// How a prompt reaches the pane: given the sender and the text, it
    /// returns the way it went ("paste") or why it could not.
    pub deliver: Deliver,
    /// Why prompts must wait right now, or "" (prompts::hold_reason). Asked
    /// before each delivery, off the lock. None: they never wait.
    pub hold: Option<Hold>,
    /// The pane's share-channel socket (share_channel::sock_for). None: no
    /// channel, prompts always go by `deliver`.
    pub channel: Option<std::path::PathBuf>,
    /// How long the turn for raw keys lasts without a key (TURN_LAPSE).
    pub turn_lapse: Duration,
    /// A chat pane's share (plan chat-share): guests get the chat's relay
    /// lines and run its allowed commands (chat.rs) instead of a tmux
    /// client. `target` is still the tmux session the relay runs in, which
    /// says when the share's pane has gone. None: a terminal share.
    pub chat: Option<super::chat::ChatPane>,
}

pub type Hold = Arc<dyn Fn() -> String + Send + Sync>;

/// Who a prompt is from, as delivery sees it.
#[derive(Clone, Debug, PartialEq)]
pub struct Sender {
    pub id: u64,
    pub name: String,
    /// What sent it: "guest" for a share's guest.
    pub kind: String,
}

pub type Deliver = Arc<dyn Fn(&Sender, &str) -> Result<String, String> + Send + Sync>;

/// The default delivery: "[Name] text" pasted into the pane (a bracketed
/// paste when it has a line break, so it stays one prompt), then Enter.
pub fn paste_into(target: Target) -> Deliver {
    Arc::new(move |from: &Sender, text: &str| {
        crew_core::bosun::supervise::type_line(&target, &crew_core::share_log::labeled(&from.name, text))?;
        Ok("paste".into())
    })
}

/// Where the shared pane's Claude session keeps its transcript, if it has one.
pub type TranscriptOf = Arc<dyn Fn() -> Option<std::path::PathBuf> + Send + Sync>;

impl Options {
    pub fn new(target: Target) -> Options {
        Options {
            assets: None,
            pages: None,
            transcript: None,
            extra_pages: None,
            extras: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            title: target.session.clone(),
            prompt_log: None,
            log_key: target.session.clone(),
            deliver: paste_into(target.clone()),
            hold: None,
            channel: None,
            turn_lapse: TURN_LAPSE,
            chat: None,
            target,
            ttl: Duration::from_secs(12 * 3600),
            knock_wait: Duration::from_secs(120),
            hello_wait: HELLO_WAIT,
            on_change: Arc::new(|| {}),
            tmux_read_only: false,
        }
    }
}

/// Why a share or a guest ended, as the guest page is told.
pub mod why {
    pub const STOPPED: &str = "stopped";
    pub const EXPIRED: &str = "expired";
    pub const KICKED: &str = "kicked";
    pub const EXITED: &str = "exited";
    pub const SLOW: &str = "slow";
}

enum Out {
    Text(String),
    Binary(Vec<u8>),
    Ping,
    Pong(Vec<u8>),
    Close(u16),
}

struct Knock {
    id: u64,
    name: String,
    level: Level,
    at: Instant,
}

struct Guest {
    id: u64,
    name: String,
    level: Level,
    last_key: Option<Instant>,
    typing: bool,
    out: SyncSender<Out>,
    sock: TcpStream,
    /// This guest's key to the workspace's pages (pages.rs), good while
    /// they are in.
    page_key: String,
}

struct State {
    invites: Invites,
    hosts: Vec<String>,
    knocks: Vec<Knock>,
    answers: HashMap<u64, bool>,
    guests: Vec<Guest>,
    ended: Option<&'static str>,
    prompts: Queue,
    /// Who holds the turn for raw keys, and their last key (or the claim).
    turn: Option<(TurnView, Instant)>,
}

/// The guest holding the turn for raw keys.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct TurnView {
    pub id: u64,
    pub name: String,
}

struct Shared {
    opts: Options,
    port: u16,
    st: Mutex<State>,
    cv: Condvar,
    conns: AtomicUsize,
    /// The pages behind the switch, as last gathered and when: gathering
    /// reads the Wake and several folders, and every list, stamp poll and
    /// video range would otherwise do it again.
    extras_cache: Mutex<Option<(Instant, Vec<pages::PageRef>)>>,
    /// Set while one request gathers the extras: the others use the last list.
    extras_gathering: AtomicBool,
    /// Wakes the delivery thread when a prompt comes or is dropped.
    wake: SyncSender<()>,
    /// The connection to the pane's share channel, when there is one.
    link: Mutex<Link>,
}

/// The share server's end of the pane's channel.
#[derive(Default)]
struct Link {
    /// Where messages go; None while not connected.
    conn: Option<UnixStream>,
    /// The nonce of the probe sent on this connection.
    nonce: String,
    /// Claude answered the probe: messages reach it.
    live: bool,
}

/// How long gathered extra pages are reused.
const EXTRAS_FRESH: Duration = Duration::from_secs(2);

/// A knock as the host sees it.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct KnockView {
    pub id: u64,
    pub name: String,
    pub level: Level,
    pub waited_s: u64,
}

/// A guest as the host (and every guest) sees them.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct GuestView {
    pub id: u64,
    pub name: String,
    pub level: Level,
    pub typing: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct ShareState {
    pub port: u16,
    pub live: bool,
    pub ended: Option<String>,
    pub expires_in_s: u64,
    pub knocks: Vec<KnockView>,
    pub guests: Vec<GuestView>,
    /// Waiting prompts and the newest finished ones, oldest first.
    pub prompts: Vec<PromptView>,
    /// Why the prompt log could not be written, if a write failed.
    pub prompt_log_error: Option<String>,
    /// "live" when prompts go through the pane's channel, else "none".
    pub channel: &'static str,
    /// The guest holding the turn for raw keys, if one does.
    pub turn: Option<TurnView>,
}

/// A running share. Dropping it stops it.
pub struct Share {
    sh: Arc<Shared>,
}

impl Share {
    /// Bind 127.0.0.1 on a free port and start serving `opts.target`.
    pub fn start(opts: Options) -> Result<Share, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("share server: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let st = State {
            invites: Invites::new(opts.ttl),
            hosts: vec![format!("127.0.0.1:{port}"), format!("localhost:{port}")],
            knocks: Vec::new(),
            answers: HashMap::new(),
            guests: Vec::new(),
            ended: None,
            prompts: Queue::new(opts.prompt_log.as_ref().map(|d| crew_core::share_log::file_for(d, &opts.log_key, prompts::now_ms()))),
            turn: None,
        };
        let (wake, woken) = sync_channel::<()>(1);
        let sh = Arc::new(Shared { opts, port, st: Mutex::new(st), cv: Condvar::new(), conns: AtomicUsize::new(0), extras_cache: Mutex::new(None), extras_gathering: AtomicBool::new(false), wake, link: Mutex::default() });
        let a = sh.clone();
        std::thread::Builder::new().name("share-accept".into()).spawn(move || accept_loop(a, listener)).map_err(|e| e.to_string())?;
        let t = sh.clone();
        std::thread::Builder::new().name("share-tick".into()).spawn(move || tick_loop(t)).map_err(|e| e.to_string())?;
        let d = sh.clone();
        std::thread::Builder::new().name("share-deliver".into()).spawn(move || deliver_loop(d, woken)).map_err(|e| e.to_string())?;
        if let Some(sock) = sh.opts.channel.clone() {
            let c = sh.clone();
            std::thread::Builder::new().name("share-channel".into()).spawn(move || channel_loop(c, sock)).map_err(|e| e.to_string())?;
        }
        Ok(Share { sh })
    }

    pub fn port(&self) -> u16 {
        self.sh.port
    }

    /// The read-write and read-only tokens, for the links.
    pub fn tokens(&self) -> (String, String) {
        let st = self.sh.st.lock().unwrap();
        (st.invites.read_write().to_string(), st.invites.read_only().to_string())
    }

    /// The two invite links under `base` (the tunnel's URL): the token rides
    /// in the fragment, which a browser never sends to any server.
    pub fn links(&self, base: &str) -> (String, String) {
        let (rw, ro) = self.tokens();
        let b = base.trim_end_matches('/');
        (format!("{b}/#join={rw}"), format!("{b}/#join={ro}"))
    }

    /// The host's switch for the pages behind it (extras.rs): on, guests can
    /// list and read them; off, they are neither listed nor served.
    pub fn set_extras(&self, on: bool) {
        self.sh.opts.extras.store(on, Ordering::SeqCst);
        (self.sh.opts.on_change)();
    }

    pub fn extras(&self) -> bool {
        self.sh.opts.extras.load(Ordering::SeqCst)
    }

    /// New tokens: the old links stop working; guests already in stay.
    pub fn new_links(&self) {
        self.sh.st.lock().unwrap().invites.renew();
        (self.sh.opts.on_change)();
    }

    /// A Host header this share also answers to (the tunnel's hostname).
    pub fn allow_host(&self, host: &str) {
        let h = host.trim().to_ascii_lowercase();
        let mut st = self.sh.st.lock().unwrap();
        if !h.is_empty() && !st.hosts.contains(&h) {
            st.hosts.push(h);
        }
    }

    pub fn state(&self) -> ShareState {
        state_of(&self.sh)
    }

    /// The host's answer to knock `id`.
    pub fn answer(&self, id: u64, allow: bool) -> Result<(), String> {
        let mut st = self.sh.st.lock().unwrap();
        if !st.knocks.iter().any(|k| k.id == id) {
            return Err("that join request is gone".into());
        }
        st.answers.insert(id, allow);
        drop(st);
        self.sh.cv.notify_all();
        Ok(())
    }

    /// The host drops waiting prompt `id`: it is never delivered.
    pub fn drop_prompt(&self, id: u64) -> Result<(), String> {
        self.sh.st.lock().unwrap().prompts.drop_prompt(id, None, prompts::now_ms())?;
        prompts_changed(&self.sh);
        Ok(())
    }

    /// The host takes the turn for raw keys back from whoever holds it.
    pub fn clear_turn(&self) {
        let had = self.sh.st.lock().unwrap().turn.take().is_some();
        if had {
            turn_changed(&self.sh, "cleared");
        }
    }

    /// The share's prompt log, when it keeps one.
    pub fn prompt_log(&self) -> Option<std::path::PathBuf> {
        self.sh.st.lock().unwrap().prompts.log_path().cloned()
    }

    /// End guest `id`'s session: they are told, then their socket closes.
    pub fn kick(&self, id: u64) -> Result<(), String> {
        let mut st = self.sh.st.lock().unwrap();
        let g = st.guests.iter().find(|g| g.id == id).ok_or("no such guest")?;
        end_guest(g, why::KICKED);
        // Their waiting prompts go with them.
        let dropped = st.prompts.drop_guest(id, why::KICKED, prompts::now_ms());
        drop(st);
        if dropped {
            prompts_changed(&self.sh);
        }
        Ok(())
    }

    /// Stop sharing: every guest is told and closed, waiting knocks are
    /// turned away, and the port closes.
    pub fn stop(&self) {
        stop(&self.sh, why::STOPPED);
    }

    pub fn ended(&self) -> Option<&'static str> {
        self.sh.st.lock().unwrap().ended
    }
}

impl Drop for Share {
    fn drop(&mut self) {
        stop(&self.sh, why::STOPPED);
    }
}

fn state_of(sh: &Shared) -> ShareState {
    let st = sh.st.lock().unwrap();
    let now = Instant::now();
    ShareState {
        port: sh.port,
        live: st.ended.is_none(),
        ended: st.ended.map(str::to_string),
        expires_in_s: st.invites.until().duration_since(SystemTime::now()).unwrap_or_default().as_secs(),
        knocks: st.knocks.iter().map(|k| KnockView { id: k.id, name: k.name.clone(), level: k.level, waited_s: now.duration_since(k.at).as_secs() }).collect(),
        guests: views(&st),
        prompts: st.prompts.views(),
        prompt_log_error: st.prompts.log_error.clone(),
        channel: if sh.link.lock().unwrap().live { "live" } else { "none" },
        turn: st.turn.as_ref().map(|(t, _)| t.clone()),
    }
}

fn views(st: &State) -> Vec<GuestView> {
    st.guests.iter().map(|g| GuestView { id: g.id, name: g.name.clone(), level: g.level, typing: g.typing }).collect()
}

fn end_guest(g: &Guest, why: &str) {
    let told = g.out.try_send(Out::Text(json!({"t": "ended", "why": why}).to_string())).is_ok();
    if !told || g.out.try_send(Out::Close(1000)).is_err() {
        let _ = g.sock.shutdown(Shutdown::Both);
    }
}

fn stop(sh: &Arc<Shared>, why: &'static str) {
    let mut st = sh.st.lock().unwrap();
    if st.ended.is_some() {
        return;
    }
    st.ended = Some(why);
    for g in &st.guests {
        end_guest(g, why);
    }
    drop(st);
    sh.cv.notify_all();
    // Wake the accept loop so it sees the end and lets the port go.
    let _ = TcpStream::connect_timeout(&([127, 0, 0, 1], sh.port).into(), Duration::from_millis(200));
    (sh.opts.on_change)();
}

/// Tell every guest who is in.
fn broadcast(sh: &Shared) {
    let st = sh.st.lock().unwrap();
    let msg = json!({"t": "presence", "guests": views(&st)}).to_string();
    for g in &st.guests {
        let _ = g.out.try_send(Out::Text(msg.clone()));
    }
}

fn changed(sh: &Shared) {
    broadcast(sh);
    (sh.opts.on_change)();
}

/// The queue as every guest is sent it.
fn prompts_msg(st: &State) -> String {
    json!({"t": "prompts", "items": st.prompts.views(), "now": prompts::now_ms()}).to_string()
}

/// Who holds the turn, and why it changed ("" on a guest's admission).
fn turn_msg(st: &State, why: &str) -> String {
    json!({"t": "turn", "holder": st.turn.as_ref().map(|(t, _)| t), "why": why}).to_string()
}

/// Tell every guest, and the host, who holds the turn now, and why it
/// changed: "taken", "released", "cleared" (the host), "lapsed" or "left".
fn turn_changed(sh: &Shared, why: &str) {
    let st = sh.st.lock().unwrap();
    let msg = turn_msg(&st, why);
    for g in &st.guests {
        let _ = g.out.try_send(Out::Text(msg.clone()));
    }
    drop(st);
    (sh.opts.on_change)();
}

/// Tell every guest and the host the queue changed.
fn prompts_changed(sh: &Shared) {
    let st = sh.st.lock().unwrap();
    let msg = prompts_msg(&st);
    for g in &st.guests {
        let _ = g.out.try_send(Out::Text(msg.clone()));
    }
    drop(st);
    (sh.opts.on_change)();
}

/// How often the delivery thread looks at the queue when nothing wakes it.
const DELIVER_LOOK: Duration = Duration::from_millis(250);
/// How often it asks the hold again while prompts are held: each ask runs
/// tmux and ps.
const HELD_LOOK: Duration = Duration::from_secs(1);

/// Deliver waiting prompts, one at a time, in the order they came, while
/// `Options::hold` names no reason to wait; while it does, every waiting
/// prompt shows that reason, and the next look (DELIVER_LOOK) asks again.
/// The hold and the delivery run off the lock: a slow tmux holds up no guest.
fn deliver_loop(sh: Arc<Shared>, woken: Receiver<()>) {
    let mut look = DELIVER_LOOK;
    loop {
        let _ = woken.recv_timeout(look);
        look = DELIVER_LOOK;
        // The share ended: stop, even with nothing waiting (the sender of
        // `woken` lives in Shared, so the channel never disconnects).
        if sh.st.lock().unwrap().ended.is_some() {
            return;
        }
        loop {
            if sh.st.lock().unwrap().prompts.next().is_none() {
                break;
            }
            // A live channel waits for nothing: Claude Code queues its
            // messages and leaves its dialogs alone.
            let live = sh.link.lock().unwrap().live;
            let why = if live { String::new() } else { sh.opts.hold.as_ref().map(|h| h()).unwrap_or_default() };
            let held = {
                let mut st = sh.st.lock().unwrap();
                if st.ended.is_some() {
                    return;
                }
                st.prompts.hold_all(&why, prompts::now_ms())
            };
            if held {
                prompts_changed(&sh);
            }
            if !why.is_empty() {
                look = HELD_LOOK;
                break;
            }
            let next = {
                let mut st = sh.st.lock().unwrap();
                if st.ended.is_some() {
                    return;
                }
                let p = st.prompts.next().cloned();
                if let Some(p) = &p {
                    // From here it can't be dropped: it is on its way.
                    st.prompts.begin(p.id, prompts::now_ms());
                }
                p
            };
            let Some(p) = next else { break };
            let from = Sender { id: p.guest, name: p.name.clone(), kind: "guest".into() };
            let went = match send_channel(&sh, &from, &p.text) {
                Channel::Sent => Ok("channel".to_string()),
                Channel::Off if !live => (sh.opts.deliver)(&from, &p.text),
                // The channel broke (Claude exited, say), or went down
                // after it was read live: the hold was skipped for it, so
                // the prompt waits and goes round again, where the hold is
                // asked before any paste.
                Channel::Off | Channel::Broke => {
                    sh.st.lock().unwrap().prompts.release(p.id);
                    continue;
                }
            };
            {
                let mut st = sh.st.lock().unwrap();
                match &went {
                    Ok(via) => st.prompts.sent(p.id, via, prompts::now_ms()),
                    Err(e) => st.prompts.failed(p.id, &pages::scrub(e), prompts::now_ms()),
                };
            }
            prompts_changed(&sh);
        }
    }
}

/// How often the channel thread tries the socket, and reads it.
const CHANNEL_LOOK: Duration = Duration::from_secs(1);
/// How long a probe waits for Claude's reply before another goes.
const PROBE_AGAIN: Duration = Duration::from_secs(300);
/// The first wait for a reply on a new connection; each probe that gets
/// none triples it, up to PROBE_AGAIN.
const PROBE_FIRST: Duration = Duration::from_secs(10);

/// How a try at the channel went.
enum Channel {
    Sent,
    /// No live channel: the prompt goes by `deliver`.
    Off,
    /// The write failed, which ended the link.
    Broke,
}

/// How long a channel write may block: the link's lock is held for it.
const CHANNEL_WRITE: Duration = Duration::from_secs(2);

/// Send `text` from `from` through a live channel.
fn send_channel(sh: &Shared, from: &Sender, text: &str) -> Channel {
    let mut link = sh.link.lock().unwrap();
    if !link.live {
        return Channel::Off;
    }
    let line = format!("{}\n", json!({"t": "message", "text": text, "meta": {"sender": meta_safe(&from.name), "sender_id": from.id.to_string(), "sender_kind": meta_safe(&from.kind)}}));
    let ok = link.conn.as_mut().is_some_and(|c| c.write_all(line.as_bytes()).is_ok());
    if ok {
        return Channel::Sent;
    }
    *link = Link::default();
    drop(link);
    (sh.opts.on_change)();
    Channel::Broke
}

/// `s` without the characters that could end or open a tag's attribute
/// where Claude Code shows a channel message's meta: quotes, angle
/// brackets and ampersands.
fn meta_safe(s: &str) -> String {
    s.chars().filter(|c| !matches!(c, '"' | '\'' | '<' | '>' | '&' | '`')).collect()
}

/// Keep a connection to the pane's channel at `sock`: connect when it is
/// there, probe it, and mark it live when Claude's reply brings the
/// probe's nonce back; a closed connection is not live.
fn channel_loop(sh: Arc<Shared>, sock: std::path::PathBuf) {
    let mut reader: Option<std::io::BufReader<UnixStream>> = None;
    let mut probed = Instant::now();
    // The wait before the next probe: short just after a connect, when
    // Claude Code may not have the channel yet, then longer, since each
    // probe Claude answers is a turn.
    let mut wait = Duration::ZERO;
    let mut partial = String::new();
    loop {
        if sh.st.lock().unwrap().ended.is_some() {
            return;
        }
        // A send that failed reset the link: this connection is done too.
        // Connect again, and probe at once, so a channel still up is live
        // again in a turn rather than after PROBE_AGAIN.
        if reader.is_some() && sh.link.lock().unwrap().conn.is_none() {
            reader = None;
        }
        if reader.is_none() {
            if let Ok(c) = UnixStream::connect(&sock) {
                let _ = c.set_read_timeout(Some(CHANNEL_LOOK));
                let _ = c.set_write_timeout(Some(CHANNEL_WRITE));
                if let Ok(w) = c.try_clone() {
                    sh.link.lock().unwrap().conn = Some(w);
                    reader = Some(std::io::BufReader::new(c));
                    partial.clear();
                    probed = Instant::now();
                    wait = Duration::ZERO;
                }
            }
        }
        let Some(r) = reader.as_mut() else {
            std::thread::sleep(CHANNEL_LOOK);
            continue;
        };
        // A probe on a new connection, and again while none came back.
        if !sh.link.lock().unwrap().live && probed.elapsed() >= wait {
            probed = Instant::now();
            // At once on a connect, then after 10 s, 30 s, 90 s, 270 s, 300 s.
            wait = if wait.is_zero() { PROBE_FIRST } else { (wait * 3).min(PROBE_AGAIN) };
            let nonce = format!("share-{}-{}", std::process::id(), prompts::now_ms());
            let mut link = sh.link.lock().unwrap();
            link.nonce = nonce.clone();
            let line = format!("{}\n", json!({"t": "probe", "nonce": nonce}));
            if !link.conn.as_mut().is_some_and(|c| c.write_all(line.as_bytes()).is_ok()) {
                *link = Link::default();
                drop(link);
                reader = None;
                // A socket that takes a connection but not a write: wait
                // before the next try rather than spin.
                std::thread::sleep(CHANNEL_LOOK);
                continue;
            }
        }
        match r.read_line(&mut partial) {
            Ok(0) => {
                // The channel went (Claude exited): back to paste.
                let was = std::mem::take(&mut *sh.link.lock().unwrap()).live;
                reader = None;
                if was {
                    (sh.opts.on_change)();
                }
                std::thread::sleep(CHANNEL_LOOK);
            }
            Ok(_) if partial.ends_with('\n') => {
                let line = std::mem::take(&mut partial);
                let text = serde_json::from_str::<Value>(&line).ok().filter(|v| v["t"] == "reply").and_then(|v| v["text"].as_str().map(str::to_string));
                let became = {
                    let mut link = sh.link.lock().unwrap();
                    let hit = !link.live && text.as_deref().is_some_and(|t| !link.nonce.is_empty() && t.trim() == link.nonce);
                    link.live |= hit;
                    hit
                };
                if became {
                    (sh.opts.on_change)();
                    let _ = sh.wake.try_send(());
                }
            }
            Ok(_) => {}
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(_) => {
                let was = std::mem::take(&mut *sh.link.lock().unwrap()).live;
                reader = None;
                if was {
                    (sh.opts.on_change)();
                }
            }
        }
    }
}

fn accept_loop(sh: Arc<Shared>, listener: TcpListener) {
    for conn in listener.incoming() {
        if sh.st.lock().unwrap().ended.is_some() {
            break;
        }
        let Ok(mut conn) = conn else { continue };
        if sh.conns.fetch_add(1, Ordering::SeqCst) >= MAX_CONNS {
            sh.conns.fetch_sub(1, Ordering::SeqCst);
            let _ = respond(&mut conn, 503, "text/plain", b"busy");
            continue;
        }
        let s = sh.clone();
        let spawned = std::thread::Builder::new().name("share-conn".into()).spawn(move || {
            let _ = handle(&s, conn);
            s.conns.fetch_sub(1, Ordering::SeqCst);
        });
        if spawned.is_err() {
            sh.conns.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

fn tick_loop(sh: Arc<Shared>) {
    let mut pinged = Instant::now();
    let mut looked = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(250));
        let now = Instant::now();
        // The shared session gone (its last pane exited, or it was killed):
        // the share ends with it, tunnel and links too. Looked for off the lock.
        if now.duration_since(looked) >= SESSION_LOOK {
            looked = now;
            if !session_alive(&sh.opts.target) {
                stop(&sh, why::EXITED);
                return;
            }
        }
        let mut st = sh.st.lock().unwrap();
        if st.ended.is_some() {
            return;
        }
        if st.invites.expired(SystemTime::now()) {
            drop(st);
            stop(&sh, why::EXPIRED);
            return;
        }
        if now.duration_since(pinged) >= PING_EVERY {
            pinged = now;
            for g in &st.guests {
                let _ = g.out.try_send(Out::Ping);
            }
        }
        // A turn no key has used for TURN_LAPSE is free again.
        let lapsed = st.turn.as_ref().is_some_and(|(_, at)| now.duration_since(*at) >= sh.opts.turn_lapse);
        if lapsed {
            st.turn = None;
        }
        let mut flipped = false;
        for g in st.guests.iter_mut() {
            let typing = g.last_key.is_some_and(|t| now.duration_since(t) < TYPING_FOR);
            if typing != g.typing {
                g.typing = typing;
                flipped = true;
            }
        }
        // Knocks past their wait are answered no by the knock's own thread;
        // wake them in case nothing else does.
        let late = st.knocks.iter().any(|k| now.duration_since(k.at) >= sh.opts.knock_wait);
        drop(st);
        if late {
            sh.cv.notify_all();
        }
        if flipped {
            changed(&sh);
        }
        if lapsed {
            turn_changed(&sh, "lapsed");
        }
    }
}

/// The last `lines` rows of the shared pane's history (the rows above its
/// screen), with their colour escapes, joined by CRLF, and how many there
/// are. Read with capture-pane, which never puts the pane in copy mode, so
/// no other client's screen moves. At most HISTORY_MAX_BYTES once encoded
/// as a JSON string: past it, the oldest rows are left out. Nothing (and 0)
/// when the pane has no history or tmux can't be read in TMUX_WAIT.
/// The target is "=<session>:": the session's active pane (a bare "=s"
/// names no pane for capture-pane).
///
/// A pane on the alternate screen (Claude Code full screen) has no tmux
/// history: when `transcript` names its Claude session's transcript, the
/// rows are that transcript's, rendered by transcript.rs (plan
/// share-guest-transcript), under the same cap.
pub fn history(t: &Target, lines: u64, transcript: Option<&TranscriptOf>) -> (String, usize) {
    let pane = format!("={}:", t.session);
    // The screen first: the transcript is looked for (a scan of the
    // projects folder) only for a pane on the alternate screen.
    if let Some(find) = transcript {
        let alt = tmux_read(t, &["display-message", "-p", "-t", &pane, "#{alternate_on}"]).is_some_and(|s| s.trim() == "1");
        if let Some(path) = alt.then(|| find()).flatten() {
            let rows = super::transcript::rows(&path, lines as usize);
            return capped(rows.iter().map(String::as_str).collect());
        }
    }
    // capture-pane prints one empty row for an empty history, which reads
    // the same as one blank row: the size says which.
    let size: u64 = tmux_read(t, &["display-message", "-p", "-t", &pane, "#{history_size}"]).and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    let lines = lines.min(size);
    if lines == 0 {
        return (String::new(), 0);
    }
    let Some(text) = tmux_read(t, &["capture-pane", "-p", "-e", "-S", &format!("-{lines}"), "-E", "-1", "-t", &pane]) else {
        return (String::new(), 0);
    };
    capped(text.lines().collect())
}

/// Rows joined by CRLF, and how many, at most HISTORY_MAX_BYTES once
/// encoded as a JSON string: past it, the oldest rows are left out.
fn capped(mut rows: Vec<&str>) -> (String, usize) {
    // Each row as it will weigh in the reply: JSON escapes a control byte
    // (ESC above all) as six bytes, and the row ends in an escaped CRLF.
    let weigh = |r: &str| r.len() + r.bytes().filter(|b| *b < 0x20 || *b == b'"' || *b == b'\\').map(|b| if b < 0x20 { 5 } else { 1 }).sum::<usize>() + 4;
    let mut total: usize = rows.iter().map(|r| weigh(r)).sum();
    let mut drop = 0;
    while total > HISTORY_MAX_BYTES && drop < rows.len() {
        total -= weigh(rows[drop]);
        drop += 1;
    }
    rows.drain(..drop);
    (rows.join("\r\n"), rows.len())
}

/// How long one tmux read for a guest may take before it is killed.
const TMUX_WAIT: Duration = Duration::from_secs(3);

/// Run tmux on the share's socket and return its stdout, or None when it
/// fails or outlasts TMUX_WAIT (then it is killed). stdout is read on a
/// thread of its own, so a large capture never fills the pipe and stalls.
fn tmux_read(t: &Target, args: &[&str]) -> Option<String> {
    let mut child = std::process::Command::new(crate::pty::tmux_bin())
        .arg("-S")
        .arg(&t.socket)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.read_to_end(&mut buf);
        buf
    });
    let end = Instant::now() + TMUX_WAIT;
    let ok = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s.success(),
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    let buf = reader.join().ok()?;
    ok.then(|| String::from_utf8_lossy(&buf).into_owned())
}

/// Whether the shared tmux session still exists. A tmux that can't be run
/// at all says nothing either way, and the share goes on.
fn session_alive(t: &Target) -> bool {
    match std::process::Command::new(crate::pty::tmux_bin())
        .args(["-S", &t.socket, "has-session", "-t", &format!("={}", t.session)])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
    {
        Ok(s) => s.success(),
        Err(_) => true,
    }
}

// ------------------------------------------------------------------ http

struct Request {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    /// Bytes read past the head (a client that wrote ahead of the 101).
    rest: Vec<u8>,
}

/// Set the socket's read timeout to what is left before `deadline`; false
/// once it has passed.
fn until(conn: &TcpStream, deadline: Instant) -> bool {
    let left = deadline.saturating_duration_since(Instant::now());
    !left.is_zero() && conn.set_read_timeout(Some(left)).is_ok()
}

/// A reader that may not run past `deadline`: the socket's timeout is set
/// to what is left before every read, including each read inside a frame,
/// so a peer trickling one byte at a time is cut off on time.
struct ByDeadline<'a, R> {
    r: &'a mut R,
    sock: &'a TcpStream,
    deadline: Instant,
}

impl<R: Read> Read for ByDeadline<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if !until(self.sock, self.deadline) {
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "hello deadline passed"));
        }
        self.r.read(buf)
    }
}

fn read_head(conn: &mut TcpStream, deadline: Instant) -> Option<Request> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > MAX_HEAD || !until(conn, deadline) {
            return None;
        }
        let n = conn.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = std::str::from_utf8(&buf[..end]).ok()?;
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, path) = (first.next()?.to_string(), first.next()?.to_string());
    let mut headers = HashMap::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    Some(Request { method, path, headers, rest: buf[end + 4..].to_vec() })
}

fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        206 => "Partial Content",
        416 => "Range Not Satisfiable",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

fn respond(conn: &mut TcpStream, code: u16, ctype: &str, body: &[u8]) -> std::io::Result<()> {
    respond_with(conn, code, ctype, body, "")
}

/// respond, with `extra` header lines (each ending in \r\n).
fn respond_with(conn: &mut TcpStream, code: u16, ctype: &str, body: &[u8], extra: &str) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {code} {}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n{extra}Connection: close\r\n\r\n",
        reason(code),
        body.len()
    );
    conn.write_all(head.as_bytes())?;
    conn.write_all(body)?;
    conn.flush()
}

fn handle(sh: &Arc<Shared>, mut conn: TcpStream) -> std::io::Result<()> {
    // A peer that stops reading cannot hold a slot: a blocked write gives up.
    conn.set_write_timeout(Some(WRITE_WAIT))?;
    let Some(req) = read_head(&mut conn, Instant::now() + sh.opts.hello_wait) else {
        return respond(&mut conn, 400, "text/plain", b"bad request");
    };
    let host = req.headers.get("host").map(|h| h.to_ascii_lowercase()).unwrap_or_default();
    if !sh.st.lock().unwrap().hosts.contains(&host) {
        return respond(&mut conn, 403, "text/plain", b"unknown host");
    }
    if req.method != "GET" {
        return respond(&mut conn, 405, "text/plain", b"read only");
    }
    let path = req.path.split('?').next().unwrap_or("");
    match path {
        "/health" => respond(&mut conn, 200, "text/plain", b"ok"),
        "/" => match sh.opts.assets.as_ref().and_then(|a| a("guest.html")) {
            Some((body, _)) => respond_with(&mut conn, 200, "text/html; charset=utf-8", &body, &page_headers(&host)),
            None => respond(&mut conn, 200, "text/html; charset=utf-8", PLACEHOLDER.as_bytes()),
        },
        "/ws" => upgrade(sh, conn, &req, &host),
        p if p.starts_with("/pages/") => serve_page(sh, &mut conn, p, req.headers.get("range")),
        p if p.starts_with("/chat/") => serve_chat_asset(sh, &mut conn, p),
        p => match asset_name(p).and_then(|name| sh.opts.assets.as_ref().and_then(|a| a(&format!("assets/{name}")))) {
            Some((body, mime)) => respond(&mut conn, 200, &mime, &body),
            None => respond(&mut conn, 404, "text/plain", b"not found"),
        },
    }
}

/// /chat/<key>/visual/<path>: a page from the chat's regattavisual scheme
/// (a kept visual; a chart pane only while the host's extras switch is on),
/// to an admitted guest (their key) of a chat share.
fn serve_chat_asset(sh: &Arc<Shared>, conn: &mut TcpStream, path: &str) -> std::io::Result<()> {
    let rest = path.trim_start_matches("/chat/");
    let (key, rest) = rest.split_once('/').unwrap_or((rest, ""));
    let admitted = !key.is_empty() && sh.st.lock().unwrap().guests.iter().any(|g| crew_board::server::ct_eq(key, &g.page_key));
    if !admitted {
        return respond(conn, 403, "text/plain", b"not admitted");
    }
    let Some(asset) = sh.opts.chat.as_ref().and_then(|c| c.asset.clone()) else {
        return respond(conn, 404, "text/plain", b"not found");
    };
    let Some(vpath) = rest.strip_prefix("visual/") else {
        return respond(conn, 404, "text/plain", b"not found");
    };
    if !super::chat::visual_allowed(vpath, sh.opts.extras.load(Ordering::SeqCst)) {
        return respond(conn, 403, "text/plain", b"the host has not turned this on");
    }
    match asset(vpath) {
        // Model-written HTML from the guest page's own origin: sandboxed
        // to an opaque origin, so its scripts can't reach the page's token.
        Some((body, mime)) => respond_with(conn, 200, &mime, &body, &format!("Content-Security-Policy: sandbox allow-scripts; {}\r\n", super::chat::VISUAL_CSP)),
        None => respond(conn, 404, "text/plain", b"not found"),
    }
}

/// /pages/<key>/list, /pages/<key>/<kind>/<id> and its /stamp: the
/// workspace's pages, to an admitted guest (their key), and only those the
/// app lists for the workspace now.
fn serve_page(sh: &Arc<Shared>, conn: &mut TcpStream, path: &str, range: Option<&String>) -> std::io::Result<()> {
    let parts: Vec<&str> = path.trim_start_matches("/pages/").split('/').collect();
    let key = parts.first().copied().unwrap_or("");
    let admitted = !key.is_empty() && sh.st.lock().unwrap().guests.iter().any(|g| crew_board::server::ct_eq(key, &g.page_key));
    if !admitted {
        return respond(conn, 403, "text/plain", b"not admitted");
    }
    let extras = sh.opts.extras.load(Ordering::SeqCst);
    // A kind behind the switch, asked for while it is off: refused, and
    // its pages are not even gathered.
    if !extras && parts.get(1).is_some_and(|k| pages::EXTRA_KINDS.contains(k)) {
        return respond(conn, 403, "text/plain", b"the host has not turned this on");
    }
    let mut list = sh.opts.pages.as_ref().map(|f| f()).unwrap_or_default();
    if extras {
        // Only kinds behind the switch come from the extras, whatever they say.
        list.extend(extra_pages(sh).into_iter().filter(|p| pages::EXTRA_KINDS.contains(&p.kind.as_str())));
    }
    match parts.as_slice() {
        [_, "list"] => {
            let out: Vec<Value> = list
                .iter()
                .map(|p| {
                    let stamp = match (&p.html, &p.file) {
                        (Some(h), _) => pages::stamp_of(h),
                        (None, Some(f)) => pages::stamp(f),
                        (None, None) => pages::file_for(&p.kind, &p.id).map(|f| pages::stamp(&f)).unwrap_or_default(),
                    };
                    let mut o = json!({"kind": p.kind, "id": p.id, "label": pages::scrub(&p.label), "state": pages::scrub(&p.state), "stamp": stamp});
                    // The judge's evidence, grouped by scenario (plan judge-video).
                    if !p.group.is_empty() {
                        o["group"] = json!(p.group);
                        o["groupLabel"] = json!(pages::scrub(&p.group_label));
                    }
                    if let Some(cs) = p.at_cs {
                        o["at"] = json!(f64::from(cs) / 100.0);
                    }
                    if let Some(c) = &p.pane {
                        o["chart"] = json!(c.chart);
                        o["version"] = json!(c.version);
                        o["pane"] = json!(pages::scrub(&c.pane));
                        o["picked"] = json!(c.picked);
                    }
                    o
                })
                .collect();
            respond(conn, 200, "application/json", Value::Array(out).to_string().as_bytes())
        }
        [_, kind, id] | [_, kind, id, "stamp"] if pages::listed(&list, kind, id) => {
            // A page rendered here (the PR card) comes with its listing.
            if let Some(html) = list.iter().find(|p| p.kind == *kind && p.id == *id).and_then(|p| p.html.as_deref()) {
                if parts.len() == 4 {
                    return respond(conn, 200, "text/plain", pages::stamp_of(html).as_bytes());
                }
                // The Scenarios page runs one inline script: its evidence
                // links post to the guest page. The PR card runs none.
                let headers = if *kind == "scenarios" { pages::page_headers() } else { pages::card_headers() };
                return respond_with(conn, 200, "text/html; charset=utf-8", pages::scrub_html(html).as_bytes(), headers);
            }
            // A file the app found (a chart pane, a picture, a frame): by
            // its id only, as the type the app gave it.
            if let Some((file, mime)) = list.iter().find(|p| p.kind == *kind && p.id == *id).and_then(|p| p.file.clone().map(|f| (f, p.mime.clone()))) {
                // The real path was kept when listed: if resolving it now
                // gives anything else (the file or any folder above it has
                // since become a link), it is not served.
                if std::fs::canonicalize(&file).ok().as_ref() != Some(&file) {
                    return respond(conn, 404, "text/plain", b"not found");
                }
                if parts.len() == 4 {
                    return respond(conn, 200, "text/plain", pages::stamp(&file).as_bytes());
                }
                if mime.starts_with("text/html") {
                    let body = pages::scrub_html(&String::from_utf8_lossy(&std::fs::read(&file)?));
                    // A file-backed page: a chart pane wears chartroom's pane
                    // policy, any other page_headers. (A page the app renders
                    // itself, the PR card, scenarios and artifacts, was
                    // answered above with card_headers.)
                    let headers = if *kind == "chart" { pages::chart_headers() } else { pages::page_headers() };
                    return respond_with(conn, 200, "text/html; charset=utf-8", body.as_bytes(), headers);
                }
                return serve_media(conn, &file, &mime, range);
            }
            let Some(file) = pages::file_for(kind, id) else { return respond(conn, 404, "text/plain", b"not found") };
            if parts.len() == 4 {
                return respond(conn, 200, "text/plain", pages::stamp(&file).as_bytes());
            }
            // Every page a guest reads is scrubbed of the host's paths, session
            // ids and tokens first.
            let body = pages::scrub_html(&String::from_utf8_lossy(&std::fs::read(&file)?));
            respond_with(conn, 200, "text/html; charset=utf-8", body.as_bytes(), pages::page_headers())
        }
        _ => respond(conn, 404, "text/plain", b"not found"),
    }
}

/// The pages behind the switch, gathered at most every EXTRAS_FRESH.
fn extra_pages(sh: &Arc<Shared>) -> Vec<pages::PageRef> {
    let last = sh.extras_cache.lock().unwrap().clone();
    if let Some((at, pages)) = &last {
        if at.elapsed() < EXTRAS_FRESH {
            return pages.clone();
        }
    }
    // One gather at a time: while it runs, the others get the last list.
    let mine = !sh.extras_gathering.swap(true, Ordering::SeqCst);
    if !mine {
        if let Some((_, pages)) = last {
            return pages;
        }
    }
    struct Done<'a>(&'a AtomicBool);
    impl Drop for Done<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    // Only the gather that set the flag clears it: on a cold cache another
    // request gathers too, but leaves the flag to the first.
    let _done = mine.then(|| Done(&sh.extras_gathering));
    // Gathered without the lock held: one slow gather doesn't queue every
    // other guest's request behind it.
    let pages = sh.opts.extra_pages.as_ref().map(|f| f()).unwrap_or_default();
    *sh.extras_cache.lock().unwrap() = Some((Instant::now(), pages.clone()));
    pages
}

/// The most of a media file one reply carries: a range asks for more, it
/// gets this much; a whole file past MEDIA_WHOLE is only served in ranges.
const MEDIA_CHUNK: u64 = 4 << 20;
const MEDIA_WHOLE: u64 = 16 << 20;
/// The longest one media reply may take: a guest reading slowly can't hold
/// a connection slot for good.
const MEDIA_WAIT: Duration = Duration::from_secs(60);

/// A picture or a recording: whole when small and not asked for in
/// part, else the range asked for (at most MEDIA_CHUNK), so a video plays
/// and seeks through the tunnel.
fn serve_media(conn: &mut TcpStream, file: &std::path::Path, mime: &str, range: Option<&String>) -> std::io::Result<()> {
    use std::io::{Seek, SeekFrom};
    let len = std::fs::metadata(file)?.len();
    let asked = range.and_then(|r| pages::parse_range(r, len));
    if asked.is_none() && len <= MEDIA_WHOLE && range.is_none() {
        // Streamed from disk, never held whole in memory.
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {len}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n{}Connection: close\r\n\r\n",
            pages::media_headers()
        );
        conn.write_all(head.as_bytes())?;
        let mut f = std::fs::File::open(file)?;
        let end = Instant::now() + MEDIA_WAIT;
        let mut buf = vec![0u8; 64 << 10];
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            if Instant::now() > end {
                return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "media reply too slow"));
            }
            conn.write_all(&buf[..n])?;
        }
        return conn.flush();
    }
    let (start, end) = match asked {
        Some((s, e)) => (s, e.min(s + MEDIA_CHUNK - 1)),
        None if range.is_some() => {
            let extra = format!("{}Content-Range: bytes */{len}\r\n", pages::media_headers());
            return respond_with(conn, 416, "text/plain", b"range not satisfiable", &extra);
        }
        None => (0, (MEDIA_CHUNK - 1).min(len.saturating_sub(1))),
    };
    let mut f = std::fs::File::open(file)?;
    f.seek(SeekFrom::Start(start))?;
    let mut body = vec![0u8; (end + 1 - start) as usize];
    f.read_exact(&mut body)?;
    let extra = format!("{}Content-Range: bytes {start}-{end}/{len}\r\n", pages::media_headers());
    respond_with(conn, 206, mime, &body, &extra)
}

/// The file name in an /assets/<name> path, if it is a plain one: letters,
/// digits, '-', '_' and '.', no leading dot, no folders. Nothing else of
/// the app's bundle is served.
pub fn asset_name(path: &str) -> Option<&str> {
    let name = path.strip_prefix("/assets/")?;
    let plain = !name.is_empty() && name.len() <= 128 && !name.starts_with('.') && !name.contains("..")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    plain.then_some(name)
}

/// The guest page's own headers: scripts and styles only from here, the
/// socket only to this host, and no other site may frame it.
fn page_headers(host: &str) -> String {
    format!(
        "Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' wss://{host} ws://{host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\nX-Frame-Options: DENY\r\n"
    )
}

/// Without the built guest page, / says what this is.
const PLACEHOLDER: &str = "<!doctype html><meta charset=utf-8><title>seamux share</title><p>A seamux share. Open the invite link you were sent.</p>";

fn has_token(v: Option<&String>, want: &str) -> bool {
    v.is_some_and(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case(want)))
}

fn upgrade(sh: &Arc<Shared>, mut conn: TcpStream, req: &Request, host: &str) -> std::io::Result<()> {
    let h = &req.headers;
    let key = h.get("sec-websocket-key").cloned().unwrap_or_default();
    if !has_token(h.get("upgrade"), "websocket") || !has_token(h.get("connection"), "upgrade") || key.is_empty() || h.get("sec-websocket-version").map(String::as_str) != Some("13") {
        return respond(&mut conn, 400, "text/plain", b"not a websocket handshake");
    }
    // A browser always sends Origin; one from another site is refused, so a
    // page elsewhere cannot open this socket even if it learned the URL.
    if let Some(origin) = h.get("origin") {
        let o = origin.to_ascii_lowercase();
        if o != format!("https://{host}") && o != format!("http://{host}") {
            return respond(&mut conn, 403, "text/plain", b"foreign origin");
        }
    }
    let accept = ws::accept_key(&key);
    conn.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes())?;
    let mut rd = std::io::Cursor::new(req.rest.clone()).chain(conn.try_clone()?);
    let send_now = |c: &mut TcpStream, v: Value| ws::write_frame(c, ws::OP_TEXT, v.to_string().as_bytes(), None);
    let close = |c: &mut TcpStream| {
        let _ = ws::write_frame(c, ws::OP_CLOSE, &ws::close_payload(1000), None);
        let _ = c.shutdown(Shutdown::Both);
    };

    // The knock: the first message, within hello_wait of the upgrade in all.
    let deadline = Instant::now() + sh.opts.hello_wait;
    let mut partial = None;
    let timed = conn.try_clone()?;
    let knock = loop {
        let mut within = ByDeadline { r: &mut rd, sock: &timed, deadline };
        match ws::read_message_max(&mut within, true, &mut partial, KNOCK_MAX) {
            Ok(Message::Text(t)) => break serde_json::from_str::<Value>(&t).unwrap_or(Value::Null),
            Ok(Message::Ping(p)) => ws::write_frame(&mut conn, ws::OP_PONG, &p, None)?,
            Ok(Message::Pong(_)) => {}
            _ => {
                close(&mut conn);
                return Ok(());
            }
        }
    };
    let token = knock["token"].as_str().unwrap_or("");
    let name = clean_name(knock["name"].as_str().unwrap_or(""));
    let dim = |k: &str, d: u64| knock[k].as_u64().unwrap_or(d).clamp(10, 500) as u16;
    let (cols, rows) = (dim("cols", 80), dim("rows", 24));
    if knock["t"] != "knock" {
        send_now(&mut conn, json!({"t": "denied", "why": "invite"}))?;
        close(&mut conn);
        return Ok(());
    }
    let mut st = sh.st.lock().unwrap();
    let level = st.invites.check(token, SystemTime::now());
    let refusal = match level {
        _ if st.ended.is_some() => Some("ended"),
        None => Some("invite"),
        Some(_) if st.knocks.len() >= MAX_KNOCKS => Some("busy"),
        Some(_) => None,
    };
    if let Some(why) = refusal {
        drop(st);
        send_now(&mut conn, json!({"t": "denied", "why": why}))?;
        close(&mut conn);
        return Ok(());
    }
    let level = level.unwrap();
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let at = Instant::now();
    st.knocks.push(Knock { id, name: name.clone(), level, at });
    drop(st);
    (sh.opts.on_change)();
    send_now(&mut conn, json!({"t": "waiting"}))?;

    // Wait on the host: an answer, the share's end, the wait running out,
    // or the guest leaving (a closed tab is not left on the host's list).
    let verdict: Result<(), &str> = loop {
        let mut st = sh.st.lock().unwrap();
        if let Some(allow) = st.answers.remove(&id) {
            break if allow { Ok(()) } else { Err("host") };
        }
        if st.ended.is_some() {
            break Err("ended");
        }
        let waited = at.elapsed();
        if waited >= sh.opts.knock_wait {
            break Err("timeout");
        }
        let _ = sh.cv.wait_timeout(st, KNOCK_LOOK.min(sh.opts.knock_wait - waited)).unwrap();
        if gone(&conn) {
            break Err("left");
        }
    };
    let mut st = sh.st.lock().unwrap();
    st.knocks.retain(|k| k.id != id);
    st.answers.remove(&id);
    drop(st);
    (sh.opts.on_change)();
    if let Err(why) = verdict {
        if why == "left" {
            let _ = conn.shutdown(Shutdown::Both);
            return Ok(());
        }
        send_now(&mut conn, json!({"t": "denied", "why": why}))?;
        close(&mut conn);
        return Ok(());
    }

    if let Some(pane) = sh.opts.chat.clone() {
        return chat_guest(sh, conn, rd, id, name, level, pane);
    }

    // In: a tmux client of the guest's own.
    let ro_tmux = !level.writes() && sh.opts.tmux_read_only;
    let pty = match Pty::attach_guest(&sh.opts.target, cols, rows, ro_tmux) {
        Ok(p) => p,
        Err(e) => {
            send_now(&mut conn, json!({"t": "ended", "why": "attach", "error": pages::scrub(&e.to_string())}))?;
            close(&mut conn);
            return Ok(());
        }
    };
    // Everything that can fail is done before the guest joins the list, so
    // a failure leaves nothing behind.
    conn.set_read_timeout(None)?;
    let reader = pty.reader().map_err(std::io::Error::other)?;
    // Only a read-write guest holds a way to write to its client at all: a
    // read-only guest's connection never has one, so no message, now or
    // added later, can type for them (tmux's read-only flag is off by default).
    let mut keys = if level.writes() { Some(pty.writer().map_err(std::io::Error::other)?) } else { None };
    let writer = conn.try_clone()?;
    let listed = conn.try_clone()?;
    let psock = conn.try_clone()?;
    let (tx, rx) = sync_channel::<Out>(QUEUE);
    std::thread::Builder::new().name("share-out".into()).spawn(move || drain(writer, rx))?;
    let page_key = crew_board::server::token_urlsafe(24);
    let _ = tx.try_send(Out::Text(json!({"t": "admitted", "id": id, "level": level, "name": name, "title": sh.opts.title, "pageKey": page_key}).to_string()));
    let me = name.clone();
    {
        let mut st = sh.st.lock().unwrap();
        if st.ended.is_some() {
            drop(st);
            let _ = tx.try_send(Out::Close(1000));
            return Ok(());
        }
        st.guests.push(Guest { id, name, level, last_key: None, typing: false, out: tx.clone(), sock: listed, page_key });
        let _ = tx.try_send(Out::Text(prompts_msg(&st)));
        let _ = tx.try_send(Out::Text(turn_msg(&st, "")));
    }
    changed(sh);

    // Redraws down, from the guest's own client, whole frames at a time. A
    // full queue (a guest that cannot keep up) ends the pump, then the guest.
    let ptx = tx.clone();
    let pumped = std::thread::Builder::new().name("share-pump".into()).spawn(move || {
        let mut slow = false;
        crate::frames::pump(reader, true, |b| match ptx.try_send(Out::Binary(b)) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                slow = true;
                false
            }
            Err(TrySendError::Disconnected(_)) => false,
        });
        let why = if slow { why::SLOW } else { why::EXITED };
        let _ = ptx.try_send(Out::Text(json!({"t": "ended", "why": why}).to_string()));
        let _ = ptx.try_send(Out::Close(1000));
        if slow {
            let _ = psock.shutdown(Shutdown::Both);
        }
    });

    // Keys and sizes up, until the socket ends (or the pump never started).
    let mut partial = None;
    // When this guest's last history request was answered (plan share-guest-scroll).
    let mut last_history: Option<Instant> = None;
    // Whether a history read for this guest is still running.
    let history_busy = Arc::new(std::sync::atomic::AtomicBool::new(false));
    // When this guest was last told they lack the turn.
    let mut told_turn: Option<Instant> = None;
    while pumped.is_ok() {
        match ws::read_message(&mut rd, true, &mut partial) {
            Ok(Message::Binary(b)) => {
                let Some(k) = keys.as_mut().filter(|_| !b.is_empty()) else {
                    continue;
                };
                // Raw keys only with the turn, which each key keeps fresh.
                let holder = {
                    let mut st = sh.st.lock().unwrap();
                    match st.turn.as_mut() {
                        Some((t, at)) if t.id == id => {
                            *at = Instant::now();
                            None
                        }
                        other => Some(other.map(|(t, _)| t.clone())),
                    }
                };
                if let Some(holder) = holder {
                    if told_turn.is_none_or(|t| t.elapsed() >= TURN_NEEDED_GAP) {
                        told_turn = Some(Instant::now());
                        let _ = tx.try_send(Out::Text(json!({"t": "turn-needed", "holder": holder}).to_string()));
                    }
                    continue;
                }
                if k.write_all(&b).is_err() {
                    break;
                }
                let mut st = sh.st.lock().unwrap();
                let mut flipped = false;
                if let Some(g) = st.guests.iter_mut().find(|g| g.id == id) {
                    g.last_key = Some(Instant::now());
                    flipped = !g.typing;
                    g.typing = true;
                }
                drop(st);
                if flipped {
                    changed(sh);
                }
            }
            Ok(Message::Text(t)) => {
                let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                if v["t"] == "prompt" || v["t"] == "drop" {
                    // Echoes the page's own ref, so it can match the answer
                    // to the box it sent from.
                    let rf = v["ref"].clone();
                    let now = prompts::now_ms();
                    let answer = if !level.writes() {
                        Err("read-only")
                    } else if v["t"] == "prompt" {
                        sh.st.lock().unwrap().prompts.add(id, &me, v["text"].as_str().unwrap_or(""), now)
                    } else {
                        let pid = v["id"].as_u64().unwrap_or(0);
                        sh.st.lock().unwrap().prompts.drop_prompt(pid, Some(id), now).map(|_| pid)
                    };
                    let reply = match answer {
                        Ok(pid) => json!({"t": "prompt-ok", "ref": rf, "id": pid}),
                        Err(why) => json!({"t": "prompt-refused", "ref": rf, "why": why}),
                    };
                    let _ = tx.try_send(Out::Text(reply.to_string()));
                    if answer.is_ok() {
                        prompts_changed(sh);
                        let _ = sh.wake.try_send(());
                    }
                } else if v["t"] == "turn" {
                    let now = Instant::now();
                    let release = v["release"] == true;
                    let changed_turn = {
                        let mut st = sh.st.lock().unwrap();
                        let mine = st.turn.as_ref().is_some_and(|(t, _)| t.id == id);
                        if release {
                            if mine {
                                st.turn = None;
                            }
                            mine
                        } else if !level.writes() {
                            let _ = tx.try_send(Out::Text(json!({"t": "turn-refused", "why": "read-only"}).to_string()));
                            false
                        } else if let Some((t, _)) = st.turn.as_ref().filter(|_| !mine) {
                            // Held by someone else: a claim never takes it.
                            let _ = tx.try_send(Out::Text(json!({"t": "turn-refused", "why": "held", "holder": t}).to_string()));
                            false
                        } else {
                            st.turn = Some((TurnView { id, name: me.clone() }, now));
                            !mine
                        }
                    };
                    if changed_turn {
                        turn_changed(sh, if release { "released" } else { "taken" });
                    }
                } else if v["t"] == "resize" {
                    let d = |k: &str| v[k].as_u64().unwrap_or(0).clamp(10, 500) as u16;
                    let _ = pty.resize(d("cols"), d("rows"));
                } else if v["t"] == "history" {
                    // One request at a time per guest, at least HISTORY_GAP
                    // apart. Every request is answered, echoing its id: one
                    // that comes too soon gets {busy: true} and no rows, so
                    // the page can tell and ask again. Read on a thread of
                    // its own, so a slow tmux never holds up this guest's
                    // keys, and answered with a blocking send, so a queue
                    // full of redraws delays the reply instead of losing it.
                    let rid = v["id"].as_u64().unwrap_or(0);
                    if history_busy.load(Ordering::SeqCst) || last_history.is_some_and(|t| t.elapsed() < HISTORY_GAP) {
                        let _ = tx.try_send(Out::Text(json!({"t": "history", "id": rid, "busy": true}).to_string()));
                        continue;
                    }
                    let lines = v["lines"].as_u64().unwrap_or(0).clamp(1, HISTORY_MAX_LINES);
                    last_history = Some(Instant::now());
                    history_busy.store(true, Ordering::SeqCst);
                    let (target, htx, busy) = (sh.opts.target.clone(), tx.clone(), history_busy.clone());
                    let transcript_of = sh.opts.transcript.clone();
                    std::thread::spawn(move || {
                        // Cleared however the read ends, a panic included.
                        struct Done(Arc<std::sync::atomic::AtomicBool>);
                        impl Drop for Done {
                            fn drop(&mut self) {
                                self.0.store(false, Ordering::SeqCst);
                            }
                        }
                        let _done = Done(busy);
                        let (data, rows) = history(&target, lines, transcript_of.as_ref());
                        let _ = htx.send(Out::Text(json!({"t": "history", "id": rid, "data": data, "rows": rows}).to_string()));
                    });
                }
            }
            Ok(Message::Ping(p)) => {
                let _ = tx.try_send(Out::Pong(p));
            }
            Ok(Message::Pong(_)) => {}
            Ok(Message::Close(_)) | Err(_) => break,
        }
    }

    // Out: the client goes, the guest leaves the list. Every path past the
    // push above comes through here.
    let _ = tx.try_send(Out::Close(1000));
    drop(pty);
    let _ = conn.shutdown(Shutdown::Both);
    let dropped = {
        let mut st = sh.st.lock().unwrap();
        st.guests.retain(|g| g.id != id);
        // A guest who has gone can't see what becomes of their prompts.
        let dropped = st.prompts.drop_guest(id, "left", prompts::now_ms());
        let held = st.turn.as_ref().is_some_and(|(t, _)| t.id == id);
        if held {
            st.turn = None;
        }
        (dropped, held)
    };
    let (dropped, held) = dropped;
    changed(sh);
    if dropped {
        prompts_changed(sh);
    }
    if held {
        turn_changed(sh, "left");
    }
    Ok(())
}

/// An admitted guest of a chat share (plan chat-share): no tmux client and
/// no keys. The page asks to attach (`chat-attach {after, ref}`), and gets
/// `chat-attached {ref, id}` then the relay's lines as `chat {id, line}`
/// (chat::guest_line: no raw, no Remote Control), ending with a
/// relay_gone line if the relay closes. `chat-op {cmd, args, ref}` runs a
/// command (chat::run) and is answered `chat-ok {ref, result}` or
/// `chat-refused {ref, why}`.
#[allow(clippy::too_many_arguments)]
fn chat_guest(sh: &Arc<Shared>, conn: TcpStream, mut rd: impl Read, id: u64, name: String, level: Level, pane: super::chat::ChatPane) -> std::io::Result<()> {
    conn.set_read_timeout(None)?;
    let writer = conn.try_clone()?;
    let listed = conn.try_clone()?;
    let (tx, rx) = sync_channel::<Out>(QUEUE);
    std::thread::Builder::new().name("share-out".into()).spawn(move || drain(writer, rx))?;
    let page_key = crew_board::server::token_urlsafe(24);
    let _ = tx.try_send(Out::Text(json!({"t": "admitted", "id": id, "level": level, "name": name, "title": sh.opts.title, "pageKey": page_key, "kind": "chat"}).to_string()));
    {
        let mut st = sh.st.lock().unwrap();
        if st.ended.is_some() {
            drop(st);
            let _ = tx.try_send(Out::Close(1000));
            return Ok(());
        }
        st.guests.push(Guest { id, name: name.clone(), level, last_key: None, typing: false, out: tx.clone(), sock: listed, page_key });
    }
    changed(sh);
    let me = Sender { id, name, kind: "guest".into() };

    // The relay connection feeding this guest, and its attach id. A new
    // attach ends the one before; its pump then sends nothing more.
    let mut follower: Option<(UnixStream, Arc<AtomicBool>)> = None;
    let mut next_attach: u64 = 0;
    let end_follower = |f: &mut Option<(UnixStream, Arc<AtomicBool>)>| {
        if let Some((closer, detached)) = f.take() {
            detached.store(true, Ordering::SeqCst);
            let _ = closer.shutdown(Shutdown::Both);
        }
    };
    // Commands of this guest's still running: past CHAT_OPS_AT_ONCE the
    // next is refused, so a guest can't fan out threads or git runs.
    let running = Arc::new(AtomicUsize::new(0));
    let extras = sh.opts.extras.clone();
    let mut attaches: std::collections::VecDeque<Instant> = std::collections::VecDeque::new();
    let mut partial = None;
    loop {
        match ws::read_message(&mut rd, true, &mut partial) {
            Ok(Message::Text(t)) => {
                let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                let rf = v["ref"].clone();
                match v["t"].as_str().unwrap_or("") {
                    "chat-attach" => {
                        while attaches.front().is_some_and(|t| t.elapsed() > ATTACH_WINDOW) {
                            attaches.pop_front();
                        }
                        if attaches.len() >= ATTACHES_PER_WINDOW {
                            // The attach running now keeps running.
                            let _ = tx.send(Out::Text(json!({"t": "chat-attached", "ref": rf, "error": super::chat::BUSY}).to_string()));
                            continue;
                        }
                        attaches.push_back(Instant::now());
                        end_follower(&mut follower);
                        let after = v["after"].as_u64();
                        let c = crew_core::deliver::Conn::open_after(&pane.socket, "share", after, false).and_then(|c| {
                            c.follow()?;
                            let closer = c.closer()?;
                            Ok((c, closer))
                        });
                        let (mut c, closer) = match c {
                            Ok(x) => x,
                            Err(e) => {
                                let _ = tx.send(Out::Text(json!({"t": "chat-attached", "ref": rf, "error": pages::scrub(&e)}).to_string()));
                                continue;
                            }
                        };
                        next_attach += 1;
                        let aid = next_attach;
                        let detached = Arc::new(AtomicBool::new(false));
                        follower = Some((closer, detached.clone()));
                        let _ = tx.send(Out::Text(json!({"t": "chat-attached", "ref": rf, "id": aid}).to_string()));
                        let ptx = tx.clone();
                        let hello = c.hello.clone();
                        std::thread::Builder::new().name("share-chat".into()).spawn(move || {
                            // A blocking send: a long replay waits on the
                            // guest's writer, and a guest that stops reading
                            // is ended by its write timeout, which ends this.
                            let mut send = |line: Value| !detached.load(Ordering::SeqCst) && ptx.send(Out::Text(json!({"t": "chat", "id": aid, "line": line}).to_string())).is_ok();
                            let mut open = super::chat::guest_line(hello).is_none_or(&mut send);
                            while open {
                                match c.line() {
                                    Ok(l) => {
                                        if let Some(g) = super::chat::guest_line(l) {
                                            open = send(g);
                                        }
                                    }
                                    Err(_) => {
                                        send(json!({"op": "relay_gone"}));
                                        break;
                                    }
                                }
                            }
                        })?;
                    }
                    // Only the attach it names: a stale attach's detach
                    // leaves the newest one running.
                    "chat-detach" if v["id"].as_u64() == Some(next_attach) => end_follower(&mut follower),
                    "chat-detach" => {}
                    "chat-op" => {
                        let cmd = v["cmd"].as_str().unwrap_or("").to_string();
                        let args = v["args"].clone();
                        if running.fetch_add(1, Ordering::SeqCst) >= CHAT_OPS_AT_ONCE {
                            running.fetch_sub(1, Ordering::SeqCst);
                            let _ = tx.send(Out::Text(json!({"t": "chat-refused", "ref": rf, "why": super::chat::BUSY}).to_string()));
                            continue;
                        }
                        let (otx, pane, me, done, extras) = (tx.clone(), pane.clone(), me.clone(), running.clone(), extras.clone());
                        // Off this thread: a diff or a revert can take a while.
                        std::thread::spawn(move || {
                            struct Done(Arc<AtomicUsize>);
                            impl Drop for Done {
                                fn drop(&mut self) {
                                    self.0.fetch_sub(1, Ordering::SeqCst);
                                }
                            }
                            let _done = Done(done);
                            let reply = match super::chat::run(&pane, level, extras.load(Ordering::SeqCst), &me, &cmd, &args) {
                                Ok(r) => json!({"t": "chat-ok", "ref": rf, "result": r}),
                                Err(why) => json!({"t": "chat-refused", "ref": rf, "why": pages::scrub(&why)}),
                            };
                            let _ = otx.send(Out::Text(reply.to_string()));
                        });
                    }
                    _ => {}
                }
            }
            Ok(Message::Ping(p)) => {
                let _ = tx.try_send(Out::Pong(p));
            }
            Ok(Message::Binary(_)) | Ok(Message::Pong(_)) => {}
            Ok(Message::Close(_)) | Err(_) => break,
        }
    }

    end_follower(&mut follower);
    let _ = tx.try_send(Out::Close(1000));
    let _ = conn.shutdown(Shutdown::Both);
    sh.st.lock().unwrap().guests.retain(|g| g.id != id);
    changed(sh);
    Ok(())
}

/// Whether the peer has left, looked at without waiting or reading: its end
/// is closed (a read of zero), or what it sent next is a Close frame, as a
/// browser sends when its tab closes. A waiting guest page sends nothing
/// else, so a Close is what would sit at the front.
fn gone(conn: &TcpStream) -> bool {
    if conn.set_nonblocking(true).is_err() {
        return false;
    }
    let mut b = [0u8; 1];
    let left = match conn.peek(&mut b) {
        Ok(0) => true,
        Ok(_) => b[0] & 0x0F == ws::OP_CLOSE,
        Err(_) => false,
    };
    let _ = conn.set_nonblocking(false);
    left
}

/// A guest's writer: one message at a time, in order. A write that fails
/// ends the socket, which ends the guest's reader.
fn drain(mut sock: TcpStream, rx: Receiver<Out>) {
    while let Ok(m) = rx.recv() {
        let r = match &m {
            Out::Text(t) => ws::write_frame(&mut sock, ws::OP_TEXT, t.as_bytes(), None),
            Out::Binary(b) => ws::write_frame(&mut sock, ws::OP_BINARY, b, None),
            Out::Ping => ws::write_frame(&mut sock, ws::OP_PING, b"", None),
            Out::Pong(p) => ws::write_frame(&mut sock, ws::OP_PONG, p, None),
            Out::Close(code) => {
                let _ = ws::write_frame(&mut sock, ws::OP_CLOSE, &ws::close_payload(*code), None);
                let _ = sock.shutdown(Shutdown::Both);
                return;
            }
        };
        if r.is_err() {
            let _ = sock.shutdown(Shutdown::Both);
            return;
        }
    }
}
