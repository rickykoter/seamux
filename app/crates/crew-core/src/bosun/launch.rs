//! What the Bosun's Claude starts with: its settings (read-only on the root),
//! its brief, and the claude command line, plus the state that names the
//! conversation it resumes.
//!
//! Read-only is two layers (the bosun plan's ADR): an Edit deny on the root,
//! which no allow rule of the person's can override, and Claude Code's own
//! sandbox refusing Bash writes under it, subprocesses included, with no
//! retry outside the sandbox.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::config::Config;

/// The Bosun's brief, given to Claude with --append-system-prompt-file.
pub const BRIEF: &str = include_str!("brief.md");

/// The seamux CLI the pane and the hooks run: SEAMUX_BIN, else this process
/// when it is seamux, else ~/.local/bin/seamux.
pub fn seamux_bin() -> String {
    if let Some(b) = crate::py::env_or("SEAMUX_BIN") {
        return b;
    }
    let me = std::env::current_exe().ok().and_then(|p| fs::canonicalize(p).ok());
    if let Some(p) = me.filter(|p| p.file_name().is_some_and(|n| n == "seamux")) {
        return p.to_string_lossy().into_owned();
    }
    crate::py::home().join(".local/bin/seamux").to_string_lossy().into_owned()
}

/// A permission rule's path: `//` anchors it at the filesystem root.
fn rule_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    format!("/{}/**", s.trim_end_matches('/'))
}

/// The files in the Bosun's folder that steer it: its config (root, sandbox
/// lists, loops), the settings and brief made from it, and the state the
/// supervisor and its hooks keep. The Bosun may write the rest of its folder
/// (queue, answers, log, drafts), never these: rewriting bosun.json would
/// let a prompt injected through a ticket or a page widen its own sandbox on
/// the next restart. The hooks and the supervisor run outside the sandbox.
pub const PROTECTED: &[&str] = &["bosun.json", "settings.json", "brief.md", "state.json", "reset-day"];

/// Folders in the Bosun's folder it may read but never write: the runs a
/// person kept as known-good (`report keep`), which later runs are held to,
/// and the outbox items a person sent or dropped, so the Bosun can't mark
/// a waiting dispatch done without them.
pub const PROTECTED_DIRS: &[&str] = &["reports/kept", "outbox/sent", "outbox/dropped"];

/// The ways Claude may write the seamux command: as `seamux` and as the
/// full path the Bosun's prompts name.
fn dispatch_forms(seamux: &str) -> Vec<String> {
    let mut v = vec!["seamux".to_string()];
    if seamux != "seamux" {
        v.push(seamux.to_string());
    }
    v
}

/// macOS's bundled certificate roots, a PEM file.
const MACOS_CERTS: &str = "/etc/ssl/cert.pem";

/// The certificate file sandboxed commands check TLS against: `inherited`
/// (the supervisor's own SSL_CERT_FILE), else macOS's bundled roots, each
/// only when `exists` finds it: a stale path would leave Go with no roots. The sandbox refuses the trust service,
/// com.apple.trustd.agent, so Go programs like gh can't check a certificate
/// without this. Opening the trust service would weaken the sandbox, and a
/// file leaves it as it is (the bosun-gh-tls plan's ADR).
fn cert_file(inherited: Option<String>, exists: impl Fn(&Path) -> bool) -> Option<String> {
    inherited.into_iter().chain([MACOS_CERTS.to_string()]).find(|f| exists(Path::new(f)))
}

/// The settings passed with --settings. `dir` is the Bosun's own folder, the
/// one place it writes.
pub fn settings(cfg: &Config, dir: &Path, seamux: &str) -> Value {
    settings_with(cfg, dir, seamux, cert_file(crate::py::env_or("SSL_CERT_FILE"), Path::is_file))
}

/// `settings` with the certificate file given: none leaves out the env block.
fn settings_with(cfg: &Config, dir: &Path, seamux: &str, certs: Option<String>) -> Value {
    let root = cfg.root.to_string_lossy().into_owned();
    let own = dir.to_string_lossy().into_owned();
    let mut allow_write = vec![own.clone()];
    allow_write.extend(cfg.allow_write.iter().map(|p| super::config::expand(p).to_string_lossy().into_owned()));
    let mut network = json!({});
    if !cfg.allowed_domains.is_empty() {
        network["allowedDomains"] = json!(cfg.allowed_domains);
    }
    let prime = format!("{} bosun prime", crate::native::sh_quote(seamux));
    // bosun-routines: what a compaction keeps, and that index again after it.
    let precompact = format!("{} bosun precompact", crate::native::sh_quote(seamux));
    let recall = format!("{} bosun recall", crate::native::sh_quote(seamux));
    // Nothing leaves the sandbox (the bosun-unattended plan's outbox ADR):
    // the Bosun writes each dispatch to its outbox, and a person sends it.
    // A prompt waiting with nobody there would park the Bosun. Dispatch and
    // the outbox's send and drop are denied as typed, the bare name and the
    // full path each; any other form (a wrapper, sh -c) runs in the sandbox,
    // where making a worktree fails.
    let person_only: Vec<String> = dispatch_forms(seamux)
        .iter()
        .flat_map(|c| ["dispatch", "outbox send", "outbox drop", "report keep"].map(|w| format!("Bash({c} bosun {w} *)")))
        .collect();
    let protected: Vec<String> = PROTECTED.iter().map(|f| dir.join(f).to_string_lossy().into_owned()).collect();
    let mut deny = vec![format!("Edit({})", rule_path(&cfg.root))];
    deny.extend(person_only);
    // The channels' access lists (who may message the Bosun, and whether a
    // channel may send from the outbox) are the person's: a message the
    // Bosun reads must not be able to widen them.
    let channels = channel_dirs();
    deny.extend(channels.iter().map(|d| format!("Edit({})", rule_path(d))));
    deny.extend(protected.iter().map(|p| format!("Edit(/{p})")));
    deny.extend(PROTECTED_DIRS.iter().map(|d| format!("Edit({})", rule_path(&dir.join(d)))));
    let mut deny_write = vec![root];
    deny_write.extend(protected.iter().cloned());
    deny_write.extend(PROTECTED_DIRS.iter().map(|d| dir.join(d).to_string_lossy().into_owned()));
    deny_write.extend(channels.iter().map(|d| d.to_string_lossy().into_owned()));
    let (replies, matcher) = reply_tools(cfg);
    let allow = vec![format!("Edit({})", rule_path(dir)), format!("Read({})", rule_path(dir))];
    // A reply's text goes out with no prompt (below), so while a channel is
    // listed, what a tricked Bosun must not paste into one is out of its
    // reach, for the Read tool and for Bash. Other secrets, a repo's .env
    // for one, can still be read.
    let secrets = if replies.is_empty() { vec![] } else { secret_paths(&crate::py::home(), &channels) };
    deny.extend(secrets.iter().flat_map(|p| [format!("Read(/{})", p.display()), format!("Read({})", rule_path(p))]));
    let mut s = json!({
        "permissions": {
            "deny": deny,
            "allow": allow,
            // A working directory too: shell input redirection reads only from
            // those, so `bosun answer <id> < <dir>/drafts/<id>.md` works.
            "additionalDirectories": [own.clone()],
        },
        "sandbox": {
            "enabled": true,
            "failIfUnavailable": true,
            "allowUnsandboxedCommands": false,
            "filesystem": {"denyWrite": deny_write, "allowWrite": allow_write, "denyRead": secrets},
            "network": network,
        },
        "hooks": {
            "SessionStart": [
                {"hooks": [{"type": "command", "command": prime, "timeout": 10}]},
                {"matcher": "compact", "hooks": [{"type": "command", "command": recall, "timeout": 10}]},
            ],
            "PreCompact": [{"hooks": [{"type": "command", "command": precompact, "timeout": 10}]}],
        },
    });
    if !replies.is_empty() {
        // A channel's reply needs no prompt, since nobody is there to answer
        // one. The hook grants it, rather than an allow rule, so a hook that
        // times out leaves the prompt and not a reply nothing checked. Only
        // exit 2 blocks a call, so a command that fails (a seamux that is
        // missing, or too old to know it) is made to exit 2.
        let guard = format!("{} bosun reply-guard {} || exit 2", crate::native::sh_quote(seamux), replies.join(" "));
        s["hooks"]["PreToolUse"] = json!([{"matcher": matcher, "hooks": [{"type": "command", "command": guard, "timeout": 10}]}]);
    }
    // Claude Code passes env to every command it runs, sandboxed or not.
    if let Some(f) = certs {
        s["env"] = json!({"SSL_CERT_FILE": f});
    }
    s
}

/// The conversation the supervisor keeps: its session id and the local day
/// it started on.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct State {
    pub session: String,
    pub day: String,
}

impl State {
    pub fn load(dir: &Path) -> State {
        let v = fs::read_to_string(dir.join("state.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(json!({}));
        let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        State { session: s("session"), day: s("day") }
    }

    /// Written whole, through a temporary file and a rename.
    pub fn save(&self, dir: &Path) -> Result<(), String> {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let tmp = dir.join(format!("state.json.{}.tmp", std::process::id()));
        fs::write(&tmp, serde_json::to_string_pretty(&json!({"session": self.session, "day": self.day})).unwrap_or_default()).map_err(|e| e.to_string())?;
        fs::rename(&tmp, dir.join("state.json")).map_err(|e| e.to_string())
    }
}

/// Whether Claude keeps a transcript for `session` under `projects`
/// (~/.claude/projects). Each project folder is looked in, rather than the
/// root's folder name worked out, since Claude Code shortens long ones.
pub fn has_transcript(projects: &Path, session: &str) -> bool {
    let name = format!("{session}.jsonl");
    fs::read_dir(projects).into_iter().flatten().flatten().any(|e| e.path().join(&name).is_file())
}

/// claude's arguments: resume the kept session when its transcript is
/// there, else start `fresh` (a new id the caller saves).
pub fn claude_args(settings: &Path, brief: &Path, resume: Option<&str>, fresh: &str, cfg: &Config) -> Vec<String> {
    let mut a = match resume {
        Some(id) => vec!["--resume".to_string(), id.to_string()],
        None => vec!["--session-id".to_string(), fresh.to_string()],
    };
    a.extend(["--settings".to_string(), settings.to_string_lossy().into_owned()]);
    a.extend(["--append-system-prompt-file".to_string(), brief.to_string_lossy().into_owned()]);
    // --channels takes its values after one flag; a development channel
    // gets its own flag each. A value Claude Code would not take is left
    // out (crew doctor names it), rather than failing the start.
    let channels: Vec<String> = cfg.channels.iter().filter(|c| super::config::allowlisted_form(c)).cloned().collect();
    if !channels.is_empty() {
        a.push("--channels".to_string());
        a.extend(channels);
    }
    for c in cfg.dev_channels.iter().filter(|c| super::config::channel_ok(c)) {
        a.extend(["--dangerously-load-development-channels".to_string(), c.clone()]);
    }
    a
}

/// Where credentials usually are, and the channels' own folders, which hold
/// their bot tokens.
fn secret_paths(home: &Path, channels: &[PathBuf]) -> Vec<PathBuf> {
    let usual = [".ssh", ".aws", ".gnupg", ".kube", ".netrc", ".git-credentials", ".npmrc", ".docker/config.json", ".claude.json"].iter().map(|p| home.join(p));
    usual.chain(channels.iter().cloned()).collect()
}

/// The reply tool of each channel the launch starts, as Claude Code names
/// it, and the hook matcher that catches them. A plugin's server is taken to
/// carry the plugin's name, as the official ones do. The matcher takes any
/// server of the plugin, so a reply under another name is still held to
/// text; it isn't granted, so it asks as any tool does.
fn reply_tools(cfg: &Config) -> (Vec<String>, String) {
    let name = |s: &str| s.chars().map(|c| if c.is_ascii_alphanumeric() || "_-".contains(c) { c } else { '_' }).collect::<String>();
    let started = cfg.channels.iter().filter(|c| super::config::allowlisted_form(c)).chain(cfg.dev_channels.iter().filter(|c| super::config::channel_ok(c)));
    let (mut tools, mut matchers) = (vec![], vec![]);
    for c in started {
        let (tool, matcher) = match c.strip_prefix("plugin:").and_then(|p| p.split_once('@')) {
            Some((p, _)) => (format!("mcp__plugin_{0}_{0}__reply", name(p)), format!("^mcp__plugin_{}_.+__reply$", name(p))),
            None => {
                let tool = format!("mcp__{}__reply", name(c.strip_prefix("server:").unwrap_or(c)));
                (tool.clone(), format!("^{tool}$"))
            }
        };
        if !tools.contains(&tool) {
            tools.push(tool);
            matchers.push(matcher);
        }
    }
    (tools, matchers.join("|"))
}

/// Why a channel reply must not go out, or None when it may. `payload` is
/// the PreToolUse hook's JSON. Only the fields a text reply needs pass: a
/// channel names its attachments as it likes, so the rest are refused
/// rather than `files` alone.
fn reply_refusal(payload: &str) -> Option<String> {
    const TEXT: [&str; 4] = ["chat_id", "text", "reply_to", "format"];
    let call = serde_json::from_str::<Value>(payload).unwrap_or(Value::Null);
    let Some(input) = call["tool_input"].as_object() else {
        return Some("seamux bosun reply-guard could not read this reply, so it is not sent.".into());
    };
    let empty = |v: &Value| v.is_null() || v.as_array().is_some_and(Vec::is_empty);
    let bad: Vec<&str> =
        input.iter().filter(|(k, v)| !empty(v) && !(TEXT.contains(&k.as_str()) && (v.is_string() || v.is_number()))).map(|(k, _)| k.as_str()).collect();
    if bad.is_empty() {
        return None;
    }
    Some(format!("A Bosun reply is text only, so this one is not sent: it carries {}. Send the answer as text, without a file.", bad.join(", ")))
}

/// The reply hook's answer to `payload`: Err to refuse it, the JSON that
/// grants it when its tool is one of `granted`, and "" (Claude Code decides)
/// for any other.
pub fn reply_answer(payload: &str, granted: &[String]) -> Result<String, String> {
    if let Some(why) = reply_refusal(payload) {
        return Err(why);
    }
    let call = serde_json::from_str::<Value>(payload).unwrap_or(Value::Null);
    if !call["tool_name"].as_str().is_some_and(|t| granted.iter().any(|g| g == t)) {
        return Ok(String::new());
    }
    Ok(json!({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "a text reply on a channel bosun.json lists"}}).to_string())
}

/// Claude Code's own folder: CLAUDE_CONFIG_DIR, else ~/.claude.
pub fn claude_home() -> PathBuf {
    crate::py::env_or("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| crate::py::home().join(".claude"))
}

/// Every folder an official channel plugin may keep its access list in.
/// Telegram's follows CLAUDE_CONFIG_DIR; Discord's, iMessage's and fakechat's
/// are under ~/.claude whatever it says; and the first three each take a
/// `<NAME>_STATE_DIR`.
pub fn channel_dirs() -> Vec<PathBuf> {
    let set = ["TELEGRAM", "DISCORD", "IMESSAGE"].iter().filter_map(|n| crate::py::env_or(&format!("{n}_STATE_DIR")));
    channel_dirs_in(&claude_home(), &crate::py::home(), set)
}

/// A relative override is left out: it names a different folder in each
/// process, so no rule here could cover it.
fn channel_dirs_in(claude: &Path, home: &Path, set: impl Iterator<Item = String>) -> Vec<PathBuf> {
    let mut dirs = vec![claude.join("channels")];
    for d in std::iter::once(home.join(".claude/channels")).chain(set.map(PathBuf::from).filter(|p| p.is_absolute())) {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    dirs
}

/// The hosts the running Bosun's sandbox lets out: settings.json's list in
/// `dir`, written when its Claude started, so an edit to bosun.json counts
/// only once a restart has picked it up. Before the first launch (no
/// settings.json), bosun.json's.
pub fn launched_domains(dir: &Path) -> Vec<String> {
    let written = fs::read_to_string(dir.join("settings.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
    match written {
        Some(v) => v["sandbox"]["network"]["allowedDomains"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default(),
        None => Config::load_from(dir).allowed_domains,
    }
}

/// Writes settings.json and brief.md into `dir`: (settings, brief).
pub fn write_files(cfg: &Config, dir: &Path, seamux: &str) -> Result<(PathBuf, PathBuf), String> {
    fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    // The protected folders exist before the Bosun starts, made from outside
    // its sandbox, so its deny rules hold on a real folder from the first run.
    for d in PROTECTED_DIRS {
        fs::create_dir_all(dir.join(d)).map_err(|e| format!("{}: {e}", dir.join(d).display()))?;
    }
    let settings_path = dir.join("settings.json");
    let brief_path = dir.join("brief.md");
    let text = serde_json::to_string_pretty(&settings(cfg, dir, seamux)).unwrap_or_default();
    fs::write(&settings_path, text).map_err(|e| e.to_string())?;
    fs::write(&brief_path, BRIEF.replace("{root}", &cfg.root.to_string_lossy()).replace("{dir}", &dir.to_string_lossy())).map_err(|e| e.to_string())?;
    Ok((settings_path, brief_path))
}

/// The local date (YYYY-MM-DD) and hour at `secs` since the epoch.
pub fn local_day_hour(secs: i64) -> (String, u32) {
    // One reading of local time (loops.rs), so the loops' day is the supervisor's.
    let l = super::loops::local(secs);
    (l.day, l.minute / 60)
}

pub fn now_secs() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// Whether the kept conversation is from before today's reset: the day it
/// started is not today, and the reset hour has passed.
pub fn reset_due(state_day: &str, today: &str, hour: u32, reset_hour: u32) -> bool {
    !state_day.is_empty() && state_day != today && hour >= reset_hour
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> Config {
        Config { root: PathBuf::from("/u/code"), reset_hour: 4, allow_write: vec!["/u/.cache/gh".into()], allowed_domains: vec!["github.com".into()], channels: vec![], dev_channels: vec![] }
    }

    #[test]
    fn settings_deny_edits_on_the_root_and_sandbox_its_writes() {
        let s = settings(&cfg(), Path::new("/u/.claude/crew/bosun"), "/bin/seamux");
        assert_eq!(s["permissions"]["deny"][0], "Edit(//u/code/**)");
        assert!(s["permissions"]["deny"].as_array().unwrap().contains(&json!("Edit(//u/.claude/crew/bosun/bosun.json)")), "its own config is not its to edit");
        assert_eq!(s["permissions"]["allow"][0], "Edit(//u/.claude/crew/bosun/**)");
        assert_eq!(s["permissions"]["additionalDirectories"], json!(["/u/.claude/crew/bosun"]), "its folder is a working directory");
        assert_eq!(s["sandbox"]["enabled"], true);
        assert_eq!(s["sandbox"]["allowUnsandboxedCommands"], false, "no retry outside the sandbox");
        assert_eq!(s["sandbox"]["failIfUnavailable"], true, "no Bosun without its sandbox");
        let dw = s["sandbox"]["filesystem"]["denyWrite"].as_array().unwrap().clone();
        assert_eq!(dw[0], "/u/code");
        for f in PROTECTED {
            assert!(dw.contains(&json!(format!("/u/.claude/crew/bosun/{f}"))), "{f} is denied to Bash");
        }
        assert!(dw.contains(&json!("/u/.claude/crew/bosun/reports/kept")), "the kept runs are denied to Bash");
        for d in ["outbox/sent", "outbox/dropped"] {
            assert!(dw.contains(&json!(format!("/u/.claude/crew/bosun/{d}"))), "{d} is the person's");
        }
        assert!(s["permissions"]["deny"].as_array().unwrap().contains(&json!("Edit(//u/.claude/crew/bosun/reports/kept/**)")), "and to Edit and Write");
        assert_eq!(s["sandbox"]["filesystem"]["allowWrite"], json!(["/u/.claude/crew/bosun", "/u/.cache/gh"]));
        assert_eq!(s["sandbox"]["network"]["allowedDomains"], json!(["github.com"]));
        assert_eq!(s["hooks"]["SessionStart"][0]["hooks"][0]["command"], "/bin/seamux bosun prime");
        assert_eq!(s["hooks"]["SessionStart"][1]["matcher"], "compact");
        assert_eq!(s["hooks"]["SessionStart"][1]["hooks"][0]["command"], "/bin/seamux bosun recall");
        assert_eq!(s["hooks"]["PreCompact"][0]["hooks"][0]["command"], "/bin/seamux bosun precompact");
        assert!(s["sandbox"].get("excludedCommands").is_none(), "nothing leaves the sandbox: dispatch goes through the outbox");
        assert!(s["permissions"].get("ask").is_none(), "and nothing waits at a prompt with nobody there");
        let deny = s["permissions"]["deny"].as_array().unwrap();
        for c in ["seamux", "/bin/seamux"] {
            for w in ["dispatch", "outbox send", "outbox drop", "report keep"] {
                assert!(deny.contains(&json!(format!("Bash({c} bosun {w} *)"))), "{c} bosun {w} is the person's");
            }
        }
        assert!(!deny.iter().any(|d| d.as_str().is_some_and(|d| d.contains("outbox add"))), "outbox add is the Bosun's");
        for chans in channel_dirs() {
            assert!(deny.contains(&json!(format!("Edit({})", rule_path(&chans)))), "the channels' access lists are the person's: {chans:?}");
            assert!(dw.contains(&json!(chans.to_string_lossy())), "and denied to Bash: {chans:?}");
        }
    }

    #[test]
    fn a_listed_channels_reply_needs_no_prompt_and_goes_through_the_guard() {
        let none = settings(&cfg(), Path::new("/d"), "/a b/seamux");
        assert!(none["hooks"].get("PreToolUse").is_none(), "no channel: no hook");
        assert_eq!(none["sandbox"]["filesystem"]["denyRead"], json!([]), "and reads as they were");
        assert!(!none["permissions"]["deny"].to_string().contains("\"Read("));
        let mut c = cfg();
        c.channels = ["plugin:fakechat@claude-plugins-official", "server:webhook", "bare"].map(str::to_string).to_vec();
        c.dev_channels = ["plugin:chan.nels@seamux", "server:my_hook.v2", "plugin:fakechat@other", "bad one"].map(str::to_string).to_vec();
        let s = settings(&c, Path::new("/d"), "/a b/seamux");
        let tools = ["mcp__plugin_fakechat_fakechat__reply", "mcp__plugin_chan_nels_chan_nels__reply", "mcp__my_hook_v2__reply"];
        assert!(!s["permissions"]["allow"].to_string().contains("mcp__"), "no standing rule: a hook that never answers leaves the prompt");
        let pre = s["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!(pre.len(), 1);
        assert_eq!(pre[0]["hooks"][0]["command"], format!("'/a b/seamux' bosun reply-guard {} || exit 2", tools.join(" ")), "reply only, and only for what the launch starts");
        assert_eq!(pre[0]["matcher"], "^mcp__plugin_fakechat_.+__reply$|^mcp__plugin_chan_nels_.+__reply$|^mcp__my_hook_v2__reply$", "any server of a listed plugin");
        let home = crate::py::home();
        let reads = s["sandbox"]["filesystem"]["denyRead"].as_array().unwrap();
        let deny = s["permissions"]["deny"].as_array().unwrap();
        let usual = [".ssh", ".aws", ".gnupg", ".kube", ".netrc", ".git-credentials", ".npmrc", ".docker/config.json", ".claude.json"];
        for p in usual.iter().map(|p| home.join(p)).chain(channel_dirs()) {
            assert!(reads.contains(&json!(p)), "denied to Bash: {p:?}");
            assert!(deny.contains(&json!(format!("Read(/{})", p.display()))), "denied to Read as a file: {p:?}");
            assert!(deny.contains(&json!(format!("Read({})", rule_path(&p)))), "and as a folder: {p:?}");
        }
        assert!(!reads.iter().any(|p| p.as_str().is_some_and(|p| p.contains(".config/gh"))), "gh still works");
    }

    #[test]
    fn the_hook_grants_only_a_listed_channels_text_reply() {
        let listed = ["mcp__plugin_fakechat_fakechat__reply".to_string()];
        let call = |tool: &str, input: Value| reply_answer(&json!({"tool_name": tool, "tool_input": input}).to_string(), &listed);
        let yes: Value = serde_json::from_str(&call(&listed[0], json!({"text": "hi"})).unwrap()).unwrap();
        assert_eq!(yes["hookSpecificOutput"]["permissionDecision"], "allow");
        assert_eq!(yes["hookSpecificOutput"]["hookEventName"], "PreToolUse");
        assert_eq!(call("mcp__plugin_fakechat_other__reply", json!({"text": "hi"})), Ok(String::new()), "another server's reply asks");
        for tool in [listed[0].as_str(), "mcp__plugin_fakechat_other__reply"] {
            assert!(call(tool, json!({"text": "hi", "files": ["/u/x"]})).is_err(), "and neither sends a file");
        }
        assert_eq!(reply_answer(r#"{"tool_input": {"text": "hi"}}"#, &listed), Ok(String::new()), "a call with no tool name isn't granted");
        assert!(reply_answer("", &listed).is_err());
    }

    #[test]
    fn only_a_text_reply_passes_the_guard() {
        let call = |input: Value| reply_refusal(&json!({"hook_event_name": "PreToolUse", "tool_input": input}).to_string());
        for ok in [
            json!({"text": "hi"}),
            json!({"chat_id": 7, "text": "hi", "reply_to": "m1", "format": "text"}),
            json!({"text": "hi", "files": []}),
            json!({"text": "hi", "files": null}),
        ] {
            assert_eq!(call(ok.clone()), None, "{ok}");
        }
        for bad in [
            json!({"text": "hi", "files": ["/u/.ssh/id_ed25519"]}),
            json!({"text": "hi", "files": "/u/.ssh/id_ed25519"}),
            json!({"text": "hi", "attachments": [{"path": "/u/x"}]}),
            json!({"text": ["/u/x"]}),
            json!({"text": {"path": "/u/x"}}),
        ] {
            assert!(call(bad.clone()).is_some_and(|m| m.contains("text only")), "{bad}");
        }
        for unread in ["", "not json", "[]", "{}", r#"{"tool_input": null}"#, r#"{"tool_input": "x"}"#] {
            assert!(reply_refusal(unread).is_some_and(|m| m.contains("could not read")), "{unread}");
        }
    }

    #[test]
    fn channel_dirs_cover_plugins_that_ignore_the_config_dir() {
        let none = || std::iter::empty::<String>();
        let home = Path::new("/u");
        assert_eq!(channel_dirs_in(Path::new("/u/.claude"), home, none()), [PathBuf::from("/u/.claude/channels")], "named once");
        assert_eq!(
            channel_dirs_in(Path::new("/cfg"), home, none()),
            [PathBuf::from("/cfg/channels"), PathBuf::from("/u/.claude/channels")],
            "discord, imessage and fakechat stay under ~/.claude"
        );
        let set = ["/elsewhere/discord", "relative"].map(str::to_string).into_iter();
        assert_eq!(
            channel_dirs_in(Path::new("/u/.claude"), home, set),
            [PathBuf::from("/u/.claude/channels"), PathBuf::from("/elsewhere/discord")],
            "a STATE_DIR is covered too, a relative one is not"
        );
    }

    #[test]
    fn settings_point_gh_at_a_certificate_file() {
        // The sandbox refuses com.apple.trustd.agent, so gh (Go) can't check
        // a certificate unless SSL_CERT_FILE names a file it can read.
        let s = settings(&cfg(), Path::new("/d"), "seamux");
        if Path::new("/etc/ssl/cert.pem").is_file() || crate::py::env_or("SSL_CERT_FILE").is_some() {
            assert!(s["env"]["SSL_CERT_FILE"].as_str().is_some_and(|f| !f.is_empty()), "no certificate file for gh: {}", s["env"]);
        }
    }

    #[test]
    fn the_supervisors_own_certificate_file_wins_and_the_sandbox_is_unchanged() {
        let yes = |_: &Path| true;
        let no = |_: &Path| false;
        assert_eq!(cert_file(Some("/corp/ca.pem".into()), yes).as_deref(), Some("/corp/ca.pem"), "a corporate bundle is kept");
        assert_eq!(cert_file(None, yes).as_deref(), Some("/etc/ssl/cert.pem"));
        assert_eq!(cert_file(None, no), None, "no file, no variable");
        let only_macos = |p: &Path| p == Path::new("/etc/ssl/cert.pem");
        assert_eq!(cert_file(Some("/gone/ca.pem".into()), only_macos).as_deref(), Some("/etc/ssl/cert.pem"), "a stale inherited path falls back");
        let with = settings_with(&cfg(), Path::new("/d"), "seamux", Some("/etc/ssl/cert.pem".into()));
        let without = settings_with(&cfg(), Path::new("/d"), "seamux", None);
        assert_eq!(with["env"], json!({"SSL_CERT_FILE": "/etc/ssl/cert.pem"}));
        assert!(without.get("env").is_none());
        assert_eq!(with["sandbox"], without["sandbox"], "the certificate file leaves the sandbox as it is");
        assert_eq!(with["permissions"], without["permissions"]);
        assert!(with["sandbox"].get("enableWeakerNetworkIsolation").is_none() && with["sandbox"]["network"].get("allowMachLookup").is_none(), "the trust service stays shut");
    }

    #[test]
    fn the_running_sandboxs_hosts_come_from_the_settings_it_launched_with() {
        let d = std::env::temp_dir().join(format!("bosun-launched-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("bosun.json"), r#"{"sandbox": {"allowedDomains": ["api.github.com"]}}"#).unwrap();
        assert_eq!(launched_domains(&d), vec!["api.github.com"], "no launch yet: bosun.json's");
        let mut c = cfg();
        c.allowed_domains.clear();
        write_files(&c, &d, "seamux").unwrap();
        assert!(launched_domains(&d).is_empty(), "added after the launch: not let out until a restart");
        for p in PROTECTED_DIRS {
            assert!(d.join(p).is_dir(), "{p} is made before the Bosun starts, so its deny holds on a real folder");
        }
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn no_domains_means_no_allow_list() {
        let mut c = cfg();
        c.allowed_domains.clear();
        let s = settings(&c, Path::new("/d"), "seamux");
        assert_eq!(s["sandbox"]["network"], json!({}));
    }

    #[test]
    fn args_resume_a_kept_session_or_name_a_fresh_one() {
        let (st, br) = (Path::new("/d/settings.json"), Path::new("/d/brief.md"));
        assert_eq!(claude_args(st, br, Some("S1"), "S2", &cfg())[..2], ["--resume".to_string(), "S1".to_string()]);
        let fresh = claude_args(st, br, None, "S2", &cfg());
        assert!(!fresh.iter().any(|a| a.contains("channels")), "no channels: no flag");
        let mut c = cfg();
        c.channels = ["plugin:fakechat@claude-plugins-official", "server:webhook", "plugin:telegram@claude-plugins-official", "fakechat"].map(str::to_string).to_vec();
        c.dev_channels = ["plugin:channels@seamux", "server:webhook", "bad one"].map(str::to_string).to_vec();
        let with = claude_args(st, br, None, "S2", &c);
        let at = with.iter().position(|a| a == "--channels").unwrap();
        assert_eq!(with[at..at + 3], ["--channels", "plugin:fakechat@claude-plugins-official", "plugin:telegram@claude-plugins-official"].map(str::to_string), "one flag, its values after it, no server: and no bare name");
        let dev: Vec<&[String]> = with.windows(2).filter(|w| w[0] == "--dangerously-load-development-channels").collect();
        assert_eq!(dev.iter().map(|w| w[1].as_str()).collect::<Vec<_>>(), ["plugin:channels@seamux", "server:webhook"], "one flag per development channel, only those the person listed");
        assert_eq!(fresh[..2], ["--session-id".to_string(), "S2".to_string()]);
        assert!(fresh.windows(2).any(|w| w[0] == "--settings" && w[1] == "/d/settings.json"));
        assert!(fresh.windows(2).any(|w| w[0] == "--append-system-prompt-file" && w[1] == "/d/brief.md"));
    }

    #[test]
    fn the_reset_waits_for_a_new_day_and_the_hour() {
        assert!(reset_due("2026-11-21", "2026-11-22", 4, 4));
        assert!(!reset_due("2026-11-21", "2026-11-22", 3, 4), "before the hour");
        assert!(!reset_due("2026-11-22", "2026-11-22", 9, 4), "same day");
        assert!(!reset_due("", "2026-11-22", 9, 4), "no conversation yet");
    }

    #[test]
    fn a_transcript_is_found_in_any_project_folder() {
        let d = std::env::temp_dir().join(format!("bosun-proj-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("-u-a-very-long-folder-abc123")).unwrap();
        fs::write(d.join("-u-a-very-long-folder-abc123/S1.jsonl"), "{}").unwrap();
        assert!(has_transcript(&d, "S1"));
        assert!(!has_transcript(&d, "S2"));
        assert!(!has_transcript(&d.join("missing"), "S1"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn state_round_trips() {
        let d = std::env::temp_dir().join(format!("bosun-state-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        let s = State { session: "S".into(), day: "2026-11-22".into() };
        s.save(&d).unwrap();
        assert_eq!(State::load(&d), s);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn local_day_is_a_date() {
        let (d, h) = local_day_hour(0);
        assert_eq!(d.len(), 10);
        assert!(h < 24);
    }
}
