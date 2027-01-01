//! crew's shared modules, ported from the Python every port calls into:
//! pricing, costs, typesafe, workspaces, cachefacts, families, dp_engine and
//! asked, plus where crew's files are (`home`) and the Python-compatible
//! output (`pyjson`, `py`) every port prints with.
//!
//! Each module with a Python CLI is a `seamux <basename>` tool (`TOOLS`) with
//! the Python's args, stdin, stdout, exit codes and files written. The Python
//! stays until the family's cutover; the probes run either implementation.

pub mod ask_local;
pub mod asked;
pub mod backend;
pub mod beads;
pub mod bgshells;
pub mod bosun;
pub mod cachefacts;
pub mod chat;
pub mod claude_update;
pub mod codeowners;
pub mod colors;
pub mod costs;
pub mod doctor;
pub mod dp_engine;
pub mod families;
pub mod held;
pub mod landed;
pub mod landing;
pub mod filefind;
pub mod focus;
pub mod githead;
pub mod delegate;
pub mod deliver;
pub mod harness;
pub mod history;
pub mod home;
pub mod ident;
pub mod limits;
pub mod macos;
pub mod md5;
pub mod notifications;
pub mod ollama;
pub mod plan_rows;
pub mod pricing;
pub mod prs;
pub mod published;
pub mod py;
pub mod pyjson;
pub mod radar;
pub mod runs;
pub mod share_channel;
pub mod share_log;
pub mod status;
pub mod tmuxutil;
pub mod tucked;
pub mod typesafe;
pub mod upgrade;
pub mod watch;
pub mod workspace_open;
pub mod workspaces;
pub mod worktree;

pub use home::{crew_home, crew_local};

/// The seamux tools this crate provides, by the Python script's basename.
pub const TOOLS: &[(&str, fn(&[String]) -> i32)] = &[
    ("ask-local", ask_local::main),
    ("asked", asked::main),
    ("bosun", bosun::main),
    ("cachefacts", cachefacts::main),
    ("chat-model", chat::model::main),
    ("chat-relay", chat::relay::main),
    ("chat-visual", chat::visual::main),
    ("chat-send", deliver::send_main),
    ("chat-tail", deliver::tail_main),
    ("costs", costs::main),
    ("families", families::main),
    ("delegate", delegate::main),
    ("models", harness::main),
    ("notify", notifications::main),
    ("pricing", pricing::main),
    ("runs", runs::main),
    ("share-channel", share_channel::main),
    ("typesafe", typesafe::main),
    ("workspace-doctor", doctor::main),
    ("workspace-open", workspace_open::main),
    ("workspaces", workspaces::main),
];
