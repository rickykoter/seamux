//! The Claude Code update watch: the Dock card that offers the upgrade
//! (ui/updatecard.ts), and the restarts that move each session onto it
//! (crew_core::claude_update has the rules).
//!
//! The wall marks each Claude pane whose screen shows the update notice
//! (wall::noticed). While one does and no approved upgrade covers it, the
//! card offers Upgrade. Only the person's click runs `brew upgrade
//! claude-code@latest`, once (a second click while it runs is refused), and
//! the build it installed is recorded (claude_update::Record).
//!
//! Then, every 30 seconds, each Claude terminal pane whose process still
//! runs an older build is looked at. One that passes every check (at rest,
//! cold cache, not in focus) is checked again and restarted with `claude
//! --resume`, at most one per tick, and the app waits for Claude to come
//! back on the new build. Each restart, and each one that fails, goes in
//! the notification log; a pane that failed is not tried again. The card
//! lists the panes that wait and why. Once none is left the record goes.
//! Chat panes are left alone: their relay has no focus signal yet.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::Duration;

use crew_core::backend::tmux::TmuxBackend;
use crew_core::backend::Backend;
use crew_core::claude_update::{self as cu, Env, Record, Restart};
use crew_core::status::Pane;
use seamux_app::wall::Tile;
use serde::Serialize;
use seamux_ipc::Emitter;

use crate::rt::AppHandle;

/// How often panes are checked while an approved upgrade is rolling out.
pub const TICK: Duration = Duration::from_secs(30);
/// Wait between checks when no upgrade is active.
const IDLE: Duration = Duration::from_secs(300);

static WAKE: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());

fn is_active() -> bool {
    UPGRADING.load(Ordering::Relaxed) || cu::load(&crew_core::home::xdg_cache()).is_some()
}

fn poke() {
    let (m, cv) = &WAKE;
    *m.lock().unwrap_or_else(|p| p.into_inner()) = true;
    cv.notify_all();
}

/// Wake the update watch only while it is sleeping in IDLE (no upgrade in
/// progress and no approved rollout record). Active rollouts keep their full
/// TICK spacing between pane restarts.
pub fn poke_idle() {
    if !is_active() {
        poke();
    }
}

fn nap(d: Duration) {
    let (m, cv) = &WAKE;
    let g = m.lock().unwrap_or_else(|p| p.into_inner());
    let (mut g, _) = cv.wait_timeout_while(g, d, |woke| !*woke).unwrap_or_else(|p| p.into_inner());
    *g = false;
}
/// How long a restarted Claude has to come back on the new build.
const CONFIRM: Duration = Duration::from_secs(20);

/// One pane on the card.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Row {
    pub pane: String,
    pub name: String,
    pub why: String,
}

/// What the Dock card shows.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Card {
    /// Offer the upgrade: a session shows the notice and no approved
    /// upgrade covers it.
    pub offer: bool,
    /// Sessions showing the notice.
    pub noticed: usize,
    /// The upgrade is running.
    pub upgrading: bool,
    /// The approved upgrade's version, while sessions move onto it.
    pub version: Option<String>,
    /// Sessions still on the old build, each with what holds it.
    pub waiting: Vec<Row>,
    pub restarted: usize,
    /// Sessions whose restart failed: not tried again.
    pub failed: Vec<Row>,
    /// Why the last upgrade failed.
    pub error: Option<String>,
}

static UPGRADING: AtomicBool = AtomicBool::new(false);
static LATER: AtomicBool = AtomicBool::new(false);

fn card() -> &'static Mutex<Card> {
    static C: OnceLock<Mutex<Card>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn error() -> &'static Mutex<Option<String>> {
    static E: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    E.get_or_init(Default::default)
}

/// One look at a time: the loop and a look after an upgrade never overlap.
fn ticking() -> &'static Mutex<()> {
    static T: OnceLock<Mutex<()>> = OnceLock::new();
    T.get_or_init(Default::default)
}

fn name(t: &Tile) -> String {
    if t.workspace_title.is_empty() { t.label.clone() } else { t.workspace_title.clone() }
}

/// The build the Claude in pane `surface` runs, as the kernel holds it.
/// Ok(None) when the pane is gone or runs no Claude (it quit to the shell);
/// Err when tmux, ps or lsof could not say this time.
fn read_exe(t: &TmuxBackend, surface: &str) -> Result<Option<PathBuf>, ()> {
    let Some(target) = t.target(surface).map_err(|_| ())? else { return Ok(None) };
    let (_, tty) = crew_core::backend::tmux::main_pane(&target).ok_or(())?;
    let Some(&pid) = cu::claude_pids(&tty).ok_or(())?.first() else { return Ok(None) };
    cu::exe_of(pid).map(Some).ok_or(())
}

fn exe_in(t: &TmuxBackend, surface: &str) -> Option<PathBuf> {
    read_exe(t, surface).ok().flatten()
}

/// A line in the notification log (the board's footer, the app's search).
fn log(t: &Tile, title: String, body: String) {
    crew_core::notifications::record(crew_core::notifications::Entry {
        ws: t.workspace.clone(), pane: t.surface.clone(), kind: "update".into(),
        title, body, shown: false, why: "logged".into(), source: "app".into(), ..Default::default()
    });
}

/// Restart `tile`'s pane when it is still at rest, and wait for Claude to
/// come back on `r`'s build. Ok(false) when a check held it back after all.
fn restart(t: &TmuxBackend, env: &Env, tile: &Tile, r: &Record) -> Result<bool, String> {
    let cwd = tile.cwd.clone();
    let line = |p: &Pane| crew_core::harness::resume_for(Some(p), Some(&p.session), (!cwd.is_empty()).then(|| Path::new(&cwd)));
    match cu::restart_at_rest(t, env, &tile.surface, &tile.cwd, &line)? {
        Restart::Held(_) => Ok(false),
        Restart::Resumed(_) => {
            let until = std::time::Instant::now() + CONFIRM;
            while std::time::Instant::now() < until {
                if exe_in(t, &tile.surface).is_some_and(|e| !cu::stale(&e, Path::new(&r.exe))) {
                    return Ok(true);
                }
                std::thread::sleep(Duration::from_secs(1));
            }
            Err(format!("Claude did not come back on {} within {}s", r.version, CONFIRM.as_secs()))
        }
    }
}

/// One look: work out the card, and restart at most one pane.
fn tick(app: &AppHandle) {
    let _l = ticking().lock().unwrap_or_else(|p| p.into_inner());
    let files = crew_core::home::xdg_cache();
    let Some(frame) = crate::wall_app::last_frame() else { return };
    let t = TmuxBackend::default();
    let noticed = seamux_app::wall::noticed();
    let panes: Vec<&Tile> = frame.tiles.iter()
        .filter(|x| x.agent.as_deref() == Some("claude") && x.state != "ended")
        .filter(|x| !cu::pane_file(&files, &x.surface).is_some_and(|p| p.is_chat()))
        .collect();
    let mut rec = cu::load(&files);
    let showing: Vec<&&Tile> = panes.iter().filter(|x| noticed.contains(&x.surface.to_uppercase())).collect();
    // A notice from a session already on the approved build is a newer update.
    let offer = !showing.is_empty() && match &rec {
        None => true,
        Some(r) => showing.iter().any(|x| exe_in(&t, &x.surface).is_some_and(|e| !cu::stale(&e, Path::new(&r.exe)))),
    };
    let mut c = Card {
        offer: offer && !LATER.load(Ordering::Relaxed),
        noticed: showing.len(),
        upgrading: UPGRADING.load(Ordering::Relaxed),
        error: error().lock().unwrap_or_else(|p| p.into_inner()).clone(),
        ..Default::default()
    };
    if let Some(r) = rec.as_mut() {
        // Asked at each check, so the one right before a restart sees a click made since.
        let focused = |s: &str| crate::notify_app::looking_at().is_some_and(|l| l.eq_ignore_ascii_case(s));
        let home = crew_core::py::home();
        let env = Env { files: &files, home: &home, setting_ms: cu::setting(&crew_board::usage::crew_local()),
                        focused: &focused, now: crew_core::history::now_ms() };
        let (mut unread, mut tried) = (0, false);
        for tile in &panes {
            let id = tile.surface.to_uppercase();
            if r.failed.contains(&id) {
                c.failed.push(Row { pane: id, name: name(tile), why: "its restart failed".into() });
                continue;
            }
            let e = match read_exe(&t, &tile.surface) {
                Ok(Some(e)) => e,
                // No Claude runs there (it quit to the shell): nothing to move.
                Ok(None) => continue,
                // tmux, ps or lsof failed this once: keep the record for the next look.
                Err(()) => { unread += 1; continue }
            };
            if !cu::stale(&e, Path::new(&r.exe)) {
                continue;
            }
            let why = match cu::look_now(&t, &env, &tile.surface) {
                Err(why) => why,
                Ok((_, Some(h))) => h.why(),
                Ok((_, None)) if tried => "next in line".into(),
                // relaunch needs the folder; trying without it would mark the pane failed.
                Ok((_, None)) if !tile.cwd.starts_with('/') => "its folder is not known yet".into(),
                Ok((_, None)) => {
                    tried = true;
                    match restart(&t, &env, tile, r) {
                        Ok(true) => {
                            r.restarted.push(id);
                            log(tile, format!("{} · restarted on Claude Code {}", name(tile), r.version),
                                "Its session resumed. It was at rest and its prompt cache had gone cold.".into());
                            continue;
                        }
                        Ok(false) => "it moved as it was restarted".into(),
                        Err(why) => {
                            r.failed.push(id.clone());
                            log(tile, format!("{} · did not restart on Claude Code {}", name(tile), r.version), format!("{why}. It is not tried again."));
                            c.failed.push(Row { pane: id, name: name(tile), why });
                            continue;
                        }
                    }
                }
            };
            c.waiting.push(Row { pane: id, name: name(tile), why });
        }
        c.restarted = r.restarted.len();
        // A restart can take 20s: Stop or a new upgrade may have replaced the
        // record since this tick loaded it, and that one wins.
        if cu::load(&files).map(|x| x.at) != Some(r.at) {
            c = Card { offer: c.offer, noticed: c.noticed, upgrading: c.upgrading, error: c.error, ..Default::default() };
        } else if c.waiting.is_empty() && c.failed.is_empty() && unread == 0 {
            // Every session runs the approved build.
            cu::clear(&files);
        } else {
            let _ = cu::save(&files, r);
            // A pane that could not be read keeps the record, not the card.
            if !(c.waiting.is_empty() && c.failed.is_empty()) {
                c.version = Some(r.version.clone());
            }
        }
    }
    let mut cur = card().lock().unwrap_or_else(|p| p.into_inner());
    if *cur != c {
        *cur = c.clone();
        drop(cur);
        let _ = app.emit("claude-update", &c);
    }
}

/// The watch's loop, started with the other watches.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        crew_core::macos::set_background_qos();
        loop {
            {
                let (m, _) = &WAKE;
                *m.lock().unwrap_or_else(|p| p.into_inner()) = false;
            }
            tick(&app);
            nap(if is_active() { TICK } else { IDLE });
        }
    });
}

/// The card as the last look left it.
#[seamux_ipc::command]
pub fn claude_update_card() -> Card {
    card().lock().unwrap_or_else(|p| p.into_inner()).clone()
}

/// Run the upgrade the person approved: `brew upgrade claude-code@latest`,
/// once. Returns the version installed.
#[seamux_ipc::command]
pub async fn claude_update_go(app: AppHandle) -> Result<String, String> {
    if UPGRADING.swap(true, Ordering::SeqCst) {
        return Err("the upgrade is already running".into());
    }
    let a = app.clone();
    std::thread::spawn(move || tick(&a));
    let out = seamux_ipc::async_runtime::spawn_blocking(cu::upgrade).await.map_err(|e| e.to_string());
    let out = match out {
        Ok(Ok((exe, version))) => {
            let r = Record { at: crew_core::history::now_ms(), version: version.clone(), exe: exe.to_string_lossy().into_owned(), ..Default::default() };
            let saved = seamux_ipc::async_runtime::spawn_blocking(move || {
                let _l = ticking().lock().unwrap_or_else(|p| p.into_inner());
                cu::save(&crew_core::home::xdg_cache(), &r)
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|x| x);
            crew_core::notifications::record(crew_core::notifications::Entry {
                kind: "update".into(), title: format!("Claude Code upgraded to {version}"),
                body: "Each session restarts on it once it is at rest and its prompt cache has gone cold.".into(),
                shown: false, why: "logged".into(), source: "app".into(), ..Default::default()
            });
            saved.map(|_| version)
        }
        Ok(Err(e)) | Err(e) => Err(e),
    };
    *error().lock().unwrap_or_else(|p| p.into_inner()) = out.as_ref().err().cloned();
    UPGRADING.store(false, Ordering::SeqCst);
    poke();
    out
}

/// Not now: the card stops offering the upgrade until the app restarts.
#[seamux_ipc::command]
pub fn claude_update_later(app: AppHandle) {
    LATER.store(true, Ordering::Relaxed);
    std::thread::spawn(move || tick(&app));
}

/// Stop restarting sessions onto the approved upgrade: the record goes,
/// and the sessions still on the old build stay as they are.
#[seamux_ipc::command]
pub fn claude_update_stop(app: AppHandle) {
    cu::clear(&crew_core::home::xdg_cache());
    *error().lock().unwrap_or_else(|p| p.into_inner()) = None;
    std::thread::spawn(move || tick(&app));
}
