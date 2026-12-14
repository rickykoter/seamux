//! Beads (github.com/gastownhall/beads) through its CLI, `bd`, with `--json`.
//!
//! Beads is never a hard dependency: with no `bd` on PATH every caller skips
//! it. `CREW_BD` names another binary (the tests' fake). Reads run as
//! `bd --readonly`, so a poll never competes with an agent that is writing,
//! and a failed poll keeps the last answer (`state/beads.json`), as
//! crew-sync's Jira poll does.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::py::{env_or, expand_user, now, run_in, write_atomic};

/// Seconds before a bd that failed is asked again (or the ttl, if shorter).
const BACKOFF: i64 = 60;

/// Every status bd 1.4.0 gives a bead.
pub const STATUSES: [&str; 7] = ["open", "in_progress", "blocked", "deferred", "closed", "pinned", "hooked"];

/// The bd to run: CREW_BD, else `bd` from PATH.
pub fn program() -> String {
    env_or("CREW_BD").filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "bd".into())
}

/// The bd binary, when there is one to run.
pub fn binary() -> Option<PathBuf> {
    let prog = program();
    let is_exec = |p: &Path| {
        use std::os::unix::fs::PermissionsExt;
        p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    };
    if prog.contains('/') {
        let p = expand_user(&prog);
        return is_exec(&p).then_some(p);
    }
    std::env::var_os("PATH").and_then(|path| std::env::split_paths(&path).map(|d| d.join(&prog)).find(|c| is_exec(c)))
}

/// integrations.json (CREW_INTEGRATIONS, else crew's home) says Beads is on.
pub fn enabled() -> bool {
    let path = env_or("CREW_INTEGRATIONS").map(PathBuf::from).unwrap_or_else(|| crate::crew_home().join("integrations.json"));
    let v: Value = std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    v.get("beads").and_then(|b| b.get("enabled")).is_some_and(|e| e.as_bool() == Some(true))
}

fn bd(bin: &Path, root: &Path, args: &[&str], secs: u64) -> Option<(i32, String, String)> {
    run_in(&bin.to_string_lossy(), args, &[], Some(root), Duration::from_secs(secs))
}

/// The issue prefix of the Beads database `root` reaches, or None where it
/// reaches none (bd says "no beads database found" and exits 1).
pub fn prefix(bin: &Path, root: &Path) -> Option<String> {
    let (rc, out, _) = bd(bin, root, &["--readonly", "config", "get", "issue_prefix"], 10)?;
    let p = out.trim();
    (rc == 0 && valid_prefix(p)).then(|| p.to_string())
}

fn valid_prefix(p: &str) -> bool {
    !p.is_empty() && p.len() <= 40 && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The bead id a branch names: `<prefix>-<base36>`, with any `.N` child
/// parts, at the start of its name after the first slash (`dev/repo-687-fix`
/// names `repo-687`). Only the repo's own prefix counts, which is what tells
/// `repo-687` from the Jira key `REPO-687`.
pub fn bead_id(branch: &str, prefix: &str) -> Option<String> {
    if prefix.is_empty() || branch.is_empty() || branch == "HEAD" {
        return None;
    }
    let rest = branch.split_once('/').map(|(_, r)| r).unwrap_or(branch);
    let tail = rest.strip_prefix(prefix)?.strip_prefix('-')?;
    let base = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let suffix: String = tail.chars().take_while(|&c| base(c)).collect();
    if suffix.is_empty() {
        return None;
    }
    let mut id = format!("{prefix}-{suffix}");
    let mut more = &tail[suffix.len()..];
    while let Some(r) = more.strip_prefix('.') {
        let n: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
        if n.is_empty() {
            break;
        }
        id.push('.');
        id.push_str(&n);
        more = &r[n.len()..];
    }
    // What follows the id starts the branch's words, or ends it.
    (more.is_empty() || more.starts_with('-')).then_some(id)
}

/// {id: status} for the ids bd knows; None when bd could not be asked or
/// failed in a way that says nothing about the ids (it skips an unknown id
/// among known ones, and answers `{"error": ...}` with exit 1 when it knows
/// none of them).
pub fn show(bin: &Path, root: &Path, ids: &[String]) -> Option<HashMap<String, String>> {
    if ids.is_empty() {
        return Some(HashMap::new());
    }
    let mut args = vec!["--readonly", "show"];
    args.extend(ids.iter().map(String::as_str));
    args.push("--json");
    let (rc, out, _) = bd(bin, root, &args, 30)?;
    let v: Value = serde_json::from_str(out.trim()).ok()?;
    if rc != 0 {
        // Only "none of these exist" is an answer; anything else is a failure.
        return v.get("error").and_then(Value::as_str).filter(|e| e.contains("no issues found")).map(|_| HashMap::new());
    }
    let items = match v {
        Value::Array(a) => a,
        o @ Value::Object(_) => vec![o],
        _ => return None,
    };
    Some(
        items
            .iter()
            .filter_map(|it| Some((it.get("id")?.as_str()?.to_string(), it.get("status")?.as_str()?.to_string())))
            .collect(),
    )
}

/// `bd ready --json` from `root`: the beads nothing blocks, as bd lists them.
pub fn ready(bin: &Path, root: &Path) -> Option<Vec<Value>> {
    let (rc, out, _) = bd(bin, root, &["--readonly", "ready", "--json"], 30)?;
    if rc != 0 {
        return None;
    }
    match serde_json::from_str(out.trim()).ok()? {
        Value::Array(a) => Some(a),
        _ => None,
    }
}

/// One bead the New workspace form offers.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyItem {
    pub id: String,
    pub title: String,
    pub priority: Option<i64>,
    pub issue_type: String,
}

/// The repo's prefix and its ready beads, for the New workspace form.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Ready {
    pub prefix: String,
    pub items: Vec<ReadyItem>,
}

/// `bd ready` in `root`, through `bin`: None where the repo has no Beads or
/// bd fails, so the form draws nothing.
pub fn ready_in(bin: &Path, root: &Path) -> Option<Ready> {
    let prefix = prefix(bin, root)?;
    let items = ready(bin, root)?
        .iter()
        .filter_map(|v| {
            let id = v.get("id")?.as_str()?.to_string();
            // Only the repo's own beads: their ids are what intake reads.
            bead_id(&id, &prefix).filter(|b| *b == id)?;
            Some(ReadyItem {
                title: v.get("title").and_then(Value::as_str).unwrap_or("").to_string(),
                priority: v.get("priority").and_then(Value::as_i64),
                issue_type: v.get("issue_type").and_then(Value::as_str).unwrap_or("").to_string(),
                id,
            })
        })
        .collect();
    Some(Ready { prefix, items })
}

/// The form's ready list: nothing unless the beads option is on and bd is
/// installed.
pub fn ready_for(root: &Path) -> Option<Ready> {
    if !enabled() {
        return None;
    }
    ready_in(&binary()?, root)
}

/// What one poll knows: each root's prefix ("" where it has no Beads) and
/// each bead's status.
#[derive(Debug, Default, Clone)]
pub struct Poll {
    pub prefix: HashMap<String, String>,
    pub status: HashMap<String, String>,
}

impl Poll {
    /// The bead a workspace's branch names, by its root's prefix.
    pub fn id_for(&self, root: &str, branch: &str) -> Option<String> {
        bead_id(branch, self.prefix.get(root)?)
    }

    /// `bead:<id>:<status>`, or "" when bd gave the bead no status.
    pub fn token(&self, root: &str, branch: &str) -> String {
        match self.id_for(root, branch).and_then(|id| self.status.get(&id).map(|s| (id, s))) {
            Some((id, s)) if STATUSES.contains(&s.as_str()) => format!("bead:{id}:{s}"),
            _ => String::new(),
        }
    }
}

fn obj<'a>(v: &'a Value, k: &str) -> Option<&'a Map<String, Value>> {
    v.get(k).and_then(Value::as_object)
}

/// Each (root, branch)'s bead status, through `bin`, cached in
/// `<state>/beads.json` for `ttl` seconds. A root bd cannot read keeps the
/// prefix it had, and a bead it cannot read keeps the status it had.
pub fn poll(bin: &Path, state: &Path, rows: &[(String, String)], ttl: i64) -> Poll {
    let cache_path = state.join("beads.json");
    let cache: Value = std::fs::read_to_string(&cache_path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let t = now();
    let fresh = cache.get("at").and_then(Value::as_f64).is_some_and(|at| t - at < ttl as f64);
    let old_prefix: HashMap<String, String> =
        obj(&cache, "prefix").map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default();
    let old_status: HashMap<String, String> =
        obj(&cache, "status").map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default();
    let old_keys: BTreeSet<String> =
        cache.get("keys").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();

    // After bd failed, it is asked again only once the backoff passes: a bd
    // that keeps failing must not cost every crew-sync pass its timeouts.
    let backoff = cache.get("failed_at").and_then(Value::as_f64).is_some_and(|f| t - f < (ttl.min(BACKOFF)) as f64);
    let mut failed = false;
    let roots: BTreeSet<&str> = rows.iter().map(|(r, _)| r.as_str()).filter(|r| !r.is_empty()).collect();
    // Worktrees of one repo share its Beads database: bd is asked once per
    // repo, from the first of its roots.
    let mut by_repo: BTreeMap<String, Vec<&str>> = BTreeMap::new();
    for r in &roots {
        by_repo.entry(repo_key(Path::new(r))).or_default().push(r);
    }
    let mut asked = false;
    let mut prefix: HashMap<String, String> = HashMap::new();
    // What goes back in the cache: only prefixes bd answered (or the cache
    // held), so a root bd could not be asked about is asked again next time.
    let mut known: HashMap<String, String> = HashMap::new();
    for members in by_repo.values() {
        let cached = members.iter().find_map(|r| old_prefix.get(*r).filter(|_| fresh));
        let answer = match cached {
            Some(p) => Some(p.clone()),
            None if backoff => members.iter().find_map(|r| old_prefix.get(*r).cloned()),
            None => {
                asked = true;
                let got = prefix_or_none(bin, Path::new(members[0]));
                failed |= got.is_none();
                got.or_else(|| members.iter().find_map(|r| old_prefix.get(*r).cloned()))
            }
        };
        for r in members {
            prefix.insert(r.to_string(), answer.clone().unwrap_or_default());
            if let Some(p) = &answer {
                known.insert(r.to_string(), p.clone());
            }
        }
    }
    let mut want: BTreeMap<String, (String, BTreeSet<String>)> = BTreeMap::new();
    for (root, branch) in rows {
        if let Some(id) = prefix.get(root).and_then(|p| bead_id(branch, p)) {
            want.entry(repo_key(Path::new(root))).or_insert_with(|| (root.clone(), BTreeSet::new())).1.insert(id);
        }
    }
    let keys: BTreeSet<String> = want.values().flat_map(|(_, ids)| ids.iter().cloned()).collect();
    let mut shown: BTreeSet<String> = BTreeSet::new();
    let status = if fresh && !asked && keys.iter().all(|k| old_keys.contains(k)) {
        shown = keys.clone();
        old_status.clone()
    } else if backoff && !asked {
        old_status.clone()
    } else {
        asked = true;
        let mut got: HashMap<String, String> = HashMap::new();
        for (root, ids) in want.values() {
            let todo: Vec<String> = ids.iter().filter(|i| !shown.contains(*i)).cloned().collect();
            if todo.is_empty() {
                continue;
            }
            match show(bin, Path::new(root), &todo) {
                Some(m) => {
                    shown.extend(todo);
                    got.extend(m);
                }
                // A failed poll must not read as "the bead has no status".
                None => {
                    failed = true;
                    for i in &todo {
                        if let Some(s) = old_status.get(i) {
                            got.insert(i.clone(), s.clone());
                        }
                    }
                }
            }
        }
        got
    };
    if asked && !roots.is_empty() {
        let _ = std::fs::create_dir_all(state);
        // Only the ids bd answered for count as known: a failed one is asked
        // again at the next poll, not after the ttl.
        let body = json!({
            "at": t,
            "keys": shown.iter().collect::<Vec<_>>(),
            "prefix": known.iter().collect::<BTreeMap<_, _>>(),
            "status": status.iter().collect::<BTreeMap<_, _>>(),
            "failed_at": if failed { json!(t) } else { Value::Null },
        });
        let _ = write_atomic(&cache_path, body.to_string().as_bytes());
    }
    Poll { prefix, status }
}

/// The repo a root belongs to: its git common folder (shared by every
/// worktree of one repo), else the root itself.
fn repo_key(root: &Path) -> String {
    let dir = crate::githead::git_dir(root);
    let common = dir.as_ref().and_then(|d| {
        let named = std::fs::read_to_string(d.join("commondir")).ok()?;
        let named = named.trim();
        Some(if Path::new(named).is_absolute() { PathBuf::from(named) } else { d.join(named) })
    });
    common
        .or(dir)
        .and_then(|p| std::fs::canonicalize(p).ok())
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.to_string_lossy().into_owned())
}

/// `prefix`, telling "this root has no Beads" (Some("")) from "bd could not
/// be asked" (None).
fn prefix_or_none(bin: &Path, root: &Path) -> Option<String> {
    let (rc, out, err) = bd(bin, root, &["--readonly", "config", "get", "issue_prefix"], 10)?;
    let p = out.trim();
    if rc == 0 && valid_prefix(p) {
        return Some(p.to_string());
    }
    (format!("{out}{err}").contains("no beads database")).then(String::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tmp(tag: &str) -> Dir {
        let d = std::env::temp_dir().join(format!("crew-beads-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Dir(d)
    }

    /// A fake bd: prefix `repo` in any folder named `repo*`, none elsewhere;
    /// shows repo-687 closed and repo-xnt in progress; logs every call.
    fn fake(dir: &Path, fail_show: bool) -> PathBuf {
        let bin = dir.join("bd");
        let log = dir.join("calls.log");
        let show = if fail_show {
            "echo 'database locked' >&2; exit 2".to_string()
        } else {
            r#"out=""; for a in "$@"; do case "$a" in
  repo-687) out="$out{\"id\":\"repo-687\",\"status\":\"closed\"},";;
  repo-xnt) out="$out{\"id\":\"repo-xnt\",\"status\":\"in_progress\"},";;
esac; done
if [ -z "$out" ]; then echo '{"error":"no issues found matching the provided IDs"}'; exit 1; fi
echo "[${out%,}]""#
                .to_string()
        };
        let script = format!(
            "#!/bin/sh\necho \"$PWD $*\" >> '{}'\n[ \"$1\" = --readonly ] && shift\ncase \"$1\" in\n  config) case \"$(basename \"$PWD\")\" in repo*) echo repo;; *) echo 'Error: no beads database found' >&2; exit 1;; esac;;\n  show) shift\n{show};;\n  ready) echo '[{{\"id\":\"repo-xnt\",\"title\":\"Fix login\",\"status\":\"open\"}}]';;\nesac\n",
            log.display()
        );
        std::fs::write(&bin, script).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bin
    }

    #[test]
    fn a_bead_id_is_read_by_the_repos_own_prefix() {
        for (b, p, want) in [
            ("dev/repo-687-fix", "repo", Some("repo-687")),
            ("repo-xnt-fix-login", "repo", Some("repo-xnt")),
            ("dev/repo-xnt.1-step", "repo", Some("repo-xnt.1")),
            ("dev/repo-xnt", "repo", Some("repo-xnt")),
            ("dev/my-repo-a1b-x", "my-repo", Some("my-repo-a1b")),
            ("dev/proj-961-fix", "repo", None),
            ("dev/REPO-687-fix", "repo", None),
            ("dev/repository-1", "repo", None),
            ("dev/repo-", "repo", None),
            ("dev/x/repo-687", "repo", None),
            ("HEAD", "repo", None),
            ("dev/repo-687-fix", "", None),
        ] {
            assert_eq!(bead_id(b, p).as_deref(), want, "{b} with {p:?}");
        }
    }

    #[test]
    fn a_poll_reads_prefixes_and_statuses_then_serves_them_from_its_cache() {
        let d = tmp("poll");
        let bin = fake(&d.0, false);
        let (repo, other) = (d.0.join("repo"), d.0.join("other"));
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let (r, o) = (repo.to_string_lossy().to_string(), other.to_string_lossy().to_string());
        let rows = vec![(r.clone(), "dev/repo-687-fix".into()), (r.clone(), "repo-xnt-login".into()), (o.clone(), "dev/repo-1".into())];
        let state = d.0.join("state");
        let p = poll(&bin, &state, &rows, 300);
        assert_eq!(p.token(&r, "dev/repo-687-fix"), "bead:repo-687:closed");
        assert_eq!(p.token(&r, "repo-xnt-login"), "bead:repo-xnt:in_progress");
        assert_eq!(p.prefix[&o], "", "a repo without Beads has no prefix");
        assert_eq!(p.id_for(&o, "dev/repo-1"), None);
        let calls = std::fs::read_to_string(d.0.join("calls.log")).unwrap();
        assert_eq!(calls.lines().filter(|l| l.contains(" show ")).count(), 1, "one batched show: {calls}");
        assert!(calls.lines().all(|l| l.contains("--readonly")), "every read is read-only: {calls}");
        let again = poll(&bin, &state, &rows, 300);
        assert_eq!(again.status, p.status);
        let calls2 = std::fs::read_to_string(d.0.join("calls.log")).unwrap();
        assert_eq!(calls, calls2, "a fresh cache asks bd nothing");
    }

    #[test]
    fn a_failing_bd_keeps_the_cached_status() {
        let d = tmp("fail");
        let repo = d.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let r = repo.to_string_lossy().to_string();
        let rows = vec![(r.clone(), "dev/repo-687-fix".to_string())];
        let state = d.0.join("state");
        let good = fake(&d.0, false);
        assert_eq!(poll(&good, &state, &rows, 300).token(&r, "dev/repo-687-fix"), "bead:repo-687:closed");
        let bad = fake(&d.0, true);
        let p = poll(&bad, &state, &rows, 0);
        assert_eq!(p.token(&r, "dev/repo-687-fix"), "bead:repo-687:closed", "a failed show keeps what it knew");
    }

    #[test]
    fn what_bd_could_not_answer_is_asked_again_at_the_next_poll() {
        let d = tmp("retry");
        let repo = d.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let r = repo.to_string_lossy().to_string();
        let rows = vec![(r.clone(), "dev/repo-687-fix".to_string())];
        let state = d.0.join("state");
        let good = fake(&d.0, false);
        poll(&good, &state, &rows, 300);
        let bad = fake(&d.0, true);
        poll(&bad, &state, &rows, 0);
        let cache: Value = serde_json::from_str(&std::fs::read_to_string(state.join("beads.json")).unwrap()).unwrap();
        assert_eq!(cache["keys"], json!([]), "a failed show leaves its ids unknown: {cache}");
        assert_eq!(cache["status"]["repo-687"], "closed", "…and keeps their status");
        // A root bd cannot be asked about at all is not cached as having no Beads.
        std::fs::write(&bad, "#!/bin/sh\nexit 3\n").unwrap();
        let other = d.0.join("repo2");
        std::fs::create_dir_all(&other).unwrap();
        let o = other.to_string_lossy().to_string();
        poll(&bad, &state, &[(o.clone(), "dev/repo-1".into())], 300);
        let cache: Value = serde_json::from_str(&std::fs::read_to_string(state.join("beads.json")).unwrap()).unwrap();
        assert!(cache["prefix"].get(&o).is_none(), "{cache}");
        assert!(cache["failed_at"].is_number(), "{cache}");
        // Within the backoff bd is not asked again, even with the cache stale.
        let log = d.0.join("calls.log");
        let before = std::fs::read_to_string(&log).unwrap_or_default();
        std::fs::write(&bad, format!("#!/bin/sh\necho \"$PWD $*\" >> '{}'\nexit 3\n", log.display())).unwrap();
        poll(&bad, &state, &[(o.clone(), "dev/repo-1".into())], 300);
        assert_eq!(std::fs::read_to_string(&log).unwrap_or_default(), before, "a failing bd waits out its backoff");
    }

    #[test]
    fn unknown_ids_have_no_status_and_ready_lists_beads() {
        let d = tmp("unknown");
        let bin = fake(&d.0, false);
        let repo = d.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        assert_eq!(show(&bin, &repo, &["repo-zzz".into()]), Some(HashMap::new()));
        assert_eq!(show(&bin, &repo, &["repo-zzz".into(), "repo-687".into()]).unwrap()["repo-687"], "closed");
        assert_eq!(prefix(&bin, &repo).as_deref(), Some("repo"));
        assert_eq!(prefix(&bin, &d.0), None);
        let r = ready(&bin, &repo).unwrap();
        assert_eq!(r[0]["id"], "repo-xnt");
        let got = ready_in(&bin, &repo).unwrap();
        assert_eq!(got.prefix, "repo");
        assert_eq!(got.items, vec![ReadyItem { id: "repo-xnt".into(), title: "Fix login".into(), priority: None, issue_type: String::new() }]);
        assert_eq!(ready_in(&bin, &d.0), None, "a repo with no Beads lists nothing");
    }
}
