//! Guests' whole prompts on a shared pane (plan multiplayer-prompts): the
//! queue the share server keeps and the log it writes. A read-write guest
//! sends a prompt whole; it waits here, in order, until the server delivers
//! it to the pane with the sender's name on it. The host can drop a waiting
//! prompt but never edit one, so the log holds what the guest wrote.
//!
//! This module only keeps the queue and writes the log (crew_core::share_log):
//! the server decides when a prompt goes and how.

use std::path::PathBuf;

use crew_core::share_log::{self, Entry};
use serde::Serialize;

/// The longest prompt a guest may send, in bytes.
pub const MAX_TEXT: usize = 8 * 1024;
/// How many prompts one guest may have waiting at once.
pub const MAX_WAITING: usize = 5;
/// How many finished prompts (sent, dropped, failed) are kept to show.
pub const KEEP_DONE: usize = 50;

/// Where a prompt is in its life.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    Queued,
    Held,
    Sent,
    Dropped,
    Failed,
}

impl State {
    fn word(&self) -> &'static str {
        match self {
            State::Queued => "queued",
            State::Held => "held",
            State::Sent => "sent",
            State::Dropped => "dropped",
            State::Failed => "failed",
        }
    }

    pub fn waiting(&self) -> bool {
        matches!(self, State::Queued | State::Held)
    }
}

/// A prompt as the host and every guest see it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct PromptView {
    pub id: u64,
    pub guest: u64,
    pub name: String,
    pub text: String,
    pub state: State,
    /// Why it is held, dropped or failed; how it was sent.
    pub why: String,
    /// When it was sent (or last changed), ms since the epoch.
    pub at: u64,
}

pub struct Queue {
    items: Vec<PromptView>,
    next_id: u64,
    log: Option<PathBuf>,
    /// The prompt being delivered right now: it can no longer be dropped.
    sending: Option<u64>,
    /// The last write to the log that failed, for the host to hear of once.
    pub log_error: Option<String>,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl Queue {
    /// A queue writing to `log` (None: nowhere, as in a test that needs none).
    pub fn new(log: Option<PathBuf>) -> Queue {
        Queue { items: Vec::new(), next_id: 1, log, sending: None, log_error: None }
    }

    pub fn log_path(&self) -> Option<&PathBuf> {
        self.log.as_ref()
    }

    fn write(&mut self, p: &PromptView, via: Option<&str>) {
        let Some(path) = &self.log else { return };
        let e = Entry {
            at: p.at,
            id: p.id,
            guest: p.guest,
            name: p.name.clone(),
            text: p.text.clone(),
            event: p.state.word().into(),
            via: via.map(str::to_string),
            why: (!p.why.is_empty() && via.is_none()).then(|| p.why.clone()),
        };
        // The host hears of a failed write until one succeeds again.
        self.log_error = share_log::append(path, &e).err().map(|e| e.to_string());
    }

    /// Queue `text` from guest `guest` (`name`). The text is cleaned (see
    /// `clean`) and its ends trimmed. Refused: an empty prompt, one too
    /// long, or one past the guest's waiting limit.
    pub fn add(&mut self, guest: u64, name: &str, text: &str, now: u64) -> Result<u64, &'static str> {
        let cleaned = clean(text);
        let text = cleaned.trim();
        if text.is_empty() {
            return Err("empty");
        }
        if text.len() > MAX_TEXT {
            return Err("too-long");
        }
        if self.items.iter().filter(|p| p.guest == guest && p.state.waiting()).count() >= MAX_WAITING {
            return Err("too-many");
        }
        let id = self.next_id;
        self.next_id += 1;
        let p = PromptView { id, guest, name: name.into(), text: text.into(), state: State::Queued, why: String::new(), at: now };
        self.write(&p, None);
        self.items.push(p);
        Ok(id)
    }

    /// The first waiting prompt, in the order they came.
    pub fn next(&self) -> Option<&PromptView> {
        self.items.iter().find(|p| p.state.waiting())
    }

    fn set(&mut self, id: u64, state: State, why: &str, via: Option<&str>, now: u64) -> bool {
        let Some(i) = self.items.iter().position(|p| p.id == id && p.state.waiting()) else { return false };
        let p = &mut self.items[i];
        if p.state == state && p.why == why {
            return false;
        }
        p.state = state;
        p.why = why.into();
        p.at = now;
        let p = p.clone();
        self.write(&p, via);
        self.trim();
        true
    }

    /// `id` is being delivered now: a drop is refused until it is sent or
    /// has failed.
    pub fn begin(&mut self, id: u64) {
        self.sending = Some(id);
    }

    /// Hold `id` for `why`, or let it wait again (why empty). Logged only
    /// when it changes. Returns whether it did.
    pub fn hold(&mut self, id: u64, why: &str, now: u64) -> bool {
        let state = if why.is_empty() { State::Queued } else { State::Held };
        self.set(id, state, why, None, now)
    }

    pub fn sent(&mut self, id: u64, via: &str, now: u64) -> bool {
        self.sending = self.sending.filter(|s| *s != id);
        self.set(id, State::Sent, via, Some(via), now)
    }

    pub fn failed(&mut self, id: u64, why: &str, now: u64) -> bool {
        self.sending = self.sending.filter(|s| *s != id);
        self.set(id, State::Failed, why, None, now)
    }

    /// Drop every waiting prompt of guest `guest`, who was kicked or left
    /// (`why`): nobody would see what became of them. One being delivered
    /// goes on. Returns whether any was dropped.
    pub fn drop_guest(&mut self, guest: u64, why: &str, now: u64) -> bool {
        let ids: Vec<u64> = self.items.iter().filter(|p| p.guest == guest && p.state.waiting() && Some(p.id) != self.sending).map(|p| p.id).collect();
        let mut any = false;
        for id in ids {
            any |= self.set(id, State::Dropped, why, None, now);
        }
        any
    }

    /// Drop waiting prompt `id`: by the host (`by` None) or by the guest who
    /// sent it. Refused for anyone else's, and for one already gone.
    pub fn drop_prompt(&mut self, id: u64, by: Option<u64>, now: u64) -> Result<(), &'static str> {
        let p = self.items.iter().find(|p| p.id == id).ok_or("no such prompt")?;
        if by.is_some_and(|g| g != p.guest) {
            return Err("not yours");
        }
        if !p.state.waiting() {
            return Err("already gone");
        }
        if self.sending == Some(id) {
            return Err("sending");
        }
        let why = if by.is_some() { "sender" } else { "host" };
        self.set(id, State::Dropped, why, None, now);
        Ok(())
    }

    /// Keep every waiting prompt and the newest KEEP_DONE finished ones.
    fn trim(&mut self) {
        let done = self.items.iter().filter(|p| !p.state.waiting()).count();
        if done <= KEEP_DONE {
            return;
        }
        let mut extra = done - KEEP_DONE;
        self.items.retain(|p| {
            if extra > 0 && !p.state.waiting() {
                extra -= 1;
                false
            } else {
                true
            }
        });
    }

    pub fn views(&self) -> Vec<PromptView> {
        self.items.clone()
    }
}

/// A prompt's text as it may reach the pane: line breaks become "\n", tabs
/// stay, and every other control character goes. A pasted prompt is typed
/// into the terminal, so a carriage return would press Enter (sending the
/// rest unlabeled and unlogged) and an escape could end a bracketed paste
/// early (ESC [201~) or send any key.
pub fn clean(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n").chars().filter(|c| *c == '\n' || *c == '\t' || !c.is_control()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompts_wait_in_order_and_finish_once() {
        let mut q = Queue::new(None);
        let a = q.add(1, "Sam", "  fix the header \n", 10).unwrap();
        let b = q.add(2, "Rin", "add a test", 11).unwrap();
        assert_eq!(q.next().map(|p| (p.id, p.text.as_str())), Some((a, "fix the header")));
        assert!(q.hold(a, "asking", 12));
        assert!(!q.hold(a, "asking", 13), "the same hold is no change");
        assert_eq!(q.next().map(|p| p.id), Some(a), "a held prompt keeps its place");
        assert!(q.hold(a, "", 14));
        assert!(q.sent(a, "paste", 15));
        assert!(!q.sent(a, "paste", 16), "sent once");
        assert_eq!(q.next().map(|p| p.id), Some(b));
    }

    #[test]
    fn control_characters_never_reach_the_pane() {
        assert_eq!(clean("a\rb\r\nc\n\td"), "a\nb\nc\n\td");
        assert_eq!(clean("x\x1b[201~\x03y\x7f\u{9b}z"), "x[201~yz");
        let mut q = Queue::new(None);
        q.add(1, "Sam", "one\rtwo\x1b[201~", 0).unwrap();
        assert_eq!(q.next().unwrap().text, "one\ntwo[201~");
        assert_eq!(q.add(1, "Sam", "\x1b\r\x07", 0), Err("empty"), "nothing left but control characters");
    }

    #[test]
    fn a_prompt_being_delivered_cannot_be_dropped() {
        let mut q = Queue::new(None);
        let a = q.add(1, "Sam", "one", 0).unwrap();
        q.begin(a);
        assert_eq!(q.drop_prompt(a, None, 1), Err("sending"));
        assert_eq!(q.drop_prompt(a, Some(1), 1), Err("sending"));
        assert!(q.sent(a, "paste", 2));
        let b = q.add(1, "Sam", "two", 3).unwrap();
        assert_eq!(q.drop_prompt(b, None, 4), Ok(()), "the next one can be dropped again");
    }

    #[test]
    fn a_guest_who_goes_takes_their_waiting_prompts_but_not_the_one_going_out() {
        let mut q = Queue::new(None);
        let a = q.add(1, "Sam", "one", 0).unwrap();
        let b = q.add(1, "Sam", "two", 0).unwrap();
        let c = q.add(2, "Rin", "three", 0).unwrap();
        q.begin(a);
        assert!(q.drop_guest(1, "kicked", 1));
        assert!(!q.drop_guest(1, "left", 2), "nothing more to drop");
        let v = q.views();
        let st = |id: u64| v.iter().find(|p| p.id == id).map(|p| (p.state.clone(), p.why.clone())).unwrap();
        assert_eq!(st(a), (State::Queued, String::new()));
        assert_eq!(st(b), (State::Dropped, "kicked".into()));
        assert_eq!(st(c), (State::Queued, String::new()));
    }

    #[test]
    fn empty_long_and_too_many_are_refused() {
        let mut q = Queue::new(None);
        assert_eq!(q.add(1, "Sam", " \n ", 0), Err("empty"));
        assert_eq!(q.add(1, "Sam", &"x".repeat(MAX_TEXT + 1), 0), Err("too-long"));
        for _ in 0..MAX_WAITING {
            q.add(1, "Sam", "x", 0).unwrap();
        }
        assert_eq!(q.add(1, "Sam", "x", 0), Err("too-many"));
        assert!(q.add(2, "Rin", "x", 0).is_ok(), "the limit is per guest");
    }

    #[test]
    fn the_host_drops_any_waiting_prompt_and_a_guest_only_their_own() {
        let mut q = Queue::new(None);
        let a = q.add(1, "Sam", "one", 0).unwrap();
        let b = q.add(2, "Rin", "two", 0).unwrap();
        assert_eq!(q.drop_prompt(a, Some(2), 1), Err("not yours"));
        assert_eq!(q.drop_prompt(a, Some(1), 1), Ok(()));
        assert_eq!(q.drop_prompt(a, None, 2), Err("already gone"));
        assert_eq!(q.drop_prompt(b, None, 2), Ok(()));
        assert!(q.next().is_none());
        let v = q.views();
        assert_eq!((v[0].state.clone(), v[0].why.as_str()), (State::Dropped, "sender"));
        assert_eq!((v[1].state.clone(), v[1].why.as_str()), (State::Dropped, "host"));
    }

    #[test]
    fn every_change_is_logged_with_how_it_went() {
        let d = std::env::temp_dir().join(format!("prompts-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let path = share_log::file_for(&d, "pane", 1);
        let mut q = Queue::new(Some(path.clone()));
        let a = q.add(7, "Sam", "go", 1).unwrap();
        q.hold(a, "asking", 2);
        q.hold(a, "", 3);
        q.sent(a, "paste", 4);
        let b = q.add(7, "Sam", "stop", 5).unwrap();
        q.drop_prompt(b, None, 6).unwrap();
        let log = share_log::read(&path);
        let ev: Vec<(&str, Option<&str>, Option<&str>)> = log.iter().map(|e| (e.event.as_str(), e.via.as_deref(), e.why.as_deref())).collect();
        assert_eq!(ev, vec![("queued", None, None), ("held", None, Some("asking")), ("queued", None, None), ("sent", Some("paste"), None), ("queued", None, None), ("dropped", None, Some("host"))]);
        assert!(log.iter().all(|e| e.guest == 7 && e.name == "Sam"));
        assert!(q.log_error.is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_log_error_clears_once_a_write_succeeds_again() {
        let d = std::env::temp_dir().join(format!("prompts-logerr-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        // A file where the log's folder should be: every write fails.
        std::fs::write(&d, b"").unwrap();
        let mut q = Queue::new(Some(d.join("log.jsonl")));
        q.add(1, "Sam", "one", 0).unwrap();
        assert!(q.log_error.is_some(), "a failed write is reported");
        std::fs::remove_file(&d).unwrap();
        q.add(1, "Sam", "two", 1).unwrap();
        assert!(q.log_error.is_none(), "a write that works again clears it");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_the_newest_finished_prompts_are_kept() {
        let mut q = Queue::new(None);
        for i in 0..(KEEP_DONE as u64 + 5) {
            let id = q.add(i, "x", "y", 0).unwrap();
            q.sent(id, "paste", 0);
        }
        let waiting = q.add(999, "w", "z", 0).unwrap();
        assert_eq!(q.views().len(), KEEP_DONE + 1);
        assert_eq!(q.views()[0].id, 6, "the oldest went");
        assert_eq!(q.next().map(|p| p.id), Some(waiting));
    }
}
