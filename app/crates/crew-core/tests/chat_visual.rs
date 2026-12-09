//! seamux chat-visual (plan chat-t3): the MCP server a chat's visual
//! replies come from, spoken to over its stdio loop as Claude Code does.

use crew_core::chat::visual::{self, HTML_MAX};
use serde_json::{json, Value};

/// The answers the server gives to `lines`, one JSON-RPC message each.
fn talk(lines: &[Value]) -> Vec<Value> {
    let input: String = lines.iter().map(|l| format!("{l}\n")).collect();
    let mut out = Vec::new();
    visual::serve(input.as_bytes(), &mut out).unwrap();
    String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

fn call(id: u64, args: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": "show", "arguments": args}})
}

#[test]
fn the_handshake_names_the_server_and_tells_claude_when_to_draw() {
    let a = talk(&[
        json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "claude-code"}}}),
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
    ]);
    assert_eq!(a.len(), 2, "a notification gets no answer: {a:?}");
    let init = &a[0]["result"];
    assert_eq!(init["serverInfo"]["name"], "regatta_visual");
    assert_eq!(init["protocolVersion"], "2025-06-18");
    assert!(init["capabilities"]["tools"].is_object());
    let ins = init["instructions"].as_str().unwrap();
    assert!(ins.contains("chart") && ins.contains("no network"), "{ins}");
    let tools = a[1]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "show");
    assert_eq!(tools[0]["inputSchema"]["required"], json!(["html"]));
    for k in ["html", "title", "height"] {
        assert!(tools[0]["inputSchema"]["properties"][k].is_object(), "{k}");
    }
    // A newer revision than the server knows gets its newest.
    let newer = talk(&[json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2099-01-01"}})]);
    assert_eq!(newer[0]["result"]["protocolVersion"], "2025-11-25");
}

#[test]
fn show_answers_shown_and_refuses_html_too_big_or_missing() {
    let html = "<!doctype html><svg width=100 height=40><rect width=60 height=40 fill=teal /></svg>";
    let a = talk(&[
        call(1, json!({"html": html, "title": "A bar", "height": 120})),
        call(2, json!({"html": "x".repeat(HTML_MAX + 1)})),
        call(3, json!({"html": "x".repeat(HTML_MAX)})),
        call(4, json!({"title": "no html"})),
        json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "other", "arguments": {}}}),
    ]);
    assert_eq!(a[0]["result"]["content"][0]["text"], "shown");
    assert!(a[0]["result"].get("isError").is_none());
    assert_eq!(a[1]["result"]["isError"], true);
    assert!(a[1]["result"]["content"][0]["text"].as_str().unwrap().contains("512000"), "{}", a[1]);
    assert_eq!(a[2]["result"]["content"][0]["text"], "shown", "exactly the limit is drawn");
    assert_eq!(a[3]["result"]["isError"], true);
    assert!(a[4].get("error").is_some(), "no other tool: {}", a[4]);
}

#[test]
fn the_launch_flags_start_this_server_and_allow_only_its_tool() {
    let f = visual::launch_flags("/opt/seamux bin/seamux");
    assert!(f.starts_with(" --mcp-config '"), "{f}");
    assert!(f.ends_with(" --allowedTools mcp__regatta_visual__show"), "{f}");
    let cfg: Value = serde_json::from_str(&visual::config("/opt/seamux bin/seamux")).unwrap();
    assert_eq!(cfg["mcpServers"]["regatta_visual"], json!({"command": "/opt/seamux bin/seamux", "args": ["chat-visual"]}));
}
