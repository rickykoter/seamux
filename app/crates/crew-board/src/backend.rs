//! The intent server's backend: the seamux app's tmux, the only one there is.

use std::sync::OnceLock;

use crew_core::backend::{Backend, Kind};

static TMUX: OnceLock<crew_core::backend::tmux::TmuxBackend> = OnceLock::new();

/// Use `kind`, as the process that runs this crate already picked it (the
/// seamux app): true when it is tmux, the one backend this server reads.
pub fn adopt(kind: Kind) -> bool {
    kind == Kind::Tmux
}

/// Which backend this server reads.
pub fn kind() -> Kind {
    Kind::Tmux
}

/// The tmux backend.
pub fn tmux() -> &'static dyn Backend {
    TMUX.get_or_init(crew_core::backend::tmux::TmuxBackend::default)
}
