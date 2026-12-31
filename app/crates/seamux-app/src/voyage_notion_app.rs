//! Notion in the app (plan voyage-connections): the Claude session that
//! reaches it, and the Connections page's commands. Notion is read and
//! written only through the person's Claude connector: regatta holds no
//! Notion password or token.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Mutex, OnceLock};

use crew_store::places::{self, Placed, Setup, NOTION};
use seamux_app::voyage_notion::{self as notion, Call, Fault, Hit, Row};
use seamux_app::voyage_notion_sync::{self as nsync, End, Want, With, MISSING};
use seamux_app::voyage_session::{Launch, Session, COMPACT_AT};
use serde_json::{json, Value};

use crate::voyage_app::err;

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    seamux_ipc::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Where a turn's calls are listed for the guard.
fn dir() -> std::path::PathBuf {
    crew_store::voyage::session_dir().join("notion")
}

/// The one session that talks to Notion, apart from claude.ai's: each has
/// its own Approve.
fn session() -> &'static Session {
    static S: OnceLock<Session> = OnceLock::new();
    S.get_or_init(|| {
        Session::new(
            Box::new(|| {
                crate::voyage_app::hooks_on()?;
                let settings = seamux_app::voyage_comments::settings(&crew_core::bosun::launch::seamux_bin());
                let mut env = notion::env(&dir());
                env.push(("PATH".into(), crate::shell::login_path()));
                Ok(Launch { bin: "claude".into(), args: notion::args(&settings), env, cwd: crew_core::py::home() })
            }),
            Box::new(|state| {
                let Some(app) = crate::voyage_app::app() else { return };
                use seamux_ipc::Emitter;
                let _ = app.emit("voyage:notion", state);
                // One banner a run of the app; the tab's dot says the rest.
                static TOLD: std::sync::Once = std::sync::Once::new();
                if state["state"] == "waiting" {
                    TOLD.call_once(|| {
                        let s = |k: &str| state[k].as_str().unwrap_or("");
                        crate::notify_app::post_note(app, &crate::notify_app::voyage_note(s("slug"), s("title"), "Notion"));
                    });
                }
            }),
        )
    })
}

/// Why a read came to nothing, in the page's words.
fn why(f: &Fault) -> String {
    match f {
        Fault::Missing => MISSING.into(),
        f => f.to_string(),
    }
}

fn read(calls: &[Call]) -> Result<Vec<Result<Value, Fault>>, String> {
    // As before a sync: hooks turned off since this claude started would
    // leave it with no guard.
    if let Err(why) = crate::voyage_app::hooks_on() {
        session().stop();
        return Err(why);
    }
    nsync::read(session(), &dir(), calls)
}

/// What the last check said while nothing is set up yet.
static SAID: Mutex<String> = Mutex::new(String::new());

fn said(why: &str) {
    *SAID.lock().unwrap_or_else(|e| e.into_inner()) = why.into();
}

/// {setup, error, pages}: the setup or null; what the last check found
/// wrong ("", "signed-out", "missing", or words); and every voyage's page.
fn state() -> Result<Value, String> {
    let s = places::setup(NOTION).map_err(err)?;
    let error = s.as_ref().map_or_else(|| SAID.lock().unwrap_or_else(|e| e.into_inner()).clone(), |s| s.error.clone());
    let pages: Vec<Value> = places::pages(NOTION)
        .map_err(err)?
        .into_iter()
        .map(|(slug, title, p)| {
            let mut v = p.to_json();
            v["slug"] = json!(slug);
            v["title"] = json!(title);
            v
        })
        .collect();
    Ok(json!({"setup": s.map(|s| s.to_json()), "error": error, "pages": pages}))
}

/// Pages in Notion that match `query`. It knows nothing of voyages: any part
/// of the app may look with it.
pub fn find(query: &str, limit: usize) -> Result<Vec<Hit>, String> {
    let got = read(&[notion::search_call(query, limit)])?.remove(0).map_err(|f| why(&f))?;
    Ok(notion::hits(&got).ok_or("Notion's answer made no sense. Try again.")?.into_iter().filter(|h| h.kind == "page").collect())
}

/// Open the page `id`, and say who is signed in.
fn open(id: &str) -> Result<(Hit, String), String> {
    let mut got = read(&[notion::fetch_call(id), notion::self_call()])?.into_iter();
    let page = got.next().expect("one answer a call").map_err(|f| why(&f))?;
    let page = notion::opened(&page).ok_or("Notion's answer made no sense. Try again.")?;
    if page.kind != "page" {
        return Err("That is a database. Pick a page for the voyages' pages to go under.".into());
    }
    // Not knowing the workspace's name stops nothing.
    let account = got.next().and_then(Result::ok).and_then(|v| notion::account(&v)).unwrap_or_default();
    Ok((page, account))
}

/// How Notion stands, as the last check left it. Starts nothing.
#[seamux_ipc::command]
pub async fn notion_state() -> Result<Value, String> {
    blocking(state).await
}

/// Look now: whether Claude is signed in to Notion, and whether the page new
/// ones go under still opens.
#[seamux_ipc::command]
pub async fn notion_check() -> Result<Value, String> {
    blocking(|| {
        let r = match places::setup(NOTION).map_err(err)? {
            Some(s) => open(&s.parent_id).map(|_| ()),
            None => read(&[notion::self_call()]).and_then(|mut g| g.remove(0).map(|_| ()).map_err(|f| why(&f))),
        };
        let why = r.err().unwrap_or_default();
        said(&why);
        places::checked(NOTION, &why).map_err(err)?;
        if why.is_empty() {
            crate::voyage_sync::notion_fresh();
        }
        state()
    })
    .await
}

/// The pages a typed name or a pasted link means: [{id, title, url, kind,
/// edited}]. A link answers with its one page.
#[seamux_ipc::command]
pub async fn notion_find(text: String) -> Result<Value, String> {
    blocking(move || {
        let text = text.trim();
        let hits = match notion::id_of(text) {
            Some(id) => vec![open(&id)?.0],
            None if text.contains("://") => return Err("That isn't a Notion link. Copy it from the page's Share menu, or type the page's name.".into()),
            None if text.is_empty() => return Err("Type a page's name, or paste its link.".into()),
            None => find(text, 10)?,
        };
        said("");
        Ok(json!(hits))
    })
    .await
}

/// Save what goes to Notion and under which page, once that page opens.
#[seamux_ipc::command]
pub async fn notion_save(parent: String, contents: Vec<String>) -> Result<Value, String> {
    blocking(move || {
        let id = notion::id_of(&parent).ok_or("Pick a page first.")?;
        let (page, account) = open(&id)?;
        places::save_setup(NOTION, &Setup { parent_id: page.id, parent_title: page.title, parent_url: page.url, contents, account, ..Default::default() }).map_err(err)?;
        said("");
        crate::voyage_sync::notion_fresh();
        state()
    })
    .await
}

/// Forget the setup and stop every voyage's sync there. Pages already in
/// Notion stay.
#[seamux_ipc::command]
pub async fn notion_disconnect() -> Result<Value, String> {
    blocking(|| {
        places::disconnect(NOTION).map_err(err)?;
        // A sync that asks or runs now sees it is no longer wanted.
        session().withdraw(session().state()["slug"].as_str().unwrap_or(""));
        said("");
        state()
    })
    .await
}

// ---- a voyage's page in Notion

/// One Notion sync at a time, app-wide; claude.ai's have a lock of their own.
static SYNCING: Mutex<()> = Mutex::new(());
/// The voyages whose Send or Sync now is under way or queued.
static BY_HAND: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Whether Not now is resting the session: no sync goes until Sync now.
pub fn resting() -> bool {
    session().resting()
}

/// The voyages kept in sync with Notion, and whether each holds a failure.
pub fn keeping() -> Vec<(String, bool)> {
    places::keeping(NOTION).unwrap_or_default().into_iter().map(|(s, p)| (s, !p.sync_error.is_empty())).collect()
}

/// A voyage as it should stand in Notion now.
struct Now {
    title: String,
    rows: Vec<Row>,
    line: String,
}

fn now(slug: &str, setup: &Setup) -> Result<Now, String> {
    let (v, docs, prs) = crate::voyage_app::built_with_prs(slug)?;
    let rows = nsync::rows(&docs, &prs, &setup.contents);
    Ok(Now { title: v["title"].as_str().unwrap_or("").into(), line: nsync::line(&rows), rows })
}

fn setup() -> Result<Setup, String> {
    places::setup(NOTION).map_err(err)?.ok_or_else(|| "Notion isn't set up. Open Connections, under More.".into())
}

/// What a sync would send now, for the scheduler (voyage_app::pending).
pub fn pending(slug: &str) -> Result<Option<(String, bool)>, String> {
    let n = now(slug, &setup()?)?;
    let had = places::placed(slug, NOTION).map_err(err)?;
    let c = nsync::change(&Want { slug, title: &n.title, rows: &n.rows, line: &n.line, anew: false }, &had, &places::rows(slug, NOTION).map_err(err)?);
    Ok(nsync::due(&c, &had).then(|| (format!("{} {:?}", c.print(), had.making), c.now())))
}

/// Bring a voyage's page in Notion up to date, making it when it has none.
/// Blocks while the person is asked. Answers {written}, or {held: true} when
/// they said Not now or it is no longer wanted; a failure is kept on the
/// voyage. `by_hand` is a sync the person started; any other goes only while
/// the page's own Keep in sync is on.
pub fn sync(slug: &str, by_hand: bool) -> Result<Value, String> {
    sync_with(slug, by_hand, false)
}

/// `anew`: a page that is gone or never answered for gets a new one.
fn sync_with(slug: &str, by_hand: bool, anew: bool) -> Result<Value, String> {
    let _one = SYNCING.lock().unwrap_or_else(|e| e.into_inner());
    let r = sync_run(slug, by_hand, anew);
    if let Err(why) = &r {
        let _ = places::failed(slug, NOTION, why);
    }
    session().tidy(COMPACT_AT);
    // Empty between syncs, so nothing is left once the app ends.
    let _ = std::fs::remove_dir(dir());
    let _ = std::fs::remove_dir(crew_store::voyage::session_dir());
    r
}

fn sync_run(slug: &str, by_hand: bool, anew: bool) -> Result<Value, String> {
    let held = Ok(json!({"held": true}));
    let kept = |p: &Placed| by_hand || p.keep_sync;
    let had = places::placed(slug, NOTION).map_err(err)?;
    if resting() || !kept(&had) {
        return held;
    }
    // The guard hook is what fences the session, and a running claude reads
    // its settings again: with hooks off it ends.
    if let Err(why) = crate::voyage_app::hooks_on() {
        session().stop();
        return Err(why);
    }
    let setup = setup()?;
    let n = now(slug, &setup)?;
    let still = || places::setup(NOTION).ok().flatten().is_some_and(|s| s.parent_id == setup.parent_id) && places::placed(slug, NOTION).is_ok_and(|p| kept(&p));
    let card = format!("It makes one page for each voyage you send, under {}, and writes only to those pages.", if setup.parent_title.is_empty() { "the page you picked" } else { &setup.parent_title });
    let today: String = crew_store::cli::local(&crew_store::voyage::clock()).chars().take(10).collect();
    let end = nsync::sync(
        &With { session: session(), dir: &dir(), setup: &setup, today: &today, card: &card, still: &still },
        &Want { slug, title: &n.title, rows: &n.rows, line: &n.line, anew },
    );
    // A page made just now keeps itself in sync from then on, as one on
    // claude.ai does, even if its rows are still to come.
    if had.page_id.is_empty() && places::placed(slug, NOTION).is_ok_and(|p| !p.page_id.is_empty()) {
        places::keep_sync(slug, NOTION, true).map_err(err)?;
    }
    match end? {
        End::Held => held,
        End::Synced { rows } => Ok(json!({"written": rows})),
    }
}

/// A voyage's Notion line: {set_up, parent, error, page, session}. `error` is
/// the setup's own (notion_state), `page` as crew_store::places has it.
fn line(slug: &str) -> Result<Value, String> {
    let s = places::setup(NOTION).map_err(err)?;
    Ok(json!({
        "set_up": s.is_some(), "parent": s.as_ref().map_or("", |s| s.parent_title.as_str()), "error": s.as_ref().map_or("", |s| s.error.as_str()),
        "page": places::placed(slug, NOTION).map_err(err)?.to_json(), "session": session().state(),
    }))
}

#[seamux_ipc::command]
pub async fn notion_voyage(slug: String) -> Result<Value, String> {
    blocking(move || line(&slug)).await
}

/// What a first send would make, sending nothing: {title, parent, line,
/// rows: {kind: how many}}.
#[seamux_ipc::command]
pub async fn notion_preview(slug: String) -> Result<Value, String> {
    blocking(move || {
        let s = setup()?;
        let n = now(&slug, &s)?;
        let mut rows: BTreeMap<&str, usize> = BTreeMap::new();
        for r in &n.rows {
            *rows.entry(r.kind.as_str()).or_default() += 1;
        }
        Ok(json!({"title": n.title, "parent": s.parent_title, "line": n.line, "rows": rows}))
    })
    .await
}

/// Send to Notion, and Sync now: answers as voyage_sync_now does.
#[seamux_ipc::command]
pub async fn notion_sync(slug: String) -> Result<Value, String> {
    blocking(move || crate::voyage_app::by_hand(slug, session(), &BY_HAND, |s| sync(s, true))).await
}

/// Make a new page for a voyage whose page is gone, or was never answered
/// for. One that is back since (taken out of Notion's trash) is carried on
/// with instead, so the voyage never has two.
#[seamux_ipc::command]
pub async fn notion_new_page(slug: String) -> Result<Value, String> {
    blocking(move || {
        {
            let _one = SYNCING.try_lock().map_err(|_| "a Notion sync is running; try again when it ends")?;
            let p = places::placed(&slug, NOTION).map_err(err)?;
            if p.ready() {
                return Err("this voyage's page is still there".into());
            }
        }
        crate::voyage_app::by_hand(slug, session(), &BY_HAND, |s| sync_with(s, true, true))
    })
    .await
}

/// Turn the page's own Keep in sync on or off; answers the voyage's line.
#[seamux_ipc::command]
pub async fn notion_keep(slug: String, on: bool) -> Result<Value, String> {
    blocking(move || {
        places::keep_sync(&slug, NOTION, on).map_err(err)?;
        if on {
            crate::voyage_sync::poke();
        } else {
            session().withdraw(&slug);
        }
        line(&slug)
    })
    .await
}

/// The Notion session's state (voyage_session::Session::state).
#[seamux_ipc::command]
pub async fn notion_session_state() -> Result<Value, String> {
    blocking(|| Ok(session().state())).await
}

/// The person's click on Notion's card, as voyage_session_answer.
#[seamux_ipc::command]
pub async fn notion_session_answer(id: String, allow: bool) -> Result<Value, String> {
    blocking(move || {
        if let (true, Err(why)) = (allow, crate::voyage_app::hooks_on()) {
            let s = session().state();
            if s["id"] == id.as_str() {
                session().withdraw(s["slug"].as_str().unwrap_or(""));
            }
            return Err(why);
        }
        session().answer(&id, allow)?;
        Ok(session().state())
    })
    .await
}
