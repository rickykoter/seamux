//! A resumed session's earlier turns, read from its transcript.
//!
//! `claude -p --resume <id>` takes the session up again but prints nothing
//! of what came before, so a chat opened on it (Switch to chat, a chat
//! brought back from History) would start blank. The relay reads the
//! session's transcript first and records its last turns as ordinary
//! events, between two `History` bounds, before claude's first line. Every
//! window then gets them in the replay, and a page that already holds the
//! feed (a chat whose relay restarted) skips what lies between the bounds.
//!
//! The transcript's own records are close to stream-json's but not the
//! same: an assistant message is written one block per record, all under
//! one message id, so the index comes from `apiBlockIndex` or a count per
//! message, not from the record's place in its content.

use super::model::{user, Body, TurnStatus};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// The most earlier turns a resumed chat shows; older ones stay in the
/// transcript (the bounds say how many were left out).
pub const TURNS_MAX: usize = 40;

/// The session id `argv` resumes (`--resume <id>` or `--resume=<id>`).
pub fn resumed_id(argv: &[String]) -> Option<String> {
    let mut it = argv.iter();
    while let Some(a) = it.next() {
        if a == "--resume" || a == "-r" {
            return it.next().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        }
        if let Some(id) = a.strip_prefix("--resume=") {
            return Some(id.trim().to_string()).filter(|s| !s.is_empty());
        }
    }
    None
}

/// Claude Code's projects folder: CLAUDE_CONFIG_DIR's, else ~/.claude's.
fn projects() -> Option<PathBuf> {
    let root = match std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => PathBuf::from(std::env::var_os("HOME")?).join(".claude"),
    };
    Some(root.join("projects"))
}

/// The folder name Claude Code keeps `cwd`'s transcripts under: every
/// character but a letter or digit becomes '-'.
fn project_dir(cwd: &Path) -> String {
    cwd.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Session `id`'s transcript under `projects`: `cwd`'s folder first, then
/// any project's (a session can move folders).
pub fn transcript_in(projects: &Path, cwd: Option<&Path>, id: &str) -> Option<PathBuf> {
    // A session id names a file: nothing that could leave the folder.
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    let name = format!("{id}.jsonl");
    if let Some(c) = cwd {
        let p = projects.join(project_dir(c)).join(&name);
        if p.is_file() {
            return Some(p);
        }
    }
    std::fs::read_dir(projects).ok()?.flatten().map(|d| d.path().join(&name)).find(|p| p.is_file())
}

/// The events a chat resuming `argv`'s session starts with, read from its
/// transcript: empty for a new session, or one with no transcript here.
pub fn for_argv(argv: &[String], cwd: Option<&Path>) -> Vec<Body> {
    projects().map(|p| for_argv_in(&p, argv, cwd)).unwrap_or_default()
}

/// Whether session `id` has a transcript to resume from.
pub fn on_disk(id: &str, cwd: Option<&Path>) -> bool {
    projects().is_some_and(|p| transcript_in(&p, cwd, id).is_some())
}

/// `for_argv`, with the transcripts under `projects`.
pub fn for_argv_in(projects: &Path, argv: &[String], cwd: Option<&Path>) -> Vec<Body> {
    let Some(id) = resumed_id(argv) else { return Vec::new() };
    let Some(path) = transcript_in(projects, cwd, &id) else { return Vec::new() };
    let Some((text, cut)) = tail(&path, READ_MAX) else { return Vec::new() };
    bodies_of(&id, text.lines(), TURNS_MAX, cut)
}

/// The most bytes of a transcript read, from its end: a long session's file
/// runs to tens of MB, and only its last turns are shown.
pub const READ_MAX: u64 = 16 * 1024 * 1024;

/// The last `max` bytes of `path`, from the first whole line in them, and
/// whether the file went further back.
fn tail(path: &Path, max: u64) -> Option<(String, bool)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let from = len.saturating_sub(max);
    f.seek(SeekFrom::Start(from)).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    // Cut mid-file: the first line is a piece of one.
    Some(if from > 0 { (text.split_once('\n').map(|x| x.1.to_string()).unwrap_or_default(), true) } else { (text, false) })
}

/// One turn: the person's prompt and what came of it.
type Turn = Vec<Body>;

/// The events for a transcript's lines: at most `keep` turns, the last
/// ones, between History bounds, each turn closed with a TurnEnd. Nothing
/// when the transcript holds no turn.
pub fn bodies<'a>(session: &str, lines: impl Iterator<Item = &'a str>, keep: usize) -> Vec<Body> {
    bodies_of(session, lines, keep, false)
}

/// `bodies`, for lines that may start partway through the transcript
/// (`cut`): the first turn may then be a piece of one (a tool result with no
/// call), so it is dropped, and how many older turns there are is unknown.
pub fn bodies_of<'a>(session: &str, lines: impl Iterator<Item = &'a str>, keep: usize, cut: bool) -> Vec<Body> {
    let mut turns: Vec<Turn> = Vec::new();
    // Before the first prompt (a resumed fork's tail): its own turn.
    let mut cur: Option<Turn> = None;
    // The next index for each assistant message's blocks.
    let mut blocks: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
    let mut sent = 0u64;
    for line in lines {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { continue };
        // A subagent's records are its own transcript's business.
        if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        match v.get("type").and_then(Value::as_str) {
            Some("user") => {
                // The size of an image just read: the page puts it on the call.
                if let Some(note) = v.pointer("/message/content").and_then(Value::as_str).filter(|t| t.starts_with("[Image: original ")) {
                    if v.get("isMeta").and_then(Value::as_bool) == Some(true) {
                        cur.get_or_insert_with(Vec::new).push(Body::Note { text: note.to_string(), parent: None });
                        continue;
                    }
                }
                if v.get("isMeta").and_then(Value::as_bool) == Some(true) || v.get("isCompactSummary").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                match prompt(&v) {
                    Prompt::Sent(text) => {
                        if let Some(t) = cur.take() {
                            turns.push(t);
                        }
                        sent += 1;
                        cur = Some(vec![Body::Sent { id: format!("h{sent}"), text, sender: None, images: vec![], steer: false }]);
                    }
                    Prompt::Note(text) => cur.get_or_insert_with(Vec::new).push(Body::Note { text, parent: None }),
                    Prompt::Results => cur.get_or_insert_with(Vec::new).extend(user(&v, None)),
                    Prompt::Skip => {}
                }
            }
            Some("assistant") => {
                let Some(m) = v.get("message") else { continue };
                if m.get("model").and_then(Value::as_str) == Some("<synthetic>") {
                    continue;
                }
                let id = m.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
                let t = cur.get_or_insert_with(Vec::new);
                for b in m.get("content").and_then(Value::as_array).into_iter().flatten() {
                    let next = blocks.entry(id.clone()).or_insert(0);
                    let index = v.get("apiBlockIndex").and_then(Value::as_u64).unwrap_or(*next);
                    *next = index + 1;
                    let text = |k: &str| b.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
                    match b.get("type").and_then(Value::as_str) {
                        Some("text") => t.push(Body::Text { message_id: id.clone(), index, text: text("text"), parent: None }),
                        Some("thinking") => t.push(Body::Thinking { message_id: id.clone(), index, text: text("thinking"), parent: None }),
                        Some("tool_use") => t.push(Body::ToolCall {
                            id: text("id"),
                            name: text("name"),
                            input: b.get("input").cloned().unwrap_or(Value::Null),
                            message_id: id.clone(),
                            parent: None,
                        }),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(t) = cur.take() {
        turns.push(t);
    }
    turns.retain(|t| !t.is_empty());
    if cut && !turns.is_empty() {
        turns.remove(0);
    }
    if turns.is_empty() {
        return Vec::new();
    }
    let earlier = turns.len().saturating_sub(keep);
    let kept: Vec<Turn> = turns.into_iter().skip(earlier).collect();
    let bound = |phase: &str| Body::History { phase: phase.into(), session_id: session.into(), turns: kept.len() as u64, earlier: earlier as u64, partial: cut };
    let mut out = vec![bound("start")];
    for t in &kept {
        out.extend(t.iter().cloned());
        out.push(Body::TurnEnd { status: TurnStatus::Completed, reason: "history".into(), result: None, duration_ms: 0, num_turns: 0, api_error_status: None });
    }
    out.push(bound("end"));
    out
}

/// What a transcript's user record is in the chat.
enum Prompt {
    /// The person's prompt (a slash command as `/name args`, a shell
    /// escape as `!cmd`).
    Sent(String),
    /// A line from Claude Code itself (a command's output, an interruption).
    Note(String),
    /// Tool results: the parser's `user` draws them.
    Results,
    Skip,
}

/// The text between `<tag>` and `</tag>` in `s`, trimmed.
fn tagged<'a>(s: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let a = s.find(&open)? + open.len();
    let b = s[a..].find(&close)? + a;
    Some(s[a..b].trim())
}

fn prompt(v: &Value) -> Prompt {
    let content = v.pointer("/message/content");
    let text = match content {
        Some(Value::String(t)) => t.clone(),
        Some(Value::Array(blocks)) => {
            if blocks.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")) {
                return Prompt::Results;
            }
            let texts: Vec<&str> = blocks.iter().filter_map(|b| (b.get("type").and_then(Value::as_str) == Some("text")).then(|| b.get("text").and_then(Value::as_str)).flatten()).collect();
            let images = blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("image")).count();
            let mut t = texts.join("\n");
            if images > 0 {
                let said = if images == 1 { "(1 image)".to_string() } else { format!("({images} images)") };
                t = if t.is_empty() { said } else { format!("{t}\n{said}") };
            }
            t
        }
        _ => return Prompt::Skip,
    };
    let t = text.trim();
    if t.is_empty() {
        return Prompt::Skip;
    }
    if let Some(name) = tagged(t, "command-name") {
        let args = tagged(t, "command-args").unwrap_or("");
        let name = if name.starts_with('/') { name.to_string() } else { format!("/{name}") };
        return Prompt::Sent(if args.is_empty() { name } else { format!("{name} {args}") });
    }
    if let Some(cmd) = tagged(t, "bash-input") {
        return Prompt::Sent(format!("!{cmd}"));
    }
    for tag in ["local-command-stdout", "bash-stdout"] {
        if let Some(out) = tagged(t, tag) {
            return if out.is_empty() { Prompt::Skip } else { Prompt::Note(out.to_string()) };
        }
    }
    if t.starts_with("<local-command-caveat>") || t.starts_with("<bash-stderr>") || t.starts_with("<system-reminder>") {
        return Prompt::Skip;
    }
    if t.starts_with("[Request interrupted") {
        return Prompt::Note(t.to_string());
    }
    Prompt::Sent(t.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn lines(v: &[Value]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    fn run(v: &[Value], keep: usize) -> Vec<Body> {
        let l = lines(v);
        bodies("s1", l.iter().map(String::as_str), keep)
    }

    fn kinds(b: &[Body]) -> Vec<String> {
        b.iter().map(|x| serde_json::to_value(x).unwrap()["kind"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn a_transcript_becomes_turns_between_history_bounds() {
        let t = [
            json!({"type": "permission-mode", "permissionMode": "auto"}),
            json!({"type": "user", "message": {"role": "user", "content": "fix the bug"}}),
            json!({"type": "assistant", "apiBlockIndex": 0, "message": {"id": "m1", "content": [{"type": "thinking", "thinking": "hmm"}]}}),
            json!({"type": "assistant", "apiBlockIndex": 1, "message": {"id": "m1", "content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}]}}),
            json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "a.rs"}]}}),
            json!({"type": "assistant", "message": {"id": "m2", "content": [{"type": "text", "text": "Fixed."}]}}),
            json!({"type": "user", "isMeta": true, "message": {"content": [{"type": "text", "text": "meta"}]}}),
            json!({"type": "user", "message": {"content": "<command-name>/review</command-name>\n<command-args>main</command-args>"}}),
            json!({"type": "user", "message": {"content": "<local-command-stdout>done</local-command-stdout>"}}),
            json!({"type": "assistant", "isSidechain": true, "message": {"id": "sub", "content": [{"type": "text", "text": "sub"}]}}),
            json!({"type": "assistant", "message": {"id": "x", "model": "<synthetic>", "content": [{"type": "text", "text": "No response requested."}]}}),
        ];
        let b = run(&t, 40);
        assert_eq!(
            kinds(&b),
            ["history", "sent", "thinking", "tool_call", "tool_result", "text", "turn_end", "sent", "note", "turn_end", "history"],
        );
        match &b[0] {
            Body::History { phase, turns, earlier, session_id, .. } => {
                assert_eq!((phase.as_str(), *turns, *earlier, session_id.as_str()), ("start", 2, 0, "s1"));
            }
            x => panic!("{x:?}"),
        }
        assert!(matches!(&b[1], Body::Sent { text, .. } if text == "fix the bug"));
        assert!(matches!(&b[3], Body::ToolCall { name, .. } if name == "Bash"));
        assert!(matches!(&b[7], Body::Sent { text, .. } if text == "/review main"));
    }

    #[test]
    fn an_images_size_is_kept_and_its_source_is_not() {
        let size = "[Image: original 1360x6711, displayed at 522x2576. Multiply coordinates by 2.61 to map to original image.]";
        let t = [
            json!({"type": "user", "message": {"content": "look"}}),
            json!({"type": "user", "isMeta": true, "message": {"content": [{"type": "text", "text": "[Image: source: /tmp/a.png]"}]}}),
            json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "image"}]}]}}),
            json!({"type": "user", "isMeta": true, "message": {"content": size}}),
        ];
        let b = run(&t, 40);
        assert_eq!(kinds(&b), ["history", "sent", "tool_result", "note", "turn_end", "history"]);
        assert!(matches!(&b[3], Body::Note { text, .. } if text == size));
    }

    #[test]
    fn blocks_of_one_message_keep_their_own_index() {
        let t = [
            json!({"type": "user", "message": {"content": "go"}}),
            json!({"type": "assistant", "message": {"id": "m", "content": [{"type": "thinking", "thinking": "a"}]}}),
            json!({"type": "assistant", "message": {"id": "m", "content": [{"type": "text", "text": "b"}]}}),
        ];
        let b = run(&t, 40);
        let idx: Vec<u64> = b.iter().filter_map(|x| match x {
            Body::Thinking { index, .. } | Body::Text { index, .. } => Some(*index),
            _ => None,
        }).collect();
        assert_eq!(idx, [0, 1]);
    }

    #[test]
    fn only_the_last_turns_are_kept_and_the_bound_counts_the_rest() {
        let t: Vec<Value> = (0..5).map(|i| json!({"type": "user", "message": {"content": format!("p{i}")}})).collect();
        let b = run(&t, 2);
        assert!(matches!(&b[0], Body::History { turns: 2, earlier: 3, .. }));
        assert!(matches!(&b[1], Body::Sent { text, .. } if text == "p3"));
        assert!(run(&[json!({"type": "mode"})], 2).is_empty(), "no turn, no bounds");
    }

    #[test]
    fn the_resumed_id_and_its_transcript_are_found() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(resumed_id(&a(&["claude", "-p", "--resume", "abc-1"])).as_deref(), Some("abc-1"));
        assert_eq!(resumed_id(&a(&["claude", "--resume=abc"])).as_deref(), Some("abc"));
        assert_eq!(resumed_id(&a(&["claude", "-p"])), None);
        let root = std::env::temp_dir().join(format!("chat-history-{}-{}", std::process::id(), "t"));
        let _ = std::fs::remove_dir_all(&root);
        struct D(PathBuf);
        impl D {
            fn path(&self) -> &Path {
                &self.0
            }
        }
        impl Drop for D {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let d = D(root);
        let other = d.path().join("-elsewhere");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("abc-1.jsonl"), "").unwrap();
        assert_eq!(transcript_in(d.path(), Some(Path::new("/w/x")), "abc-1"), Some(other.join("abc-1.jsonl")));
        let mine = d.path().join("-w-x");
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::write(mine.join("abc-1.jsonl"), "").unwrap();
        assert_eq!(transcript_in(d.path(), Some(Path::new("/w/x")), "abc-1"), Some(mine.join("abc-1.jsonl")));
        assert_eq!(transcript_in(d.path(), None, "../etc"), None);
        // The whole way: argv to events, from the file.
        let rec = |c: &str| json!({"type": "user", "message": {"content": c}}).to_string();
        std::fs::write(mine.join("abc-1.jsonl"), format!("{}\n{}\n", rec("one"), rec("two"))).unwrap();
        let b = for_argv_in(d.path(), &a(&["claude", "--resume", "abc-1"]), Some(Path::new("/w/x")));
        assert!(matches!(&b[0], Body::History { turns: 2, .. }), "{b:?}");
        assert!(for_argv_in(d.path(), &a(&["claude", "-p"]), Some(Path::new("/w/x"))).is_empty());
        // Only a tail is read: the line cut in two is dropped, not misread.
        let (t, cut) = tail(&mine.join("abc-1.jsonl"), (rec("two").len() + 5) as u64).unwrap();
        assert_eq!((t.trim(), cut), (rec("two").as_str(), true));
        // A cut read drops its first turn, which may be a piece of one, and
        // says older turns exist without counting them.
        let l = [rec("one"), rec("two"), rec("three")];
        let b = bodies_of("s", l.iter().map(String::as_str), 40, true);
        assert!(matches!(&b[0], Body::History { turns: 2, partial: true, .. }), "{b:?}");
        assert!(matches!(&b[1], Body::Sent { text, .. } if text == "two"));
    }
}
