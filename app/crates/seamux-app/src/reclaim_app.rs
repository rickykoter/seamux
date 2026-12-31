//! The reclaim wizard's commands: crew-reclaim's report (`--json`, a dry
//! run that changes nothing) and the reclaim itself (`--yes`, after the
//! person has read that report and pressed Reclaim). crew-reclaim keeps every
//! guard and re-checks them before it deletes; the app only shows and asks.
//! The window for many worktrees (reclaim_many.ts) runs the same commands,
//! one worktree each, after fetching each repo once.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use seamux_app::reclaim::{claude_prompt, fix_ok, fix_steps, run_args, steps, ws_ok, Blocker, Step};
use serde::Serialize;
use serde_json::Value;

fn reclaim_bin() -> PathBuf {
    crew_core::home::crew_home().join("bin/crew-reclaim")
}

/// The worktrees and repos reclaims_list has given the page since the app
/// started: the only folders it may name. crew-sync's own list will not do: it
/// drops a repo once its last workspace closes, which a run does half way.
/// Each as (what it is, path): a repo's git folder is no worktree.
static LISTED: Mutex<BTreeSet<(&str, String)>> = Mutex::new(BTreeSet::new());

fn listed(what: &'static str, path: &str) -> bool {
    LISTED.lock().is_ok_and(|l| l.contains(&(what, path.to_string())))
}

/// crew-reclaim for workspace `ws`, or with none ("") for the worktree at
/// `path`, run from the home folder (never inside the worktree it removes)
/// with nobody at stdin. Given both, the workspace must still be in `path`.
fn run(args: &[&str], ws: &str, path: Option<&str>) -> Result<std::process::Output, String> {
    if !(ws_ok(ws) || ws.is_empty() && path.is_some()) {
        return Err(format!("not a workspace: {ws:?}"));
    }
    if let Some(p) = path.filter(|p| !listed("path", p)) {
        return Err(format!("not a merged worktree: {p:?}"));
    }
    let bin = reclaim_bin();
    if !bin.is_file() {
        return Err(format!("crew-reclaim is not installed at {} (crew apply)", bin.display()));
    }
    Command::new(&bin)
        .args(args)
        .args(path.iter().flat_map(|p| ["--at", *p]))
        .arg("--")
        .arg(if ws.is_empty() { path.unwrap_or_default() } else { ws })
        .current_dir(crew_core::py::home())
        // The app is in no workspace: ids it inherited must not trip the
        // "this terminal is in the workspace it closes" guard.
        .env_remove("CMUX_WORKSPACE_ID")
        .env_remove("SEAMUX_WORKSPACE_ID")
        .env_remove("SEAMUX_PANE_ID")
        // Nor in an agent's session, though it may have been started from
        // one: the click is the person's, and --force asks.
        .env_remove("CLAUDECODE")
        .env_remove("CLAUDE_CODE_SESSION_ID")
        // There is no terminal here to show a person is asking.
        .env("CREW_RECLAIM_CONFIRMED", "app")
        // The backend the app runs on is the one whose workspaces it reads.
        .env("SEAMUX_BACKEND", seamux_app::backend::kind().name())
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("crew-reclaim: {e}"))
}

/// What reclaiming `ws` would do: crew-reclaim's report, every guard checked,
/// nothing changed. Its JSON as is (see crew-reclaim --json). `quick`: the
/// caller has fetched.
#[seamux_ipc::command]
pub async fn reclaim_check(ws: String, path: Option<String>, quick: Option<bool>) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let args: &[&str] = if quick == Some(true) { &["--json", "--no-fetch"] } else { &["--json"] };
        let o = run(args, &ws, path.as_deref())?;
        serde_json::from_slice::<Value>(&o.stdout).map_err(|_| {
            let err = String::from_utf8_lossy(&o.stderr);
            let last = err.lines().rev().map(|l| seamux_app::reclaim::strip_ansi(l).trim().to_string()).find(|l| !l.is_empty());
            last.map(|l| l.trim_start_matches("✗ ").to_string()).unwrap_or_else(|| "crew-reclaim gave no report (is crew up to date? crew apply)".into())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Reclaimed {
    ok: bool,
    steps: Vec<Step>,
}

/// Reclaim `ws`: close its workspace, remove its worktree and safe-delete its
/// branch. crew-reclaim checks every guard again first and refuses if one
/// fails; `steps` says what it did, or what stopped it. `force`: the guards
/// the person's confirm showed for this one, each by name; `branch`: the one it
/// was listed on.
#[seamux_ipc::command]
pub async fn reclaim_run(ws: String, path: Option<String>, branch: Option<String>, force: Option<Vec<String>>, quick: Option<bool>) -> Result<Reclaimed, String> {
    let args = run_args(&force.unwrap_or_default(), quick == Some(true), branch.as_deref())?;
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let o = run(&args.iter().map(String::as_str).collect::<Vec<_>>(), &ws, path.as_deref())?;
        let s = steps(&String::from_utf8_lossy(&o.stdout), &String::from_utf8_lossy(&o.stderr));
        Ok(Reclaimed { ok: o.status.success(), steps: s })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One fix from crew-reclaim's report (`--fix <action>`): stash or discard
/// the uncommitted changes, move aside or delete the ignored files, stop the
/// sandbox, close the other workspaces. It changes only that; the wizard
/// checks every guard again after it.
#[seamux_ipc::command]
pub async fn reclaim_fix(ws: String, path: Option<String>, action: String) -> Result<Reclaimed, String> {
    if !fix_ok(&action) {
        return Err(format!("not a reclaim fix: {action:?}"));
    }
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let o = run(&["--fix", &action], &ws, path.as_deref())?;
        let s = fix_steps(&String::from_utf8_lossy(&o.stdout), &String::from_utf8_lossy(&o.stderr));
        Ok(Reclaimed { ok: o.status.success(), steps: s })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The worktrees the merged shelf counts, each with its repo and workspace.
#[seamux_ipc::command]
pub async fn reclaims_list() -> Result<Vec<Value>, String> {
    let rows = seamux_ipc::async_runtime::spawn_blocking(crew_board::settle::landed).await.map_err(|e| e.to_string())??;
    if let Ok(mut l) = LISTED.lock() {
        l.extend(rows.iter().flat_map(|r| ["path", "repo"].map(|k| (k, r[k].as_str().unwrap_or_default().to_string()))));
    }
    Ok(rows)
}

/// Fetch origin once in each of `repos` (git folders from reclaims_list), at
/// the same time. Returns the ones that did not answer in a minute, or failed.
#[seamux_ipc::command]
pub async fn reclaims_fetch(repos: Vec<String>) -> Result<Vec<String>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let fetch = |repo: &String| {
            let argv = ["GIT_TERMINAL_PROMPT=0", "git", "-C", repo, "fetch", "--quiet", "origin"];
            listed("repo", repo) && crew_core::py::run("env", &argv, Duration::from_secs(60)).is_some_and(|(rc, ..)| rc == 0)
        };
        let fetch = &fetch;
        std::thread::scope(|s| {
            let all: Vec<_> = repos.iter().map(|r| (r, s.spawn(move || fetch(r)))).collect();
            all.into_iter().filter_map(|(r, t)| (!t.join().unwrap_or(false)).then(|| r.clone())).collect()
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// A Claude in `ws`, at its worktree, told what blocks reclaiming it: the
/// new pane's id. It looks into each guard and asks before it loses work;
/// the reclaim itself stays the wizard's.
#[seamux_ipc::command]
pub async fn reclaim_claude(ws: String, worktree: String, branch: Option<String>, blockers: Vec<Blocker>) -> Result<String, String> {
    if !ws_ok(&ws) {
        return Err(format!("not a workspace: {ws:?}"));
    }
    if !std::path::Path::new(&worktree).is_dir() {
        return Err(format!("no worktree at {worktree}"));
    }
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let prompt = claude_prompt(branch.as_deref(), &worktree, &blockers);
        let cmd = crew_core::worktree::claude_command(None, Some(&prompt));
        seamux_app::backend::get()?.start_session(&ws, &worktree, &cmd)
    })
    .await
    .map_err(|e| e.to_string())?
}
