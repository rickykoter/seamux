//! Each worktree's PR, asked for together: one GraphQL query for up to CHUNK
//! branches of a repo, where `gh pr view` started a process (and git, and a
//! keychain read) for every workspace, 78 of them each time the answers aged.
//!
//! The PR picked for a branch is the one `gh pr view` picks (cli/cli's
//! findForRefs). Which repo and branch gh would look for depends on git's
//! config, so only the plain setup is asked here: one remote, on github.com,
//! and nothing that sends the branch elsewhere. Any other worktree, and any
//! answer that is not whole, is left out of the result, and gh_state asks
//! `gh pr view` for it as before.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};

use super::facts;
use crate::proc;

/// Branches in one query, and PRs read for each. GitHub gives a query about
/// ten seconds, and a PR's checks are the slow part.
const CHUNK: usize = 15;
const PER_BRANCH: usize = 5;
/// Queries in flight at once.
const AT_ONCE: usize = 4;
const TIMEOUT: Duration = Duration::from_secs(30);

/// The git config that decides where gh looks for a branch's PR.
const CONFIG: &str = r"^(remote\..*|branch\..*\.(remote|merge|pushremote)|push\.default|url\..*\.(insteadof|pushinsteadof))$";

/// "owner/repo" of a github.com remote URL, else None.
fn github_repo(url: &str) -> Option<String> {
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

/// `git config --null --get-regexp`'s output: the last value of each key, but
/// the first of a remote's URLs, which is the one git and gh read from.
fn parse_config(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for e in text.split('\0').filter(|e| !e.is_empty()) {
        let (k, v) = e.split_once('\n').unwrap_or((e, ""));
        if k.starts_with("remote.") && k.ends_with(".url") && out.contains_key(k) {
            continue;
        }
        out.insert(k.to_string(), v.to_string());
    }
    out
}

/// The repo gh would look in for `branch`'s PR, under this config, when it
/// would look for that same branch name there. None where it might not.
fn repo_for(cfg: &HashMap<String, String>, branch: &str) -> Option<String> {
    let mut remote = None;
    for (k, v) in cfg {
        if k.starts_with("url.") || k == "remote.pushdefault" {
            return None;
        }
        let Some((name, key)) = k.strip_prefix("remote.").and_then(|r| r.rsplit_once('.')) else { continue };
        match key {
            "url" if remote.is_some_and(|(n, _)| n != name) => return None,
            "url" => remote = Some((name, v)),
            // gh repo set-default's mark: this remote, or another repo.
            "gh-resolved" if v != "base" => return None,
            "push" | "mirror" => return None,
            _ => {}
        }
    }
    let (name, url) = remote?;
    if cfg.get("push.default").is_some_and(|v| v == "upstream" || v == "tracking") {
        return None;
    }
    let of = |k: &str| cfg.get(&format!("branch.{branch}.{k}"));
    if of("pushremote").is_some() || of("remote").is_some_and(|r| r != name) || of("merge").is_some_and(|m| !m.starts_with("refs/heads/")) {
        return None;
    }
    github_repo(url)
}

/// The query for `branches` of one repo; branch i answers as `b<i>`.
fn query(repo: &str, branches: &[&str]) -> String {
    let (owner, name) = repo.split_once('/').unwrap_or((repo, ""));
    // A JSON string is a GraphQL string.
    let q = |s: &str| json!(s).to_string();
    let asks: String = branches
        .iter()
        .enumerate()
        .map(|(i, b)| {
            format!("b{i}: pullRequests(headRefName: {}, first: {PER_BRANCH}, orderBy: {{field: CREATED_AT, direction: DESC}}) {{ totalCount nodes {{ ...F }} }}\n", q(b))
        })
        .collect();
    format!(
        "query {{ repository(owner: {}, name: {}) {{ defaultBranchRef {{ name }}\n{asks}}} }}\n\
         fragment F on PullRequest {{ number state isDraft reviewDecision mergeable mergeStateStatus baseRefName url isCrossRepository\n\
         closingIssuesReferences(first: 1) {{ nodes {{ number }} }}\n\
         commits(last: 1) {{ nodes {{ commit {{ statusCheckRollup {{ contexts(first: 100) {{ pageInfo {{ hasNextPage }} nodes {{\n\
         ... on StatusContext {{ context state }} ... on CheckRun {{ name conclusion }} }} }} }} }} }} }} }}",
        q(owner),
        q(name)
    )
}

/// The PR `gh pr view` shows for `branch`, in its --json shape, or Null for
/// none; the outer None where this answer cannot say.
fn pick(repo: &Value, i: usize, branch: &str) -> Option<Value> {
    let ask = repo.get(format!("b{i}"))?;
    let nodes = ask.get("nodes")?.as_array()?;
    let open = |p: &Value| p.get("state").and_then(Value::as_str) == Some("OPEN");
    let default = repo.pointer("/defaultBranchRef/name").and_then(Value::as_str) == Some(branch);
    // A fork's branch of the same name is another branch; on the default
    // branch only an open PR counts.
    let ours: Vec<&Value> = nodes.iter().filter(|p| p.get("isCrossRepository") == Some(&json!(false)) && (!default || open(p))).collect();
    let pr = ours.iter().find(|p| open(p)).or(ours.first());
    // An open one may be further down than was read.
    if !pr.is_some_and(|p| open(p)) && ask.get("totalCount")?.as_u64()? > nodes.len() as u64 {
        return None;
    }
    let Some(pr) = pr else { return Some(Value::Null) };
    let mut out = pr.as_object()?.clone();
    let contexts = pr.pointer("/commits/nodes/0/commit/statusCheckRollup/contexts");
    if contexts.and_then(|c| c.pointer("/pageInfo/hasNextPage")) == Some(&json!(true)) {
        return None;
    }
    let list = |v: Option<&Value>| v.and_then(|c| c.get("nodes")).cloned().unwrap_or(json!([]));
    out.insert("statusCheckRollup".into(), list(contexts));
    out.insert("closingIssuesReferences".into(), list(pr.get("closingIssuesReferences")));
    Some(Value::Object(out))
}

/// One query's answers, in `branches`' order. Any error leaves all unsaid:
/// a field GitHub would not give reads as null, and null is not "no checks".
fn answers(text: &str, branches: &[&str]) -> Vec<Option<Value>> {
    let none = || vec![None; branches.len()];
    let Ok(v) = serde_json::from_str::<Value>(text) else { return none() };
    if v.get("errors").is_some() {
        return none();
    }
    let Some(repo) = v.pointer("/data/repository").filter(|r| r.is_object()) else { return none() };
    branches.iter().enumerate().map(|(i, b)| pick(repo, i, b)).collect()
}

/// What a checkout's config is kept under, so it is read once: the git folder
/// linked worktrees share, or the checkout's own config.worktree where it has
/// one (extensions.worktreeConfig; the main checkout can too).
fn config_key(top: &Path) -> Option<PathBuf> {
    let dir = crew_core::githead::git_dir(top)?;
    let own = dir.join("config.worktree");
    if own.exists() {
        return Some(own);
    }
    match std::fs::read_to_string(dir.join("commondir")) {
        Ok(rel) => std::fs::canonicalize(dir.join(rel.trim())).ok(),
        Err(_) => std::fs::canonicalize(&dir).ok(),
    }
}

/// The PR of each worktree in `cwds` that could be asked about together:
/// `gh pr view --json`'s object, or Null for a branch with no PR.
pub fn ask(cwds: &[&str]) -> HashMap<String, Value> {
    let mut out = HashMap::new();
    // Either one points gh at a repo or a host of its own.
    if ["GH_REPO", "GH_HOST"].iter().any(|k| std::env::var_os(k).is_some_and(|v| !v.is_empty())) {
        return out;
    }
    let mut configs: HashMap<PathBuf, HashMap<String, String>> = HashMap::new();
    let mut by_repo: BTreeMap<String, BTreeMap<String, Vec<&str>>> = BTreeMap::new();
    for cwd in cwds {
        let Some(top) = crew_core::githead::toplevel(Path::new(cwd)) else { continue };
        let (branch, Some(key)) = (crew_core::githead::branch(&top), config_key(&top)) else { continue };
        // No branch, or a reftable repo, whose HEAD file reads ".invalid"
        // whatever is checked out (no real branch starts with a dot).
        if branch.is_empty() || branch.starts_with('.') {
            continue;
        }
        let cfg = configs.entry(key).or_insert_with(|| {
            facts::git(&["-C", cwd, "config", "--null", "--get-regexp", CONFIG], 5).map(|r| parse_config(&r.stdout)).unwrap_or_default()
        });
        if let Some(repo) = repo_for(cfg, &branch) {
            by_repo.entry(repo).or_default().entry(branch).or_default().push(cwd);
        }
    }
    let mut jobs: Vec<(&str, Vec<(&str, &Vec<&str>)>)> = Vec::new();
    for (repo, branches) in &by_repo {
        let all: Vec<(&str, &Vec<&str>)> = branches.iter().map(|(b, c)| (b.as_str(), c)).collect();
        // One worktree of a repo costs the same either way: leave it to gh.
        if all.len() > 1 {
            jobs.extend(all.chunks(CHUNK).map(|c| (repo.as_str(), c.to_vec())));
        }
    }
    let (next, got) = (AtomicUsize::new(0), Mutex::new(&mut out));
    std::thread::scope(|s| {
        for _ in 0..AT_ONCE.min(jobs.len()) {
            s.spawn(|| {
                while let Some((repo, asks)) = jobs.get(next.fetch_add(1, Ordering::SeqCst)) {
                    let names: Vec<&str> = asks.iter().map(|(b, _)| *b).collect();
                    let arg = format!("query={}", query(repo, &names));
                    let Some(r) = proc::run(&["gh", "api", "graphql", "--hostname", "github.com", "-f", &arg], None, &[], Some(TIMEOUT)) else { continue };
                    if r.code != 0 {
                        continue;
                    }
                    let mut got = got.lock().unwrap_or_else(|e| e.into_inner());
                    for ((_, cwds), a) in asks.iter().zip(answers(&r.stdout, &names)) {
                        if let Some(a) = a {
                            got.extend(cwds.iter().map(|c| (c.to_string(), a.clone())));
                        }
                    }
                }
            });
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn a_github_remote_names_its_repo() {
        for (url, want) in [
            ("https://github.com/o/r.git", Some("o/r")),
            ("https://token@github.com/o/r", Some("o/r")),
            ("git@github.com:o/r.git", Some("o/r")),
            ("ssh://git@github.com/o/r.git/", Some("o/r")),
            ("https://gitlab.com/o/r.git", None),
            ("git@github.com-work:o/r.git", None),
            ("/tmp/origin.git", None),
            ("https://github.com/o", None),
        ] {
            assert_eq!(github_repo(url).as_deref(), want, "{url}");
        }
    }

    #[test]
    fn a_remotes_first_url_is_the_one_read_from() {
        let c = parse_config("remote.origin.url\ngit@github.com:o/r.git\0remote.origin.url\ngit@github.com:o/mirror.git\0push.default\nsimple\0push.default\ncurrent\0");
        assert_eq!(repo_for(&c, "x"), Some("o/r".into()));
        assert_eq!(c["push.default"], "current", "any other key: the last");
    }

    #[test]
    fn a_checkout_with_settings_of_its_own_shares_no_config() {
        let root = std::env::temp_dir().join(format!("crew-ghask-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (main, wt) = (root.join("main"), root.join("wt"));
        std::fs::create_dir_all(&main).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").current_dir(&main).args(args).output().unwrap().status.success(), "git {args:?}");
        git(&["init", "-q", "-b", "main"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
        git(&["worktree", "add", "-q", "-b", "wt", wt.to_str().unwrap()]);
        assert!(config_key(&main).is_some());
        assert_eq!(config_key(&main), config_key(&wt), "one config, read once");
        std::fs::write(main.join(".git/config.worktree"), "").unwrap();
        assert_ne!(config_key(&main), config_key(&wt), "the main checkout's own settings are not the worktree's");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn only_a_plain_setup_is_asked_together() {
        let plain = [("remote.origin.url", "git@github.com:o/r.git"), ("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")];
        let with = |more: &[(&str, &str)]| repo_for(&cfg(&[&plain[..], more].concat()), "dev/a.b");
        let yes = Some("o/r".to_string());
        assert_eq!(with(&[]), yes, "never pushed");
        assert_eq!(with(&[("branch.dev/a.b.remote", "origin"), ("branch.dev/a.b.merge", "refs/heads/dev/a.b")]), yes);
        assert_eq!(with(&[("branch.dev/a.b.remote", "origin"), ("branch.dev/a.b.merge", "refs/heads/main")]), yes, "cut from main: gh goes by the local name");
        assert_eq!(with(&[("remote.origin.gh-resolved", "base"), ("push.default", "current")]), yes);
        assert_eq!(with(&[("branch.other.pushremote", "fork")]), yes, "another branch's own business");
        for odd in [
            ("remote.fork.url", "git@github.com:me/r.git"),
            ("remote.origin.gh-resolved", "up/r"),
            ("remote.origin.push", "refs/heads/*:refs/heads/me/*"),
            ("remote.pushdefault", "origin"),
            ("push.default", "upstream"),
            ("branch.dev/a.b.pushremote", "origin"),
            ("branch.dev/a.b.remote", "."),
            ("branch.dev/a.b.merge", "refs/pull/7/head"),
            ("url.git@github.com:.insteadof", "gh:"),
        ] {
            assert_eq!(with(&[odd]), None, "{odd:?}");
        }
        assert_eq!(repo_for(&cfg(&[]), "x"), None);
    }

    fn pr(n: u64, state: &str, fork: bool) -> Value {
        json!({"number": n, "state": state, "isCrossRepository": fork, "closingIssuesReferences": {"nodes": [{"number": 4}]},
               "commits": {"nodes": [{"commit": {"statusCheckRollup": {"contexts": {"pageInfo": {"hasNextPage": false}, "nodes": [{"name": "unit", "conclusion": null}]}}}}]}})
    }

    fn of(prs: Value, total: u64, branch: &str) -> Option<Value> {
        let text = json!({"data": {"repository": {"defaultBranchRef": {"name": "main"}, "b0": {"totalCount": total, "nodes": prs}}}}).to_string();
        answers(&text, &[branch]).remove(0)
    }

    #[test]
    fn the_pr_picked_is_the_one_gh_pr_view_picks() {
        let n = |v: Option<Value>| v.map(|v| v["number"].as_u64());
        assert_eq!(n(of(json!([pr(9, "MERGED", false), pr(7, "OPEN", false)]), 2, "dev/x")), Some(Some(7)), "an open one first");
        assert_eq!(n(of(json!([pr(9, "MERGED", false), pr(7, "CLOSED", false)]), 2, "dev/x")), Some(Some(9)), "else the newest");
        assert_eq!(n(of(json!([pr(9, "OPEN", true)]), 1, "dev/x")), Some(None), "a fork's branch is not this one");
        assert_eq!(n(of(json!([pr(9, "MERGED", false)]), 1, "main")), Some(None), "a merged PR from the default branch says nothing");
        assert_eq!(of(json!([]), 0, "dev/x"), Some(Value::Null), "no PR is an answer");
    }

    #[test]
    fn the_checks_and_issue_take_gh_pr_views_shape() {
        let v = of(json!([pr(7, "OPEN", false)]), 1, "dev/x").unwrap();
        assert_eq!(v["statusCheckRollup"], json!([{"name": "unit", "conclusion": null}]));
        assert_eq!(v["closingIssuesReferences"], json!([{"number": 4}]));
        let mut bare = pr(7, "OPEN", false);
        bare["commits"]["nodes"][0]["commit"]["statusCheckRollup"] = Value::Null;
        assert_eq!(of(json!([bare]), 1, "dev/x").unwrap()["statusCheckRollup"], json!([]), "no checks at all");
    }

    #[test]
    fn an_answer_that_is_not_whole_is_left_to_gh_pr_view() {
        assert_eq!(of(json!([pr(9, "MERGED", false)]), 8, "dev/x"), None, "an open one may be further down");
        let mut many = pr(7, "OPEN", false);
        many["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["pageInfo"]["hasNextPage"] = json!(true);
        assert_eq!(of(json!([many]), 1, "dev/x"), None, "more checks than were read");
        assert_eq!(answers(r#"{"data": {"repository": {"b0": {"totalCount": 0, "nodes": []}}}, "errors": [{"message": "no"}]}"#, &["x"]), vec![None]);
        assert_eq!(answers(r#"{"data": {"repository": null}}"#, &["x", "y"]), vec![None, None]);
        assert_eq!(answers("not json", &["x"]), vec![None]);
    }

    #[test]
    fn a_branch_name_is_quoted_into_the_query() {
        let q = query("o/r", &["dev/x", "a\"b"]);
        assert!(q.contains(r#"b0: pullRequests(headRefName: "dev/x""#) && q.contains(r#"b1: pullRequests(headRefName: "a\"b""#), "{q}");
        assert!(q.contains(r#"repository(owner: "o", name: "r")"#));
    }
}
