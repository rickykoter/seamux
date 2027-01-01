//! A quiet chat sleeps: its claude is stopped and the relay stays, with the
//! socket, the replay and every window on it. The next thing that needs
//! claude (a message, a setting, Remote Control) starts it again on the
//! same session, with the mode, model, effort and Remote Control it had.
//!
//! The app asks (`{"op":"sleep","after_ms":N}`); the relay decides, because
//! only it knows whether anything still needs claude running: a turn, a
//! card, a queued message, a background task, a scheduled wakeup.
//!
//! While asleep a marker file beside the pane's (status::asleep) says so, so
//! crew's hook, the doctor and the sweeps don't take the pane for ended.

use super::*;
use std::process::{Child, ChildStderr, ChildStdout};

/// How long a claude told to stop has before its group is killed, as quit.
const FALL: std::time::Duration = std::time::Duration::from_secs(3);
/// How long an op waits for a claude that is just being stopped.
const FALLING_WAIT: std::time::Duration = std::time::Duration::from_secs(5);
/// How long a scheduled prompt (CronCreate) lives in Claude Code.
const CRON_MS: u64 = 7 * 24 * 3600 * 1000;
/// The names /model takes that stand for a model, or for two.
const MODEL_NAMES: [&str; 4] = ["opus", "sonnet", "haiku", "opusplan"];
/// Slack on a ScheduleWakeup's delay.
const WAKEUP_SLACK_MS: u64 = 60_000;

/// What sleeping needs to know, kept from the events as they pass.
#[derive(Default)]
pub(super) struct Nap {
    /// Since when claude is stopped (ms since the epoch).
    pub asleep: Option<u64>,
    /// claude was told to stop, and has not yet.
    pub falling: bool,
    /// Requests being served that need claude: none may fall asleep under.
    pub using: u32,
    /// The last thing the chat did (ms since the epoch).
    pub touched: u64,
    /// A turn is open by claude's own word: one Remote Control started
    /// never sets the relay's `running`.
    pub turn_open: bool,
    /// claude has replied in this session, so there is one to resume.
    pub kept: bool,
    /// The background tasks running, of every kind.
    pub background: u64,
    /// Scheduled prompts still set: the CronCreate call, its result (which
    /// names the job), and when it was made.
    pub crons: Vec<(String, String, u64)>,
    /// When the last ScheduleWakeup is due.
    pub wakeup: u64,
    /// The permission mode now, and the one plan mode was entered from.
    pub mode: Option<String>,
    pub before_plan: Option<String>,
    pub plan_exit: Option<String>,
    pub plan_enter: Option<String>,
    /// A model picked in this chat, the one claude last said it applies,
    /// and a pick it has not acknowledged.
    pub model: Option<String>,
    pub model_applied: Option<String>,
    /// The name it was picked by, until the next applied model: "opusplan"
    /// applies as one of its two models, and only the name brings back both.
    pub model_name: Option<String>,
    pub model_asked: Option<(String, String)>,
    /// An effort picked in this chat.
    pub effort: Option<String>,
    /// A level is known: from the command line, or an earlier event.
    pub effort_said: bool,
    /// Remote Control's name, and whether to turn it back on.
    pub remote_name: Option<String>,
    pub remote_back: bool,
}

pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

impl Nap {
    /// Keep what `b` says.
    pub fn note(&mut self, b: &Body) {
        let now = now_ms();
        match b {
            // The first lines of a turn, one Remote Control started too:
            // the chat is in use before claude's reply opens the turn.
            Body::Status { status: Some(_) } => self.touched = now,
            Body::Init { permission_mode, .. } => {
                self.touched = now;
                self.set_mode(permission_mode);
            }
            // An event comes only for a level other than the one known. With
            // none known it is what claude started with; else it is somebody's
            // change (/effort), after a wake too.
            Body::Effort { level } => {
                if self.effort_said || self.effort.is_some() {
                    self.effort = Some(level.clone());
                }
                self.effort_said = true;
            }
            Body::MessageStart { parent: None, .. } => {
                self.turn_open = true;
                self.touched = now;
            }
            Body::Text { parent: None, .. } => {
                self.kept = true;
                self.touched = now;
            }
            Body::ToolCall { id, name, input, parent, .. } => {
                if parent.is_none() {
                    self.turn_open = true;
                }
                self.touched = now;
                match name.as_str() {
                    "CronCreate" => self.crons.push((id.clone(), String::new(), now)),
                    "CronDelete" => {
                        let job = input.get("id").and_then(Value::as_str).unwrap_or("");
                        if !job.is_empty() {
                            self.crons.retain(|c| !c.1.contains(job));
                        }
                    }
                    "ScheduleWakeup" => {
                        let stop = input.get("stop").and_then(Value::as_bool) == Some(true);
                        let s = input.get("delaySeconds").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
                        self.wakeup = if stop { 0 } else { now + (s * 1000.0) as u64 + WAKEUP_SLACK_MS };
                    }
                    "EnterPlanMode" => self.plan_enter = Some(id.clone()),
                    "ExitPlanMode" => self.plan_exit = Some(id.clone()),
                    _ => {}
                }
            }
            Body::ToolResult { tool_use_id, content, is_error, .. } => {
                self.touched = now;
                if self.plan_enter.as_ref() == Some(tool_use_id) {
                    self.plan_enter = None;
                    if !is_error {
                        self.set_mode("plan");
                    }
                }
                if self.plan_exit.as_ref() == Some(tool_use_id) {
                    self.plan_exit = None;
                    // Out of plan mode, unless the answer already set one.
                    if !is_error && self.mode.as_deref() == Some("plan") {
                        self.mode = self.before_plan.take();
                    }
                }
                if *is_error {
                    self.crons.retain(|c| c.0 != *tool_use_id);
                } else if let Some(c) = self.crons.iter_mut().find(|c| c.0 == *tool_use_id) {
                    c.1 = content.clone();
                }
            }
            Body::Answered { answer: Some(a), .. } => {
                for u in a.get("updatedPermissions").and_then(Value::as_array).into_iter().flatten() {
                    if u.get("type").and_then(Value::as_str) == Some("setMode") {
                        self.set_mode(u.get("mode").and_then(Value::as_str).unwrap_or(""));
                    }
                }
            }
            Body::Sent { text, .. } => {
                self.touched = now;
                // A cleared chat has no session of its own until claude
                // replies in it; resuming would bring the old one back.
                if matches!(text.split_whitespace().next(), Some("/clear" | "/new" | "/reset")) {
                    self.kept = false;
                }
                // Only a name Claude Code knows: a typo changes nothing there.
                let mut words = text.split_whitespace();
                if words.next() == Some("/model") {
                    self.model_name = words.next().filter(|m| MODEL_NAMES.contains(&m.trim_end_matches("[1m]"))).map(str::to_string);
                }
            }
            Body::TurnEnd { .. } => {
                self.turn_open = false;
                self.touched = now;
            }
            Body::Background { count, .. } => {
                self.background = *count;
                self.touched = now;
            }
            _ => {}
        }
    }

    pub fn set_mode(&mut self, m: &str) {
        if m.is_empty() || self.mode.as_deref() == Some(m) {
            return;
        }
        let was = self.mode.replace(m.to_string());
        if m == "plan" {
            self.before_plan = was;
        }
    }

    /// The model a get_settings answer says claude applies, read once it is
    /// set up, after a pick and at each turn's end. One other than the last
    /// is somebody's change (/model). Not from Init: a turn's Init goes out
    /// before its /model runs, and names the model before it.
    pub fn applied_model(&mut self, line: &str) {
        let Some(m) = serde_json::from_str::<Value>(line).ok().and_then(|v| v.pointer("/response/response/applied/model")?.as_str().map(str::to_string)).filter(|m| !m.is_empty()) else { return };
        if let Some(name) = self.model_name.take() {
            self.model = Some(name);
        } else if self.model_applied.as_ref().is_some_and(|was| *was != m) {
            self.model = Some(m.clone());
        }
        self.model_applied = Some(m);
    }

    /// claude answered the control request `id`: the model it switched to,
    /// when that is what was asked.
    pub fn acked(&mut self, id: &str, ok: bool) -> Option<String> {
        if self.model_asked.as_ref().is_none_or(|(r, _)| r != id) {
            return None;
        }
        let (_, m) = self.model_asked.take()?;
        if !ok {
            return None;
        }
        self.model_name = Some(m.clone());
        self.model = Some(m.clone());
        Some(m)
    }
}

/// What starting claude again takes.
pub(super) struct Sleeper {
    pub argv: Vec<String>,
    pub cwd: Option<PathBuf>,
    /// The pane, in a workspace: its files' folder and its id. The marker
    /// goes there.
    pub pane: Option<(PathBuf, String)>,
    pub socket: PathBuf,
    /// ACP agents and --stdio relays never sleep.
    pub able: bool,
    pub stopping: Arc<std::sync::atomic::AtomicBool>,
    pub ended: Arc<(Mutex<Option<i32>>, Condvar)>,
    pub read_out: Box<dyn Fn(ChildStdout, Arc<Mutex<Child>>) + Send + Sync>,
    pub read_err: Box<dyn Fn(ChildStderr) + Send + Sync>,
}

impl Sleeper {
    fn stopped(&self) -> bool {
        self.stopping.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn mark(&self, on: bool) {
        if let Some((dir, p)) = &self.pane {
            crate::status::set_asleep(dir, p, on);
        }
    }
}

/// Start claude in its own process group, with its three pipes.
pub(super) fn spawn_claude(argv: &[String], cwd: Option<&Path>) -> Result<Child, String> {
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Its own process group: a hangup of the pane reaches the relay, which
    // stops claude itself (and knows it did), not claude behind its back.
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    if let Some(c) = cwd {
        cmd.current_dir(c);
    }
    // The relay blocks HUP, TERM and INT to take them on one thread
    // (run), and a child inherits the mask of the thread that starts it:
    // claude is started from a thread that has them unblocked, or a TERM
    // sent to it (quit, stop) never arrives. Not pre_exec, which would
    // trade posix_spawn for fork and exec (a claude that sometimes died
    // at once under load).
    std::thread::scope(|s| {
        s.spawn(|| {
            unsafe {
                let mut set: libc::sigset_t = std::mem::zeroed();
                libc::sigemptyset(&mut set);
                for sig in [libc::SIGHUP, libc::SIGTERM, libc::SIGINT] {
                    libc::sigaddset(&mut set, sig);
                }
                libc::pthread_sigmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut());
            }
            cmd.spawn()
        })
        .join()
        .unwrap_or_else(|_| Err(std::io::Error::other("the start thread panicked")))
    })
    .map_err(|e| format!("chat-relay: could not start {}: {e}", argv[0]))
}

/// `argv` resuming `session`, whatever session it named before.
pub(super) fn resuming(argv: &[String], session: &str) -> Vec<String> {
    let mut out = Vec::with_capacity(argv.len() + 2);
    let mut it = argv.iter().peekable();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--resume" | "-r" | "--session-id" => {
                // --resume's value is optional: a flag after it is not one.
                if it.peek().is_some_and(|n| !n.starts_with('-')) {
                    it.next();
                }
            }
            "--continue" | "-c" | "--fork-session" => {}
            x if x.starts_with("--resume=") || x.starts_with("--session-id=") => {}
            _ => out.push(a.clone()),
        }
    }
    out.push("--resume".into());
    out.push(session.into());
    out
}

/// The permission mode a status line says claude moved to by itself
/// (EnterPlanMode, a pick made through Remote Control).
pub(super) fn mode_said(line: &str) -> Option<String> {
    if !line.contains("\"permissionMode\"") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    let is = |k: &str, want: &str| v.get(k).and_then(Value::as_str) == Some(want);
    (is("type", "system") && is("subtype", "status")).then(|| v.get("permissionMode")?.as_str().map(str::to_string)).flatten()
}

/// The session claude would be resumed on.
fn session_of(st: &State, zz: &Sleeper) -> Option<String> {
    Some(st.session_id.clone()).filter(|s| !s.is_empty()).or_else(|| super::super::history::resumed_id(&zz.argv))
}

/// Why this chat may not sleep now, or None when it may.
fn needed(st: &State, zz: &Sleeper, after_ms: u64) -> Option<&'static str> {
    let (n, now) = (&st.nap, now_ms());
    if !zz.able {
        return Some("this chat's agent cannot be stopped and resumed");
    }
    if n.asleep.is_some() || n.falling {
        return Some("already asleep");
    }
    if st.quit || zz.stopped() {
        return Some("the chat is closing");
    }
    if st.running || n.turn_open || st.turns.settling || !st.streaming.is_empty() {
        return Some("a turn is running");
    }
    if !st.pending.is_empty() {
        return Some("a request waits for an answer");
    }
    if !st.queue.is_empty() || st.turns.steer_waits() {
        return Some("a message is queued");
    }
    if n.background > 0 || st.turns.background_open().is_some() {
        return Some("a background task is running");
    }
    if n.wakeup > now || n.crons.iter().any(|c| c.2 + CRON_MS > now) {
        return Some("a scheduled prompt is set");
    }
    if n.using > 0 || st.remote_asked.is_some() || st.mode_asked.is_some() || n.model_asked.is_some() || st.turns.effort_asked.is_some() {
        return Some("a request is on its way to claude");
    }
    if now.saturating_sub(n.touched) < after_ms {
        return Some("it was used too recently");
    }
    let session = session_of(st, zz);
    let on_disk = || session.as_deref().is_some_and(|s| super::super::history::on_disk(s, zz.cwd.as_deref()));
    // Outside a workspace (tests) there is no transcript to look for.
    if !n.kept || session.is_none() || (zz.pane.is_some() && !on_disk()) {
        return Some("it has no session to come back to yet");
    }
    None
}

/// The sleep op: stop claude, keeping the relay, unless something needs it.
/// Answers at once; the `sleep` event says when claude is gone.
pub(super) fn fall(state: &Arc<Mutex<State>>, zz: &Sleeper, after_ms: u64, log: &dyn Fn(&str)) -> Result<(), String> {
    let mut st = state.lock().unwrap();
    if st.ended {
        return Err("claude has exited".into());
    }
    if let Some(why) = needed(&st, zz, after_ms) {
        return Err(format!("not asleep: {why}"));
    }
    st.nap.falling = true;
    // Before the TERM: claude's SessionEnd hook looks for it.
    zz.mark(true);
    let pid = st.pid;
    debug_assert!(pid > 1, "an awake chat has a claude");
    drop(st);
    log(&format!("{} chat-relay: quiet for a while; stopping claude until the next message", clock()));
    let state = state.clone();
    std::thread::spawn(move || {
        unsafe { libc::kill(-pid, libc::SIGTERM) };
        let end = std::time::Instant::now() + FALL;
        while state.lock().unwrap().nap.falling {
            if std::time::Instant::now() >= end {
                unsafe { libc::kill(-pid, libc::SIGKILL) };
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    });
    Ok(())
}

/// claude has gone (its reader saw the end): true when it was told to sleep,
/// and the chat now does. Called under the lock.
pub(super) fn fell(st: &mut State, stopping: bool, log: &dyn Fn(&str)) -> bool {
    if !std::mem::take(&mut st.nap.falling) || st.quit || stopping {
        return false;
    }
    let at = now_ms();
    st.nap.asleep = Some(at);
    st.pid = 0;
    st.sent_requests.clear();
    st.turns.steers.clear();
    let mut gone = Vec::new();
    // What only a running claude can draw or answer goes with it.
    if std::mem::take(&mut st.band).tree.is_some() {
        gone.push(Body::Band { tree: None });
    }
    let lines: Vec<String> = st.status_lines.iter().filter(|x| !x.1 .1.is_empty()).map(|x| x.0.clone()).collect();
    gone.extend(lines.into_iter().map(|plugin| Body::StatusLine { plugin, text: None }));
    st.nap.remote_back = matches!(st.remote.state.as_str(), "connecting" | "ready" | "connected");
    if st.nap.remote_back {
        gone.push(Body::Remote { state: "off".into(), url: None, detail: None });
    }
    gone.push(Body::Sleep { asleep: true, at });
    for b in gone {
        let e = st.stamp(b);
        if let Some(l) = log_line(&e) {
            log(&l);
        }
    }
    // A pane file still saying working (a turn's end its hook missed) would
    // say so for as long as the chat sleeps.
    if let Some(c) = &st.crew {
        if crate::status::read(&c.panes, &c.pane).is_some_and(|p| p.state == "working") {
            c.tell(&st.session_id, "idle", "asleep");
        }
    }
    true
}

/// Start claude again if it sleeps, on the session it had. Ok when it runs
/// (or did all along). A claude that cannot start leaves the chat asleep.
pub(super) fn wake(state: &Arc<Mutex<State>>, stdin: &Mutex<ChildStdin>, zz: &Sleeper, log: &dyn Fn(&str)) -> Result<(), String> {
    let end = std::time::Instant::now() + FALLING_WAIT;
    let mut st = loop {
        let st = state.lock().unwrap();
        if !st.nap.falling || st.ended {
            break st;
        }
        if std::time::Instant::now() >= end {
            return Err("the chat is just falling asleep: try again in a moment".into());
        }
        drop(st);
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    if st.nap.asleep.is_none() || st.ended {
        return Ok(());
    }
    if st.quit || zz.stopped() {
        return Err("the chat is closing".into());
    }
    let session = session_of(&st, zz).ok_or("the chat has no session to resume")?;
    let mut child = spawn_claude(&resuming(&zz.argv, &session), zz.cwd.as_deref())?;
    // A hangup or kill that reached the start thread was only noted: send it
    // on to the thread that waits for one (run), which stops the relay.
    let sig = EARLY_SIGNAL.swap(0, std::sync::atomic::Ordering::SeqCst);
    if sig != 0 {
        unsafe { libc::kill(std::process::id() as i32, sig) };
    }
    let (out, err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    *stdin.lock().unwrap_or_else(|e| e.into_inner()) = child.stdin.take().unwrap();
    st.pid = child.id() as i32;
    let at = now_ms();
    st.nap.asleep = None;
    st.nap.touched = at;
    zz.mark(false);
    let e = st.stamp(Body::Sleep { asleep: false, at });
    if let Some(l) = log_line(&e) {
        log(&l);
    }

    // As it was left: claude reads these in order, before any message.
    let mut asks = vec![("initialize", json!({"subtype": "initialize"}))];
    if let Some(m) = st.nap.mode.clone() {
        asks.push(("set_permission_mode", json!({"subtype": "set_permission_mode", "mode": m})));
    }
    if let Some(m) = st.nap.model.clone() {
        asks.push(("set_model", json!({"subtype": "set_model", "model": m})));
    }
    if let Some(r) = st.nap.effort.clone().and_then(|l| super::super::turns::effort_request(&l).ok()) {
        asks.push(("apply_flag_settings", r));
    }
    if std::mem::take(&mut st.nap.remote_back) {
        let mut r = json!({"subtype": "remote_control", "enabled": true});
        if let Some(n) = &st.nap.remote_name {
            r["name"] = json!(n);
        }
        asks.push(("remote_control", r));
    }
    for (what, request) in asks {
        let id = uuid();
        if let Err(e) = write_claude(stdin, &json!({"type": "control_request", "request_id": id, "request": request})) {
            // It is gone already: its reader says so and ends the relay.
            log(&format!("{} {what} not sent: {e}", clock()));
            break;
        }
        match what {
            "set_permission_mode" => st.mode_asked = Some((id.clone(), st.nap.mode.clone().unwrap_or_default())),
            "remote_control" => {
                st.remote_asked = Some((id.clone(), true));
                st.stamp(Body::Remote { state: "connecting".into(), url: None, detail: None });
            }
            _ => {}
        }
        st.sent_requests.insert(id, what.into());
    }
    (zz.read_err)(err);
    (zz.read_out)(out, Arc::new(Mutex::new(child)));
    Ok(())
}

/// End a relay whose claude sleeps (quit, a hangup): there is no exit to
/// wait for. False when claude runs, and its own exit ends the relay.
pub(super) fn close(state: &Mutex<State>, zz: &Sleeper, log: &dyn Fn(&str)) -> bool {
    {
        let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
        if st.nap.asleep.is_none() || st.ended {
            return false;
        }
        st.ended = true;
        for c in st.clients.drain(..) {
            let _ = c.conn.shutdown(std::net::Shutdown::Both);
        }
    }
    log(&format!("{} chat-relay: closing a chat that was asleep", clock()));
    zz.mark(false);
    // No SessionEnd hook runs for it: the pane says ended from here.
    if let Some((dir, p)) = &zz.pane {
        if let Some(f) = crate::status::read(dir, p) {
            crate::status::end_stale(dir, p, f.at);
        }
    }
    let _ = std::fs::remove_file(&zz.socket);
    let (m, cv) = &*zz.ended;
    *m.lock().unwrap() = Some(0);
    cv.notify_all();
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_woken_claude_resumes_the_last_session_whatever_the_line_named() {
        let a = |s: &str| s.split_whitespace().map(str::to_string).collect::<Vec<_>>();
        for line in ["claude -p --verbose", "claude -p --resume old --verbose", "claude -p -r old --verbose", "claude --resume=old -p --verbose",
            "claude --continue -p --verbose", "claude --resume old --fork-session -p --verbose", "claude --session-id s1 -p --verbose", "claude --resume -p --verbose"] {
            assert_eq!(resuming(&a(line), "now"), a("claude -p --verbose --resume now"), "{line}");
        }
    }

    fn call(name: &str, input: Value) -> Body {
        Body::ToolCall { id: "t1".into(), name: name.into(), input, message_id: "m".into(), parent: None }
    }
    fn result(content: &str) -> Body {
        Body::ToolResult { tool_use_id: "t1".into(), content: content.into(), is_error: false, parent: None }
    }

    #[test]
    fn scheduled_prompts_are_counted_until_they_are_deleted() {
        let mut n = Nap::default();
        n.note(&call("CronCreate", json!({"cron": "0 9 * * *"})));
        n.note(&result("Scheduled job ab12cd34"));
        assert_eq!(n.crons.len(), 1);
        n.note(&call("CronDelete", json!({"id": "other"})));
        assert_eq!(n.crons.len(), 1);
        n.note(&call("CronDelete", json!({"id": "ab12cd34"})));
        assert!(n.crons.is_empty());
        n.note(&call("ScheduleWakeup", json!({"delaySeconds": 1200})));
        assert!(n.wakeup > now_ms() + 1_200_000);
        n.note(&call("ScheduleWakeup", json!({"stop": true})));
        assert_eq!(n.wakeup, 0);
    }

    #[test]
    fn a_cleared_chat_has_nothing_to_resume_until_claude_replies() {
        let mut n = Nap::default();
        let reply = Body::Text { message_id: "m".into(), index: 0, text: "hi".into(), parent: None };
        n.note(&reply);
        assert!(n.kept);
        n.note(&Body::Sent { id: "m1".into(), text: "/clear".into(), sender: None, images: vec![], steer: false });
        assert!(!n.kept, "resuming would bring the cleared conversation back");
        n.note(&reply);
        n.note(&Body::Sent { id: "m2".into(), text: "/new".into(), sender: None, images: vec![], steer: false });
        assert!(!n.kept, "by its other names too");
        n.note(&reply);
        assert!(n.kept);
    }

    #[test]
    fn a_change_typed_in_the_chat_wins_over_an_earlier_pick() {
        let applied = |m: &str| json!({"type": "control_response", "response": {"subtype": "success", "request_id": "r", "response": {"applied": {"model": m, "effort": "low"}}}}).to_string();
        let mut n = Nap::default();
        n.applied_model(&applied("claude-haiku-5-5"));
        n.note(&Body::Effort { level: "medium".into() });
        assert_eq!((&n.model, &n.effort), (&None, &None), "what it started with is not a pick");
        n.model_asked = Some(("r".into(), "opus[1m]".into()));
        n.acked("r", true);
        n.effort = Some("high".into());
        assert_eq!(n.model.as_deref(), Some("opus[1m]"));
        n.applied_model(&applied("claude-opus-5-6[1m]"));
        // /model and /effort, the last things typed before it sleeps.
        n.applied_model(&applied("claude-sonnet-5-6"));
        n.note(&Body::Effort { level: "low".into() });
        assert_eq!((n.model.as_deref(), n.effort.as_deref()), (Some("claude-sonnet-5-6"), Some("low")));
        // A name typed is kept as typed, when what it applies is no news.
        let typed = |t: &str| Body::Sent { id: "m".into(), text: t.into(), sender: None, images: vec![], steer: false };
        n.note(&typed("/model opusplan"));
        n.applied_model(&applied("claude-sonnet-5-6"));
        assert_eq!(n.model.as_deref(), Some("opusplan"));
        n.note(&typed("/model sonet"));
        n.applied_model(&applied("claude-sonnet-5-6"));
        assert_eq!(n.model.as_deref(), Some("opusplan"), "a typo changes nothing");
        n.note(&typed("/model claude-sonnet-5-6"));
        n.applied_model(&applied("claude-haiku-5-5"));
        n.applied_model(&applied("claude-sonnet-5-6"));
        n.applied_model("{}");
        assert_eq!(n.model.as_deref(), Some("claude-sonnet-5-6"), "an answer without one changes nothing");
        // With a level on the command line, the first event is a change.
        let mut given = Nap { effort_said: true, ..Nap::default() };
        given.note(&Body::Effort { level: "max".into() });
        assert_eq!(given.effort.as_deref(), Some("max"));
    }

    #[test]
    fn a_mode_claude_moved_to_by_itself_is_read_from_its_status_line() {
        assert_eq!(mode_said(r#"{"type":"system","subtype":"status","status":null,"permissionMode":"plan"}"#).as_deref(), Some("plan"));
        assert_eq!(mode_said(r#"{"type":"system","subtype":"status","status":"requesting"}"#), None);
        assert_eq!(mode_said(r#"{"type":"user","text":"\"permissionMode\""}"#), None);
    }

    #[test]
    fn a_turn_s_first_lines_count_as_use() {
        let mut n = Nap::default();
        n.note(&Body::Status { status: None });
        assert_eq!(n.touched, 0, "idle is no use");
        n.note(&Body::Status { status: Some("requesting".into()) });
        assert!(n.touched > 0);
    }

    #[test]
    fn an_approved_plan_goes_back_to_the_mode_before_it() {
        let mut n = Nap::default();
        n.set_mode("auto");
        n.note(&call("EnterPlanMode", json!({})));
        n.note(&result("ok"));
        assert_eq!(n.mode.as_deref(), Some("plan"));
        n.note(&call("ExitPlanMode", json!({})));
        n.note(&result("approved"));
        assert_eq!(n.mode.as_deref(), Some("auto"));
    }
}
