//! crew's Claude-side tools in Rust: the settings writers, the status line
//! and the hook events.
//!
//! Each tool is `seamux <name>`, named for the Python script it replaces,
//! with that script's args, stdin, stdout, exit codes and files written.
//! The Python stays until the family's cutover; hooks_probe runs either.

pub mod agents;
pub mod asked_hook;
pub mod events;
pub mod merge_settings;
pub mod options;
pub mod progress;
pub mod pyval;
pub mod spawn;
pub mod statusline;
pub mod unicode;

/// The seamux tools this crate provides, by the Python script's basename.
pub const TOOLS: &[(&str, fn(&[String]) -> i32)] = &[
    ("asked-hook", asked_hook::main),
    ("crew-hook", events::main),
    ("merge_settings", merge_settings::main),
    ("options", options::main),
    ("statusline", statusline::main),
];
