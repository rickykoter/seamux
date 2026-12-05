//! A Claude session's transcript as rows for a guest's history view (plan
//! share-guest-transcript). Claude Code runs on the terminal's alternate
//! screen, where tmux keeps no history, and scrolls its own view for every
//! client at once; the transcript is the record a guest can scroll alone.
//!
//! What a guest sees is about what Claude Code shows: each prompt, each
//! reply in full, each tool call as its name and a short summary of its
//! input, and each tool result's first RESULT_LINES lines with a count of
//! the rest. Thinking, sub-agent (sidechain) turns, meta entries and the
//! transcript's bookkeeping records are left out, and an entry this reader
//! does not know is skipped, never an error. Every control character in
//! the transcript's text is dropped before the rows get their own colours,
//! so nothing in a transcript can drive the guest's terminal.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::Value;

/// How many lines of each tool result a guest sees.
pub const RESULT_LINES: usize = 4;
/// How much of the end of a transcript is read: enough for thousands of rows.
pub const TAIL_BYTES: u64 = 4 << 20;
/// How long a tool call's summary may be.
const SUMMARY: usize = 80;

const DIM: &str = "\x1b[2m";
const BOLD: &str = "\x1b[1m";
const RED: &str = "\x1b[31m";
const ACCENT: &str = "\x1b[36m";
const OFF: &str = "\x1b[0m";

/// The last `n` rows of the transcript at `path`, from its last TAIL_BYTES.
/// Entries are rendered from the end back, only until there are enough.
pub fn rows(path: &Path, n: usize) -> Vec<String> {
    last_rows(&tail(path, TAIL_BYTES), n)
}

/// The end of a file from a line start, or "" when it can't be read. Like
/// crew-core's bgshells::tail, but it keeps the bytes as they are (that one
/// strips terminal escapes for a shell's output) and keeps the first line
/// when the cut falls right after a newline.
fn tail(path: &Path, max: u64) -> String {
    let Ok(mut f) = std::fs::File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(max);
    // Read one byte before the cut, to see whether it falls on a line start.
    let start = from.saturating_sub(1);
    if f.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    if from == 0 {
        return String::from_utf8_lossy(&buf).into_owned();
    }
    let s = String::from_utf8_lossy(&buf);
    // From the first newline at or after the byte before the cut: a line
    // that starts exactly at the cut is whole and kept.
    s.split_once('\n').map(|(_, r)| r.to_string()).unwrap_or_default()
}

/// One entry's rows, and whether it is only tool results (drawn right under
/// the call, with no blank row between).
fn entry(v: &Value) -> (Vec<String>, bool) {
    let rows = entry_rows(v);
    let blocks = v["message"]["content"].as_array();
    let result_only = v["type"] == "user" && blocks.is_some_and(|b| !b.is_empty() && b.iter().all(|b| b["type"] == "tool_result"));
    (rows, result_only)
}

/// Rows for transcript JSONL text, a blank row between entries.
pub fn rows_of(jsonl: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in jsonl.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let (rows, result_only) = entry(&v);
        if rows.is_empty() {
            continue;
        }
        if !out.is_empty() && !result_only {
            out.push(String::new());
        }
        out.extend(rows);
    }
    out
}

/// The last `n` of rows_of(jsonl), rendering entries from the end back only
/// until there are enough: a guest's append asks for a few rows of a
/// transcript that may hold thousands.
pub fn last_rows(jsonl: &str, n: usize) -> Vec<String> {
    let mut groups: Vec<(Vec<String>, bool)> = Vec::new();
    let mut count = 0;
    for line in jsonl.lines().rev() {
        if count >= n + 1 {
            break;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let (rows, result_only) = entry(&v);
        if rows.is_empty() {
            continue;
        }
        // Its rows, and the blank row before it unless it is a tool result:
        // past n plus that blank, the rows built hold the last n.
        count += rows.len() + usize::from(!result_only);
        groups.push((rows, result_only));
    }
    groups.reverse();
    let mut out: Vec<String> = Vec::new();
    for (rows, result_only) in groups {
        if !out.is_empty() && !result_only {
            out.push(String::new());
        }
        out.extend(rows);
    }
    let from = out.len().saturating_sub(n);
    out.split_off(from)
}

fn entry_rows(v: &Value) -> Vec<String> {
    if v["isSidechain"].as_bool() == Some(true) || v["isMeta"].as_bool() == Some(true) {
        return Vec::new();
    }
    let content = &v["message"]["content"];
    match v["type"].as_str() {
        Some("user") => {
            if let Some(s) = content.as_str() {
                return prompt(s);
            }
            let mut out = Vec::new();
            for b in content.as_array().into_iter().flatten() {
                match b["type"].as_str() {
                    Some("text") => out.extend(prompt(b["text"].as_str().unwrap_or(""))),
                    Some("tool_result") => out.extend(result(b)),
                    _ => {}
                }
            }
            out
        }
        Some("assistant") => {
            let mut out = Vec::new();
            for b in content.as_array().into_iter().flatten() {
                match b["type"].as_str() {
                    Some("text") => out.extend(reply(b["text"].as_str().unwrap_or(""))),
                    Some("tool_use") => out.push(call(b)),
                    _ => {}
                }
            }
            out
        }
        _ => Vec::new(),
    }
}

/// Text with every control character gone (tabs as spaces), as lines.
fn clean_lines(s: &str) -> Vec<String> {
    s.lines()
        .map(|l| l.chars().filter_map(|c| if c == '\t' { Some(' ') } else if c.is_control() { None } else { Some(c) }).collect())
        .collect()
}

/// Text Claude Code puts in the user's turn that the person never typed:
/// slash-command records, command output, reminders.
fn not_typed(s: &str) -> bool {
    let t = s.trim_start();
    ["<command-", "<local-command", "<system-reminder>", "<bash-", "<user-memory"].iter().any(|p| t.starts_with(p))
}

fn prompt(s: &str) -> Vec<String> {
    if s.trim().is_empty() || not_typed(s) {
        return Vec::new();
    }
    clean_lines(s).into_iter().enumerate().map(|(i, l)| format!("{BOLD}{}{l}{OFF}", if i == 0 { "› " } else { "  " })).collect()
}

fn reply(s: &str) -> Vec<String> {
    if s.trim().is_empty() {
        return Vec::new();
    }
    clean_lines(s).into_iter().enumerate().map(|(i, l)| if i == 0 { format!("{ACCENT}●{OFF} {l}") } else { format!("  {l}") }).collect()
}

/// "● Name(summary)": the input field that says what the call does.
fn call(b: &Value) -> String {
    let name = clean_lines(b["name"].as_str().unwrap_or("tool")).join(" ");
    let input = &b["input"];
    let summary = ["command", "file_path", "pattern", "url", "query", "description", "prompt", "path"]
        .iter()
        .find_map(|k| input[*k].as_str())
        .map(|s| clean_lines(s).into_iter().next().unwrap_or_default())
        .unwrap_or_default();
    let summary: String = if summary.chars().count() > SUMMARY {
        summary.chars().take(SUMMARY - 1).collect::<String>() + "…"
    } else {
        summary
    };
    format!("{ACCENT}●{OFF} {BOLD}{name}{OFF}({summary})")
}

/// A tool result's first RESULT_LINES lines, then how many more there were.
fn result(b: &Value) -> Vec<String> {
    let text = match &b["content"] {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    };
    let lines = clean_lines(&text);
    let colour = if b["is_error"].as_bool() == Some(true) { RED } else { DIM };
    let mut out: Vec<String> = lines
        .iter()
        .take(RESULT_LINES)
        .enumerate()
        .map(|(i, l)| format!("{colour}{}{l}{OFF}", if i == 0 { "  ⎿  " } else { "     " }))
        .collect();
    if out.is_empty() {
        out.push(format!("{DIM}  ⎿  (no output){OFF}"));
    }
    if lines.len() > RESULT_LINES {
        out.push(format!("{DIM}     … {} more lines{OFF}", lines.len() - RESULT_LINES));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn plain(rows: &[String]) -> Vec<String> {
        rows.iter().map(|r| r.replace(DIM, "").replace(BOLD, "").replace(RED, "").replace(ACCENT, "").replace(OFF, "")).collect()
    }

    fn line(v: Value) -> String {
        v.to_string()
    }

    fn fixture() -> String {
        let long: String = (1..=900).map(|i| format!("file line {i}\n")).collect();
        [
            line(json!({"type": "user", "message": {"role": "user", "content": "Read the config and fix it"}})),
            line(json!({"type": "assistant", "message": {"content": [
                {"type": "thinking", "thinking": "secret reasoning"},
                {"type": "text", "text": "I'll read it first.\nThen fix it."},
                {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "/repo/config.toml"}}
            ]}})),
            line(json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": long}]}})),
            line(json!({"type": "assistant", "isSidechain": true, "message": {"content": [{"type": "text", "text": "sub-agent chatter"}]}})),
            line(json!({"type": "user", "isMeta": true, "message": {"content": "meta note"}})),
            line(json!({"type": "user", "message": {"content": "<command-name>/clear</command-name>"}})),
            line(json!({"type": "data-flow-records", "records": []})),
            "not json at all".into(),
            line(json!({"type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": "t2", "name": "Bash", "input": {"command": "cargo test --workspace && echo done\nsecond line", "description": "run tests"}}
            ]}})),
            line(json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t2", "is_error": true, "content": [{"type": "text", "text": "error: boom"}]}]}})),
            line(json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "Fixed \u{1b}]52;c;aGk=\u{7}it."}]}})),
        ]
        .join("\n")
    }

    #[test]
    fn prompts_replies_calls_and_cut_results_in_order() {
        let r = plain(&rows_of(&fixture()));
        let want = [
            "› Read the config and fix it",
            "",
            "● I'll read it first.",
            "  Then fix it.",
            "● Read(/repo/config.toml)",
            "  ⎿  file line 1",
            "     file line 2",
            "     file line 3",
            "     file line 4",
            "     … 896 more lines",
            "",
            "● Bash(cargo test --workspace && echo done)",
            "  ⎿  error: boom",
            "",
            "● Fixed ]52;c;aGk=it.",
        ];
        assert_eq!(r, want);
    }

    #[test]
    fn thinking_sidechains_meta_commands_and_bookkeeping_are_left_out() {
        let all = rows_of(&fixture()).join("\n");
        for gone in ["secret reasoning", "sub-agent chatter", "meta note", "/clear", "records", "not json"] {
            assert!(!all.contains(gone), "{gone}");
        }
    }

    #[test]
    fn no_control_character_from_the_transcript_reaches_a_row() {
        let rows = rows_of(&fixture());
        let ours = [DIM, BOLD, RED, ACCENT, OFF];
        for r in &rows {
            let mut s = r.clone();
            for o in ours {
                s = s.replace(o, "");
            }
            assert!(!s.chars().any(|c| c.is_control()), "{r:?}");
        }
    }

    #[test]
    fn a_long_summary_is_cut_and_an_empty_result_says_so() {
        let big = "x".repeat(200);
        let r = plain(&rows_of(&[
            line(json!({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Grep", "input": {"pattern": big}}]}})),
            line(json!({"type": "user", "message": {"content": [{"type": "tool_result", "content": ""}]}})),
        ].join("\n")));
        assert_eq!(r[0].chars().count(), "● Grep()".chars().count() + SUMMARY);
        assert!(r[0].ends_with("…)"));
        assert_eq!(r[1], "  ⎿  (no output)");
    }

    #[test]
    fn a_prompt_that_contains_the_result_mark_still_gets_its_blank_row() {
        let r = plain(&rows_of(&[
            line(json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "done"}]}})),
            line(json!({"type": "user", "message": {"content": "⎿  Read 40 lines, why?"}})),
        ].join("\n")));
        assert_eq!(r, ["● done", "", "› ⎿  Read 40 lines, why?"]);
    }

    #[test]
    fn the_last_rows_are_the_end_of_all_the_rows() {
        let f = fixture();
        let all = rows_of(&f);
        for n in 0..=all.len() + 2 {
            let want = &all[all.len().saturating_sub(n)..];
            assert_eq!(last_rows(&f, n), want, "n={n}");
        }
    }

    #[test]
    fn a_cut_right_after_a_newline_keeps_the_whole_next_line() {
        let dir = std::env::temp_dir().join(format!("seamux-transcript-cut-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let p = dir.join("t.jsonl");
        std::fs::write(&p, "first line\nsecond line\n").unwrap();
        // The cut falls exactly at the start of "second line".
        assert_eq!(tail(&p, "second line\n".len() as u64), "second line\n");
        // Inside "second line": the partial line goes.
        assert_eq!(tail(&p, 5), "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_tail_of_a_big_file_starts_at_a_line() {
        let dir = std::env::temp_dir().join(format!("seamux-transcript-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let p = dir.join("t.jsonl");
        let entry = line(json!({"type": "user", "message": {"content": "hello there"}}));
        std::fs::write(&p, std::iter::repeat_n(entry.as_str(), 2000).collect::<Vec<_>>().join("\n")).unwrap();
        let t = tail(&p, 1000);
        assert!(t.starts_with('{'), "{}", &t[..20]);
        assert!(rows_of(&t).iter().all(|r| r.is_empty() || r.contains("hello there")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
