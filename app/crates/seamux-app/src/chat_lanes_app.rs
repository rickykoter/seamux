//! A chat's lanes (chat_lanes.ts): a Workflow run's agents with their steps,
//! read from the run's transcripts on disk. The stream says each agent's
//! state and how many calls it made; only its transcript says which.
//!
//! The run is found through crew's claude_workflow adapter, and each agent's
//! transcript read by crew-board's claude_view, as the /run and /agent pages
//! read them.

use std::path::Path;

use crew_core::runs::{claude_workflow, context_for};
use serde_json::{json, Value};

/// The run a chat's Workflow call started, among a session's runs (newest
/// first): the one whose run file names its background task; else, while it
/// runs and has no run file yet, the newest of its name with no task named.
pub fn run_of<'a>(runs: &'a [Value], task: &str, name: &str) -> Option<&'a Value> {
    let s = |r: &Value, k: &str| r.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    runs.iter()
        .find(|r| !task.is_empty() && s(r, "task") == task)
        .or_else(|| (!name.is_empty()).then(|| runs.iter().find(|r| s(r, "name") == name && r.get("task").is_none_or(Value::is_null))).flatten())
}

/// The most of a shell command a step carries.
const COMMAND_MAX: usize = 300;

/// A step as the lanes need it: the page's own fields, without the call's
/// input and result text (a poll every two seconds carries only marks).
fn light(step: &Value) -> Value {
    let mut out = serde_json::Map::new();
    for k in ["n", "kind", "at", "name", "summary", "error", "done", "text"] {
        if let Some(v) = step.get(k).filter(|v| !v.is_null()) {
            out.insert(k.to_string(), v.clone());
        }
    }
    // A shell call's command, short: its summary may be its description, and
    // the lanes read the command for a test run.
    if step.get("name").and_then(Value::as_str) == Some("Bash") {
        if let Some(c) = step.get("input").and_then(Value::as_str) {
            out.insert("command".into(), json!(c.chars().take(COMMAND_MAX).collect::<String>()));
        }
    }
    Value::Object(out)
}

/// One agent's steps from its transcript, or null when it has none yet or it
/// cannot be read.
fn steps_of(transcript: Option<&str>) -> Value {
    // view_of parses a transcript again only when it changed (a poll every
    // two seconds mostly finds them as they were); a file that is not a
    // Claude transcript has no steps.
    let Some(v) = transcript.map(|p| crew_board::agent_page::view_of(Path::new(p))).filter(|v| v.get("format").and_then(Value::as_str) == Some("claude-jsonl")) else {
        return Value::Null;
    };
    let steps: Vec<Value> = v.get("steps").and_then(Value::as_array).into_iter().flatten().map(light).collect();
    json!({"steps": steps, "dropped": v.get("dropped").cloned().unwrap_or(json!(0))})
}

/// The run's agents, each with its id and steps; `{"run": null}` when no
/// run of the session matches yet.
pub fn run_steps(runs: &Value, task: &str, name: &str) -> Value {
    let list = runs.get("runs").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let Some(run) = run_of(list, task, name) else { return json!({"run": null, "agents": []}) };
    let agents: Vec<Value> = run.get("agents").and_then(Value::as_array).into_iter().flatten().map(|a| {
        let read = steps_of(a.get("transcript").and_then(Value::as_str));
        json!({
            "id": a.get("id").cloned().unwrap_or(Value::Null),
            "steps": read.get("steps").cloned().unwrap_or(Value::Null),
            "dropped": read.get("dropped").cloned().unwrap_or(json!(0)),
        })
    }).collect();
    json!({"run": run.get("id").cloned().unwrap_or(Value::Null), "status": run.get("status").cloned().unwrap_or(Value::Null), "agents": agents})
}

/// A chat Workflow call's run, read from disk: `session` is the chat's
/// session id, `task` the call's background task id, `name` its workflow's
/// name (for a live run, whose run file does not name its task yet).
#[seamux_ipc::command]
pub async fn chat_run(session: String, task: String, name: Option<String>) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let ctx = context_for(&session, "").ok_or_else(|| format!("no session folder for {session:?}"))?;
        Ok(run_steps(&claude_workflow::adapter(&ctx), &task, name.as_deref().unwrap_or("")))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runs() -> Value {
        json!({"runs": [
            {"id": "wf_live", "name": "flow", "task": null, "status": "running", "agents": [{"id": "a1", "transcript": null}]},
            {"id": "wf_done", "name": "flow", "task": "t-old", "status": "completed", "agents": []},
            {"id": "wf_other", "name": "other", "task": null, "status": "running", "agents": []},
        ]})
    }

    #[test]
    fn a_run_is_found_by_its_task_then_by_its_name_while_live() {
        let r = runs();
        let list = r["runs"].as_array().unwrap();
        assert_eq!(run_of(list, "t-old", "flow").unwrap()["id"], "wf_done", "the task's own run, though a newer one shares its name");
        assert_eq!(run_of(list, "t-new", "flow").unwrap()["id"], "wf_live", "no run names the task yet: the newest live one of its name");
        assert!(run_of(list, "t-new", "missing").is_none());
        assert!(run_of(list, "", "").is_none());
    }

    #[test]
    fn an_agent_with_no_transcript_has_no_steps_and_a_missing_run_says_so() {
        let v = run_steps(&runs(), "", "flow");
        assert_eq!(v["run"], "wf_live");
        assert_eq!(v["agents"][0]["id"], "a1");
        assert!(v["agents"][0]["steps"].is_null());
        assert!(run_steps(&runs(), "nope", "nothing")["run"].is_null());
    }

    #[test]
    fn steps_are_read_from_a_transcript_without_their_text() {
        let dir = std::env::temp_dir().join(format!("chat-lanes-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let t = dir.join("agent-a1.jsonl");
        let lines = [
            r#"{"type":"user","timestamp":"2026-12-12T10:00:00.000Z","message":{"role":"user","content":"look"}}"#,
            r#"{"type":"assistant","timestamp":"2026-12-12T10:00:01.000Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"npm test"}}]}}"#,
            r#"{"type":"user","timestamp":"2026-12-12T10:00:02.000Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":"FAIL","is_error":true}]}}"#,
        ];
        std::fs::write(&t, lines.join("\n")).unwrap();
        let r = json!({"runs": [{"id": "wf", "name": "f", "task": "t", "agents": [{"id": "a1", "transcript": t.display().to_string()}]}]});
        let v = run_steps(&r, "t", "");
        let s = &v["agents"][0]["steps"][0];
        assert_eq!(s["kind"], "tool");
        assert_eq!(s["name"], "Bash");
        assert_eq!(s["error"], true);
        assert!(s["done"].as_u64().is_some() && s["at"].as_u64().is_some());
        assert!(s.get("input").is_none() && s.get("result").is_none(), "no call text on a poll");
        assert_eq!(s["command"], "npm test", "a shell call keeps its command, short");
        std::fs::remove_dir_all(&dir).ok();
    }
}

