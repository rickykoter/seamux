//! The host's side of sharing a pane (plan share-session): start a share
//! on a pane's tmux session, bring up its Cloudflare tunnel, answer join
//! requests, kick guests, and stop. There is one share at a time, and it
//! ends on Stop, on quit, after 12 hours, or when its tunnel drops.
//!
//! Every change goes to the page as `share:state` (a ShareView), so the
//! pane's chip, popover, join banner and LIVE ring all draw from one value.
//! A join request that arrives while the app is in the background is also
//! posted as a macOS banner with Allow and Deny (notify_app::post_knock).

use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock};

use seamux_app::share::prompts::PromptView;
use seamux_app::share::server::{GuestView, KnockView};
use seamux_app::share::{tunnel, tunnel_dns, Options, Share, Tunnel};
use serde::Serialize;
use crate::rt::AppHandle;
use seamux_ipc::Emitter;

/// What the page draws: the share's status and everything the popover shows.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShareView {
    /// "off", "starting" (server up, tunnel on its way), "live", or "error".
    pub status: String,
    /// The shared pane (its surface id), while a share runs.
    pub surface: String,
    /// Why the last share failed or ended, for the popover's line.
    pub message: String,
    /// The tunnel's public URL, once live.
    pub url: String,
    pub link_rw: String,
    pub link_ro: String,
    pub expires_in_s: u64,
    pub knocks: Vec<KnockView>,
    pub guests: Vec<GuestView>,
    /// The host's switch: charts, pictures and recordings, evidence,
    /// scenarios and artifact links shown to guests (plan share-guest-pages).
    pub extras: bool,
    /// Guests' prompts: those waiting and the newest finished ones (plan
    /// multiplayer-prompts).
    pub prompts: Vec<PromptView>,
    /// Why the prompt log isn't being written, if a write failed.
    pub prompt_log_error: String,
    /// "live" when guests' prompts go through the pane's channel, "none"
    /// while they go by paste.
    pub channel: String,
    /// The guest holding the turn for raw keys, if one does.
    pub turn: Option<seamux_app::share::server::TurnView>,
}

/// The running share.
struct Live {
    surface: String,
    share: Arc<Share>,
    tunnel: Option<Arc<Tunnel>>,
}

#[derive(Default)]
struct Slot {
    live: Option<Live>,
    /// A share being started: its tunnel is on its way.
    starting: bool,
    /// The last failure or ending, shown until the next start.
    message: String,
    /// Knocks already seen, so each is posted as a banner once.
    seen: HashSet<u64>,
}

fn slot() -> &'static Mutex<Slot> {
    static S: OnceLock<Mutex<Slot>> = OnceLock::new();
    S.get_or_init(Default::default)
}

fn lock() -> std::sync::MutexGuard<'static, Slot> {
    slot().lock().unwrap_or_else(|p| p.into_inner())
}

fn app() -> &'static OnceLock<AppHandle> {
    static A: OnceLock<AppHandle> = OnceLock::new();
    &A
}

/// Keep the handle for the event and the banners. Once, at launch.
pub fn start(handle: AppHandle) {
    let _ = app().set(handle);
}

/// A guest-facing reason a share ended, in the host's words.
fn ended_text(why: &str) -> String {
    match why {
        "expired" => "The share ended after 12 hours.".into(),
        "exited" => "The shared session ended, so the share did too.".into(),
        "stopped" => String::new(),
        other => format!("The share ended ({other})."),
    }
}

fn view_of(s: &Slot) -> ShareView {
    let Some(l) = &s.live else {
        let status = if s.message.is_empty() { "off" } else { "error" };
        return ShareView { status: status.into(), message: s.message.clone(), ..Default::default() };
    };
    let st = l.share.state();
    let (url, (rw, ro)) = match &l.tunnel {
        Some(t) => (t.url().to_string(), l.share.links(t.url())),
        None => (String::new(), (String::new(), String::new())),
    };
    ShareView {
        status: if s.starting || l.tunnel.is_none() { "starting" } else { "live" }.into(),
        surface: l.surface.clone(),
        message: String::new(),
        url,
        link_rw: rw,
        link_ro: ro,
        expires_in_s: st.expires_in_s,
        knocks: st.knocks,
        guests: st.guests,
        extras: l.share.extras(),
        prompts: st.prompts,
        prompt_log_error: st.prompt_log_error.unwrap_or_default(),
        channel: st.channel.into(),
        turn: st.turn,
    }
}

/// Tell the page, and post a banner for each new knock when the app is
/// not in front. Never called under the slot's lock.
fn changed() {
    let mut gone = None;
    let (view, fresh) = {
        let mut s = lock();
        // A share that ended on its own (expiry, the session exited) is
        // cleared here; its tunnel's watch stops cloudflared. It is dropped
        // after the lock: a Share's drop calls back into here.
        if let Some(why) = s.live.as_ref().and_then(|l| l.share.ended()) {
            gone = s.live.take();
            s.starting = false;
            s.message = ended_text(why);
        }
        let view = view_of(&s);
        let ids: HashSet<u64> = view.knocks.iter().map(|k| k.id).collect();
        let fresh: Vec<KnockView> = view.knocks.iter().filter(|k| !s.seen.contains(&k.id)).cloned().collect();
        s.seen.retain(|id| ids.contains(id));
        s.seen.extend(fresh.iter().map(|k| k.id));
        (view, fresh)
    };
    drop(gone);
    let Some(app) = app().get() else { return };
    let _ = app.emit("share:state", &view);
    if !fresh.is_empty() {
        let app = app.clone();
        // in_front waits on the main thread: never on a server thread.
        std::thread::spawn(move || {
            if !crate::shell::in_front(&app) {
                for k in fresh {
                    crate::notify_app::post_knock(&app, k.id, &k.name, k.level.writes());
                }
            }
        });
    }
}

/// Start sharing `surface_id`'s session. The server is up when this
/// returns ("starting"); the tunnel follows, and `share:state` says when it
/// is live or why it failed.
#[seamux_ipc::command]
pub async fn share_start(surface_id: String) -> Result<ShareView, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        {
            let s = lock();
            if let Some(l) = &s.live {
                return if l.surface == surface_id { Ok(view_of(&s)) } else { Err("Another pane is already shared: stop that share first.".into()) };
            }
        }
        let chat = chat_pane(&crew_core::status::pane_dir(), &surface_id);
        let target = seamux_app::pty::target_for(&surface_id)?.ok_or("This pane is not a local tmux session, so it can't be shared.")?;
        let mut opts = Options::new(target.clone());
        opts.on_change = Arc::new(changed);
        // Each share's prompt log, in crew's state folder, named for the
        // pane, where crew's UserPromptSubmit hook looks for it.
        opts.prompt_log = Some(crew_core::status::pane_dir());
        opts.log_key = surface_id.clone();
        // Prompts wait while Claude asks something, while the host types,
        // and while no Claude runs in the pane (prompts::hold_reason).
        let (surface, t) = (surface_id.clone(), target.clone());
        opts.hold = Some(Arc::new(move || hold_now(&surface, &t)));
        // The pane's share channel, once the host restarts Claude with it.
        opts.channel = Some(crew_core::share_channel::sock_for(&crew_core::status::pane_dir(), &surface_id));
        if let Some(t) = title_of(&surface_id) {
            opts.title = t;
        }
        // The workspace's plan and review pages, as the Dock lists them now.
        let surface = surface_id.clone();
        opts.pages = Some(Arc::new(move || pages_of(&surface)));
        // The pages behind the host's switch, gathered only while it is on.
        let surface = surface_id.clone();
        opts.extra_pages = Some(Arc::new(move || extra_pages_of(&surface)));
        // The pane's Claude transcript, for a guest's history view while
        // Claude Code is on the alternate screen (plan share-guest-transcript).
        // Looked up per request: a new session or /clear changes it.
        let surface = surface_id.clone();
        opts.transcript = Some(Arc::new(move || transcript_of(&surface)));
        // A chat pane (plan chat-share): guests get its relay's lines and
        // run its allowed commands; the prompt queue, the turn and the
        // terminal's history are not theirs.
        if let Some(sock) = chat {
            let cwd = crate::wall_app::last_frame().and_then(|f| f.tiles.iter().find(|t| t.surface == surface_id).map(|t| t.cwd.clone())).unwrap_or_default();
            if cwd.is_empty() {
                return Err("This chat's folder isn't known yet: try again in a moment.".into());
            }
            opts.hold = None;
            opts.channel = None;
            opts.transcript = None;
            let room_cwd = cwd.clone();
            opts.chat = Some(seamux_app::share::chat::ChatPane {
                socket: sock,
                surface: surface_id.clone(),
                cwd,
                app_op: Some(Arc::new(chat_app_op)),
                session: Some(Arc::new({
                    let surface = surface_id.clone();
                    move || crew_core::status::read(&crew_core::status::pane_dir(), &surface).map(|p| p.session).filter(|s| !s.is_empty())
                })),
                pages: Some(Arc::new({
                    let surface = surface_id.clone();
                    move || pages_of(&surface)
                })),
                asset: Some(Arc::new(move |path: &str| {
                    // A chart pane only from a room the shared folder is in.
                    if let Some(rest) = path.strip_prefix("chart/") {
                        if !crate::chat_flow_app::room_serves(rest.split('/').next().unwrap_or(""), &room_cwd) {
                            return None;
                        }
                    }
                    let req = seamux_ipc::http::Request::builder().uri(format!("regattavisual://localhost/{path}")).body(Vec::new()).ok()?;
                    let r = crate::chat_turns_app::visual_page(&req);
                    r.status().is_success().then(|| (r.body().clone(), "text/html; charset=utf-8".to_string()))
                })),
            });
        }
        // The guest page, from the app's own bundle (vite's guest.html entry).
        if let Some(app) = app().get() {
            let app = app.clone();
            opts.assets = Some(Arc::new(move |path: &str| {
                let (mime, bytes) = app.asset(path).or_else(|| crate::rt::assets::get(path))?;
                // Only guest.html may be HTML; any other HTML file is a 404.
                if path != "guest.html" && mime.starts_with("text/html") {
                    return None;
                }
                Some((bytes.to_vec(), mime.to_string()))
            }));
        }
        let share = Arc::new(Share::start(opts)?);
        let port = share.port();
        {
            let mut s = lock();
            if s.live.is_some() {
                return Err("Another share started first.".into());
            }
            s.live = Some(Live { surface: surface_id.clone(), share: share.clone(), tunnel: None });
            s.starting = true;
            s.message.clear();
            s.seen.clear();
        }
        std::thread::spawn(move || bring_up(share, port));
        let v = view_of(&lock());
        changed();
        Ok(v)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// How long after the host's last key a guest's prompt waits.
const HOST_TYPING_FOR: std::time::Duration = std::time::Duration::from_secs(2);

/// Why guests' prompts must wait for `surface` right now, or "".
fn hold_now(surface: &str, t: &seamux_app::pty::Target) -> String {
    let pane = crew_core::status::read(&crew_core::status::pane_dir(), surface);
    let question = pane.as_ref().is_some_and(|p| p.state == "needs_input" && p.question.is_some());
    // The terminal's processes first: a Claude started again in the pane
    // runs before any hook rewrites an "ended" record. The record speaks
    // only when ps or tmux can't.
    // A chat asleep takes a message as one awake does: it wakes for it.
    let asleep = crew_core::status::asleep(&crew_core::status::pane_dir(), surface);
    let claude = if asleep { Some(true) } else { crew_core::backend::tmux::claude_on(t) }.or_else(|| pane.as_ref().filter(|p| p.state == "ended").map(|_| false));
    // The screen's last rows, where a permission prompt or a menu draws.
    let screen = crew_core::tmuxutil::tmux_out(&t.socket, &["capture-pane", "-p", "-t", &format!("={}:", t.session)]).unwrap_or_default();
    let tail: Vec<&str> = screen.lines().rev().take(20).collect::<Vec<_>>().into_iter().rev().collect();
    // A draft the host left in Claude's input counts as typing, however
    // long ago: a paste would land after it (supervise::input_text reads
    // the dim placeholder as empty, so it wants the colours).
    let coloured = crew_core::tmuxutil::tmux_out(&t.socket, &["capture-pane", "-e", "-p", "-t", &format!("={}:", t.session)]).unwrap_or_default();
    let draft = crew_core::bosun::supervise::input_text(&coloured).is_some_and(|s| !s.trim().is_empty());
    let host = draft || crate::pty_app::host_typed_within(&t.session, HOST_TYPING_FOR);
    seamux_app::share::prompts::hold_reason(claude, question, &tail.join("\n"), host).to_string()
}

/// The workspace title guests see for `surface`, from the wall's last frame.
fn title_of(surface: &str) -> Option<String> {
    let frame = crate::wall_app::last_frame()?;
    let t = frame.tiles.iter().find(|t| t.surface == surface)?;
    let name = if t.workspace_title.is_empty() { &t.label } else { &t.workspace_title };
    (!name.is_empty()).then(|| name.clone())
}

/// The transcript of the Claude session in a pane, for its history while
/// Claude Code is on the alternate screen.
pub fn transcript_of(surface: &str) -> Option<std::path::PathBuf> {
    let pane = crew_core::status::read(&crew_core::status::pane_dir(), surface)?;
    // An ended Claude's record still names its session: another
    // full-screen program (vim, less) must not show that old talk.
    if pane.state == "ended" {
        return None;
    }
    // A profile with configDir runs Claude Code with that folder as
    // CLAUDE_CONFIG_DIR, so its transcripts land under it. The
    // profile may be the repo's: its models file is found from the
    // pane's folder, as the board finds its slots.
    let routed = pane.profile.as_deref().filter(|p| !p.trim().is_empty()).and_then(|p| {
        let cwd = crate::wall_app::last_frame().and_then(|f| f.tiles.iter().find(|t| t.surface == surface).map(|t| t.cwd.clone())).filter(|c| !c.is_empty());
        crew_core::harness::config_dir(cwd.as_deref().map(std::path::Path::new), p)
    });
    routed
        .and_then(|d| crew_core::bgshells::transcript_in(&d, &pane.session))
        .or_else(|| crew_core::bgshells::transcript_of(&crew_core::py::home(), &pane.session))
}

/// The pages the views list for `surface`'s workspace that guests always
/// get: its plan, reviews and Claude's open question (pages::from_view),
/// and its PR card, rendered from the views' PR summary.
fn pages_of(surface: &str) -> Vec<seamux_app::share::pages::PageRef> {
    use seamux_app::share::pages::{pr_card, PageRef, PrCard};
    let Some(ws) = crate::wall_app::last_frame().and_then(|f| f.tiles.iter().find(|t| t.surface == surface).map(|t| t.workspace.clone())) else {
        return Vec::new();
    };
    let Some(views) = crate::views_app::views_frame() else { return Vec::new() };
    let mut out: Vec<PageRef> = views
        .pages
        .iter()
        .filter(|p| p.ws.eq_ignore_ascii_case(&ws))
        .filter_map(|p| {
            let (kind, id) = seamux_app::share::pages::from_view(&p.kind, &p.path)?;
            Some(PageRef { kind, id, label: p.label.clone(), state: p.state.clone(), ..Default::default() })
        })
        .collect();
    // The views key the PR summary and branch by the workspace as the tiles carry it.
    if let Some(pr) = views.pr.iter().find(|(k, _)| k.eq_ignore_ascii_case(&ws)).map(|(_, v)| v) {
        let branch = views.branches.iter().find(|(k, _)| k.eq_ignore_ascii_case(&ws)).map(|(_, v)| v.clone()).unwrap_or_default();
        let card = PrCard { n: pr.n.clone(), url: pr.url.clone(), state: pr.state.clone(), ci: pr.ci.clone(), review: pr.review.clone(), branch };
        let label = if pr.n.is_empty() { "CI".to_string() } else { format!("#{}", pr.n) };
        out.push(PageRef { kind: "pr".into(), id: "card".into(), label, state: pr.ci.clone(), html: Some(pr_card(&card)), ..Default::default() });
    }
    out
}

/// Start the tunnel for `share`, wait until its name can be looked up, then
/// watch it: the share ending stops the tunnel, and the tunnel dropping ends
/// the share. The links show only after the wait (tunnel_dns.rs).
fn bring_up(share: Arc<Share>, port: u16) {
    let ours = |s: &Slot| s.live.as_ref().is_some_and(|l| Arc::ptr_eq(&l.share, &share));
    match Tunnel::start(port) {
        Ok(t) => {
            share.allow_host(t.host());
            tunnel_dns::wait(t.host(), || t.running() && ours(&lock()));
            let t = Arc::new(t);
            {
                let mut s = lock();
                if !ours(&s) {
                    // Stopped while the tunnel came up: it goes too (dropped here).
                    return;
                }
                if let Some(l) = s.live.as_mut() {
                    l.tunnel = Some(t.clone());
                }
                s.starting = false;
            }
            let ended = share.clone();
            let dropped = share.clone();
            tunnel::watch(
                t,
                move || ended.ended().is_some(),
                move || {
                    let gone = {
                        let mut s = lock();
                        if s.live.as_ref().is_some_and(|l| Arc::ptr_eq(&l.share, &dropped)) {
                            s.starting = false;
                            s.message = "The tunnel dropped, so the share ended. Guests were disconnected.".into();
                            s.live.take()
                        } else {
                            None
                        }
                    };
                    drop(gone);
                    dropped.stop();
                    changed();
                },
            );
        }
        Err(e) => {
            let gone = {
                let mut s = lock();
                if ours(&s) {
                    s.starting = false;
                    s.message = e;
                    s.live.take()
                } else {
                    None
                }
            };
            drop(gone);
            share.stop();
        }
    }
    changed();
}

#[seamux_ipc::command]
pub fn share_state() -> ShareView {
    view_of(&lock())
}

/// Stop the share (if any) and clear its last message.
#[seamux_ipc::command]
pub async fn share_stop() -> Result<ShareView, String> {
    seamux_ipc::async_runtime::spawn_blocking(|| {
        let live = {
            let mut s = lock();
            s.starting = false;
            s.message.clear();
            s.live.take()
        };
        if let Some(l) = live {
            l.share.stop();
            if let Some(t) = &l.tunnel {
                t.stop();
            }
        }
        changed();
        Ok(view_of(&lock()))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn with_share<T>(f: impl FnOnce(&Share) -> Result<T, String>) -> Result<T, String> {
    let share = lock().live.as_ref().map(|l| l.share.clone()).ok_or("Nothing is shared.")?;
    f(&share)
}

/// Allow or deny join request `id`.
#[seamux_ipc::command]
pub fn share_answer(id: u64, allow: bool) -> Result<(), String> {
    with_share(|s| s.answer(id, allow))
}

/// From a banner's button: the same answer, with nothing to report back.
pub fn answer_from_banner(id: u64, allow: bool) {
    if let Err(e) = share_answer(id, allow) {
        eprintln!("seamux: share answer from a banner: {e}");
    }
}

/// How long the restart waits for Claude to exit after /exit.
const EXIT_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// Restart the shared pane's Claude with the share channel (plan
/// multiplayer-prompts): /exit once it's idle, then, in the bare shell the
/// pane falls back to, the session's own resume line with the channel's
/// flags, as the doctor brings a session back. The host accepts Claude
/// Code's development-channels warning in the terminal; the share server
/// counts the channel live once its probe comes back. The page asks the
/// host first.
#[seamux_ipc::command]
pub async fn share_channel_restart() -> Result<(), String> {
    seamux_ipc::async_runtime::spawn_blocking(|| {
        let surface = lock().live.as_ref().map(|l| l.surface.clone()).ok_or("Nothing is shared.")?;
        let t = seamux_app::pty::target_for(&surface)?.ok_or("This pane is not a local tmux session.")?;
        let dir = crew_core::status::pane_dir();
        let pane = crew_core::status::read(&dir, &surface).ok_or("crew has no record of this pane's Claude session.")?;
        if pane.state == "working" {
            return Err("Claude is mid-turn: restart it once it's idle.".into());
        }
        // /exit and Enter would answer an open question or permission
        // prompt, or land on the end of what the host is writing.
        match hold_now(&surface, &t).as_str() {
            "asking" => return Err("Claude is asking something: answer it, then restart.".into()),
            "host-typing" => return Err("You're typing in the pane, or Claude's input holds a draft: restart once it's clear.".into()),
            _ => {}
        }
        if pane.session.trim().is_empty() {
            return Err("crew has no session id for this pane, so it can't be resumed.".into());
        }
        if crew_core::backend::tmux::claude_on(&t) != Some(true) {
            return Err("No Claude runs in this pane.".into());
        }
        let target = format!("={}:", t.session);
        let cwd = crew_core::tmuxutil::tmux_out(&t.socket, &["display-message", "-p", "-t", &target, "#{pane_current_path}"])?;
        let line = crew_core::harness::resume_session(Some(&pane.session), Some(std::path::Path::new(cwd.trim())))?;
        let cfg = crew_core::share_channel::write_config(&dir, &surface, std::path::Path::new(&crew_core::bosun::launch::seamux_bin())).map_err(|e| e.to_string())?;
        let line = crew_core::share_channel::with_channel(&line, &cfg)?;
        let keys = |text: &str| -> Result<(), String> {
            crew_core::tmuxutil::tmux_out(&t.socket, &["send-keys", "-t", &target, "-l", text])?;
            crew_core::tmuxutil::tmux_out(&t.socket, &["send-keys", "-t", &target, "Enter"]).map(|_| ())
        };
        keys("/exit")?;
        let end = std::time::Instant::now() + EXIT_WAIT;
        while crew_core::backend::tmux::claude_on(&t) != Some(false) {
            if std::time::Instant::now() > end {
                return Err("Claude didn't exit after /exit; nothing else was typed.".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        keys(&line)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Take the turn for raw keys back from the guest holding it.
#[seamux_ipc::command]
pub fn share_turn_clear() -> Result<(), String> {
    with_share(|s| {
        s.clear_turn();
        Ok(())
    })
}

/// Drop guest prompt `id` before it reaches the pane.
#[seamux_ipc::command]
pub fn share_drop(id: u64) -> Result<(), String> {
    with_share(|s| s.drop_prompt(id))
}

#[seamux_ipc::command]
pub fn share_kick(id: u64) -> Result<(), String> {
    with_share(|s| s.kick(id))
}

/// The host's switch for the pages behind it: charts, pictures and
/// recordings, evidence, scenarios and artifact links. Off for each share.
#[seamux_ipc::command]
pub fn share_extras(on: bool) -> Result<ShareView, String> {
    with_share(|s| {
        s.set_extras(on);
        Ok(())
    })?;
    changed();
    Ok(view_of(&lock()))
}

/// The pages behind the switch for `surface`'s workspace (share::extras):
/// its plans' slugs from the views, and its Wake rows for the folder it
/// works in, read only for the kinds that feed these pages.
fn extra_pages_of(surface: &str) -> Vec<seamux_app::share::pages::PageRef> {
    use seamux_app::share::extras::{extra_pages, WakeItem};
    let Some(tile) = crate::wall_app::last_frame().and_then(|f| f.tiles.into_iter().find(|t| t.surface == surface)) else {
        return Vec::new();
    };
    // No folder known yet: nothing. An empty folder would ask the Wake for
    // every workspace's rows.
    if tile.cwd.trim().is_empty() {
        return Vec::new();
    }
    let views = crate::views_app::views_frame();
    let mine = |p: &&seamux_app::views::NowPage| p.ws.eq_ignore_ascii_case(&tile.workspace);
    let slugs: Vec<String> = views
        .as_ref()
        .map(|v| v.pages.iter().filter(mine).filter(|p| p.kind == "plan").filter_map(|p| seamux_app::share::pages::from_view("plan", &p.path).map(|(_, s)| s)).collect())
        .unwrap_or_default();
    // The folders the app's own Wake reads for this workspace (sheet.ts):
    // the pane's folder, with its pages' roots.
    let also: Vec<String> = views
        .as_ref()
        .map(|v| v.pages.iter().filter(mine).map(|p| p.root.clone()).filter(|r| !r.is_empty() && *r != tile.cwd).collect::<std::collections::BTreeSet<_>>().into_iter().collect())
        .unwrap_or_default();
    let mut wake = Vec::new();
    for kind in ["chart", "image", "video", "artifact"] {
        let Ok(data) = crew_board::wake::wake_data_in(&tile.cwd, &also, "", kind) else { continue };
        for r in data["rows"].as_array().into_iter().flatten() {
            let s = |k: &str| r[k].as_str().unwrap_or("").to_string();
            wake.push(WakeItem { kind: s("kind"), title: s("title"), path: s("path"), url: s("url"), at: s("created_at") });
        }
    }
    // Pictures and recordings only from inside the workspace: the pane's
    // folder, its repo's top level, and its pages' roots.
    let mut roots: Vec<std::path::PathBuf> = vec![tile.cwd.clone().into(), seamux_app::tuck::root_of(&tile.cwd).into()];
    roots.extend(also.iter().map(std::path::PathBuf::from));
    extra_pages(&slugs, &wake, &roots)
}

/// New invite links: the old ones stop working; guests already in stay.
#[seamux_ipc::command]
pub fn share_new_links() -> Result<ShareView, String> {
    with_share(|s| {
        s.new_links();
        Ok(())
    })?;
    changed();
    Ok(view_of(&lock()))
}

/// A chat pane's relay socket, or None for a terminal pane: the pane's
/// record says which (L26: the record, not a guess from the tile).
fn chat_pane(dir: &std::path::Path, surface: &str) -> Option<std::path::PathBuf> {
    crew_core::deliver::chat_socket_in(dir, surface)
}

/// A shared chat's guest running one of the app's chat commands, with args
/// share::chat already stamped (the pane, its folder, who). Only the
/// commands share::chat::route sends here.
fn chat_app_op(cmd: &str, a: serde_json::Value) -> Result<serde_json::Value, String> {
    use seamux_ipc::async_runtime::block_on;
    let s = |k: &str| a.get(k).and_then(serde_json::Value::as_str).map(str::to_string);
    let need = |k: &str| s(k).ok_or_else(|| format!("{cmd} wants {k}"));
    match cmd {
        "chat_refs" => block_on(crate::chat_turns_app::chat_refs(need("cwd")?)),
        // The chat's worktree only: chat_files_app refuses a guest the rest.
        "chat_files" => {
            let list = |k: &str| a.get(k).and_then(serde_json::Value::as_array).map(|l| l.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
            use crate::chat_files_app::{files, Ask, Who};
            files(Ask { cwd: need("cwd")?, q: s("q").unwrap_or_default(), scope: s("scope").unwrap_or_else(|| "worktree".into()), picked: list("picked"), claude: list("claude") }, Who::Guest)
        }
        "chat_file_peek" => {
            let line = a.get("line").and_then(serde_json::Value::as_u64).map(|n| n as usize);
            crate::chat_files_app::peek(&need("cwd")?, &need("path")?, line, crate::chat_files_app::Who::Guest)
        }
        "chat_usage" => block_on(crate::chat_turns_app::chat_usage()),
        "chat_diff" => block_on(crate::chat_turns_app::chat_diff(need("cwd")?, need("scope")?, s("before"), s("after"), s("commit"), s("session"), s("turn"))),
        "chat_revert" => block_on(crate::chat_turns_app::chat_revert(
            need("surfaceId")?,
            need("cwd")?,
            need("session")?,
            need("turn")?,
            need("before")?,
            need("after")?,
            a.get("undo").and_then(serde_json::Value::as_bool).unwrap_or(false),
        )),
        "chat_run" => block_on(crate::chat_lanes_app::chat_run(need("session")?, need("task")?, s("name"))),
        "chat_visual_put" => crate::chat_turns_app::chat_visual_put(need("html")?).map(serde_json::Value::String),
        "chat_chart_news" => block_on(crate::chat_flow_app::chat_chart_news(need("cwd")?)),
        "ship_view" => block_on(crate::land_watch::ship_view(need("cwd")?)),
        "flow_plan" => block_on(crate::chat_flow_app::flow_plan(need("slug")?)),
        "flow_review" => block_on(crate::chat_flow_app::flow_review(need("id")?)),
        // Never the fallback to another workspace's room.
        "flow_chart" => block_on(crate::chat_flow_app::flow_chart_here(need("id")?, need("cwd")?)),
        _ => Err(seamux_app::share::chat::HOST_ONLY.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn with_no_share_the_view_is_off_or_says_why() {
        let mut s = Slot::default();
        assert_eq!(view_of(&s).status, "off");
        s.message = "cloudflared isn't installed".into();
        let v = view_of(&s);
        assert_eq!((v.status.as_str(), v.message.as_str()), ("error", "cloudflared isn't installed"));
        assert!(v.link_rw.is_empty() && v.guests.is_empty());
    }

    #[test]
    fn a_chat_pane_is_shared_as_a_chat_and_a_terminal_as_before() {
        let d = std::env::temp_dir().join(format!("share-chat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        crew_core::status::write(&d, &crew_core::status::Pane { view: Some("chat".into()), ..crew_core::status::Pane::new("W", "CHAT1") });
        crew_core::status::write(&d, &crew_core::status::Pane::new("W", "TERM1"));
        assert!(chat_pane(&d, "CHAT1").is_some());
        assert_eq!(chat_pane(&d, "TERM1"), None);
        // Every command share::chat sends the app is one this runs: with no
        // args each asks for its first one, so none runs for real (L10).
        // chat_usage takes none, so it is only routed here.
        assert_eq!(seamux_app::share::chat::route("chat_usage"), Ok(seamux_app::share::chat::Route::App));
        for c in ["chat_refs", "chat_files", "chat_file_peek", "chat_diff", "chat_revert", "chat_run", "chat_visual_put", "chat_chart_news", "ship_view", "flow_plan", "flow_review", "flow_chart"] {
            assert_eq!(seamux_app::share::chat::route(c), Ok(seamux_app::share::chat::Route::App), "{c}");
            assert!(chat_app_op(c, serde_json::json!({})).is_err_and(|e| e.starts_with(&format!("{c} wants "))), "{c}");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn endings_read_as_the_hosts_words() {
        assert!(ended_text("expired").contains("12 hours"));
        assert!(ended_text("exited").contains("session ended"));
        assert_eq!(ended_text("stopped"), "");
    }
}
