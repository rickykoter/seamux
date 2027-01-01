//! What a chat's @ menu finds on GitHub: the recent pull requests, issues and
//! branches of the repos in the code folder, and a search of all of them. It
//! goes through the person's own gh, so no Claude runs and it costs nothing.
//! The list sends only the repos' names; words go out only in `search`, which
//! the person presses.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::online::{line, words, Hit, Q_MAX};

/// How many of each repo's pull requests, and issues, are listed.
const EACH: usize = 30;
/// The most repos asked about, the chat's own and then the latest used.
pub const REPOS_MAX: usize = 30;
/// How many go in one question, so none is slow to answer.
const PER_ASK: usize = 10;
const BRANCHES: usize = 40;
const COMMITS: usize = 40;
const FOUND: usize = 20;

/// A repo on GitHub with a checkout here.
#[derive(Clone, Debug, PartialEq)]
pub struct Repo {
    /// owner/name, as crate::pane::github_slug reads it.
    pub slug: String,
    pub root: PathBuf,
}

/// gh with these arguments: what it printed, or why not.
pub type Gh<'a> = &'a (dyn Fn(&[&str]) -> Result<String, String> + Sync);

/// A pull request or an issue, from either of GitHub's two APIs.
struct Item<'a> {
    slug: &'a str,
    pr: bool,
    n: u64,
    title: &'a str,
    state: &'a str,
    who: &'a str,
    at: &'a str,
    branch: &'a str,
}

fn hit(i: Item) -> Hit {
    let (kind, path, verb) = if i.pr { ("pull request", "pull", "pr") } else { ("issue", "issues", "issue") };
    // Made here, not taken from the answer: nothing in it can lead elsewhere.
    let url = format!("https://github.com/{}/{path}/{}", i.slug, i.n);
    let title = line(&format!("#{} {}", i.n, i.title), 160);
    let more = if i.pr { format!(", and its changes with gh pr diff {} -R {}", i.n, i.slug) } else { String::new() };
    let text = format!("The GitHub {kind} [{}]({url}) in {}: read it with gh {verb} view {} -R {}{more}.", words(&title), i.slug, i.n, i.slug);
    let detail = [name(i.slug), if i.pr { "PR" } else { "issue" }, i.state, &line(i.who, 40)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
    Hit { kind: "github", id: format!("{}#{}", i.slug, i.n), slug: String::new(), title, url, detail, edited: i.at.into(), snippet: line(i.branch, 200), text }
}

fn name(slug: &str) -> &str {
    slug.rsplit('/').next().unwrap_or(slug)
}

/// The question for `repos`' latest pull requests and issues.
fn query(repos: &[Repo]) -> String {
    let one = |(i, r): (usize, &Repo)| {
        let (owner, name) = r.slug.split_once('/').unwrap_or((&r.slug, ""));
        let latest = format!("first: {EACH}, orderBy: {{field: UPDATED_AT, direction: DESC}}");
        format!("r{i}: repository(owner: \"{owner}\", name: \"{name}\") {{ pullRequests({latest}) {{ nodes {{ number title state isDraft updatedAt headRefName author {{ login }} }} }} issues({latest}) {{ nodes {{ number title state updatedAt author {{ login }} }} }} }}")
    };
    format!("query {{ {} }}", repos.iter().enumerate().map(one).collect::<Vec<_>>().join(" "))
}

/// The repos' latest pull requests and issues, newest first, and why some
/// could not be read, when a read failed. A repo gh may not see is left out.
pub fn recent(repos: &[Repo], gh: Gh) -> (Vec<Hit>, String) {
    let ask = |some: &[Repo]| -> Result<Vec<Hit>, String> {
        let said = gh(&["api", "graphql", "-f", &format!("query={}", query(some))])?;
        let v: Value = serde_json::from_str(&said).map_err(|_| "GitHub's answer made no sense".to_string())?;
        if some.iter().enumerate().all(|(i, _)| v["data"][format!("r{i}")].is_null()) {
            return Err(line(v["errors"][0]["message"].as_str().or(v["message"].as_str()).unwrap_or("GitHub gave no answer"), 200));
        }
        let mut out = Vec::new();
        for (i, r) in some.iter().enumerate() {
            for (key, pr) in [("pullRequests", true), ("issues", false)] {
                for n in v["data"][format!("r{i}")][key]["nodes"].as_array().into_iter().flatten() {
                    let s = |k: &str| n[k].as_str().unwrap_or("");
                    let state = match s("state") {
                        "OPEN" if n["isDraft"] == true => "draft",
                        "OPEN" => "open",
                        "MERGED" => "merged",
                        _ => "closed",
                    };
                    let Some(number) = n["number"].as_u64() else { continue };
                    out.push(hit(Item { slug: &r.slug, pr, n: number, title: s("title"), state, who: n["author"]["login"].as_str().unwrap_or(""), at: s("updatedAt"), branch: s("headRefName") }));
                }
            }
        }
        Ok(out)
    };
    let all: Vec<Result<Vec<Hit>, String>> = std::thread::scope(|s| {
        let asks: Vec<_> = repos.chunks(PER_ASK).map(|c| s.spawn(move || ask(c))).collect();
        asks.into_iter().map(|a| a.join().unwrap_or_else(|_| Err("the read of GitHub broke".into()))).collect()
    });
    let note = all.iter().find_map(|a| a.as_ref().err().cloned()).unwrap_or_default();
    let mut out: Vec<Hit> = all.into_iter().flatten().flatten().collect();
    out.sort_by(|a, b| b.edited.cmp(&a.edited));
    (out, note)
}

/// The branches `git for-each-ref` printed for `repo`, newest first: a line
/// each of name, time, author, what HEAD stands for and last commit, apart by
/// tabs.
fn branches_of(repo: &Repo, said: &str) -> Vec<Hit> {
    let main = said.lines().find_map(|l| l.strip_prefix("HEAD\t")?.split('\t').nth(2)).unwrap_or("");
    let one = |l: &str| {
        let mut f = l.splitn(5, '\t');
        let (branch, at, who, _, subject) = (f.next()?, f.next()?, f.next()?, f.next()?, f.next().unwrap_or(""));
        // Claude is told to run git with it: only plain names.
        if branch == "HEAD" || branch.is_empty() || branch.starts_with('-') || !branch.chars().all(|c| c.is_ascii_alphanumeric() || "-_./+@".contains(c)) {
            return None;
        }
        let url = format!("https://github.com/{}/tree/{branch}", repo.slug);
        let text = format!("The branch [{branch}]({url}) of {}: it is origin/{branch} in the checkout {}, or see it with gh api repos/{}/commits/{branch}.", repo.slug, repo.root.display(), repo.slug);
        let detail = [name(&repo.slug), if branch == main { "default branch" } else { "branch" }, &line(who, 40)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        Some(Hit { kind: "github", id: format!("{}@{branch}", repo.slug), slug: String::new(), title: branch.into(), url, detail, edited: crew_store::iso(at.parse().ok()?), snippet: line(subject, 200), text })
    };
    said.lines().filter_map(one).collect()
}

/// Every repo's branches on GitHub as of its last fetch, newest first: nothing
/// is sent.
pub fn branches(repos: &[Repo]) -> Vec<Hit> {
    let mut out: Vec<Hit> = repos.iter().flat_map(fetched).collect();
    out.sort_by(|a, b| b.edited.cmp(&a.edited));
    out
}

fn fetched(repo: &Repo) -> Vec<Hit> {
    let count = format!("--count={BRANCHES}");
    let root = repo.root.to_string_lossy();
    let args = ["-C", &root, "for-each-ref", "--sort=-committerdate", &count, "--format=%(refname:strip=3)%09%(committerdate:unix)%09%(authorname)%09%(symref:strip=3)%09%(contents:subject)", "refs/remotes/origin"];
    match crew_core::py::run("git", &args, Duration::from_secs(5)) {
        Some((0, out, _)) => branches_of(repo, &out),
        _ => Vec::new(),
    }
}

/// The commits `git log` printed for `repo`: a line each of sha, time, author
/// and first line, apart by tabs.
fn commits_of(repo: &Repo, said: &str) -> Vec<Hit> {
    let one = |l: &str| {
        let mut f = l.splitn(4, '\t');
        let (sha, at, who, subject) = (f.next()?, f.next()?, f.next()?, f.next().unwrap_or(""));
        if sha.len() != 40 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let url = format!("https://github.com/{}/commit/{sha}", repo.slug);
        let mut title = line(if subject.is_empty() { &sha[..9] } else { subject }, 160);
        // Its pull request is how its review is found (review_app::review_of).
        if let Some(n) = crate::review::merged_pr(subject).filter(|_| title.ends_with('\u{2026}')) {
            title.push_str(&format!(" (#{n})"));
        }
        let text = format!("The commit [{} {}]({url}) of {}: read it with git -C {} show {sha}, or gh api repos/{}/commits/{sha}.", &sha[..9], words(&title), repo.slug, repo.root.display(), repo.slug);
        let detail = [name(&repo.slug), &format!("commit {}", &sha[..9]), &line(who, 40)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        Some(Hit { kind: "github", id: format!("{}@{sha}", repo.slug), slug: String::new(), title, url, detail, edited: crew_store::iso(at.parse().ok()?), snippet: String::new(), text })
    };
    said.lines().filter_map(one).collect()
}

/// Every repo's latest commits on GitHub, on any branch, as of its last
/// fetch, newest first: nothing is sent.
pub fn commits(repos: &[Repo]) -> Vec<Hit> {
    let one = |r: &Repo| {
        let args = ["-C", &*r.root.to_string_lossy(), "log", "--remotes=origin", &format!("--max-count={COMMITS}"), "--format=%H%x09%ct%x09%an%x09%s"].map(String::from);
        match crew_core::py::run("git", &args.iter().map(String::as_str).collect::<Vec<_>>(), Duration::from_secs(5)) {
            Some((0, out, _)) => commits_of(r, &out),
            _ => Vec::new(),
        }
    };
    let mut out: Vec<Hit> = repos.iter().flat_map(one).collect();
    out.sort_by(|a, b| b.edited.cmp(&a.edited));
    out
}

/// The repo of the checkout at `root`, when its origin is on GitHub.
pub fn repo_at(root: &Path) -> Option<Repo> {
    let r = root.to_string_lossy();
    let (code, out, _) = crew_core::py::run("git", &["-C", &r, "remote", "get-url", "origin"], Duration::from_secs(5))?;
    Some(Repo { slug: (code == 0).then(|| crate::pane::github_slug(out.trim())).flatten()?, root: root.into() })
}

/// Whether `q` says whose repos it is about.
fn scoped(q: &str) -> bool {
    q.split(' ').any(|w| ["repo:", "user:", "org:"].iter().any(|p| w.to_lowercase().starts_with(p) && w.len() > p.len()))
}

/// The searches `q` is: GitHub answers for pull requests or for issues, not
/// for both at once. Without a repo or an owner in the words, the owners of
/// `repos` are where it looks, so repos not cloned here are in it too.
fn searches(q: &str, repos: &[Repo]) -> Vec<(bool, String)> {
    let q: String = q.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(Q_MAX).collect();
    let has = |all: &[&str]| q.split(' ').any(|w| all.iter().any(|p| w.to_lowercase().starts_with(p)));
    let mut said = q.clone();
    if !scoped(&q) {
        let mut owners: Vec<&str> = Vec::new();
        for o in repos.iter().filter_map(|r| r.slug.split('/').next()) {
            if !owners.contains(&o) {
                owners.push(o);
            }
        }
        for o in owners.iter().take(10) {
            said.push_str(&format!(" user:{o}"));
        }
    }
    if has(&["is:pr", "type:pr"]) {
        return vec![(true, said)];
    }
    if has(&["is:issue", "type:issue"]) {
        return vec![(false, said)];
    }
    vec![(true, format!("{said} is:pr")), (false, format!("{said} is:issue"))]
}

/// Pull requests and issues with `q`'s words anywhere in them, best first.
/// GitHub's own filters (is:open, author:sam, repo:o/n) may be among them.
pub fn search(q: &str, repos: &[Repo], gh: Gh) -> Result<Vec<Hit>, String> {
    let ask = |pr: bool, q: &str| -> Result<Vec<Hit>, String> {
        let said = gh(&["api", "-X", "GET", "search/issues", "-f", &format!("q={q}"), "-F", &format!("per_page={FOUND}")])?;
        let v: Value = serde_json::from_str(&said).map_err(|_| "GitHub's answer made no sense".to_string())?;
        let items = v["items"].as_array().ok_or_else(|| line(v["message"].as_str().unwrap_or("GitHub's answer made no sense"), 200))?;
        let one = |n: &Value| {
            let s = |k: &str| n[k].as_str().unwrap_or("");
            let slug = crate::pane::github_slug(&format!("https://github.com/{}", s("repository_url").strip_prefix("https://api.github.com/repos/")?))?;
            let state = match s("state") {
                "open" if n["draft"] == true => "draft",
                "open" => "open",
                _ if n["pull_request"]["merged_at"].is_string() => "merged",
                _ => "closed",
            };
            Some(hit(Item { slug: &slug, pr, n: n["number"].as_u64()?, title: s("title"), state, who: n["user"]["login"].as_str().unwrap_or(""), at: s("updated_at"), branch: "" }))
        };
        Ok(items.iter().filter_map(one).collect())
    };
    let asks = searches(q, repos);
    // With no owner it would be everyone's.
    if !asks.iter().all(|(_, q)| scoped(q)) {
        return Err("No repo in your code folder is on GitHub. Add repo:owner/name to search one".into());
    }
    let all: Vec<Result<Vec<Hit>, String>> = std::thread::scope(|s| {
        let ask = &ask;
        let on: Vec<_> = asks.iter().map(|(pr, q)| s.spawn(move || ask(*pr, q))).collect();
        on.into_iter().map(|a| a.join().unwrap_or_else(|_| Err("the search of GitHub broke".into()))).collect()
    });
    // Half an answer would read as "no issue has it".
    let all: Vec<Vec<Hit>> = all.into_iter().collect::<Result<_, _>>()?;
    let most = all.iter().map(Vec::len).max().unwrap_or(0);
    Ok((0..most).flat_map(|i| all.iter().filter_map(move |l| l.get(i).cloned())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    fn repo(slug: &str) -> Repo {
        Repo { slug: slug.into(), root: PathBuf::from("/code/x") }
    }

    #[test]
    fn the_latest_of_every_repo_come_newest_first() {
        let asked = Mutex::new(Vec::new());
        let gh = |a: &[&str]| {
            asked.lock().unwrap().push(a.join(" "));
            Ok(json!({"data": {
                "r0": {"pullRequests": {"nodes": [{"number": 7, "title": "Stack [coupons]\n`rm`", "state": "OPEN", "isDraft": true, "updatedAt": "2026-12-30T00:00:00Z", "headRefName": "dev/stack", "author": {"login": "mina"}}, {"number": 5, "title": "Old", "state": "MERGED", "updatedAt": "2026-12-01T00:00:00Z", "author": null}]}, "issues": {"nodes": []}},
                "r1": {"pullRequests": {"nodes": []}, "issues": {"nodes": [{"number": 9, "title": "Expired", "state": "CLOSED", "updatedAt": "2026-12-29T00:00:00Z", "author": {"login": "theo"}}]}},
                "r2": null}, "errors": [{"message": "Could not resolve"}]}).to_string())
        };
        let h = recent(&[repo("octo/shop"), repo("octo/api"), repo("octo/gone")], &gh).0;
        assert_eq!(h.iter().map(|h| (h.id.as_str(), h.detail.as_str())).collect::<Vec<_>>(), [("octo/shop#7", "shop \u{b7} PR \u{b7} draft \u{b7} mina"), ("octo/api#9", "api \u{b7} issue \u{b7} closed \u{b7} theo"), ("octo/shop#5", "shop \u{b7} PR \u{b7} merged")]);
        assert_eq!((h[0].url.as_str(), h[0].snippet.as_str()), ("https://github.com/octo/shop/pull/7", "dev/stack"));
        assert_eq!(h[0].text, "The GitHub pull request [#7 Stack (coupons) rm](https://github.com/octo/shop/pull/7) in octo/shop: read it with gh pr view 7 -R octo/shop, and its changes with gh pr diff 7 -R octo/shop.");
        assert_eq!(h[1].text, "The GitHub issue [#9 Expired](https://github.com/octo/api/issues/9) in octo/api: read it with gh issue view 9 -R octo/api.");
        let asked = asked.into_inner().unwrap();
        assert!(asked.len() == 1 && asked[0].starts_with("api graphql -f query=query {") && !asked[0].contains("mutation"));
    }

    #[test]
    fn many_repos_are_asked_in_parts_and_only_a_whole_failure_is_one() {
        let repos: Vec<Repo> = (0..12).map(|i| repo(&format!("octo/r{i}"))).collect();
        let gh = |a: &[&str]| if a[3].contains("\"r11\"") { Ok(json!({"data": {"r1": {"issues": {"nodes": [{"number": 1, "title": "x", "state": "OPEN"}]}}}}).to_string()) } else { Err("timed out".into()) };
        assert_eq!(recent(&repos, &gh).0[0].id, "octo/r11#1");
        assert_eq!(recent(&repos, &gh).1, "timed out", "and those it could not read are not passed over");
        assert_eq!(recent(&repos, &|_| Err("gh: not signed in".into())), (vec![], "gh: not signed in".into()));
        assert_eq!(recent(&repos[..1], &|_| Ok(json!({"message": "Bad credentials"}).to_string())).1, "Bad credentials");
        assert_eq!(recent(&repos[..1], &|_| Ok(json!({"data": {"r0": null}, "errors": [{"message": "No access"}]}).to_string())), (vec![], "No access".into()));
        assert_eq!(recent(&[], &|_| Err("never asked".into())), (vec![], String::new()));
    }

    #[test]
    fn branches_have_plain_names_and_no_head() {
        let b = branches_of(&repo("octo/shop"), "HEAD\t1\tx\tmain\ty\ndev/stack\t1792490400\tMina P\t\tStack\tcoupons\n$(rm)\t1\tx\t\ty\n-x\t1\tx\t\ty\nmain\t1792490300\tTheo\t\t\n");
        assert_eq!(b.iter().map(|h| (h.id.as_str(), h.url.as_str(), h.snippet.as_str())).collect::<Vec<_>>(), [("octo/shop@dev/stack", "https://github.com/octo/shop/tree/dev/stack", "Stack coupons"), ("octo/shop@main", "https://github.com/octo/shop/tree/main", "")]);
        assert!(b[0].text.contains("origin/dev/stack in the checkout /code/x"));
        assert_eq!([&b[0].detail, &b[1].detail], ["shop \u{b7} branch \u{b7} Mina P", "shop \u{b7} default branch \u{b7} Theo"]);
    }

    #[test]
    fn a_commit_is_one_by_its_whole_sha() {
        let sha = "a41c9e2b00a41c9e2b00a41c9e2b00a41c9e2b00";
        let c = commits_of(&repo("octo/shop"), &format!("{sha}\t1792490400\tMina\tStack\t[coupons] (#7)\n--all\t1\tx\ty\n{sha}\t1792490400\t\t\n"));
        assert_eq!(c.iter().map(|h| (h.title.as_str(), h.detail.as_str())).collect::<Vec<_>>(), [("Stack [coupons] (#7)", "shop \u{b7} commit a41c9e2b0 \u{b7} Mina"), ("a41c9e2b0", "shop \u{b7} commit a41c9e2b0")]);
        assert_eq!(c[0].url, format!("https://github.com/octo/shop/commit/{sha}"));
        assert!(c[0].text.contains(&format!("git -C /code/x show {sha}")));
        let long = commits_of(&repo("octo/shop"), &format!("{sha}\t1\tMina\t{} (#512)", "word ".repeat(40)));
        assert!(long[0].title.ends_with("\u{2026} (#512)"), "a cut title keeps its pull request");
    }

    #[test]
    fn a_search_asks_for_both_kinds_among_the_owners() {
        let two = [repo("octo/shop"), repo("octo/api"), repo("mina/dots")];
        assert_eq!(searches("coupon  stack", &two), [(true, "coupon stack user:octo user:mina is:pr".into()), (false, "coupon stack user:octo user:mina is:issue".into())]);
        assert_eq!(searches("x is:pr repo:cli/cli", &two), [(true, "x is:pr repo:cli/cli".into())]);
        assert_eq!(searches("is:issue x", &two), [(false, "is:issue x user:octo user:mina".into())]);
    }

    #[test]
    fn what_a_search_finds_is_read_and_half_an_answer_is_an_error() {
        let item = |n: u64, at: Value| json!({"number": n, "title": "T", "state": "closed", "updated_at": "2026-12-01T00:00:00Z", "user": {"login": "mina"}, "repository_url": "https://api.github.com/repos/octo/other", "html_url": "https://evil.com", "pull_request": {"merged_at": at}});
        let gh = |a: &[&str]| Ok(if a[5].ends_with("is:pr") { json!({"items": [item(1, json!("2026")), item(2, Value::Null), {"number": 3, "repository_url": "https://evil.com/repos/a/b"}]}) } else { json!({"items": [item(8, Value::Null)]}) }.to_string());
        let h = search("t", &[repo("octo/shop")], &gh).unwrap();
        assert_eq!(h.iter().map(|h| (h.url.as_str(), h.detail.as_str())).collect::<Vec<_>>(), [("https://github.com/octo/other/pull/1", "other \u{b7} PR \u{b7} merged \u{b7} mina"), ("https://github.com/octo/other/issues/8", "other \u{b7} issue \u{b7} closed \u{b7} mina"), ("https://github.com/octo/other/pull/2", "other \u{b7} PR \u{b7} closed \u{b7} mina")]);
        let half = |a: &[&str]| if a[5].ends_with("is:pr") { gh(a) } else { Err("rate limited".into()) };
        assert_eq!(search("t", &[repo("octo/shop")], &half), Err("rate limited".into()));
        assert!(search("t", &[], &gh).is_err_and(|e| e.starts_with("No repo")), "never everyone's");
        assert_eq!(search("t is:pr repo:o/n", &[], &|_| Ok(json!({"message": "Validation Failed"}).to_string())), Err("Validation Failed".into()));
    }
}
