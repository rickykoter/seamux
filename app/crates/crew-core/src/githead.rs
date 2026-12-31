//! What `git rev-parse --show-toplevel` and `git branch --show-current` say,
//! read from the files git keeps instead of by starting git: the `.git` folder
//! (or, in a linked worktree or a submodule, the `.git` file naming its folder)
//! and the HEAD in it. The app asked git for these about once a second.
//!
//! A checkout git would read some other way (GIT_DIR set, a bare repository)
//! is read as no repository. The answers are the same as git's for the kinds
//! the tests make; `files` names what to watch for a change.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Opt-in short-TTL cache for long-lived processes (the desktop app): caches
/// `git_dir(top)` and `toplevel(cwd)` for 5s so repeated views/board passes
/// don't re-stat and re-canonicalize every workspace's `.git` chain dozens of
/// times per second. `branch(top)` still reads `HEAD` live (one small file
/// read) so branch switches appear immediately. Standalone CLI and tests stay
/// uncached unless they opt in.
static LIVE_CACHE: AtomicBool = AtomicBool::new(false);
const LIVE_TTL: Duration = Duration::from_secs(5);
const CACHE_CAP: usize = 256;

type DirCache = HashMap<PathBuf, (Instant, Option<PathBuf>)>;

fn top_cache() -> &'static Mutex<DirCache> {
    static C: OnceLock<Mutex<DirCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn dir_cache() -> &'static Mutex<DirCache> {
    static C: OnceLock<Mutex<DirCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Enable the 5-second live cache for `toplevel` and `git_dir` (called once
/// by the desktop app hub).
pub fn enable_live_cache() {
    LIVE_CACHE.store(true, Ordering::Release);
}

/// Whether `dir` is a git folder as git's own test has it (setup.c,
/// is_git_directory): a HEAD that is a ref or an object name, and `objects`
/// and `refs` folders, in `dir` or, for a linked worktree, in the folder its
/// `commondir` names. git passes over any other `.git` (an empty one, say)
/// and looks further up; so does toplevel (review f6).
fn is_git_folder(dir: &Path) -> bool {
    let head = std::fs::read_to_string(dir.join("HEAD")).unwrap_or_default();
    let head = head.trim();
    let named = head.strip_prefix("ref:").is_some_and(|r| r.trim().starts_with("refs/"));
    let sha = matches!(head.len(), 40 | 64) && head.bytes().all(|b| b.is_ascii_hexdigit());
    if !named && !sha {
        return false;
    }
    let common = common_dir(dir);
    common.join("objects").is_dir() && common.join("refs").is_dir()
}

/// The git folder a repo's worktrees share, for the git folder `dir` of one:
/// the one its `commondir` names, or `dir` itself.
pub fn common_dir(dir: &Path) -> PathBuf {
    let Ok(rel) = std::fs::read_to_string(dir.join("commondir")) else { return dir.to_path_buf() };
    let common = dir.join(rel.trim());
    std::fs::canonicalize(&common).unwrap_or(common)
}

fn git_dir_uncached(top: &Path) -> Option<PathBuf> {
    let dot = top.join(".git");
    let meta = std::fs::metadata(&dot).ok()?;
    let dir = if meta.is_dir() {
        dot
    } else {
        let text = std::fs::read_to_string(&dot).ok()?;
        let named = text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
        if Path::new(named).is_absolute() { PathBuf::from(named) } else { top.join(named) }
    };
    is_git_folder(&dir).then_some(dir)
}

/// The git folder of the checkout whose top level is `top`: `top/.git`, or
/// the folder a `.git` file there names (`gitdir: <path>`, relative to `top`),
/// when it is one git would take.
pub fn git_dir(top: &Path) -> Option<PathBuf> {
    if !LIVE_CACHE.load(Ordering::Acquire) {
        return git_dir_uncached(top);
    }
    let now = Instant::now();
    {
        let c = dir_cache().lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, val)) = c.get(top) {
            if now.duration_since(*at) < LIVE_TTL {
                return val.clone();
            }
        }
    }
    let val = git_dir_uncached(top);
    let mut c = dir_cache().lock().unwrap_or_else(|p| p.into_inner());
    if c.len() >= CACHE_CAP {
        c.clear();
    }
    c.insert(top.to_path_buf(), (now, val.clone()));
    val
}

fn toplevel_uncached(cwd: &Path) -> Option<PathBuf> {
    let start = std::fs::canonicalize(cwd).ok()?;
    start.ancestors().find(|d| git_dir(d).is_some()).map(Path::to_path_buf)
}

/// The top level of the checkout `cwd` is in: the nearest folder holding a
/// `.git` that names a git folder. None outside one.
pub fn toplevel(cwd: &Path) -> Option<PathBuf> {
    if !LIVE_CACHE.load(Ordering::Acquire) {
        return toplevel_uncached(cwd);
    }
    let now = Instant::now();
    {
        let c = top_cache().lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, val)) = c.get(cwd) {
            if now.duration_since(*at) < LIVE_TTL {
                return val.clone();
            }
        }
    }
    let val = toplevel_uncached(cwd);
    let mut c = top_cache().lock().unwrap_or_else(|p| p.into_inner());
    if c.len() >= CACHE_CAP {
        c.clear();
    }
    c.insert(cwd.to_path_buf(), (now, val.clone()));
    val
}

/// The branch checked out at `top`, or "" when HEAD is detached or there is
/// no checkout. A branch with no commit yet is named, as git names it.
pub fn branch(top: &Path) -> String {
    let Some(dir) = git_dir(top) else { return String::new() };
    let head = std::fs::read_to_string(dir.join("HEAD")).unwrap_or_default();
    head.trim().strip_prefix("ref: refs/heads/").unwrap_or("").to_string()
}

/// The files whose change can change what this module says for `top`: its
/// HEAD and its index. A watcher on their folder hears a branch switch, a
/// commit and a staged change.
pub fn files(top: &Path) -> Option<(PathBuf, PathBuf)> {
    let dir = git_dir(top)?;
    Some((dir.join("HEAD"), dir.join("index")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git").arg("-C").arg(dir).args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1")
            .output().unwrap();
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    /// What git itself says, and what this module says, for `cwd`.
    fn both(cwd: &Path) -> ((String, String), (String, String)) {
        let theirs_top = git(cwd, &["rev-parse", "--show-toplevel"]);
        let theirs_branch = if theirs_top.is_empty() { String::new() } else { git(cwd, &["branch", "--show-current"]) };
        let ours_top = toplevel(cwd).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        let ours_branch = toplevel(cwd).map(|t| branch(&t)).unwrap_or_default();
        // git prints the top level with symlinks resolved, as canonicalize does.
        let canon = |s: String| if s.is_empty() { s } else { std::fs::canonicalize(&s).map(|p| p.to_string_lossy().into_owned()).unwrap_or(s) };
        ((canon(theirs_top), theirs_branch), (ours_top, ours_branch))
    }

    #[test]
    fn every_kind_of_checkout_reads_as_git_reads_it() {
        let t = Dir(std::env::temp_dir().join(format!("sx-githead-{}", std::process::id())));
        let _ = std::fs::remove_dir_all(&t.0);
        let main = t.0.join("main");
        std::fs::create_dir_all(main.join("a/b")).unwrap();
        let commit = |d: &Path| git(d, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x"]);
        git(&main, &["init", "-q", "-b", "trunk"]);
        let mut cases: Vec<(&str, PathBuf)> = vec![("a branch with no commit yet", main.clone())];
        let check = |name: &str, cwd: &Path| {
            let (theirs, ours) = both(cwd);
            assert_eq!(ours, theirs, "{name}: {}", cwd.display());
        };
        check(cases[0].0, &cases[0].1);
        commit(&main);
        cases = vec![
            ("the top level", main.clone()),
            ("a folder deep inside", main.join("a/b")),
        ];
        git(&main, &["worktree", "add", "-q", "-b", "dev/side", &t.0.join("side").to_string_lossy()]);
        cases.push(("a linked worktree", t.0.join("side")));
        git(&main, &["worktree", "add", "-q", "--detach", &t.0.join("loose").to_string_lossy()]);
        cases.push(("a detached worktree", t.0.join("loose")));
        std::fs::create_dir_all(t.0.join("plain")).unwrap();
        cases.push(("no checkout at all", t.0.join("plain")));
        std::os::unix::fs::symlink(&main, t.0.join("link")).unwrap();
        cases.push(("a symlink to one", t.0.join("link/a")));
        for (name, cwd) in &cases {
            check(name, cwd);
        }
        // A branch switched: HEAD alone moves, and is read again.
        git(&main, &["switch", "-q", "-c", "dev/next"]);
        check("after a switch", &main);
        git(&main, &["checkout", "-q", "--detach"]);
        check("after a detach", &main);
        let (head, index) = files(&toplevel(&t.0.join("side")).unwrap()).unwrap();
        assert!(head.is_file() && head.ends_with("HEAD"), "{head:?}");
        assert!(index.ends_with("index"));
    }

    /// Against git's own answers for real checkouts, one `dir|top|branch`
    /// line each in the file SEAMUX_GITHEAD_CHECK names:
    ///   cargo test -p crew-core --lib githead -- --ignored
    #[test]
    #[ignore]
    fn the_checkouts_listed_read_as_git_read_them() {
        let list = std::fs::read_to_string(std::env::var("SEAMUX_GITHEAD_CHECK").unwrap()).unwrap();
        let mut n = 0;
        for line in list.lines() {
            let mut f = line.splitn(3, '|');
            let (dir, top, br) = (f.next().unwrap(), f.next().unwrap_or(""), f.next().unwrap_or(""));
            let canon = |s: &str| std::fs::canonicalize(s).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            let ours = toplevel(Path::new(dir));
            assert_eq!(ours.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(), if top.is_empty() { String::new() } else { canon(top) }, "{dir}");
            assert_eq!(ours.map(|t| branch(&t)).unwrap_or_default(), br, "{dir}");
            n += 1;
        }
        eprintln!("{n} checkouts read as git reads them");
    }

    #[test]
    fn an_empty_dot_git_inside_a_repo_is_passed_over_as_git_does() {
        let t = Dir(std::env::temp_dir().join(format!("sx-githead-stray-{}", std::process::id())));
        let _ = std::fs::remove_dir_all(&t.0);
        let sub = t.0.join("inner/sub");
        std::fs::create_dir_all(&sub).unwrap();
        git(&t.0, &["init", "-q", "-b", "trunk"]);
        // A stray, empty .git folder between the cwd and the real one.
        std::fs::create_dir_all(t.0.join("inner/.git")).unwrap();
        let theirs = PathBuf::from(git(&sub, &["rev-parse", "--show-toplevel"]));
        let real = std::fs::canonicalize(&t.0).unwrap();
        assert_eq!(theirs, real, "git passes over the empty .git");
        assert_eq!(toplevel(&sub), Some(real.clone()));
        assert_eq!(branch(&real), "trunk");
        assert!(git_dir(&t.0.join("inner")).is_none());
    }

    #[test]
    fn a_dot_git_file_that_names_nothing_is_no_checkout() {
        let t = Dir(std::env::temp_dir().join(format!("sx-githead-bad-{}", std::process::id())));
        std::fs::create_dir_all(&t.0).unwrap();
        std::fs::write(t.0.join(".git"), "gitdir: /no/such/place\n").unwrap();
        assert_eq!(git_dir(&t.0), None);
        assert_eq!(branch(&t.0), "");
    }
}
