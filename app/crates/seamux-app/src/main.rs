//! The seamux app. Its sessions live in a backend picked at launch
//! (seamux_app::backend): cmux behind its socket, or the app's own tmux. At
//! start it lists the backend's workspaces, or names why it can't, so a
//! dead backend never means a blank window.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bg_app;
mod board_app;
mod bosun_app;
mod clip_app;
mod held_app;
mod hub_app;
mod land_watch;
mod links_app;
mod newws_app;
mod notify_app;
mod migrate_app;
mod pane_app;
mod pr_watch;
mod pty_app;
mod radar_app;
mod doctor_app;
mod diff_app;
mod dialogs_app;
mod focus_log;
mod reclaim_app;
mod resume;
mod resume_app;
mod park_watch;
mod resume_watch;
mod review_app;
mod shell;
mod share_app;
mod stop_app;
mod sync_watch;
mod tuck_app;
mod views_app;
mod wake_app;
mod wall_app;

use serde::Serialize;
use serde_json::Value;

/// What the page shows on load: the connection, or why there is none.
#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
enum Status {
    Connected {
        /// The backend the app picked at launch: "cmux" or "tmux".
        backend: String,
        transport: String,
        access_mode: Option<String>,
        workspaces: Vec<Workspace>,
    },
    Failed {
        /// A short name the page can switch on.
        kind: String,
        /// cmux's own words, for the person reading.
        message: String,
    },
}

#[derive(Debug, Serialize, PartialEq)]
struct Workspace {
    id: String,
    r#ref: String,
    title: String,
}

fn failed(err: &cmux::Error) -> Status {
    let kind = match err {
        cmux::Error::Unavailable(_) | cmux::Error::Io(_) | cmux::Error::Closed => "unavailable",
        cmux::Error::Refused { code, .. } if code == "method_not_found" => "missing_method",
        cmux::Error::Refused { .. } => "refused",
        cmux::Error::Cli { .. } => "cli",
        cmux::Error::BadHandle(_) => "bad_handle",
        cmux::Error::Protocol(_) => "protocol",
    };
    Status::Failed { kind: kind.into(), message: err.to_string() }
}

/// The workspace rows from `workspace.list`, whichever transport answered:
/// the socket wraps them in `{"workspaces": [...]}`, the CLI may not.
fn workspaces_from(v: &Value) -> Vec<Workspace> {
    let rows = v.get("workspaces").unwrap_or(v);
    let field = |w: &Value, k: &str| w.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    rows.as_array()
        .map(|a| {
            a.iter()
                .map(|w| Workspace { id: field(w, "id"), r#ref: field(w, "ref"), title: field(w, "title") })
                .collect()
        })
        .unwrap_or_default()
}

fn status_of(conn: Result<cmux::Cmux, cmux::Error>) -> Status {
    let c = match conn {
        Ok(c) => c,
        Err(e) => return failed(&e),
    };
    match c.workspace_list(None) {
        Ok(v) => Status::Connected {
            backend: "cmux".into(),
            transport: match c.transport() {
                cmux::Transport::Socket(_) => "socket".into(),
                cmux::Transport::Cli(_) => "cli".into(),
            },
            access_mode: c.access_mode(),
            workspaces: workspaces_from(&v),
        },
        Err(e) => failed(&e),
    }
}

/// The status of a backend other than cmux: its workspaces, or why not.
fn backend_status_of(kind: crew_core::backend::Kind, b: Result<&dyn crew_core::backend::Backend, String>) -> Status {
    match b.and_then(|b| b.workspaces()) {
        Ok(rows) => Status::Connected {
            backend: kind.name().into(),
            transport: kind.name().into(),
            access_mode: None,
            workspaces: rows.into_iter().map(|w| Workspace { r#ref: w.id.clone(), id: w.id, title: w.title }).collect(),
        },
        Err(message) => Status::Failed { kind: "backend".into(), message },
    }
}

/// Async so Tauri runs it off the main thread, and the socket I/O goes to a
/// blocking worker: a hung backend must not freeze the window it would report on.
#[tauri::command]
async fn backend_status() -> Status {
    use crew_core::backend::Kind;
    tauri::async_runtime::spawn_blocking(|| match seamux_app::backend::kind() {
        Kind::Cmux => status_of(cmux::Cmux::connect()),
        k => backend_status_of(k, seamux_app::backend::get()),
    })
        .await
        .unwrap_or_else(|e| Status::Failed { kind: "app".into(), message: e.to_string() })
}

/// Where node usually is when launchd's PATH lacks it: asdf, volta,
/// Homebrew (both prefixes), and ~/.local/bin for seamux's own links.
const NODE_DIRS: [&str; 5] = ["~/.asdf/shims", "~/.volta/bin", "/opt/homebrew/bin", "/usr/local/bin", "~/.local/bin"];

/// An app opened from Finder gets launchd's PATH (/usr/bin:/bin:...), where
/// node, git's helpers and the cmux CLI may be missing; the in-process crew
/// calls need them. Once, before any thread: the usual places first, and
/// only if node is in none of them, the login shell's PATH (an interactive
/// shell, since asdf and nvm hook in from .zshrc), capped at two seconds.
fn adopt_login_path() {
    let old = std::env::var("PATH").unwrap_or_default();
    let has_node = |path: &str| path.split(':').any(|d| std::path::Path::new(d).join("node").is_file());
    if has_node(&old) {
        return;
    }
    let home = crew_core::py::home();
    let known: Vec<String> = NODE_DIRS
        .iter()
        .map(|d| d.strip_prefix("~/").map(|r| home.join(r).to_string_lossy().into_owned()).unwrap_or_else(|| d.to_string()))
        .filter(|d| std::path::Path::new(d).is_dir() && !old.split(':').any(|o| o == d))
        .collect();
    let with_known = [known.join(":"), old.clone()].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(":");
    if has_node(&with_known) {
        std::env::set_var("PATH", with_known);
        return;
    }
    let shell = crew_core::py::env_or("SHELL").unwrap_or_else(|| "/bin/zsh".into());
    let Some((0, out, _)) = crew_core::py::run(&shell, &["-ilc", "printf '%s' \"$PATH\""], std::time::Duration::from_secs(2)) else {
        return;
    };
    // The last line: a login shell may print a banner before it.
    let login = out.lines().last().unwrap_or("").trim();
    if !login.is_empty() {
        std::env::set_var("PATH", if old.is_empty() { login.to_string() } else { format!("{login}:{old}") });
    }
}

/// An app opened from Finder gets no locale either. cmux's `local-tmux start`
/// cannot verify the session it made without a UTF-8 one, and Claude in that
/// session would draw its UI wrong. Once, before any thread, as above.
fn adopt_utf8_locale() {
    let set = |k: &str| std::env::var(k).is_ok_and(|v| !v.is_empty());
    if !["LC_ALL", "LC_CTYPE", "LANG"].iter().any(|k| set(k)) {
        std::env::set_var("LANG", "en_US.UTF-8");
    }
}

/// A subcommand the app was started with (`seamux-app crew-board-intent`),
/// if any. The app takes only flags (--at-login, macOS's -psn_*): a
/// subcommand belongs to the seamux CLI, and opening a window for it would
/// start another app.
fn subcommand(args: &[String]) -> Option<&str> {
    args.get(1).map(String::as_str).filter(|a| !a.starts_with('-'))
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(sub) = subcommand(&args) {
        eprintln!("seamux-app: {sub:?} is a seamux CLI command; the app does not run it");
        std::process::exit(2);
    }
    adopt_login_path();
    adopt_utf8_locale();
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        // A Wake row's image or video by its id, streamed in ranges, so the
        // Wake's preview can show big files and seek in videos.
        .register_asynchronous_uri_scheme_protocol(wake_app::SCHEME, |_ctx, req, responder| {
            std::thread::spawn(move || responder.respond(wake_app::wakefile(&req)));
        })
        .setup(|app| {
            shell::install(app)?;
            // What is running, for a landing that waits on it: the commit
            // this app was built from (plan landing).
            seamux_app::build_stamp::write(&crew_core::home::xdg_cache());
            // The board's server, on this app's backend.
            std::thread::spawn(|| {
                shell::ensure_intent();
            });
            // A tunnel a crash left running (plan share-session): stop it.
            std::thread::spawn(seamux_app::share::tunnel::stop_left_over);
            // Notifications on the tmux backend; cmux posts its own.
            // The wall, the views and banners, rebuilt when something they
            // read changed (tmux only).
            hub_app::start(app.handle().clone());
            review_app::start(app.handle().clone());
            share_app::start(app.handle().clone());
            pr_watch::start(app.handle().clone());
            // Merged PRs landed by their land recipes (plan landing).
            land_watch::start_watch(app.handle().clone());
            // crew-sync on a tick and when a workspace opens or closes, on
            // tmux only: on cmux, crew-listen does it.
            sync_watch::start();
            // Armed sessions a usage limit stopped, continued at the reset.
            resume_watch::start(app.handle().clone());
            // Parked worktrees, closed once their turns end.
            park_watch::start(app.handle().clone());
            // A Bosun started once comes back after a reboot or a tmux
            // kill-server, so its loops run (tmux only).
            bosun_app::start();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            backend_status,
            notify_app::notify_looking,
            notify_app::notify_review_looking,
            notify_app::notify_take_link,
            shell::intent_server,
            shell::scenarios_key,
            shell::intent_page,
            shell::hide_overlay,
            shell::focus_away,
            focus_log::focus_tab,
            wall_app::wall_frame,
            wall_app::wall_reply,
            wall_app::wall_jump,
            wall_app::move_native,
            wall_app::workspace_sessions,
            wall_app::session_last_exchange,
            wall_app::session_resume,
            wall_app::desk_cleanup_plan,
            wall_app::desk_cleanup_run,
            review_app::review_jobs,
            review_app::review_start,
            review_app::review_findings,
            review_app::review_fix,
            review_app::review_post,
            review_app::review_push,
            review_app::review_remove,
            review_app::review_stop_orphan,
            review_app::review_suggest,
            review_app::review_others,
            review_app::review_other_findings,
            review_app::review_other_post,
            pane_app::open_url,
            pane_app::copy_text,
            clip_app::clip_read,
            bg_app::bg_shells,
            bg_app::bg_stop,
            stop_app::pane_stop,
            stop_app::pane_stop_cancel,
            held_app::pane_held,
            held_app::held_act,
            land_watch::landing_get,
            land_watch::land_act,
            land_watch::landing_prs,
            land_watch::landing_log,
            land_watch::ship_view,
            land_watch::ship_merge,
            land_watch::ship_watch_stop,
            links_app::link_file,
            pane_app::open_in_vscode,
            pane_app::term_look,
            pty_app::pty_native,
            pty_app::pty_attach,
            pty_app::pty_write,
            pty_app::pty_resize,
            pty_app::pty_detach,
            pty_app::pty_leave_scroll,
            pty_app::pty_paths,
            pty_app::pty_scroll,
            pty_app::pty_seen,
            pty_app::pty_shell,
            pty_app::pty_shell_run,
            pty_app::pty_line_key,
            pty_app::pty_workspace,
            pane_app::open_in_editor,
            migrate_app::migrate_offers,
            migrate_app::migrate_apply,
            migrate_app::migrate_forget,
            pane_app::gh_card,
            doctor_app::doctor_scan,
            doctor_app::doctor_fix,
            doctor_app::doctor_fix_safe,
            doctor_app::doctor_rows,
            doctor_app::doctor_archive,
            doctor_app::doctor_restore,
            doctor_app::doctor_forget,
            doctor_app::doctor_resume,
            diff_app::board_diff,
            reclaim_app::reclaim_check,
            reclaim_app::reclaim_run,
            reclaim_app::reclaim_fix,
            reclaim_app::reclaim_claude,
            pty_app::pty_reset,
            pty_app::native_session,
            views_app::views_frame,
            board_app::board_state,
            board_app::board_act,
            radar_app::radar_frame,
            shell::open_in_cmux,
            wake_app::wake_data,
            wake_app::wake_prs,
            wake_app::wake_reviews,
            wake_app::wake_plans,
            wake_app::wake_charts,
            wake_app::wake_open,
            wake_app::wake_keep,
            wake_app::wake_keep_all,
            wake_app::wake_publish,
            wake_app::home_dir,
            wake_app::wake_file,
            tuck_app::tuck_set,
            resume_app::resume_set,
            resume_app::resume_list,
            tuck_app::tuck_restore,
            tuck_app::tuck_unmute_all,
            newws_app::new_ws_options,
            newws_app::new_ws_create,
            bosun_app::bosun_status,
            bosun_app::bosun_ensure,
            bosun_app::bosun_log,
            bosun_app::bosun_send,
            bosun_app::bosun_report_run,
            bosun_app::bosun_outbox,
            bosun_app::bosun_outbox_send,
            bosun_app::bosun_outbox_drop,
            share_app::share_start,
            share_app::share_stop,
            share_app::share_state,
            share_app::share_answer,
            share_app::share_kick,
            share_app::share_new_links
        ])
        .build(tauri::generate_context!())
        .expect("seamux app failed to start")
        .run(|app, e| match e {
            // A clean quit stops a review's agents. A crash or SIGKILL skips
            // this; the saved pgid and its start time catch that next launch.
            // A share's tunnel goes too: nothing stays exposed after quit.
            tauri::RunEvent::Exit => {
                review_app::stop_all();
                seamux_app::share::tunnel::stop_all();
            }
            // seamux://focus links (crew-resume, the sweep, a board in a browser).
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                for u in urls {
                    notify_app::open_link(app, u.as_str());
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_subcommand_is_refused_and_flags_are_not() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(subcommand(&a(&["seamux-app", "crew-board-intent"])), Some("crew-board-intent"));
        assert_eq!(subcommand(&a(&["seamux-app"])), None);
        assert_eq!(subcommand(&a(&["seamux-app", "--at-login"])), None);
        assert_eq!(subcommand(&a(&["seamux-app", "-psn_0_12345"])), None);
    }

    #[test]
    fn rows_from_the_socket_shape() {
        let v = json!({"workspaces": [{"id": "A-1", "ref": "workspace:1", "title": "one", "extra": 1}]});
        assert_eq!(
            workspaces_from(&v),
            vec![Workspace { id: "A-1".into(), r#ref: "workspace:1".into(), title: "one".into() }]
        );
    }

    #[test]
    fn rows_from_a_bare_array() {
        let v = json!([{"id": "B", "ref": "workspace:2"}]);
        assert_eq!(workspaces_from(&v)[0].title, "");
        assert_eq!(workspaces_from(&json!({})), vec![]);
    }

    #[test]
    fn errors_are_named() {
        let down = failed(&cmux::Error::Unavailable("no socket at /tmp/x".into()));
        assert!(matches!(down, Status::Failed { ref kind, .. } if kind == "unavailable"));
        let missing = failed(&cmux::Error::Refused { code: "method_not_found".into(), message: "workspace.list".into() });
        assert!(matches!(missing, Status::Failed { ref kind, .. } if kind == "missing_method"));
    }

    #[test]
    fn a_backend_with_no_workspaces_or_none_at_all_says_so() {
        use crew_core::backend::Kind;
        let none = backend_status_of(Kind::Tmux, Err("the tmux backend is not built yet".into()));
        assert!(matches!(none, Status::Failed { ref kind, ref message } if kind == "backend" && message.contains("tmux")));
    }

    #[test]
    fn status_through_fakecmux() {
        // The CLI transport, handed fakecmux directly: the whole
        // connect-and-list path with no cmux app and no process-wide env.
        let fake = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../crew/tools/fakecmux.py");
        let dir = std::env::temp_dir().join(format!("seamux-app-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = cmux::Cmux::open(cmux::Transport::Cli(fake))
            .map(|c| c.with_cli_env("FAKE_CMUX_DIR", dir.to_str().unwrap()));
        let s = status_of(conn);
        let _ = std::fs::remove_dir_all(&dir);
        match s {
            Status::Connected { backend, transport, .. } => {
                assert_eq!(backend, "cmux");
                assert_eq!(transport, "cli");
            }
            Status::Failed { kind, message } => panic!("fakecmux status failed: {kind}: {message}"),
        }
    }
}
