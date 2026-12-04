//! tmux helpers the app's tmux backend, the doctor, the Bosun and the app's
//! terminals share: where tmux is, quoting a shell word, the claude command
//! line, one tmux call on a socket, and letting modified keys through.
//! (They lived in native.rs beside cmux's local-tmux sessions; plan
//! remove-cmux moved them here so that file can go.)

use std::process::Command;

/// tmux, from PATH (the app adopts the login shell's at start) or Homebrew.
pub fn tmux_bin() -> String {
    for dir in std::env::var("PATH").unwrap_or_default().split(':').chain(["/opt/homebrew/bin", "/usr/local/bin"]) {
        let p = std::path::Path::new(dir).join("tmux");
        if p.is_file() {
            return p.to_string_lossy().into_owned();
        }
    }
    "tmux".into()
}

/// `s` as one shell word (tmux runs the command through a shell).
pub fn sh_quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+".contains(c)) {
        return s.to_string();
    }
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The claude command a native session runs: resuming `resume` when given.
pub fn claude_line(resume: Option<&str>) -> Result<String, String> {
    match resume {
        None => Ok("claude".into()),
        Some(id) if crate::ident::is_uuid(id) => Ok(format!("claude --resume {id}")),
        Some(id) => Err(format!("not a session id: {id:?}")),
    }
}

/// A tmux command's output, trimmed.
pub fn tmux_out(sock: &str, args: &[&str]) -> Result<String, String> {
    let o = Command::new(tmux_bin()).arg("-S").arg(sock).args(args).output().map_err(|e| e.to_string())?;
    if !o.status.success() {
        return Err(format!("tmux {}: {}", args.join(" "), String::from_utf8_lossy(&o.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&o.stdout).trim().to_string())
}

pub fn tmux_ok(sock: &str, args: &[&str]) -> Result<(), String> {
    let o = Command::new(tmux_bin()).arg("-S").arg(sock).args(args).output().map_err(|e| e.to_string())?;
    if !o.status.success() {
        return Err(format!("tmux {}: {}", args.join(" "), String::from_utf8_lossy(&o.stderr).trim()));
    }
    Ok(())
}

/// The terminal-features entry that has tmux ask its outer terminals (cmux's
/// Ghostty, the app's xterm.js) for modified keys.
pub const EXTKEYS_FEATURE: &str = "xterm*:extkeys";

/// Whether `features` (`show-options -s terminal-features`) already has
/// [`EXTKEYS_FEATURE`], so attaching again never appends it twice.
pub fn has_extkeys(features: &str) -> bool {
    features.lines().any(|l| l.split_whitespace().nth(1).map(|v| v.trim_matches('"')) == Some(EXTKEYS_FEATURE))
}

/// Let modified keys through the server at `sock`: Shift+Enter reaches Claude
/// as Shift+Enter (a newline), not as a plain Enter that sends the prompt.
/// With extended-keys off, tmux turns every modified Enter into a bare CR.
/// `on` (not `always`) forwards them only to a program that asks, as Claude
/// does; a shell still gets the plain key. Server-wide, so it reaches every
/// session; a client attached before it needs to attach again for its
/// terminal to be asked.
pub fn keys_through(sock: &str) -> Result<(), String> {
    tmux_ok(sock, &["set-option", "-s", "extended-keys", "on"])?;
    tmux_ok(sock, &["set-option", "-s", "extended-keys-format", "csi-u"])?;
    let features = tmux_out(sock, &["show-options", "-s", "terminal-features"]).unwrap_or_default();
    if !has_extkeys(&features) {
        tmux_ok(sock, &["set-option", "-as", "terminal-features", EXTKEYS_FEATURE])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extkeys_is_found_once_set() {
        let before = "terminal-features[0] xterm*:clipboard:ccolour:cstyle:focus:title\nterminal-features[3] *:RGB";
        assert!(!has_extkeys(before));
        assert!(has_extkeys(&format!("{before}\nterminal-features[4] xterm*:extkeys")));
        assert!(has_extkeys("terminal-features[4] \"xterm*:extkeys\""));
    }

    /// Against a scratch tmux server: Shift+Enter, typed into a client,
    /// reaches a program that asked for modified keys as CSI 13;2u, and
    /// keys_through is idempotent.
    #[test]
    fn shift_enter_reaches_the_pane() {
        if Command::new(tmux_bin()).arg("-V").output().is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("seamux-keys-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("s").to_string_lossy().into_owned();
        let out = dir.join("out");
        let t = |a: &[&str]| Command::new(tmux_bin()).arg("-S").arg(&sock).args(a).output().unwrap();
        // The pane asks for modified keys (as Claude does, after the server is
        // set up), then records what arrives.
        let script = format!("sleep 0.5; printf '\\033[>4;2m'; stty raw -echo; dd bs=1 count=7 2>/dev/null > {}", out.display());
        t(&["-f", "/dev/null", "new-session", "-d", "-s", "k", "-x", "80", "-y", "24", &script]);
        keys_through(&sock).unwrap();
        keys_through(&sock).unwrap();
        let feats = String::from_utf8_lossy(&t(&["show-options", "-s", "terminal-features"]).stdout).into_owned();
        assert_eq!(feats.matches(EXTKEYS_FEATURE).count(), 1, "{feats}");
        std::thread::sleep(std::time::Duration::from_millis(1000));
        // What a client's terminal sends for Shift+Enter, as tmux's input.
        t(&["send-keys", "-t", "k", "S-Enter"]);
        let mut got = Vec::new();
        for _ in 0..30 {
            got = std::fs::read(&out).unwrap_or_default();
            if got.len() >= 7 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        t(&["kill-server"]);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(got, b"\x1b[13;2u");
    }
}
