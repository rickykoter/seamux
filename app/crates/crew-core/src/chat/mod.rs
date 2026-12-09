//! Chat panes: a Claude Code session driven headless over stream-json and
//! drawn as a chat in the Dock, instead of a terminal.
//!
//! `model` turns claude's stream-json into the versioned events every chat
//! reader uses.

pub mod model;
pub mod relay;
/// T3 Code's extras (plan chat-t3): turn snapshots.
pub mod t3;
/// `seamux chat-visual`: the MCP server a chat's visual replies come from.
pub mod visual;

pub use model::{Body, Event, Parser, TurnStatus, VERSION};
