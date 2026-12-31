//! A shared chat pane (plan chat-share): what its guests see of the chat's
//! relay, and which of the chat's commands they may run.
//!
//! A chat guest's page runs the app's own chat code over the share
//! WebSocket (ui/guest_chat_transport.ts). Down, it gets the relay's lines
//! as `{"t":"chat","line":..}`: its hello, then its events, with every
//! event's `raw` stream-json line taken out. Up, it sends the commands the
//! chat's code would send the app (`chat-op {cmd, args, ref}`), which this
//! module checks against an allow-list and stamps: the pane, its folder,
//! the sender and `by` come from the share and the guest, never from the
//! page. A read-only guest's commands are all refused. What acts on the
//! host's app or desktop (restart, resume, Remote Control, the workspace's
//! colour, opening links, the command-mode shell) stays the host's.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Map, Value};

use super::invite::Level;
use super::server::Sender;

/// Runs one of the app's own chat commands (chat_diff, flow_plan, ...)
/// with args already stamped. The app supplies it; None refuses them.
pub type AppOp = Arc<dyn Fn(&str, Value) -> Result<Value, String> + Send + Sync>;

/// A page from the app's regattavisual scheme (a kept visual, a chart
/// pane), by its path there: its bytes and type.
pub type ChatAsset = Arc<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

/// The chat pane a share serves.
#[derive(Clone)]
pub struct ChatPane {
    /// The pane's relay socket.
    pub socket: PathBuf,
    /// The pane's surface id, which every stamped command names.
    pub surface: String,
    /// The pane's folder, which every stamped command that takes one names.
    pub cwd: String,
    pub app_op: Option<AppOp>,
    pub asset: Option<ChatAsset>,
    /// The chat's Claude session now (a /clear or a resume changes it):
    /// a command naming a session must name this one. None: no session
    /// is known, so such a command is refused.
    pub session: Option<Arc<dyn Fn() -> Option<String> + Send + Sync>>,
    /// The workspace's pages as guests may read them (the share's own
    /// list): a plan or review a command names must be one of them.
    pub pages: Option<super::pages::PageList>,
}

/// Where an allowed command goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// An op on the relay itself, by its relay name.
    Relay(&'static str),
    /// One of the app's commands (AppOp).
    App,
}

/// What a chat visual's page may load: in the app (chat_turns_app.rs
/// visual_page) and, sandboxed, on a share's guest page.
pub const VISUAL_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

/// Why a guest's command was refused, as the guest page shows it.
pub const READ_ONLY: &str = "You joined read-only, so you can watch this chat but not act in it.";
pub const HOST_ONLY: &str = "Only the host can do that in a shared chat.";
pub const BUSY: &str = "Too many of your actions are still running: try again in a moment.";
pub const OUT_OF_SCOPE: &str = "That belongs to another chat or workspace, not the one shared here.";
pub const CHARTS_OFF: &str = "The host hasn't shared charts in this chat.";

/// Commands that read the workspace's charts: a guest runs them only while
/// the host's extras switch is on, as the chart pages behind it.
const CHART_CMDS: [&str; 2] = ["flow_chart", "chat_chart_news"];

/// Whether the session, plan or review `cmd` names is the shared chat's
/// own: its Claude session, and the plans and reviews its workspace lists.
/// The pane and folder are not checked here: `stamp` sets them.
pub fn in_scope(cmd: &str, a: &Value, session: Option<&str>, pages: &[super::pages::PageRef]) -> Result<(), &'static str> {
    let named = |k: &str| a.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
    let listed = |kind: &str, id: Option<&str>| id.is_some_and(|id| pages.iter().any(|p| p.kind == kind && p.id == id));
    let ok = match cmd {
        "chat_run" | "chat_revert" => named("session").is_some_and(|s| Some(s) == session),
        "chat_diff" => named("session").is_none_or(|s| Some(s) == session),
        "flow_plan" => listed("plan", named("slug")),
        "flow_review" => listed("review", named("id")),
        _ => true,
    };
    if ok {
        Ok(())
    } else {
        Err(OUT_OF_SCOPE)
    }
}

/// Where `cmd` goes when a guest sends it, or why it is refused. Commands
/// the chat's code sends and a guest may run; anything else is the host's.
pub fn route(cmd: &str) -> Result<Route, &'static str> {
    Ok(match cmd {
        "chat_send" => Route::Relay("send"),
        "chat_steer" => Route::Relay("steer"),
        "chat_answer" => Route::Relay("answer"),
        "chat_cancel" => Route::Relay("cancel"),
        "chat_send_now" => Route::Relay("send_now"),
        "chat_interrupt" => Route::Relay("interrupt"),
        "chat_band" => Route::Relay("band"),
        "chat_set" => Route::Relay("set"),
        // Reads and the turn's own file actions, run by the app.
        "chat_refs" | "chat_files" | "chat_file_peek" | "chat_usage" | "chat_diff" | "chat_revert" | "chat_run" | "chat_visual_put" | "chat_chart_news" | "ship_view" | "flow_plan" | "flow_review" | "flow_chart" => Route::App,
        _ => return Err(HOST_ONLY),
    })
}

/// The guest's `args`, with what names the pane, its folder and who acts
/// replaced by the share's own. What the page sent for them is dropped.
pub fn stamp(args: &Value, pane: &ChatPane, guest: &Sender) -> Value {
    let mut a: Map<String, Value> = args.as_object().cloned().unwrap_or_default();
    for k in ["surfaceId", "surface_id", "cwd", "sender", "by", "onEvent", "onOut"] {
        a.remove(k);
    }
    a.insert("surfaceId".into(), json!(pane.surface));
    a.insert("cwd".into(), json!(pane.cwd));
    a.insert("sender".into(), sender_json(guest));
    a.insert("by".into(), json!(guest.name));
    Value::Object(a)
}

/// A guest as the relay names a message's sender.
pub fn sender_json(g: &Sender) -> Value {
    json!({"id": g.id, "name": g.name, "kind": g.kind})
}

/// The relay op for an allowed relay command, from the stamped args named
/// as the app's commands name them (chat_app.rs).
pub fn relay_body(op: &str, a: &Value) -> Result<Value, String> {
    let s = |k: &str| a.get(k).cloned().unwrap_or(Value::Null);
    Ok(match op {
        "send" | "steer" => {
            let mut b = json!({"op": op, "text": a.get("text").and_then(Value::as_str).unwrap_or(""), "sender": s("sender")});
            if let Some(i) = a.get("images").filter(|i| i.as_array().is_some_and(|x| !x.is_empty())) {
                b["images"] = i.clone();
            }
            b
        }
        "answer" => json!({"op": "answer", "request_id": s("requestId"), "response": s("response"), "by": s("by")}),
        "cancel" | "send_now" => json!({"op": op, "id": s("id")}),
        "interrupt" => json!({"op": "interrupt"}),
        // A press or typing in the band a mod drew: the relay checks the
        // fields, and claude the plugin and handle.
        "band" => {
            let mut b = json!({"op": "band"});
            for k in ["action", "plugin", "handle", "key", "href", "kind", "value"] {
                if let Some(v) = a.get(k).filter(|v| !v.is_null()) {
                    b[k] = v.clone();
                }
            }
            b
        }
        "set" => {
            let mut b = json!({"op": "set"});
            let given: Vec<(&str, &str)> = [("model", "model"), ("permissionMode", "permission_mode"), ("effort", "effort")]
                .into_iter()
                .filter(|(k, _)| a.get(*k).is_some_and(|v| !v.is_null()))
                .collect();
            let [(from, to)] = given.as_slice() else {
                return Err("chat_set takes a model, a permission mode or an effort, one at a time".into());
            };
            b[*to] = s(from);
            b
        }
        _ => return Err(HOST_ONLY.into()),
    })
}

/// Run guest command `cmd` with the page's `args`: refused for a read-only
/// guest, a command off the list, or a chart command while the host's
/// `extras` switch is off; otherwise stamped and run.
pub fn run(pane: &ChatPane, level: Level, extras: bool, guest: &Sender, cmd: &str, args: &Value) -> Result<Value, String> {
    if !level.writes() {
        return Err(READ_ONLY.into());
    }
    let route = route(cmd)?;
    if !extras && CHART_CMDS.contains(&cmd) {
        return Err(CHARTS_OFF.into());
    }
    let a = stamp(args, pane, guest);
    match route {
        Route::Relay(op) => {
            let body = relay_body(op, &a)?;
            crew_core::deliver::Conn::open(&pane.socket, "share")?.call(op, body)
        }
        Route::App => {
            let session = pane.session.as_ref().and_then(|f| f());
            // The workspace's pages, for the two commands that name one.
            let pages = match cmd {
                "flow_plan" | "flow_review" => pane.pages.as_ref().map(|f| f()).unwrap_or_default(),
                _ => Vec::new(),
            };
            in_scope(cmd, &a, session.as_deref(), &pages)?;
            match &pane.app_op {
                Some(f) => f(cmd, a),
                None => Err(HOST_ONLY.into()),
            }
        }
    }
}

/// A relay line as a guest gets it: its hello (with what is the host's
/// taken out) or an event without its raw line; None for anything else.
/// An event the parser did not know keeps its kind and seq with an empty
/// line.
pub fn guest_line(mut v: Value) -> Option<Value> {
    match v.get("op").and_then(Value::as_str) {
        Some("hello") => {
            let o = v.as_object_mut()?;
            // Remote Control is the host's: its link is not the guests'.
            o.remove("remote");
            // The cards still waiting are events too, raw line and all.
            if let Some(p) = o.get_mut("pending").and_then(Value::as_array_mut) {
                p.iter_mut().filter_map(Value::as_object_mut).for_each(guest_event);
            }
            Some(v)
        }
        Some("event") => {
            guest_event(v.get_mut("event")?.as_object_mut()?);
            Some(v)
        }
        _ => None,
    }
}

/// An event as a guest gets it, wherever it comes (a line, a hello's
/// pending list): without its raw line.
fn guest_event(e: &mut Map<String, Value>) {
    e.remove("raw");
    match e.get("kind").and_then(Value::as_str) {
        Some("raw") => {
            e.insert("line".into(), json!(""));
        }
        // Remote Control's link and detail are the host's: guests see only
        // that it is on or off.
        Some("remote") => {
            e.remove("url");
            e.remove("detail");
        }
        _ => {}
    }
}

/// The path after /chat/<key>/visual/ that a guest may read: a kept visual
/// always, a chart pane only while the host's extras switch is on.
pub fn visual_allowed(path: &str, extras: bool) -> bool {
    !path.is_empty() && !path.contains("..") && !path.starts_with('/') && (extras || !path.starts_with("chart/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pane() -> ChatPane {
        ChatPane { socket: PathBuf::from("/nowhere.sock"), surface: "S1".into(), cwd: "/work/repo".into(), app_op: None, asset: None, session: None, pages: None }
    }

    fn ann() -> Sender {
        Sender { id: 7, name: "Ann".into(), kind: "guest".into() }
    }

    #[test]
    fn host_only_commands_are_refused_by_name() {
        for c in ["chat_sessions", "chat_online", "chat_artifacts", "chat_online_state", "chat_online_stop", "chat_github", "chat_github_search", "chat_restart", "chat_resume", "chat_remote", "chat_color", "open_url", "wake_open", "chat_shell_run", "chat_shell_stop", "chart_keep", "flow_grade", "flow_open_gate", "chat_attach", "views_frame", "anything"] {
            assert_eq!(route(c), Err(HOST_ONLY), "{c}");
        }
        assert_eq!(route("chat_send"), Ok(Route::Relay("send")));
        assert_eq!(route("chat_answer"), Ok(Route::Relay("answer")));
        assert_eq!(route("chat_revert"), Ok(Route::App));
    }

    #[test]
    fn stamping_drops_what_the_page_said_about_the_pane_and_who() {
        let a = stamp(&json!({"surfaceId": "OTHER", "cwd": "/", "by": "host", "sender": null, "requestId": "r1", "onEvent": 3}), &pane(), &ann());
        assert_eq!(a["surfaceId"], "S1");
        assert_eq!(a["cwd"], "/work/repo");
        assert_eq!(a["by"], "Ann");
        assert_eq!(a["sender"], json!({"id": 7, "name": "Ann", "kind": "guest"}));
        assert_eq!(a["requestId"], "r1");
        assert!(a.get("onEvent").is_none());
    }

    #[test]
    fn relay_bodies_follow_the_apps_commands() {
        let a = stamp(&json!({"requestId": "r1", "response": {"behavior": "allow"}, "by": "host"}), &pane(), &ann());
        assert_eq!(relay_body("answer", &a).unwrap(), json!({"op": "answer", "request_id": "r1", "response": {"behavior": "allow"}, "by": "Ann"}));
        let a = stamp(&json!({"text": "hi", "images": []}), &pane(), &ann());
        let b = relay_body("send", &a).unwrap();
        assert_eq!((b["text"].as_str(), b["sender"]["name"].as_str()), (Some("hi"), Some("Ann")));
        assert!(b.get("images").is_none());
        let a = stamp(&json!({"permissionMode": "plan"}), &pane(), &ann());
        assert_eq!(relay_body("set", &a).unwrap(), json!({"op": "set", "permission_mode": "plan"}));
        let a = stamp(&json!({"model": "m", "effort": "high"}), &pane(), &ann());
        assert!(relay_body("set", &a).is_err());
        // A press in the band a mod drew: only the band's own fields go on.
        assert_eq!(route("chat_band"), Ok(Route::Relay("band")));
        let a = stamp(&json!({"action": "press", "plugin": "ysk", "handle": 3, "key": "dismiss", "surfaceId": "s1"}), &pane(), &ann());
        assert_eq!(relay_body("band", &a).unwrap(), json!({"op": "band", "action": "press", "plugin": "ysk", "handle": 3, "key": "dismiss"}));
    }

    #[test]
    fn a_read_only_guest_is_refused_before_anything_runs() {
        // The socket does not exist: a refusal that tried the relay would say so.
        assert_eq!(run(&pane(), Level::ReadOnly, false, &ann(), "chat_send", &json!({"text": "hi"})), Err(READ_ONLY.to_string()));
        assert_eq!(run(&pane(), Level::ReadWrite, false, &ann(), "chat_restart", &json!({})), Err(HOST_ONLY.to_string()));
        assert_eq!(run(&pane(), Level::ReadWrite, false, &ann(), "chat_diff", &json!({})), Err(HOST_ONLY.to_string()), "no app op: refused");
    }

    #[test]
    fn app_commands_get_the_stamped_args() {
        let mut p = pane();
        p.session = Some(Arc::new(|| Some("sess-1".into())));
        p.app_op = Some(Arc::new(|cmd: &str, a: Value| Ok(json!({"cmd": cmd, "cwd": a["cwd"]}))));
        let r = run(&p, Level::ReadWrite, false, &ann(), "chat_diff", &json!({"cwd": "/etc", "scope": "turn"})).unwrap();
        assert_eq!(r, json!({"cmd": "chat_diff", "cwd": "/work/repo"}));
    }

    #[test]
    fn chart_commands_wait_on_the_hosts_extras_switch() {
        let mut p = pane();
        p.app_op = Some(Arc::new(|cmd: &str, _: Value| Ok(json!({"cmd": cmd}))));
        for cmd in CHART_CMDS {
            assert_eq!(run(&p, Level::ReadWrite, false, &ann(), cmd, &json!({"id": "c1"})), Err(CHARTS_OFF.to_string()), "{cmd}");
            assert_eq!(run(&p, Level::ReadWrite, true, &ann(), cmd, &json!({"id": "c1"})), Ok(json!({"cmd": cmd})), "{cmd}");
        }
    }

    #[test]
    fn guests_get_events_without_raw_and_hello_without_remote() {
        let e = guest_line(json!({"op": "event", "event": {"seq": 3, "kind": "text", "text": "hi", "raw": "{\"secret\":1}"}})).unwrap();
        assert_eq!(e, json!({"op": "event", "event": {"seq": 3, "kind": "text", "text": "hi"}}));
        let r = guest_line(json!({"op": "event", "event": {"seq": 4, "kind": "raw", "line": "{\"tool_result\":\"x\"}"}})).unwrap();
        assert_eq!(r["event"], json!({"seq": 4, "kind": "raw", "line": ""}));
        let h = guest_line(json!({"op": "hello", "model": 1, "next_seq": 5, "remote": {"url": "https://x"}})).unwrap();
        assert!(h.get("remote").is_none() && h["model"] == 1);
        assert!(guest_line(json!({"op": "ok", "ref": "send"})).is_none());
        let r = guest_line(json!({"op": "event", "event": {"seq": 5, "kind": "remote", "state": "on", "url": "https://claude.ai/code/x", "detail": "d"}})).unwrap();
        assert_eq!(r["event"], json!({"seq": 5, "kind": "remote", "state": "on"}));
        // A card still waiting comes in the hello: it loses its raw line too.
        let h = guest_line(json!({"op": "hello", "next_seq": 6, "pending": [{"seq": 2, "kind": "permission", "request_id": "r", "raw": "{\"secret\":1}"}, {"seq": 3, "kind": "raw", "line": "{\"x\":1}"}]})).unwrap();
        assert_eq!(h["pending"], json!([{"seq": 2, "kind": "permission", "request_id": "r"}, {"seq": 3, "kind": "raw", "line": ""}]));
    }

    #[test]
    fn sessions_plans_and_reviews_must_be_the_shared_chats_own() {
        use super::super::pages::PageRef;
        let pages = vec![PageRef { kind: "plan".into(), id: "mine".into(), ..Default::default() }, PageRef { kind: "review".into(), id: "r1".into(), ..Default::default() }];
        let s = Some("sess-1");
        assert_eq!(in_scope("chat_run", &json!({"session": "sess-1", "task": "t"}), s, &pages), Ok(()));
        assert_eq!(in_scope("chat_run", &json!({"session": "other", "task": "t"}), s, &pages), Err(OUT_OF_SCOPE));
        assert_eq!(in_scope("chat_run", &json!({"session": "sess-1"}), None, &pages), Err(OUT_OF_SCOPE), "no session known: refused");
        assert_eq!(in_scope("chat_revert", &json!({}), s, &pages), Err(OUT_OF_SCOPE));
        assert_eq!(in_scope("chat_diff", &json!({"scope": "branch"}), s, &pages), Ok(()));
        assert_eq!(in_scope("chat_diff", &json!({"session": "other"}), s, &pages), Err(OUT_OF_SCOPE));
        assert_eq!(in_scope("flow_plan", &json!({"slug": "mine"}), s, &pages), Ok(()));
        assert_eq!(in_scope("flow_plan", &json!({"slug": "theirs"}), s, &pages), Err(OUT_OF_SCOPE));
        assert_eq!(in_scope("flow_review", &json!({"id": "r1"}), s, &pages), Ok(()));
        assert_eq!(in_scope("flow_review", &json!({"id": "mine"}), s, &pages), Err(OUT_OF_SCOPE), "a plan's slug is not a review id");
        assert_eq!(in_scope("chat_refs", &json!({}), s, &pages), Ok(()));
    }

    #[test]
    fn chart_visuals_wait_on_the_extras_switch() {
        assert!(visual_allowed("v1.title", false));
        assert!(!visual_allowed("chart/r/i/1/k", false));
        assert!(visual_allowed("chart/r/i/1/k", true));
        assert!(!visual_allowed("../etc/passwd", true));
        assert!(!visual_allowed("", true));
    }
}
