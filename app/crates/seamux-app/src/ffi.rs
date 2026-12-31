//! C-ABI surface exported by `libseamux_app.a` for the native macOS
//! Swift/AppKit shell (`app/macos/`).
//!
//! Keeps the Rust core (`crew-core`, `crew-board`, `crew-store`, all ~180
//! commands, watches, and URI scheme handlers) cleanly decoupled from AppKit
//! and WebKit while allowing Swift both to host the existing `WKWebView` and
//! to call commands / subscribe to events directly from native SwiftUI/AppKit
//! views (Chat, Dock, etc.).

use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::sync::{mpsc, Arc, OnceLock};
use std::task::{Context, Poll, Waker};

use seamux_ipc::{AppHandle, Host, InvokeResponseBody};
use serde_json::{json, Value};

#[repr(C)]
#[derive(Copy, Clone)]
pub struct SeamuxCallbacks {
    pub on_event: Option<extern "C" fn(*const c_char, *const c_char)>,
    pub on_channel: Option<extern "C" fn(u64, bool, *const u8, usize) -> bool>,
    pub on_channel_end: Option<extern "C" fn(u64)>,
    pub on_invoke_reply: Option<extern "C" fn(u64, bool, *const c_char)>,
    pub on_scheme_reply: Option<extern "C" fn(u64, u16, *const c_char, *const c_char, *const u8, usize)>,
    pub on_host_op: Option<extern "C" fn(*const c_char, *const c_char) -> *mut c_char>,
}

// SAFETY: C function pointers are plain addresses safe to share across threads.
unsafe impl Send for SeamuxCallbacks {}
unsafe impl Sync for SeamuxCallbacks {}

struct SwiftHost {
    cb: SeamuxCallbacks,
}

impl Host for SwiftHost {
    fn emit(&self, event: &str, payload: &str) {
        let Some(f) = self.cb.on_event else { return };
        let Ok(ev) = CString::new(event) else { return };
        let Ok(pl) = CString::new(payload) else { return };
        f(ev.as_ptr(), pl.as_ptr());
    }

    fn send_channel(&self, id: u64, body: InvokeResponseBody) -> bool {
        let Some(f) = self.cb.on_channel else { return false };
        match body {
            InvokeResponseBody::Json(s) => f(id, false, s.as_ptr(), s.len()),
            InvokeResponseBody::Raw(b) => f(id, true, b.as_ptr(), b.len()),
        }
    }

    fn close_channel(&self, id: u64) {
        if let Some(f) = self.cb.on_channel_end {
            f(id);
        }
    }

    fn host_op(&self, op: &str, arg_json: &str) -> Option<String> {
        let f = self.cb.on_host_op?;
        let op_c = CString::new(op).ok()?;
        let arg_c = CString::new(arg_json).ok()?;
        let raw = f(op_c.as_ptr(), arg_c.as_ptr());
        if raw.is_null() {
            return None;
        }
        // SAFETY: Swift allocated `raw` via strdup/malloc; convert and free it.
        let s = unsafe { CStr::from_ptr(raw).to_string_lossy().into_owned() };
        unsafe { libc::free(raw as *mut libc::c_void) };
        Some(s)
    }

    fn asset(&self, path: &str) -> Option<(&'static str, &'static [u8])> {
        crate::rt::assets::get(path)
    }
}

struct RuntimeState {
    app: AppHandle,
    cb: SeamuxCallbacks,
    invoke_tx: mpsc::Sender<(u64, String, Value)>,
}

static STATE: OnceLock<RuntimeState> = OnceLock::new();

fn state() -> Option<&'static RuntimeState> {
    STATE.get()
}

fn reply_invoke(cb: SeamuxCallbacks, req_id: u64, res: Result<Value, Value>) {
    let Some(reply) = cb.on_invoke_reply else { return };
    let (ok, text) = match res {
        Ok(v) => (true, serde_json::to_string(&v).unwrap_or_else(|_| "null".into())),
        Err(e) => (false, serde_json::to_string(&e).unwrap_or_else(|_| "\"error\"".into())),
    };
    if let Ok(c) = CString::new(text) {
        reply(req_id, ok, c.as_ptr());
    }
}

fn cstr_to_str<'a>(p: *const c_char) -> &'a str {
    if p.is_null() {
        return "";
    }
    // SAFETY: Caller passes valid NUL-terminated UTF-8 C strings.
    unsafe { CStr::from_ptr(p) }.to_str().unwrap_or("")
}

#[no_mangle]
pub extern "C" fn seamux_start(callbacks: SeamuxCallbacks) {
    crate::adopt_login_path();
    crate::adopt_utf8_locale();
    let host = Arc::new(SwiftHost { cb: callbacks });
    let app = AppHandle::new(host);
    let (invoke_tx, invoke_rx) = mpsc::channel::<(u64, String, Value)>();
    if STATE.set(RuntimeState { app: app.clone(), cb: callbacks, invoke_tx }).is_err() {
        return;
    }
    // Serial FIFO dispatcher: synchronous commands (such as pty_write) finish
    // on their first poll in strict arrival order, while async commands that
    // yield (Poll::Pending) are handed off to the multi-threaded Tokio pool.
    let disp_app = app.clone();
    std::thread::Builder::new()
        .name("seamux-ipc-dispatch".into())
        .spawn(move || {
            let _guard = seamux_ipc::async_runtime::enter();
            let mut cx = Context::from_waker(Waker::noop());
            while let Ok((req_id, cmd, args)) = invoke_rx.recv() {
                let mut fut = crate::dispatch_command(disp_app.clone(), &cmd, args);
                match fut.as_mut().poll(&mut cx) {
                    Poll::Ready(res) => reply_invoke(callbacks, req_id, res),
                    Poll::Pending => {
                        seamux_ipc::async_runtime::spawn(async move {
                            let res = fut.await;
                            reply_invoke(callbacks, req_id, res);
                        });
                    }
                }
            }
        })
        .expect("spawn seamux-ipc-dispatch");
    crate::build_stamp::write(&crew_core::home::xdg_cache());
    let handle = app.clone();
    crate::disk_access::start_or_hold(move || {
        crate::start_background(&handle);
        crate::bosun_app::start();
    });
}

#[no_mangle]
pub extern "C" fn seamux_invoke(req_id: u64, cmd: *const c_char, args_json: *const c_char) {
    let Some(st) = state() else { return };
    let cmd = cstr_to_str(cmd).to_string();
    let args_str = cstr_to_str(args_json);
    let args: Value = if args_str.is_empty() {
        json!({})
    } else {
        serde_json::from_str(args_str).unwrap_or_else(|_| json!({}))
    };
    let _ = st.invoke_tx.send((req_id, cmd, args));
}

fn respond_scheme(cb: SeamuxCallbacks, req_id: u64, resp: seamux_ipc::http::Response<Vec<u8>>) {
    let Some(reply) = cb.on_scheme_reply else { return };
    let status = resp.status().as_u16();
    let ct = resp
        .headers()
        .get(seamux_ipc::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");
    let headers: Vec<(&str, &str)> = resp
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.as_str(), v.to_str().ok()?)))
        .collect();
    let hdr_json = serde_json::to_string(&headers).unwrap_or_else(|_| "[]".into());
    let Ok(ct_c) = CString::new(ct) else { return };
    let Ok(hdr_c) = CString::new(hdr_json) else { return };
    let body = resp.body();
    reply(req_id, status, ct_c.as_ptr(), hdr_c.as_ptr(), body.as_ptr(), body.len());
}

#[no_mangle]
pub extern "C" fn seamux_scheme(req_id: u64, scheme: *const c_char, url: *const c_char, range_header: *const c_char) {
    let Some(st) = state() else { return };
    let scheme = cstr_to_str(scheme).to_string();
    let url = cstr_to_str(url).to_string();
    let range = {
        let s = cstr_to_str(range_header);
        (!s.is_empty()).then(|| s.to_string())
    };
    let cb = st.cb;
    std::thread::spawn(move || {
        if scheme == "tauri" || scheme == "regatta" {
            let path = url
                .split_once("://")
                .map(|(_, rest)| rest)
                .unwrap_or(&url)
                .split_once('/')
                .map(|(_, p)| p)
                .unwrap_or("")
                .split(['?', '#'])
                .next()
                .unwrap_or("");
            let (status, mime, bytes): (u16, &str, &[u8]) = match crate::rt::assets::get(path) {
                Some((m, b)) => (200, m, b),
                None => match crate::rt::assets::get("index.html") {
                    Some((m, b)) if !path.contains('.') => (200, m, b),
                    _ => (404, "text/plain; charset=utf-8", b"not found"),
                },
            };
            let resp = seamux_ipc::http::Response::builder()
                .status(status)
                .header(seamux_ipc::http::header::CONTENT_TYPE, mime)
                .header(seamux_ipc::http::header::CACHE_CONTROL, "no-store")
                .body(bytes.to_vec())
                .unwrap();
            respond_scheme(cb, req_id, resp);
            return;
        }
        let mut builder = seamux_ipc::http::Request::builder().uri(&url);
        if let Some(r) = &range {
            builder = builder.header(seamux_ipc::http::header::RANGE, r.as_str());
        }
        let Ok(req) = builder.body(Vec::new()) else {
            let resp = seamux_ipc::http::Response::builder().status(400).body(b"bad uri".to_vec()).unwrap();
            respond_scheme(cb, req_id, resp);
            return;
        };
        let resp = match scheme.as_str() {
            s if s == crate::wake_app::SCHEME => crate::wake_app::wakefile(&req),
            s if s == crate::links_app::MEDIA_SCHEME => crate::links_app::linkmedia(&req),
            s if s == crate::chat_turns_app::VISUAL_SCHEME => crate::chat_turns_app::visual_page(&req),
            _ => seamux_ipc::http::Response::builder().status(404).body(b"unknown scheme".to_vec()).unwrap(),
        };
        respond_scheme(cb, req_id, resp);
    });
}

#[no_mangle]
pub extern "C" fn seamux_set_activity(seen: bool, focused: bool) {
    let Some(st) = state() else { return };
    crate::shell::set_activity(&st.app, seen, focused);
}

#[no_mangle]
pub extern "C" fn seamux_emit(event_name: *const c_char, payload_json: *const c_char) {
    let Some(st) = state() else { return };
    let ev = cstr_to_str(event_name);
    let pl = cstr_to_str(payload_json);
    let pl = if pl.is_empty() { "null" } else { pl };
    st.app.emit_raw(ev, pl);
}

#[no_mangle]
pub extern "C" fn seamux_open_url(url: *const c_char) {
    let Some(st) = state() else { return };
    let u = cstr_to_str(url);
    if !u.is_empty() {
        crate::notify_app::open_link(&st.app, u);
    }
}

#[no_mangle]
pub extern "C" fn seamux_notify_action(notification_id: i32, has_id: bool, action_id: *const c_char) {
    let Some(st) = state() else { return };
    let id = has_id.then_some(notification_id);
    let action = cstr_to_str(action_id).to_string();
    let app = st.app.clone();
    std::thread::spawn(move || {
        crate::notify_app::handle_action(&app, id, &action);
    });
}

#[no_mangle]
pub extern "C" fn seamux_focus_check(
    front_bundle_id: *const c_char,
    ours: bool,
    visible: bool,
    pointer_over: bool,
    clicked_elsewhere: bool,
    modifier: bool,
) -> bool {
    let front = {
        let s = cstr_to_str(front_bundle_id);
        (!s.is_empty()).then(|| s.to_string())
    };
    crate::shell::evaluate_focus_loss(front, ours, visible, pointer_over, clicked_elsewhere, modifier)
}

#[no_mangle]
pub extern "C" fn seamux_focus_log_hid(by: *const c_char) {
    let s = cstr_to_str(by);
    if !s.is_empty() {
        crate::focus_log::hid(s);
    }
}

#[no_mangle]
pub extern "C" fn seamux_allow_focus_away() {
    crate::shell::allow_focus_away();
}

fn into_c_string(s: String) -> *mut c_char {
    CString::new(s).map(CString::into_raw).unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn seamux_sheet_keys_json() -> *mut c_char {
    let pairs: Vec<(&str, &str)> = crate::shell::sheet_keys();
    into_c_string(serde_json::to_string(&pairs).unwrap_or_else(|_| "[]".into()))
}

#[no_mangle]
pub extern "C" fn seamux_hotkeys_json() -> *mut c_char {
    let v = json!({
        "toggle": crate::shell::HOTKEYS.iter().map(|(k, l)| json!({"accel": k, "label": l})).collect::<Vec<_>>(),
        "search": {"accel": crate::shell::SEARCH_HOTKEY.0, "label": crate::shell::SEARCH_HOTKEY.1},
    });
    into_c_string(v.to_string())
}

#[no_mangle]
pub extern "C" fn seamux_is_inspector() -> bool {
    cfg!(feature = "inspector")
}

#[no_mangle]
pub extern "C" fn seamux_did_wake() {
    crate::hub_app::ask();
}

#[no_mangle]
pub extern "C" fn seamux_shutdown() {
    crate::review_app::stop_all();
    crate::chat_online_app::quit();
    crate::share::tunnel::stop_all();
    crate::pty_app::quit();
    crate::phone_app::quit();
}

/// Free a NUL-terminated string allocated and returned by this FFI module.
///
/// # Safety
/// `s` must be either null or a pointer previously returned by an FFI function
/// in this crate (allocated via `CString::into_raw`), and must not be freed
/// more than once.
#[no_mangle]
pub unsafe extern "C" fn seamux_free_string(s: *mut c_char) {
    if !s.is_null() {
        // SAFETY: `s` was created by `CString::into_raw` in `into_c_string`.
        unsafe {
            let _ = CString::from_raw(s);
        }
    }
}
