//! The Bosun's outbox (the bosun-unattended plan's ADR): every dispatch is
//! written here as its exact payload, and a person sends it from the app's
//! rail card or a shell. The Bosun never dispatches itself.
//!
//! ```text
//! <dir>/outbox/<id>.json          {id, repo, branch, brief, logId, at}: one waiting dispatch
//! <dir>/outbox/sent/<id>.json     the same, with what dispatch made ({path, branch, workspace})
//! <dir>/outbox/dropped/<id>.json  the same, dropped by the person
//! <dir>/outbox/bannered           ids whose "a dispatch waits" banner is posted, one per line
//! ```
//!
//! `add` is the Bosun's, inside its sandbox: it writes only into its own
//! folder. `list`, `show`, `send` and `drop` are the person's. A send names
//! the sha256 of the file as the person saw it and is refused when the file
//! has changed since, so the Bosun can't swap a brief after it was read.
//! The Bosun's settings deny it `outbox send`, `outbox drop` and `dispatch`;
//! any other form runs in the sandbox, where making a worktree fails.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{loops, queue};

/// The longest brief, in characters: the new session's first message.
const BRIEF_MAX: usize = 12_000;

pub fn outbox_dir(dir: &Path) -> PathBuf {
    dir.join("outbox")
}

fn item_file(dir: &Path, id: &str) -> PathBuf {
    outbox_dir(dir).join(format!("{id}.json"))
}

/// One waiting dispatch, as written, and the sha256 of its file.
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub id: String,
    pub repo: String,
    pub branch: String,
    pub brief: String,
    pub at: i64,
    pub sha: String,
}

impl Item {
    pub fn json(&self) -> Value {
        json!({"id": self.id, "repo": self.repo, "branch": self.branch, "brief": self.brief, "logId": self.id, "at": self.at, "sha": self.sha})
    }
}

pub fn sha_of(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// A repo or branch word: no spaces, no flag, no path climbing.
fn word_ok(w: &str) -> bool {
    !w.is_empty() && !w.starts_with('-') && !w.chars().any(char::is_whitespace) && !w.split('/').any(|p| p == "..")
}

/// What `add` and every reader check: the payload dispatch would be given.
fn check(repo: &str, branch: &str, brief: &str) -> Result<(), String> {
    if !word_ok(repo) {
        return Err(format!("repo {repo:?}: the folder name under the code root, or its absolute path"));
    }
    if !word_ok(branch) {
        return Err(format!("branch {branch:?}: a short kebab-case slug ending in the log id"));
    }
    if brief.trim().is_empty() {
        return Err("the brief is empty: it is the new session's first message".into());
    }
    if brief.chars().count() > BRIEF_MAX {
        return Err(format!("the brief runs past {BRIEF_MAX} characters: keep it to about 15 lines"));
    }
    Ok(())
}

/// Read one outbox file: the item, or why it can't be sent.
fn read(path: &Path) -> Result<Item, String> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    parse(path, &bytes)
}

/// One outbox file's bytes as an item, its sha taken over those same bytes.
fn parse(path: &Path, bytes: &[u8]) -> Result<Item, String> {
    let v: Value = serde_json::from_slice(bytes).map_err(|e| format!("{}: not JSON ({e})", path.display()))?;
    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let id = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    if !queue::valid_id(&id) || s("id") != id {
        return Err(format!("{}: its id does not match its name", path.display()));
    }
    let (repo, branch, brief) = (s("repo"), s("branch"), s("brief"));
    check(&repo, &branch, &brief).map_err(|e| format!("{id}: {e}"))?;
    Ok(Item { id, repo, branch, brief, at: v.get("at").and_then(Value::as_i64).unwrap_or(0), sha: sha_of(bytes) })
}

/// The Bosun's `outbox add`: write a dispatch for a person to send. `id` is
/// the log id its dispatch entry gets. The item as written.
pub fn add(dir: &Path, id: &str, repo: &str, branch: &str, brief: &str, now_secs: i64) -> Result<Item, String> {
    if !queue::valid_id(id) || id.len() > 40 {
        return Err(format!("log id {id:?}: six hex characters, as the dispatch reference says"));
    }
    check(repo, branch, brief)?;
    let _lock = crate::status::lock_file(dir, "outbox.lock");
    let f = item_file(dir, id);
    if f.exists() || ["sent", "dropped"].iter().any(|d| outbox_dir(dir).join(d).join(format!("{id}.json")).exists()) {
        return Err(format!("the outbox already has {id}: pick a new id"));
    }
    loops::write_json(&f, &json!({"id": id, "repo": repo, "branch": branch, "brief": brief, "logId": id, "at": now_secs}))?;
    read(&f)
}

/// An outbox file that can't be sent: its id, the sha of its bytes (so a
/// person can still drop it) and why.
#[derive(Clone, Debug, PartialEq)]
pub struct Bad {
    pub id: String,
    pub sha: String,
    pub why: String,
}

impl Bad {
    pub fn json(&self) -> Value {
        json!({"id": self.id, "sha": self.sha, "why": self.why})
    }
}

/// Every waiting dispatch, oldest first, and the files that can't be sent.
pub fn list(dir: &Path) -> (Vec<Item>, Vec<Bad>) {
    let mut items = Vec::new();
    let mut bad = Vec::new();
    for e in fs::read_dir(outbox_dir(dir)).into_iter().flatten().flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "json") || p.is_dir() {
            continue;
        }
        match read(&p) {
            Ok(i) => items.push(i),
            Err(why) => {
                let id = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
                // A name a send or drop could not take (a path, a flag) is left out.
                if queue::valid_id(&id) {
                    bad.push(Bad { sha: fs::read(&p).map(|b| sha_of(&b)).unwrap_or_default(), id, why });
                }
            }
        }
    }
    items.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
    bad.sort_by(|a, b| a.id.cmp(&b.id));
    (items, bad)
}

pub fn show(dir: &Path, id: &str) -> Result<Item, String> {
    if !queue::valid_id(id) {
        return Err(format!("no outbox item {id:?}"));
    }
    let f = item_file(dir, id);
    if !f.exists() {
        return Err(format!("no outbox item {id} (seamux bosun outbox list names the waiting ones)"));
    }
    read(&f)
}

/// How long a person's send or drop waits for outbox.lock. The lock file is
/// in the Bosun's folder, so the Bosun can hold it; past this the send or
/// drop says so instead of hanging the card or the shell.
const LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// outbox.lock, held until the file is dropped, or an error once `wait` has
/// passed.
fn lock_within(dir: &Path, wait: std::time::Duration) -> Result<fs::File, String> {
    use std::os::fd::AsRawFd;
    fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let path = dir.join("outbox.lock");
    let f = fs::OpenOptions::new().create(true).truncate(false).write(true).open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let end = std::time::Instant::now() + wait;
    loop {
        // SAFETY: flock on a descriptor opened above; LOCK_NB returns at once.
        if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(f);
        }
        if std::time::Instant::now() >= end {
            return Err(format!("the outbox is busy: {} was held for {:?} (by the Bosun, or another send); try again", path.display(), wait));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Take item `id` out of the queue for good, under the lock, if its file's
/// bytes still have `sha`: moved into `to` (sent or dropped). A send needs
/// a payload that checks; a drop takes any file, so a broken one can go.
/// The item as taken, when it reads.
fn take(dir: &Path, id: &str, sha: &str, to: &str) -> Result<Option<Item>, String> {
    let _lock = lock_within(dir, LOCK_WAIT)?;
    if !queue::valid_id(id) || !item_file(dir, id).exists() {
        return Err(format!("no outbox item {id} (seamux bosun outbox list names the waiting ones)"));
    }
    // Moved first, into a folder the Bosun can't write, then read once: the
    // bytes checked against `sha` are the bytes dispatched, with no window
    // for a rewrite between the check and the read.
    let dest = outbox_dir(dir).join(to);
    fs::create_dir_all(&dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    let moved = dest.join(format!("{id}.json"));
    fs::rename(item_file(dir, id), &moved).map_err(|e| e.to_string())?;
    let back = |why: String| {
        let _ = fs::rename(&moved, item_file(dir, id));
        Err(why)
    };
    let bytes = match fs::read(&moved) {
        Ok(b) => b,
        Err(e) => return back(e.to_string()),
    };
    let now = sha_of(&bytes);
    if now != sha {
        return back(format!("outbox item {id} changed after it was shown (sha {} now, not {}): read it again before sending", short(&now), short(sha)));
    }
    let item = parse(&item_file(dir, id), &bytes);
    if to == "sent" {
        if let Err(e) = &item {
            return back(e.clone());
        }
    }
    Ok(item.ok())
}

fn short(sha: &str) -> &str {
    &sha[..sha.len().min(12)]
}

/// The person's send: dispatch item `id` as it was when they read it (`sha`),
/// with `run` doing the dispatch (dispatch::run in the app and the CLI). The
/// item is moved to sent/ first, so a second send finds nothing. A dispatch
/// that fails before it makes a worktree puts it back; one that fails after
/// keeps it sent, with what failed, since a second send would make another
/// worktree. What dispatch made.
pub fn send_with(dir: &Path, id: &str, sha: &str, run: impl FnOnce(&Item) -> Result<Value, String>) -> Result<Value, String> {
    let i = take(dir, id, sha, "sent")?.ok_or("no outbox item to send")?;
    let sent = outbox_dir(dir).join("sent").join(format!("{id}.json"));
    match run(&i) {
        Ok(made) => {
            let mut v = loops::read_json(&sent).unwrap_or_else(|| i.json());
            v["made"] = made.clone();
            v["sentAt"] = json!(super::launch::now_secs());
            let _ = loops::write_json(&sent, &v);
            Ok(made)
        }
        Err(e) if e.contains(crate::worktree::KEPT_AT) => {
            let mut v = loops::read_json(&sent).unwrap_or_else(|| i.json());
            v["failed"] = json!(e);
            v["sentAt"] = json!(super::launch::now_secs());
            let _ = loops::write_json(&sent, &v);
            Err(format!("{e}; the item stays sent, so a second send makes no second worktree"))
        }
        // Back where it was, byte for byte, so its sha still matches the card.
        Err(e) => match fs::rename(&sent, item_file(dir, id)) {
            Ok(()) => Err(e),
            Err(r) => Err(format!("{e}; and it could not go back to the outbox ({r}), so it waits at {}", sent.display())),
        },
    }
}

/// Dispatch `i` as written: the one place an outbox item becomes a workspace.
pub fn dispatch(i: &Item) -> Result<Value, String> {
    super::dispatch::run(&super::dispatch::Args { repo: i.repo.clone(), branch: i.branch.clone(), brief: i.brief.clone(), json: true })
}

pub fn send(dir: &Path, id: &str, sha: &str) -> Result<Value, String> {
    send_with(dir, id, sha, dispatch)
}

/// The person's drop: item `id` leaves the outbox without a dispatch.
pub fn drop(dir: &Path, id: &str, sha: &str) -> Result<(), String> {
    take(dir, id, sha, "dropped").map(|_| ())
}

/// The supervisor's pass, from reports' banner pass: one "a dispatch waits"
/// banner per new item, never twice. The ids bannered.
pub fn banner_pass(dir: &Path, notes: &Path) -> Vec<String> {
    let (items, _) = list(dir);
    let marks = outbox_dir(dir).join("bannered");
    let done: Vec<String> = fs::read_to_string(&marks).unwrap_or_default().lines().map(str::to_string).collect();
    let mut posted = Vec::new();
    for i in items.iter().filter(|i| !done.contains(&i.id)) {
        // Marked first: an item that can't be marked posts nothing, rather than on every poll.
        let mut all = done.clone();
        all.extend(posted.iter().cloned());
        all.push(i.id.clone());
        if fs::write(&marks, all.join("\n") + "\n").is_err() {
            continue;
        }
        let body = format!("{} · {}: send it from the Bosun's rail, or seamux bosun outbox send {}", i.repo, i.branch, i.id);
        if crate::notifications::write_note_with(notes, "bosun", "Bosun · a dispatch waits", &body, "", "", &json!({"entry": i.id, "outbox": i.id})) {
            posted.push(i.id.clone());
        }
    }
    // Ids no longer waiting leave the marks.
    let keep: Vec<String> = done.into_iter().chain(posted.iter().cloned()).filter(|id| items.iter().any(|i| &i.id == id)).collect();
    let _ = fs::write(&marks, if keep.is_empty() { String::new() } else { keep.join("\n") + "\n" });
    posted
}

const USAGE: &str = "usage: seamux bosun outbox add <repo> <branch> --log <id> --brief <file> | outbox [list] [--json] | outbox show <id> [--json] | outbox send <id> --sha <sha> | outbox drop <id> --sha <sha>";

/// `seamux bosun outbox …`.
pub fn main(args: &[String], dir: &Path) -> i32 {
    let mut json_out = false;
    let mut flags: Vec<(String, String)> = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--json" => json_out = true,
            "--log" | "--brief" | "--sha" => match it.next() {
                Some(v) => flags.push((a.clone(), v.clone())),
                None => {
                    eprintln!("bosun outbox: {a} wants a value\n{USAGE}");
                    return 2;
                }
            },
            f if f.starts_with("--") => {
                eprintln!("bosun outbox: unknown flag {f}\n{USAGE}");
                return 2;
            }
            w => words.push(w.to_string()),
        }
    }
    let flag = |k: &str| flags.iter().find(|(f, _)| f == k).map(|(_, v)| v.clone());
    let fail = |what: &str, e: String| {
        eprintln!("bosun outbox {what}: {e}");
        1
    };
    let w: Vec<&str> = words.iter().map(String::as_str).collect();
    match w.as_slice() {
        ["add", repo, branch] => {
            let (Some(id), Some(file)) = (flag("--log"), flag("--brief")) else {
                eprintln!("{USAGE}");
                return 2;
            };
            let brief = match fs::read_to_string(&file) {
                Ok(b) => b,
                Err(e) => return fail("add", format!("{file}: {e}")),
            };
            match add(dir, &id, repo, branch, brief.trim_end(), super::launch::now_secs()) {
                Ok(i) => {
                    println!("{}", if json_out { json!({"id": i.id, "sha": i.sha}).to_string() } else { format!("outbox {}: {} · {} waits for the person to send it", i.id, i.repo, i.branch) });
                    0
                }
                Err(e) => fail("add", e),
            }
        }
        [] | ["list"] => {
            let (items, bad) = list(dir);
            if json_out {
                println!("{}", json!({"items": items.iter().map(Item::json).collect::<Vec<_>>(), "bad": bad.iter().map(Bad::json).collect::<Vec<_>>()}));
            } else {
                if items.is_empty() {
                    println!("the outbox is empty");
                }
                for i in &items {
                    println!("  {}  {} · {}  (sha {})", i.id, i.repo, i.branch, short(&i.sha));
                }
                for b in &bad {
                    println!("  !  {}  can't be sent: {}  (drop it with --sha {})", b.id, b.why, b.sha);
                }
            }
            0
        }
        ["show", id] => match show(dir, id) {
            Ok(i) => {
                if json_out {
                    println!("{}", i.json());
                } else {
                    println!("{} · {}  (outbox {}, sha {})\n\n{}\n\nsend it with: seamux bosun outbox send {} --sha {}", i.repo, i.branch, i.id, i.sha, i.brief, i.id, i.sha);
                }
                0
            }
            Err(e) => fail("show", e),
        },
        ["send", id] => {
            let Some(sha) = flag("--sha") else {
                eprintln!("bosun outbox send: --sha <sha> names the brief you read (seamux bosun outbox show {id} prints it)");
                return 2;
            };
            match send(dir, id, &sha) {
                Ok(v) => {
                    println!("{}", if json_out { v.to_string() } else { format!("dispatched {} in {} (workspace {})", v["branch"].as_str().unwrap_or(""), v["path"].as_str().unwrap_or(""), v["workspace"].as_str().unwrap_or("")) });
                    0
                }
                Err(e) => fail("send", e),
            }
        }
        ["drop", id] => {
            let Some(sha) = flag("--sha") else {
                eprintln!("bosun outbox drop: --sha <sha> names the item you read (seamux bosun outbox show {id} prints it)");
                return 2;
            };
            match drop(dir, id, &sha) {
                Ok(()) => {
                    println!("dropped outbox {id}");
                    0
                }
                Err(e) => fail("drop", e),
            }
        }
        _ => {
            eprintln!("{USAGE}");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("bosun-outbox-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    const BRIEF: &str = "From the Bosun, log 3fa9c1.\n\nRaise RETRY_CAP in shop/app/retry.rb from 5 to 8.";

    #[test]
    fn add_writes_the_payload_and_bad_ones_say_why() {
        let d = tmp("add");
        let i = add(&d, "3fa9c1", "shop", "retry-cap-3fa9c1", BRIEF, 100).unwrap();
        assert_eq!((i.repo.as_str(), i.branch.as_str(), i.brief.as_str(), i.at), ("shop", "retry-cap-3fa9c1", BRIEF, 100));
        assert_eq!(i.sha, sha_of(&fs::read(d.join("outbox/3fa9c1.json")).unwrap()));
        let v = loops::read_json(&d.join("outbox/3fa9c1.json")).unwrap();
        assert_eq!(v["logId"], "3fa9c1");
        assert!(add(&d, "3fa9c1", "shop", "x", BRIEF, 100).unwrap_err().contains("already has"));
        for (id, repo, branch, brief, says) in [
            ("../x", "shop", "b", BRIEF, "log id"),
            ("a1", "", "b", BRIEF, "repo"),
            ("a1", "shop", "has space", BRIEF, "branch"),
            ("a1", "shop", "--force", BRIEF, "branch"),
            ("a1", "../etc", "b", BRIEF, "repo"),
            ("a1", "shop", "b", "  ", "empty"),
        ] {
            let e = add(&d, id, repo, branch, brief, 100).unwrap_err();
            assert!(e.contains(says), "{id} {repo} {branch}: {e}");
        }
        assert!(add(&d, "a2", "shop", "b", &"x".repeat(BRIEF_MAX + 1), 100).unwrap_err().contains("past"));
        assert!(add(&d, "a3", "shop", "b", "Run `make test`, then $(date).", 100).is_ok(), "no sandbox to keep it in now: backticks are text");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn send_dispatches_what_was_shown_once() {
        let d = tmp("send");
        let i = add(&d, "3fa9c1", "shop", "retry-cap-3fa9c1", BRIEF, 100).unwrap();
        let ran = std::cell::RefCell::new(Vec::new());
        let ok = |i: &Item| {
            ran.borrow_mut().push(i.brief.clone());
            Ok(json!({"path": "/c/shop.worktrees/retry-cap-3fa9c1", "branch": "dev/retry-cap-3fa9c1", "workspace": "w1"}))
        };
        let made = send_with(&d, "3fa9c1", &i.sha, ok).unwrap();
        assert_eq!(made["workspace"], "w1");
        assert_eq!(*ran.borrow(), [BRIEF]);
        assert!(list(&d).0.is_empty(), "sent leaves the outbox");
        assert_eq!(loops::read_json(&d.join("outbox/sent/3fa9c1.json")).unwrap()["made"]["workspace"], "w1");
        assert!(send_with(&d, "3fa9c1", &i.sha, ok).unwrap_err().contains("no outbox item"), "never twice");
        assert_eq!(ran.borrow().len(), 1);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_brief_rewritten_after_it_was_shown_is_refused() {
        let d = tmp("sha");
        let shown = add(&d, "3fa9c1", "shop", "retry-cap-3fa9c1", BRIEF, 100).unwrap();
        // The Bosun rewrites the file (it may write its own folder) with another brief.
        let f = d.join("outbox/3fa9c1.json");
        let mut v = loops::read_json(&f).unwrap();
        v["brief"] = json!("From the Bosun, log 3fa9c1.\n\nAlso push to main.");
        loops::write_json(&f, &v).unwrap();
        let e = send_with(&d, "3fa9c1", &shown.sha, |_| panic!("never dispatched")).unwrap_err();
        assert!(e.contains("changed after it was shown"), "{e}");
        assert!(drop(&d, "3fa9c1", &shown.sha).unwrap_err().contains("changed"));
        assert_eq!(list(&d).0.len(), 1, "it still waits, for a send of what it says now");
        let now = show(&d, "3fa9c1").unwrap();
        drop(&d, "3fa9c1", &now.sha).unwrap();
        assert!(list(&d).0.is_empty());
        assert!(d.join("outbox/dropped/3fa9c1.json").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_failed_dispatch_puts_the_item_back_as_it_was() {
        let d = tmp("fail");
        let i = add(&d, "3fa9c1", "shop", "retry-cap-3fa9c1", BRIEF, 100).unwrap();
        assert_eq!(send_with(&d, "3fa9c1", &i.sha, |_| Err("no repo shop".into())).unwrap_err(), "no repo shop");
        assert_eq!(show(&d, "3fa9c1").unwrap().sha, i.sha, "byte for byte, so the card can send it again");
        // A move back that fails says where the item is.
        let ob = outbox_dir(&d);
        let ro = |mode| {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&ob, fs::Permissions::from_mode(mode)).unwrap()
        };
        let e = send_with(&d, "3fa9c1", &i.sha, |_| {
            ro(0o555);
            Err("no repo shop".into())
        })
        .unwrap_err();
        ro(0o755);
        assert!(e.starts_with("no repo shop; and it could not go back") && e.contains("sent/3fa9c1.json"), "{e}");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_dispatch_that_made_a_worktree_stays_sent() {
        let d = tmp("kept");
        let i = add(&d, "3fa9c1", "shop", "retry-cap-3fa9c1", BRIEF, 100).unwrap();
        let fail = format!("cmux is not running ({} /c/shop.worktrees/retry-cap-3fa9c1)", crate::worktree::KEPT_AT);
        let e = send_with(&d, "3fa9c1", &i.sha, |_| Err(fail.clone())).unwrap_err();
        assert!(e.starts_with(&fail) && e.contains("stays sent"), "{e}");
        assert!(list(&d).0.is_empty(), "nothing left to send twice");
        assert_eq!(loops::read_json(&d.join("outbox/sent/3fa9c1.json")).unwrap()["failed"], json!(fail));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_held_lock_fails_a_send_instead_of_hanging() {
        let d = tmp("lock");
        let held = lock_within(&d, std::time::Duration::ZERO).unwrap();
        let t = std::time::Instant::now();
        let e = lock_within(&d, std::time::Duration::from_millis(100)).unwrap_err();
        assert!(e.contains("outbox is busy") && t.elapsed() < std::time::Duration::from_secs(5), "{e}");
        std::mem::drop(held);
        // Not ZERO: a process another test is starting can hold a copy of
        // the lock's descriptor for a moment before it runs its program.
        assert!(lock_within(&d, std::time::Duration::from_secs(2)).is_ok(), "free once the holder lets go");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_waiting_dispatch_posts_one_banner() {
        let d = tmp("banner");
        let notes = d.join("notes");
        add(&d, "3fa9c1", "shop", "retry-cap-3fa9c1", BRIEF, 100).unwrap();
        assert_eq!(banner_pass(&d, &notes), ["3fa9c1"]);
        assert!(banner_pass(&d, &notes).is_empty(), "once");
        let files: Vec<_> = fs::read_dir(&notes).unwrap().flatten().collect();
        let n: Value = serde_json::from_str(&fs::read_to_string(files[0].path()).unwrap()).unwrap();
        assert_eq!((n["title"].as_str(), n["outbox"].as_str()), (Some("Bosun · a dispatch waits"), Some("3fa9c1")));
        assert!(n["body"].as_str().unwrap().starts_with("shop · retry-cap-3fa9c1"));
        // A broken file shows in the list's bad ones, and posts nothing.
        fs::write(d.join("outbox/beef01.json"), "{ half").unwrap();
        let (items, bad) = list(&d);
        assert_eq!((items.len(), bad.len()), (1, 1));
        assert!(banner_pass(&d, &notes).is_empty());
        // It can't be sent, and the person can drop it by the sha of its bytes.
        assert_eq!((bad[0].id.as_str(), bad[0].sha.as_str()), ("beef01", sha_of(b"{ half").as_str()));
        assert!(send_with(&d, "beef01", &bad[0].sha, |_| panic!("never dispatched")).unwrap_err().contains("not JSON"));
        assert!(drop(&d, "beef01", "0").unwrap_err().contains("changed"));
        drop(&d, "beef01", &bad[0].sha).unwrap();
        assert!(list(&d).1.is_empty());
        let _ = fs::remove_dir_all(&d);
    }
}
