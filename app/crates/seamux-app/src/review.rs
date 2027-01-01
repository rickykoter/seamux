//! The Lookout tab's pure parts: what a pasted repo or branch means, the
//! reviewer's depth, and what a review's pull request looks like from its
//! record. The processes that act on them live in review_app.rs; posting
//! to GitHub is lookout's (`lookout gh post`).

use serde::Serialize;
use serde_json::Value;

/// What was pasted: a repository and the branch or pull request in it.
#[derive(Debug, PartialEq, Clone)]
pub struct Target {
    /// `owner/name`.
    pub repo: String,
    pub what: What,
}

#[derive(Debug, PartialEq, Clone)]
pub enum What {
    /// The repository alone: nothing to diff, so the caller asks for a branch.
    Default,
    Branch(String),
    Pr(u32),
    /// One commit, by its sha or the start of it.
    Commit(String),
}

const WHAT: &str = "paste a GitHub URL (repo, /tree/<branch>, /pull/<n> or /commit/<sha>), or owner/repo@branch, or owner/repo#123";

fn repo_ok(r: &str) -> bool {
    let mut it = r.split('/');
    let part = |p: Option<&str>| {
        p.is_some_and(|p| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
        })
    };
    part(it.next()) && part(it.next()) && it.next().is_none()
}

/// A branch name safe to hand to git as a ref: no control characters, no
/// leading dash, none of the sequences git itself refuses.
pub fn branch_ok(b: &str) -> bool {
    !b.is_empty()
        && !b.starts_with('-')
        && !b.starts_with('/')
        && !b.ends_with('/')
        && !b.ends_with(".lock")
        && !b.contains("..")
        && !b.contains("//")
        && !b.contains("@{")
        && !b.chars().any(|c| c.is_control() || " ~^:?*[\\".contains(c))
}

fn sha_ok(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// The pull request a squash merge's first line ends with: "Stack (#12)".
pub fn merged_pr(subject: &str) -> Option<u32> {
    subject.trim_end().strip_suffix(')')?.rsplit_once("(#")?.1.parse().ok()
}

pub fn parse_target(input: &str) -> Result<Target, String> {
    let s = input.trim();
    let bad = || format!("couldn't read \"{s}\": {WHAT}");
    if s.is_empty() {
        return Err(bad());
    }
    let strip = |u: &str| {
        [
            "https://github.com/",
            "http://github.com/",
            "git@github.com:",
            "github.com/",
        ]
        .iter()
        .find_map(|p| u.strip_prefix(p))
        .map(str::to_string)
    };
    if let Some(path) = strip(s) {
        // Drop a query or fragment, then walk owner/name[/pull/N | /tree/<branch...>].
        let path = path
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .trim_end_matches('/');
        let segs: Vec<&str> = path.split('/').collect();
        if segs.len() < 2 {
            return Err(bad());
        }
        let repo = format!("{}/{}", segs[0], segs[1].trim_end_matches(".git"));
        if !repo_ok(&repo) {
            return Err(bad());
        }
        let what = match segs.get(2).copied() {
            None => What::Default,
            Some("pull") => What::Pr(segs.get(3).and_then(|n| n.parse().ok()).ok_or_else(bad)?),
            Some("commit") => What::Commit(segs.get(3).filter(|s| sha_ok(s)).ok_or_else(bad)?.to_lowercase()),
            Some("tree") | Some("commits") if segs.len() > 3 => What::Branch(segs[3..].join("/")),
            Some(_) => What::Default,
        };
        if let What::Branch(b) = &what {
            if !branch_ok(b) {
                return Err(bad());
            }
        }
        return Ok(Target { repo, what });
    }
    if let Some((repo, n)) = s.split_once('#') {
        return match (repo_ok(repo), n.parse::<u32>()) {
            (true, Ok(n)) => Ok(Target {
                repo: repo.into(),
                what: What::Pr(n),
            }),
            _ => Err(bad()),
        };
    }
    if let Some((repo, branch)) = s.split_once('@') {
        return if repo_ok(repo) && branch_ok(branch) {
            Ok(Target {
                repo: repo.into(),
                what: What::Branch(branch.into()),
            })
        } else {
            Err(bad())
        };
    }
    if repo_ok(s) {
        Ok(Target {
            repo: s.into(),
            what: What::Default,
        })
    } else {
        Err(bad())
    }
}

/// A lookout review id (lowercase letters, digits, `._-`) for a repository
/// and what is being reviewed in it. Stable, so a second review of the same
/// branch keeps what was said on the first.
pub fn review_id(repo: &str, label: &str) -> String {
    let slug = |t: &str| {
        let s: String = t
            .to_lowercase()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        s.trim_matches('-').to_string()
    };
    let id = format!("gh-{}-{}", slug(repo), slug(label));
    id.chars()
        .take(80)
        .collect::<String>()
        .trim_end_matches(['-', '.'])
        .to_string()
}

pub const DEPTHS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
pub const MODELS: [&str; 5] = ["", "haiku", "sonnet", "opus", "fable"];

/// What a review's model field may hold: one of MODELS, or `profile:NAME`
/// for a seamux models profile (another vendor's model through a router).
pub fn model_ok(m: &str) -> bool {
    MODELS.contains(&m) || profile_of(m).is_some()
}

/// The profile a model field names, if it names one.
pub fn profile_of(m: &str) -> Option<&str> {
    m.strip_prefix("profile:").filter(|n| !n.is_empty() && n.len() <= 64 && n.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)))
}
/// Who reviews: one fresh agent, or lookout's review panel
/// (lookout/workflows/review.js: a lead, three finders and a skeptic on
/// each blocker or major).
pub const REVIEWERS: [&str; 2] = ["agent", "panel"];

/// A panel run's tools: the reviewer's own, plus the Workflow tool that
/// starts the panel. Its agents inherit the session's permission rules, so
/// they get no general shell either.
pub fn panel_tools(reviewer_tools: &str) -> String {
    format!("{reviewer_tools},Workflow")
}

/// The one turn that runs the panel. The script holds no brief: each of its
/// agents prints its own with `lookout prompt`, so the brief still reaches
/// each reviewer exactly as written. ingest "reply" leaves the saving to the
/// app, which pipes the reply to `lookout findings add` as for one reviewer.
pub fn panel_prompt(script: &str, review_id: &str) -> String {
    let args = serde_json::json!({ "reviews": [review_id], "ingest": "reply" });
    format!(
        "Run the Workflow tool with scriptPath {script} and args {args}. Wait for it to finish: \
         you are told when it does. Then your final reply is ONE JSON object and nothing else: \
         the findings, edges and notes of the result's reviews[0], unchanged, plus its dropped \
         list. Add nothing of your own to it."
    )
}

/// The panel's progress for the tab's status line, from crew-core's reading
/// of the session's workflow runs (runs::claude_workflow): the newest review
/// run, the phase its latest started agent is in, and how many of that
/// phase's agents are done. None before the run has started an agent.
pub fn panel_phase(runs: &Value) -> Option<String> {
    let run = runs.get("runs")?.as_array()?.iter().find(|r| r.get("name").and_then(Value::as_str) == Some("review"))?;
    let agents = run.get("agents")?.as_array()?;
    let phase = agents.iter().rev().find_map(|a| a.get("phase").and_then(Value::as_str))?;
    let of: Vec<&Value> = agents.iter().filter(|a| a.get("phase").and_then(Value::as_str) == Some(phase)).collect();
    let done = of.iter().filter(|a| a.get("state").and_then(Value::as_str) == Some("done")).count();
    let what = match phase {
        "Find" => "finding",
        "Verify" => "verifying",
        "Ingest" => "saving",
        other => other,
    };
    Some(format!("{what}: {done} of {} agent(s) done", of.len()))
}

/// How much the reviewer should report. It goes in the system prompt, so the
/// brief `lookout prompt` prints reaches the reviewer exactly as written.
pub fn depth_guide(depth: &str) -> &'static str {
    match depth {
        "low" => "Report only blocker and major findings that you traced through the code. Leave out everything else.",
        "medium" => "Report blocker, major and minor findings you are confident in. Leave out nits.",
        "high" => "Report every finding the code supports, minors included. Mark one PLAUSIBLE when you did not trace it.",
        "xhigh" => "Be thorough: read whole files and their callers before judging, and report every supported finding. Nits only when they matter.",
        _ => "Be exhaustive: trace each high-risk group end to end across files, and report uncertain findings too, marked PLAUSIBLE.",
    }
}

/// A lookout review id: the rule lookout itself applies (lib/store.mjs
/// ID_OK), so an id from the page can only name a file in the reviews dir.
pub fn id_ok(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 121
        && b[0].is_ascii_lowercase() | b[0].is_ascii_digit()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(c))
}

/// A review's pull request as its record's `github` block says (written by
/// `lookout gh sync`): what the tab shows beside a terminal review.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct GhSummary {
    pub repo: String,
    pub pr: u64,
    pub url: String,
    pub state: String,
    pub draft: bool,
    /// Commits the PR's head is past the reviewed one, when known.
    pub behind: Option<u64>,
    pub pass: u32,
    pub fail: u32,
    pub pending: u32,
    /// Open findings or comments whose code changed on the PR's head.
    pub stale: u32,
    /// Open findings or comments not yet posted.
    pub unposted: u32,
}

pub fn gh_summary(review: &Value) -> Option<GhSummary> {
    let g = review.get("github")?;
    let pr = g.get("pr").and_then(Value::as_u64)?;
    let s = |k: &str| g.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let mut out = GhSummary { repo: s("repo"), pr, url: s("url"), state: s("state"),
        draft: g.get("draft").and_then(Value::as_bool).unwrap_or(false),
        behind: g.get("behind").and_then(Value::as_u64), ..Default::default() };
    if !out.url.starts_with("https://github.com/") {
        out.url.clear();
    }
    for c in g.get("checks").and_then(Value::as_array).into_iter().flatten() {
        match c.get("bucket").and_then(Value::as_str).unwrap_or("") {
            "pass" | "skipping" => out.pass += 1,
            "fail" | "cancel" => out.fail += 1,
            "pending" => out.pending += 1,
            _ => {}
        }
    }
    let stale = g.get("stale");
    let open = |x: &&Value| !matches!(x.get("status").and_then(Value::as_str), Some("resolved" | "dismissed"));
    for list in ["findings", "threads"] {
        for x in review.get(list).and_then(Value::as_array).into_iter().flatten().filter(open) {
            let id = x.get("id").and_then(Value::as_str).unwrap_or("");
            if stale.and_then(|m| m.get(id)).is_some() {
                out.stale += 1;
            }
            if x.get("github").and_then(|p| p.get("postedAt")).is_none() {
                out.unposted += 1;
            }
        }
    }
    Some(out)
}

/// The name of the git remote in `remote -v` output whose URL is GitHub's
/// `repo` (any case, https or ssh, with or without `.git`), `origin` first.
pub fn remote_for(remote_v: &str, repo: &str) -> Option<String> {
    let want = repo.to_lowercase();
    let mut hits: Vec<String> = Vec::new();
    for line in remote_v.lines() {
        let mut f = line.split_whitespace();
        let (Some(name), Some(url)) = (f.next(), f.next()) else {
            continue;
        };
        let u = url.to_lowercase();
        let path = [
            "https://github.com/",
            "http://github.com/",
            "ssh://git@github.com/",
            "git@github.com:",
        ]
        .iter()
        .find_map(|p| u.strip_prefix(p));
        if path.is_some_and(|p| p.trim_end_matches('/').trim_end_matches(".git") == want)
            && !hits.iter().any(|h| h == name)
        {
            hits.push(name.to_string());
        }
    }
    hits.iter()
        .find(|n| *n == "origin")
        .or(hits.first())
        .cloned()
}

#[cfg(test)]
mod panel_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_panel_run_adds_only_the_workflow_tool() {
        let base = "Read,Grep,Glob,Bash(lookout:*),Bash(git diff:*)";
        let t = panel_tools(base);
        assert_eq!(t, format!("{base},Workflow"));
        assert!(!t.contains("Bash,") && !t.ends_with("Bash") && !t.contains("Bash(*)"), "no general shell: {t}");
    }

    #[test]
    fn the_panel_prompt_names_the_script_the_review_and_reply_ingest() {
        let p = panel_prompt("/x/lookout/workflows/review.js", "gh-o-r-pr1");
        assert!(p.contains("scriptPath /x/lookout/workflows/review.js"));
        assert!(p.contains(r#"{"ingest":"reply","reviews":["gh-o-r-pr1"]}"#) || p.contains(r#"{"reviews":["gh-o-r-pr1"],"ingest":"reply"}"#), "{p}");
        assert!(p.contains("ONE JSON object"));
    }

    #[test]
    fn the_panel_phase_reads_the_newest_review_run() {
        assert_eq!(panel_phase(&json!({"runs": []})), None);
        let runs = json!({"runs": [
            {"name": "other", "agents": [{"phase": "X", "state": "running"}]},
            {"name": "review", "agents": [
                {"phase": "Find", "state": "done"}, {"phase": "Find", "state": "done"},
                {"phase": "Find", "state": "done"}, {"phase": "Find", "state": "done"},
                {"phase": "Verify", "state": "done"}, {"phase": "Verify", "state": "running"}]}]});
        assert_eq!(panel_phase(&runs).as_deref(), Some("verifying: 1 of 2 agent(s) done"));
        let started = json!({"runs": [{"name": "review", "agents": [{"phase": "Find", "state": "running"}]}]});
        assert_eq!(panel_phase(&started).as_deref(), Some("finding: 0 of 1 agent(s) done"));
        assert_eq!(panel_phase(&json!({"runs": [{"name": "review", "agents": []}]})), None);
    }

    #[test]
    fn the_reviewers_are_one_agent_or_the_panel() {
        assert_eq!(REVIEWERS, ["agent", "panel"]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn t(repo: &str, what: What) -> Result<Target, String> {
        Ok(Target {
            repo: repo.into(),
            what,
        })
    }

    #[test]
    fn a_pasted_repo_branch_or_pull_request_is_read() {
        assert_eq!(
            parse_target("https://github.com/acme/app"),
            t("acme/app", What::Default)
        );
        assert_eq!(
            parse_target("https://github.com/acme/app.git"),
            t("acme/app", What::Default)
        );
        assert_eq!(
            parse_target("https://github.com/acme/app/pull/42/files?w=1"),
            t("acme/app", What::Pr(42))
        );
        assert_eq!(
            parse_target("https://github.com/acme/app/tree/feat/x-y"),
            t("acme/app", What::Branch("feat/x-y".into()))
        );
        assert_eq!(
            parse_target("git@github.com:acme/app.git"),
            t("acme/app", What::Default)
        );
        assert_eq!(
            parse_target("acme/app@fix/it"),
            t("acme/app", What::Branch("fix/it".into()))
        );
        assert_eq!(parse_target("  acme/app#7 "), t("acme/app", What::Pr(7)));
        assert_eq!(parse_target("acme/app"), t("acme/app", What::Default));
        assert_eq!(parse_target("https://github.com/acme/app/commit/A41C9E2f"), t("acme/app", What::Commit("a41c9e2f".into())));
        assert_eq!(["Stack (#12)", "Stack (#12) again", "Stack #12", "(#x)"].map(merged_pr), [Some(12), None, None, None]);
    }

    #[test]
    fn what_is_not_a_repo_is_refused_and_says_what_to_paste() {
        for bad in [
            "",
            "acme",
            "https://github.com/acme",
            "acme/app#x",
            "acme/app@-rf",
            "acme/app@a..b",
            "a b/c",
            "https://github.com/a/b/pull/x",
            "https://github.com/a/b/commit/--all",
            "https://github.com/a/b/commit/abc",
            "x/y/z",
        ] {
            assert!(
                parse_target(bad)
                    .unwrap_err()
                    .contains("paste a GitHub URL"),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_review_id_is_one_lookout_accepts() {
        let id = review_id("Acme/App", "feat/Add Thing");
        assert_eq!(id, "gh-acme-app-feat-add-thing");
        assert!(id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "._-".contains(c)));
        assert!(review_id("a/b", &"x".repeat(200)).len() <= 80);
    }

    #[test]
    fn a_remote_is_found_by_its_github_repo_in_any_spelling() {
        let v = "up\thttps://github.com/Acme/App.git (fetch)\nup\thttps://github.com/Acme/App.git (push)\nmine\tgit@github.com:acme/app (fetch)\n\
                 other\tgit@github.com:acme/app-two.git (fetch)\n";
        assert_eq!(remote_for(v, "acme/app"), Some("up".into()));
        assert_eq!(
            remote_for(
                &format!("origin\tgit@github.com:acme/app.git (fetch)\n{v}"),
                "acme/app"
            ),
            Some("origin".into())
        );
        assert_eq!(remote_for(v, "acme/ap"), None);
        assert_eq!(remote_for("", "acme/app"), None);
    }

    #[test]
    fn a_model_is_an_alias_or_a_named_profile() {
        assert!(model_ok("") && model_ok("sonnet") && model_ok("profile:local-qwen"));
        assert_eq!(profile_of("profile:local-qwen"), Some("local-qwen"));
        assert!(!model_ok("gpt-9") && !model_ok("profile:") && !model_ok("profile:a b") && !model_ok("profile:x;rm"));
        assert_eq!(profile_of("sonnet"), None);
    }

    #[test]
    fn every_depth_has_its_own_guidance() {
        let all: std::collections::BTreeSet<_> = DEPTHS.iter().map(|d| depth_guide(d)).collect();
        assert_eq!(all.len(), DEPTHS.len());
    }

    #[test]
    fn a_review_id_follows_lookouts_rule() {
        assert!(id_ok("gh-o-r-pr12") && id_ok("plan-inc1.x_y"));
        assert!(!id_ok("") && !id_ok("-x") && !id_ok("A") && !id_ok("../x") && !id_ok("a/b"));
    }

    #[test]
    fn a_linked_review_summarizes_its_pull_request() {
        let r = json!({
            "github": {"repo": "o/r", "pr": 7, "url": "https://github.com/o/r/pull/7", "state": "OPEN",
                "behind": 2, "stale": {"f1": "changed"},
                "checks": [{"bucket": "pass"}, {"bucket": "fail"}, {"bucket": "cancel"}, {"bucket": "pending"}]},
            "findings": [
                {"id": "f1", "status": "open"},
                {"id": "f2", "status": "open", "github": {"postedAt": "t"}},
                {"id": "f3", "status": "resolved"}],
            "threads": [{"id": "t1", "status": "open"}]
        });
        let g = gh_summary(&r).unwrap();
        assert_eq!((g.pr, g.behind, g.pass, g.fail, g.pending), (7, Some(2), 1, 2, 1));
        assert_eq!((g.stale, g.unposted), (1, 2));
        assert!(gh_summary(&json!({"github": {"error": "x"}})).is_none());
        let bad = gh_summary(&json!({"github": {"pr": 1, "url": "javascript:alert(1)"}})).unwrap();
        assert_eq!(bad.url, "");
    }
}
