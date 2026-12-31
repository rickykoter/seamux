//! Each worktree's branch and whether it holds uncommitted work, kept until
//! something in it changes. A build of the board asked `git status` in every
//! worktree whose answer was GIT_KEEP old, 79 of them on one machine, though
//! at most a few had changed.
//!
//! While `start` has a watcher going, an answer stands until a file in the
//! worktree, its index or its HEAD is written; one that changes all the time
//! (a build, a turn) is still asked at most every GIT_KEEP. Without one (the
//! command line, a watcher that would not start) it stands GIT_KEEP.
//! An event lost without a word is made up for within SWEEP.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crew_core::watch::{Folder, Wake, Watch};

/// The least time between two looks at one folder. A build that wanted to
/// look sooner says so (took_kept), and the feed builds again once it can:
/// the edits of a turn that just ended show within this long.
pub const GIT_KEEP: Duration = Duration::from_secs(10);

/// How often every folder is looked at whatever was heard.
const SWEEP: Duration = Duration::from_secs(900);

/// The files this process may have open before it watches: about ten for each
/// checkout, and what else it does.
const FILES: u64 = 10_240;

/// A folder's branch ("none" when detached or not a repo), and whether
/// `git status` lists anything there.
pub type State = (String, bool);

/// What is known of each folder, with no git and no watcher of its own.
#[derive(Default)]
struct Book {
    /// Each folder's state, and when it was looked at.
    kept: HashMap<String, (Instant, State)>,
    /// The folders the watcher was asked to follow.
    followed: BTreeSet<String>,
    /// Those it has said it is on. Kept apart from the states: it can say so
    /// before a folder's first look is done, or begun.
    watched: BTreeSet<String>,
    /// Those something was heard of since the last look at them began.
    changed: BTreeSet<String>,
}

impl Book {
    /// The state kept for `dir` that may be used at `now`, and whether it is
    /// one that should be looked at again soon.
    fn get(&self, dir: &str, now: Instant) -> Option<(State, bool)> {
        let (at, state) = self.kept.get(dir)?;
        let sure = self.watched.contains(dir) && !self.changed.contains(dir);
        let young = now.saturating_duration_since(*at) < GIT_KEEP;
        (sure || young).then(|| (state.clone(), !sure))
    }

    /// About to look at `dir`: a change from here on counts.
    fn looking(&mut self, dir: &str) {
        self.changed.remove(dir);
    }

    /// What the look at `dir` found, begun at `now`. One git failed at is
    /// kept no longer than GIT_KEEP.
    fn put(&mut self, dir: &str, now: Instant, state: State, failed: bool) {
        self.kept.insert(dir.into(), (now, state));
        if failed {
            self.changed.insert(dir.into());
        }
    }

    /// The watcher woke. A folder's first wake says it is watched from here
    /// on: what was read before that may have missed a change.
    fn wake(&mut self, w: &Wake) {
        if w.full.is_some() {
            self.changed = self.followed.clone();
        }
        for dir in w.keys.iter().filter(|k| self.followed.contains(*k)) {
            self.watched.insert(dir.clone());
            self.changed.insert(dir.clone());
        }
        // One the system would not watch is asked as if there were no watcher.
        self.watched.retain(|d| !w.deaf.contains(d));
    }

    /// Follow `dirs` and no others: what to tell the watcher, if anything.
    fn follow(&mut self, dirs: BTreeSet<String>) -> Vec<(String, Vec<Folder>)> {
        let gone: Vec<String> = self.followed.difference(&dirs).cloned().collect();
        let new: Vec<String> = dirs.difference(&self.followed).cloned().collect();
        self.kept.retain(|d, _| dirs.contains(d));
        self.watched.retain(|d| dirs.contains(d));
        self.changed.retain(|d| dirs.contains(d));
        self.followed = dirs;
        gone.into_iter().map(|d| (d, vec![])).chain(new.into_iter().map(|d| { let f = folders(Path::new(&d)); (d, f) })).collect()
    }
}

/// What a change of `dir`'s state is written in: any file of its checkout but
/// git's own, and of git's the index, HEAD, HEAD's log (a soft reset writes
/// only that), the repo's exclude file, and the submodules' HEADs and indexes.
/// Git's settings are left to SWEEP: every new branch writes the repo's file,
/// which would have every worktree looked at.
fn folders(dir: &Path) -> Vec<Folder> {
    let Some(top) = crew_core::githead::toplevel(dir) else { return vec![] };
    let git: Option<PathBuf> = crew_core::githead::git_dir(&top).and_then(|g| std::fs::canonicalize(g).ok());
    let mut out = vec![Folder::new(top, |_| true).deep().but(".git")];
    if let Some(g) = git {
        out.push(Folder::new(g.join("logs"), |n| n == "HEAD"));
        out.push(Folder::new(g.join("modules"), |n| n == "HEAD" || n == "index").deep());
        let common = crew_core::githead::common_dir(&g);
        out.push(Folder::new(common.join("info"), |n| n == "exclude"));
        // Heard for nothing itself: it covers the git folder of each of the
        // repo's worktrees, so the system watches one folder for them all.
        out.push(Folder::new(common, |_| false).deep());
        out.push(Folder::new(g, |n| n == "HEAD" || n == "index"));
    }
    out
}

fn book() -> std::sync::MutexGuard<'static, Book> {
    static BOOK: OnceLock<Mutex<Book>> = OnceLock::new();
    BOOK.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

static WATCH: OnceLock<Watch> = OnceLock::new();
static KEPT_USED: AtomicBool = AtomicBool::new(false);

/// Hear of changes from here on, for the process's life.
pub fn start() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    let begun = || if crew_core::watch::allow_files(FILES) { Watch::start_with(SWEEP) } else { Err(format!("not allowed {FILES} open files")) };
    ONCE.call_once(|| match begun() {
        Ok((w, rx)) => {
            let _ = WATCH.set(w);
            std::thread::spawn(move || {
                crew_core::macos::set_background_qos();
                while let Ok(w) = rx.recv() {
                    book().wake(&w);
                }
            });
        }
        Err(e) => crate::server::log(&format!("FAIL git state: no watcher ({e}); asked every {}s", GIT_KEEP.as_secs())),
    });
}

/// The folders the board shows now: the checkouts among them are heard of
/// (one that becomes a checkout, from the next build on).
pub fn follow<'a>(dirs: impl Iterator<Item = &'a str>) {
    let Some(w) = WATCH.get() else { return };
    let dirs = dirs.filter(|d| !d.is_empty() && crew_core::githead::toplevel(Path::new(d)).is_some()).map(String::from).collect();
    let mut b = book();
    let tell = b.follow(dirs);
    if !tell.is_empty() {
        w.folders_of(tell);
    }
}

/// Whether a build used state it would rather have looked at again, since
/// this was last asked.
pub fn took_kept() -> bool {
    KEPT_USED.swap(false, Ordering::Relaxed)
}

/// `dir`'s state: the one kept, or git's word now.
pub fn state(dir: &str) -> State {
    let now = Instant::now();
    {
        let mut b = book();
        if let Some((st, again)) = b.get(dir, now) {
            if again {
                KEPT_USED.store(true, Ordering::Relaxed);
            }
            return st;
        }
        b.looking(dir);
    }
    let (st, failed) = look(dir);
    let mut b = book();
    b.put(dir, now, st.clone(), failed);
    // With nothing to say a folder left the board, one past its time goes.
    if WATCH.get().is_none() {
        b.kept.retain(|_, (at, _)| at.elapsed() < GIT_KEEP);
    }
    st
}

/// The branch from git's own files (crew_core::githead); only the dirty mark
/// needs git, and only inside a checkout. Without its optional locks git
/// leaves the index alone, so a look is not a change to hear of. With whether
/// git failed: the mark is then a guess.
fn look(dir: &str) -> (State, bool) {
    let Some(top) = crew_core::githead::toplevel(Path::new(dir)) else { return (("none".into(), false), false) };
    let branch = Some(crew_core::githead::branch(&top)).filter(|b| !b.is_empty()).unwrap_or_else(|| "none".into());
    let said = std::process::Command::new("git")
        .args(["--no-optional-locks", "-C", dir, "status", "--porcelain"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success());
    let dirty = said.as_ref().is_some_and(|o| !o.stdout.trim_ascii().is_empty());
    ((branch, dirty), said.is_none())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wake(keys: &[&str]) -> Wake {
        Wake { keys: keys.iter().map(|k| k.to_string()).collect(), ..Default::default() }
    }

    /// A book that follows /w.
    fn book_of_w() -> Book {
        let mut b = Book::default();
        b.follow(BTreeSet::from(["/w".to_string()]));
        b
    }

    fn st(b: &str) -> State {
        (b.into(), false)
    }

    #[test]
    fn a_watched_folder_keeps_its_state_until_it_changes() {
        let (mut b, t) = (book_of_w(), Instant::now());
        let hour = t + Duration::from_secs(3600);
        b.put("/w", t, st("a"), false);
        assert_eq!(b.get("/w", t), Some((st("a"), true)), "not watched yet: look again soon");
        assert_eq!(b.get("/w", hour), None);
        b.wake(&wake(&["/w"]));
        assert_eq!(b.get("/w", hour), None, "watched from here on, but read before that");
        b.looking("/w");
        b.put("/w", t, st("b"), false);
        assert_eq!(b.get("/w", hour), Some((st("b"), false)), "nothing changed: it stands");
        b.wake(&wake(&["/other"]));
        assert_eq!(b.get("/w", hour), Some((st("b"), false)));
        b.wake(&wake(&["/w"]));
        assert_eq!(b.get("/w", t), Some((st("b"), true)), "changed, but just looked at");
        assert_eq!(b.get("/w", hour), None, "changed: look");
    }

    #[test]
    fn a_folder_watched_before_its_first_look_is_trusted_from_it() {
        let (mut b, t) = (book_of_w(), Instant::now());
        b.wake(&wake(&["/w"]));
        b.looking("/w");
        b.put("/w", t, st("a"), false);
        assert_eq!(b.get("/w", t + Duration::from_secs(3600)), Some((st("a"), false)));
    }

    #[test]
    fn a_change_during_the_look_is_not_lost() {
        let (mut b, t) = (book_of_w(), Instant::now());
        b.put("/w", t, st("a"), false);
        b.wake(&wake(&["/w"]));
        b.looking("/w");
        b.wake(&wake(&["/w"]));
        b.put("/w", t, st("b"), false);
        assert_eq!(b.get("/w", t + GIT_KEEP), None);
    }

    #[test]
    fn a_sweep_makes_every_state_stale() {
        let (mut b, t) = (book_of_w(), Instant::now());
        b.put("/w", t, st("a"), false);
        b.wake(&wake(&["/w"]));
        b.looking("/w");
        b.wake(&Wake { full: Some(crew_core::watch::Full::Sweep), ..Default::default() });
        assert_eq!(b.get("/w", t + GIT_KEEP), None);
    }

    #[test]
    fn a_failed_look_and_an_unwatched_folder_are_asked_again() {
        let (mut b, t) = (book_of_w(), Instant::now());
        b.wake(&wake(&["/w"]));
        b.looking("/w");
        b.put("/w", t, st("a"), true);
        assert_eq!(b.get("/w", t), Some((st("a"), true)));
        assert_eq!(b.get("/w", t + GIT_KEEP), None, "git failed: ask again");
        b.looking("/w");
        b.put("/w", t, st("a"), false);
        assert_eq!(b.get("/w", t + GIT_KEEP), Some((st("a"), false)));
        b.wake(&Wake { deaf: BTreeSet::from(["/w".to_string()]), ..wake(&["/w"]) });
        b.looking("/w");
        b.put("/w", t, st("a"), false);
        assert_eq!(b.get("/w", t + GIT_KEEP), None, "not watched: as with no watcher");
    }

    #[test]
    fn a_folder_that_left_the_board_is_let_go() {
        let set = |d: &[&str]| d.iter().map(|s| s.to_string()).collect::<BTreeSet<_>>();
        let mut b = Book::default();
        assert_eq!(b.follow(set(&["/a", "/b"])).len(), 2);
        assert!(b.follow(set(&["/a", "/b"])).is_empty(), "the same ones: nothing to say");
        b.put("/a", Instant::now(), st("a"), false);
        let tell = b.follow(set(&["/b", "/c"]));
        assert_eq!(tell.iter().map(|(d, _)| d.as_str()).collect::<Vec<_>>(), ["/a", "/c"]);
        b.wake(&wake(&["/a"]));
        assert!(b.kept.is_empty() && b.watched.is_empty(), "nor is a late word of it kept");
    }

    /// On disk: which writes in a checkout and a linked worktree are heard.
    #[test]
    fn edits_commits_and_soft_resets_are_heard_and_a_look_is_not() {
        let root = std::env::temp_dir().join(format!("git-kept-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("main")).unwrap();
        let root = std::fs::canonicalize(&root).unwrap();
        let (main, wt) = (root.join("main"), root.join("wt"));
        let git = |dir: &Path, args: &[&str]| {
            let o = std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().unwrap();
            assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        };
        git(&main, &["init", "-q", "-b", "main"]);
        std::fs::create_dir_all(main.join("src")).unwrap();
        std::fs::write(main.join("src/a"), "1").unwrap();
        git(&main, &["add", "."]);
        git(&main, &["commit", "-q", "-m", "one"]);
        git(&main, &["worktree", "add", "-q", "-b", "wt", wt.to_str().unwrap()]);
        let (m, w) = (main.to_string_lossy().into_owned(), wt.to_string_lossy().into_owned());
        // Written well before the watch: FSEvents may tell of the last second.
        std::thread::sleep(Duration::from_millis(1500));
        let (watch, rx) = Watch::start().unwrap();
        watch.folders_of(vec![(m.clone(), folders(&main)), (w.clone(), folders(&wt))]);
        let heard = |ms: u64| {
            let mut keys = BTreeSet::new();
            while let Ok(w) = rx.recv_timeout(Duration::from_millis(ms)) {
                keys.extend(w.keys);
            }
            keys
        };
        let only = |d: &str| BTreeSet::from([d.to_string()]);
        assert_eq!(heard(1200), BTreeSet::from([m.clone(), w.clone()]), "both watched");
        std::fs::write(wt.join("src/a"), "2").unwrap();
        assert_eq!(heard(1200), only(&w), "an edit in the worktree is its alone");
        assert_eq!(look(&w), (("wt".into(), true), false));
        assert_eq!(look(&m), (("main".into(), false), false));
        assert!(heard(1200).is_empty(), "looking changes nothing");
        git(&wt, &["commit", "-q", "-am", "two"]);
        assert_eq!(heard(1200), only(&w), "a commit");
        assert_eq!(look(&w), (("wt".into(), false), false));
        git(&wt, &["reset", "-q", "--soft", "HEAD~1"]);
        assert_eq!(heard(1200), only(&w), "a soft reset, which leaves the index and the files");
        assert_eq!(look(&w), (("wt".into(), true), false));
        std::fs::create_dir_all(main.join(".git/info")).unwrap();
        assert!(heard(1200).is_subset(&BTreeSet::from([m.clone(), w.clone()])));
        std::fs::write(main.join(".git/info/exclude"), "x\n").unwrap();
        assert_eq!(heard(1200), BTreeSet::from([m.clone(), w.clone()]), "the exclude file is both's");
        std::fs::create_dir_all(main.join(".git/modules/sub")).unwrap();
        std::fs::write(main.join(".git/modules/sub/HEAD"), "x").unwrap();
        assert_eq!(heard(1200), only(&m), "a commit in a submodule");
        let _ = std::fs::remove_dir_all(&root);
    }
}
