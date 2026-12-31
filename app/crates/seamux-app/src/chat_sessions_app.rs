//! The Sessions place of a chat's @ menu: the sessions open in the other
//! workspaces, and past ones by the index of their transcripts
//! (crew_core::workspaces::build_index: titles, first and last prompts,
//! never the whole conversation). The person's app only: a shared chat's
//! guest has no route here.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::chat_files_app::{canon, repo_name};
use crate::chat_turns_app::clean;

/// How old each list may be before it is read again: open sessions ask tmux,
/// past ones read what changed among the transcripts.
const OPEN_FRESH: Duration = Duration::from_secs(3);
const PAST_FRESH: Duration = Duration::from_secs(20);
/// A past list older than this is waited for; a newer one is answered as it
/// is while it is read again behind it.
const PAST_STALE: Duration = Duration::from_secs(300);
/// The most past sessions one search gives.
const PAST_MAX: usize = 30;
/// How much of the first prompt a search reads, and of the last reply a look shows.
const PROMPT_MAX: usize = 400;
const SAID_MAX: usize = 400;

/// One session as the menu searches and shows it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sess {
    /// A workspace's id for an open one, the session's for a past one.
    pub id: String,
    pub title: String,
    /// Its repo, and the worktree in it.
    pub place: String,
    pub branch: String,
    /// The first and last prompts, for searching.
    pub words: String,
    /// The end of Claude's last reply.
    pub said: String,
    /// working, waiting, idle or asleep for an open one, else past.
    pub state: &'static str,
    /// When it last changed, in ms since the epoch: 0 when unknown.
    pub at: u64,
    /// The line a pick adds to the message.
    pub text: String,
    /// Its transcript, for one that cannot be asked.
    pub path: String,
}

/// How a message says to read the transcript at `path`.
fn transcript(path: &str) -> String {
    format!("its transcript is `{path}`, one JSON record a line. It can be long, so search it or read its end first.")
}

/// Every word of `q` is in it: 3 when the title starts with `q`, 2 when the
/// title has every word, 1 when its prompts, place or branch are needed.
fn rank(s: &Sess, q: &str) -> Option<u8> {
    let title = s.title.to_lowercase();
    let words: Vec<&str> = q.split_whitespace().collect();
    if words.is_empty() || title.starts_with(q.trim()) {
        return Some(3);
    }
    if words.iter().all(|w| title.contains(w)) {
        return Some(2);
    }
    let rest = format!("{title} {} {} {}", s.place, s.branch, s.words).to_lowercase();
    words.iter().all(|w| rest.contains(w)).then_some(1)
}

/// Those of `all` that match `q`, the best first and then the newest, and
/// how many matched.
pub fn search(all: &[Sess], q: &str, limit: usize) -> (Vec<Sess>, usize) {
    let q = q.to_lowercase();
    let mut hits: Vec<(u8, &Sess)> = all.iter().filter_map(|s| Some((rank(s, &q)?, s))).collect();
    hits.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.at.cmp(&a.1.at)));
    let total = hits.len();
    (hits.into_iter().take(limit).map(|(_, s)| s.clone()).collect(), total)
}

fn st<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// The last `n` characters of `s`, from a word's start.
fn end_of(s: &str, n: usize) -> String {
    let s = s.trim();
    let from = s.chars().count().saturating_sub(n);
    if from == 0 {
        return s.to_string();
    }
    let t: String = s.chars().skip(from).collect();
    format!("…{}", t.split_once(char::is_whitespace).map_or(t.as_str(), |(_, r)| r))
}

/// A folder programs use for a moment: a test's or a script's session, not
/// one the person had.
fn passing(cwd: &str) -> bool {
    ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"].iter().any(|p| cwd.starts_with(p))
}

/// The index's rows as past sessions. One with no words of the person's, in
/// a temporary folder, or whose path cannot be named in a message is left out.
pub fn past(rows: &[Value]) -> Vec<Sess> {
    rows.iter()
        .filter_map(|r| {
            let (id, path, cwd) = (st(r, "id"), st(r, "path"), st(r, "cwd"));
            if !crew_core::ident::is_uuid(id) || cwd.is_empty() || passing(cwd) || path.contains('`') || path.chars().any(char::is_control) {
                return None;
            }
            let first = crew_store::classify::clean_prompt(st(r, "prompt"));
            let last = crew_store::classify::clean_prompt(st(r, "last"));
            let title = clean([st(r, "title"), &first, &last].into_iter().find(|t| !t.trim().is_empty())?);
            let place = clean(&repo_name(Path::new(cwd)));
            Some(Sess {
                id: id.into(),
                text: format!("The past session \"{title}\" in {place}: {}", transcript(path)),
                path: path.into(),
                branch: st(r, "branch").into(),
                words: format!("{} {last}", cut(&first, PROMPT_MAX)),
                said: end_of(st(r, "said"), SAID_MAX),
                state: "past",
                at: r.get("mtime").and_then(Value::as_f64).map_or(0, |s| (s * 1000.0) as u64),
                title,
                place,
            })
        })
        .collect()
}

/// The chat that asks. Two workspaces can share a checkout, so its own is
/// told by its pane, and by its folder only when the pane is not known.
#[derive(Default)]
pub struct Me {
    pub ws: Option<String>,
    pub session: String,
    pub top: String,
}

/// The workspaces with a session running, but for the asking one: `records`
/// are their panes' (agent_sessions). A workspace waits when any pane of it
/// does, and is asleep when all of them are. One with none running has nobody to ask, so its last is a past one.
pub fn open(workspaces: &[Value], records: &[Value], me: &Me) -> Vec<Sess> {
    let level = |r: &Value| match st(r, "agent_lifecycle") {
        "ended" => 0,
        _ if r["asleep"] == true => 1,
        "needsInput" => 4,
        "running" => 3,
        _ => 2,
    };
    let mut state: HashMap<&str, u8> = HashMap::new();
    for r in records {
        let e = state.entry(st(r, "workspace_id")).or_default();
        *e = (*e).max(level(r));
    }
    workspaces
        .iter()
        .filter(|w| match &me.ws {
            Some(own) => !own.eq_ignore_ascii_case(st(w, "id")),
            None => canon(Path::new(st(w, "cwd"))) != Path::new(&me.top),
        })
        .filter_map(|w| {
            let state = match state.get(st(w, "id"))? {
                0 => return None,
                1 => "asleep",
                2 => "idle",
                3 => "working",
                _ => "waiting",
            };
            let title = Some(clean(st(w, "title"))).filter(|t| !t.is_empty()).unwrap_or_else(|| clean(st(w, "id")));
            let cwd = clean(st(w, "cwd"));
            let place = clean(&repo_name(Path::new(st(w, "cwd"))));
            Some(Sess {
                id: st(w, "id").into(),
                text: match state {
                    "asleep" => format!("The session in workspace {title} ({cwd}) is asleep, so it cannot be asked"),
                    _ => format!("The session in workspace {title} ({cwd}): find it with ListAgents and ask it with SendMessage."),
                },
                // Most are named for their worktree: said once.
                place: match place.split_once(" · ") {
                    Some((repo, tree)) if tree.eq_ignore_ascii_case(&title.replace(' ', "-")) => repo.into(),
                    _ => place,
                },
                state,
                title,
                ..Sess::default()
            })
        })
        .collect()
}

/// The open ones with their panes' transcripts' last words and times, and
/// the past ones without those panes' sessions and the asking chat's own: an
/// open session is one row.
pub fn joined(mut open: Vec<Sess>, records: &[Value], past: &[Sess], me: &Me) -> (Vec<Sess>, Vec<Sess>) {
    let by: HashMap<&str, &Sess> = past.iter().map(|p| (p.id.as_str(), p)).collect();
    let mut live: HashSet<&str> = HashSet::from([me.session.as_str()]);
    for r in records.iter().filter(|r| st(r, "agent_lifecycle") != "ended") {
        let sid = st(r, "session_id");
        // Another pane's beside this chat has no row above, so it stays below.
        let Some(o) = open.iter_mut().find(|o| o.id == st(r, "workspace_id")) else { continue };
        live.insert(sid);
        let Some(p) = by.get(sid) else { continue };
        if p.at >= o.at {
            o.at = p.at;
            o.said = p.said.clone();
            o.path = p.path.clone();
        }
        o.words = format!("{} {} {}", o.words, p.title, p.words);
    }
    for o in open.iter_mut().filter(|o| o.state == "asleep") {
        o.text += &if o.path.is_empty() { ".".into() } else { format!(": {}", transcript(&o.path)) };
    }
    let rest = past.iter().filter(|p| !live.contains(p.id.as_str())).cloned().collect();
    (open, rest)
}

fn ref_of(s: &Sess) -> Value {
    json!({"kind": "session", "id": s.id, "title": s.title, "detail": s.place, "text": s.text, "state": s.state, "at": s.at, "said": s.said})
}

fn past_now() -> Arc<Vec<Sess>> {
    type Kept = (Option<(Instant, Arc<Vec<Sess>>)>, bool);
    static KEPT: Mutex<Kept> = Mutex::new((None, false));
    let read = || Arc::new(past(&crew_core::workspaces::build_index(false).0));
    let mut k = KEPT.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((at, list)) = k.0.clone() {
        if at.elapsed() < PAST_FRESH {
            return list;
        }
        if at.elapsed() < PAST_STALE {
            if !k.1 {
                k.1 = true;
                std::thread::spawn(move || {
                    let new = std::panic::catch_unwind(read).ok();
                    let mut k = KEPT.lock().unwrap_or_else(|p| p.into_inner());
                    k.1 = false;
                    if let Some(new) = new {
                        k.0 = Some((Instant::now(), new));
                    }
                });
            }
            return list;
        }
    }
    let new = read();
    k.0 = Some((Instant::now(), new.clone()));
    new
}

type Open = (Vec<Value>, Vec<Value>);

fn open_now() -> Arc<Open> {
    static KEPT: Mutex<Option<(Instant, Arc<Open>)>> = Mutex::new(None);
    let mut k = KEPT.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((_, v)) = k.as_ref().filter(|(at, _)| at.elapsed() < OPEN_FRESH) {
        return v.clone();
    }
    let ws = crew_core::workspaces::live_workspaces().unwrap_or_default().iter().map(|w| w.json()).collect();
    let v = Arc::new((ws, crew_core::workspaces::agent_sessions().unwrap_or_default()));
    *k = Some((Instant::now(), v.clone()));
    v
}

/// Who asks: the chat in pane `pane`, whose checkout is `top`.
fn me(pane: &str, top: String) -> Me {
    use crew_core::backend::Backend;
    let rows = crew_core::workspaces::tmux().panes(None).unwrap_or_default();
    Me {
        ws: rows.into_iter().find(|p| p.id.eq_ignore_ascii_case(pane)).map(|p| p.workspace),
        session: crew_core::status::read(&crew_core::status::pane_dir(), pane).map(|p| p.session).unwrap_or_default(),
        top,
    }
}

/// The sessions `q` finds from the chat in `cwd`, pane `pane`: {open, past, total}, each
/// one an @ menu entry (chat_refs) with its state, when it last changed and
/// the end of Claude's last reply.
#[seamux_ipc::command]
pub async fn chat_sessions(cwd: String, pane: String, q: String) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let dir = canon(Path::new(&cwd));
        let top = crew_core::githead::toplevel(&dir).unwrap_or(dir);
        let (now, before) = std::thread::scope(|s| {
            let now = s.spawn(open_now);
            let before = past_now();
            (now.join().unwrap_or_default(), before)
        });
        let me = me(&pane, top.to_string_lossy().into_owned());
        let (o, p) = joined(open(&now.0, &now.1, &me), &now.1, &before, &me);
        let q = cut(q.trim(), 200);
        let (o, n) = search(&o, &q, PAST_MAX);
        let (p, m) = search(&p, &q, PAST_MAX);
        Ok(json!({"open": o.iter().map(ref_of).collect::<Vec<_>>(), "past": p.iter().map(ref_of).collect::<Vec<_>>(), "total": n + m}))
    })
    .await
    .map_err(|e| format!("the search did not finish: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "4d1720f1-de6f-498e-b58e-cc8b66b09027";
    const B: &str = "5a825732-7355-47e5-bb54-7ce18a6b7eb3";

    fn row(id: &str, title: &str, prompt: &str, cwd: &str, mtime: f64) -> Value {
        json!({"id": id, "path": format!("/h/.claude/projects/x/{id}.jsonl"), "cwd": cwd, "branch": "dev/coupons", "title": title, "prompt": prompt, "last": "ship it", "said": "Done.", "mtime": mtime})
    }

    #[test]
    fn past_sessions_are_the_persons_and_named_by_title_or_prompt() {
        let p = past(&[
            row(A, "Stack coupons", "p", "/c/shop.worktrees/coupons", 2.0),
            row(B, "", "<command-name>/deep-plan</command-name><command-args>refund `export`</command-args>", "/c/shop", 1.0),
            row(A, "A test's", "p", "/private/var/folders/x/T/y", 3.0),
            row("not-an-id", "x", "p", "/c/shop", 3.0),
            json!({"id": A, "path": "/x", "cwd": "/c/shop", "title": "", "prompt": ""}),
        ]);
        assert_eq!(p.iter().map(|s| (s.title.as_str(), s.place.as_str(), s.at)).collect::<Vec<_>>(), [("Stack coupons", "shop · coupons", 2000), ("/deep-plan refund export", "shop", 1000)]);
        assert!(p[0].text.contains(&format!("`/h/.claude/projects/x/{A}.jsonl`")), "{}", p[0].text);
    }

    #[test]
    fn a_title_beats_a_prompt_and_then_the_newest_leads() {
        let s = |title: &str, words: &str, at: u64| Sess { title: title.into(), words: words.into(), at, ..Sess::default() };
        let all = [s("Refunds", "about coupon codes", 9), s("Fix the coupon field", "", 1), s("Coupon launch", "", 2), s("Old coupon", "", 5)];
        let (h, n) = search(&all, "Coupon", 3);
        assert_eq!((h.iter().map(|x| x.title.as_str()).collect::<Vec<_>>(), n), (vec!["Coupon launch", "Old coupon", "Fix the coupon field"], 4));
        assert_eq!(search(&all, "field fix", 9).1, 1, "words in any order");
        assert_eq!(search(&all, "", 9).0[0].title, "Refunds", "nothing typed: the newest");
        assert_eq!(search(&all, "zzz", 9).1, 0);
    }

    #[test]
    fn an_open_session_is_one_row_with_its_state_and_last_words() {
        let ws = [json!({"id": "W1", "title": "coupons-ui", "cwd": "/c/shop.worktrees/coupons-ui"}), json!({"id": "W2", "title": "", "cwd": "/c/me"}), json!({"id": "W3", "title": "bare", "cwd": "/c/z"})];
        let recs = [
            json!({"workspace_id": "W1", "session_id": A, "agent_lifecycle": "running"}),
            json!({"workspace_id": "W1", "session_id": "", "agent_lifecycle": "needsInput"}),
            json!({"workspace_id": "W3", "session_id": B, "agent_lifecycle": "ended"}),
        ];
        let p = past(&[row(A, "Stack coupons", "p", "/c/shop.worktrees/ui", 2.0), row(B, "Gone", "p", "/c/z", 1.0)]);
        let me = Me { top: "/c/me".into(), ..Me::default() };
        let (o, rest) = joined(open(&ws, &recs, &me), &recs, &p, &me);
        assert_eq!(o.iter().map(|s| (s.title.as_str(), s.state, s.at, s.said.as_str())).collect::<Vec<_>>(), [("coupons-ui", "waiting", 2000, "Done.")]);
        assert_eq!(o[0].place, "shop", "its worktree's name is its title");
        assert_eq!(rest.iter().map(|s| s.title.as_str()).collect::<Vec<_>>(), ["Gone"], "an ended one is past, and its workspace is not open");
        assert_eq!(search(&o, "stack", 9).1, 1, "found by what it was asked too");
    }

    #[test]
    fn a_workspace_on_the_same_checkout_is_another_one() {
        let ws = [json!({"id": "W1", "title": "mine", "cwd": "/c/shop"}), json!({"id": "W2", "title": "beside", "cwd": "/c/shop"})];
        let rec = |w: &str, s: &str| json!({"workspace_id": w, "session_id": s, "agent_lifecycle": "idle"});
        const C: &str = "6b936843-8466-48f6-8c65-df9297c8fec4";
        let recs = [rec("W1", A), rec("W2", B), rec("W1", C)];
        let p = past(&[row(A, "This chat", "p", "/c/shop", 3.0), row(B, "Theirs", "p", "/c/shop", 2.0), row(C, "The next pane", "p", "/c/shop", 1.0)]);
        let me = Me { ws: Some("w1".into()), session: A.into(), top: "/c/shop".into() };
        let (o, rest) = joined(open(&ws, &recs, &me), &recs, &p, &me);
        assert_eq!(o.iter().map(|s| s.title.as_str()).collect::<Vec<_>>(), ["beside"]);
        assert_eq!(rest.iter().map(|s| s.title.as_str()).collect::<Vec<_>>(), ["The next pane"], "never this chat's own");
    }

    #[test]
    fn a_chat_asleep_is_read_not_asked() {
        let ws = [json!({"id": "W1", "title": "coupons", "cwd": "/c/shop"}), json!({"id": "W2", "title": "both", "cwd": "/c/shop"}), json!({"id": "W3", "title": "unread", "cwd": "/c/shop"})];
        let rec = |w: &str, s: &str, asleep: bool| json!({"workspace_id": w, "session_id": s, "agent_lifecycle": "idle", "asleep": asleep});
        let recs = [rec("W1", A, true), rec("W2", B, false), rec("W2", "", true), rec("W3", "", true)];
        let p = past(&[row(A, "Stack coupons", "p", "/c/shop", 2.0), row(B, "x", "p", "/c/shop", 1.0)]);
        let me = Me { ws: Some("W9".into()), ..Me::default() };
        let (o, _) = joined(open(&ws, &recs, &me), &recs, &p, &me);
        assert_eq!(o.iter().map(|s| s.state).collect::<Vec<_>>(), ["asleep", "idle", "asleep"], "one awake can be asked");
        assert!(o[0].text.contains(&format!("cannot be asked: its transcript is `/h/.claude/projects/x/{A}.jsonl`")) && !o[0].text.contains("SendMessage"), "{}", o[0].text);
        assert!(o[1].text.contains("SendMessage"), "{}", o[1].text);
        assert!(o[2].text.ends_with("cannot be asked."), "{}", o[2].text);
    }

    #[test]
    fn a_long_reply_keeps_its_end() {
        assert_eq!(end_of("one two three", 7), "…three");
        assert_eq!(end_of(" short ", 7), "short");
    }
}
