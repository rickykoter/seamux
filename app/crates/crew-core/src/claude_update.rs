//! Claude Code's update notice, and moving its sessions onto the new build.
//!
//! Claude Code prints a notice over its prompt box when a newer version is
//! out: `Update available! Run: brew upgrade` in older builds, `Update
//! available · run brew upgrade claude-code@latest` since 2.1.33x. The app
//! offers the upgrade once, and runs it only when the person says so. A
//! session keeps running the binary it started with after the upgrade (its
//! executable shows as `<cask>/<old>.upgrading/claude`, deleted), so each one
//! is then restarted with `claude --resume`, pane by pane, and only when
//! restarting costs nothing:
//!
//! - it is at rest: idle, no background task of any kind (monitors
//!   included), not bg_only, no background shell running in its
//!   transcript, no question on screen, and not the pane the person has in
//!   focus (`hold`);
//! - its prompt cache has gone cold. A resumed session's next message sends
//!   the whole transcript again: with a warm cache that is a cheap read,
//!   with a cold one it is a full write whether or not the session
//!   restarted. So a pane waits until nothing has happened in it
//!   for longer than its cache lasts: 5 minutes when its transcript shows
//!   5-minute cache writes, else the `updateColdMinutes` setting in
//!   crew-local's config.json (60 by default, the 1-hour TTL).
//!
//! The app checks again right before each restart.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Map, Value};

use crate::backend::tmux::TmuxBackend;
use crate::backend::Backend;
use crate::bgshells::Shell;
use crate::status::{self, Pane};

/// The 1-hour prompt cache, the default threshold.
pub const HOUR_MS: u64 = 60 * 60_000;
/// The 5-minute prompt cache.
pub const FIVE_MIN_MS: u64 = 5 * 60_000;
/// The Homebrew cask the notice names.
pub const CASK: &str = "claude-code@latest";
/// crew-local's setting for the cold threshold of a 1-hour-cache session.
pub const SETTING: &str = "updateColdMinutes";

/// A line of Claude Code's update notice, in either form.
pub fn is_notice(line: &str) -> bool {
    let t = line.trim();
    t.starts_with("Update available!") || t.starts_with("Update available ·")
}

/// A full-width rule Claude Code draws around its prompt box.
fn is_rule(line: &str) -> bool {
    let t = line.trim();
    t.chars().count() >= 20 && t.chars().all(|c| c == '─')
}

/// Whether a Claude screen shows the update notice where Claude Code puts
/// it: in the few lines over its prompt box, or under it. The same words in
/// the conversation above (Claude quoting them) do not count.
pub fn screen_notice(screen: &str) -> bool {
    let lines: Vec<&str> = screen.lines().collect();
    let rules: Vec<usize> = lines.iter().enumerate().filter(|(_, l)| is_rule(l)).map(|(i, _)| i).collect();
    let Some(&top) = rules.iter().rev().nth(1) else { return false };
    if !lines.get(top + 1).is_some_and(|l| l.trim_start().starts_with('❯')) {
        return false;
    }
    let above = lines[..top].iter().rev().filter(|l| !l.trim().is_empty()).take(3);
    above.chain(lines[top..].iter()).any(|l| is_notice(l))
}

/// The cache lifetime the session's last cache write used, from the tail
/// of its transcript (Claude Code records each reply's usage, with
/// `cache_creation.ephemeral_5m_input_tokens` and `..._1h_...`). None when
/// the tail has no write that says.
pub fn ttl_seen(tail: &str) -> Option<u64> {
    for line in tail.lines().rev() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let Some(c) = v.pointer("/message/usage/cache_creation") else { continue };
        let n = |k: &str| c.get(k).and_then(Value::as_u64).unwrap_or(0);
        if n("ephemeral_1h_input_tokens") > 0 {
            return Some(HOUR_MS);
        }
        if n("ephemeral_5m_input_tokens") > 0 {
            return Some(FIVE_MIN_MS);
        }
    }
    None
}

/// `updateColdMinutes` from crew-local's config, when it is a positive number.
pub fn setting(cfg: &Map<String, Value>) -> Option<u64> {
    cfg.get(SETTING).and_then(Value::as_f64).filter(|m| m.is_finite() && *m > 0.0).map(|m| (m * 60_000.0) as u64)
}

/// How long a pane must have been still before its cache counts as cold:
/// 5 minutes for a session seen writing 5-minute caches, else the setting
/// (`setting_ms`), else an hour.
pub fn cold_ms(setting_ms: Option<u64>, seen: Option<u64>) -> u64 {
    if seen == Some(FIVE_MIN_MS) {
        return FIVE_MIN_MS;
    }
    setting_ms.unwrap_or(HOUR_MS)
}

/// The last time anything happened in a pane, in ms: its hooks' last write,
/// a tool starting or ending, or its transcript growing.
pub fn last_activity(p: &Pane, activity: (u64, u64), transcript_ms: u64) -> u64 {
    p.at.max(activity.0).max(activity.1).max(transcript_ms)
}

/// Why a pane may not restart now.
#[derive(Clone, Debug, PartialEq)]
pub enum Hold {
    /// Its state is not idle (working, needs_input, ended).
    State(String),
    /// Its screen shows a turn running.
    Turn,
    /// A background task still runs (any kind, monitors too): its kind and label.
    Background(String, String),
    /// Only background work kept its last turn going.
    BgOnly,
    /// A background shell still runs, by its command.
    Shell(String),
    /// A question or a permission prompt is open.
    Asking,
    /// The person has this pane in focus.
    Focused,
    /// Its cache is still warm: this long until it is cold.
    Warm(u64),
}

impl Hold {
    /// The reason, as the Dock card says it.
    pub fn why(&self) -> String {
        match self {
            Hold::State(s) if s == "needs_input" => "waiting on you".into(),
            Hold::State(s) => s.clone(),
            Hold::Turn => "a turn is running".into(),
            Hold::Background(kind, label) => format!("a {kind} runs ({label})"),
            Hold::BgOnly => "background work is finishing".into(),
            Hold::Shell(cmd) => format!("a background shell runs ({})", cmd.chars().take(40).collect::<String>()),
            Hold::Asking => "a question is open".into(),
            Hold::Focused => "you are in it".into(),
            Hold::Warm(ms) => format!("cache warm for {} more min", ms.div_ceil(60_000)),
        }
    }
}

/// What the restart check reads about one pane.
pub struct Look<'a> {
    pub pane: &'a Pane,
    /// Its session's background shells (bgshells::of_session).
    pub shells: &'a [Shell],
    /// Its screen, read just now.
    pub screen: &'a str,
    /// The person has it in focus.
    pub focused: bool,
    /// `last_activity`, and the cold threshold (`cold_ms`).
    pub last: u64,
    pub cold_ms: u64,
    pub now: u64,
}

/// Why `l`'s pane must not restart now, or None when it may: every rule of
/// rest holds and its cache is cold.
pub fn hold(l: &Look) -> Option<Hold> {
    let p = l.pane;
    if p.state != "idle" {
        return Some(Hold::State(p.state.clone()));
    }
    if status::screen_busy(l.screen) {
        return Some(Hold::Turn);
    }
    if let Some(b) = p.background.iter().chain(p.idle_tasks.iter()).next() {
        return Some(Hold::Background(if b.kind.is_empty() { "task".into() } else { b.kind.clone() }, b.label.clone()));
    }
    if p.bg_only {
        return Some(Hold::BgOnly);
    }
    if let Some(s) = l.shells.iter().find(|s| s.status == "running") {
        return Some(Hold::Shell(s.command.clone()));
    }
    if p.question.is_some() || status::screen_asks(l.screen) {
        return Some(Hold::Asking);
    }
    if l.focused {
        return Some(Hold::Focused);
    }
    let still = l.now.saturating_sub(l.last);
    if still <= l.cold_ms {
        return Some(Hold::Warm(l.cold_ms - still + 1));
    }
    None
}

/// Whether a process running `running` is on an older build than the one
/// installed at `installed` (both as real paths).
pub fn stale(running: &Path, installed: &Path) -> bool {
    running != installed
}

// --- reading the machine -------------------------------------------------------

/// The Claude Code processes on terminal `tty` (as `ps -t` takes it). None
/// when ps did not answer.
pub fn claude_pids(tty: &str) -> Option<Vec<u32>> {
    let ps = crate::py::env_or("CREW_PS").unwrap_or_else(|| "/bin/ps".into());
    let out = Command::new(ps).args(["-t", tty, "-o", "pid=,comm="]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| {
        let (pid, comm) = l.trim().split_once(char::is_whitespace)?;
        crate::backend::tmux::is_claude(comm).then(|| pid.parse().ok()).flatten()
    }).collect())
}

/// The executable process `pid` runs, as the kernel holds it: after an
/// upgrade replaced it, the path it had then.
pub fn exe_of(pid: u32) -> Option<PathBuf> {
    let out = Command::new("/usr/sbin/lsof").args(["-a", "-p", &pid.to_string(), "-d", "txt", "-Fn"]).output().ok()?;
    String::from_utf8_lossy(&out.stdout).lines().find_map(|l| l.strip_prefix('n').map(PathBuf::from))
}

/// Homebrew, where it installs itself.
pub fn brew() -> Option<PathBuf> {
    ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].iter().map(PathBuf::from).find(|p| p.is_file())
}

/// The `claude` Homebrew links, through its link: the build a new session runs.
pub fn installed() -> Option<PathBuf> {
    let bin = brew()?.parent()?.join("claude");
    std::fs::canonicalize(bin).ok()
}

/// "2.1.346" from `claude --version`'s "2.1.346 (Claude Code)".
pub fn parse_version(out: &str) -> Option<String> {
    let v = out.split_whitespace().next()?;
    v.chars().all(|c| c.is_ascii_digit() || c == '.').then(|| v.to_string()).filter(|v| v.contains('.'))
}

/// The version of the Claude Code at `exe`.
pub fn version_of(exe: &Path) -> Option<String> {
    let out = Command::new(exe).arg("--version").output().ok()?;
    parse_version(&String::from_utf8_lossy(&out.stdout))
}

/// Run `brew upgrade claude-code@latest`. Ok with the installed build and
/// its version; Err with the end of what brew said.
pub fn upgrade() -> Result<(PathBuf, String), String> {
    let brew = brew().ok_or("Homebrew is not installed where it usually is")?;
    let out = Command::new(&brew).args(["upgrade", CASK]).env("HOMEBREW_NO_INSTALL_CLEANUP", "1").output()
        .map_err(|e| format!("brew did not run: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let last: Vec<&str> = err.lines().filter(|l| !l.trim().is_empty()).collect();
        return Err(format!("brew upgrade failed: {}", last[last.len().saturating_sub(2)..].join(" ")));
    }
    let exe = installed().ok_or("brew upgraded, but no claude is linked")?;
    let version = version_of(&exe).ok_or("the new claude did not say its version")?;
    Ok((exe, version))
}

// --- one live pane ---------------------------------------------------------------

/// What the check reads outside the pane: where pane files live, the home
/// whose `.claude` holds transcripts, the cold setting, which pane is in
/// focus, and the time.
pub struct Env<'a> {
    pub files: &'a Path,
    pub home: &'a Path,
    pub setting_ms: Option<u64>,
    pub focused: &'a dyn Fn(&str) -> bool,
    pub now: u64,
}

/// A pane's file, under the key its hooks wrote (the pane id in any case).
pub fn pane_file(files: &Path, pane: &str) -> Option<Pane> {
    [pane.to_string(), pane.to_uppercase(), pane.to_lowercase()].iter().find_map(|k| status::read(files, k))
}

fn mtime_ms(p: &Path) -> u64 {
    std::fs::metadata(p).and_then(|m| m.modified()).ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Read live pane `pane` on `t` now: its file, and why it may not restart
/// (None: it may). Err when there is nothing to judge (no pane file, no
/// session id, tmux not answering for it).
pub fn look_now(t: &TmuxBackend, env: &Env, pane: &str) -> Result<(Pane, Option<Hold>), String> {
    let p = pane_file(env.files, pane).ok_or("it has no pane file")?;
    if p.session.is_empty() {
        return Err("its session id is not known".into());
    }
    let target = t.target(pane)?.ok_or("its tmux session is gone")?;
    let (main, _) = crate::backend::tmux::main_pane(&target).ok_or("tmux did not say which pane runs Claude")?;
    let o = crate::backend::tmux::tmux(&target.socket, &["capture-pane", "-p", "-J", "-t", &main, "-S", "-60"]).map_err(|e| e.to_string())?;
    if !o.status.success() {
        return Err("its screen could not be read".into());
    }
    let screen = String::from_utf8_lossy(&o.stdout).into_owned();
    let shells = crate::bgshells::of_session(env.home, &p.session);
    let transcript = crate::bgshells::transcript_of(env.home, &p.session);
    let (written, ttl) = transcript.as_deref()
        .map(|f| (mtime_ms(f), ttl_seen(&crate::bgshells::tail(f, 256 * 1024))))
        .unwrap_or((0, None));
    let last = last_activity(&p, status::activity(env.files, p.key()), written);
    let h = hold(&Look { pane: &p, shells: &shells, screen: &screen, focused: (env.focused)(pane), last,
                         cold_ms: cold_ms(env.setting_ms, ttl), now: env.now });
    Ok((p, h))
}

/// What `restart_at_rest` did.
#[derive(Debug, PartialEq)]
pub enum Restart {
    /// Not now: a rule held it back.
    Held(Hold),
    /// Restarted, resuming this session.
    Resumed(String),
}

/// Check pane `pane` again, right before: when it is still at rest and
/// cold, run `line(its file)` (the resume line, harness::resume_for) in it
/// in place of what runs there (TmuxBackend::relaunch, in `cwd`).
pub fn restart_at_rest(t: &TmuxBackend, env: &Env, pane: &str, cwd: &str,
                       line: &dyn Fn(&Pane) -> Result<String, String>) -> Result<Restart, String> {
    let (p, h) = look_now(t, env, pane)?;
    if let Some(h) = h {
        return Ok(Restart::Held(h));
    }
    t.relaunch(pane, &line(&p)?, cwd)?;
    Ok(Restart::Resumed(p.session))
}

// --- the upgrade record ---------------------------------------------------------

/// An upgrade the person approved, until every session runs it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Record {
    /// When it finished (ms).
    pub at: u64,
    pub version: String,
    /// The installed build, as a real path.
    pub exe: String,
    /// Panes restarted onto it, and panes whose restart failed (never tried again).
    pub restarted: Vec<String>,
    pub failed: Vec<String>,
}

impl Record {
    pub fn to_json(&self) -> Value {
        json!({"at": self.at, "version": self.version, "exe": self.exe, "restarted": self.restarted, "failed": self.failed})
    }

    pub fn from_json(v: &Value) -> Option<Record> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let l = |k: &str| v.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
        let exe = s("exe");
        (!exe.is_empty()).then(|| Record { at: v.get("at").and_then(Value::as_u64).unwrap_or(0), version: s("version"), exe, restarted: l("restarted"), failed: l("failed") })
    }
}

/// Where the record lives: beside the pane files.
pub fn record_path(dir: &Path) -> PathBuf {
    dir.join("claude-update.json")
}

pub fn load(dir: &Path) -> Option<Record> {
    Record::from_json(&serde_json::from_str(&std::fs::read_to_string(record_path(dir)).ok()?).ok()?)
}

pub fn save(dir: &Path, r: &Record) -> Result<(), String> {
    let _ = std::fs::create_dir_all(dir);
    let p = record_path(dir);
    let tmp = p.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, format!("{}\n", r.to_json())).and_then(|_| std::fs::rename(&tmp, &p)).map_err(|e| e.to_string())
}

pub fn clear(dir: &Path) {
    let _ = std::fs::remove_file(record_path(dir));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::Background;

    fn rule() -> String {
        "─".repeat(60)
    }

    fn screen(over_box: &str) -> String {
        let r = rule();
        format!("⏺ Done.\n\n{over_box}\n{r}\n❯ \n{r}\n  ⏵⏵ auto mode on")
    }

    #[test]
    fn both_forms_of_the_notice_are_seen_over_the_prompt_box() {
        assert!(is_notice("              Update available! Run: brew upgrade"));
        assert!(is_notice("  Update available · run brew upgrade claude-code@latest"));
        assert!(!is_notice("Update available soon, I think"));
        assert!(screen_notice(&screen("  Update available! Run: brew upgrade")));
        assert!(screen_notice(&screen("  Update available · run brew upgrade claude-code@latest")));
        assert!(!screen_notice(&screen("")));
        // Quoted by Claude far up the conversation: not the notice.
        let r = rule();
        let quoted = format!("Update available · run brew upgrade claude-code@latest\none\ntwo\nthree\nfour\n{r}\n❯ \n{r}");
        assert!(!screen_notice(&quoted));
        // As Claude Code 2.1.346 draws it (seen in live panes): right-aligned on
        // the line over the box, with the status line's rows under it.
        let live = format!(
            "  The PR description covers both changes.\n{}Update available · run brew upgrade claude-code@latest\n{r}\n❯ {}\n{r}\n  ⚠ mods: cache cold\n  ▊ some-branch  ⏱ window quiet\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← 3 agents",
            " ".repeat(52), " ".repeat(58));
        assert!(screen_notice(&live));
        // No prompt box (a question's options): nothing to read it over.
        assert!(!screen_notice(&format!("Update available! Run: brew upgrade\n{r}\n  1. A\n{r}")));
    }

    #[test]
    fn the_ttl_is_the_last_cache_write_that_says() {
        let w = |m5: u64, h1: u64| json!({"message": {"usage": {"cache_creation": {"ephemeral_5m_input_tokens": m5, "ephemeral_1h_input_tokens": h1}}}}).to_string();
        assert_eq!(ttl_seen(&[w(0, 900), w(400, 0)].join("\n")), Some(FIVE_MIN_MS));
        assert_eq!(ttl_seen(&[w(400, 0), w(0, 900)].join("\n")), Some(HOUR_MS));
        // A pure read says nothing; the write before it does.
        assert_eq!(ttl_seen(&[w(400, 0), w(0, 0), "not json".into()].join("\n")), Some(FIVE_MIN_MS));
        assert_eq!(ttl_seen("{\"type\":\"user\"}"), None);
    }

    #[test]
    fn the_cold_threshold_is_five_minutes_only_for_a_five_minute_session() {
        assert_eq!(cold_ms(None, None), HOUR_MS);
        assert_eq!(cold_ms(None, Some(HOUR_MS)), HOUR_MS);
        assert_eq!(cold_ms(None, Some(FIVE_MIN_MS)), FIVE_MIN_MS);
        assert_eq!(cold_ms(Some(90 * 60_000), None), 90 * 60_000, "the setting");
        assert_eq!(cold_ms(Some(90 * 60_000), Some(FIVE_MIN_MS)), FIVE_MIN_MS);
        let cfg = |v: Value| v.as_object().cloned().unwrap();
        assert_eq!(setting(&cfg(json!({"updateColdMinutes": 90}))), Some(90 * 60_000));
        assert_eq!(setting(&cfg(json!({"updateColdMinutes": 0}))), None);
        assert_eq!(setting(&cfg(json!({"updateColdMinutes": "x"}))), None);
        assert_eq!(setting(&cfg(json!({}))), None);
    }

    const NOW: u64 = 10 * HOUR_MS;

    fn rest() -> Pane {
        let mut p = Pane::new("W", "S");
        p.session = "s1".into();
        p.at = NOW - HOUR_MS - 1;
        p
    }

    fn check(p: &Pane, shells: &[Shell], screen_text: &str, focused: bool) -> Option<Hold> {
        hold(&Look { pane: p, shells, screen: screen_text, focused, last: last_activity(p, (0, 0), 0), cold_ms: HOUR_MS, now: NOW })
    }

    fn task(kind: &str) -> Background {
        Background { kind: kind.into(), id: "t1".into(), label: "watch CI".into(), at: 1, waiting: Vec::new() }
    }

    #[test]
    fn a_cold_pane_at_rest_may_restart() {
        assert_eq!(check(&rest(), &[], &screen(""), false), None);
    }

    #[test]
    fn each_rule_of_rest_holds_a_pane_back() {
        let idle = screen("");
        for st in ["working", "needs_input", "ended"] {
            let p = Pane { state: st.into(), ..rest() };
            assert_eq!(check(&p, &[], &idle, false), Some(Hold::State(st.into())), "{st}");
        }
        let spinner = format!("✽ Bloviating… (34s · ↓ 1.9k tokens)\n{}", screen(""));
        assert_eq!(check(&rest(), &[], &spinner, false), Some(Hold::Turn));
        let p = Pane { background: vec![task("subagent")], ..rest() };
        assert_eq!(check(&p, &[], &idle, false), Some(Hold::Background("subagent".into(), "watch CI".into())));
        let p = Pane { idle_tasks: vec![task("monitor")], ..rest() };
        assert_eq!(check(&p, &[], &idle, false), Some(Hold::Background("monitor".into(), "watch CI".into())), "a monitor holds it too");
        let p = Pane { bg_only: true, ..rest() };
        assert_eq!(check(&p, &[], &idle, false), Some(Hold::BgOnly));
        let shell = |status: &str| Shell { id: "b1".into(), command: "npm run dev".into(), status: status.into(), ..Default::default() };
        assert_eq!(check(&rest(), &[shell("running")], &idle, false), Some(Hold::Shell("npm run dev".into())));
        assert_eq!(check(&rest(), &[shell("completed"), shell("killed")], &idle, false), None, "ended shells do not hold it");
        let asks = " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel";
        assert_eq!(check(&rest(), &[], asks, false), Some(Hold::Asking));
        let p = Pane { question: Some(json!({})), ..rest() };
        assert_eq!(check(&p, &[], &idle, false), Some(Hold::Asking), "an open AskUserQuestion");
        assert_eq!(check(&rest(), &[], &idle, true), Some(Hold::Focused));
    }

    #[test]
    fn a_warm_cache_holds_a_pane_until_its_ttl_has_passed() {
        let at = |last: u64, cold: u64| hold(&Look { pane: &rest(), shells: &[], screen: &screen(""), focused: false, last, cold_ms: cold, now: NOW });
        assert_eq!(at(NOW - HOUR_MS, HOUR_MS), Some(Hold::Warm(1)), "exactly the TTL is not past it");
        assert_eq!(at(NOW - HOUR_MS - 1, HOUR_MS), None);
        assert_eq!(at(NOW - 10 * 60_000, HOUR_MS), Some(Hold::Warm(50 * 60_000 + 1)));
        assert_eq!(at(NOW - 10 * 60_000, FIVE_MIN_MS), None, "a 5-minute session is cold by then");
        // Any of the pane's signals counts as activity.
        let p = rest();
        assert_eq!(last_activity(&p, (NOW - 5, 0), 0), NOW - 5);
        assert_eq!(last_activity(&p, (0, NOW - 4), 0), NOW - 4);
        assert_eq!(last_activity(&p, (0, 0), NOW - 3), NOW - 3, "the transcript growing");
        assert_eq!(Hold::Warm(50 * 60_000 + 1).why(), "cache warm for 51 more min");
    }

    #[test]
    fn a_session_on_an_older_build_is_stale() {
        let new = Path::new("/opt/homebrew/Caskroom/claude-code@latest/2.1.346/claude");
        assert!(stale(Path::new("/opt/homebrew/Caskroom/claude-code@latest/2.1.337.upgrading/claude"), new));
        assert!(!stale(new, new));
        assert_eq!(parse_version("2.1.346 (Claude Code)\n").as_deref(), Some("2.1.346"));
        assert_eq!(parse_version("error: nope"), None);
    }

    #[test]
    fn the_record_round_trips_and_needs_a_build() {
        let dir = std::env::temp_dir().join(format!("claude-update-{}", std::process::id()));
        let r = Record { at: 5, version: "2.1.346".into(), exe: "/x/claude".into(), restarted: vec!["S1".into()], failed: vec!["S2".into()] };
        save(&dir, &r).unwrap();
        assert_eq!(load(&dir), Some(r));
        clear(&dir);
        assert_eq!(load(&dir), None);
        assert_eq!(Record::from_json(&json!({"version": "1"})), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
