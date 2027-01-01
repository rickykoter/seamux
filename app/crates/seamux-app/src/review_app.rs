//! The Lookout tab's commands: paste a repo or branch, review it headlessly in
//! a throwaway worktree, then edit, comment or fix from what was found.
//!
//! A review is the same pipeline the lookout skill describes, run by the app
//! so no terminal is needed: `lookout open`, then ONE fresh reviewer (`claude
//! -p`) briefed with exactly `lookout prompt`. What leaves the machine (a
//! comment, a push) is a separate command the page calls after a click.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use crate::rt::AppHandle;
use seamux_ipc::Emitter;

use seamux_app::review::{
    branch_ok, depth_guide, gh_summary, merged_pr, panel_phase, panel_prompt, panel_tools, parse_target,
    remote_for, review_id, model_ok, profile_of, GhSummary, Target, What, DEPTHS, REVIEWERS,
};

const REVIEW_TIME: Duration = Duration::from_secs(45 * 60);
const QUICK: Duration = Duration::from_secs(120);
const SLOW: Duration = Duration::from_secs(15 * 60);
const LOG_LINES: usize = 60;
/// How long a program's output may stay open after it exits (a tool it
/// started still holding the pipe) before its process group is killed.
const DRAIN_GRACE: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 5000 });

/// The code under review is untrusted: a branch can carry text written to steer
/// the agent. So the agents get no general shell (no cat, no sed, no curl),
/// only lookout and read-only git, and what they read may not include the
/// places credentials live: a finding is posted to GitHub on a click.
///
/// The reviewer reads and reports; it writes nothing but through lookout.
const REVIEWER_TOOLS: &str = "Read,Grep,Glob,Bash(lookout:*),Bash(git diff:*),Bash(git show:*),Bash(git log:*),Bash(git blame:*)";
/// What an edit run adds: change files, and record it on the finding.
const EDITOR_TOOLS: &str = "Read,Grep,Glob,Edit,Write,Bash(lookout:*),Bash(git diff:*),Bash(git status:*),Bash(git log:*),Bash(git show:*)";
const COMMIT_TOOLS: &str = ",Bash(git add:*),Bash(git commit:*)";
const NEVER: &str = "Read(~/.ssh/**),Read(~/.aws/**),Read(~/.gnupg/**),Read(~/.config/gh/**),Read(~/.netrc),Read(~/.claude.json),Read(~/.claude/.credentials.json),Read(**/.env),Read(**/.env.*)";
/// How many times a reviewer whose reply lookout rejected gets it back to fix.
const REPLY_ROUNDS: usize = 2;

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Job {
    pub id: String,
    pub input: String,
    pub repo: String,
    /// The branch under review (a pull request's head branch), or "" for a commit.
    pub branch: String,
    /// The commit under review when it is one alone, else "".
    pub commit: String,
    pub pr: Option<u32>,
    pub base: String,
    /// A pull request from a fork: pushing is not ours to do.
    pub cross: bool,
    pub depth: String,
    pub model: String,
    /// "agent" (one reviewer; also an empty field, from before panels) or
    /// "panel" (lookout's review panel workflow).
    pub reviewer: String,
    /// resolving, cloning, fetching, opening, reviewing, ready or failed.
    pub status: String,
    pub detail: String,
    pub review_id: String,
    pub clone: String,
    pub wt: String,
    pub remote: String,
    pub head_sha: String,
    pub base_sha: String,
    /// The reviewer's session, resumed to make edits with what it learned.
    pub session: String,
    pub started: u64,
    /// What is running now (editing, fixing, commenting, pushing), or "".
    pub busy: String,
    pub log: Vec<String>,
    /// Open findings by severity.
    pub open: std::collections::BTreeMap<String, u32>,
    /// Commits in the worktree beyond the reviewed one, and uncommitted edits.
    pub ahead: u32,
    pub dirty: bool,
    /// How many files have uncommitted edits (untracked ones included).
    pub changed: u32,
    pub pushed: bool,
    /// The worktree's HEAD when it was pushed; commits are pushed only while
    /// HEAD is still this (an amend or rebase after a push is not).
    pub pushed_sha: String,
    /// The URL of the GitHub review the comments went out in.
    pub posted: String,
    /// When the current status began, for the tab's elapsed time.
    pub stage_at: u64,
    /// What a running agent did last ("reading shell.rs"), or "".
    pub activity: String,
    /// The process group of the agent running for this job now, or 0. Saved,
    /// so a group left running by a crashed app is not discarded under.
    pub pgid: i32,
    /// When that group's leader started (`ps -o lstart=`): a group with the
    /// same number later is the old run's only if its leader matches.
    pub pgid_start: String,
}

static JOBS: OnceLock<Mutex<Vec<Job>>> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();

pub(crate) fn base_dir() -> PathBuf {
    crew_core::py::home().join(".cache/seamux/reviews")
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn jobs_file() -> PathBuf {
    base_dir().join("jobs.json")
}

fn jobs() -> &'static Mutex<Vec<Job>> {
    JOBS.get_or_init(|| {
        let file = jobs_file();
        let text = std::fs::read_to_string(&file).ok();
        let mut v: Vec<Job> = match text.as_deref().map(serde_json::from_str) {
            Some(Ok(v)) => v,
            Some(Err(_)) => {
                // Kept aside, not overwritten by the next save: it names
                // worktrees that are still registered.
                let _ = std::fs::rename(&file, file.with_extension(format!("json.unreadable-{}", now())));
                Vec::new()
            }
            None => Vec::new(),
        };
        // A job that was mid-flight when the app quit: its agent was stopped
        // at quit, or, after a crash, may still run (its group is kept).
        for j in v.iter_mut() {
            if !still_running(j) {
                j.pgid = 0;
                j.pgid_start.clear();
            }
            if !matches!(j.status.as_str(), "ready" | "failed") {
                j.status = "failed".into();
                j.detail = "the app quit while this was running".into();
            }
            j.busy.clear();
        }
        Mutex::new(v)
    })
}

pub fn start(app: AppHandle) {
    let _ = APP.set(app);
    let _ = jobs();
}

fn snapshot() -> Vec<Job> {
    let mut v = jobs().lock().map(|j| j.clone()).unwrap_or_default();
    v.sort_by_key(|x| std::cmp::Reverse(x.started));
    v
}

/// Save and show the jobs. Called with the jobs' lock held, so the last
/// change made is the last one saved and sent (never an older snapshot).
fn publish(all: &[Job]) {
    save_jobs(&jobs_file(), all);
    if let Some(app) = APP.get() {
        let _ = app.emit("review:frame", all);
    }
}

/// Written whole or not at all: a quit mid-write keeps the last save.
fn save_jobs(file: &Path, all: &[Job]) {
    if let Ok(text) = serde_json::to_string(all) {
        let _ = crew_core::py::write_atomic(file, text.as_bytes());
    }
}

fn update(id: &str, f: impl FnOnce(&mut Job)) {
    let Ok(mut g) = jobs().lock() else { return };
    if let Some(j) = g.iter_mut().find(|j| j.id == id) {
        f(j);
    }
    publish(&g);
}

fn get(id: &str) -> Result<Job, String> {
    jobs()
        .lock()
        .map_err(|e| e.to_string())?
        .iter()
        .find(|j| j.id == id)
        .cloned()
        .ok_or_else(|| "no such review".to_string())
}

fn note(id: &str, text: &str) {
    let t = text.trim().to_string();
    update(id, |j| {
        j.log.push(t);
        if j.log.len() > LOG_LINES {
            j.log.remove(0);
        }
    });
}

fn stage(id: &str, status: &str, detail: &str) {
    update(id, |j| {
        if j.status != status {
            j.stage_at = now();
        }
        j.status = status.into();
        j.detail = detail.into();
        j.activity.clear();
    });
    note(id, detail);
}

/// Mark `id` busy with `what`, or say what already is.
/// The orphan check spawns ps, so it runs on a copy with the lock released;
/// the claim then goes through only if the saved group is still the one checked.
fn claim(id: &str, what: &str) -> Result<Job, String> {
    let seen = get(id)?;
    claimable(&seen)?;
    let mut g = jobs().lock().map_err(|e| e.to_string())?;
    let j = g.iter_mut().find(|j| j.id == id).ok_or("no such review")?;
    idle(j)?;
    if (j.pgid, &j.pgid_start) != (seen.pgid, &seen.pgid_start) {
        return Err("the review changed while it was being checked; try again".into());
    }
    j.busy = what.into();
    let mine = j.clone();
    publish(&g);
    Ok(mine)
}

/// Ready and not running anything: what may be read under the lock.
fn idle(j: &Job) -> Result<(), String> {
    if j.status != "ready" {
        return Err("the review isn't ready yet".into());
    }
    if !j.busy.is_empty() {
        return Err(format!("still {}", j.busy));
    }
    Ok(())
}

/// Whether job `j` may start something now: idle, and no agent from before
/// the app last quit still working in its worktree (this runs ps: never
/// under the jobs' lock).
fn claimable(j: &Job) -> Result<(), String> {
    idle(j)?;
    orphan(j).map_or(Ok(()), Err)
}

fn release(id: &str) {
    update(id, |j| j.busy.clear());
}

/// PATH with the places lookout and gh are installed.
fn tool_path() -> String {
    let home = crew_core::py::home();
    let mut dirs = vec![
        home.join(".local/bin").to_string_lossy().into_owned(),
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
    ];
    dirs.push(std::env::var("PATH").unwrap_or_default());
    dirs.join(":")
}

/// Called with each line of a program's stdout as it arrives.
type LineFn = Box<dyn FnMut(&str) + Send>;

pub(crate) struct Out {
    pub(crate) code: i32,
    pub(crate) out: String,
    pub(crate) err: String,
}

/// Run a program to completion, its stdin fed `stdin`, killed after `limit`.
pub(crate) fn exec(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    stdin: Option<&str>,
    limit: Duration,
) -> Result<Out, String> {
    exec_lines(program, args, cwd, stdin, limit, None, None)
}

/// The process groups the reviews run now, each program in its own: what
/// `stop_all` stops when the app quits.
static RUNNING: Mutex<Vec<(i32, String)>> = Mutex::new(Vec::new());

/// A running program's process group, tracked while this lives, and saved on
/// the job it runs for (`owner`) so a crash leaves a trace of it.
struct Group {
    pgid: i32,
    owner: Option<String>,
}

impl Group {
    fn track(pgid: i32, owner: Option<&str>) -> (Group, String) {
        // Only an agent run (one with an owner, saved to jobs.json) gets its
        // start time read: ps is a spawn, too dear for every git call. Read
        // once more if ps did not answer. Without it a quit cannot stop the
        // group; the Child handle still covers a timeout, and a short git or
        // gh call ends on its own.
        let start = match owner {
            Some(_) => Some(started_at(pgid)).filter(|s| !s.is_empty()).unwrap_or_else(|| started_at(pgid)),
            None => String::new(),
        };
        if let Ok(mut r) = RUNNING.lock() {
            r.push((pgid, start.clone()));
        }
        if let Some(id) = owner {
            let start = start.clone();
            update(id, |j| {
                j.pgid = pgid;
                j.pgid_start = start;
            });
        }
        (Group { pgid, owner: owner.map(str::to_string) }, start)
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        if let Ok(mut r) = RUNNING.lock() {
            r.retain(|(p, _)| *p != self.pgid);
        }
        if let Some(id) = &self.owner {
            let pgid = self.pgid;
            update(id, |j| {
                if j.pgid == pgid {
                    j.pgid = 0;
                    j.pgid_start.clear();
                }
            });
        }
    }
}

/// Whether process group `pgid` has a process in it that we may signal.
fn group_alive(pgid: i32) -> bool {
    // SAFETY: signal 0 only asks whether the group exists.
    pgid > 1 && unsafe { libc::killpg(pgid, 0) == 0 }
}

/// When process `pid` started, as ps says it in C locale and UTC
/// ("Thu Oct 29 09:12:01 2026"),
/// or "" when it is gone.
fn started_at(pid: i32) -> String {
    if pid <= 1 {
        return String::new();
    }
    // Fixed locale and zone: the text is compared with one saved by another
    // launch, which may have run with different ones.
    Command::new("/bin/ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .stderr(Stdio::null())
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// Seconds since the epoch of a C-locale, UTC `lstart` ("Thu Oct 29 09:12:01 2026").
fn lstart_secs(t: &str) -> Option<i64> {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let w: Vec<&str> = t.split_whitespace().collect();
    let [_, mon, day, hms, year] = w.as_slice() else { return None };
    let m = MONTHS.iter().position(|x| x == mon)? as u32 + 1;
    let (d, y): (u32, i64) = (day.parse().ok()?, year.parse().ok()?);
    let mut hms = hms.split(':').map(|x| x.parse::<i64>());
    let (h, mi, sec) = (hms.next()?.ok()?, hms.next()?.ok()?, hms.next()?.ok()?);
    Some(crew_core::py::days_from_civil(y, m, d) * 86400 + h * 3600 + mi * 60 + sec)
}

/// Whether some process in group `pgid` started at or after `since` (an
/// lstart): with its leader gone, such a member is the old run's tool. The
/// number cannot have been reused while the group still had members.
fn members_since(pgid: i32, since: &str) -> bool {
    let Some(since) = lstart_secs(since) else { return false };
    let out = Command::new("/bin/ps")
        .args(["-g", &pgid.to_string(), "-o", "lstart="])
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .stderr(Stdio::null())
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    out.lines().filter_map(lstart_secs).any(|t| t >= since)
}

/// Whether job `j`'s saved process group is still the run it saved: its
/// leader (the agent) started when the save says, or, with the leader gone,
/// a member still runs that started after it did. A reused pid is not.
fn still_running(j: &Job) -> bool {
    if !group_alive(j.pgid) || j.pgid_start.is_empty() {
        return false;
    }
    match started_at(j.pgid) {
        now if now.is_empty() => members_since(j.pgid, &j.pgid_start),
        now => now == j.pgid_start,
    }
}

/// What this thread knows of a group's leader beyond its saved start time.
enum Leader<'a> {
    /// Nothing: a group read back from the list (or disk).
    Saved,
    /// The leader this thread spawned and still holds: its pid cannot have
    /// been reused until it is reaped, so its group is ours outright.
    Held(&'a mut std::process::Child),
    /// The leader this thread spawned and has reaped.
    Reaped,
}

/// Whether group `pgid` is still the one whose leader started at `start`.
/// Its leader alive with another start time is a reused pid: not ours. No
/// process with that pid at all, after we reaped our leader, is our group's
/// remnant: a pid is not reused while a group with that id has members.
fn still_ours(pgid: i32, start: &str, reaped: bool) -> bool {
    if pgid <= 1 {
        return false;
    }
    let now = started_at(pgid);
    if now.is_empty() {
        return reaped || !start.is_empty();
    }
    !start.is_empty() && now == start
}

/// SIGTERM the groups (pgid, its leader's start), then SIGKILL whatever is
/// left after `grace`; a group whose number now belongs to someone else is
/// never signalled. A `Held` leader is reaped while waiting: a zombie leader
/// would keep its group "alive" all along.
fn stop_groups(groups: &[(i32, String)], grace: Duration, mut leader: Leader) {
    let ours = |leader: &mut Leader, g: i32, s: &str| match leader {
        Leader::Held(c) if c.id() as i32 == g => match c.try_wait() {
            Ok(None) => true,
            _ => {
                *leader = Leader::Reaped;
                still_ours(g, s, true)
            }
        },
        Leader::Reaped => still_ours(g, s, true),
        _ => still_ours(g, s, false),
    };
    let mut mine = Vec::new();
    for (g, s) in groups {
        if ours(&mut leader, *g, s) {
            // SAFETY: a group this app started, checked just above.
            unsafe { libc::killpg(*g, libc::SIGTERM) };
            mine.push((*g, s.clone()));
        }
    }
    let until = Instant::now() + grace;
    loop {
        if let Leader::Held(c) = &mut leader {
            if let Ok(Some(_)) = c.try_wait() {
                leader = Leader::Reaped;
            }
        }
        // A held leader counts until it is reaped: a process on its way out
        // is already skipped by killpg(0) but not yet a zombie to collect.
        let held = matches!(leader, Leader::Held(_));
        if (!held && !mine.iter().any(|(g, _)| group_alive(*g))) || Instant::now() >= until {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    for (g, s) in &mine {
        if group_alive(*g) && ours(&mut leader, *g, s) {
            // SAFETY: as above, checked again.
            unsafe { libc::killpg(*g, libc::SIGKILL) };
        }
    }
}

/// Stop every program the reviews are running: the app is quitting, and an
/// agent left behind would go on editing a worktree no card owns.
pub fn stop_all() {
    let groups = RUNNING.lock().map(|r| r.clone()).unwrap_or_default();
    stop_groups(&groups, Duration::from_millis(1500), Leader::Saved);
}

/// Why job `j`'s worktree may not be discarded: an agent from before the
/// app last quit (a crash) still runs in its process group.
fn orphan(j: &Job) -> Option<String> {
    still_running(j).then(|| {
        format!(
            "an agent from before the app last quit may still be working in its worktree (process group {}, see `ps -g {}`); wait for it to finish or stop it, then try again",
            j.pgid, j.pgid
        )
    })
}

/// The saved agent group of job `j`, if it is still the run that saved it
/// (its leader's start time matches): the only group Stop may signal.
fn verified_orphan(j: &Job) -> Option<(i32, String)> {
    still_running(j).then(|| (j.pgid, j.pgid_start.clone()))
}

/// Stop the agent a crashed app left running in a review's worktree, which
/// orphan() otherwise refuses every action over. Async: it waits on the stop.
#[seamux_ipc::command]
pub async fn review_stop_orphan(id: String) -> Result<(), String> {
    seamux_ipc::async_runtime::spawn_blocking(move || stop_orphan(&id))
        .await
        .map_err(|e| e.to_string())?
}

fn stop_orphan(id: &str) -> Result<(), String> {
    let j = get(id)?;
    if !j.busy.is_empty() || !matches!(j.status.as_str(), "ready" | "failed") {
        return Err("this one is running now; it stops on its own".into());
    }
    if let Some(target) = verified_orphan(&j) {
        stop_groups(&[target], Duration::from_secs(3), Leader::Saved);
        // A SIGKILLed group can take a moment to be gone.
        let until = Instant::now() + Duration::from_secs(1);
        while still_running(&j) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        if still_running(&j) {
            return Err(format!("the old agent (process group {}) did not stop", j.pgid));
        }
        note(id, &format!("stopped the agent left from the last session (process group {})", j.pgid));
    }
    // Stopped now, or already gone (or the number is someone else's now).
    update(id, |x| {
        if x.pgid == j.pgid {
            x.pgid = 0;
            x.pgid_start.clear();
        }
    });
    refresh(id);
    Ok(())
}

/// `exec`, with each line of stdout also handed to `on_line` as it arrives,
/// and the process group recorded on job `owner` while it runs.
fn exec_lines(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    stdin: Option<&str>,
    limit: Duration,
    on_line: Option<LineFn>,
    owner: Option<&str>,
) -> Result<Out, String> {
    exec_lines_env(program, args, cwd, stdin, limit, on_line, owner, &[])
}

/// `exec_lines`, with `env` set on the child (a models profile's).
#[allow(clippy::too_many_arguments)]
fn exec_lines_env(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    stdin: Option<&str>,
    limit: Duration,
    on_line: Option<LineFn>,
    owner: Option<&str>,
    env: &[(String, String)],
) -> Result<Out, String> {
    let mut c = Command::new(program);
    c.args(args)
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .env("PATH", tool_path())
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Its own group: a timeout or a quit stops what it started too.
        .process_group(0);
    if let Some(d) = cwd {
        c.current_dir(d);
    }
    let mut child = c
        .spawn()
        .map_err(|e| format!("couldn't start {program}: {e}"))?;
    let pgid = child.id() as i32;
    let (_group, start) = Group::track(pgid, owner);
    let me = [(pgid, start)];
    if let (Some(text), Some(mut si)) = (stdin, child.stdin.take()) {
        let text = text.to_string();
        std::thread::spawn(move || {
            let _ = si.write_all(text.as_bytes());
        });
    }
    let (out, err) = (Arc::new(Mutex::new(String::new())), Arc::new(Mutex::new(String::new())));
    let ho = drain(child.stdout.take().ok_or("no stdout")?, out.clone(), on_line);
    let he = drain(child.stderr.take().ok_or("no stderr")?, err.clone(), None);
    let deadline = Instant::now() + limit;
    let status = loop {
        if let Ok(Some(s)) = child.try_wait() {
            break s;
        }
        if Instant::now() > deadline {
            stop_groups(&me, Duration::from_secs(2), Leader::Held(&mut child));
            let _ = child.wait();
            return Err(format!(
                "{program} took longer than {} minutes and was stopped",
                limit.as_secs() / 60
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    // It exited; something it started may still hold its output open. Give
    // that a moment, then stop the group so the card is not busy forever.
    let drained = || ho.is_finished() && he.is_finished();
    let until = Instant::now() + DRAIN_GRACE;
    // Polled finely: the readers usually see EOF a moment after the reap.
    while !drained() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(5));
    }
    if !drained() {
        stop_groups(&me, Duration::from_secs(1), Leader::Reaped);
        let until = Instant::now() + Duration::from_secs(1);
        while !drained() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    // Whatever was read by now (a pipe held by a process outside the group
    // is left to its reader thread).
    let take = |b: &Arc<Mutex<String>>| b.lock().map(|s| s.clone()).unwrap_or_default();
    Ok(Out {
        code: status.code().unwrap_or(-1),
        out: take(&out),
        err: take(&err),
    })
}

/// Read `r` into `buf` a line at a time, handing each line (without its end)
/// to `on_line` as it arrives.
fn drain<R: Read + Send + 'static>(
    r: R,
    buf: Arc<Mutex<String>>,
    mut on_line: Option<LineFn>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut r = BufReader::new(r);
        let mut line = Vec::new();
        loop {
            line.clear();
            match r.read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let text = String::from_utf8_lossy(&line);
                    if let Some(f) = on_line.as_mut() {
                        f(text.trim_end_matches(['\n', '\r']));
                    }
                    if let Ok(mut b) = buf.lock() {
                        b.push_str(&text);
                    }
                }
            }
        }
    })
}

fn ok(o: Result<Out, String>, what: &str) -> Result<String, String> {
    let o = o?;
    if o.code == 0 {
        Ok(o.out)
    } else {
        let why = if o.err.trim().is_empty() {
            o.out.trim()
        } else {
            o.err.trim()
        };
        Err(format!(
            "{what}: {}",
            why.chars().take(400).collect::<String>()
        ))
    }
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    ok(
        exec("git", args, Some(dir), None, SLOW),
        &format!("git {}", args.first().unwrap_or(&"")),
    )
}

fn gh(args: &[&str], stdin: Option<&str>) -> Result<String, String> {
    ok(
        exec("gh", args, None, stdin, QUICK),
        &format!("gh {}", args.first().unwrap_or(&"")),
    )
}

fn lookout(wt: &Path, args: &[&str]) -> Result<Out, String> {
    exec("lookout", args, Some(wt), None, SLOW)
}

/// A clone of `repo` already on disk: a checkout (not a worktree) under the
/// roots people keep code in, whose remote is that repository.
fn find_local(repo: &str) -> Option<(PathBuf, String)> {
    let roots: Vec<PathBuf> = match std::env::var("SEAMUX_REVIEW_ROOTS") {
        Ok(v) if !v.is_empty() => v.split(':').map(PathBuf::from).collect(),
        _ => vec![crew_core::py::home().join("code")],
    };
    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for e in entries.flatten() {
            let p = e.path();
            if !p.join(".git").is_dir() {
                continue;
            }
            if let Ok(v) = git(&p, &["remote", "-v"]) {
                if let Some(r) = remote_for(&v, repo) {
                    return Some((p, r));
                }
            }
        }
    }
    None
}

fn pipeline(id: &str, input: &str) -> Result<(), String> {
    let t = parse_target(input)?;
    let job = get(id)?;
    stage(
        id,
        "resolving",
        "asking GitHub which branch and base this is",
    );
    // A merged or closed pull request's base as it was, since its branch may
    // be deleted and its base may hold its commits by now.
    let mut was = None;
    // A commit, and the one it came after.
    let mut alone = None;
    let (branch, pr, base, cross) = match &t.what {
        What::Pr(n) => {
            let v = gh(
                &[
                    "pr",
                    "view",
                    &n.to_string(),
                    "-R",
                    &t.repo,
                    "--json",
                    "headRefName,baseRefName,baseRefOid,isCrossRepository,state",
                ],
                None,
            )?;
            let v: Value = serde_json::from_str(&v).map_err(|e| e.to_string())?;
            let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            if s("state") != "OPEN" {
                note(
                    id,
                    &format!(
                        "pull request {n} is {}; reviewing its head anyway",
                        s("state").to_lowercase()
                    ),
                );
                was = Some(s("baseRefOid"));
            }
            (
                s("headRefName"),
                Some(*n),
                s("baseRefName"),
                v.get("isCrossRepository")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            )
        }
        What::Branch(b) => {
            let v = gh(
                &[
                    "pr",
                    "list",
                    "-R",
                    &t.repo,
                    "--head",
                    b,
                    "--state",
                    "open",
                    "--json",
                    "number,baseRefName",
                    "--limit",
                    "1",
                ],
                None,
            )?;
            let v: Value = serde_json::from_str(&v).map_err(|e| e.to_string())?;
            match v.get(0) {
                Some(p) => (
                    b.clone(),
                    p.get("number").and_then(Value::as_u64).map(|n| n as u32),
                    p.get("baseRefName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    false,
                ),
                None => {
                    let d = gh(
                        &[
                            "repo",
                            "view",
                            &t.repo,
                            "--json",
                            "defaultBranchRef",
                            "--jq",
                            ".defaultBranchRef.name",
                        ],
                        None,
                    )?;
                    if d.trim() == b {
                        return Err(format!("{b} is {}'s default branch: there is nothing to compare it with", t.repo));
                    }
                    (b.clone(), None, d.trim().to_string(), false)
                }
            }
        }
        What::Commit(c) => {
            let said = gh(&["api", &format!("repos/{}/commits/{c}", t.repo), "--jq", "[.sha, .parents[0].sha // \"\"] | join(\" \")"], None)?;
            let (sha, from) = said.trim().split_once(' ').unwrap_or((said.trim(), ""));
            if from.is_empty() {
                return Err("it is the repository's first commit: there is nothing to compare it with".into());
            }
            alone = Some((sha.to_string(), from.to_string()));
            (String::new(), None, from.chars().take(9).collect(), false)
        }
        What::Default => {
            return Err(
                "name a branch or a pull request: owner/repo@branch or owner/repo#123".into(),
            )
        }
    };
    if (alone.is_none() && !branch_ok(&branch)) || !branch_ok(&base) {
        return Err(format!(
            "GitHub returned a branch name git won't take: {branch} / {base}"
        ));
    }
    update(id, |j| {
        j.repo = t.repo.clone();
        j.branch = branch.clone();
        j.commit = alone.as_ref().map(|(sha, _)| sha.clone()).unwrap_or_default();
        j.pr = pr;
        j.base = base.clone();
        j.cross = cross;
    });

    stage(id, "cloning", "looking for a local clone");
    let (clone, remote) = match find_local(&t.repo) {
        Some((p, r)) => (p, r),
        None => {
            let dir = base_dir().join("clones").join(t.repo.replace('/', "__"));
            if !dir.join(".git").is_dir() {
                stage(
                    id,
                    "cloning",
                    &format!("no local clone: cloning {}", t.repo),
                );
                std::fs::create_dir_all(dir.parent().unwrap_or(&dir)).map_err(|e| e.to_string())?;
                ok(
                    exec(
                        "gh",
                        &["repo", "clone", &t.repo, &dir.to_string_lossy()],
                        None,
                        None,
                        SLOW,
                    ),
                    "gh repo clone",
                )?;
            }
            (dir, "origin".to_string())
        }
    };
    note(id, &format!("using {} (remote {remote})", clone.display()));

    stage(id, "fetching", if alone.is_some() { "fetching the commit" } else { "fetching the branch and its base" });
    let head_ref = match (pr, &alone) {
        (_, Some((sha, _))) => sha.clone(),
        (Some(n), _) if cross || was.is_some() => format!("refs/pull/{n}/head"),
        _ => format!("refs/heads/{branch}"),
    };
    let (kh, kb) = (
        format!("refs/seamux/{id}/head"),
        format!("refs/seamux/{id}/base"),
    );
    git(
        &clone,
        &["fetch", "--quiet", &remote, &format!("+{head_ref}:{kh}")],
    )?;
    let fetch_base = |from: &str| git(&clone, &["fetch", "--quiet", &remote, &format!("+{from}:{kb}")]);
    match (&alone, &was) {
        (Some((_, from)), _) => git(&clone, &["update-ref", &kb, from])?,
        // Its base's branch may be deleted too, as a stack's parent is.
        (_, Some(oid)) if !oid.is_empty() && fetch_base(oid).is_ok() => String::new(),
        _ => fetch_base(&format!("refs/heads/{base}"))?,
    };
    let head_sha = git(&clone, &["rev-parse", &kh])?.trim().to_string();
    let base_sha = git(&clone, &["rev-parse", &kb])?.trim().to_string();
    let wt = base_dir().join(id).join("wt");
    std::fs::create_dir_all(wt.parent().unwrap_or(&wt)).map_err(|e| e.to_string())?;
    git(
        &clone,
        &[
            "worktree",
            "add",
            "--detach",
            &wt.to_string_lossy(),
            &head_sha,
        ],
    )?;
    let rid = review_id(
        &t.repo,
        &match (pr, &alone) {
            (_, Some((sha, _))) => format!("commit-{}", &sha[..sha.len().min(12)]),
            (Some(n), _) => format!("pr{n}"),
            _ => branch.clone(),
        },
    );
    update(id, |j| {
        j.clone = clone.to_string_lossy().into_owned();
        j.wt = wt.to_string_lossy().into_owned();
        j.remote = remote.clone();
        j.head_sha = head_sha.clone();
        j.base_sha = base_sha.clone();
        j.review_id = rid.clone();
    });

    stage(id, "opening", "opening the review");
    let title = format!(
        "{} · {}",
        t.repo,
        match (pr, &alone) {
            (_, Some((sha, _))) => format!("commit {}", &sha[..sha.len().min(9)]),
            (Some(n), _) => format!("PR #{n}"),
            _ => branch.clone(),
        }
    );
    // --pr links the review to its pull request for `lookout gh sync`.
    let pr_ref = pr.map(|n| format!("{}#{n}", t.repo));
    let panel = job.reviewer == "panel";
    let mut args = vec!["open", "--no-open", "--id", &rid, "--base", &base_sha, "--title", &title,
        "--reviewer", if panel { "panel" } else { "agent" }];
    if let Some(r) = &pr_ref {
        args.extend(["--pr", r.as_str()]);
    }
    let o = lookout(&wt, &args)?;
    if o.code != 0 {
        return Err(format!(
            "lookout open: {}",
            o.err.trim().chars().take(400).collect::<String>()
        ));
    }
    note(id, o.out.trim());
    // --reply: the reviewer has no file tool, and Claude Code refuses JSON
    // inside a Bash command, so it answers with the JSON and the app ingests it.
    // A panel is one turn that runs lookout's review workflow; its agents
    // print their own briefs. One reviewer gets the brief itself.
    let (brief, tools) = if panel {
        (panel_prompt(&panel_script(&wt)?.display().to_string(), &rid), panel_tools(REVIEWER_TOOLS))
    } else {
        (ok(Ok(lookout(&wt, &["prompt", &rid, "--reply"])?), "lookout prompt")?, REVIEWER_TOOLS.to_string())
    };

    stage(
        id,
        "reviewing",
        &if panel {
            "a review panel is reading the diff".to_string()
        } else {
            format!("a fresh reviewer is reading the diff ({} depth)", job.depth)
        },
    );
    let watcher = panel.then(|| watch_panel(id, &wt));
    let ran = claude(
        &wt,
        &brief,
        &job.model,
        &job.depth,
        &tools,
        Some(depth_guide(&job.depth)),
        None,
        REVIEW_TIME,
        Some(id),
    );
    if let Some(w) = watcher {
        w.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    let (session, mut said) = ran?;
    if panel {
        if let Some(n) = serde_json::from_str::<Value>(&said).ok().as_ref()
            .and_then(|v| v.get("dropped")).and_then(Value::as_array).map(Vec::len).filter(|n| *n > 0)
        {
            note(id, &format!("the panel's skeptics refuted {n} finding(s); the run's reply lists them"));
        }
    }
    update(id, |j| j.session = session.clone());
    let mut round = 0;
    let heard = loop {
        stage(id, "ingesting", "saving the reviewer's findings");
        let o = exec(
            "lookout",
            &["findings", "add", &rid, "-"],
            Some(&wt),
            Some(&said),
            QUICK,
        )?;
        let heard = format!("{}\n{}", o.out.trim(), o.err.trim())
            .trim()
            .to_string();
        note(id, &heard.chars().take(600).collect::<String>());
        let clean = o.code == 0
            && !heard.contains("rejected item")
            && !heard.contains("rejected note")
            && !heard.contains("rejected edge")
            && !heard.contains("still owed");
        if clean || round == REPLY_ROUNDS || session.is_empty() {
            break heard;
        }
        round += 1;
        stage(
            id,
            "reviewing",
            "lookout rejected part of the reply; the reviewer is fixing it",
        );
        let ask = format!(
            "lookout findings add said:\n\n{heard}\n\nFix what it names and reply with the whole corrected JSON object again, and nothing else."
        );
        said = claude(
            &wt,
            &ask,
            &job.model,
            &job.depth,
            &tools,
            Some(depth_guide(&job.depth)),
            Some(&session),
            SLOW,
            Some(id),
        )?
        .1;
    };
    // Exit 3: no reviewer ever reported. The run ended without findings.
    let gate = lookout(&wt, &["gate", &rid])?;
    if gate.code == 3 {
        return Err(format!(
            "the reviewer's findings were not accepted: {}",
            heard.chars().take(300).collect::<String>()
        ));
    }
    // Exit 4: the reviewer's notes rest on assumptions nobody has checked.
    // A panel's workflow runs its own claims phase; one reviewer's are
    // checked here, by a fresh agent that never saw the review.
    if gate.code == 4 && !panel {
        check_claims(id, &wt, &rid, &job)?;
    }
    refresh(id);
    stage(id, "ready", "review done");
    Ok(())
}

/// The claims check: ONE fresh agent, briefed with `lookout prompt --claims`,
/// tries to break each assumption the reviewer wrote, and its verdicts go
/// to `lookout claims add`, with the same fix rounds as the findings. A
/// claim left without a verdict keeps the gate at 4, which the review says.
fn check_claims(id: &str, wt: &Path, rid: &str, job: &Job) -> Result<(), String> {
    let brief = ok(Ok(lookout(wt, &["prompt", rid, "--claims", "--reply"])?), "lookout prompt --claims")?;
    stage(id, "claims", "a fresh agent is checking the reviewer's cross-system assumptions");
    let (session, mut said) = claude(
        wt,
        &brief,
        &job.model,
        &job.depth,
        REVIEWER_TOOLS,
        Some(depth_guide(&job.depth)),
        None,
        REVIEW_TIME,
        Some(id),
    )?;
    let mut round = 0;
    loop {
        stage(id, "claims", "saving the claims check's verdicts");
        let o = exec("lookout", &["claims", "add", rid, "-"], Some(wt), Some(&said), QUICK)?;
        let heard = format!("{}\n{}", o.out.trim(), o.err.trim()).trim().to_string();
        note(id, &heard.chars().take(600).collect::<String>());
        let clean = o.code == 0 && !heard.contains("rejected item") && !heard.contains("still owed");
        if clean || round == REPLY_ROUNDS || session.is_empty() {
            break;
        }
        round += 1;
        stage(id, "claims", "lookout rejected part of the verdicts; the claims agent is fixing them");
        let ask = format!(
            "lookout claims add said:\n\n{heard}\n\nFix what it names and reply with the whole corrected JSON object again, and nothing else."
        );
        said = claude(
            wt,
            &ask,
            &job.model,
            &job.depth,
            REVIEWER_TOOLS,
            Some(depth_guide(&job.depth)),
            Some(&session),
            SLOW,
            Some(id),
        )?
        .1;
    }
    if lookout(wt, &["gate", rid])?.code == 4 {
        note(id, "some assumptions still have no verdict: lookout gate answers 4 until they do");
    }
    Ok(())
}

/// lookout's review panel script, beside the engine `lookout engine` names.
fn panel_script(wt: &Path) -> Result<PathBuf, String> {
    let o = lookout(wt, &["engine"])?;
    let root = serde_json::from_str::<Value>(&o.out).ok()
        .and_then(|v| v.get("root").and_then(Value::as_str).map(PathBuf::from))
        .ok_or("lookout engine said nothing readable")?;
    let script = root.join("workflows").join("review.js");
    if script.is_file() {
        Ok(script)
    } else {
        Err(format!("this lookout ({}) has no review panel yet; update it, or pick One reviewer", root.display()))
    }
}

/// While a panel runs, its phase on the job's status line every two
/// seconds, read from the session's workflow run. Store true to stop.
fn watch_panel(id: &str, wt: &Path) -> Arc<std::sync::atomic::AtomicBool> {
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (flag, id, cwd) = (stop.clone(), id.to_string(), wt.display().to_string());
    std::thread::spawn(move || {
        while !flag.load(std::sync::atomic::Ordering::Relaxed) {
            let session = get(&id).map(|j| j.session).unwrap_or_default();
            if let Some(ctx) = (!session.is_empty()).then(|| crew_core::runs::context_for(&session, &cwd)).flatten() {
                if let Some(p) = panel_phase(&crew_core::runs::claude_workflow::adapter(&ctx)) {
                    update(&id, |j| j.activity = p);
                }
            }
            std::thread::sleep(Duration::from_secs(2));
        }
    });
    stop
}

/// A models profile's env, resolved from the app's own environment, with
/// `wt`'s repo file read beside the person's.
fn profile_env(name: &str, wt: &Path) -> Result<Vec<(String, String)>, String> {
    let reg = crew_core::harness::Registry::load(Some(wt))?;
    let pick = reg.pick(Some(name))?;
    if pick.profile.is_none() {
        return Err(format!("{name} is a harness, not a profile: a review runs Claude Code"));
    }
    let env = pick.resolved_env(&|n| std::env::var(n).ok().filter(|v| !v.is_empty())).map_err(|e| format!("profile {name}: {e}"))?;
    // A configDir gets your settings and plugins linked in before the run.
    for n in crew_core::harness::prepare_notes(&pick) {
        eprintln!("review: {n}");
    }
    Ok(env)
}

/// The profiles the review form offers after Claude's aliases: the
/// person's models file (a repo's is read once the review has a worktree).
/// Err when the file is refused (a key in it, a bad shape), so the form
/// says why it offers no profiles instead of quietly offering none.
#[seamux_ipc::command]
pub async fn review_profiles() -> Result<Vec<String>, String> {
    seamux_ipc::async_runtime::spawn_blocking(|| {
        crew_core::harness::Registry::load(None).map(|r| r.profiles.iter().filter(|p| p.harness == "claude").map(|p| p.name.clone()).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One headless Claude turn in `wt`. Returns its session id and final text.
/// With `watch`, each tool call it makes is shown on that job as it happens.
#[allow(clippy::too_many_arguments)]
fn claude(
    wt: &Path,
    prompt: &str,
    model: &str,
    effort: &str,
    tools: &str,
    guide: Option<&str>,
    resume: Option<&str>,
    limit: Duration,
    watch: Option<&str>,
) -> Result<(String, String), String> {
    let mut args: Vec<&str> = vec![
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--allowedTools",
        tools,
        "--disallowedTools",
        NEVER,
    ];
    // A profile sets the model itself (ANTHROPIC_MODEL and its slots).
    let profile = profile_of(model);
    let env = match profile {
        Some(name) => profile_env(name, wt)?,
        None => Vec::new(),
    };
    if !model.is_empty() && profile.is_none() {
        args.extend(["--model", model]);
    }
    if DEPTHS.contains(&effort) {
        args.extend(["--effort", effort]);
    }
    if let Some(g) = guide {
        args.extend(["--append-system-prompt", g]);
    }
    if let Some(s) = resume {
        args.extend(["--resume", s]);
    }
    let on_line: Option<LineFn> = watch.map(|id| {
        let id = id.to_string();
        let panel = get(&id).map(|j| j.reviewer == "panel").unwrap_or(false);
        Box::new(move |line: &str| {
            let v = serde_json::from_str::<Value>(line).ok();
            // The session is known from the first event, so a panel's
            // progress can be read while the turn is still running.
            if let Some(s) = v.as_ref().filter(|v| v.get("type").and_then(Value::as_str) == Some("system"))
                .and_then(|v| v.get("session_id")).and_then(Value::as_str)
            {
                let s = s.to_string();
                update(&id, |j| if j.session.is_empty() { j.session = s });
            }
            if panel {
                return;
            }
            if let Some(a) = v.as_ref().and_then(activity_of) {
                update(&id, |j| j.activity = a);
            }
        }) as LineFn
    });
    let o = exec_lines_env("claude", &args, Some(wt), Some(prompt), limit, on_line, watch, &env)?;
    if let Some(id) = watch {
        update(id, |j| j.activity.clear());
    }
    // The last event is the result: {"type":"result","result":..,"session_id":..}.
    let v = o
        .out
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|v| v.get("type").and_then(Value::as_str) == Some("result"))
        .ok_or_else(|| {
            format!(
                "claude said something unreadable: {}",
                o.err.trim().chars().take(300).collect::<String>()
            )
        })?;
    let text = v
        .get("result")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if o.code != 0 || v.get("is_error").and_then(Value::as_bool) == Some(true) {
        return Err(format!(
            "claude stopped: {}",
            text.chars().take(400).collect::<String>()
        ));
    }
    Ok((
        v.get("session_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        text,
    ))
}

/// A stream-json event's last tool call, in a few words: "reading shell.rs".
fn activity_of(v: &Value) -> Option<String> {
    if v.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let call = v
        .pointer("/message/content")?
        .as_array()?
        .iter()
        .rev()
        .find(|c| c.get("type").and_then(Value::as_str) == Some("tool_use"))?;
    let input = call.get("input").cloned().unwrap_or(Value::Null);
    let arg = |k: &str| {
        input
            .get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let base = |p: String| p.rsplit('/').next().unwrap_or("").to_string();
    let short = |t: String| {
        let t = t.lines().next().unwrap_or("").to_string();
        if t.chars().count() > 70 {
            format!("{}…", t.chars().take(70).collect::<String>())
        } else {
            t
        }
    };
    Some(
        match call.get("name").and_then(Value::as_str).unwrap_or("") {
            "Read" => format!("reading {}", base(arg("file_path"))),
            "Edit" | "MultiEdit" => format!("editing {}", base(arg("file_path"))),
            "Write" => format!("writing {}", base(arg("file_path"))),
            "Grep" => format!("searching for {}", short(arg("pattern"))),
            "Glob" => format!("looking for {}", short(arg("pattern"))),
            "Bash" => format!("running {}", short(arg("command"))),
            other => format!("using {other}"),
        },
    )
}

/// What a review's worktree holds beyond the reviewed commit, read from git.
#[derive(Debug, Default, Clone, PartialEq)]
struct Work {
    /// Commits after `head_sha`.
    ahead: u32,
    /// Files with uncommitted edits, untracked ones included.
    changed: u32,
    /// The worktree's HEAD sha, or "" when there is no worktree.
    head: String,
}

/// Read `wt`'s commits past `head_sha` and its uncommitted files. A worktree
/// that is not there holds nothing; one git can't read is an error, so a
/// caller about to delete it stops rather than guess.
fn work_in(wt: &Path, head_sha: &str) -> Result<Work, String> {
    if wt.as_os_str().is_empty() || !wt.join(".git").exists() {
        return Ok(Work::default());
    }
    let head = git(wt, &["rev-parse", "HEAD"])?.trim().to_string();
    let ahead = if head_sha.is_empty() {
        0
    } else {
        let n = git(wt, &["rev-list", "--count", &format!("{head_sha}..HEAD")])?;
        n.trim()
            .parse()
            .map_err(|_| format!("git rev-list: not a count: {}", n.trim()))?
    };
    let changed = git(wt, &["status", "--porcelain", "--untracked-files=all"])?
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count() as u32;
    Ok(Work { ahead, changed, head })
}

/// Whether `j`'s push still covers `head`.
fn still_pushed(j: &Job, head: &str) -> bool {
    j.pushed && !j.pushed_sha.is_empty() && j.pushed_sha == head
}

/// Copy `w` onto the card. Once HEAD moves off what was pushed (new commits,
/// an amend, a rebase), it is not pushed any more.
fn apply(x: &mut Job, w: &Work) {
    if !w.head.is_empty() && !still_pushed(x, &w.head) {
        x.pushed = false;
    }
    x.ahead = w.ahead;
    x.changed = w.changed;
    x.dirty = w.changed > 0;
}

/// Commits in `w` that are not on the branch yet.
fn unpushed(j: &Job, w: &Work) -> u32 {
    if still_pushed(j, &w.head) {
        0
    } else {
        w.ahead
    }
}

/// "3 files with uncommitted edits and 1 unpushed commit", or "" for none.
fn at_stake_text(changed: u32, unpushed: u32) -> String {
    let s = |n: u32| if n == 1 { "" } else { "s" };
    let mut parts = Vec::new();
    if changed > 0 {
        parts.push(format!("{changed} file{} with uncommitted edits", s(changed)));
    }
    if unpushed > 0 {
        parts.push(format!("{unpushed} unpushed commit{}", s(unpushed)));
    }
    parts.join(" and ")
}

/// What deleting `j`'s worktree would lose, read from git now rather than the
/// card (which only a pipeline or a fix refreshes). The card is updated too,
/// so the page shows it. Returns (changed files, unpushed commits), or why git
/// couldn't read the worktree.
fn at_stake(j: &Job) -> Result<(u32, u32), String> {
    let w = work_in(Path::new(&j.wt), &j.head_sha)?;
    let lost = unpushed(j, &w);
    update(&j.id, |x| apply(x, &w));
    Ok((w.changed, lost))
}

/// Why `remove_review` won't delete yet, given what git found (`found`: changed
/// files and unpushed commits, or why it couldn't read the worktree) and what
/// the person confirmed losing. None: go ahead.
fn refuse_remove(
    found: &Result<(u32, u32), String>,
    files: u32,
    commits: u32,
    unreadable: bool,
) -> Option<String> {
    match found {
        Err(e) if !unreadable => Some(format!(
            "{UNREADABLE} ({e}), so nothing was deleted. Remove again to delete it and whatever it holds."
        )),
        Err(_) => None,
        Ok((changed, lost)) if *changed > files || *lost > commits => Some(format!(
            "nothing was removed: its worktree has {}. Remove again to delete them.",
            at_stake_text(*changed, *lost)
        )),
        Ok(_) => None,
    }
}

/// How an unreadable worktree's refusal starts; the page looks for it.
const UNREADABLE: &str = "couldn't read its worktree";

/// Re-read what the worktree and the store now say.
fn refresh(id: &str) {
    let Ok(j) = get(id) else { return };
    let w = work_in(Path::new(&j.wt), &j.head_sha).unwrap_or_default();
    let mut open = std::collections::BTreeMap::new();
    if let Ok(v) = findings_of(&j) {
        for f in v.iter().filter(|f| is_open(f)) {
            *open
                .entry(
                    f.get("severity")
                        .and_then(Value::as_str)
                        .unwrap_or("minor")
                        .to_string(),
                )
                .or_insert(0) += 1;
        }
    }
    update(id, |j| {
        apply(j, &w);
        j.open = open;
    });
}

fn is_open(f: &Value) -> bool {
    !matches!(
        f.get("status").and_then(Value::as_str),
        Some("resolved" | "dismissed")
    )
}

fn items_of(j: &Job) -> Result<(Vec<Value>, Vec<Value>), String> {
    let s = ok(
        Ok(lookout(
            Path::new(&j.wt),
            &["findings", "list", &j.review_id, "--json"],
        )?),
        "lookout findings",
    )?;
    let v: Value = serde_json::from_str(&s).map_err(|e| e.to_string())?;
    let findings = v
        .get("findings")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let threads = v
        .get("threads")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok((findings, threads))
}

fn findings_of(j: &Job) -> Result<Vec<Value>, String> {
    Ok(items_of(j)?.0)
}

// ----------------------------------------------------------------- commands

#[seamux_ipc::command]
pub fn review_jobs() -> Vec<Job> {
    snapshot()
}

/// Async: it reads and deletes worktrees, which is too slow for the main thread.
#[seamux_ipc::command]
pub async fn review_start(input: String, depth: String, model: String, reviewer: Option<String>) -> Result<String, String> {
    let reviewer = reviewer.unwrap_or_else(|| "agent".into());
    seamux_ipc::async_runtime::spawn_blocking(move || start_review(input, depth, model, reviewer))
        .await
        .map_err(|e| e.to_string())?
}

fn start_review(input: String, depth: String, model: String, reviewer: String) -> Result<String, String> {
    let t = parse_target(&input)?;
    if t.what == What::Default {
        return Err("name a branch, a pull request or a commit: owner/repo@branch, owner/repo#123, or a /tree/, /pull/ or /commit/ URL".into());
    }
    if !DEPTHS.contains(&depth.as_str()) || !model_ok(&model) || !REVIEWERS.contains(&reviewer.as_str()) {
        return Err("unknown depth, model or reviewer".into());
    }
    // One card per branch or pull request: reviewing it again replaces the
    // old run (its worktree too), unless that run has work not yet pushed,
    // as git says now: edits made after the last fix are not on the card.
    let same: Vec<Job> = snapshot()
        .into_iter()
        .filter(|j| same_target(j, &t))
        .collect();
    for j in &same {
        if !j.busy.is_empty() || !matches!(j.status.as_str(), "ready" | "failed") {
            return Err("that one is still running".into());
        }
        if let Some(why) = orphan(j) {
            return Err(why);
        }
    }
    for j in &same {
        let (changed, lost) = at_stake(j).map_err(|e| {
            format!("couldn't read its last review's worktree ({e}). Remove that review first (Remove asks before deleting it).")
        })?;
        if changed > 0 || lost > 0 {
            return Err(format!(
                "its last review's worktree has {}. Commit and push them, or remove that review first (Remove asks before deleting them).",
                at_stake_text(changed, lost)
            ));
        }
    }
    for j in &same {
        discard(j);
    }
    let id = same.last().map(|j| j.id.clone()).unwrap_or_else(|| {
        format!(
            "{:x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        )
    });
    let job = Job {
        id: id.clone(),
        input: input.trim().to_string(),
        repo: t.repo.clone(),
        depth,
        model,
        reviewer,
        status: "resolving".into(),
        started: now(),
        stage_at: now(),
        ..Default::default()
    };
    {
        let mut g = jobs().lock().map_err(|e| e.to_string())?;
        g.retain(|x| !same.iter().any(|o| o.id == x.id));
        g.push(job);
        publish(&g);
    }
    let (jid, text) = (id.clone(), input);
    std::thread::spawn(move || {
        if let Err(e) = pipeline(&jid, &text) {
            stage(&jid, "failed", &e);
        }
    });
    Ok(id)
}

/// The review's findings, as lookout stores them.
#[seamux_ipc::command]
pub async fn review_findings(id: String) -> Result<Vec<Value>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || findings_of(&get(&id)?))
        .await
        .map_err(|e| e.to_string())?
}

/// Have the reviewer's session fix findings (`ids`, or every open blocker and
/// major when empty): left as edits in the worktree, or, with `commit`, as
/// commits. Nothing is pushed.
#[seamux_ipc::command]
pub fn review_fix(id: String, ids: Vec<String>, commit: bool) -> Result<(), String> {
    if ids
        .iter()
        .any(|i| !i.chars().all(|c| c.is_ascii_alphanumeric()))
    {
        return Err("bad finding id".into());
    }
    let j = claim(&id, if commit { "fixing" } else { "editing" })?;
    std::thread::spawn(move || {
        let which = if ids.is_empty() {
            "every open blocker and major finding".to_string()
        } else {
            format!("findings {}", ids.join(", "))
        };
        let end = if commit {
            "Make one commit per fix, its message naming the finding. Do not push."
        } else {
            "Do not commit; leave the changes in the working tree."
        };
        let prompt = format!(
            "Fix {which} of review {rid} in this worktree. For each, make the smallest change that fixes it, then run `lookout address {rid} <id> \"<what changed>\"`. \
             If a finding is wrong, say so with `lookout reply {rid} <id> \"<why>\"` and change nothing. Never resolve or dismiss a finding. {end}",
            rid = j.review_id
        );
        let tools = format!("{EDITOR_TOOLS}{}", if commit { COMMIT_TOOLS } else { "" });
        let resume = (!j.session.is_empty()).then_some(j.session.as_str());
        match claude(
            Path::new(&j.wt),
            &prompt,
            &j.model,
            &j.depth,
            &tools,
            None,
            resume,
            REVIEW_TIME,
            Some(&j.id),
        ) {
            Ok((s, said)) => {
                note(&j.id, &said.chars().take(600).collect::<String>());
                update(&j.id, |x| {
                    if !s.is_empty() {
                        x.session = s;
                    }
                });
            }
            Err(e) => note(&j.id, &e),
        }
        refresh(&j.id);
        release(&j.id);
    });
    Ok(())
}

/// Post findings or comments `ids` as one GitHub review on the pull request,
/// through `lookout gh post`: pinned to the commit they were read on, a line
/// GitHub won't take folded into one body, and each comment's id kept on its
/// item so the review page shows GitHub's replies under it. Optional `intro`
/// and per-item `notes` carry the reviewer's own commentary.
#[seamux_ipc::command]
pub fn review_post(
    id: String,
    ids: Vec<String>,
    intro: Option<String>,
    notes: Option<std::collections::BTreeMap<String, String>>,
) -> Result<(), String> {
    let j = get(&id)?;
    if j.pr.is_none() {
        return Err(if j.commit.is_empty() { "this branch has no open pull request to comment on" } else { "a commit has no pull request to comment on" }.into());
    }
    if ids.is_empty() {
        return Err("pick at least one finding or comment".into());
    }
    // lookout refuses an item already posted, and a refusal would sink the
    // whole post: leave those out, and say so.
    let (findings, threads) = items_of(&j)?;
    let posted: Vec<String> = findings
        .iter()
        .chain(threads.iter())
        .filter(|f| f.get("github").and_then(|g| g.get("postedAt")).is_some())
        .filter_map(|f| f.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let (ids, skip): (Vec<String>, Vec<String>) = ids.into_iter().partition(|i| !posted.contains(i));
    if ids.is_empty() {
        return Err(format!("{} already posted: nothing new to post", skip.join(", ")));
    }
    let j = claim(&id, "commenting")?;
    let intro = intro.unwrap_or_default();
    let notes = notes.unwrap_or_default();
    std::thread::spawn(move || {
        if !skip.is_empty() {
            note(&j.id, &format!("left out, already posted: {}", skip.join(", ")));
        }
        match post_via_lookout(Path::new(&j.wt), &j.review_id, &ids, &intro, &notes) {
            Ok(url) => {
                note(&j.id, &format!("posted: {url}"));
                update(&j.id, |x| x.posted = url);
            }
            Err(e) => note(&j.id, &e),
        }
        release(&j.id);
        refresh(&j.id);
    });
    Ok(())
}

/// `lookout gh post <rid> <ids…>` in `dir`: the URL of the GitHub review it made.
fn post_via_lookout(
    dir: &Path,
    rid: &str,
    ids: &[String],
    intro: &str,
    notes: &std::collections::BTreeMap<String, String>,
) -> Result<String, String> {
    let mut args: Vec<&str> = vec!["gh", "post", rid];
    args.extend(ids.iter().map(String::as_str));
    let has_notes = notes.values().any(|v| !v.trim().is_empty());
    let trim_intro = intro.trim();
    let payload;
    let stdin = if has_notes || trim_intro.starts_with('-') {
        args.extend(["--post-json", "-", "--json"]);
        payload = serde_json::json!({ "intro": intro, "notes": notes }).to_string();
        Some(payload.as_str())
    } else {
        if !trim_intro.is_empty() {
            args.extend(["--intro", trim_intro]);
        }
        args.push("--json");
        None
    };
    let res = ok(Ok(exec("lookout", &args, Some(dir), stdin, QUICK)?), "lookout gh post");
    let out = match res {
        Ok(s) => s,
        Err(e) if stdin.is_some() && e.contains("not a finding or comment id: -") => {
            return Err("the installed `lookout` CLI is older than this app (does not support --post-json); run `lookout setup` from the updated checkout".into());
        }
        Err(e) => return Err(e),
    };
    let v: Value = serde_json::from_str(&out).unwrap_or(Value::Null);
    Ok(v.get("url").and_then(Value::as_str).filter(|u| !u.is_empty()).unwrap_or("posted").to_string())
}

/// Push the fix commits to the branch they came from. Never forced: a branch
/// that moved since the review refuses it and says so.
#[seamux_ipc::command]
pub fn review_push(id: String) -> Result<(), String> {
    let j = get(&id)?;
    if j.cross {
        return Err("this pull request is from a fork; the fixes stay local".into());
    }
    if j.branch.is_empty() {
        return Err("this review is of one commit, not a branch; the fixes stay local".into());
    }
    if j.ahead == 0 {
        return Err("there are no fix commits to push".into());
    }
    if j.dirty {
        return Err("there are uncommitted edits; commit them (Fix) or discard them first".into());
    }
    let j = claim(&id, "pushing")?;
    std::thread::spawn(move || {
        // Push the sha read here, so what is recorded is what went out.
        let r = git(Path::new(&j.wt), &["rev-parse", "HEAD"]).and_then(|sha| {
            let sha = sha.trim().to_string();
            git(
                Path::new(&j.wt),
                &["push", &j.remote, &format!("{sha}:refs/heads/{}", j.branch)],
            )
            .map(|_| sha)
        });
        match r {
            Ok(sha) => {
                note(
                    &j.id,
                    &format!("pushed {} commit(s) to {}", j.ahead, j.branch),
                );
                update(&j.id, |x| {
                    x.pushed = true;
                    x.pushed_sha = sha;
                });
            }
            Err(e) => note(&j.id, &e),
        }
        release(&j.id);
    });
    Ok(())
}

/// Forget a review and delete its worktree. `files` and `commits` are the
/// uncommitted files and unpushed commits the person's confirm named;
/// `unreadable`, that they confirmed deleting a worktree git couldn't read.
/// If git now finds more than they confirmed, nothing is removed and the card
/// is updated so they can confirm again with it named.
#[seamux_ipc::command]
pub async fn review_remove(
    id: String,
    files: u32,
    commits: u32,
    unreadable: bool,
) -> Result<(), String> {
    seamux_ipc::async_runtime::spawn_blocking(move || remove_review(&id, files, commits, unreadable))
        .await
        .map_err(|e| e.to_string())?
}

fn remove_review(id: &str, files: u32, commits: u32, unreadable: bool) -> Result<(), String> {
    let j = get(id)?;
    if !j.busy.is_empty() || !matches!(j.status.as_str(), "ready" | "failed") {
        return Err("it is still running".into());
    }
    if let Some(why) = orphan(&j) {
        return Err(why);
    }
    if let Some(why) = refuse_remove(&at_stake(&j), files, commits, unreadable) {
        return Err(why);
    }
    discard(&j);
    let mut g = jobs().lock().map_err(|e| e.to_string())?;
    g.retain(|x| x.id != id);
    publish(&g);
    Ok(())
}

/// Whether job `j` reviews what `t` names: the same pull request, branch or
/// commit.
fn same_target(j: &Job, t: &Target) -> bool {
    if !j.repo.eq_ignore_ascii_case(&t.repo) {
        return false;
    }
    match &t.what {
        // Not known to be one until GitHub answers; until then, as it was asked for.
        What::Pr(n) => j.pr == Some(*n) || (j.pr.is_none() && j.branch.is_empty() && parse_target(&j.input).is_ok_and(|o| o.what == t.what)),
        What::Branch(b) => {
            j.branch == *b
                || (j.branch.is_empty() && parse_target(&j.input).is_ok_and(|o| o.what == t.what))
        }
        What::Commit(c) => j.commit.starts_with(c.as_str()) || parse_target(&j.input).is_ok_and(|o| o.what == t.what),
        What::Default => false,
    }
}

/// Delete a job's worktree, its fetched refs and its folder. Not the review.
fn discard(j: &Job) {
    if !j.wt.is_empty() && !j.clone.is_empty() {
        let _ = git(
            Path::new(&j.clone),
            &["worktree", "remove", "--force", &j.wt],
        );
    }
    if !j.clone.is_empty() {
        for k in ["head", "base"] {
            let _ = git(
                Path::new(&j.clone),
                &["update-ref", "-d", &format!("refs/seamux/{}/{k}", j.id)],
            );
        }
    }
    let _ = std::fs::remove_dir_all(base_dir().join(&j.id));
}

/// Something to review, offered under the input.
#[derive(Clone, Serialize)]
pub struct Pick {
    /// What goes in the input: owner/repo#12 or owner/repo@branch.
    pub input: String,
    pub repo: String,
    pub title: String,
    /// Unix seconds of the last change.
    pub updated: u64,
}

#[derive(Serialize, Default)]
pub struct Picks {
    /// Open pull requests waiting on your review, newest five.
    pub requested: Vec<Pick>,
    /// Your own open pull requests, newest five.
    pub mine: Vec<Pick>,
    /// Pushed branches in local clones, newest five.
    pub branches: Vec<Pick>,
    /// Why GitHub could not be asked, when it could not.
    pub problem: String,
}

/// Unix seconds of a UTC ISO time ("2026-10-26T12:21:17Z"; GitHub's and lookout's).
pub(crate) fn iso_secs(t: &str) -> u64 {
    crew_store::epoch19(t).map(|s| s.max(0) as u64).unwrap_or(0)
}

fn search_prs(who: &str) -> Result<Vec<Pick>, String> {
    let s = gh(
        &[
            "search",
            "prs",
            who,
            "--state=open",
            "--sort=updated",
            "--limit",
            "5",
            "--json",
            "number,title,repository,updatedAt",
        ],
        None,
    )?;
    let v: Value = serde_json::from_str(&s).map_err(|e| e.to_string())?;
    Ok(v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let repo = p
                        .pointer("/repository/nameWithOwner")?
                        .as_str()?
                        .to_string();
                    let n = p.get("number")?.as_u64()?;
                    Some(Pick {
                        input: format!("{repo}#{n}"),
                        title: p
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        updated: iso_secs(p.get("updatedAt").and_then(Value::as_str).unwrap_or("")),
                        repo,
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

/// Branches with an upstream on a GitHub remote, across the local clones.
fn recent_branches() -> Vec<Pick> {
    let roots: Vec<PathBuf> = match std::env::var("SEAMUX_REVIEW_ROOTS") {
        Ok(v) if !v.is_empty() => v.split(':').map(PathBuf::from).collect(),
        _ => vec![crew_core::py::home().join("code")],
    };
    let mut out: Vec<Pick> = Vec::new();
    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for e in entries.flatten() {
            let p = e.path();
            if !p.join(".git").is_dir() {
                continue;
            }
            let Ok(remotes) = git(&p, &["remote", "-v"]) else {
                continue;
            };
            let Ok(refs) = git(
                &p,
                &[
                    "for-each-ref",
                    "--sort=-committerdate",
                    "--count=8",
                    "--format=%(committerdate:unix)\t%(upstream:remotename)\t%(upstream:lstrip=3)\t%(subject)",
                    "refs/heads",
                ],
            ) else {
                continue;
            };
            for line in refs.lines() {
                let f: Vec<&str> = line.splitn(4, '\t').collect();
                let [when, remote, branch, subject] = f[..] else {
                    continue;
                };
                if remote.is_empty() || branch.is_empty() || matches!(branch, "main" | "master") {
                    continue;
                }
                let Some(repo) = github_repo(&remotes, remote) else {
                    continue;
                };
                out.push(Pick {
                    input: format!("{repo}@{branch}"),
                    repo,
                    title: subject.to_string(),
                    updated: when.parse().unwrap_or(0),
                });
            }
        }
    }
    out.sort_by_key(|o| std::cmp::Reverse(o.updated));
    out.dedup_by(|a, b| a.input == b.input);
    out.truncate(5);
    out
}

/// owner/repo of `remote` in `git remote -v` output, when it is on GitHub.
fn github_repo(remotes: &str, remote: &str) -> Option<String> {
    remotes.lines().find_map(|l| {
        let mut it = l.split_whitespace();
        if it.next()? != remote {
            return None;
        }
        let url = it.next()?;
        let rest = url
            .strip_prefix("https://github.com/")
            .or_else(|| url.strip_prefix("git@github.com:"))
            .or_else(|| url.strip_prefix("ssh://git@github.com/"))?;
        let r = rest.trim_end_matches('/').trim_end_matches(".git");
        (r.split('/').count() == 2).then(|| r.to_string())
    })
}

#[seamux_ipc::command]
pub async fn review_suggest() -> Picks {
    seamux_ipc::async_runtime::spawn_blocking(|| {
        let mut p = Picks::default();
        match search_prs("--review-requested=@me") {
            Ok(v) => p.requested = v,
            Err(e) => p.problem = e,
        }
        if let Ok(v) = search_prs("--author=@me") {
            p.mine = v;
        }
        p.branches = recent_branches();
        p
    })
    .await
    .unwrap_or_default()
}

/// A lookout review the app did not run: one opened from a terminal session.
#[derive(Clone, Serialize)]
pub struct Other {
    pub id: String,
    pub title: String,
    /// The checkout it was opened in, and its branch.
    pub root: String,
    pub branch: String,
    /// Unix seconds of its last change.
    pub updated: u64,
    /// Findings not resolved or dismissed, by severity.
    pub open: std::collections::BTreeMap<String, u32>,
    /// Its pull request, once `lookout gh sync` has linked it.
    pub gh: Option<GhSummary>,
    /// What `covers` goes by: how its diff was named, the ref it was compared
    /// with, the last commit it read, and its pull request's branch.
    #[serde(skip)]
    kind: String,
    #[serde(skip)]
    base: String,
    #[serde(skip)]
    head: String,
    #[serde(skip)]
    head_ref: String,
}

/// The newest terminal reviews, and `also`, one asked for by its id, however
/// old it is. Each record is re-read only when it changes.
#[seamux_ipc::command]
pub async fn review_others(also: Option<String>) -> Vec<Other> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let mut n = 0;
        others()
            .into_iter()
            .filter(|o| {
                n += 1;
                n <= 12 || also.as_deref() == Some(o.id.as_str())
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// A review that covers a pull request, a branch or a commit.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Covering {
    /// As the Lookout tab names it: job:<id>, or other:<review id>.
    pub key: String,
    pub title: String,
    /// running, failed or done.
    pub state: String,
    pub open: std::collections::BTreeMap<String, u32>,
    pub updated: u64,
    /// The pull request it is of, when a commit was asked about and this is
    /// the review of the pull request it merged.
    pub merged: Option<u32>,
    /// Commits the pull request has gained since, when known.
    pub behind: Option<u64>,
}

#[derive(Serialize, Default)]
pub struct Coverings {
    pub list: Vec<Covering>,
    pub more: usize,
}

/// How many reviews of one thing are listed.
const COVERING_MAX: usize = 3;

/// The reviews on this Mac of what the GitHub page at `url` shows, the ones
/// running and then the newest first. `branch` is a pull request's branch,
/// when the caller knows it, and `subject` a commit's first line.
#[seamux_ipc::command]
pub async fn review_of(url: String, branch: String, subject: String) -> Result<Coverings, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let t = parse_target(&url)?;
        let mut w = Wanted { branch, merged: merged_pr(&subject).filter(|_| matches!(t.what, What::Commit(_))), t };
        let slug = |root: &str| repo_of(Path::new(root));
        // GitHub's search leaves a pull request's branch out, and a review not
        // linked to its pull request yet is known only by that.
        if let (true, What::Pr(n)) = (w.branch.is_empty(), &w.t.what) {
            w.branch = branch_of_pr(&w.t.repo, *n);
        }
        let mut list: Vec<Covering> = snapshot().iter().filter_map(|j| covering_job(j, &w)).collect();
        list.extend(others().iter().filter_map(|o| covering(o, &w, &slug)));
        Ok(newest(list))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// How long the reviews already found wait for a pull request's branch.
const BRANCH_WAIT: Duration = Duration::from_secs(3);

/// Pull request `n`'s branch, as gh says it, asked once: it never changes. ""
/// when gh can't say, and then only the reviews linked to it are found.
fn branch_of_pr(repo: &str, n: u32) -> String {
    static KNOWN: Mutex<std::collections::BTreeMap<String, String>> = Mutex::new(std::collections::BTreeMap::new());
    let key = format!("{}#{n}", repo.to_lowercase());
    if let Some(b) = KNOWN.lock().ok().and_then(|k| k.get(&key).cloned()) {
        return b;
    }
    let args = ["pr", "view", &n.to_string(), "-R", repo, "--json", "headRefName", "--jq", ".headRefName"];
    let Ok(said) = ok(exec("gh", &args, None, None, BRANCH_WAIT), "gh pr") else { return String::new() };
    let b = said.trim().to_string();
    if let Ok(mut k) = KNOWN.lock() {
        k.insert(key, b.clone());
    }
    b
}

/// What a review is looked for of.
struct Wanted {
    t: Target,
    branch: String,
    merged: Option<u32>,
}

fn newest(mut list: Vec<Covering>) -> Coverings {
    list.sort_by_key(|c| (c.state != "running", std::cmp::Reverse(c.updated)));
    let more = list.len().saturating_sub(COVERING_MAX);
    list.truncate(COVERING_MAX);
    Coverings { list, more }
}

fn covering_job(j: &Job, w: &Wanted) -> Option<Covering> {
    let here = j.repo.eq_ignore_ascii_case(&w.t.repo);
    let same = same_target(j, &w.t) || here && match &w.t.what {
        // Reviewed by its branch, before it was a pull request.
        What::Pr(_) => j.pr.is_none() && !w.branch.is_empty() && j.branch == w.branch,
        What::Commit(c) => j.head_sha.starts_with(c.as_str()),
        _ => false,
    };
    let merged = (!same && here).then_some(w.merged).flatten().filter(|n| j.pr == Some(*n));
    if !same && merged.is_none() {
        return None;
    }
    let state = match j.status.as_str() {
        "ready" => "done",
        "failed" => "failed",
        _ => "running",
    };
    let name = match (j.pr, j.commit.get(..9)) {
        (Some(n), _) => format!("PR #{n}"),
        (_, Some(c)) => format!("commit {c}"),
        _ if j.branch.is_empty() => j.input.clone(),
        _ => j.branch.clone(),
    };
    Some(Covering { key: format!("job:{}", j.id), title: format!("{} \u{b7} {name}", j.repo), state: state.into(), open: j.open.clone(), updated: j.stage_at.max(j.started), merged, behind: None })
}

/// Whether terminal review `o` is one of what `w` names. A branch is matched
/// by its name, so then `slug` says which repo the review's checkout is of.
fn covering(o: &Other, w: &Wanted, slug: &dyn Fn(&str) -> Option<String>) -> Option<Covering> {
    let gh = o.gh.as_ref();
    let linked = gh.is_some_and(|g| g.repo.eq_ignore_ascii_case(&w.t.repo));
    let of_pr = |n: u32| linked && gh.is_some_and(|g| g.pr == u64::from(n));
    let of_branch = |b: &str| {
        !b.is_empty()
            && (linked && o.head_ref == b
                // A review of main against origin/main is not one of the branch.
                || gh.is_none_or(|_| linked) && o.kind == "base" && o.branch == b && o.base.strip_prefix("origin/").unwrap_or(&o.base) != b
                    && (linked || slug(&o.root).is_some_and(|s| s.eq_ignore_ascii_case(&w.t.repo))))
    };
    let same = match &w.t.what {
        // A branch's name can be used again: another pull request's is not it.
        What::Pr(n) => of_pr(*n) || gh.is_none() && of_branch(&w.branch),
        What::Branch(b) => of_branch(b),
        What::Commit(c) => o.head.starts_with(c.as_str()),
        What::Default => false,
    };
    let merged = (!same).then_some(w.merged).flatten().filter(|n| of_pr(*n));
    (same || merged.is_some()).then(|| Covering { key: format!("other:{}", o.id), title: o.title.clone(), state: "done".into(), open: o.open.clone(), updated: o.updated, merged, behind: gh.and_then(|g| g.behind) })
}

/// The GitHub repo of a checkout. A worktree that is gone stood in
/// `<checkout>.worktrees`, so its checkout still says.
fn repo_of(root: &Path) -> Option<String> {
    let at = if root.is_dir() {
        root.to_path_buf()
    } else {
        root.ancestors().find_map(|a| Some(a.with_file_name(a.file_name()?.to_str()?.strip_suffix(".worktrees")?)))?
    };
    seamux_app::github::repo_at(&at).map(|r| r.slug)
}

/// Every terminal review, the newest first.
fn others() -> Vec<Other> {
    type Seen = std::collections::HashMap<PathBuf, (std::time::SystemTime, Option<Other>)>;
    static SEEN: OnceLock<Mutex<Seen>> = OnceLock::new();
    let dir = crew_board::review::reviews_dir();
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mine: std::collections::HashSet<String> =
        snapshot().into_iter().map(|j| j.review_id).collect();
    let app_wts = base_dir().to_string_lossy().into_owned();
    let mut cache = SEEN
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        if id.ends_with(".rows")
            || id.ends_with(".seen")
            || id.ends_with(".incoming")
            || id.starts_with("wake-")
            || mine.contains(id)
        {
            continue;
        }
        let path = e.path();
        let Ok(mtime) = e.metadata().and_then(|m| m.modified()) else {
            continue;
        };
        if !matches!(cache.get(&path), Some((t, _)) if *t == mtime) {
            let o = read_other(&path, id).filter(|o| !o.root.starts_with(&app_wts));
            cache.insert(path.clone(), (mtime, o));
        }
        if let Some((_, Some(o))) = cache.get(&path) {
            out.push(o.clone());
        }
    }
    out.sort_by_key(|o| std::cmp::Reverse(o.updated));
    out
}

fn read_other(path: &Path, id: &str) -> Option<Other> {
    let d: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let src = d.get("source")?;
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let mut open = std::collections::BTreeMap::new();
    for f in d
        .get("findings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|f| is_open(f))
    {
        *open.entry(s(f, "severity")).or_insert(0) += 1;
    }
    let title = s(&d, "title");
    Some(Other {
        id: id.to_string(),
        title: if title.is_empty() {
            id.to_string()
        } else {
            title
        },
        root: s(src, "root"),
        branch: s(src, "branch"),
        updated: iso_secs(&s(&d, "updatedAt")),
        open,
        gh: gh_summary(&d),
        kind: s(src, "kind"),
        base: s(src, "base"),
        // A diff from its own HEAD is of the work after that commit.
        head: match s(src, "kind").as_str() {
            "base" if s(src, "oldRev") != s(src, "head") => s(src, "head"),
            "range" => s(src, "newRev"),
            _ => String::new(),
        },
        head_ref: d.get("github").map(|g| s(g, "headRef")).unwrap_or_default(),
    })
}

fn other_record(id: &str) -> Result<Value, String> {
    if !seamux_app::review::id_ok(id) {
        return Err(format!("not a review id: {id}"));
    }
    let path = crew_board::review::reviews_dir().join(format!("{id}.json"));
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

/// A terminal review's findings, as lookout stores them.
#[seamux_ipc::command]
pub async fn review_other_findings(id: String) -> Result<Vec<Value>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let d = other_record(&id)?;
        Ok(d.get("findings").and_then(Value::as_array).cloned().unwrap_or_default())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Post a terminal review's findings or comments `ids` to its pull request,
/// from the checkout it was opened in. Returns `{ url, posted }` with the
/// GitHub review URL and the count actually posted.
#[seamux_ipc::command]
pub async fn review_other_post(
    id: String,
    ids: Vec<String>,
    intro: Option<String>,
    notes: Option<std::collections::BTreeMap<String, String>>,
) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        if ids.is_empty() {
            return Err("pick at least one finding or comment".to_string());
        }
        let d = other_record(&id)?;
        if gh_summary(&d).is_none() {
            return Err("this review is not linked to a pull request yet".into());
        }
        let root = d.get("source").and_then(|s| s.get("root")).and_then(Value::as_str).unwrap_or("");
        if root.is_empty() || !Path::new(root).is_dir() {
            return Err(format!("its checkout is gone: {root}"));
        }
        let empty = Vec::new();
        let posted: Vec<String> = d
            .get("findings")
            .and_then(Value::as_array)
            .unwrap_or(&empty)
            .iter()
            .chain(d.get("threads").and_then(Value::as_array).unwrap_or(&empty).iter())
            .filter(|f| f.get("github").and_then(|g| g.get("postedAt")).is_some())
            .filter_map(|f| f.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let ids: Vec<String> = ids.into_iter().filter(|i| !posted.contains(i)).collect();
        if ids.is_empty() {
            return Err("everything picked is already posted".to_string());
        }
        let intro = intro.unwrap_or_default();
        let notes = notes.unwrap_or_default();
        let url = post_via_lookout(Path::new(root), &id, &ids, &intro, &notes)?;
        Ok(serde_json::json!({ "url": url, "posted": ids.len() }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("seamux-review-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn pid_alive(pid: i32) -> bool {
        // SAFETY: signal 0 only asks.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    #[test]
    fn jobs_are_saved_whole_with_no_temp_file_left() {
        let d = scratch("save");
        let file = d.join("jobs.json");
        std::fs::write(&file, "[{\"id\":\"old\"}]").unwrap();
        let jobs = vec![Job { id: "a".into(), pgid: 42, ..Default::default() }, Job { id: "b".into(), ..Default::default() }];
        save_jobs(&file, &jobs);
        let back: Vec<Job> = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(back.iter().map(|j| (j.id.as_str(), j.pgid)).collect::<Vec<_>>(), [("a", 42), ("b", 0)]);
        let names: Vec<String> = std::fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["jobs.json"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_tool_left_holding_the_output_does_not_hold_the_run() {
        let d = scratch("linger");
        let pidf = d.join("pid");
        let script = format!("sleep 30 & echo $! > {}; echo hi", pidf.display());
        let t = Instant::now();
        let o = exec_lines("sh", &["-c", &script], None, None, Duration::from_secs(20), None, None).unwrap();
        assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
        assert_eq!((o.code, o.out.as_str()), (0, "hi\n"));
        let pid: i32 = std::fs::read_to_string(&pidf).unwrap().trim().parse().unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(!pid_alive(pid), "the lingering sleep was stopped with its group");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_timeout_stops_the_whole_process_group() {
        let d = scratch("timeout");
        let pidf = d.join("pid");
        let script = format!("sleep 30 & echo $! > {}; wait", pidf.display());
        let t = Instant::now();
        let e = exec_lines("sh", &["-c", &script], None, None, Duration::from_millis(400), None, None).err().unwrap();
        // Stopped at the deadline, not after the whole SIGTERM grace: the
        // killed leader is reaped while its group is waited on.
        assert!(t.elapsed() < Duration::from_millis(1500), "{:?}", t.elapsed());
        assert!(e.contains("was stopped"), "{e}");
        let pid: i32 = std::fs::read_to_string(&pidf).unwrap().trim().parse().unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(!pid_alive(pid), "the agent's tool died with it");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn lines_reach_the_watcher_without_their_ends() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s2 = seen.clone();
        let f: LineFn = Box::new(move |l: &str| s2.lock().unwrap().push(l.to_string()));
        let o = exec_lines("printf", &["a\\r\\nb\\nc"], None, None, Duration::from_secs(5), Some(f), None).unwrap();
        assert_eq!(o.out, "a\r\nb\nc");
        assert_eq!(*seen.lock().unwrap(), ["a", "b", "c"]);
    }

    #[test]
    fn a_reused_group_number_is_never_signalled() {
        let mut c = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        let pgid = c.id() as i32;
        let start = started_at(pgid);
        // Recorded with another start time: someone else's group now.
        stop_groups(&[(pgid, "Thu Jan  1 00:00:00 1970".into())], Duration::from_millis(100), Leader::Saved);
        stop_groups(&[(pgid, String::new())], Duration::from_millis(100), Leader::Saved);
        assert!(c.try_wait().unwrap().is_none(), "left alone");
        assert!(still_ours(pgid, &start, false));
        stop_groups(&[(pgid, start.clone())], Duration::from_secs(2), Leader::Saved);
        let t = Instant::now();
        while c.try_wait().unwrap().is_none() && t.elapsed() < Duration::from_secs(2) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(c.try_wait().unwrap().is_some(), "ours: stopped");
        // Leader reaped and gone: a remnant, which counts as ours.
        assert!(still_ours(pgid, &start, false));
    }

    #[test]
    fn a_held_child_is_stopped_without_a_start_time() {
        // As when ps did not answer at spawn: no start time recorded.
        let mut c = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        let pgid = c.id() as i32;
        stop_groups(&[(pgid, String::new())], Duration::from_secs(2), Leader::Held(&mut c));
        assert!(c.try_wait().unwrap().is_some(), "stopped and reaped");
        // Reaped by us with no process left on that pid: our remnant.
        assert!(still_ours(pgid, "", true));
        assert!(!still_ours(pgid, "", false));
    }

    #[test]
    fn nothing_starts_beside_an_agent_left_from_a_crash() {
        let ready = Job { status: "ready".into(), ..Default::default() };
        assert_eq!(claimable(&ready), Ok(()));
        assert!(claimable(&Job { busy: "fixing".into(), ..ready.clone() }).is_err());
        assert!(claimable(&Job { status: "failed".into(), ..ready.clone() }).is_err());
        // A fix agent from before a crash, still in its group: refused as
        // Remove and Re-review refuse.
        let mut c = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        let pgid = c.id() as i32;
        let left = Job { pgid, pgid_start: started_at(pgid), ..ready.clone() };
        let why = claimable(&left).unwrap_err();
        assert_eq!(Some(why), orphan(&left));
        let _ = c.kill();
        let _ = c.wait();
        assert_eq!(claimable(&left), Ok(()));
    }

    #[test]
    fn stop_signals_only_the_verified_old_agent() {
        let mut c = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        let pgid = c.id() as i32;
        let start = started_at(pgid);
        // Another start time, or none saved: a number someone else holds now.
        assert_eq!(verified_orphan(&Job { pgid, pgid_start: "Thu Jan  1 00:00:00 1970".into(), ..Default::default() }), None);
        assert_eq!(verified_orphan(&Job { pgid, ..Default::default() }), None);
        assert_eq!(verified_orphan(&Job::default()), None);
        let j = Job { pgid, pgid_start: start.clone(), ..Default::default() };
        let target = verified_orphan(&j).unwrap();
        assert_eq!(target, (pgid, start));
        // What stop_orphan does with it.
        stop_groups(&[target], Duration::from_secs(3), Leader::Saved);
        let t = Instant::now();
        while c.try_wait().unwrap().is_none() && t.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(c.try_wait().unwrap().is_some(), "stopped");
        assert_eq!(verified_orphan(&j), None);
    }

    #[test]
    fn lstart_reads_as_seconds() {
        assert_eq!(lstart_secs("Thu Jan  1 00:00:00 1970"), Some(0));
        assert_eq!(lstart_secs("Thu Oct 29 09:12:01 2026  "), Some(1_793_265_121));
        assert_eq!(lstart_secs("jeu 29 oct 09:12:01 2026"), None);
        assert_eq!(lstart_secs(""), None);
    }

    #[test]
    fn an_old_run_whose_leader_exited_still_counts_while_its_tools_run() {
        // The leader (sh) exits at once, leaving a tool (sleep) in its group.
        let mut c = Command::new("sh").args(["-c", "sleep 30 & exit 0"]).process_group(0).spawn().unwrap();
        let pgid = c.id() as i32;
        let start = started_at(pgid);
        c.wait().unwrap();
        assert!(started_at(pgid).is_empty(), "leader gone");
        let j = Job { pgid, pgid_start: start, ..Default::default() };
        assert!(still_running(&j) && orphan(&j).is_some());
        // Saved as starting after every member: some other run's number.
        let later = Job { pgid, pgid_start: "Thu Jan  1 00:00:00 2099".into(), ..Default::default() };
        assert!(!still_running(&later));
        // SAFETY: the group this test made.
        unsafe { libc::killpg(pgid, libc::SIGKILL) };
        let t = Instant::now();
        while group_alive(pgid) && t.elapsed() < Duration::from_secs(2) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!still_running(&j));
    }

    #[test]
    fn only_the_saved_run_is_an_orphan() {
        assert!(orphan(&Job::default()).is_none());
        assert!(orphan(&Job { pgid: 1, ..Default::default() }).is_none());
        // A live group led by an agent stand-in, started when the job says.
        let mut c = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        let pgid = c.id() as i32;
        let start = started_at(pgid);
        assert!(!start.is_empty());
        let j = Job { pgid, pgid_start: start, ..Default::default() };
        assert!(orphan(&j).is_some_and(|w| w.contains("still be working")));
        // The same number with another start time (a reused pid), or none
        // saved: some other group, ignored.
        assert!(orphan(&Job { pgid, pgid_start: "Thu Jan  1 00:00:00 1970".into(), ..Default::default() }).is_none());
        assert!(orphan(&Job { pgid, ..Default::default() }).is_none());
        let _ = c.kill();
        let _ = c.wait();
        assert!(orphan(&j).is_none());
    }

    #[test]
    fn activity_names_the_last_tool_call() {
        let v: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"content":[
                {"type":"text","text":"looking"},
                {"type":"tool_use","name":"Read","input":{"file_path":"/w/app/src/shell.rs"}}]}}"#,
        )
        .unwrap();
        assert_eq!(activity_of(&v).as_deref(), Some("reading shell.rs"));
        let bash: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"git diff HEAD~1\nmore"}}]}}"#,
        )
        .unwrap();
        assert_eq!(activity_of(&bash).as_deref(), Some("running git diff HEAD~1"));
        let text: Value = serde_json::from_str(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}"#,
        )
        .unwrap();
        assert_eq!(activity_of(&text), None);
        assert_eq!(activity_of(&serde_json::json!({"type": "result"})), None);
    }

    #[test]
    fn github_repo_reads_https_and_ssh_remotes() {
        let r = "origin\tgit@github.com:rickykoter/seamux.git (fetch)\n\
                 fork\thttps://github.com/someone/seamux (fetch)\n\
                 other\thttps://gitlab.com/a/b.git (fetch)\n";
        assert_eq!(github_repo(r, "origin").as_deref(), Some("rickykoter/seamux"));
        assert_eq!(github_repo(r, "fork").as_deref(), Some("someone/seamux"));
        assert_eq!(github_repo(r, "other"), None);
        assert_eq!(github_repo(r, "missing"), None);
    }

    #[test]
    fn iso_secs_reads_github_and_lookout_times() {
        assert_eq!(iso_secs("1970-01-02T00:00:00Z"), 86400);
        assert_eq!(iso_secs("1970-01-02T00:00:00.500Z"), 86400);
        assert_eq!(iso_secs("not a time"), 0);
    }

    /// A repo with one commit and a worktree of it, like a review's.
    fn repo_with_worktree(name: &str) -> (PathBuf, PathBuf, String) {
        let d = std::env::temp_dir().join(format!("seamux-review-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let (clone, wt) = (d.join("clone"), d.join("wt"));
        std::fs::create_dir_all(&clone).unwrap();
        let g = |dir: &Path, args: &[&str]| git(dir, args).unwrap();
        g(&clone, &["init", "-q", "-b", "main"]);
        std::fs::write(clone.join("a.txt"), "one\n").unwrap();
        g(&clone, &["add", "a.txt"]);
        g(&clone, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "one"]);
        let head = g(&clone, &["rev-parse", "HEAD"]).trim().to_string();
        g(&clone, &["worktree", "add", "-q", "--detach", wt.to_str().unwrap(), &head]);
        (d, wt, head)
    }

    #[test]
    fn work_in_reads_edits_and_commits_from_git_now() {
        let (d, wt, head) = repo_with_worktree("work");
        let w = work_in(&wt, &head).unwrap();
        assert_eq!((w.ahead, w.changed, w.head.as_str()), (0, 0, head.as_str()));
        // Edits made by hand (say in an editor), never seen by refresh().
        std::fs::write(wt.join("a.txt"), "two\n").unwrap();
        std::fs::create_dir_all(wt.join("new")).unwrap();
        std::fs::write(wt.join("new/b.txt"), "b\n").unwrap();
        assert_eq!(work_in(&wt, &head).unwrap().changed, 2);
        git(&wt, &["add", "-A"]).unwrap();
        git(&wt, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fix"]).unwrap();
        let w = work_in(&wt, &head).unwrap();
        assert_eq!((w.ahead, w.changed), (1, 0));
        assert_ne!(w.head, head);
        // A reviewed sha git doesn't have is an error, not "nothing ahead".
        assert!(work_in(&wt, "0123456789abcdef0123456789abcdef01234567").is_err());
        // No worktree (never made, or already gone): nothing to lose.
        assert_eq!(work_in(&d.join("missing"), &head).unwrap(), Work::default());
        assert_eq!(work_in(Path::new(""), &head).unwrap(), Work::default());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn unpushed_counts_commits_made_after_a_push() {
        let (d, wt, head) = repo_with_worktree("push");
        let commit = |args: &[&str]| {
            let mut a = vec!["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q"];
            a.extend_from_slice(args);
            git(&wt, &a).unwrap();
        };
        std::fs::write(wt.join("a.txt"), "fix\n").unwrap();
        git(&wt, &["add", "-A"]).unwrap();
        commit(&["-m", "fix"]);
        let w = work_in(&wt, &head).unwrap();
        // As review_push leaves it.
        let mut j = Job { ahead: 1, pushed: true, pushed_sha: w.head.clone(), ..Default::default() };
        assert_eq!(unpushed(&j, &w), 0);
        apply(&mut j, &w);
        assert!(j.pushed);
        // An amend keeps the count at 1 but is not what was pushed.
        std::fs::write(wt.join("a.txt"), "fix, amended\n").unwrap();
        git(&wt, &["add", "-A"]).unwrap();
        commit(&["--amend", "-m", "fix"]);
        let w = work_in(&wt, &head).unwrap();
        assert_eq!(w.ahead, 1);
        assert_eq!(unpushed(&j, &w), 1);
        apply(&mut j, &w);
        assert!(!j.pushed);
        // A card pushed before pushed_sha existed counts as unpushed.
        let old = Job { ahead: 1, pushed: true, ..Default::default() };
        assert_eq!(unpushed(&old, &w), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn remove_refuses_more_than_was_confirmed() {
        // Confirmed exactly what is there, or more: go ahead.
        assert_eq!(refuse_remove(&Ok((0, 0)), 0, 0, false), None);
        assert_eq!(refuse_remove(&Ok((2, 1)), 2, 1, false), None);
        // Edits made after the confirm was drawn.
        let why = refuse_remove(&Ok((3, 1)), 2, 1, false).unwrap();
        assert!(why.starts_with("nothing was removed"), "{why}");
        assert!(why.contains("3 files with uncommitted edits"), "{why}");
        assert!(refuse_remove(&Ok((0, 2)), 0, 1, false).is_some());
        // An unreadable worktree: refused until confirmed as such.
        let bad: Result<(u32, u32), String> = Err("git status: corrupt".into());
        let why = refuse_remove(&bad, 0, 0, false).unwrap();
        assert!(why.starts_with(UNREADABLE) && why.contains("corrupt"), "{why}");
        assert_eq!(refuse_remove(&bad, 0, 0, true), None);
        // `unreadable` alone does not cover work git can read.
        assert!(refuse_remove(&Ok((1, 0)), 0, 0, true).is_some());
    }

    #[test]
    fn at_stake_text_names_what_is_lost() {
        assert_eq!(at_stake_text(0, 0), "");
        assert_eq!(at_stake_text(1, 0), "1 file with uncommitted edits");
        assert_eq!(at_stake_text(3, 2), "3 files with uncommitted edits and 2 unpushed commits");
    }

    #[test]
    fn same_target_matches_a_pr_or_its_branch() {
        let j = Job {
            repo: "rickykoter/seamux".into(),
            pr: Some(100),
            branch: "app-open-at-login".into(),
            ..Default::default()
        };
        let t = |s: &str| parse_target(s).unwrap();
        assert!(same_target(&j, &t("rickykoter/seamux#100")));
        assert!(same_target(&j, &t("RickyKoter/seamux@app-open-at-login")));
        assert!(!same_target(&j, &t("rickykoter/seamux#101")));
        assert!(!same_target(&j, &t("rickykoter/other#100")));
        let early = Job { input: "https://github.com/o/n/pull/7".into(), repo: "o/n".into(), status: "failed".into(), ..Default::default() };
        assert!(same_target(&early, &t("o/n#7")) && !same_target(&early, &t("o/n#8")), "one GitHub has not answered for");
        let c = Job { repo: "o/n".into(), commit: "a41c9e2b00".into(), input: "x".into(), ..Default::default() };
        assert!(same_target(&c, &t("https://github.com/o/n/commit/a41c9e2")) && !same_target(&c, &t("https://github.com/o/n/commit/a41c9e3")) && !same_target(&j, &t("https://github.com/rickykoter/seamux/commit/a41c9e3")));
    }

    #[test]
    fn a_review_is_found_by_its_pull_request_branch_or_commit() {
        let gh = |pr: u64| Some(GhSummary { repo: "Octo/shop".into(), pr, behind: Some(2), ..Default::default() });
        let o = |id: &str, branch: &str, gh: Option<GhSummary>| Other { id: id.into(), title: id.into(), root: "/shop".into(), branch: branch.into(), updated: 5, open: Default::default(), gh, kind: "base".into(), base: "origin/main".into(), head: "a41c9e2b00".into(), head_ref: String::new() };
        let slug = |root: &str| (root == "/shop").then(|| "octo/shop".to_string());
        let ask = |o: &Other, url: &str, branch: &str, merged: Option<u32>| covering(o, &Wanted { t: parse_target(url).unwrap(), branch: branch.into(), merged }, &slug).map(|c| (c.merged, c.behind));
        let (linked, bare) = (o("a", "dev/x", gh(7)), o("b", "dev/x", None));
        let (pr7, pr8, dev, main, sha) = ("octo/shop#7", "octo/shop#8", "octo/shop@dev/x", "octo/shop@main", "https://github.com/octo/shop/commit/a41c9e2b");
        assert_eq!(ask(&linked, pr7, "", None), Some((None, Some(2))));
        assert_eq!(ask(&linked, pr8, "dev/x", None), None, "its branch's name was used again");
        assert_eq!((ask(&linked, dev, "", None), ask(&linked, "octo/api@dev/x", "", None)), (Some((None, Some(2))), None));
        assert_eq!((ask(&bare, pr8, "dev/x", None), ask(&bare, pr8, "", None)), (Some((None, None)), None), "reviewed before its pull request was known");
        assert_eq!((ask(&bare, dev, "", None), ask(&bare, "octo/api@dev/x", "", None)), (Some((None, None)), None), "and only in its own repo");
        assert_eq!(ask(&o("c", "main", None), main, "", None), None, "main against origin/main is work not pushed");
        assert_eq!(ask(&bare, sha, "", None), Some((None, None)));
        assert_eq!(ask(&linked, "https://github.com/octo/shop/commit/fffffff", "", Some(7)), Some((Some(7), Some(2))), "the squash of a reviewed pull request");
        assert_eq!(ask(&linked, "https://github.com/octo/shop/commit/fffffff", "", Some(8)), None);

        let job = |status: &str, pr: Option<u32>| Job { id: "j".into(), repo: "octo/shop".into(), branch: "dev/x".into(), status: status.into(), pr, started: 9, ..Default::default() };
        let of = |j: &Job, url: &str, branch: &str| covering_job(j, &Wanted { t: parse_target(url).unwrap(), branch: branch.into(), merged: None }).map(|c| c.state);
        assert_eq!((of(&job("reviewing", Some(7)), pr7, ""), of(&job("ready", None), pr7, "dev/x"), of(&job("failed", None), dev, "")), (Some("running".into()), Some("done".into()), Some("failed".into())));
        assert_eq!(of(&job("ready", Some(8)), pr7, "dev/x"), None);
    }

    #[test]
    fn the_last_commit_a_review_read_is_not_the_one_its_work_sits_on() {
        let d = scratch("heads");
        let head = |source: Value| {
            let p = d.join("r.json");
            std::fs::write(&p, serde_json::json!({ "source": source }).to_string()).unwrap();
            read_other(&p, "r").unwrap().head
        };
        assert_eq!(head(serde_json::json!({"kind": "base", "head": "b", "oldRev": "a", "newRev": "tree"})), "b");
        assert_eq!(head(serde_json::json!({"kind": "base", "head": "b", "oldRev": "b", "newRev": "tree"})), "");
        assert_eq!(head(serde_json::json!({"kind": "worktree", "head": "b", "oldRev": "b", "newRev": "tree"})), "");
        assert_eq!(head(serde_json::json!({"kind": "range", "head": "c", "oldRev": "a", "newRev": "b"})), "b");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn what_runs_is_first_then_the_newest_and_the_rest_are_counted() {
        let c = |key: &str, state: &str, updated: u64| Covering { key: key.into(), title: String::new(), state: state.into(), open: Default::default(), updated, merged: None, behind: None };
        let n = newest(vec![c("a", "done", 1), c("b", "done", 9), c("c", "running", 2), c("d", "failed", 5)]);
        assert_eq!((n.list.iter().map(|c| c.key.as_str()).collect::<Vec<_>>(), n.more), (vec!["c", "b", "d"], 1));
    }

    #[test]
    fn a_deleted_worktree_is_still_of_its_checkouts_repo() {
        let d = scratch("gone");
        let shop = d.join("shop");
        std::fs::create_dir_all(&shop).unwrap();
        for a in [&["init", "-q"][..], &["remote", "add", "origin", "https://github.com/octo/shop.git"]] {
            git(&shop, a).unwrap();
        }
        assert_eq!(repo_of(&shop).as_deref(), Some("octo/shop"));
        assert_eq!(repo_of(&d.join("shop.worktrees/dev-x")).as_deref(), Some("octo/shop"));
        assert_eq!(repo_of(&d.join("other/dev-x")), None);
        let _ = std::fs::remove_dir_all(&d);
    }
}
