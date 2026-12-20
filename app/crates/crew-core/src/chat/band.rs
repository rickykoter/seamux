//! A chat pane as a mod surface: the band above the prompt.
//!
//! A mod (a plugin's hooks module) draws into the band above an
//! interactive claude's prompt; Claude Code's built-in "You should know"
//! plugin puts its notes there. A headless claude has no prompt of its own,
//! so it draws that band for whichever client attached as a remote surface
//! and asks it. The relay is that client, once for every window on the
//! chat: it attaches as `desktop`, asks for the `AbovePrompt` instance,
//! asks again on each `ui_invalidate` and when a turn starts or ends (the
//! band's props say whether one runs), and hands each new tree to the
//! pages as a `band` event. A page's press or typing goes back through the
//! relay's `band` op as `ui_press` or `ui_input`.
//!
//! The wire is Claude Code's control protocol (control_request with
//! subtype ui_attach, ui_render, ui_press, ui_input; the system message
//! ui_invalidate). A claude that predates it refuses ui_attach, and the
//! relay asks nothing more.
//!
//! A mod may also fill the person's composer (`$.prompt.fill`): claude asks
//! the client with `ui_prompt_fill`, which the relay names in its
//! ui_attach. The relay hands the text to the pages as a
//! `{"op":"prompt_fill",..}` line, never kept for a replay, and answers
//! that it was placed when a window that sends is attached.

use serde_json::{json, Value};

/// The relay's client id in claude's roster of attached surfaces.
pub const CLIENT_ID: &str = "regatta-chat";
/// The surface the relay attaches as: the desktop's element table (Box,
/// Text, Button, Input, Link, Markdown, Code) is the one a page draws.
pub const SURFACE: &str = "desktop";
/// The band's instance, as Claude Code names it.
const INSTANCE: &str = "above-prompt";
/// The rows the band may take: about what the terminal leaves it.
const MAX_ROWS: u64 = 12;
/// The size the relay says it draws into, in character cells: a chat
/// column's, give or take; windows differ, and the band wraps.
const COLUMNS: u64 = 96;
const ROWS: u64 = 40;
/// How long an ask may go unanswered before the relay takes it as lost and
/// asks again: claude answers a ui_render in milliseconds.
pub const ASK_LOST: std::time::Duration = std::time::Duration::from_secs(10);

/// The band's state in the relay.
#[derive(Default, Debug)]
pub struct Band {
    /// claude took the ui_attach: asks may go.
    pub attached: bool,
    /// claude refused ui_attach (an older Claude Code), or the protocol
    /// broke: no more asks.
    pub off: bool,
    /// The ui_render still unanswered, by request id, and when it went.
    pub asking: Option<String>,
    pub asked_at: Option<std::time::Instant>,
    /// Something changed while an ask was out: ask again when it lands.
    pub again: bool,
    /// Whether a turn ran when the last ask went: a change asks again.
    pub working: bool,
    /// The tree drawn now, None while the band is empty.
    pub tree: Option<Value>,
}

impl Band {
    /// Whether an ask should go now: attached, none out (or the one out is
    /// past ASK_LOST, so a lost answer never freezes the band), and either
    /// something changed or the turn's state moved since the last one.
    pub fn due(&self, running: bool) -> bool {
        let free = self.asking.is_none() || self.asked_at.is_some_and(|t| t.elapsed() >= ASK_LOST);
        self.attached && !self.off && free && (self.again || self.working != running)
    }

    /// A ui_render answer: the tree to draw, if it changed. `Some(None)`
    /// clears the band; None means no change (or an answer that says
    /// nothing).
    pub fn answered(&mut self, response: Option<&Value>) -> Option<Option<Value>> {
        let tree = response.and_then(drawn);
        if tree == self.tree {
            return None;
        }
        self.tree = tree.clone();
        Some(tree)
    }
}

/// The ui_attach request: a desktop client that fills the composer.
pub fn attach_request() -> Value {
    json!({
        "subtype": "ui_attach",
        "surface": SURFACE,
        "client_id": CLIENT_ID,
        "viewport": {"columns": COLUMNS, "rows": ROWS},
        "answers": ["ui_prompt_fill"],
    })
}

/// The ui_render request for the band, with whether a turn runs.
pub fn render_request(running: bool) -> Value {
    json!({
        "subtype": "ui_render",
        "surface": SURFACE,
        "client_id": CLIENT_ID,
        "component": "AbovePrompt",
        "instance_id": INSTANCE,
        "props": {"hasSurvey": false, "isWorking": running, "maxRows": MAX_ROWS},
        "viewport": {"columns": COLUMNS, "rows": ROWS},
    })
}

/// The tree a ui_render answer draws, or None when the engine draws its
/// own (nothing, for the band) or the answer has no tree.
pub fn drawn(response: &Value) -> Option<Value> {
    let tree = response.get("tree")?;
    if !tree.is_object() || tree.get("type").and_then(Value::as_str) == Some("engine") {
        return None;
    }
    Some(tree.clone())
}

/// What a page's `band` op asks claude: a `ui_press` (a Button, or a link
/// in a Markdown) or a `ui_input` (an Input's change or Enter). The plugin
/// and handle come from the tree the page drew; claude checks them.
pub fn page_request(v: &Value) -> Result<Value, String> {
    let s = |k: &str| v.get(k).and_then(Value::as_str);
    let plugin = s("plugin").filter(|p| !p.is_empty() && p.len() <= 256).ok_or("band needs the plugin that drew the element")?;
    let handle = v.get("handle").and_then(Value::as_i64).ok_or("band needs the element's handle")?;
    let key = s("key").filter(|k| k.len() <= 256);
    match s("action") {
        Some("press") => {
            let mut r = json!({"subtype": "ui_press", "surface": SURFACE, "client_id": CLIENT_ID, "plugin": plugin, "handle": handle});
            if let Some(k) = key {
                r["key"] = json!(k);
            }
            if let Some(h) = s("href").filter(|h| h.len() <= 2048) {
                r["href"] = json!(h);
            }
            Ok(r)
        }
        Some("input") => {
            let kind = s("kind").filter(|k| matches!(*k, "change" | "submit")).ok_or("band input's kind is change or submit")?;
            let value = s("value").unwrap_or("");
            if value.len() > 16_384 {
                return Err("band input keeps at most 16 KB".into());
            }
            let mut r = json!({"subtype": "ui_input", "surface": SURFACE, "plugin": plugin, "handle": handle, "kind": kind, "value": value,
                "component": "AbovePrompt", "instance_id": INSTANCE});
            if let Some(k) = key {
                r["key"] = json!(k);
            }
            Ok(r)
        }
        _ => Err("band's action is press or input".into()),
    }
}

/// A `ui_prompt_fill` request claude sent this client, as the line the
/// pages hear: the text and where it goes (replace, append or insert).
pub fn fill_line(request: &Value) -> Option<Value> {
    let text = request.get("text").and_then(Value::as_str)?;
    let mode = ["mode", "where", "position", "placement"]
        .iter()
        .find_map(|k| request.get(*k).and_then(Value::as_str))
        .filter(|m| matches!(*m, "replace" | "append" | "insert"))
        .unwrap_or("replace");
    Some(json!({"op": "prompt_fill", "text": text, "mode": mode}))
}

/// Whether a stream-json line is claude's `ui_invalidate` notice.
pub fn is_invalidate(line: &str) -> bool {
    line.contains("\"ui_invalidate\"")
        && serde_json::from_str::<Value>(line).is_ok_and(|v| v.get("type").and_then(Value::as_str) == Some("system") && v.get("subtype").and_then(Value::as_str) == Some("ui_invalidate"))
}

/// claude's `ui_prompt_fill` request on a line, with its id.
pub fn fill_request(line: &str) -> Option<(Value, Value)> {
    if !line.contains("\"ui_prompt_fill\"") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    if v.get("type").and_then(Value::as_str) != Some("control_request") {
        return None;
    }
    let req = v.get("request")?;
    if req.get("subtype").and_then(Value::as_str) != Some("ui_prompt_fill") {
        return None;
    }
    Some((v.get("request_id")?.clone(), req.clone()))
}

/// The body of a parsed control_response (`response.response`).
pub fn response_of(v: &Value) -> Option<&Value> {
    v.pointer("/response/response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_tree_is_an_empty_band() {
        assert_eq!(drawn(&json!({"tree": {"type": "engine", "ref": 3}, "hooked": true})), None);
        assert_eq!(drawn(&json!({"hooked": false})), None);
        let t = json!({"type": "Box", "props": {}, "children": ["hi"]});
        assert_eq!(drawn(&json!({"tree": t})), Some(t));
    }

    #[test]
    fn answered_reports_only_changes() {
        let mut b = Band::default();
        assert_eq!(b.answered(Some(&json!({"tree": {"type": "engine", "ref": 0}}))), None);
        let t = json!({"type": "Text", "children": ["You should know"]});
        assert_eq!(b.answered(Some(&json!({"tree": t}))), Some(Some(t.clone())));
        assert_eq!(b.answered(Some(&json!({"tree": t}))), None);
        assert_eq!(b.answered(Some(&json!({"tree": {"type": "engine", "ref": 3}}))), Some(None));
    }

    #[test]
    fn due_waits_for_attach_and_one_ask_at_a_time() {
        let mut b = Band::default();
        assert!(!b.due(true));
        b.attached = true;
        assert!(b.due(true), "a turn started since the last ask");
        assert!(!b.due(false));
        b.again = true;
        assert!(b.due(false));
        b.asking = Some("r".into());
        b.asked_at = Some(std::time::Instant::now());
        assert!(!b.due(false));
        b.asked_at = std::time::Instant::now().checked_sub(ASK_LOST);
        assert!(b.due(false), "an answer that never came does not hold the band");
        b.asking = None;
        b.off = true;
        assert!(!b.due(false));
    }

    #[test]
    fn page_requests() {
        let p = page_request(&json!({"action": "press", "plugin": "cc-plugin-you-should-know", "handle": 4, "key": "learn"})).unwrap();
        assert_eq!(p, json!({"subtype": "ui_press", "surface": "desktop", "client_id": CLIENT_ID, "plugin": "cc-plugin-you-should-know", "handle": 4, "key": "learn"}));
        let i = page_request(&json!({"action": "input", "plugin": "p", "handle": 1, "kind": "submit", "value": "x"})).unwrap();
        assert_eq!(i["subtype"], "ui_input");
        assert_eq!(i["kind"], "submit");
        assert!(page_request(&json!({"action": "press", "handle": 1})).is_err());
        assert!(page_request(&json!({"action": "press", "plugin": "p"})).is_err());
        assert!(page_request(&json!({"action": "input", "plugin": "p", "handle": 1, "kind": "typed"})).is_err());
        assert!(page_request(&json!({"action": "drag", "plugin": "p", "handle": 1})).is_err());
    }

    #[test]
    fn prompt_fill_and_invalidate_lines() {
        let line = r#"{"type":"control_request","request_id":"c1","request":{"subtype":"ui_prompt_fill","text":"Tell me more","mode":"append"}}"#;
        let (id, req) = fill_request(line).unwrap();
        assert_eq!(id, json!("c1"));
        assert_eq!(fill_line(&req).unwrap(), json!({"op": "prompt_fill", "text": "Tell me more", "mode": "append"}));
        assert_eq!(fill_line(&json!({"text": "x", "mode": "sideways"})).unwrap()["mode"], "replace");
        assert!(fill_request(r#"{"type":"control_request","request_id":"c1","request":{"subtype":"can_use_tool"}}"#).is_none());
        assert!(is_invalidate(r#"{"type":"system","subtype":"ui_invalidate","uuid":"u"}"#));
        assert!(!is_invalidate(r#"{"type":"assistant","text":"ui_invalidate"}"#));
    }
}
