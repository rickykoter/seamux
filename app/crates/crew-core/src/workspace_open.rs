//! `seamux workspace-open`: open a workspace for a worktree that already
//! exists, with Claude started in it, on the seamux app's own tmux. It is
//! the app's "+ New workspace" form minus the worktree: deep-plan's `family
//! open` calls it for each workstream, and anyone can from a shell.
//!
//! ```text
//! seamux workspace-open <worktree> [--prompt TEXT] [--chat | --terminal] [--no-remote] [--if-missing] [--json]
//! seamux workspace-open <worktree> --command CMD [--if-missing] [--json]
//! seamux workspace-open <worktree> --pane [--prompt TEXT] [--env K=V]... [--no-remote] [--json]
//! seamux workspace-open <worktree> [--harness NAME | --profile NAME] [--ungated] [--prompt TEXT] …
//! ```
//!
//! `--harness` starts that harness from the models files (opencode, agy, a
//! generic command) in place of Claude; `--profile` starts Claude with a
//! profile's env (`seamux models list`). A router profile turns Remote
//! Control off and says so on stderr. A non-Claude harness is refused in a
//! worktree a live deep-plan guards, unless `--ungated` is passed.
//!
//! The session opens as a chat pane or a terminal as the app's setting says
//! (crew's prefs.json, newSessionView; chat when unset); `--chat` or
//! `--terminal` picks for this one; a chat's relay turns Remote Control on
//! as a terminal's flag does. A chat needs Claude and no sandbox:
//! otherwise it opens a terminal and says why on stderr. A chat's `--prompt`
//! is its first message.
//!
//! `--command` runs CMD in the new session in place of Claude: crew-worktree
//! opens a sandbox's `crew-sandbox attach` this way. It shapes nothing of
//! Claude's, so it refuses `--prompt`, `--remote` and `--no-remote`.
//!
//! `--if-missing` opens nothing when a workspace already works in that
//! worktree, and says which. Exit 0 when a workspace is open at the end
//! (made now or already there), 1 when none could be, 2 on bad arguments.
//!
//! `--pane` (ship-watch) opens no workspace: it starts the session as a new
//! pane in the workspace already working in that worktree, through the
//! backend's start_session, and fails when there is none. deep-plan ship
//! opens a PR's watch this way, so the watch sits under the plan's own card
//! and the store keeps one workspace per folder. `--env K=V` (repeatable) is
//! exported before the session's command runs, so the session and its hooks
//! see it: the watch's SEAMUX_WATCH.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::json;

use crate::backend::Backend;
use crate::worktree::{claude_command, name_of, sh_quote, Settings};

/// What one call did.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// A new workspace: its ref and, when the backend knows it, its id.
    Opened { workspace: String, id: Option<String> },
    /// One was already open there (`--if-missing`).
    Already { workspace: String },
}

/// What `--pane` started: the workspace it joined and the new pane's id.
/// Its own type, so open_for's Outcome (crew-resume matches on it) is as it was.
#[derive(Debug, PartialEq)]
pub struct Paned {
    pub workspace: String,
    pub pane: String,
}

#[derive(Debug, Default, PartialEq)]
pub struct Args {
    pub path: PathBuf,
    /// Sticky workspace title (`--name` / `--title`).
    pub name: Option<String>,
    pub prompt: Option<String>,
    /// What the session runs, in place of the Claude command.
    pub command: Option<String>,
    pub remote: Option<bool>,
    pub if_missing: bool,
    pub json: bool,
    /// A pane in the worktree's workspace, not a new workspace.
    pub pane: bool,
    /// Exported before the session's command, in order.
    pub env: Vec<(String, String)>,
    pub harness: Option<String>,
    pub profile: Option<String>,
    pub ungated: bool,
    /// --chat or --terminal: what the session opens as, over the app's
    /// new-session setting.
    pub view: Option<String>,
    /// Open it as a chat pane (the view, else the setting; never with
    /// --command).
    pub chat: bool,
}

/// An environment name: a letter or underscore, then letters, digits and
/// underscores, upper case as the shell's own are.
fn env_name_ok(k: &str) -> bool {
    let mut c = k.chars();
    c.next().is_some_and(|f| f.is_ascii_uppercase() || f == '_') && c.all(|x| x.is_ascii_uppercase() || x.is_ascii_digit() || x == '_')
}

pub fn parse(args: &[String]) -> Result<Args, String> {
    let mut a = Args::default();
    let mut path = None;
    let mut it = args.iter();
    while let Some(x) = it.next() {
        match x.as_str() {
            "--name" | "--title" => a.name = Some(it.next().ok_or("--name wants the workspace title")?.clone()),
            "--prompt" => a.prompt = Some(it.next().ok_or("--prompt wants the text")?.clone()),
            "--command" => a.command = Some(it.next().ok_or("--command wants the command")?.clone()),
            "--no-remote" => a.remote = Some(false),
            "--remote" => a.remote = Some(true),
            "--if-missing" => a.if_missing = true,
            "--json" => a.json = true,
            "--pane" => a.pane = true,
            "--harness" => a.harness = Some(it.next().ok_or("--harness wants a name (seamux models list)")?.clone()),
            "--profile" => a.profile = Some(it.next().ok_or("--profile wants a name (seamux models list)")?.clone()),
            "--ungated" => a.ungated = true,
            "--chat" => a.view = Some("chat".into()),
            "--terminal" => a.view = Some("terminal".into()),
            "--env" => {
                let kv = it.next().ok_or("--env wants K=V")?;
                let (k, v) = kv.split_once('=').ok_or_else(|| format!("--env wants K=V, not {kv}"))?;
                if !env_name_ok(k) {
                    return Err(format!("--env: {k} is not an environment name (upper case, digits, _)"));
                }
                if v.contains('\n') || v.contains('\0') {
                    return Err(format!("--env: {k}'s value holds a newline or NUL"));
                }
                a.env.push((k.to_string(), v.to_string()));
            }
            f if f.starts_with("--") => return Err(format!("unknown flag {f}")),
            p if path.is_none() => path = Some(PathBuf::from(p)),
            p => return Err(format!("one worktree only, not also {p}")),
        }
    }
    a.path = path.ok_or("which worktree? workspace-open <path>")?;
    if a.pane && a.if_missing {
        return Err("--pane adds to the workspace already there, so it takes no --if-missing".into());
    }
    if let Some(c) = &a.command {
        if c.trim().is_empty() {
            return Err("--command wants the command".into());
        }
        if a.prompt.is_some() || a.remote.is_some() || a.harness.is_some() || a.profile.is_some() || a.view.is_some() {
            return Err("--command replaces the Claude command, so it takes no --prompt, --remote, --no-remote, --harness, --profile, --chat or --terminal".into());
        }
    }
    Ok(a)
}

/// What the new session runs: `--command` as given, else Claude with its
/// Remote Control name and prompt.
pub fn session_command(a: &Args, remote_name: Option<&str>) -> String {
    let cmd = match &a.command {
        Some(c) => c.clone(),
        None => claude_command(remote_name, a.prompt.as_deref()),
    };
    if a.env.is_empty() {
        return cmd;
    }
    let exports: Vec<String> = a.env.iter().map(|(k, v)| format!("{k}={}", sh_quote(v))).collect();
    format!("export {}; {cmd}", exports.join(" "))
}

/// `session_command`, through the models files when `--harness` or
/// `--profile` names one: the line, and what it left out and why. Refuses
/// a non-Claude harness in a plan's root without --ungated (D2).
pub fn launch_command(a: &Args, remote_name: Option<&str>, top: &Path) -> Result<(String, Vec<String>), String> {
    let (line, mut notes) = terminal_command(a, remote_name, top)?;
    if !a.chat || a.command.is_some() {
        return Ok((line, notes));
    }
    // The terminal line's checks passed (D2, D8): the same harness as a
    // chat, with Remote Control turned on by its relay when asked for.
    match crate::harness::chat_for_new_full(top, a.harness.as_deref(), a.profile.as_deref(), None, a.prompt.as_deref(), remote_name, None) {
        Ok((chat, notes)) if a.env.is_empty() => Ok((chat, notes)),
        Ok((chat, notes)) => {
            let exports: Vec<String> = a.env.iter().map(|(k, v)| format!("{k}={}", sh_quote(v))).collect();
            Ok((format!("export {}; {chat}", exports.join(" ")), notes))
        }
        Err(e) => {
            notes.push(format!("opened a terminal: {e}"));
            Ok((line, notes))
        }
    }
}

fn terminal_command(a: &Args, remote_name: Option<&str>, top: &Path) -> Result<(String, Vec<String>), String> {
    if a.harness.is_none() && a.profile.is_none() {
        return Ok((session_command(a, remote_name), vec![]));
    }
    let reg = crate::harness::Registry::load(Some(top))?;
    let pick = crate::harness::pick_for(&reg, a.harness.as_deref(), a.profile.as_deref())?;
    launch_for(a, remote_name, top, &pick, crate::harness::guarding_plan(top).as_deref())
}

/// `launch_command` once the pick and the guarding plan are known.
pub fn launch_for(a: &Args, remote_name: Option<&str>, top: &Path, pick: &crate::harness::Pick, plan: Option<&str>) -> Result<(String, Vec<String>), String> {
    // A worktree crew-sandbox holds runs only Claude on Anthropic (D8),
    // whichever way the launch comes in.
    if let Some(e) = crate::harness::refusal(pick, crate::harness::sandboxed(top), top, plan, a.ungated).or_else(|| crate::harness::ollama_refusal(pick)) {
        return Err(e);
    }
    let l = pick.launch_line(&crate::harness::Request { prompt: a.prompt.as_deref(), remote: remote_name, ..Default::default() });
    let cmd = l.marked_line(a.ungated);
    if a.env.is_empty() {
        return Ok((cmd, l.notes));
    }
    let exports: Vec<String> = a.env.iter().map(|(k, v)| format!("{k}={}", sh_quote(v))).collect();
    Ok((format!("export {}; {cmd}", exports.join(" ")), l.notes))
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let o = Command::new("git").arg("-C").arg(dir).args(args).stdin(std::process::Stdio::null()).output().map_err(|e| format!("git: {e}"))?;
    if o.status.success() {
        Ok(String::from_utf8_lossy(&o.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&o.stderr).trim().lines().last().unwrap_or("git failed").to_string())
    }
}

/// The worktree's top level, its repo's primary checkout and its branch.
pub fn worktree_facts(path: &Path) -> Result<(PathBuf, PathBuf, String), String> {
    if !path.is_dir() {
        return Err(format!("no such directory: {}", path.display()));
    }
    let top = PathBuf::from(git(path, &["rev-parse", "--show-toplevel"]).map_err(|_| format!("{} is not in a git worktree", path.display()))?);
    let common = PathBuf::from(git(&top, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?);
    let repo = if common.file_name().is_some_and(|n| n == ".git") { common.parent().map(Path::to_path_buf).unwrap_or(common.clone()) } else { common };
    let branch = git(&top, &["symbolic-ref", "--short", "-q", "HEAD"]).unwrap_or_default();
    Ok((top, repo, branch))
}

fn same_dir(a: &str, b: &Path) -> bool {
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    !a.is_empty() && canon(Path::new(a)) == canon(b)
}

/// A new pane running `cmd` in the workspace already working in `top`.
pub fn pane_for(b: &dyn Backend, top: &Path, cmd: &str) -> Result<Paned, String> {
    let rows = b.workspaces()?;
    let w = rows.iter().find(|w| same_dir(&w.cwd, top)).ok_or_else(|| format!("no workspace works in {}: --pane adds a pane to one", top.display()))?;
    let pane = b.start_session(&w.id, &top.to_string_lossy(), cmd)?;
    Ok(Paned { workspace: w.id.clone(), pane })
}

/// Open (or with `if_missing`, find) the workspace for worktree `top`.
pub fn open_for(b: &dyn Backend, top: &Path, cmd: &str, if_missing: bool) -> Result<Outcome, String> {
    open_for_titled(b, top, cmd, if_missing, None)
}

/// Open (or with `if_missing`, find) the workspace for worktree `top`,
/// giving it sticky `title` when created.
pub fn open_for_titled(b: &dyn Backend, top: &Path, cmd: &str, if_missing: bool, title: Option<&str>) -> Result<Outcome, String> {
    if if_missing {
        let rows = b.workspaces()?;
        if let Some(w) = rows.iter().find(|w| same_dir(&w.cwd, top)) {
            return Ok(Outcome::Already { workspace: w.id.clone() });
        }
    }
    let (workspace, id) = b.open_workspace_titled(top, cmd, title)?;
    Ok(Outcome::Opened { workspace, id })
}

/// What main did: a workspace (opened or found), or a pane in one.
enum Done {
    Workspace(Outcome),
    Pane(Paned),
}

pub fn main(args: &[String]) -> i32 {
    let a = match parse(args) {
        Ok(mut a) => {
            let view = a.view.clone().unwrap_or_else(|| crate::harness::new_session_view().to_string());
            a.chat = a.command.is_none() && view == "chat";
            a
        }
        Err(e) => {
            eprintln!("workspace-open: {e}");
            return 2;
        }
    };
    let run = || -> Result<(Done, PathBuf, &'static str), String> {
        let (top, repo, branch) = worktree_facts(&a.path)?;
        let s = Settings::from_env();
        let name = a.remote.unwrap_or(s.remote).then(|| format!("{}/{}", name_of(&repo), if branch.is_empty() { name_of(&top) } else { branch.clone() }));
        let (cmd, notes) = launch_command(&a, name.as_deref(), &top)?;
        for n in &notes {
            eprintln!("workspace-open: {n}");
        }
        let (kind, b) = crate::backend::pick();
        let b = b?;
        let out = if a.pane {
            Done::Pane(pane_for(b.as_ref(), &top, &cmd)?)
        } else {
            Done::Workspace(open_for_titled(b.as_ref(), &top, &cmd, a.if_missing, a.name.as_deref())?)
        };
        Ok((out, top, kind.name()))
    };
    match run() {
        Ok((out, top, kind)) => {
            let path = top.to_string_lossy().into_owned();
            let (state, ws, id) = match &out {
                Done::Workspace(Outcome::Opened { workspace, id }) => ("opened", workspace.clone(), id.clone()),
                Done::Workspace(Outcome::Already { workspace }) => ("already", workspace.clone(), None),
                Done::Pane(Paned { workspace, pane }) => ("pane", workspace.clone(), Some(pane.clone())),
            };
            if a.json {
                let mut v = json!({"state": state, "workspace": ws, "id": id, "path": path, "backend": kind});
                if state == "pane" {
                    v["pane"] = json!(id);
                }
                println!("{v}");
            } else if state == "pane" {
                println!("opened pane {} in {ws} for {path} ({kind})", id.as_deref().unwrap_or("?"));
            } else if state == "opened" {
                println!("opened {ws} for {path} ({kind})");
            } else {
                println!("already open: {ws} works in {path} ({kind})");
            }
            0
        }
        Err(e) => {
            if a.json {
                println!("{}", json!({"state": "failed", "error": e, "path": a.path.to_string_lossy()}));
            } else {
                eprintln!("workspace-open: {e}");
            }
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::{Kind, PaneRow, Target, WorkspaceRow};
    use std::sync::Mutex;

    #[derive(Default)]
    struct Fake {
        rows: Vec<WorkspaceRow>,
        opened: Mutex<Vec<(PathBuf, String)>>,
        panes: Mutex<Vec<(String, String, String)>>,
    }

    impl Backend for Fake {
        fn kind(&self) -> Kind {
            Kind::Tmux
        }
        fn workspaces(&self) -> Result<Vec<WorkspaceRow>, String> {
            Ok(self.rows.clone())
        }
        fn panes(&self, _: Option<&str>) -> Result<Vec<PaneRow>, String> {
            Ok(Vec::new())
        }
        fn open_workspace(&self, cwd: &Path, cmd: &str) -> Result<(String, Option<String>), String> {
            self.opened.lock().unwrap().push((cwd.to_path_buf(), cmd.to_string()));
            Ok(("W9".into(), Some("W9".into())))
        }
        fn start_session(&self, ws: &str, cwd: &str, cmd: &str) -> Result<String, String> {
            self.panes.lock().unwrap().push((ws.into(), cwd.into(), cmd.into()));
            Ok("P7".into())
        }
        fn target(&self, _: &str) -> Result<Option<Target>, String> {
            Ok(None)
        }
        fn close_pane(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn chat_or_terminal_is_a_flag_and_a_command_takes_neither() {
        assert_eq!(parse(&s(&["/w/x", "--chat"])).unwrap().view.as_deref(), Some("chat"));
        assert_eq!(parse(&s(&["/w/x", "--terminal", "--prompt", "go"])).unwrap().view.as_deref(), Some("terminal"));
        assert!(parse(&s(&["/w/x"])).unwrap().view.is_none());
        let e = parse(&s(&["/w/x", "--command", "c", "--chat"])).unwrap_err();
        assert!(e.contains("--chat or --terminal"), "{e}");
        // A chat takes Remote Control too: its relay turns it on.
        assert_eq!(parse(&s(&["/w/x", "--chat", "--remote"])).unwrap().remote, Some(true));
    }

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parses_a_path_and_its_flags() {
        let a = parse(&s(&["/w/x", "--prompt", "hi there", "--if-missing", "--no-remote"])).unwrap();
        assert_eq!(a.path, PathBuf::from("/w/x"));
        assert_eq!(a.prompt.as_deref(), Some("hi there"));
        assert!(a.if_missing && a.remote == Some(false) && !a.json);
        assert!(parse(&s(&[])).is_err());
        assert!(parse(&s(&["/a", "/b"])).is_err());
        assert!(parse(&s(&["/a", "--prompt"])).is_err());
        assert!(parse(&s(&["/a", "--bogus"])).is_err());
    }

    #[test]
    fn command_replaces_claude_and_refuses_what_shapes_claude() {
        let a = parse(&s(&["/w/x", "--command", "crew-sandbox attach /w/x", "--if-missing", "--json"])).unwrap();
        assert_eq!(a.command.as_deref(), Some("crew-sandbox attach /w/x"));
        assert!(a.if_missing && a.json);
        assert_eq!(session_command(&a, Some("repo/x")), "crew-sandbox attach /w/x", "as given, no Remote Control name");
        for extra in [&["--prompt", "hi"][..], &["--remote"][..], &["--no-remote"][..]] {
            let mut v = s(&["/w/x", "--command", "c"]);
            v.extend(s(extra));
            let e = parse(&v).unwrap_err();
            assert!(e.contains("--command replaces the Claude command"), "{extra:?}: {e}");
        }
        assert!(parse(&s(&["/w/x", "--command"])).is_err());
        assert!(parse(&s(&["/w/x", "--command", "  "])).is_err());
        // Without --command, Claude as before.
        let b = parse(&s(&["/w/x", "--prompt", "go"])).unwrap();
        assert_eq!(session_command(&b, None), claude_command(None, Some("go")));
    }

    #[test]
    fn opens_with_the_command_it_is_given() {
        let tmp = std::env::temp_dir().join(format!("wsopen-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let f = Fake::default();
        let out = open_for(&f, &tmp, "claude -- go", true).unwrap();
        assert_eq!(out, Outcome::Opened { workspace: "W9".into(), id: Some("W9".into()) });
        assert_eq!(f.opened.lock().unwrap().as_slice(), &[(tmp.clone(), "claude -- go".to_string())]);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn if_missing_finds_a_workspace_already_there() {
        let tmp = std::env::temp_dir().join(format!("wsopen-there-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let f = Fake { rows: vec![WorkspaceRow { id: "W1".into(), title: "x".into(), cwd: tmp.to_string_lossy().into_owned() }], ..Default::default() };
        assert_eq!(open_for(&f, &tmp, "claude", true).unwrap(), Outcome::Already { workspace: "W1".into() });
        assert!(f.opened.lock().unwrap().is_empty());
        // Without --if-missing a second one opens.
        assert!(matches!(open_for(&f, &tmp, "claude", false).unwrap(), Outcome::Opened { .. }));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn pane_adds_to_the_workspace_already_there_and_never_opens_one() {
        let tmp = std::env::temp_dir().join(format!("wsopen-pane-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let cwd = tmp.to_string_lossy().into_owned();
        let f = Fake { rows: vec![WorkspaceRow { id: "W1".into(), title: "x".into(), cwd: cwd.clone() }], ..Default::default() };
        assert_eq!(pane_for(&f, &tmp, "claude -- watch").unwrap(), Paned { workspace: "W1".into(), pane: "P7".into() });
        assert_eq!(f.panes.lock().unwrap().as_slice(), &[("W1".to_string(), cwd, "claude -- watch".to_string())]);
        assert!(f.opened.lock().unwrap().is_empty(), "no new workspace");
        let none = Fake::default();
        let e = pane_for(&none, &tmp, "claude").unwrap_err();
        assert!(e.contains("no workspace works in") && none.opened.lock().unwrap().is_empty(), "{e}");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn env_is_exported_before_the_session_and_checked() {
        let a = parse(&s(&["/w/x", "--pane", "--env", "SEAMUX_WATCH=ship-watch:dev/w", "--env", "X_1=a b'c", "--prompt", "go"])).unwrap();
        assert!(a.pane);
        assert_eq!(a.env, vec![("SEAMUX_WATCH".to_string(), "ship-watch:dev/w".to_string()), ("X_1".to_string(), "a b'c".to_string())]);
        let cmd = session_command(&a, None);
        assert_eq!(cmd, format!("export SEAMUX_WATCH={} X_1={}; {}", sh_quote("ship-watch:dev/w"), sh_quote("a b'c"), claude_command(None, Some("go"))));
        let ran = Command::new("sh").arg("-c").arg(format!("export SEAMUX_WATCH={} X_1={}; printf '%s|%s' \"$SEAMUX_WATCH\" \"$X_1\"", sh_quote("ship-watch:dev/w"), sh_quote("a b'c"))).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&ran.stdout), "ship-watch:dev/w|a b'c", "the quoting survives a shell");
        for bad in [&["--env", "lower=x"][..], &["--env", "NOEQUALS"][..], &["--env", "1X=y"][..], &["--env"][..], &["--pane", "--if-missing"][..]] {
            let mut v = s(&["/w/x"]);
            v.extend(s(bad));
            assert!(parse(&v).is_err(), "{bad:?}");
        }
        assert!(parse(&s(&["/w/x", "--env", "K=a\nb"])).is_err());
        let plain = parse(&s(&["/w/x", "--prompt", "go"])).unwrap();
        assert_eq!(session_command(&plain, None), claude_command(None, Some("go")), "no --env, no export");
        let named = parse(&s(&["/w/x", "--name", "Auth refactor"])).unwrap();
        assert_eq!(named.name.as_deref(), Some("Auth refactor"));
        let titled = parse(&s(&["/w/x", "--title", "Payments"])).unwrap();
        assert_eq!(titled.name.as_deref(), Some("Payments"));
        assert!(parse(&s(&["/w/x", "--name"])).is_err());
    }

    #[test]
    fn worktree_facts_name_the_primary_checkout_and_branch() {
        let base = std::env::temp_dir().join(format!("wsopen-git-{}", std::process::id()));
        let main = base.join("repo");
        std::fs::create_dir_all(&main).unwrap();
        let g = |d: &Path, a: &[&str]| assert!(Command::new("git").arg("-C").arg(d).args(a).output().unwrap().status.success(), "git {a:?}");
        g(&main, &["init", "-q", "-b", "main"]);
        g(&main, &["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one"]);
        let wt = base.join("wt");
        g(&main, &["worktree", "add", "-q", "-b", "dev/x", wt.to_str().unwrap()]);
        let (top, repo, branch) = worktree_facts(&wt).unwrap();
        let c = |p: &Path| std::fs::canonicalize(p).unwrap();
        assert_eq!(c(&top), c(&wt));
        assert_eq!(c(&repo), c(&main));
        assert_eq!(branch, "dev/x");
        assert!(worktree_facts(&base.join("nope")).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn harness_flags_parse_and_refuse_beside_command() {
        let a = parse(&s(&["/w/x", "--harness", "agy", "--ungated", "--prompt", "go"])).unwrap();
        assert_eq!((a.harness.as_deref(), a.ungated), (Some("agy"), true));
        let b = parse(&s(&["/w/x", "--profile", "local"])).unwrap();
        assert_eq!(b.profile.as_deref(), Some("local"));
        assert!(parse(&s(&["/w/x", "--harness"])).is_err());
        for extra in [&["--harness", "agy"][..], &["--profile", "p"][..]] {
            let mut v = s(&["/w/x", "--command", "c"]);
            v.extend(s(extra));
            assert!(parse(&v).unwrap_err().contains("--harness, --profile"), "{extra:?}");
        }
        let plain = parse(&s(&["/w/x", "--prompt", "go"])).unwrap();
        assert_eq!(launch_command(&plain, None, Path::new("/nowhere")).unwrap(), (claude_command(None, Some("go")), vec![]), "no flags, no registry read");
    }

    #[test]
    fn a_plan_root_refuses_a_non_claude_harness_unless_ungated() {
        let reg = crate::harness::Registry::load_from(None, None).unwrap();
        let agy = reg.pick(Some("agy")).unwrap();
        let top = Path::new("/w/x");
        let a = parse(&s(&["/w/x", "--harness", "agy", "--prompt", "go"])).unwrap();
        let e = launch_for(&a, None, top, &agy, Some("plan-x")).unwrap_err();
        assert!(e.contains("deep-plan plan-x") && e.contains("--ungated"), "{e}");
        let u = parse(&s(&["/w/x", "--harness", "agy", "--ungated", "--env", "K=v"])).unwrap();
        let (line, _) = launch_for(&u, None, top, &agy, Some("plan-x")).unwrap();
        assert!(line.starts_with("export K=v; ") && line.contains(" models mark --agent agy --harness agy --ungated; agy"), "{line}");
        let (free, _) = launch_for(&a, None, top, &agy, None).unwrap();
        assert!(free.ends_with("; agy --prompt-interactive go"), "{free}");
    }
}
