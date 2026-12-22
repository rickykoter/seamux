//! The Bosun's folder and its config, `bosun.json`.
//!
//! ```text
//! ~/.claude/crew/bosun/            (CREW_DURABLE_DIR/bosun)
//!   bosun.json       {root, resetHour, view, model, sandbox: {allowWrite, allowedDomains}, loops, reports}
//!   state.json       {session, day}: the conversation the supervisor resumes
//!   settings.json    written at each launch, passed to claude --settings
//!   brief.md         written at each launch, --append-system-prompt-file
//! ```
//!
//! Every key is optional. `root` is where the Bosun works and the folder it
//! may not write in; it defaults to the code root (CREW_CODE_ROOT, else
//! ~/code). `loops` (loops.rs) and `reports` (reports.rs) are not read here.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::py::{env_or, home};

/// The hour (local, 0-23) after which a new day's first idle turn starts a
/// fresh conversation, when bosun.json does not say.
pub const RESET_HOUR: u32 = 4;

/// The model the Bosun's Claude runs on when bosun.json does not say: Claude
/// Code's alias, so it is the latest Sonnet.
pub const MODEL: &str = "sonnet";

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub root: PathBuf,
    pub reset_hour: u32,
    /// More folders a sandboxed command may write in (a CLI's cache).
    pub allow_write: Vec<String>,
    /// Hosts a sandboxed command may reach without asking.
    pub allowed_domains: Vec<String>,
    /// "chat" or "terminal": what the Bosun's Claude runs as. None follows
    /// the app's new-session setting (`view()`).
    pub view: Option<String>,
    /// What claude's --model gets: an alias ("opus") or a full model id.
    pub model: String,
}

/// The Bosun's folder: CREW_DURABLE_DIR/bosun, else ~/.claude/crew/bosun.
pub fn dir() -> PathBuf {
    env_or("CREW_DURABLE_DIR").map(PathBuf::from).unwrap_or_else(|| home().join(".claude/crew")).join("bosun")
}

/// `~/x` as a path under home; anything else as it is.
pub fn expand(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None if p == "~" => home(),
        None => PathBuf::from(p),
    }
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_string).collect())
        .unwrap_or_default()
}

impl Config {
    /// The config in `v` (bosun.json's object), defaults filling what it
    /// leaves out. `code_root` is the default root.
    pub fn from_value(v: &Value, code_root: &Path) -> Config {
        let root = v.get("root").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(expand).unwrap_or_else(|| code_root.to_path_buf());
        let reset_hour = v.get("resetHour").and_then(Value::as_u64).filter(|h| *h < 24).map(|h| h as u32).unwrap_or(RESET_HOUR);
        let sandbox = v.get("sandbox");
        Config {
            root,
            reset_hour,
            allow_write: strings(sandbox.and_then(|s| s.get("allowWrite"))),
            allowed_domains: strings(sandbox.and_then(|s| s.get("allowedDomains"))),
            view: v.get("view").and_then(Value::as_str).filter(|s| *s == "chat" || *s == "terminal").map(str::to_string),
            model: v.get("model").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(MODEL).to_string(),
        }
    }

    /// What the Bosun's Claude runs as: bosun.json's view, else what a new
    /// session opens as (the app's setting).
    pub fn view(&self) -> String {
        self.view.clone().unwrap_or_else(|| crate::harness::new_session_view().to_string())
    }

    /// bosun.json in `dir`, or the defaults when it is missing or unreadable.
    pub fn load_from(dir: &Path) -> Config {
        let v = fs::read_to_string(dir.join("bosun.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(json!({}));
        Config::from_value(&v, &crate::worktree::Settings::from_env().code_root)
    }

    pub fn load() -> Config {
        Config::load_from(&dir())
    }
}

/// Set bosun.json's view in `dir` ("chat" or "terminal"), keeping its other
/// keys. A file that does not parse is left as it is, and the switch refused.
/// The supervisor reads it when it next starts Claude.
pub fn set_view(dir: &Path, view: &str) -> Result<(), String> {
    if view != "chat" && view != "terminal" {
        return Err(format!("the Bosun runs as a chat or a terminal, not {view:?}"));
    }
    let p = dir.join("bosun.json");
    let mut v = match fs::read_to_string(&p) {
        Ok(t) => serde_json::from_str::<Value>(&t).ok().filter(Value::is_object).ok_or_else(|| format!("bosun.json is not valid JSON: fix it, then switch ({})", p.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(format!("{}: {e}", p.display())),
    };
    v["view"] = json!(view);
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())? + "\n";
    let tmp = dir.join(format!("bosun.json.{}", std::process::id()));
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_view_is_chat_or_terminal_and_set_view_keeps_the_other_keys() {
        let c = Config::from_value(&json!({"view": "chat"}), Path::new("/c"));
        assert_eq!((c.view.as_deref(), c.view()), (Some("chat"), "chat".to_string()));
        assert_eq!(Config::from_value(&json!({"view": "split"}), Path::new("/c")).view, None, "only chat or terminal");
        let d = std::env::temp_dir().join(format!("bosun-view-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("bosun.json"), r#"{"resetHour": 6}"#).unwrap();
        set_view(&d, "terminal").unwrap();
        let c = Config::load_from(&d);
        assert_eq!((c.view.as_deref(), c.reset_hour), (Some("terminal"), 6));
        assert!(set_view(&d, "split").is_err());
        let typo = r#"{"model": "opus",}"#;
        fs::write(d.join("bosun.json"), typo).unwrap();
        assert!(set_view(&d, "chat").unwrap_err().contains("not valid JSON"));
        assert_eq!(fs::read_to_string(d.join("bosun.json")).unwrap(), typo, "a typo costs no settings");
        fs::remove_file(d.join("bosun.json")).unwrap();
        set_view(&d, "chat").unwrap();
        assert_eq!(Config::load_from(&d).view.as_deref(), Some("chat"), "no file yet: one is made");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn defaults_fill_an_empty_config() {
        let c = Config::from_value(&json!({}), Path::new("/u/code"));
        assert_eq!(c.root, PathBuf::from("/u/code"));
        assert_eq!(c.reset_hour, RESET_HOUR);
        assert_eq!(c.model, "sonnet");
        assert!(c.allow_write.is_empty() && c.allowed_domains.is_empty());
    }

    #[test]
    fn keys_are_read_and_bad_ones_ignored() {
        let v = json!({"root": "/w/src", "resetHour": 6, "model": "opus", "sandbox": {"allowWrite": ["/x", ""], "allowedDomains": ["github.com", 3]}});
        let c = Config::from_value(&v, Path::new("/u/code"));
        assert_eq!(c.root, PathBuf::from("/w/src"));
        assert_eq!(c.reset_hour, 6);
        assert_eq!(c.model, "opus");
        assert_eq!(c.allow_write, vec!["/x"]);
        assert_eq!(c.allowed_domains, vec!["github.com"]);
        let bad = Config::from_value(&json!({"resetHour": 30, "root": "", "model": " "}), Path::new("/u/code"));
        assert_eq!((bad.reset_hour, bad.root, bad.model.as_str()), (RESET_HOUR, PathBuf::from("/u/code"), MODEL));
    }
}
