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
pub async fn chat_diff(cwd: String, scope: String, before: Option<String>, after: Option<String>, commit: Option<String>, session: Option<String>, turn: Option<String>) -> Result<Value, String> {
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
        // A turn reverted earlier keeps its Undo on the card.
        if let (Some(s), Some(t)) = (&session, &turn) {
            v["reverted"] = json!(t3::reverted(&dir, s, t));
        }
        Ok(v)
    })
    .await
    .map_err(|e| format!("the diff did not finish: {e}"))?
}

/// Whether the chat in pane `surface` is busy: a turn runs or a card waits.
/// A relay that is gone runs nothing.
/// (A turn could still start between this check and the writes; the relay
/// holds no lock for the app, and a revert takes well under a second.)
fn busy(surface: &str) -> Option<String> {
    let sock = crew_core::deliver::chat_socket(surface)?;
    busy_at(&sock)
}

/// `busy`, for the relay at socket `sock`. No socket, or one nobody listens
/// on (a killed relay leaves its file), is a relay that is gone. One that
/// is listening but does not answer may be busy, so it refuses.
fn busy_at(sock: &std::path::Path) -> Option<String> {
    use std::io::ErrorKind;
    match std::os::unix::net::UnixStream::connect(sock) {
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => return None,
        Err(e) => return Some(format!("couldn't ask the chat whether it is working ({e}): try again")),
        Ok(_) => {}
    }
    match crew_core::deliver::Conn::open(sock, "app") {
        Ok(conn) => busy_in(&conn.hello).map(str::to_string),
        Err(e) => Some(format!("couldn't ask the chat whether it is working ({e}): try again")),
    }
}

/// The same, from a relay's hello.
fn busy_in(h: &Value) -> Option<&'static str> {
    if h.get("running").and_then(Value::as_bool).unwrap_or(false) {
        return Some("Claude is working on a turn: revert once it ends");
    }
    if h.get("pending").and_then(Value::as_array).is_some_and(|p| !p.is_empty()) {
        return Some("a card waits for an answer: revert once it is answered");
    }
    None
}

/// Revert chat turn `turn`'s files (`undo`: undo that revert), in session
/// `session`'s refs, the turn's snapshots being `before` and `after`.
/// Refused while the chat in pane `surface_id` runs a turn or waits on a
/// card, and when a file changed since (crew-core chat::t3 names them).
/// Answers {restored, removed}.
#[tauri::command]
pub async fn chat_revert(surface_id: String, cwd: String, session: String, turn: String, before: String, after: String, undo: bool) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(why) = busy(&surface_id) {
            return Err(why);
        }
        let dir = folder(&cwd)?;
        let r = if undo { t3::undo_revert(&dir, &session, &turn, &before, &after)? } else { t3::revert(&dir, &session, &turn, &before, &after)? };
        serde_json::to_value(&r).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("the revert did not finish: {e}"))?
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

    #[test]
    fn a_revert_waits_for_a_quiet_chat() {
        assert!(busy_in(&json!({"running": true, "pending": []})).is_some_and(|w| w.contains("turn")));
        assert!(busy_in(&json!({"running": false, "pending": [{"kind": "permission"}]})).is_some_and(|w| w.contains("card")));
        assert_eq!(busy_in(&json!({"running": false, "pending": []})), None);
        assert_eq!(busy_in(&json!({})), None);
    }

    #[test]
    fn a_gone_relay_does_not_hold_a_revert() {
        let dir = std::env::temp_dir().join(format!("t3b-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("r.sock");
        let _ = std::fs::remove_file(&sock);
        assert_eq!(busy_at(&sock), None, "no socket: the relay is gone");
        // A killed relay's file stays, and nobody listens on it.
        drop(std::os::unix::net::UnixListener::bind(&sock).unwrap());
        assert!(sock.exists());
        assert_eq!(busy_at(&sock), None, "a stale socket is a gone relay");
        // One that listens but never says hello may be busy: refused.
        let l = std::os::unix::net::UnixListener::bind({
            let _ = std::fs::remove_file(&sock);
            &sock
        })
        .unwrap();
        let held = std::thread::spawn(move || l.accept().map(|(s, _)| {
            std::thread::sleep(std::time::Duration::from_millis(200));
            drop(s)
        }));
        assert!(busy_at(&sock).is_some_and(|w| w.contains("try again")));
        let _ = held.join();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
