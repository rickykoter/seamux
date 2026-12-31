//! The board, built in the app: the same ranked state crew-board-intent serves
//! at /board, built by the hub (hub_app.rs) when what it reads changed and sent
//! to the Dock as `hub:board`; a click comes back as board_act, which acts on
//! the row as /do does, resolved from the board just built (never the page).

use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};

use crew_core::pyjson;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Runtime};

/// The last board sent, and what a viewer would see change in it.
static LAST: Mutex<Option<(String, Value)>> = Mutex::new(None);

static ASK: OnceLock<Mutex<Sender<()>>> = OnceLock::new();

/// Have the board built again soon. A build reads every worktree's git state
/// and the plans, so it runs on a thread of its own: the hub's wall and banners
/// never wait on it, and a burst of asks is one build (review f2).
pub fn wanted() {
    if let Some(tx) = ASK.get() {
        let _ = tx.lock().unwrap_or_else(|p| p.into_inner()).send(());
    }
}

/// Start the builder.
pub fn start<R: Runtime>(app: AppHandle<R>) {
    let (tx, rx) = channel::<()>();
    if ASK.set(Mutex::new(tx)).is_err() {
        return;
    }
    crew_board::git_kept::start();
    std::thread::spawn(move || {
        crew_core::macos::set_utility_qos();
        while rx.recv().is_ok() {
            // What was asked while the last build ran is this one.
            while rx.try_recv().is_ok() {}
            build(&app);
        }
    });
}

/// Build the board, write its click table, and send it if its rows or
/// notifications changed (the clock alone changes nothing a viewer sees).
fn build<R: Runtime>(app: &AppHandle<R>) {
    let built = std::panic::catch_unwind(|| {
        crew_board::state::build(&crew_board::state::Opts { screens: false, fast: false, selected: None, fixture: None, fixture_panes: None })
    });
    let Ok(d) = built else { return eprintln!("seamux: the board's build panicked; it is tried again at the next change") };
    crew_board::state::write_targets(&d);
    let seen = pyjson::dumps(&Value::Array(vec![d["rows"].clone(), d["notes"].clone()]));
    let mut last = LAST.lock().unwrap_or_else(|p| p.into_inner());
    if last.as_ref().is_some_and(|(s, _)| *s == seen) {
        return;
    }
    match app.emit("hub:board", &d) {
        Ok(()) => *last = Some((seen, d)),
        Err(e) => eprintln!("seamux: board not sent: {e}"),
    }
}

/// The last board, for a page that loads after it was sent.
#[tauri::command]
pub fn board_state() -> Option<Value> {
    LAST.lock().unwrap_or_else(|p| p.into_inner()).as_ref().map(|(_, d)| d.clone())
}

/// A click on the board: `action` on row `row` (its id in the click table the
/// last build wrote), with `extra` as the chip gave it. -> {ok, detail}.
#[tauri::command]
pub async fn board_act(action: String, row: String, extra: String) -> Value {
    if !crew_board::act::ACTIONS.contains(&action.as_str()) {
        return json!({"ok": false, "detail": "unknown action"});
    }
    let done = tauri::async_runtime::spawn_blocking(move || {
        let r = crew_board::act::targets().get(&row).and_then(Value::as_object).cloned().unwrap_or_default();
        if r.is_empty() && action != "sync" {
            return (false, "unknown row".to_string());
        }
        crew_board::act::act(&action, &r, &extra)
    })
    .await;
    let (ok, detail) = done.unwrap_or_else(|e| (false, e.to_string()));
    // The click may have changed what the board shows (a sync, a go): built
    // again now, whatever else it wakes (review f4).
    wanted();
    json!({"ok": ok, "detail": detail})
}
