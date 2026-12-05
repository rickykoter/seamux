//! crew-sync's writes, to the seamux app's tmux backend, every one a no-op
//! under --dry-run. Its registry's workspaces are the rows, and the
//! description, pull request, title and the speaking session's task list are
//! written to their registry records, where the board reads them. A failed
//! write is ignored: the next sync sees the same wrong value and tries again.

use crew_core::backend::tmux::TmuxBackend;
use crew_core::backend::Backend;
use serde_json::{json, Value};

use crate::pyval::truthy;

pub struct Writer {
    pub dry: bool,
    /// The app's tmux backend, when its registry has workspaces.
    pub tmux: Option<TmuxBackend>,
}

impl Writer {
    pub fn connect(dry: bool) -> Writer {
        // Only a registry with workspaces in it is synced.
        let tmux = Some(crew_core::backend::tmux::TmuxBackend::default()).filter(|b| b.facts().is_ok_and(|f| !f.is_empty()));
        Writer { dry, tmux }
    }

    // --- reads (made under --dry-run too) -------------------------------------

    /// The registry's workspaces in workspace.list's shape; [] with no backend.
    pub fn workspaces(&self) -> Vec<Value> {
        self.tmux.as_ref().map(tmux_rows).unwrap_or_default()
    }

    /// This workspace's description as the registry has it now, or None if unknown.
    pub fn live_description(&self, ws: &str) -> Option<String> {
        for w in self.workspaces() {
            if w.get("id").and_then(Value::as_str) == Some(ws) {
                return Some(match w.get("description") {
                    Some(v) if truthy(Some(v)) => crate::pyval::py_str(v),
                    _ => String::new(),
                });
            }
        }
        None
    }

    // --- writes -------------------------------------------------------------------

    pub fn rename(&self, ws: &str, title: &str) {
        if let (Some(t), false) = (&self.tmux, self.dry) {
            let _ = t.set_title(ws, title);
        }
    }

    /// Set `ws`'s task list to `items` (None or [] drops it), writing only
    /// when it differs from the registry's, so the file's mtime (which wakes
    /// the board) moves only on a change. Returns what changed: "set",
    /// "cleared" or None.
    pub fn todo(&self, ws: &str, items: Option<&Value>) -> Option<&'static str> {
        let t = self.tmux.as_ref()?;
        let want = items.filter(|v| v.as_array().is_some_and(|a| !a.is_empty()));
        let have = t.todos().ok()?.remove(&ws.to_ascii_uppercase());
        if have.as_ref() == want {
            return None;
        }
        if !self.dry {
            t.set_todo(ws, want).ok()?;
        }
        Some(if want.is_some() { "set" } else { "cleared" })
    }

    /// Set `ws`'s description to `d`; "" clears it. Unchanged: no write.
    pub fn description(&self, ws: &str, d: &str) {
        let (Some(t), false) = (&self.tmux, self.dry) else { return };
        if d.is_empty() {
            if self.tmux_fact(ws).is_some_and(|(d, _)| !d.is_empty()) {
                let _ = t.set_facts(ws, Some(""), None);
            }
        } else if self.tmux_fact(ws).map(|(d, _)| d).as_deref() != Some(d) {
            let _ = t.set_facts(ws, Some(d), None);
        }
    }

    /// The workspace's pull request from its probe ({n, state, url}, or
    /// null with none), for the board's PR chip.
    pub fn pr(&self, ws: &str, raw: &serde_json::Map<String, Value>) {
        let (Some(t), false) = (&self.tmux, self.dry) else { return };
        let pr = match raw.get("pr").filter(|v| truthy(Some(v))) {
            Some(n) => json!({"n": n, "state": raw.get("prState").cloned().unwrap_or(Value::Null),
                              "url": raw.get("url").cloned().unwrap_or(Value::Null)}),
            None => Value::Null,
        };
        // Unchanged: no write, so the registry's mtime (which wakes the
        // board) moves only when something did.
        if self.tmux_fact(ws).map(|(_, p)| p) != Some(pr.clone()) {
            let _ = t.set_facts(ws, None, Some(pr));
        }
    }

    /// The registry's (description, pr) for `ws` now, read without a write.
    fn tmux_fact(&self, ws: &str) -> Option<(String, Value)> {
        let t = self.tmux.as_ref()?;
        t.facts().ok()?.into_iter().find(|(id, _, _)| id.eq_ignore_ascii_case(ws)).map(|(_, d, p)| (d, p))
    }

    /// A banner: a note file of `kind` the app's notifier posts (ADR 0087).
    pub fn notify(&self, kind: &str, title: &str, body: &str, ws: &str) {
        if self.tmux.is_some() && !self.dry {
            crew_core::notifications::write_note(&crew_core::home::home_cache(), kind, title, body, ws, "");
        }
    }
}

/// The tmux registry's workspaces in workspace.list's shape, each with the
/// description crew-sync last wrote. Their titles are the app's own, never
/// renamed here.
fn tmux_rows(t: &TmuxBackend) -> Vec<Value> {
    let desc: std::collections::HashMap<String, String> = t.facts().unwrap_or_default().into_iter().map(|(id, d, _)| (id, d)).collect();
    let crews = t.retitleable().unwrap_or_default();
    t.workspaces()
        .unwrap_or_default()
        .into_iter()
        .map(|w| {
            // A title is the person's when the registry holds it as
            // custom_title, unless it is a ticket title (crew_may_retitle).
            let mine = crews.get(&w.id.to_ascii_uppercase()).copied().unwrap_or(false);
            json!({"id": w.id, "title": w.title, "current_directory": w.cwd,
                   "description": desc.get(&w.id).cloned().unwrap_or_default(), "has_custom_title": !mine})
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn on_tmux_rows_come_from_the_registry_and_only_facts_are_written() {
        let dir = std::path::PathBuf::from(format!("/tmp/sx-sync-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("workspaces.json"),
            r#"{"version":1,"workspaces":[{"id":"W1","title":"shop","custom_title":"my shop","cwd":"/w","description":"ci:run"},{"id":"W2","title":"w2","cwd":"/x/w2/"}],"panes":[]}"#).unwrap();
        let w = Writer { dry: false, tmux: Some(TmuxBackend::at(dir.clone())) };
        let rows = w.workspaces();
        assert_eq!(rows[0], json!({"id": "W1", "title": "my shop", "current_directory": "/w", "description": "ci:run", "has_custom_title": true}));
        assert_eq!(rows[1]["has_custom_title"], false, "no custom_title: the title is the registry's or crew's");
        assert_eq!(w.live_description("W1").as_deref(), Some("ci:run"));
        // The description, the PR and the title are written.
        w.rename("W2", "other");
        w.description("W1", "ci:fail pr:draft");
        let mut raw = serde_json::Map::new();
        raw.insert("pr".into(), json!(9));
        raw.insert("prState".into(), json!("OPEN"));
        raw.insert("url".into(), json!("https://x/9"));
        w.pr("W1", &raw);
        let t = TmuxBackend::at(dir.clone());
        let f = t.facts().unwrap();
        assert_eq!(f[0].1, "ci:fail pr:draft");
        assert_eq!(f[0].2, json!({"n": 9, "state": "OPEN", "url": "https://x/9"}));
        assert_eq!(t.workspaces().unwrap()[1].title, "other", "a rename is the registry's title");
        assert_eq!(t.workspaces().unwrap()[0].title, "my shop", "the person's title still shows");
        // The task list: written once, unchanged is no write, none clears it.
        let items = json!([{"text": "a", "state": "pending"}]);
        assert_eq!(w.todo("W1", Some(&items)), Some("set"));
        assert_eq!(w.todo("w1", Some(&items)), None, "unchanged");
        assert_eq!(t.todos().unwrap().get("W1"), Some(&items));
        assert_eq!(w.todo("W1", Some(&json!([]))), Some("cleared"), "an empty list is none");
        assert_eq!(w.todo("W1", None), None);
        // A dry run writes nothing.
        let dry = Writer { dry: true, ..w };
        dry.description("W1", "");
        dry.rename("W2", "dry");
        assert_eq!(dry.todo("W1", Some(&items)), Some("set"), "a dry run says what it would do");
        assert_eq!(t.facts().unwrap()[0].1, "ci:fail pr:draft");
        assert_eq!(t.workspaces().unwrap()[1].title, "other");
        assert!(t.todos().unwrap().is_empty(), "...and writes none of it");
        // An empty description clears it.
        let w = Writer { dry: false, ..dry };
        w.description("W1", "");
        assert_eq!(t.facts().unwrap()[0].1, "");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
