//! Tauri-free IPC runtime for Regatta: command dispatch (`#[command]`),
//! event emission (`AppHandle`, `Emitter`), streaming channels (`Channel`),
//! Tokio async runtime helpers, and custom URI scheme types (`http`).
//!
//! Designed to be driven either by the native macOS Swift/AppKit shell over
//! C-ABI FFI or by the dev-only HTTP/SSE bridge (`bridge.rs`).

use std::future::Future;
use std::marker::PhantomData;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

pub use http;
pub use seamux_ipc_macro::{command, dispatch_handlers};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Payload delivered over a streaming `Channel`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InvokeResponseBody {
    Json(String),
    Raw(Vec<u8>),
}

/// Host shell callbacks implemented by the native Swift/AppKit shell (via FFI)
/// or by the dev bridge / unit tests.
pub trait Host: Send + Sync + 'static {
    /// Broadcast an event (`name`, JSON string `payload`) to UI / native listeners.
    fn emit(&self, event: &str, payload: &str);

    /// Push a chunk onto streaming channel `id`. Returns false when the
    /// consumer has detached or gone away.
    fn send_channel(&self, id: u64, body: InvokeResponseBody) -> bool;

    /// Notify the host that the last Rust sender for channel `id` was dropped.
    fn close_channel(&self, _id: u64) {}

    /// Invoke a synchronous host-shell operation (`show`, `hide`, `toggle`,
    /// `bring_forward`, `focus_away`, `open_away`, `is_front`, `notify`, ...).
    fn host_op(&self, _op: &str, _arg_json: &str) -> Option<String> {
        None
    }

    /// Look up a built UI asset by path under `app/dist` (e.g. `"guest.html"`,
    /// `"assets/guest-xyz.js"`). Returns `(mime_type, bytes)`.
    fn asset(&self, _path: &str) -> Option<(&'static str, &'static [u8])> {
        None
    }
}

/// No-op host used in unit tests and fallback paths.
pub struct NullHost;
impl Host for NullHost {
    fn emit(&self, _event: &str, _payload: &str) {}
    fn send_channel(&self, _id: u64, _body: InvokeResponseBody) -> bool {
        false
    }
}

type EventListener = Arc<dyn Fn(&str) + Send + Sync>;
type ChannelInterceptor = Arc<dyn Fn(u64, usize, &InvokeResponseBody) -> bool + Send + Sync>;

struct AppHandleInner {
    host: Arc<dyn Host>,
    listeners: Mutex<Vec<(String, EventListener)>>,
    channel_interceptor: Mutex<Option<ChannelInterceptor>>,
}

/// Cheaply cloneable handle passed to watches and commands.
#[derive(Clone)]
pub struct AppHandle {
    inner: Arc<AppHandleInner>,
}

impl AppHandle {
    pub fn new(host: Arc<dyn Host>) -> Self {
        Self {
            inner: Arc::new(AppHandleInner {
                host,
                listeners: Mutex::new(Vec::new()),
                channel_interceptor: Mutex::new(None),
            }),
        }
    }

    pub fn null() -> Self {
        Self::new(Arc::new(NullHost))
    }

    pub fn emit_raw(&self, event: &str, payload: &str) {
        self.inner.host.emit(event, payload);
        let matching: Vec<EventListener> = self
            .inner
            .listeners
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .filter(|(ev, _)| ev == event)
            .map(|(_, f)| Arc::clone(f))
            .collect();
        for f in matching {
            f(payload);
        }
    }

    /// Subscribe to emitted events by name. The callback receives the raw JSON
    /// payload string.
    pub fn listen(&self, event: impl Into<String>, handler: impl Fn(&str) + Send + Sync + 'static) {
        self.inner
            .listeners
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push((event.into(), Arc::new(handler)));
    }

    /// Intercept streaming channel messages before they reach the host. When
    /// the interceptor returns `true`, the message is consumed and not passed
    /// to `Host::send_channel`.
    pub fn set_channel_interceptor(&self, f: impl Fn(u64, usize, &InvokeResponseBody) -> bool + Send + Sync + 'static) {
        *self.inner.channel_interceptor.lock().unwrap_or_else(|p| p.into_inner()) = Some(Arc::new(f));
    }

    pub fn send_channel(&self, id: u64, body: InvokeResponseBody) -> bool {
        self.inner.host.send_channel(id, body)
    }

    pub fn send_channel_indexed(&self, id: u64, index: usize, body: InvokeResponseBody) -> bool {
        let interceptor = self.inner.channel_interceptor.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(f) = interceptor {
            if f(id, index, &body) {
                return true;
            }
        }
        self.inner.host.send_channel(id, body)
    }

    pub fn close_channel(&self, id: u64) {
        self.inner.host.close_channel(id);
    }

    pub fn host_op(&self, op: &str, arg_json: &str) -> Option<String> {
        self.inner.host.host_op(op, arg_json)
    }

    pub fn asset(&self, path: &str) -> Option<(&'static str, &'static [u8])> {
        self.inner.host.asset(path)
    }
}

/// Event emission trait matching `tauri::Emitter`'s `emit` signature.
pub trait Emitter {
    fn emit<S: Serialize + Clone>(&self, event: &str, payload: S) -> Result<(), String>;
}

impl Emitter for AppHandle {
    fn emit<S: Serialize + Clone>(&self, event: &str, payload: S) -> Result<(), String> {
        let json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        self.emit_raw(event, &json);
        Ok(())
    }
}

/// Streaming channel compatible with Tauri's `Channel<T = InvokeResponseBody>`.
pub mod ipc {
    use super::*;

    pub use super::InvokeResponseBody;

    struct ChannelInner {
        id: u64,
        index: AtomicUsize,
        app: AppHandle,
    }

    impl Drop for ChannelInner {
        fn drop(&mut self) {
            self.app.close_channel(self.id);
        }
    }

    pub struct Channel<T = InvokeResponseBody> {
        inner: Arc<ChannelInner>,
        _marker: PhantomData<fn(T)>,
    }

    impl<T> Clone for Channel<T> {
        fn clone(&self) -> Self {
            Self { inner: Arc::clone(&self.inner), _marker: PhantomData }
        }
    }

    impl<T> Channel<T> {
        pub fn new(id: u64, app: AppHandle) -> Self {
            Self { inner: Arc::new(ChannelInner { id, index: AtomicUsize::new(0), app }), _marker: PhantomData }
        }

        pub fn id(&self) -> u32 {
            self.inner.id as u32
        }
    }

    impl Channel<InvokeResponseBody> {
        pub fn send(&self, body: InvokeResponseBody) -> Result<(), String> {
            let idx = self.inner.index.fetch_add(1, Ordering::Relaxed);
            if self.inner.app.send_channel_indexed(self.inner.id, idx, body) {
                Ok(())
            } else {
                Err("channel closed".into())
            }
        }
    }

    impl<T: Serialize> Channel<T> {
        pub fn send(&self, value: T) -> Result<(), String> {
            let json = serde_json::to_string(&value).map_err(|e| e.to_string())?;
            let idx = self.inner.index.fetch_add(1, Ordering::Relaxed);
            if self.inner.app.send_channel_indexed(self.inner.id, idx, InvokeResponseBody::Json(json)) {
                Ok(())
            } else {
                Err("channel closed".into())
            }
        }
    }
}

pub use ipc::Channel;

/// Shared Tokio runtime replacing `tauri::async_runtime`.
pub mod async_runtime {
    use super::*;
    use tokio::runtime::Runtime;
    pub use tokio::task::JoinHandle;

    fn rt() -> &'static Runtime {
        static RT: OnceLock<Runtime> = OnceLock::new();
        RT.get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_name("seamux-rt")
                .build()
                .expect("seamux-ipc: failed to build tokio runtime")
        })
    }

    pub fn spawn<F>(future: F) -> JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        rt().spawn(future)
    }

    pub fn spawn_blocking<F, R>(func: F) -> JoinHandle<R>
    where
        F: FnOnce() -> R + Send + 'static,
        R: Send + 'static,
    {
        rt().spawn_blocking(func)
    }

    pub fn enter() -> tokio::runtime::EnterGuard<'static> {
        rt().enter()
    }

    pub fn block_on<F: Future>(future: F) -> F::Output {
        rt().block_on(future)
    }
}

// --- Helpers called by #[seamux_ipc::command] generated wrappers ---

fn lookup_arg<'a>(args: &'a Value, camel: &str, snake: &str) -> Option<&'a Value> {
    let obj = args.as_object()?;
    obj.get(camel).or_else(|| obj.get(snake))
}

#[doc(hidden)]
pub fn extract_arg<T: DeserializeOwned>(args: &Value, camel: &str, snake: &str) -> Result<T, String> {
    let Some(v) = lookup_arg(args, camel, snake) else {
        return Err(format!("missing required argument {camel}"));
    };
    serde_json::from_value(v.clone()).map_err(|e| format!("invalid argument {camel}: {e}"))
}

#[doc(hidden)]
pub fn extract_opt_arg<T: DeserializeOwned>(args: &Value, camel: &str, snake: &str) -> Result<T, String> {
    let v = lookup_arg(args, camel, snake).cloned().unwrap_or(Value::Null);
    serde_json::from_value(v).map_err(|e| format!("invalid argument {camel}: {e}"))
}

#[doc(hidden)]
pub fn extract_channel<T>(args: &Value, camel: &str, snake: &str, app: &AppHandle) -> Result<Channel<T>, String> {
    let Some(v) = lookup_arg(args, camel, snake) else {
        return Err(format!("missing channel argument {camel}"));
    };
    let id = match v {
        Value::String(s) => s
            .strip_prefix("__CHANNEL__:")
            .and_then(|n| n.parse::<u64>().ok())
            .ok_or_else(|| format!("invalid channel token for {camel}: {s:?}"))?,
        Value::Number(n) => n.as_u64().ok_or_else(|| format!("invalid channel id for {camel}"))?,
        _ => return Err(format!("invalid channel argument {camel}")),
    };
    Ok(Channel::new(id, app.clone()))
}

#[cfg(test)]
extern crate self as seamux_ipc;

#[cfg(test)]
mod tests {
    use super::*;
    use serde::{Deserialize, Serialize};
    use serde_json::json;
    use std::sync::Mutex;

    #[derive(Default)]
    struct TestHost {
        events: Mutex<Vec<(String, String)>>,
        channels: Mutex<Vec<(u64, InvokeResponseBody)>>,
    }

    impl Host for TestHost {
        fn emit(&self, event: &str, payload: &str) {
            self.events.lock().unwrap().push((event.into(), payload.into()));
        }
        fn send_channel(&self, id: u64, body: InvokeResponseBody) -> bool {
            self.channels.lock().unwrap().push((id, body));
            true
        }
    }

    #[derive(Serialize, Deserialize, Debug, PartialEq)]
    struct Step {
        n: u32,
    }

    #[command]
    fn sync_add(first_val: i32, second_val: Option<i32>) -> i32 {
        first_val + second_val.unwrap_or(10)
    }

    #[command]
    async fn async_fail(want_ok: bool) -> Result<String, String> {
        if want_ok { Ok("yes".into()) } else { Err("nope".into()) }
    }

    #[command]
    fn with_app_and_channels(app: AppHandle, on_raw: Channel, on_step: Channel<Step>) {
        let _ = app.emit("ping", json!({"ok": true}));
        let _ = on_raw.send(InvokeResponseBody::Raw(vec![1, 2, 3]));
        let _ = on_step.send(Step { n: 7 });
    }

    #[test]
    fn dispatch_handles_sync_async_camel_case_optional_and_channels() {
        let host = Arc::new(TestHost::default());
        let app = AppHandle::new(host.clone());
        let dispatch = dispatch_handlers![sync_add, async_fail, with_app_and_channels];

        let r = async_runtime::block_on(dispatch(app.clone(), "sync_add", json!({"firstVal": 5})));
        assert_eq!(r, Ok(json!(15)));

        let r = async_runtime::block_on(dispatch(app.clone(), "sync_add", json!({"first_val": 5, "secondVal": 2})));
        assert_eq!(r, Ok(json!(7)));

        let r = async_runtime::block_on(dispatch(app.clone(), "async_fail", json!({"wantOk": true})));
        assert_eq!(r, Ok(json!("yes")));

        let r = async_runtime::block_on(dispatch(app.clone(), "async_fail", json!({"wantOk": false})));
        assert_eq!(r, Err(json!("nope")));

        let r = async_runtime::block_on(dispatch(
            app.clone(),
            "with_app_and_channels",
            json!({"onRaw": "__CHANNEL__:41", "onStep": "__CHANNEL__:42"}),
        ));
        assert_eq!(r, Ok(Value::Null));

        assert_eq!(host.events.lock().unwrap().len(), 1);
        assert_eq!(host.events.lock().unwrap()[0].0, "ping");
        let chs = host.channels.lock().unwrap();
        assert_eq!(chs.len(), 2);
        assert_eq!(chs[0], (41, InvokeResponseBody::Raw(vec![1, 2, 3])));
        assert_eq!(chs[1], (42, InvokeResponseBody::Json(r#"{"n":7}"#.into())));
    }
}
