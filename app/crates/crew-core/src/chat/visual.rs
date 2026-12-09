//! `seamux chat-visual`: a stdio MCP server for a chat pane (plan chat-t3),
//! named regatta_visual, with one tool, `show { html, title, height }`. A
//! chat session starts it through chat_line's flags (`launch_flags`), which
//! also allow the tool, so a visual never stops on a permission card.
//!
//! The server only checks the HTML and says it was shown: the chat page
//! draws the call's input, the HTML in a sandboxed frame served by the app
//! with its own content security policy (scripts on, the network off).

use std::io::{BufRead, Write};

use serde_json::{json, Value};

/// The server's name in the MCP config: the tool is mcp__<it>__show.
pub const SERVER: &str = "regatta_visual";
/// The one tool.
pub const TOOL: &str = "show";
/// The most characters of HTML one visual takes.
pub const HTML_MAX: usize = 512_000;
/// The newest MCP revision the server answers with.
const NEWEST: &str = "2025-11-25";

const INSTRUCTIONS: &str = "The person reads your replies in a chat pane that can draw HTML. When a small self-contained chart, diagram or table would show something better than words (a comparison, a timeline, a dependency graph, numbers over time), call show with one HTML document. It runs in a sandboxed frame: inline scripts and styles work, but it has no network, so put everything inline (no CDN scripts, fonts or images; draw with SVG or canvas). Keep it small and say in your reply what it shows. Use it only when it helps; plain text stays the default.";

/// The tool's full name, as --allowedTools and a tool_use block give it.
pub fn tool_name() -> String {
    format!("mcp__{SERVER}__{TOOL}")
}

/// The MCP config that starts the server with `bin chat-visual`, as one
/// JSON string (claude's --mcp-config takes files or strings).
pub fn config(bin: &str) -> String {
    json!({"mcpServers": {SERVER: {"command": bin, "args": ["chat-visual"]}}}).to_string()
}

/// What a chat line gains: the server, and its one tool allowed.
pub fn launch_flags(bin: &str) -> String {
    format!(" --mcp-config {} --allowedTools {}", crate::worktree::sh_quote(&config(bin)), tool_name())
}

/// Why a show call's input is refused, or None when it can be drawn.
pub fn refusal(args: &Value) -> Option<String> {
    let html = match args.get("html").and_then(Value::as_str) {
        Some(h) if !h.trim().is_empty() => h,
        _ => return Some("show needs html: one HTML document".into()),
    };
    let n = html.chars().count();
    (n > HTML_MAX).then(|| format!("the HTML is {n} characters; a visual takes at most {HTML_MAX}: make it smaller"))
}

fn tool_spec() -> Value {
    json!({
        "name": TOOL,
        "description": "Draw one self-contained HTML document (a chart, diagram or table) in the chat. Inline scripts and styles run; there is no network.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "html": {"type": "string", "description": "A whole HTML document, everything inline"},
                "title": {"type": "string", "description": "A few words naming what it shows"},
                "height": {"type": "number", "description": "Pixels it needs, 80 to 2000; it reports its own height once drawn"},
            },
            "required": ["html"],
        },
    })
}

/// The answer to one JSON-RPC message from Claude Code (None for a
/// notification).
pub fn answer(m: &Value) -> Option<Value> {
    let id = m.get("id").cloned()?;
    let method = m.get("method").and_then(Value::as_str).unwrap_or("");
    let ok = |result: Value| Some(json!({"jsonrpc": "2.0", "id": id.clone(), "result": result}));
    match method {
        "initialize" => {
            let asked = m.pointer("/params/protocolVersion").and_then(Value::as_str).unwrap_or(NEWEST);
            ok(json!({
                "protocolVersion": if asked > NEWEST { NEWEST } else { asked },
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER, "version": env!("CARGO_PKG_VERSION")},
                "instructions": INSTRUCTIONS,
            }))
        }
        "tools/list" => ok(json!({"tools": [tool_spec()]})),
        "tools/call" if m.pointer("/params/name").and_then(Value::as_str) == Some(TOOL) => {
            let args = m.pointer("/params/arguments").cloned().unwrap_or(Value::Null);
            match refusal(&args) {
                Some(why) => ok(json!({"content": [{"type": "text", "text": why}], "isError": true})),
                None => ok(json!({"content": [{"type": "text", "text": "shown"}]})),
            }
        }
        "ping" => ok(json!({})),
        _ => Some(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("no method {method}")}})),
    }
}

/// Serve MCP on `input` and `out` until `input` ends (Claude Code exited).
pub fn serve(input: impl BufRead, mut out: impl Write) -> std::io::Result<()> {
    for line in input.lines() {
        let Ok(m) = serde_json::from_str::<Value>(&line?) else { continue };
        if let Some(r) = answer(&m) {
            writeln!(out, "{r}")?;
            out.flush()?;
        }
    }
    Ok(())
}

/// `seamux chat-visual`.
pub fn main(_args: &[String]) -> i32 {
    match serve(std::io::stdin().lock(), std::io::stdout()) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("chat-visual: {e}");
            1
        }
    }
}
