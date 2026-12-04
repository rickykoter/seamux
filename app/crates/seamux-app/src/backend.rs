//! The app's backend: its own tmux, the only one there is.
//!
//! SEAMUX_BACKEND=cmux, left over from when the app could run on cmux, is
//! ignored with one note on stderr.

use std::sync::OnceLock;

use crew_core::backend::{tmux::TmuxBackend, Backend, Kind};

static TMUX: OnceLock<TmuxBackend> = OnceLock::new();

/// Which backend the app runs on: always tmux.
pub fn kind() -> Kind {
    Kind::Tmux
}

/// The app's backend.
pub fn get() -> Result<&'static dyn Backend, String> {
    Ok(TMUX.get_or_init(|| {
        note_stale_env(std::env::var("SEAMUX_BACKEND").ok().as_deref());
        TmuxBackend::default()
    }))
}

/// Say once that SEAMUX_BACKEND=cmux no longer does anything.
fn note_stale_env(v: Option<&str>) {
    if let Some(msg) = crew_core::backend::stale_env_note(v) {
        eprintln!("{msg}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_runs_on_tmux() {
        assert_eq!(kind(), Kind::Tmux);
    }
}
