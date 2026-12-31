//! Share a pane with people on other machines, tmate-style (plan
//! share-session). The server (server.rs) gives each admitted guest a tmux
//! client of its own; invites (invite.rs) are two tokens, read-write and
//! read-only, and every join also needs the host's Allow; ws.rs is the
//! WebSocket codec the server speaks; tunnel.rs runs the Cloudflare quick
//! tunnel that carries guests from other networks to it, and tunnel_dns.rs
//! waits until its name can be looked up; pages.rs serves the
//! workspace's plan and review pages, read from disk, to admitted guests;
//! chat.rs is what a shared chat pane's guests see and may do (plan chat-share).

pub mod chat;
pub mod invite;
pub mod pages;
pub mod prompts;
pub mod extras;
pub mod server;
pub mod transcript;
pub mod tunnel;
pub mod tunnel_dns;
pub mod ws;

pub use invite::Level;
pub use server::{GuestView, KnockView, Options, Share, ShareState};
pub use tunnel::Tunnel;
