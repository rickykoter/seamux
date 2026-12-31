//! Full Disk Access, asked once.
//!
//! Everything the app starts (the login shell, tmux and the Claude sessions
//! in it, crew-sync, gh, git) asks macOS for folder access in the app's
//! name, so without Full Disk Access macOS put up a prompt for Downloads,
//! Documents, Photos or a network volume whenever one of them touched it,
//! and each prompt took focus. macOS shows no dialog for Full Disk Access:
//! the person turns the app on in System Settings. So at launch, when the
//! app does not have it and the person has not said "Not now", the
//! background work waits and the Dock shows a card (ui/diskaccess.ts) with
//! a button to that settings pane. A grant, or "Not now" (kept on disk),
//! starts it.
//!
//! The grant lasts across installs only because install.sh signs the app
//! with a certificate of its own (sign_app): macOS keeps a grant against
//! the app's designated requirement, which an ad-hoc build changes.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

/// The settings pane the card's button opens.
const PANE: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

/// A file only Full Disk Access may read. Opening it without access fails
/// with "operation not permitted" and shows no prompt.
#[cfg(not(feature = "bridge"))]
fn probe() -> PathBuf {
    crew_core::py::home().join("Library/Application Support/com.apple.TCC/TCC.db")
}

/// Whether the app has Full Disk Access. A probe file that is missing, or
/// an error other than a refusal, counts as access: the card is only for a
/// refusal macOS itself gave.
pub fn granted() -> bool {
    #[cfg(feature = "bridge")]
    return true;
    #[cfg(not(feature = "bridge"))]
    match std::fs::File::open(probe()) {
        Ok(_) => true,
        Err(e) => e.kind() != std::io::ErrorKind::PermissionDenied,
    }
}

/// Where "Not now" is kept: beside the app's other settings, not in a cache
/// macOS may purge.
fn later_file() -> PathBuf {
    crew_core::home::crew_local().join("disk-access-later")
}

pub fn said_later() -> bool {
    later_file().exists()
}

/// Whether the background work starts at launch, or waits for the card.
pub fn starts_now(granted: bool, said_later: bool) -> bool {
    granted || said_later
}

type Start = Box<dyn FnOnce() + Send>;

/// The background work held back at launch, run once by the first of a
/// grant seen or "Not now".
fn held() -> &'static Mutex<Option<Start>> {
    static HELD: OnceLock<Mutex<Option<Start>>> = OnceLock::new();
    HELD.get_or_init(Mutex::default)
}

/// Run `start` now when it may start, else hold it for the card.
pub fn start_or_hold(start: impl FnOnce() + Send + 'static) {
    if starts_now(granted(), said_later()) {
        start();
    } else {
        eprintln!("seamux: no Full Disk Access yet; the background work waits for the Dock's card");
        *held().lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(start));
    }
}

/// Run the held work, if any is still held.
fn release() {
    let start = held().lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(start) = start {
        start();
    }
}

#[derive(Serialize)]
pub struct State {
    /// The app has Full Disk Access.
    granted: bool,
    /// The card should show: no access, and no "Not now" yet.
    ask: bool,
}

/// The card's state. Asked again while the settings pane is open: a grant
/// seen here starts the held work at once.
#[seamux_ipc::command]
pub fn disk_access() -> State {
    let g = granted();
    if g {
        release();
    }
    State { granted: g, ask: !starts_now(g, said_later()) }
}

/// Open the Full Disk Access pane in System Settings.
#[seamux_ipc::command]
pub fn disk_access_open() -> Result<(), String> {
    let ok = std::process::Command::new("/usr/bin/open").arg(PANE).status().map_err(|e| e.to_string())?.success();
    if ok { Ok(()) } else { Err("System Settings did not open".into()) }
}

/// "Not now": kept, so the card does not come back, and the held work starts.
#[seamux_ipc::command]
pub fn disk_access_later() -> Result<(), String> {
    let f = later_file();
    if let Some(d) = f.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    std::fs::write(&f, "").map_err(|e| e.to_string())?;
    release();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_work_waits_only_without_access_and_without_not_now() {
        assert!(starts_now(true, false));
        assert!(starts_now(false, true));
        assert!(starts_now(true, true));
        assert!(!starts_now(false, false));
    }

    #[test]
    fn held_work_runs_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let n = Arc::new(AtomicUsize::new(0));
        let m = n.clone();
        *held().lock().unwrap() = Some(Box::new(move || {
            m.fetch_add(1, Ordering::SeqCst);
        }));
        release();
        release();
        assert_eq!(n.load(Ordering::SeqCst), 1);
    }
}
