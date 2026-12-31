//! Phone access as the app runs it (plan phone-access): the one `Phone`, on
//! the person's Keychain and settings, and the commands the setup sheet
//! calls. Every change goes to the page as `phone:state` (a phone::View).
//! `App` runs a paired phone's commands on the window's own handler (ADR 0168).

use std::sync::{Arc, Mutex, OnceLock};

use crate::rt::AppHandle;
use seamux_app::phone::ipc::{self, Answer, Body, Host};
use seamux_app::phone::pages::{Kept, Local, PageHost};
use seamux_app::phone::store::Store;
use seamux_app::phone::{Options, Phone, View};
use seamux_app::share::chat::VISUAL_CSP;
use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::{Emitter, Listener, Manager};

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
    (o.port, o.pages_port, o.setup_port) = (0, 0, 0);
    o
}

/// The built UI's file at `path`. For a missing one the app's resolver gives
/// its own index.html, with the MIME type of the name that was asked for, so
/// the bytes are what tell: the Mac's page is never sent to a phone.
fn built_file(get: impl Fn(&str) -> Option<(Vec<u8>, String)>, path: &str) -> Option<(Vec<u8>, String)> {
    let found = get(path)?;
    (get("index.html").is_none_or(|(index, _)| index != found.0)).then_some(found)
}

/// The app, as a phone's socket needs it.
struct App(AppHandle);

impl Host for App {
    /// Through the Mac window's own handler, as its page would send it.
    fn run(&self, cmd: &str, args: Value, answer: Answer) {
        let Some(w) = self.0.get_webview_window("main") else {
            return answer(Err(json!("Regatta's window is not up yet.")));
        };
        let req = tauri::webview::InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(0),
            url: "tauri://localhost".parse().expect("a fixed url"),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: self.0.invoke_key().to_string(),
        };
        w.as_ref().clone().on_message(
            req,
            Box::new(move |_, _, r, _, _| {
                answer(match r {
                    InvokeResponse::Ok(InvokeResponseBody::Json(s)) => Ok(s),
                    InvokeResponse::Ok(InvokeResponseBody::Raw(b)) => Ok(json!(b).to_string()),
                    InvokeResponse::Err(e) => Err(e.0),
                })
            }),
        );
    }

    fn reset(&self, link: u64, cmd: &str) {
        match cmd {
            "pty_reset" => crate::pty_app::end_phone(link),
            _ => crate::chat_app::end_phone(link),
        }
    }

    fn gone(&self, link: u64) {
        crate::pty_app::end_phone(link);
        crate::chat_app::end_phone(link);
    }

    /// As when the Mac's window is seen again: build what was held back.
    fn looks(&self, on: bool) {
        crate::hub_app::wake("seen");
        if on {
            crate::pr_watch::shown();
        }
    }
}

/// Where a phone's framed pages come from (ADR 0165).
struct Pages;

impl PageHost for Pages {
    fn crew(&self) -> Result<u16, String> {
        let s = crate::shell::intent_now();
        let port = s.origin.as_deref().and_then(|o| o.rsplit(':').next()).and_then(|p| p.parse().ok());
        match port {
            Some(p) if s.up => Ok(p),
            _ => Err(format!("The page server on your Mac is not running: {}", s.reason.unwrap_or_default())),
        }
    }

    fn charts(&self, room: &str) -> Result<u16, String> {
        crate::chat_flow_app::studio_port(room)
    }

    /// As the Mac's page gets it, from the handler of the app's own scheme.
    fn kept(&self, kind: Kept, path: &str, range: Option<&str>) -> Local {
        if let Some(page) = (kind == Kept::File).then(|| crate::wake_app::kept_page(path)).flatten() {
            let headers = [("content-type", "text/html; charset=utf-8"), ("content-security-policy", VISUAL_CSP)];
            return Local { code: 200, headers: headers.map(|(k, v)| (k.into(), v.into())).into(), body: page.into_bytes() };
        }
        let mut req = tauri::http::Request::builder().uri(format!("regatta://localhost/{path}"));
        if let Some(r) = range {
            req = req.header("Range", r);
        }
        let Ok(req) = req.body(Vec::new()) else { return Local { code: 400, headers: Vec::new(), body: Vec::new() } };
        let (head, body) = match kind {
            Kept::Media => crate::links_app::linkmedia(&req),
            Kept::File => crate::wake_app::wakefile(&req),
            Kept::Visual => crate::chat_turns_app::visual_page(&req),
        }
        .into_parts();
        let headers = head.headers.iter().filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string()))).collect();
        Local { code: head.status.as_u16(), headers, body }
    }
}

/// Every message a command streams passes here first (Tauri's channel
/// interceptor): a phone's is taken, and the Mac page's goes on to it.
pub fn stream(id: CallbackFn, index: usize, body: &InvokeResponseBody) -> bool {
    ipc::deliver(id.0, index, match body {
        InvokeResponseBody::Json(s) => Body::Json(s),
        InvokeResponseBody::Raw(b) => Body::Raw(b),
    })
}

/// The one `Phone`, for the bridge's test.
#[cfg(all(test, feature = "bridge"))]
pub fn phone() -> &'static Phone {
    PHONE.get().expect("start made it")
}

/// Whether some phone has regatta on its screen.
pub fn looking() -> bool {
    PHONE.get().is_some_and(Phone::looking)
}

/// Make the one `Phone`, and start its server if the person left it on. Off
/// the calling thread: the first read of Keychain may wait on the person.
pub fn start(app: AppHandle) {
    let mut opts = options();
    let assets = app.clone();
    opts.assets = Some(Arc::new(move |path: &str| built_file(|p| assets.asset_resolver().get(p.to_string()).map(|a| (a.bytes, a.mime_type)), path)));
    opts.host = Some(Arc::new(App(app.clone())));
    opts.pages = Some(Arc::new(Pages));
    for &event in ipc::EVENTS {
        app.listen_any(event, move |e| {
            if let Some(p) = PHONE.get() {
                p.tell(event, e.payload());
            }
        });
    }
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
