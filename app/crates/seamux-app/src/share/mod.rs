//! Share a pane with people on other machines, tmate-style (plan
//! share-session). The server (server.rs) gives each admitted guest a tmux
//! client of its own; invites (invite.rs) are two tokens, read-write and
//! read-only, and every join also needs the host's Allow; ws.rs is the
//! WebSocket codec the server speaks.

pub mod invite;
pub mod server;
pub mod ws;

pub use invite::Level;
pub use server::{GuestView, KnockView, Options, Share, ShareState};
