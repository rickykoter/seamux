//! The runtime handle the app's commands and watches hold.
//!
//! Backed by `seamux-ipc` (Tauri-free): the native Swift/AppKit shell plugs in
//! via C-ABI callbacks (`ffi.rs`), while the dev-only HTTP/SSE bridge
//! (`bridge.rs`) plugs in its own `Host` implementation with no window, tray,
//! or hotkey.

pub use seamux_ipc::{AppHandle, Emitter};

pub mod assets {
    include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));
}

/// Under the bridge a banner is not shown: it becomes a line in
/// $SEAMUX_BRIDGE_DIR/banners.jsonl, and this returns true so the caller
/// stops there. In the shipped app it returns false.
pub fn bridged_banner(kind: &str, title: &str, body: &str, extra: serde_json::Value) -> bool {
    #[cfg(feature = "bridge")]
    {
        crate::bridge::banner(kind, title, body, extra);
        true
    }
    #[cfg(not(feature = "bridge"))]
    {
        let _ = (kind, title, body, extra);
        false
    }
}
