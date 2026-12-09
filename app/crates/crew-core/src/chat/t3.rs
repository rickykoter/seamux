//! T3 Code's extras on a chat pane (plan chat-t3): the snapshots each chat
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
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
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
    if !part_ok(session) || !part_ok(turn) || !matches!(phase, "before" | "after") {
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
        let Some(turn) = leaf.strip_suffix("-before").or_else(|| leaf.strip_suffix("-after")) else { continue };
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

fn lines(s: &str) -> std::collections::BTreeSet<String> {
    s.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect()
}

/// The commits that arrived by a fetch between `from_s` and `to_s` (unix
/// seconds, inclusive): each remote-tracking ref's reflog entries in that
/// window, other than a push's own update, give old..new ranges.
fn fetched(cwd: &Path, from_s: u64, to_s: u64, start: &str) -> Result<std::collections::BTreeSet<String>, String> {
    let refs = git(cwd, &["for-each-ref", "--format=%(refname)", "refs/remotes"], &[], AFTER_BUDGET)?;
    let mut out = std::collections::BTreeSet::new();
    for r in refs.lines().map(str::trim).filter(|r| !r.is_empty() && !r.ends_with("/HEAD")) {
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
    let changed = lines(&git(cwd, &["diff", "--name-only", "--no-renames", before, after, "--"], &[], AFTER_BUDGET)?);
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
    let mut own: std::collections::BTreeSet<String> = lines(&git(cwd, &["diff", "--name-only", "--no-renames", &h1, after, "--"], &[], AFTER_BUDGET)?);
    let mut theirs = std::collections::BTreeSet::new();
    for c in lines(&git(cwd, &["rev-list", &format!("{h0}..{h1}"), "--"], &[], AFTER_BUDGET)?) {
        let merge = git(cwd, &["rev-list", "--parents", "-n", "1", &c], &[], AFTER_BUDGET)?.split_whitespace().count() > 2;
        let files = if merge {
            lines(&git(cwd, &["diff-tree", "--no-commit-id", "--name-only", "-r", "--cc", &c], &[], AFTER_BUDGET)?)
        } else {
            lines(&git(cwd, &["diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", &c], &[], AFTER_BUDGET)?)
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
        if let Ok(c) = commit {
            self.last_after = Some(c.clone());
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ref_parts_are_plain() {
        assert!(ref_name("sess-1", "1796-m3", "before").is_ok());
        assert!(ref_name("../x", "1-m", "before").is_err());
        assert!(ref_name("s", "1-m", "middle").is_err());
        assert!(ref_name("s", "a b", "after").is_err());
        assert_eq!(turn_key(12, "m/3 x"), "12-m3x");
    }
}
