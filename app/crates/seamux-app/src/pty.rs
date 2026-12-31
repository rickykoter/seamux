//! A native terminal's plumbing: a PTY whose session leader is a tmux client
//! attached to one of the app's tmux sessions. tmux owns the session (its
//! process and scrollback); the app is a client of it. The page draws the
//! bytes with xterm.js and sends keys and sizes back.
//!
//! The app runs `tmux -S <socket> attach -t =<session>` in the terminal's
//! foreground process group, so a resize reaches it.

use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::os::fd::{FromRawFd, OwnedFd};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard, OnceLock};

use crew_core::backend::tmux::{mark_bells, TmuxBackend};
use crew_core::tmuxutil::{tmux_ok, tmux_out};
pub use crew_core::tmuxutil::{sh_quote, tmux_bin};

pub use crew_core::backend::Target;

/// The tmux session behind `pane`, if it has one: asked of the app's tmux.
pub fn target_for(pane: &str) -> Result<Option<Target>, String> {
    crate::backend::get()?.target(pane)
}

/// What a pane tells the Wall besides its state: the command its companion
/// shell is running, and whether it rang the bell since it was last looked at.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PaneSignals {
    pub running: Option<String>,
    pub bell: bool,
    /// What Claude says the conversation is about: the short topic Claude
    /// Code puts in the terminal title once it has read the first prompt.
    pub topic: Option<String>,
}

/// The topic in a Claude pane's title ("✳ Fix Dock button sizes"): its
/// spinner or mark taken off, None while it is still Claude Code's own
/// name (no prompt read yet). The mark is one character and a space (tmux
/// may print it as "_" when it has no UTF-8 client); a topic's own leading
/// punctuation, "(WIP) fix", stays. A title with no mark is not Claude's: a
/// shell's is the host's name.
pub fn topic_of(title: &str) -> Option<String> {
    let t = title.trim();
    let mut cs = t.chars();
    let t = match (cs.next(), cs.next()) {
        (Some(m), Some(' ')) if !m.is_alphanumeric() => cs.as_str().trim(),
        _ => return None,
    };
    if t.is_empty() || t == "Claude Code" || t.eq_ignore_ascii_case("claude") {
        return None;
    }
    let mut out: String = t.chars().filter(|c| !c.is_control()).take(60).collect();
    if t.chars().count() > 60 {
        out.push('…');
    }
    Some(out)
}

const SHELLS: [&str; 5] = ["zsh", "bash", "sh", "fish", "dash"];

fn base(word: &str) -> &str {
    word.trim_start_matches('-').rsplit('/').next().unwrap_or(word)
}

/// The script a shell was given, past its options. None when it was given
/// commands (`-c`, `-s`), a startup file (its path may hold spaces `ps` does
/// not quote) or a shell to act as, and for fish with any option, whose letters mean other
/// things: what runs in those is named instead.
fn script_of<'a>(argv: &[&'a str]) -> Option<&'a str> {
    let shell = base(argv.first()?);
    let mut words = argv.iter().skip(1).copied();
    while let Some(w) = words.next() {
        if w == "--" {
            return words.next();
        }
        let Some(flags) = w.strip_prefix(['-', '+']) else { return Some(w) };
        if shell == "fish" || matches!(w, "--rcfile" | "--init-file" | "--emulate") {
            return None;
        }
        if w.starts_with("--") {
            continue;
        }
        // zsh alone takes an option's name joined on (`-oerrexit`).
        let name = flags.find('o').filter(|_| shell == "zsh");
        let letters = &flags[..name.map_or(flags.len(), |at| at + 1)];
        if letters.contains(['c', 's']) {
            return None;
        }
        if name.map_or(letters.contains(['o', 'O']) && shell != "zsh", |at| at + 1 == flags.len()) {
            words.next();
        }
    }
    None
}

/// The command a shell under `root` is running now, newest first: its process
/// and a short name ("cargo test"). Only a shell's children count: a
/// program's own helpers (a compiler's workers) do not, nor anything a Claude
/// started there runs. A script a shell runs is a command by its own name
/// ("build.sh"), not the commands in it. `procs` is `ps -axo pid=,ppid=,command=`.
pub fn running_under(root: u32, procs: &str) -> Option<(u32, String)> {
    let mut kids: std::collections::HashMap<u32, Vec<u32>> = Default::default();
    let mut argv: std::collections::HashMap<u32, Vec<&str>> = Default::default();
    for line in procs.lines() {
        let mut f = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (f.next().and_then(|v| v.parse::<u32>().ok()), f.next().and_then(|v| v.parse::<u32>().ok())) else { continue };
        let words: Vec<&str> = f.collect();
        // Ended, its shell not yet told: nothing runs there.
        if words.first().is_some_and(|w| *w == "<defunct>" || w.starts_with('(')) {
            continue;
        }
        kids.entry(ppid).or_default().push(pid);
        argv.insert(pid, words);
    }
    let name = |pid: u32| argv.get(&pid).and_then(|a| a.first()).map(|w| base(w)).unwrap_or("");
    // A shell given a script is a command; any other shell is a prompt.
    let script = |pid: u32| argv.get(&pid).and_then(|a| script_of(a));
    let at_prompt = |pid: u32| SHELLS.contains(&name(pid)) && (pid == root || script(pid).is_none());
    let mut best: Option<u32> = None;
    let mut stack = vec![root];
    let mut seen = std::collections::HashSet::new();
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        for &k in kids.get(&pid).map(Vec::as_slice).unwrap_or(&[]) {
            if matches!(name(k), "claude" | "crew" | "tmux") {
                continue;
            }
            if at_prompt(pid) && !at_prompt(k) {
                best = best.max(Some(k));
            } else {
                stack.push(k);
            }
        }
    }
    let pid = best?;
    let a = argv.get(&pid)?;
    let mut out = base(a.first()?).to_string();
    if let (true, Some(file)) = (SHELLS.contains(&out.as_str()), script(pid)) {
        out = base(file).to_string();
    } else if let Some(arg) = a.get(1).filter(|w| !w.starts_with('-') && !w.contains('/') && w.len() <= 20) {
        out.push(' ');
        out.push_str(arg);
    }
    Some((pid, out.chars().take(32).collect()))
}

/// What `list-panes -a` prints for `signals_in`. The title is last: it can
/// hold anything.
const SIGNALS_FORMAT: &str = "#{session_name}|#{@seamux_role}|#{pane_pid}|#{pane_current_command}|#{b:default-shell}|#{@seamux_bell}|#{pane_title}";

/// Every pane's signals, by upper-case id, and the processes whose end
/// changes them. One tmux call a server; the process table is read only when
/// a companion shell is running something. (tmux names a script by its shell,
/// so one in the person's own shell looks like the prompt and is missed.)
pub fn signals_now(b: &TmuxBackend) -> (HashMap<String, PaneSignals>, Vec<u32>) {
    let mut by_socket: HashMap<String, HashMap<String, String>> = HashMap::new();
    for (pane, t) in b.pane_targets() {
        by_socket.entry(t.socket).or_default().insert(t.session, pane);
    }
    let table = std::cell::OnceCell::new();
    let procs = || -> String {
        table
            .get_or_init(|| {
                let out = Command::new("/bin/ps").args(["-axo", "pid=,ppid=,command="]).stderr(Stdio::null()).output();
                out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default()
            })
            .clone()
    };
    // What each shell was last seen running, for one put aside with Ctrl-Z.
    static LAST: std::sync::Mutex<Option<Jobs>> = std::sync::Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|p| p.into_inner());
    let (mut signals, mut jobs) = (HashMap::new(), Jobs::new());
    let before = last.take().unwrap_or_default();
    for (socket, panes) in &by_socket {
        let Ok(rows) = tmux_out(socket, &["list-panes", "-a", "-F", SIGNALS_FORMAT]) else { continue };
        signals_in(&rows, panes, &procs, &before, &mut signals, &mut jobs);
    }
    let pids = jobs.values().map(|(pid, _)| *pid).collect();
    *last = Some(jobs);
    (signals, pids)
}

/// What each pane's companion shell runs: the process and its name.
type Jobs = HashMap<String, (u32, String)>;

/// `rows` (SIGNALS_FORMAT) read into `signals` and `jobs`, for the sessions
/// in `panes` (session name to pane id). What Claude's own pane runs is
/// Claude's business, not a command of the person's: only the companion
/// shell's is told.
fn signals_in(rows: &str, panes: &HashMap<String, String>, procs: &dyn Fn() -> String, before: &Jobs, signals: &mut HashMap<String, PaneSignals>, jobs: &mut Jobs) {
    for row in rows.lines() {
        let f: Vec<&str> = row.splitn(7, SEP).collect();
        let [session, role, pid, now, own, bell, title] = f[..] else { continue };
        let Some(pane) = panes.get(session) else { continue };
        let s = signals.entry(pane.clone()).or_default();
        s.bell |= bell == "1";
        if role != "shell" {
            s.topic = s.topic.take().or_else(|| topic_of(title));
        } else {
            let at_prompt = now.is_empty() || base(now) == own;
            let front = if at_prompt { None } else { pid.parse().ok().and_then(|p| running_under(p, &procs())) };
            // Stopped or in the background, it has not ended.
            let job = front.or_else(|| before.get(pane).filter(|(p, _)| crew_core::status::pid_alive(i64::from(*p))).cloned());
            if let Some(job) = job {
                s.running = Some(job.1.clone());
                jobs.insert(pane.clone(), job);
            }
        }
    }
}

/// The pane was looked at: its bell is heard. True when it had rung.
pub fn bell_seen(t: &Target) -> Result<bool, String> {
    if tmux_out(&t.socket, &["show-options", "-qv", "-t", &t.session, "@seamux_bell"])?.trim() != "1" {
        return Ok(false);
    }
    tmux_ok(&t.socket, &["set-option", "-t", &t.session, "-u", "@seamux_bell"]).map(|_| true)
}







/// Leave copy mode, where the wheel put a pane, so typed keys reach the
/// program again: every pane of the session's window (with the companion
/// shell shown, the wheel may have scrolled either). Nothing happens to a
/// pane not in a mode.
pub fn leave_scroll(t: &Target) -> Result<(), String> {
    let ids = tmux_out(&t.socket, &["list-panes", "-t", &format!("{}:", t.session), "-F", "#{pane_id}"])?;
    for id in ids.lines().filter(|l| l.starts_with('%')) {
        tmux_ok(&t.socket, &["copy-mode", "-q", "-t", id])?;
    }
    Ok(())
}

/// Where tmux's copy mode has the session's panes: (one is in it, its lines
/// up from the bottom, its lines of history), the furthest back of them.
/// None when tmux cannot say.
pub fn scroll_state(t: &Target) -> Option<(bool, u64, u64)> {
    let out = tmux_out(&t.socket, &["list-panes", "-t", &format!("{}:", t.session), "-F", "#{pane_in_mode} #{scroll_position} #{history_size}"]).ok()?;
    Some(furthest_scroll(&out))
}

/// Of `list-panes` lines "<in mode> <scroll position> <history>", the pane
/// scrolled furthest back; (false, 0, 0) when none is in copy mode.
pub fn furthest_scroll(lines: &str) -> (bool, u64, u64) {
    let mut best = (false, 0, 0);
    for l in lines.lines() {
        let mut w = l.split_whitespace();
        if w.next() != Some("1") {
            continue;
        }
        let pos = w.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let hist = w.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        if !best.0 || pos > best.1 {
            best = (true, pos, hist);
        }
    }
    best
}

/// The field separator in list-panes formats. Not a tab: tmux 3.8 prints a
/// tab in -F output as "_". The path comes last, so a "|" in it is kept.
const SEP: char = '|';

/// The session's own pane: the one that is not the companion shell, where
/// Claude runs. Its id ("%3").
pub fn main_pane(t: &Target) -> Option<String> {
    let out = tmux_out(&t.socket, &["list-panes", "-t", &format!("{}:", t.session), "-F", "#{pane_id}|#{@seamux_role}"]).ok()?;
    out.lines().find_map(|l| l.split_once(SEP).filter(|(_, role)| *role != "shell").map(|(id, _)| id.to_string()))
}

/// Line-editing keys the pane's ⌘ keys stand for, sent with send-keys so
/// a tmux prefix bound to one of them (C-a is common) never takes it.
pub const LINE_KEYS: [&str; 3] = ["C-a", "C-e", "C-u"];

/// Send one of LINE_KEYS to the pane that has the keys.
pub fn send_line_key(t: &Target, key: &str) -> Result<(), String> {
    if !LINE_KEYS.contains(&key) {
        return Err(format!("not a line key: {key:?}"));
    }
    tmux_ok(&t.socket, &["send-keys", "-t", &format!("={}:", t.session), key])
}


/// Whether `cmd` (tmux's pane_current_command) is a shell at its prompt:
/// the companion shell takes a typed command only then; anything else
/// would take the keys itself.
pub fn is_shell(cmd: &str) -> bool {
    SHELLS.contains(&base(cmd.trim()))
}

/// Run `cmd` in the companion shell: shown (made the first time) and given
/// the keys, then the command typed and entered. Refused while the shell
/// is busy with another program, which would take the keys instead.
pub fn run_in_shell(t: &Target, cmd: &str) -> Result<(), String> {
    let cmd = cmd.trim();
    if cmd.is_empty() || cmd.contains('\n') || cmd.contains('\r') {
        return Err("only a one-line command runs in the shell".into());
    }
    let win = format!("{}:", t.session);
    // The shell's pane, what it runs, and whether Claude is zoomed over it.
    let shell = || -> Result<Option<(String, String, bool)>, String> {
        let list = tmux_out(&t.socket, &["list-panes", "-t", &win, "-F", "#{pane_id}|#{@seamux_role}|#{window_zoomed_flag}|#{pane_current_command}"])?;
        Ok(list
            .lines()
            .map(|l| l.splitn(4, SEP).collect::<Vec<_>>())
            .filter(|r| r.len() == 4 && r[1] == "shell")
            .map(|r| (r[0].to_string(), r[3].to_string(), r[2] == "1"))
            .next())
    };
    if !matches!(shell()?, Some((_, _, false))) {
        toggle_shell(t)?;
    }
    let (id, now, _) = shell()?.ok_or("the companion shell did not open")?;
    tmux_ok(&t.socket, &["select-pane", "-t", &id])?;
    // A shell just made may not have drawn its prompt yet; it reads the
    // keys once it has. One running something else is left alone.
    if !now.is_empty() && !is_shell(&now) {
        return Err(format!("the \u{2318}J shell is busy running {now}"));
    }
    tmux_ok(&t.socket, &["send-keys", "-t", &id, "-l", "--", cmd])?;
    tmux_ok(&t.socket, &["send-keys", "-t", &id, "Enter"])
}

/// What the companion shell's border says: "shell · <what runs>". Other
/// panes' borders say nothing.
const SHELL_BORDER: &str = "#{?#{==:#{@seamux_role},shell}, shell · #{pane_current_command} ,}";

/// Show or hide the session's companion shell: a split under Claude, in the
/// same folder, made the first time. Hiding zooms Claude's pane, so the
/// shell keeps running. Returns whether the shell shows now (and has the keys).
pub fn toggle_shell(t: &Target) -> Result<bool, String> {
    let win = format!("{}:", t.session);
    let list = tmux_out(&t.socket, &["list-panes", "-t", &win, "-F", "#{pane_id}|#{@seamux_role}|#{window_zoomed_flag}|#{pane_current_path}"])?;
    let rows: Vec<Vec<&str>> = list.lines().map(|l| l.splitn(4, SEP).collect()).filter(|r: &Vec<&str>| r.len() == 4).collect();
    let main = rows.iter().find(|r| r[1] != "shell").ok_or("the session has no pane")?;
    let shell = rows.iter().find(|r| r[1] == "shell");
    let zoomed = main[2] == "1";
    match shell {
        None => {
            let id = tmux_out(&t.socket, &["split-window", "-v", "-l", "30%", "-t", main[0], "-c", main[3], "-P", "-F", "#{pane_id}"])?;
            tmux_ok(&t.socket, &["set-option", "-p", "-t", &id, "@seamux_role", "shell"])?;
            tmux_ok(&t.socket, &["set-option", "-w", "-t", &win, "pane-border-status", "top"])?;
            tmux_ok(&t.socket, &["set-option", "-w", "-t", &win, "pane-border-format", SHELL_BORDER])?;
            Ok(true)
        }
        Some(sh) if zoomed => {
            tmux_ok(&t.socket, &["resize-pane", "-Z", "-t", main[0]])?;
            tmux_ok(&t.socket, &["select-pane", "-t", sh[0]])?;
            Ok(true)
        }
        Some(_) => {
            tmux_ok(&t.socket, &["select-pane", "-t", main[0]])?;
            tmux_ok(&t.socket, &["resize-pane", "-Z", "-t", main[0]])?;
            Ok(false)
        }
    }
}






/// A session's window: its size, and how many rows a client gives tmux's own
/// status line under it.
pub fn window_size(t: &Target) -> Result<(u16, u16, u16), String> {
    let out = tmux_out(&t.socket, &["display-message", "-p", "-t", &format!("={}:", t.session), "#{window_width}|#{window_height}|#{status}"])?;
    let mut w = out.trim().split(SEP);
    let mut n = || w.next().unwrap_or("").to_string();
    let (cols, rows, status) = (n(), n(), n());
    let status = if status == "on" { 1 } else { status.parse().unwrap_or(0) };
    Ok((cols.parse().map_err(|_| format!("no window size in {out:?}"))?, rows.parse().map_err(|_| format!("no window size in {out:?}"))?, status))
}

/// Set on a window whose size a phone set: the size it had.
const FIT: &str = "@seamux_phone_fit";

/// A phone's hold: its number, and the columns and rows it asked for.
type Hold = (u64, (u16, u16));

/// The windows phones hold at a size of their own, by socket and session,
/// with each hold on them. The last in the list is the one in force.
fn fits() -> MutexGuard<'static, HashMap<(String, String), Vec<Hold>>> {
    static F: OnceLock<Mutex<HashMap<(String, String), Vec<Hold>>>> = OnceLock::new();
    F.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

/// A phone's hold on a window's size (plan phone-access). While it lives,
/// tmux keeps the window at the size the phone set, whoever types. When it
/// goes the window has the size of the hold before it, and after the last
/// one the size of the clients that show it.
pub struct Fit {
    t: Target,
    id: u64,
    /// The size the window had before any phone set one.
    was: (u16, u16),
}

fn resize_window(t: &Target, (cols, rows): (u16, u16)) -> Result<(), String> {
    tmux_ok(&t.socket, &["resize-window", "-t", &format!("={}:", t.session), "-x", &cols.to_string(), "-y", &rows.to_string()])
}

impl Fit {
    pub fn new(t: &Target, cols: u16, rows: u16) -> Result<Fit, String> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let mut all = fits();
        let key = (t.socket.clone(), t.session.clone());
        if !all.contains_key(&key) {
            let (c, r, _) = window_size(t)?;
            tmux_ok(&t.socket, &["set-option", "-w", "-t", &format!("={}:", t.session), FIT, &format!("{c}x{r}")])?;
        }
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        // Held from here on, so a resize that fails gives it back.
        all.entry(key).or_default().push((id, (0, 0)));
        drop(all);
        let mut fit = Fit { t: t.clone(), id, was: (0, 0) };
        fit.was = had_size(t).ok_or("the window's own size was not kept")?;
        fit.set(cols, rows)?;
        Ok(fit)
    }

    /// Hold it at another size. tmux is asked only for a new one, so two
    /// phones on one window do not pull it to and fro.
    pub fn set(&mut self, cols: u16, rows: u16) -> Result<(), String> {
        let size = (cols.clamp(20, 500), rows.clamp(5, 300));
        let mut all = fits();
        let holds = all.entry((self.t.socket.clone(), self.t.session.clone())).or_default();
        if holds.contains(&(self.id, size)) {
            return Ok(());
        }
        resize_window(&self.t, size)?;
        holds.retain(|h| h.0 != self.id);
        holds.push((self.id, size));
        Ok(())
    }

    pub fn was(&self) -> (u16, u16) {
        self.was
    }
}

impl Drop for Fit {
    fn drop(&mut self) {
        let mut all = fits();
        let key = (self.t.socket.clone(), self.t.session.clone());
        let holds = all.entry(key.clone()).or_default();
        let in_force = holds.last().is_some_and(|h| h.0 == self.id);
        holds.retain(|h| h.0 != self.id);
        match holds.last() {
            Some(h) if in_force && h.1 .0 > 0 => {
                let _ = resize_window(&self.t, h.1);
            }
            Some(_) => {}
            None => {
                all.remove(&key);
                unfit(&self.t);
            }
        }
    }
}

/// The size a window had before a phone set it, if one did.
fn had_size(t: &Target) -> Option<(u16, u16)> {
    let was = tmux_out(&t.socket, &["show-options", "-wqv", "-t", &format!("={}:", t.session), FIT]).ok()?;
    let (c, r) = was.trim().split_once('x')?;
    Some((c.parse().ok()?, r.parse().ok()?))
}

/// Give a window back its own size, if a phone set it: the size it had, then
/// whatever the clients that show it make it.
fn unfit(t: &Target) {
    let win = format!("={}:", t.session);
    let Some(was) = had_size(t) else { return };
    let _ = resize_window(t, was);
    let until = std::time::Instant::now() + SETTLE;
    while !settled(t, was) && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
    let _ = tmux_ok(&t.socket, &["set-option", "-wu", "-t", &win, "window-size"]);
    let _ = tmux_ok(&t.socket, &["set-option", "-wu", "-t", &win, FIT]);
}

/// How long a window given back waits for the phones' clients: longer than a
/// phone takes to ask for the size again.
const SETTLE: std::time::Duration = std::time::Duration::from_millis(2500);

/// Whether tmux, left to size the window by its clients, would not make it a
/// phone's. tmux skips an `ignore-size` client only while its server has one
/// without the flag. One that shows this window settles it. Otherwise the
/// phones' have to be at `was` or gone, which is enough whatever else is on.
fn settled(t: &Target, was: (u16, u16)) -> bool {
    let Ok((_, _, status)) = window_size(t) else { return true };
    let Ok(out) = tmux_out(&t.socket, &["list-clients", "-t", &format!("={}", t.session), "-F", "#{client_flags}|#{client_width}|#{client_height}"]) else { return true };
    let own = (was.0.to_string(), (was.1 + status).to_string());
    let rows: Vec<Vec<&str>> = out.lines().map(|l| l.split(SEP).collect()).filter(|r: &Vec<&str>| r.len() == 3).collect();
    rows.iter().any(|r| !r[0].contains("ignore-size")) || rows.iter().all(|r| r[1] == own.0 && r[2] == own.1)
}

/// A tmux client in a PTY.
pub struct Pty {
    master: File,
    child: Child,
}

fn winsize(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize { ws_row: rows.max(2), ws_col: cols.max(2), ws_xpixel: 0, ws_ypixel: 0 }
}

impl Pty {
    /// Attach to `t` at cols x rows. The child is the PTY's session leader,
    /// so a resize's SIGWINCH reaches it.
    /// `-T hyperlinks`: xterm.js draws OSC 8 links, so tmux passes Claude's on
    /// (it strips them for a client it thinks cannot). `sync` adds tmux's
    /// `sync` feature: each redraw comes wrapped in `ESC [?2026h` … `l`, for
    /// the reader's FrameGate (frames.rs) to pass on whole.
    pub fn attach(t: &Target, cols: u16, rows: u16, sync: bool) -> Result<Pty, String> {
        // History kept for the wheel to scroll back through: tmux sets it
        // when a pane is made, so this reaches sessions started from now on.
        // Raised, never lowered: a tmux.conf may keep more.
        let had = tmux_out(&t.socket, &["show-options", "-gv", "history-limit"]).ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        if had < 10_000 {
            let _ = tmux_ok(&t.socket, &["set-option", "-g", "history-limit", "10000"]);
        }
        // Claude in fullscreen selects and copies itself, asking tmux (OSC 52)
        // to set the clipboard; "external", tmux's default, refuses programs.
        let _ = tmux_ok(&t.socket, &["set-option", "-s", "set-clipboard", "on"]);
        // Shift+Enter a newline in Claude, for sessions made before it was set.
        let _ = crew_core::tmuxutil::keys_through(&t.socket);
        // A bell marks its session until the pane is looked at.
        let _ = mark_bells(&t.socket);
        // A session's end is told (the app's own server only),
        // for a server started before that was set with its first session.
        let own = TmuxBackend::default();
        if t.socket == own.socket() {
            let _ = own.tell_closed();
            let _ = own.tell_bells();
        }
        // A phone's size left behind by an app that ended without giving it back.
        {
            let all = fits();
            if !all.contains_key(&(t.socket.clone(), t.session.clone())) {
                unfit(t);
            }
        }
        let features = if sync { "hyperlinks,sync" } else { "hyperlinks" };
        Self::spawn(&tmux_bin(), &["-T", features, "-S", &t.socket, "attach-session", "-t", &format!("={}", t.session)], cols, rows)
    }

    /// Attach a share's guest to `t`: a tmux client of its own that does not
    /// size the window (`ignore-size`, so the host's pane keeps its size
    /// whatever the guest's browser is; tmux heeds it while any client
    /// without the flag is on its server), and, for a read-only invite, one
    /// tmux refuses keys from (`read-only`). Always `sync`, for the share
    /// server's FrameGate. The session-wide setup `attach` does is the
    /// host's: a guest changes no option.
    pub fn attach_guest(t: &Target, cols: u16, rows: u16, read_only: bool) -> Result<Pty, String> {
        let flags = if read_only { "ignore-size,read-only" } else { "ignore-size" };
        Self::spawn(&tmux_bin(), &["-T", "hyperlinks,sync", "-S", &t.socket, "attach-session", "-f", flags, "-t", &format!("={}", t.session)], cols, rows)
    }

    /// Attach a phone to `t`, as a guest that types. It starts at the size the
    /// window has: when every client on the tmux server is `ignore-size`, tmux
    /// sizes windows by them after all.
    pub fn attach_phone(t: &Target) -> Result<Pty, String> {
        let (cols, rows, status) = window_size(t)?;
        Self::attach_guest(t, cols, rows + status, false)
    }

    /// Run `program args` with a new PTY as its controlling terminal.
    pub fn spawn(program: &str, args: &[&str], cols: u16, rows: u16) -> Result<Pty, String> {
        let (mut m, mut s) = (0, 0);
        let mut ws = winsize(cols, rows);
        // SAFETY: openpty writes two descriptors it opened; null name and termios are allowed.
        let rc = unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null_mut(), &mut ws) };
        if rc != 0 {
            return Err(format!("openpty: {}", std::io::Error::last_os_error()));
        }
        // Close-on-exec, at once: a terminal attached on another thread must
        // not inherit this one's descriptors (it would hold the slave open,
        // and this master would never see its client hang up).
        // SAFETY: m and s are open descriptors openpty just returned.
        unsafe {
            libc::fcntl(m, libc::F_SETFD, libc::FD_CLOEXEC);
            libc::fcntl(s, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        // SAFETY: both descriptors are ours from here on.
        let (master, slave) = unsafe { (OwnedFd::from_raw_fd(m), OwnedFd::from_raw_fd(s)) };
        let io = |fd: &OwnedFd| fd.try_clone().map(Stdio::from).map_err(|e| e.to_string());
        let mut cmd = Command::new(program);
        cmd.args(args).stdin(io(&slave)?).stdout(io(&slave)?).stderr(io(&slave)?).env("TERM", "xterm-256color").env("COLORTERM", "truecolor");
        // Inside tmux the app's own variables would mislead tmux.
        cmd.env_remove("TMUX").env_remove("TMUX_PANE");
        // Read the descriptor limit before fork so pre_exec calls only
        // async-signal-safe functions.
        let max_fd = {
            // SAFETY: sysconf(_SC_OPEN_MAX) is a read-only query.
            let n = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
            if n <= 0 { 1024 } else { n.min(4096) as libc::c_int }
        };
        // SAFETY: only async-signal-safe calls between fork and exec.
        unsafe {
            use std::os::unix::process::CommandExt;
            cmd.pre_exec(move || {
                // `pre_exec` forces fork+exec on macOS (bypassing
                // POSIX_SPAWN_CLOEXEC_DEFAULT). Close any non-stdio descriptor
                // that lacks FD_CLOEXEC (e.g. an accept() or openpty() fd from
                // another thread caught before its fcntl ran), while leaving
                // FD_CLOEXEC descriptors (including std's exec-error pipe) alone.
                for fd in 3..max_fd {
                    let flags = libc::fcntl(fd, libc::F_GETFD);
                    if flags >= 0 && (flags & libc::FD_CLOEXEC) == 0 {
                        libc::close(fd);
                    }
                }
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn().map_err(|e| format!("{program}: {e}"))?;
        drop(slave);
        Ok(Pty { master: File::from(master), child })
    }

    /// A second handle on the output, for a reader thread. It reads until the
    /// client exits (EOF, or EIO once the PTY's other side is gone).
    pub fn reader(&self) -> Result<File, String> {
        self.master.try_clone().map_err(|e| e.to_string())
    }

    /// A second handle on the input, for a writer thread that writes keys in
    /// the order they came.
    pub fn writer(&self) -> Result<File, String> {
        self.master.try_clone().map_err(|e| e.to_string())
    }

    pub fn write(&mut self, data: &[u8]) -> Result<(), String> {
        self.master.write_all(data).map_err(|e| e.to_string())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        use std::os::fd::AsRawFd;
        let ws = winsize(cols, rows);
        // SAFETY: TIOCSWINSZ reads one winsize from a valid pointer.
        let rc = unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &ws) };
        if rc != 0 {
            return Err(format!("resize: {}", std::io::Error::last_os_error()));
        }
        Ok(())
    }

    /// The client's pid, so it can be ended without the lock a write holds.
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// Whether the client is still running.
    pub fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// End the client (tmux detaches it; the session lives on) and reap it.
    pub fn close(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::io::Read;
    use std::time::{Duration, Instant};

    #[test]
    fn running_is_what_a_shell_runs_not_a_programs_helpers() {
        // pane shell 10 -> claude 11 -> MCP node 12, and zsh -c 13 -> cargo 14 -> rustc 15
        let procs = "10 1 -zsh\n11 10 claude --resume x\n12 11 node /mcp/server.js\n13 11 /bin/zsh -c eval 'cargo test'\n14 13 cargo test --workspace\n15 14 rustc --crate-name x\n";
        assert_eq!(running_under(10, procs), None, "a Claude's commands are its own");
        assert_eq!(running_under(13, procs), Some((14, "cargo test".into())));
        assert_eq!(running_under(13, "13 1 -zsh\n14 13 <defunct>\n15 13 (cargo)\n"), None, "ended, not yet reaped");
        // Claude alone, between commands: nothing runs.
        assert_eq!(running_under(10, "10 1 -zsh\n11 10 claude\n12 11 node /mcp/s.js\n"), None);
        // A script is one command, whatever it runs; a shell opened inside is not.
        let script = "10 1 -zsh\n11 10 bash ./tools/build.sh\n12 11 sleep 600\n";
        assert_eq!(running_under(10, script), Some((11, "build.sh".into())));
        for run in ["bash -e /w/x.sh", "bash -eo pipefail /w/x.sh", "bash --norc -- /w/x.sh", "bash -C /w/x.sh", "zsh -oerrexit /w/x.sh", "zsh -eo errexit /w/x.sh", "fish /w/x.sh"] {
            assert_eq!(running_under(10, &format!("10 1 -zsh\n11 10 {run}\n12 11 sleep 9\n")), Some((11, "x.sh".into())), "{run}");
        }
        for shell in ["bash -l", "bash --rcfile /tmp/nix/rc", "bash -o pipefail", "bash +o history", "bash -c make", "bash --rcfile /w/My Files/rc", "zsh -o errexit", "zsh --emulate sh", "fish -C make"] {
            assert_eq!(running_under(10, &format!("10 1 -zsh\n11 10 {shell}\n12 11 make all\n")), Some((12, "make all".into())));
            assert_eq!(running_under(10, &format!("10 1 -zsh\n11 10 {shell}\n")), None, "at its prompt");
        }
        // A plain shell's foreground job; a path argument is left off.
        assert_eq!(running_under(20, "20 1 -zsh\n21 20 /usr/bin/vim /tmp/x.rs\n"), Some((21, "vim".into())));
    }

    #[test]
    fn pty_reads_claude_lines_and_topics() {
        assert_eq!(topic_of("✳ Fix Dock button sizes").as_deref(), Some("Fix Dock button sizes"));
        assert_eq!(topic_of("_ Workspace status reporting bugs").as_deref(), Some("Workspace status reporting bugs"));
        assert_eq!(topic_of("⠂ Claude Code"), None);
        assert_eq!(topic_of("  "), None);
        assert_eq!(topic_of("✳ (WIP) fix the gate").as_deref(), Some("(WIP) fix the gate"));
        assert_eq!(topic_of("my-mac.local"), None, "a shell's title");
        assert_eq!(topic_of(&format!("✳ {}", "a".repeat(80))).map(|t| t.chars().count()), Some(61));
        assert_eq!(sh_quote("/bin/zsh"), "/bin/zsh");
        assert_eq!(sh_quote("/opt/a b/bin/fish"), "'/opt/a b/bin/fish'");
        assert_eq!(sh_quote("/x/it's"), r"'/x/it'\''s'");
    }

    /// Read from `r` until `want` shows up (or the time runs out).
    fn read_until(r: &mut File, want: &str, secs: u64) -> String {
        let (tx, rx) = std::sync::mpsc::channel();
        let mut r = r.try_clone().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = r.read(&mut buf) {
                if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
        let end = Instant::now() + Duration::from_secs(secs);
        let mut seen = String::new();
        while Instant::now() < end && !seen.contains(want) {
            if let Ok(b) = rx.recv_timeout(Duration::from_millis(100)) {
                seen.push_str(&String::from_utf8_lossy(&b));
            }
        }
        seen
    }

    /// A test's tmux server, killed when the test ends, however it ends. One
    /// left running holds every descriptor it was started with, other tests'
    /// pipes among them, and their readers never see an end (note n87af2ab9).
    struct Server(String);
    impl Drop for Server {
        fn drop(&mut self) {
            let _ = Command::new(tmux_bin()).arg("-S").arg(&self.0).arg("kill-server").output();
        }
    }

    fn tmux(sock: &str, args: &[&str]) -> String {
        let o = Command::new(tmux_bin()).arg("-S").arg(sock).args(args).output().unwrap();
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    /// Two clients attached at once: closing one ends its output (no
    /// descriptor of it leaks into the other's child).
    #[test]
    fn pty_closing_one_of_two_ends_its_output() {
        if Command::new(tmux_bin()).arg("-V").output().is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("seamux-pty2-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("s.sock").to_string_lossy().into_owned();
        let _server = Server(sock.clone());
        for n in ["a", "b"] {
            tmux(&sock, &["-f", "/dev/null", "new-session", "-d", "-s", n, "sh"]);
        }
        let open = |n: &str| {
            let t = Target { socket: sock.clone(), session: n.to_string() };
            std::thread::spawn(move || Pty::attach(&t, 80, 24, true).unwrap())
        };
        let (ta, tb) = (open("a"), open("b"));
        let (mut a, b) = (ta.join().unwrap(), tb.join().unwrap());
        let mut r = a.reader().unwrap();
        a.close();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while matches!(r.read(&mut buf), Ok(n) if n > 0) {}
            let _ = tx.send(());
        });
        assert!(rx.recv_timeout(Duration::from_secs(5)).is_ok(), "the closed client's output never ended");
        drop(b);
        tmux(&sock, &["kill-server"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_pane_scrolled_furthest_back_is_the_one_shown() {
        assert_eq!(furthest_scroll("0 0 10\n1 40 900\n1 12 50\n"), (true, 40, 900));
        assert_eq!(furthest_scroll("0 0 10\n0 0 3\n"), (false, 0, 0));
    }

    #[test]
    fn signals_are_read_by_session_and_the_process_table_only_when_needed() {
        let panes = HashMap::from([("a".to_string(), "P1".to_string()), ("b".to_string(), "P2".to_string())]);
        let before = Jobs::from([("P2".to_string(), (std::process::id(), "npm run".to_string()))]);
        let read = |rows: &str, procs: &dyn Fn() -> String| {
            let (mut s, mut j) = (HashMap::new(), Jobs::new());
            signals_in(rows, &panes, procs, &before, &mut s, &mut j);
            (s, j)
        };
        let idle = "a||10|zsh|zsh|1|\u{2733} Fix | the gate\na|shell|11|zsh|zsh|1|my-mac.local\nb||12|cargo|zsh||my-mac.local\nother||13|zsh|zsh|1|\u{2733} Not ours";
        let (s, j) = read(idle, &|| panic!("nothing runs in a companion shell: no ps"));
        assert_eq!(s["P1"], PaneSignals { running: None, bell: true, topic: Some("Fix | the gate".into()) });
        assert_eq!(s["P2"], PaneSignals::default(), "its main pane's command is not the person's");
        assert!(s.len() == 2 && j.is_empty());
        let (s, j) = read("a|shell|11|npm|zsh||x", &|| "11 1 -zsh\n20 11 npm run dev\n".into());
        assert_eq!((s["P1"].running.as_deref(), j), (Some("npm run"), Jobs::from([("P1".into(), (20, "npm run".into()))])));
        let (s, j) = read("b|shell|12|zsh|zsh||x", &|| panic!("at its prompt: no ps"));
        assert_eq!((s["P2"].running.as_deref(), j.len()), (Some("npm run"), 1), "put aside with Ctrl-Z, still alive");
    }

    /// Live: a bell, a topic and a companion shell's command, on a tmux server.
    #[test]
    fn signals_come_from_a_real_tmux() {
        if Command::new(tmux_bin()).arg("-V").output().is_err() {
            return;
        }
        let dir = std::path::PathBuf::from(format!("/tmp/sx-sig-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let b = TmuxBackend::at(dir.clone());
        let sock = b.socket();
        let server = Server(sock.clone());
        std::fs::write(dir.join("workspaces.json"), r#"{"version":1,"workspaces":[],"panes":[{"id":"p-one","session":"c"}]}"#).unwrap();
        tmux(&sock, &["-f", "/dev/null", "new-session", "-d", "-s", "c", "-x", "80", "-y", "30", "sh"]);
        let t = Target { socket: sock.clone(), session: "c".into() };
        let main = main_pane(&t).unwrap();
        b.tell_bells().unwrap();
        let until = |what: &str, ok: &dyn Fn(&PaneSignals) -> bool| {
            let end = Instant::now() + Duration::from_secs(10);
            loop {
                let s = signals_now(&b).0.remove("P-ONE").unwrap_or_default();
                if ok(&s) {
                    return;
                }
                assert!(Instant::now() < end, "{what}: {s:?}");
                std::thread::sleep(Duration::from_millis(50));
            }
        };
        until("quiet at first", &|s| *s == PaneSignals::default());
        tmux(&sock, &["select-pane", "-t", &main, "-T", "\u{2733} Fix the gate"]);
        until("the topic", &|s| s.topic.as_deref() == Some("Fix the gate"));
        assert_eq!(bell_seen(&t), Ok(false), "it has not rung");
        tmux(&sock, &["send-keys", "-t", &main, "printf '\\a'", "Enter"]);
        until("the bell", &|s| s.bell);
        let end = Instant::now() + Duration::from_secs(10);
        while !dir.join(crew_core::backend::tmux::BELLED).exists() {
            assert!(Instant::now() < end, "the bell was not told");
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(bell_seen(&t), Ok(true));
        until("heard", &|s| !s.bell);
        // The companion shell's command, and the process whose end is watched.
        tmux(&sock, &["set-option", "-g", "default-command", "sh"]);
        run_in_shell(&t, "sleep 600").unwrap();
        until("the command", &|s| s.running.as_deref() == Some("sleep 600"));
        let jobs = signals_now(&b).1;
        assert_eq!(jobs.len(), 1);
        // SAFETY: kill(2) on the sleep this test started.
        assert_eq!(unsafe { libc::kill(jobs[0] as i32, libc::SIGTERM) }, 0);
        until("its end", &|s| s.running.is_none());
        // Before its folder goes: the server is stopped through the socket in it.
        drop(server);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live: the companion shell splits once, then hides and shows by zoom.
    #[test]
    fn companion_shell_splits_then_hides_and_shows() {
        if Command::new(tmux_bin()).arg("-V").output().is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("seamux-sh-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("s.sock").to_string_lossy().into_owned();
        let _server = Server(sock.clone());
        tmux(&sock, &["-f", "/dev/null", "new-session", "-d", "-s", "c", "-x", "80", "-y", "30", "sh"]);
        let t = Target { socket: sock.clone(), session: "c".into() };
        let look = || tmux(&sock, &["list-panes", "-t", "c:", "-F", "#{@seamux_role}:#{pane_active}:#{window_zoomed_flag}"]);
        assert_eq!(toggle_shell(&t), Ok(true));
        assert_eq!(look(), ":0:0\nshell:1:0");
        assert_eq!(toggle_shell(&t), Ok(false));
        assert_eq!(look(), ":1:1\nshell:0:1");
        assert_eq!(toggle_shell(&t), Ok(true));
        assert_eq!(look(), ":0:0\nshell:1:0");
        // Claude's pane is the main one; copy mode leaves both panes.
        let main = main_pane(&t).unwrap();
        assert_ne!(main, tmux(&sock, &["display-message", "-p", "-t", "c:", "#{pane_id}"]));
        tmux(&sock, &["copy-mode", "-t", &main]);
        assert!(scroll_state(&t).unwrap().0);
        leave_scroll(&t).unwrap();
        assert!(!scroll_state(&t).unwrap().0);
        tmux(&sock, &["kill-server"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_a_shell_at_its_prompt_takes_a_command() {
        assert!(is_shell("zsh") && is_shell("-zsh") && is_shell("/bin/bash") && is_shell("fish"));
        assert!(!is_shell("vim") && !is_shell("node") && !is_shell("claude"));
    }

    /// Live: a command typed into the companion shell, made, hidden and shown.
    #[test]
    fn a_command_runs_in_the_companion_shell() {
        if Command::new(tmux_bin()).arg("-V").output().is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("seamux-run-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("s.sock").to_string_lossy().into_owned();
        let _server = Server(sock.clone());
        tmux(&sock, &["-f", "/dev/null", "new-session", "-d", "-s", "r", "-x", "80", "-y", "30", "sh"]);
        let t = Target { socket: sock.clone(), session: "r".into() };
        let wait_for = |p: &std::path::Path| (0..50).any(|_| p.exists() || { std::thread::sleep(Duration::from_millis(100)); false }) || p.exists();
        assert!(run_in_shell(&t, "echo two\nlines").is_err(), "one line only");
        let first = dir.join("first");
        run_in_shell(&t, &format!("touch {}", first.display())).unwrap();
        assert!(wait_for(&first), "the command ran in the new shell");
        // Hidden (Claude zoomed over it): shown again, and it runs there.
        toggle_shell(&t).unwrap();
        let second = dir.join("second");
        run_in_shell(&t, &format!("touch {}", second.display())).unwrap();
        let roles = tmux(&sock, &["list-panes", "-t", "r:", "-F", "#{@seamux_role}:#{pane_active}:#{window_zoomed_flag}"]);
        assert_eq!(roles, ":0:0\nshell:1:0", "the shell shows and has the keys");
        assert!(wait_for(&second), "the command ran in the shown shell");
        tmux(&sock, &["kill-server"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live: a real tmux server on a temporary socket (skipped without tmux).
    #[test]
    fn pty_attaches_to_a_real_tmux_session() {
        if Command::new(tmux_bin()).arg("-V").output().is_err() {
            eprintln!("no tmux: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("seamux-pty-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("s.sock").to_string_lossy().into_owned();
        let _server = Server(sock.clone());
        tmux(&sock, &["-f", "/dev/null", "new-session", "-d", "-s", "t1", "-x", "80", "-y", "24", "sh"]);
        let t = Target { socket: sock.clone(), session: "t1".into() };
        let mut p = Pty::attach(&t, 100, 30, true).expect("attach");
        let mut r = p.reader().unwrap();
        // Bytes arrive: tmux draws its client.
        assert!(!read_until(&mut r, "\u{1b}", 5).is_empty(), "no output from the client");
        // A write reaches the shell inside.
        p.write(b"echo pty-$((6*7))\r").unwrap();
        assert!(read_until(&mut r, "pty-42", 5).contains("pty-42"), "the shell did not answer");
        // A resize reaches tmux: its client takes the new size.
        p.resize(120, 40).unwrap();
        let end = Instant::now() + Duration::from_secs(5);
        let mut size = String::new();
        while Instant::now() < end {
            size = tmux(&sock, &["list-clients", "-F", "#{client_width}x#{client_height}"]);
            if size == "120x40" {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(size, "120x40", "tmux did not take the resize");
        // Closing reaps the client; the session lives on.
        p.close();
        assert!(!p.alive());
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end && !tmux(&sock, &["list-clients"]).is_empty() {
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(tmux(&sock, &["list-clients"]), "", "the client is still attached");
        assert_eq!(tmux(&sock, &["list-sessions", "-F", "#{session_name}"]), "t1");
        tmux(&sock, &["kill-server"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live: with `sync`, tmux wraps its redraws in the 2026 markers the
    /// reader's FrameGate waits on; without, it sends none.
    #[test]
    fn a_sync_client_gets_its_redraws_wrapped_in_frame_markers() {
        if Command::new(tmux_bin()).arg("-V").output().is_err() {
            eprintln!("no tmux: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("seamux-sync-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("s.sock").to_string_lossy().into_owned();
        let _server = Server(sock.clone());
        tmux(&sock, &["-f", "/dev/null", "new-session", "-d", "-s", "t1", "-x", "80", "-y", "24", "sh"]);
        let t = Target { socket: sock.clone(), session: "t1".into() };
        for sync in [true, false] {
            let mut p = Pty::attach(&t, 80, 24, sync).expect("attach");
            let mut r = p.reader().unwrap();
            p.write(b"clear; echo drawn-$((6*7))\r").unwrap();
            let got = read_until(&mut r, "drawn-42", 5);
            assert!(got.contains("drawn-42"), "the client drew the pane");
            assert_eq!(got.contains("\x1b[?2026h"), sync, "markers only for a sync client (sync={sync})");
            p.close();
        }
        tmux(&sock, &["kill-server"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live: a guest client neither sizes the window nor, when read-only,
    /// gets its keys into the pane. This is the tmux layer on its own; the
    /// share server drops a read-only guest's keys as well (share tests).
    #[test]
    fn a_guest_client_keeps_the_hosts_size_and_a_read_only_one_types_nothing() {
        if Command::new(tmux_bin()).arg("-V").output().is_err() {
            eprintln!("no tmux: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("seamux-guest-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("s.sock").to_string_lossy().into_owned();
        let _server = Server(sock.clone());
        tmux(&sock, &["-f", "/dev/null", "new-session", "-d", "-s", "g", "-x", "80", "-y", "24", "sh"]);
        let t = Target { socket: sock.clone(), session: "g".into() };
        let mut host = Pty::attach(&t, 100, 30, true).expect("host");
        let mut hr = host.reader().unwrap();
        host.write(b"echo host-$((6*7))\r").unwrap();
        assert!(read_until(&mut hr, "host-42", 5).contains("host-42"));
        let size = || tmux(&sock, &["display-message", "-p", "-t", "g", "#{window_width}x#{window_height}"]);
        // The host's client sizes the window (less tmux's status line).
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end && !size().starts_with("100x") {
            std::thread::sleep(Duration::from_millis(100));
        }
        let host_size = size();
        assert!(host_size.starts_with("100x"), "{host_size}");
        // Every client's output is read away, so no PTY fills and stalls tmux.
        let drain = |mut r: File| {
            std::thread::spawn(move || {
                let mut b = [0u8; 4096];
                while matches!(r.read(&mut b), Ok(n) if n > 0) {}
            });
        };
        drain(hr);
        let clients = |n: usize| {
            let end = Instant::now() + Duration::from_secs(5);
            while Instant::now() < end && tmux(&sock, &["list-clients"]).lines().count() != n {
                std::thread::sleep(Duration::from_millis(50));
            }
            tmux(&sock, &["list-clients"]).lines().count() == n
        };
        let pane_has = |needle: &str| {
            let end = Instant::now() + Duration::from_secs(5);
            while Instant::now() < end && !tmux(&sock, &["capture-pane", "-p", "-t", "g"]).contains(needle) {
                std::thread::sleep(Duration::from_millis(100));
            }
            tmux(&sock, &["capture-pane", "-p", "-t", "g"]).contains(needle)
        };
        // A small read-write guest types: the window keeps the host's size.
        let mut rw = Pty::attach_guest(&t, 40, 10, false).expect("rw guest");
        drain(rw.reader().unwrap());
        assert!(clients(2), "the read-write guest's client never attached");
        rw.write(b"echo rw-$((6*7))\r").unwrap();
        assert!(pane_has("rw-42"), "the read-write guest's keys never reached the pane");
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(size(), host_size, "a guest resized the host's window");
        // A read-only guest's keys never reach the pane.
        let mut ro = Pty::attach_guest(&t, 40, 10, true).expect("ro guest");
        drain(ro.reader().unwrap());
        assert!(clients(3), "the read-only guest's client never attached");
        ro.write(b"echo ro-$((6*7))\r").unwrap();
        std::thread::sleep(Duration::from_millis(800));
        let pane = tmux(&sock, &["capture-pane", "-p", "-t", "g"]);
        assert!(!pane.contains("ro-42") && !pane.contains("echo ro-"), "a read-only guest typed: {pane}");
        ro.close();
        rw.close();
        host.close();
        tmux(&sock, &["kill-server"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A non-CLOEXEC descriptor open in the parent (such as a socket or PTY
    /// created on another thread in the window before fcntl(FD_CLOEXEC)) must
    /// not be inherited by a child spawned through Pty::spawn. A process
    /// another test starts in that window inherits it too, so a miss is tried
    /// again: Pty::spawn's own leak would miss every time.
    #[test]
    fn spawned_pty_child_does_not_inherit_non_cloexec_descriptors() {
        assert!((0..5).any(|_| pipe_ends_with_the_parent()), "child inherited parent's non-CLOEXEC pipe fd");
    }

    fn pipe_ends_with_the_parent() -> bool {
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: pipe writes two new descriptors into `fds` without FD_CLOEXEC.
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        // SAFETY: `fds` are valid open descriptors we own.
        let (mut rd, wr) = unsafe { (File::from_raw_fd(fds[0]), File::from_raw_fd(fds[1])) };
        let mut pty = Pty::spawn("sleep", &["10"], 80, 24).expect("spawn sleep");
        // Drop the parent's write end while `sleep 10` is still alive. If the
        // child inherited `wr`, reading `rd` would block for 10 seconds instead
        // of returning EOF immediately.
        drop(wr);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut b = [0u8; 1];
            let _ = tx.send(rd.read(&mut b));
        });
        let got = rx.recv_timeout(Duration::from_secs(2));
        pty.close();
        matches!(got, Ok(Ok(0)))
    }
}
