//! The seamux app's library side: what the binary and its integration tests
//! share. The window and its commands live in main.rs and shell.rs.

pub mod actions;
pub mod build_stamp;
pub mod chat_shell;
// The Connections page: today's ticket settings, read and changed (plan voyage-connections).
pub mod connections;
pub mod backend;
// Radar's reading lives in crew-core, so the seamux CLI runs it too
// (`seamux bosun context radar`); these paths stay for the app's callers.
pub use crew_core::codeowners;
pub mod frames;
pub mod ghostty;
pub mod github;
pub mod pane;
pub mod park;
pub mod pty;
pub use crew_core::radar;
pub mod reclaim;
pub mod review;
pub mod sessions;
// The whole app from the person's own phone, on the local network (plan phone-access).
pub mod phone;
// Sharing a pane with guests on other machines (plan share-session).
pub mod share;
pub mod tmux_feed;
pub mod tuck;
pub mod views;
// A voyage's hub page for claude.ai (plan voyages).
// Comments on that page, pulled and answered through a guarded claude run.
pub mod voyage_comments;
// The voyage's living page: its database documents and what moved (plan voyage-living-page).
pub mod voyage_live;
// A search in Notion or Google Drive from the chat's @ menu, through Claude's connectors.
pub mod online;
// Notion's calls, written out in full, and its answers (plan voyage-connections).
pub mod voyage_notion;
// A voyage's Notion page: its rows, what moved, and the turns that send it (plan voyage-connections).
pub mod voyage_notion_sync;
// The one claude session that writes every living page (plan voyage-sync-session).
pub mod voyage_session;
pub mod wall;
