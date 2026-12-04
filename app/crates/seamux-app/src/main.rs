//! The seamux app. Its sessions live in the app's own tmux
//! (seamux_app::backend). At start it lists the backend's workspaces, or
//! names why it can't, so a dead backend never means a blank window.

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
mod stop_app;
mod sync_watch;
mod tuck_app;
mod views_app;
mod wake_app;
mod wall_app;

use serde::Serialize;

/// What the page shows on load: the connection, or why there is none.
#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
enum Status {
    Connected {
        /// The app's backend: "tmux".
        backend: String,
        workspaces: Vec<Workspace>,
    },
    Failed {
        /// A short name the page can switch on.
        kind: String,
        /// The backend's own words, for the person reading.
        message: String,
    },
}

#[derive(Debug, Serialize, PartialEq)]
struct Workspace {
    id: String,
    r#ref: String,
    title: String,
}

/// The backend's status: its workspaces, or why not.
fn backend_status_of(kind: crew_core::backend::Kind, b: Result<&dyn crew_core::backend::Backend, String>) -> Status {
    match b.and_then(|b| b.workspaces()) {
        Ok(rows) => Status::Connected {
            backend: kind.name().into(),
            workspaces: rows.into_iter().map(|w| Workspace { r#ref: w.id.clone(), id: w.id, title: w.title }).collect(),
        },
        Err(message) => Status::Failed { kind: "backend".into(), message },
    }
}

/// Async so Tauri runs it off the main thread, and tmux's I/O goes to a
/// blocking worker: a hung backend must not freeze the window it would report on.
#[tauri::command]
async fn backend_status() -> Status {
    tauri::async_runtime::spawn_blocking(|| backend_status_of(seamux_app::backend::kind(), seamux_app::backend::get()))
        .await
        .unwrap_or_else(|e| Status::Failed { kind: "app".into(), message: e.to_string() })
}

/// Where node usually is when launchd's PATH lacks it: asdf, volta,
/// Homebrew (both prefixes), and ~/.local/bin for seamux's own links.
const NODE_DIRS: [&str; 5] = ["~/.asdf/shims", "~/.volta/bin", "/opt/homebrew/bin", "/usr/local/bin", "~/.local/bin"];

/// An app opened from Finder gets launchd's PATH (/usr/bin:/bin:...), where
/// node and git's helpers may be missing; the in-process crew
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

/// An app opened from Finder gets no locale either. Claude in a tmux session
/// started without a UTF-8 one would draw its UI wrong. Once, before any thread, as above.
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
            // Notifications, the wall, the views and banners, rebuilt when
            // something they read changed.
            hub_app::start(app.handle().clone());
            review_app::start(app.handle().clone());
            pr_watch::start(app.handle().clone());
            // Merged PRs landed by their land recipes (plan landing).
            land_watch::start_watch(app.handle().clone());
            // crew-sync on a tick and when a workspace opens or closes.
            sync_watch::start();
            // Armed sessions a usage limit stopped, continued at the reset.
            resume_watch::start(app.handle().clone());
            // Parked worktrees, closed once their turns end.
            park_watch::start(app.handle().clone());
            // A Bosun started once comes back after a reboot or a tmux
            // kill-server, so its loops run.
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
            wall_app::wall_jump,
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
            shell::open_away,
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
            bosun_app::bosun_report_run
        ])
        .build(tauri::generate_context!())
        .expect("seamux app failed to start")
        .run(|app, e| match e {
            // A clean quit stops a review's agents. A crash or SIGKILL skips
            // this; the saved pgid and its start time catch that next launch.
            tauri::RunEvent::Exit => review_app::stop_all(),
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

    #[test]
    fn a_subcommand_is_refused_and_flags_are_not() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(subcommand(&a(&["seamux-app", "crew-board-intent"])), Some("crew-board-intent"));
        assert_eq!(subcommand(&a(&["seamux-app"])), None);
        assert_eq!(subcommand(&a(&["seamux-app", "--at-login"])), None);
        assert_eq!(subcommand(&a(&["seamux-app", "-psn_0_12345"])), None);
    }

    #[test]
    fn a_backend_with_no_workspaces_or_none_at_all_says_so() {
        use crew_core::backend::Kind;
        let none = backend_status_of(Kind::Tmux, Err("the tmux backend is not built yet".into()));
        assert!(matches!(none, Status::Failed { ref kind, ref message } if kind == "backend" && message.contains("tmux")));
    }
}
