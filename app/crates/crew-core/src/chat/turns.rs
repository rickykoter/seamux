//! What a chat pane adds per turn: the snapshots each chat
//! turn takes of its worktree, and the files a turn changed.
//!
//! A snapshot is a git commit of the whole worktree, made from a temporary
//! copy of the repository's index, with HEAD as its parent. A ref points at
//! it: `refs/regatta/chat/<session>/<turn>-before` and `-after`, where the
//! turn key is the time the turn started (ms) and the message's id. The
//! person's index, branches and working tree are never written: git status
//! shows nothing, and `git for-each-ref refs/regatta/chat` lists the refs.
//! Each new after snapshot prunes the session to its last [`KEEP_TURNS`]
//! turns, and drops every session whose newest turn is older than
//! [`KEEP_IDLE_MS`].
//!
//! The relay calls in at two points (ADR: one snapshot each side of a turn).
//! A send that starts a turn takes the before snapshot first, outside the
//! relay's lock, within [`BEFORE_BUDGET`]; a turn's end takes the after
//! snapshot on a thread of its own, and a message queued behind the turn
//! waits for it. Each snapshot is told to the page as a Checkpoint event,
//! with the error when one failed: a failed snapshot never fails a send.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use super::model::Body;
use serde_json::{json, Value};

/// Where every chat's snapshot refs live.
pub const REF_ROOT: &str = "refs/regatta/chat";
/// Turns a session keeps.
pub const KEEP_TURNS: usize = 50;
/// A session whose newest turn is this old loses its refs.
pub const KEEP_IDLE_MS: u64 = 14 * 24 * 60 * 60 * 1000;
/// How long a before snapshot may hold up a send.
pub const BEFORE_BUDGET: Duration = Duration::from_secs(5);
/// How long an after snapshot may take.
pub const AFTER_BUDGET: Duration = Duration::from_secs(30);
/// Untracked files that look like secrets stay out of snapshots even when
/// .gitignore misses them. A tracked file is snapshotted whatever its name:
/// it is in the repository already.
pub const SECRET_EXCLUDES: [&str; 8] = [
    ":(exclude,glob)**/.env",
    ":(exclude,glob)**/.env.*",
    ":(exclude,glob)**/*.pem",
    ":(exclude,glob)**/*.key",
    ":(exclude,glob)**/*.p12",
    ":(exclude,glob)**/id_rsa*",
    ":(exclude,glob)**/id_ed25519*",
    ":(exclude,glob)**/.netrc",
];

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// A ref name's part: letters, digits, dot, dash and underscore only.
fn part_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && !s.starts_with('.') && !s.contains("..") && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// git in `cwd`, with what the caller's environment could point elsewhere
/// taken out, and a deadline: past it git is killed and this is an error.
fn git(cwd: &Path, args: &[&str], env: &[(&str, &str)], budget: Duration) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for k in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_PREFIX"] {
        cmd.env_remove(k);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("GIT_OPTIONAL_LOCKS", "0");
    for (k, v) in env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().map_err(|e| format!("git: {e}"))?;
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let reader = std::thread::spawn(move || {
        // A diff of a file that is not UTF-8 still reads, its odd bytes
        // replaced.
        let mut b = Vec::new();
        let _ = out.read_to_end(&mut b);
        String::from_utf8_lossy(&b).into_owned()
    });
    let ereader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = err.read_to_string(&mut s);
        s
    });
    let end = Instant::now() + budget;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(5)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("git {} took longer than {}s", args.first().copied().unwrap_or(""), budget.as_secs()));
            }
            Err(e) => return Err(format!("git: {e}")),
        }
    };
    let out = reader.join().unwrap_or_default();
    let err = ereader.join().unwrap_or_default();
    if !status.success() {
        let why = err.lines().find(|l| !l.trim().is_empty()).unwrap_or("failed").trim().to_string();
        return Err(format!("git {}: {why}", args.first().copied().unwrap_or("")));
    }
    Ok(out)
}

/// Snapshot `cwd`'s worktree: a commit of every file git would add (the
/// ignored ones left out), with HEAD as its parent when there is one. The
/// person's index is copied, never written.
pub fn snapshot(cwd: &Path, budget: Duration) -> Result<String, String> {
    let end = Instant::now() + budget;
    let left = || end.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
    let top = git(cwd, &["rev-parse", "--show-toplevel"], &[], left()).map_err(|_| "not a git repository".to_string())?;
    let top = PathBuf::from(top.trim());
    let gitdir = PathBuf::from(git(&top, &["rev-parse", "--absolute-git-dir"], &[], left())?.trim());
    let head = git(&top, &["rev-parse", "--verify", "-q", "HEAD"], &[], left()).ok().map(|h| h.trim().to_string()).filter(|h| !h.is_empty());
    let tmp = std::env::temp_dir().join(format!("regatta-snap-{}-{}.index", std::process::id(), now_ms() ^ (rand_u32() as u64)));
    let real = gitdir.join("index");
    if real.exists() {
        std::fs::copy(&real, &tmp).map_err(|e| format!("copying the index: {e}"))?;
    }
    let idx = tmp.to_string_lossy().to_string();
    let env = [("GIT_INDEX_FILE", idx.as_str())];
    let made = (|| {
        // Every tracked file as it is now, then the untracked ones, less
        // those that look like secrets (a tracked one is in git already).
        git(&top, &["add", "-u", "--", "."], &env, left())?;
        let mut add = vec!["add", "-A", "--", "."];
        add.extend(SECRET_EXCLUDES);
        git(&top, &add, &env, left())?;
        let tree = git(&top, &["write-tree"], &env, left())?;
        let mut args = vec!["commit-tree", tree.trim(), "-m", "regatta chat snapshot"];
        if let Some(h) = &head {
            args.extend(["-p", h.as_str()]);
        }
        let who = [
            ("GIT_AUTHOR_NAME", "regatta"),
            ("GIT_AUTHOR_EMAIL", "regatta@localhost"),
            ("GIT_COMMITTER_NAME", "regatta"),
            ("GIT_COMMITTER_EMAIL", "regatta@localhost"),
        ];
        git(&top, &args, &who, left()).map(|c| c.trim().to_string())
    })();
    let _ = std::fs::remove_file(&tmp);
    let _ = std::fs::remove_file(format!("{idx}.lock"));
    made
}

fn rand_u32() -> u32 {
    let mut b = [0u8; 4];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut b);
    }
    u32::from_le_bytes(b)
}

/// The ref for one side of a turn.
pub fn ref_name(session: &str, turn: &str, phase: &str) -> Result<String, String> {
    if !part_ok(session) || !part_ok(turn) || !matches!(phase, "before" | "after" | "undo") {
        return Err(format!("not a snapshot ref: {session}/{turn}-{phase}"));
    }
    Ok(format!("{REF_ROOT}/{session}/{turn}-{phase}"))
}

/// Point a turn's ref at a snapshot.
pub fn keep(cwd: &Path, session: &str, turn: &str, phase: &str, commit: &str) -> Result<(), String> {
    let r = ref_name(session, turn, phase)?;
    git(cwd, &["update-ref", &r, commit], &[], AFTER_BUDGET).map(|_| ())
}

/// A turn key: when it started and the message that started it.
pub fn turn_key(at_ms: u64, sent_id: &str) -> String {
    let id: String = sent_id.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).collect();
    format!("{at_ms}-{id}")
}

/// Drop all but `keep_turns` turns of `session`, and every session whose
/// newest turn started before `now_ms - idle_ms`.
pub fn prune(cwd: &Path, session: &str, keep_turns: usize, idle_ms: u64, now_ms: u64) -> Result<usize, String> {
    let out = git(cwd, &["for-each-ref", "--format=%(refname)", REF_ROOT], &[], AFTER_BUDGET)?;
    // session -> turn key -> refs
    let mut by: std::collections::BTreeMap<String, std::collections::BTreeMap<(u64, String), Vec<String>>> = Default::default();
    for r in out.lines() {
        let Some(rest) = r.strip_prefix(REF_ROOT).and_then(|x| x.strip_prefix('/')) else { continue };
        let Some((s, leaf)) = rest.split_once('/') else { continue };
        let Some(turn) = leaf.strip_suffix("-before").or_else(|| leaf.strip_suffix("-after")).or_else(|| leaf.strip_suffix("-undo")) else { continue };
        let at = turn.split('-').next().and_then(|t| t.parse::<u64>().ok()).unwrap_or(0);
        by.entry(s.to_string()).or_default().entry((at, turn.to_string())).or_default().push(r.to_string());
    }
    let mut drop: Vec<String> = Vec::new();
    for (s, turns) in &by {
        let newest = turns.keys().next_back().map(|(at, _)| *at).unwrap_or(0);
        if newest.saturating_add(idle_ms) < now_ms {
            drop.extend(turns.values().flatten().cloned());
            continue;
        }
        if s == session && turns.len() > keep_turns {
            drop.extend(turns.values().take(turns.len() - keep_turns).flatten().cloned());
        }
    }
    if drop.is_empty() {
        return Ok(0);
    }
    let script: String = drop.iter().map(|r| format!("delete {r}\n")).collect();
    let mut cmd = Command::new("git");
    cmd.args(["update-ref", "--stdin"]).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
    for k in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
        cmd.env_remove(k);
    }
    let mut child = cmd.spawn().map_err(|e| format!("git: {e}"))?;
    {
        use std::io::Write;
        let mut w = child.stdin.take().unwrap();
        w.write_all(script.as_bytes()).map_err(|e| format!("git update-ref: {e}"))?;
    }
    let o = child.wait_with_output().map_err(|e| format!("git: {e}"))?;
    if !o.status.success() {
        return Err(format!("git update-ref: {}", String::from_utf8_lossy(&o.stderr).trim()));
    }
    Ok(drop.len())
}

/// A commit's first parent, if any.
fn parent(cwd: &Path, commit: &str) -> Option<String> {
    git(cwd, &["rev-parse", "--verify", "-q", &format!("{commit}^1")], &[], AFTER_BUDGET).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn commit_time(cwd: &Path, commit: &str) -> Result<u64, String> {
    git(cwd, &["show", "-s", "--format=%ct", commit], &[], AFTER_BUDGET)?.trim().parse::<u64>().map_err(|e| format!("commit time: {e}"))
}

/// File names from a git command given `-z` and core.quotePath off: each
/// as it is on disk, whatever its bytes.
fn names(cwd: &Path, args: &[&str]) -> Result<std::collections::BTreeSet<String>, String> {
    let mut all = vec!["-c", "core.quotePath=false"];
    all.extend_from_slice(args);
    all.push("-z");
    Ok(git(cwd, &all, &[], AFTER_BUDGET)?.split('\0').filter(|s| !s.is_empty()).map(str::to_string).collect())
}

fn lines(s: &str) -> std::collections::BTreeSet<String> {
    s.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect()
}

/// Whether the reflog of `r` can hold an entry from `from_s` (unix seconds)
/// on: git appends to the ref's file under `logs`, so one last written before
/// then cannot, and one with no file has no reflog. True whenever the file
/// does not settle it (another ref format, a time that cannot be read).
fn log_since(common: &Path, r: &str, from_s: u64) -> bool {
    if common.join("reftable").exists() || !common.join("logs").is_dir() {
        return true;
    }
    match std::fs::metadata(common.join("logs").join(r)) {
        Ok(m) => m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .is_none_or(|t| t.as_secs() >= from_s),
        Err(e) => e.kind() != std::io::ErrorKind::NotFound,
    }
}

/// The commits that arrived by a fetch between `from_s` and `to_s` (unix
/// seconds, inclusive): each remote-tracking ref's reflog entries in that
/// window, other than a push's own update, give old..new ranges.
fn fetched(cwd: &Path, from_s: u64, to_s: u64, start: &str) -> Result<std::collections::BTreeSet<String>, String> {
    let refs = git(cwd, &["for-each-ref", "--format=%(refname)", "refs/remotes"], &[], AFTER_BUDGET)?;
    let common = cwd.join(git(cwd, &["rev-parse", "--git-common-dir"], &[], AFTER_BUDGET)?.trim());
    let mut out = std::collections::BTreeSet::new();
    // A git run per ref, so only for the refs that moved since: a repository
    // can have hundreds of remote branches, nearly all of them still.
    for r in refs.lines().map(str::trim).filter(|r| !r.is_empty() && !r.ends_with("/HEAD") && log_since(&common, r, from_s)) {
        let log = git(cwd, &["reflog", "show", "--date=unix", "--format=%H%x09%gd%x09%gs", r, "--"], &[], AFTER_BUDGET).unwrap_or_default();
        let rows: Vec<(String, u64, String)> = log
            .lines()
            .filter_map(|l| {
                let mut p = l.splitn(3, '\t');
                let h = p.next()?.to_string();
                let at = p.next()?.rsplit_once("@{")?.1.trim_end_matches('}').parse::<u64>().ok()?;
                Some((h, at, p.next().unwrap_or("").to_string()))
            })
            .collect();
        // Newest first: an entry's old value is the next row's hash.
        for (i, (new, at, why)) in rows.iter().enumerate() {
            if *at < from_s || *at > to_s || why.starts_with("update by push") {
                continue;
            }
            // A ref's first entry has no old value: what it brought is what
            // the turn's starting HEAD did not have.
            let old = rows.get(i + 1).map_or(start, |(o, _, _)| o.as_str());
            out.extend(lines(&git(cwd, &["rev-list", &format!("{old}..{new}"), "--"], &[], AFTER_BUDGET).unwrap_or_default()));
        }
    }
    Ok(out)
}

/// The files a turn changed: those that differ between its before and
/// after snapshots, less those that only commits fetched during the turn
/// touched (a pull or a rebase onto fresh work is not the turn's change).
/// A merge counts only the files it resolved differently from both sides.
pub fn turn_files(cwd: &Path, before: &str, after: &str) -> Result<Vec<String>, String> {
    let changed = names(cwd, &["diff", "--name-only", "--no-renames", before, after])?;
    let (Some(h0), Some(h1)) = (parent(cwd, before), parent(cwd, after)) else { return Ok(changed.into_iter().collect()) };
    if h0 == h1 {
        return Ok(changed.into_iter().collect());
    }
    let (t0, t1) = (commit_time(cwd, before)?, commit_time(cwd, after)?);
    let imported = fetched(cwd, t0.saturating_sub(1), t1 + 1, &h0)?;
    if imported.is_empty() {
        return Ok(changed.into_iter().collect());
    }
    // Files the turn's own commits touched, and what it left uncommitted.
    let mut own: std::collections::BTreeSet<String> = names(cwd, &["diff", "--name-only", "--no-renames", &h1, after])?;
    let mut theirs = std::collections::BTreeSet::new();
    for c in lines(&git(cwd, &["rev-list", &format!("{h0}..{h1}"), "--"], &[], AFTER_BUDGET)?) {
        let merge = git(cwd, &["rev-list", "--parents", "-n", "1", &c], &[], AFTER_BUDGET)?.split_whitespace().count() > 2;
        let files = if merge {
            names(cwd, &["diff-tree", "--no-commit-id", "--name-only", "-r", "--cc", &c])?
        } else {
            names(cwd, &["diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", &c])?
        };
        if imported.contains(&c) {
            theirs.extend(files);
        } else {
            own.extend(files);
        }
    }
    Ok(changed.into_iter().filter(|f| !theirs.contains(f) || own.contains(f)).collect())
}

/// One turn the relay has snapshotted, or is snapshotting.
#[derive(Clone, Debug, Default)]
pub struct Turn {
    pub key: String,
    pub sent_id: String,
    /// The session folder its refs went under (the session id, or a stand-in
    /// before claude has said it).
    pub dir: String,
    pub before: Option<String>,
}

/// What the relay keeps for its snapshots: in its State, under its lock.
/// Every git call happens outside that lock.
#[derive(Debug, Default)]
pub struct Turns {
    /// The worktree the chat runs in; None turns snapshots off.
    pub cwd: Option<PathBuf>,
    /// A before snapshot taken for the send that is about to start a turn,
    /// with the token of the connection that took it (each clears only its
    /// own).
    pub prepared: Option<(u64, Result<String, String>)>,
    pub prepared_next: u64,
    /// The last after snapshot: the before of a turn a queued message starts.
    pub last_after: Option<String>,
    /// The turn running now.
    pub current: Option<Turn>,
    /// A turn has ended and its after snapshot is being taken: a message
    /// queued behind it waits.
    pub settling: bool,
    /// The folder for a chat whose session id is not known yet.
    pub stand_in: String,
    /// The effort level claude runs at, when the relay knows it: from its
    /// command line, then from each set it acknowledged (increment 4).
    pub effort: Option<String>,
    /// An effort change claude has not acknowledged yet: (request id, level).
    pub effort_asked: Option<(String, String)>,
    /// Steers written to claude that it has not started yet: (uuid, Sent id,
    /// whether claude said it queued it). claude runs one that arrives too
    /// late for its turn as the next turn.
    pub steers: Vec<(String, String, bool)>,
    /// The background list last told to crew (increment 7), in its hook
    /// shape: None until one is told.
    pub bg_told: Option<Value>,
}

impl Turns {
    pub fn new(cwd: Option<PathBuf>) -> Turns {
        Turns { cwd, stand_in: format!("new-{}", now_ms()), ..Default::default() }
    }

    pub fn on(&self) -> bool {
        self.cwd.is_some()
    }

    /// A message was just written to claude and starts a turn: the
    /// Checkpoint for its before side. The snapshot is the one prepared for
    /// it, else the last turn's after (a queued message sent at a turn's
    /// end), else none.
    pub fn started(&mut self, sent_id: &str, session: &str) -> Option<Body> {
        let cwd = self.cwd.clone()?;
        let dir = if part_ok(session) { session.to_string() } else { self.stand_in.clone() };
        let key = turn_key(now_ms(), sent_id);
        let _ = cwd;
        let snap = match self.prepared.take() {
            Some((_, s)) => s,
            None => self.last_after.clone().ok_or_else(|| "no snapshot was taken before this turn".to_string()),
        };
        // No git here (this runs under the relay's lock): the before ref is
        // written with the after one, by finish.
        let (commit, error) = match snap {
            Ok(c) => (Some(c), None),
            Err(e) => (None, Some(e)),
        };
        self.current = Some(Turn { key: key.clone(), sent_id: sent_id.to_string(), dir, before: commit.clone() });
        Some(Body::Checkpoint { turn: key, sent_id: sent_id.to_string(), phase: "before".into(), commit, error })
    }

    /// The turn that just ended, for its after snapshot (taken off the lock
    /// by [`finish`]). Marks the relay as settling it.
    pub fn ended(&mut self) -> Option<(PathBuf, Turn)> {
        let cwd = self.cwd.clone()?;
        let t = self.current.take()?;
        self.settling = true;
        Some((cwd, t))
    }

    /// The after snapshot taken: note it and give the Checkpoint to stamp.
    pub fn settled(&mut self, t: &Turn, commit: &Result<String, String>) -> Body {
        self.settling = false;
        // A failed snapshot leaves none: an older turn's after is not this
        // turn's, so a queued message's turn takes its own before.
        self.last_after = commit.as_ref().ok().cloned();
        Body::Checkpoint {
            turn: t.key.clone(),
            sent_id: t.sent_id.clone(),
            phase: "after".into(),
            commit: commit.as_ref().ok().cloned(),
            error: commit.as_ref().err().cloned(),
        }
    }
}

/// Keep only a turn's before snapshot, within 2 seconds: for a turn claude
/// died in, as the relay goes.
pub fn keep_before(cwd: &Path, t: &Turn, session: &str) {
    let dir = if part_ok(session) { session } else { t.dir.as_str() };
    if let (Some(b), Ok(r)) = (&t.before, ref_name(dir, &t.key, "before")) {
        let _ = git(cwd, &["update-ref", &r, b], &[], Duration::from_secs(2));
    }
}

/// Keep a turn's before snapshot and take its after one, both under the
/// session's folder (the session id, once claude has said it during the
/// turn), then prune. Runs off the relay's lock.
pub fn finish(cwd: &Path, t: &Turn, session: &str) -> Result<String, String> {
    let dir = if part_ok(session) { session } else { t.dir.as_str() };
    // The before ref first, so a failed after snapshot still keeps it; a
    // before ref that cannot be written does not stop the after one (the
    // page has both commits from the Checkpoint events).
    if let Some(b) = &t.before {
        let _ = keep(cwd, dir, &t.key, "before", b);
    }
    let commit = snapshot(cwd, AFTER_BUDGET)?;
    keep(cwd, dir, &t.key, "after", &commit)?;
    let _ = prune(cwd, dir, KEEP_TURNS, KEEP_IDLE_MS, now_ms());
    Ok(commit)
}

// ---- diffs for the chat page's diff card (increment 2) ----

/// What a diff card shows: a turn's own changes, what is uncommitted, the
/// branch against its base, or one commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    Turn { before: String, after: String },
    Uncommitted,
    Branch,
    Commit(String),
}

/// One file of a diff: its path (the new one, for a rename), the old path
/// when it moved, and its lines added and removed (none for a binary file).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct FileStat {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub add: u64,
    pub del: u64,
    pub binary: bool,
}

/// A diff between two commits, `base` and `head`, which lookout can open as
/// a range. The worktree's own state is a snapshot commit (no ref).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Diff {
    pub base: String,
    pub head: String,
    pub files: Vec<FileStat>,
    /// The unified diff, cut at MAX_PATCH bytes (then `cut`).
    pub patch: String,
    pub cut: bool,
}

/// The most paths a turn's diff names to git; a bigger turn reads the whole
/// range and picks its files.
pub const PATHSPEC_MAX: usize = 500;
/// The most of a unified diff a card gets.
pub const MAX_PATCH: usize = 1_000_000;
/// How long a diff may take.
pub const DIFF_BUDGET: Duration = Duration::from_secs(20);

/// Whether `s` is a commit id as git writes one (short or full hex).
pub fn hex_ok(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn commit_of(cwd: &Path, rev: &str) -> Result<String, String> {
    git(cwd, &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{rev}^{{commit}}")], &[], DIFF_BUDGET)
        .map(|s| s.trim().to_string())
        .map_err(|_| format!("{rev} is not a commit here"))
}

/// The branch the work started from: origin's default branch, else main,
/// else master.
fn default_branch(cwd: &Path) -> Option<String> {
    if let Ok(s) = git(cwd, &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], &[], DIFF_BUDGET) {
        let s = s.trim().to_string();
        if !s.is_empty() {
            return Some(s);
        }
    }
    ["refs/heads/main", "refs/heads/master", "refs/remotes/origin/main", "refs/remotes/origin/master"]
        .iter()
        .find(|r| commit_of(cwd, r).is_ok())
        .map(|r| r.to_string())
}

/// The two commits a scope compares, and for a turn the paths that are the
/// turn's own (None: every path).
pub fn range(cwd: &Path, scope: &Scope) -> Result<(String, String, Option<Vec<String>>), String> {
    match scope {
        Scope::Turn { before, after } => {
            if !hex_ok(before) || !hex_ok(after) {
                return Err("a turn's snapshots are commit ids".into());
            }
            let (b, a) = (commit_of(cwd, before)?, commit_of(cwd, after)?);
            let own = turn_files(cwd, &b, &a)?;
            Ok((b, a, Some(own)))
        }
        Scope::Uncommitted => {
            let head = commit_of(cwd, "HEAD").map_err(|_| "this folder has no commit yet".to_string())?;
            Ok((head, snapshot(cwd, DIFF_BUDGET)?, None))
        }
        Scope::Branch => {
            let base_ref = default_branch(cwd).ok_or("this repository has no main or master branch to compare with")?;
            let base = git(cwd, &["merge-base", "HEAD", &base_ref], &[], DIFF_BUDGET)
                .map(|s| s.trim().to_string())
                .map_err(|_| format!("this branch shares no history with {base_ref}"))?;
            Ok((base, snapshot(cwd, DIFF_BUDGET)?, None))
        }
        Scope::Commit(c) => {
            if !hex_ok(c) {
                return Err("a commit is its id".into());
            }
            let head = commit_of(cwd, c)?;
            // A first commit compares with the empty tree.
            let base = commit_of(cwd, &format!("{head}^")).unwrap_or_else(|_| "4b825dc642cb6eb9a060e54bf8d69288fbee4904".into());
            Ok((base, head, None))
        }
    }
}

/// The diff a scope names.
pub fn diff(cwd: &Path, scope: &Scope) -> Result<Diff, String> {
    let (base, head, own) = range(cwd, scope)?;
    if own.as_ref().is_some_and(|p| p.is_empty()) {
        return Ok(Diff { base, head, files: vec![], patch: String::new(), cut: false });
    }
    // A turn's own files go to git as paths, so the cap is spent on them;
    // past PATHSPEC_MAX (the command line has a limit) the whole range is
    // read and they are picked from it, where imported files may take some
    // of the cap.
    let paths: Vec<String> = match &own {
        // From the repository's top: git names the turn's files from there,
        // and the chat's folder may be below it.
        Some(o) if o.len() <= PATHSPEC_MAX => o.iter().map(|p| format!(":(top,literal){p}")).collect(),
        _ => vec![],
    };
    let mut stat_args: Vec<&str> = vec!["-c", "core.quotePath=false", "diff", "--numstat", "-z", "--find-renames", "--no-ext-diff", &base, &head, "--"];
    let mut patch_args: Vec<&str> = vec!["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--find-renames", "-U3", &base, &head, "--"];
    for p in &paths {
        stat_args.push(p);
        patch_args.push(p);
    }
    let files = numstat(&git(cwd, &stat_args, &[], DIFF_BUDGET)?);
    let (patch, cut) = git_capped(cwd, &patch_args, MAX_PATCH, DIFF_BUDGET)?;
    let Some(own) = own.filter(|_| paths.is_empty()) else { return Ok(Diff { base, head, files, patch, cut }) };
    let own: std::collections::BTreeSet<String> = own.into_iter().collect();
    let mine = |f: &FileStat| own.contains(&f.path) || f.from.as_ref().is_some_and(|o| own.contains(o));
    // numstat and the patch come from the same diff, in the same order: the
    // patch's nth file is numstat's nth.
    let blocks = patch_blocks(&patch);
    let patch = if blocks.len() == files.len() || (cut && blocks.len() <= files.len()) {
        blocks.iter().zip(&files).filter(|(_, f)| mine(f)).map(|(b, _)| *b).collect::<String>()
    } else {
        patch
    };
    Ok(Diff { base, head, files: files.into_iter().filter(|f| mine(f)).collect(), patch, cut })
}

/// A patch cut at each "diff --git" line: one block per file.
fn patch_blocks(patch: &str) -> Vec<&str> {
    let mut starts: Vec<usize> = vec![];
    let mut at = 0;
    for line in patch.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            starts.push(at);
        }
        at += line.len();
    }
    starts.iter().enumerate().map(|(i, &s)| &patch[s..starts.get(i + 1).copied().unwrap_or(patch.len())]).collect()
}

/// git's output up to `cap` bytes, cut at the last whole line, and whether
/// there was more: the rest is never read into memory (git is stopped).
fn git_capped(cwd: &Path, args: &[&str], cap: usize, budget: Duration) -> Result<(String, bool), String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    for k in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_PREFIX"] {
        cmd.env_remove(k);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("GIT_OPTIONAL_LOCKS", "0");
    let mut child = cmd.spawn().map_err(|e| format!("git: {e}"))?;
    let out = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = out.take(cap as u64 + 1).read_to_end(&mut b);
        b
    });
    let end = Instant::now() + budget;
    while !reader.is_finished() {
        if Instant::now() >= end {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("git {} took longer than {}s", args.iter().find(|a| !a.starts_with('-') && !a.contains('=')).copied().unwrap_or(""), budget.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let mut b = reader.join().unwrap_or_default();
    let cut = b.len() > cap;
    // Read all it had, or stopped: either way git is done with.
    let _ = child.kill();
    let status = child.wait().map_err(|e| format!("git: {e}"))?;
    if !cut && !status.success() {
        return Err(format!("git {} failed", args.iter().find(|a| !a.starts_with('-') && !a.contains('=')).copied().unwrap_or("")));
    }
    if cut {
        b.truncate(cap);
        let keep = b.iter().rposition(|&c| c == b'\n').map_or(0, |n| n + 1);
        b.truncate(keep);
    }
    Ok((String::from_utf8_lossy(&b).into_owned(), cut))
}

/// `git diff --numstat -z`: "add\tdel\tpath\0", or for a rename
/// "add\tdel\t\0old\0new\0"; a binary file counts "-".
pub fn numstat(out: &str) -> Vec<FileStat> {
    let mut parts = out.split('\0');
    let mut files = vec![];
    while let Some(head) = parts.next() {
        let mut f = head.splitn(3, '\t');
        let (Some(a), Some(d), Some(rest)) = (f.next(), f.next(), f.next()) else { continue };
        let binary = a == "-" || d == "-";
        let (path, from) = if rest.is_empty() {
            let old = parts.next().unwrap_or("").to_string();
            (parts.next().unwrap_or("").to_string(), Some(old))
        } else {
            (rest.to_string(), None)
        };
        if path.is_empty() {
            continue;
        }
        files.push(FileStat { path, from, add: a.parse().unwrap_or(0), del: d.parse().unwrap_or(0), binary });
    }
    files
}

/// The last `n` commits on HEAD, newest first: (id, subject).
pub fn commits(cwd: &Path, n: usize) -> Result<Vec<(String, String)>, String> {
    let out = git(cwd, &["log", &format!("-{n}"), "--format=%H%x00%s"], &[], DIFF_BUDGET).unwrap_or_default();
    Ok(out.lines().filter_map(|l| l.split_once('\0')).map(|(h, s)| (h.to_string(), s.to_string())).collect())
}

// ---- revert a turn's files, and undo it (increment 3) ----
//
// Only the paths the turn changed are written, from its snapshots, straight
// to the worktree: never the index, HEAD or a branch. Each refuses, naming
// the files, when one of them is not as the step before left it, so nobody's
// later work is overwritten. Revert keeps the tree it replaced under the
// turn's -undo ref first, untracked files included.

/// What a revert or an undo wrote: files put back, and files taken away.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Restored {
    pub restored: Vec<String>,
    pub removed: Vec<String>,
}

/// The repository's top folder.
fn top(cwd: &Path) -> Result<PathBuf, String> {
    Ok(PathBuf::from(git(cwd, &["rev-parse", "--show-toplevel"], &[], AFTER_BUDGET)?.trim()))
}

/// Of `paths`, those that differ between commits `x` and `y`.
fn differing(cwd: &Path, x: &str, y: &str, paths: &[String]) -> Result<Vec<String>, String> {
    let all = names(cwd, &["diff", "--name-only", "--no-renames", x, y])?;
    Ok(paths.iter().filter(|p| all.contains(*p)).cloned().collect())
}

/// Each path's (mode, blob) in `commit`.
fn entries(cwd: &Path, commit: &str) -> Result<std::collections::HashMap<String, (String, String)>, String> {
    let out = git(cwd, &["-c", "core.quotePath=false", "ls-tree", "-r", "-z", "--full-tree", commit], &[], AFTER_BUDGET)?;
    Ok(out
        .split('\0')
        .filter_map(|l| {
            let (meta, path) = l.split_once('\t')?;
            let mut m = meta.split(' ');
            let (mode, _kind, blob) = (m.next()?, m.next()?, m.next()?);
            Some((path.to_string(), (mode.to_string(), blob.to_string())))
        })
        .collect())
}

/// A blob's bytes.
fn blob(cwd: &Path, id: &str) -> Result<Vec<u8>, String> {
    let o = Command::new("git").args(["cat-file", "blob", id]).current_dir(cwd).env_remove("GIT_DIR").env_remove("GIT_WORK_TREE").output().map_err(|e| format!("git: {e}"))?;
    if !o.status.success() {
        return Err(format!("git cat-file: {}", String::from_utf8_lossy(&o.stderr).trim()));
    }
    Ok(o.stdout)
}

/// Whether a path in the worktree is there at all (a broken link counts).
fn on_disk(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

/// Of `paths` absent from `commit`, those the worktree has anyway: a file
/// a snapshot leaves out (an untracked one that looks like a secret) still
/// counts as a change.
fn appeared(top: &Path, ents: &std::collections::HashMap<String, (String, String)>, paths: &[String]) -> Vec<String> {
    paths.iter().filter(|p| !ents.contains_key(*p) && on_disk(&top.join(p))).cloned().collect()
}

/// Write `paths` into the worktree as `commit` has them; a path it lacks
/// is deleted.
fn put(cwd: &Path, top: &Path, commit: &str, paths: &[String]) -> Result<Restored, String> {
    use std::os::unix::fs::PermissionsExt;
    let ents = entries(cwd, commit)?;
    let mut done = Restored { restored: vec![], removed: vec![] };
    for p in paths {
        let dst = top.join(p);
        // Never outside the repository.
        if p.split('/').any(|c| c == ".." || c.is_empty()) {
            return Err(format!("not a path in the repository: {p}"));
        }
        match ents.get(p) {
            Some((mode, id)) if mode == "160000" => {
                let _ = id; // a submodule: its folder is left alone
            }
            Some((mode, id)) => {
                let bytes = blob(cwd, id)?;
                if let Some(dir) = dst.parent() {
                    std::fs::create_dir_all(dir).map_err(|e| format!("{p}: {e}"))?;
                }
                if on_disk(&dst) && std::fs::symlink_metadata(&dst).map(|m| m.is_dir()).unwrap_or(false) {
                    return Err(format!("{p} is a folder now"));
                }
                let tmp = dst.with_file_name(format!(".{}.regatta-{}", dst.file_name().and_then(|n| n.to_str()).unwrap_or("f"), rand_u32()));
                if mode == "120000" {
                    let target = String::from_utf8_lossy(&bytes).into_owned();
                    std::os::unix::fs::symlink(&target, &tmp).map_err(|e| format!("{p}: {e}"))?;
                } else {
                    std::fs::write(&tmp, &bytes).map_err(|e| format!("{p}: {e}"))?;
                    let perm = if mode == "100755" { 0o755 } else { 0o644 };
                    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(perm)).map_err(|e| format!("{p}: {e}"))?;
                }
                std::fs::rename(&tmp, &dst).map_err(|e| {
                    let _ = std::fs::remove_file(&tmp);
                    format!("{p}: {e}")
                })?;
                done.restored.push(p.clone());
            }
            None => {
                if on_disk(&dst) {
                    std::fs::remove_file(&dst).map_err(|e| format!("{p}: {e}"))?;
                    done.removed.push(p.clone());
                }
            }
        }
    }
    Ok(done)
}

/// Put a turn's files back as they were before it, for chat `session`'s
/// turn `turn` with snapshots `before` and `after`. Refused, naming them,
/// when any of its files is not as the turn left it.
pub fn revert(cwd: &Path, session: &str, turn: &str, before: &str, after: &str) -> Result<Restored, String> {
    let undo_ref = ref_name(session, turn, "undo")?;
    if !hex_ok(before) || !hex_ok(after) {
        return Err("a turn's snapshots are commit ids".into());
    }
    let (b, a) = (commit_of(cwd, before)?, commit_of(cwd, after)?);
    let paths = turn_files(cwd, &b, &a)?;
    if paths.is_empty() {
        return Err("this turn changed no files".into());
    }
    let top = top(cwd)?;
    let now = snapshot(cwd, AFTER_BUDGET)?;
    let mut changed = differing(cwd, &a, &now, &paths)?;
    changed.extend(appeared(&top, &entries(cwd, &a)?, &paths));
    if !changed.is_empty() {
        changed.sort();
        changed.dedup();
        return Err(format!("changed since this turn, so not reverted: {}", changed.join(", ")));
    }
    // What is there now, kept first: Undo puts it back.
    git(cwd, &["update-ref", &undo_ref, &now], &[], AFTER_BUDGET)?;
    put(cwd, &top, &b, &paths).map_err(|e| {
        // Half a revert is worse than none: what was written goes back.
        let back = put(cwd, &top, &now, &paths);
        let _ = git(cwd, &["update-ref", "-d", &undo_ref], &[], AFTER_BUDGET);
        match back {
            Ok(_) => format!("not reverted, and left as it was: {e}"),
            Err(b) => format!("the revert failed ({e}) and so did putting the files back ({b})"),
        }
    })
}

/// Undo a turn's revert: its files as they were when it was reverted.
/// Refused, naming them, when any of them changed after the revert.
pub fn undo_revert(cwd: &Path, session: &str, turn: &str, before: &str, after: &str) -> Result<Restored, String> {
    let undo_ref = ref_name(session, turn, "undo")?;
    if !hex_ok(before) || !hex_ok(after) {
        return Err("a turn's snapshots are commit ids".into());
    }
    let undo = commit_of(cwd, &undo_ref).map_err(|_| "this turn has no revert to undo".to_string())?;
    let (b, a) = (commit_of(cwd, before)?, commit_of(cwd, after)?);
    let paths = turn_files(cwd, &b, &a)?;
    let top = top(cwd)?;
    let now = snapshot(cwd, AFTER_BUDGET)?;
    let mut changed = differing(cwd, &b, &now, &paths)?;
    changed.extend(appeared(&top, &entries(cwd, &b)?, &paths));
    if !changed.is_empty() {
        changed.sort();
        changed.dedup();
        return Err(format!("changed since the revert, so not undone: {}", changed.join(", ")));
    }
    let done = put(cwd, &top, &undo, &paths)?;
    git(cwd, &["update-ref", "-d", &undo_ref], &[], AFTER_BUDGET)?;
    Ok(done)
}

/// Whether a turn has a revert to undo.
pub fn reverted(cwd: &Path, session: &str, turn: &str) -> bool {
    ref_name(session, turn, "undo").is_ok_and(|r| commit_of(cwd, &r).is_ok())
}

// ---- steer, images and effort, for the relay (increment 4) ----
//
// The relay keeps no image on disk: each one lives in memory, in the queue
// at most, until it is written to claude. Events and hello name an image by
// type, size and name, never its bytes.

/// How long a turn's end waits for a steer claude queued to start as the
/// next turn before the message queue goes on without it.
pub const STEER_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

/// The image types claude takes.
pub const IMAGE_TYPES: [&str; 4] = ["image/gif", "image/jpeg", "image/png", "image/webp"];
/// The largest image, decoded, in bytes.
pub const IMAGE_MAX: usize = 5 * 1024 * 1024;
/// The most images one message carries.
pub const IMAGES_MAX: usize = 20;
/// The most image bytes the queue holds, all messages together: images wait
/// in memory, so a long queue of them is refused.
pub const QUEUED_IMAGES_MAX: usize = 100 * 1024 * 1024;
/// The effort levels claude takes (claude --help: --effort).
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// An image to send: its type, base64 data, decoded size and a name. The
/// data is shared, so a queued message's clone does not copy it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Image {
    pub media_type: String,
    pub data: std::sync::Arc<str>,
    pub size: usize,
    pub name: String,
}

impl Image {
    /// What events and hello say of it.
    pub fn meta(&self) -> super::model::ImageMeta {
        super::model::ImageMeta { media_type: self.media_type.clone(), size: self.size as u64, name: self.name.clone() }
    }
}

fn b64(c: u8) -> Option<u8> {
    match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Standard, padded base64: its decoded size and first bytes, or why not.
fn b64_head(s: &str) -> Result<(usize, Vec<u8>), String> {
    let b = s.as_bytes();
    if b.is_empty() || !b.len().is_multiple_of(4) {
        return Err("its data is not base64".into());
    }
    let pad = b.iter().rev().take_while(|&&c| c == b'=').count();
    if pad > 2 || b[..b.len() - pad].iter().any(|&c| b64(c).is_none()) {
        return Err("its data is not base64".into());
    }
    let size = b.len() / 4 * 3 - pad;
    let mut head = Vec::new();
    for q in b.chunks(4).take(4) {
        let v: Vec<u8> = q.iter().map(|&c| b64(c).unwrap_or(0)).collect();
        head.extend([(v[0] << 2) | (v[1] >> 4), (v[1] << 4) | (v[2] >> 2), (v[2] << 6) | v[3]]);
    }
    head.truncate(size);
    Ok((size, head))
}

/// The type an image's first bytes say it is.
fn sniff(h: &[u8]) -> Option<&'static str> {
    if h.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if h.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if h.starts_with(b"GIF8") {
        Some("image/gif")
    } else if h.len() >= 12 && &h[..4] == b"RIFF" && &h[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// A send's or steer's images, checked: absent is none. Each is
/// {media_type, data, name?}; refused, naming it, when its type is not one
/// claude takes, its bytes are another type, it is empty or over IMAGE_MAX,
/// or there are more than IMAGES_MAX.
pub fn images(v: Option<&Value>) -> Result<Vec<Image>, String> {
    let Some(v) = v.filter(|v| !v.is_null()) else { return Ok(vec![]) };
    let list = v.as_array().ok_or("images is a list")?;
    if list.len() > IMAGES_MAX {
        return Err(format!("{} images: at most {IMAGES_MAX} go with one message", list.len()));
    }
    list.iter()
        .enumerate()
        .map(|(i, im)| {
            let name: String = im.get("name").and_then(Value::as_str).unwrap_or("").chars().filter(|c| !c.is_control()).take(200).collect();
            let label = if name.is_empty() { format!("image {}", i + 1) } else { name.clone() };
            let media_type = im.get("media_type").and_then(Value::as_str).unwrap_or("");
            if !IMAGE_TYPES.contains(&media_type) {
                return Err(format!("{label}: {} is not an image type claude takes (gif, jpeg, png, webp)", if media_type.is_empty() { "no type" } else { media_type }));
            }
            let data = im.get("data").and_then(Value::as_str).unwrap_or("");
            let (size, head) = b64_head(data).map_err(|e| format!("{label}: {e}"))?;
            if size == 0 || size > IMAGE_MAX {
                return Err(format!("{label}: {} bytes; an image is at most {} MB", size, IMAGE_MAX / (1024 * 1024)));
            }
            if sniff(&head) != Some(media_type) {
                return Err(format!("{label}: its bytes are not a {media_type}"));
            }
            Ok(Image { media_type: media_type.to_string(), data: data.into(), size, name })
        })
        .collect()
}

/// The user line claude reads: the text alone as before, or the images'
/// blocks first and then the text. A steer goes into the running turn:
/// priority next, with its own uuid.
pub fn user_line(text: &str, images: &[Image], steer: Option<&str>) -> Value {
    let content = if images.is_empty() {
        json!(text)
    } else {
        let mut c: Vec<Value> = images.iter().map(|i| json!({"type": "image", "source": {"type": "base64", "media_type": i.media_type, "data": &*i.data}})).collect();
        if !text.trim().is_empty() {
            c.push(json!({"type": "text", "text": text}));
        }
        Value::Array(c)
    };
    let mut v = json!({"type": "user", "message": {"role": "user", "content": content}});
    if let Some(uuid) = steer {
        v["priority"] = json!("next");
        v["uuid"] = json!(uuid);
    }
    v
}

/// The control request that sets claude's effort: apply_flag_settings, as
/// the real claude takes it (it accepts any level, so the relay checks).
pub fn effort_request(level: &str) -> Result<Value, String> {
    if !EFFORTS.contains(&level) {
        return Err(format!("effort is one of {}", EFFORTS.join(", ")));
    }
    Ok(json!({"subtype": "apply_flag_settings", "settings": {"effortLevel": level}}))
}

/// The effort claude's command line sets, if any.
pub fn effort_of(argv: &[String]) -> Option<String> {
    argv.iter()
        .enumerate()
        .find_map(|(i, a)| a.strip_prefix("--effort=").map(str::to_string).or_else(|| (a == "--effort").then(|| argv.get(i + 1).cloned()).flatten()))
        .filter(|e| EFFORTS.contains(&e.as_str()))
}

/// A Background event's tasks as a hook payload's background_tasks
/// (status::Background::from_payload reads them): claude -p waits for its
/// subagents, so the Stop hook never lists them, and the relay hands crew
/// this list instead. A task type is named by what it runs; one that names
/// none of agent, shell, workflow or teammate is left as it came, and
/// crew keeps only the kinds that keep a pane working.
pub fn background_tasks(tasks: &Value) -> Value {
    let s = |t: &Value, k: &str| t.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let kind = |ty: &str| {
        let t = ty.to_ascii_lowercase();
        if t.contains("workflow") {
            "workflow".to_string()
        } else if t.contains("teammate") {
            "teammate".to_string()
        } else if t.contains("agent") {
            "subagent".to_string()
        } else if t.contains("bash") || t.contains("shell") {
            "shell".to_string()
        } else {
            ty.to_string()
        }
    };
    let list: Vec<Value> = tasks
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| !s(t, "task_id").is_empty())
        .map(|t| {
            json!({
                "id": s(t, "task_id"),
                "type": kind(&s(t, "task_type")),
                "status": "running",
                "description": s(t, "description"),
                "agent_type": s(t, "subagent_type"),
                "name": s(t, "workflow_name"),
            })
        })
        .collect();
    Value::Array(list)
}

impl Turns {
    /// A Background event's list for crew, or None when crew was last told
    /// the same list: no hook runs for no news.
    pub fn background_news(&mut self, tasks: &Value) -> Option<Value> {
        let list = background_tasks(tasks);
        if self.bg_told.as_ref() == Some(&list) {
            return None;
        }
        self.bg_told = Some(list.clone());
        Some(list)
    }

    /// The last list told, when it still names a task: a turn's end tells
    /// it again (a dropped hook run leaves no stale rows past the turn), and
    /// the chat's end clears it.
    pub fn background_open(&self) -> Option<Value> {
        self.bg_told.clone().filter(|l| l.as_array().is_some_and(|a| !a.is_empty()))
    }

    /// claude says where it is with the message `uuid` (command_lifecycle).
    /// Some(sent id) when that is a steer it started: if no turn runs, the
    /// steer started one of its own.
    pub fn steer_state(&mut self, uuid: &str, state: &str) -> Option<String> {
        let i = self.steers.iter().position(|(u, _, _)| u == uuid)?;
        if state == "queued" {
            self.steers[i].2 = true;
            return None;
        }
        matches!(state, "started" | "completed").then(|| self.steers.remove(i).1)
    }

    /// A steer claude queued and has not started: the queue waits for its
    /// turn. One claude never reported queued holds nothing.
    pub fn steer_waits(&self) -> bool {
        self.steers.iter().any(|s| s.2)
    }

    /// Past [`STEER_GRACE`] with no turn started, a steer claude queued but
    /// never ran holds nothing: forget the waiting ones. True when it did.
    pub fn drop_waiting_steers(&mut self) -> bool {
        let n = self.steers.len();
        self.steers.retain(|s| !s.2);
        self.steers.len() != n
    }

    /// claude acknowledged request `id`: an effort change takes hold.
    pub fn acked(&mut self, id: &str, ok: bool) {
        if self.effort_asked.as_ref().is_some_and(|(r, _)| r == id) {
            let (_, level) = self.effort_asked.take().unwrap();
            if ok {
                self.effort = Some(level);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    #[test]
    fn only_a_ref_whose_reflog_was_written_since_is_asked_about() {
        let d = std::env::temp_dir().join(format!("sx-logsince-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let r = "refs/remotes/origin/main";
        std::fs::create_dir_all(&d).unwrap();
        assert!(log_since(&d, r, 0), "no logs folder: cannot tell, so ask");
        std::fs::create_dir_all(d.join("logs/refs/remotes/origin")).unwrap();
        assert!(!log_since(&d, r, 0), "no reflog of its own: nothing to find");
        let f = std::fs::File::create(d.join("logs").join(r)).unwrap();
        f.set_modified(std::time::UNIX_EPOCH + Duration::from_millis(1_000_900)).unwrap();
        assert!(log_since(&d, r, 999));
        assert!(log_since(&d, r, 1000), "the same second counts");
        assert!(!log_since(&d, r, 1001));
        std::fs::create_dir_all(d.join("reftable")).unwrap();
        assert!(log_since(&d, r, 1001), "reftable keeps no such files: ask");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn images_are_checked_by_type_bytes_size_and_count() {
        let ok = images(Some(&json!([{"media_type": "image/png", "data": PNG, "name": "dot.png"}]))).unwrap();
        assert_eq!((ok[0].size, ok[0].name.as_str()), (70, "dot.png"));
        assert_eq!(images(None).unwrap(), vec![]);
        let bad = |v: Value| images(Some(&v)).unwrap_err();
        assert!(bad(json!([{"media_type": "image/svg+xml", "data": PNG}])).contains("not an image type"));
        assert!(bad(json!([{"media_type": "image/jpeg", "data": PNG, "name": "x.jpg"}])).contains("x.jpg: its bytes are not a image/jpeg"));
        assert!(bad(json!([{"media_type": "image/png", "data": "not base64!"}])).contains("not base64"));
        let big = format!("iVBORw0K{}", "A".repeat(IMAGE_MAX / 3 * 4 + 8));
        assert!(bad(json!([{"media_type": "image/png", "data": big}])).contains("at most 5 MB"));
        let many: Vec<Value> = (0..21).map(|_| json!({"media_type": "image/png", "data": PNG})).collect();
        assert!(bad(Value::Array(many)).contains("at most 20"));
    }

    #[test]
    fn a_user_line_puts_images_first_and_a_steer_goes_next() {
        assert_eq!(user_line("hi", &[], None), json!({"type": "user", "message": {"role": "user", "content": "hi"}}), "no images: as before");
        let im = images(Some(&json!([{"media_type": "image/png", "data": PNG}]))).unwrap();
        let l = user_line("look", &im, Some("u-1"));
        assert_eq!(l["message"]["content"][0]["type"], "image");
        assert_eq!(l["message"]["content"][0]["source"]["media_type"], "image/png");
        assert_eq!(l["message"]["content"][1], json!({"type": "text", "text": "look"}));
        assert_eq!((l["priority"].as_str(), l["uuid"].as_str()), (Some("next"), Some("u-1")));
        assert_eq!(im[0].meta().media_type, "image/png");
    }

    #[test]
    fn effort_is_checked_and_read_from_the_command_line() {
        assert_eq!(effort_request("high").unwrap()["settings"]["effortLevel"], "high");
        assert!(effort_request("bogus").is_err());
        let a = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
        assert_eq!(effort_of(&a("claude -p --effort xhigh")).as_deref(), Some("xhigh"));
        assert_eq!(effort_of(&a("claude --effort=low")).as_deref(), Some("low"));
        assert_eq!(effort_of(&a("claude -p")), None);
        let mut t = Turns::default();
        t.steers.push(("u1".into(), "s4".into(), false));
        assert!(!t.steer_waits(), "unreported holds nothing");
        assert_eq!(t.steer_state("u1", "queued"), None, "queued is not started");
        assert!(t.steer_waits());
        assert_eq!(t.steer_state("other", "started"), None);
        assert_eq!(t.steer_state("u1", "started").as_deref(), Some("s4"));
        assert!(t.steers.is_empty());
        t.effort_asked = Some(("r1".into(), "max".into()));
        t.acked("other", true);
        assert_eq!(t.effort, None);
        t.acked("r1", true);
        assert_eq!(t.effort.as_deref(), Some("max"));
    }

    #[test]
    fn numstat_reads_plain_renamed_and_binary_files() {
        // Rust's \0 is a NUL; the 2 after the second one is the rename's count.
        let out = "3\t1\ta.txt\0-\t-\tlogo.png\x002\t0\t\0old name.rs\0new name.rs\0";
        let f = numstat(out);
        assert_eq!(f.len(), 3, "{f:?}");
        assert_eq!((f[0].path.as_str(), f[0].add, f[0].del, f[0].binary), ("a.txt", 3, 1, false));
        assert!(f[1].binary);
        assert_eq!((f[2].path.as_str(), f[2].from.as_deref()), ("new name.rs", Some("old name.rs")));
        assert!(hex_ok("e1621cf7") && !hex_ok("HEAD") && !hex_ok("--output=x"));
    }

    #[test]
    fn ref_parts_are_plain() {
        assert!(ref_name("sess-1", "1796-m3", "before").is_ok());
        assert!(ref_name("../x", "1-m", "before").is_err());
        assert!(ref_name("s", "1-m", "middle").is_err());
        assert!(ref_name("s", "a b", "after").is_err());
        assert_eq!(turn_key(12, "m/3 x"), "12-m3x");
    }
}
