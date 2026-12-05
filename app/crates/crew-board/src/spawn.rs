//! How the board runs its children (git, node), with the Python's `run()`
//! contract: never raise, answer (ok, text), and put stderr in the text when
//! stdout is empty, since that is where a reason lives.

use std::time::Duration;

/// Python's `(p.stdout or "").strip() or (p.stderr or "").strip()`.
pub fn text(stdout: &str, stderr: &str) -> String {
    let o = stdout.trim();
    if o.is_empty() { stderr.trim().to_string() } else { o.to_string() }
}

/// A child (git, node): (ok, text), never an error.
pub fn run(program: &str, args: &[&str], timeout: Duration) -> (bool, String) {
    match crew_core::py::run(program, args, timeout) {
        Some((code, out, err)) => (code == 0, text(&out, &err)),
        None => (false, format!("no such executable or timed out: {program}")),
    }
}
