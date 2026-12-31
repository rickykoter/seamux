//! A chat pane's command mode: a command the person types (or a suggestion
//! of Claude's they run) goes to the pane's companion shell, the same one
//! ⌘J shows under a terminal pane, so `cd` and exported variables carry
//! from one command to the next. The shell is a tmux pane split under the
//! relay's and kept zoomed away until the person opens it.
//!
//! How a command's output is told apart from the rest of the shell's:
//! tmux pipe-pane copies everything the shell writes to a file, and the
//! shell marks where each command's output starts and ends with a private
//! OSC sequence (`ESC ] 7701 ; C BEL` before, `ESC ] 7701 ; D ; <status>
//! BEL` after). zsh and bash get the marks from hooks installed once
//! (preexec and precmd, bash's PS0 and PROMPT_COMMAND), so the shell's
//! history and screen show the command as typed. Any other shell gets the
//! marks printed around the command itself.

use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use crew_core::tmuxutil::{tmux_ok, tmux_out};

use crate::pty::{is_shell, main_pane, Target};

/// The OSC number the marks use: one no terminal knows, so tmux drops them
/// from the screen and a shell's own OSC 133 marks never pass for ours.
const OSC: &str = "7701";

/// What the shell's output stream says, in order.
#[derive(Debug, PartialEq, Eq, Clone)]
pub enum Mark {
    /// The hooks are in.
    Ready,
    /// A command's output starts.
    Start,
    /// Output (text, its escapes kept).
    Out(String),
    /// A command ended, with its status when the shell gave one.
    End(Option<i32>),
    /// The command switched to the alternate screen: a full-screen program
    /// (an editor, a pager) the card can't draw.
    FullScreen,
}

/// Reads the shell's raw output in pieces as they come, a mark split over
/// two pieces included, and says what it holds.
#[derive(Default)]
pub struct Marks {
    /// Bytes held back: the start of an escape that may be a mark, or a
    /// character split over two pieces.
    held: Vec<u8>,
}

const ALT_SCREEN: [&[u8]; 3] = [b"\x1b[?1049h", b"\x1b[?1047h", b"\x1b[?47h"];

impl Marks {
    /// Feed the next piece of output.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Mark> {
        let mut buf = std::mem::take(&mut self.held);
        buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        let mut text: Vec<u8> = Vec::new();
        let flush = |text: &mut Vec<u8>, out: &mut Vec<Mark>| {
            if !text.is_empty() {
                out.push(Mark::Out(String::from_utf8_lossy(text).into_owned()));
                text.clear();
            }
        };
        let prefix = format!("\x1b]{OSC};");
        let p = prefix.as_bytes();
        let mut i = 0;
        while i < buf.len() {
            if buf[i] == 0x1b {
                let rest = &buf[i..];
                // A mark, or the start of one cut off at the piece's end.
                if rest.len() < p.len() && p.starts_with(rest) {
                    break;
                }
                if rest.starts_with(p) {
                    let body = &rest[p.len()..];
                    // Its end: BEL, or ESC \.
                    let end = body.iter().enumerate().find_map(|(k, &b)| match b {
                        0x07 => Some((k, 1)),
                        0x1b if body.get(k + 1) == Some(&b'\\') => Some((k, 2)),
                        _ => None,
                    });
                    let Some((k, term)) = end else {
                        // Not ended yet: wait for more, unless it is far too
                        // long to be a mark.
                        if body.len() < 64 {
                            break;
                        }
                        text.push(buf[i]);
                        i += 1;
                        continue;
                    };
                    let what = String::from_utf8_lossy(&body[..k]).into_owned();
                    flush(&mut text, &mut out);
                    match what.as_str() {
                        "ok" => out.push(Mark::Ready),
                        "C" => out.push(Mark::Start),
                        d if d == "D" || d.starts_with("D;") => out.push(Mark::End(d.get(2..).and_then(|c| c.trim().parse().ok()))),
                        _ => {}
                    }
                    i += p.len() + k + term;
                    continue;
                }
                if ALT_SCREEN.iter().any(|a| rest.starts_with(a)) {
                    flush(&mut text, &mut out);
                    out.push(Mark::FullScreen);
                } else if ALT_SCREEN.iter().any(|a| rest.len() < a.len() && a.starts_with(rest)) {
                    break;
                }
            }
            text.push(buf[i]);
            i += 1;
        }
        self.held = buf[i..].to_vec();
        // A character cut at the end waits for its other bytes.
        if self.held.is_empty() {
            let cut = incomplete_tail(&text);
            if cut > 0 {
                self.held = text.split_off(text.len() - cut);
            }
        }
        flush(&mut text, &mut out);
        out
    }
}

/// How many bytes at the end of `b` start a UTF-8 character not finished.
fn incomplete_tail(b: &[u8]) -> usize {
    for back in 1..=3.min(b.len()) {
        let c = b[b.len() - back];
        if c & 0xC0 == 0x80 {
            continue;
        }
        let need = if c >= 0xF0 { 4 } else if c >= 0xE0 { 3 } else if c >= 0xC0 { 2 } else { 1 };
        return if need > back { back } else { 0 };
    }
    0
}

/// What a command's output keeps for its card: the last `max_lines` lines,
/// within `max_bytes`, and how many lines were cut above them.
#[derive(Default)]
pub struct Tail {
    text: String,
    cut: u64,
}

impl Tail {
    pub const LINES: usize = 400;
    pub const BYTES: usize = 48 * 1024;

    pub fn push(&mut self, s: &str) {
        self.text.push_str(s);
        if self.text.len() > Self::BYTES * 2 {
            self.trim();
        }
    }

    fn trim(&mut self) {
        let lines = self.text.matches('\n').count();
        if lines > Self::LINES {
            let mut drop = lines - Self::LINES;
            let mut at = 0;
            for (k, ch) in self.text.char_indices() {
                if ch == '\n' {
                    drop -= 1;
                    if drop == 0 {
                        at = k + 1;
                        break;
                    }
                }
            }
            self.cut += (lines - Self::LINES) as u64;
            self.text.drain(..at);
        }
        while self.text.len() > Self::BYTES {
            match self.text.find('\n') {
                Some(k) if k + 1 < self.text.len() => {
                    self.text.drain(..=k);
                    self.cut += 1;
                }
                _ => {
                    let mut k = self.text.len() - Self::BYTES;
                    while !self.text.is_char_boundary(k) {
                        k += 1;
                    }
                    self.text.drain(..k);
                }
            }
        }
    }

    /// The kept text and the lines cut above it.
    pub fn take(mut self) -> (String, u64) {
        self.trim();
        (self.text, self.cut)
    }

    pub fn text(&self) -> &str {
        &self.text
    }
}

/// How the shell marks a command: its own hooks, or marks typed around it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Way {
    Hooks,
    Wrap { fish: bool },
}

/// The line that puts the hooks into a zsh or bash, ending with the `ok`
/// mark (printed only once they are in) and a clear. Begins with a space,
/// which keeps it out of a shell's history that ignores such lines.
pub fn hooks_line(shell: &str) -> Option<String> {
    let c = format!("printf '\\033]{OSC};C\\007'");
    let d = format!("printf '\\033]{OSC};D;%s\\007' \"$__rg_s\"");
    let ok = format!("printf '\\033]{OSC};ok\\007'");
    match shell {
        "zsh" => Some(format!(
            " __rg_c() {{ {c}; }}; __rg_d() {{ local __rg_s=$?; {d}; }}; autoload -Uz add-zsh-hook && add-zsh-hook preexec __rg_c && precmd_functions=(__rg_d ${{precmd_functions:#__rg_d}}) && {ok}; clear"
        )),
        // PS0 needs bash 4.4.
        "bash" => Some(format!(
            " __rg_d() {{ local __rg_s=$?; {d}; return $__rg_s; }}; if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then PS0=\"$PS0\"$'\\033]{OSC};C\\007'; PROMPT_COMMAND=\"__rg_d${{PROMPT_COMMAND:+;$PROMPT_COMMAND}}\"; {ok}; fi; clear"
        )),
        _ => None,
    }
}

/// What to type for `cmd`: itself under hooks; with the marks around it
/// otherwise.
pub fn typed(cmd: &str, way: Way) -> String {
    match way {
        Way::Hooks => cmd.to_string(),
        Way::Wrap { fish } => {
            let st = if fish { "$status" } else { "$?" };
            format!(" printf '\\033]{OSC};C\\007'; {cmd}\nprintf '\\033]{OSC};D;%s\\007' {st}")
        }
    }
}

/// Where the companion shell's output is copied.
fn log_path(pane: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("regatta-chat-shell");
    let _ = std::fs::create_dir_all(&dir);
    // Once per app run: the logs left by apps that have quit go.
    static SWEPT: std::sync::Once = std::sync::Once::new();
    SWEPT.call_once(|| {
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            if e.file_name().to_str().is_some_and(is_left) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    });
    dir.join(format!("{}-{}.log", std::process::id(), pane.trim_start_matches('%')))
}

/// Whether `name` is a log (`<pid>-<pane>.log`) of an app that has quit. One
/// still running, a second copy of the app or a test, is reading its own.
fn is_left(name: &str) -> bool {
    let pid = name.strip_suffix(".log").and_then(|n| n.split_once('-')).and_then(|(pid, _)| pid.parse::<i64>().ok());
    pid.is_some_and(|p| !crew_core::status::pid_alive(p))
}

/// A log past this is emptied before the next command: only what comes
/// after a command is typed is read.
const LOG_MAX: u64 = 8 << 20;

/// The session's companion shell: its pane id, the command it runs and
/// whether its pane is shown (the window not zoomed on the relay's pane).
fn find_shell(t: &Target) -> Result<Option<(String, String, bool)>, String> {
    let list = tmux_out(&t.socket, &["list-panes", "-t", &format!("{}:", t.session), "-F", "#{pane_id}|#{@seamux_role}|#{window_zoomed_flag}|#{pane_current_command}"])?;
    Ok(list
        .lines()
        .map(|l| l.splitn(4, '|').collect::<Vec<_>>())
        .filter(|r| r.len() == 4 && r[1] == "shell")
        .map(|r| (r[0].to_string(), r[3].to_string(), r[2] != "1"))
        .next())
}

/// Whether `pane` is there and its output goes to `log`: a pane has one
/// pipe, and a second app on the same chat points it at its own log.
fn pipes_to(t: &Target, pane: &str, log: &std::path::Path) -> Result<bool, String> {
    let now = tmux_out(&t.socket, &["display-message", "-p", "-t", pane, "#{pane_id}|#{pane_pipe}|#{@seamux_log}"])?;
    Ok(now == format!("{pane}|1|{}", log.display()))
}

/// The companion shell, made (hidden) when there is none, copying its
/// output to its log, with its marks in. Answers its pane, how it marks a
/// command, and the log.
pub fn ready(t: &Target) -> Result<(String, Way, PathBuf), String> {
    let made = match find_shell(t)? {
        Some((id, _, _)) => id,
        None => {
            let main = main_pane(t).ok_or("the chat has no pane")?;
            let cwd = tmux_out(&t.socket, &["display-message", "-p", "-t", &main, "#{pane_current_path}"])?;
            let id = tmux_out(&t.socket, &["split-window", "-d", "-v", "-l", "40%", "-t", &main, "-c", &cwd, "-P", "-F", "#{pane_id}"])?;
            tmux_ok(&t.socket, &["set-option", "-p", "-t", &id, "@seamux_role", "shell"])?;
            // Hidden until the person opens it.
            tmux_ok(&t.socket, &["resize-pane", "-Z", "-t", &main])?;
            id
        }
    };
    let log = log_path(&made);
    if !log.exists() || !pipes_to(t, &made, &log)? {
        let _ = std::fs::write(&log, b"");
        let cmd = format!("cat >> {}", crate::pty::sh_quote(&log.to_string_lossy()));
        tmux_ok(&t.socket, &["pipe-pane", "-O", "-t", &made, &cmd])?;
        tmux_ok(&t.socket, &["set-option", "-p", "-t", &made, "@seamux_log", &log.to_string_lossy()])?;
    }
    let way = match tmux_out(&t.socket, &["show-options", "-p", "-v", "-t", &made, "@seamux_marks"]).unwrap_or_default().as_str() {
        "hooks" => Way::Hooks,
        "fish" => Way::Wrap { fish: true },
        "wrap" => Way::Wrap { fish: false },
        _ => {
            let way = install(t, &made, &log)?;
            let v = match way {
                Way::Hooks => "hooks",
                Way::Wrap { fish: true } => "fish",
                Way::Wrap { fish: false } => "wrap",
            };
            tmux_ok(&t.socket, &["set-option", "-p", "-t", &made, "@seamux_marks", v])?;
            way
        }
    };
    Ok((made, way, log))
}

/// The shell's name, once it is at its prompt (a shell just made may still
/// be starting).
fn wait_for_shell(t: &Target, pane: &str) -> Result<String, String> {
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        let now = tmux_out(&t.socket, &["display-message", "-p", "-t", pane, "#{pane_current_command}"])?;
        if is_shell(&now) {
            return Ok(now.trim_start_matches('-').rsplit('/').next().unwrap_or("").to_string());
        }
        if Instant::now() > end {
            return Err(format!("the chat's shell is busy running {now}"));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Put the hooks into the shell when it is zsh or bash, and see them take.
fn install(t: &Target, pane: &str, log: &PathBuf) -> Result<Way, String> {
    let name = wait_for_shell(t, pane)?;
    let Some(line) = hooks_line(&name) else {
        return Ok(Way::Wrap { fish: name == "fish" });
    };
    let from = std::fs::metadata(log).map(|m| m.len()).unwrap_or(0);
    type_line(t, pane, &line)?;
    let end = Instant::now() + Duration::from_secs(3);
    let mut marks = Marks::default();
    let mut at = from;
    let mut ready = false;
    while Instant::now() < end {
        let (bytes, next) = read_from(log, at);
        at = next;
        for m in marks.feed(&bytes) {
            match m {
                Mark::Ready => ready = true,
                // The hooks' first end mark, for the install line itself:
                // read here, so the first command's follower never takes it
                // for its own end.
                Mark::End(_) if ready => return Ok(Way::Hooks),
                _ => {}
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(if ready { Way::Hooks } else { Way::Wrap { fish: false } })
}

/// Type `text` into the pane and enter it: pasted, so a newline in it is
/// part of the command rather than an Enter, and no key in it is taken as
/// one of tmux's.
fn type_line(t: &Target, pane: &str, text: &str) -> Result<(), String> {
    let buf = format!("regatta-cmd-{}", pane.trim_start_matches('%'));
    tmux_ok(&t.socket, &["set-buffer", "-b", &buf, "--", text])?;
    tmux_ok(&t.socket, &["paste-buffer", "-p", "-d", "-b", &buf, "-t", pane])?;
    tmux_ok(&t.socket, &["send-keys", "-t", pane, "Enter"])
}

/// The log's bytes from `at`, and where they end.
fn read_from(log: &PathBuf, at: u64) -> (Vec<u8>, u64) {
    let Ok(mut f) = std::fs::File::open(log) else { return (Vec::new(), at) };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    // The log was started again under us: read it from its start.
    let at = if len < at { 0 } else { at };
    if f.seek(SeekFrom::Start(at)).is_err() {
        return (Vec::new(), at);
    }
    let mut b = Vec::new();
    let _ = f.take(1 << 20).read_to_end(&mut b);
    let next = at + b.len() as u64;
    (b, next)
}

/// What a run tells whoever follows it.
#[derive(Debug, Clone, PartialEq)]
pub enum Said {
    Out(String),
    FullScreen,
    /// It ended: its status (None when unknown), or `lost` when its
    /// end can't be seen: the shell went first, or its output did.
    End { code: Option<i32>, lost: bool },
}

/// The log's length once nothing has come for a moment (at most a second).
fn settled(log: &PathBuf) -> u64 {
    let len = || std::fs::metadata(log).map(|m| m.len()).unwrap_or(0);
    let end = Instant::now() + Duration::from_secs(1);
    let mut was = len();
    loop {
        std::thread::sleep(Duration::from_millis(120));
        let now = len();
        if now == was || Instant::now() > end {
            return now;
        }
        was = now;
    }
}

/// A command typed into the shell: where to read what it writes.
pub struct Started {
    pane: String,
    log: PathBuf,
    from: u64,
}

/// Type `cmd` into the session's companion shell (made the first time).
/// Refused while the shell runs something else.
pub fn start(t: &Target, cmd: &str) -> Result<Started, String> {
    let cmd = cmd.trim_end();
    if cmd.trim().is_empty() {
        return Err("no command".into());
    }
    // Before the pipe is touched: another app may be reading what runs.
    if let Some((pane, _, _)) = find_shell(t)? {
        wait_for_shell(t, &pane)?;
    }
    let (pane, way, log) = ready(t)?;
    wait_for_shell(t, &pane)?;
    if std::fs::metadata(&log).map(|m| m.len()).unwrap_or(0) > LOG_MAX {
        // pipe-pane's cat appends, so it writes from the new end.
        let _ = std::fs::OpenOptions::new().write(true).open(&log).and_then(|f| f.set_len(0));
    }
    // tmux says the shell is back before its precmd has written the end
    // mark of a command the person typed in the drawer: wait for the log
    // to go quiet, so that mark falls before `from` and never ends this run.
    let from = settled(&log);
    type_line(t, &pane, &typed(cmd, way))?;
    Ok(Started { pane, log, from })
}

/// Tell `say` what a started command writes, until it ends. `stop` is
/// asked now and then whether to give up following (the command itself
/// goes on in the shell).
pub fn follow(t: &Target, s: Started, mut say: impl FnMut(Said), stop: impl Fn() -> bool) {
    let Started { pane, log, from } = s;
    let mut marks = Marks::default();
    let mut at = from;
    let mut started = false;
    let mut looked = Instant::now();
    loop {
        if stop() {
            return;
        }
        let (bytes, next) = read_from(&log, at);
        at = next;
        for m in marks.feed(&bytes) {
            match m {
                Mark::Start => started = true,
                Mark::Out(s) if started => say(Said::Out(s)),
                Mark::FullScreen if started => say(Said::FullScreen),
                // An end with no start still ends it: zsh runs precmd but
                // not preexec for a line it cannot parse (`echo )`).
                Mark::End(code) => {
                    say(Said::End { code, lost: false });
                    return;
                }
                _ => {}
            }
        }
        if bytes.is_empty() {
            // Its log went, so nothing more of it can be read: not its end
            // either, which would leave the card running for good.
            if !log.exists() {
                say(Said::End { code: None, lost: true });
                return;
            }
            // The shell's pane went (closed, or the chat with it), or its
            // output now goes to another app's log.
            if looked.elapsed() > Duration::from_secs(1) {
                looked = Instant::now();
                if !pipes_to(t, &pane, &log).unwrap_or(false) {
                    say(Said::End { code: None, lost: true });
                    return;
                }
            }
            std::thread::sleep(Duration::from_millis(60));
        }
    }
}

/// `start` then `follow`.
pub fn run(t: &Target, cmd: &str, say: impl FnMut(Said), stop: impl Fn() -> bool) -> Result<(), String> {
    let s = start(t, cmd)?;
    follow(t, s, say, stop);
    Ok(())
}

/// Stop what the companion shell runs (Ctrl-C).
pub fn interrupt(t: &Target) -> Result<(), String> {
    let (pane, _, _) = find_shell(t)?.ok_or("the chat has no shell")?;
    tmux_ok(&t.socket, &["send-keys", "-t", &pane, "C-c"])
}

/// Show the companion shell alone in its window (`true`: the relay's pane
/// zoomed away) or hide it again behind the relay's. Answers whether there
/// is one.
pub fn show(t: &Target, on: bool) -> Result<bool, String> {
    // One already there is only shown: its pipe is the next command's to
    // set, and a program may be running in it.
    if on && find_shell(t)?.is_none() {
        ready(t)?;
    }
    let main = main_pane(t).ok_or("the chat has no pane")?;
    let Some((pane, _, _)) = find_shell(t)? else {
        // No shell (it exited, or was never made): the relay's pane is
        // still the one to show, selected, so its keys go to it.
        if !on {
            tmux_ok(&t.socket, &["select-pane", "-t", &main])?;
        }
        return Ok(false);
    };
    let zoomed = tmux_out(&t.socket, &["display-message", "-p", "-t", &pane, "#{window_zoomed_flag}"])? == "1";
    let active = tmux_out(&t.socket, &["display-message", "-p", "-t", &pane, "#{pane_active}"])? == "1";
    // Already zoomed on the pane wanted: avoid an unzoom/re-zoom resize flicker.
    if zoomed && on == active {
        return Ok(true);
    }
    // Unzoom, pick the pane wanted, and zoom it.
    if zoomed {
        tmux_ok(&t.socket, &["resize-pane", "-Z", "-t", if active { &pane } else { &main }])?;
    }
    let want = if on { &pane } else { &main };
    tmux_ok(&t.socket, &["select-pane", "-t", want])?;
    tmux_ok(&t.socket, &["resize-pane", "-Z", "-t", want])?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(pieces: &[&[u8]]) -> Vec<Mark> {
        let mut m = Marks::default();
        let mut out = Vec::new();
        for p in pieces {
            out.extend(m.feed(p));
        }
        // Join neighbouring text, however it was cut.
        let mut joined: Vec<Mark> = Vec::new();
        for x in out {
            match (joined.last_mut(), x) {
                (Some(Mark::Out(a)), Mark::Out(b)) => a.push_str(&b),
                (_, x) => joined.push(x),
            }
        }
        joined
    }

    #[test]
    fn marks_are_found_whole_or_cut_and_the_output_between_them_kept() {
        let s = b"$ ls\r\n\x1b]7701;C\x07a.txt\r\n\x1b[31mb\x1b[0m\r\n\x1b]7701;D;0\x07$ ";
        let want = vec![Mark::Out("$ ls\r\n".into()), Mark::Start, Mark::Out("a.txt\r\n\x1b[31mb\x1b[0m\r\n".into()), Mark::End(Some(0)), Mark::Out("$ ".into())];
        assert_eq!(all(&[s]), want);
        // Cut at every byte.
        let pieces: Vec<&[u8]> = s.chunks(1).collect();
        assert_eq!(all(&pieces), want);
        // ST ends one too, and a status may be missing.
        assert_eq!(all(&[b"\x1b]7701;D\x1b\\"]), vec![Mark::End(None)]);
        assert_eq!(all(&[b"\x1b]7701;ok\x07"]), vec![Mark::Ready]);
        // Another OSC (a title) is output, left alone.
        assert_eq!(all(&[b"\x1b]0;t\x07x"]), vec![Mark::Out("\x1b]0;t\x07x".into())]);
    }

    #[test]
    fn a_character_cut_between_pieces_comes_out_whole() {
        let s = "héllo ✓".as_bytes();
        for k in 1..s.len() {
            assert_eq!(all(&[&s[..k], &s[k..]]), vec![Mark::Out("héllo ✓".into())], "cut at {k}");
        }
    }

    #[test]
    fn the_alternate_screen_says_full_screen() {
        assert_eq!(all(&[b"\x1b]7701;C\x07\x1b[?10", b"49h"]), vec![Mark::Start, Mark::FullScreen, Mark::Out("\x1b[?1049h".into())]);
    }

    #[test]
    fn a_long_output_keeps_its_tail_and_counts_what_it_cut() {
        let mut t = Tail::default();
        for k in 0..1000 {
            t.push(&format!("line {k}\n"));
        }
        let (text, cut) = t.take();
        assert_eq!(cut, 600);
        assert!(text.starts_with("line 600\n") && text.ends_with("line 999\n"));
        let mut t = Tail::default();
        t.push(&"x".repeat(Tail::BYTES * 3));
        let (text, _) = t.take();
        assert_eq!(text.len(), Tail::BYTES);
    }

    #[test]
    fn only_logs_whose_app_has_quit_are_swept() {
        let gone = {
            let mut c = std::process::Command::new("true").spawn().unwrap();
            c.wait().unwrap();
            c.id()
        };
        assert!(is_left(&format!("{gone}-3.log")));
        assert!(!is_left(&format!("{}-3.log", std::process::id())));
        // Another app still running, a test's or a second one: its shells write to it.
        assert!(!is_left(&format!("{}-1.log", std::os::unix::process::parent_id())));
        assert!(!is_left("notes.txt") && !is_left("x-1.log"));
    }

    #[test]
    fn a_wrapped_command_prints_its_own_marks() {
        assert_eq!(typed("ls", Way::Hooks), "ls");
        assert!(typed("ls", Way::Wrap { fish: false }).ends_with("printf '\\033]7701;D;%s\\007' $?"));
        assert!(typed("ls", Way::Wrap { fish: true }).ends_with("$status"));
        assert!(hooks_line("fish").is_none());
        assert!(hooks_line("zsh").unwrap().starts_with(' '));
    }

    /// tmux's server for a test, killed when the test ends.
    struct Server(String);
    impl Drop for Server {
        fn drop(&mut self) {
            let _ = std::process::Command::new(crate::pty::tmux_bin()).args(["-S", &self.0, "kill-server"]).output();
        }
    }

    /// Live: a command runs in a hidden companion shell made for it, its
    /// output and status come back, `cd` carries to the next, and a
    /// multi-line script runs as one.
    #[test]
    fn commands_run_in_the_companion_shell_and_the_shell_keeps_its_folder() {
        let tmux = crate::pty::tmux_bin();
        let has = |b: &str| std::process::Command::new(b).arg("--version").output().is_ok();
        if std::process::Command::new(&tmux).arg("-V").output().is_err() {
            return;
        }
        for shell in ["zsh", "bash", "sh"] {
            if !has(shell) && shell != "sh" {
                continue;
            }
            let dir = std::env::temp_dir().join(format!("rg-chsh-{}-{shell}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("sub")).unwrap();
            let sock = dir.join("s.sock").to_string_lossy().into_owned();
            let _server = Server(sock.clone());
            // A plain shell, as a relay's pane would be; the companion is
            // started with the same shell by default-shell.
            let ok = std::process::Command::new(&tmux)
                .args(["-S", &sock, "-f", "/dev/null", "new-session", "-d", "-s", "c", "-x", "100", "-y", "30", "-c", &dir.to_string_lossy(), "sleep 600"])
                .status()
                .unwrap()
                .success();
            assert!(ok);
            let sh = format!("/bin/{shell}");
            let sh = if std::path::Path::new(&sh).exists() { sh } else { shell.to_string() };
            tmux_ok(&sock, &["set-option", "-g", "default-shell", &sh]).unwrap();
            // A clean rc: no person's prompt.
            tmux_ok(&sock, &["set-environment", "-g", "ZDOTDIR", &dir.to_string_lossy()]).unwrap();
            tmux_ok(&sock, &["set-environment", "-g", "ENV", "/dev/null"]).unwrap();
            let t = Target { socket: sock.clone(), session: "c".into() };
            let go = |cmd: &str| {
                let mut out = String::new();
                let mut end = None;
                run(&t, cmd, |s| match s {
                    Said::Out(o) => out.push_str(&o),
                    Said::End { code, .. } => end = Some(code),
                    Said::FullScreen => {}
                }, || false)
                .unwrap();
                (out.replace('\r', ""), end.flatten())
            };
            let (out, code) = go("echo hi-$((6*7))");
            assert!(out.contains("hi-42"), "{shell}: {out:?}");
            assert_eq!(code, Some(0), "{shell}");
            let (_, code) = go("cd sub && false");
            assert_eq!(code, Some(1), "{shell}");
            let (out, _) = go("pwd");
            assert!(out.lines().any(|l| l.trim_end().ends_with("/sub")), "{shell}: {out:?}");
            // A line the shell cannot parse still ends.
            let (_, code) = go("echo )");
            assert!(code != Some(0), "{shell}: {code:?}");
            let (out, code) = go("echo one\necho two");
            assert!(out.contains("one") && out.contains("two"), "{shell}: {out:?}");
            assert_eq!(code, Some(0), "{shell}");
            // Its log removed while it runs: the run ends as lost, and the
            // next command gets a log again.
            let s = start(&t, "echo begun; sleep 1").unwrap();
            let log = s.log.clone();
            let began = Instant::now();
            let mut end = None;
            follow(&t, s, |s| match s {
                Said::Out(o) if o.contains("begun") => std::fs::remove_file(&log).unwrap(),
                Said::End { code, lost } => end = Some((code, lost)),
                _ => {}
            }, || began.elapsed() > Duration::from_secs(20));
            assert_eq!(end, Some((None, true)), "{shell}");
            std::thread::sleep(Duration::from_millis(1500));
            let (out, code) = go("echo back");
            assert!(out.contains("back"), "{shell}: {out:?}");
            assert_eq!(code, Some(0), "{shell}");
            // Another app points the shell's pipe at its own log: this
            // app's next command takes it back, and one it is taken from
            // ends as lost.
            let other = dir.join("other.log");
            let take = || {
                tmux_ok(&sock, &["pipe-pane", "-O", "-t", &find_shell(&t).unwrap().unwrap().0, &format!("cat >> {}", crate::pty::sh_quote(&other.to_string_lossy()))]).unwrap();
                tmux_ok(&sock, &["set-option", "-p", "-t", &find_shell(&t).unwrap().unwrap().0, "@seamux_log", &other.to_string_lossy()]).unwrap();
            };
            take();
            let (out, code) = go("echo mine");
            assert!(out.contains("mine"), "{shell}: {out:?}");
            assert_eq!(code, Some(0), "{shell}");
            let s = start(&t, "echo begun; sleep 8").unwrap();
            let began = Instant::now();
            let mut end = None;
            follow(&t, s, |s| match s {
                Said::Out(o) if o.contains("begun") => take(),
                Said::End { code, lost } => end = Some((code, lost)),
                _ => {}
            }, || began.elapsed() > Duration::from_secs(20));
            assert_eq!(end, Some((None, true)), "{shell}");
            // Busy, and piped to another app: it still opens, at once, and
            // the pipe stays the other app's.
            let began = Instant::now();
            assert!(show(&t, true).unwrap(), "{shell}");
            assert!(began.elapsed() < Duration::from_secs(3), "{shell}");
            let pane = find_shell(&t).unwrap().unwrap().0;
            assert!(pipes_to(&t, &pane, &other).unwrap(), "{shell}");
            assert!(show(&t, false).unwrap(), "{shell}");
            // The shell stays hidden behind the relay's pane.
            let look = tmux_out(&sock, &["list-panes", "-t", "c:", "-F", "#{@seamux_role}:#{window_zoomed_flag}"]).unwrap();
            assert_eq!(look, ":1\nshell:1", "{shell}");
            assert!(show(&t, true).unwrap());
            assert_eq!(tmux_out(&sock, &["display-message", "-p", "-t", "c:", "#{@seamux_role}"]).unwrap(), "shell");
            drop(_server);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
