//! The Connections page's commands (plan voyage-connections): thin wrappers
//! over seamux_app::connections, off the main thread.

use seamux_app::connections::{self, Env};
use serde_json::Value;

async fn blocking(f: impl FnOnce() -> Result<Value, String> + Send + 'static) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Every connection as a list of {id, on, value, missing}: `on` is whether it
/// is set up, `missing` what it still needs to work ("" for nothing).
#[seamux_ipc::command]
pub async fn connections_state() -> Result<Value, String> {
    blocking(|| Ok(connections::state(&connections::read(&Env::live()), crew_core::beads::binary().is_some()))).await
}

/// Set one connection (`id` as connections_state names it) to `value`:
/// "" or "false" turns it off. Answers the new state.
#[seamux_ipc::command]
pub async fn connections_set(id: String, value: String) -> Result<Value, String> {
    blocking(move || {
        let now = connections::set(&Env { path: crate::shell::login_path(), ..Env::live() }, &id, &value)?;
        Ok(connections::state(&now, crew_core::beads::binary().is_some()))
    })
    .await
}
