//! The tmux backend: the app's own sessions.
//!
//! ```text
//! $XDG_STATE_HOME/seamux/        (~/.local/state/seamux)
//!   tmux.sock         the app's tmux server
//!   workspaces.json   {"version": 1,
//!                      "workspaces": [{"id", "title", "cwd", "created"}],
//!                      "panes": [{"id", "ws", "session", "cwd", "created"}]}
//!   workspaces.lock   held while the registry is read, changed and written
//! ```
//!
//! A workspace is a record; each pane is its own tmux session, named
//! `seamux-<pane id>` and started with SEAMUX_WORKSPACE_ID, SEAMUX_PANE_ID and
//! SEAMUX_BACKEND=tmux, and with no CMUX_* variable at all. Ids are UUIDs. A
//! pane whose session has gone is dropped when the registry is read. Every
//! pane's session runs on tmux.sock.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use serde_json::{json, Value};

use super::{Backend, Kind, PaneRow, Target, WorkspaceRow};
use crate::tmuxutil::{has_extkeys, sh_quote, tmux_bin, EXTKEYS_FEATURE};

/// Opt-in live cache for long-running processes (`seamux-app` and future
/// daemons) that already watch `workspaces.json`, `sessions.touch`, and the
/// tmux server PID via `TmuxBackend::follow()`. Avoids spawning `tmux
/// list-sessions` on every read while preserving strict pruning for CLI and
/// test callers.
mod live_cache {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant, SystemTime};
    use serde_json::Value;

    /// Safety cap: re-verify against tmux at least this often even if a hook
    /// was cleared externally.
    const MAX_AGE: Duration = Duration::from_secs(30);

    #[derive(Clone, PartialEq, Eq)]
    pub struct Stamp {
        gen: u64,
        reg: Option<(SystemTime, u64)>,
        touched: Option<(SystemTime, u64)>,
    }

    struct Entry {
        dir: PathBuf,
        stamp: Stamp,
        at: Instant,
        reg: Value,
    }

    struct State {
        enabled_dir: Option<PathBuf>,
        entry: Option<Entry>,
    }

    static GEN: AtomicU64 = AtomicU64::new(1);

    fn state() -> &'static Mutex<State> {
        static S: OnceLock<Mutex<State>> = OnceLock::new();
        S.get_or_init(|| Mutex::new(State { enabled_dir: None, entry: None }))
    }

    fn meta(p: &Path) -> Option<(SystemTime, u64)> {
        let m = std::fs::metadata(p).ok()?;
        Some((m.modified().ok()?, m.len()))
    }

    pub fn stamp(dir: &Path) -> Stamp {
        Stamp {
            gen: GEN.load(Ordering::Acquire),
            reg: meta(&dir.join("workspaces.json")),
            touched: meta(&dir.join(super::TOUCHED)),
        }
    }

    pub fn enable(dir: PathBuf) {
        let mut s = state().lock().unwrap_or_else(|p| p.into_inner());
        s.enabled_dir = Some(dir);
        s.entry = None;
        GEN.fetch_add(1, Ordering::AcqRel);
    }

    pub fn invalidate() {
        GEN.fetch_add(1, Ordering::AcqRel);
    }

    pub fn get(dir: &Path) -> Option<Value> {
        let s = state().lock().unwrap_or_else(|p| p.into_inner());
        if s.enabled_dir.as_deref() != Some(dir) {
            return None;
        }
        let e = s.entry.as_ref()?;
        if e.dir == dir && e.at.elapsed() < MAX_AGE && e.stamp == stamp(dir) {
            return Some(e.reg.clone());
        }
        None
    }

    pub fn pre_stamp(dir: &Path) -> (u64, Option<(SystemTime, u64)>) {
        (GEN.load(Ordering::Acquire), meta(&dir.join(super::TOUCHED)))
    }

    pub fn put_if_fresh(dir: &Path, reg: &Value, pre: (u64, Option<(SystemTime, u64)>)) {
        let mut s = state().lock().unwrap_or_else(|p| p.into_inner());
        if s.enabled_dir.as_deref() != Some(dir) {
            return;
        }
        let now = stamp(dir);
        if (now.gen, now.touched) != pre {
            return;
        }
        s.entry = Some(Entry { dir: dir.to_path_buf(), stamp: now, at: Instant::now(), reg: reg.clone() });
    }
}

pub struct TmuxBackend {
    dir: PathBuf,
    /// The login shell a pane runs in; None is $SHELL, else /bin/zsh.
    shell: Option<String>,
    /// Where crew's pane files are; None is status::pane_dir().
    pane_files: Option<PathBuf>,
}

/// `$XDG_STATE_HOME/seamux`, else `~/.local/state/seamux`.
pub fn state_dir() -> PathBuf {
    crate::py::env_or("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::py::home().join(".local/state"))
        .join("seamux")
}

/// Whether a Claude runs in the tmux session `t`: a `claude` process on its
/// pane's terminal. tmux's own pane_current_command can name the shell that
/// started Claude, so the terminal's processes are asked instead.
pub fn runs_claude(t: &Target) -> bool {
    claude_on(t).unwrap_or(false)
}

/// `runs_claude`, except that None means tmux or ps did not answer: a
/// guard reads that as "could not tell", never as "no Claude".
pub fn claude_on(t: &Target) -> Option<bool> {
    program_on(t, "claude")
}

/// `claude_on` for any agent's program, as ps names it ("agy"): a pane
/// that runs another vendor's agent is asked for that one.
pub fn program_on(t: &Target, program: &str) -> Option<bool> {
    let tty = pane_tty(t)?;
    let ps = crate::py::env_or("CREW_PS").unwrap_or_else(|| "/bin/ps".into());
    let out = Command::new(ps).args(["-t", &tty, "-o", "comm="]).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).lines().any(|c| c.trim().rsplit('/').next() == Some(program)))
}

/// `t`'s main pane, the one its agent runs in: (tmux pane id, terminal as
/// `ps -t` takes it). A companion shell split under it (`@seamux_role`
/// shell) is never it, even while that shell is the active pane. None when
/// tmux does not say.
pub fn main_pane(t: &Target) -> Option<(String, String)> {
    let o = tmux(&t.socket, &["list-panes", "-t", &pane_of(t), "-F", "#{pane_id}|#{@seamux_role}|#{pane_tty}"]).ok()?;
    if !o.status.success() {
        return None;
    }
    String::from_utf8_lossy(&o.stdout).lines().find_map(|l| {
        let mut f = l.splitn(3, '|');
        let (id, role, tty) = (f.next()?, f.next()?, f.next()?);
        let tty = tty.trim().trim_start_matches("/dev/");
        (role != "shell" && id.starts_with('%') && !tty.is_empty() && tty.chars().all(|c| c.is_ascii_alphanumeric()))
            .then(|| (id.to_string(), tty.to_string()))
    })
}

/// The terminal of `t`'s main pane (never its `@seamux_role` shell split,
/// even while that shell is the active pane), as `ps -t` takes it
/// ("ttys012"), or None when tmux does not say.
pub fn pane_tty(t: &Target) -> Option<String> {
    main_pane(t).map(|(_, tty)| tty)
}

/// Whether tmux's error says its server is gone: none runs, the socket is
/// missing, or nothing listens on it. A refused permission or any other
/// error is not that: the server may be there and unreadable.
pub fn server_gone(err: &str) -> bool {
    err.contains("no server running")
        || (err.contains("error connecting") && (err.contains("(No such file or directory)") || err.contains("(Connection refused)")))
}

/// The hook that says a session closed: a slot of its own in the hook's
/// list, so a tmux.conf's own keep running, and setting it again changes
/// nothing.
const CLOSE_HOOK: &str = "session-closed[87]";
/// The file it writes, beside the registry.
pub const TOUCHED: &str = "sessions.touch";
/// The alert-bell slots seamux's hooks take: one marks the session, the next
/// tells the app.
const BELL_HOOK: &str = "alert-bell[87]";
const BELL_TOLD_HOOK: &str = "alert-bell[88]";
/// The file a bell writes, beside the registry.
pub const BELLED: &str = "bells.touch";

/// `s` inside a tmux command's double quotes, its formats not expanded.
fn tmux_quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '\\' | '"' | '$' => out.extend(['\\', c]),
            '#' => out.push_str("##"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// What a tmux server says when asked for its sessions.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Server {
    /// It answered.
    Up,
    /// It said plainly that it is not there (server_gone).
    Gone,
    /// tmux would not run, or failed some other way: could not tell.
    Unknown,
}

/// For tests: kill the server on `socket` and wait until it says it is
/// gone. `kill-server` returns before the server has exited, so a read
/// straight after it can still find the server up, or its socket there.
#[cfg(test)]
pub(crate) fn kill_server_and_wait(socket: &str) {
    let _ = tmux(socket, &["kill-server"]);
    for _ in 0..200 {
        if server_says(socket) == Server::Gone {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    panic!("the tmux server on {socket} still answers 5 s after kill-server");
}

/// Ask the server on `socket` for its sessions.
pub fn server_says(socket: &str) -> Server {
    match tmux(socket, &["list-sessions"]) {
        Ok(o) if o.status.success() => Server::Up,
        Ok(o) if server_gone(&String::from_utf8_lossy(&o.stderr)) => Server::Gone,
        _ => Server::Unknown,
    }
}

/// The sessions on one socket, as prune asks for them: Server, with the
/// names when it answered.
enum Sessions {
    Up(HashSet<String>),
    Gone,
    Unknown,
}

fn sessions_on(socket: &str) -> Sessions {
    match tmux(socket, &["list-sessions", "-F", "#{session_name}"]) {
        Ok(o) if o.status.success() => Sessions::Up(String::from_utf8_lossy(&o.stdout).lines().map(str::to_string).collect()),
        Ok(o) if server_gone(&String::from_utf8_lossy(&o.stderr)) => Sessions::Gone,
        _ => Sessions::Unknown,
    }
}

/// The target for a command on `t`'s pane: `=name:`, the session by its exact
/// name, then its window. A bare `=name` is a session target only, and
/// pane commands (send-keys, capture-pane, display-message) refuse it.
pub fn pane_of(t: &Target) -> String {
    format!("={}:", t.session)
}

/// A `ps -o comm=` line that is Claude Code: its name, or a path ending in it.
pub fn is_claude(comm: &str) -> bool {
    comm.trim().rsplit('/').next() == Some("claude")
}

/// Have the server at `socket` mark a session that rings the bell, even in
/// the window a client shows, where tmux sets no flag of its own. A slot of
/// its own in the hook's list, so a tmux.conf's own bell hooks keep running,
/// and setting it again changes nothing.
pub fn mark_bells(socket: &str) -> Result<(), String> {
    tmux_ok(socket, &["set-hook", "-g", BELL_HOOK, "set-option @seamux_bell 1"]).map(|_| ())
}

/// Type `text` into the tmux session `t`, as is (a trailing \r is Enter).
pub fn send_text(t: &Target, text: &str) -> Result<(), String> {
    // `--` ends tmux's options, so text that starts with `-` is typed, not parsed.
    let o = tmux(&t.socket, &["send-keys", "-t", &pane_of(t), "-l", "--", text]).map_err(|e| e.to_string())?;
    if o.status.success() {
        Ok(())
    } else {
        Err(format!("tmux send-keys: {}", String::from_utf8_lossy(&o.stderr).trim()))
    }
}

impl Default for TmuxBackend {
    fn default() -> Self {
        TmuxBackend::at(state_dir())
    }
}

/// A random (version 4) UUID, upper case as cmux's are.
pub fn new_id() -> String {
    let mut b = [0u8; 16];
    let read = fs::File::open("/dev/urandom").and_then(|mut f| std::io::Read::read_exact(&mut f, &mut b));
    if read.is_err() {
        // Never two alike in one process, even without /dev/urandom.
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let n = t ^ ((std::process::id() as u128) << 64);
        b = n.to_le_bytes();
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02X}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The title a workspace shows: the person's (`custom_title`), else the
/// registry's or crew's (`title`), as cmux kept them (decision d9).
pub fn shown_title(w: &Value) -> String {
    let c = s(w, "custom_title");
    if c.is_empty() { s(w, "title") } else { c }
}

/// Whether crew may retitle a workspace: it has no title of the person's
/// (`custom_title`), or that one is a ticket title of crew's kind. cmux's
/// rule: has_custom_title false, or crew_named.
pub fn crew_may_retitle(custom_title: &str) -> bool {
    custom_title.is_empty() || crew_named(custom_title)
}

fn crews_title_of(w: &Value) -> bool {
    crew_may_retitle(&s(w, "custom_title"))
}

/// `^[A-Z]+-\d+( · | / |$)` on a title (`$` also before a trailing newline):
/// the names crew-sync gives for a branch's ticket, a subfolder's
/// ` / <path>` included.
pub fn crew_named(t: &str) -> bool {
    let up: String = t.chars().take_while(|c| c.is_ascii_uppercase()).collect();
    if up.is_empty() {
        return false;
    }
    let r = &t[up.len()..];
    let Some(r) = r.strip_prefix('-') else { return false };
    let d: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
    if d.is_empty() {
        return false;
    }
    let r = &r[d.len()..];
    r.is_empty() || r == "\n" || r.starts_with(" · ") || r.starts_with(" / ")
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

/// The registry's `key` list, or [].
fn list(reg: &Value, key: &str) -> Vec<Value> {
    reg.get(key).and_then(Value::as_array).cloned().unwrap_or_default()
}

/// The ids (upper case) of workspaces with a `kind` (the Bosun's): the
/// lists every reader takes (workspaces, panes, gone) leave them out, and
/// only `kind_row` and `target` find them (docs/adr, the bosun plan).
fn hidden_ids(reg: &Value) -> std::collections::HashSet<String> {
    list(reg, "workspaces").iter().filter(|w| has_kind(w)).map(|w| s(w, "id").to_ascii_uppercase()).collect()
}

/// Whether a registry workspace row carries a `kind` (the Bosun's): the one
/// rule every reader of workspaces.json uses to leave it out.
pub fn has_kind(w: &Value) -> bool {
    !s(w, "kind").is_empty()
}

/// A workspace of one `kind`, as `kind_row` finds it.
#[derive(Clone, Debug, PartialEq)]
pub struct KindRow {
    pub ws: String,
    pub cwd: String,
    /// Its pane whose session runs, if any.
    pub live: Option<String>,
    /// Its pane lost with the tmux server, kept for a restart, if any.
    pub gone: Option<String>,
}

/// The variables a tmux call drops: cmux's, and an outer tmux's.
pub fn scrubbed(name: &str) -> bool {
    name.starts_with("CMUX_") || name == "TMUX" || name == "TMUX_PANE"
}

/// The tmux command with no cmux (or outer tmux) in its environment: a server
/// it starts must never hand a session cmux's ids.
fn tmux_command() -> Command {
    let mut c = Command::new(tmux_bin());
    for (k, _) in std::env::vars_os() {
        let k = k.to_string_lossy();
        if scrubbed(&k) {
            c.env_remove(k.as_ref());
        }
    }
    c.stdin(Stdio::null());
    c
}

/// tmux on `sock` (tmux_command).
pub fn tmux(sock: &str, args: &[&str]) -> std::io::Result<Output> {
    tmux_command().arg("-S").arg(sock).args(args).output()
}

fn tmux_ok(sock: &str, args: &[&str]) -> Result<String, String> {
    let o = tmux(sock, args).map_err(|e| format!("tmux: {e}"))?;
    if o.status.success() {
        Ok(String::from_utf8_lossy(&o.stdout).into_owned())
    } else {
        Err(format!("tmux {}: {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&o.stderr).trim()))
    }
}

impl TmuxBackend {
    /// The backend whose socket and registry live in `dir`.
    pub fn at(dir: PathBuf) -> TmuxBackend {
        TmuxBackend { dir, shell: None, pane_files: None }
    }

    /// The same backend reading and cleaning crew's pane files in `dir`
    /// instead of status::pane_dir(). Tests use it.
    pub fn with_pane_files(mut self, dir: &Path) -> TmuxBackend {
        self.pane_files = Some(dir.to_path_buf());
        self
    }

    /// The folder crew's pane files for these panes live in.
    pub fn pane_files(&self) -> PathBuf {
        self.pane_files.clone().unwrap_or_else(crate::status::pane_dir)
    }

    /// A closed pane's crew files: its pane file, hold and bgonly markers,
    /// and a held command. Nothing is left to pin its workspace or offer it.
    fn forget_files(&self, pane: &str) {
        let dir = self.pane_files();
        crate::status::remove(&dir, pane);
        crate::held::remove(&dir, pane);
    }

    /// The same backend with its panes in `shell` instead of $SHELL. Tests
    /// use it: a person's real login shell can stall before its prompt (an rc
    /// file that reads a folder macOS has not granted, say).
    pub fn with_shell(mut self, shell: &str) -> TmuxBackend {
        self.shell = Some(shell.to_string());
        self
    }

    /// The folder the registry, its lock and the socket live in.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The registry as on disk, read without the lock and without pruning:
    /// what the doctor looks at must not change because it looked.
    pub fn registry(&self) -> Result<Value, String> {
        self.read()
    }

    /// Where the pane record `p` (a registry `panes` entry) runs.
    pub fn target_of(&self, p: &Value) -> Target {
        self.pane_target(p)
    }

    /// Whether a Claude runs on each pane, by pane id in upper case, from one
    /// look at each tmux server and one at the processes, where `target` and
    /// `claude_on` start three processes a pane. Holds only the panes that
    /// look settles: ask about any other by itself.
    pub fn claude_by_pane(&self) -> HashMap<String, bool> {
        let panes = self.pane_targets();
        let sockets: HashSet<&str> = panes.iter().map(|(_, t)| t.socket.as_str()).collect();
        // (socket, session) -> its main pane's terminal, picked as main_pane does.
        let mut ttys: HashMap<(String, String), String> = HashMap::new();
        for socket in sockets {
            let Ok(o) = tmux(socket, &["list-panes", "-a", "-F", "#{window_active}|#{@seamux_role}|#{pane_tty}|#{session_name}"]) else { continue };
            if !o.status.success() {
                continue;
            }
            for l in String::from_utf8_lossy(&o.stdout).lines() {
                let mut f = l.splitn(4, '|');
                let (Some(active), Some(role), Some(tty), Some(session)) = (f.next(), f.next(), f.next(), f.next()) else { continue };
                let tty = tty.trim().trim_start_matches("/dev/");
                if active == "1" && role != "shell" && !tty.is_empty() && tty.chars().all(|c| c.is_ascii_alphanumeric()) {
                    ttys.entry((socket.to_string(), session.to_string())).or_insert_with(|| tty.to_string());
                }
            }
        }
        if ttys.is_empty() {
            return HashMap::new();
        }
        let ps = crate::py::env_or("CREW_PS").unwrap_or_else(|| "/bin/ps".into());
        let Ok(o) = Command::new(ps).args(["-ax", "-o", "tty=,comm="]).output() else { return HashMap::new() };
        if !o.status.success() {
            return HashMap::new();
        }
        let mut claude: HashMap<String, bool> = HashMap::new();
        for l in String::from_utf8_lossy(&o.stdout).lines() {
            if let Some((tty, comm)) = l.trim().split_once(char::is_whitespace) {
                *claude.entry(tty.to_string()).or_default() |= is_claude(comm);
            }
        }
        panes
            .into_iter()
            .filter_map(|(id, t)| Some((id, *claude.get(ttys.get(&(t.socket, t.session))?)?)))
            .collect()
    }

    /// Whether the session behind `t` exists (false when tmux cannot say).
    pub fn has_session(&self, t: &Target) -> bool {
        self.alive(t)
    }

    pub fn socket(&self) -> String {
        self.dir.join("tmux.sock").to_string_lossy().into_owned()
    }

    fn registry_path(&self) -> PathBuf {
        self.dir.join("workspaces.json")
    }

    /// The registry as on disk; an empty one when there is no file yet. A
    /// file that is there but cannot be read is an error, so nothing writes
    /// an empty registry over it.
    fn read(&self) -> Result<Value, String> {
        let path = self.registry_path();
        let text = match fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({"version": 1, "workspaces": [], "panes": []})),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        serde_json::from_str::<Value>(&text)
            .ok()
            .filter(Value::is_object)
            .ok_or_else(|| format!("{} is not a registry this app can read; it was left as it is", path.display()))
    }

    /// Written whole, through a temporary file and a rename.
    fn write(&self, reg: &Value) -> Result<(), String> {
        fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let tmp = self.dir.join(format!("workspaces.json.{}.tmp", std::process::id()));
        fs::write(&tmp, serde_json::to_string_pretty(reg).unwrap_or_default()).map_err(|e| e.to_string())?;
        fs::rename(&tmp, self.registry_path()).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            e.to_string()
        })
    }

    /// Read, change and write the registry under its lock. Panes whose
    /// session has gone are dropped first.
    fn update<T>(&self, change: impl FnOnce(&mut Value) -> Result<T, String>) -> Result<T, String> {
        let _l = self.lock();
        let pre = live_cache::pre_stamp(&self.dir);
        let mut reg = self.read()?;
        let before = reg.clone();
        self.prune(&mut reg);
        let pruned = reg != before;
        match change(&mut reg) {
            Ok(t) => {
                // A read that changed nothing leaves the file and its mtime
                // alone: the board rebuilds whenever that mtime moves.
                if reg != before {
                    self.write(&reg)?;
                }
                live_cache::put_if_fresh(&self.dir, &reg, pre);
                Ok(t)
            }
            Err(e) => {
                if pruned {
                    let _ = self.write(&reg);
                }
                Err(e)
            }
        }
    }

    fn lock(&self) -> crate::status::Lock {
        crate::status::lock_file(&self.dir, "workspaces.lock")
    }

    /// Enable the process-wide live registry cache for `dir` (only for
    /// long-running apps/daemons that also call `follow()` and invalidate on
    /// `"reg"` / `Full` wakes).
    pub fn enable_live_cache(dir: PathBuf) {
        live_cache::enable(dir);
    }

    /// Force the next `snapshot()` to re-read and prune against tmux.
    pub fn invalidate_cache() {
        live_cache::invalidate();
    }

    /// The live registry: read under the lock, dead panes dropped (and
    /// written back when there were any). Uses the live cache when enabled
    /// and neither `workspaces.json` nor `sessions.touch` has moved.
    fn snapshot(&self) -> Result<Value, String> {
        if let Some(cached) = live_cache::get(&self.dir) {
            return Ok(cached);
        }
        self.update(|reg| Ok(reg.clone()))
    }

    /// A pane's session, on its own socket when its record names one (a
    /// session adopted where it ran, in a registry from before cmux's
    /// removal), else on the app's.
    fn pane_target(&self, p: &Value) -> Target {
        let socket = Some(s(p, "socket")).filter(|x| !x.is_empty()).unwrap_or_else(|| self.socket());
        Target { socket, session: s(p, "session") }
    }

    /// Whether this backend's tmux server can be asked: it answers, or it
    /// says plainly that no server runs (its sessions are gone). False when
    /// tmux itself could not be run or failed some other way.
    pub fn answers(&self) -> bool {
        match tmux(&self.socket(), &["list-sessions"]) {
            Ok(o) => o.status.success() || server_gone(&String::from_utf8_lossy(&o.stderr)),
            Err(_) => false,
        }
    }

    fn alive(&self, t: &Target) -> bool {
        tmux(&t.socket, &["has-session", "-t", &format!("={}", t.session)]).map(|o| o.status.success()).unwrap_or(false)
    }

    /// Drop panes whose session has gone. One lost with its whole tmux
    /// server (a reboot, a kill-server) moves to `gone`, where the app offers
    /// to restart it; one that ended while its server ran (its shell exited)
    /// is simply dropped. A pane whose server could not be asked at all (tmux
    /// would not run, or failed some other way) stays as it is: that is no
    /// proof it is gone, and a read must not move every pane to `gone`.
    fn prune(&self, reg: &mut Value) {
        let panes = list(reg, "panes");
        if panes.is_empty() {
            return;
        }
        // The server is asked once for all its sessions, not once per pane.
        let listed = sessions_on(&self.socket());
        let mut gone = list(reg, "gone");
        // In the registry's order: a kept pane stays where it was.
        let mut kept = Vec::new();
        for p in &panes {
            let t = self.pane_target(p);
            let says = match &listed {
                // Not listed: asked by name before it is dropped, since tmux
                // can print a name otherwise than it is stored (non-ASCII,
                // with no UTF-8 locale), and the server may have gone since.
                Sessions::Up(names) => {
                    if names.contains(&t.session) || self.alive(&t) {
                        kept.push(p.clone());
                        continue;
                    }
                    server_says(&t.socket)
                }
                Sessions::Gone => Server::Gone,
                Sessions::Unknown => Server::Unknown,
            };
            match says {
                Server::Up => {}
                Server::Gone => {
                    if !gone.iter().any(|g| s(g, "id").eq_ignore_ascii_case(&s(p, "id"))) {
                        gone.push(p.clone());
                    }
                }
                Server::Unknown => kept.push(p.clone()),
            }
        }
        if kept.len() == panes.len() {
            return;
        }
        reg["panes"] = Value::Array(kept);
        reg["gone"] = Value::Array(gone);
    }

    /// Panes lost with their tmux server, kept for a restart: (pane id,
    /// workspace id, cwd).
    pub fn gone(&self) -> Result<Vec<(String, String, String)>, String> {
        let reg = self.snapshot()?;
        let hidden = hidden_ids(&reg);
        Ok(list(&reg, "gone")
            .iter()
            .filter(|p| !hidden.contains(&s(p, "ws").to_ascii_uppercase()))
            .map(|p| (s(p, "id"), s(p, "ws"), s(p, "cwd")))
            .collect())
    }

    /// Start a gone pane again, running `claude` in a new session that keeps
    /// the pane's id (so its pane file and SEAMUX ids carry on).
    /// Refused when the gone pane's Claude session already runs in a live
    /// pane: two panes resuming one transcript would write over each other.
    pub fn restart(&self, pane: &str, claude: &str) -> Result<(), String> {
        let mut made = None;
        let files = self.pane_files();
        self.update(|reg| {
            let gone = list(reg, "gone");
            let p = gone.iter().find(|g| s(g, "id").eq_ignore_ascii_case(pane)).ok_or_else(|| format!("no gone pane {pane:?}"))?.clone();
            if let Some(sid) = crate::status::read(&files, &s(&p, "id")).map(|f| f.session).filter(|x| !x.is_empty()) {
                // A file still saying so is not enough (a Claude that crashed
                // leaves it working): a claude process on that pane's terminal
                // is, and so is one tmux or ps would not say about.
                let running = list(reg, "panes").into_iter().find(|q| {
                    crate::status::read(&files, &s(q, "id")).is_some_and(|f| f.session == sid && f.state != "ended")
                        && (crate::status::asleep(&files, &s(q, "id")) || claude_on(&self.pane_target(q)) != Some(false))
                });
                if let Some(q) = running {
                    return Err(format!("session {sid} already runs in pane {}", s(&q, "id")));
                }
            }
            self.start_as(reg, &s(&p, "ws"), &s(&p, "cwd"), claude, &s(&p, "id"), &mut made)?;
            reg["gone"] = Value::Array(gone.into_iter().filter(|g| !s(g, "id").eq_ignore_ascii_case(pane)).collect());
            Ok(())
        })
        .map_err(|e| self.unmake(made.take(), e))
    }

    /// A workspace with the id `ws` (an archived workspace's, kept so what
    /// is keyed by it carries on) at `cwd`, with one pane running `claude`.
    /// Refuses an id the registry already has.
    pub fn revive(&self, ws: &str, title: &str, cwd: &str, claude: &str) -> Result<String, String> {
        if !crate::ident::is_uuid(ws) {
            return Err(format!("not a workspace id: {ws:?}"));
        }
        let mut made = None;
        self.update(|reg| {
            if list(reg, "workspaces").iter().any(|w| s(w, "id").eq_ignore_ascii_case(ws)) {
                return Err(format!("workspace {ws} is already here"));
            }
            reg["workspaces"].as_array_mut().ok_or("the registry has no workspaces list")?
                .push(json!({"id": ws, "title": title, "cwd": cwd, "created": now_secs()}));
            self.start(reg, ws, cwd, claude, &mut made)
        })
        .map_err(|e| self.unmake(made.take(), e))
    }

    /// Close workspace `ws`: every pane's session ends, and its record and
    /// its panes' go. Err when the registry has no such workspace.
    pub fn close_workspace(&self, ws: &str) -> Result<(), String> {
        self.update(|reg| {
            if !list(reg, "workspaces").iter().any(|w| s(w, "id").eq_ignore_ascii_case(ws)) {
                return Err(format!("no workspace {ws:?}"));
            }
            let (mine, rest): (Vec<Value>, Vec<Value>) = list(reg, "panes").into_iter().partition(|p| s(p, "ws").eq_ignore_ascii_case(ws));
            for p in &mine {
                let t = self.pane_target(p);
                let _ = tmux(&t.socket, &["kill-session", "-t", &format!("={}", t.session)]);
                self.forget_files(&s(p, "id"));
            }
            for g in list(reg, "gone").iter().filter(|g| s(g, "ws").eq_ignore_ascii_case(ws)) {
                self.forget_files(&s(g, "id"));
            }
            reg["panes"] = Value::Array(rest);
            reg["gone"] = Value::Array(list(reg, "gone").into_iter().filter(|p| !s(p, "ws").eq_ignore_ascii_case(ws)).collect());
            reg["workspaces"] = Value::Array(list(reg, "workspaces").into_iter().filter(|w| !s(w, "id").eq_ignore_ascii_case(ws)).collect());
            Ok(())
        })
    }

    /// Forget a gone pane: its restart was declined. Its crew files go with
    /// it, as a closed pane's do.
    pub fn forget(&self, pane: &str) -> Result<(), String> {
        self.update(|reg| {
            if list(reg, "gone").iter().any(|g| s(g, "id").eq_ignore_ascii_case(pane)) {
                self.forget_files(pane);
            }
            let gone = list(reg, "gone");
            reg["gone"] = Value::Array(gone.into_iter().filter(|g| !s(g, "id").eq_ignore_ascii_case(pane)).collect());
            Ok(())
        })
    }

    /// Have the server write TOUCHED whenever a session closes, however it
    /// does. A byte each time: an empty write leaves the file's time alone.
    /// (Nothing runs when the server itself is killed: `follow` hears that.)
    pub fn tell_closed(&self) -> Result<(), String> {
        let run = format!("echo > {}", sh_quote(&self.dir.join(TOUCHED).to_string_lossy()));
        tmux_ok(&self.socket(), &["set-hook", "-g", CLOSE_HOOK, &format!("run-shell -b {}", tmux_quote(&run))]).map(|_| ())
    }

    /// Have the server mark a session that rings the bell (`@seamux_bell`,
    /// until its pane is looked at) and write BELLED, so the app hears it.
    pub fn tell_bells(&self) -> Result<(), String> {
        let run = format!("echo > {}", sh_quote(&self.dir.join(BELLED).to_string_lossy()));
        mark_bells(&self.socket())?;
        tmux_ok(&self.socket(), &["set-hook", "-g", BELL_TOLD_HOOK, &format!("run-shell -b {}", tmux_quote(&run))]).map(|_| ())
    }

    /// Wake `key` of `w` when a session here rings the bell.
    pub fn follow_bells(&self, w: &crate::watch::Watch, key: &str) {
        w.folders(key, vec![crate::watch::Folder::new(&self.dir, |n| n == BELLED)]);
    }

    /// Each pane's id, in upper case, and the tmux session behind it.
    pub fn pane_targets(&self) -> Vec<(String, Target)> {
        let Ok(reg) = self.read() else { return Vec::new() };
        list(&reg, "panes").iter().map(|p| (s(p, "id").to_ascii_uppercase(), self.pane_target(p))).collect()
    }

    /// The server's process; None when none answers.
    pub fn server_pid(&self) -> Option<i32> {
        tmux_ok(&self.socket(), &["display-message", "-p", "#{pid}"]).ok()?.trim().parse().ok().filter(|p| *p > 1)
    }

    /// Wake `key` of `w` when a workspace or pane is recorded or closed here,
    /// a session ends, or the server does. The server's end is told once:
    /// follow again on it, and again when there is a server to follow. False
    /// when there is none now.
    pub fn follow(&self, w: &crate::watch::Watch, key: &str) -> bool {
        w.folders(key, vec![crate::watch::Folder::new(&self.dir, |n| n == TOUCHED || n == "workspaces.json")]);
        // A server from before this hook, or one whose hooks were cleared.
        let _ = self.tell_closed();
        let _ = self.tell_bells();
        match self.server_pid() {
            Some(pid) => {
                w.exit(key, pid);
                true
            }
            None => false,
        }
    }

    /// The server's own settings, once a session exists: no bar or prefix
    /// (Claude Code uses Ctrl-B), focus events, modified keys through, and
    /// no exit when the last session ends.
    fn configure(&self, session: &str) -> Result<(), String> {
        let sock = self.socket();
        tmux_ok(&sock, &["set-option", "-t", session, "status", "off"])?;
        tmux_ok(&sock, &["set-option", "-t", session, "prefix", "None"])?;
        tmux_ok(&sock, &["set-option", "-t", session, "prefix2", "None"])?;
        tmux_ok(&sock, &["set-option", "-s", "focus-events", "on"])?;
        // The server outlives its last session, so a server that is gone was
        // killed or the machine restarted: prune keeps those panes for a
        // restart, and drops one whose own session ended.
        tmux_ok(&sock, &["set-option", "-s", "exit-empty", "off"])?;
        tmux_ok(&sock, &["set-option", "-s", "extended-keys", "on"])?;
        tmux_ok(&sock, &["set-option", "-s", "extended-keys-format", "csi-u"])?;
        let features = tmux_ok(&sock, &["show-options", "-s", "terminal-features"]).unwrap_or_default();
        if !has_extkeys(&features) {
            tmux_ok(&sock, &["set-option", "-as", "terminal-features", EXTKEYS_FEATURE])?;
        }
        // Without it the sweep still finds a session gone: never a reason not
        // to start one.
        if let Err(e) = self.tell_closed() {
            eprintln!("seamux: tmux: {e}");
        }
        Ok(())
    }

    /// Start the server on its own when none runs, from the state folder with
    /// the socket named relative to it. A tmux server keeps the command line
    /// that started it, and a new-session's names the pane's program (the
    /// Bosun's `seamux bosun run`, or claude), so a broad `pkill -f seamux`
    /// once killed the whole server. Started this way, ps shows only
    /// `tmux -S tmux.sock start-server ; set-option -s exit-empty off`.
    /// exit-empty goes off in the same call, or the server would exit at once
    /// with no session. A server that cannot be asked is left alone; the
    /// new-session after this starts one as before.
    fn start_server(&self) {
        let sock = self.socket();
        if !matches!(server_says(&sock), Server::Gone) {
            return;
        }
        let Some(name) = Path::new(&sock).file_name() else { return };
        // Disclaim macOS process responsibility so panes, shells, and tools
        // started inside tmux are not attributed back to Regatta.app (Rosetta
        // warnings, TCC prompts, or child energy impact).
        let mut cmd = crate::macos::DisclaimCmd::new(tmux_bin());
        cmd.env_remove_if(scrubbed)
            .current_dir(&self.dir)
            .stdin_null()
            .arg("-S")
            .arg(name)
            .args(["start-server", ";", "set-option", "-s", "exit-empty", "off"]);
        let started = cmd.output();
        // Said, not fatal: the new-session after this starts a server anyway,
        // with its program in the server's command line.
        match started {
            Ok(o) if !o.status.success() => eprintln!("seamux: tmux start-server: {}", String::from_utf8_lossy(&o.stderr).trim()),
            Err(e) => eprintln!("seamux: tmux start-server: {e}"),
            Ok(_) => {}
        }
    }

    /// A new pane (tmux session) in workspace `ws` at `cwd` running `claude`,
    /// recorded. `$SHELL -l` runs it, so PATH is a login shell's, and stays
    /// after it so the pane outlives Claude.
    fn start(&self, reg: &mut Value, ws: &str, cwd: &str, claude: &str, made: &mut Option<String>) -> Result<String, String> {
        self.start_as(reg, ws, cwd, claude, &new_id(), made)
    }

    /// `start`, for a pane whose id is `id` (a restart keeps it).
    fn start_as(&self, reg: &mut Value, ws: &str, cwd: &str, claude: &str, id: &str, made: &mut Option<String>) -> Result<String, String> {
        if !crate::ident::is_uuid(id) {
            return Err(format!("not a pane id: {id:?}"));
        }
        if !list(reg, "workspaces").iter().any(|w| s(w, "id").eq_ignore_ascii_case(ws)) {
            return Err(format!("no workspace {ws:?} in {}", self.registry_path().display()));
        }
        if !cwd.starts_with('/') || !Path::new(cwd).is_dir() {
            return Err(format!("not a directory: {cwd:?}"));
        }
        fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let id = id.to_string();
        let session = format!("seamux-{id}");
        let program = self.program(claude);
        let (wenv, penv) = (format!("SEAMUX_WORKSPACE_ID={ws}"), format!("SEAMUX_PANE_ID={id}"));
        self.start_server();
        tmux_ok(
            &self.socket(),
            &[
                "new-session", "-d", "-s", &session, "-c", cwd, "-x", "160", "-y", "48",
                "-e", &wenv, "-e", &penv, "-e", "SEAMUX_BACKEND=tmux",
                "-e", "COLORTERM=truecolor", "-e", "CLAUDE_CODE_TMUX_TRUECOLOR=1",
                &program,
            ],
        )?;
        *made = Some(session.clone());
        if let Err(e) = self.configure(&session) {
            let _ = tmux(&self.socket(), &["kill-session", "-t", &format!("={session}")]);
            return Err(e);
        }
        let panes = reg["panes"].as_array_mut().ok_or("the registry has no panes list")?;
        panes.push(json!({"id": id, "ws": ws, "session": session, "cwd": cwd, "created": now_secs()}));
        Ok(id)
    }

    /// What a pane runs for `line`: the login shell runs it, then stays as
    /// the pane's shell once it ends.
    fn program(&self, line: &str) -> String {
        let shell = self.shell.clone().unwrap_or_else(|| {
            std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/zsh".into())
        });
        let run = format!("{line}; exec {} -l", sh_quote(&shell));
        format!("{} -lc {}", sh_quote(&shell), sh_quote(&run))
    }

    /// Run `line` in live pane `pane` in place of what runs there now:
    /// tmux respawns its main pane (killing its processes), so the session,
    /// the pane's ids and an attached terminal all carry on, as `restart`
    /// keeps them for a gone pane. A companion shell beside it is left
    /// alone. Refused for a pane that is not live here, and for a `cwd`
    /// that is not a folder.
    pub fn relaunch(&self, pane: &str, line: &str, cwd: &str) -> Result<(), String> {
        if !cwd.starts_with('/') || !Path::new(cwd).is_dir() {
            return Err(format!("not a directory: {cwd:?}"));
        }
        let reg = self.read()?;
        let p = list(&reg, "panes").into_iter().find(|p| s(p, "id").eq_ignore_ascii_case(pane)).ok_or_else(|| format!("no live pane {pane:?}"))?;
        let t = self.pane_target(&p);
        if !self.alive(&t) {
            return Err(format!("pane {pane} has no tmux session"));
        }
        let (main, _) = main_pane(&t).ok_or_else(|| format!("tmux did not say which pane of {} runs its agent", t.session))?;
        let (wenv, penv) = (format!("SEAMUX_WORKSPACE_ID={}", s(&p, "ws")), format!("SEAMUX_PANE_ID={}", s(&p, "id")));
        tmux_ok(
            &t.socket,
            &[
                "respawn-pane", "-k", "-t", &main, "-c", cwd,
                "-e", &wenv, "-e", &penv, "-e", "SEAMUX_BACKEND=tmux",
                "-e", "COLORTERM=truecolor", "-e", "CLAUDE_CODE_TMUX_TRUECOLOR=1",
                &self.program(line),
            ],
        )
        .map(|_| ())
    }

    /// A session started for a record that was then not written: ended, so
    /// nothing runs that the registry does not know of. Passes `e` on.
    fn unmake(&self, session: Option<String>, e: String) -> String {
        if let Some(s) = session {
            let _ = tmux(&self.socket(), &["kill-session", "-t", &format!("={s}")]);
        }
        e
    }

    /// What crew-sync last published for each workspace, by id: its
    /// description tokens and its pull request ({n, state, url}, or null).
    /// They live in the registry, which every reader can open.
    pub fn facts(&self) -> Result<Vec<(String, String, Value)>, String> {
        let reg = self.read()?;
        Ok(list(&reg, "workspaces")
            .iter()
            .map(|w| (s(w, "id"), s(w, "description"), w.get("pr").cloned().unwrap_or(Value::Null)))
            .collect())
    }

    /// Workspace `ws`'s (title, description), read without pruning (cheap
    /// enough for a hook), or None when the registry has no such workspace.
    pub fn title_and_description(&self, ws: &str) -> Option<(String, String)> {
        let reg = self.read().ok()?;
        list(&reg, "workspaces").iter().find(|w| s(w, "id").eq_ignore_ascii_case(ws)).map(|w| (shown_title(w), s(w, "description")))
    }

    /// Give workspace `ws` crew's title (crew-sync's ticket name, the
    /// SessionStart label). A crew-named custom_title it replaces goes, so
    /// the new title shows; callers rename only where crew_may_retitle.
    /// Unknown workspaces are an error.
    pub fn set_title(&self, ws: &str, title: &str) -> Result<(), String> {
        self.update(|reg| {
            let all = reg["workspaces"].as_array_mut().ok_or("the registry has no workspaces list")?;
            let w = all.iter_mut().find(|w| s(w, "id").eq_ignore_ascii_case(ws)).ok_or_else(|| format!("no workspace {ws:?}"))?;
            w["title"] = json!(title);
            if let Some(o) = w.as_object_mut() {
                if o.get("custom_title").and_then(Value::as_str).is_some_and(crew_named) {
                    o.remove("custom_title");
                }
            }
            Ok(())
        })
    }

    /// Give workspace `ws` a sticky title chosen by the person (`custom_title`,
    /// and `title` too so readers of either see it). Empty titles are refused;
    /// unknown workspaces are an error.
    pub fn set_custom_title(&self, ws: &str, title: &str) -> Result<(), String> {
        let clean = title.trim();
        if clean.is_empty() {
            return Err("workspace name cannot be empty".into());
        }
        self.update(|reg| {
            let all = reg["workspaces"].as_array_mut().ok_or("the registry has no workspaces list")?;
            let w = all.iter_mut().find(|w| s(w, "id").eq_ignore_ascii_case(ws)).ok_or_else(|| format!("no workspace {ws:?}"))?;
            w["title"] = json!(clean);
            w["custom_title"] = json!(clean);
            Ok(())
        })
    }

    /// Whether crew may retitle each workspace, by upper-case id: see
    /// crew_may_retitle.
    pub fn retitleable(&self) -> Result<HashMap<String, bool>, String> {
        let reg = self.read()?;
        Ok(list(&reg, "workspaces").iter().map(|w| (s(w, "id").to_ascii_uppercase(), crews_title_of(w))).collect())
    }

    /// Workspace `ws`'s title, and whether crew may retitle it; None when
    /// the registry has no such workspace. Read without pruning, for a hook.
    pub fn title_for_crew(&self, ws: &str) -> Option<(String, bool)> {
        let reg = self.read().ok()?;
        list(&reg, "workspaces").iter().find(|w| s(w, "id").eq_ignore_ascii_case(ws)).map(|w| (shown_title(w), crews_title_of(w)))
    }

    /// Set workspace `ws`'s description ("" clears it) and/or pull request
    /// (Null clears it); None leaves that one as it is. Unknown workspaces
    /// are an error.
    pub fn set_facts(&self, ws: &str, description: Option<&str>, pr: Option<Value>) -> Result<(), String> {
        self.update(|reg| {
            let all = reg["workspaces"].as_array_mut().ok_or("the registry has no workspaces list")?;
            let w = all
                .iter_mut()
                .find(|w| s(w, "id").eq_ignore_ascii_case(ws))
                .ok_or_else(|| format!("no workspace {ws:?}"))?;
            if let Some(d) = description {
                w["description"] = json!(d);
            }
            if let Some(p) = pr {
                w["pr"] = p;
            }
            Ok(())
        })
    }

    /// Each workspace's task list as crew-sync last wrote it: the speaking
    /// Claude session's checklist, [{text, state}], keyed by workspace id
    /// (upper case). A workspace with none is absent.
    pub fn todos(&self) -> Result<HashMap<String, Value>, String> {
        let reg = self.read()?;
        Ok(list(&reg, "workspaces")
            .iter()
            .filter_map(|w| w.get("todo").filter(|t| t.as_array().is_some_and(|a| !a.is_empty())).map(|t| (s(w, "id").to_ascii_uppercase(), t.clone())))
            .collect())
    }

    /// Set workspace `ws`'s task list (`items`, an array), or drop it with
    /// None. Unknown workspaces are an error.
    pub fn set_todo(&self, ws: &str, items: Option<&Value>) -> Result<(), String> {
        self.update(|reg| {
            let all = reg["workspaces"].as_array_mut().ok_or("the registry has no workspaces list")?;
            let w = all.iter_mut().find(|w| s(w, "id").eq_ignore_ascii_case(ws)).ok_or_else(|| format!("no workspace {ws:?}"))?;
            match (items, w.as_object_mut()) {
                (Some(t), _) => w["todo"] = t.clone(),
                (None, Some(o)) => {
                    o.remove("todo");
                }
                (None, None) => {}
            }
            Ok(())
        })
    }

    /// Every workspace and every pane from one read of the registry: what a
    /// loop that wants both asks, instead of two reads.
    pub fn rows(&self) -> Result<(Vec<WorkspaceRow>, Vec<PaneRow>), String> {
        let reg = self.snapshot()?;
        Ok((workspace_rows(&reg), pane_rows(&reg, None)))
    }

    /// The workspace marked `kind`, with its live and gone panes; None when
    /// the registry has none. Read under the lock, dead panes moved to gone.
    pub fn kind_row(&self, kind: &str) -> Result<Option<KindRow>, String> {
        let reg = self.snapshot()?;
        let Some(w) = list(&reg, "workspaces").into_iter().find(|w| s(w, "kind") == kind) else { return Ok(None) };
        let ws = s(&w, "id");
        let mine = |key: &str| list(&reg, key).into_iter().find(|p| s(p, "ws").eq_ignore_ascii_case(&ws)).map(|p| s(&p, "id"));
        Ok(Some(KindRow { live: mine("panes"), gone: mine("gone"), cwd: s(&w, "cwd"), ws }))
    }

    /// The `kind` of the workspace pane `pane` belongs to ("" for an
    /// ordinary one, or a pane the registry does not know).
    pub fn kind_of_pane(&self, pane: &str) -> String {
        let Ok(reg) = self.read() else { return String::new() };
        let ws = list(&reg, "panes")
            .into_iter()
            .chain(list(&reg, "gone"))
            .find(|p| s(p, "id").eq_ignore_ascii_case(pane))
            .map(|p| s(&p, "ws"))
            .unwrap_or_default();
        list(&reg, "workspaces").iter().find(|w| s(w, "id").eq_ignore_ascii_case(&ws)).map(|w| s(w, "kind")).unwrap_or_default()
    }

    /// The ids (upper case) of the workspaces with a `kind`, read without the
    /// lock: a reader that keeps its own list of workspaces (crew-sync's pane
    /// file pruning) leaves their files alone, since the lists never show them.
    pub fn kinded_ids(&self) -> std::collections::HashSet<String> {
        self.read().map(|r| hidden_ids(&r)).unwrap_or_default()
    }

    /// The `kind` of workspace `ws` ("" for an ordinary or unknown one).
    pub fn kind_of_ws(&self, ws: &str) -> String {
        let Ok(reg) = self.read() else { return String::new() };
        list(&reg, "workspaces").iter().find(|w| s(w, "id").eq_ignore_ascii_case(ws)).map(|w| s(w, "kind")).unwrap_or_default()
    }

    /// A new workspace marked `kind` and titled `title` at `cwd`, with one
    /// pane running `cmd`: (workspace id, pane id). Refused when one of that
    /// kind is already there.
    pub fn open_kind(&self, cwd: &Path, cmd: &str, kind: &str, title: &str) -> Result<(String, String), String> {
        let cwd = cwd.to_string_lossy().into_owned();
        let mut made = None;
        self.update(|reg| {
            if list(reg, "workspaces").iter().any(|w| s(w, "kind") == kind) {
                return Err(format!("a {kind} workspace is already here"));
            }
            let ws = self.add_workspace(reg, &cwd)?;
            if let Some(w) = reg["workspaces"].as_array_mut().and_then(|a| a.iter_mut().find(|w| s(w, "id") == ws)) {
                w["kind"] = json!(kind);
                w["title"] = json!(title);
            }
            let pane = self.start(reg, &ws, &cwd, cmd, &mut made)?;
            Ok((ws, pane))
        })
        .map_err(|e| self.unmake(made.take(), e))
    }

    /// A workspace record at `cwd`, titled by its folder: its id.
    fn add_workspace(&self, reg: &mut Value, cwd: &str) -> Result<String, String> {
        self.add_workspace_titled(reg, cwd, None)
    }

    /// A workspace record at `cwd`, titled `custom` (sticky `custom_title`)
    /// when `Some` and non-empty, else by its folder: its id.
    fn add_workspace_titled(&self, reg: &mut Value, cwd: &str, custom: Option<&str>) -> Result<String, String> {
        let id = new_id();
        let clean = custom.map(str::trim).filter(|t| !t.is_empty());
        let title = clean
            .map(str::to_string)
            .unwrap_or_else(|| Path::new(cwd).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| cwd.to_string()));
        let ws = reg["workspaces"].as_array_mut().ok_or("the registry has no workspaces list")?;
        let mut row = json!({"id": id, "title": title, "cwd": cwd, "created": now_secs()});
        if let Some(c) = clean {
            row["custom_title"] = json!(c);
        }
        ws.push(row);
        Ok(id)
    }

    /// Record `session` (running on this backend's server, but not in the
    /// registry) as a pane of `ws` with id `id`: the doctor adopts an
    /// orphan session where it runs.
    pub fn adopt(&self, ws: &str, title: &str, cwd: &str, id: &str, session: &str) -> Result<(), String> {
        self.update(|reg| {
            if !list(reg, "workspaces").iter().any(|w| s(w, "id").eq_ignore_ascii_case(ws)) {
                reg["workspaces"].as_array_mut().ok_or("no workspaces list")?.push(json!({"id": ws, "title": title, "cwd": cwd, "created": now_secs()}));
            }
            if list(reg, "panes").iter().any(|p| s(p, "id").eq_ignore_ascii_case(id)) {
                return Ok(());
            }
            reg["panes"].as_array_mut().ok_or("no panes list")?.push(json!({"id": id, "ws": ws, "session": session, "cwd": cwd, "created": now_secs()}));
            Ok(())
        })
    }
}

fn workspace_rows(reg: &Value) -> Vec<WorkspaceRow> {
    list(reg, "workspaces")
        .iter()
        .filter(|w| !has_kind(w))
        .map(|w| WorkspaceRow { id: s(w, "id"), title: shown_title(w), cwd: s(w, "cwd") })
        .collect()
}

fn pane_rows(reg: &Value, ws: Option<&str>) -> Vec<PaneRow> {
    let hidden = hidden_ids(reg);
    list(reg, "panes")
        .iter()
        .filter(|p| !hidden.contains(&s(p, "ws").to_ascii_uppercase()))
        .filter(|p| ws.is_none_or(|w| s(p, "ws").eq_ignore_ascii_case(w)))
        .map(|p| PaneRow { id: s(p, "id"), workspace: s(p, "ws"), cwd: s(p, "cwd"), label: "Claude".into() })
        .collect()
}

impl Backend for TmuxBackend {
    fn kind(&self) -> Kind {
        Kind::Tmux
    }

    fn workspaces(&self) -> Result<Vec<WorkspaceRow>, String> {
        Ok(workspace_rows(&self.snapshot()?))
    }

    fn panes(&self, ws: Option<&str>) -> Result<Vec<PaneRow>, String> {
        Ok(pane_rows(&self.snapshot()?, ws))
    }

    fn open_workspace(&self, cwd: &Path, cmd: &str) -> Result<(String, Option<String>), String> {
        self.open_workspace_titled(cwd, cmd, None)
    }

    fn open_workspace_titled(&self, cwd: &Path, cmd: &str, title: Option<&str>) -> Result<(String, Option<String>), String> {
        let cwd = cwd.to_string_lossy().into_owned();
        let mut made = None;
        let id = self
            .update(|reg| {
                let ws = self.add_workspace_titled(reg, &cwd, title)?;
                self.start(reg, &ws, &cwd, cmd, &mut made)?;
                Ok(ws)
            })
            .map_err(|e| self.unmake(made.take(), e))?;
        Ok((id.clone(), Some(id)))
    }

    fn rename_workspace(&self, ws: &str, title: &str) -> Result<(), String> {
        self.set_custom_title(ws, title)
    }

    fn start_session(&self, ws: &str, cwd: &str, claude: &str) -> Result<String, String> {
        let mut made = None;
        self.update(|reg| self.start(reg, ws, cwd, claude, &mut made)).map_err(|e| self.unmake(made.take(), e))
    }

    fn target(&self, pane: &str) -> Result<Option<Target>, String> {
        let reg = self.read()?;
        Ok(list(&reg, "panes")
            .iter()
            .find(|p| s(p, "id").eq_ignore_ascii_case(pane))
            .map(|p| self.pane_target(p))
            .filter(|t| self.alive(t)))
    }

    fn close_pane(&self, pane: &str) -> Result<(), String> {
        self.update(|reg| {
            let panes = list(reg, "panes");
            let Some(p) = panes.iter().find(|p| s(p, "id").eq_ignore_ascii_case(pane)) else {
                return Err(format!("no pane {pane:?}"));
            };
            // The session first, the record last: a stop halfway leaves a
            // record the next read drops anyway.
            let t = self.pane_target(p);
            let _ = tmux(&t.socket, &["kill-session", "-t", &format!("={}", t.session)]);
            self.forget_files(pane);
            reg["panes"] = Value::Array(panes.iter().filter(|q| !s(q, "id").eq_ignore_ascii_case(pane)).cloned().collect());
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// tmux is needed; CI sets SEAMUX_REQUIRE_TMUX=1 so a missing one fails
    /// there instead of skipping.
    fn have_tmux() -> bool {
        let ok = Command::new(tmux_bin()).arg("-V").output().map(|o| o.status.success()).unwrap_or(false);
        if !ok && std::env::var("SEAMUX_REQUIRE_TMUX").is_ok_and(|v| v == "1") {
            panic!("tmux is not installed and SEAMUX_REQUIRE_TMUX=1");
        }
        if !ok {
            eprintln!("skipped: no tmux");
        }
        ok
    }

    /// A backend in a short temporary dir (a unix socket path has a length
    /// limit), its server killed when the test ends.
    struct Fixture(TmuxBackend, PathBuf);
    impl Fixture {
        fn new(tag: &str) -> Fixture {
            let dir = PathBuf::from(format!("/tmp/sx-{tag}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            // A login shell that reads no rc file, so the machine's own
            // shell setup cannot hold a pane before its prompt: -lc runs its
            // command, -l waits at a prompt as a login shell does.
            let sh = dir.join("login-sh");
            fs::write(&sh, "#!/bin/sh\nif [ \"$1\" = -lc ]; then exec /bin/sh -c \"$2\"; fi\nexec /bin/sh -i\n").unwrap();
            fs::set_permissions(&sh, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            // Crew's pane files in the fixture too: a close cleans them, and
            // a test never touches the person's own (lessons L8).
            let files = dir.join("cache");
            Fixture(TmuxBackend::at(dir.clone()).with_shell(&sh.to_string_lossy()).with_pane_files(&files), dir)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = tmux(&self.0.socket(), &["kill-server"]);
            let _ = fs::remove_dir_all(&self.1);
        }
    }

    #[test]
    fn a_pane_record_with_its_own_socket_is_asked_there() {
        let b = TmuxBackend::at(PathBuf::from("/tmp/sx-sock-test"));
        assert_eq!(b.pane_target(&json!({"session": "s1", "socket": "/tmp/other.sock"})).socket, "/tmp/other.sock");
        assert_eq!(b.pane_target(&json!({"session": "s1"})).socket, b.socket());
    }

    #[test]
    fn a_persons_title_is_custom_title_and_crew_retitles_only_without_one() {
        assert!(crew_may_retitle(""), "no title of the person's: crew's to give");
        assert!(!crew_may_retitle("my name"));
        assert!(crew_may_retitle("PROJ-3 · old"), "a ticket title of crew's kind");
        assert_eq!(shown_title(&json!({"title": "shop", "custom_title": "mine"})), "mine");
        assert_eq!(shown_title(&json!({"title": "shop", "custom_title": ""})), "shop");
        assert!(crew_named("PROJ-1 / web"));
        assert!(!crew_named("PROJ-1/web") && !crew_named("proj-1") && !crew_named("PROJ-"));
    }

    /// A backend followed under "reg", past its first wakes.
    fn followed(b: &TmuxBackend) -> (crate::watch::Watch, std::sync::mpsc::Receiver<crate::watch::Wake>) {
        let (w, rx) = crate::watch::Watch::start().unwrap();
        assert!(b.follow(&w, "reg"), "there is a server");
        wake(&rx, 20_000);
        while wake(&rx, 700) {}
        (w, rx)
    }

    /// Whether "reg" woke within `ms`.
    fn wake(rx: &std::sync::mpsc::Receiver<crate::watch::Wake>, ms: u64) -> bool {
        rx.recv_timeout(std::time::Duration::from_millis(ms)).is_ok_and(|w| w.keys.contains("reg"))
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_tmux_server_killed_outright_is_heard() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("sigkill");
        f.0.open_workspace(&f.1, "sleep 600").unwrap();
        let (_w, rx) = followed(&f.0);
        let pid = f.0.server_pid().unwrap();
        // SAFETY: kill(2) on this test's own tmux server.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
        assert!(wake(&rx, 20_000), "no hook ran: its process ended");
        assert!(!f.1.join(TOUCHED).exists(), "and it was not the hook that told");
        assert_eq!(f.0.server_pid(), None);
    }

    #[test]
    fn each_session_that_ends_is_heard_killed_or_run_out() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("closed");
        let b = &f.0;
        let (ws, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let cwd = f.1.to_string_lossy().into_owned();
        let panes: Vec<String> = (0..2).map(|_| b.start_session(&ws, &cwd, "sleep 600").unwrap()).collect();
        let (_w, rx) = followed(b);
        for p in &panes {
            let t = b.target(p).unwrap().unwrap();
            tmux(&t.socket, &["kill-session", "-t", &format!("={}", t.session)]).unwrap();
            assert!(wake(&rx, 20_000), "each one: the same file written again must tell again");
            while wake(&rx, 700) {}
        }
        // One whose program ends by itself.
        tmux(&b.socket(), &["new-session", "-d", "-s", "brief", "sleep 2"]).unwrap();
        while wake(&rx, 700) {}
        assert!(wake(&rx, 20_000), "run out");
    }

    #[test]
    fn a_server_from_before_the_hook_gets_it_and_a_persons_own_hooks_stay() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("oldserver");
        let b = &f.0;
        b.open_workspace(&f.1, "sleep 600").unwrap();
        let hooks = || String::from_utf8_lossy(&tmux(&b.socket(), &["show-hooks", "-g", "session-closed"]).unwrap().stdout).into_owned();
        tmux(&b.socket(), &["set-hook", "-gu", CLOSE_HOOK]).unwrap();
        tmux(&b.socket(), &["set-hook", "-g", "session-closed[3]", "set-option -g @theirs 1"]).unwrap();
        assert!(!hooks().contains(TOUCHED), "{}", hooks());
        for _ in 0..2 {
            b.tell_closed().unwrap();
        }
        let h = hooks();
        assert_eq!(h.matches(TOUCHED).count(), 1, "set again, it is the same one: {h}");
        assert!(h.contains("@theirs"), "{h}");
    }

    #[test]
    fn a_folder_of_any_name_reaches_the_shell_as_it_is() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("quote");
        // The socket stays short; only the folder written to is odd.
        let odd = f.1.join("a 'b\" #{pid} #(id) $HOME \\ ;x");
        fs::create_dir_all(&odd).unwrap();
        tmux(&f.0.socket(), &["new-session", "-d", "-s", "keep", "sleep 600"]).unwrap();
        let run = format!("echo > {}", sh_quote(&odd.join(TOUCHED).to_string_lossy()));
        tmux_ok(&f.0.socket(), &["set-hook", "-g", CLOSE_HOOK, &format!("run-shell -b {}", tmux_quote(&run))]).unwrap();
        tmux(&f.0.socket(), &["new-session", "-d", "-s", "brief", "sleep 600"]).unwrap();
        tmux(&f.0.socket(), &["kill-session", "-t", "=brief"]).unwrap();
        let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !odd.join(TOUCHED).exists() && std::time::Instant::now() < end {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(odd.join(TOUCHED).exists());
        assert_eq!(fs::read_dir(&odd).unwrap().count(), 1, "and nothing else was written");
    }

    #[test]
    fn the_server_s_command_line_names_no_pane_program_and_no_state_path() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("argv");
        let (ws, _) = f.0.open_workspace(&f.1, "sleep 600 # seamux bosun run claude").unwrap();
        let pid = f.0.server_pid().expect("a server");
        let o = Command::new("ps").args(["-o", "command=", "-p", &pid.to_string()]).output().unwrap();
        let line = String::from_utf8_lossy(&o.stdout).trim().to_string();
        assert!(line.contains("start-server"), "started on its own: {line}");
        for word in ["seamux", "bosun", "claude", "sleep 600", f.1.to_str().unwrap()] {
            assert!(!line.contains(word), "{word:?} in the server's command line: {line}");
        }
        // It outlives its last session, as configure would have set.
        for p in f.0.panes(Some(&ws)).unwrap() {
            f.0.close_pane(&p.id).unwrap();
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert_eq!(f.0.server_pid(), Some(pid), "the server stays with no session");
    }

    #[test]
    fn with_no_server_there_is_nothing_to_follow_yet() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("noserver");
        let (w, rx) = crate::watch::Watch::start().unwrap();
        assert!(!f.0.follow(&w, "reg"));
        wake(&rx, 20_000);
        while wake(&rx, 700) {}
        f.0.open_workspace(&f.1, "sleep 600").unwrap();
        assert!(wake(&rx, 20_000), "the registry says a first pane was made");
        assert!(f.0.follow(&w, "reg"), "and now there is a server");
    }

    #[test]
    fn a_killed_server_keeps_its_panes_for_a_restart_with_the_same_id() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("gone");
        let b = &f.0;
        let (ws, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let cwd = f.1.to_string_lossy().into_owned();
        let p1 = b.start_session(&ws, &cwd, "sleep 600").unwrap();
        // One session ends while its server runs: dropped, not kept.
        let ended = b.target(&p1).unwrap().unwrap();
        tmux(&ended.socket, &["kill-session", "-t", &format!("={}", ended.session)]).unwrap();
        assert_eq!(b.panes(None).unwrap().len(), 1);
        assert!(b.gone().unwrap().is_empty(), "a session that ended is not offered a restart");
        let id = b.panes(None).unwrap()[0].id.clone();
        // The whole server goes (a reboot): its pane is kept as gone.
        kill_server_and_wait(&b.socket());
        assert!(b.panes(None).unwrap().is_empty());
        let gone = b.gone().unwrap();
        assert_eq!(gone, vec![(id.clone(), ws.clone(), cwd.clone())]);
        b.restart(&id, "sleep 600").unwrap();
        assert_eq!(b.panes(None).unwrap().iter().map(|p| p.id.clone()).collect::<Vec<_>>(), vec![id.clone()], "same pane id");
        assert!(b.gone().unwrap().is_empty());
        assert!(b.restart(&id, "sleep 600").is_err(), "no longer gone");
        kill_server_and_wait(&b.socket());
        let _ = b.panes(None);
        b.forget(&id).unwrap();
        assert!(b.gone().unwrap().is_empty(), "a declined restart is forgotten");
    }

    #[test]
    fn relaunch_runs_a_new_line_in_the_agents_pane_in_place() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("relaunch");
        let b = &f.0;
        let (ws, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let cwd = f.1.to_string_lossy().into_owned();
        let id = b.start_session(&ws, &cwd, "sleep 600").unwrap();
        let t = b.target(&id).unwrap().unwrap();
        let (main, tty) = main_pane(&t).unwrap();
        // A companion shell split under it, and the active pane: never the one restarted.
        let shell = tmux_ok(&t.socket, &["split-window", "-v", "-t", &main, "-P", "-F", "#{pane_id}", "sleep 900"]).unwrap().trim().to_string();
        tmux_ok(&t.socket, &["set-option", "-p", "-t", &shell, "@seamux_role", "shell"]).unwrap();
        tmux_ok(&t.socket, &["select-pane", "-t", &shell]).unwrap();
        assert_eq!(main_pane(&t).map(|m| m.0), Some(main.clone()), "the agent's pane, not the active shell");
        assert_eq!(pane_tty(&t), Some(tty.clone()), "pane_tty returns the main pane's tty while the shell is active");

        let args = |tty: &str| String::from_utf8_lossy(&Command::new("/bin/ps").args(["-t", tty, "-o", "args="]).output().unwrap().stdout).into_owned();
        assert!(args(&tty).contains("sleep 600"));
        b.relaunch(&id, "sleep 601", &cwd).unwrap();
        let mut ran = String::new();
        for _ in 0..50 {
            // A respawned pane gets a terminal of its own.
            ran = main_pane(&t).map(|m| args(&m.1)).unwrap_or_default();
            if ran.contains("sleep 601") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert!(ran.contains("sleep 601") && !ran.contains("sleep 600"), "{ran}");
        assert_eq!(main_pane(&t).map(|m| m.0), Some(main.clone()), "same tmux pane");
        let ids: Vec<String> = b.panes(None).unwrap().iter().map(|p| p.id.clone()).collect();
        assert!(ids.len() == 2 && ids.contains(&id), "same pane id, no new pane: {ids:?}");
        let panes = tmux_ok(&t.socket, &["list-panes", "-t", &pane_of(&t), "-F", "#{pane_id}"]).unwrap();
        assert!(panes.lines().any(|l| l == shell), "the companion shell stays: {panes}");

        assert!(b.relaunch("F78F1E8A-F94E-4422-8F8B-B15387C90726", "sleep 1", &cwd).unwrap_err().contains("no live pane"));
        assert!(b.relaunch(&id, "sleep 1", "/no/such/dir").unwrap_err().contains("not a directory"));
    }

    #[test]
    fn an_update_restart_resumes_an_at_rest_pane_and_leaves_a_busy_one() {
        use crate::claude_update::{restart_at_rest, Env, Hold, Restart};
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("updrestart");
        let b = &f.0;
        let (ws, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let cwd = f.1.to_string_lossy().into_owned();
        let id = b.start_session(&ws, &cwd, "sleep 600").unwrap();
        // A stand-in for claude that only sleeps, so ps shows what it was asked to resume.
        let fake = f.1.join("claude");
        fs::write(&fake, "#!/bin/sh\nexec sleep 700\n").unwrap();
        fs::set_permissions(&fake, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let files = b.pane_files();
        let now = crate::history::now_ms();
        let mut p = crate::status::Pane::new(&ws, &id);
        p.session = "5800ac01-8b8e-4e33-8f03-db85cc206b12".into();
        p.at = now - 2 * crate::claude_update::HOUR_MS;
        p.state = "working".into();
        crate::status::write(&files, &p);
        let none = |_: &str| false;
        let env = Env { files: &files, home: &f.1, setting_ms: None, focused: &none, now };
        let line = |p: &crate::status::Pane| Ok(format!("{} --resume {}", fake.display(), p.session));

        // At work: nothing happens to it.
        assert_eq!(restart_at_rest(b, &env, &id, &cwd, &line).unwrap(), Restart::Held(Hold::State("working".into())));
        // In focus: nothing either.
        p.state = "idle".into();
        crate::status::write(&files, &p);
        let mine = |s: &str| s.eq_ignore_ascii_case(&id);
        let focus = Env { files: &files, home: &f.1, setting_ms: None, focused: &mine, now };
        assert_eq!(restart_at_rest(b, &focus, &id, &cwd, &line).unwrap(), Restart::Held(Hold::Focused));

        // At rest and cold: it runs the resume line, in the same pane.
        assert_eq!(restart_at_rest(b, &env, &id, &cwd, &line).unwrap(), Restart::Resumed(p.session.clone()));
        let t = b.target(&id).unwrap().unwrap();
        let mut ran = String::new();
        for _ in 0..50 {
            ran = main_pane(&t).and_then(|m| Command::new("/bin/ps").args(["-t", &m.1, "-o", "args="]).output().ok())
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
            if ran.contains("sleep 700") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert!(ran.contains("sleep 700") && !ran.contains("sleep 600"), "{ran}");
        let shown = tmux_ok(&t.socket, &["display-message", "-p", "-t", &pane_of(&t), "#{pane_start_command}"]).unwrap();
        assert!(shown.contains(&format!("--resume {}", p.session)), "{shown}");
    }

    #[test]
    fn a_read_that_changes_nothing_does_not_write_the_registry() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("quiet");
        let (ws, _) = f.0.open_workspace(&f.1, "sleep 600").unwrap();
        // A write renames a new file into place: the inode tells.
        let ino = || std::os::unix::fs::MetadataExt::ino(&fs::metadata(f.1.join("workspaces.json")).unwrap());
        let before = ino();
        let (w, p) = f.0.rows().unwrap();
        assert_eq!((w, p), (f.0.workspaces().unwrap(), f.0.panes(None).unwrap()));
        assert_eq!(ino(), before);
        f.0.set_title(&ws, "new").unwrap();
        assert_ne!(ino(), before, "a change is written");
    }

    #[test]
    fn a_listed_prefix_does_not_stand_in_for_a_session_that_ended() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("pre");
        let (ws, _) = f.0.open_workspace(&f.1, "sleep 600").unwrap();
        let cwd = f.1.to_string_lossy().into_owned();
        tmux_ok(&f.0.socket(), &["new-session", "-d", "-s", "dog-2", "sleep 600"]).unwrap();
        f.0.adopt(&ws, "t", &cwd, &new_id(), "dog").unwrap();
        assert_eq!(f.0.panes(None).unwrap().len(), 1, "dropped: only dog-2 runs");
        f.0.adopt(&ws, "t", &cwd, &new_id(), "dog-2").unwrap();
        assert_eq!(f.0.panes(None).unwrap().len(), 2);
        // A non-ASCII name lists differently with no UTF-8 locale; it stays.
        tmux_ok(&f.0.socket(), &["new-session", "-d", "-s", "caf\u{e9}", "sleep 600"]).unwrap();
        f.0.adopt(&ws, "t", &cwd, &new_id(), "caf\u{e9}").unwrap();
        assert_eq!(f.0.panes(None).unwrap().len(), 3);
    }

    #[test]
    fn claude_is_told_from_a_shell_by_the_terminals_processes() {
        assert!(is_claude("claude"));
        assert!(is_claude("/opt/homebrew/bin/claude"));
        assert!(!is_claude("/bin/zsh"));
        assert!(!is_claude("claude-helper"));
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("runs");
        let b = &f.0;
        let cwd = f.1.to_string_lossy().into_owned();
        let (ws, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let t = b.target(&b.panes(Some(&ws)).unwrap()[0].id).unwrap().unwrap();
        assert!(!runs_claude(&t), "sleep is not Claude");
        let _ = cwd;
        // Typing reaches the session: a file the shell writes.
        let mark = f.1.join("typed");
        // `true` ends at once and leaves the pane's login shell waiting, as a
        // pane is after its Claude exits.
        let p2 = b.start_session(&ws, &f.1.to_string_lossy(), "true").unwrap();
        let t2 = b.target(&p2).unwrap().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1500));
        send_text(&t2, &format!("touch {}\r", mark.display())).unwrap();
        for _ in 0..50 {
            if mark.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert!(mark.exists(), "the typed line ran in the pane's shell");
    }

    #[test]
    fn a_revived_workspace_keeps_its_id_and_runs_one_pane() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("revive");
        let b = &f.0;
        let ws = "C2D4A7B2-568F-4F00-9E7D-2370D7200176";
        let cwd = f.1.to_string_lossy().into_owned();
        let pane = b.revive(ws, "shop", &cwd, "sleep 600").unwrap();
        let w = b.workspaces().unwrap();
        assert_eq!((w.len(), w[0].id.as_str(), w[0].title.as_str()), (1, ws, "shop"));
        let p = b.panes(Some(ws)).unwrap();
        assert_eq!(p.iter().map(|p| p.id.clone()).collect::<Vec<_>>(), vec![pane.clone()]);
        assert!(b.target(&pane).unwrap().is_some(), "its session runs");
        assert!(b.revive(ws, "shop", &cwd, "sleep 600").is_err(), "once");
        assert!(b.revive("not-a-uuid", "x", &cwd, "sleep 1").is_err());
    }

    #[test]
    fn closing_a_workspace_ends_its_sessions_and_drops_its_records() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("closews");
        let b = &f.0;
        let (a, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let (keep, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let t = b.target(&b.panes(Some(&a)).unwrap()[0].id).unwrap().unwrap();
        b.close_workspace(&a).unwrap();
        assert!(!b.alive(&t), "its session ended");
        assert_eq!(b.workspaces().unwrap().iter().map(|w| w.id.clone()).collect::<Vec<_>>(), vec![keep.clone()]);
        assert_eq!(b.panes(None).unwrap().len(), 1, "the other workspace's pane stays");
        assert!(b.close_workspace(&a).is_err(), "already gone");
    }

    #[test]
    fn kinded_ids_are_read_from_the_registry_without_tmux() {
        let dir = PathBuf::from(format!("/tmp/sx-kinded-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("workspaces.json"), r#"{"version":1,"workspaces":[{"id":"w1"},{"id":"b1","kind":"bosun"}],"panes":[]}"#).unwrap();
        let ids = TmuxBackend::at(dir.clone()).kinded_ids();
        assert_eq!(ids.into_iter().collect::<Vec<_>>(), vec!["B1".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_task_list_is_set_read_and_dropped_without_tmux() {
        let dir = PathBuf::from(format!("/tmp/sx-todo-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let b = TmuxBackend::at(dir.clone());
        fs::write(dir.join("workspaces.json"), r#"{"version":1,"workspaces":[{"id":"W1","title":"shop","cwd":"/w","description":"d"}],"panes":[]}"#).unwrap();
        assert!(b.todos().unwrap().is_empty());
        let items = json!([{"text": "Read it", "state": "completed"}, {"text": "Fix it", "state": "in-progress"}]);
        b.set_todo("w1", Some(&items)).unwrap();
        assert_eq!(b.todos().unwrap().get("W1"), Some(&items));
        assert_eq!(b.facts().unwrap()[0].1, "d", "the other facts stay");
        b.set_todo("W1", Some(&json!([]))).unwrap();
        assert!(b.todos().unwrap().is_empty(), "an empty list reads as none");
        b.set_todo("W1", None).unwrap();
        assert!(!fs::read_to_string(dir.join("workspaces.json")).unwrap().contains("todo"), "None drops the field");
        assert!(b.set_todo("W9", None).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_title_sets_sticky_name_and_refuses_empty() {
        let dir = PathBuf::from(format!("/tmp/sx-custom-title-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let b = TmuxBackend::at(dir.clone());
        fs::write(dir.join("workspaces.json"), r#"{"version":1,"workspaces":[{"id":"W1","title":"shop","cwd":"/w"}],"panes":[]}"#).unwrap();
        assert!(b.set_custom_title("W1", "   ").is_err(), "empty name refused");
        assert!(b.set_custom_title("W9", "Auth").is_err(), "unknown workspace refused");
        b.set_custom_title("w1", "  Auth refactor  ").unwrap();
        assert_eq!(b.title_for_crew("W1"), Some(("Auth refactor".into(), false)));
        let raw: Value = serde_json::from_str(&fs::read_to_string(dir.join("workspaces.json")).unwrap()).unwrap();
        assert_eq!(raw["workspaces"][0]["title"], "Auth refactor");
        assert_eq!(raw["workspaces"][0]["custom_title"], "Auth refactor");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn facts_round_trip_through_the_registry_without_tmux() {
        let dir = PathBuf::from(format!("/tmp/sx-facts-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let b = TmuxBackend::at(dir.clone());
        fs::write(dir.join("workspaces.json"), r#"{"version":1,"workspaces":[{"id":"W1","title":"shop","cwd":"/w"}],"panes":[]}"#).unwrap();
        assert_eq!(b.facts().unwrap(), vec![("W1".into(), String::new(), Value::Null)]);
        b.set_facts("w1", Some("ci:fail pr:draft"), Some(json!({"n": 7, "state": "OPEN", "url": "https://x/7"}))).unwrap();
        b.set_facts("W1", Some("ci:fail pr:draft"), None).unwrap();
        let f = b.facts().unwrap();
        assert_eq!((f[0].1.as_str(), &f[0].2["n"]), ("ci:fail pr:draft", &json!(7)));
        assert_eq!(b.workspaces().unwrap()[0].title, "shop", "the record keeps its other fields");
        assert!(b.set_facts("W9", Some(""), None).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_title_and_description_round_trip_through_the_registry() {
        let dir = PathBuf::from(format!("/tmp/sx-title-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let b = TmuxBackend::at(dir.clone());
        fs::write(dir.join("workspaces.json"), r#"{"version":1,"workspaces":[{"id":"W1","title":"shop","cwd":"/w","description":"ci:pass"}],"panes":[]}"#).unwrap();
        assert_eq!(b.title_and_description("w1"), Some(("shop".into(), "ci:pass".into())));
        b.set_title("W1", "PAY-12").unwrap();
        assert_eq!(b.title_and_description("W1").unwrap().0, "PAY-12");
        assert_eq!(b.facts().unwrap()[0].1, "ci:pass", "the description is kept");
        assert!(b.set_title("W9", "x").is_err());
        assert_eq!(b.title_for_crew("W1"), Some(("PAY-12".into(), true)), "no custom_title: crew's");
        assert_eq!(b.retitleable().unwrap().get("W1"), Some(&true));
        // A person's title shows first and holds the workspace; a crew-named one does not, and a rename drops it.
        fs::write(dir.join("workspaces.json"), r#"{"version":1,"workspaces":[{"id":"W1","title":"shop","custom_title":"mine","cwd":"/w"},{"id":"W2","title":"x","custom_title":"PAY-1 · old","cwd":"/y"}],"panes":[]}"#).unwrap();
        assert_eq!(b.title_for_crew("W1"), Some(("mine".into(), false)));
        assert_eq!(b.workspaces().unwrap()[0].title, "mine");
        assert_eq!(b.title_for_crew("W2"), Some(("PAY-1 · old".into(), true)));
        b.set_title("W2", "PAY-2").unwrap();
        assert_eq!(b.title_for_crew("W2"), Some(("PAY-2".into(), true)), "the crew-named custom_title went");
        assert_eq!(b.title_and_description("W9"), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ids_are_v4_uuids_and_differ() {
        let (a, b) = (new_id(), new_id());
        assert_ne!(a, b);
        assert!(crate::ident::is_uuid(&a), "{a}");
        assert_eq!(&a[14..15], "4");
    }

    #[test]
    fn a_kind_workspace_is_left_out_of_every_list_but_its_own() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("kind");
        let b = &f.0;
        let (plain, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let (ws, pane) = b.open_kind(&f.1, "sleep 600", "bosun", "Bosun").unwrap();
        assert!(b.open_kind(&f.1, "sleep 600", "bosun", "Bosun").is_err(), "one of a kind");
        assert_eq!(b.workspaces().unwrap().iter().map(|w| w.id.clone()).collect::<Vec<_>>(), vec![plain.clone()]);
        assert!(b.panes(None).unwrap().iter().all(|p| p.workspace == plain), "its pane is not listed");
        assert!(b.panes(Some(&ws)).unwrap().is_empty());
        assert!(b.target(&pane).unwrap().is_some(), "attach still finds it");
        assert_eq!(b.kind_of_pane(&pane), "bosun");
        let row = b.kind_row("bosun").unwrap().unwrap();
        assert_eq!((row.ws.as_str(), row.live.as_deref(), row.gone), (ws.as_str(), Some(pane.as_str()), None));
        let reg = b.registry().unwrap();
        let rec = list(&reg, "workspaces").into_iter().find(|w| s(w, "id") == ws).unwrap();
        assert_eq!((s(&rec, "kind").as_str(), s(&rec, "title").as_str()), ("bosun", "Bosun"));
        // Lost with the server: kept for its own restart, never offered as gone.
        let _ = tmux(&b.socket(), &["kill-server"]);
        assert!(b.gone().unwrap().iter().all(|(_, w, _)| *w != ws));
        assert_eq!(b.kind_row("bosun").unwrap().unwrap().gone.as_deref(), Some(pane.as_str()));
    }

    #[test]
    fn a_workspace_and_its_pane_round_trip_through_the_registry() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("rt");
        let b = &f.0;
        let cwd = f.1.to_string_lossy().into_owned();
        let (wref, id) = b.open_workspace(&f.1, "sleep 600").unwrap();
        assert_eq!(Some(wref.clone()), id);
        let ws = b.workspaces().unwrap();
        assert_eq!(ws.len(), 1);
        assert_eq!(ws[0].id, wref);
        assert_eq!(ws[0].cwd, cwd);
        let panes = b.panes(Some(&wref)).unwrap();
        assert_eq!(panes.len(), 1);
        let t = b.target(&panes[0].id).unwrap().expect("a live session");
        assert_eq!(t.socket, b.socket());
        // A second pane in the same workspace is its own session.
        let p2 = b.start_session(&wref, &cwd, "sleep 600").unwrap();
        assert_eq!(b.panes(Some(&wref)).unwrap().len(), 2);
        assert_ne!(b.target(&p2).unwrap().unwrap().session, t.session);
        b.close_pane(&p2).unwrap();
        assert!(b.target(&p2).unwrap().is_none());
        assert_eq!(b.panes(None).unwrap().len(), 1);
    }

    #[test]
    fn one_look_says_what_asking_each_pane_says() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("look");
        let b = &f.0;
        let cwd = f.1.to_string_lossy().into_owned();
        // ps names a process by the file it runs: a link to sleep is a claude.
        let fake = f.1.join("claude");
        std::os::unix::fs::symlink("/bin/sleep", &fake).unwrap();
        let run = format!("{} 600", sh_quote(&fake.to_string_lossy()));
        let (ws, _) = b.open_workspace(&f.1, &run).unwrap();
        let with = b.panes(Some(&ws)).unwrap()[0].id.clone();
        let without = b.start_session(&ws, &cwd, "sleep 600").unwrap();
        let split = b.start_session(&ws, &cwd, "sleep 600").unwrap();
        // A Claude in a companion shell is not the pane's agent.
        let t = b.target(&split).unwrap().unwrap();
        let shell = tmux_ok(&t.socket, &["split-window", "-P", "-F", "#{pane_id}", "-t", &pane_of(&t), &run]).unwrap();
        tmux_ok(&t.socket, &["set-option", "-p", "-t", shell.trim(), "@seamux_role", "shell"]).unwrap();
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while claude_on(&b.target(&with).unwrap().unwrap()) != Some(true) {
            assert!(std::time::Instant::now() < end, "the stand-in claude never started");
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let look = b.claude_by_pane();
        for (p, want) in [(&with, true), (&without, false), (&split, false)] {
            assert_eq!(claude_on(&b.target(p).unwrap().unwrap()), Some(want));
            assert_eq!(look.get(&p.to_ascii_uppercase()), Some(&want), "{p}");
        }
        // A session that ended is left out: the caller asks about it.
        let t = b.target(&with).unwrap().unwrap();
        tmux(&t.socket, &["kill-session", "-t", &format!("={}", t.session)]).unwrap();
        assert_eq!(b.claude_by_pane().get(&with.to_ascii_uppercase()), None);
    }

    #[test]
    fn a_dead_session_is_dropped_on_read() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("dead");
        let b = &f.0;
        let (ws, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let pane = b.panes(Some(&ws)).unwrap()[0].id.clone();
        let t = b.target(&pane).unwrap().unwrap();
        tmux(&t.socket, &["kill-session", "-t", &format!("={}", t.session)]).unwrap();
        assert!(b.panes(None).unwrap().is_empty());
        assert!(!fs::read_to_string(b.registry_path()).unwrap().contains(&pane), "written back without it");
        assert_eq!(b.workspaces().unwrap().len(), 1, "the workspace stays");
    }

    #[test]
    fn a_session_carries_the_seamux_ids_and_no_cmux_ones() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("env");
        let b = &f.0;
        // Run from a cmux pane, this process has CMUX_* of its own: the
        // session must still have none (scrubbed() is tested by itself too).
        let (ws, _) = b.open_workspace(&f.1, "env > env.txt; sleep 600").unwrap();
        let pane = b.panes(Some(&ws)).unwrap()[0].id.clone();
        let file = f.1.join("env.txt");
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !file.exists() || fs::read_to_string(&file).unwrap_or_default().is_empty() {
            assert!(std::time::Instant::now() < end, "the session never wrote its environment");
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        let env = fs::read_to_string(&file).unwrap();
        assert!(env.contains(&format!("SEAMUX_WORKSPACE_ID={ws}")), "{env}");
        assert!(env.contains(&format!("SEAMUX_PANE_ID={pane}")), "{env}");
        assert!(env.contains("SEAMUX_BACKEND=tmux"), "{env}");
        assert!(!env.lines().any(|l| l.starts_with("CMUX_")), "{env}");
    }

    /// Live: a real Claude on the tmux backend asks a question, and its pane
    /// file (written by the installed crew hooks, run by $SEAMUX_LIVE_BIN)
    /// says needs_input. Real model spend: run it on purpose, from a trusted
    /// folder ($SEAMUX_LIVE_CWD).
    #[test]
    #[ignore]
    fn live_claude_on_the_tmux_backend_asks_and_its_pane_says_so() {
        let bin = std::env::var("SEAMUX_LIVE_BIN").expect("SEAMUX_LIVE_BIN: a seamux built from this tree");
        let cwd = std::env::var("SEAMUX_LIVE_CWD").expect("SEAMUX_LIVE_CWD: a folder Claude already trusts");
        let f = Fixture::new("live");
        let b = &f.0;
        let ask = "Use the AskUserQuestion tool once to ask me: red or blue? Do nothing else.";
        let cmd = format!("SEAMUX_BIN={} claude {}", sh_quote(&bin), sh_quote(ask));
        let (ws, _) = b.open_workspace(Path::new(&cwd), &cmd).unwrap();
        let pane = b.panes(Some(&ws)).unwrap()[0].id.clone();
        let t = b.target(&pane).unwrap().unwrap();
        let ls = tmux_ok(&t.socket, &["ls", "-F", "#{session_name}"]).unwrap();
        println!("tmux -S {} ls: {}", t.socket, ls.trim());
        assert!(ls.lines().any(|l| l == format!("seamux-{pane}")), "{ls}");
        let file = crate::home::xdg_cache().join(format!("pane-{pane}.json"));
        let end = std::time::Instant::now() + std::time::Duration::from_secs(120);
        let state = loop {
            let st = fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).map(|v| s(&v, "state")).unwrap_or_default();
            if st == "needs_input" || std::time::Instant::now() > end {
                break st;
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        };
        let screen = tmux_ok(&t.socket, &["capture-pane", "-p", "-t", &format!("={}", t.session)]).unwrap_or_default();
        println!("pane {pane} state {state:?}\n--- screen ---\n{}", screen.trim_end());
        let _ = fs::remove_file(&file);
        assert_eq!(state, "needs_input", "{file:?}");
    }

    #[test]
    fn the_scrub_drops_cmux_and_outer_tmux_and_keeps_the_rest() {
        for k in ["CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_SOCKET_PATH", "TMUX", "TMUX_PANE"] {
            assert!(scrubbed(k), "{k}");
        }
        for k in ["PATH", "HOME", "SEAMUX_WORKSPACE_ID", "TMUX_TMPDIR", "XCMUX_X"] {
            assert!(!scrubbed(k), "{k}");
        }
    }

    #[test]
    fn an_unreadable_registry_is_an_error_and_is_left_alone() {
        let f = Fixture::new("bad");
        let path = f.1.join("workspaces.json");
        fs::write(&path, "{not json").unwrap();
        let e = f.0.workspaces().unwrap_err();
        assert!(e.contains("left as it is"), "{e}");
        let cwd = f.1.to_string_lossy().into_owned();
        assert!(f.0.open_workspace(&f.1, "true").is_err());
        assert!(f.0.start_session("X", &cwd, "true").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{not json", "never overwritten");
    }

    #[test]
    fn adopting_a_pane_twice_records_it_once() {
        let f = Fixture::new("adopt");
        let cwd = f.1.to_string_lossy().into_owned();
        for _ in 0..2 {
            f.0.adopt("W1", "t", &cwd, "P1", "s1").unwrap();
        }
        let reg = f.0.read().unwrap();
        assert_eq!(list(&reg, "panes").len(), 1);
        assert_eq!(list(&reg, "workspaces").len(), 1);
    }

    #[test]
    fn a_pane_in_an_unknown_workspace_is_refused() {
        let f = Fixture::new("unk");
        let cwd = f.1.to_string_lossy().into_owned();
        let e = f.0.start_session("NOPE", &cwd, "true").unwrap_err();
        assert!(e.contains("no workspace"), "{e}");
    }

    #[test]
    fn only_a_missing_or_dead_server_reads_as_gone() {
        assert!(server_gone("no server running on /tmp/x"));
        assert!(server_gone("error connecting to /tmp/x (No such file or directory)"));
        assert!(server_gone("error connecting to /tmp/x (Connection refused)"));
        assert!(!server_gone("error connecting to /tmp/x (Permission denied)"));
        assert!(!server_gone("error connecting to /tmp/x (Socket operation on non-socket)"));
        assert!(!server_gone("protocol version mismatch"));
    }

    /// A pane file for `pane` in the fixture's cache, running `session`.
    fn pane_file(b: &TmuxBackend, pane: &str, ws: &str, session: &str, state: &str) {
        let p = crate::status::Pane { session: session.into(), state: state.into(), at: 1, ..crate::status::Pane::new(ws, pane) };
        crate::status::write(&b.pane_files(), &p);
    }

    #[test]
    fn a_server_that_cannot_be_asked_leaves_its_panes_alone() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("noask");
        let b = &f.0;
        b.open_workspace(&f.1, "sleep 600").unwrap();
        assert_eq!(server_says(&b.socket()), Server::Up);
        kill_server_and_wait(&b.socket());
        assert_eq!(server_says(&b.socket()), Server::Gone);
        // A plain file where the socket was: tmux fails with "Socket
        // operation on non-socket", which says nothing about whether the
        // pane's server is there.
        let _ = fs::remove_file(b.socket());
        fs::write(b.socket(), "").unwrap();
        assert_eq!(server_says(&b.socket()), Server::Unknown);
        assert_eq!(b.panes(None).unwrap().len(), 1, "kept: could not tell it is gone");
        assert!(b.gone().unwrap().is_empty(), "and not moved to gone");
        fs::remove_file(b.socket()).unwrap();
    }

    #[test]
    fn closing_a_pane_or_a_workspace_deletes_its_crew_files() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("files");
        let b = &f.0;
        let cwd = f.1.to_string_lossy().into_owned();
        let (ws, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let p1 = b.panes(Some(&ws)).unwrap()[0].id.clone();
        let p2 = b.start_session(&ws, &cwd, "sleep 600").unwrap();
        let dir = b.pane_files();
        for p in [&p1, &p2] {
            // needs_input holds, so the hold marker is written too.
            pane_file(b, p, &ws, &new_id(), "needs_input");
            fs::write(crate::held::path(&dir, p), "{}").unwrap();
            assert!(crate::status::hold_path(&dir, p).exists());
        }
        b.close_pane(&p1).unwrap();
        assert!(crate::status::read(&dir, &p1).is_none(), "pane file gone");
        assert!(!crate::status::hold_path(&dir, &p1).exists(), "hold marker gone");
        assert!(!crate::held::path(&dir, &p1).exists(), "held record gone");
        assert!(crate::status::read(&dir, &p2).is_some(), "the other pane's file stays");
        b.close_workspace(&ws).unwrap();
        assert!(crate::status::read(&dir, &p2).is_none());
        assert!(!crate::held::path(&dir, &p2).exists());
    }

    #[test]
    fn a_restart_is_refused_while_its_session_runs_in_another_pane() {
        if !have_tmux() {
            return;
        }
        let f = Fixture::new("dup");
        let b = &f.0;
        let cwd = f.1.to_string_lossy().into_owned();
        let (ws, _) = b.open_workspace(&f.1, "sleep 600").unwrap();
        let gone = b.panes(Some(&ws)).unwrap()[0].id.clone();
        kill_server_and_wait(&b.socket());
        assert_eq!(b.gone().unwrap().len(), 1);
        let sid = new_id();
        pane_file(b, &gone, &ws, &sid, "idle");
        // The same session, resumed meanwhile in a new pane: a process
        // named claude runs on its terminal. macOS kills a copy of a system
        // binary and names a script by its interpreter, so it is built.
        let fake = f.1.join("claude");
        fs::write(f.1.join("c.c"), "#include <unistd.h>\nint main(void){sleep(600);return 0;}\n").unwrap();
        let built = Command::new("cc").arg("-o").arg(&fake).arg(f.1.join("c.c")).status().is_ok_and(|s| s.success());
        if !built {
            eprintln!("skipped: no C compiler for a fake claude");
            return;
        }
        let other = b.start_session(&ws, &cwd, &format!("{} 600", fake.display())).unwrap();
        pane_file(b, &other, &ws, &sid, "working");
        let t = b.target(&other).unwrap().unwrap();
        for _ in 0..50 {
            if runs_claude(&t) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let e = b.restart(&gone, "sleep 600").unwrap_err();
        assert!(e.contains("already runs") && e.contains(&other), "{e}");
        assert_eq!(b.gone().unwrap().len(), 1, "still gone, nothing started");
        // A file that only says working, with no claude behind it, is no bar.
        let shell = b.start_session(&ws, &cwd, "sleep 600").unwrap();
        pane_file(b, &other, &ws, &sid, "ended");
        pane_file(b, &shell, &ws, &sid, "working");
        b.restart(&gone, "sleep 600").unwrap();
        assert!(b.gone().unwrap().is_empty());
        // Forgetting a gone pane takes its crew files too.
        kill_server_and_wait(&b.socket());
        let lost = b.gone().unwrap()[0].0.clone();
        pane_file(b, &lost, &ws, &sid, "working");
        b.forget(&lost).unwrap();
        assert!(crate::status::read(&b.pane_files(), &lost).is_none(), "its pane file went with it");
    }

    #[test]
    fn live_cache_serves_cached_snapshot_and_invalidates_on_touch_or_bump() {
        let dir = std::env::temp_dir().join(format!("sx-tmux-cache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("workspaces.json"), r#"{"version":1,"workspaces":[],"panes":[]}"#).unwrap();

        TmuxBackend::enable_live_cache(dir.clone());
        assert!(live_cache::get(&dir).is_none(), "cold cache misses");

        let v = json!({"version": 1, "workspaces": [{"id": "W1"}], "panes": []});
        let pre = live_cache::pre_stamp(&dir);
        live_cache::put_if_fresh(&dir, &v, pre);
        assert_eq!(live_cache::get(&dir), Some(v.clone()), "warm cache hits");

        // Touching sessions.touch invalidates via stamp change.
        fs::write(dir.join(TOUCHED), "1\n").unwrap();
        assert!(live_cache::get(&dir).is_none(), "sessions.touch invalidates cache");

        // A stale pre_stamp from before sessions.touch must not populate cache.
        live_cache::put_if_fresh(&dir, &v, pre);
        assert!(live_cache::get(&dir).is_none(), "stale pre_stamp is refused");

        let pre2 = live_cache::pre_stamp(&dir);
        live_cache::put_if_fresh(&dir, &v, pre2);
        assert_eq!(live_cache::get(&dir), Some(v.clone()));

        // Explicit invalidation bumps generation and also rejects stale pre2.
        TmuxBackend::invalidate_cache();
        assert!(live_cache::get(&dir).is_none(), "invalidate_cache clears hit");
        live_cache::put_if_fresh(&dir, &v, pre2);
        assert!(live_cache::get(&dir).is_none(), "post-invalidation pre_stamp is refused");

        let _ = fs::remove_dir_all(&dir);
    }
}
