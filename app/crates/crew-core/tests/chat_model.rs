//! chat::model against the fixtures recorded from claude 2.1.337 on Haiku
//! (tests/fixtures/chat, re-recorded by record.py --write).
//!
//! Each fixture has a golden file of the events it makes, without raw lines.
//! UPDATE_GOLDEN=1 rewrites them; a diff in review then shows exactly what a
//! parser change moved.

use crew_core::chat::model::{Body, Event, Parser, TurnStatus, VERSION};
use std::path::PathBuf;

const FIXTURES: &[&str] = &[
    "permission-turn",
    "interrupt-stream",
    "interrupt-permission",
    "hook-deny",
    "ask-question",
    "subagent",
    "workflow",
    "compact",
    "suggestion",
    // Remote Control turned on in a real claude 2.1.337 -p session (its
    // bridge_state lines and the remote_control answer), ids made generic.
    "remote-control",
];

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/chat")
}

fn parse(name: &str) -> Vec<Event> {
    let text = std::fs::read_to_string(dir().join(format!("{name}.jsonl"))).unwrap();
    let mut p = Parser::default();
    text.lines().flat_map(|l| p.line(l)).collect()
}

fn golden(events: &[Event]) -> String {
    events
        .iter()
        .map(|e| {
            let mut e = e.clone();
            e.raw = None;
            serde_json::to_string(&e).unwrap()
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

fn kinds(events: &[Event]) -> Vec<String> {
    events
        .iter()
        .map(|e| serde_json::to_value(e).unwrap()["kind"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn fixtures_match_their_golden_events() {
    let update = std::env::var_os("UPDATE_GOLDEN").is_some();
    for name in FIXTURES {
        let got = golden(&parse(name));
        let path = dir().join(format!("{name}.events.jsonl"));
        if update {
            std::fs::write(&path, &got).unwrap();
            continue;
        }
        let want = std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("{} missing; run with UPDATE_GOLDEN=1", path.display()));
        assert!(got == want, "{name}: events differ from {} (UPDATE_GOLDEN=1 rewrites it)", path.display());
    }
}

#[test]
fn no_fixture_line_becomes_raw() {
    for name in FIXTURES {
        let raws: Vec<_> = parse(name).into_iter().filter(|e| matches!(e.body, Body::Raw { .. })).collect();
        assert!(raws.is_empty(), "{name}: {} raw event(s), first: {:?}", raws.len(), raws.first().and_then(|e| e.raw.clone()));
    }
}

#[test]
fn each_line_s_first_event_keeps_the_line_and_numbers_run_in_order() {
    for name in FIXTURES {
        let text = std::fs::read_to_string(dir().join(format!("{name}.jsonl"))).unwrap();
        let mut p = Parser::default();
        let mut seq = 0;
        for line in text.lines() {
            for (i, e) in p.line(line).into_iter().enumerate() {
                assert_eq!(e.seq, seq, "{name}: seq");
                seq += 1;
                let whole = matches!(&e.body, Body::Raw { line: l } if l == line.trim());
                let first_known = i == 0 && !whole;
                assert_eq!(e.raw.as_deref(), first_known.then_some(line.trim()), "{name}: raw on a line's first event only");
            }
        }
    }
}

#[test]
fn a_withdrawn_request_closes_its_card() {
    let events = parse("interrupt-permission");
    let asked = events.iter().find_map(|e| match &e.body {
        Body::Permission { request_id, .. } => Some(request_id.clone()),
        _ => None,
    });
    let cancelled = events.iter().find_map(|e| match &e.body {
        Body::Cancelled { request_id } => Some(request_id.clone()),
        _ => None,
    });
    assert!(asked.is_some());
    assert_eq!(cancelled, asked);
}

#[test]
fn a_finished_block_names_the_index_its_deltas_streamed_at() {
    // interrupt-stream's second turn thinks (block 0), then answers (block 1).
    let events = parse("interrupt-stream");
    let last_msg = events
        .iter()
        .rev()
        .find_map(|e| match &e.body {
            Body::Text { message_id, .. } => Some(message_id.clone()),
            _ => None,
        })
        .unwrap();
    let pairs: Vec<(String, u64)> = events
        .iter()
        .filter_map(|e| match &e.body {
            Body::Thinking { message_id, index, .. } if *message_id == last_msg => Some(("thinking".into(), *index)),
            Body::Text { message_id, index, .. } if *message_id == last_msg => Some(("text".into(), *index)),
            _ => None,
        })
        .collect();
    assert_eq!(pairs, [("thinking".to_string(), 0), ("text".to_string(), 1)]);
    for e in &events {
        if let Body::TextDelta { message_id, index, .. } = &e.body {
            if *message_id == last_msg {
                assert_eq!(*index, 1, "the text deltas stream at the index the finished Text names");
            }
        }
    }
}

#[test]
fn a_turn_end_says_how_the_turn_ended() {
    let ends = |name| {
        parse(name)
            .into_iter()
            .filter_map(|e| match e.body {
                Body::TurnEnd { status, .. } => Some(status),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(ends("interrupt-stream"), vec![TurnStatus::Interrupted, TurnStatus::Completed]);
    assert_eq!(ends("interrupt-permission"), vec![TurnStatus::Interrupted]);
    assert_eq!(ends("hook-deny"), vec![TurnStatus::Completed]);
}

#[test]
fn a_permission_request_becomes_a_card_with_its_suggestions() {
    let e = parse("permission-turn").into_iter().find(|e| matches!(e.body, Body::Permission { .. })).unwrap();
    let Body::Permission { tool, input, suggestions, blocked_path, tool_use_id, .. } = e.body else { unreachable!() };
    assert_eq!(tool, "Bash");
    assert_eq!(input["command"], "touch chat-fixture.txt");
    assert_eq!(blocked_path.as_deref(), Some("/work/chat-fixture.txt"));
    assert!(tool_use_id.is_some());
    let kinds: Vec<_> = suggestions.as_array().unwrap().iter().map(|s| s["type"].as_str().unwrap().to_string()).collect();
    assert_eq!(kinds, ["addRules", "addDirectories", "setMode"]);
}

#[test]
fn ask_user_question_becomes_a_question_not_a_permission() {
    let events = parse("ask-question");
    assert!(!events.iter().any(|e| matches!(e.body, Body::Permission { .. })));
    let q = events.iter().find_map(|e| match &e.body {
        Body::Question { questions, .. } => Some(questions.clone()),
        _ => None,
    });
    assert!(q.unwrap().as_array().is_some_and(|a| !a.is_empty()));
}

#[test]
fn a_hook_deny_comes_before_its_tool_result_with_the_hook_message() {
    let events = parse("hook-deny");
    let k = kinds(&events);
    let deny = k.iter().position(|x| x == "hook_outcome").unwrap();
    assert_eq!(k[deny + 1], "tool_result");
    let Body::HookOutcome { decision, reason, .. } = &events[deny].body else { unreachable!() };
    assert_eq!(decision, "deny");
    assert!(reason.contains("demo-guard"), "{reason}");
}

#[test]
fn subagent_events_carry_their_parent_tool_call() {
    let events = parse("subagent");
    let agent_call = events
        .iter()
        .find_map(|e| match &e.body {
            Body::ToolCall { id, name, parent: None, .. } if name == "Agent" || name == "Task" => Some(id.clone()),
            _ => None,
        })
        .expect("the main thread's Agent call");
    let inside = events.iter().filter(|e| match &e.body {
        Body::ToolCall { parent, .. } | Body::ToolResult { parent, .. } => parent.as_deref() == Some(agent_call.as_str()),
        _ => false,
    });
    assert!(inside.count() >= 2, "the subagent's own tool call and result name the Agent call as parent");
    assert!(events.iter().any(|e| matches!(&e.body, Body::Task { phase, .. } if phase == "started")));
    assert!(events.iter().any(|e| matches!(&e.body, Body::Background { count: 1, .. })));
}

#[test]
fn events_carry_the_time_claude_wrote_their_line() {
    let events = parse("subagent");
    // 2026-12-09T01:15:50.311Z, the task_started line's written_at.
    let started = events.iter().find(|e| matches!(&e.body, Body::Task { phase, .. } if phase == "started")).unwrap();
    assert_eq!(started.at, Some(1_796_778_950_311));
    // Every tool call comes from an assistant message, which has a timestamp.
    assert!(events.iter().filter(|e| matches!(e.body, Body::ToolCall { .. })).all(|e| e.at.is_some()));
    // A stream delta has no time of its own, and the relay's events none.
    assert!(events.iter().any(|e| matches!(e.body, Body::TextDelta { .. }) && e.at.is_none()));
    assert_eq!(Parser::default().stamp(Body::Note { text: "x".into(), parent: None }).at, None);
    // A line with no time stays without one, and an older reader's event
    // (no `at`) still reads.
    let mut p = Parser::default();
    assert_eq!(p.line(r#"{"type":"prompt_suggestion","suggestion":"go"}"#)[0].at, None);
    // A timestamp that does not parse leaves the written_at to go by.
    let e = &p.line(r#"{"type":"prompt_suggestion","suggestion":"go","timestamp":"soon","written_at":"2026-12-09T01:15:50.311Z"}"#)[0];
    assert_eq!(e.at, Some(1_796_778_950_311));
    let old: Event = serde_json::from_str(r#"{"seq":3,"kind":"note","text":"hi"}"#).unwrap();
    assert_eq!(old.at, None);
}

#[test]
fn a_subagents_progress_keeps_its_usage_and_last_tool() {
    let events = parse("subagent");
    let progress = events
        .iter()
        .find_map(|e| match &e.body {
            Body::Task { phase, usage, last_tool, task_type, .. } if phase == "progress" => Some((usage.clone(), last_tool.clone(), task_type.clone())),
            _ => None,
        })
        .unwrap();
    let usage = progress.0.expect("usage");
    assert_eq!((usage.tokens, usage.tool_uses, usage.duration_ms), (12892, 1, 1270));
    assert_eq!(progress.1.as_deref(), Some("Bash"));
    assert!(events.iter().any(|e| matches!(&e.body, Body::Task { phase, task_type: Some(t), .. } if phase == "started" && t == "local_agent")));
    assert!(events.iter().any(|e| matches!(&e.body, Body::Task { phase, end: Some(_), .. } if phase == "updated")));
}

#[test]
fn a_workflow_run_streams_its_phases_and_agents() {
    let events = parse("workflow");
    let call = events
        .iter()
        .find_map(|e| match &e.body {
            Body::ToolCall { id, name, .. } if name == "Workflow" => Some(id.clone()),
            _ => None,
        })
        .expect("the Workflow call");
    let started = events.iter().find_map(|e| match &e.body {
        Body::Task { phase, task_type, workflow_name, tool_use_id, .. } if phase == "started" => Some((task_type.clone(), workflow_name.clone(), tool_use_id.clone())),
        _ => None,
    });
    assert_eq!(started, Some((Some("local_workflow".into()), Some("fixture-flow".into()), Some(call.clone()))));
    // The final list, on the notification: both phases, both agents done.
    let last = events
        .iter()
        .rev()
        .find_map(|e| match &e.body {
            Body::Task { workflow: Some(w), .. } => Some(w.clone()),
            _ => None,
        })
        .unwrap();
    let titles: Vec<&str> = last.phases.iter().map(|p| p.title.as_str()).collect();
    assert_eq!(titles, ["Look", "Say"]);
    assert_eq!(last.agents.len(), 2);
    let look = &last.agents[0];
    assert_eq!((look.label.as_str(), look.phase, look.phase_title.as_str(), look.state.as_str()), ("look", 1, "Look", "done"));
    assert_eq!((look.tool_calls, look.last_tool.as_str(), look.result.as_str()), (1, "Bash", "look-a"));
    assert!(look.started_at.is_some() && look.duration_ms.is_some() && !look.id.is_empty());
    assert!(last.agents.iter().all(|a| a.state == "done"));
    // Between full lists, only counts by agent index.
    assert!(events.iter().any(|e| matches!(&e.body, Body::Task { agent_calls, workflow: None, .. } if agent_calls == &vec![(1, 1)])));
    // A workflow's agents never stream as tool calls under the Workflow call.
    assert!(!events.iter().any(|e| matches!(&e.body, Body::ToolCall { parent: Some(p), .. } if *p == call)));
}

#[test]
fn init_arrives_each_turn_and_initialize_lists_commands() {
    let events = parse("interrupt-stream");
    assert_eq!(kinds(&events).iter().filter(|k| *k == "init").count(), 2);
    let events = parse("permission-turn");
    let cmds = events.iter().find_map(|e| match &e.body {
        Body::Commands { commands } => Some(commands.clone()),
        _ => None,
    });
    assert!(cmds.unwrap().iter().any(|c| c.name == "compact"));
    let terminal = events.iter().find_map(|e| match &e.body {
        Body::Init { terminal_slash_commands, .. } => Some(terminal_slash_commands.clone()),
        _ => None,
    });
    assert!(!terminal.unwrap().is_empty());
}

#[test]
fn compaction_is_its_own_event() {
    let events = parse("compact");
    assert!(events.iter().any(|e| matches!(&e.body, Body::Compact { trigger, pre_tokens, .. } if trigger == "manual" && *pre_tokens > 0)));
}

#[test]
fn informational_system_line_is_its_own_event_not_raw() {
    let mut p = Parser::default();
    let line = r#"{"type":"system","subtype":"informational","content":"Stop says: ~258k tokens re-cached last turn [eval-builder]: the cache had gone cold","level":"notice","uuid":"28106f66-623d-4c09-8e26-611b8b3da49f","session_id":"49471e5d-cee7-4582-88df-22d232f97f18","written_at":"2026-12-16T11:40:09.696Z"}"#;
    let e = p.line(line);
    assert_eq!(e.len(), 1);
    assert_eq!(
        e[0].body,
        Body::Informational {
            content: "Stop says: ~258k tokens re-cached last turn [eval-builder]: the cache had gone cold".into(),
            level: Some("notice".into()),
        }
    );
    assert!(e[0].at.is_some());
    let v = serde_json::to_value(&e[0]).unwrap();
    assert_eq!(v["kind"], "informational");
    assert_eq!(v["level"], "notice");
    let back: Event = serde_json::from_value(v).unwrap();
    assert_eq!(back, e[0]);

    // Without a level, the field is omitted.
    let e = p.line(r#"{"type":"system","subtype":"informational","content":"heads up"}"#);
    assert_eq!(e.len(), 1);
    assert_eq!(e[0].body, Body::Informational { content: "heads up".into(), level: None });
    assert!(serde_json::to_value(&e[0]).unwrap().get("level").is_none());

    // Blank content produces no event.
    assert!(p.line(r#"{"type":"system","subtype":"informational","content":"   ","level":"notice"}"#).is_empty());

    // away_summary, scheduled_task_fire, and bridge_status (without url) become informational cards.
    let e = p.line(r#"{"type":"system","subtype":"away_summary","content":"PR #402 is open with tests passing."}"#);
    assert_eq!(e[0].body, Body::Informational { content: "PR #402 is open with tests passing.".into(), level: Some("recap".into()) });
    let e = p.line(r#"{"type":"system","subtype":"scheduled_task_fire","content":"Claude resuming /loop wakeup","prompt":"check ci"}"#);
    assert_eq!(e[0].body, Body::Informational { content: "Claude resuming /loop wakeup".into(), level: Some("scheduled".into()) });
    let e = p.line(r#"{"type":"system","subtype":"bridge_status","content":"Remote active","url":"https://claude.ai/code/session_1"}"#);
    assert_eq!(e[0].body, Body::Remote { state: String::new(), url: Some("https://claude.ai/code/session_1".into()), detail: None });
    let e = p.line(r#"{"type":"system","subtype":"bridge_status","content":"Remote Control disconnected"}"#);
    assert_eq!(e[0].body, Body::Informational { content: "Remote Control disconnected".into(), level: Some("notice".into()) });

    // local_command_output and local_command become notes.
    let e = p.line(r#"{"type":"system","subtype":"local_command_output","content":"<local-command-stdout>Reloaded: 14 plugins</local-command-stdout>"}"#);
    assert_eq!(e[0].body, Body::Note { text: "<local-command-stdout>Reloaded: 14 plugins</local-command-stdout>".into(), parent: None });
    let e = p.line(r#"{"type":"system","subtype":"local_command","content":"<local-command-stdout>Done</local-command-stdout>"}"#);
    assert_eq!(e[0].body, Body::Note { text: "<local-command-stdout>Done</local-command-stdout>".into(), parent: None });

    // files_persisted: silent when clean, warning card when files failed.
    assert!(p.line(r#"{"type":"system","subtype":"files_persisted","files":[{"filename":"a.txt","file_id":"f1"}],"failed":[]}"#).is_empty());
    let e = p.line(r#"{"type":"system","subtype":"files_persisted","files":[],"failed":[{"filename":"big.bin","error":"too large"}]}"#);
    assert_eq!(e[0].body, Body::Informational { content: "Failed to persist files: big.bin: too large".into(), level: Some("warning".into()) });

    // auth_status: error -> error card, output -> notice card, silent when empty.
    assert!(p.line(r#"{"type":"auth_status","isAuthenticating":false,"output":[]}"#).is_empty());
    let e = p.line(r#"{"type":"auth_status","isAuthenticating":true,"output":["Opening browser..."]}"#);
    assert_eq!(e[0].body, Body::Informational { content: "Opening browser...".into(), level: Some("notice".into()) });
    let e = p.line(r#"{"type":"auth_status","isAuthenticating":false,"output":[],"error":"token expired"}"#);
    assert_eq!(e[0].body, Body::Informational { content: "Authentication error: token expired".into(), level: Some("error".into()) });

    // tool_use_summary and keep_alive draw nothing.
    assert!(p.line(r#"{"type":"tool_use_summary","summary":"Read 3 files","preceding_tool_use_ids":["t1"]}"#).is_empty());
    assert!(p.line(r#"{"type":"keep_alive"}"#).is_empty());
}

#[test]
fn a_denied_permission_is_its_own_event_not_raw() {
    let mut p = Parser::default();
    let line = r#"{"type":"system","subtype":"permission_denied","tool_name":"Bash","tool_use_id":"toolu_1","decision_reason_type":"safetyCheck","decision_reason":"\u001b[31mDangerous rm operation\u001b[0m on `rm -f $S/*`","message":"Permission for this command was denied by a built-in Claude Code safety check, not by the user.","uuid":"u","session_id":"s","written_at":"2026-12-23T12:39:49.063Z"}"#;
    let e = p.line(line);
    assert_eq!(e.len(), 1);
    assert_eq!(
        e[0].body,
        Body::PermissionDenied { tool_use_id: "toolu_1".into(), tool: "Bash".into(), by: "safetyCheck".into(), reason: "Dangerous rm operation on `rm -f $S/*`".into() }
    );
    assert_eq!(e[0].raw.as_deref(), Some(line), "Show raw has the whole message");
    let v = serde_json::to_value(&e[0]).unwrap();
    assert_eq!(v["kind"], "permission_denied");
    assert_eq!(serde_json::from_value::<Event>(v).unwrap(), e[0]);
    // Without a reason of its own, what Claude was told.
    let e = p.line(r#"{"type":"system","subtype":"permission_denied","tool_name":"Edit","tool_use_id":"t2","message":"Denied."}"#);
    assert_eq!(e[0].body, Body::PermissionDenied { tool_use_id: "t2".into(), tool: "Edit".into(), by: String::new(), reason: "Denied.".into() });
}

#[test]
fn claude_codes_other_notices_are_cards_not_raw() {
    let mut p = Parser::default();
    let mut said = |line: &str| -> Vec<(String, String)> {
        p.line(line)
            .into_iter()
            .map(|e| match e.body {
                Body::Informational { content, level } => (level.unwrap_or_default(), content),
                b => panic!("{line}: {b:?}"),
            })
            .collect()
    };
    let one = |level: &str, text: &str| vec![(level.to_string(), text.to_string())];

    // A notification says a thing once, until its words change; a tip never.
    let note = |text: &str, rest: &str| format!(r#"{{"type":"system","subtype":"notification","key":"k","text":"{text}"{rest}}}"#);
    assert_eq!(said(&note("Context is low", r#","priority":"high","color":"warning""#)), one("warning", "Context is low"));
    assert!(said(&note("Context is low", r#","priority":"high","color":"warning""#)).is_empty());
    assert_eq!(said(&note("Context is fine", r#","priority":"medium""#)), one("notice", "Context is fine"));
    assert!(said(&note("Try /help", r#","priority":"low""#)).is_empty());

    // A refusal in Claude Code's words, or in ours when it sent none.
    let r = r#"{"type":"system","subtype":"model_refusal_fallback","original_model":"a","fallback_model":"b","content":"B is answering instead."}"#;
    assert_eq!(said(r), one("warning", "B is answering instead."));
    let r = r#"{"type":"system","subtype":"model_refusal_fallback","original_model":"a","fallback_model":"b","content":""}"#;
    assert_eq!(said(r), one("warning", "a declined this message. b is answering instead."));
    let r = r#"{"type":"system","subtype":"model_refusal_no_fallback","original_model":"a","content":""}"#;
    assert_eq!(said(r), one("warning", "a declined this message, and no other model took it up."));

    // What was lost, and why.
    let r = r#"{"type":"system","subtype":"session_writes_lost","error_code":"ENOSPC","lost":["transcript","global_config"]}"#;
    assert_eq!(said(r), one("error", "Part of this conversation was not saved, so a resume may miss it. Changes to ~/.claude.json were not saved: the disk was full."));
    assert_eq!(said(r#"{"type":"system","subtype":"mirror_error","error":"timed out"}"#), one("warning", "Part of this session's transcript copy was lost: timed out"));

    // An install speaks up only when it failed.
    assert_eq!(said(r#"{"type":"system","subtype":"plugin_install","status":"failed","name":"acme","error":"no network"}"#), one("warning", "Plugins from acme could not be installed: no network"));
    for st in ["started", "installed", "completed"] {
        assert!(said(&format!(r#"{{"type":"system","subtype":"plugin_install","status":"{st}"}}"#)).is_empty(), "{st}");
    }

    // A goal: set, not met yet, gone; no goal before one was set says nothing.
    let goal = |v: &str| format!(r#"{{"type":"active_goal","value":{v}}}"#);
    assert!(said(&goal("null")).is_empty());
    assert_eq!(said(&goal(r#"{"condition":"tests pass","iterations":0}"#)), one("goal", "tests pass"));
    assert_eq!(said(&goal(r#"{"condition":"tests pass","iterations":2,"last_reason":"one fails"}"#)), one("goal", "Not met yet (try 2): one fails"));
    // One that takes another's place is said, with no null between them.
    assert_eq!(said(&goal(r#"{"condition":"lint passes","iterations":0}"#)), one("goal", "lint passes"));
    assert_eq!(said(&goal("null")), one("goal", "The goal is met or cleared."));
    assert!(said(&goal("null")).is_empty());

    // A fresh conversation forgets the old one's goal and notifications.
    said(&goal(r#"{"condition":"lint passes","iterations":0}"#));
    assert!(said(r#"{"type":"conversation_reset","new_conversation_id":"n","trigger":"clear"}"#).is_empty());
    assert!(said(&goal("null")).is_empty());
    assert_eq!(said(&note("Context is fine", r#","priority":"medium""#)), one("notice", "Context is fine"));
}

#[test]
fn an_api_retry_is_its_own_event_not_raw() {
    let mut p = Parser::default();
    let e = p.line(r#"{"type":"system","subtype":"api_retry","attempt":2,"max_retries":10,"retry_delay_ms":1200,"error_status":529,"error":"overloaded_error","session_id":"s"}"#);
    assert_eq!(e.len(), 1);
    assert_eq!(e[0].body, Body::ApiRetry { attempt: 2, max_retries: 10, retry_delay_ms: 1200, error_status: Some(529), error: Some("overloaded_error".into()), waited_ms: None });
    let v = serde_json::to_value(&e[0]).unwrap();
    assert_eq!(v["kind"], "api_retry");
    // A retry without a status (a network error) keeps what it has.
    let e = p.line(r#"{"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":500,"error_status":null,"error":{"message":"ECONNRESET"}}"#);
    assert!(matches!(&e[0].body, Body::ApiRetry { error_status: None, error: Some(m), .. } if m.contains("ECONNRESET")));
    // The API sent nothing before claude gave up on the call: how long it waited.
    let e = p.line(r#"{"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":500,"error_status":null,"error":"unknown","no_response":{"waited_ms":90000,"retry_wait_ms":30000}}"#);
    assert!(matches!(&e[0].body, Body::ApiRetry { waited_ms: Some(90000), .. }));
}

#[test]
fn an_api_error_message_is_its_own_event_not_a_reply() {
    let mut p = Parser::default();
    let e = p.line(r#"{"type":"assistant","message":{"id":"m","model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"API Error: 529 {\"type\":\"error\"}"}]},"parent_tool_use_id":null,"error":"overloaded","api_error_status":529,"session_id":"s"}"#);
    assert_eq!(e.len(), 1);
    assert_eq!(e[0].body, Body::ApiError { error: "overloaded".into(), status: Some(529), text: "API Error: 529 {\"type\":\"error\"}".into(), parent: None });
    assert_eq!(serde_json::to_value(&e[0]).unwrap()["kind"], "api_error");
    // A reply is a reply, and a result carries the status that ended the turn.
    let e = p.line(r#"{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"hi"}]}}"#);
    assert!(matches!(&e[0].body, Body::Text { text, .. } if text == "hi"));
    let e = p.line(r#"{"type":"result","subtype":"success","is_error":true,"api_error_status":529,"result":"API Error: 529","duration_ms":1,"num_turns":1}"#);
    assert!(e.iter().any(|e| matches!(&e.body, Body::TurnEnd { api_error_status: Some(529), .. })));
}

#[test]
fn unknown_and_broken_lines_survive_as_raw() {
    let mut p = Parser::default();
    let a = p.line(r#"{"type":"brand_new_thing","x":1}"#);
    let b = p.line("not json");
    let c = p.line(r#"{"type":"system","subtype":"brand_new_subtype"}"#);
    for (e, want) in [(&a, r#"{"type":"brand_new_thing","x":1}"#), (&b, "not json"), (&c, r#"{"type":"system","subtype":"brand_new_subtype"}"#)] {
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].body, Body::Raw { line: want.to_string() });
        assert_eq!(e[0].raw, None, "a raw event holds its line once, in its body");
    }
    assert_eq!([a[0].seq, b[0].seq, c[0].seq], [0, 1, 2]);
    assert!(p.line("   ").is_empty());
}

#[test]
fn bookkeeping_system_lines_draw_nothing() {
    let mut p = Parser::default();
    for sub in [
        "vcs_state_changed",
        "code_change_published",
        "post_turn_summary",
        "task_summary",
        "permission_check_status",
        "hook_progress",
        "elicitation_complete",
        "session_state_changed",
        "memory_recall",
        "stop_hook_summary",
        "turn_duration",
        "control_request_progress",
        "worker_shutting_down",
    ] {
        let line = format!(r#"{{"type":"system","subtype":"{sub}","uuid":"u1"}}"#);
        assert!(p.line(&line).is_empty(), "{sub} draws nothing");
    }
}

#[test]
fn a_line_whose_first_block_is_unknown_still_keeps_the_line() {
    let line = r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"brand_new_block"},{"type":"text","text":"hi"}]}}"#;
    let events = Parser::default().line(line);
    assert!(matches!(&events[0].body, Body::Raw { line: l } if l == r#"{"type":"brand_new_block"}"#));
    assert_eq!(events[0].raw.as_deref(), Some(line));
    assert!(matches!(&events[1].body, Body::Text { text, .. } if text == "hi"));
    assert_eq!(events[1].raw, None);
}

#[test]
fn known_lines_with_nothing_to_show_make_no_event() {
    let mut p = Parser::default();
    assert!(p.line(r#"{"type":"stream_event","event":{"type":"content_block_stop","index":0}}"#).is_empty());
    assert!(p.line(r#"{"type":"system","subtype":"thinking_tokens","estimated_tokens":5}"#).is_empty());
    assert_eq!(p.next_seq(), 0);
}

#[test]
fn a_limit_and_an_api_error_end_a_turn_differently() {
    let mut p = Parser::default();
    let status = |p: &mut Parser, line: &str| {
        p.line(line).into_iter().find_map(|e| match e.body {
            Body::TurnEnd { status, .. } => Some(status),
            _ => None,
        })
    };
    let limited = r#"{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"result":"API Error: 429","duration_ms":1,"num_turns":1}"#;
    let failed = r#"{"type":"result","subtype":"success","is_error":true,"api_error_status":529,"result":"API Error: 529 overloaded","duration_ms":1,"num_turns":1}"#;
    let quoted = r#"{"type":"result","subtype":"success","is_error":true,"api_error_status":500,"result":"upstream said: rate limit config missing","duration_ms":1,"num_turns":1}"#;
    let usage = r#"{"type":"result","subtype":"success","is_error":true,"result":"Claude usage limit reached. Your limit will reset at 6pm","duration_ms":1,"num_turns":1}"#;
    let max = r#"{"type":"result","subtype":"error_max_turns","is_error":true,"duration_ms":1,"num_turns":9}"#;
    assert_eq!(status(&mut p, limited), Some(TurnStatus::Limited));
    assert_eq!(status(&mut p, failed), Some(TurnStatus::Failed));
    assert_eq!(status(&mut p, max), Some(TurnStatus::Failed));
    assert_eq!(status(&mut p, quoted), Some(TurnStatus::Failed));
    assert_eq!(status(&mut p, usage), Some(TurnStatus::Limited));
}

#[test]
fn relay_events_are_numbered_with_the_rest_and_have_no_line() {
    let mut p = Parser::starting_at(41);
    let e = p.stamp(Body::Answered { request_id: "r1".into(), by: Some("board".into()), answer: None });
    assert_eq!((e.seq, e.raw.is_none()), (41, true));
    assert_eq!(p.line(r#"{"type":"system","subtype":"status","status":null}"#)[0].seq, 42);
}

#[test]
fn events_round_trip_through_json() {
    for name in FIXTURES {
        for e in parse(name) {
            let back: Event = serde_json::from_str(&serde_json::to_string(&e).unwrap()).unwrap();
            assert_eq!(back, e, "{name}");
        }
    }
    assert_eq!(VERSION, 1);
}

#[test]
fn a_prompt_suggestion_follows_the_turn_it_predicts_from() {
    let ev = parse("suggestion");
    let sug: Vec<(u64, String)> = ev.iter().filter_map(|e| match &e.body {
        Body::Suggestion { text } => Some((e.seq, text.clone())),
        _ => None,
    }).collect();
    assert_eq!(sug.len(), 1, "one suggestion: {sug:?}");
    assert!(!sug[0].1.trim().is_empty());
    let last_end = ev.iter().filter(|e| matches!(e.body, Body::TurnEnd { .. })).map(|e| e.seq).max().unwrap();
    assert!(sug[0].0 > last_end, "after the turn's end");
}

#[test]
fn a_real_remote_control_answer_brings_its_state_and_link() {
    let remotes: Vec<serde_json::Value> = parse("remote-control")
        .into_iter()
        .filter(|e| matches!(e.body, Body::Remote { .. }))
        .map(|e| serde_json::to_value(&e).unwrap())
        .collect();
    let states: Vec<&str> = remotes.iter().map(|r| r["state"].as_str().unwrap()).collect();
    assert_eq!(states, ["ready", "", "connected"]);
    assert_eq!(remotes[1]["url"], "https://claude.ai/code/session_0000FIXTURE");
}

#[test]
fn tool_progress_names_the_call_it_is_about() {
    let mut p = Parser::default();
    // A heartbeat is about its parent call (a background Agent); its own id is made up.
    let e = &p.line(r#"{"type":"tool_progress","tool_use_id":"toolu_A-heartbeat-1","tool_name":"Agent","parent_tool_use_id":"toolu_A","elapsed_time_seconds":60,"heartbeat":true,"description":"Review","session_id":"s","uuid":"u","written_at":"2026-12-13T03:36:28.456Z"}"#)[0];
    match &e.body {
        Body::ToolProgress { tool_use_id, tool_name, elapsed_s, heartbeat, parent } => {
            assert_eq!(tool_use_id, "toolu_A");
            assert_eq!(tool_name, "Agent");
            assert_eq!(*elapsed_s, 60.0);
            assert!(*heartbeat);
            assert_eq!(parent, &None);
        }
        b => panic!("expected tool_progress, got {b:?}"),
    }
    assert_eq!(e.at, Some(1_797_132_988_456));
    let json = serde_json::to_value(e).unwrap();
    assert_eq!(json["kind"], "tool_progress");
    // A call inside a subagent: about its own id, with the subagent as parent.
    let e = &p.line(r#"{"type":"tool_progress","tool_use_id":"toolu_B","tool_name":"Bash","parent_tool_use_id":"toolu_A","elapsed_time_seconds":12.5}"#)[0];
    assert!(matches!(&e.body, Body::ToolProgress { tool_use_id, heartbeat: false, parent: Some(p), elapsed_s, .. } if tool_use_id == "toolu_B" && p == "toolu_A" && *elapsed_s == 12.5));
    let json = serde_json::to_value(e).unwrap();
    assert!(json.get("heartbeat").is_none());
    // A top-level call: no parent.
    let e = &p.line(r#"{"type":"tool_progress","tool_use_id":"toolu_C","tool_name":"Bash","parent_tool_use_id":null,"elapsed_time_seconds":3}"#)[0];
    assert!(matches!(&e.body, Body::ToolProgress { parent: None, .. }));
    // One that names no call stays raw, so nothing is dropped.
    assert!(matches!(&p.line(r#"{"type":"tool_progress","tool_name":"Agent","heartbeat":true,"elapsed_time_seconds":1}"#)[0].body, Body::Raw { .. }));
    assert!(matches!(&p.line(r#"{"type":"tool_progress","tool_use_id":"","tool_name":"Bash","elapsed_time_seconds":1}"#)[0].body, Body::Raw { .. }));
}
