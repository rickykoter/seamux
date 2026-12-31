//! The Bosun's commands for the app's pages (bosun.ts: the ⌘5 tab, its rail
//! and the ⌘B drop-down; bosun_ask.ts: Ask the Bosun on Radar and Lookout).
//! Each wraps crew_core::bosun, so no page reads the Bosun's files itself.

use std::path::Path;

use crew_core::backend::tmux::TmuxBackend;
use crew_core::bosun::{self, launch, log, outbox, queue};
use serde_json::{json, Value};

/// Who an app-queued prompt is from, in its queue item.
const SOURCE: &str = "app";

/// The Bosun as the page sees it: crew_core::bosun::status_at's {ws, pane,
/// live, state, session, day, root}, plus the backend and whether the Bosun
/// has a row at all (`known`).
fn status_in(t: &TmuxBackend, dir: &Path) -> Result<Value, String> {
    let mut v = bosun::status_at(t, dir)?;
    let known = v["ws"].as_str().is_some_and(|w| !w.is_empty());
    v["backend"] = json!("tmux");
    v["tmux"] = json!(true);
    v["known"] = json!(known);
    Ok(v)
}

/// Whether the app should start the Bosun at launch: only once it has a
/// row (the person started it once) and no live pane. A Bosun never
/// started stays unstarted until the tab or ⌘B asks for it.
fn wants_revive(status: &Value) -> bool {
    status["tmux"] == true && status["known"] == true && status["live"] != true
}

/// One day of the answer log, and the days that have one (newest first),
/// so the rail can ask for the day before.
fn log_in(dir: &Path, day: Option<&str>) -> Result<Value, String> {
    let day = day.map(str::to_string).unwrap_or_else(today);
    let entries = log::list(dir, &day)?;
    Ok(json!({"day": day, "today": today(), "days": log::days(dir), "entries": entries}))
}

fn send_in(dir: &Path, text: &str) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("nothing to ask".into());
    }
    queue::enqueue(dir, text.trim(), SOURCE).map(|i| i.id)
}

/// Queue a run of report `id` now: the run's id. It goes through the
/// supervisor's source check like a scheduled run (bosun-reports' ADR).
fn report_run_in(dir: &Path, id: &str) -> Result<String, String> {
    bosun::reports::run_now(dir, id, launch::now_secs())
}

/// The outbox as the rail shows it: each waiting dispatch with its sha, and
/// the files that can't be read.
fn outbox_in(dir: &Path) -> Value {
    let (items, bad) = outbox::list(dir);
    json!({"items": items.iter().map(outbox::Item::json).collect::<Vec<_>>(), "bad": bad.iter().map(outbox::Bad::json).collect::<Vec<_>>()})
}

/// Send outbox item `id` as the card showed it (`sha`): what dispatch made.
fn outbox_send_in(dir: &Path, id: &str, sha: &str, run: impl FnOnce(&outbox::Item) -> Result<Value, String>) -> Result<Value, String> {
    outbox::send_with(dir, id, sha, run)
}

fn today() -> String {
    launch::local_day_hour(launch::now_secs()).0
}

fn status_now() -> Result<Value, String> {
    status_in(&TmuxBackend::default(), &bosun::config::dir())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    seamux_ipc::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Where the Bosun is and what it is doing.
#[seamux_ipc::command]
pub async fn bosun_status() -> Result<Value, String> {
    blocking(status_now).await
}

/// Run the Bosun as a chat or in a terminal (`view`): bosun.json keeps it,
/// and a running Bosun's Claude is restarted on the same conversation to
/// match, only while it is idle. Its status after.
#[seamux_ipc::command]
pub async fn bosun_view_set(view: String) -> Result<Value, String> {
    blocking(move || {
        let dir = bosun::config::dir();
        let s = status_now()?;
        let live = s["live"].as_bool() == Some(true);
        let differs = s["view"].as_str() != Some(view.as_str());
        if live && differs && s["state"].as_str() != Some("idle") {
            return Err("switch once the Bosun is idle: its Claude restarts on the same conversation".into());
        }
        bosun::config::set_view(&dir, &view)?;
        if live && differs {
            bosun::supervise::restart(s["pane"].as_str().unwrap_or_default())?;
        }
        status_now()
    })
    .await
}

/// Start the Bosun if it is not running, then its status.
#[seamux_ipc::command]
pub async fn bosun_ensure() -> Result<Value, String> {
    blocking(|| {
        bosun::ensure()?;
        status_now()
    })
    .await
}

/// A day of the answer log (today when `day` is absent).
#[seamux_ipc::command]
pub async fn bosun_log(day: Option<String>) -> Result<Value, String> {
    blocking(move || log_in(&bosun::config::dir(), day.as_deref())).await
}

/// Queue `text` for the Bosun; the supervisor types it at its next idle
/// turn. Returns the queue item's id.
#[seamux_ipc::command]
pub async fn bosun_send(text: String) -> Result<String, String> {
    blocking(move || send_in(&bosun::config::dir(), &text)).await
}

/// Run report `id` now (a report card's Run again): the run's id.
#[seamux_ipc::command]
pub async fn bosun_report_run(id: String) -> Result<String, String> {
    blocking(move || report_run_in(&bosun::config::dir(), &id)).await
}

/// The Bosun's waiting dispatches, for the rail's pinned group.
#[seamux_ipc::command]
pub async fn bosun_outbox() -> Result<Value, String> {
    blocking(|| Ok(outbox_in(&bosun::config::dir()))).await
}

/// Send a waiting dispatch from its card: refused when the file changed
/// after the card read it (`sha`).
#[seamux_ipc::command]
pub async fn bosun_outbox_send(id: String, sha: String) -> Result<Value, String> {
    blocking(move || {
        outbox_send_in(&bosun::config::dir(), &id, &sha, outbox::dispatch)
    })
    .await
}

/// Drop a waiting dispatch from its card, as the card showed it (`sha`).
#[seamux_ipc::command]
pub async fn bosun_outbox_drop(id: String, sha: String) -> Result<(), String> {
    blocking(move || outbox::drop(&bosun::config::dir(), &id, &sha)).await
}

/// At launch, on its own thread: bring back a Bosun that was started once
/// and is gone now (a reboot, a tmux kill-server), so its loops run again.
pub fn start() {
    std::thread::spawn(|| {
        let Ok(s) = status_now() else { return };
        if wants_revive(&s) {
            if let Err(e) = bosun::ensure() {
                eprintln!("seamux: could not bring the Bosun back: {e}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway folder for the Bosun's files and the tmux registry:
    /// never the person's own (L10).
    fn temp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("bosun-app-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_bosun_never_started_is_not_started_at_launch() {
        let d = temp("unknown");
        let s = status_in(&TmuxBackend::at(d.join("tmux")), &d).unwrap();
        assert_eq!(s["known"], false);
        assert!(!wants_revive(&s));
    }

    #[test]
    fn only_a_known_bosun_with_no_live_pane_is_revived() {
        let gone = json!({"tmux": true, "known": true, "live": false});
        let live = json!({"tmux": true, "known": true, "live": true});
        assert!(wants_revive(&gone));
        assert!(!wants_revive(&live));
    }

    #[test]
    fn send_queues_for_the_app_and_skips_blank_text() {
        let d = temp("send");
        assert!(send_in(&d, "  \n").is_err());
        let id = send_in(&d, " is PROJ-9 still blocked? ").unwrap();
        let w = queue::waiting(&d);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].id, id);
        assert_eq!(w[0].text, "is PROJ-9 still blocked?");
        assert_eq!(w[0].source, "app");
    }

    #[test]
    fn a_report_run_queues_its_placeholder() {
        let d = temp("report");
        let cfg = json!({"reports": [{"id": "morning", "at": "09:00", "sections": [{"title": "PRs", "via": ["cmd:gh"], "ask": "PRs waiting on me"}]}]});
        std::fs::write(d.join("bosun.json"), cfg.to_string()).unwrap();
        assert!(report_run_in(&d, "evening").is_err());
        let run = report_run_in(&d, "morning").unwrap();
        let w = queue::waiting(&d);
        assert_eq!((w.len(), w[0].id.as_str(), w[0].source.as_str()), (1, run.as_str(), "report:morning"));
    }

    #[test]
    fn the_outbox_lists_its_items_and_sends_one() {
        let d = temp("outbox");
        let i = outbox::add(&d, "3fa9c1", "shop", "retry-cap-3fa9c1", "From the Bosun, log 3fa9c1.\n\nRaise the cap.", 100).unwrap();
        let v = outbox_in(&d);
        assert_eq!((v["items"][0]["id"].as_str(), v["items"][0]["sha"].as_str()), (Some("3fa9c1"), Some(i.sha.as_str())));
        let made = outbox_send_in(&d, "3fa9c1", &i.sha, |_| Ok(json!({"workspace": "w1"}))).unwrap();
        assert_eq!(made["workspace"], "w1");
        assert_eq!(outbox_in(&d)["items"], json!([]));
    }

    #[test]
    fn the_log_reads_a_day_and_names_the_days_there_are() {
        let d = temp("log");
        let e = json!({"question": "what's open?", "answer": "3 PRs", "sources": [{"kind": "gh", "ref": "o/r#812", "label": "PR 812"}], "asker": "app"});
        let added = log::add(&d, &e).unwrap();
        let day = log::days(&d).first().cloned().unwrap();
        let v = log_in(&d, Some(&day)).unwrap();
        assert_eq!(v["day"], day);
        assert_eq!(v["entries"][0]["id"], added["id"]);
        assert_eq!(v["days"], json!([day]));
        assert!(log_in(&d, Some("not-a-day")).is_err());
    }
}
