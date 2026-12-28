//! Notion in the app (plan voyage-connections): the Claude session that
//! reaches it, and the Connections page's commands. Notion is read and
//! written only through the person's Claude connector: regatta holds no
//! Notion password or token.

use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use crew_store::places::{self, Setup, NOTION};
use seamux_app::voyage_notion::{self as notion, Call, Fault, Got, Hit};
use seamux_app::voyage_session::{Job, Launch, Session, Who};
use serde_json::{json, Value};

/// How long a turn of a few reads may take, claude's start included.
const READ_LIMIT: Duration = Duration::from_secs(120);
/// What a check says when Claude has no Notion to use, as the page reads it.
const SIGNED_OUT: &str = "signed-out";
/// And when the page new ones go under can't be opened.
const MISSING: &str = "missing";

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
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
            Box::new(|_| {}),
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

/// Make some reads in one turn; each call's own answer. SIGNED_OUT when
/// Claude has no Notion that works. A connector still loading at the first
/// turn gets one more.
fn read(calls: &[Call]) -> Result<Vec<Result<Value, Fault>>, String> {
    let mut again = true;
    loop {
        let sent = session().send(&Job { who: &Who::default(), dir: &dir(), calls, limit: READ_LIMIT, still: &|| true });
        if sent.got.iter().any(|g| !matches!(g, Got::NotSent(_))) {
            return Ok(sent.got.iter().map(Got::json).collect());
        }
        match session().server(notion::SERVER).as_deref() {
            Some("connected" | "pending") if std::mem::take(&mut again) => {}
            Some("needs-auth" | "") => {
                // A sign-in is seen only by a claude that starts after it.
                session().stop();
                return Err(SIGNED_OUT.into());
            }
            _ => return Err(sent.error.unwrap_or_else(|| "Claude didn't reach Notion. Try again.".into())),
        }
    }
}

/// What the last check said while nothing is set up yet.
static SAID: Mutex<String> = Mutex::new(String::new());

fn said(why: &str) {
    *SAID.lock().unwrap_or_else(|e| e.into_inner()) = why.into();
}

fn err(e: crew_store::voyage::Refused) -> String {
    e.to_string()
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
#[tauri::command]
pub async fn notion_state() -> Result<Value, String> {
    blocking(state).await
}

/// Look now: whether Claude is signed in to Notion, and whether the page new
/// ones go under still opens.
#[tauri::command]
pub async fn notion_check() -> Result<Value, String> {
    blocking(|| {
        let r = match places::setup(NOTION).map_err(err)? {
            Some(s) => open(&s.parent_id).map(|_| ()),
            None => read(&[notion::self_call()]).and_then(|mut g| g.remove(0).map(|_| ()).map_err(|f| why(&f))),
        };
        let why = r.err().unwrap_or_default();
        said(&why);
        places::checked(NOTION, &why).map_err(err)?;
        state()
    })
    .await
}

/// The pages a typed name or a pasted link means: [{id, title, url, kind,
/// edited}]. A link answers with its one page.
#[tauri::command]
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
#[tauri::command]
pub async fn notion_save(parent: String, contents: Vec<String>) -> Result<Value, String> {
    blocking(move || {
        let id = notion::id_of(&parent).ok_or("Pick a page first.")?;
        let (page, account) = open(&id)?;
        places::save_setup(NOTION, &Setup { parent_id: page.id, parent_title: page.title, parent_url: page.url, contents, account, ..Default::default() }).map_err(err)?;
        said("");
        state()
    })
    .await
}

/// Forget the setup and stop every voyage's sync there. Pages already in
/// Notion stay.
#[tauri::command]
pub async fn notion_disconnect() -> Result<Value, String> {
    blocking(|| {
        places::disconnect(NOTION).map_err(err)?;
        said("");
        state()
    })
    .await
}
