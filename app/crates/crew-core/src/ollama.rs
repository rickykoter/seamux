//! Models an Ollama on this Mac holds, as Claude Code profiles nobody has to
//! write. Ollama answers the Anthropic Messages API itself, so a chat on
//! `ollama:qwen3:8b` is Claude Code with its base URL pointed there.
//!
//! The name carries everything a pane must remember, so every path that
//! resumes one by its profile works unchanged:
//! - `ollama:TAG` is lean: the core file and shell tools, no skills, MCP
//!   servers or auto-memory. A small context and a slow prompt read make the
//!   full setup costly on a local model. Hooks still run.
//! - `ollama-full:TAG` loads what a Claude chat loads.
//!
//! The session itself runs on `regatta/TAG`, an entry made in Ollama that
//! shares TAG's files and sets a context window. Ollama's own default can be
//! 4,096 tokens, less than Claude Code's first message, and the Messages API
//! has no field for it.

use crate::harness::{Profile, Source};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

pub const LEAN: &str = "ollama:";
pub const FULL: &str = "ollama-full:";

/// Set on every launch here: what tells the relay its chat is a local one.
pub const MARK: &str = "SEAMUX_OLLAMA";

/// The built-in tools a lean session keeps. With no Skill tool, Claude Code
/// leaves the skill list out of the prompt too; slash commands still work.
pub const LEAN_TOOLS: &str = "Bash,Read,Edit,Write,Glob,Grep";

/// The context window a local chat gets, when its model has that much: room
/// for the prompt and some work, at a memory cost a 32 GB Mac can carry.
const WINDOW: u64 = 32_768;

/// Where the entries this module makes live in Ollama's list.
const OURS: &str = "regatta/";

const QUICK: Duration = Duration::from_millis(1500);
const MAKE: Duration = Duration::from_secs(10);

/// An installed model that can call tools.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Model {
    pub tag: String,
    pub bytes: u64,
    /// The context a chat on it gets.
    pub window: u64,
    /// It takes more than half this Mac's memory while loaded.
    pub heavy: bool,
}

/// A profile name's model tag, and whether it is lean.
pub fn parse(name: &str) -> Option<(&str, bool)> {
    let (tag, lean) = match name.strip_prefix(LEAN) {
        Some(t) => (t, true),
        None => (name.strip_prefix(FULL)?, false),
    };
    let ok = !tag.is_empty() && !tag.starts_with('-') && tag.len() <= 200 && tag.chars().all(|c| c.is_ascii_alphanumeric() || "._-/:".contains(c));
    ok.then_some((tag, lean))
}

/// `name` with its model changed to `tag`, lean or full as it was.
pub fn renamed(name: &str, tag: &str) -> Option<String> {
    let (_, lean) = parse(name)?;
    let n = format!("{}{tag}", if lean { LEAN } else { FULL });
    parse(&n).is_some().then_some(n)
}

/// Where Ollama answers: OLLAMA_HOST as its own CLI reads it (a host, a
/// port, or a URL), else 127.0.0.1:11434.
pub fn base_url() -> String {
    url_of(&std::env::var("OLLAMA_HOST").unwrap_or_default())
}

fn url_of(host: &str) -> String {
    let h = host.trim().trim_end_matches('/');
    let (scheme, rest) = h.split_once("://").unwrap_or(("http", h));
    let (name, port) = match rest.rsplit_once(':') {
        Some((n, p)) if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => (n, p),
        _ => (rest, if h.contains("://") { if scheme == "https" { "443" } else { "80" } } else { "11434" }),
    };
    // 0.0.0.0 is where a server listens, not where a client calls.
    let name = if name.is_empty() || name == "0.0.0.0" { "127.0.0.1" } else { name };
    format!("{scheme}://{name}:{port}")
}

/// The profile a name stands for. Kept for the life of the process: one per
/// name asked for, and a registry hands profiles out by reference.
pub fn profile(name: &str) -> Option<&'static Profile> {
    static MADE: OnceLock<Mutex<HashMap<String, &'static Profile>>> = OnceLock::new();
    let (tag, lean) = parse(name)?;
    let mut made = MADE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    Some(*made.entry(name.to_string()).or_insert_with(|| Box::leak(Box::new(build(name, tag, lean, &base_url())))))
}

fn build(name: &str, tag: &str, lean: bool, base: &str) -> Profile {
    let mut env: Vec<(String, String)> = [
        ("ANTHROPIC_BASE_URL", base),
        // Required by Claude Code, ignored by Ollama.
        ("ANTHROPIC_AUTH_TOKEN", "ollama"),
        // A key your shell exports is not for this server.
        ("ANTHROPIC_API_KEY", ""),
        // Side requests would queue ahead of the chat's own on one GPU.
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
        (MARK, if lean { "lean" } else { "full" }),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    if lean {
        env.push(("CLAUDE_CODE_DISABLE_AUTO_MEMORY".into(), "1".into()));
    }
    let runs = ours(tag);
    let slots: BTreeMap<String, String> = ["opus", "sonnet", "haiku", "fable"].iter().map(|s| (s.to_string(), runs.clone())).collect();
    Profile { name: name.into(), harness: "claude".into(), env, config_dir: None, model: Some(runs), slots, thinking: false, source: Source::BuiltIn }
}

fn agent(t: Duration) -> ureq::Agent {
    // Never through a proxy: this is the person's own machine.
    ureq::Agent::config_builder().timeout_global(Some(t)).proxy(None).build().into()
}

fn get(base: &str, path: &str) -> Result<Value, String> {
    let mut r = agent(QUICK).get(format!("{base}{path}")).call().map_err(|e| e.to_string())?;
    serde_json::from_reader(r.body_mut().as_reader()).map_err(|e| e.to_string())
}

/// The installed models that can call tools, by name. Err when Ollama does
/// not answer.
pub fn models() -> Result<Vec<Model>, String> {
    models_at(&base_url())
}

fn models_at(base: &str) -> Result<Vec<Model>, String> {
    let v = get(base, "/api/tags").map_err(|e| format!("Ollama doesn't answer at {base} ({e}): open the Ollama app or run `ollama serve`"))?;
    for name in orphans(&v) {
        // Its model was removed: this entry would keep the files on disk.
        let _ = send(base, "DELETE", "/api/delete", &json!({"model": name}));
    }
    Ok(tool_models(&v, memory()))
}

/// This Mac's memory in bytes; 0 when it can't be read.
fn memory() -> u64 {
    static BYTES: OnceLock<u64> = OnceLock::new();
    *BYTES.get_or_init(|| crate::py::run("sysctl", &["-n", "hw.memsize"], QUICK).and_then(|(_, out, _)| out.trim().parse().ok()).unwrap_or(0))
}

fn listed(v: &Value) -> impl Iterator<Item = &Value> {
    v.get("models").and_then(Value::as_array).into_iter().flatten()
}

fn text<'a>(m: &'a Value, path: &str) -> &'a str {
    m.pointer(path).and_then(Value::as_str).unwrap_or_default()
}

fn tool_models(v: &Value, memory: u64) -> Vec<Model> {
    let mut out: Vec<Model> = listed(v)
        .filter(|m| !text(m, "/name").starts_with(OURS))
        // A cloud model is listed beside the local ones but runs on
        // ollama.com, so a chat on it would send the code there.
        .filter(|m| text(m, "/remote_host").is_empty() && text(m, "/remote_model").is_empty())
        // An Ollama too old to list capabilities: offer the model anyway.
        .filter(|m| m.get("capabilities").and_then(Value::as_array).is_none_or(|c| c.iter().any(|x| x == "tools")))
        .map(|m| {
            let bytes = m.get("size").and_then(Value::as_u64).unwrap_or(0);
            let most = m.pointer("/details/context_length").and_then(Value::as_u64).filter(|n| *n > 0).unwrap_or(WINDOW);
            Model { tag: text(m, "/name").to_string(), bytes, window: most.min(WINDOW), heavy: memory > 0 && bytes > memory / 2 }
        })
        .filter(|m| parse(&format!("{LEAN}{}", m.tag)).is_some())
        .collect();
    out.sort_by(|a, b| a.tag.cmp(&b.tag));
    out
}

/// The entries made here whose model is gone. One a person named `regatta/…`
/// themselves is not ours: its parent says so.
fn orphans(v: &Value) -> Vec<String> {
    let have: Vec<&str> = listed(v).map(|m| text(m, "/name")).collect();
    listed(v)
        .filter(|m| {
            let (name, parent) = (text(m, "/name"), text(m, "/details/parent_model"));
            name.starts_with(OURS) && !parent.is_empty() && ours(parent) == name && !have.contains(&full_tag(parent).as_str())
        })
        .map(|m| text(m, "/name").to_string())
        .collect()
}

/// The entry a chat on `tag` runs on.
pub fn ours(tag: &str) -> String {
    format!("{OURS}{}", full_tag(tag).replace('/', "-"))
}

/// An entry's name as a person reads it: without our prefix.
pub fn shown(id: &str) -> &str {
    id.strip_prefix(OURS).unwrap_or(id)
}

fn send(base: &str, method: &str, path: &str, body: &Value) -> Result<(), String> {
    let req = ureq::http::Request::builder().method(method).uri(format!("{base}{path}")).header("Content-Type", "application/json").body(body.to_string()).map_err(|e| e.to_string())?;
    agent(MAKE).run(req).map(|_| ()).map_err(|e| e.to_string())
}

/// The installed model `tag` names, or the only one there is.
pub fn chosen(tag: Option<&str>) -> Result<Model, String> {
    chosen_in(tag, models()?)
}

fn chosen_in(tag: Option<&str>, have: Vec<Model>) -> Result<Model, String> {
    let names = have.iter().map(|m| m.tag.as_str()).collect::<Vec<_>>().join(", ");
    match tag {
        Some(t) => {
            let full = full_tag(t.strip_prefix(LEAN).unwrap_or(t));
            have.into_iter().find(|m| m.tag == full).ok_or_else(|| format!("Ollama has no local model {t} that can call tools (it has: {})", if names.is_empty() { "none" } else { &names }))
        }
        None if have.len() == 1 => Ok(have.into_iter().next().unwrap()),
        None if have.is_empty() => Err("Ollama has no local model that can call tools".into()),
        None => Err(format!("name a model with --model: {names}")),
    }
}

/// In `ask`'s error when the prompt is more than the model's window.
pub const TOO_LONG: &str = "too much to read at once";

/// One question to `m`, its answer held to `schema`. It goes to the entry a
/// chat uses, with the chat's window, so the two share one loaded model.
pub fn ask(m: &Model, prompt: &str, schema: &Value, most: u64, wait: Duration) -> Result<String, String> {
    make(m)?;
    let body = json!({"model": ours(&m.tag), "stream": false, "think": false, "truncate": false, "format": schema,
        "options": {"temperature": 0, "num_predict": most}, "messages": [{"role": "user", "content": prompt}]});
    let none = |e: String| format!("{} gave no answer: {e}", m.tag);
    let until = std::time::Instant::now() + wait;
    // A model that is just being unloaded answers with nothing: ask again,
    // in the time that is left.
    for _ in 0..2 {
        let left = until.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            break;
        }
        let http: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(left)).proxy(None).http_status_as_error(false).build().into();
        let mut r = http.post(format!("{}/api/chat", base_url())).header("Content-Type", "application/json").send(body.to_string()).map_err(|e| none(e.to_string()))?;
        let v: Value = serde_json::from_reader(r.body_mut().as_reader()).map_err(|e| none(e.to_string()))?;
        let bad = text(&v, "/error");
        if bad.contains("exceed") && bad.contains("context") {
            return Err(format!("the matches are {TOO_LONG}: narrow --grep or add --in"));
        }
        if !bad.is_empty() || !r.status().is_success() {
            return Err(none(format!("{} {bad}", r.status())));
        }
        let said = text(&v, "/message/content").trim();
        if !said.is_empty() {
            return Ok(said.to_string());
        }
    }
    Err(format!("{} gave an empty answer", m.tag))
}

/// Make (or bring up to date) the entry a chat on `m` runs on.
pub fn make(m: &Model) -> Result<(), String> {
    send(&base_url(), "POST", "/api/create", &json!({"model": ours(&m.tag), "from": m.tag, "parameters": {"num_ctx": m.window}, "stream": false}))
        .map_err(|e| format!("Ollama could not set a {} token context for {}: {e}", m.window, m.tag))
}

/// Why a launch on profile `name` can't work now: Ollama is not running, or
/// does not have the model. None for any other profile.
pub fn refusal(name: Option<&str>) -> Option<String> {
    let (tag, _) = parse(name?)?;
    // A profile of your own by such a name never gets here as a built-in.
    refusal_in(tag, models())
}

fn refusal_in(tag: &str, have: Result<Vec<Model>, String>) -> Option<String> {
    let have = match have {
        Ok(h) => h,
        Err(e) => return Some(e),
    };
    let full = full_tag(tag);
    if have.iter().any(|m| m.tag == full) {
        return None;
    }
    let names: Vec<&str> = have.iter().map(|m| m.tag.as_str()).collect();
    Some(format!("Ollama has no local model {tag} that can call tools (it has: {})", if names.is_empty() { "none".into() } else { names.join(", ") }))
}

/// A tag as Ollama lists it: a bare name is its `latest`.
fn full_tag(tag: &str) -> String {
    if tag.rsplit('/').next().is_some_and(|t| t.contains(':')) { tag.to_string() } else { format!("{tag}:latest") }
}

/// The real window, for the relay: what Claude Code is told is larger.
pub const WINDOW_VAR: &str = "SEAMUX_OLLAMA_WINDOW";

/// What Claude Code keeps free below its window before it compacts, beside
/// the output limit (2.1.355, read off `/context`).
const RESERVE: u64 = 13_000;

/// The env that fits Claude Code to a window of `w` tokens. It assumes 1M for
/// a name it doesn't know, and keeps the output limit plus RESERVE free: 33k
/// by default, all of a small window, so a chat would compact on every turn.
/// Output gets a quarter, and RESERVE is added to the size it is told, so it
/// compacts at three quarters of the real window with room left to answer.
fn window_env(w: u64) -> Vec<(String, String)> {
    let quarter = w / 4;
    [(WINDOW_VAR, w), ("CLAUDE_CODE_MAX_CONTEXT_TOKENS", w + RESERVE), ("CLAUDE_CODE_MAX_OUTPUT_TOKENS", quarter), ("CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS", quarter)]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// Make the entry a session on `tag` runs on, and the env that fits it. Ok or
/// not, there is an env: Err's goes with a reason to show.
pub fn prepare(tag: &str) -> (Vec<(String, String)>, Option<String>) {
    let made = models().and_then(|all| {
        let full = full_tag(tag);
        let m = all.into_iter().find(|m| m.tag == full).ok_or_else(|| format!("Ollama has no local model {tag} that can call tools"))?;
        make(&m).map(|()| m.window)
    });
    match made {
        Ok(w) => (window_env(w), None),
        Err(e) => (window_env(WINDOW), Some(e)),
    }
}

/// `seamux models context TAG`: what a launch line evals, as export lines.
/// Exit 0 whatever happens: it runs ahead of the agent and must not stop it.
pub fn print_context(tag: &str) -> i32 {
    let (env, why) = prepare(tag);
    if let Some(e) = why {
        eprintln!("seamux: {e}");
    }
    for (k, v) in env {
        println!("export {k}={v}");
    }
    0
}

/// The window of the local chat this process relays; None for any other.
pub fn relayed_window() -> Option<u64> {
    std::env::var(WINDOW_VAR).ok()?.parse().ok().filter(|w| *w > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_carries_the_model_and_the_setup() {
        assert_eq!(parse("ollama:qwen3:8b"), Some(("qwen3:8b", true)));
        assert_eq!(parse("ollama-full:hf.co/a/b:Q4_K_M"), Some(("hf.co/a/b:Q4_K_M", false)));
        for bad in ["ollama", "ollama:", "ollama:--x", "ollama:a b", "ollama:$(x)", "local"] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        assert_eq!(renamed("ollama-full:a:1", "b:2").as_deref(), Some("ollama-full:b:2"));
        assert_eq!(renamed("ollama:a:1", "b c"), None);
        assert_eq!(renamed("local", "b:2"), None);
    }

    #[test]
    fn ollama_host_is_read_as_its_cli_reads_it() {
        for (h, want) in [
            ("", "http://127.0.0.1:11434"),
            ("0.0.0.0", "http://127.0.0.1:11434"),
            (":11435", "http://127.0.0.1:11435"),
            ("0.0.0.0:9", "http://127.0.0.1:9"),
            ("box.local", "http://box.local:11434"),
            ("http://box.local:1234/", "http://box.local:1234"),
            ("https://box.local", "https://box.local:443"),
        ] {
            assert_eq!(url_of(h), want, "{h:?}");
        }
    }

    #[test]
    fn only_local_models_that_call_tools_are_offered() {
        let v = json!({"models": [
            {"name": "z:1", "size": 5, "capabilities": ["completion", "tools"], "details": {"context_length": 8192}},
            {"name": "regatta/z:1", "size": 5, "capabilities": ["completion", "tools"], "details": {"parent_model": "z:1"}},
            {"name": "embed:1", "size": 1, "capabilities": ["embedding"]},
            {"name": "big:cloud", "size": 1, "capabilities": ["tools"], "remote_host": "https://ollama.com", "remote_model": "big"},
            {"name": "old:1", "size": 2},
        ]});
        let m = |tag: &str, bytes, window, heavy| Model { tag: tag.into(), bytes, window, heavy };
        assert_eq!(tool_models(&v, 8), [m("old:1", 2, WINDOW, false), m("z:1", 5, 8192, true)]);
        assert!(!tool_models(&v, 0)[1].heavy, "memory unknown");
        assert!(tool_models(&json!({}), 8).is_empty());
    }

    #[test]
    fn a_launch_is_refused_without_its_model_or_ollama() {
        let have = || Ok(vec![Model { tag: "a:latest".into(), bytes: 1, window: 1, heavy: false }]);
        assert_eq!(refusal_in("a", have()), None, "a bare name is :latest");
        assert_eq!(refusal_in("a:latest", have()), None);
        assert!(refusal_in("b:1", have()).unwrap().contains("it has: a:latest"));
        assert!(refusal_in("a", Err("Ollama doesn't answer".into())).unwrap().contains("doesn't answer"));
        assert_eq!(refusal(Some("local")), None);
        assert_eq!(refusal(None), None);
    }

    #[test]
    fn only_our_own_entries_go_when_their_model_does() {
        let e = |name: &str, parent: &str| json!({"name": name, "details": {"parent_model": parent}});
        let v = json!({"models": [e("a:1", ""), e("regatta/a:1", "a:1"), e("regatta/b:latest", "b"), e("regatta/hf.co-x-y:Q4", "hf.co/x/y:Q4"), e("regatta/mine:1", "gone:1"), e("regatta/typed:1", ""), e("other/c:1", "c:1")]});
        assert_eq!(orphans(&v), ["regatta/b:latest", "regatta/hf.co-x-y:Q4"]);
        assert_eq!(ours("b"), "regatta/b:latest");
        assert_eq!((shown("regatta/b:1"), shown("b:1")), ("b:1", "b:1"));
    }

    #[test]
    fn a_question_goes_to_the_model_named_or_the_only_one() {
        let m = |t: &str| Model { tag: t.into(), bytes: 1, window: 1, heavy: false };
        let two = || vec![m("a:1"), m("b:latest")];
        assert_eq!(chosen_in(Some("b"), two()).unwrap().tag, "b:latest");
        assert_eq!(chosen_in(Some("ollama:a:1"), two()).unwrap().tag, "a:1");
        assert_eq!(chosen_in(None, vec![m("a:1")]).unwrap().tag, "a:1");
        assert!(chosen_in(None, two()).unwrap_err().contains("a:1, b:latest"));
        assert!(chosen_in(Some("c"), two()).is_err() && chosen_in(None, vec![]).is_err());
    }

    #[test]
    fn claude_code_compacts_inside_the_real_window() {
        let e: HashMap<String, String> = window_env(32_768).into_iter().collect();
        let n = |k: &str| e[k].parse::<u64>().unwrap();
        let compacts = n("CLAUDE_CODE_MAX_CONTEXT_TOKENS") - n("CLAUDE_CODE_MAX_OUTPUT_TOKENS") - RESERVE;
        assert_eq!(compacts, 24_576);
        assert!(compacts + n("CLAUDE_CODE_MAX_OUTPUT_TOKENS") <= n(WINDOW_VAR), "a full answer still fits");
    }

    #[test]
    fn lean_leaves_memory_out_and_full_does_not() {
        let has = |p: &Profile, k: &str| p.env.iter().any(|(n, _)| n == k);
        let (l, f) = (build("ollama:a:1", "a:1", true, "http://h:1"), build("ollama-full:a:1", "a:1", false, "http://h:1"));
        assert!(has(&l, "CLAUDE_CODE_DISABLE_AUTO_MEMORY") && !has(&f, "CLAUDE_CODE_DISABLE_AUTO_MEMORY"));
        for p in [&l, &f] {
            assert_eq!(p.model.as_deref(), Some("regatta/a:1"));
            assert!(p.slots.values().all(|m| m == "regatta/a:1") && !p.thinking);
            assert!(p.env.contains(&("ANTHROPIC_BASE_URL".into(), "http://h:1".into())));
        }
        assert!(std::ptr::eq(profile("ollama:a:1").unwrap(), profile("ollama:a:1").unwrap()), "made once");
    }
}
