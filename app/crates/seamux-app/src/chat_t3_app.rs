//! A chat pane's extras (plan chat-t3): the turn's diff card and Review in
//! lookout. The git work is crew-core's chat::t3; these commands check what
//! the page sends and run it off the async runtime.

use std::path::{Path, PathBuf};

use crew_core::chat::t3::{self, Scope};
use serde_json::{json, Value};

/// The chat's folder, as its init event gave it: an absolute directory.
fn folder(cwd: &str) -> Result<PathBuf, String> {
    let p = Path::new(cwd);
    if !p.is_absolute() || !p.is_dir() {
        return Err(format!("not a folder: {cwd:?}"));
    }
    Ok(p.to_path_buf())
}

fn scope_of(scope: &str, before: Option<String>, after: Option<String>, commit: Option<String>) -> Result<Scope, String> {
    match scope {
        "turn" => match (before, after) {
            (Some(b), Some(a)) => Ok(Scope::Turn { before: b, after: a }),
            _ => Err("a turn's diff needs its two snapshots".into()),
        },
        "uncommitted" => Ok(Scope::Uncommitted),
        "branch" => Ok(Scope::Branch),
        "commit" => commit.map(Scope::Commit).ok_or_else(|| "a commit's diff needs the commit".into()),
        _ => Err(format!("no such scope: {scope}")),
    }
}

/// The diff a card's picker names, in the chat's folder `cwd`: `turn`
/// (`before` and `after`, the turn's snapshots), `uncommitted`, `branch`, or
/// `commit` (`commit`). Answers {base, head, files, patch, cut, commits},
/// commits being HEAD's last 20 for the picker.
#[tauri::command]
pub async fn chat_diff(cwd: String, scope: String, before: Option<String>, after: Option<String>, commit: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = folder(&cwd)?;
        // A turn claude died in has no after snapshot: it compares with the
        // worktree as it is now.
        let after = match (scope.as_str(), &before, after) {
            ("turn", Some(_), None) => Some(t3::snapshot(&dir, t3::DIFF_BUDGET)?),
            (_, _, a) => a,
        };
        let d = t3::diff(&dir, &scope_of(&scope, before, after, commit)?)?;
        let commits: Vec<Value> = t3::commits(&dir, 20)?.into_iter().map(|(sha, subject)| json!({"sha": sha, "subject": subject})).collect();
        let mut v = serde_json::to_value(&d).map_err(|e| e.to_string())?;
        v["commits"] = Value::Array(commits);
        Ok(v)
    })
    .await
    .map_err(|e| format!("the diff did not finish: {e}"))?
}

/// The commits `base`..`head` in `cwd` as a lookout review titled `title`:
/// its id, for the page to open as /review/<id> beside the chat.
#[tauri::command]
pub async fn chat_review_turn(cwd: String, base: String, head: String, title: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = folder(&cwd)?;
        crew_board::act::lookout_review_range(&dir.to_string_lossy(), "", &base, &head, &title)
    })
    .await
    .map_err(|e| format!("the review did not finish: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_needs_what_it_names() {
        assert!(scope_of("turn", Some("abc1234".into()), None, None).is_err());
        assert!(scope_of("commit", None, None, None).is_err());
        assert!(scope_of("everything", None, None, None).is_err());
        assert_eq!(scope_of("branch", None, None, None), Ok(Scope::Branch));
        assert!(folder("relative/path").is_err() && folder("/no/such/folder/here").is_err());
    }
}
