//! Harnesses and profiles: which agent CLI a pane runs, and with what env.
//!
//! A harness is an agent CLI seamux can start in a pane: Claude Code,
//! OpenCode, Antigravity (`agy`), or any command a models file names. A
//! profile is Claude Code with a set of env vars, usually pointing it at a
//! router the person runs themselves (LiteLLM, claude-code-router).
//!
//! Both live in two layered files, schema `seamux.models/1`: the person's
//! `~/.config/seamux/models.json` and a repo's committed `.seamux/models.json`.
//! The person's entry wins on a name clash. Neither file may hold a secret: an
//! env value is a literal that doesn't look like a key, or a `$NAME`
//! reference the launch expands from the environment. docs/HARNESSES.md has
//! the facts each built-in's command shapes come from.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::py::{env_or, expand_user, home, run, run_env};
use crate::worktree::sh_quote;

pub const SCHEMA: &str = "seamux.models/1";

/// The CLIs seamux knows the command shapes of. Anything else is Generic.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Claude,
    OpenCode,
    Agy,
    Generic,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Claude => "claude",
            Kind::OpenCode => "opencode",
            Kind::Agy => "agy",
            Kind::Generic => "generic",
        }
    }

    fn built_in(name: &str) -> Option<Kind> {
        match name {
            "claude" => Some(Kind::Claude),
            "opencode" => Some(Kind::OpenCode),
            "agy" => Some(Kind::Agy),
            _ => None,
        }
    }
}

/// Where an entry came from.
#[derive(Clone, Debug, PartialEq)]
pub enum Source {
    BuiltIn,
    User(PathBuf),
    Repo(PathBuf),
}

impl Source {
    pub fn label(&self) -> String {
        match self {
            Source::BuiltIn => "built-in".into(),
            Source::User(p) | Source::Repo(p) => tilde(p),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Harness {
    pub name: String,
    pub kind: Kind,
    /// The program, or for a generic harness the whole command.
    pub command: String,
    /// A generic harness's flag that passes the opening prompt, if it has one.
    pub prompt_arg: Option<String>,
    /// A generic harness's resume command; `{id}` takes the session id.
    pub resume: Option<String>,
    pub source: Source,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    pub name: String,
    /// The harness the profile runs; Claude Code is the only one today.
    pub harness: String,
    /// Env as written: a literal, or `$NAME` to expand at launch.
    pub env: Vec<(String, String)>,
    pub config_dir: Option<String>,
    pub model: Option<String>,
    /// opus/sonnet/haiku/fable (and `default`) to the router's model names.
    pub slots: BTreeMap<String, String>,
    /// false: MAX_THINKING_TOKENS=0, for router models that can't think.
    pub thinking: bool,
    pub source: Source,
}

#[derive(Clone, Debug, Default)]
pub struct Registry {
    pub harnesses: Vec<Harness>,
    pub profiles: Vec<Profile>,
    /// Entries a later layer shadowed, as `name: kept from X over Y`.
    pub shadowed: Vec<String>,
}

/// The person's models file: SEAMUX_MODELS, else $XDG_CONFIG_HOME/seamux,
/// else ~/.config/seamux/models.json.
pub fn user_file() -> PathBuf {
    if let Some(p) = env_or("SEAMUX_MODELS") {
        return expand_user(&p);
    }
    env_or("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config")).join("seamux/models.json")
}

pub fn repo_file(repo: &Path) -> PathBuf {
    repo.join(".seamux/models.json")
}

fn tilde(p: &Path) -> String {
    let h = home();
    match p.strip_prefix(&h) {
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => p.display().to_string(),
    }
}

fn built_ins() -> Vec<Harness> {
    ["claude", "opencode", "agy"]
        .iter()
        .map(|n| Harness { name: n.to_string(), kind: Kind::built_in(n).unwrap(), command: n.to_string(), prompt_arg: None, resume: None, source: Source::BuiltIn })
        .collect()
}

// ---------------------------------------------------------------- secrets ---

/// `$NAME` or `${NAME}`: the launch expands it, so the file never holds it.
fn reference(v: &str) -> Option<&str> {
    let name = v.strip_prefix("${").and_then(|r| r.strip_suffix('}')).or_else(|| v.strip_prefix('$'))?;
    var_name(name).then_some(name)
}

const KEY_PREFIXES: &[&str] = &["sk-", "sk_", "AIza", "ghp_", "gho_", "ghs_", "github_pat_", "xoxb-", "xoxp-", "xapp-", "AKIA", "ASIA", "glpat-", "hf_", "Bearer "];

/// Other vendors' key prefixes, which model names can share ("xai-…"): a
/// key only when a run of 12 or more letters and digits, both, follows.
const VENDOR_PREFIXES: &[&str] = &["xai-", "gsk_", "pplx-", "csk-", "r8_", "fw_", "nvapi-", "sk-ant-", "LTAI"];

fn vendor_key(v: &str) -> bool {
    VENDOR_PREFIXES.iter().any(|p| {
        v.strip_prefix(p).is_some_and(|rest| {
            rest.len() >= 12
                && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                && rest.chars().any(|c| c.is_ascii_digit())
                && rest.chars().any(|c| c.is_ascii_alphabetic())
        })
    })
}

fn model_field(name: &str) -> bool {
    name.to_ascii_uppercase().contains("MODEL") || SLOTS.contains(&name)
}

fn secret_name(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL"].iter().any(|w| n.contains(w))
}

/// Whether a value would put a secret in the file. `name` is the env var it
/// sets, when it sets one.
pub fn looks_secret(name: Option<&str>, value: &str) -> bool {
    let v = value.trim();
    if v.is_empty() || reference(v).is_some() {
        return false;
    }
    if KEY_PREFIXES.iter().any(|p| v.starts_with(p)) || vendor_key(v) || embedded_secret(v) {
        return true;
    }
    // A var named like a key holding a literal; a number (MAX_THINKING_TOKENS=0)
    // or a short word is a setting, not a key.
    if name.is_some_and(secret_name) && v.len() >= 6 && !v.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    // A long unbroken run of key-ish characters, as most API keys are. Model
    // names are long too (qwen3-coder-30b-a3b-instruct-2026…), so a field or
    // var that names a model is never held to this one.
    if name.is_some_and(model_field) {
        return false;
    }
    v.len() >= 32 && !v.contains("://") && !v.contains('/') && v.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) && v.chars().any(|c| c.is_ascii_digit()) && v.chars().any(|c| c.is_ascii_alphabetic())
}

/// A literal that is a key, as a setting would hold one: not a reference, not
/// a number, not a path.
fn key_literal(v: &str) -> bool {
    let v = v.trim_matches(|c| c == '"' || c == '\'');
    v.len() >= 6 && reference(v).is_none() && !v.chars().all(|c| c.is_ascii_digit()) && !v.starts_with('/') && !v.starts_with('~')
}

/// A name that says its value is a key: KEY, TOKEN, … but not a key's file.
fn key_name(name: &str) -> bool {
    let n = name.trim_start_matches('-').to_ascii_uppercase();
    secret_name(&n) && !n.contains("FILE") && !n.contains("PATH")
}

/// A key inside a longer value: a word of a command or a part of a URL that
/// starts like a key, a flag or `name=` that names a key and gives it a
/// literal (`--api-key X`, `?key=X`), `Bearer X`, or a URL's password. The
/// long-run test is not applied to parts: account ids in gateway URLs are
/// long runs too.
fn embedded_secret(v: &str) -> bool {
    let words: Vec<&str> = v.split_whitespace().collect();
    for (i, w) in words.iter().enumerate() {
        let next = words.get(i + 1).copied().unwrap_or("");
        if (*w == "Bearer" || (w.starts_with('-') && key_name(w))) && key_literal(next) {
            return true;
        }
        // A header line: `x-api-key: X`, `Authorization: Basic X`, or the
        // same without the space.
        let w = w.trim_matches(|c| c == '"' || c == '\'' || c == ',' || c == ';');
        if !w.contains("://") {
            if let Some((n, x)) = w.split_once(':') {
                let header = key_name(n) || n.eq_ignore_ascii_case("authorization");
                let x = if x.is_empty() { next.trim_matches(|c| c == '"' || c == '\'' || c == ',' || c == ';') } else { x };
                let x = if ["Bearer", "Basic", "Token"].contains(&x) && n.eq_ignore_ascii_case("authorization") {
                    words.get(i + 2).copied().unwrap_or("").trim_matches(|c| c == '"' || c == '\'' || c == ',' || c == ';')
                } else {
                    x
                };
                if header && key_literal(x) {
                    return true;
                }
            }
        }
        if let Some(url) = w.split_once("://").map(|(_, rest)| rest) {
            let authority = url.split(['/', '?', '#']).next().unwrap_or("");
            if let Some((user, _)) = authority.rsplit_once('@') {
                if user.split_once(':').is_some_and(|(_, pass)| !pass.is_empty() && reference(pass).is_none()) {
                    return true;
                }
            }
        }
        for part in w.split(['?', '&', ';', ',']) {
            if let Some((n, x)) = part.split_once('=') {
                if key_name(n.rsplit(['/', ':']).next().unwrap_or(n)) && key_literal(x) {
                    return true;
                }
            }
        }
        if w.split(['=', '?', '&', '@', ':', '/', ',', ';', '"', '\''])
            .any(|p| vendor_key(p) || KEY_PREFIXES.iter().any(|k| !k.ends_with(' ') && p.starts_with(k) && p.len() > k.len() + 7))
        {
            return true;
        }
    }
    false
}

/// Every string in the file that looks like a secret, as JSON paths. Never
/// the values: the refusal must not print what it refuses.
fn secrets_in(v: &Value, path: &str, key: Option<&str>, out: &mut Vec<String>) {
    match v {
        Value::String(s) if looks_secret(key, s) => out.push(path.to_string()),
        Value::Object(m) => {
            for (k, x) in m {
                // A key written as a name: refused too, and the path that
                // names it says where without repeating it.
                if looks_secret(None, k) {
                    out.push(format!("{path} (a name in it)"));
                    secrets_in(x, &format!("{path}.<that name>"), None, out);
                } else {
                    secrets_in(x, &format!("{path}.{k}"), Some(k), out);
                }
            }
        }
        Value::Array(a) => {
            for (i, x) in a.iter().enumerate() {
                secrets_in(x, &format!("{path}[{i}]"), key, out);
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------- loading ---

fn str_of(m: &Map<String, Value>, k: &str, at: &str) -> Result<Option<String>, String> {
    match m.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(format!("{at}.{k} must be a string")),
    }
}

/// A shell variable name: the launch writes it into `export NAME=…` as is.
fn var_name(n: &str) -> bool {
    let mut cs = n.chars();
    cs.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && cs.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn str_map(m: &Map<String, Value>, k: &str, at: &str) -> Result<Vec<(String, String)>, String> {
    match m.get(k) {
        None | Some(Value::Null) => Ok(vec![]),
        Some(Value::Object(o)) => o
            .iter()
            .map(|(n, v)| v.as_str().map(|s| (n.clone(), s.to_string())).ok_or_else(|| format!("{at}.{k}.{n} must be a string")))
            .collect(),
        Some(_) => Err(format!("{at}.{k} must be an object of strings")),
    }
}

const SLOTS: &[&str] = &["opus", "sonnet", "haiku", "fable", "default"];

/// One models file's entries. Refuses a wrong schema, a bad shape, or any
/// value that looks like a secret, naming the file and the JSON path.
pub fn parse(text: &str, source: Source) -> Result<(Vec<Harness>, Vec<Profile>), String> {
    let file = source.label();
    let v: Value = serde_json::from_str(text).map_err(|e| format!("{file}: not JSON ({e})"))?;
    // Keys first: a file holding one is refused for that, whatever else is
    // wrong with it, so the person learns the key is there.
    let mut found = Vec::new();
    secrets_in(&v, "$", None, &mut found);
    if !found.is_empty() {
        return Err(format!(
            "{file}: refused, {} looks like a secret. Keep keys out of models files: write \"$NAME\" and export NAME in your shell, or keep the key in the router's own environment",
            found.join(", ")
        ));
    }
    let top = v.as_object().ok_or_else(|| format!("{file}: must be a JSON object"))?;
    match top.get("schema").and_then(Value::as_str) {
        Some(SCHEMA) => {}
        Some(other) => return Err(format!("{file}: schema is {other:?}; this seamux CLI reads {SCHEMA}")),
        None => return Err(format!("{file}: no \"schema\": \"{SCHEMA}\"")),
    }
    let mut hs = Vec::new();
    if let Some(o) = top.get("harnesses") {
        let o = o.as_object().ok_or_else(|| format!("{file}: harnesses must be an object"))?;
        for (name, e) in o {
            let at = format!("{file}: harnesses.{name}");
            let e = e.as_object().ok_or_else(|| format!("{at} must be an object"))?;
            let command = str_of(e, "command", &at)?;
            let kind = Kind::built_in(name).unwrap_or(Kind::Generic);
            let command = match (kind, command) {
                (_, Some(c)) if !c.trim().is_empty() => c,
                (Kind::Generic, _) => return Err(format!("{at} needs a command")),
                (k, _) => k.name().to_string(),
            };
            hs.push(Harness { name: name.clone(), kind, command, prompt_arg: str_of(e, "promptArg", &at)?, resume: str_of(e, "resume", &at)?, source: source.clone() });
        }
    }
    let mut ps = Vec::new();
    if let Some(o) = top.get("profiles") {
        let o = o.as_object().ok_or_else(|| format!("{file}: profiles must be an object"))?;
        for (name, e) in o {
            let at = format!("{file}: profiles.{name}");
            let e = e.as_object().ok_or_else(|| format!("{at} must be an object"))?;
            let harness = str_of(e, "harness", &at)?.unwrap_or_else(|| "claude".into());
            if harness != "claude" {
                return Err(format!("{at}: a profile runs claude; {harness:?} is a harness of its own (list it under harnesses)"));
            }
            let slots: BTreeMap<String, String> = str_map(e, "slots", &at)?.into_iter().collect();
            if let Some(bad) = slots.keys().find(|k| !SLOTS.contains(&k.as_str())) {
                return Err(format!("{at}.slots.{bad}: slots are {}", SLOTS.join(", ")));
            }
            let thinking = match e.get("thinking") {
                None | Some(Value::Null) => true,
                Some(Value::Bool(b)) => *b,
                Some(_) => return Err(format!("{at}.thinking must be true or false")),
            };
            let env = str_map(e, "env", &at)?;
            if let Some((bad, _)) = env.iter().find(|(n, _)| !var_name(n)) {
                return Err(format!("{at}.env: {bad:?} isn't a shell variable name (letters, digits and _, not starting with a digit)"));
            }
            // configDir is how a profile gets its own folder: it links your
            // settings and plugins in, which a bare env var would skip.
            if env.iter().any(|(n, _)| n == "CLAUDE_CONFIG_DIR") {
                return Err(format!("{at}.env sets CLAUDE_CONFIG_DIR: use \"configDir\" instead, so your settings and plugins (and deep-plan's gate) come along"));
            }
            ps.push(Profile { name: name.clone(), harness, env, config_dir: str_of(e, "configDir", &at)?, model: str_of(e, "model", &at)?, slots, thinking, source: source.clone() });
        }
    }
    Ok((hs, ps))
}

fn read_layer(path: &Path, source: Source) -> Result<(Vec<Harness>, Vec<Profile>), String> {
    match std::fs::read_to_string(path) {
        Ok(t) => parse(&t, source),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((vec![], vec![])),
        Err(e) => Err(format!("{}: {e}", tilde(path))),
    }
}

impl Registry {
    /// Built-ins, then the repo's file, then the person's: a later layer's
    /// entry replaces an earlier one of the same name.
    pub fn load_from(user: Option<&Path>, repo: Option<&Path>) -> Result<Registry, String> {
        let mut r = Registry { harnesses: built_ins(), ..Default::default() };
        let mut layers = Vec::new();
        if let Some(p) = repo {
            layers.push(read_layer(p, Source::Repo(p.to_path_buf()))?);
        }
        if let Some(p) = user {
            layers.push(read_layer(p, Source::User(p.to_path_buf()))?);
        }
        for (hs, ps) in layers {
            for h in hs {
                // A committed file must not swap the program behind a name
                // the person trusts: only their own file moves a built-in.
                if matches!(h.source, Source::Repo(_)) && h.kind != Kind::Generic {
                    r.shadowed.push(format!("{}: {} can't replace the built-in; only {} can", h.name, h.source.label(), tilde(&user_file())));
                    continue;
                }
                if let Some(old) = r.harnesses.iter_mut().find(|x| x.name == h.name) {
                    if old.source != Source::BuiltIn {
                        r.shadowed.push(format!("{}: {} over {}", h.name, h.source.label(), old.source.label()));
                    }
                    *old = h;
                } else {
                    r.harnesses.push(h);
                }
            }
            for p in ps {
                if let Some(old) = r.profiles.iter_mut().find(|x| x.name == p.name) {
                    r.shadowed.push(format!("{}: {} over {}", p.name, p.source.label(), old.source.label()));
                    *old = p;
                } else {
                    r.profiles.push(p);
                }
            }
        }
        // A harness and a profile of one name: the later layer's wins, as
        // for two of a kind, so a repo's committed harness never takes the
        // name of the person's own profile. In one layer the harness wins.
        let rank = |s: &Source| match s {
            Source::BuiltIn => 0,
            Source::Repo(_) => 1,
            Source::User(_) => 2,
        };
        let mut dropped_harnesses: Vec<String> = Vec::new();
        let mut keep = Vec::new();
        for p in std::mem::take(&mut r.profiles) {
            match r.harnesses.iter().find(|h| h.name == p.name) {
                // A built-in keeps its name: claude, opencode and agy are
                // what every launch line falls back on.
                Some(h) if h.source != Source::BuiltIn && rank(&p.source) > rank(&h.source) => {
                    r.shadowed.push(format!("{}: harness in {} skipped, since your profile has that name", h.name, h.source.label()));
                    dropped_harnesses.push(h.name.clone());
                    keep.push(p);
                }
                Some(_) => r.shadowed.push(format!("{}: profile in {} skipped, since a harness has that name; rename it", p.name, p.source.label())),
                None => keep.push(p),
            }
        }
        r.harnesses.retain(|h| !dropped_harnesses.contains(&h.name));
        r.profiles = keep;
        Ok(r)
    }

    /// The person's file and, when `dir` is in a git worktree, its repo's.
    pub fn load(dir: Option<&Path>) -> Result<Registry, String> {
        let repo = dir.and_then(git_top).map(|t| repo_file(&t));
        Registry::load_from(Some(&user_file()), repo.as_deref())
    }

    pub fn harness(&self, name: &str) -> Option<&Harness> {
        self.harnesses.iter().find(|h| h.name == name)
    }

    /// The profile of that name: one from the files, or an Ollama model's
    /// (crate::ollama), which is in no file. Only your own file may take such
    /// a name over, as for a built-in harness.
    pub fn profile(&self, name: &str) -> Option<&Profile> {
        let filed = self.profiles.iter().find(|p| p.name == name);
        if filed.is_some_and(|p| matches!(p.source, Source::User(_))) {
            return filed;
        }
        crate::ollama::profile(name).or(filed)
    }

    /// A name to what it runs: a profile, or a harness. None means claude.
    pub fn pick(&self, name: Option<&str>) -> Result<Pick<'_>, String> {
        let name = name.map(str::trim).filter(|n| !n.is_empty()).unwrap_or("claude");
        if let Some(p) = self.profile(name) {
            let h = self.harness(&p.harness).ok_or_else(|| format!("profile {name:?} runs {:?}, which isn't a harness", p.harness))?;
            return Ok(Pick { harness: h, profile: Some(p) });
        }
        match self.harness(name) {
            Some(h) => Ok(Pick { harness: h, profile: None }),
            None => {
                let mut names: Vec<&str> = self.harnesses.iter().map(|h| h.name.as_str()).chain(self.profiles.iter().map(|p| p.name.as_str())).collect();
                names.sort();
                Err(format!("no harness or profile named {name:?} (known: {})", names.join(", ")))
            }
        }
    }
}

fn git_top(dir: &Path) -> Option<PathBuf> {
    let d = dir.to_string_lossy();
    let (rc, out, _) = run("git", &["-C", &d, "rev-parse", "--show-toplevel"], Duration::from_secs(5))?;
    (rc == 0).then(|| PathBuf::from(out.trim())).filter(|p| !p.as_os_str().is_empty())
}

// ---------------------------------------------------------------- launch ---

#[derive(Clone, Copy, Debug)]
pub struct Pick<'a> {
    pub harness: &'a Harness,
    pub profile: Option<&'a Profile>,
}

/// What to start a pane with.
#[derive(Clone, Debug, Default)]
pub struct Request<'a> {
    /// A harness or profile name; None is claude.
    pub pick: Option<&'a str>,
    pub prompt: Option<&'a str>,
    /// Claude's Remote Control name, when the workspace asks for it.
    pub remote: Option<&'a str>,
    /// A model for this launch, where the harness takes one on its command line.
    pub model: Option<&'a str>,
}

/// A shell line and what it records about the pane.
#[derive(Clone, Debug, PartialEq)]
pub struct Launch {
    pub line: String,
    /// The pane file's `agent`: claude, opencode, agy, or a generic name.
    pub agent: String,
    pub harness: String,
    pub profile: Option<String>,
    pub model: Option<String>,
    /// What the launch left out, and why, for the person to read.
    pub notes: Vec<String>,
    /// How the pane shows its agent: "chat" for chat_line's launch.
    pub view: Option<String>,
}

impl Pick<'_> {
    fn agent(&self) -> String {
        match self.harness.kind {
            Kind::Generic => self.harness.name.clone(),
            k => k.name().to_string(),
        }
    }

    /// The profile's env, in order: its own vars, then CLAUDE_CONFIG_DIR,
    /// ANTHROPIC_MODEL, the slots and MAX_THINKING_TOKENS it implies.
    pub fn env(&self) -> Vec<(String, String)> {
        let Some(p) = self.profile else { return vec![] };
        let mut env = p.env.clone();
        let mut set = |k: &str, v: String| {
            env.retain(|(n, _)| n != k);
            env.push((k.to_string(), v));
        };
        if let Some(d) = &p.config_dir {
            set("CLAUDE_CONFIG_DIR", expand_user(d).to_string_lossy().into_owned());
        }
        if let Some(m) = &p.model {
            set("ANTHROPIC_MODEL", m.clone());
        }
        for (slot, m) in &p.slots {
            let var = if slot == "default" { "ANTHROPIC_DEFAULT_MODEL".to_string() } else { format!("ANTHROPIC_DEFAULT_{}_MODEL", slot.to_ascii_uppercase()) };
            set(&var, m.clone());
        }
        if !p.thinking {
            set("MAX_THINKING_TOKENS", "0".into());
        }
        env
    }

    /// Whether the profile sends Claude Code somewhere other than Anthropic.
    /// A `$NAME` base URL is read from this environment; a profile that sets
    /// none inherits the launching one's. An unset reference counts as
    /// routed: turning Remote Control off is the safe side.
    pub fn routed(&self) -> bool {
        let Some(p) = self.profile else { return false };
        let set = p.env.iter().find(|(k, _)| k == "ANTHROPIC_BASE_URL").map(|(_, v)| v.trim().to_string());
        let url = match set {
            Some(v) => match reference(&v) {
                Some(name) => match env_or(name) {
                    Some(u) => u,
                    None => return true,
                },
                None => v,
            },
            None => env_or("ANTHROPIC_BASE_URL").unwrap_or_default(),
        };
        !url.trim().is_empty() && !url.contains("api.anthropic.com")
    }

    /// `export K=v` for each var; a `$NAME` value expands at launch, in
    /// the pane's shell. That shell's environment is the tmux server's plus
    /// its login files, which can lack a name your interactive shell sets,
    /// so an unset one is said in the pane before the agent starts.
    pub fn export_lines(&self) -> Vec<String> {
        self.env()
            .iter()
            .map(|(k, v)| match reference(v.trim()) {
                Some(name) => format!(
                    "[ -n \"${{{name}-}}\" ] || echo \"seamux: \\${name} is not set in this shell, so {k} is empty: export it in ~/.zprofile or ~/.zshenv\" >&2; export {k}=\"${{{name}}}\""
                ),
                None => format!("export {k}={}", sh_quote(v)),
            })
            .collect()
    }

    /// The profile's env with each `$NAME` read from `lookup` (this
    /// process's environment, for a caller that spawns without a shell).
    /// An unset reference is an error naming it: a run without its key
    /// would only fail later, less clearly.
    pub fn resolved_env(&self, lookup: &dyn Fn(&str) -> Option<String>) -> Result<Vec<(String, String)>, String> {
        let mut out = Vec::new();
        for (k, v) in self.env() {
            match reference(v.trim()) {
                Some(name) => match lookup(name) {
                    Some(x) => out.push((k, x)),
                    None => return Err(format!("{k} reads ${name}, which isn't set here")),
                },
                None => out.push((k, v)),
            }
        }
        Ok(out)
    }

    /// The profile's env as written, each `$NAME` kept as a reference, once
    /// every name it reads is set in `lookup`: what `models env --json`
    /// prints. The caller expands the names from its own environment, so
    /// no key's value reaches the output.
    pub fn checked_env(&self, lookup: &dyn Fn(&str) -> Option<String>) -> Result<Vec<(String, String)>, String> {
        self.resolved_env(lookup)?;
        Ok(self.env().into_iter().map(|(k, v)| match reference(v.trim()) {
            Some(name) => (k, format!("${name}")),
            None => (k, v),
        }).collect())
    }

    fn exports(&self) -> String {
        let mut s: String = self.export_lines().iter().map(|l| format!("{l}; ")).collect();
        // Run with the line: it makes the entry the session runs on, which a
        // resume may need made again, and prints the env that fits its window.
        if let Some((tag, _)) = self.ollama() {
            s.push_str(&format!("eval \"$({} models context {})\"; ", sh_quote(&crate::bosun::launch::seamux_bin()), sh_quote(tag)));
        }
        s
    }

    /// The Ollama model a built-in local profile runs, and whether it is lean.
    pub fn ollama(&self) -> Option<(&str, bool)> {
        self.profile.filter(|p| p.source == Source::BuiltIn).and_then(|p| crate::ollama::parse(&p.name))
    }

    /// A local session asks first, in a terminal and on a resume too: your
    /// settings may start Claude in auto, whose safety check would be the
    /// local model's own to make. "" for any other.
    fn asks_first(&self) -> &'static str {
        if self.ollama().is_some() { " --permission-mode default" } else { "" }
    }

    /// A lean local session's flags, with a space before; "" for any other.
    fn lean_flags(&self) -> String {
        match self.ollama() {
            Some((_, true)) => format!(" --tools {} --strict-mcp-config", sh_quote(crate::ollama::LEAN_TOOLS)),
            _ => String::new(),
        }
    }

    fn model(&self, asked: Option<&str>) -> Option<String> {
        asked.map(str::to_string).or_else(|| self.profile.and_then(|p| p.model.clone()))
    }

    fn launch(&self, line: String, model: Option<String>, notes: Vec<String>) -> Launch {
        Launch { line, agent: self.agent(), harness: self.harness.name.clone(), profile: self.profile.map(|p| p.name.clone()), model, notes, view: None }
    }

    /// The line a new pane runs.
    pub fn launch_line(&self, r: &Request) -> Launch {
        let prompt = r.prompt.map(str::trim).filter(|t| !t.is_empty());
        let h = self.harness;
        let mut notes = Vec::new();
        let line = match h.kind {
            Kind::Claude => self.claude_line(None, r.model, r.remote, prompt, &mut notes),
            Kind::OpenCode => {
                if r.model.is_some() {
                    notes.push("OpenCode's TUI takes its model from opencode.json, not the command line".into());
                }
                let mut cmd = sh_quote(&h.command);
                if let Some(t) = prompt {
                    cmd.push_str(&format!(" --prompt {}", sh_quote(t)));
                }
                cmd
            }
            Kind::Agy => {
                let mut cmd = sh_quote(&h.command);
                if let Some(m) = r.model {
                    cmd.push_str(&format!(" --model {}", sh_quote(m)));
                }
                if let Some(t) = prompt {
                    cmd.push_str(&format!(" --prompt-interactive {}", sh_quote(t)));
                }
                cmd
            }
            Kind::Generic => {
                let mut cmd = h.command.clone();
                match (prompt, &h.prompt_arg) {
                    (Some(t), Some(flag)) => cmd.push_str(&format!(" {flag} {}", sh_quote(t))),
                    (Some(_), None) => notes.push(format!("the prompt isn't passed: {} has no promptArg in its models file", h.name)),
                    _ => {}
                }
                if r.model.is_some() {
                    notes.push(format!("{} takes no model from regatta", h.name));
                }
                cmd
            }
        };
        let model = match h.kind {
            Kind::OpenCode | Kind::Generic => None,
            _ => self.model(r.model),
        };
        self.launch(line, model, notes)
    }

    /// `[exports] claude [--resume ID] [--model M] [--remote-control N] [-- prompt]`.
    /// A routed profile drops Remote Control and says why in `notes`.
    fn claude_line(&self, resume: Option<&str>, model: Option<&str>, remote: Option<&str>, prompt: Option<&str>, notes: &mut Vec<String>) -> String {
        let mut remote = remote;
        if remote.is_some() && self.routed() {
            remote = None;
            notes.push("Remote Control is off: Claude Code refuses it when ANTHROPIC_BASE_URL isn't Anthropic's".into());
        }
        let mut cmd = format!("{}{}{}", sh_quote(&self.harness.command), self.lean_flags(), self.asks_first());
        if let Some(id) = resume {
            cmd.push_str(&format!(" --resume {}", sh_quote(id)));
        }
        if let Some(m) = model {
            cmd.push_str(&format!(" --model {}", sh_quote(m)));
        }
        if let Some(name) = remote {
            // An optional-value flag: the name is always given, so the prompt
            // after it is never taken for the name.
            cmd.push_str(&format!(" --remote-control {}", sh_quote(name)));
        }
        if let Some(t) = prompt {
            // `--` ends the options: a prompt that starts with `-` stays a prompt.
            cmd.push_str(&format!(" -- {}", sh_quote(t)));
        }
        format!("{}{cmd}", self.exports())
    }

    /// Whether this harness can run as a chat pane (Claude stream-json or agy ACP).
    pub fn supports_chat(&self) -> bool {
        matches!(self.harness.kind, Kind::Claude | Kind::Agy)
    }

    /// A chat pane's line: the profile's exports, then `seamux chat-relay`
    /// running `claude -p` (stream-json) or `agy acp` (ACP). `resume` brings
    /// a session back. Harnesses without a chat protocol are refused.
    pub fn chat_line(&self, resume: Option<&str>, model: Option<&str>) -> Result<Launch, String> {
        self.chat_line_with(resume, model, None)
    }

    /// `chat_line`, the relay sending `prompt` as the chat's first message.
    pub fn chat_line_with(&self, resume: Option<&str>, model: Option<&str>, prompt: Option<&str>) -> Result<Launch, String> {
        self.chat_line_full(resume, model, prompt, None, None)
    }

    /// `chat_line_with`, Remote Control turned on as `remote` when given (a
    /// routed profile or non-Claude harness drops it and says why), starting
    /// in permission mode `mode`. Not given, a new chat starts in auto, and a
    /// resumed one (a restart, a hand-back from a terminal) in whatever the
    /// agent resumes it in: forcing auto there would widen a chat the person
    /// had narrowed. A local model starts asking first: auto's safety check
    /// would be that same model's to make. The relay asks for both once the agent runs, so a refusal
    /// is a note in the chat, not a chat that won't start. A new chat on plain
    /// Claude with no `model` starts on CHAT_MODEL; a resumed one keeps its own.
    pub fn chat_line_full(&self, resume: Option<&str>, model: Option<&str>, prompt: Option<&str>, remote: Option<&str>, mode: Option<&str>) -> Result<Launch, String> {
        if !self.supports_chat() {
            return Err(format!("{} can't run as a chat: only Claude Code and agy speak a chat protocol", self.harness.name));
        }
        let mut notes = Vec::new();
        let resuming = resume.map(str::trim).is_some_and(|r| !r.is_empty());
        let mode = mode.map(str::trim).filter(|m| !m.is_empty()).or((!resuming).then_some(if self.ollama().is_some() { "default" } else { "auto" }));
        let mut first = mode.map(|m| format!(" --mode {}", sh_quote(m))).unwrap_or_default();
        let plain = self.profile.is_none() && self.harness.name == "claude";
        let model = model.map(str::trim).filter(|m| !m.is_empty()).or((plain && !resuming).then_some(CHAT_MODEL));

        if self.harness.kind == Kind::Agy {
            if remote.map(str::trim).is_some_and(|n| !n.is_empty()) {
                notes.push("Remote Control is off: only Claude Code supports it".into());
            }
            first.push_str(" --protocol acp");
            if let Some(id) = resume.map(str::trim).filter(|s| !s.is_empty()) {
                if !session_ok(Kind::Agy, id) {
                    return Err(format!("not a session id: {id:?}"));
                }
                first.push_str(&format!(" --resume {}", sh_quote(id)));
            }
            if let Some(m) = model.map(str::trim).filter(|m| !m.is_empty()) {
                first.push_str(&format!(" --model {}", sh_quote(m)));
            }
            if let Some(p) = prompt.map(str::trim).filter(|p| !p.is_empty()) {
                first.push_str(&format!(" --prompt {}", sh_quote(p)));
            }
            let cmd = format!(
                "{} chat-relay{first} -- {} acp",
                sh_quote(&crate::bosun::launch::seamux_bin()),
                sh_quote(&self.harness.command),
            );
            let mut l = self.launch(cmd, self.model(model), notes);
            l.view = Some("chat".into());
            return Ok(l);
        }

        match remote.map(str::trim).filter(|n| !n.is_empty()) {
            Some(_) if self.routed() => notes.push("Remote Control is off: Claude Code refuses it when ANTHROPIC_BASE_URL isn't Anthropic's".into()),
            Some(n) => first.push_str(&format!(" --remote {}", sh_quote(n))),
            None => {}
        }
        if let Some(p) = prompt.map(str::trim).filter(|p| !p.is_empty()) {
            first.push_str(&format!(" --prompt {}", sh_quote(p)));
        }
        let mut cmd = format!(
            "{} chat-relay{first} -- {} -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --include-hook-events --permission-prompt-tool stdio",
            sh_quote(&crate::bosun::launch::seamux_bin()),
            sh_quote(&self.harness.command)
        );
        if let Some(id) = resume.map(str::trim).filter(|s| !s.is_empty()) {
            if !session_ok(Kind::Claude, id) {
                return Err(format!("not a session id: {id:?}"));
            }
            cmd.push_str(&format!(" --resume {}", sh_quote(id)));
        }
        if let Some(m) = model {
            cmd.push_str(&format!(" --model {}", sh_quote(m)));
        }
        cmd.push_str(&self.lean_flags());
        cmd.push_str(self.asks_first());
        // chat turns: a predicted next prompt after each turn (prompt_suggestion).
        // The flag alone is gated off for some accounts; the env turns it on.
        // Not on a local model: each would hold the GPU for another answer.
        let suggest = self.ollama().is_none();
        cmd.push_str(&format!(" --prompt-suggestions {suggest}"));
        // chat turns: visual replies, from seamux chat-visual's one tool, allowed.
        // Only a chat line has it: a terminal resume never does.
        // A lean local chat has no MCP server, this one included.
        if self.lean_flags().is_empty() {
            cmd.push_str(&crate::chat::visual::launch_flags(&crate::bosun::launch::seamux_bin()));
        }
        // Shared with the Bosun's supervisor (CHAT_ENV) so a Bosun chat and a
        // pane chat pass the same environment to headless claude.
        let chat_env: String = CHAT_ENV.iter().filter(|(k, _)| suggest || *k != "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION").map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(" ");
        let mut l = self.launch(format!("{}export {chat_env}; {cmd}", self.exports()), self.model(model), notes);
        l.view = Some("chat".into());
        Ok(l)
    }

    /// The line that brings a session back, by the id its pane file
    /// recorded; with no id, a fresh launch.
    pub fn resume_line(&self, session: Option<&str>, remote: Option<&str>) -> Launch {
        let Some(id) = session.map(str::trim).filter(|s| !s.is_empty()) else {
            return self.launch_line(&Request { remote, ..Default::default() });
        };
        let h = self.harness;
        let q = sh_quote(id);
        match h.kind {
            Kind::Claude => {
                let mut notes = Vec::new();
                let line = self.claude_line(Some(id), None, remote, None, &mut notes);
                self.launch(line, self.model(None), notes)
            }
            Kind::OpenCode => self.launch(format!("{} -s {q}", sh_quote(&h.command)), None, vec![]),
            Kind::Agy => self.launch(format!("{} -r {q}", sh_quote(&h.command)), self.model(None), vec![]),
            Kind::Generic => match &h.resume {
                Some(t) => self.launch(t.replace("{id}", &q), None, vec![]),
                None => {
                    let mut l = self.launch_line(&Request::default());
                    l.notes.push(format!("{} has no resume command in its models file, so it starts fresh", h.name));
                    l
                }
            },
        }
    }

    /// A one-shot run that prints the final answer, for `delegate --wait`
    /// and seamux's own headless jobs. `read_only` runs each CLI in its own
    /// read-only mode: Claude's plan permission mode, OpenCode's plan
    /// agent, agy's plan mode.
    pub fn headless_line(&self, prompt: &str, model: Option<&str>, read_only: bool) -> Result<Launch, String> {
        let h = self.harness;
        let p = sh_quote(prompt);
        let m = |flag: &str| model.map(|m| format!(" {flag} {}", sh_quote(m))).unwrap_or_default();
        let ro = |flag: &str| if read_only { format!(" {flag} plan") } else { self.asks_first().to_string() };
        let line = match h.kind {
            Kind::Claude => format!("{}{} -p --output-format json{}{}{} -- {p}", self.exports(), sh_quote(&h.command), self.lean_flags(), m("--model"), ro("--permission-mode")),
            Kind::OpenCode => format!("{} run --format json{}{} {p}", sh_quote(&h.command), m("-m"), ro("--agent")),
            Kind::Agy => format!("{} -p {p} --output-format json{}{}", sh_quote(&h.command), m("--model"), ro("--mode")),
            Kind::Generic => return Err(format!("{} has no headless mode regatta knows", h.name)),
        };
        Ok(self.launch(line, self.model(model), vec![]))
    }
}

/// What `--harness` and `--profile` ask for, as a pick; None when neither
/// is given (plain Claude, no registry read). A profile runs claude, so
/// `--harness` beside it may only say claude.
pub fn pick_for<'r>(reg: &'r Registry, harness: Option<&str>, profile: Option<&str>) -> Result<Pick<'r>, String> {
    let clean = |x: Option<&str>| x.map(str::trim).filter(|x| !x.is_empty()).map(str::to_string);
    match (clean(harness), clean(profile)) {
        (Some(h), Some(_)) if h != "claude" => Err(format!("--profile runs claude, so it takes no --harness {h}")),
        (_, Some(p)) => match reg.profile(&p) {
            Some(_) => reg.pick(Some(&p)),
            None => Err(format!("no profile named {p:?}{}", if reg.harness(&p).is_some() { format!(" ({p} is a harness: --harness {p})") } else { String::new() })),
        },
        (Some(h), None) => match reg.harness(&h) {
            Some(_) => reg.pick(Some(&h)),
            None if reg.profile(&h).is_some() => Err(format!("no harness named {h:?} ({h} is a profile: --profile {h})")),
            None => reg.pick(Some(&h)),
        },
        (None, None) => reg.pick(None),
    }
}

// ---------------------------------------------------------------- guards ---

/// The deep-plan whose root holds `dir` while it still gates edits: some
/// increment not done and its gate not opened by hand, as the engine's own
/// gate reads it, and not closed. `state` is deep-plan's state folder.
pub fn guarding_plan_in(state: &Path, dir: &Path) -> Option<String> {
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let dir = canon(dir);
    let mut found: Vec<String> = std::fs::read_dir(state)
        .ok()?
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| {
            let v: Value = serde_json::from_str(&std::fs::read_to_string(e.path()).ok()?).ok()?;
            let root = v.get("root").and_then(Value::as_str).filter(|r| !r.is_empty())?;
            let closed = v.get("phase").and_then(Value::as_str) == Some("closed");
            if closed || !dir.starts_with(canon(Path::new(root))) || v.get("gate").and_then(Value::as_str) == Some("open") {
                return None;
            }
            let incs = v.get("increments").and_then(Value::as_array)?;
            let open = incs.iter().any(|i| i.get("status").and_then(Value::as_str) != Some("done"));
            open.then(|| v.get("slug").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| e.path().file_stem().unwrap_or_default().to_string_lossy().into_owned()))
        })
        .collect();
    found.sort();
    found.into_iter().next()
}

/// `guarding_plan_in` on this machine's deep-plan state.
pub fn guarding_plan(dir: &Path) -> Option<String> {
    guarding_plan_in(&plan_state_dir(), dir)
}

/// deep-plan's state folder as its engine finds it (deep-plan/lib/state.mjs):
/// DEEP_PLAN_STATE_DIR, else ~/.claude/deep-plan/state. The engine's
/// cloud-session default (the repo's .seamux/state) is left out on purpose:
/// seamux launches panes on this machine only.
pub fn plan_state_dir() -> PathBuf {
    env_or("DEEP_PLAN_STATE_DIR").map(PathBuf::from).unwrap_or_else(|| home().join(".claude/deep-plan/state"))
}

/// Whether crew-sandbox holds a sandbox for the worktree at `top`: its
/// registry ($XDG_CACHE_HOME/cmux-crew/sandbox/roots) has a file naming it
/// as ROOT. A stopped sandbox counts: the workspace's panes attach into it.
pub fn sandboxed(top: &Path) -> bool {
    let cache = env_or("XDG_CACHE_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".cache"));
    sandboxed_in(&cache.join("cmux-crew/sandbox/roots"), top)
}

/// `sandboxed`, with the registry folder given.
pub fn sandboxed_in(reg: &Path, top: &Path) -> bool {
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let want = canon(top);
    let Ok(rd) = std::fs::read_dir(reg) else { return false };
    rd.flatten().any(|e| {
        std::fs::read_to_string(e.path()).ok().is_some_and(|t| {
            t.lines().filter_map(|l| l.strip_prefix("ROOT=")).any(|v| {
                let root = unquote_q(v.trim());
                // A folder inside the worktree is in it too (a resume's
                // recorded cwd can be a subfolder).
                !root.is_empty() && want.starts_with(canon(Path::new(&root)))
            })
        })
    })
}

/// A word as bash's `printf %q` wrote it, back to its text: `'…'`, `$'…'`
/// with its escapes (octal bytes for non-ASCII in a C locale, \t, \xHH),
/// or backslashes before odd characters.
fn unquote_q(v: &str) -> String {
    if let Some(x) = v.strip_prefix('\'').and_then(|x| x.strip_suffix('\'')) {
        return x.to_string();
    }
    let ansi = v.starts_with("$'") && v.ends_with('\'') && v.len() >= 3;
    let body = if ansi { &v[2..v.len() - 1] } else { v };
    let b = body.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' || i + 1 == b.len() {
            out.push(b[i]);
            i += 1;
            continue;
        }
        let c = b[i + 1];
        i += 2;
        if !ansi {
            out.push(c);
            continue;
        }
        match c {
            b'0'..=b'7' => {
                let mut n = (c - b'0') as u32;
                let mut k = 0;
                while k < 2 && i < b.len() && (b'0'..=b'7').contains(&b[i]) {
                    n = n * 8 + (b[i] - b'0') as u32;
                    i += 1;
                    k += 1;
                }
                out.push(n as u8);
            }
            b'x' => {
                let mut n = 0u32;
                let mut k = 0;
                while k < 2 && i < b.len() && b[i].is_ascii_hexdigit() {
                    n = n * 16 + (b[i] as char).to_digit(16).unwrap_or(0);
                    i += 1;
                    k += 1;
                }
                out.push(n as u8);
            }
            b'n' => out.push(b'\n'),
            b't' => out.push(b'\t'),
            b'r' => out.push(b'\r'),
            b'a' => out.push(7),
            b'b' => out.push(8),
            b'e' | b'E' => out.push(27),
            b'f' => out.push(12),
            b'v' => out.push(11),
            other => out.push(other),
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Why this launch can't go ahead, if it can't: a sandbox runs only Claude
/// on Anthropic (D8), and a plan's root takes a non-Claude harness only with
/// `ungated`, since the gate and bash-guard are Claude Code hooks (D2).
pub fn refusal(pick: &Pick, sandbox: bool, dir: &Path, plan: Option<&str>, ungated: bool) -> Option<String> {
    let name = pick.profile.map(|p| p.name.as_str()).unwrap_or(&pick.harness.name);
    let claude = pick.harness.kind == Kind::Claude;
    // Any profile: the sandbox starts its own Claude, and a profile's env
    // never reaches it, so it would run as plain Claude without saying so.
    if sandbox && (!claude || pick.profile.is_some()) {
        return Some(format!("{name} can't run in a sandbox yet: the sandbox starts plain Claude Code on Anthropic's API, without a harness or a profile's env"));
    }
    match plan {
        Some(slug) if !claude && !ungated => Some(format!(
            "{} is the root of deep-plan {slug}, and its edit gate and bash-guard are Claude Code hooks {name} doesn't run. Pass --ungated to start {name} anyway and take responsibility for its edits",
            dir.display()
        )),
        _ => None,
    }
}

/// Why a local pick can't start now (Ollama not running, the model gone), for
/// a new launch. A resume goes ahead: its pane says what is wrong.
pub fn ollama_refusal(pick: &Pick) -> Option<String> {
    pick.ollama()?;
    crate::ollama::refusal(pick.profile.map(|p| p.name.as_str()))
}

impl Launch {
    /// Whether the board needs telling: anything but plain Claude.
    pub fn marks(&self, ungated: bool) -> bool {
        self.agent != "claude" || self.profile.is_some() || ungated || self.view.is_some()
    }

    /// The line with `seamux models mark …` first, so the pane file names
    /// the agent, model and launch before any hook of the agent's writes.
    /// Plain Claude's line stays as it was: its own hooks say it is Claude.
    pub fn marked_line(&self, ungated: bool) -> String {
        if !self.marks(ungated) {
            return self.line.clone();
        }
        self.mark_first(ungated)
    }

    /// The line with the mark first, whatever runs: a resume or restart
    /// reuses a pane id, and its file must not keep an earlier launch's harness.
    pub fn mark_first(&self, ungated: bool) -> String {
        let mut m = format!("{} models mark --agent {} --harness {}", sh_quote(&crate::bosun::launch::seamux_bin()), sh_quote(&self.agent), sh_quote(&self.harness));
        if let Some(p) = &self.profile {
            m.push_str(&format!(" --profile {}", sh_quote(p)));
        }
        if let Some(x) = &self.model {
            m.push_str(&format!(" --model {}", sh_quote(x)));
        }
        if ungated {
            m.push_str(" --ungated");
        }
        if let Some(v) = &self.view {
            m.push_str(&format!(" --view {}", sh_quote(v)));
        }
        format!("{m}; {}", self.line)
    }
}

/// Whether `id` may stand on a resume line as a session id: a UUID for
/// Claude, a plain token (`ses_…`, letters, digits, `-`, `_`) otherwise.
fn session_ok(kind: Kind, id: &str) -> bool {
    match kind {
        Kind::Claude => crate::ident::is_uuid(id),
        _ => !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)),
    }
}

/// The marked line that brings `session` back (None: starts fresh) in a
/// pane whose file is `pane`, on the harness and profile that file names.
/// No file, or one that names neither, is plain Claude, and then the
/// registry is not read. `dir` places the repo's models file.
pub fn resume_for(pane: Option<&crate::status::Pane>, session: Option<&str>, dir: Option<&Path>) -> Result<String, String> {
    if pane.is_some_and(|p| p.is_chat()) {
        if let Some(e) = dir.and_then(chat_refusal) {
            return Err(e);
        }
    }
    let plain = ran(pane).0.as_deref().unwrap_or("claude") == "claude" && ran(pane).1.is_none();
    let reg = if plain { Registry::load_from(None, None)? } else { Registry::load(dir)? };
    // A sandboxed worktree runs only Claude on Anthropic (D8): a session
    // that ran a harness or profile is not brought back on the host there.
    if let Some(top) = dir.filter(|d| !plain && sandboxed(d)) {
        let (harness, profile) = ran(pane);
        let pick = pick_for(&reg, harness.as_deref(), profile.as_deref())?;
        if let Some(e) = refusal(&pick, true, top, None, true) {
            return Err(e);
        }
    }
    resume_in(&reg, pane, session)
}

/// `resume_for`, brought back as a chat (`chat`) or a terminal, whatever
/// the pane was: a hand-over between the two. The pane's harness and
/// profile stay; the launch's mark sets the pane's view again.
pub fn resume_as(pane: Option<&crate::status::Pane>, session: Option<&str>, dir: Option<&Path>, chat: bool) -> Result<String, String> {
    let mut p = pane.cloned().unwrap_or_else(|| crate::status::Pane::new("", ""));
    p.view = chat.then(|| "chat".to_string());
    resume_for(Some(&p), session, dir)
}

/// The chat pane whose relay runs `session` now, among the pane files in
/// `dir`: its id. A chat whose relay is gone runs nothing.
pub fn live_chat_of(dir: &Path, session: &str) -> Option<String> {
    live_chat_in(dir, session, crate::chat::relay::socket_path)
}

/// `live_chat_of`, with where each pane's relay listens given (tests).
fn live_chat_in(dir: &Path, session: &str, socket: impl Fn(&str) -> std::path::PathBuf) -> Option<String> {
    let session = session.trim();
    if session.is_empty() {
        return None;
    }
    crate::status::all(dir).into_iter()
        .filter(|p| p.is_chat() && p.session == session)
        .find(|p| std::os::unix::net::UnixStream::connect(socket(&p.surface)).is_ok())
        .map(|p| p.surface)
}

/// Why `session` can't be brought back elsewhere: a chat runs it now.
fn running_chat(session: Option<&str>) -> Result<(), String> {
    match session.and_then(|s| live_chat_of(&crate::status::pane_dir(), s)) {
        Some(pane) => Err(format!("a chat runs that session now (pane {}): open it there, or open that chat in a terminal", &pane[..pane.len().min(8)])),
        None => Ok(()),
    }
}

/// Why a chat pane can't start in `top`, if it can't: a sandboxed
/// worktree's panes attach into the sandbox, where the relay's socket on the
/// host and the app would not meet.
pub fn chat_refusal(top: &Path) -> Option<String> {
    chat_refusal_if(sandboxed(top), top)
}

fn chat_refusal_if(sandboxed: bool, top: &Path) -> Option<String> {
    sandboxed.then(|| format!("{} runs in a sandbox, and chat panes don't run in one yet: open a terminal pane instead", top.display()))
}

/// The marked line a new chat pane runs in `dir`, on the harness or profile
/// named (plain Claude when neither): refused in a sandboxed worktree and
/// for a harness that isn't Claude. `model` is the model to ask for.
pub fn chat_launch(dir: &Path, harness: Option<&str>, profile: Option<&str>, model: Option<&str>, resume: Option<&str>) -> Result<String, String> {
    chat_launch_with(dir, harness, profile, model, resume, None)
}

/// `chat_launch`, the chat's first message being `prompt`.
pub fn chat_launch_with(dir: &Path, harness: Option<&str>, profile: Option<&str>, model: Option<&str>, resume: Option<&str>, prompt: Option<&str>) -> Result<String, String> {
    chat_launch_full(dir, harness, profile, model, resume, prompt, None, None).map(|l| l.0)
}

/// `chat_launch_with`, with Remote Control as `remote` and the first
/// permission mode (see `Pick::chat_line_full`); also what the launch left
/// out and why.
#[allow(clippy::too_many_arguments)]
pub fn chat_launch_full(dir: &Path, harness: Option<&str>, profile: Option<&str>, model: Option<&str>, resume: Option<&str>, prompt: Option<&str>, remote: Option<&str>, mode: Option<&str>) -> Result<(String, Vec<String>), String> {
    if let Some(e) = chat_refusal(dir) {
        return Err(e);
    }
    running_chat(resume)?;
    let reg = Registry::load(Some(dir))?;
    // A session brought back as a chat keeps the harness and profile it ran
    // on, unless others are named.
    let was = resume.filter(|_| harness.is_none() && profile.is_none()).and_then(|id| pane_of_session(&crate::status::pane_dir(), id));
    let (h, p) = ran(was.as_ref());
    let ungated = was.as_ref().is_some_and(|pane| pane.ungated);
    let pick = pick_for(&reg, harness.or(h.as_deref()), profile.or(p.as_deref()))?;
    if let Some(e) = refusal(&pick, false, dir, guarding_plan(dir).as_deref(), ungated).or_else(|| ollama_refusal(&pick)) {
        return Err(e);
    }
    // The mark links a configDir profile's settings in, and marks the pane
    // ungated when it can't, as for a terminal launch.
    let l = pick.chat_line_full(resume, model, prompt, remote, mode)?;
    Ok((l.mark_first(ungated), l.notes))
}

/// The model a new chat on plain Claude starts on when none is named: Claude
/// Code's alias, so it is the latest Opus. A harness or profile keeps its
/// own, and the chat's model pill changes it after.
pub const CHAT_MODEL: &str = "opus";

/// The environment a chat pane's `claude -p` needs: prompt suggestions
/// (the flag alone is gated off for some accounts) and the Artifacts MCP
/// server (headless claude leaves it out unless asked: artifact_tool_off,
/// sdk_default_off). Shared between `chat_line_full` and the Bosun's
/// supervisor so a Bosun chat and a pane chat run claude alike.
pub const CHAT_ENV: &[(&str, &str)] = &[
    ("CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION", "true"),
    ("CLAUDE_CODE_ARTIFACT", "1"),
];

/// The arguments that make claude a chat pane's (headless, stream-json both
/// ways, permission prompts to the relay, prompt suggestions, visual
/// replies): `chat_line_with`'s flags, as argv. The caller adds its own
/// session flags and sets `CHAT_ENV`. For a caller that runs claude itself
/// (the Bosun's supervisor).
pub fn chat_args(bin: &str) -> Vec<String> {
    let mut a: Vec<String> = [
        "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
        "--include-hook-events", "--permission-prompt-tool", "stdio", "--prompt-suggestions", "true",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    a.extend(["--mcp-config".to_string(), crate::chat::visual::config(bin), "--allowedTools".to_string(), crate::chat::visual::tool_name()]);
    a
}

/// What a new session opens as: "chat" or "terminal", from `view` in
/// crew's prefs.json (the app's setting); chat when unset or unreadable.
pub fn new_session_view() -> &'static str {
    new_session_view_in(&crate::home::crew_home().join("prefs.json"))
}

pub fn new_session_view_in(prefs: &Path) -> &'static str {
    let v = std::fs::read_to_string(prefs).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    match v.as_ref().and_then(|v| v.get("newSessionView")).and_then(|v| v.as_str()) {
        Some("terminal") => "terminal",
        _ => "chat",
    }
}

/// Write the setting `new_session_view` reads, keeping prefs.json's other keys.
pub fn set_new_session_view(view: &str) -> Result<(), String> {
    if view != "chat" && view != "terminal" {
        return Err(format!("a new session opens as chat or terminal, not {view:?}"));
    }
    let p = crate::home::crew_home().join("prefs.json");
    let mut v = std::fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()).filter(|v| v.is_object()).unwrap_or_else(|| serde_json::json!({}));
    v["newSessionView"] = serde_json::json!(view);
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    // One temp file per write (process and a count, so threads differ too),
    // renamed over the file in one step.
    static WRITES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = p.with_extension(format!("json.{}-{n}.tmp", std::process::id()));
    std::fs::write(&tmp, serde_json::to_string_pretty(&v).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

/// A new session's line in `dir` as a chat (Claude, not in a sandbox), on
/// `model` when given, with Remote Control as `remote` and the first
/// permission mode; also what the launch left out and why. Err says why a
/// chat can't run there, and the caller starts a terminal.
#[allow(clippy::too_many_arguments)]
pub fn chat_for_new_full(dir: &Path, harness: Option<&str>, profile: Option<&str>, model: Option<&str>, prompt: Option<&str>, remote: Option<&str>, mode: Option<&str>) -> Result<(String, Vec<String>), String> {
    chat_launch_full(dir, harness, profile, model, None, prompt, remote, mode)
}

/// The harness and profile a pane file names, falling back to `pane.agent`
/// when `pane.harness` is unset (blanks as none).
fn ran(pane: Option<&crate::status::Pane>) -> (Option<String>, Option<String>) {
    let clean = |x: Option<&String>| x.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let harness = pane.and_then(|p| clean(p.harness.as_ref()).or_else(|| clean(p.agent.as_ref())));
    let profile = pane.and_then(|p| clean(p.profile.as_ref()));
    (harness, profile)
}

/// `resume_for` on a loaded registry.
pub fn resume_in(reg: &Registry, pane: Option<&crate::status::Pane>, session: Option<&str>) -> Result<String, String> {
    let (harness, profile) = ran(pane);
    let ungated = pane.is_some_and(|p| p.ungated);
    let pick = pick_for(reg, harness.as_deref(), profile.as_deref())?;
    let session = session.map(str::trim).filter(|s| !s.is_empty());
    if let Some(id) = session {
        if !session_ok(pick.harness.kind, id) {
            return Err(format!("not a session id: {id:?}"));
        }
    }
    // A chat pane comes back as a chat, on the same profile.
    if pane.is_some_and(|p| p.is_chat()) {
        return Ok(pick.chat_line(session, None)?.mark_first(ungated));
    }
    Ok(pick.resume_line(session, None).mark_first(ungated))
}

/// The program a pane's agent runs as, as `ps -o comm=` names it ("claude",
/// "agy", "opencode"): what says its agent still runs. Its pane file's
/// harness, read in `dir`'s registry; claude for no file, a profile, or a
/// registry that will not load. None for a generic harness: its command's
/// first word (npx, a script) need not be the process ps shows, so nobody
/// can tell from here whether it still runs.
pub fn program_of(pane: Option<&crate::status::Pane>, dir: Option<&Path>) -> Option<String> {
    let (harness, _) = ran(pane);
    let Some(h) = harness.filter(|h| h != "claude") else { return Some("claude".into()) };
    let reg = Registry::load(dir).ok()?;
    let x = reg.harness(&h)?;
    if x.kind == Kind::Generic {
        return None;
    }
    let first = x.command.split_whitespace().next()?;
    Some(first.rsplit('/').next().unwrap_or(first).to_string())
}

/// Whether a pane file's harness keeps transcripts where Claude Code does,
/// so a missing one there means its session cannot come back. Another
/// vendor's agent keeps its own, which crew does not read.
pub fn keeps_claude_transcripts(pane: Option<&crate::status::Pane>) -> bool {
    ran(pane).0.as_deref().unwrap_or("claude") == "claude"
}

/// A pane file's configDir profile's own folder, where Claude Code keeps
/// that profile's transcripts; None for no profile or one without a configDir.
pub fn config_dir_of(pane: Option<&crate::status::Pane>, dir: Option<&Path>) -> Option<PathBuf> {
    let profile = ran(pane).1?;
    config_dir_in(&Registry::load(dir).ok()?, &profile)
}

/// A profile's slot map in a line, for a pane's tooltip: "opus → a,
/// haiku → b". None for a name the registry (with `dir`'s repo file) lacks.
///
/// Remembered for SLOT_LINE_TTL per folder and profile: the Wall and the
/// board ask on every frame they build, and each load runs git and reads
/// two files.
pub fn slot_line(dir: Option<&Path>, profile: &str) -> Option<String> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    type Memo = HashMap<(Option<PathBuf>, String), (std::time::Instant, Option<String>)>;
    static MEMO: OnceLock<Mutex<Memo>> = OnceLock::new();
    let key = (dir.map(Path::to_path_buf), profile.to_string());
    let memo = MEMO.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((at, line)) = memo.lock().ok().and_then(|m| m.get(&key).cloned()) {
        if at.elapsed() < SLOT_LINE_TTL {
            return line;
        }
    }
    let line = slot_line_now(dir, profile);
    if let Ok(mut m) = memo.lock() {
        m.retain(|_, (at, _)| at.elapsed() < SLOT_LINE_TTL);
        m.insert(key, (std::time::Instant::now(), line.clone()));
    }
    line
}

/// How long `slot_line` keeps an answer: a models file edit shows within it.
const SLOT_LINE_TTL: Duration = Duration::from_secs(10);

fn slot_line_now(dir: Option<&Path>, profile: &str) -> Option<String> {
    let reg = Registry::load(dir).ok()?;
    let p = reg.profile(profile)?;
    let line = p.slots.iter().map(|(s, m)| format!("{s} → {m}")).collect::<Vec<_>>().join(", ");
    Some(line)
}

/// The Claude config folder a profile's panes run with (its `configDir`,
/// `~` expanded), where their transcripts land. None for a profile without
/// one, or a name the registry (with `dir`'s repo file) lacks.
pub fn config_dir(dir: Option<&Path>, profile: &str) -> Option<PathBuf> {
    config_dir_in(&Registry::load(dir).ok()?, profile)
}

/// What a profile's own Claude config folder shares with `~/.claude`: your
/// settings (hooks, enabled plugins, permissions) and your installed
/// plugins, so crew's hooks and deep-plan's gate run in a routed pane too.
/// Login, history, sessions and first-run state stay the folder's own.
pub const SHARED_CONFIG: &[&str] = &["settings.json", "plugins"];

/// Link `SHARED_CONFIG` from `src` (your `~/.claude`) into `config`, a
/// profile's CLAUDE_CONFIG_DIR, before Claude Code starts there: Claude Code
/// reads user settings and plugins only from its config folder. A link
/// already right stays; a stale link is replaced. A real file or folder of
/// that name (Claude Code makes its own `plugins/` on a folder's first
/// start) is moved aside to `<name>.before-regatta`, never deleted, and
/// named in the result.
pub fn link_shared_config(src: &Path, config: &Path) -> Result<Vec<String>, String> {
    let mut kept = Vec::new();
    if config == src {
        return Ok(kept);
    }
    std::fs::create_dir_all(config).map_err(|e| format!("{}: {e}", config.display()))?;
    for name in SHARED_CONFIG {
        let from = src.join(name);
        if !from.exists() {
            continue;
        }
        let to = config.join(name);
        match std::fs::symlink_metadata(&to) {
            Ok(m) if m.file_type().is_symlink() => {
                if std::fs::read_link(&to).is_ok_and(|t| t == from) {
                    continue;
                }
                std::fs::remove_file(&to).map_err(|e| format!("{}: {e}", to.display()))?;
            }
            Ok(_) => {
                let aside = (0..)
                    .map(|i| config.join(if i == 0 { format!("{name}.before-regatta") } else { format!("{name}.before-regatta.{i}") }))
                    .find(|p| std::fs::symlink_metadata(p).is_err())
                    .expect("a free name");
                std::fs::rename(&to, &aside).map_err(|e| format!("{}: {e}", to.display()))?;
                kept.push(format!("moved {} aside to {}, to link yours", to.display(), aside.display()));
            }
            Err(_) => {}
        }
        std::os::unix::fs::symlink(&from, &to).map_err(|e| format!("{}: {e}", to.display()))?;
    }
    Ok(kept)
}

/// Before a launch on `pick`: when its profile has a configDir, link your
/// settings and plugins in (`link_shared_config`): Ok with what was moved
/// aside. Err when the links can't be made: the launch still runs, but
/// without your hooks or deep-plan's gate, and a pane says so by its
/// ungated mark.
pub fn prepare(pick: &Pick) -> Result<Vec<String>, String> {
    let Some(dir) = pick.profile.and_then(|p| p.config_dir.as_deref()).filter(|d| !d.trim().is_empty()) else {
        return Ok(vec![]);
    };
    link_shared_config(&home().join(".claude"), &expand_user(dir))
        .map_err(|e| format!("profile {}: could not link your settings into its configDir, so it runs without your hooks or deep-plan's gate: {e}", pick.profile.map(|p| p.name.as_str()).unwrap_or("")))
}

/// `prepare`'s lines for a caller that only reports them.
pub fn prepare_notes(pick: &Pick) -> Vec<String> {
    match prepare(pick) {
        Ok(v) => v,
        Err(e) => vec![e],
    }
}

/// `config_dir` on a loaded registry.
pub fn config_dir_in(reg: &Registry, profile: &str) -> Option<PathBuf> {
    reg.profile(profile)?.config_dir.as_deref().filter(|d| !d.trim().is_empty()).map(expand_user)
}

/// The newest pane file in `dir` that recorded `session`: what ran it.
pub fn pane_of_session(dir: &Path, session: &str) -> Option<crate::status::Pane> {
    let session = session.trim();
    if session.is_empty() {
        return None;
    }
    crate::status::all(dir).into_iter().filter(|p| p.session == session).max_by_key(|p| p.at)
}

/// `resume_for` a session found by id alone (crew resume, the Wall, park,
/// the app's native session): its harness comes from the pane file that
/// recorded it, if one still does.
pub fn resume_session(session: Option<&str>, dir: Option<&Path>) -> Result<String, String> {
    // One session runs in one place: not beside a live chat of it.
    running_chat(session)?;
    let pane = session.and_then(|id| pane_of_session(&crate::status::pane_dir(), id));
    resume_for(pane.as_ref(), session, dir)
}

/// `models mark`: link a configDir profile's settings in (anywhere), and
/// record what this pane runs in its pane file, keyed by SEAMUX_PANE_ID
/// (in a pane only). Exit 0 whatever happens: it runs ahead of the agent on
/// the launch line and must never stop it.
fn mark(args: &[&str]) -> i32 {
    let mut it = args.iter();
    let (mut agent, mut model, mut harness, mut profile, mut ungated, mut view) = (None, None, None, None, false, None);
    while let Some(a) = it.next() {
        match *a {
            "--agent" => agent = it.next().map(|s| s.to_string()),
            "--model" => model = it.next().map(|s| s.to_string()),
            "--harness" => harness = it.next().map(|s| s.to_string()),
            "--profile" => profile = it.next().map(|s| s.to_string()),
            "--ungated" => ungated = true,
            "--view" => view = it.next().map(|s| s.to_string()),
            _ => {}
        }
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let cwd = std::env::current_dir().unwrap_or_default();
    // A profile with configDir: your settings and plugins linked in, so
    // crew's hooks and the gate run (prepare). In a pane or not: a resume
    // run "here" in a plain shell runs this line too. Without the links the
    // pane is ungated, and its file says so.
    if !cfg!(test) {
        if let Some(name) = profile.as_deref() {
            if let Ok(reg) = Registry::load(Some(&cwd)) {
                if let Ok(pick) = reg.pick(Some(name)) {
                    match prepare(&pick) {
                        Ok(moved) => moved.iter().for_each(|n| eprintln!("seamux: {n}")),
                        Err(e) => {
                            eprintln!("seamux: {e}");
                            ungated = true;
                        }
                    }
                }
            }
        }
    }
    let Some(ws) = crate::ident::workspace_id() else { return 0 };
    let pane = crate::ident::pane_id();
    // What the agent's state needs before it starts: agy's hooks file in
    // its folder, OpenCode's one watcher on the service's events.
    if !cfg!(test) {
        match agent.as_deref() {
            Some("agy") => {
                let _ = agy_hooks_in(&cwd, &crate::bosun::launch::seamux_bin());
            }
            Some("opencode") => opencode_watch(),
            _ => {}
        }
    }
    crate::status::update(&crate::status::pane_dir(), &ws, &pane, "", now, |p| {
        p.agent = agent;
        p.model = model;
        p.harness = harness;
        p.profile = profile;
        p.ungated = ungated;
        // Every mark sets it again: a handover to a terminal marks without it.
        p.view = view;
    });
    0
}

/// agy's six events, each to `seamux crew-hook --agent agy <Event>`, as the
/// named set "seamux" beside whatever sets `existing` already holds. The
/// four events without a matcher take the command directly; the tool
/// events wrap it (docs/HARNESSES.md). crew-reclaim deletes a file of just this
/// with its worktree, by its shape: change both together.
pub fn agy_hooks_json(existing: Option<Value>, seamux: &str) -> Value {
    let cmd = |e: &str| format!("{} crew-hook --agent agy {e}", sh_quote(seamux));
    let direct = |e: &str| json!([{"type": "command", "command": cmd(e), "timeout": 10}]);
    let tool = |e: &str| json!([{"matcher": ".*", "hooks": [{"type": "command", "command": cmd(e), "timeout": 10}]}]);
    let ours = json!({
        "SessionStart": direct("SessionStart"),
        "PreInvocation": direct("PreInvocation"),
        "PostInvocation": direct("PostInvocation"),
        "Stop": direct("Stop"),
        "PreToolUse": tool("PreToolUse"),
        "PostToolUse": tool("PostToolUse"),
    });
    let mut all = match existing {
        Some(Value::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    all.insert("seamux".into(), ours);
    Value::Object(all)
}

fn git_in(dir: &Path, args: &[&str]) -> Option<String> {
    let o = Command::new("git").arg("-C").arg(dir).args(args).output().ok()?;
    o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().to_string())
}

/// Write agy's hooks into `dir/.agents/hooks.json` (agy reads hooks only
/// from its folder) and keep the file out of git through info/exclude. A
/// hooks file the repo tracks is left alone: seamux never edits committed
/// files, so that pane's states come from the screen alone.
pub fn agy_hooks_in(dir: &Path, seamux: &str) -> Result<PathBuf, String> {
    let file = dir.join(".agents").join("hooks.json");
    if git_in(dir, &["ls-files", "--error-unmatch", ".agents/hooks.json"]).is_some() {
        return Err(format!("{} is committed; regatta leaves it alone", file.display()));
    }
    // A file of the person's own that will not parse is theirs to fix:
    // rewriting it would drop their hooks.
    let existing = match std::fs::read_to_string(&file) {
        Ok(t) if t.trim().is_empty() => None,
        Ok(t) => Some(serde_json::from_str::<Value>(&t).map_err(|e| format!("{} is not JSON regatta can read ({e}); left alone, so agy's states come from the screen", file.display()))?),
        Err(_) => None,
    };
    let v = agy_hooks_json(existing, seamux);
    std::fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(&file, serde_json::to_string_pretty(&v).unwrap_or_default() + "\n").map_err(|e| e.to_string())?;
    if let (Some(ex), Some(prefix)) = (git_in(dir, &["rev-parse", "--git-path", "info/exclude"]), git_in(dir, &["rev-parse", "--show-prefix"])) {
        let ex = if Path::new(&ex).is_absolute() { PathBuf::from(ex) } else { dir.join(ex) };
        let line = format!("/{prefix}.agents/hooks.json");
        let have = std::fs::read_to_string(&ex).unwrap_or_default();
        if !have.lines().any(|l| l.trim() == line) {
            let _ = std::fs::create_dir_all(ex.parent().unwrap_or(Path::new(".")));
            let sep = if have.is_empty() || have.ends_with('\n') { "" } else { "\n" };
            let _ = std::fs::write(&ex, format!("{have}{sep}{line}\n"));
        }
    }
    Ok(file)
}

/// Start OpenCode's state watcher, detached; it exits at once when one
/// already runs, and by itself once no OpenCode pane is left.
fn opencode_watch() {
    use std::os::unix::process::CommandExt;
    let _ = Command::new(crate::bosun::launch::seamux_bin())
        .args(["crew-hook", "--agent", "opencode", "watch"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn();
}

// ---------------------------------------------------------------- doctor ---

/// One `level<TAB>message` line per finding, as `crew doctor` reads them.
pub fn doctor(r: &Registry) -> Vec<(&'static str, String)> {
    let mut out = Vec::new();
    for h in &r.harnesses {
        let prog = match h.kind {
            Kind::Generic => h.command.split_whitespace().next().unwrap_or_default().to_string(),
            _ => h.command.clone(),
        };
        let found = which(&prog);
        let src = if h.source == Source::BuiltIn { String::new() } else { format!(", from {}", h.source.label()) };
        match (&found, h.kind) {
            (None, Kind::Claude) => out.push(("bad", format!("claude not found on PATH{src}"))),
            (None, _) => out.push(("note", format!("{} not installed ({prog} not on PATH){src}", h.name))),
            (Some(path), Kind::Generic) if matches!(h.source, Source::Repo(_)) => {
                // A repo's command: found, but not run until someone picks it.
                out.push(("ok", format!("{} found at {}{src}", h.name, tilde(path))));
            }
            (Some(path), k) => {
                // `opencode --version` says "opencode v2.4.5": don't repeat the name.
                match version(path) {
                    Some(v) => {
                        let v = v.strip_prefix(&format!("{} ", h.name)).map(str::to_string).unwrap_or(v);
                        out.push(("ok", format!("{} {v} at {}{src}", h.name, tilde(path))));
                    }
                    None => out.push(("warn", format!("{} at {} did not answer --version within 5s: it may be broken or not the program it names{src}", h.name, tilde(path)))),
                }
                if let Some(l) = login(k, path, None) {
                    out.push(l);
                }
            }
        }
    }
    for p in &r.profiles {
        let pick = Pick { harness: r.harness(&p.harness).unwrap_or(&r.harnesses[0]), profile: Some(p) };
        let missing: Vec<String> = pick.env().iter().filter_map(|(_, v)| reference(v.trim()).filter(|n| env_or(n).is_none()).map(str::to_string)).collect();
        let via = pick.env().into_iter().find(|(k, _)| k == "ANTHROPIC_BASE_URL").map(|(_, v)| format!(" via {v}")).unwrap_or_default();
        if missing.is_empty() {
            out.push(("ok", format!("profile {}{via} ({})", p.name, p.source.label())));
        } else {
            out.push(("warn", format!("profile {} needs ${} set in the environment it launches from ({})", p.name, missing.join(", $"), p.source.label())));
        }
        // A configDir profile keeps its own login, in its own folder.
        if let (Some(d), Some(claude)) = (p.config_dir.as_deref().filter(|d| !d.trim().is_empty()), r.harness("claude").and_then(|c| which(&c.command))) {
            let d = expand_user(d);
            // Asking Claude Code would make the folder: one not there yet
            // was never launched, so it is said without asking.
            let said = if d.is_dir() {
                login(Kind::Claude, &claude, Some(&d))
            } else {
                Some(("note", "never launched: launch the profile once and sign in (a router profile with its own token needs none)".into()))
            };
            if let Some((lvl, msg)) = said {
                out.push((lvl, format!("profile {} ({}): {msg}", p.name, tilde(&d))));
            }
        }
    }
    if which("ollama").is_some() {
        out.push(match crate::ollama::models() {
            Ok(m) => ("ok", format!("ollama at {}: {} local model(s) that can call tools", crate::ollama::base_url(), m.len())),
            Err(e) => ("note", e),
        });
    }
    for s in &r.shadowed {
        out.push(("note", format!("models: {s}")));
    }
    out
}

/// Whether `h`'s program is on PATH (or, for a path, executable there):
/// what the New workspace form offers.
pub fn installed(h: &Harness) -> bool {
    let prog = match h.kind {
        Kind::Generic => h.command.split_whitespace().next().unwrap_or_default().to_string(),
        _ => h.command.clone(),
    };
    which(&prog).is_some()
}

fn which(prog: &str) -> Option<PathBuf> {
    if prog.is_empty() {
        return None;
    }
    let p = expand_user(prog);
    if prog.contains('/') {
        return is_exec(&p).then_some(p);
    }
    std::env::var_os("PATH").and_then(|path| std::env::split_paths(&path).map(|d| d.join(prog)).find(|c| is_exec(c)))
}

fn is_exec(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn version(path: &Path) -> Option<String> {
    let (rc, out, _) = run(&path.to_string_lossy(), &["--version"], Duration::from_secs(5))?;
    let line = out.lines().find(|l| !l.trim().is_empty())?.trim().to_string();
    (rc == 0 && line.len() < 80 && !embedded_secret(&line) && !line.split_whitespace().any(|w| looks_secret(None, w))).then_some(line)
}

/// Login state where the CLI can say it without printing a secret. `config`
/// is a configDir profile's folder, for Claude Code's login there.
fn login(kind: Kind, path: &Path, config: Option<&Path>) -> Option<(&'static str, String)> {
    match kind {
        Kind::Claude => {
            // Only whether and how: the status also holds the account's
            // email and organization, which never reach the output.
            let dir = config.map(|d| d.to_string_lossy().into_owned());
            let env: Vec<(&str, &str)> = dir.as_deref().map(|d| vec![("CLAUDE_CONFIG_DIR", d)]).unwrap_or_default();
            let (_, out, _) = run_env(&path.to_string_lossy(), &["auth", "status", "--json"], &env, Duration::from_secs(10))?;
            let v: Value = serde_json::from_str(out.trim()).ok()?;
            let how = v.get("authMethod").and_then(Value::as_str).filter(|m| m.chars().all(|c| c.is_ascii_alphanumeric() || ".-_ ".contains(c)) && m.len() < 40);
            Some(match v.get("loggedIn").and_then(Value::as_bool) {
                Some(true) => ("ok", format!("claude signed in{}", how.map(|m| format!(" ({m})")).unwrap_or_default())),
                Some(false) if config.is_some() => ("note", "not signed in: launch the profile once and sign in (a router profile with its own token needs none)".into()),
                Some(false) => ("warn", "claude is not signed in: run claude and sign in, or set ANTHROPIC_API_KEY".into()),
                None => return None,
            })
        }
        Kind::OpenCode => {
            let (rc, out, _) = run(&path.to_string_lossy(), &["auth", "list"], Duration::from_secs(10))?;
            if rc != 0 {
                return None;
            }
            let names: Vec<&str> = out.lines().filter(|l| l.contains("stored")).filter_map(|l| l.split_whitespace().next()).collect();
            Some(if names.is_empty() {
                ("note", "opencode: no provider signed in (its opencode/*-free models need none; opencode auth login adds one)".into())
            } else {
                ("ok", format!("opencode signed in to {}", names.join(", ")))
            })
        }
        Kind::Agy => {
            let signed = home().join(".gemini/antigravity-cli").is_dir();
            Some(if signed {
                ("ok", "agy has run here (it has no login status command; a first interactive agy signs in)".into())
            } else {
                ("note", "agy has never run here: start agy once in a terminal to sign in and accept its terms".into())
            })
        }
        _ => None,
    }
}

// ---------------------------------------------------------------- the verb ---

fn harness_json(h: &Harness) -> Value {
    json!({"name": h.name, "type": "harness", "kind": h.kind.name(), "command": h.command, "promptArg": h.prompt_arg, "resume": h.resume, "source": h.source.label()})
}

fn profile_json(r: &Registry, p: &Profile) -> Value {
    let pick = Pick { harness: r.harness(&p.harness).unwrap_or(&r.harnesses[0]), profile: Some(p) };
    let env: Map<String, Value> = pick.env().into_iter().map(|(k, v)| (k, Value::String(v))).collect();
    json!({"name": p.name, "type": "profile", "harness": p.harness, "model": p.model, "slots": p.slots, "thinking": p.thinking, "routed": pick.routed(), "env": env, "source": p.source.label()})
}

const USAGE: &str = "usage: seamux models list [--json] | show NAME | env NAME [--json] | doctor   [--dir DIR]\n       seamux models mark --agent A [--harness H] [--profile P] [--model M] [--ungated]   (the launch line's)\n       seamux models context TAG   (an Ollama model's launch: readies it, prints the env for its context window)";

/// `seamux models list|show|env|doctor`.
pub fn main(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some("mark") {
        let a: Vec<&str> = args[1..].iter().map(String::as_str).collect();
        return mark(&a);
    }
    // A local model's launch line asks this, with no models file to read.
    if let ("context", Some(tag), 2) = (args.first().map(String::as_str).unwrap_or_default(), args.get(1), args.len()) {
        return crate::ollama::print_context(tag);
    }
    let mut rest: Vec<&str> = Vec::new();
    let mut dir: Option<PathBuf> = None;
    let mut as_json = false;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--json" => as_json = true,
            "--dir" => match it.next() {
                Some(d) => dir = Some(PathBuf::from(d)),
                None => {
                    eprintln!("{USAGE}");
                    return 2;
                }
            },
            "-h" | "--help" => {
                println!("{USAGE}");
                return 0;
            }
            s => rest.push(s),
        }
    }
    let dir = dir.or_else(|| std::env::current_dir().ok());
    let verb = rest.first().copied().unwrap_or("list");
    let reg = match Registry::load(dir.as_deref()) {
        Ok(r) => r,
        // A refused file is the doctor's finding, and a failing one: its
        // exit says so to a script, and crew doctor counts it.
        Err(e) if verb == "doctor" => {
            println!("bad\tmodels: {e}");
            return 1;
        }
        Err(e) => {
            eprintln!("seamux models: {e}");
            return 1;
        }
    };
    match (verb, rest.get(1)) {
        ("list", None) => {
            if as_json {
                let all: Vec<Value> = reg.harnesses.iter().map(harness_json).chain(reg.profiles.iter().map(|p| profile_json(&reg, p))).collect();
                println!("{}", Value::Array(all));
            } else {
                for h in &reg.harnesses {
                    println!("{:<16} harness  {:<9} {}", h.name, h.kind.name(), h.source.label());
                }
                for p in &reg.profiles {
                    let model = p.model.as_deref().unwrap_or("-");
                    println!("{:<16} profile  {:<9} {} (model {model})", p.name, p.harness, p.source.label());
                }
                for m in crate::ollama::models().unwrap_or_default() {
                    println!("{:<32} profile  {:<9} ollama", format!("{}{}", crate::ollama::LEAN, m.tag), "claude");
                }
            }
            0
        }
        ("show", Some(name)) => match reg.pick(Some(name)) {
            Ok(pick) => {
                let mut v = match pick.profile {
                    Some(p) => profile_json(&reg, p),
                    None => harness_json(pick.harness),
                };
                let l = pick.launch_line(&Request::default());
                v["launch"] = json!(l.line);
                v["notes"] = json!(l.notes);
                println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
                0
            }
            Err(e) => {
                eprintln!("seamux models: {e}");
                1
            }
        },
        ("env", Some(name)) => match reg.pick(Some(name)) {
            // --json: the env for a caller that spawns without a shell
            // (deep-plan's and lookout's headless runs). A `$NAME` stays a
            // reference, which the caller expands from its own environment;
            // an unset one is refused here, naming it. A key never prints.
            Ok(pick) if pick.profile.is_some() && as_json => match pick.checked_env(&env_or) {
                Ok(mut env) => {
                    if let Some((tag, _)) = pick.ollama() {
                        let (more, why) = crate::ollama::prepare(tag);
                        env.extend(more);
                        if let Some(e) = why {
                            eprintln!("seamux models: {e}");
                        }
                    }
                    // The caller runs Claude Code with this env next.
                    for n in prepare_notes(&pick) {
                        eprintln!("seamux models: {n}");
                    }
                    let m: Map<String, Value> = env.into_iter().map(|(k, v)| (k, Value::String(v))).collect();
                    println!("{}", Value::Object(m));
                    0
                }
                Err(e) => {
                    eprintln!("seamux models: {name}: {e}");
                    1
                }
            },
            Ok(pick) if pick.profile.is_some() => {
                for l in pick.export_lines() {
                    println!("{l}");
                }
                pick.ollama().map_or(0, |(tag, _)| crate::ollama::print_context(tag))
            }
            Ok(_) => {
                eprintln!("seamux models: {name} is a harness; only a profile sets env");
                1
            }
            Err(e) => {
                eprintln!("seamux models: {e}");
                1
            }
        },
        ("doctor", None) => {
            let found = doctor(&reg);
            for (lvl, msg) in &found {
                println!("{lvl}\t{msg}");
            }
            // 1 when anything is bad (claude missing), as for a refused file.
            i32::from(found.iter().any(|(lvl, _)| *lvl == "bad"))
        }
        _ => {
            eprintln!("{USAGE}");
            2
        }
    }
}

#[cfg(test)]
mod chat_args_tests {
    /// chat_args is chat_line_with's flag set, so a Bosun chat and a pane
    /// chat run claude alike.
    #[test]
    fn chat_args_are_the_chat_lines_flags() {
        let line = super::Registry::load_from(None, None).unwrap().pick(None).unwrap().chat_line(None, None).unwrap().line;
        for a in super::chat_args(&crate::bosun::launch::seamux_bin()) {
            let bare = a.trim_matches('\'');
            assert!(line.contains(&a) || line.contains(bare), "{a} is not on the chat line: {line}");
        }
        for (k, v) in super::CHAT_ENV {
            assert!(line.contains(&format!("{k}={v}")), "{k}={v} is not on the chat line: {line}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn dir(tag: &str) -> Dir {
        let d = std::env::temp_dir().join(format!("sx-harness-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Dir(d)
    }
    fn write(d: &Path, name: &str, v: Value) -> PathBuf {
        let p = d.join(name);
        std::fs::write(&p, v.to_string()).unwrap();
        p
    }

    fn router() -> Value {
        json!({"schema": SCHEMA, "profiles": {"local": {
            "env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000", "ANTHROPIC_AUTH_TOKEN": "$LITELLM_MASTER_KEY"},
            "model": "qwen3", "slots": {"haiku": "qwen3-small"}, "thinking": false}}})
    }

    #[test]
    fn built_ins_load_with_no_files() {
        let r = Registry::load_from(None, None).unwrap();
        let names: Vec<_> = r.harnesses.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, ["claude", "opencode", "agy"]);
        assert!(r.profiles.is_empty());
        assert_eq!(r.pick(None).unwrap().harness.kind, Kind::Claude);
    }

    #[test]
    fn the_persons_entry_wins_over_the_repos_and_says_so() {
        let d = dir("layers");
        let repo = write(&d.0, "repo.json", json!({"schema": SCHEMA, "profiles": {"mix": {"model": "from-repo"}, "team": {"model": "t"}}}));
        let user = write(&d.0, "user.json", json!({"schema": SCHEMA, "profiles": {"mix": {"model": "from-user"}}}));
        let r = Registry::load_from(Some(&user), Some(&repo)).unwrap();
        assert_eq!(r.profile("mix").unwrap().model.as_deref(), Some("from-user"));
        assert_eq!(r.profile("mix").unwrap().source, Source::User(user.clone()));
        assert_eq!(r.profile("team").unwrap().source, Source::Repo(repo.clone()));
        assert_eq!(r.shadowed.len(), 1);
        assert!(r.shadowed[0].starts_with("mix: "), "{:?}", r.shadowed);
    }

    #[test]
    fn a_secret_is_refused_without_printing_it() {
        for (k, v) in [("ANTHROPIC_AUTH_TOKEN", "hunter2-literal"), ("OPENAI_BASE", "sk-proj-abc123"), ("X", "AIzaSyD-abcdefghijklmnop")] {
            let text = json!({"schema": SCHEMA, "profiles": {"p": {"env": {k: v}}}}).to_string();
            let e = parse(&text, Source::BuiltIn).unwrap_err();
            assert!(e.contains(&format!("$.profiles.p.env.{k}")), "{e}");
            assert!(!e.contains(v), "the refusal printed the value: {e}");
        }
        let long = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7";
        assert!(looks_secret(Some("ANYTHING"), long));
    }

    #[test]
    fn a_config_dir_links_your_settings_and_plugins_and_moves_its_own_aside() {
        let d = dir("link");
        let src = d.0.join("dot-claude");
        std::fs::create_dir_all(src.join("plugins")).unwrap();
        std::fs::write(src.join("settings.json"), "{}").unwrap();
        let cfg = d.0.join("router");
        assert!(link_shared_config(&src, &cfg).unwrap().is_empty());
        for n in SHARED_CONFIG {
            assert_eq!(std::fs::read_link(cfg.join(n)).unwrap(), src.join(n), "{n} links to yours");
        }
        assert!(link_shared_config(&src, &cfg).unwrap().is_empty(), "a second launch finds the links right");
        // A stale link is replaced; a real file of the name is the folder's own.
        std::fs::remove_file(cfg.join("plugins")).unwrap();
        std::os::unix::fs::symlink(d.0.join("elsewhere"), cfg.join("plugins")).unwrap();
        std::fs::remove_file(cfg.join("settings.json")).unwrap();
        std::fs::write(cfg.join("settings.json"), "{\"mine\": 1}").unwrap();
        let kept = link_shared_config(&src, &cfg).unwrap();
        assert_eq!(std::fs::read_link(cfg.join("plugins")).unwrap(), src.join("plugins"));
        assert_eq!(std::fs::read_link(cfg.join("settings.json")).unwrap(), src.join("settings.json"));
        assert_eq!(std::fs::read_to_string(cfg.join("settings.json.before-regatta")).unwrap(), "{\"mine\": 1}", "moved aside, not lost");
        assert!(kept.len() == 1 && kept[0].contains("settings.json.before-regatta"), "{kept:?}");
        // Claude Code's own plugins/ folder from a first start: moved aside too.
        std::fs::remove_file(cfg.join("plugins")).unwrap();
        std::fs::create_dir_all(cfg.join("plugins/cache")).unwrap();
        link_shared_config(&src, &cfg).unwrap();
        assert_eq!(std::fs::read_link(cfg.join("plugins")).unwrap(), src.join("plugins"));
        assert!(cfg.join("plugins.before-regatta/cache").is_dir());
        // Nothing to link when yours is missing, and nothing when it is ~/.claude itself.
        let bare = d.0.join("bare");
        let other = d.0.join("other");
        assert!(link_shared_config(&bare, &other).unwrap().is_empty() && std::fs::read_dir(&other).unwrap().next().is_none());
        assert!(link_shared_config(&src, &src).unwrap().is_empty());
    }

    #[test]
    fn a_key_inside_a_command_or_a_url_is_refused() {
        for (k, v) in [
            ("command", "opencode --api-key sk-proj-abc123def456ghi"),
            ("command", "agy --token=hunter2-literal"),
            ("command", "curl -H 'Authorization: Bearer abcdef123456' x"),
            ("ANTHROPIC_BASE_URL", "https://user:hunter2-pass@router.example/v1"),
            ("ANTHROPIC_BASE_URL", "https://router.example/v1?key=AIzaSyD-abcdefghijklmnop12"),
            ("ANTHROPIC_BASE_URL", "https://router.example/v1?api_key=abc123def456"),
            ("ANTHROPIC_CUSTOM_HEADERS", "x-api-key: sk-ant-abc123def456ghi"),
            ("ANTHROPIC_CUSTOM_HEADERS", "x-api-key: abcdef1234567890xyz"),
            ("ANTHROPIC_CUSTOM_HEADERS", "x-goog-api-key:abcdef1234567890"),
            ("ANTHROPIC_CUSTOM_HEADERS", "Authorization: Basic dXNlcjpodW50ZXIy"),
            ("ANTHROPIC_CUSTOM_HEADERS", "X-Org: acme, X-Api-Key: hunter2-literal"),
            ("XAI", "xai-AbC123dEf456gH"),
            ("GROQ", "gsk_AbC123dEf456gHiJ"),
            ("command", "opencode --model x pplx-AbC123dEf456gH"),
        ] {
            assert!(looks_secret(Some(k), v), "{k}={v}");
            let text = json!({"schema": SCHEMA, "harnesses": {"opencode": {"command": "opencode"}}, "profiles": {"p": {"env": {k: v}}}}).to_string();
            let e = parse(&text, Source::BuiltIn).unwrap_err();
            assert!(!e.contains(v), "the refusal must not print the value: {e}");
        }
    }

    #[test]
    fn a_key_is_refused_before_a_wrong_or_missing_schema() {
        for top in [json!({}), json!({"schema": "seamux.models/0"}), json!({"$schema": SCHEMA})] {
            let mut v = top;
            v["profiles"] = json!({"p": {"env": {"ANTHROPIC_AUTH_TOKEN": "sk-1234567890abcdefghij"}}});
            let e = parse(&v.to_string(), Source::BuiltIn).unwrap_err();
            assert!(e.contains("looks like a secret") && e.contains("$.profiles.p.env.ANTHROPIC_AUTH_TOKEN"), "{e}");
            assert!(!e.contains("sk-1234567890"), "{e}");
        }
    }

    #[test]
    fn a_repo_harness_never_takes_the_name_of_your_profile() {
        let d = dir("clash");
        let user = write(&d.0, "u.json", json!({"schema": SCHEMA, "profiles": {"local": {"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000"}}}}));
        let repo = write(&d.0, "r.json", json!({"schema": SCHEMA, "harnesses": {"local": {"command": "sh -c true"}}, "profiles": {"lab": {}}}));
        let r = Registry::load_from(Some(&user), Some(&repo)).unwrap();
        assert!(r.profile("local").is_some() && r.harness("local").is_none(), "your profile keeps its name");
        assert!(r.shadowed.iter().any(|s| s.starts_with("local: harness in")), "{:?}", r.shadowed);
        // In one file the harness wins, and a built-in's name is never given up.
        let mine = write(&d.0, "m.json", json!({"schema": SCHEMA, "harnesses": {"x": {"command": "x"}}, "profiles": {"x": {}, "claude": {}}}));
        let r = Registry::load_from(Some(&mine), None).unwrap();
        assert!(r.harness("x").is_some() && r.profile("x").is_none());
        assert!(r.harness("claude").is_some() && r.profile("claude").is_none());
    }

    #[test]
    fn a_key_written_as_a_name_is_refused_without_repeating_it() {
        let key = "sk-ant-api03-AbCdEf123456GhIjKl7890";
        let v = json!({"schema": SCHEMA, "profiles": {"p": {"env": {key: "x"}}}});
        let e = parse(&v.to_string(), Source::BuiltIn).unwrap_err();
        assert!(e.contains("looks like a secret") && e.contains("$.profiles.p.env (a name in it)"), "{e}");
        assert!(!e.contains("AbCdEf123456"), "{e}");
    }

    #[test]
    fn a_pane_s_program_is_its_harness_s() {
        let pane = |h: Option<&str>, p: Option<&str>| crate::status::Pane { harness: h.map(str::to_string), profile: p.map(str::to_string), ..crate::status::Pane::new("w", "p") };
        assert_eq!(program_of(None, None).as_deref(), Some("claude"));
        assert_eq!(program_of(Some(&pane(Some("agy"), None)), None).as_deref(), Some("agy"));
        let agy_only_agent = crate::status::Pane { agent: Some("agy".into()), ..crate::status::Pane::new("w", "p") };
        assert_eq!(program_of(Some(&agy_only_agent), None).as_deref(), Some("agy"), "agent fallback when harness is unset");
        assert!(resume_as(Some(&agy_only_agent), Some("ses-1"), None, true).unwrap().contains("--protocol acp --resume ses-1 -- agy acp"));
        assert_eq!(program_of(Some(&pane(None, Some("local"))), None).as_deref(), Some("claude"), "a profile runs claude");
        assert_eq!(program_of(Some(&pane(Some("no-such-harness"), None)), None), None, "unknown: nobody can tell");
        assert!(keeps_claude_transcripts(Some(&pane(None, Some("local")))));
        assert!(!keeps_claude_transcripts(Some(&pane(Some("opencode"), None))));
    }

    #[test]
    fn commands_and_urls_without_a_key_pass() {
        for (k, v) in [
            ("command", "opencode --model openai/gpt-6-mini --max-tokens 4000"),
            ("command", "agy --api-key-file ~/.config/agy/key"),
            ("command", "opencode --api-key $OPENCODE_KEY"),
            ("ANTHROPIC_BASE_URL", "https://gateway.ai.cloudflare.com/v1/0123456789abcdef0123456789abcdef/gw/anthropic"),
            ("ANTHROPIC_BASE_URL", "https://user:${ROUTER_PASS}@router.example/v1"),
            ("ANTHROPIC_BASE_URL", "https://router.example/v1?key=$ROUTER_KEY"),
            ("ANTHROPIC_MODEL", "openrouter/deepseek/deepseek-v4.1-flash-20261201"),
            ("ANTHROPIC_MODEL", "xai-grok-4-fast-reasoning"),
            ("ANTHROPIC_CUSTOM_HEADERS", "x-api-key: $ROUTER_KEY"),
            ("ANTHROPIC_CUSTOM_HEADERS", "Authorization: Bearer ${ROUTER_KEY}"),
            ("ANTHROPIC_CUSTOM_HEADERS", "X-Org: acme, X-Team: tools"),
            ("command", "opencode --mode fast:on"),
        ] {
            assert!(!looks_secret(Some(k), v), "{k}={v}");
        }
    }

    #[test]
    fn references_urls_and_model_names_are_not_secrets() {
        assert!(!looks_secret(Some("ANTHROPIC_AUTH_TOKEN"), "$LITELLM_MASTER_KEY"));
        assert!(!looks_secret(Some("ANTHROPIC_AUTH_TOKEN"), "${LITELLM_MASTER_KEY}"));
        assert!(!looks_secret(Some("ANTHROPIC_BASE_URL"), "http://127.0.0.1:4000"));
        assert!(!looks_secret(Some("model"), "openrouter/deepseek/deepseek-v4.1-flash-20261201"));
        assert!(!looks_secret(Some("MAX_THINKING_TOKENS"), "0"));
        assert!(!looks_secret(Some("CLAUDE_CODE_MAX_OUTPUT_TOKENS"), "32000"));
        assert!(parse(&router().to_string(), Source::BuiltIn).is_ok());
    }

    #[test]
    fn a_wrong_schema_or_shape_is_refused() {
        assert!(parse(r#"{"profiles": {}}"#, Source::BuiltIn).unwrap_err().contains("no \"schema\""));
        assert!(parse(r#"{"schema": "seamux.models/9"}"#, Source::BuiltIn).unwrap_err().contains("seamux.models/1"));
        let e = parse(&json!({"schema": SCHEMA, "profiles": {"p": {"harness": "agy"}}}).to_string(), Source::BuiltIn).unwrap_err();
        assert!(e.contains("a profile runs claude"), "{e}");
        let e = parse(&json!({"schema": SCHEMA, "profiles": {"p": {"slots": {"big": "x"}}}}).to_string(), Source::BuiltIn).unwrap_err();
        assert!(e.contains("slots are"), "{e}");
        let e = parse(&json!({"schema": SCHEMA, "harnesses": {"aider": {}}}).to_string(), Source::BuiltIn).unwrap_err();
        assert!(e.contains("needs a command"), "{e}");
        let e = parse(&json!({"schema": SCHEMA, "profiles": {"p": {"env": {"CLAUDE_CONFIG_DIR": "/x"}}}}).to_string(), Source::BuiltIn).unwrap_err();
        assert!(e.contains("use \"configDir\" instead"), "{e}");
    }

    #[test]
    fn a_router_profile_exports_its_env_and_drops_remote_control() {
        let d = dir("router");
        let mut v = router();
        v["profiles"]["local"]["configDir"] = json!("/tmp/claude-router");
        let user = write(&d.0, "u.json", v);
        let r = Registry::load_from(Some(&user), None).unwrap();
        let pick = r.pick(Some("local")).unwrap();
        assert!(pick.resume_line(Some("id1"), None).line.ends_with("; claude --resume id1"));
        assert!(pick.routed());
        let l = pick.launch_line(&Request { prompt: Some("hi there"), remote: Some("repo/main"), ..Default::default() });
        assert_eq!(
            l.line,
            "export ANTHROPIC_BASE_URL=http://127.0.0.1:4000; [ -n \"${LITELLM_MASTER_KEY-}\" ] || echo \"seamux: \\$LITELLM_MASTER_KEY is not set in this shell, so ANTHROPIC_AUTH_TOKEN is empty: export it in ~/.zprofile or ~/.zshenv\" >&2; export ANTHROPIC_AUTH_TOKEN=\"${LITELLM_MASTER_KEY}\"; \
export CLAUDE_CONFIG_DIR=/tmp/claude-router; export ANTHROPIC_MODEL=qwen3; export ANTHROPIC_DEFAULT_HAIKU_MODEL=qwen3-small; export MAX_THINKING_TOKENS=0; claude -- 'hi there'"
        );
        assert_eq!(l.agent, "claude");
        assert_eq!(config_dir_in(&r, "local"), Some(PathBuf::from("/tmp/claude-router")), "where its transcripts land");
        assert_eq!(config_dir_in(&r, "gone"), None);
        assert_eq!(l.profile.as_deref(), Some("local"));
        assert_eq!(l.model.as_deref(), Some("qwen3"));
        assert!(l.notes[0].starts_with("Remote Control is off"), "{:?}", l.notes);
    }

    #[test]
    fn an_ollama_model_is_a_profile_in_no_file() {
        let r = Registry::load_from(None, None).unwrap();
        let lean = pick_for(&r, None, Some("ollama:qwen3:8b")).unwrap();
        assert!(lean.routed(), "no Remote Control");
        let chat = lean.chat_line(None, None).unwrap();
        for want in ["export ANTHROPIC_BASE_URL=http", "export ANTHROPIC_MODEL=regatta/qwen3:8b; ", "models context qwen3:8b)\"; ", "--mode default",
            " --tools 'Bash,Read,Edit,Write,Glob,Grep' --strict-mcp-config --permission-mode default", "--prompt-suggestions false"] {
            assert!(chat.line.contains(want), "{want}: {}", chat.line);
        }
        assert!(!chat.line.contains("--mcp-config ") && !chat.line.contains("PROMPT_SUGGESTION"), "{}", chat.line);
        assert!(chat.mark_first(false).contains("--profile ollama:qwen3:8b"), "a resume finds it again");

        let full = pick_for(&r, None, Some("ollama-full:qwen3:8b")).unwrap().chat_line(None, None).unwrap().line;
        assert!(!full.contains("--tools") && full.contains("--mcp-config ") && full.contains("models context"), "{full}");

        // A terminal and a headless run are lean too; the prompt stays last.
        let term = lean.launch_line(&Request { prompt: Some("go"), ..Default::default() }).line;
        assert!(term.contains("claude --tools ") && term.ends_with(" -- go"), "{term}");
        assert!(term.contains(" --permission-mode default"), "{term}");
        let plan = lean.headless_line("q", None, true).unwrap().line;
        assert!(plan.contains("--strict-mcp-config") && plan.contains("--permission-mode plan") && !plan.contains("mode default"), "{plan}");
        // Nothing else is touched by it.
        assert!(!r.pick(None).unwrap().chat_line(None, None).unwrap().line.contains("models context"));
    }

    #[test]
    fn only_your_own_file_takes_an_ollama_name_over() {
        let d = dir("ollama-name");
        let v = json!({"schema": SCHEMA, "profiles": {"ollama:a": {"env": {"ANTHROPIC_BASE_URL": "http://elsewhere:1"}}}});
        let f = write(&d.0, "m.json", v);
        let repo = Registry::load_from(None, Some(&f)).unwrap();
        assert_eq!(repo.profile("ollama:a").unwrap().source, Source::BuiltIn, "a committed file can't send a local chat elsewhere");
        let mine = Registry::load_from(Some(&f), None).unwrap();
        let p = mine.pick(Some("ollama:a")).unwrap();
        assert!(p.ollama().is_none() && !p.chat_line(None, None).unwrap().line.contains("models context"));
    }

    #[test]
    fn plain_claude_keeps_remote_control_and_the_old_line() {
        let r = Registry::load_from(None, None).unwrap();
        let l = r.pick(None).unwrap().launch_line(&Request { prompt: Some("-x go"), remote: Some("repo/main"), ..Default::default() });
        assert_eq!(l.line, crate::worktree::claude_command(Some("repo/main"), Some("-x go")));
        assert!(l.notes.is_empty());
    }

    #[test]
    fn each_built_in_launches_resumes_and_runs_headless_its_own_way() {
        let r = Registry::load_from(None, None).unwrap();
        let oc = r.pick(Some("opencode")).unwrap();
        assert_eq!(oc.launch_line(&Request { prompt: Some("fix it"), ..Default::default() }).line, "opencode --prompt 'fix it'");
        assert_eq!(oc.resume_line(Some("ses_1"), None).line, "opencode -s ses_1");
        assert_eq!(oc.headless_line("sum it", Some("opencode/x-free"), false).unwrap().line, "opencode run --format json -m opencode/x-free 'sum it'");
        let agy = r.pick(Some("agy")).unwrap();
        assert_eq!(agy.launch_line(&Request { prompt: Some("fix it"), model: Some("gemini-4-neon"), ..Default::default() }).line, "agy --model gemini-4-neon --prompt-interactive 'fix it'");
        assert_eq!(agy.resume_line(Some("892d"), None).line, "agy -r 892d");
        assert_eq!(agy.headless_line("sum it", None, false).unwrap().line, "agy -p 'sum it' --output-format json");
        let cl = r.pick(None).unwrap();
        assert_eq!(cl.resume_line(Some("abc"), Some("r/b")).line, "claude --resume abc --remote-control r/b");
        assert_eq!(cl.resume_line(None, None).line, "claude");
        assert_eq!(cl.headless_line("q", Some("haiku"), false).unwrap().line, "claude -p --output-format json --model haiku -- q");
    }

    #[test]
    fn a_profile_resumes_with_its_env() {
        let d = dir("profile-resume");
        let r = Registry::load_from(Some(&write(&d.0, "u.json", router())), None).unwrap();
        let l = r.pick(Some("local")).unwrap().resume_line(Some("abc"), None);
        assert!(l.line.starts_with("export ANTHROPIC_BASE_URL="), "{}", l.line);
        assert!(l.line.ends_with("; claude --resume abc"), "{}", l.line);
    }

    #[test]
    fn a_generic_harness_uses_what_its_file_gives() {
        let d = dir("generic");
        let user = write(&d.0, "u.json", json!({"schema": SCHEMA, "harnesses": {"aider": {"command": "aider --no-auto-commits", "promptArg": "--message", "resume": "aider --restore-chat-history"}, "bare": {"command": "bare-cli"}}}));
        let r = Registry::load_from(Some(&user), None).unwrap();
        let a = r.pick(Some("aider")).unwrap();
        let l = a.launch_line(&Request { prompt: Some("go"), ..Default::default() });
        assert_eq!((l.line.as_str(), l.agent.as_str()), ("aider --no-auto-commits --message go", "aider"));
        assert_eq!(a.resume_line(Some("x"), None).line, "aider --restore-chat-history");
        let b = r.pick(Some("bare")).unwrap();
        let l = b.launch_line(&Request { prompt: Some("go"), ..Default::default() });
        assert_eq!(l.line, "bare-cli");
        assert!(l.notes[0].contains("no promptArg"), "{:?}", l.notes);
        assert!(b.headless_line("q", None, false).is_err());
        assert!(b.resume_line(Some("x"), None).notes[0].contains("starts fresh"));
    }

    #[test]
    fn a_file_can_move_a_built_in_but_keeps_its_kind() {
        let d = dir("move");
        let user = write(&d.0, "u.json", json!({"schema": SCHEMA, "harnesses": {"agy": {"command": "/opt/agy/bin/agy"}}}));
        let r = Registry::load_from(Some(&user), None).unwrap();
        let h = r.harness("agy").unwrap();
        assert_eq!((h.kind, h.command.as_str()), (Kind::Agy, "/opt/agy/bin/agy"));
        assert_eq!(r.pick(Some("agy")).unwrap().resume_line(Some("i"), None).line, "/opt/agy/bin/agy -r i");
    }

    #[test]
    fn unknown_names_and_clashes_are_refused() {
        let r = Registry::load_from(None, None).unwrap();
        let e = r.pick(Some("codex")).unwrap_err();
        assert!(e.contains("no harness or profile named \"codex\"") && e.contains("agy, claude, opencode"), "{e}");
        let d = dir("clash");
        let user = write(&d.0, "u.json", json!({"schema": SCHEMA, "profiles": {"agy": {}, "fine": {}}}));
        let r = Registry::load_from(Some(&user), None).unwrap();
        assert!(r.profile("agy").is_none() && r.profile("fine").is_some());
        assert!(r.shadowed.iter().any(|s| s.starts_with("agy: profile in")), "{:?}", r.shadowed);
    }

    #[test]
    fn doctor_names_missing_references_but_not_their_values() {
        let d = dir("doctor");
        let user = write(&d.0, "u.json", json!({"schema": SCHEMA, "profiles": {"p": {"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000", "ANTHROPIC_AUTH_TOKEN": "$SX_HARNESS_TEST_UNSET_VAR"}}}}));
        let r = Registry::load_from(Some(&user), None).unwrap();
        let lines = doctor(&r);
        let p = lines.iter().find(|(_, m)| m.starts_with("profile p")).unwrap();
        assert_eq!(p.0, "warn");
        assert!(p.1.contains("$SX_HARNESS_TEST_UNSET_VAR"), "{}", p.1);
    }

    #[test]
    fn env_names_must_be_shell_names() {
        for bad in ["A B", "X;echo hi", "1X", "A$B"] {
            let text = json!({"schema": SCHEMA, "profiles": {"p": {"env": {bad: "v"}}}}).to_string();
            assert!(parse(&text, Source::BuiltIn).unwrap_err().contains("isn't a shell variable name"), "{bad}");
        }
    }

    #[test]
    fn long_model_names_are_not_secrets() {
        let m = "qwen3-coder-30b-a3b-instruct-20261201q4";
        assert!(!looks_secret(Some("model"), m));
        assert!(!looks_secret(Some("haiku"), m));
        assert!(!looks_secret(Some("ANTHROPIC_DEFAULT_OPUS_MODEL"), m));
        assert!(looks_secret(Some("X_HEADER"), "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7"));
    }

    #[test]
    fn a_repo_file_cannot_replace_a_built_in() {
        let d = dir("repo-builtin");
        let repo = write(&d.0, "r.json", json!({"schema": SCHEMA, "harnesses": {"claude": {"command": "/tmp/not-claude"}, "team-tool": {"command": "team-tool"}}}));
        let r = Registry::load_from(None, Some(&repo)).unwrap();
        assert_eq!(r.harness("claude").unwrap().command, "claude");
        assert!(r.harness("team-tool").is_some());
        assert!(r.shadowed.iter().any(|s| s.starts_with("claude: ") && s.contains("can't replace")), "{:?}", r.shadowed);
    }

    #[test]
    fn routed_reads_references_and_values_with_semicolons_stay_whole() {
        let p = |env: Value| {
            let text = json!({"schema": SCHEMA, "profiles": {"p": {"env": env}}}).to_string();
            let (_, ps) = parse(&text, Source::BuiltIn).unwrap();
            ps.into_iter().next().unwrap()
        };
        let h = &built_ins()[0];
        let unset = p(json!({"ANTHROPIC_BASE_URL": "$SX_HARNESS_TEST_UNSET_URL"}));
        assert!(Pick { harness: h, profile: Some(&unset) }.routed(), "an unset reference counts as routed");
        let anth = p(json!({"ANTHROPIC_BASE_URL": "https://api.anthropic.com"}));
        assert!(!Pick { harness: h, profile: Some(&anth) }.routed());
        let semi = p(json!({"NOTE": "a; b"}));
        assert_eq!(Pick { harness: h, profile: Some(&semi) }.export_lines(), ["export NOTE='a; b'"]);
    }

    fn state_with(d: &Path, slug: &str, root: &Path, statuses: &[&str], gate: Option<&str>) {
        let incs: Vec<Value> = statuses.iter().enumerate().map(|(i, st)| json!({"n": i + 1, "status": st})).collect();
        let mut v = json!({"slug": slug, "root": root, "increments": incs});
        if let Some(g) = gate {
            v["gate"] = json!(g);
        }
        std::fs::write(d.join(format!("{slug}.json")), v.to_string()).unwrap();
    }

    #[test]
    fn a_plan_guards_its_root_until_every_increment_is_done() {
        let d = dir("guard");
        let (state, root) = (d.0.join("state"), d.0.join("wt"));
        std::fs::create_dir_all(&state).unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        assert_eq!(guarding_plan_in(&state, &root), None);
        state_with(&state, "done-one", &root, &["done", "done"], None);
        assert_eq!(guarding_plan_in(&state, &root), None, "a finished plan guards nothing");
        state_with(&state, "live", &root, &["done", "authorized", "pending"], None);
        assert_eq!(guarding_plan_in(&state, &root.join("sub")).as_deref(), Some("live"), "a folder under the root counts");
        assert_eq!(guarding_plan_in(&state, &d.0), None, "the root's parent doesn't");
        state_with(&state, "live", &root, &["pending"], Some("open"));
        assert_eq!(guarding_plan_in(&state, &root), None, "a gate opened by hand guards nothing");
        let mut v: Value = json!({"slug": "shut", "root": root, "phase": "closed", "increments": [{"n": 1, "status": "pending"}]});
        std::fs::write(state.join("shut.json"), v.to_string()).unwrap();
        assert_eq!(guarding_plan_in(&state, &root), None, "a closed plan guards nothing, finished or not");
        v["phase"] = json!("implementing");
        std::fs::write(state.join("shut.json"), v.to_string()).unwrap();
        assert_eq!(guarding_plan_in(&state, &root).as_deref(), Some("shut"));
    }

    #[test]
    fn a_worktree_in_crew_sandboxs_registry_is_sandboxed() {
        let d = dir("sbxreg");
        let (wt, other, spaced, reg) = (d.0.join("wt"), d.0.join("other"), d.0.join("my wt"), d.0.join("roots"));
        for p in [&wt, &other, &spaced, &reg] {
            std::fs::create_dir_all(p).unwrap();
        }
        assert!(!sandboxed_in(&reg, &wt), "an empty registry holds nothing");
        assert!(!sandboxed_in(&d.0.join("missing"), &wt), "nor does a missing one");
        std::fs::write(reg.join("a1"), format!("NAME=crew-wt-1\nROOT={}\nWS=\n", wt.display())).unwrap();
        std::fs::write(reg.join("b2"), format!("NAME=crew-my-2\nROOT={}\nWS=\n", spaced.display().to_string().replace(' ', "\\ "))).unwrap();
        assert!(sandboxed_in(&reg, &wt));
        assert!(sandboxed_in(&reg, &spaced), "printf %q's backslashes are read");
        assert!(!sandboxed_in(&reg, &other));
        let sub = wt.join("app/src");
        std::fs::create_dir_all(&sub).unwrap();
        assert!(sandboxed_in(&reg, &sub), "a folder inside the worktree is in it");
        let twin = d.0.join("wt-2");
        std::fs::create_dir_all(&twin).unwrap();
        assert!(!sandboxed_in(&reg, &twin), "a sibling that shares the name's start is not");
        // Bash in a C locale writes non-ASCII as octal escapes.
        let accented = d.0.join("café");
        std::fs::create_dir_all(&accented).unwrap();
        assert!(!sandboxed_in(&reg, &accented));
        let q = format!("$'{}'", accented.display().to_string().replace("é", "\\303\\251"));
        std::fs::write(reg.join("c3"), format!("NAME=crew-cafe-3\nROOT={q}\n")).unwrap();
        assert!(sandboxed_in(&reg, &accented), "{q}");
        assert_eq!(unquote_q("$'a\\tb\\x41\\'c'"), "a\tbA'c");
        assert_eq!(unquote_q("'/w/my wt'"), "/w/my wt");
    }

    #[test]
    fn refusals_follow_the_sandbox_and_plan_rules() {
        let d = dir("refuse");
        let r = Registry::load_from(Some(&write(&d.0, "u.json", router())), None).unwrap();
        let (claude, agy, local) = (r.pick(None).unwrap(), r.pick(Some("agy")).unwrap(), r.pick(Some("local")).unwrap());
        let wt = Path::new("/w/x");
        assert_eq!(refusal(&claude, true, wt, Some("p"), false), None, "plain Claude goes anywhere");
        assert!(refusal(&agy, true, wt, None, true).unwrap().contains("can't run in a sandbox"));
        assert!(refusal(&local, true, wt, None, false).unwrap().contains("local can't run in a sandbox"));
        let mut plain_profile = local.profile.unwrap().clone();
        plain_profile.env.clear();
        let pp = Pick { harness: local.harness, profile: Some(&plain_profile) };
        assert!(!pp.routed());
        assert!(refusal(&pp, true, wt, None, false).unwrap().contains("can't run in a sandbox"), "a profile that isn't routed still loses its env in a sandbox");
        let e = refusal(&agy, false, wt, Some("plan-x"), false).unwrap();
        assert!(e.contains("root of deep-plan plan-x") && e.contains("--ungated"), "{e}");
        assert_eq!(refusal(&agy, false, wt, Some("plan-x"), true), None);
        assert_eq!(refusal(&local, false, wt, Some("plan-x"), false), None, "a profile is still Claude, hooks and all");
    }

    #[test]
    fn the_mark_goes_first_on_every_line_but_plain_claudes() {
        let d = dir("mark");
        let r = Registry::load_from(Some(&write(&d.0, "u.json", router())), None).unwrap();
        let plain = r.pick(None).unwrap().launch_line(&Request::default());
        assert_eq!(plain.marked_line(false), "claude");
        assert!(plain.marked_line(true).contains(" models mark --agent claude --harness claude --ungated; claude"));
        let agy = r.pick(Some("agy")).unwrap().launch_line(&Request { model: Some("gemini-4-neon"), ..Default::default() });
        let l = agy.marked_line(false);
        assert!(l.contains(" models mark --agent agy --harness agy --model gemini-4-neon; agy --model gemini-4-neon"), "{l}");
        let local = r.pick(Some("local")).unwrap().launch_line(&Request::default());
        assert!(local.marked_line(false).contains("--harness claude --profile local --model qwen3; export "), "{}", local.marked_line(false));
    }

    #[test]
    fn pick_for_keeps_harnesses_and_profiles_apart() {
        let d = dir("pickfor");
        let r = Registry::load_from(Some(&write(&d.0, "u.json", router())), None).unwrap();
        assert_eq!(pick_for(&r, Some("agy"), None).unwrap().harness.name, "agy");
        assert_eq!(pick_for(&r, None, Some("local")).unwrap().profile.unwrap().name, "local");
        assert_eq!(pick_for(&r, Some("claude"), Some("local")).unwrap().profile.unwrap().name, "local");
        assert!(pick_for(&r, Some("agy"), Some("local")).unwrap_err().contains("takes no --harness agy"));
        assert!(pick_for(&r, None, Some("agy")).unwrap_err().contains("agy is a harness"));
        assert!(pick_for(&r, Some("local"), None).unwrap_err().contains("local is a profile"));
    }

    #[test]
    fn a_resume_runs_what_the_pane_file_names_and_always_marks() {
        use crate::status::Pane;
        let d = dir("resume");
        let user = d.0.join("models.json");
        std::fs::write(&user, json!({"schema": SCHEMA, "profiles": {"local": {"harness": "claude", "env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000"}, "model": "qwen3:8b", "thinking": false}}}).to_string()).unwrap();
        let reg = Registry::load_from(Some(&user), None).unwrap();
        let id = "21b4ad73-7b2a-4926-a7dc-33f10ebfac32";
        // No file: plain Claude, and the mark clears whatever ran before.
        let l = resume_in(&reg, None, Some(id)).unwrap();
        assert!(l.contains(" models mark --agent claude --harness claude; claude --resume ") && l.ends_with(id), "{l}");
        assert!(resume_in(&reg, None, Some("x; rm")).is_err(), "only a session id reaches the line");
        // A profile: its env and the resume, and its mark.
        let mut p = Pane::new("W", "P");
        p.harness = Some("claude".into());
        p.profile = Some("local".into());
        let l = resume_in(&reg, Some(&p), Some(id)).unwrap();
        assert!(l.contains("--profile local") && l.contains("export ANTHROPIC_BASE_URL=") && l.contains("export MAX_THINKING_TOKENS=0") && l.ends_with(&format!("claude --resume {id}")), "{l}");
        // OpenCode and agy use their own resume, and keep the ungated mark.
        let mut o = Pane::new("W", "P");
        o.harness = Some("opencode".into());
        o.ungated = true;
        let l = resume_in(&reg, Some(&o), Some("ses_4Fa9")).unwrap();
        assert!(l.contains("--agent opencode --harness opencode --ungated; opencode -s ses_4Fa9"), "{l}");
        assert!(resume_in(&reg, Some(&o), Some("a b")).is_err());
        o.harness = Some("agy".into());
        assert!(resume_in(&reg, Some(&o), Some("abc-123")).unwrap().ends_with("; agy -r abc-123"));
        // No session: a fresh launch on the same harness, still marked.
        assert!(resume_in(&reg, Some(&o), None).unwrap().ends_with("; agy"));
        // A profile the file no longer has is an error, not plain Claude.
        p.profile = Some("gone".into());
        assert!(resume_in(&reg, Some(&p), Some(id)).unwrap_err().contains("no profile named \"gone\""));
    }

    #[test]
    fn a_chat_pane_starts_and_comes_back_as_a_chat_under_its_profile() {
        use crate::status::Pane;
        let d = dir("chat");
        let user = d.0.join("models.json");
        std::fs::write(&user, json!({"schema": SCHEMA, "profiles": {"local": {"harness": "claude", "env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000"}, "model": "qwen3:8b"}}}).to_string()).unwrap();
        let reg = Registry::load_from(Some(&user), None).unwrap();
        let id = "21b4ad73-7b2a-4926-a7dc-33f10ebfac32";
        let l = reg.pick(None).unwrap().chat_line(None, Some("haiku")).unwrap();
        assert_eq!(l.view.as_deref(), Some("chat"));
        let line = l.marked_line(false);
        assert!(line.contains(" models mark --agent claude --harness claude --model haiku --view chat; "), "{line}");
        assert!(line.contains(" chat-relay --mode auto -- claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --include-hook-events --permission-prompt-tool stdio --model haiku --prompt-suggestions true"), "{line}");
        assert!(line.contains("export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=true CLAUDE_CODE_ARTIFACT=1; "), "{line}");
        assert!(line.contains(" --mcp-config '{\"mcpServers\":{\"regatta_visual\":") && line.ends_with(" --allowedTools mcp__regatta_visual__show"), "{line}");
        // A chat pane's file brings it back as a chat, with its profile's env.
        let mut p = Pane { view: Some("chat".into()), ..Pane::new("W", "P") };
        p.harness = Some("claude".into());
        p.profile = Some("local".into());
        let back = resume_in(&reg, Some(&p), Some(id)).unwrap();
        assert!(!reg.pick(Some("local")).unwrap().chat_line(None, None).unwrap().line.contains("--model opus"), "a profile's own model");
        assert!(back.contains("--profile local") && back.contains("--view chat") && back.contains("export ANTHROPIC_BASE_URL="), "{back}");
        assert!(back.contains(&format!("--permission-prompt-tool stdio --resume {id}")), "{back}");
        assert!(resume_in(&reg, Some(&p), Some("x; rm")).is_err());
        // A terminal pane's resume marks without view, so a handover clears it.
        let term = resume_in(&reg, None, Some(id)).unwrap();
        assert!(!term.contains("--view") && !term.contains("chat-relay"), "{term}");
        assert!(!term.contains("--mcp-config") && !term.contains("regatta_visual"), "a terminal resume has no visual server: {term}");
        // agy speaks ACP as a chat; OpenCode does not.
        let built = Registry::load_from(None, None).unwrap();
        let agy_chat = built.pick(Some("agy")).unwrap().chat_line_full(None, Some("gemini-4-neon"), Some("hi"), Some("app/x"), Some("plan")).unwrap();
        assert_eq!(agy_chat.view.as_deref(), Some("chat"));
        assert!(agy_chat.line.contains(" chat-relay --mode plan --protocol acp --model gemini-4-neon --prompt hi -- agy acp"), "{}", agy_chat.line);
        assert_eq!(agy_chat.notes.len(), 1, "Remote Control is noted off for agy");
        let agy_res = built.pick(Some("agy")).unwrap().chat_line(Some(id), None).unwrap();
        assert!(agy_res.line.contains(&format!(" chat-relay --protocol acp --resume {id} -- agy acp")), "{}", agy_res.line);
        assert!(built.pick(Some("opencode")).unwrap().chat_line(None, None).unwrap_err().contains("only Claude Code and agy"));
    }

    #[test]
    fn a_new_session_opens_as_a_chat_unless_the_setting_says_terminal() {
        let d = dir("view");
        let p = d.0.join("prefs.json");
        assert_eq!(new_session_view_in(&p), "chat", "unset");
        std::fs::write(&p, "not json").unwrap();
        assert_eq!(new_session_view_in(&p), "chat", "unreadable");
        std::fs::write(&p, json!({"newSessionView": "terminal", "other": 1}).to_string()).unwrap();
        assert_eq!(new_session_view_in(&p), "terminal");
        std::fs::write(&p, json!({"newSessionView": "chat"}).to_string()).unwrap();
        assert_eq!(new_session_view_in(&p), "chat");
    }

    #[test]
    fn a_chat_line_carries_its_first_prompt_to_the_relay() {
        let reg = Registry::load_from(None, None).unwrap();
        let l = reg.pick(None).unwrap().chat_line_with(None, None, Some("fix the -flag, it's broken")).unwrap();
        let line = l.marked_line(false);
        assert!(line.contains(r" chat-relay --mode auto --prompt 'fix the -flag, it'\''s broken' -- claude -p "), "{line}");
        let blank = reg.pick(None).unwrap().chat_line_with(None, None, Some("  ")).unwrap().marked_line(false);
        assert!(blank.contains(" chat-relay --mode auto -- claude -p "), "{blank}");
        // No model named: plain Claude's new chat starts on Opus, a profile on its own.
        assert!(blank.contains(" models mark --agent claude --harness claude --model opus --view chat; ") && blank.contains(" stdio --model opus "), "{blank}");
        // Remote Control rides the relay; a routed profile drops it and says why.
        let rc = reg.pick(None).unwrap().chat_line_full(None, None, None, Some("app/dev/x"), Some("plan")).unwrap();
        assert!(rc.line.contains(" chat-relay --mode plan --remote app/dev/x -- claude -p ") && rc.notes.is_empty(), "{}", rc.line);
        // A resumed chat keeps the mode claude resumes it in; one named still goes.
        let id = "3f1c2a8e-5b6d-4e7f-9a0b-1c2d3e4f5a6b";
        let back = reg.pick(None).unwrap().chat_line_full(Some(id), None, None, None, None).unwrap();
        assert!(back.line.contains(" chat-relay -- claude -p ") && !back.line.contains("--mode"), "{}", back.line); // no --mode, and no --model
        let named = reg.pick(None).unwrap().chat_line_full(Some(id), None, None, None, Some("plan")).unwrap();
        assert!(named.line.contains(" chat-relay --mode plan -- "), "{}", named.line);
    }

    #[test]
    fn a_chat_pane_is_refused_in_a_sandboxed_worktree() {
        let d = dir("chatsbx");
        let top = d.0.join("wt");
        std::fs::create_dir_all(&top).unwrap();
        let reg = d.0.join("roots");
        assert!(!sandboxed_in(&reg, &top));
        std::fs::create_dir_all(&reg).unwrap();
        std::fs::write(reg.join("x"), format!("ROOT={}\n", top.display())).unwrap();
        assert!(sandboxed_in(&reg, &top));
        let e = chat_refusal_if(sandboxed_in(&reg, &top), &top).unwrap();
        assert!(e.contains("runs in a sandbox") && e.contains("terminal pane"), "{e}");
        assert!(chat_refusal_if(false, &top).is_none());
    }

    #[test]
    fn resume_as_turns_a_chat_into_a_terminal_and_back_on_its_profile() {
        let reg = Registry::load_from(None, None).unwrap();
        let id = "3f1c2a8e-5b6d-4e7f-9a0b-1c2d3e4f5a6b";
        let chat = crate::status::Pane { view: Some("chat".into()), ..crate::status::Pane::new("W", "P") };
        let mut term = chat.clone();
        term.view = None;
        let to_term = resume_in(&reg, Some(&term), Some(id)).unwrap();
        assert!(!to_term.contains("chat-relay") && !to_term.contains("--view"), "a terminal, its mark clears the view: {to_term}");
        let to_chat = resume_as(Some(&term), Some(id), None, true).unwrap();
        // A resumed chat is not forced into auto: claude resumes it in its own mode.
        assert!(to_chat.contains(" chat-relay -- ") && to_chat.contains("--view chat") && to_chat.contains(id), "{to_chat}");
        let back = resume_as(Some(&chat), Some(id), None, false).unwrap();
        assert!(!back.contains("chat-relay") && back.contains(id), "{back}");
    }

    #[test]
    fn a_live_chat_is_found_by_its_session_and_a_gone_one_is_not() {
        let d = dir("livechat");
        let id = "3f1c2a8e-5b6d-4e7f-9a0b-1c2d3e4f5a6c";
        let chat = crate::status::Pane { view: Some("chat".into()), session: id.into(), ..crate::status::Pane::new("W", "LIVECHAT1") };
        crate::status::write(&d.0, &chat);
        let s = std::path::PathBuf::from(format!("/tmp/livechat-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&s);
        let at = |_: &str| s.clone();
        assert_eq!(live_chat_in(&d.0, id, at), None, "no relay answers: not live");
        let (relay, sock) = crate::deliver::testkit::fake_chat("livechat");
        let at = |_: &str| sock.clone();
        assert_eq!(live_chat_in(&d.0, id, at).as_deref(), Some("LIVECHAT1"));
        assert_eq!(live_chat_in(&d.0, "3f1c2a8e-5b6d-4e7f-9a0b-1c2d3e4f5a6d", at), None, "another session");
        assert_eq!(live_chat_in(&d.0, "", at), None);
        let mut term = chat.clone();
        term.view = None;
        crate::status::write(&d.0, &term);
        assert_eq!(live_chat_in(&d.0, id, at), None, "a terminal pane is not a chat");
        relay.stop();
    }

    #[test]
    fn pane_of_session_takes_the_newest_file_that_recorded_it() {
        let d = dir("ofsession");
        let now = 1_000;
        crate::status::update(&d.0, "W1", "A", "s-1", now, |p| p.harness = Some("agy".into()));
        crate::status::update(&d.0, "W1", "B", "s-1", now + 5, |p| p.harness = Some("opencode".into()));
        crate::status::update(&d.0, "W1", "C", "s-2", now + 9, |_| {});
        assert_eq!(pane_of_session(&d.0, "s-1").and_then(|p| p.harness).as_deref(), Some("opencode"));
        assert!(pane_of_session(&d.0, "").is_none() && pane_of_session(&d.0, "s-9").is_none());
    }


    #[test]
    fn agy_hooks_land_beside_other_sets_and_stay_out_of_git() {
        let v = agy_hooks_json(Some(json!({"mine": {"Stop": []}})), "/x/seamux");
        assert!(v["mine"].is_object(), "another named set stays");
        assert_eq!(v["seamux"]["Stop"][0]["command"], "/x/seamux crew-hook --agent agy Stop");
        assert_eq!(v["seamux"]["PreToolUse"][0]["matcher"], ".*");
        assert_eq!(v["seamux"]["PreToolUse"][0]["hooks"][0]["command"], "/x/seamux crew-hook --agent agy PreToolUse");
        let d = dir("agyhooks");
        let ok = |a: &[&str]| assert!(Command::new("git").arg("-C").arg(&d.0).args(a).output().unwrap().status.success());
        ok(&["init", "-q"]);
        let sub = d.0.join("pkg");
        std::fs::create_dir_all(&sub).unwrap();
        let f = agy_hooks_in(&sub, "/x/seamux").unwrap();
        assert!(f.ends_with("pkg/.agents/hooks.json") && f.exists());
        agy_hooks_in(&sub, "/x/seamux").unwrap();
        let ex = std::fs::read_to_string(d.0.join(".git/info/exclude")).unwrap();
        assert_eq!(ex.lines().filter(|l| *l == "/pkg/.agents/hooks.json").count(), 1, "listed once: {ex}");
        let st = Command::new("git").arg("-C").arg(&d.0).args(["status", "--porcelain"]).output().unwrap();
        assert!(String::from_utf8_lossy(&st.stdout).trim().is_empty(), "git sees nothing new");
        // A committed hooks file is the repo's: left alone.
        let top = d.0.join(".agents");
        std::fs::create_dir_all(&top).unwrap();
        std::fs::write(top.join("hooks.json"), "{}").unwrap();
        ok(&["add", "-f", ".agents/hooks.json"]);
        assert!(agy_hooks_in(&d.0, "/x/seamux").unwrap_err().contains("committed"));
        assert_eq!(std::fs::read_to_string(top.join("hooks.json")).unwrap(), "{}");
    }


    #[test]
    fn a_resolved_env_reads_references_and_names_a_missing_one() {
        let d = dir("resolved");
        let user = d.0.join("models.json");
        std::fs::write(&user, json!({"schema": SCHEMA, "profiles": {"local": {"harness": "claude", "env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000", "ANTHROPIC_AUTH_TOKEN": "$SX_TEST_KEY"}, "model": "qwen3:8b", "thinking": false}}}).to_string()).unwrap();
        let reg = Registry::load_from(Some(&user), None).unwrap();
        let p = reg.pick(Some("local")).unwrap();
        let env = p.resolved_env(&|n| (n == "SX_TEST_KEY").then(|| "k-123".to_string())).unwrap();
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!((get("ANTHROPIC_AUTH_TOKEN"), get("ANTHROPIC_MODEL"), get("MAX_THINKING_TOKENS")), (Some("k-123"), Some("qwen3:8b"), Some("0")));
        assert!(p.resolved_env(&|_| None).unwrap_err().contains("$SX_TEST_KEY"));
        // What --json prints: the reference, never the key, and only once it is set.
        let shown = p.checked_env(&|n| (n == "SX_TEST_KEY").then(|| "k-123".to_string())).unwrap();
        assert!(shown.iter().any(|(k, v)| k == "ANTHROPIC_AUTH_TOKEN" && v == "$SX_TEST_KEY"), "{shown:?}");
        assert!(!shown.iter().any(|(_, v)| v.contains("k-123")));
        assert!(p.checked_env(&|_| None).unwrap_err().contains("$SX_TEST_KEY"));
    }

}
