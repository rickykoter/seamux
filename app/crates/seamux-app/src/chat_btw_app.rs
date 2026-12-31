//! `/btw` in a chat pane: the side question goes to the Bosun, not to the
//! chat's Claude. The app starts the Bosun if it is not running, queues the
//! question as an ask (with the chat's workspace, branch and worktree), and
//! waits for the answer; the Bosun's log entry gives its sources.
//!
//! The ask is told to the chat's relay when it is queued and when it is
//! answered (op "aside"), so its card keeps its place in the feed and a
//! page that comes back finds it. Claude never sees it. The answer is told
//! from here, not the page, so a page closed while the Bosun works still
//! gets its card finished. A relay from before the op refuses it: the page
//! then keeps the card itself (`local`).

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crew_core::bosun::{self, launch, log, queue};
use serde_json::{json, Value};
use seamux_app::phone::ipc;
use seamux_ipc::ipc::{Channel, InvokeResponseBody};

/// How long an ask waits for the Bosun's answer.
const WAIT: Duration = Duration::from_secs(30 * 60);
/// How long, once the answer is in, to wait for its log entry (the sources).
const LOG_WAIT: Duration = Duration::from_secs(60);

/// The asks being waited on, and the pages to tell when each is answered.
fn waiting() -> &'static Mutex<HashMap<String, Vec<Channel>>> {
    static W: OnceLock<Mutex<HashMap<String, Vec<Channel>>>> = OnceLock::new();
    W.get_or_init(Default::default)
}

/// `p` with the home folder as ~.
fn tilde(p: &str) -> String {
    match std::env::var("HOME") {
        Ok(h) if !h.is_empty() && (p == h || p.starts_with(&format!("{}/", h.trim_end_matches('/')))) => format!("~{}", &p[h.trim_end_matches('/').len()..]),
        _ => p.to_string(),
    }
}

/// What the Bosun is told about where the question was asked.
pub(crate) fn facts(workspace: &str, branch: &str, cwd: &str) -> Vec<String> {
    let mut f = Vec::new();
    if !workspace.trim().is_empty() {
        f.push(format!("workspace {}", workspace.trim()));
    }
    if !branch.is_empty() {
        f.push(format!("branch {branch}"));
    }
    if !cwd.is_empty() {
        f.push(format!("worktree {}", tilde(cwd)));
    }
    f
}

/// The question as the Bosun reads it: the person's words, then where they
/// asked from.
pub(crate) fn ask_text(question: &str, facts: &[String]) -> String {
    let q = question.trim();
    if facts.is_empty() {
        return format!("{q}\n\n(Asked on the side with /btw from a chat pane.)");
    }
    format!("{q}\n\nContext (asked on the side with /btw from a chat pane): {}.", facts.join("; "))
}

/// Who asks, as the Bosun's log names them.
pub(crate) fn asker(workspace: &str) -> String {
    let w = workspace.trim();
    if w.is_empty() { "a chat (/btw)".into() } else { format!("chat in {w} (/btw)") }
}

/// Queue the ask `id` in the Bosun's folder `dir`.
pub(crate) fn ask_in(dir: &Path, id: &str, text: &str, who: &str) -> Result<(), String> {
    let prompt = queue::ask_prompt(id, who, text, &launch::seamux_bin());
    queue::enqueue_as(dir, id, &prompt, &format!("ask:{who}")).map(|_| ())
}

/// The sources the Bosun logged with ask `id`, once its entry is there.
pub(crate) fn logged(dir: &Path, id: &str) -> Option<Vec<Value>> {
    log::recent(dir, 200)
        .into_iter()
        .rev()
        .find(|e| e["id"].as_str() == Some(id))
        .map(|e| e["sources"].as_array().cloned().unwrap_or_default())
}

/// The queue gave up on ask `id`: the Bosun never started on it.
fn gave_up(dir: &Path, id: &str) -> bool {
    std::fs::read_dir(queue::queue_dir(dir).join("failed"))
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| e.file_name().to_string_lossy().ends_with(&format!("-{id}.json")))
}

/// How ask `id` ended: {state, answer, sources, why}.
pub(crate) fn wait_in(dir: &Path, id: &str, wait: Duration, log_wait: Duration) -> Value {
    let start = Instant::now();
    let answer = loop {
        if let Some(a) = queue::wait_answer(dir, id, Duration::from_millis(1500).min(wait.saturating_sub(start.elapsed()))) {
            break a;
        }
        if gave_up(dir, id) {
            return json!({"state": "failed", "why": "the Bosun never started on it: see queue/failed in its folder"});
        }
        if start.elapsed() >= wait {
            return json!({"state": "failed", "why": format!("no answer after {} minutes; it may still come in the Bosun's log (⌘B)", wait.as_secs() / 60)});
        }
    };
    let found = Instant::now();
    let sources = loop {
        if let Some(s) = logged(dir, id) {
            break s;
        }
        if found.elapsed() >= log_wait {
            break Vec::new();
        }
        std::thread::sleep(Duration::from_millis(500).min(log_wait));
    };
    json!({"state": "answered", "answer": answer.trim(), "sources": sources})
}

/// What the relay keeps of an aside: question, answer and sources
/// together (crew_core's SHELL_OUT_MAX, 64 KB), less room for the note a
/// cut answer ends with. A question is refused past QUESTION_MAX.
const ASIDE_ROOM: usize = 60 * 1024;
const QUESTION_MAX: usize = 8 * 1024;
const SOURCES_MAX: usize = 40;

/// `end` cut to what the relay keeps beside `question`, so a long answer
/// still finishes its card: at most 40 sources, fewer when they alone fill
/// the room, then the answer cut to what is left. The whole answer stays in
/// the Bosun's log.
pub(crate) fn fit(mut end: Value, question: &str) -> Value {
    if let Some(list) = end["sources"].as_array_mut() {
        list.truncate(SOURCES_MAX);
        while !list.is_empty() && Value::Array(list.clone()).to_string().len() > ASIDE_ROOM / 4 {
            list.pop();
        }
    }
    let used = question.len() + end["sources"].as_array().map(|l| Value::Array(l.clone()).to_string().len()).unwrap_or(0);
    let room = ASIDE_ROOM.saturating_sub(used);
    if let Some(a) = end["answer"].as_str().filter(|a| a.len() > room) {
        let mut k = room;
        while !a.is_char_boundary(k) {
            k -= 1;
        }
        end["answer"] = json!(format!("{}\n\n(Cut here: the whole answer is in the Bosun's log, ⌘B.)", &a[..k]));
    }
    end
}

/// The relay's op for an ask; false when the relay does not know it.
fn mark(surface: &str, body: Value) -> Result<bool, String> {
    match crate::chat_app::relay_op(surface, "aside", body) {
        Ok(_) => Ok(true),
        Err(e) if e.contains("unknown op") => Ok(false),
        Err(e) => Err(e),
    }
}

/// Wait for ask `id` on a thread of its own, then finish its card (when
/// the relay keeps it) and tell the pages following it. One thread per ask.
fn follow(surface: String, id: String, question: String, kept: bool, page: Option<Channel>) {
    {
        let mut w = waiting().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(subs) = w.get_mut(&id) {
            subs.extend(page);
            return;
        }
        w.insert(id.clone(), page.into_iter().collect());
    }
    std::thread::spawn(move || {
        let end = fit(wait_in(&bosun::config::dir(), &id, WAIT, LOG_WAIT), &question);
        if kept {
            let mut body = end.clone();
            body["op"] = json!("aside");
            body["id"] = json!(id);
            body["question"] = json!(question);
            let _ = mark(&surface, body);
        }
        let mut line = end;
        line["t"] = json!("end");
        let line = line.to_string();
        let subs = waiting().lock().unwrap_or_else(|e| e.into_inner()).remove(&id).unwrap_or_default();
        for c in subs {
            let _ = c.send(InvokeResponseBody::Json(line.clone()));
            ipc::ended(c.id());
        }
    });
}

/// Ask the Bosun `question` from chat pane `surface_id` (its `cwd`, and its
/// workspace's title when the page has it, else its folder's name), starting the Bosun if it is
/// not running. Answers `{id, local}` once it is queued (`local`: the relay
/// does not keep asides, so the page does); `on_end` then hears `{t:"end",
/// state, answer, sources, why}`.
#[seamux_ipc::command]
pub async fn chat_btw(surface_id: String, cwd: String, question: String, workspace: Option<String>, on_end: Channel) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let question = question.trim().to_string();
        if question.is_empty() {
            return Err("/btw needs a question after it".into());
        }
        if question.len() > QUESTION_MAX {
            return Err("a /btw question keeps to 8 KB: put the long part in a file and name it".into());
        }
        // In the Bosun's own chat, the ask would come back to itself.
        let dir = bosun::config::dir();
        let pane = bosun::status_at(&crew_core::backend::tmux::TmuxBackend::default(), &dir).ok().and_then(|v| v["pane"].as_str().map(str::to_string)).unwrap_or_default();
        if !pane.is_empty() && pane.eq_ignore_ascii_case(&surface_id) {
            return Err("this is the Bosun's own chat: ask it here, without /btw".into());
        }
        bosun::ensure().map_err(|e| format!("the Bosun could not start: {e}"))?;
        // The page may not know its workspace's title: its folder names it.
        let workspace = workspace.filter(|w| !w.trim().is_empty()).unwrap_or_else(|| {
            crew_core::githead::toplevel(Path::new(&cwd)).and_then(|t| t.file_name().map(|n| n.to_string_lossy().into_owned())).unwrap_or_default()
        });
        let branch = if cwd.is_empty() { String::new() } else { seamux_app::tuck::branch_of(&cwd) };
        let id = crew_core::backend::tmux::new_id().to_ascii_lowercase();
        ask_in(&dir, &id, &ask_text(&question, &facts(&workspace, &branch, &cwd)), &asker(&workspace))?;
        let kept = mark(&surface_id, json!({"op": "aside", "id": id, "question": question, "state": "asking"})).unwrap_or(false);
        follow(surface_id, id.clone(), question, kept, Some(on_end));
        Ok(json!({"id": id, "local": !kept}))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Follow ask `id` from a page that came back to a card still asking:
/// `on_end` hears how it ends. When the app restarted since it was asked,
/// waiting starts again here (the answer may be in already).
#[seamux_ipc::command]
pub fn chat_btw_follow(surface_id: String, id: String, question: String, on_end: Channel) -> Result<(), String> {
    if !queue::valid_id(&id) {
        return Err(format!("not an ask id: {id:?}"));
    }
    follow(surface_id, id, question, true, Some(on_end));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway Bosun folder: never the person's own (L10).
    fn temp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("chat-btw-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn the_question_carries_the_workspace_branch_and_worktree() {
        let f = facts("shop", "dev/retry", "/nowhere/shop");
        assert_eq!(f, ["workspace shop", "branch dev/retry", "worktree /nowhere/shop"]);
        let t = ask_text("  who else edits retry.rb? ", &f);
        assert!(t.starts_with("who else edits retry.rb?\n\nContext (asked on the side with /btw from a chat pane): workspace shop; branch dev/retry"), "{t}");
        assert_eq!(facts("", "", ""), Vec::<String>::new());
        assert!(ask_text("q", &[]).starts_with("q\n\n(Asked on the side"));
        assert_eq!(asker(" shop "), "chat in shop (/btw)");
        assert_eq!(asker(""), "a chat (/btw)");
    }

    #[test]
    fn home_is_shortened_only_at_a_folder_boundary() {
        let h = std::env::var("HOME").unwrap_or_default();
        if !h.is_empty() {
            assert_eq!(tilde(&format!("{h}/proj")), "~/proj");
            assert_eq!(tilde(&format!("{h}foo/proj")), format!("{h}foo/proj"));
        }
    }

    #[test]
    fn a_long_answer_is_cut_to_what_the_relay_keeps() {
        let long = "é".repeat(40 * 1024);
        let q = "q".repeat(QUESTION_MAX);
        let end = fit(json!({"state": "answered", "answer": long, "sources": vec![json!({"ref": "x"}); 99]}), &q);
        let a = end["answer"].as_str().unwrap();
        assert!(a.ends_with("in the Bosun's log, ⌘B.)"));
        assert_eq!(end["sources"].as_array().unwrap().len(), SOURCES_MAX);
        // What the relay checks: question, answer and sources together.
        let total = q.len() + a.len() + end["sources"].to_string().len();
        assert!(total <= crew_core::chat::relay::SHELL_OUT_MAX, "{total}");
        // Sources that alone would fill the room are cut too.
        let big = vec![json!({"ref": "r".repeat(4000)}); 40];
        let end = fit(json!({"answer": "a".repeat(60 * 1024), "sources": big}), &q);
        let total = q.len() + end["answer"].as_str().unwrap().len() + end["sources"].to_string().len();
        assert!(total <= crew_core::chat::relay::SHELL_OUT_MAX && !end["sources"].as_array().unwrap().is_empty(), "{total}");
        assert_eq!(fit(json!({"answer": "short"}), "q")["answer"], "short");
    }

    #[test]
    fn an_ask_is_queued_as_an_ask_with_its_id() {
        let d = temp("queue");
        ask_in(&d, "abc1", "who?", "chat in shop (/btw)").unwrap();
        let w = queue::waiting(&d);
        assert_eq!(w.len(), 1);
        assert_eq!((w[0].id.as_str(), w[0].source.as_str()), ("abc1", "ask:chat in shop (/btw)"));
        assert!(w[0].text.starts_with("[Ask abc1 from chat in shop (/btw)]\nwho?"), "{}", w[0].text);
        // The prompt starts with its [Ask] line, so a question starting
        // with a slash is asked, not run as a command.
        ask_in(&d, "abc2", "/clear?", "x").unwrap();
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_answer_comes_with_the_sources_the_bosun_logged() {
        let d = temp("answered");
        queue::answer(&d, "abc1", "dev/x edits it (PR #9).\n").unwrap();
        log::add(&d, &json!({"id": "abc1", "question": "who?", "answer": "dev/x", "sources": [{"kind": "url", "ref": "https://x/9", "label": "PR #9"}]})).unwrap();
        let end = wait_in(&d, "abc1", Duration::from_secs(5), Duration::from_secs(5));
        assert_eq!(end["state"], "answered");
        assert_eq!(end["answer"], "dev/x edits it (PR #9).");
        assert_eq!(end["sources"][0]["label"], "PR #9");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn an_answer_with_no_log_entry_still_lands_and_a_given_up_ask_fails() {
        let d = temp("nolog");
        queue::answer(&d, "abc1", "yes").unwrap();
        let end = wait_in(&d, "abc1", Duration::from_secs(5), Duration::from_millis(50));
        assert_eq!((end["state"].as_str(), end["sources"].as_array().map(Vec::len)), (Some("answered"), Some(0)));

        let item = queue::enqueue_as(&d, "abc2", "q", "ask:x").unwrap();
        queue::fail(&item);
        let end = wait_in(&d, "abc2", Duration::from_secs(5), Duration::from_secs(1));
        assert_eq!(end["state"], "failed");

        let end = wait_in(&d, "abc3", Duration::from_millis(10), Duration::from_secs(1));
        assert_eq!(end["state"], "failed");
        assert!(end["why"].as_str().unwrap().contains("no answer after"), "{end}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
