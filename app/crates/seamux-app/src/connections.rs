//! The Connections page's ticket settings: Jira, Shortcut, GitHub issues and
//! Beads (plan voyage-connections).
//!
//! They are the crew plugin's options, which Claude's settings file owns and
//! every new session renders into integrations.json. So a change goes through
//! Claude's own command (`claude plugin configure`, which keeps every option
//! left out), then `seamux options` renders the file at once, and the answer
//! is what the file says afterwards. Only integrations.json is ever read as
//! the truth: it is what the board and the chats read.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crew_core::py::{env_or, home};
use serde_json::{json, Map, Value};

/// The page's id for each setting, and the plugin option behind it.
const SETTINGS: [(&str, &str); 4] = [("jira", "jira_site"), ("shortcut", "shortcut_workspace"), ("github_issues", "github_issues"), ("beads", "beads")];
/// seamux options' mark on a file it rendered; one without it came from the
/// old installer.
const MARK: &str = "crew plugin options (crew/hooks/options.py)";
/// How long each command may take.
const LIMIT: Duration = Duration::from_secs(30);

/// Where the settings live and what runs to change them.
#[derive(Clone, Debug)]
pub struct Env {
    pub claude: String,
    /// The PATH claude is looked for on: the login shell's, which knows an
    /// install the app's own may lack. "" for the app's.
    pub path: String,
    pub seamux: String,
    /// Claude's config folder, whose settings.json names the plugin.
    pub config: PathBuf,
    pub integrations: PathBuf,
}

impl Env {
    pub fn live() -> Env {
        Env {
            claude: "claude".into(),
            path: String::new(),
            seamux: crew_core::bosun::launch::seamux_bin(),
            config: env_or("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| home().join(".claude")),
            integrations: crew_core::workspaces::integrations(),
        }
    }
}

fn json_file(p: &Path) -> Value {
    std::fs::read_to_string(p).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

/// integrations.json as it is now.
pub fn read(env: &Env) -> Value {
    json_file(&env.integrations)
}

/// A setting's value in integrations.json as the plugin takes it: "" or
/// "false" when off.
fn value_of(v: &Value, id: &str) -> String {
    let b = &v[id];
    let on = b["enabled"] == Value::Bool(true);
    match id {
        "jira" if on => b["site"].as_str().unwrap_or("").to_string(),
        "shortcut" if on => b["workspace"].as_str().unwrap_or("").to_string(),
        "jira" | "shortcut" => String::new(),
        _ => on.to_string(),
    }
}

/// The connections as the page lists them. A list, so another kind of
/// connection adds an entry and no reader has to change.
pub fn state(v: &Value, bd: bool) -> Value {
    let rows = SETTINGS.iter().map(|(id, _)| {
        let value = value_of(v, id);
        let on = !value.is_empty() && value != "false";
        let missing = if *id == "beads" && on && !bd { "bd" } else { "" };
        json!({"id": id, "on": on, "value": if value == "true" || value == "false" { "" } else { value.as_str() }, "missing": missing})
    });
    Value::Array(rows.collect())
}

/// What a person typed or pasted, as the setting keeps it: a Jira link as its
/// host, a Shortcut link as its workspace. "" turns the setting off.
pub fn clean(id: &str, value: &str) -> Result<String, String> {
    let v = value.trim();
    let bare = |v: &str| v.split_once("://").map_or(v, |(_, r)| r).to_string();
    match id {
        "jira" => {
            if v.is_empty() {
                return Ok(String::new());
            }
            let host = bare(v).split(['/', '?', '#']).next().unwrap_or("").to_lowercase();
            let label = |l: &str| !l.is_empty() && !l.starts_with('-') && !l.ends_with('-') && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
            if host.len() <= 253 && host.contains('.') && host.split('.').all(label) {
                Ok(host)
            } else {
                Err("That isn't a Jira address. Type it like yourco.atlassian.net.".into())
            }
        }
        "shortcut" => {
            if v.is_empty() {
                return Ok(String::new());
            }
            let b = bare(v);
            let slug = b.strip_prefix("app.shortcut.com/").unwrap_or(&b).split(['/', '?', '#']).next().unwrap_or("").to_string();
            if !slug.is_empty() && slug.len() <= 100 && slug.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)) {
                Ok(slug)
            } else {
                Err("That isn't a Shortcut workspace. Type the yourco in app.shortcut.com/yourco.".into())
            }
        }
        "github_issues" | "beads" => match v {
            "true" => Ok("true".into()),
            "false" | "" => Ok("false".into()),
            _ => Err("This is either on or off.".into()),
        },
        _ => Err(format!("regatta has no connection called {id}")),
    }
}

/// The crew plugin's name in Claude's settings ("crew@seamux").
fn plugin(settings: &Value) -> Option<String> {
    let named = |o: &Value, on: bool| o.as_object().and_then(|o| o.iter().find(|(k, v)| k.split('@').next() == Some("crew") && (!on || **v == Value::Bool(true))).map(|(k, _)| k.clone()));
    named(&settings["enabledPlugins"], true).or_else(|| named(&settings["pluginConfigs"], false))
}

/// One change at a time: each reads the file the last one wrote.
static SAVING: Mutex<()> = Mutex::new(());

/// Change one setting and answer integrations.json as it is then. Nothing is
/// said to be saved unless the file says so.
pub fn set(env: &Env, id: &str, value: &str) -> Result<Value, String> {
    let value = clean(id, value)?;
    let _one = SAVING.lock().unwrap_or_else(|e| e.into_inner());
    let settings = env.config.join("settings.json");
    let name = plugin(&json_file(&settings)).ok_or("Claude doesn't have regatta's crew plugin turned on. Run ./install.sh, then try again.")?;
    let now = read(env);
    let mut send = Map::new();
    // The old installer's file holds answers the plugin has never heard:
    // they go along with the first change, or rendering would drop them.
    if now["managedBy"].as_str() != Some(MARK) {
        for (k, option) in SETTINGS {
            let v = value_of(&now, k);
            if !v.is_empty() && v != "false" {
                send.insert(option.into(), json!(v));
            }
        }
        if let Some(s) = now["observability"]["stack"].as_str().filter(|_| now["observability"]["enabled"] == Value::Bool(true)) {
            send.insert("observability_stack".into(), json!(s));
        }
        if let Some(n) = now["sweep"]["dormant_days"].as_u64() {
            send.insert("sweep_dormant_days".into(), json!(n.to_string()));
        }
    }
    let option = SETTINGS.iter().find(|(k, _)| *k == id).map(|(_, o)| *o).unwrap_or(id);
    send.insert(option.into(), json!(value));
    let mut claude = Command::new(&env.claude);
    claude.args(["plugin", "configure", &name, "--values-stdin"]).env("CLAUDE_CONFIG_DIR", &env.config);
    if !env.path.is_empty() {
        claude.env("PATH", &env.path);
    }
    run(&mut claude, &Value::Object(send).to_string())
        .map_err(|why| format!("Claude didn't save it: {why}"))?;
    let (settings, out) = (settings.to_string_lossy().into_owned(), env.integrations.to_string_lossy().into_owned());
    run(Command::new(&env.seamux).args(["options", "--from-settings", &settings, "--out", &out, "--adopt"]), "")
        .map_err(|why| format!("Saved in Claude's settings, but regatta hasn't picked it up: {why}"))?;
    let after = read(env);
    if value_of(&after, id) != value {
        return Err("Saved in Claude's settings, but regatta hasn't picked it up. Start a new Claude session, or run crew apply.".into());
    }
    Ok(after)
}

/// Run one command with `input`; its own words when it fails.
fn run(cmd: &mut Command, input: &str) -> Result<(), String> {
    let name = cmd.get_program().to_string_lossy().into_owned();
    // The app may itself run under a Claude session: this is not that one's.
    for k in ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT"] {
        cmd.env_remove(k);
    }
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("could not run {name}: {e}"))?;
    if let Some(mut i) = child.stdin.take() {
        // A command that ended without reading says why itself.
        let _ = i.write_all(input.as_bytes());
    }
    let read = |r: Option<Box<dyn std::io::Read + Send>>| {
        std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(mut r) = r {
                let _ = r.read_to_string(&mut s);
            }
            s
        })
    };
    let out = read(child.stdout.take().map(|o| Box::new(o) as _));
    let err = read(child.stderr.take().map(|o| Box::new(o) as _));
    let from = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if from.elapsed() >= LIMIT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{name} did not finish in {}s", LIMIT.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(40)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let (said, printed) = (err.join().unwrap_or_default(), out.join().unwrap_or_default());
    // seamux options says "cannot read" or "cannot write" and still exits 0.
    if status.success() && !said.contains("cannot") {
        return Ok(());
    }
    let said = if said.trim().is_empty() { printed } else { said };
    let line = said.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("it gave no reason");
    Err(line.chars().take(200).collect())
}
