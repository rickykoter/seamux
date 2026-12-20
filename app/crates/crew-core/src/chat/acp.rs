//! Agent Client Protocol (ACP) driver for `seamux chat-relay`: drives `agy acp`
//! over JSON-RPC 2.0 on stdio and translates its updates into `chat::model::Body`
//! events so every chat reader (Dock, Share, `chat-send`) works unchanged.

use super::model::{Body, Command as SlashCommand, TurnStatus};
use super::turns::Image;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

/// One model choice advertised by an ACP agent's `configOptions`, sent in
/// `hello` so the chat UI's model pill shows the agent's real models.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ModelOption {
    pub id: String,
    pub name: String,
}

/// An outgoing JSON-RPC request the relay is waiting on from the ACP agent.
#[derive(Debug)]
pub enum PendingRpc {
    Initialize,
    SessionNew,
    SessionLoad,
    Prompt { started: Instant },
    SetMode(String),
    SetConfig { config_id: String, value: String },
}

/// A permission request from the ACP agent (`session/request_permission`),
/// held until a client answers it.
#[derive(Clone, Debug)]
pub struct PendingPerm {
    pub rpc_id: Value,
    pub allow_option: String,
    pub deny_option: String,
}

/// What processing one ACP stdout line produced for the relay to act on.
#[derive(Default)]
pub struct Step {
    /// Chat events to record and broadcast.
    pub bodies: Vec<Body>,
    /// JSON-RPC lines to write back to the ACP agent's stdin (e.g. `session/new`
    /// right after `initialize`, or an error for an unsupported server request).
    pub send: Vec<Value>,
    /// A turn just finished: its status and short detail.
    pub turn_end: Option<(TurnStatus, String)>,
    /// `crew-hook chat` notification to send (`state`, `detail`), if any.
    pub crew_state: Option<(&'static str, String)>,
    /// Handshake just completed (session is ready to accept prompts).
    pub ready: bool,
    /// Handshake failed with this error.
    pub init_error: Option<String>,
}

/// Per-relay ACP session state.
pub struct Acp {
    pub cwd: String,
    pub resume: Option<String>,
    pub initial_model: Option<String>,
    pub session_id: String,
    pub ready: bool,
    pub init_error: Option<String>,
    pub agent_version: String,
    pub model: String,
    pub mode: String,
    pub effort: Option<String>,
    pub models: Vec<ModelOption>,
    pub efforts: Vec<String>,
    pub slash_commands: Vec<String>,

    next_rpc_id: u64,
    pending_rpc: HashMap<u64, PendingRpc>,
    pending_perms: HashMap<String, PendingPerm>,

    // Streaming block accumulators: (message_id, block_index, text).
    open_text: Option<(String, u64, String)>,
    open_thought: Option<(String, u64, String)>,
    msg_seq: u64,
    block_idx: u64,
    seen_tools: HashSet<String>,
    done_tools: HashSet<String>,

    // Context usage from `usage_update`, carried into `Body::Usage` at turn end.
    context_tokens: u64,
    context_window: u64,

    // Buffered replay during `session/load`.
    replaying: bool,
    replay_user_buf: String,
    replay_turns: u64,
    replay_bodies: Vec<Body>,
    replay_commands: Option<Vec<SlashCommand>>,
}

impl Acp {
    pub fn new(cwd: String, resume: Option<String>, initial_model: Option<String>) -> Self {
        Self {
            cwd,
            resume,
            initial_model,
            session_id: String::new(),
            ready: false,
            init_error: None,
            agent_version: String::new(),
            model: String::new(),
            mode: "default".into(),
            effort: None,
            models: Vec::new(),
            efforts: Vec::new(),
            slash_commands: Vec::new(),
            next_rpc_id: 1,
            pending_rpc: HashMap::new(),
            pending_perms: HashMap::new(),
            open_text: None,
            open_thought: None,
            msg_seq: 0,
            block_idx: 0,
            seen_tools: HashSet::new(),
            done_tools: HashSet::new(),
            context_tokens: 0,
            context_window: 0,
            replaying: false,
            replay_user_buf: String::new(),
            replay_turns: 0,
            replay_bodies: Vec::new(),
            replay_commands: None,
        }
    }

    fn alloc_rpc(&mut self, kind: PendingRpc) -> u64 {
        let id = self.next_rpc_id;
        self.next_rpc_id += 1;
        self.pending_rpc.insert(id, kind);
        id
    }

    /// Build the opening `initialize` JSON-RPC request.
    pub fn initialize_request(&mut self) -> Value {
        let id = self.alloc_rpc(PendingRpc::Initialize);
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": {"readTextFile": false, "writeTextFile": false},
                    "terminal": false
                },
                "clientInfo": {"name": "seamux-chat-relay", "version": env!("CARGO_PKG_VERSION")}
            }
        })
    }

    /// Build a `session/prompt` request for `text` and optional `images`.
    pub fn prompt_request(&mut self, text: &str, images: &[Image]) -> Value {
        let id = self.alloc_rpc(PendingRpc::Prompt { started: Instant::now() });
        let mut content = Vec::new();
        if !text.is_empty() {
            content.push(json!({"type": "text", "text": text}));
        }
        for img in images {
            content.push(json!({
                "type": "image",
                "data": &*img.data,
                "mimeType": img.media_type,
            }));
        }
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": self.session_id,
                "prompt": content,
            }
        })
    }

    /// Build a `session/cancel` notification.
    pub fn cancel_notification(&self) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": {"sessionId": self.session_id}
        })
    }

    /// Build a `session/set_mode` request, normalizing chat mode names to ACP's.
    pub fn set_mode_request(&mut self, chat_mode: &str) -> Value {
        let acp_mode = chat_to_acp_mode(chat_mode);
        let id = self.alloc_rpc(PendingRpc::SetMode(acp_mode.clone()));
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/set_mode",
            "params": {
                "sessionId": self.session_id,
                "modeId": acp_mode,
            }
        })
    }

    /// Build a `session/set_config_option` request (for `model` or `thought_level`).
    pub fn set_config_request(&mut self, config_id: &str, value: &str) -> Value {
        let id = self.alloc_rpc(PendingRpc::SetConfig { config_id: config_id.into(), value: value.into() });
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/set_config_option",
            "params": {
                "sessionId": self.session_id,
                "configId": config_id,
                "value": value,
            }
        })
    }

    /// Build a JSON-RPC response to a pending `session/request_permission`.
    pub fn permission_response(&mut self, request_id: &str, response: &Value) -> Result<Value, String> {
        let perm = self.pending_perms.remove(request_id).ok_or_else(|| "no such ACP permission request".to_string())?;
        let behavior = response.get("behavior").and_then(Value::as_str).unwrap_or("deny");
        let option_id = if behavior == "allow" { perm.allow_option } else { perm.deny_option };
        Ok(json!({
            "jsonrpc": "2.0",
            "id": perm.rpc_id,
            "result": {
                "outcome": {
                    "outcome": "selected",
                    "optionId": option_id,
                }
            }
        }))
    }

    /// Cancel any leftover pending permissions when a turn ends.
    pub fn clear_pending_perms(&mut self) {
        self.pending_perms.clear();
    }

    /// Process one JSON line from `agy acp`'s stdout.
    pub fn handle_line(&mut self, line: &str) -> Step {
        let mut step = Step::default();
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return step;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            step.bodies.push(Body::Raw { line: line.to_string() });
            return step;
        };

        let has_id = v.get("id").is_some_and(|x| !x.is_null());
        let method = v.get("method").and_then(Value::as_str);

        match (has_id, method) {
            // Response to one of our JSON-RPC requests.
            (true, None) => self.handle_response(&v, &mut step),
            // Server-initiated request (e.g. session/request_permission).
            (true, Some(m)) => self.handle_server_request(&v, m, &mut step),
            // Server notification (session/update).
            (false, Some(m)) => self.handle_notification(&v, m, &mut step),
            _ => step.bodies.push(Body::Raw { line: line.to_string() }),
        }
        step
    }

    fn handle_response(&mut self, v: &Value, step: &mut Step) {
        let Some(id) = v.get("id").and_then(Value::as_u64) else { return };
        let Some(kind) = self.pending_rpc.remove(&id) else { return };
        let err = v.get("error").map(rpc_error_text);
        let result = v.get("result");

        match kind {
            PendingRpc::Initialize => {
                if let Some(e) = err {
                    self.init_error = Some(format!("ACP initialize failed: {e}"));
                    step.init_error = self.init_error.clone();
                    return;
                }
                if let Some(ver) = result.and_then(|r| r.pointer("/agentInfo/version")).and_then(Value::as_str) {
                    self.agent_version = ver.to_string();
                }
                // Next step: session/load when resuming, else session/new.
                if let Some(sid) = self.resume.clone().filter(|s| !s.trim().is_empty()) {
                    self.replaying = true;
                    let req_id = self.alloc_rpc(PendingRpc::SessionLoad);
                    step.send.push(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "method": "session/load",
                        "params": {"sessionId": sid, "cwd": self.cwd, "mcpServers": []}
                    }));
                } else {
                    let req_id = self.alloc_rpc(PendingRpc::SessionNew);
                    step.send.push(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "method": "session/new",
                        "params": {"cwd": self.cwd, "mcpServers": []}
                    }));
                }
            }
            PendingRpc::SessionNew | PendingRpc::SessionLoad => {
                let is_load = matches!(kind, PendingRpc::SessionLoad);
                if let Some(e) = err {
                    self.replaying = false;
                    self.init_error = Some(format!("ACP {} failed: {e}", if is_load { "session/load" } else { "session/new" }));
                    step.init_error = self.init_error.clone();
                    return;
                }
                if let Some(r) = result {
                    if let Some(sid) = r.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        self.session_id = sid.to_string();
                    } else if let Some(sid) = self.resume.clone() {
                        self.session_id = sid;
                    }
                    self.apply_session_meta(r);
                }
                if is_load {
                    self.finish_replay(&mut step.bodies);
                }
                // Emit Init, any commands advertised during replay, and initial Effort.
                step.bodies.push(self.init_body());
                if let Some(commands) = self.replay_commands.take() {
                    step.bodies.push(Body::Commands { commands });
                }
                if let Some(level) = self.effort.clone() {
                    step.bodies.push(Body::Effort { level });
                }
                // If an initial model was requested, apply it now (splitting off
                // an optional effort suffix like `-high` if it matches a base model).
                if let Some(want) = self.initial_model.take().filter(|m| !m.trim().is_empty()) {
                    let (base, effort) = split_model_effort(&want, &self.models, &self.efforts);
                    if !base.is_empty() && base != self.model {
                        step.send.push(self.set_config_request("model", &base));
                    }
                    if let Some(ef) = effort {
                        if self.effort.as_deref() != Some(ef.as_str()) {
                            step.send.push(self.set_config_request("thought_level", &ef));
                        }
                    }
                }
                self.ready = true;
                step.ready = true;
            }
            PendingRpc::Prompt { started } => {
                self.flush_open(&mut step.bodies);
                self.pending_perms.clear();
                let duration_ms = started.elapsed().as_millis() as u64;
                if let Some(e) = err {
                    step.bodies.push(Body::ApiError {
                        error: "acp_error".into(),
                        status: None,
                        text: e.clone(),
                        parent: None,
                    });
                    step.bodies.push(Body::TurnEnd {
                        status: TurnStatus::Failed,
                        reason: e.clone(),
                        result: Some(e.clone()),
                        duration_ms,
                        num_turns: 1,
                        api_error_status: None,
                    });
                    step.turn_end = Some((TurnStatus::Failed, e));
                    return;
                }
                let stop = result.and_then(|r| r.get("stopReason")).and_then(Value::as_str).unwrap_or("end_turn");
                if let Some(u) = result.and_then(|r| r.get("usage")) {
                    step.bodies.push(Body::Usage {
                        input_tokens: u64_of(u, "inputTokens"),
                        output_tokens: u64_of(u, "outputTokens"),
                        cache_read_tokens: u64_of(u, "cachedReadTokens"),
                        cache_creation_tokens: u64_of(u, "cachedWriteTokens"),
                        cost_usd: 0.0,
                        context_tokens: self.context_tokens,
                        context_window: self.context_window,
                    });
                }
                let status = match stop {
                    "cancelled" => TurnStatus::Interrupted,
                    "end_turn" | "max_tokens" | "max_turn_requests" => TurnStatus::Completed,
                    _ => TurnStatus::Completed,
                };
                step.bodies.push(Body::TurnEnd {
                    status,
                    reason: stop.to_string(),
                    result: None,
                    duration_ms,
                    num_turns: 1,
                    api_error_status: None,
                });
                step.turn_end = Some((status, stop.to_string()));
            }
            PendingRpc::SetMode(mode) => {
                if let Some(e) = err {
                    step.bodies.push(Body::Note {
                        text: format!("Permission mode {mode} is not available here: {e}."),
                        parent: None,
                    });
                } else {
                    self.mode = acp_to_chat_mode(&mode);
                    step.bodies.push(self.init_body());
                }
            }
            PendingRpc::SetConfig { config_id, value } => {
                if let Some(e) = err {
                    step.bodies.push(Body::Note {
                        text: format!("Could not set {config_id} to {value}: {e}."),
                        parent: None,
                    });
                    return;
                }
                let prev_model = self.model.clone();
                let prev_effort = self.effort.clone();
                if let Some(opts) = result.and_then(|r| r.get("configOptions")).and_then(Value::as_array) {
                    self.apply_config_options(opts);
                } else if config_id == "model" {
                    self.model = value;
                } else if config_id == "thought_level" {
                    self.effort = Some(value);
                }
                if self.model != prev_model {
                    step.bodies.push(self.init_body());
                }
                if self.effort != prev_effort {
                    if let Some(level) = self.effort.clone() {
                        step.bodies.push(Body::Effort { level });
                    }
                }
            }
        }
    }

    fn handle_server_request(&mut self, v: &Value, method: &str, step: &mut Step) {
        let rpc_id = v.get("id").cloned().unwrap_or(Value::Null);
        if method != "session/request_permission" {
            step.send.push(json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "error": {"code": -32601, "message": format!("chat-relay does not implement {method}")}
            }));
            return;
        }
        let params = v.get("params").unwrap_or(&Value::Null);
        let tc = params.get("toolCall").unwrap_or(&Value::Null);
        let tool = tc.get("name").and_then(Value::as_str)
            .or_else(|| tc.get("title").and_then(Value::as_str))
            .unwrap_or("tool")
            .to_string();
        let input = tc.get("args").or_else(|| tc.get("rawInput")).cloned().unwrap_or_else(|| json!({}));
        let description = tc.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        let tool_use_id = tc.get("toolCallId").and_then(Value::as_str).map(str::to_string);

        let options = params.get("options").and_then(Value::as_array);
        let allow_option = options
            .and_then(|arr| arr.iter().find(|o| o.get("kind").and_then(Value::as_str).is_some_and(|k| k.starts_with("allow"))))
            .and_then(|o| o.get("optionId").and_then(Value::as_str))
            .unwrap_or("allow")
            .to_string();
        let deny_option = options
            .and_then(|arr| arr.iter().find(|o| o.get("kind").and_then(Value::as_str).is_some_and(|k| k.starts_with("reject"))))
            .and_then(|o| o.get("optionId").and_then(Value::as_str))
            .unwrap_or("deny")
            .to_string();

        let req_id = format!("acp-perm-{}", rpc_id_key(&rpc_id));
        self.pending_perms.insert(req_id.clone(), PendingPerm { rpc_id, allow_option, deny_option });

        step.bodies.push(Body::Permission {
            request_id: req_id,
            tool: tool.clone(),
            input,
            description,
            suggestions: json!([]),
            blocked_path: None,
            tool_use_id,
        });
        step.crew_state = Some(("needs_input", tool));
    }

    fn handle_notification(&mut self, v: &Value, method: &str, step: &mut Step) {
        if method != "session/update" {
            return;
        }
        let Some(upd) = v.pointer("/params/update") else { return };
        let kind = upd.get("sessionUpdate").and_then(Value::as_str).unwrap_or("");

        if self.replaying {
            self.handle_replay_update(kind, upd);
            return;
        }

        match kind {
            "agent_message_chunk" => {
                let text = upd.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                if text.is_empty() {
                    return;
                }
                self.flush_thought(&mut step.bodies);
                let msg_id = upd.get("messageId").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| {
                    self.open_text.as_ref().map(|(m, _, _)| m.clone()).unwrap_or_else(|| self.next_msg_id())
                });
                let same = self.open_text.as_ref().is_some_and(|(m, _, _)| m == &msg_id);
                if !same {
                    self.flush_text(&mut step.bodies);
                    let idx = self.next_block_idx();
                    step.bodies.push(Body::MessageStart { message_id: msg_id.clone(), parent: None });
                    self.open_text = Some((msg_id.clone(), idx, String::new()));
                }
                let (m, idx, buf) = self.open_text.as_mut().unwrap();
                buf.push_str(text);
                step.bodies.push(Body::TextDelta {
                    message_id: m.clone(),
                    index: *idx,
                    text: text.to_string(),
                    parent: None,
                });
            }
            "agent_thought_chunk" => {
                let text = upd.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                if text.is_empty() {
                    return;
                }
                self.flush_text(&mut step.bodies);
                let msg_id = upd.get("messageId").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| {
                    self.open_thought.as_ref().map(|(m, _, _)| m.clone()).unwrap_or_else(|| self.next_msg_id())
                });
                let same = self.open_thought.as_ref().is_some_and(|(m, _, _)| m == &msg_id);
                if !same {
                    self.flush_thought(&mut step.bodies);
                    let idx = self.next_block_idx();
                    step.bodies.push(Body::MessageStart { message_id: msg_id.clone(), parent: None });
                    self.open_thought = Some((msg_id.clone(), idx, String::new()));
                }
                let (m, idx, buf) = self.open_thought.as_mut().unwrap();
                buf.push_str(text);
                step.bodies.push(Body::ThinkingDelta {
                    message_id: m.clone(),
                    index: *idx,
                    text: text.to_string(),
                    parent: None,
                });
            }
            "tool_call" | "tool_call_update" => {
                self.flush_open(&mut step.bodies);
                let Some(call_id) = upd.get("toolCallId").and_then(Value::as_str) else { return };
                let name = upd.get("name").and_then(Value::as_str)
                    .or_else(|| upd.get("title").and_then(Value::as_str))
                    .unwrap_or("tool");
                let input = upd.get("args").or_else(|| upd.get("rawInput")).cloned().unwrap_or_else(|| json!({}));
                let status = upd.get("status").and_then(Value::as_str).unwrap_or("");

                if self.seen_tools.insert(call_id.to_string()) {
                    let message_id = self.next_msg_id();
                    step.bodies.push(Body::ToolCall {
                        id: call_id.to_string(),
                        name: name.to_string(),
                        input,
                        message_id,
                        parent: None,
                    });
                }
                if matches!(status, "completed" | "failed" | "cancelled") && self.done_tools.insert(call_id.to_string()) {
                    let content = tool_output_text(upd);
                    step.bodies.push(Body::ToolResult {
                        tool_use_id: call_id.to_string(),
                        content,
                        is_error: status != "completed",
                        parent: None,
                    });
                }
            }
            "available_commands_update" => {
                if let Some(arr) = upd.get("availableCommands").and_then(Value::as_array) {
                    let cmds: Vec<SlashCommand> = arr.iter().filter_map(|c| {
                        let name = c.get("name").and_then(Value::as_str)?.to_string();
                        let description = c.get("description").and_then(Value::as_str).unwrap_or("").to_string();
                        let argument_hint = c.pointer("/input/hint").and_then(Value::as_str).unwrap_or("").to_string();
                        Some(SlashCommand { name, description, argument_hint, builtin: false })
                    }).collect();
                    self.slash_commands = cmds.iter().map(|c| c.name.clone()).collect();
                    step.bodies.push(Body::Commands { commands: cmds });
                }
            }
            "current_mode_update" => {
                if let Some(m) = upd.get("currentModeId").and_then(Value::as_str) {
                    let next = acp_to_chat_mode(m);
                    if next != self.mode {
                        self.mode = next;
                        step.bodies.push(self.init_body());
                    }
                }
            }
            "config_option_update" => {
                let prev_model = self.model.clone();
                let prev_effort = self.effort.clone();
                let prev_mode = self.mode.clone();
                if let Some(opts) = upd.get("configOptions").and_then(Value::as_array) {
                    self.apply_config_options(opts);
                }
                if self.model != prev_model || self.mode != prev_mode {
                    step.bodies.push(self.init_body());
                }
                if self.effort != prev_effort {
                    if let Some(level) = self.effort.clone() {
                        step.bodies.push(Body::Effort { level });
                    }
                }
            }
            "usage_update" => {
                if let Some(used) = upd.get("used").and_then(Value::as_u64) {
                    self.context_tokens = used;
                }
                if let Some(size) = upd.get("size").and_then(Value::as_u64) {
                    self.context_window = size;
                }
            }
            // Session titles and informational updates need no chat feed noise.
            "session_info_update" | "plan" => {}
            _ => {}
        }
    }

    fn handle_replay_update(&mut self, kind: &str, upd: &Value) {
        match kind {
            "user_message_chunk" => {
                // Close any previous assistant block before starting a new user message.
                let mut tmp = Vec::new();
                self.flush_open(&mut tmp);
                self.replay_bodies.extend(tmp);
                let text = upd.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                self.replay_user_buf.push_str(text);
            }
            "agent_message_chunk" => {
                self.flush_replay_user();
                let text = upd.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                if text.is_empty() {
                    return;
                }
                let mut tmp = Vec::new();
                self.flush_thought(&mut tmp);
                self.replay_bodies.extend(tmp);
                let msg_id = upd.get("messageId").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| {
                    self.open_text.as_ref().map(|(m, _, _)| m.clone()).unwrap_or_else(|| self.next_msg_id())
                });
                let same = self.open_text.as_ref().is_some_and(|(m, _, _)| m == &msg_id);
                if !same {
                    let mut flushed = Vec::new();
                    self.flush_text(&mut flushed);
                    self.replay_bodies.extend(flushed);
                    let idx = self.next_block_idx();
                    self.replay_bodies.push(Body::MessageStart { message_id: msg_id.clone(), parent: None });
                    self.open_text = Some((msg_id, idx, String::new()));
                }
                self.open_text.as_mut().unwrap().2.push_str(text);
            }
            "agent_thought_chunk" => {
                self.flush_replay_user();
                let text = upd.pointer("/content/text").and_then(Value::as_str).unwrap_or("");
                if text.is_empty() {
                    return;
                }
                let mut tmp = Vec::new();
                self.flush_text(&mut tmp);
                self.replay_bodies.extend(tmp);
                let msg_id = upd.get("messageId").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| {
                    self.open_thought.as_ref().map(|(m, _, _)| m.clone()).unwrap_or_else(|| self.next_msg_id())
                });
                let same = self.open_thought.as_ref().is_some_and(|(m, _, _)| m == &msg_id);
                if !same {
                    let mut flushed = Vec::new();
                    self.flush_thought(&mut flushed);
                    self.replay_bodies.extend(flushed);
                    let idx = self.next_block_idx();
                    self.replay_bodies.push(Body::MessageStart { message_id: msg_id.clone(), parent: None });
                    self.open_thought = Some((msg_id, idx, String::new()));
                }
                self.open_thought.as_mut().unwrap().2.push_str(text);
            }
            "tool_call" | "tool_call_update" => {
                self.flush_replay_user();
                let mut tmp = Vec::new();
                self.flush_open(&mut tmp);
                self.replay_bodies.extend(tmp);
                let Some(call_id) = upd.get("toolCallId").and_then(Value::as_str) else { return };
                let name = upd.get("name").and_then(Value::as_str).unwrap_or("tool");
                let input = upd.get("args").or_else(|| upd.get("rawInput")).cloned().unwrap_or_else(|| json!({}));
                let status = upd.get("status").and_then(Value::as_str).unwrap_or("");
                if self.seen_tools.insert(call_id.to_string()) {
                    let message_id = self.next_msg_id();
                    self.replay_bodies.push(Body::ToolCall {
                        id: call_id.to_string(),
                        name: name.to_string(),
                        input,
                        message_id,
                        parent: None,
                    });
                }
                if matches!(status, "completed" | "failed" | "cancelled") && self.done_tools.insert(call_id.to_string()) {
                    self.replay_bodies.push(Body::ToolResult {
                        tool_use_id: call_id.to_string(),
                        content: tool_output_text(upd),
                        is_error: status != "completed",
                        parent: None,
                    });
                }
            }
            "available_commands_update" => {
                if let Some(arr) = upd.get("availableCommands").and_then(Value::as_array) {
                    let cmds: Vec<SlashCommand> = arr.iter().filter_map(|c| {
                        let name = c.get("name").and_then(Value::as_str)?.to_string();
                        let description = c.get("description").and_then(Value::as_str).unwrap_or("").to_string();
                        let argument_hint = c.pointer("/input/hint").and_then(Value::as_str).unwrap_or("").to_string();
                        Some(SlashCommand { name, description, argument_hint, builtin: false })
                    }).collect();
                    self.slash_commands = cmds.iter().map(|c| c.name.clone()).collect();
                    self.replay_commands = Some(cmds);
                }
            }
            "current_mode_update" => {
                if let Some(m) = upd.get("currentModeId").and_then(Value::as_str) {
                    self.mode = acp_to_chat_mode(m);
                }
            }
            "config_option_update" => {
                if let Some(opts) = upd.get("configOptions").and_then(Value::as_array) {
                    self.apply_config_options(opts);
                }
            }
            "usage_update" => {
                if let Some(used) = upd.get("used").and_then(Value::as_u64) {
                    self.context_tokens = used;
                }
                if let Some(size) = upd.get("size").and_then(Value::as_u64) {
                    self.context_window = size;
                }
            }
            _ => {}
        }
    }

    fn flush_replay_user(&mut self) {
        if self.replay_user_buf.is_empty() {
            return;
        }
        if self.replay_turns > 0 {
            self.replay_bodies.push(Body::TurnEnd {
                status: TurnStatus::Completed,
                reason: "end_turn".into(),
                result: None,
                duration_ms: 0,
                num_turns: 1,
                api_error_status: None,
            });
        }
        self.replay_turns += 1;
        let text = std::mem::take(&mut self.replay_user_buf);
        self.replay_bodies.push(Body::Sent {
            id: format!("h{}", self.replay_turns),
            text,
            sender: None,
            images: Vec::new(),
            steer: false,
        });
    }

    fn finish_replay(&mut self, out: &mut Vec<Body>) {
        self.replaying = false;
        self.flush_replay_user();
        let mut tmp = Vec::new();
        self.flush_open(&mut tmp);
        self.replay_bodies.extend(tmp);
        if self.replay_bodies.is_empty() {
            return;
        }
        if self.replay_turns > 0 {
            self.replay_bodies.push(Body::TurnEnd {
                status: TurnStatus::Completed,
                reason: "end_turn".into(),
                result: None,
                duration_ms: 0,
                num_turns: 1,
                api_error_status: None,
            });
        }
        let turns = self.replay_turns;
        let session_id = self.session_id.clone();
        out.push(Body::History { phase: "start".into(), session_id: session_id.clone(), turns, earlier: 0, partial: false });
        out.append(&mut self.replay_bodies);
        out.push(Body::History { phase: "end".into(), session_id, turns, earlier: 0, partial: false });
    }

    fn apply_session_meta(&mut self, r: &Value) {
        if let Some(m) = r.pointer("/modes/currentModeId").and_then(Value::as_str) {
            self.mode = acp_to_chat_mode(m);
        }
        if let Some(m) = r.pointer("/models/currentModelId").and_then(Value::as_str) {
            self.model = m.to_string();
        }
        if let Some(opts) = r.get("configOptions").and_then(Value::as_array) {
            self.apply_config_options(opts);
        }
    }

    fn apply_config_options(&mut self, opts: &[Value]) {
        for opt in opts {
            let id = opt.get("id").and_then(Value::as_str).unwrap_or("");
            let cur = opt.get("currentValue").and_then(Value::as_str);
            let choices = opt.get("options").and_then(Value::as_array);
            match id {
                "model" => {
                    if let Some(v) = cur {
                        self.model = v.to_string();
                    }
                    if let Some(arr) = choices {
                        self.models = arr.iter().filter_map(|o| {
                            let id = o.get("value").and_then(Value::as_str)?.to_string();
                            let name = o.get("name").and_then(Value::as_str).unwrap_or(&id).to_string();
                            Some(ModelOption { id, name })
                        }).collect();
                    }
                }
                "thought_level" => {
                    if let Some(v) = cur {
                        self.effort = Some(v.to_string());
                    }
                    if let Some(arr) = choices {
                        self.efforts = arr.iter().filter_map(|o| o.get("value").and_then(Value::as_str).map(str::to_string)).collect();
                    }
                }
                "mode" => {
                    if let Some(v) = cur {
                        self.mode = acp_to_chat_mode(v);
                    }
                }
                _ => {}
            }
        }
    }

    fn init_body(&self) -> Body {
        Body::Init {
            session_id: self.session_id.clone(),
            model: self.model.clone(),
            cwd: self.cwd.clone(),
            permission_mode: self.mode.clone(),
            claude_code_version: if self.agent_version.is_empty() { "agy".into() } else { format!("agy {}", self.agent_version) },
            tools: Vec::new(),
            slash_commands: self.slash_commands.clone(),
            terminal_slash_commands: Vec::new(),
        }
    }

    fn flush_text(&mut self, out: &mut Vec<Body>) {
        if let Some((message_id, index, text)) = self.open_text.take() {
            out.push(Body::Text { message_id, index, text, parent: None });
        }
    }

    fn flush_thought(&mut self, out: &mut Vec<Body>) {
        if let Some((message_id, index, text)) = self.open_thought.take() {
            out.push(Body::Thinking { message_id, index, text, parent: None });
        }
    }

    fn flush_open(&mut self, out: &mut Vec<Body>) {
        self.flush_thought(out);
        self.flush_text(out);
    }

    fn next_msg_id(&mut self) -> String {
        self.msg_seq += 1;
        format!("acp-m{}", self.msg_seq)
    }

    fn next_block_idx(&mut self) -> u64 {
        let i = self.block_idx;
        self.block_idx += 1;
        i
    }
}

/// Normalize ACP mode IDs (`accept-edits`) to chat model mode IDs (`acceptEdits`).
pub fn acp_to_chat_mode(m: &str) -> String {
    match m {
        "accept-edits" => "acceptEdits".into(),
        other => other.to_string(),
    }
}

/// Normalize chat model mode IDs (`acceptEdits`) to ACP mode IDs (`accept-edits`).
pub fn chat_to_acp_mode(m: &str) -> String {
    match m {
        "acceptEdits" => "accept-edits".into(),
        other => other.to_string(),
    }
}

/// Split an optional effort suffix (`gemini-4-neon-high` -> `("gemini-4-neon", Some("high"))`)
/// when the base matches an advertised `configOptions` model and the suffix matches an effort.
fn split_model_effort(want: &str, models: &[ModelOption], efforts: &[String]) -> (String, Option<String>) {
    if models.iter().any(|m| m.id == want) {
        return (want.to_string(), None);
    }
    for ef in efforts {
        let suffix = format!("-{ef}");
        if let Some(base) = want.strip_suffix(&suffix) {
            if models.iter().any(|m| m.id == base) {
                return (base.to_string(), Some(ef.clone()));
            }
        }
    }
    (want.to_string(), None)
}

fn rpc_error_text(e: &Value) -> String {
    let msg = e.get("message").and_then(Value::as_str).unwrap_or("unknown error");
    match e.get("code").and_then(Value::as_i64) {
        Some(c) => format!("{msg} (code {c})"),
        None => msg.to_string(),
    }
}

fn rpc_id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn u64_of(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn tool_output_text(upd: &Value) -> String {
    if let Some(arr) = upd.get("content").and_then(Value::as_array) {
        let parts: Vec<&str> = arr.iter().filter_map(|c| {
            c.pointer("/content/text").and_then(Value::as_str)
                .or_else(|| c.get("text").and_then(Value::as_str))
        }).collect();
        if !parts.is_empty() {
            return parts.join("\n");
        }
    }
    if let Some(raw) = upd.get("rawOutput") {
        if let Some(s) = raw.get("output").and_then(Value::as_str) {
            return s.to_string();
        }
        if let Some(s) = raw.as_str() {
            return s.to_string();
        }
        if !raw.is_null() {
            return raw.to_string();
        }
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handshake_and_turn_translate_to_chat_model() {
        let mut acp = Acp::new("/tmp/w".into(), None, None);
        let init = acp.initialize_request();
        assert_eq!(init["method"], "initialize");

        // Initialize response triggers session/new.
        let s = acp.handle_line(&json!({"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": 1, "agentInfo": {"version": "1.6.1"}}}).to_string());
        assert_eq!(s.send.len(), 1);
        assert_eq!(s.send[0]["method"], "session/new");

        // session/new populates models, efforts, mode, and emits Init + Effort.
        let s = acp.handle_line(&json!({
            "jsonrpc": "2.0", "id": 2,
            "result": {
                "sessionId": "sid-1",
                "modes": {"currentModeId": "accept-edits"},
                "configOptions": [
                    {"id": "model", "currentValue": "gemini-4-neon", "options": [{"value": "gemini-4-neon", "name": "Gemini Neon"}, {"value": "gemini-4-hydrogen", "name": "Gemini Hydrogen"}]},
                    {"id": "thought_level", "currentValue": "high", "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}]}
                ]
            }
        }).to_string());
        assert!(s.ready);
        assert_eq!(acp.session_id, "sid-1");
        assert_eq!(acp.mode, "acceptEdits");
        assert_eq!(acp.models.len(), 2);
        assert_eq!(acp.efforts, vec!["low", "high"]);
        assert!(matches!(&s.bodies[0], Body::Init { session_id, model, permission_mode, .. } if session_id == "sid-1" && model == "gemini-4-neon" && permission_mode == "acceptEdits"));
        assert!(matches!(&s.bodies[1], Body::Effort { level } if level == "high"));

        // Prompt + streaming chunks + permission + tool result + end_turn.
        let req = acp.prompt_request("hi", &[]);
        assert_eq!(req["method"], "session/prompt");

        let s = acp.handle_line(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "sid-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hel"}, "messageId": "step-1"}}}).to_string());
        assert!(matches!(&s.bodies[0], Body::MessageStart { message_id, .. } if message_id == "step-1"));
        assert!(matches!(&s.bodies[1], Body::TextDelta { text, .. } if text == "Hel"));

        let s = acp.handle_line(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "sid-1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "lo"}, "messageId": "step-1"}}}).to_string());
        assert!(matches!(&s.bodies[0], Body::TextDelta { text, .. } if text == "lo"));

        // Permission request from server.
        let s = acp.handle_line(&json!({
            "jsonrpc": "2.0", "id": "p1", "method": "session/request_permission",
            "params": {
                "sessionId": "sid-1",
                "toolCall": {"toolCallId": "c1", "name": "run_command", "args": {"CommandLine": "ls"}, "title": "ls"},
                "options": [{"optionId": "allow", "kind": "allow_once"}, {"optionId": "deny", "kind": "reject_once"}]
            }
        }).to_string());
        assert_eq!(s.crew_state, Some(("needs_input", "run_command".into())));
        let Body::Permission { request_id, tool, .. } = &s.bodies[0] else { panic!("expected permission") };
        assert_eq!(tool, "run_command");
        let resp = acp.permission_response(request_id, &json!({"behavior": "allow"})).unwrap();
        assert_eq!(resp["id"], "p1");
        assert_eq!(resp["result"]["outcome"]["optionId"], "allow");

        // Prompt finishes: flushes open text as Text, emits Usage + TurnEnd.
        let s = acp.handle_line(&json!({"jsonrpc": "2.0", "id": 3, "result": {"stopReason": "end_turn", "usage": {"inputTokens": 100, "outputTokens": 20}}}).to_string());
        assert!(matches!(&s.bodies[0], Body::Text { text, .. } if text == "Hello"));
        assert!(matches!(&s.bodies[1], Body::Usage { input_tokens: 100, output_tokens: 20, .. }));
        assert!(matches!(&s.bodies[2], Body::TurnEnd { status: TurnStatus::Completed, .. }));
        assert_eq!(s.turn_end.map(|(st, _)| st), Some(TurnStatus::Completed));
    }

    #[test]
    fn session_load_brackets_replayed_history() {
        let mut acp = Acp::new("/tmp/w".into(), Some("old-sid".into()), None);
        let _ = acp.initialize_request();
        let s = acp.handle_line(&json!({"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": 1}}).to_string());
        assert_eq!(s.send[0]["method"], "session/load");

        acp.handle_line(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "ping"}}}}).to_string());
        acp.handle_line(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "po"}, "messageId": "step-1"}}}).to_string());
        acp.handle_line(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "ng"}, "messageId": "step-1"}}}).to_string());
        acp.handle_line(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "tool_call", "toolCallId": "tc1", "name": "run_command", "args": {"CommandLine": "ls"}}}}).to_string());
        acp.handle_line(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc1", "status": "completed", "rawOutput": {"output": "a.txt"}}}}).to_string());
        acp.handle_line(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "available_commands_update", "availableCommands": [{"name": "compact", "description": "Compact"}]}}}).to_string());
        let s = acp.handle_line(&json!({"jsonrpc": "2.0", "id": 2, "result": {"sessionId": "old-sid"}}).to_string());
        assert!(s.ready);
        assert!(matches!(&s.bodies[0], Body::History { phase, turns: 1, .. } if phase == "start"));
        assert!(matches!(&s.bodies[1], Body::Sent { text, .. } if text == "ping"));
        // Merged chunks become one Text block.
        assert!(matches!(&s.bodies[3], Body::Text { text, .. } if text == "pong"));
        // Missing status on tool_call waited for tool_call_update's real output.
        assert!(matches!(&s.bodies[4], Body::ToolCall { id, .. } if id == "tc1"));
        assert!(matches!(&s.bodies[5], Body::ToolResult { tool_use_id, content, is_error: false, .. } if tool_use_id == "tc1" && content == "a.txt"));
        assert!(matches!(&s.bodies[7], Body::History { phase, turns: 1, .. } if phase == "end"));
        assert!(matches!(&s.bodies[8], Body::Init { session_id, slash_commands, .. } if session_id == "old-sid" && slash_commands == &vec!["compact".to_string()]));
        assert!(matches!(&s.bodies[9], Body::Commands { commands } if commands.len() == 1 && commands[0].name == "compact"));
    }

    #[test]
    fn split_model_effort_handles_suffixed_cli_model_ids() {
        let models = vec![ModelOption { id: "gemini-4-neon".into(), name: "Gemini Neon".into() }];
        let efforts = vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()];
        assert_eq!(split_model_effort("gemini-4-neon-high", &models, &efforts), ("gemini-4-neon".into(), Some("high".into())));
        assert_eq!(split_model_effort("gemini-4-neon", &models, &efforts), ("gemini-4-neon".into(), None));
    }
}
