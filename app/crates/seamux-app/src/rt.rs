//! The runtime the app's own code is built for. The shipped app runs on
//! Wry, the real window. The `bridge` feature (bridge.rs, dev only) swaps in
//! tauri's MockRuntime, so the same commands answer a browser over
//! localhost with no window, tray or hotkey.

#[cfg(feature = "bridge")]
pub type Rt = tauri::test::MockRuntime;
#[cfg(not(feature = "bridge"))]
pub type Rt = tauri::Wry;

/// An app handle on that runtime: what the watches and the commands that
/// take one hold.
pub type AppHandle = tauri::AppHandle<Rt>;

/// Under the bridge a banner is not shown: it becomes a line in
/// $SEAMUX_BRIDGE_DIR/banners.jsonl, and this returns true so the caller
/// stops there. The notification plugin is not on the bridge's builder, so
/// nothing may reach it. In the shipped app it returns false.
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
