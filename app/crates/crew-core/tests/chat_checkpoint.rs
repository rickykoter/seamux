//! Turn snapshots (crew-core chat::turns) on throwaway git
//! repositories, and the relay's hooks that take them, against
//! fake-claude.py. HOME and git's config point at a temp folder (L10): no
//! test reads or writes the person's own.

use crew_core::chat::relay::{Opts, Relay};
use crew_core::chat::turns;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Once;
use std::time::{Duration, Instant};

static N: AtomicU32 = AtomicU32::new(0);
static HOME: Once = Once::new();

/// A fresh temp folder, after pointing HOME and git's config away from the
/// person's.
fn tmp(name: &str) -> PathBuf {
    HOME.call_once(|| {
        let home = std::env::temp_dir().join(format!("ckpt-home-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        std::env::set_var("HOME", &home);
        std::env::set_var("XDG_CONFIG_HOME", home.join(".config"));
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        std::env::set_var("GIT_CONFIG_GLOBAL", home.join("gitconfig"));
        std::fs::write(home.join("gitconfig"), "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n").unwrap();
    });
    let d = std::env::temp_dir().join(format!("ckpt-{}-{}-{name}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn git(dir: &Path, args: &[&str]) -> String {
    let o = Command::new("git").args(args).current_dir(dir).output().unwrap();
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

fn write(dir: &Path, f: &str, s: &str) {
    std::fs::write(dir.join(f), s).unwrap();
}

/// A repository with one commit: a.txt, and a .gitignore for *.log.
fn repo(name: &str) -> PathBuf {
    let d = tmp(name);
    git(&d, &["init", "-q"]);
    write(&d, "a.txt", "one\n");
    write(&d, ".gitignore", "*.log\n");
    write(&d, "demo.pem", "tracked\n");
    git(&d, &["add", "-A"]);
    git(&d, &["commit", "-qm", "first"]);
    d
}

#[test]
fn a_snapshot_holds_every_edit_and_touches_nothing_of_the_persons() {
    let d = repo("snap");
    // An edit the way Bash makes one, a new file, an ignored file, and a
    // file the person staged.
    write(&d, "a.txt", "two\n");
    write(&d, "b.txt", "new\n");
    write(&d, "c.log", "noise\n");
    write(&d, ".env", "TOKEN=secret\n");
    write(&d, "demo.pem", "edited\n");
    write(&d, "s.txt", "staged\n");
    git(&d, &["add", "s.txt"]);
    let index = std::fs::read(d.join(".git/index")).unwrap();
    let (head, status) = (git(&d, &["rev-parse", "HEAD"]), git(&d, &["status", "--porcelain"]));

    let c = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    assert_eq!(git(&d, &["show", &format!("{c}:a.txt")]), "two");
    assert_eq!(git(&d, &["show", &format!("{c}:b.txt")]), "new");
    assert_eq!(git(&d, &["show", &format!("{c}:s.txt")]), "staged");
    assert!(Command::new("git").args(["cat-file", "-e", &format!("{c}:c.log")]).current_dir(&d).stderr(std::process::Stdio::null()).status().unwrap().code() != Some(0), "an ignored file stays out");
    assert!(Command::new("git").args(["cat-file", "-e", &format!("{c}:.env")]).current_dir(&d).stderr(std::process::Stdio::null()).status().unwrap().code() != Some(0), "a secret-looking file stays out");
    assert_eq!(git(&d, &["show", &format!("{c}:demo.pem")]), "edited", "a tracked file is snapshotted whatever its name");
    assert_eq!(git(&d, &["rev-parse", &format!("{c}^1")]), head, "HEAD is its parent");

    assert_eq!(std::fs::read(d.join(".git/index")).unwrap(), index, "the person's index is untouched");
    assert_eq!(git(&d, &["rev-parse", "HEAD"]), head, "no branch moved");
    assert_eq!(git(&d, &["status", "--porcelain"]), status, "git status says the same");
    assert_eq!(git(&d, &["branch", "--list"]).lines().count(), 1, "no branch made");

    turns::keep(&d, "sess-1", "1-m0", "after", &c).unwrap();
    assert_eq!(git(&d, &["for-each-ref", "--format=%(refname)", "refs/regatta/chat"]), "refs/regatta/chat/sess-1/1-m0-after");
}

#[test]
fn a_folder_outside_git_says_so() {
    let d = tmp("nogit");
    let e = turns::snapshot(&d, Duration::from_secs(5)).unwrap_err();
    assert!(e.contains("not a git repository"), "{e}");
}

#[test]
fn a_turn_counts_its_own_work_and_leaves_out_a_pull() {
    // Upstream, a teammate's clone, and the chat's worktree.
    let up = tmp("up");
    git(&up, &["init", "-q", "--bare"]);
    let seed = repo("seed");
    git(&seed, &["remote", "add", "origin", up.to_str().unwrap()]);
    git(&seed, &["push", "-q", "origin", "HEAD:main"]);
    let mate = tmp("mate");
    git(&mate, &["clone", "-q", up.to_str().unwrap(), "."]);
    let w = tmp("w");
    git(&w, &["clone", "-q", up.to_str().unwrap(), "."]);

    let before = turns::snapshot(&w, Duration::from_secs(10)).unwrap();
    // While the turn runs: the teammate pushes x.txt; the turn commits
    // y.txt, pulls (a merge), and leaves w.txt uncommitted.
    write(&mate, "x.txt", "theirs\n");
    git(&mate, &["add", "x.txt"]);
    git(&mate, &["commit", "-qm", "theirs"]);
    git(&mate, &["push", "-q", "origin", "HEAD:main"]);
    write(&w, "y.txt", "mine\n");
    git(&w, &["add", "y.txt"]);
    git(&w, &["commit", "-qm", "mine"]);
    git(&w, &["pull", "-q", "--no-rebase", "--no-edit", "origin", "main"]);
    write(&w, "w.txt", "draft\n");
    let after = turns::snapshot(&w, Duration::from_secs(10)).unwrap();

    let files = turns::turn_files(&w, &before, &after).unwrap();
    assert_eq!(files, vec!["w.txt".to_string(), "y.txt".to_string()], "x.txt came by the pull");
    // Without a fetch in the turn, every changed file counts.
    let again = turns::snapshot(&w, Duration::from_secs(10)).unwrap();
    write(&w, "x.txt", "edited here\n");
    let last = turns::snapshot(&w, Duration::from_secs(10)).unwrap();
    assert_eq!(turns::turn_files(&w, &again, &last).unwrap(), vec!["x.txt".to_string()]);
}

#[test]
fn pruning_keeps_the_last_turns_and_drops_idle_sessions() {
    let d = repo("prune");
    let c = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    let now = 10_000_000u64;
    for i in 0..55u64 {
        let key = turns::turn_key(now - 1000 + i, &format!("m{i}"));
        turns::keep(&d, "s", &key, "before", &c).unwrap();
        turns::keep(&d, "s", &key, "after", &c).unwrap();
    }
    turns::keep(&d, "old", &turns::turn_key(5, "m1"), "after", &c).unwrap();
    turns::keep(&d, "other", &turns::turn_key(now - 10, "m1"), "after", &c).unwrap();
    let dropped = turns::prune(&d, "s", 50, 1_000_000, now).unwrap();
    assert_eq!(dropped, 11, "5 turns of two refs, and the idle session's one");
    let left = git(&d, &["for-each-ref", "--format=%(refname)", "refs/regatta/chat"]);
    let s: Vec<&str> = left.lines().filter(|l| l.starts_with("refs/regatta/chat/s/")).collect();
    assert_eq!(s.len(), 100);
    assert!(!left.contains(&format!("/{}-m4-", now - 1000 + 4)), "the oldest turns went");
    assert!(left.contains(&format!("/{}-m5-after", now - 1000 + 5)), "the newest 50 stay");
    assert!(!left.contains("/old/"), "an idle session's refs went");
    assert!(left.contains("/other/"), "another live session is not pruned for this one");
}

// ---- the relay's hooks, against fake-claude.py ----

fn sock() -> PathBuf {
    let p = PathBuf::from(format!("/tmp/cck-{}-{}.sock", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_file(&p);
    p
}

fn start(socket: &Path, cwd: &Path) -> Relay {
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    Relay::start(Opts { socket: socket.to_path_buf(), argv: vec!["python3".into(), fake.to_string_lossy().into()], cwd: Some(cwd.to_path_buf()), log_to_stderr: true, quiet: true, stdio: false, crew: None }).unwrap()
}

struct Client {
    w: UnixStream,
    r: BufReader<UnixStream>,
    events: Vec<Value>,
}

impl Client {
    fn new(socket: &Path) -> Client {
        let w = UnixStream::connect(socket).unwrap();
        w.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
        let r = BufReader::new(w.try_clone().unwrap());
        let mut c = Client { w, r, events: Vec::new() };
        c.send(json!({"op": "hello"}));
        c
    }

    fn send(&mut self, v: Value) {
        writeln!(self.w, "{v}").unwrap();
    }

    /// Read until an event matches, keeping every event seen.
    fn until(&mut self, f: impl Fn(&Value) -> bool, secs: u64) -> Option<Value> {
        if let Some(e) = self.events.iter().find(|e| f(e)) {
            return Some(e.clone());
        }
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            let mut line = String::new();
            match self.r.read_line(&mut line) {
                Ok(0) => return None,
                Ok(_) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    if v["op"] == "event" {
                        let e = v["event"].clone();
                        self.events.push(e.clone());
                        if f(&e) {
                            return Some(e);
                        }
                    }
                }
                Err(_) => continue,
            }
        }
        None
    }
}

fn kind<'a>(k: &'a str) -> impl Fn(&Value) -> bool + 'a {
    move |e: &Value| e["kind"] == k
}

#[test]
fn each_turn_is_snapshotted_and_a_queued_message_waits_for_the_after() {
    let d = repo("relay");
    let s = sock();
    let relay = start(&s, &d);
    let mut a = Client::new(&s);
    a.send(json!({"op": "send", "text": "PERM"}));
    let sent = a.until(|e| e["kind"] == "sent", 10).expect("sent");
    let before = a.until(|e| e["kind"] == "checkpoint" && e["phase"] == "before", 10).expect("before");
    assert_eq!(before["sent_id"], sent["id"]);
    assert!(before["commit"].is_string(), "{before}");
    let p = a.until(kind("permission"), 10).expect("permission");
    // Edit while the turn runs, then queue a second message behind it.
    write(&d, "a.txt", "changed in the turn\n");
    a.send(json!({"op": "send", "text": "two"}));
    a.until(kind("queued"), 10).expect("queued");
    a.send(json!({"op": "answer", "request_id": p["request_id"], "response": {"behavior": "allow"}}));
    let second = a.until(|e| e["kind"] == "sent" && e["text"] == "two", 20).expect("the queued message went");
    let after = a.events.iter().find(|e| e["kind"] == "checkpoint" && e["phase"] == "after").cloned().expect("an after snapshot");
    assert_eq!(after["turn"], before["turn"]);
    assert!(after["seq"].as_u64() < second["seq"].as_u64(), "the queued message waited for the after snapshot");
    let c = after["commit"].as_str().unwrap();
    assert_eq!(git(&d, &["show", &format!("{c}:a.txt")]), "changed in the turn");
    let next = a.until(|e| e["kind"] == "checkpoint" && e["phase"] == "before" && e["sent_id"] == second["id"], 10).expect("the next turn's before");
    assert_eq!(next["commit"], after["commit"], "a queued turn starts from the last turn's after");
    let files = turns::turn_files(&d, before["commit"].as_str().unwrap(), c).unwrap();
    assert_eq!(files, vec!["a.txt".to_string()]);
    let refs = git(&d, &["for-each-ref", "--format=%(refname)", "refs/regatta/chat/sess-1"]);
    assert!(refs.contains(&format!("{}-before", before["turn"].as_str().unwrap())), "{refs}");
    assert!(refs.contains(&format!("{}-after", after["turn"].as_str().unwrap())), "{refs}");
    relay.stop();
}

#[test]
fn outside_git_a_turn_still_runs_and_its_checkpoint_says_why() {
    let d = tmp("relay-nogit");
    let s = sock();
    let relay = start(&s, &d);
    let mut a = Client::new(&s);
    a.send(json!({"op": "send", "text": "hello"}));
    let before = a.until(|e| e["kind"] == "checkpoint" && e["phase"] == "before", 10).expect("before");
    assert!(before["error"].as_str().unwrap_or("").contains("not a git repository"), "{before}");
    assert!(before.get("commit").is_none());
    assert_eq!(a.until(kind("turn_end"), 10).expect("the turn ended")["status"], "completed");
    let after = a.until(|e| e["kind"] == "checkpoint" && e["phase"] == "after", 10).expect("after");
    assert!(after["error"].is_string());
    relay.stop();
}

#[test]
fn a_turn_claude_dies_in_keeps_its_snapshots() {
    let d = repo("relay-die");
    let s = sock();
    let relay = start(&s, &d);
    let mut a = Client::new(&s);
    a.send(json!({"op": "send", "text": "DIE"}));
    let before = a.until(|e| e["kind"] == "checkpoint" && e["phase"] == "before", 10).expect("before");
    assert_eq!(relay.wait(), 3);
    let turn = before["turn"].as_str().unwrap();
    let refs = git(&d, &["for-each-ref", "--format=%(refname)", "refs/regatta/chat"]);
    assert!(refs.contains(&format!("{turn}-before")), "{refs}");
    assert!(!refs.contains(&format!("{turn}-after")), "the relay takes no after snapshot as it goes: {refs}");
}

// ---- the diff card's scopes (increment 2) ----

#[test]
fn each_diff_scope_compares_what_it_names() {
    let d = repo("diff-scopes");
    git(&d, &["checkout", "-qb", "work"]);
    write(&d, "b.txt", "two\n");
    git(&d, &["add", "-A"]);
    git(&d, &["commit", "-qm", "second"]);
    let second = git(&d, &["rev-parse", "HEAD"]);
    // A turn: a.txt edited and a new file, between two snapshots.
    let before = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    write(&d, "a.txt", "one\nmore\n");
    write(&d, "new name.txt", "fresh\n");
    let after = turns::snapshot(&d, Duration::from_secs(10)).unwrap();

    let turn = turns::diff(&d, &turns::Scope::Turn { before: before.clone(), after: after.clone() }).unwrap();
    let paths: Vec<&str> = turn.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["a.txt", "new name.txt"], "{turn:?}");
    assert_eq!((turn.files[0].add, turn.files[0].del), (1, 0));
    assert!(turn.patch.contains("+more") && turn.patch.contains("+++ b/new name.txt"), "{}", turn.patch);
    assert_eq!((turn.base.as_str(), turn.head.as_str()), (before.as_str(), after.as_str()));

    // Uncommitted: HEAD against the worktree, untracked files included.
    let unc = turns::diff(&d, &turns::Scope::Uncommitted).unwrap();
    assert_eq!(unc.base, second);
    assert_eq!(unc.files.len(), 2, "{unc:?}");

    // The branch: from where it left main, so b.txt's commit counts too.
    let br = turns::diff(&d, &turns::Scope::Branch).unwrap();
    assert_eq!(br.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["a.txt", "b.txt", "new name.txt"]);

    // One commit: its own change only.
    let one = turns::diff(&d, &turns::Scope::Commit(second[..10].to_string())).unwrap();
    assert_eq!(one.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["b.txt"]);
    let first = turns::commits(&d, 5).unwrap();
    assert_eq!(first.iter().map(|c| c.1.as_str()).collect::<Vec<_>>(), ["second", "first"]);
    let root = turns::diff(&d, &turns::Scope::Commit(first[1].0.clone())).unwrap();
    assert!(root.files.iter().any(|f| f.path == "a.txt"), "a first commit compares with the empty tree");

    // Nothing but commit ids gets to git.
    assert!(turns::diff(&d, &turns::Scope::Commit("--output=/tmp/x".into())).is_err());
    assert!(turns::diff(&d, &turns::Scope::Turn { before: "HEAD".into(), after: after.clone() }).is_err());
    // The person's index and status are as they were.
    assert_eq!(git(&d, &["diff", "--cached", "--name-only"]), "");
}

#[test]
fn a_turn_that_changed_nothing_has_no_files() {
    let d = repo("diff-none");
    let a = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    let b = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    let t = turns::diff(&d, &turns::Scope::Turn { before: a, after: b }).unwrap();
    assert!(t.files.is_empty() && t.patch.is_empty(), "{t:?}");
}

#[test]
fn a_turn_with_an_odd_name_and_a_huge_file_still_shows() {
    let d = repo("diff-odd");
    let before = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    write(&d, "café.txt", "naïve\n");
    // Over the 1 MB a card gets: the patch is cut, the file still listed.
    let big: String = (0..40_000).map(|i| format!("line {i} of a generated file\n")).collect();
    write(&d, "big.txt", &big);
    let after = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    let t = turns::diff(&d, &turns::Scope::Turn { before, after }).unwrap();
    let paths: Vec<&str> = t.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["big.txt", "café.txt"], "{paths:?}");
    assert!(t.cut && t.patch.len() <= turns::MAX_PATCH && t.patch.ends_with('\n'), "cut {} at {}", t.cut, t.patch.len());
    assert_eq!(t.files[0].add, 40_000);
}

#[test]
fn a_chat_in_a_subfolder_sees_its_turns_files() {
    let d = repo("diff-sub");
    std::fs::create_dir_all(d.join("app/ui")).unwrap();
    let sub = d.join("app");
    let before = turns::snapshot(&sub, Duration::from_secs(10)).unwrap();
    write(&d, "app/ui/x.ts", "export const x = 1;\n");
    write(&d, "a.txt", "one\ntwo\n");
    let after = turns::snapshot(&sub, Duration::from_secs(10)).unwrap();
    let t = turns::diff(&sub, &turns::Scope::Turn { before, after }).unwrap();
    let paths: Vec<&str> = t.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["a.txt", "app/ui/x.ts"], "named from the top, outside the folder too: {paths:?}");
    assert!(t.patch.contains("+++ b/app/ui/x.ts") && t.patch.contains("+two"), "{}", t.patch);
}

// ---- revert a turn's files, and undo it (increment 3) ----

fn read(d: &Path, f: &str) -> Option<String> {
    std::fs::read_to_string(d.join(f)).ok()
}

/// A turn that edits a.txt, deletes demo.pem and creates b/new.txt; the
/// person's own untracked notes.txt is there all along.
fn a_turn(name: &str) -> (PathBuf, String, String) {
    let d = repo(name);
    write(&d, "notes.txt", "mine\n");
    let before = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    write(&d, "a.txt", "one\nturn\n");
    std::fs::remove_file(d.join("demo.pem")).unwrap();
    std::fs::create_dir_all(d.join("b")).unwrap();
    write(&d, "b/new.txt", "made\n");
    let after = turns::snapshot(&d, Duration::from_secs(10)).unwrap();
    (d, before, after)
}

#[test]
fn revert_puts_back_only_the_turns_files_and_undo_restores_them() {
    let (d, before, after) = a_turn("revert");
    let head = git(&d, &["rev-parse", "HEAD"]);
    let status = git(&d, &["status", "--porcelain"]);
    let r = turns::revert(&d, "sess-1", "1700000000000-m1", &before, &after).unwrap();
    assert_eq!(read(&d, "a.txt").as_deref(), Some("one\n"), "an edited file is restored");
    assert_eq!(read(&d, "demo.pem").as_deref(), Some("tracked\n"), "a deleted file comes back");
    assert!(read(&d, "b/new.txt").is_none(), "a created file is removed");
    assert_eq!(read(&d, "notes.txt").as_deref(), Some("mine\n"), "a file the turn did not touch is left");
    assert_eq!((r.restored.len(), r.removed.clone()), (2, vec!["b/new.txt".to_string()]), "{r:?}");
    assert_eq!(git(&d, &["rev-parse", "HEAD"]), head, "HEAD is untouched");
    assert_eq!(git(&d, &["diff", "--cached", "--name-only"]), "", "the index is untouched");
    assert!(turns::reverted(&d, "sess-1", "1700000000000-m1"));

    let u = turns::undo_revert(&d, "sess-1", "1700000000000-m1", &before, &after).unwrap();
    assert_eq!(read(&d, "a.txt").as_deref(), Some("one\nturn\n"));
    assert!(read(&d, "demo.pem").is_none());
    assert_eq!(read(&d, "b/new.txt").as_deref(), Some("made\n"));
    assert_eq!(git(&d, &["status", "--porcelain"]), status, "undo puts the tree back exactly");
    assert_eq!(u.restored.len() + u.removed.len(), 3, "{u:?}");
    assert!(!turns::reverted(&d, "sess-1", "1700000000000-m1"), "the undo ref goes");
    assert!(turns::undo_revert(&d, "sess-1", "1700000000000-m1", &before, &after).is_err(), "nothing left to undo");
}

#[test]
fn revert_refuses_a_file_edited_after_the_turn() {
    let (d, before, after) = a_turn("revert-later");
    write(&d, "a.txt", "one\nturn\nand the person's line\n");
    let e = turns::revert(&d, "sess-1", "1700000000000-m1", &before, &after).unwrap_err();
    assert!(e.contains("a.txt") && !e.contains("b/new.txt"), "{e}");
    assert_eq!(read(&d, "a.txt").as_deref(), Some("one\nturn\nand the person's line\n"), "nothing written");
    assert_eq!(read(&d, "b/new.txt").as_deref(), Some("made\n"), "nothing written");
    assert!(!turns::reverted(&d, "sess-1", "1700000000000-m1"), "no undo ref for a refused revert");
    // A file the turn deleted, made again by the person (even one a
    // snapshot leaves out), counts as an edit.
    let (d2, b2, a2) = a_turn("revert-again");
    std::fs::create_dir_all(d2.join("x")).unwrap();
    write(&d2, "demo.pem", "the person's own\n");
    let e = turns::revert(&d2, "sess-1", "1700000000000-m1", &b2, &a2).unwrap_err();
    assert!(e.contains("demo.pem"), "{e}");
    assert_eq!(read(&d2, "demo.pem").as_deref(), Some("the person's own\n"));
}

#[test]
fn undo_refuses_a_file_edited_after_the_revert() {
    let (d, before, after) = a_turn("undo-later");
    turns::revert(&d, "sess-1", "1700000000000-m1", &before, &after).unwrap();
    write(&d, "b/new.txt", "the person made this after\n");
    let e = turns::undo_revert(&d, "sess-1", "1700000000000-m1", &before, &after).unwrap_err();
    assert!(e.contains("b/new.txt"), "{e}");
    assert_eq!(read(&d, "a.txt").as_deref(), Some("one\n"), "nothing written");
    assert!(turns::reverted(&d, "sess-1", "1700000000000-m1"), "the undo stays");
    // Pruning a session's old turns takes their undo refs with them.
    turns::keep(&d, "sess-1", "1700000000000-m1", "before", &before).unwrap();
    assert_eq!(turns::prune(&d, "sess-1", 0, u64::MAX / 2, 1_700_000_000_001).unwrap(), 2);
    assert!(!turns::reverted(&d, "sess-1", "1700000000000-m1"));
}

// ---- send_now waits out the last turn's snapshot (increment 4, note nc644c928) ----

static SLOW_GIT: Once = Once::new();

/// A `git` ahead on PATH that takes 1.5 s over commit-tree in a repo whose
/// .git holds `regatta-slow`, and is plain git everywhere else.
fn slow_git() {
    SLOW_GIT.call_once(|| {
        let real = String::from_utf8(Command::new("sh").args(["-c", "command -v git"]).output().unwrap().stdout).unwrap();
        let dir = std::env::temp_dir().join(format!("slow-git-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = format!(
            "#!/bin/sh\nfor a in \"$@\"; do [ \"$a\" = commit-tree ] && [ -e .git/regatta-slow ] && sleep 1.5; done\nexec {} \"$@\"\n",
            real.trim()
        );
        let w = dir.join("git");
        std::fs::write(&w, script).unwrap();
        std::fs::set_permissions(&w, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", dir.display(), std::env::var("PATH").unwrap_or_default());
        std::env::set_var("PATH", path);
    });
}

impl Client {
    /// The reply to an op (ok or error); events read on the way are kept.
    fn reply(&mut self, op: &str, secs: u64) -> Option<Value> {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            let mut line = String::new();
            match self.r.read_line(&mut line) {
                Ok(0) => return None,
                Ok(_) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    if v["op"] == "event" {
                        self.events.push(v["event"].clone());
                    } else if (v["op"] == "ok" || v["op"] == "error") && v["ref"] == op {
                        return Some(v);
                    }
                }
                Err(_) => continue,
            }
        }
        None
    }
}

#[test]
fn send_now_waits_out_the_last_turns_snapshot_and_then_sends() {
    let d = repo("settle-wait");
    slow_git();
    std::fs::write(d.join(".git/regatta-slow"), "").unwrap();
    let s = sock();
    let relay = start(&s, &d);
    let mut a = Client::new(&s);
    a.send(json!({"op": "send", "text": "SLOW"}));
    a.until(|e| e["kind"] == "checkpoint" && e["phase"] == "before", 15).expect("the turn's before snapshot");
    a.send(json!({"op": "send", "text": "two"}));
    let q = a.until(kind("queued"), 10).expect("queued");
    // A stop holds the queue; the after snapshot is now being taken, slowly.
    a.send(json!({"op": "interrupt"}));
    a.until(|e| e["kind"] == "queued" && e["held"] == true, 10).expect("held after the stop");
    assert!(!a.events.iter().any(|e| e["kind"] == "checkpoint" && e["phase"] == "after"), "the after snapshot is still being taken");
    let t0 = Instant::now();
    a.send(json!({"op": "send_now", "id": q["id"]}));
    let r = a.reply("send_now", 20).expect("a reply");
    assert_eq!(r["op"], "ok", "send_now waits instead of refusing: {r}");
    assert!(t0.elapsed() >= Duration::from_millis(500), "it waited for the snapshot ({:?})", t0.elapsed());
    let sent = a.until(|e| e["kind"] == "sent" && e["text"] == "two", 10).expect("the held message went");
    let after = a.events.iter().find(|e| e["kind"] == "checkpoint" && e["phase"] == "after").cloned().expect("the after snapshot");
    assert!(after["seq"].as_u64() < sent["seq"].as_u64(), "it went after the snapshot");
    let next = a.until(|e| e["kind"] == "checkpoint" && e["phase"] == "before" && e["sent_id"] == sent["id"], 15).expect("its own before");
    // Its before is a fresh snapshot of the same tree (a new commit id).
    let tree = |c: &Value| git(&d, &["rev-parse", &format!("{}^{{tree}}", c.as_str().unwrap())]);
    assert_eq!(tree(&next["commit"]), tree(&after["commit"]), "and starts from what the last turn left");
    a.send(json!({"op": "interrupt"}));
    relay.stop();
}

// ---- chat turns: a chat pane's subagents reach crew's background list ----

#[test]
fn a_background_event_becomes_the_hook_list_crew_keeps() {
    use crew_core::status::Background;
    let tasks = json!([
        {"task_id": "ad8f0ab5bab474a5d", "task_type": "local_agent", "subagent_type": "general-purpose", "description": "Run echo from-sub"},
        {"task_id": "b1", "task_type": "local_bash", "description": "npm run dev"},
        {"task_id": "w1", "task_type": "local_workflow", "workflow_name": "review"},
        {"task_id": "m1", "task_type": "monitor", "description": "watch"},
        {"task_type": "local_agent", "description": "no id"}
    ]);
    let hook = turns::background_tasks(&tasks);
    assert_eq!(hook.as_array().unwrap().len(), 4, "a task with no id is dropped: {hook}");
    let bg = Background::from_payload(&json!({"background_tasks": hook}), "", &[], 7);
    let got: Vec<(&str, &str, &str)> = bg.iter().map(|b| (b.kind.as_str(), b.id.as_str(), b.label.as_str())).collect();
    assert_eq!(got, [("subagent", "ad8f0ab5bab474a5d", "Run echo from-sub"), ("shell", "b1", "npm run dev"), ("workflow", "w1", "review")],
        "crew keeps the kinds that keep a pane working, labelled as its hooks label them");
    assert!(bg.iter().all(|b| b.at == 7));
    assert_eq!(turns::background_tasks(&json!([])), json!([]));
    // A failed after snapshot leaves no older turn's after behind.
    let turn = turns::Turn { key: "k".into(), sent_id: "s".into(), dir: "d".into(), before: None };
    turns_after(&turn);
    // A queued steer that never started stops holding after the grace.
    let mut turns = turns::Turns::new(None);
    turns.steers.push(("u1".into(), "s1".into(), true));
    turns.steers.push(("u2".into(), "s2".into(), false));
    assert!(turns.steer_waits());
    assert!(turns.drop_waiting_steers());
    assert!(!turns.steer_waits());
    assert_eq!(turns.steers.len(), 1, "a steer not yet queued by claude stays");
    assert!(!turns.drop_waiting_steers(), "nothing more to drop");
    // Only news is told; an open list is told again at a turn's end.
    let mut turns = turns::Turns::new(None);
    assert!(turns.background_open().is_none());
    assert!(turns.background_news(&tasks).is_some());
    assert!(turns.background_news(&tasks).is_none(), "the same list again is no news");
    assert_eq!(turns.background_open().unwrap().as_array().unwrap().len(), 4);
    assert_eq!(turns.background_news(&json!([])), Some(json!([])));
    assert!(turns.background_open().is_none(), "an empty list is closed");
    assert_eq!(turns::background_tasks(&Value::Null), json!([]));
}

#[test]
fn the_relay_tells_crew_a_chats_running_subagents() {
    let dir = tmp("bg-crew");
    let log = dir.join("told.jsonl");
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat/fake-claude.py");
    let crew = crew_core::chat::relay::Crew {
        // One line each, not to EOF: another test's child can hold the pipe.
        hook: vec!["/bin/sh".into(), "-c".into(), format!("head -n 1 >> '{}'", log.display())],
        notes: dir.join("notes"),
        ws: "ws-1".into(),
        pane: "P1".into(),
        panes: dir.join("panes"),
    };
    let s = sock();
    let relay = Relay::start(Opts { socket: s.clone(), argv: vec!["python3".into(), fake.to_string_lossy().into()], cwd: None, log_to_stderr: true, quiet: true, stdio: false, crew: Some(crew) }).unwrap();
    let mut a = Client::new(&s);
    a.send(json!({"op": "send", "text": "AGENT"}));
    a.until(|e| e["kind"] == "turn_end", 15).expect("the turn ends");
    let end = Instant::now() + Duration::from_secs(10);
    let told = loop {
        let v: Vec<Value> = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
        if v.iter().filter(|x| x["state"] == "background").count() >= 2 || Instant::now() > end {
            break v;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let bg: Vec<&Value> = told.iter().filter(|x| x["state"] == "background").collect();
    assert_eq!(bg.len(), 2, "one for each change of the list: {told:?}");
    assert_eq!(bg[0]["session_id"], "sess-1");
    assert_eq!(bg[0]["background_tasks"], json!([{"id": "afake0000000001", "type": "subagent", "status": "running", "description": "Run echo from-sub", "agent_type": "general-purpose", "name": ""}]));
    assert_eq!(bg[1]["background_tasks"], json!([]), "and the empty list once it ends");
    assert!(told.iter().all(|x| x["state"] != "background" || x.get("background_tasks").is_some()));
    relay.stop();
    let _ = std::fs::remove_dir_all(&dir);
}

fn turns_after(turn: &turns::Turn) {
    let mut turns = turns::Turns::new(None);
    turns.settled(turn, &Ok("a".repeat(40)));
    assert_eq!(turns.last_after.as_deref(), Some("a".repeat(40).as_str()));
    turns.settled(turn, &Err("the snapshot failed".into()));
    assert!(turns.last_after.is_none(), "a failed after keeps no older after");
}
