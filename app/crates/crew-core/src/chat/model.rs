//! The chat event model: what a chat pane's page reads, made from the lines
//! `claude -p --output-format stream-json` prints.
//!
//! stream-json is Claude Code's wire format and moves between releases; this
//! module is the one place that follows it (ADR: the chat UI reads our own
//! versioned event model). Every page, the relay's replay log and the child
//! plans read `Event`. A line this parser does not know becomes `Body::Raw`,
//! shown plainly, never dropped. Lines it knows and has nothing to show for
//! (a block's stop, signature deltas, thinking-token estimates) make no event.
//!
//! Each event has a sequence number, given by the `Parser` in the order the
//! events were made, and the line it came from (`raw`), so a reader can dedupe
//! after a reattach and a parser fix can be checked against the original.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The model's version. A reader refuses a relay whose version differs.
pub const VERSION: u32 = 1;

/// An image that went with a message, as events name it: never its bytes.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ImageMeta {
    pub media_type: String,
    pub size: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Event {
    pub seq: u64,
    #[serde(flatten)]
    pub body: Body,
    /// The stream-json line this event was made from, on the first event a
    /// line makes (the rest of that line's events follow it in seq). None for
    /// later events of the same line, for a Raw event that holds the whole
    /// line in its body, and for events the relay makes itself (answered, queued, sent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
    /// When Claude wrote the line this event came from, in milliseconds
    /// since the epoch: its `timestamp` (messages) or `written_at` (system
    /// lines). None for a line with neither (stream deltas) and for events
    /// the relay makes itself. Claude's wall clock: order by seq, never by
    /// this. Added within VERSION 1; a reader that does not know it skips it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
}

/// A task's running totals (task_progress and task_notification's usage).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct TaskUsage {
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub tool_uses: u64,
    #[serde(default)]
    pub duration_ms: u64,
}

/// One phase of a workflow run, as its script's meta names it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct WorkflowPhase {
    pub index: u64,
    pub title: String,
}

/// One agent of a workflow run, from a workflow_progress row.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct WorkflowAgent {
    /// The run's own number for the agent (workflow_agent_tool_calls names it).
    pub index: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub label: String,
    /// The phase's index, 0 when the agent names none.
    #[serde(default)]
    pub phase: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub phase_title: String,
    /// Claude's word: start, progress, done or error (others pass through).
    pub state: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    /// Milliseconds since the epoch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub tool_calls: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub last_tool: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub last_summary: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub result: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
}

/// A workflow run's phases and agents: the whole list, when Claude sends it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct WorkflowProgress {
    #[serde(default)]
    pub phases: Vec<WorkflowPhase>,
    #[serde(default)]
    pub agents: Vec<WorkflowAgent>,
}

/// A slash command or skill, from initialize or commands_changed.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Command {
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub argument_hint: String,
    #[serde(default)]
    pub builtin: bool,
}

/// How a turn ended.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TurnStatus {
    Completed,
    Interrupted,
    Failed,
    Limited,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Body {
    /// The session's setup. Claude Code sends one at the start of every turn,
    /// so a reader treats it as an update, not a new session.
    Init {
        session_id: String,
        model: String,
        cwd: String,
        permission_mode: String,
        claude_code_version: String,
        tools: Vec<String>,
        slash_commands: Vec<String>,
        /// Commands that only work in a terminal: the slash menu marks them.
        terminal_slash_commands: Vec<String>,
    },
    /// The full command and skill list (initialize, commands_changed).
    Commands { commands: Vec<Command> },
    /// Claude Code's answer to a control request the relay sent.
    ControlAck {
        request_id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// What the session is doing ("requesting", "compacting"), or None when idle.
    Status { status: Option<String> },
    /// The effort claude applies to the next turn, as the relay read it
    /// (get_settings' applied effort): from settings, a model's own
    /// setting, /effort or the chat's pill. The relay makes it, on a change.
    Effort { level: String },
    /// The chat fell asleep (its claude is stopped until something needs
    /// it) or woke, and when (ms since the epoch). The relay makes it.
    Sleep { asleep: bool, at: u64 },
    /// Remote Control: claude's bridge state ("ready", "connected",
    /// "failed", "policy_disabled"; the relay adds "connecting" and "off"),
    /// and the claude.ai link once one is known. An empty state keeps the
    /// one before (an answer that only brings the link).
    Remote {
        state: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    /// A plugin's status line (seamux-mods' cache and context line).
    StatusLine { plugin: String, text: Option<String> },
    /// The band above the prompt as the mods draw it now (chat::band): a
    /// Claude Code render tree, or None when it is empty. The relay makes
    /// it from the ui_render answers it asks for.
    Band { tree: Option<Value> },
    MessageStart {
        message_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    TextDelta {
        message_id: String,
        index: u64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    ThinkingDelta {
        message_id: String,
        index: u64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// A finished text block. It replaces the deltas with the same message
    /// id and index.
    Text {
        message_id: String,
        index: u64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// A finished thinking block; replaces its deltas as Text does.
    Thinking {
        message_id: String,
        index: u64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    ToolCall {
        id: String,
        name: String,
        input: Value,
        message_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    ToolResult {
        tool_use_id: String,
        content: String,
        is_error: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// A hook (PreToolUse and kin) refused a tool call: its own card.
    HookOutcome {
        tool_use_id: String,
        decision: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// Claude Code refused a tool call without asking the person
    /// (`system/permission_denied`): auto mode, a deny rule, a safety check.
    /// `by` is its word for what decided ("safetyCheck", "classifier",
    /// "rule", "mode", ...), `reason` that decider's own words, else what
    /// Claude was told. A hook's refusal is a HookOutcome instead. Added
    /// within version 1: an older page shows it as raw.
    PermissionDenied {
        tool_use_id: String,
        tool: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        by: String,
        reason: String,
    },
    /// A hook started or finished (SessionStart and the other lifecycle hooks
    /// Claude Code reports).
    Hook {
        phase: String,
        hook_id: String,
        name: String,
        event: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outcome: Option<String>,
    },
    /// Claude asks to use a tool: a permission card.
    Permission {
        request_id: String,
        tool: String,
        input: Value,
        description: String,
        suggestions: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        blocked_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
    },
    /// Claude asks the person a question (AskUserQuestion): a question card.
    Question {
        request_id: String,
        questions: Value,
        input: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
    },
    /// Claude withdrew a permission or question it had asked (an interrupt,
    /// usually): its card closes unanswered.
    Cancelled { request_id: String },
    /// A permission or question was answered (made by the relay; the first
    /// answer wins and every client hears it).
    Answered {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        by: Option<String>,
        /// What the answer said, for a card drawn after it (a reload, a
        /// late client): its behavior, a denial's message, a kept rule, a
        /// question's answers. The tool's input is left out.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answer: Option<Value>,
    },
    /// A message the person sent (made by the relay), with who sent it.
    /// `steer`: it went into the running turn. `images` name what went with
    /// it, never their bytes.
    Sent {
        id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sender: Option<Value>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<ImageMeta>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        steer: bool,
    },
    /// A message waiting for the turn to end (made by the relay). `held` is
    /// set after a Stop: it waits for the person to send or cancel it.
    Queued {
        id: String,
        text: String,
        held: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sender: Option<Value>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<ImageMeta>,
    },
    /// A queued message left the queue: sent, or cancelled.
    Unqueued { id: String, sent: bool },
    /// A command the person ran from the chat's command mode, in the pane's
    /// companion shell (made by the relay from the app's `shell` op, so it
    /// keeps its place in the feed). Claude never sees it unless the person
    /// sends it. `state` is "run", then "done" (with `code`, None when it is
    /// unknown) or "lost" (its end was not seen: the shell went, or its output did). `out` is the
    /// output's tail; `more` counts the lines cut above it.
    Shell {
        id: String,
        cmd: String,
        state: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<i32>,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        out: String,
        #[serde(default, skip_serializing_if = "is_zero")]
        more: u64,
        #[serde(default, skip_serializing_if = "is_zero")]
        ms: u64,
    },
    /// A side question the person asked the Bosun from the chat (`/btw`),
    /// made by the relay from the app's `aside` op. Claude never sees it.
    /// `state` is "asking", then "answered" (with `answer` and the Bosun's
    /// `sources`) or "failed" (with `why`).
    Aside {
        id: String,
        question: String,
        state: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        answer: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        sources: Vec<Value>,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        why: String,
    },
    /// Text the session itself put in the conversation: a compaction summary,
    /// a local command's output, an interrupt marker.
    Note {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// A notice Claude Code or a hook puts in the feed (`system/informational`):
    /// `content` is the message, `level` its severity ("notice", "info",
    /// "warning", "error", ...). Added within version 1: an older page shows
    /// it as raw.
    Informational {
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        level: Option<String>,
    },
    /// A subagent or background task changed.
    Task {
        phase: String,
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        description: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        /// local_agent, local_workflow, local_bash and kin, on task_started
        /// and task_notification.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workflow_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<TaskUsage>,
        /// The tool a subagent used last; a workflow names its newest agent's
        /// label here instead.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_tool: Option<String>,
        /// When the task ended (task_updated's patch), ms since the epoch.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        end: Option<u64>,
        /// A workflow's phases and agents, when this line carries the list.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workflow: Option<WorkflowProgress>,
        /// Between full lists: each workflow agent's tool-call count, by its index.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        agent_calls: Vec<(u64, u64)>,
    },
    /// The background tasks still running, after any change.
    Background { count: u64, tasks: Value },
    Compact {
        trigger: String,
        pre_tokens: u64,
        post_tokens: u64,
    },
    RateLimit { status: String, info: Value },
    /// Claude retries an API call mid-turn (`system/api_retry`): which try,
    /// of how many, after how long, and the error that made it retry.
    ApiRetry {
        attempt: u64,
        max_retries: u64,
        retry_delay_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_status: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        /// The API had sent nothing for this long when claude gave up on
        /// the call (the line's no_response): a stall, not a refusal.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        waited_ms: Option<u64>,
    },
    /// The API refused or failed a call and claude stopped retrying: the
    /// assistant line Claude Code writes in the reply's place. `error` is
    /// its word for the kind ("overloaded", "rate_limit",
    /// "authentication_failed", "server_error", ...), `text` what it would
    /// print. Added within version 1: an older page shows it as raw.
    ApiError {
        error: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<u64>,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// Where claude is with a user message that carried a uuid (a steer):
    /// queued, started or completed (claude's command_lifecycle).
    Command { command_uuid: String, state: String },
    Usage {
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
        cache_creation_tokens: u64,
        cost_usd: f64,
        /// How full the context was at the turn's last model call (its
        /// input, cache read and written): the sums above add every call
        /// of the turn. 0 when claude gave no per-call usage. Added within
        /// version 1.
        #[serde(default, skip_serializing_if = "is_zero")]
        context_tokens: u64,
        /// The main model's context window (modelUsage.contextWindow), 0
        /// when not given. Added within version 1.
        #[serde(default, skip_serializing_if = "is_zero")]
        context_window: u64,
    },
    TurnEnd {
        status: TurnStatus,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        duration_ms: u64,
        num_turns: u64,
        /// The HTTP status of the API error that ended the turn, when one
        /// did. Added within version 1.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        api_error_status: Option<u64>,
    },
    /// A snapshot of the worktree before or after a turn (made by the
    /// relay; chat::turns). `commit` is the snapshot, kept under
    /// refs/regatta/chat/<session>/<turn>-<phase>; `error` says why there is
    /// none. Added within version 1: an older page shows it as raw.
    Checkpoint {
        turn: String,
        sent_id: String,
        phase: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// claude's predicted next prompt, after a turn's result
    /// (--prompt-suggestions; chat turns). Added within version 1.
    Suggestion { text: String },
    /// How long a running tool call has run (claude's tool_progress).
    /// `tool_use_id` is the call it is about: for a heartbeat (a background
    /// Agent call's "still going"), claude names it as the line's parent,
    /// and the line's own id is made up. `parent` is the subagent call
    /// that made the call, for a call inside one. Added within version 1:
    /// an older page shows it as raw.
    ToolProgress {
        tool_use_id: String,
        tool_name: String,
        elapsed_s: f64,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        heartbeat: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// The bounds of a resumed session's earlier turns, read from its
    /// transcript by the relay before claude starts (chat::history).
    /// `phase` is "start" or "end"; `turns` is how many follow, `earlier`
    /// how many older ones were left out. A page that already holds the
    /// feed skips what lies between. Added within version 1: an older page
    /// shows the bounds as raw.
    History {
        phase: String,
        session_id: String,
        turns: u64,
        #[serde(default, skip_serializing_if = "is_zero")]
        earlier: u64,
        /// Only the transcript's tail was read: older turns exist, uncounted.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        partial: bool,
    },
    /// A line this parser does not know.
    Raw { line: String },
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// When Claude wrote a line: `timestamp` on messages, `written_at` on
/// system lines, as ms since the epoch.
fn line_time(v: &Value) -> Option<u64> {
    ["timestamp", "written_at"]
        .iter()
        .find_map(|k| v.get(*k).and_then(Value::as_str).and_then(crate::py::iso_timestamp).filter(|t| *t > 0.0))
        .map(|t| (t * 1000.0).round() as u64)
}

fn informational(content: String, level: Option<String>) -> Vec<Body> {
    let content = clip_text(content);
    if content.trim().is_empty() {
        Vec::new()
    } else {
        vec![Body::Informational { content, level }]
    }
}

/// Claude Code's safeguards declined a message: its own words for it, or
/// plain ones when it sent none.
fn model_refusal(v: &Value) -> Vec<Body> {
    let text = os(v, "content").filter(|c| !c.trim().is_empty()).unwrap_or_else(|| {
        let from = s(v, "original_model");
        match os(v, "fallback_model").filter(|m| !m.is_empty()) {
            Some(to) => format!("{from} declined this message. {to} is answering instead."),
            None => format!("{from} declined this message, and no other model took it up."),
        }
    });
    informational(text, Some("warning".into()))
}

/// What the session could not save when the disk filled up.
fn writes_lost(v: &Value) -> Vec<Body> {
    let why = match s(v, "error_code").as_str() {
        "ENOSPC" => "the disk was full".to_string(),
        "EDQUOT" => "the disk quota was used up".to_string(),
        "" => "a write failed".to_string(),
        code => format!("a write failed ({code})"),
    };
    let lost = strs(v, "lost");
    let mut out = Vec::new();
    if lost.iter().any(|l| l == "transcript") {
        out.push("Part of this conversation was not saved, so a resume may miss it");
    }
    if lost.iter().any(|l| l == "global_config") {
        out.push("Changes to ~/.claude.json were not saved");
    }
    if out.is_empty() {
        out.push("Some of this session was not saved");
    }
    informational(format!("{}: {why}.", out.join(". ")), Some("error".into()))
}

fn files_persisted(v: &Value) -> Vec<Body> {
    let failed: Vec<String> = v
        .get("failed")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|f| {
            let name = s(f, "filename");
            let err = s(f, "error");
            if name.is_empty() && err.is_empty() {
                None
            } else if err.is_empty() {
                Some(name)
            } else if name.is_empty() {
                Some(err)
            } else {
                Some(format!("{name}: {err}"))
            }
        })
        .collect();
    if failed.is_empty() {
        Vec::new()
    } else {
        informational(format!("Failed to persist files: {}", failed.join(", ")), Some("warning".into()))
    }
}

fn auth_status(v: &Value) -> Vec<Body> {
    if let Some(err) = os(v, "error").filter(|e| !e.trim().is_empty()) {
        return informational(format!("Authentication error: {err}"), Some("error".into()));
    }
    let out: Vec<String> = strs(v, "output").into_iter().filter(|l| !l.trim().is_empty()).collect();
    if out.is_empty() {
        Vec::new()
    } else {
        informational(out.join("\n"), Some("notice".into()))
    }
}

/// A tool_progress line: which call it is about, and for how long it has
/// run. None (shown raw) when it names no call.
fn tool_progress(v: &Value, parent: Option<String>) -> Option<Vec<Body>> {
    let heartbeat = v.get("heartbeat").and_then(Value::as_bool).unwrap_or(false);
    let parent = parent.filter(|p| !p.is_empty());
    let (tool_use_id, parent) = if heartbeat { (parent?, None) } else { (os(v, "tool_use_id").filter(|t| !t.is_empty())?, parent) };
    let elapsed_s = v.get("elapsed_time_seconds").and_then(Value::as_f64).filter(|e| e.is_finite() && *e >= 0.0).unwrap_or(0.0);
    Some(vec![Body::ToolProgress { tool_use_id, tool_name: s(v, "tool_name"), elapsed_s, heartbeat, parent }])
}

/// A workflow_progress list's phases and agents; log rows and kinds this
/// model does not know are left out.
fn workflow_progress(rows: &[Value]) -> WorkflowProgress {
    let mut w = WorkflowProgress::default();
    let on = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64);
    for r in rows {
        match r.get("type").and_then(Value::as_str) {
            Some("workflow_phase") => w.phases.push(WorkflowPhase { index: n(r, "index"), title: s(r, "title") }),
            Some("workflow_agent") => w.agents.push(WorkflowAgent {
                index: n(r, "index"),
                id: s(r, "agentId"),
                label: s(r, "label"),
                phase: n(r, "phaseIndex"),
                phase_title: s(r, "phaseTitle"),
                state: s(r, "state"),
                model: s(r, "model"),
                started_at: on(r, "startedAt"),
                last_at: on(r, "lastProgressAt"),
                duration_ms: on(r, "durationMs"),
                tokens: n(r, "tokens"),
                tool_calls: n(r, "toolCalls"),
                last_tool: s(r, "lastToolName"),
                last_summary: clip_text(s(r, "lastToolSummary")),
                result: clip_text(s(r, "resultPreview")),
                error: match r.get("error") {
                    Some(Value::String(e)) => clip_text(e.clone()),
                    Some(e) if !e.is_null() => clip_text(e.to_string()),
                    _ => String::new(),
                },
            }),
            _ => {}
        }
    }
    w
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn os(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::to_string)
}

fn n(v: &Value, k: &str) -> u64 {
    v.get(k).and_then(Value::as_u64).unwrap_or(0)
}

fn strs(v: &Value, k: &str) -> Vec<String> {
    v.get(k)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// The most bytes of a tool result's text, or of an event's raw line, an
/// event keeps: the relay holds its replay in memory, and every window gets
/// each event. The session's transcript keeps the whole of both.
pub const TEXT_MAX: usize = 64 * 1024;

/// `s`, cut to TEXT_MAX bytes at a char boundary, saying how much went.
pub fn clip_text(s: String) -> String {
    if s.len() <= TEXT_MAX {
        return s;
    }
    let mut end = TEXT_MAX;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… ({} more bytes left out here; the session's transcript has them)", &s[..end], s.len() - end)
}

/// A tool result's content as text: a string, or the text of its blocks;
/// cut to TEXT_MAX.
fn content_text(c: &Value) -> String {
    clip_text(match c {
        Value::String(t) => t.clone(),
        Value::Array(a) => a
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    })
}

fn commands(v: &Value) -> Vec<Command> {
    v.as_array()
        .map(|a| {
            a.iter()
                .map(|c| Command {
                    name: s(c, "name"),
                    description: s(c, "description"),
                    argument_hint: s(c, "argumentHint"),
                    builtin: c.get("builtin").and_then(Value::as_bool).unwrap_or(false),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// How a `result` line's turn ended. Claude Code marks an abort with
/// error_during_execution and a terminal_reason of aborted_*; a usage limit
/// comes as an error with status 429 or a limit message.
fn turn_status(v: &Value) -> TurnStatus {
    let reason = s(v, "terminal_reason");
    let is_error = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
    if reason.starts_with("aborted") {
        return TurnStatus::Interrupted;
    }
    if !is_error && s(v, "subtype") == "success" {
        return TurnStatus::Completed;
    }
    let text = s(v, "result").to_lowercase();
    // 429 is the API's own word for a limit; a usage-limit message is how
    // Claude Code words the subscription's. A failure that only quotes
    // "rate limit" is a failure.
    if n(v, "api_error_status") == 429 || text.contains("usage limit") {
        return TurnStatus::Limited;
    }
    if s(v, "subtype") == "error_during_execution" && reason.is_empty() {
        return TurnStatus::Interrupted;
    }
    TurnStatus::Failed
}

/// Turns stream-json lines into events, numbering them.
#[derive(Default)]
pub struct Parser {
    next: u64,
    /// The message each stream_event belongs to, by its parent (subagents
    /// stream beside the main thread).
    current: std::collections::HashMap<Option<String>, String>,
    /// The index of the block streaming now, by parent: the finished block
    /// Claude Code prints next is that one.
    block: std::collections::HashMap<Option<String>, u64>,
    /// The last text of each notification, by its key: Claude Code sends
    /// one again while it still holds.
    notified: std::collections::HashMap<String, String>,
    /// The /goal set now, by its condition: its line comes again on every
    /// try.
    goal: Option<String>,
    /// What the main thread's last request read, this turn.
    last_input: u64,
    /// The chat runs on Ollama, whose results don't list their requests:
    /// the context is then `last_input`.
    pub local: bool,
}

impl Parser {
    /// A parser whose first event is numbered `next`.
    pub fn starting_at(next: u64) -> Self {
        Self { next, ..Default::default() }
    }

    /// The number the next event will get.
    pub fn next_seq(&self) -> u64 {
        self.next
    }

    /// Number an event the relay makes itself.
    pub fn stamp(&mut self, body: Body) -> Event {
        let seq = self.next;
        self.next += 1;
        Event { seq, body, raw: None, at: None }
    }

    /// The events one line makes (none for a line with nothing to show).
    pub fn line(&mut self, line: &str) -> Vec<Event> {
        let line = line.trim();
        if line.is_empty() {
            return Vec::new();
        }
        let (bodies, at) = match serde_json::from_str::<Value>(line) {
            Ok(v) => (self.bodies(&v).unwrap_or_else(|| vec![Body::Raw { line: line.to_string() }]), line_time(&v)),
            Err(_) => (vec![Body::Raw { line: line.to_string() }], None),
        };
        bodies
            .into_iter()
            .enumerate()
            .map(|(i, body)| {
                let seq = self.next;
                self.next += 1;
                // A Raw event for the whole line already holds it; one for a
                // single unknown block does not, so the line rides on it.
                let whole = matches!(&body, Body::Raw { line: l } if l == line);
                let raw = (i == 0 && !whole).then(|| clip_text(line.to_string()));
                Event { seq, body, raw, at }
            })
            .collect()
    }

    /// None: a line this parser does not know.
    fn bodies(&mut self, v: &Value) -> Option<Vec<Body>> {
        let parent = os(v, "parent_tool_use_id");
        match v.get("type")?.as_str()? {
            "system" => self.system(v),
            "stream_event" => self.stream(v.get("event")?, parent),
            "assistant" => Some(match api_error(v, &parent) {
                Some(e) => vec![e],
                None => self.assistant(v.get("message")?, parent),
            }),
            "user" => Some(user(v, parent)),
            "control_request" => control_request(v),
            "control_response" => control_response(v.get("response")?),
            "control_cancel_request" => Some(vec![Body::Cancelled { request_id: s(v, "request_id") }]),
            "rate_limit_event" => {
                let info = v.get("rate_limit_info")?.clone();
                Some(vec![Body::RateLimit { status: s(&info, "status"), info }])
            }
            "result" => {
                let read = std::mem::take(&mut self.last_input);
                Some(result(v, if self.local { read } else { 0 }))
            }
            "prompt_suggestion" => Some(vec![Body::Suggestion { text: s(v, "suggestion") }]),
            "command_lifecycle" => Some(vec![Body::Command { command_uuid: s(v, "command_uuid"), state: s(v, "state") }]),
            "tool_progress" => tool_progress(v, parent),
            "auth_status" => Some(auth_status(v)),
            "active_goal" => Some(self.goal(v.get("value").unwrap_or(&Value::Null))),
            // The init after it carries the new session's id, and the page
            // marks the seam there. What was said before it can be said again.
            "conversation_reset" => {
                self.notified.clear();
                self.goal = None;
                Some(Vec::new())
            }
            "tool_use_summary" | "keep_alive" => Some(Vec::new()),
            _ => None,
        }
    }

    /// A /goal set, tried once more, or gone (met or cleared: the line does
    /// not say which).
    fn goal(&mut self, g: &Value) -> Vec<Body> {
        let now = g.is_object().then(|| s(g, "condition"));
        let had = std::mem::replace(&mut self.goal, now.clone());
        let text = match (had, now) {
            (None, None) => return Vec::new(),
            (Some(_), None) => "The goal is met or cleared.".to_string(),
            (Some(a), Some(b)) if a == b => match os(g, "last_reason").filter(|r| !r.trim().is_empty()) {
                Some(r) => format!("Not met yet (try {}): {r}", n(g, "iterations")),
                None => return Vec::new(),
            },
            (_, Some(new)) => new,
        };
        informational(text, Some("goal".into()))
    }

    /// A short notice Claude Code's terminal would flash. A low-priority one
    /// is a tip, and one said already is not said again.
    fn notification(&mut self, v: &Value) -> Vec<Body> {
        let text = s(v, "text");
        if s(v, "priority") == "low" || self.notified.insert(s(v, "key"), text.clone()).as_ref() == Some(&text) {
            return Vec::new();
        }
        let level = match s(v, "color").as_str() {
            "error" => "error",
            "warning" => "warning",
            _ => "notice",
        };
        informational(text, Some(level.into()))
    }

    fn system(&mut self, v: &Value) -> Option<Vec<Body>> {
        Some(match v.get("subtype")?.as_str()? {
            "init" => vec![Body::Init {
                session_id: s(v, "session_id"),
                model: s(v, "model"),
                cwd: s(v, "cwd"),
                permission_mode: s(v, "permissionMode"),
                claude_code_version: s(v, "claude_code_version"),
                tools: strs(v, "tools"),
                slash_commands: strs(v, "slash_commands"),
                terminal_slash_commands: strs(v, "terminal_slash_commands"),
            }],
            "commands_changed" => vec![Body::Commands { commands: commands(v.get("commands")?) }],
            "status" => vec![Body::Status { status: os(v, "status") }],
            "bridge_state" => vec![Body::Remote {
                state: s(v, "state"),
                url: None,
                detail: os(v, "detail").or_else(|| os(v, "failure_kind")),
            }],
            "bridge_status" => {
                if let Some(url) = os(v, "url").filter(|u| !u.is_empty()) {
                    vec![Body::Remote { state: String::new(), url: Some(url), detail: None }]
                } else {
                    informational(s(v, "content"), Some("notice".into()))
                }
            }
            "ui_status" => vec![Body::StatusLine { plugin: s(v, "plugin"), text: os(v, "text") }],
            "informational" => informational(s(v, "content"), os(v, "level").filter(|l| !l.is_empty())),
            "away_summary" => informational(s(v, "content"), Some("recap".into())),
            "scheduled_task_fire" => {
                let text = os(v, "content").filter(|c| !c.trim().is_empty()).unwrap_or_else(|| s(v, "prompt"));
                informational(text, Some("scheduled".into()))
            }
            "local_command_output" | "local_command" => {
                let text = clip_text(s(v, "content"));
                if text.trim().is_empty() {
                    Vec::new()
                } else {
                    vec![Body::Note { text, parent: None }]
                }
            }
            "files_persisted" => files_persisted(v),
            "permission_denied" => vec![Body::PermissionDenied {
                tool_use_id: s(v, "tool_use_id"),
                tool: s(v, "tool_name"),
                by: s(v, "decision_reason_type"),
                // A decider's words may be coloured for a terminal.
                reason: clip_text(crate::bgshells::strip_ansi(
                    &os(v, "decision_reason").filter(|r| !r.trim().is_empty()).unwrap_or_else(|| s(v, "message")),
                )),
            }],
            "notification" => self.notification(v),
            "model_refusal_fallback" | "model_refusal_no_fallback" => model_refusal(v),
            "mirror_error" => informational(format!("Part of this session's transcript copy was lost: {}", s(v, "error")), Some("warning".into())),
            "session_writes_lost" => writes_lost(v),
            "plugin_install" if s(v, "status") == "failed" => {
                let why = os(v, "error").filter(|e| !e.is_empty()).map(|e| format!(": {e}")).unwrap_or_default();
                let name = os(v, "name").filter(|m| !m.is_empty()).map(|m| format!(" from {m}")).unwrap_or_default();
                informational(format!("Plugins{name} could not be installed{why}"), Some("warning".into()))
            }
            // Bookkeeping lines with nothing for the person to read: a
            // push or PR the session noticed, its own turn summaries, hook
            // progress output, session state/memory/elicitation bookkeeping,
            // the auto-mode check's progress on a tool call (a denial is a
            // permission_denied), an install that went well, progress on a
            // request of the relay's own, and a remote worker leaving (the
            // relay says itself when claude is gone).
            "thinking_tokens"
            | "vcs_state_changed"
            | "code_change_published"
            | "post_turn_summary"
            | "task_summary"
            | "permission_check_status"
            | "hook_progress"
            | "elicitation_complete"
            | "session_state_changed"
            | "memory_recall"
            | "stop_hook_summary"
            | "turn_duration"
            | "plugin_install"
            | "control_request_progress"
            | "worker_shutting_down"
            // The relay asks the band again (chat::band); nothing to draw.
            | "ui_invalidate" => Vec::new(),
            "api_retry" => vec![Body::ApiRetry {
                attempt: n(v, "attempt"),
                max_retries: n(v, "max_retries"),
                retry_delay_ms: n(v, "retry_delay_ms"),
                error_status: v.get("error_status").and_then(Value::as_u64),
                error: v.get("error").and_then(|e| e.as_str().map(str::to_string).or_else(|| (!e.is_null()).then(|| e.to_string()))),
                waited_ms: v.get("no_response").and_then(|w| w.get("waited_ms")).and_then(Value::as_u64),
            }],
            "hook_started" | "hook_response" => vec![Body::Hook {
                phase: if s(v, "subtype") == "hook_started" { "started" } else { "response" }.into(),
                hook_id: s(v, "hook_id"),
                name: s(v, "hook_name"),
                event: s(v, "hook_event"),
                outcome: os(v, "outcome"),
            }],
            "compact_boundary" => {
                let m = v.get("compact_metadata").cloned().unwrap_or(Value::Null);
                vec![Body::Compact { trigger: s(&m, "trigger"), pre_tokens: n(&m, "pre_tokens"), post_tokens: n(&m, "post_tokens") }]
            }
            "background_tasks_changed" => {
                let tasks = v.get("tasks").cloned().unwrap_or(Value::Array(Vec::new()));
                let count = tasks.as_array().map_or(0, |a| a.len() as u64);
                vec![Body::Background { count, tasks }]
            }
            sub @ ("task_started" | "task_progress" | "task_updated" | "task_notification") => {
                let patch = v.get("patch");
                vec![Body::Task {
                    phase: sub.trim_start_matches("task_").to_string(),
                    task_id: s(v, "task_id"),
                    tool_use_id: os(v, "tool_use_id"),
                    description: s(v, "description"),
                    status: os(v, "status").or_else(|| patch.and_then(|p| os(p, "status"))),
                    summary: os(v, "summary"),
                    task_type: os(v, "task_type"),
                    workflow_name: os(v, "workflow_name"),
                    usage: v.get("usage").filter(|u| u.is_object()).map(|u| TaskUsage {
                        tokens: n(u, "total_tokens"),
                        tool_uses: n(u, "tool_uses"),
                        duration_ms: n(u, "duration_ms"),
                    }),
                    last_tool: os(v, "last_tool_name"),
                    end: patch.and_then(|p| p.get("end_time")).and_then(Value::as_u64),
                    workflow: v.get("workflow_progress").and_then(Value::as_array).map(|rows| workflow_progress(rows)),
                    agent_calls: v
                        .get("workflow_agent_tool_calls")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .map(|c| (n(c, "index"), n(c, "toolCalls")))
                        .collect(),
                }]
            }
            _ => return None,
        })
    }

    /// A finished message, or with partial messages on, one finished block of
    /// it: that block's index is the one streaming now. Without a stream
    /// (partial messages off) blocks are numbered in order.
    fn assistant(&mut self, m: &Value, parent: Option<String>) -> Vec<Body> {
        let message_id = s(m, "id");
        if let Some(read) = m.get("usage").map(read_tokens).filter(|r| parent.is_none() && *r > 0) {
            self.last_input = read;
        }
        let blocks: Vec<&Value> = m.get("content").and_then(Value::as_array).into_iter().flatten().collect();
        let streamed = blocks.len() == 1 && self.current.get(&parent) == Some(&message_id);
        let mut out = Vec::new();
        for (i, b) in blocks.into_iter().enumerate() {
            let index = if streamed { self.block.get(&parent).copied().unwrap_or(0) } else { i as u64 };
            match b.get("type").and_then(Value::as_str) {
                Some("text") => out.push(Body::Text { message_id: message_id.clone(), index, text: s(b, "text"), parent: parent.clone() }),
                Some("thinking") => out.push(Body::Thinking { message_id: message_id.clone(), index, text: s(b, "thinking"), parent: parent.clone() }),
                Some("tool_use") => out.push(Body::ToolCall {
                    id: s(b, "id"),
                    name: s(b, "name"),
                    input: b.get("input").cloned().unwrap_or(Value::Null),
                    message_id: message_id.clone(),
                    parent: parent.clone(),
                }),
                Some("redacted_thinking") => {}
                _ => out.push(Body::Raw { line: b.to_string() }),
            }
        }
        out
    }

    fn stream(&mut self, e: &Value, parent: Option<String>) -> Option<Vec<Body>> {
        Some(match e.get("type")?.as_str()? {
            "message_start" => {
                let id = s(e.get("message")?, "id");
                self.current.insert(parent.clone(), id.clone());
                vec![Body::MessageStart { message_id: id, parent }]
            }
            "content_block_delta" => {
                let d = e.get("delta")?;
                let message_id = self.current.get(&parent).cloned().unwrap_or_default();
                let index = n(e, "index");
                match d.get("type")?.as_str()? {
                    "text_delta" => vec![Body::TextDelta { message_id, index, text: s(d, "text"), parent }],
                    "thinking_delta" => vec![Body::ThinkingDelta { message_id, index, text: s(d, "thinking"), parent }],
                    "input_json_delta" | "signature_delta" | "citations_delta" => Vec::new(),
                    _ => return None,
                }
            }
            "content_block_start" => {
                self.block.insert(parent, n(e, "index"));
                Vec::new()
            }
            "message_stop" => {
                // A finished subagent message frees its entries, so the maps
                // do not grow for the life of a long session.
                if parent.is_some() {
                    self.current.remove(&parent);
                    self.block.remove(&parent);
                }
                Vec::new()
            }
            "content_block_stop" | "message_delta" | "ping" => Vec::new(),
            _ => return None,
        })
    }
}

pub(crate) fn user(v: &Value, parent: Option<String>) -> Vec<Body> {
    let Some(m) = v.get("message") else { return Vec::new() };
    let refused: std::collections::HashMap<String, &Value> = v
        .get("tool_result_meta")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|r| s(r, "refused_by") == "hook")
        .map(|r| (s(r, "id"), r))
        .collect();
    let mut out = Vec::new();
    match m.get("content") {
        Some(Value::String(t)) => out.push(Body::Note { text: t.clone(), parent: parent.clone() }),
        Some(Value::Array(blocks)) => {
            for b in blocks {
                match b.get("type").and_then(Value::as_str) {
                    Some("tool_result") => {
                        let id = s(b, "tool_use_id");
                        let content = content_text(b.get("content").unwrap_or(&Value::Null));
                        let is_error = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                        if let Some(meta) = refused.get(&id) {
                            let decision = meta.pointer("/permission_decision/decision").and_then(Value::as_str).unwrap_or("deny");
                            out.push(Body::HookOutcome {
                                tool_use_id: id.clone(),
                                decision: if decision == "reject" { "deny".into() } else { decision.to_string() },
                                reason: content.clone(),
                                parent: parent.clone(),
                            });
                        }
                        out.push(Body::ToolResult { tool_use_id: id, content, is_error, parent: parent.clone() });
                    }
                    Some("text") => out.push(Body::Note { text: s(b, "text"), parent: parent.clone() }),
                    _ => out.push(Body::Raw { line: b.to_string() }),
                }
            }
        }
        _ => {}
    }
    out
}

fn control_request(v: &Value) -> Option<Vec<Body>> {
    let r = v.get("request")?;
    if s(r, "subtype") != "can_use_tool" {
        return None;
    }
    let request_id = s(v, "request_id");
    let input = r.get("input").cloned().unwrap_or(Value::Null);
    let tool = s(r, "tool_name");
    if tool == "AskUserQuestion" {
        return Some(vec![Body::Question {
            request_id,
            questions: input.get("questions").cloned().unwrap_or(Value::Array(Vec::new())),
            input,
            tool_use_id: os(r, "tool_use_id"),
        }]);
    }
    Some(vec![Body::Permission {
        request_id,
        tool,
        input,
        description: s(r, "description"),
        suggestions: r.get("permission_suggestions").cloned().unwrap_or(Value::Array(Vec::new())),
        blocked_path: os(r, "blocked_path"),
        tool_use_id: os(r, "tool_use_id"),
    }])
}

fn control_response(r: &Value) -> Option<Vec<Body>> {
    let ok = s(r, "subtype") == "success";
    let mut out = vec![Body::ControlAck { request_id: s(r, "request_id"), ok, error: os(r, "error") }];
    if let Some(c) = r.pointer("/response/commands") {
        out.push(Body::Commands { commands: commands(c) });
    }
    // Remote Control's answer: the session's claude.ai link.
    if let Some(url) = r.pointer("/response/session_url").and_then(Value::as_str).filter(|u| !u.is_empty()) {
        out.push(Body::Remote { state: String::new(), url: Some(url.to_string()), detail: None });
    }
    Some(out)
}

/// The context window of the model that did most of the turn's reading:
/// modelUsage names one entry per model, subagents' included, and the main
/// thread's carries the most input.
fn main_window(v: &Value) -> u64 {
    let Some(m) = v.get("modelUsage").and_then(Value::as_object) else { return 0 };
    m.values()
        .max_by_key(|e| n(e, "inputTokens") + n(e, "cacheReadInputTokens") + n(e, "cacheCreationInputTokens"))
        .map(|e| n(e, "contextWindow"))
        .unwrap_or(0)
}

/// What one request read: new tokens and cached ones.
fn read_tokens(u: &Value) -> u64 {
    n(u, "input_tokens") + n(u, "cache_read_input_tokens") + n(u, "cache_creation_input_tokens")
}

/// `last_input` stands in for the context where the result doesn't list its
/// requests.
fn result(v: &Value, last_input: u64) -> Vec<Body> {
    let u = v.get("usage").cloned().unwrap_or(Value::Null);
    let mut out = Vec::new();
    if v.get("local_command").is_none() {
        out.push(Body::Usage {
            input_tokens: n(&u, "input_tokens"),
            output_tokens: n(&u, "output_tokens"),
            cache_read_tokens: n(&u, "cache_read_input_tokens"),
            cache_creation_tokens: n(&u, "cache_creation_input_tokens"),
            cost_usd: v.get("total_cost_usd").and_then(Value::as_f64).unwrap_or(0.0),
            context_tokens: u
                .get("iterations")
                .and_then(Value::as_array)
                .and_then(|it| it.last())
                .map_or(last_input, read_tokens),
            context_window: main_window(v),
        });
    }
    let reason = os(v, "terminal_reason").or_else(|| os(v, "local_command").map(|c| format!("local:{c}"))).unwrap_or_else(|| s(v, "subtype"));
    out.push(Body::TurnEnd {
        status: turn_status(v),
        reason,
        result: os(v, "result").filter(|t| !t.is_empty()),
        duration_ms: n(v, "duration_ms"),
        num_turns: n(v, "num_turns"),
        api_error_status: v.get("api_error_status").and_then(Value::as_u64),
    });
    out
}

/// An assistant line that stands for an API error, not a reply: Claude Code
/// marks it with the error's kind (`error`) or `is_api_error_message`, and
/// its only content is the text it would print.
fn api_error(v: &Value, parent: &Option<String>) -> Option<Body> {
    let error = s(v, "error");
    let flagged = v.get("is_api_error_message").and_then(Value::as_bool).unwrap_or(false);
    if error.is_empty() && !flagged {
        return None;
    }
    let blocks = v.get("message")?.get("content")?.as_array()?;
    if blocks.iter().any(|b| b.get("type").and_then(Value::as_str) != Some("text")) {
        return None;
    }
    let text = blocks.iter().map(|b| s(b, "text")).collect::<Vec<_>>().join("\n");
    Some(Body::ApiError { error, status: v.get("api_error_status").and_then(Value::as_u64), text: clip_text(text), parent: parent.clone() })
}

/// `seamux chat-model [--no-raw] [--strict] [--version] [FILE]`: the events a
/// stream-json file (or stdin) makes, one JSON line each, in model VERSION
/// (the relay's hello carries it as "model"). --strict exits 1 when any line
/// became a raw event; --version prints {"model":VERSION}.
pub fn main(args: &[String]) -> i32 {
    use std::io::{BufRead, Write};
    let mut keep_raw = true;
    let mut strict = false;
    let mut file = None;
    for a in args {
        match a.as_str() {
            "--no-raw" => keep_raw = false,
            "--strict" => strict = true,
            "-h" | "--help" => {
                println!("usage: seamux chat-model [--no-raw] [--strict] [--version] [FILE]");
                println!("  the chat events (model v{VERSION}) a stream-json file or stdin makes, one JSON line each;");
                println!("  a line the model does not know stays as a raw event holding the line");
                return 0;
            }
            "--version" => {
                println!("{}", serde_json::json!({"model": VERSION}));
                return 0;
            }
            f => file = Some(f.to_string()),
        }
    }
    let input: Box<dyn BufRead> = match &file {
        Some(f) => match std::fs::File::open(f) {
            Ok(h) => Box::new(std::io::BufReader::new(h)),
            Err(e) => {
                eprintln!("chat-model: {f}: {e}");
                return 2;
            }
        },
        None => Box::new(std::io::stdin().lock()),
    };
    let mut p = Parser::default();
    let mut raws = 0;
    let out = std::io::stdout();
    let mut out = out.lock();
    for (i, line) in input.lines().enumerate() {
        let line = match line {
            Ok(l) => l,
            Err(e) => {
                eprintln!("chat-model: line {}: {e}", i + 1);
                return 2;
            }
        };
        for mut e in p.line(&line) {
            if matches!(e.body, Body::Raw { .. }) {
                raws += 1;
            }
            if !keep_raw {
                e.raw = None;
            }
            let _ = writeln!(out, "{}", serde_json::to_string(&e).unwrap_or_default());
        }
    }
    if strict && raws > 0 {
        eprintln!("chat-model: {raws} line(s) became raw events");
        return 1;
    }
    0
}
