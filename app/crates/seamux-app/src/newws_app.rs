//! The Dock's New workspace form: what it can offer, and making one with no
//! terminal (crew_core::worktree), each step streamed back over a Channel.
//! Claude starts as a native session on the app's backend, as the Dock's own button does.

use crew_core::worktree::{self, Phase, Request, SandboxMode, Settings, Step};
use serde::{Deserialize, Serialize};
use seamux_ipc::ipc::Channel;

#[derive(Serialize)]
pub struct RepoRow {
    name: String,
    path: String,
    base: String,
}

#[derive(Serialize)]
pub struct Options {
    repos: Vec<RepoRow>,
    /// Put before a branch name without a `/`.
    prefix: String,
    /// Remote Control's default.
    remote: bool,
    /// crew-sandbox is installed.
    sandbox: bool,
    /// A new session opens as a chat (the setting), not a terminal.
    chat: bool,
}

/// One choice in the form's Model row.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelRow {
    /// "" for plain Claude, `harness:NAME` or `profile:NAME`.
    value: String,
    label: String,
    /// A profile's slot map, "opus → x, haiku → y".
    slots: Option<String>,
    /// It runs Claude Code (plain or a profile), so hooks and the
    /// sandbox's rules are Claude's.
    claude: bool,
    /// This pick can open as a chat pane (Claude, profiles, and agy).
    chat: bool,
    /// A profile pointed at a router: Remote Control is off.
    routed: bool,
    /// An Ollama model on this Mac: the form offers its full setup.
    local: bool,
    /// It takes more than half this Mac's memory while loaded.
    heavy: bool,
}

/// The model the form starts plain Claude on, chat or terminal: a new
/// chat's default, the latest Opus. A profile keeps its own model.
pub const CLAUDE_MODEL: &str = crew_core::harness::CHAT_MODEL;

/// The Model row's choices for a repo: Claude on your login, then each
/// profile, then each other harness that is installed (D7).
pub fn model_rows(reg: &crew_core::harness::Registry, installed: &dyn Fn(&crew_core::harness::Harness) -> bool) -> Vec<ModelRow> {
    let mut rows = vec![ModelRow { value: String::new(), label: "Claude Opus (your login)".into(), slots: None, claude: true, chat: true, routed: false, local: false, heavy: false }];
    for p in &reg.profiles {
        let pick = crew_core::harness::Pick { harness: reg.harness("claude").unwrap_or(&reg.harnesses[0]), profile: Some(p) };
        let slots = p.slots.iter().map(|(s, m)| format!("{s} → {m}")).collect::<Vec<_>>().join(", ");
        rows.push(ModelRow { value: format!("profile:{}", p.name), label: format!("{} (profile)", p.name), slots: (!slots.is_empty()).then_some(slots), claude: true, chat: true, routed: pick.routed(), local: false, heavy: false });
    }
    for h in reg.harnesses.iter().filter(|h| h.kind != crew_core::harness::Kind::Claude && installed(h)) {
        let pick = crew_core::harness::Pick { harness: h, profile: None };
        let label = match h.kind {
            crew_core::harness::Kind::OpenCode => "OpenCode".to_string(),
            crew_core::harness::Kind::Agy => "Antigravity (agy)".to_string(),
            _ => h.name.clone(),
        };
        rows.push(ModelRow { value: format!("harness:{}", h.name), label, slots: None, claude: false, chat: pick.supports_chat(), routed: false, local: false, heavy: false });
    }
    rows
}

/// The installed Ollama models as rows, each on its lean profile.
fn local_rows(models: &[crew_core::ollama::Model]) -> Vec<ModelRow> {
    models
        .iter()
        .map(|m| ModelRow {
            value: format!("profile:{}{}", crew_core::ollama::LEAN, m.tag),
            label: format!("{} (Ollama, {:.1} GB)", m.tag, m.bytes as f64 / 1e9),
            slots: None,
            claude: true,
            chat: true,
            routed: true,
            local: true,
            heavy: m.heavy,
        })
        .collect()
}

/// The Ollama models a chat can start on. Err says why there are none to
/// read (Ollama isn't running).
#[seamux_ipc::command]
pub async fn ollama_models() -> Result<Vec<crew_core::ollama::Model>, String> {
    seamux_ipc::async_runtime::spawn_blocking(crew_core::ollama::models).await.map_err(|e| e.to_string())?
}

/// The Model row's choices for the repo at `path` (its own models file
/// layered under yours).
#[seamux_ipc::command]
pub async fn new_ws_models(path: String) -> Result<Vec<ModelRow>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let dir = (!path.is_empty()).then(|| std::path::PathBuf::from(&path));
        let reg = crew_core::harness::Registry::load(dir.as_deref())?;
        let mut rows = model_rows(&reg, &crew_core::harness::installed);
        // Ollama not running is no error here: it has nothing to offer.
        rows.extend(local_rows(&crew_core::ollama::models().unwrap_or_default()));
        Ok(rows)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// What a new session opens as: "chat" or "terminal" (crew's prefs.json).
#[seamux_ipc::command]
pub fn new_session_view_get() -> String {
    crew_core::harness::new_session_view().to_string()
}

/// Set what a new session opens as, for the app and seamux workspace-open.
#[seamux_ipc::command]
pub fn new_session_view_set(view: String) -> Result<(), String> {
    crew_core::harness::set_new_session_view(&view)
}

/// The repos to offer and the defaults the form starts from.
#[seamux_ipc::command]
pub async fn new_ws_options() -> Result<Options, String> {
    seamux_ipc::async_runtime::spawn_blocking(|| {
        let s = Settings::from_env();
        let repos = worktree::repos(&s)
            .into_iter()
            .map(|r| RepoRow { name: r.name, path: r.path.to_string_lossy().into_owned(), base: r.base })
            .collect();
        Options { repos, prefix: s.prefix.clone(), remote: s.remote, sandbox: s.bin.join("crew-sandbox").is_file(), chat: crew_core::harness::new_session_view() == "chat" }
    })
    .await
    .map_err(|e| e.to_string())
}

/// The ready beads of the repo at `path`, for the form's "Ready in Beads"
/// list: none unless the crew option beads is on, bd is installed and the
/// repo has Beads.
#[seamux_ipc::command]
pub async fn new_ws_beads_ready(path: String) -> Result<Option<crew_core::beads::Ready>, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        if path.is_empty() {
            return None;
        }
        crew_core::beads::ready_for(std::path::Path::new(&path))
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Form {
    repo: String,
    /// Sticky workspace title; when omitted, falls back to the folder name.
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    branch: String,
    base: Option<String>,
    prompt: Option<String>,
    /// "link" or "isolated"; none for no sandbox.
    sandbox: Option<String>,
    remote: Option<bool>,
    /// The Model row's pick: a harness or a profile, neither for Claude.
    harness: Option<String>,
    profile: Option<String>,
    /// Open the session as a chat; the setting when not given.
    #[serde(default)]
    chat: Option<bool>,
    /// A chat's first permission mode; auto when not given.
    #[serde(default)]
    mode: Option<String>,
}

/// One step's news, as the form draws it.
#[derive(Clone, Serialize)]
pub struct StepMsg {
    step: &'static str,
    /// start, done, warn or failed.
    phase: &'static str,
    detail: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Made {
    path: String,
    branch: String,
    workspace_ref: String,
    workspace_id: Option<String>,
}

/// Make the worktree and its workspace. Every step's start and end reach
/// `on_step`; the result is what was made, or the step's error.
#[seamux_ipc::command]
pub async fn new_ws_create(form: Form, on_step: Channel<StepMsg>) -> Result<Made, String> {
    let sandbox = form.sandbox.as_deref().filter(|m| !m.is_empty()).map(SandboxMode::parse).transpose()?;
    if sandbox.is_some() && form.prompt.as_deref().is_some_and(|p| !p.trim().is_empty()) {
        return Err("a sandboxed workspace cannot take a first prompt yet".into());
    }
    let some = |s: Option<String>| s.filter(|v| !v.trim().is_empty());
    let name = some(form.name);
    let req = Request {
        repo: form.repo,
        name: name.clone(),
        branch: form.branch,
        base: form.base,
        prompt: form.prompt,
        sandbox,
        remote: form.remote,
        // Plain Claude starts on Opus; a harness or profile on its own.
        model: (form.harness.as_deref().is_none_or(|h| h.trim().is_empty()) && form.profile.as_deref().is_none_or(|p| p.trim().is_empty())).then(|| CLAUDE_MODEL.to_string()),
        harness: some(form.harness),
        profile: some(form.profile),
        chat: form.chat.unwrap_or_else(|| crew_core::harness::new_session_view() == "chat"),
        mode: some(form.mode),
        ..Default::default()
    };
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let s = Settings::from_env();
        let mut tell = |st: Step, ph: Phase, detail: &str| {
            let phase = match ph {
                Phase::Start => "start",
                Phase::Done => "done",
                Phase::Warn => "warn",
                Phase::Failed => "failed",
            };
            let _ = on_step.send(StepMsg { step: st.key(), phase, detail: detail.to_string() });
        };
        // The app's own tmux opens the workspace.
        let b = seamux_app::backend::get()?;
        let open = |cwd: &std::path::Path, cmd: &str| b.open_workspace_titled(cwd, cmd, name.as_deref());
        let made = worktree::create(&s, &req, &open, &mut tell);
        seamux_app::phone::ipc::ended(on_step.id());
        made.map(|m| Made {
            path: m.path.to_string_lossy().into_owned(),
            branch: m.branch,
            workspace_ref: m.workspace_ref,
            workspace_id: m.workspace_id,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Rename a workspace (by id or folder path), making its title sticky.
#[seamux_ipc::command]
pub async fn workspace_rename(ws: String, title: String) -> Result<String, String> {
    let clean = title.trim().to_string();
    if clean.is_empty() {
        return Err("workspace name cannot be empty".into());
    }
    let clean_out = clean.clone();
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let b = seamux_app::backend::get()?;
        let id = if ws.starts_with('/') {
            let canon = |p: &std::path::Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            let want = canon(std::path::Path::new(&ws));
            b.workspaces()?
                .into_iter()
                .find(|w| !w.cwd.is_empty() && canon(std::path::Path::new(&w.cwd)) == want)
                .map(|w| w.id)
                .ok_or_else(|| format!("no workspace works in {ws}"))?
        } else {
            ws
        };
        b.rename_workspace(&id, &clean)?;
        crate::board_app::wanted();
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(clean_out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ollama_model_is_a_lean_local_row() {
        let rows = local_rows(&[crew_core::ollama::Model { tag: "qwen3:8b".into(), bytes: 5_225_388_164, window: 32_768, heavy: false }]);
        assert_eq!((rows[0].value.as_str(), rows[0].label.as_str()), ("profile:ollama:qwen3:8b", "qwen3:8b (Ollama, 5.2 GB)"));
        assert!(rows[0].local && rows[0].routed && rows[0].chat);
    }

    #[test]
    fn the_model_row_lists_claude_then_profiles_then_installed_harnesses() {
        let d = std::env::temp_dir().join(format!("sx-newws-models-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let user = d.join("models.json");
        std::fs::write(&user, serde_json::json!({"schema": crew_core::harness::SCHEMA, "profiles": {
            "lab": {"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000"}, "slots": {"haiku": "q", "opus": "g"}},
            "plain": {"configDir": "~/.claude-alt"}}}).to_string()).unwrap();
        let reg = crew_core::harness::Registry::load_from(Some(&user), None).unwrap();
        let rows = model_rows(&reg, &|h| h.name == "opencode");
        let vals: Vec<&str> = rows.iter().map(|r| r.value.as_str()).collect();
        assert_eq!(vals, ["", "profile:lab", "profile:plain", "harness:opencode"], "agy isn't installed, so it isn't offered");
        assert_eq!(rows[0].label, "Claude Opus (your login)");
        let lab = &rows[1];
        assert_eq!((lab.slots.as_deref(), lab.claude, lab.routed), (Some("haiku → q, opus → g"), true, true));
        assert_eq!((rows[2].slots.clone(), rows[2].routed), (None, false), "a profile with no router keeps Remote Control");
        assert_eq!((rows[3].label.as_str(), rows[3].claude, rows[3].chat), ("OpenCode", false, false));
        let with_agy = model_rows(&reg, &|h| h.name == "agy");
        let agy_row = with_agy.iter().find(|r| r.value == "harness:agy").unwrap();
        assert_eq!((agy_row.claude, agy_row.chat), (false, true));
        let _ = std::fs::remove_dir_all(&d);
    }
}
