//! A page's `alert()` and `confirm()`, as sheets on the app's window.
//!
//! WebKit asks its UI delegate to show these, and wry's delegate
//! (WryWebViewUIDelegate, wry 0.57) answers neither: WebKit then returns
//! false from `confirm()` without showing anything. A framed page that asks
//! first (the scenarios page's Remove and Reject all) could never go on. The
//! two methods are added to wry's delegate class once, and only where it
//! has none of its own.

#[cfg(target_os = "macos")]
pub fn install<R: tauri::Runtime>(w: &tauri::WebviewWindow<R>) {
    let _ = w.with_webview(|pw| mac::add(pw.inner()));
}

#[cfg(not(target_os = "macos"))]
pub fn install<R: tauri::Runtime>(_: &tauri::WebviewWindow<R>) {}

#[cfg(target_os = "macos")]
mod mac {
    use block2::{Block, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{class, msg_send, sel};
    use objc2_foundation::NSString;

    /// NSAlertFirstButtonReturn: OK, the first button added.
    const FIRST: isize = 1000;

    /// The alert, as a sheet on the web view's window when it has one (the
    /// overlay is a non-activating panel: a free modal could open behind
    /// another app), else modal. `done` gets whether OK was chosen.
    unsafe fn ask(web: *mut AnyObject, message: *mut NSString, cancel: bool, done: impl Fn(bool) + 'static) {
        let alert: Retained<AnyObject> = msg_send![class!(NSAlert), new];
        let text = NSString::from_str(&if message.is_null() { String::new() } else { (*message).to_string() });
        let _: () = msg_send![&*alert, setMessageText: &*text];
        let _: *mut AnyObject = msg_send![&*alert, addButtonWithTitle: &*NSString::from_str("OK")];
        if cancel {
            let _: *mut AnyObject = msg_send![&*alert, addButtonWithTitle: &*NSString::from_str("Cancel")];
        }
        let window: *mut AnyObject = if web.is_null() { std::ptr::null_mut() } else { msg_send![web, window] };
        if window.is_null() {
            let r: isize = msg_send![&*alert, runModal];
            done(r == FIRST);
        } else {
            let handler = RcBlock::new(move |r: isize| done(r == FIRST));
            let _: () = msg_send![&*alert, beginSheetModalForWindow: window, completionHandler: &*handler];
        }
    }

    unsafe extern "C-unwind" fn alert(_: *mut AnyObject, _: Sel, web: *mut AnyObject, message: *mut NSString, _: *mut AnyObject, completion: &Block<dyn Fn()>) {
        let c = completion.copy();
        ask(web, message, false, move |_| c.call(()));
    }

    unsafe extern "C-unwind" fn confirm(_: *mut AnyObject, _: Sel, web: *mut AnyObject, message: *mut NSString, _: *mut AnyObject, completion: &Block<dyn Fn(Bool)>) {
        let c = completion.copy();
        ask(web, message, true, move |ok| c.call((Bool::new(ok),)));
    }

    /// Add both to the class of `webview`'s UI delegate. class_addMethod
    /// leaves a method the class already has alone, so a wry that answers
    /// these itself keeps its own.
    pub fn add(webview: *mut std::ffi::c_void) {
        let web = webview as *mut AnyObject;
        if web.is_null() {
            return;
        }
        // SAFETY: `web` is the live WKWebView tauri hands to with_webview, on
        // the main thread; the selectors and type encodings below are
        // WKUIDelegate's, and each function's signature matches its encoding
        // (void; self, _cmd; three objects; a block).
        unsafe {
            let delegate: *mut AnyObject = msg_send![web, UIDelegate];
            if delegate.is_null() {
                return;
            }
            let cls = (*delegate).class() as *const AnyClass as *mut AnyClass;
            let types = c"v@:@@@@?".as_ptr();
            let pairs: [(Sel, Imp); 2] = [
                (
                    sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:),
                    std::mem::transmute::<*const (), Imp>(alert as *const ()),
                ),
                (
                    sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
                    std::mem::transmute::<*const (), Imp>(confirm as *const ()),
                ),
            ];
            let mut added = false;
            for (s, imp) in pairs {
                added |= objc2::ffi::class_addMethod(cls, s, imp, types).as_bool();
            }
            // WebKit reads which methods a UI delegate has when it is set
            // (UIDelegate::setDelegate), not when a page asks: wry set it
            // before these existed, so it is set again for WebKit to see them.
            // Held here meanwhile, since the web view holds its delegate weakly.
            if added {
                let keep: Option<Retained<AnyObject>> = Retained::retain(delegate);
                let none: *mut AnyObject = std::ptr::null_mut();
                let _: () = msg_send![web, setUIDelegate: none];
                let _: () = msg_send![web, setUIDelegate: delegate];
                drop(keep);
            }
            let has: Bool = msg_send![delegate, respondsToSelector: sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:)];
            eprintln!("seamux: page dialogs {} (confirm answered: {})", if added { "added" } else { "already there" }, has.as_bool());
        }
    }
}
