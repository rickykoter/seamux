//! A sibling tool's path. The bash tools (crew, crew-reclaim) run from their
//! path under the crew home.

use std::path::PathBuf;

/// A file under the crew home (CREW_HOME, else ~/.config/cmux/crew).
pub fn home_path(rel: &str) -> PathBuf {
    crew_core::home::crew_home().join(rel)
}
