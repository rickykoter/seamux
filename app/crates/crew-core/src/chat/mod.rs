//! Chat panes: a Claude Code session driven headless over stream-json and
//! drawn as a chat in the Dock, instead of a terminal.
//!
//! `model` turns claude's stream-json into the versioned events every chat
//! reader uses.

/// Agent Client Protocol (ACP) driver for non-Claude chat harnesses (`agy acp`).
pub mod acp;
/// The band above the prompt that mods draw into, served to the pages.
pub mod band;
/// A resumed session's earlier turns, read from its transcript.
pub mod history;
pub mod model;
pub mod relay;
/// What a chat pane adds per turn: snapshots, diffs, revert and steering.
pub mod turns;
/// `seamux chat-visual`: the MCP server a chat's visual replies come from.
pub mod visual;

pub use model::{Body, Event, Parser, TaskUsage, TurnStatus, WorkflowAgent, WorkflowPhase, WorkflowProgress, VERSION};
