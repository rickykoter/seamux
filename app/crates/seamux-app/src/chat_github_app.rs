//! GitHub in a chat's @ menu and in ⌘K (seamux_app::github): the recent pull requests,
//! issues, branches and commits of the repos in the code folder, and a search the
//! person pressed. The person's app only: a guest has no route here, since it
//! reads what the person's gh can.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use seamux_app::github::{self, Repo};
use seamux_app::online::Hit;
use serde_json::{json, Value};

/// How long a read of GitHub is shown again before the next.
const FRESH: Duration = Duration::from_secs(60);
/// The same for a read that failed, so a gh that hangs is not asked again by
/// every letter.
const RETRY: Duration = Duration::from_secs(15);
const LIMIT: Duration = Duration::from_secs(15);

fn gh(args: &[&str]) -> Result<String, String> {
    let path = crate::shell::login_path();
    let (code, out, err) = crew_core::py::run_env(&crate::pane_app::gh_bin(), args, &[("PATH", &path), ("GH_PROMPT_DISABLED", "1")], LIMIT).ok_or("gh is not here, or did not answer in 15 seconds")?;
    // It exits 1 when one repo of many cannot be read, with the rest printed.
    if code == 0 || out.trim_start().starts_with('{') {
        return Ok(out);
    }
    Err(err.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("gh failed").to_string())
}

/// `roots` by when each was last used; the first is the chat's own and stays
/// there, or with no `own` is no checkout and goes.
fn latest_first(mut roots: Vec<PathBuf>, own: bool) -> Vec<PathBuf> {
    let used = |r: &PathBuf| std::fs::metadata(r.join(".git")).and_then(|m| m.modified()).ok();
    if !own && !roots.is_empty() {
        roots.remove(0);
    }
    let from = usize::from(own).min(roots.len());
    roots[from..].sort_by_key(|r| std::cmp::Reverse(used(r)));
    roots
}

/// The GitHub repos with a checkout here, each once: the chat's own, then the
/// latest used. No `cwd`, as ⌘K asks, has none of its own.
fn repos(cwd: &str) -> Vec<Repo> {
    let p = Path::new(cwd);
    let top = crew_core::githead::toplevel(p).unwrap_or_else(|| p.to_path_buf());
    let roots = latest_first(crate::chat_files_app::checkouts(&top), !cwd.is_empty());
    let mut out: Vec<Repo> = Vec::new();
    for r in roots.iter().filter_map(|r| github::repo_at(r)) {
        if out.len() < github::REPOS_MAX && out.iter().all(|o| o.slug != r.slug) {
            out.push(r);
        }
    }
    out
}

/// What is listed as the person types: `note` says why GitHub's own part, or
/// some of it, is missing.
#[seamux_ipc::command]
pub async fn chat_github(cwd: String) -> Result<Value, String> {
    static KEPT: Mutex<Option<(Instant, String, Value)>> = Mutex::new(None);
    seamux_ipc::async_runtime::spawn_blocking(move || {
        // Held while it reads: two asks at once make one read.
        let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, _, v)) = kept.as_ref().filter(|(at, c, v)| at.elapsed() < if v["note"] == "" { FRESH } else { RETRY } && *c == cwd) {
            return Ok(v.clone());
        }
        let repos = repos(&cwd);
        let ((items, note), branches, commits) = std::thread::scope(|s| {
            let items = s.spawn(|| github::recent(&repos, &gh));
            let commits = s.spawn(|| github::commits(&repos));
            let branches = github::branches(&repos);
            (items.join().unwrap_or_else(|_| (Vec::new(), "the read of GitHub broke".into())), branches, commits.join().unwrap_or_default())
        });
        let v = json!({"items": items, "branches": branches, "commits": commits, "repos": repos.len(), "note": note});
        *kept = Some((Instant::now(), cwd, v.clone()));
        Ok(v)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Search GitHub for `q`: only ever from a press.
#[seamux_ipc::command]
pub async fn chat_github_search(cwd: String, q: String) -> Result<Vec<Hit>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || github::search(&q, &repos(&cwd), &gh)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_chats_own_repo_leads_and_without_one_the_latest_used_does() {
        let dir = std::env::temp_dir().join(format!("rg-hub-{}", std::process::id()));
        let at = |n: &str, age: u64| {
            let git = dir.join(n).join(".git");
            std::fs::create_dir_all(&git).unwrap();
            std::fs::File::open(&git).unwrap().set_modified(std::time::SystemTime::now() - Duration::from_secs(age)).unwrap();
            dir.join(n)
        };
        let (own, old, new) = (at("own", 900), at("old", 600), at("new", 60));
        assert_eq!(latest_first(vec![own.clone(), old.clone(), new.clone()], true), [own, new.clone(), old.clone()]);
        assert_eq!(latest_first(vec![PathBuf::new(), old.clone(), new.clone()], false), [new, old]);
        assert!(latest_first(vec![PathBuf::new()], false).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
