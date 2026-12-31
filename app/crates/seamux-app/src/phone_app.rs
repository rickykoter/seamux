//! Phone access as the app runs it (plan phone-access): the one `Phone`, on
//! the person's Keychain and settings, and the commands the setup sheet
//! calls. Every change goes to the page as `phone:state` (a phone::View).

use std::sync::{Arc, Mutex, OnceLock};

use crate::rt::AppHandle;
use seamux_app::phone::cert::KeyBox;
use seamux_app::phone::store::Store;
use seamux_app::phone::{Options, Phone, View};
use tauri::Emitter;

static PHONE: OnceLock<Phone> = OnceLock::new();

/// The dev bridge never opens the person's Keychain.
#[cfg(any(feature = "bridge", not(target_os = "macos")))]
fn keys() -> Arc<dyn KeyBox> {
    Arc::new(seamux_app::phone::cert::MemoryBox::default())
}

#[cfg(not(any(feature = "bridge", not(target_os = "macos"))))]
fn keys() -> Arc<dyn KeyBox> {
    use seamux_app::phone::cert::Keychain;
    Arc::new(Keychain { service: Keychain::SERVICE })
}

/// Make the one `Phone`, and start its server if the person left it on. Off
/// the calling thread: the first read of Keychain may wait on the person.
pub fn start(app: AppHandle) {
    let mut opts = Options::new(Store::at(Store::default_path()), keys());
    let assets = app.clone();
    opts.assets = Some(Arc::new(move |path: &str| {
        let a = assets.asset_resolver().get(path.to_string())?;
        // For a missing file the resolver answers with the app's own
        // index.html: only phone.html may be HTML.
        if path != "phone.html" && a.mime_type.starts_with("text/html") {
            return None;
        }
        // Nor may a missing phone.html be it.
        if path == "phone.html" && assets.asset_resolver().get("index.html".into()).is_some_and(|i| i.bytes == a.bytes) {
            return None;
        }
        Some((a.bytes, a.mime_type))
    }));
    opts.on_change = Arc::new(move || tell(&app));
    let phone = Phone::new(opts);
    if PHONE.set(phone).is_ok() {
        std::thread::spawn(|| {
            if let Some(p) = PHONE.get() {
                p.launch();
            }
        });
    }
}

/// Send the page the state, one at a time, so an older one never lands last.
fn tell(app: &AppHandle) {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(p) = PHONE.get() {
        let _ = app.emit("phone:state", p.view());
    }
}

/// The app is quitting: nothing stays open.
pub fn quit() {
    if let Some(p) = PHONE.get() {
        p.quit();
    }
}

/// Run `f` off the main thread: a start waits on Keychain, a stop on a port.
async fn with(f: impl FnOnce(&Phone) -> Result<(), String> + Send + 'static) -> Result<View, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PHONE.get().ok_or("Phone access is still starting. Try again in a moment.")?;
        f(p)?;
        Ok(p.view())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn phone_state() -> View {
    PHONE.get().map(Phone::view).unwrap_or_default()
}

/// The person's switch.
#[tauri::command]
pub async fn phone_on(on: bool) -> Result<View, String> {
    with(move |p| p.set_on(on)).await
}

/// The setup sheet is open (said again every minute while it is) or closed.
#[tauri::command]
pub async fn phone_setup(open: bool) -> Result<View, String> {
    with(move |p| {
        p.setup(open);
        Ok(())
    })
    .await
}

/// The person's Allow or Deny for a waiting phone.
#[tauri::command]
pub async fn phone_answer(id: u64, allow: bool) -> Result<View, String> {
    with(move |p| p.answer(id, allow)).await
}

#[tauri::command]
pub async fn phone_remove(id: String) -> Result<View, String> {
    with(move |p| p.remove(&id)).await
}

/// Make a new certificate, for a Mac that was renamed.
#[tauri::command]
pub async fn phone_new_certificate() -> Result<View, String> {
    with(Phone::new_certificate).await
}
