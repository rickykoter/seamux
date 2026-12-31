//! Dev-bridge entry point for `seamux-app`.
//!
//! The shipped macOS desktop binary is linked by `install.sh` from the native
//! Swift/AppKit shell (`app/macos/*.swift`) + `libseamux_app.a`. Building this
//! binary with `--features bridge` runs the headless HTTP/SSE bridge for the
//! scenarios harness (`docs/demo/app/bridge.js`).

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(sub) = seamux_app::subcommand(&args) {
        eprintln!("seamux-app: {sub:?} is a seamux CLI command; the app does not run it");
        std::process::exit(2);
    }
    seamux_app::adopt_login_path();
    seamux_app::adopt_utf8_locale();
    #[cfg(feature = "bridge")]
    seamux_app::bridge::run();
    #[cfg(not(feature = "bridge"))]
    {
        eprintln!("seamux-app: the desktop shell is built by ./install.sh --app (linking app/macos/*.swift + libseamux_app.a); pass --features bridge to run the dev bridge.");
        std::process::exit(1);
    }
}
