//! The chat's file finder: what `@` lists while the person types, and a look
//! at the row they are on. The searching is crew-core's filefind; these
//! commands pick what to search and say how each answer is written in a
//! message, as Claude Code reads an `@` path.
//!
//! A shared chat's guest searches the chat's own checkout, and nothing git
//! ignores there (a `.env`): the wider scopes and typed paths are the host's.
//! Outside git nothing says what is private, so a guest searches nothing.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crew_core::filefind::{self as ff, Hit, Kind, Near, Peek};
use serde_json::{json, Value};

/// How old the chat's own list may be, and another repo's.
const OWN_FRESH: Duration = Duration::from_secs(2);
const REPOS_FRESH: Duration = Duration::from_secs(30);
/// The most rows one search gives.
const ROWS_MAX: usize = 60;
/// The most recent paths a page may send.
const NEAR_MAX: usize = 60;
/// The largest picture a look shows.
const PICTURE_MAX: u64 = 6 * 1024 * 1024;

/// Who asks.
#[derive(Clone, Copy, PartialEq)]
pub enum Who {
    Person,
    Guest,
}

pub const GUEST_WIDE: &str = "Only the host can search outside this chat's worktree.";
pub const GUEST_NO_GIT: &str = "This chat's folder is not a git checkout, so only the host can search its files.";

pub(crate) fn canon(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// Where a chat is: its folder, that folder's checkout, and home, each with
/// its links resolved so paths compare.
struct Place {
    cwd: PathBuf,
    top: PathBuf,
    home: PathBuf,
    /// Whether `top` is a git checkout.
    git: bool,
}

fn place(cwd: &str) -> Result<Place, String> {
    let p = Path::new(cwd);
    if !p.is_absolute() || !p.is_dir() {
        return Err(format!("not a folder: {cwd:?}"));
    }
    let cwd = canon(p);
    let checkout = crew_core::githead::toplevel(&cwd);
    let git = checkout.is_some();
    let top = checkout.unwrap_or_else(|| cwd.clone());
    Ok(Place { cwd, top, home: canon(&crew_core::py::home()), git })
}

/// `abs` as a message names it: from the chat's folder when it is in there,
/// else from home, else whole. Claude Code reads all three after an `@`.
fn named(abs: &Path, at: &Place) -> String {
    if let Ok(rel) = abs.strip_prefix(&at.cwd) {
        let rel = rel.to_string_lossy();
        return if rel.is_empty() { ".".into() } else { rel.into_owned() };
    }
    match abs.strip_prefix(&at.home) {
        Ok(rel) => format!("~/{}", rel.to_string_lossy()),
        Err(_) => abs.to_string_lossy().into_owned(),
    }
}

/// A checkout's name on a row: its folder, with its repo's for a worktree
/// kept in <repo>.worktrees.
pub(crate) fn repo_name(root: &Path) -> String {
    let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    match root.parent().map(name).as_deref().and_then(|p| p.strip_suffix(".worktrees")) {
        Some(repo) => format!("{repo} · {}", name(root)),
        None => name(root),
    }
}

fn row(h: &Hit, at: &Place, repo: Option<String>) -> Value {
    let abs = h.root.join(&*h.entry.path);
    let dir = h.entry.kind == Kind::Dir;
    let mut v = json!({
        "abs": abs.to_string_lossy(),
        "path": &*h.entry.path,
        "insert": format!("{}{}", named(&abs, at), if dir { "/" } else { "" }),
        "kind": if dir { "dir" } else { "file" },
        "at": h.at,
    });
    if let Some(s) = h.entry.status {
        v["status"] = json!(s.to_string());
    }
    if h.entry.ignored {
        v["ignored"] = json!(true);
    }
    if let Some(w) = h.why {
        v["why"] = json!(w);
    }
    if let Some(r) = repo {
        v["repo"] = json!(r);
    }
    v
}

/// The page's recent paths (absolute, or from the chat's folder as sent) as
/// paths from the checkout's top.
fn from_top(paths: Vec<String>, sent: &str, at: &Place) -> Vec<String> {
    paths
        .into_iter()
        .take(NEAR_MAX)
        .filter_map(|p| {
            let p = Path::new(sent).join(p.strip_prefix("~/").map(|r| at.home.join(r)).unwrap_or_else(|| PathBuf::from(&p)));
            let p = match p.strip_prefix(sent) {
                Ok(rel) => at.cwd.join(rel),
                Err(_) => p,
            };
            p.strip_prefix(&at.top).ok().and_then(Path::to_str).map(|s| s.trim_end_matches('/').to_string()).filter(|s| !s.is_empty())
        })
        .collect()
}

/// The checkouts a wider search covers after the chat's own: every repo in
/// the code folder, then the open workspaces' worktrees.
pub(crate) fn checkouts(top: &Path) -> Vec<PathBuf> {
    static KEPT: Mutex<Option<(Instant, Vec<PathBuf>)>> = Mutex::new(None);
    let mut kept = KEPT.lock().unwrap_or_else(|p| p.into_inner());
    if kept.as_ref().is_none_or(|(at, _)| at.elapsed() > REPOS_FRESH) {
        let code = crew_core::worktree::Settings::from_env();
        let mut all: Vec<PathBuf> = std::fs::read_dir(&code.code_root)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .chain(code.monolith.clone())
            .filter(|p| crew_core::worktree::is_repo(p))
            .map(|p| canon(&p))
            .collect();
        all.sort();
        all.extend(crew_core::workspaces::live_workspaces().unwrap_or_default().iter().filter_map(|w| crew_core::githead::toplevel(Path::new(&w.cwd))));
        *kept = Some((Instant::now(), all));
    }
    let mut out = vec![top.to_path_buf()];
    for p in kept.iter().flat_map(|(_, all)| all) {
        if !out.contains(p) {
            out.push(p.clone());
        }
    }
    out
}

/// One search, as chat_files' arguments give it.
pub struct Ask {
    pub cwd: String,
    pub q: String,
    pub scope: String,
    pub picked: Vec<String>,
    pub claude: Vec<String>,
}

pub fn files(a: Ask, who: Who) -> Result<Value, String> {
    let at = place(&a.cwd)?;
    let q = a.q.trim();
    if q.len() > 300 {
        return Err("that is too long to search for".into());
    }
    let near = Near { picked: from_top(a.picked, &a.cwd, &at), claude: from_top(a.claude, &a.cwd, &at) };
    if who == Who::Guest && (a.scope != "worktree" || ff::is_path(q)) {
        return Err(GUEST_WIDE.into());
    }
    if who == Who::Guest && !at.git {
        return Err(GUEST_NO_GIT.into());
    }
    if ff::is_path(q) {
        let (dir, hits, total) = ff::browse(q, &at.cwd, &at.home, ROWS_MAX)?;
        let rows: Vec<Value> = hits.iter().map(|h| row(h, &at, None)).collect();
        return Ok(json!({"hits": rows, "total": total, "dir": named(&dir, &at)}));
    }
    match a.scope.as_str() {
        "worktree" => {
            let mut list = ff::index(&at.top, OWN_FRESH);
            if who == Who::Guest {
                list = list.shown();
            }
            let files = list.files();
            // A folder is named from the chat's folder, as a pick writes it.
            let from_cwd = at.cwd.strip_prefix(&at.top).ok().and_then(Path::to_str).filter(|d| !d.is_empty()).map(|d| format!("{d}/{q}"));
            let (hits, total) = if q.is_empty() {
                (ff::start(&list, &near, ROWS_MAX), files)
            } else if let Some(dir) = from_cwd.as_deref().and_then(|d| ff::named_dir(&list, d)).or_else(|| ff::named_dir(&list, q)) {
                let mut all = ff::children(&list, dir);
                let n = all.len();
                all.truncate(ROWS_MAX);
                (all, n)
            } else {
                ff::search(std::slice::from_ref(&list), q, &near, ROWS_MAX)
            };
            Ok(json!({"hits": hits.iter().map(|h| row(h, &at, None)).collect::<Vec<_>>(), "total": total, "files": files}))
        }
        "repos" | "mac" => {
            let roots = checkouts(&at.top);
            let whole = ff::indexes(&roots, REPOS_FRESH);
            let mut lists = ff::once_per_repo(whole.clone());
            let files: usize = lists.iter().map(|l| l.files()).sum();
            if q.is_empty() {
                let hits = ff::start(&lists[0], &near, ROWS_MAX);
                return Ok(json!({"hits": hits.iter().map(|h| row(h, &at, None)).collect::<Vec<_>>(), "total": files, "files": files, "repos": roots.len()}));
            }
            let mut cut = false;
            let mut note = String::new();
            if a.scope == "mac" {
                if q.trim_end_matches('/').rsplit('/').next().unwrap_or("").chars().count() < 2 {
                    note = "Two letters or more search the whole Mac".into();
                } else {
                    // Without Spotlight the repos still answer.
                    match ff::spotlight(q, &at.home) {
                        Ok((mac, more)) => {
                            cut = more;
                            lists.push(std::sync::Arc::new(ff::beyond(mac, &whole)));
                        }
                        Err(why) => note = why,
                    }
                }
            }
            let (hits, total) = ff::search(&lists, q, &near, ROWS_MAX);
            let rows: Vec<Value> = hits
                .into_iter()
                .map(|mut h| {
                    let own = h.root == at.top;
                    let home = h.root == at.home && !own;
                    // Spotlight does not say which answers are folders.
                    if home && h.root.join(&*h.entry.path).is_dir() {
                        h.entry.kind = Kind::Dir;
                    }
                    row(&h, &at, if own { None } else { Some(if home { "home".into() } else { repo_name(&h.root) }) })
                })
                .collect();
            let mut v = json!({"hits": rows, "total": total, "files": files, "cut": cut, "note": note});
            if a.scope == "repos" {
                v["repos"] = json!(roots.len());
            }
            Ok(v)
        }
        s => Err(format!("no such place to search: {s}")),
    }
}

/// A look at `path`: its first lines, or those around `line`; a picture; a
/// folder's names.
pub fn peek(cwd: &str, path: &str, line: Option<usize>, who: Who) -> Result<Value, String> {
    let at = place(cwd)?;
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err(format!("not a whole path: {path:?}"));
    }
    if who == Who::Guest && !at.git {
        return Err(GUEST_NO_GIT.into());
    }
    if who == Who::Guest {
        // In the list a guest searches, and not a link that leaves it.
        let list = ff::index(&at.top, OWN_FRESH);
        let real = std::fs::canonicalize(p).map_err(|_| "It is gone".to_string())?;
        let ok = |p: &Path| p.strip_prefix(&at.top).ok().and_then(Path::to_str).is_some_and(|r| list.shows(r));
        if !ok(p) || !ok(&real) {
            return Err(GUEST_WIDE.into());
        }
        if real.is_dir() {
            let rel = real.strip_prefix(&at.top).ok().and_then(Path::to_str).unwrap_or("").to_string();
            let names: Vec<Value> = ff::children(&list.shown(), &rel).iter().take(ff::PEEK_LINES)
                .map(|h| json!([h.entry.path.rsplit('/').next().unwrap_or(""), h.entry.kind == Kind::Dir])).collect();
            return Ok(json!({"kind": "dir", "names": names, "more": 0}));
        }
    }
    let size = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    let look = ff::peek(p, line)?;
    if look != Peek::Away && size <= PICTURE_MAX {
        if let Some(("image", mime)) = crate::wake_app::show_kind(path).filter(|_| p.is_file()) {
            use base64::Engine;
            let bytes = std::fs::read(p).map_err(|e| e.to_string())?;
            return Ok(json!({"kind": "image", "size": size, "data": format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))}));
        }
    }
    Ok(match look {
        Peek::Text { from, lines } => json!({"kind": "text", "from": from, "lines": lines, "size": size}),
        Peek::Dir { names, more } => json!({"kind": "dir", "names": names, "more": more}),
        Peek::Binary => json!({"kind": "binary", "size": size}),
        Peek::Away => json!({"kind": "away", "size": size}),
    })
}

/// What `@` lists for `q` in the chat's folder `cwd`. `scope` is worktree,
/// repos (every repo in the code folder and each open worktree) or mac
/// (those, and what Spotlight finds under home); a `q` that is a path
/// (`~/…`, `/…`, `../…`) lists that folder in any of them. `picked` and
/// `claude` are the paths to lean towards. Answers {hits, total, …}, each
/// hit {abs, path, insert, kind, at, status?, ignored?, why?, repo?}.
#[seamux_ipc::command]
pub async fn chat_files(cwd: String, q: String, scope: String, picked: Option<Vec<String>>, claude: Option<Vec<String>>) -> Result<Value, String> {
    let ask = Ask { cwd, q, scope, picked: picked.unwrap_or_default(), claude: claude.unwrap_or_default() };
    seamux_ipc::async_runtime::spawn_blocking(move || files(ask, Who::Person)).await.map_err(|e| format!("the search did not finish: {e}"))?
}

/// A look at the file or folder `path` for the row the person is on.
#[seamux_ipc::command]
pub async fn chat_file_peek(cwd: String, path: String, line: Option<usize>) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || peek(&cwd, &path, line, Who::Person)).await.map_err(|e| format!("the look did not finish: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("chat-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("app/ui")).unwrap();
        let d = canon(&d);
        assert!(std::process::Command::new("git").arg("-C").arg(&d).args(["init", "-q"]).status().unwrap().success());
        for (f, t) in [("app/ui/chat.ts", "one\ntwo\n"), ("notes.md", "n"), (".env", "KEY=1"), (".gitignore", ".env\n"), ("dot.png", "x")] {
            std::fs::write(d.join(f), t).unwrap();
        }
        d
    }

    fn ask(d: &Path, q: &str, scope: &str) -> Ask {
        Ask { cwd: d.to_string_lossy().into_owned(), q: q.into(), scope: scope.into(), picked: vec![], claude: vec![] }
    }

    fn inserts(v: &Value) -> Vec<&str> {
        v["hits"].as_array().unwrap().iter().map(|h| h["insert"].as_str().unwrap()).collect()
    }

    #[test]
    fn a_pick_is_written_from_the_chats_folder() {
        let d = repo("named");
        let v = files(ask(&d, "chat", "worktree"), Who::Person).unwrap();
        assert_eq!(inserts(&v), ["app/ui/chat.ts"]);
        assert_eq!(v["hits"][0]["at"], json!([7, 8, 9, 10]));
        // The chat sits in a folder of the checkout: files above it are named whole.
        let v = files(ask(&d.join("app"), "chat", "worktree"), Who::Person).unwrap();
        assert_eq!(inserts(&v), ["ui/chat.ts"]);
        let v = files(ask(&d.join("app"), "notes", "worktree"), Who::Person).unwrap();
        assert_eq!(inserts(&v), [d.join("notes.md").to_str().unwrap()]);
        let at = Place { cwd: "/h/me/code/a".into(), top: "/h/me/code/a".into(), home: "/h/me".into(), git: true };
        assert_eq!(named(Path::new("/h/me/code/b/x.rs"), &at), "~/code/b/x.rs");
        // A folder lists what is in it, and ends in a slash.
        assert_eq!(inserts(&files(ask(&d, "app/", "worktree"), Who::Person).unwrap()), ["app/ui/"]);
        assert_eq!(inserts(&files(ask(&d, "./app/", "worktree"), Who::Person).unwrap()), ["app/ui/"]);
        // Named from the chat's folder first, then from the checkout's top.
        assert_eq!(inserts(&files(ask(&d.join("app"), "ui/", "worktree"), Who::Person).unwrap()), ["ui/chat.ts"]);
        assert_eq!(inserts(&files(ask(&d.join("app"), "app/", "worktree"), Who::Person).unwrap()), ["ui/"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn recent_paths_are_read_from_wherever_the_page_has_them() {
        let at = Place { cwd: "/real/a/app".into(), top: "/real/a".into(), home: "/h".into(), git: true };
        let v = from_top(vec!["ui/x.ts".into(), "/real/a/b.md".into(), "/link/app/c.ts".into(), "/etc/hosts".into(), "/real/a".into()], "/link/app", &at);
        assert_eq!(v, ["app/ui/x.ts", "b.md", "app/c.ts"]);
    }

    #[test]
    fn a_guest_stays_in_the_worktree_and_never_sees_an_ignored_file() {
        let d = repo("guest");
        let cwd = d.to_str().unwrap();
        assert_eq!(inserts(&files(ask(&d, "env", "worktree"), Who::Person).unwrap()), [".env"]);
        assert!(files(ask(&d, "env", "worktree"), Who::Guest).unwrap()["hits"].as_array().unwrap().is_empty());
        for (q, s) in [("x", "repos"), ("x", "mac"), ("~/", "worktree"), ("../", "worktree"), ("/etc/", "worktree")] {
            assert_eq!(files(ask(&d, q, s), Who::Guest).unwrap_err(), GUEST_WIDE, "{q} {s}");
        }
        std::os::unix::fs::symlink("/etc/hosts", d.join("out")).unwrap();
        std::thread::sleep(OWN_FRESH + Duration::from_millis(50));
        let look = |p: &str| peek(cwd, &d.join(p).to_string_lossy(), None, Who::Guest);
        assert_eq!(look("app/ui/chat.ts").unwrap()["lines"], json!(["one", "two"]));
        assert_eq!(look("app").unwrap()["names"], json!([["ui", true]]));
        for p in [".env", "out", "../x", "app/../.env", "/etc/hosts"] {
            assert!(look(p).is_err(), "{p}");
        }
        assert_eq!(peek(cwd, &d.join(".env").to_string_lossy(), None, Who::Person).unwrap()["lines"], json!(["KEY=1"]));
        assert_eq!(peek(cwd, &d.join("dot.png").to_string_lossy(), None, Who::Person).unwrap()["data"], "data:image/png;base64,eA==");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_guest_searches_nothing_outside_git() {
        let d = std::env::temp_dir().join(format!("chat-files-plain-{}", std::process::id()));
        std::fs::create_dir_all(d.join("shop")).unwrap();
        std::fs::write(d.join("shop/.env"), "KEY=1").unwrap();
        let env = canon(&d).join("shop/.env");
        assert_eq!(files(ask(&d, "env", "worktree"), Who::Guest).unwrap_err(), GUEST_NO_GIT);
        assert_eq!(peek(d.to_str().unwrap(), env.to_str().unwrap(), None, Who::Guest).unwrap_err(), GUEST_NO_GIT);
        assert_eq!(inserts(&files(ask(&d, "env", "worktree"), Who::Person).unwrap()), ["shop/.env"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_worktree_is_named_with_its_repo() {
        assert_eq!(repo_name(Path::new("/c/shop")), "shop");
        assert_eq!(repo_name(Path::new("/c/shop.worktrees/coupons")), "shop · coupons");
    }
}
