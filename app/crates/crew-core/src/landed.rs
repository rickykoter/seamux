//! Whether a branch's work landed, by GitHub's record of its merged PR (ADR
//! 0160). A squash merge puts the work on the default branch as one new
//! commit, so git alone cannot tell once that branch has moved on. A merged
//! PR's last commit and its merge commit can: the work is in when the merge
//! commit is in the default branch and the worktree's HEAD is the PR's last
//! commit, or one before it.
//!
//! What GitHub said is kept in $XDG_CACHE_HOME/cmux-crew/landed.json:
//!   { "<owner/repo>#<branch>": { "at": <epoch s>, "prs": [ { n, url, head,
//!     merge } ] } }
//! crew-cli's landed.rs asks (`seamux merged`); this reads, judges and keeps.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::home::xdg_cache;
use crate::py::{self, Flock};

/// A merged PR: its number, page, last commit and merge commit.
#[derive(Clone, Debug, PartialEq)]
pub struct Pr {
    pub n: u64,
    pub url: String,
    pub head: String,
    pub merge: String,
}

fn sha(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?.to_ascii_lowercase();
    (s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())).then_some(s)
}

impl Pr {
    /// None unless both commits are whole shas: they go on git's command line.
    pub fn from_json(v: &Value) -> Option<Pr> {
        Some(Pr {
            n: v.get("n")?.as_u64()?,
            url: v.get("url").and_then(Value::as_str).unwrap_or("").to_string(),
            head: sha(v.get("head"))?,
            merge: sha(v.get("merge"))?,
        })
    }

    pub fn to_json(&self) -> Value {
        json!({"n": self.n, "url": self.url, "head": self.head, "merge": self.merge})
    }
}

/// The PR that landed a worktree's work. `exact`: HEAD is that PR's last
/// commit, which GitHub keeps, so the local branch holds nothing of its own.
#[derive(Clone, Debug, PartialEq)]
pub struct Landed {
    pub pr: Pr,
    pub exact: bool,
}

fn git(cwd: &str, args: &[&str]) -> (i32, String) {
    let mut a = vec!["-C", cwd];
    a.extend_from_slice(args);
    py::run("git", &a, Duration::from_secs(10)).map_or((1, String::new()), |(rc, out, _)| (rc, out.trim().to_string()))
}

pub fn head(cwd: &str) -> String {
    let (rc, out) = git(cwd, &["rev-parse", "--verify", "--quiet", "HEAD"]);
    if rc == 0 {
        out
    } else {
        String::new()
    }
}

/// Which of `prs` landed `head` in `base`, one that ends at `head` first. A
/// commit git does not have here proves nothing.
pub fn prove(cwd: &str, head: &str, base: &str, prs: &[Pr]) -> Option<Landed> {
    if head.is_empty() || base.is_empty() {
        return None;
    }
    let within = |a: &str, b: &str| git(cwd, &["merge-base", "--is-ancestor", a, b]).0 == 0;
    let hit = |exact: bool| {
        prs.iter()
            .find(|p| if exact { p.head == head } else { within(head, &p.head) } && within(&p.merge, base))
            .map(|p| Landed { pr: p.clone(), exact })
    };
    hit(true).or_else(|| hit(false))
}

/// "owner/repo" of a github.com remote URL, else None.
pub fn github_repo(url: &str) -> Option<String> {
    let rest = if let Some(r) = url.strip_prefix("git@github.com:") {
        r
    } else {
        let (scheme, r) = url.split_once("://")?;
        if !["https", "http", "ssh", "git"].contains(&scheme) {
            return None;
        }
        let (host, path) = r.split_once('/')?;
        let host = host.rsplit_once('@').map_or(host, |(_, h)| h);
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path
    };
    let rest = rest.trim_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let (owner, repo) = rest.split_once('/')?;
    (!owner.is_empty() && !repo.is_empty() && !repo.contains('/')).then(|| format!("{owner}/{repo}"))
}

/// The GitHub repo of the remote `base` is on ("origin/main"), by its first URL
/// in git's config, the one git fetches from, or by what git's insteadOf makes
/// of that; None when neither is on github.com.
pub fn repo_of(cwd: &str, base: &str) -> Option<String> {
    let remote = base.split_once('/')?.0;
    let first = |args: &[&str]| {
        let (rc, out) = git(cwd, args);
        (rc == 0).then(|| out.lines().next().and_then(github_repo)).flatten()
    };
    first(&["config", "--get-all", &format!("remote.{remote}.url")]).or_else(|| first(&["remote", "get-url", remote]))
}

// --- what GitHub said, kept --------------------------------------------------

pub fn path() -> PathBuf {
    xdg_cache().join("landed.json")
}

fn key(repo: &str, branch: &str) -> String {
    format!("{}#{branch}", repo.to_ascii_lowercase())
}

fn load(p: &Path) -> Map<String, Value> {
    std::fs::read_to_string(p)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// What GitHub last said of `branch`'s merged PRs and when (epoch seconds);
/// None when it was never asked.
pub fn kept_at(p: &Path, repo: &str, branch: &str) -> Option<(f64, Vec<Pr>)> {
    let all = load(p);
    let e = all.get(&key(repo, branch))?;
    let prs = e.get("prs")?.as_array()?.iter().filter_map(Pr::from_json).collect();
    Some((e.get("at").and_then(Value::as_f64).unwrap_or(0.0), prs))
}

/// Keep what GitHub said of each branch. A merged PR already kept stays: a
/// merge is final, and an answer reads only a branch's newest few.
pub fn keep_at(p: &Path, repo: &str, said: &[(String, Vec<Pr>)], now: f64) -> std::io::Result<()> {
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let _lock = Flock::exclusive(&p.with_extension("json.lock"))?;
    let mut all = load(p);
    for (branch, prs) in said {
        let k = key(repo, branch);
        let mut list = prs.clone();
        let old = all.get(&k).and_then(|e| e.get("prs")).and_then(Value::as_array).cloned().unwrap_or_default();
        list.extend(old.iter().filter_map(Pr::from_json).filter(|o| !prs.iter().any(|p| p.n == o.n)));
        all.insert(k, json!({"at": now, "prs": list.iter().map(Pr::to_json).collect::<Vec<_>>()}));
    }
    py::write_atomic(p, serde_json::to_string(&Value::Object(all)).unwrap_or_default().as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp(name: &str) -> Tmp {
        let d = std::env::temp_dir().join(format!("landed-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Tmp(d)
    }

    #[test]
    fn a_squash_merged_branch_landed_by_its_pr_however_far_main_moved() {
        let t = tmp("prove");
        let d = t.0.to_str().unwrap();
        let g = |a: &[&str]| {
            let mut v = vec!["-c", "user.name=t", "-c", "user.email=t@t"];
            v.extend_from_slice(a);
            assert_eq!(git(d, &v).0, 0, "{a:?}");
        };
        let commit = |name: &str, body: &str| {
            std::fs::write(t.0.join(name), body).unwrap();
            g(&["add", "-A"]);
            g(&["commit", "-qm", name]);
            head(d)
        };
        g(&["init", "-q", "-b", "main"]);
        commit("a", "1\n");
        g(&["switch", "-qc", "dev/x"]);
        let first = commit("a", "2\n");
        let last = commit("b", "1\n");
        g(&["switch", "-q", "main"]);
        g(&["merge", "-q", "--squash", "dev/x"]);
        g(&["commit", "-qm", "x (#7)"]);
        let merge = head(d);
        commit("a", "3\n"); // main edits the same line: git's own test fails now
        let pr = Pr { n: 7, url: String::new(), head: last.clone(), merge };
        let prs = [pr.clone()];
        assert_eq!(prove(d, &last, "main", &prs), Some(Landed { pr: pr.clone(), exact: true }));
        assert_eq!(
            prove(d, &first, "main", &prs),
            Some(Landed { pr: pr.clone(), exact: false }),
            "behind the PR: all in, not its last commit"
        );
        g(&["switch", "-q", "dev/x"]);
        let more = commit("c", "1\n");
        assert_eq!(prove(d, &more, "main", &prs), None, "a commit made after the merge did not land");
        // Merged into another branch, which never reached main.
        g(&["switch", "-qc", "stack", "main"]);
        let aside = commit("d", "1\n");
        assert_eq!(prove(d, &last, "main", &[Pr { merge: aside, ..pr.clone() }]), None);
        assert_eq!(prove(d, &last, "main", &[Pr { merge: "0".repeat(40), ..pr }]), None, "a merge git has not fetched");
        assert_eq!(prove(d, "", "main", &prs), None);
    }

    #[test]
    fn a_remotes_repo_is_its_first_url_s_or_what_insteadof_makes_of_it() {
        let t = tmp("repo");
        let d = t.0.to_str().unwrap();
        let g = |a: &[&str]| assert_eq!(git(d, a).0, 0, "{a:?}");
        g(&["init", "-q"]);
        g(&["remote", "add", "origin", "https://github.com/o/one.git"]);
        g(&["remote", "set-url", "--add", "origin", "https://github.com/o/two.git"]);
        g(&["remote", "add", "short", "gh:o/three"]);
        assert_eq!(repo_of(d, "origin/main").as_deref(), Some("o/one"));
        assert_eq!(repo_of(d, "short/main"), None);
        g(&["config", "url.https://github.com/.insteadOf", "gh:"]);
        assert_eq!(repo_of(d, "short/main").as_deref(), Some("o/three"));
    }

    #[test]
    fn what_github_said_is_kept_and_a_merge_is_never_forgotten() {
        let t = tmp("keep");
        let p = t.0.join("new").join("landed.json");
        let pr = |n: u64| Pr { n, url: format!("u{n}"), head: "a".repeat(40), merge: "b".repeat(40) };
        assert_eq!(kept_at(&p, "O/r", "dev/x"), None);
        keep_at(&p, "O/r", &[("dev/x".into(), vec![pr(1)]), ("dev/y".into(), vec![])], 5.0).unwrap();
        assert_eq!(kept_at(&p, "o/R", "dev/x"), Some((5.0, vec![pr(1)])), "a repo's case does not matter");
        assert_eq!(kept_at(&p, "o/r", "dev/y"), Some((5.0, vec![])), "none is an answer");
        keep_at(&p, "o/r", &[("dev/x".into(), vec![pr(2)])], 9.0).unwrap();
        assert_eq!(kept_at(&p, "o/r", "dev/x"), Some((9.0, vec![pr(2), pr(1)])));
        let bad = json!({"n": 1, "head": "--all", "merge": "b".repeat(40)});
        assert_eq!(Pr::from_json(&bad), None, "only a whole sha reaches git");
    }
}
