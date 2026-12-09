//! Row actions: what a click on the board does (crew-board-intent act()).
//!
//! A click names a row id and a verb; the row comes from the collector's
//! snapshot (board-targets.json), never from the URL. Nothing here deletes
//! without asking: reclaim is left to the regatta app's wizard, and archive
//! runs the plan guard first.

use std::collections::HashSet;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Map, Value};

use crate::plans::{plan_page, uuid_ok};
use crate::server::{crew_file, current, log, quote};

pub const ACTIONS: [&str; 26] = [
    "jump", "pane", "row", "diff", "pr", "issue", "jira", "checks", "plan", "take the check",
    "review", "code", "reclaim", "archive", "sync", "go", "close plan", "ask",
    "sandbox-up", "sandbox-down", "wake", "prs", "agent", "run", "runs", "adapter",
];

/// The notice row a Create adapter click names: by its task type, or by
/// the adapter that failed.
pub fn notice_of(row: &Map<String, Value>, key: &str) -> Option<Value> {
    if key.is_empty() {
        return None;
    }
    row.get("agentNotices").and_then(Value::as_array)?.iter().find(|n| {
        n.get("taskType").and_then(Value::as_str).or_else(|| n.get("adapter").and_then(Value::as_str)) == Some(key)
    }).cloned()
}

fn notice_from(n: &Value) -> crew_core::runs::Notice {
    let s = |k: &str| n.get(k).and_then(Value::as_str).map(str::to_string);
    crew_core::runs::Notice {
        kind: s("kind").unwrap_or_else(|| "missing".into()),
        adapter: s("adapter"),
        task_type: s("taskType"),
        count: n.get("count").and_then(Value::as_u64).unwrap_or(0) as usize,
        why: s("why").unwrap_or_default(),
    }
}

/// A sub-agent or run row's page, when the row lists it: /agent/<session>/<id>
/// for a lone agent, /run/<session>/<id> for a run of many. Only a row the
/// card itself carries is opened, never an id the request made up.
pub fn agent_path(row: &Map<String, Value>, action: &str, id: &str) -> Option<String> {
    let e = row.get("agents").and_then(Value::as_array)?.iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(id) && !id.is_empty())?;
    let session = e.get("session").and_then(Value::as_str).unwrap_or("");
    let plain = |x: &str| !x.is_empty() && x.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if !plain(session) || !plain(id) || id.starts_with('.') {
        return None;
    }
    let kind = e.get("kind").and_then(Value::as_str).unwrap_or("agent");
    let want = if kind == "workflow" { "run" } else { "agent" };
    // A lone agent's page is its agent's id, when the adapter gave one apart.
    let page = e.get("agent").and_then(Value::as_str).filter(|a| plain(a) && !a.starts_with('.')).unwrap_or(id);
    (action == want).then(|| format!("/{want}/{session}/{page}"))
}

/// A card's session page, /runs/<session>, when the card lists that session
/// among its rows' (agentSessions).
pub fn runs_path(row: &Map<String, Value>, session: &str) -> Option<String> {
    let listed = row.get("agentSessions").and_then(Value::as_array)?.iter()
        .any(|e| e.get("session").and_then(Value::as_str) == Some(session));
    (listed && crate::runs_page::session_id(session)).then(|| format!("/runs/{session}"))
}

/// Run a child to completion within `timeout`: Some((code, stdout, stderr)),
/// or None when it could not start or ran out of time (then killed).
pub fn spawn_wait(mut cmd: Command, timeout: Duration) -> Option<(i32, String, String)> {
    use std::io::Read;
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let mut out = child.stdout.take()?;
    let mut err = child.stderr.take()?;
    let ro = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = out.read_to_end(&mut b);
        b
    });
    let re = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = err.read_to_end(&mut b);
        b
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Ok(Some(st)) = child.try_wait() {
            break st;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let o = String::from_utf8_lossy(&ro.join().ok()?).into_owned();
    let e = String::from_utf8_lossy(&re.join().ok()?).into_owned();
    Some((status.code().unwrap_or(-1), o, e))
}

/// The Python's `run(argv, cwd)`: fire a command, no shell, 20s, a failure logged.
pub fn run_ok(program: &str, args: &[&str], cwd: Option<&str>) -> bool {
    // Under seamux-bridge nothing opens on the person's desktop.
    if crew_core::focus::desktop_off() && matches!(program, "open" | "/usr/bin/open" | "code" | "pbcopy" | "osascript") {
        log(&format!("refused {program}: the desktop is off (SEAMUX_NO_DESKTOP)"));
        return false;
    }
    let mut cmd = Command::new(program);
    cmd.args(args);
    if let Some(c) = cwd.filter(|c| !c.is_empty()) {
        cmd.current_dir(c);
    }
    match spawn_wait(cmd, Duration::from_secs(20)) {
        Some((0, _, _)) => true,
        Some((rc, _, err)) => {
            log(&format!("FAIL {:?} rc={rc} {}", args.iter().take(3).collect::<Vec<_>>(),
                         err.trim().chars().take(160).collect::<String>()));
            false
        }
        None => {
            log(&format!("FAIL {:?} did not run or timed out", args.iter().take(3).collect::<Vec<_>>()));
            false
        }
    }
}

/// The collector's click table.
pub fn targets() -> Map<String, Value> {
    std::fs::read_to_string(crate::state::targets_file())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// Show a URL in the default browser: outside the app there is no Dock to
/// hold it. `keep` named the tab it once went to.
fn dock_tab(_keep: &str, url: &str) -> (bool, String) {
    match crate::companion::open_in_browser(url) {
        Ok(_) => (true, url.to_string()),
        Err(e) => (false, e),
    }
}

/// A plan in the Dock, served over this server's origin, in its own tab.
pub fn open_plan(slug: &str, port: u16) -> (bool, String) {
    dock_tab(slug, &format!("http://127.0.0.1:{port}/plan/{slug}"))
}

/// A plan beside its workspace's chat, in the companion, when the row names
/// the workspace; the Dock otherwise (a row with no workspace).
pub fn open_plan_in(slug: &str, port: u16, wsid: &str) -> (bool, String) {
    if !crate::plans::uuid_ok(wsid) {
        return open_plan(slug, port);
    }
    match crate::companion::open(&format!("http://127.0.0.1:{port}/plan/{slug}"), &format!("plan-{slug}"), wsid, "", true) {
        Ok(sid) => (true, format!("focused {sid}")),
        Err(e) => (false, e),
    }
}

/// An ask in the Dock: one tab per workspace, navigated in place.
pub fn open_ask(ask_id: &str, port: u16, wsid: &str) -> (bool, String) {
    let key = format!("ask-{}", if wsid.is_empty() { "any" } else { wsid });
    dock_tab(&key, &format!("http://127.0.0.1:{port}/ask/{ask_id}"))
}

/// (node, lookout.mjs) from the pointer lookout's setup wrote, or None.
pub fn lookout_engine() -> Option<(String, String)> {
    let ptr = crew_core::py::home().join(".claude").join("lookout").join("engine.json");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(ptr).ok()?).ok()?;
    let root = v.get("root").and_then(Value::as_str).unwrap_or("");
    let engine = Path::new(root).join("lookout.mjs");
    let node = node()?;
    engine.is_file().then(|| (node, engine.to_string_lossy().into_owned()))
}

/// node from PATH, else where Homebrew puts it: a server started by launchd
/// or the app has a PATH without either.
pub fn node() -> Option<String> {
    which("node").or_else(|| {
        ["/opt/homebrew/bin/node", "/usr/local/bin/node"].iter().find(|c| Path::new(c).exists()).map(|c| c.to_string())
    })
}

pub fn which(name: &str) -> Option<String> {
    use std::os::unix::fs::PermissionsExt;
    std::env::var("PATH").ok()?.split(':').filter(|d| !d.is_empty()).map(|d| Path::new(d).join(name)).find(|p| {
        p.metadata().map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
    }).map(|p| p.to_string_lossy().into_owned())
}

static DIFF_BUSY: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// The diff chip: this branch against its base as lookout's review beside the
/// row's terminal. One build per worktree at a time; a second press says so.
pub fn lookout_diff(cwd: &str, wsid: &str) -> (bool, String) {
    match lookout_open(cwd, wsid, false, &[]) {
        Ok(_) => (true, format!("lookout {cwd}")),
        Err(Busy) => (true, format!("lookout already opening {cwd}")),
        Err(Failed(why)) => (false, why),
    }
}

/// A review of `cwd`'s branch for workspace `wsid`, its id from lookout open
/// --json. The regatta app calls it for the board's diff chip on tmux, then
/// opens /review/<id> in the Dock's side column (plan board-tmux-chips).
pub fn lookout_review(cwd: &str, wsid: &str) -> Result<String, String> {
    match lookout_open(cwd, wsid, true, &[]) {
        Ok(out) => review_id(&out).ok_or_else(|| "lookout did not name the review it made".to_string()),
        Err(Busy) => Err("a review of this folder is already being made".into()),
        Err(Failed(why)) => Err(why),
    }
}

/// A review of the commits `base`..`head` in `cwd` (a chat turn's snapshots,
/// or a scope the chat's diff card picked), titled `title`: its id, for the
/// app to open as /review/<id> (plan chat-t3).
pub fn lookout_review_range(cwd: &str, wsid: &str, base: &str, head: &str, title: &str) -> Result<String, String> {
    let hex = |s: &str| (7..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit());
    if !hex(base) || !hex(head) {
        return Err("a range is two commit ids".into());
    }
    let range = format!("{base}..{head}");
    let title: String = title.chars().filter(|c| !c.is_control()).take(120).collect();
    let mut extra = vec!["--range".to_string(), range];
    if !title.trim().is_empty() {
        extra.extend(["--title".to_string(), title]);
    }
    match lookout_open(cwd, wsid, true, &extra) {
        Ok(out) => review_id(&out).ok_or_else(|| "lookout did not name the review it made".to_string()),
        Err(Busy) => Err("a review of this folder is already being made".into()),
        Err(Failed(why)) => Err(why),
    }
}

/// The review id in lookout open --json's output.
fn review_id(out: &str) -> Option<String> {
    let v: Value = serde_json::from_str(out.trim()).ok()?;
    v.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

enum OpenErr {
    Busy,
    Failed(String),
}
use OpenErr::{Busy, Failed};

/// lookout open for `cwd`, one at a time per folder; its stdout on success.
fn lookout_open(cwd: &str, wsid: &str, json: bool, extra: &[String]) -> Result<String, OpenErr> {
    let Some((node, engine)) = lookout_engine() else { return Err(Failed("lookout is not installed".into())) };
    {
        let mut busy = DIFF_BUSY.lock().unwrap_or_else(|p| p.into_inner());
        let set = busy.get_or_insert_with(HashSet::new);
        if set.contains(cwd) {
            return Err(Busy);
        }
        set.insert(cwd.to_string());
    }
    let res = lookout_diff_run(&node, &engine, cwd, wsid, json, extra);
    DIFF_BUSY.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashSet::new).remove(cwd);
    res
}

fn lookout_diff_run(node: &str, engine: &str, cwd: &str, wsid: &str, json: bool, extra: &[String]) -> Result<String, OpenErr> {
    let mut cmd = Command::new(node);
    cmd.args([engine, "open", "--view-only", "--at", cwd]).args(extra).current_dir(cwd).env_remove("CMUX_WORKSPACE_ID").env_remove("SEAMUX_WORKSPACE_ID");
    if json {
        // The caller shows the page itself (the app's Dock): lookout only
        // makes and stores the review, and names it.
        cmd.arg("--json");
    }
    // On the seamux host lookout opens nothing and starts no server of its
    // own: the app's Dock lists the workspace's reviews. The board's server
    // has no pane, so without this lookout would take the terminal host and
    // serve the page itself.
    cmd.env("SEAMUX_HOST", "seamux");
    if !wsid.is_empty() {
        cmd.env("SEAMUX_WORKSPACE_ID", wsid);
    }
    match spawn_wait(cmd, Duration::from_secs(90)) {
        None => {
            log(&format!("FAIL lookout diff {cwd}: did not run or timed out"));
            Err(Failed("lookout did not run".into()))
        }
        Some((0, out, _)) => Ok(out),
        Some((_, out, err)) => {
            let why = if err.trim().is_empty() { out } else { err };
            let tail: String = why.trim().chars().rev().take(160).collect::<Vec<_>>().into_iter().rev().collect();
            log(&format!("FAIL lookout diff {cwd}: {tail}"));
            Err(Failed("lookout refused it".into()))
        }
    }
}

fn s(row: &Map<String, Value>, k: &str) -> String {
    match row.get(k) {
        Some(Value::String(s)) => s.clone(),
        Some(v) if crate::pyval::truthy(v) => crate::pyval::py_str(v),
        _ => String::new(),
    }
}

fn integrations_jira_site() -> String {
    let v: Value = std::fs::read_to_string(crew_file("integrations.json")).ok()
        .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let j = v.get("jira").cloned().unwrap_or(Value::Null);
    if crate::pyval::truthy(j.get("enabled").unwrap_or(&Value::Null)) {
        crate::pyval::str_or_empty(j.get("site").unwrap_or(&Value::Null))
    } else {
        String::new()
    }
}

fn jira_key_ok(k: &str) -> bool {
    let mut parts = k.splitn(2, '-');
    let (a, b) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let mut ac = a.chars();
    matches!(ac.next(), Some(c) if c.is_ascii_uppercase())
        && a.len() >= 2
        && ac.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && !b.is_empty()
        && b.chars().all(|c| c.is_ascii_digit())
}

/// The verbs that need no row: sync runs crew-sync here, and reclaim says
/// where it is done. None for every other verb.
fn on_tmux(action: &str) -> Option<(bool, String)> {
    match action {
        "sync" => Some((spawn_seamux(&["crew-sync"]), "sync".into())),
        // Reclaim asks y/N first: the app's own board does it in its wizard.
        "reclaim" => Some((false, "reclaim from the regatta app's board: its wizard shows what would go and asks first".into())),
        _ => None,
    }
}

/// A crew script's argv for a row, as triage builds it: `<script> [verb] <cwd>`
/// when the row has a worktree, else `<script> --workspace <id> [verb]`.
fn tool_args(script: &str, cwd: &str, wsid: &str, verb: &[&str]) -> Option<Vec<String>> {
    let bin = crew_file(script).to_string_lossy().into_owned();
    if !cwd.is_empty() && Path::new(cwd).is_dir() {
        Some(std::iter::once(bin).chain(verb.iter().map(|v| v.to_string())).chain(std::iter::once(cwd.to_string())).collect())
    } else if uuid_ok(wsid) {
        Some([bin, "--workspace".into(), wsid.to_string()].into_iter().chain(verb.iter().map(|v| v.to_string())).collect())
    } else {
        None
    }
}

/// Run `argv` detached from the server, as triage's fire does, and log it.
fn spawn_detached(argv: &[String]) -> bool {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // SAFETY: setsid is async-signal-safe and touches only the child.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let shown = argv.iter().take(3).cloned().collect::<Vec<_>>().join(" ");
    match cmd.spawn() {
        Ok(mut child) => {
            log(&format!("OK   fire {shown}"));
            // The server lives for days: reap the child so it leaves no zombie.
            std::thread::spawn(move || child.wait());
            true
        }
        Err(e) => {
            log(&format!("FAIL fire {shown}: {e}"));
            false
        }
    }
}

/// The archive chip: the plan guard first (a chip never passes the override), then the
/// guarded archive. Its refusal is the reply.
fn archive_here(wsid: &str) -> (bool, String) {
    use crew_core::workspaces as w;
    let Some(live) = w::live_workspaces() else { return (false, "the regatta app's tmux did not list its workspaces".into()) };
    let Some(found) = w::find_live(wsid, Some(&live)) else {
        if w::load_archive().values().any(|r| r.get("workspace_id").and_then(Value::as_str) == Some(wsid)) {
            return (true, "already archived".into());
        }
        return (false, "that workspace is no longer open".into());
    };
    let name = if found.title.is_empty() { found.r#ref.clone() } else { found.title.clone() };
    let (ok, why) = w::guard(&found.cwd, &name, false);
    if !ok {
        return (false, why);
    }
    w::archive_with(wsid, Some(&live), None, w::Guard::Asked)
}

/// What a jump, row or pane click asks the app to show: the row's
/// workspace, and for a pane chip the pane, which must be one the row
/// lists. None for every other verb.
fn focus_target(action: &str, row: &Map<String, Value>, extra: &str) -> Option<Result<(String, Option<String>), String>> {
    let wsid = s(row, "id");
    let ws = || if uuid_ok(&wsid) { Ok(wsid.clone()) } else { Err("no workspace id to show".to_string()) };
    match action {
        "jump" | "row" => Some(ws().map(|w| (w, None))),
        "pane" => {
            let listed = row.get("panes").and_then(Value::as_array).into_iter().flatten()
                .any(|p| p.get("surface").and_then(Value::as_str) == Some(extra));
            if extra.is_empty() || !listed {
                return Some(Err("that pane is not this row's".into()));
            }
            Some(ws().map(|w| (w, Some(extra.to_string()))))
        }
        _ => None,
    }
}

/// A person's go for increment `n` of `slug`, run in the row's workspace.
fn go_args(script: &str, slug: &str, n: &str) -> Vec<String> {
    [script, "go", slug, n, "--by", "human"].iter().map(|a| a.to_string()).collect()
}

fn run_go(node: &str, script: &str, slug: &str, n: &str, cwd: &str) -> bool {
    let args = go_args(script, slug, n);
    run_ok(node, &args.iter().map(String::as_str).collect::<Vec<_>>(), Some(cwd))
}

/// `seamux <tool> args…` in a session of its own, not waited on (crew-sync
/// after a go).
fn spawn_seamux(args: &[&str]) -> bool {
    use std::os::unix::process::CommandExt;
    let Some(exe) = crew_core::upgrade::exe() else { return false };
    let mut cmd = Command::new(exe);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // SAFETY: setsid is async-signal-safe and touches only the child.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    match cmd.spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            true
        }
        Err(e) => {
            log(&format!("FAIL seamux {} {e}", args.join(" ")));
            false
        }
    }
}

/// Board actions that open something on the person's desktop (a link, a
/// pane through a focus link, VS Code): refused while the desktop is off.
pub const DESKTOP_ACTIONS: [&str; 7] = ["jump", "pane", "pr", "issue", "jira", "checks", "code"];

pub fn act(action: &str, row: &Map<String, Value>, extra: &str) -> (bool, String) {
    if crew_core::focus::desktop_off() && DESKTOP_ACTIONS.contains(&action) {
        return (false, format!("{action} opens something on the desktop, which is off here"));
    }
    let r = s(row, "ref");
    let wsid = s(row, "id");
    let cwd = s(row, "cwd");
    let pr_url = s(row, "pr_url");
    let mut slug = s(row, "slug");
    let title = s(row, "name");
    if let Some(target) = focus_target(action, row, extra) {
        // The board in a plain browser: the app shows the pane (ADR 0086).
        return match target {
            Ok((ws, pane)) if crew_core::focus::url(&ws, pane.as_deref()).is_none() => (false, format!("not a pane the app can show: {ws} {}", pane.unwrap_or_default())),
            Ok((ws, pane)) if crew_core::focus::open(&ws, pane.as_deref()) => (true, format!("focus {ws}")),
            Ok(_) => (false, "macOS did not open the seamux:// link: is the regatta app installed (./install.sh --app)?".into()),
            Err(why) => (false, why),
        };
    }
    if let Some(done) = on_tmux(action) {
        return done;
    }

    match action {
        "diff" => {
            if cwd.is_empty() || !Path::new(&cwd).is_dir() {
                return (false, "no worktree for this row".into());
            }
            let sel = if uuid_ok(&wsid) { wsid.clone() } else { r.clone() };
            let (ok, why) = lookout_diff(&cwd, &sel);
            // lookout's page is in the app's Dock. Framed by the app, the chip
            // never comes here (the app runs it and opens the review); from a
            // browser, say where it is.
            (ok, if ok { "review made: the regatta app's Dock lists it beside this workspace's terminal".into() } else { why })
        }
        "pr" => {
            if pr_url.is_empty() {
                return (false, "no PR on this row".into());
            }
            (run_ok("open", &[&pr_url], None), pr_url)
        }
        "issue" => {
            let u = s(row, "issue_url");
            if u.is_empty() {
                return (false, "no linked issue on this row".into());
            }
            (run_ok("open", &[&u], None), u)
        }
        "jira" => {
            let key = extra.trim();
            if !jira_key_ok(key) {
                return (false, "not a ticket key".into());
            }
            let site = integrations_jira_site();
            if site.is_empty() {
                return (false, "no Jira site configured".into());
            }
            let base = if site.starts_with("http") { site } else { format!("https://{site}") };
            let url = format!("{}/browse/{key}", base.trim_end_matches('/'));
            (run_ok("open", &[&url], None), url)
        }
        "checks" => {
            if pr_url.is_empty() {
                return (false, "no PR on this row".into());
            }
            let u = format!("{pr_url}/checks");
            (run_ok("open", &[&u], None), u)
        }
        "plan" | "take the check" | "review" => {
            if slug.is_empty() {
                slug = extra.trim().to_string();
            }
            if slug.is_empty() {
                return (false, "no plan on this row".into());
            }
            if plan_page(&slug).is_none() {
                return (false, format!("no plan page for {slug}"));
            }
            match current() {
                Some((port, _)) => open_plan_in(&slug, port, &wsid),
                None => (false, "intent server not answering".into()),
            }
        }
        // A sub-agent or run row: its page beside the workspace, as a plan's is.
        "agent" | "run" => {
            let Some(path) = agent_path(row, action, extra.trim()) else {
                return (false, format!("that {action} is not this row's"));
            };
            let Some((port, _)) = current() else { return (false, "intent server not answering".into()) };
            let url = format!("http://127.0.0.1:{port}{path}");
            if uuid_ok(&wsid) {
                match crate::companion::open(&url, &format!("{action}-{}", extra.trim()), &wsid, "", true) {
                    Ok(sid) => (true, format!("focused {sid}")),
                    Err(e) => (false, e),
                }
            } else {
                (run_ok("open", &[&url], None), url)
            }
        }
        // A card's "all agents" or "+N more": its session's page, the same way.
        "runs" => {
            let Some(path) = runs_path(row, extra.trim()) else {
                return (false, "that session is not this row's".into());
            };
            let Some((port, _)) = current() else { return (false, "intent server not answering".into()) };
            let url = format!("http://127.0.0.1:{port}{path}");
            if uuid_ok(&wsid) {
                match crate::companion::open(&url, &format!("runs-{}", extra.trim()), &wsid, "", true) {
                    Ok(sid) => (true, format!("focused {sid}")),
                    Err(e) => (false, e),
                }
            } else {
                (run_ok("open", &[&url], None), url)
            }
        }
        // A notice row's Create adapter ("no adapter", "adapter failed"):
        // a new session in this row's worktree, started on a prompt that
        // carries what there is to read. Only a notice the row carries.
        "adapter" => {
            let Some(n) = notice_of(row, extra.trim()) else {
                return (false, "that notice is not this row's".into());
            };
            if cwd.is_empty() {
                return (false, "no workspace directory on this row".into());
            }
            let session = n.get("session").and_then(Value::as_str).unwrap_or("");
            let Some(ctx) = crew_core::runs::context_for(session, &cwd) else {
                return (false, "that session's folder is gone".into());
            };
            let notice = notice_from(&n);
            let prompt = crew_core::runs::draft::prompt(&ctx, &notice, &crew_core::crew_home().join("adapters/template"));
            let Some(exe) = crew_core::upgrade::exe() else { return (false, "no seamux binary to open a session with".into()) };
            let mut cmd = Command::new(exe);
            cmd.args(["workspace-open", &cwd, "--prompt", &prompt]).stdin(Stdio::null());
            match spawn_wait(cmd, Duration::from_secs(30)) {
                Some((0, out, _)) => (true, out.trim().to_string()),
                Some((rc, _, err)) => (false, format!("workspace-open exited {rc}: {}", err.trim())),
                None => (false, "workspace-open did not finish".into()),
            }
        }
        // A PR pill (or the red-PR wilt's chip) outside the app: the Wake,
        // which lists them. The app opens its own Wake on the group instead.
        "wake" | "prs" => {
            // The Wake for this row's workspace, in one tab kept like a plan's:
            // a tap on another row moves it there, switching workspace with it.
            if cwd.is_empty() {
                return (false, "no workspace directory on this row".into());
            }
            match current() {
                Some((port, _)) => crate::wake::for_row(&cwd, &wsid, &r, port),
                None => (false, "intent server not answering".into()),
            }
        }
        "ask" => {
            let ask_id = extra.trim();
            if crate::ask::ask_path(ask_id, ".html").is_none() {
                return (false, "no such ask".into());
            }
            let Some((port, _)) = current() else { return (false, "intent server not answering".into()) };
            let key = if !r.is_empty() { r.clone() } else { cwd.clone() };
            let key: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
            open_ask(ask_id, port, &key)
        }
        "code" => {
            let what = if cwd.is_empty() { title.clone() } else { cwd.clone() };
            match tool_args("bin/crew-code", &cwd, &wsid, &[]) {
                Some(argv) => (spawn_detached(&argv), format!("code {what}")),
                None => (false, "no worktree or workspace for this row".into()),
            }
        }
        "archive" => {
            if wsid.is_empty() {
                return (false, "no workspace on this row".into());
            }
            archive_here(&wsid)
        }
        "sandbox-up" | "sandbox-down" => {
            let what = if cwd.is_empty() { title.clone() } else { cwd.clone() };
            let verb = if action.ends_with("up") { "up" } else { "down" };
            match tool_args("bin/crew-sandbox", &cwd, &wsid, &[verb]) {
                Some(argv) => (spawn_detached(&argv), format!("{action} {what}")),
                None => (false, "no worktree or workspace for this row".into()),
            }
        }
        "go" => {
            if slug.is_empty() {
                return (false, "no plan on this row".into());
            }
            let n: String = extra.chars().filter(|c| c.is_ascii_digit()).collect();
            if n.is_empty() {
                return (false, "no increment number".into());
            }
            let Some(node) = node() else { return (false, "node is not installed here".into()) };
            let script = crew_core::dp_engine::script().to_string_lossy().into_owned();
            let ok = run_go(&node, &script, &slug, &n, &cwd);
            if ok {
                spawn_seamux(&["crew-sync"]);
            }
            (ok, format!("go {slug} {n}"))
        }
        "close plan" => {
            if slug.is_empty() {
                return (false, "no plan on this row".into());
            }
            let Some(node) = node() else { return (false, "node is not installed here".into()) };
            let script = crew_core::dp_engine::script().to_string_lossy().into_owned();
            (run_ok(&node, &[&script, "close", &slug], None), format!("close {slug}"))
        }
        _ => (false, format!("unknown action: {action}")),
    }
}

/// `urllib.parse.quote(x, safe="")`, for a URL this module builds.
pub fn q(x: &str) -> String {
    quote(x, "")
}

#[cfg(test)]
mod tests {
    use super::*;

    // Under seamux-bridge (SEAMUX_NO_DESKTOP) a board action that would
    // open a link, a pane or VS Code is refused before it runs anything,
    // and run_ok will not start `open`. Nothing here opens: every path is
    // refused first.
    #[test]
    fn the_desktop_off_refuses_openers() {
        std::env::set_var("SEAMUX_NO_DESKTOP", "1");
        let mut row = Map::new();
        row.insert("pr".into(), Value::String("https://github.com/o/r/pull/1".into()));
        for a in DESKTOP_ACTIONS {
            let (ok, why) = act(a, &row, "");
            assert!(!ok && why.contains("desktop"), "{a}: {why}");
        }
        assert!(!run_ok("open", &["https://example.com/"], None));
        assert!(!crew_core::focus::open("00000000-0000-4000-8000-000000000000", None));
        std::env::remove_var("SEAMUX_NO_DESKTOP");
    }

    #[test]
    fn a_review_id_comes_from_lookout_open_json() {
        let out = "{\n  \"id\": \"seamux-origin-main_head\",\n  \"page\": \"/x.html\",\n  \"files\": 3\n}\n";
        assert_eq!(review_id(out).as_deref(), Some("seamux-origin-main_head"));
        assert_eq!(review_id("{\"id\": \"\"}"), None, "an empty id is none");
        assert_eq!(review_id("lookout seamux: 3 file(s)"), None, "plain output names nothing");
    }

    #[test]
    fn reclaim_says_where_it_is_done_and_the_rest_are_left_alone() {
        let (ok, _) = on_tmux("reclaim").expect("reclaim");
        assert!(!ok, "reclaim");
        // go is checked in act's own arm (it needs the row).
        for a in ["jump", "row", "pane", "code", "archive", "sandbox-up", "sandbox-down", "go", "plan", "wake", "ask", "diff", "pr", "close plan"] {
            assert!(on_tmux(a).is_none(), "{a}");
        }
        assert!(!ACTIONS.contains(&"feed-allow") && !ACTIONS.contains(&"feed-deny"), "the Feed's chips are gone");
    }

    #[test]
    fn a_go_on_tmux_is_a_persons_numbered_go() {
        assert_eq!(go_args("/e/deep_plan.mjs", "coupons", "2"), ["/e/deep_plan.mjs", "go", "coupons", "2", "--by", "human"]);
    }

    #[test]
    fn a_go_on_tmux_runs_the_engine_in_the_rows_workspace() {
        let Some(node) = node() else { return };
        let dir = std::env::temp_dir().join(format!("act-go-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("deep_plan.mjs");
        // A stand-in engine: writes its arguments and its cwd, and fails a slug named "nope".
        std::fs::write(&script, "import fs from 'node:fs';\n\
            fs.writeFileSync('ran.json', JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n\
            process.exit(process.argv[3] === 'nope' ? 1 : 0);\n").unwrap();
        let s = script.to_string_lossy();
        assert!(run_go(&node, &s, "coupons", "1", &dir.to_string_lossy()));
        let ran: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("ran.json")).unwrap()).unwrap();
        assert_eq!(ran["args"], serde_json::json!(["go", "coupons", "1", "--by", "human"]));
        assert_eq!(std::fs::canonicalize(ran["cwd"].as_str().unwrap()).unwrap(), std::fs::canonicalize(&dir).unwrap());
        assert!(!run_go(&node, &s, "nope", "1", &dir.to_string_lossy()), "a refused go is reported, not swallowed");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn jira_keys_are_checked_like_the_python() {
        assert!(jira_key_ok("PROJ-1039") && jira_key_ok("A1-2"));
        assert!(!jira_key_ok("P-1") && !jira_key_ok("proj-1") && !jira_key_ok("PROJ-") && !jira_key_ok("PROJ-1a"));
    }

    #[test]
    fn an_agent_or_run_click_opens_only_a_row_the_card_lists() {
        let row = serde_json::json!({"agents": [
            {"id": "a1", "kind": "agent", "session": "9c328a5c-81d2"},
            {"id": "wf_f7b371f3-6f2", "kind": "workflow", "session": "9c328a5c-81d2"},
            {"id": "x", "kind": "agent", "session": "../etc"},
            {"id": "run-7", "kind": "agent", "agent": "ag-7", "session": "9c328a5c-81d2"}]});
        let row = row.as_object().unwrap();
        assert_eq!(agent_path(row, "agent", "a1").as_deref(), Some("/agent/9c328a5c-81d2/a1"));
        assert_eq!(agent_path(row, "run", "wf_f7b371f3-6f2").as_deref(), Some("/run/9c328a5c-81d2/wf_f7b371f3-6f2"));
        assert_eq!(agent_path(row, "run", "a1"), None, "a lone agent opens as an agent");
        assert_eq!(agent_path(row, "agent", "nope"), None, "an id the card does not list");
        assert_eq!(agent_path(row, "agent", "x"), None, "a session that is not a plain id");
        assert_eq!(agent_path(row, "agent", "run-7").as_deref(), Some("/agent/9c328a5c-81d2/ag-7"), "a lone agent's page is its agent's id");
        assert!(ACTIONS.contains(&"agent") && ACTIONS.contains(&"run") && ACTIONS.contains(&"adapter"));
    }

    #[test]
    fn a_session_page_opens_only_for_a_session_the_card_lists() {
        let row = serde_json::json!({"agentSessions": [{"surface": "S1", "session": "9c328a5c-81d2"}, {"surface": "S2", "session": "../etc"}]});
        let row = row.as_object().unwrap();
        assert_eq!(runs_path(row, "9c328a5c-81d2").as_deref(), Some("/runs/9c328a5c-81d2"));
        assert_eq!(runs_path(row, "other"), None, "a session the card does not list");
        assert_eq!(runs_path(row, "../etc"), None, "listed, but not a plain id");
        assert_eq!(runs_path(serde_json::json!({}).as_object().unwrap(), "9c328a5c-81d2"), None);
        assert!(ACTIONS.contains(&"runs"));
    }

    #[test]
    fn create_adapter_answers_only_a_notice_the_row_carries() {
        let row = serde_json::json!({"agentNotices": [
            {"kind": "missing", "taskType": "teammate", "session": "s1", "count": 2, "why": "no adapter"},
            {"kind": "failed", "adapter": "mine", "session": "s1", "why": "timed out after 300 ms"}]});
        let row = row.as_object().unwrap();
        assert_eq!(notice_of(row, "teammate").and_then(|n| n["count"].as_u64()), Some(2));
        assert_eq!(notice_from(&notice_of(row, "mine").unwrap()).why, "timed out after 300 ms");
        assert!(notice_of(row, "workflow").is_none() && notice_of(row, "").is_none());
    }

    #[test]
    fn a_jump_shows_the_rows_workspace_and_a_pane_chip_only_a_listed_pane() {
        let w = "F7C77CFC-3416-43EA-BD60-2CEB74953A19";
        let p = "7B07A98B-825F-427E-9389-23086C5E3F90";
        let row: Map<String, Value> = serde_json::from_value(serde_json::json!({"id": w, "panes": [{"surface": p}]})).unwrap();
        assert_eq!(focus_target("jump", &row, ""), Some(Ok((w.to_string(), None))));
        assert_eq!(focus_target("row", &row, ""), Some(Ok((w.to_string(), None))));
        assert_eq!(focus_target("pane", &row, p), Some(Ok((w.to_string(), Some(p.to_string())))));
        assert!(matches!(focus_target("pane", &row, "9D3E0A1B-0000-4000-8000-000000000000"), Some(Err(_))));
        assert_eq!(focus_target("code", &row, ""), None);
        let bad: Map<String, Value> = serde_json::from_value(serde_json::json!({"id": "workspace:3"})).unwrap();
        assert!(matches!(focus_target("jump", &bad, ""), Some(Err(_))));
    }

    #[test]
    fn a_chips_script_takes_the_rows_worktree_else_its_workspace() {
        let here = std::env::temp_dir();
        let dir = here.to_string_lossy().into_owned();
        let w = "F7C77CFC-3416-43EA-BD60-2CEB74953A19";
        let a = tool_args("bin/crew-sandbox", &dir, w, &["up"]).unwrap();
        assert!(a[0].ends_with("bin/crew-sandbox") && a[1..] == ["up".to_string(), dir.clone()], "{a:?}");
        let b = tool_args("bin/crew-code", "", w, &[]).unwrap();
        assert_eq!(b[1..], ["--workspace".to_string(), w.to_string()]);
        assert_eq!(tool_args("bin/crew-code", "", "workspace:3", &[]), None);
    }
}
