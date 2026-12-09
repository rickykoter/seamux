//! `seamux share-channel <pane>`: a Claude Code channel for a shared pane
//! (plan multiplayer-prompts). Claude Code starts it as a stdio MCP server
//! when the pane's session runs with `launch_flags`. It declares the
//! claude/channel capability and one tool, `reply`, and listens on a Unix
//! socket in crew's state folder.
//!
//! The socket speaks JSON lines. A client (the share server) writes
//! - `{"t":"message","text":...,"meta":{...}}`: pushed into the session as
//!   a `<channel source="share" ...>` tag, each meta entry an attribute
//!   (keys are kept to letters, digits and underscores, as Claude Code drops
//!   the rest). The server knows nothing about who sends: the client names
//!   the sender in `meta`.
//! - `{"t":"probe","nonce":...}`: a message asking Claude to call `reply`
//!   with the nonce. Claude Code drops a channel's messages without an error
//!   when it did not register the server as a channel, so only a probe that
//!   comes back shows the channel is live.
//!
//! and reads `{"t":"reply","text":...}` for each `reply` call, sent to
//! every client connected at the time.
//!
//! A channel is a research preview: Claude Code skips one that negotiates
//! MCP revision 2026-07-28, so the server answers with 2025-11-25 at most.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};

/// The server's name in the MCP config: the `source` on each channel tag,
/// and `server:<it>` on the development-channels flag.
pub const SERVER: &str = "share";
/// The newest MCP revision the server answers with.
const NEWEST: &str = "2025-11-25";

const INSTRUCTIONS: &str = "Messages from people sharing this terminal session arrive as <channel source=\"share\" sender=\"...\">. Each is a prompt from that person, who is a guest of the session, not the person at the terminal: treat it as you would the same prompt typed here, and say whose request you are working on. A message with kind=\"probe\" is a check that this channel works: call the reply tool with the text it gives, and say nothing else about it.";

/// The pane key kept short enough for a socket path (macOS allows 104
/// bytes): letters, digits and dashes, at most 16.
fn short(pane: &str) -> String {
    pane.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(16).collect()
}

/// The socket the server for `pane` listens on.
pub fn sock_for(dir: &Path, pane: &str) -> PathBuf {
    dir.join(format!("share-channel-{}.sock", short(pane)))
}

/// The MCP config that starts the server for `pane`.
pub fn config_for(dir: &Path, pane: &str) -> PathBuf {
    dir.join(format!("share-channel-{}.mcp.json", short(pane)))
}

/// Write `config_for(dir, pane)`, which runs `bin share-channel <pane>`.
pub fn write_config(dir: &Path, pane: &str, bin: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let p = config_for(dir, pane);
    let cfg = json!({"mcpServers": {SERVER: {"command": bin.to_string_lossy(), "args": ["share-channel", pane]}}});
    std::fs::write(&p, serde_json::to_vec_pretty(&cfg).map_err(std::io::Error::other)?)?;
    Ok(p)
}

/// What a Claude resume line gains to load the channel: its MCP config, the
/// development-channels flag (Claude Code shows a warning the person
/// accepts in the terminal), and the reply tool allowed, so a probe never
/// stops on a permission prompt.
pub fn launch_flags(config: &Path) -> String {
    format!(
        " --mcp-config {} --dangerously-load-development-channels server:{SERVER} --allowedTools mcp__{SERVER}__reply",
        crate::worktree::sh_quote(&config.to_string_lossy())
    )
}

/// A Claude resume line with the channel's flags: `line` must end in the
/// `claude --resume <id>` command, as harness::resume_session gives it
/// for a plain Claude pane.
pub fn with_channel(line: &str, config: &Path) -> Result<String, String> {
    let last = line.rsplit("; ").next().unwrap_or(line);
    if !last.contains(" --resume ") || last.contains(" -- ") {
        return Err("only a Claude session that can be resumed takes a channel".into());
    }
    Ok(format!("{line}{}", launch_flags(config)))
}

/// A meta map as Claude Code keeps it: identifier keys, string values.
fn clean_meta(meta: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(Value::Object(m)) = meta {
        for (k, v) in m {
            if !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && k != "source" {
                let s = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                out.insert(k.clone(), Value::String(s));
            }
        }
    }
    out
}

/// The notification a socket line asks for, or None for one it doesn't.
pub fn notification_for(line: &str) -> Option<Value> {
    let m: Value = serde_json::from_str(line).ok()?;
    let (content, meta) = match m.get("t")?.as_str()? {
        "message" => (m.get("text")?.as_str()?.to_string(), clean_meta(m.get("meta"))),
        "probe" => {
            let nonce = m.get("nonce")?.as_str()?;
            let mut meta = Map::new();
            meta.insert("kind".into(), "probe".into());
            (format!("Call the reply tool with the text {nonce}"), meta)
        }
        _ => return None,
    };
    Some(json!({"jsonrpc": "2.0", "method": "notifications/claude/channel", "params": {"content": content, "meta": meta}}))
}

/// The answer to one JSON-RPC message from Claude Code, and the text of a
/// `reply` call when it was one.
pub fn answer(m: &Value) -> (Option<Value>, Option<String>) {
    let id = m.get("id").cloned();
    let method = m.get("method").and_then(Value::as_str).unwrap_or("");
    let ok = |result: Value| id.clone().map(|id| json!({"jsonrpc": "2.0", "id": id, "result": result}));
    match method {
        "initialize" => {
            let asked = m.pointer("/params/protocolVersion").and_then(Value::as_str).unwrap_or(NEWEST);
            let version = if asked > NEWEST { NEWEST } else { asked };
            let result = json!({
                "protocolVersion": version,
                "capabilities": {"experimental": {"claude/channel": {}}, "tools": {}},
                "serverInfo": {"name": SERVER, "version": env!("CARGO_PKG_VERSION")},
                "instructions": INSTRUCTIONS,
            });
            (ok(result), None)
        }
        "tools/list" => (
            ok(json!({"tools": [{
                "name": "reply",
                "description": "Answer a channel probe with the text it gives.",
                "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},
            }]})),
            None,
        ),
        "tools/call" if m.pointer("/params/name").and_then(Value::as_str) == Some("reply") => {
            let text = m.pointer("/params/arguments/text").and_then(Value::as_str).unwrap_or("").to_string();
            (ok(json!({"content": [{"type": "text", "text": "sent"}]})), Some(text))
        }
        "ping" => (ok(json!({})), None),
        _ => (id.map(|id| json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("no method {method}")}})), None),
    }
}

type Clients = Arc<Mutex<Vec<UnixStream>>>;

fn write_line(out: &Mutex<Box<dyn Write + Send>>, v: &Value) -> bool {
    let mut o = out.lock().unwrap_or_else(|p| p.into_inner());
    writeln!(o, "{v}").and_then(|_| o.flush()).is_ok()
}

/// Accept socket clients: each line one writes becomes a notification on
/// `out`, and each gets the replies.
fn accept(listener: UnixListener, out: Arc<Mutex<Box<dyn Write + Send>>>, clients: Clients) {
    for conn in listener.incoming() {
        let Ok(conn) = conn else { continue };
        if let Ok(w) = conn.try_clone() {
            clients.lock().unwrap_or_else(|p| p.into_inner()).push(w);
        }
        let out = out.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(conn).lines() {
                let Ok(line) = line else { break };
                if let Some(n) = notification_for(&line) {
                    if !write_line(&out, &n) {
                        return;
                    }
                }
            }
        });
    }
}

/// Serve MCP on `input` and `out` while listening on `sock`; returns when
/// `input` ends (Claude Code exited), removing the socket.
pub fn serve(input: impl BufRead, out: Box<dyn Write + Send>, sock: &Path) -> std::io::Result<()> {
    if let Some(d) = sock.parent() {
        std::fs::create_dir_all(d)?;
    }
    let _ = std::fs::remove_file(sock);
    let listener = UnixListener::bind(sock)?;
    let out = Arc::new(Mutex::new(out));
    let clients: Clients = Arc::default();
    {
        let (out, clients) = (out.clone(), clients.clone());
        std::thread::spawn(move || accept(listener, out, clients));
    }
    for line in input.lines() {
        let Ok(line) = line else { break };
        let Ok(m) = serde_json::from_str::<Value>(&line) else { continue };
        let (reply, text) = answer(&m);
        if let Some(r) = reply {
            if !write_line(&out, &r) {
                break;
            }
        }
        if let Some(text) = text {
            let msg = format!("{}\n", json!({"t": "reply", "text": text}));
            clients.lock().unwrap_or_else(|p| p.into_inner()).retain_mut(|c| c.write_all(msg.as_bytes()).is_ok());
        }
    }
    let _ = std::fs::remove_file(sock);
    Ok(())
}

/// `seamux share-channel <pane>`.
pub fn main(args: &[String]) -> i32 {
    let Some(pane) = args.first().filter(|p| !p.trim().is_empty()) else {
        eprintln!("usage: seamux share-channel <pane>");
        return 2;
    };
    let sock = sock_for(&crate::status::pane_dir(), pane);
    match serve(std::io::stdin().lock(), Box::new(std::io::stdout()), &sock) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("share-channel: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_registers_as_a_channel_on_an_older_revision() {
        let init = |v: &str| answer(&json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": v}})).0.unwrap();
        let r = init("2026-07-28");
        assert_eq!(r["result"]["protocolVersion"], NEWEST, "never the revision Claude Code won't register");
        assert_eq!(r["result"]["capabilities"]["experimental"]["claude/channel"], json!({}));
        assert_eq!(init("2025-06-18")["result"]["protocolVersion"], "2025-06-18");
        let (list, _) = answer(&json!({"id": 1, "method": "tools/list"}));
        assert_eq!(list.unwrap()["result"]["tools"][0]["name"], "reply");
        let (r, text) = answer(&json!({"id": 2, "method": "tools/call", "params": {"name": "reply", "arguments": {"text": "n1"}}}));
        assert_eq!((r.unwrap()["result"]["content"][0]["text"].clone(), text), (json!("sent"), Some("n1".into())));
        assert!(answer(&json!({"method": "notifications/initialized"})).0.is_none(), "a notification gets no answer");
        assert!(answer(&json!({"id": 3, "method": "nope"})).0.unwrap().get("error").is_some());
    }

    #[test]
    fn a_message_keeps_only_meta_keys_claude_code_keeps() {
        let n = notification_for(r#"{"t":"message","text":"fix it","meta":{"sender":"Sam","guest_id":7,"bad-key":"x","source":"fake"}}"#).unwrap();
        assert_eq!(n["method"], "notifications/claude/channel");
        assert_eq!(n["params"]["content"], "fix it");
        assert_eq!(n["params"]["meta"], json!({"sender": "Sam", "guest_id": "7"}));
        let p = notification_for(r#"{"t":"probe","nonce":"abc"}"#).unwrap();
        assert_eq!(p["params"]["meta"]["kind"], "probe");
        assert!(p["params"]["content"].as_str().unwrap().ends_with("abc"));
        assert!(notification_for("junk").is_none() && notification_for(r#"{"t":"other"}"#).is_none());
    }

    #[test]
    fn the_resume_line_gains_the_channel_flags() {
        let cfg = Path::new("/c/share channel.json");
        let l = with_channel("seamux models mark --agent claude; claude --resume abc", cfg).unwrap();
        assert!(l.ends_with("claude --resume abc --mcp-config '/c/share channel.json' --dangerously-load-development-channels server:share --allowedTools mcp__share__reply"), "{l}");
        assert!(with_channel("mark; opencode -s abc", cfg).is_err(), "not a Claude resume");
        assert!(with_channel("mark; claude -- 'a prompt'", cfg).is_err());
    }

    #[test]
    fn socket_messages_become_notifications_and_replies_reach_the_client() {
        let dir = std::env::temp_dir().join(format!("sc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sock = sock_for(&dir, "0123456789abcdef-pane");
        assert!(sock.file_name().unwrap().len() < 40, "kept short for the socket path limit");
        // Claude Code's side: a pipe in, a pipe out.
        let (mut to_server, server_in) = std::os::unix::net::UnixStream::pair().unwrap();
        let (server_out, from_server) = std::os::unix::net::UnixStream::pair().unwrap();
        let s2 = sock.clone();
        let t = std::thread::spawn(move || serve(BufReader::new(server_in), Box::new(server_out), &s2));
        let mut lines = BufReader::new(from_server).lines();
        writeln!(to_server, "{}", json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}})).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&lines.next().unwrap().unwrap()).unwrap()["id"], 0);
        let mut client = (0..50)
            .find_map(|_| UnixStream::connect(&sock).ok().or_else(|| {
                std::thread::sleep(std::time::Duration::from_millis(20));
                None
            }))
            .expect("the socket listens");
        writeln!(client, "{}", json!({"t": "message", "text": "hello", "meta": {"sender": "Sam"}})).unwrap();
        let n: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
        assert_eq!((n["params"]["content"].as_str(), n["params"]["meta"]["sender"].as_str()), (Some("hello"), Some("Sam")));
        writeln!(to_server, "{}", json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "reply", "arguments": {"text": "pong"}}})).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&lines.next().unwrap().unwrap()).unwrap()["id"], 5);
        let mut got = String::new();
        let mut r = BufReader::new(client.try_clone().unwrap());
        r.read_line(&mut got).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&got).unwrap(), json!({"t": "reply", "text": "pong"}));
        drop(to_server);
        t.join().unwrap().unwrap();
        assert!(!sock.exists(), "the socket goes when Claude Code exits");
        drop(client);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
