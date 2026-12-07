//! The launch prompt's commands: which tmux panes lost with their server can
//! restart, and carrying one out (crew_core::backend::migrate).
//!
//! An apply names an offer by kind and pane; the offers are read again and
//! only one the app found itself is carried out, so the page cannot ask for
//! a restart the app did not offer.

use std::collections::HashMap;

use crew_core::backend::migrate::{self, Offer};
use crew_core::backend::tmux::TmuxBackend;
use crew_core::backend::Backend;
use serde_json::Value;

fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> impl std::future::Future<Output = Result<T, String>> {
    async move { tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())? }
}

/// Every offer: the tmux panes lost with their server, to restart, each
/// marked tucked when tucked.json tucks its worktree (by its cwd's root,
/// as tuck.rs keys it). Err when the gone panes cannot be read: the
/// banner must not take a failed read for "nothing waits".
fn offers() -> Result<Vec<Offer>, String> {
    let t = TmuxBackend::default();
    let state = crew_core::status::pane_dir();
    let pane = |id: &str| crew_core::status::read(&state, id);
    let titles: HashMap<String, String> = t.workspaces().unwrap_or_default().into_iter().map(|w| (w.id.to_ascii_uppercase(), w.title)).collect();
    let title = |ws: &str| titles.get(&ws.to_ascii_uppercase()).cloned().unwrap_or_default();
    let quiet = std::fs::read_to_string(&seamux_app::tuck::Store::live().file)
        .map(|text| crew_core::tucked::levels(&text, crew_core::history::now_ms()))
        .unwrap_or_default();
    let tucked = |cwd: &str| !quiet.is_empty() && quiet.get(&seamux_app::tuck::root_of(cwd)).is_some_and(|q| q.level == "tuck");
    let gone = t.gone()?;
    Ok(migrate::restart_offers(&gone, &title, &pane, &tucked))
}

/// What the launch prompt lists; [] when nothing waits.
#[tauri::command]
pub async fn migrate_offers() -> Result<Vec<Value>, String> {
    blocking(|| Ok(offers()?.iter().map(Offer::to_json).collect())).await
}

/// Carry out the offer of `kind` for `pane`. Err says why not (busy, gone).
#[tauri::command]
pub async fn migrate_apply(kind: String, pane: String) -> Result<String, String> {
    blocking(move || {
        let o = offers()?
            .into_iter()
            .find(|o| o.kind.name() == kind && o.pane.eq_ignore_ascii_case(&pane))
            .ok_or_else(|| "that session is no longer on offer".to_string())?;
        migrate::apply(&TmuxBackend::default(), &o)
    })
    .await
}

/// Forget a gone pane, offered or not: the banner's decline, or the doctor
/// dropping one that can never restart. It is not offered again.
#[tauri::command]
pub async fn migrate_forget(pane: String) -> Result<(), String> {
    blocking(move || {
        // Any gone pane, offered or not: one with no session to resume is
        // never offered, and would otherwise wait in gone[] for good.
        let t = TmuxBackend::default();
        if !t.gone()?.iter().any(|(id, _, _)| id.eq_ignore_ascii_case(&pane)) {
            return Err("that pane is not waiting for a restart".into());
        }
        t.forget(&pane)
    })
    .await
}
