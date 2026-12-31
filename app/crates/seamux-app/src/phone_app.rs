//! Phone access as the app runs it (plan phone-access): the one `Phone`, on
//! the person's Keychain and settings, and the commands the setup sheet
//! calls. Every change goes to the page as `phone:state` (a phone::View).

use std::sync::{Arc, Mutex, OnceLock};

use crate::rt::AppHandle;
use seamux_app::phone::store::Store;
use seamux_app::phone::{Options, Phone, View};
use tauri::Emitter;

static PHONE: OnceLock<Phone> = OnceLock::new();

/// The person's Keychain, settings and the usual ports.
#[cfg(all(target_os = "macos", not(feature = "bridge")))]
fn options() -> Options {
    use seamux_app::phone::cert::Keychain;
    Options::new(Store::at(Store::default_path()), Arc::new(Keychain { service: Keychain::SERVICE }))
}

/// The dev bridge has none of those: a certificate that ends with it, a
/// phone.json in its own folder, and free ports.
#[cfg(feature = "bridge")]
fn options() -> Options {
    let mut o = Options::new(Store::at(crate::bridge::dir().join("phone.json")), Arc::new(seamux_app::phone::cert::MemoryBox::default()));
    (o.port, o.setup_port) = (0, 0);
    o
}

/// The built UI's file at `path`. For a missing one the app's resolver gives
/// its own index.html, with the MIME type of the name that was asked for, so
/// the bytes are what tell: the Mac's page is never sent to a phone.
fn built_file(get: impl Fn(&str) -> Option<(Vec<u8>, String)>, path: &str) -> Option<(Vec<u8>, String)> {
    let found = get(path)?;
    (get("index.html").is_none_or(|(index, _)| index != found.0)).then_some(found)
}

/// Make the one `Phone`, and start its server if the person left it on. Off
/// the calling thread: the first read of Keychain may wait on the person.
pub fn start(app: AppHandle) {
    let mut opts = options();
    let assets = app.clone();
    opts.assets = Some(Arc::new(move |path: &str| built_file(|p| assets.asset_resolver().get(p.to_string()).map(|a| (a.bytes, a.mime_type)), path)));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_file_is_never_the_macs_own_page() {
        // As tauri's resolver answers: index.html's bytes for what is not there.
        let get = |p: &str| {
            let bytes: &[u8] = match p {
                "phone.html" => b"phone",
                "assets/phone-1.js" => b"code",
                _ => b"the Mac's page",
            };
            Some((bytes.to_vec(), seamux_app::share::server::mime_of(p).to_string()))
        };
        assert_eq!(built_file(get, "phone.html").unwrap().0, b"phone");
        assert_eq!(built_file(get, "assets/phone-1.js").unwrap().0, b"code");
        for p in ["assets/gone.js", "assets/gone.css", "assets/gone", "index.html"] {
            assert!(built_file(get, p).is_none(), "{p}");
        }
        let unbuilt = |p: &str| (p != "phone.html").then(|| get(p)).flatten();
        assert!(built_file(unbuilt, "phone.html").is_none());
    }
}
