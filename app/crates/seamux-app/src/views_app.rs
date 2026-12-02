//! The views' feed inside the app: the decisions, Wake rows and history the
//! hub (hub_app.rs) rebuilds when something they read changed, sent as
//! `views:frame` when they change, and the gap filler fed from the wall.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use crew_core::{history, notifications};
use seamux_app::views::{Feed, GapFill, Inputs, ViewsFrame};
use seamux_app::wall::Frame;
use tauri::{AppHandle, Emitter, Runtime};

static LAST: Mutex<Option<ViewsFrame>> = Mutex::new(None);

/// Rebuild the views now: a mute or tuck shows at once.
pub fn nudge() {
    crate::hub_app::wake("views");
}

static GAPS: OnceLock<Arc<GapFill>> = OnceLock::new();

fn gaps() -> &'static Arc<GapFill> {
    GAPS.get_or_init(|| Arc::new(GapFill::default()))
}

/// The wall calls this with each frame it sends.
pub fn observe(f: &Frame) {
    gaps().observe(&f.tiles, history::now_ms());
}

/// The views' state between passes.
pub struct Views {
    feed: Feed,
    sent: Option<ViewsFrame>,
    /// The panes last seen: the wall forgets its frame when an emit fails
    /// (so it resends), and decisions must not vanish meanwhile.
    tiles: Vec<seamux_app::wall::Tile>,
    pruned: Instant,
}

impl Views {
    pub fn new() -> Views {
        let feed = Feed::new_telling(Inputs::live(), Arc::new(nudge));
        // The first frame should already carry the plans and the Wake.
        feed.prime(std::time::Duration::from_secs(20));
        let _ = history::prune(feed.history_dir(), history::now_ms(), history::KEEP_DAYS);
        let _ = notifications::prune(&notifications::dir(), history::now_ms(), notifications::KEEP_DAYS);
        Views { feed, sent: None, tiles: Vec::new(), pruned: Instant::now() }
    }

    /// Write what the gap filler holds that is due. Cheap; every pass.
    pub fn flush(&self) {
        gaps().flush(self.feed.history_dir(), history::now_ms());
    }

    /// Build and send the frame if it changed.
    pub fn pass<R: Runtime>(&mut self, app: &AppHandle<R>) {
        let now = history::now_ms();
        if self.pruned.elapsed() >= std::time::Duration::from_secs(3600) {
            let _ = history::prune(self.feed.history_dir(), now, history::KEEP_DAYS);
            let _ = notifications::prune(&notifications::dir(), now, notifications::KEEP_DAYS);
            self.pruned = Instant::now();
        }
        if let Some(f) = crate::wall_app::last_frame() {
            self.tiles = f.tiles;
        }
        // The window moves in whole minutes: an open span's end and the
        // window's start would otherwise change at every build.
        let frame = self.feed.build(&self.tiles, now - now % 60_000);
        if self.sent.as_ref() != Some(&frame) {
            *LAST.lock().unwrap() = Some(frame.clone());
            match app.emit("views:frame", &frame) {
                Ok(()) => self.sent = Some(frame),
                Err(e) => eprintln!("seamux: views frame not sent: {e}"),
            }
        }
    }

    /// The soonest a pass has something to do with no change to hear of: a
    /// gap line to write, or a snooze that ends (ms since the epoch).
    pub fn due(&self) -> Option<u64> {
        let snooze = seamux_app::tuck::Store::live().load().into_iter().filter_map(|e| e.until).min();
        [gaps().due(), snooze].into_iter().flatten().min()
    }
}

/// The last views frame, for a page that loads after it was sent.
#[tauri::command]
pub fn views_frame() -> Option<ViewsFrame> {
    LAST.lock().unwrap().clone()
}
