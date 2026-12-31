//! `seamux merged <worktree> [--json] [--cached]`: whether the worktree's
//! branch landed, by its merged PR (crew_core::landed says how, ADR 0160).
//! crew-reclaim asks it where git alone cannot tell a squash merge.
//!
//!   { "landed": "exact" | "within" | null, "pr": <n>, "url": …, "head": <sha>,
//!     "base": "origin/main", "why": "…" }
//!
//! exact: HEAD is the PR's last commit. within: it is one before it. Exit 0
//! when it landed, 1 when not, 2 for a usage error. GitHub is asked only when
//! what is kept does not prove it, and not at all with --cached.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use crew_core::landed::{self, Landed, Pr};
use crew_core::{githead, py, workspaces};
use serde_json::{json, Value};

use crate::proc;

/// Branches in one query, the merged PRs read for each, and queries at once.
const CHUNK: usize = 40;
const PER_BRANCH: usize = 5;
const AT_ONCE: usize = 4;
const TIMEOUT: Duration = Duration::from_secs(30);

fn query(repo: &str, branches: &[&str]) -> String {
    let (owner, name) = repo.split_once('/').unwrap_or((repo, ""));
    // A JSON string is a GraphQL string.
    let q = |s: &str| json!(s).to_string();
    let asks: String = branches
        .iter()
        .enumerate()
        .map(|(i, b)| {
            format!(
                "b{i}: pullRequests(headRefName: {}, states: MERGED, first: {PER_BRANCH}, orderBy: {{field: CREATED_AT, direction: DESC}}) {{ nodes {{ number url headRefOid mergeCommit {{ oid }} }} }}\n",
                q(b)
            )
        })
        .collect();
    format!("query {{ repository(owner: {}, name: {}) {{\n{asks}}} }}", q(owner), q(name))
}

/// One answer, in `branches`' order; None when any part of it is an error,
/// so a branch is never kept as having no PR on a bad read.
fn answers(text: &str, branches: &[&str]) -> Option<Vec<(String, Vec<Pr>)>> {
    let v: Value = serde_json::from_str(text).ok()?;
    if v.get("errors").is_some() {
        return None;
    }
    let repo = v.pointer("/data/repository")?;
    let pr = |n: &Value| {
        Pr::from_json(&json!({
            "n": n.get("number"), "url": n.get("url"),
            "head": n.get("headRefOid"), "merge": n.pointer("/mergeCommit/oid"),
        }))
    };
    branches
        .iter()
        .enumerate()
        .map(|(i, b)| {
            let nodes = repo.get(format!("b{i}"))?.get("nodes")?.as_array()?;
            Some((b.to_string(), nodes.iter().filter_map(pr).collect()))
        })
        .collect()
}

/// Ask GitHub about `branches` of `repo` and keep what it says. False when
/// any query failed; the others are kept all the same.
pub fn ask(repo: &str, branches: &[&str]) -> bool {
    let jobs: Vec<&[&str]> = branches.chunks(CHUNK).collect();
    let (next, ok, got) = (AtomicUsize::new(0), AtomicUsize::new(0), Mutex::new(Vec::new()));
    std::thread::scope(|s| {
        for _ in 0..AT_ONCE.min(jobs.len()) {
            s.spawn(|| {
                while let Some(names) = jobs.get(next.fetch_add(1, Ordering::SeqCst)) {
                    let arg = format!("query={}", query(repo, names));
                    let argv = ["gh", "api", "graphql", "--hostname", "github.com", "-f", &arg];
                    let r = proc::run(&argv, None, &[], Some(TIMEOUT));
                    if let Some(a) = r.filter(|r| r.code == 0).and_then(|r| answers(&r.stdout, names)) {
                        got.lock().unwrap_or_else(|e| e.into_inner()).extend(a);
                        ok.fetch_add(1, Ordering::SeqCst);
                    }
                }
            });
        }
    });
    let got = got.into_inner().unwrap_or_else(|e| e.into_inner());
    let kept = got.is_empty() || landed::keep_at(&landed::path(), repo, &got, py::now()).is_ok();
    kept && ok.into_inner() == jobs.len()
}

/// The merged PR that landed the branch `cwd` has checked out at `head`, or
/// why none is known to have.
fn look(cwd: &str, head: &str, base: &str, cached: bool) -> Result<Landed, String> {
    let branch = workspaces::branch(cwd);
    if branch.is_empty() || head.is_empty() {
        return Err("no branch is checked out".into());
    }
    let repo = landed::repo_of(cwd, base).ok_or("its remote is not on github.com")?;
    let prove = || {
        let (_, prs) = landed::kept_at(&landed::path(), &repo, &branch)?;
        landed::prove(cwd, head, base, &prs)
    };
    if let Some(l) = prove() {
        return Ok(l);
    }
    if !cached && !ask(&repo, &[&branch]) {
        return Err("GitHub could not be asked".into());
    }
    prove().ok_or_else(|| format!("no merged pull request put it in {base}"))
}

/// Bring crew's list of landed worktrees up to date for the repos `roots` are
/// in, each looked at every `ttl` seconds. A repo no root is in leaves it;
/// with no root at all it stays: a registry or a git that did not answer
/// looks the same as no repo being open.
pub fn refresh_list(roots: &[String], ttl: f64) {
    if roots.is_empty() {
        return;
    }
    let now = py::now();
    let old = landed::list_at(&landed::list_path());
    let mut list = BTreeMap::new();
    for root in roots {
        let Some(dir) = githead::git_dir(Path::new(root)) else { continue };
        let common = githead::common_dir(&dir);
        let common = std::fs::canonicalize(&common).unwrap_or(common).to_string_lossy().into_owned();
        if list.contains_key(&common) {
            continue;
        }
        let mut repo = old.get(&common).cloned().unwrap_or_default();
        if now - repo.at >= ttl {
            let answers = |name: &str, branches: &[&str]| {
                ask(name, branches);
                let kept = |b: &&str| Some((b.to_string(), landed::kept_at(&landed::path(), name, b)?.1));
                branches.iter().filter_map(kept).collect()
            };
            let fetch = || {
                let argv = ["git", "-C", root, "fetch", "--quiet", "origin"];
                proc::run(&argv, None, &[("GIT_TERMINAL_PROMPT", "0")], Some(Duration::from_secs(60)));
            };
            // What git could not say leaves the last list, until the next look.
            if let Some(trees) = landed::trees(root, &repo.trees, answers, fetch) {
                repo.trees = trees;
            }
            repo.at = now;
        }
        list.insert(common, repo);
    }
    if list != old {
        if let Err(e) = landed::keep_list_at(&landed::list_path(), &list) {
            eprintln!("crew-sync: could not keep the merged worktrees: {e}");
        }
    }
}

pub fn main(args: &[String]) -> i32 {
    let (flags, rest): (Vec<&String>, Vec<&String>) = args.iter().partition(|a| a.starts_with("--"));
    if rest.len() != 1 || flags.iter().any(|f| !["--json", "--cached"].contains(&f.as_str())) {
        eprintln!("usage: seamux merged <worktree> [--json] [--cached]");
        return 2;
    }
    let has = |f: &str| flags.iter().any(|x| *x == f);
    let cwd = rest[0].as_str();
    let head = landed::head(cwd);
    let base = workspaces::default_base(cwd).unwrap_or_default();
    let said = look(cwd, &head, &base, has("--cached"));
    match &said {
        Ok(l) if has("--json") => {
            let how = if l.exact { "exact" } else { "within" };
            println!("{}", json!({"landed": how, "pr": l.pr.n, "url": l.pr.url, "head": head, "base": base, "why": ""}));
        }
        Err(why) if has("--json") => {
            println!("{}", json!({"landed": null, "pr": null, "url": "", "head": head, "base": base, "why": why}));
        }
        Ok(l) => println!("landed in {base} by PR #{}{}", l.pr.n, if l.exact { "" } else { ", which has later commits" }),
        Err(why) => println!("not known to have landed: {why}"),
    }
    i32::from(said.is_err())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_asks_for_each_branch_and_an_answer_reads_back_in_order() {
        let q = query("o/r", &["dev/x", "a\"b"]);
        assert!(q.contains(r#"b0: pullRequests(headRefName: "dev/x", states: MERGED"#), "{q}");
        assert!(q.contains(r#"b1: pullRequests(headRefName: "a\"b""#), "{q}");
        let (h, m) = ("A".repeat(40), "b".repeat(40));
        let text = json!({"data": {"repository": {
            "b0": {"nodes": [
                {"number": 7, "url": "u", "headRefOid": h, "mergeCommit": {"oid": m}},
                {"number": 8, "url": "u", "headRefOid": h, "mergeCommit": null}]},
            "b1": {"nodes": []}}}})
        .to_string();
        let a = answers(&text, &["dev/x", "y"]).unwrap();
        let seven = Pr { n: 7, url: "u".into(), head: "a".repeat(40), merge: m };
        assert_eq!(a, [("dev/x".to_string(), vec![seven]), ("y".to_string(), vec![])], "a merge with no commit proves nothing");
        assert_eq!(answers(r#"{"errors": [{}], "data": {"repository": {"b0": {"nodes": []}}}}"#, &["x"]), None);
        assert_eq!(answers(&text, &["dev/x", "y", "z"]), None, "a branch it left out is not one with no PR");
    }
}
