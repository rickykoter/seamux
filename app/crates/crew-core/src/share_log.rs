//! A shared pane's prompt log (plan multiplayer-prompts): who sent which
//! prompt, when, and what became of it. The share server appends one JSON
//! line per event to a file of its own per share, in crew's state folder;
//! crew's UserPromptSubmit hook reads the newest file for its pane to tell a
//! guest's prompt from a host who typed "[Sam] ..." by hand.
//!
//! The file is share-prompts-<pane>-<start ms>.jsonl. A line is
//! {at, id, guest, name, text, event, via?, why?}: `event` is queued, held,
//! sent, dropped or failed; `via` says how a sent prompt went (paste or
//! channel); `why` says why one was held, dropped or failed.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// One event in a prompt's life.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    /// When, in ms since the epoch.
    pub at: u64,
    /// The prompt's id, unique within its share.
    pub id: u64,
    /// The guest's id in the share server.
    pub guest: u64,
    /// The name the guest typed when they knocked.
    pub name: String,
    pub text: String,
    pub event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

const PREFIX: &str = "share-prompts-";

/// A pane key safe in a file name: letters, digits and dashes only.
fn safe(key: &str) -> String {
    key.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(80).collect()
}

/// The log file for a share of `pane` that started at `start_ms`.
pub fn file_for(dir: &Path, pane: &str, start_ms: u64) -> PathBuf {
    dir.join(format!("{PREFIX}{}-{start_ms}.jsonl", safe(pane)))
}

/// Append one entry as a line. The folder is made if it is missing.
pub fn append(path: &Path, e: &Entry) -> std::io::Result<()> {
    if let Some(d) = path.parent() {
        fs::create_dir_all(d)?;
    }
    let mut line = serde_json::to_string(e).map_err(std::io::Error::other)?;
    line.push('\n');
    // One write per line, opened for append: a reader never sees half a line
    // from this writer, and nothing else writes the file.
    OpenOptions::new().create(true).append(true).open(path)?.write_all(line.as_bytes())
}

/// Every entry in `path`, skipping any line that does not parse.
pub fn read(path: &Path) -> Vec<Entry> {
    fs::read_to_string(path).map(|t| t.lines().filter_map(|l| serde_json::from_str(l).ok()).collect()).unwrap_or_default()
}

/// The newest log file for `pane`, by its start time.
pub fn newest(dir: &Path, pane: &str) -> Option<PathBuf> {
    let head = format!("{PREFIX}{}-", safe(pane));
    fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let start: u64 = name.strip_prefix(&head)?.strip_suffix(".jsonl")?.parse().ok()?;
            Some((start, e.path()))
        })
        .max_by_key(|(start, _)| *start)
        .map(|(_, p)| p)
}

/// The text a pasted prompt carries: the sender's name in brackets, then
/// the prompt. A name with a bracket or a line break in it is cleaned first,
/// so the label always ends at the first "] ".
pub fn labeled(name: &str, text: &str) -> String {
    let clean: String = name.chars().filter(|c| !matches!(c, '[' | ']') && !c.is_control()).collect();
    let clean = clean.trim();
    format!("[{}] {}", if clean.is_empty() { "guest" } else { clean }, text)
}

/// How long after a prompt was sent the hook still takes it as that send.
pub const MATCH_WINDOW_MS: u64 = 30_000;

/// The guest who sent `prompt`, as the UserPromptSubmit hook sees it, or
/// None: the newest log for `pane` must hold a "sending" or "sent" entry
/// (the first is written before the paste, so a hook that runs at once
/// finds it) whose labeled
/// text is the prompt, sent at most MATCH_WINDOW_MS before `now`. A prompt
/// the host typed as "[Sam] ..." by hand matches nothing.
pub fn sender_of(dir: &Path, pane: &str, prompt: &str, now: u64) -> Option<Entry> {
    let prompt = prompt.trim();
    if !prompt.starts_with('[') || pane.is_empty() {
        return None;
    }
    read(&newest(dir, pane)?)
        .into_iter()
        .rev()
        .filter(|e| (e.event == "sent" || e.event == "sending") && e.at <= now + 1_000 && now.saturating_sub(e.at) <= MATCH_WINDOW_MS)
        .find(|e| labeled(&e.name, &e.text).trim() == prompt)
}

/// The context line the hook adds for a prompt `e` matched.
pub fn context_for(e: &Entry, now: u64) -> String {
    let name: String = e.name.chars().filter(|c| !c.is_control()).collect();
    format!(
        "This prompt was sent by a guest of the shared session, not by the host at the terminal: they joined the share as \"{}\" (a name they chose) with read-write access, and the share sent it {}s ago. The [{}] label was checked against the share's prompt log.",
        name.trim(),
        now.saturating_sub(e.at) / 1000,
        name.trim()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("share-log-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn entries_round_trip_and_bad_lines_are_skipped() {
        let d = tmp("rt");
        let p = file_for(&d, "ABC-123", 5);
        let e = Entry { at: 1, id: 2, guest: 3, name: "Sam".into(), text: "fix\nthe header".into(), event: "queued".into(), ..Default::default() };
        append(&p, &e).unwrap();
        fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(b"not json\n").unwrap();
        let sent = Entry { event: "sent".into(), via: Some("paste".into()), ..e.clone() };
        append(&p, &sent).unwrap();
        assert_eq!(read(&p), vec![e, sent]);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn only_a_recent_logged_send_names_the_sender() {
        let d = tmp("sender");
        let p = file_for(&d, "P1", 100);
        let sent = |text: &str, at: u64| Entry { at, id: 1, guest: 2, name: "Sam".into(), text: text.into(), event: "sent".into(), via: Some("paste".into()), ..Default::default() };
        append(&p, &Entry { event: "queued".into(), ..sent("queued only", 10_000) }).unwrap();
        append(&p, &sent("fix the header", 10_000)).unwrap();
        append(&p, &sent("two\nlines", 10_000)).unwrap();
        let hit = sender_of(&d, "P1", "[Sam] fix the header\n", 12_000).expect("a logged send matches");
        assert_eq!(hit.name, "Sam");
        assert!(context_for(&hit, 12_000).contains("\"Sam\"") && context_for(&hit, 12_000).contains("2s ago"));
        assert!(sender_of(&d, "P1", "[Sam] two\nlines", 12_000).is_some(), "a multi-line prompt");
        assert!(sender_of(&d, "P1", "[Sam] something else", 12_000).is_none(), "the host typed [Sam] by hand");
        assert!(sender_of(&d, "P1", "[Sam] queued only", 12_000).is_none(), "not sent yet");
        append(&p, &Entry { event: "sending".into(), via: None, ..sent("on its way", 11_000) }).unwrap();
        assert!(sender_of(&d, "P1", "[Sam] on its way", 11_000).is_some(), "logged before the paste, so a hook that runs at once finds it");
        assert!(sender_of(&d, "P1", "[Sam] fix the header", 10_000 + MATCH_WINDOW_MS + 1).is_none(), "too old");
        assert!(sender_of(&d, "P2", "[Sam] fix the header", 12_000).is_none(), "another pane's share");
        assert!(sender_of(&d, "", "[Sam] fix the header", 12_000).is_none(), "no pane");
        // A later share of the same pane replaces the old log.
        append(&file_for(&d, "P1", 200), &Entry::default()).unwrap();
        assert!(sender_of(&d, "P1", "[Sam] fix the header", 12_000).is_none(), "only the newest share counts");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn the_newest_file_is_the_latest_start_for_that_pane_only() {
        let d = tmp("newest");
        let e = Entry::default();
        append(&file_for(&d, "p1", 100), &e).unwrap();
        append(&file_for(&d, "p1", 900), &e).unwrap();
        append(&file_for(&d, "p1", 30), &e).unwrap();
        append(&file_for(&d, "p2", 5000), &e).unwrap();
        assert_eq!(newest(&d, "p1"), Some(file_for(&d, "p1", 900)));
        assert_eq!(newest(&d, "p3"), None);
        assert_eq!(newest(&d.join("missing"), "p1"), None);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_pane_key_cannot_leave_the_folder() {
        let d = Path::new("/x");
        assert_eq!(file_for(d, "../../etc/p", 1), PathBuf::from("/x/share-prompts-etcp-1.jsonl"));
    }

    #[test]
    fn a_label_is_the_cleaned_name_in_brackets() {
        assert_eq!(labeled("Sam", "fix it"), "[Sam] fix it");
        assert_eq!(labeled("[Sam]\n] evil", "x"), "[Sam evil] x");
        assert_eq!(labeled("  ", "x"), "[guest] x");
    }
}
