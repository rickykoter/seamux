//! The regatta app. Its sessions live in the app's own tmux
//! (seamux_app::backend). At start it lists the backend's workspaces, or
//! names why it can't, so a dead backend never means a blank window.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Under the bridge the window, tray and hotkey code is built but never run.
#![cfg_attr(feature = "bridge", allow(dead_code))]

/// The app's commands: one list for the shipped app and the bridge
/// (bridge.rs), so the bridge answers with exactly what ships. Defined
/// before the modules, so bridge.rs can use it.
macro_rules! handlers {
    () => {
        tauri::generate_handler![
            crate::backend_status,
            crate::disk_access::disk_access,
            crate::disk_access::disk_access_open,
            crate::disk_access::disk_access_later,
            crate::notify_app::notify_looking,
            crate::notify_app::notify_review_looking,
            crate::notify_app::notify_take_link,
            crate::shell::intent_server,
            crate::shell::scenarios_key,
            crate::shell::intent_page,
            crate::shell::hide_overlay,
            crate::shell::focus_away,
            crate::focus_log::focus_tab,
            crate::wall_app::wall_frame,
            crate::wall_app::wall_heard,
            crate::wall_app::workspace_sessions,
            crate::wall_app::session_last_exchange,
            crate::wall_app::session_resume,
            crate::wall_app::desk_cleanup_plan,
            crate::wall_app::desk_cleanup_run,
            crate::review_app::review_jobs,
            crate::review_app::review_start,
            crate::review_app::review_profiles,
            crate::review_app::review_findings,
            crate::review_app::review_fix,
            crate::review_app::review_post,
            crate::review_app::review_push,
            crate::review_app::review_remove,
            crate::review_app::review_stop_orphan,
            crate::review_app::review_suggest,
            crate::review_app::review_others,
            crate::review_app::review_other_findings,
            crate::review_app::review_other_post,
            crate::pane_app::open_url,
            crate::pane_app::copy_text,
            crate::clip_app::clip_read,
            crate::clip_app::chat_read_images,
            crate::bg_app::bg_shells,
            crate::bg_app::bg_stop,
            crate::stop_app::pane_stop,
            crate::stop_app::pane_stop_cancel,
            crate::held_app::pane_held,
            crate::held_app::held_act,
            crate::land_watch::landing_get,
            crate::land_watch::land_act,
            crate::land_watch::landing_prs,
            crate::land_watch::landing_log,
            crate::land_watch::ship_view,
            crate::land_watch::ship_merge,
            crate::land_watch::ship_watch_stop,
            crate::links_app::link_file,
            crate::links_app::link_media,
            crate::pane_app::open_in_vscode,
            crate::pane_app::open_in_finder,
            crate::pane_app::term_look,
            crate::chat_app::chat_start,
            crate::chat_app::chat_attach,
            crate::chat_app::chat_detach,
            crate::chat_app::chat_reset,
            crate::chat_app::chat_resume, crate::chat_app::chat_to_terminal, crate::chat_app::chat_from_terminal, crate::chat_app::chat_restart,
            crate::chat_flow_app::flow_plan, crate::chat_flow_app::flow_open_gate, crate::chat_flow_app::flow_check_run, crate::chat_flow_app::flow_grade, crate::chat_flow_app::flow_review, crate::chat_flow_app::flow_finding_op, crate::chat_flow_app::flow_chart, crate::chat_flow_app::chat_chart_news, crate::chat_flow_app::flow_chart_op, crate::chat_flow_app::chat_chart_send, crate::chat_flow_app::chart_keep,
            crate::chat_app::chat_cache,
            crate::chat_app::chat_send, crate::chat_app::chat_steer,
            crate::chat_app::chat_answer,
            crate::chat_app::chat_cancel,
            crate::chat_app::chat_send_now,
            crate::chat_app::chat_interrupt,
            crate::chat_app::chat_band,
            crate::chat_app::chat_set,
            crate::chat_app::chat_remote,
            crate::chat_app::chat_color,
            crate::chat_shell_app::chat_shell_run, crate::chat_shell_app::chat_shell_follow, crate::chat_shell_app::chat_shell_running,
            crate::chat_btw_app::chat_btw, crate::chat_btw_app::chat_btw_follow,
            crate::chat_shell_app::chat_shell_stop, crate::chat_shell_app::chat_shell_show, crate::chat_shell_app::chat_shell_known,
            crate::chat_turns_app::chat_diff, crate::chat_turns_app::chat_review_turn, crate::chat_turns_app::chat_refs, crate::chat_turns_app::chat_usage, crate::chat_turns_app::chat_revert, crate::chat_turns_app::chat_visual_put,
            crate::chat_prompt_app::chat_prompt_engineer,
            crate::chat_lanes_app::chat_run,
            crate::chat_files_app::chat_files, crate::chat_files_app::chat_file_peek, crate::chat_sessions_app::chat_sessions,
            crate::chat_online_app::chat_online, crate::chat_online_app::chat_artifacts, crate::chat_online_app::chat_online_state, crate::chat_online_app::chat_online_stop,
            crate::chat_github_app::chat_github, crate::chat_github_app::chat_github_search,
            crate::pty_app::pty_native,
            crate::pty_app::pty_attach,
            crate::pty_app::pty_write,
            crate::pty_app::pty_resize,
            crate::pty_app::pty_detach,
            crate::pty_app::pty_leave_scroll,
            crate::pty_app::pty_paths,
            crate::pty_app::pty_scroll,
            crate::pty_app::pty_seen,
            crate::pty_app::pty_shell,
            crate::pty_app::pty_shell_run,
            crate::pty_app::pty_line_key,
            crate::pty_app::pty_workspace,
            crate::pty_app::pty_fit,
            crate::pty_app::pty_history,
            crate::pane_app::open_in_editor,
            crate::migrate_app::migrate_offers,
            crate::migrate_app::migrate_apply,
            crate::migrate_app::migrate_forget,
            crate::pane_app::gh_card,
            crate::pane_app::chat_ticket_refs,
            crate::pane_app::chat_resolve_paths,
            crate::doctor_app::doctor_scan,
            crate::doctor_app::doctor_fix,
            crate::doctor_app::doctor_fix_safe,
            crate::doctor_app::doctor_rows,
            crate::doctor_app::doctor_archive,
            crate::doctor_app::doctor_restore,
            crate::doctor_app::doctor_forget,
            crate::doctor_app::doctor_resume,
            crate::diff_app::board_diff,
            crate::reclaim_app::reclaim_check,
            crate::reclaim_app::reclaim_run,
            crate::reclaim_app::reclaim_fix,
            crate::reclaim_app::reclaims_list,
            crate::reclaim_app::reclaims_fetch,
            crate::reclaim_app::reclaim_claude,
            crate::pty_app::pty_reset,
            crate::pty_app::native_session,
            crate::views_app::views_frame,
            crate::board_app::board_state,
            crate::board_app::board_act,
            crate::radar_app::radar_frame,
            crate::shell::open_away,
            crate::wake_app::wake_data,
            crate::wake_app::wake_prs,
            crate::wake_app::wake_reviews,
            crate::wake_app::wake_plans,
            crate::wake_app::wake_charts,
            crate::wake_app::wake_open,
            crate::connections_app::connections_state,
            crate::connections_app::connections_set,
            crate::voyage_notion_app::notion_state,
            crate::voyage_notion_app::notion_check,
            crate::voyage_notion_app::notion_find,
            crate::voyage_notion_app::notion_save,
            crate::voyage_notion_app::notion_disconnect,
            crate::voyage_notion_app::notion_voyage,
            crate::voyage_notion_app::notion_preview,
            crate::voyage_notion_app::notion_sync,
            crate::voyage_notion_app::notion_new_page,
            crate::voyage_notion_app::notion_keep,
            crate::voyage_notion_app::notion_session_state,
            crate::voyage_notion_app::notion_session_answer,
            crate::voyage_app::voyage_list,
            crate::voyage_app::voyage_show,
            crate::voyage_app::voyage_new,
            crate::voyage_app::voyage_add,
            crate::voyage_app::voyage_unadd,
            crate::voyage_app::voyage_remove,
            crate::voyage_app::voyage_restore,
            crate::voyage_app::voyage_feed,
            crate::voyage_app::voyage_unfeed,
            crate::voyage_app::voyage_unmake,
            crate::voyage_app::voyage_publish_preview,
            crate::voyage_app::voyage_publish,
            crate::voyage_app::voyage_sync_now,
            crate::voyage_app::voyage_keep_sync,
            crate::voyage_app::voyage_session_state,
            crate::voyage_app::voyage_session_answer,
            crate::voyage_app::voyage_threads,
            crate::voyage_app::voyage_pull,
            crate::voyage_app::voyage_reply,
            crate::voyage_app::voyage_workspaces,
            crate::wake_app::wake_keep,
            crate::wake_app::wake_publish,
            crate::wake_app::home_dir,
            crate::wake_app::wake_file,
            crate::tuck_app::tuck_set,
            crate::resume_app::resume_set,
            crate::update_watch::claude_update_card,
            crate::update_watch::claude_update_go,
            crate::update_watch::claude_update_later,
            crate::update_watch::claude_update_stop,
            crate::resume_app::resume_list,
            crate::tuck_app::tuck_restore,
            crate::tuck_app::tuck_unmute_all,
            crate::newws_app::new_ws_options,
            crate::newws_app::new_session_view_get,
            crate::newws_app::new_session_view_set,
            crate::newws_app::new_ws_models,
            crate::newws_app::new_ws_beads_ready,
            crate::newws_app::new_ws_create,
            crate::newws_app::workspace_rename,
            crate::bosun_app::bosun_status,
            crate::bosun_app::bosun_view_set,
            crate::bosun_app::bosun_ensure,
            crate::bosun_app::bosun_log,
            crate::bosun_app::bosun_send,
            crate::bosun_app::bosun_report_run,
            crate::bosun_app::bosun_outbox,
            crate::bosun_app::bosun_outbox_send,
            crate::bosun_app::bosun_outbox_drop,
            crate::phone_app::phone_state,
            crate::phone_app::phone_on,
            crate::phone_app::phone_setup,
            crate::phone_app::phone_answer,
            crate::phone_app::phone_remove,
            crate::phone_app::phone_new_certificate,
            crate::share_app::share_start,
            crate::share_app::share_stop,
            crate::share_app::share_state,
            crate::share_app::share_answer,
            crate::share_app::share_kick,
            crate::share_app::share_drop,
            crate::share_app::share_channel_restart,
            crate::share_app::share_turn_clear,
            crate::share_app::share_extras,
            crate::share_app::share_new_links
        ]
    };
}

mod chat_app;
mod chat_shell_app;
mod chat_btw_app;
mod chat_flow_app;
mod chat_turns_app;
mod chat_files_app;
mod chat_github_app;
mod chat_online_app;
mod chat_sessions_app;
mod chat_prompt_app;
mod chat_lanes_app;
mod bg_app;
mod board_app;
#[cfg(feature = "bridge")]
mod bridge;
mod rt;
mod bosun_app;
mod clip_app;
mod connections_app;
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
mod disk_access;
mod focus_log;
mod reclaim_app;
mod resume;
mod resume_app;
mod park_watch;
mod resume_watch;
mod update_watch;
mod review_app;
mod shell;
mod phone_app;
mod share_app;
mod sleep_watch;
mod stop_app;
mod sync_watch;
mod tuck_app;
mod views_app;
mod voyage_app;
mod voyage_notion_app;
mod voyage_sync;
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

/// The build stamp and start_background, for the bridge. The shipped app does
/// each itself: the second waits for Full Disk Access.
#[cfg(feature = "bridge")]
fn start_watches(app: &rt::AppHandle) {
    // What is running, for a landing that waits on it: the commit
    // this app was built from (plan landing).
    seamux_app::build_stamp::write(&crew_core::home::xdg_cache());
    start_background(app);
}

/// What the app runs beside its window: the board's server, the notifier, and
/// the watches.
fn start_background(app: &rt::AppHandle) {
    // The board's server, on this app's backend.
    std::thread::spawn(|| {
        shell::ensure_intent();
    });
    // A tunnel a crash left running (plan share-session): stop it.
    std::thread::spawn(seamux_app::share::tunnel::stop_left_over);
    // Notifications, the wall, the views and banners, rebuilt when
    // something they read changed.
    hub_app::start(app.clone());
    review_app::start(app.clone());
    share_app::start(app.clone());
    // The person's own phones, when they left phone access on (plan phone-access).
    phone_app::start(app.clone());
    pr_watch::start(app.clone());
    // Merged PRs landed by their land recipes (plan landing).
    land_watch::start_watch(app.clone());
    // crew-sync on a tick and when a workspace opens or closes.
    sync_watch::start();
    // Armed sessions a usage limit stopped, continued at the reset.
    resume_watch::start(app.clone());
    // Sessions moved onto a Claude Code upgrade the person approved.
    update_watch::start(app.clone());
    // Parked worktrees, closed once their turns end.
    park_watch::start(app.clone());
    // Quiet chats put to sleep: their claude stops until the next message.
    sleep_watch::start();
    // Voyages' living pages, kept in sync (plan voyage-living-page) by one
    // claude session (plan voyage-sync-session).
    voyage_app::session_start(app.clone());
    voyage_sync::start();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(sub) = subcommand(&args) {
        eprintln!("seamux-app: {sub:?} is a seamux CLI command; the app does not run it");
        std::process::exit(2);
    }
    adopt_login_path();
    adopt_utf8_locale();
    // The dev-only bridge: the same commands and watches on MockRuntime,
    // answering a browser over 127.0.0.1 (bridge.rs). Never returns.
    #[cfg(feature = "bridge")]
    bridge::run();
    #[cfg(not(feature = "bridge"))]
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        // A Wake row's image or video by its id, streamed in ranges, so the
        // Wake's preview can show big files and seek in videos.
        .register_asynchronous_uri_scheme_protocol(wake_app::SCHEME, |_ctx, req, responder| {
            std::thread::spawn(move || responder.respond(wake_app::wakefile(&req)));
        })
        // Local image or video paths clicked in Chat, streamed in ranges.
        .register_asynchronous_uri_scheme_protocol(links_app::MEDIA_SCHEME, |_ctx, req, responder| {
            std::thread::spawn(move || responder.respond(links_app::linkmedia(&req)));
        })
        // A chat's visual reply (chat-visual's show), on its own origin.
        .register_uri_scheme_protocol(chat_turns_app::VISUAL_SCHEME, |_ctx, req| chat_turns_app::visual_page(&req))
        .setup(|app| {
            shell::install(app)?;
            // The build stamp at once, so a landing waiting on this app
            // does not wait on the Full Disk Access card too.
            seamux_app::build_stamp::write(&crew_core::home::xdg_cache());
            // What starts processes waits for Full Disk Access or "Not now"
            // (disk_access.rs), so no folder prompt comes up meanwhile.
            let handle = app.handle().clone();
            disk_access::start_or_hold(move || {
                start_background(&handle);
                // A Bosun started once comes back after a reboot or a tmux
                // kill-server, so its loops run.
                bosun_app::start();
            });
            Ok(())
        })
        .channel_interceptor(|_, id, index, body| phone_app::stream(id, index, body))
        .invoke_handler(handlers!())
        .build(tauri::generate_context!())
        .expect("the regatta app failed to start")
        .run(|app, e| match e {
            // A clean quit stops a review's agents. A crash or SIGKILL skips
            // this; the saved pgid and its start time catch that next launch.
            // A share's tunnel goes too: nothing stays exposed after quit.
            tauri::RunEvent::Exit => {
                review_app::stop_all();
                chat_online_app::quit();
                seamux_app::share::tunnel::stop_all();
                // While its phones are still here: a socket that closes takes
                // its terminals off the list by itself.
                pty_app::quit();
                phone_app::quit();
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
