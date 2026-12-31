//! The online places of a chat's @ menu: Notion, Google Drive, Slack and artifacts
//! (seamux_app::online): whether Claude is signed in to each, one search the
//! person pressed, and its stop. The person's app only: a shared chat's guest
//! has no route here, since a search spends the person's usage and reads
//! what their accounts can.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use seamux_app::online::{self, Place, Why, PLACES};
use seamux_app::voyage_session::{Launch, Session};
use serde_json::{json, Value};
use crate::rt::AppHandle;
use seamux_ipc::Emitter;

/// The longest a search may take, a start of Claude included.
const LIMIT: Duration = Duration::from_secs(20);
/// How long the search's claude stays up after a search.
const IDLE: Duration = Duration::from_secs(600);
/// How long a look at the connectors holds when both are signed in.
const SIGNED_IN_FRESH: Duration = Duration::from_secs(600);
const LIST_LIMIT: Duration = Duration::from_secs(20);

fn dir() -> std::path::PathBuf {
    crew_store::voyage::session_dir().join("search")
}

/// The one claude that searches, apart from the voyages': it writes nothing.
fn session() -> &'static Session {
    static S: OnceLock<Session> = OnceLock::new();
    S.get_or_init(|| {
        Session::new(
            Box::new(|| {
                let settings = seamux_app::voyage_comments::settings(&crew_core::bosun::launch::seamux_bin());
                let mut env = online::env(&dir());
                env.push(("PATH".into(), crate::shell::login_path()));
                Ok(Launch { bin: "claude".into(), args: online::args(&settings), env, cwd: crew_core::py::home() })
            }),
            Box::new(|_| {}),
        )
    })
}

fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The search that is wanted now, and the last ones stopped: a stop may be
/// heard before its search is.
static WANTED: Mutex<(String, Vec<String>)> = Mutex::new((String::new(), Vec::new()));

/// Make `id` the wanted search, in place of any other. False when it was
/// already stopped.
fn want(id: &str) -> bool {
    let mut w = held(&WANTED);
    if w.1.iter().any(|s| s == id) {
        return false;
    }
    w.0 = id.into();
    true
}

fn unwant(id: &str) {
    let mut w = held(&WANTED);
    if w.0 == id {
        w.0.clear();
    }
    w.1.push(id.into());
    if w.1.len() > 20 {
        w.1.remove(0);
    }
}

fn wanted(id: &str) -> bool {
    held(&WANTED).0 == id
}

/// The places that need a sign-in, and those that didn't connect.
type Look = (Vec<Place>, Vec<Place>);
/// How they stood when last looked.
static SIGNED: Mutex<Option<(Instant, Look)>> = Mutex::new(None);

/// What `claude mcp list` says of them. One it doesn't list was never signed
/// in to. One that failed to connect may answer a search yet.
fn look(rows: &[crew_core::bosun::sources::Server]) -> Look {
    let row = |p: &Place| rows.iter().find(|r| r.name == p.server());
    let asked = || PLACES.into_iter().filter(|p| p.connector() && p.signs_in_as() == *p);
    let out: Vec<Place> = asked().filter(|p| row(p).is_none_or(|r| r.status.to_lowercase().contains("auth"))).collect();
    let down = asked().filter(|p| !out.contains(p) && row(p).is_some_and(|r| !r.up())).collect();
    (out, down)
}

/// {signin: [place], down: [place], warm}: the places Claude is not signed in
/// to, those that didn't connect just now, and whether a claude is up already. It asks `claude mcp list`, which uses no
/// model and sends nothing of the person's. With `again` it asks even when it
/// did a moment ago.
#[seamux_ipc::command]
pub async fn chat_online_state(again: Option<bool>) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        // Held while it looks, so two menus ask once.
        let mut kept = held(&SIGNED);
        let fresh = kept.as_ref().filter(|(at, (out, down))| again != Some(true) && out.is_empty() && down.is_empty() && at.elapsed() < SIGNED_IN_FRESH).map(|(_, l)| l.clone());
        let (out, down) = match fresh {
            Some(l) => l,
            None => {
                let now = look(&crew_core::bosun::sources::mcp_list_on(&crew_core::py::home(), LIST_LIMIT, Some(&crate::shell::login_path()))?);
                // Signed in since: only a claude that starts now sees it.
                if kept.as_ref().is_some_and(|(_, (was, _))| was.iter().any(|p| !now.0.contains(p))) {
                    session().stop();
                }
                *kept = Some((Instant::now(), now.clone()));
                now
            }
        };
        let ids = |l: &[Place]| l.iter().map(|p| p.id()).collect::<Vec<_>>();
        Ok(json!({"signin": ids(&out), "down": ids(&down), "warm": session().live()}))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Search `place` for `q`, as search `id`: {hits} or {why, said}, with `ms`,
/// `cost` in US dollars or null when nobody can say, `sent`, whether the
/// words may have left, and `more`, whether it stopped short of all it has. `chat:online` {id, ms} says when they do.
#[seamux_ipc::command]
pub async fn chat_online(app: AppHandle, id: String, place: String, q: String) -> Result<Value, String> {
    let place = Place::of(&place).ok_or("no such place")?;
    if q.trim().chars().count() < 2 {
        return Err("Type at least two letters to search for".into());
    }
    if !want(&id) {
        return Ok(json!({"why": "stopped", "said": "", "ms": 0, "cost": 0.0, "sent": false}));
    }
    seamux_ipc::async_runtime::spawn_blocking(move || {
        static N: AtomicU64 = AtomicU64::new(0);
        let n = N.fetch_add(1, Ordering::SeqCst) + 1;
        let from = Instant::now();
        // Hooks turned off since this claude started would leave it with no guard.
        if let Err(why) = crate::voyage_app::hooks_on() {
            session().stop();
            return Err(why);
        }
        let ms = || from.elapsed().as_millis() as u64;
        let f = online::search(session(), &dir(), place, &q, LIMIT, &|| wanted(&id), &|| {
            let _ = app.emit("chat:online", json!({"id": id, "ms": ms()}));
        });
        let ms = ms();
        session().shed(online::SHED_AT);
        std::thread::spawn(move || {
            std::thread::sleep(IDLE);
            if N.load(Ordering::SeqCst) == n {
                session().stop();
            }
        });
        let mut v = json!({"ms": ms, "cost": f.cost, "sent": f.sent, "more": f.more});
        match f.hits {
            Ok(hits) => v["hits"] = json!(hits),
            Err(why) => {
                if why == Why::SignedOut {
                    // Looked at again next time, and known then to have changed.
                    let mut kept = held(&SIGNED);
                    let (mut out, down) = kept.take().map_or_else(Look::default, |(_, l)| l);
                    if !out.contains(&place.signs_in_as()) {
                        out.push(place.signs_in_as());
                    }
                    *kept = Some((Instant::now(), (out, down)));
                }
                (v["why"], v["said"]) = match why {
                    Why::SignedOut => (json!("signin"), json!("")),
                    Why::Slow => (json!("slow"), json!("")),
                    Why::Stopped => (json!("stopped"), json!("")),
                    Why::Said(w) => (json!("said"), json!(w)),
                };
            }
        }
        Ok(v)
    })
    .await
    .map_err(|e| format!("the search did not finish: {e}"))?
}

/// The artifacts sessions on this Mac published, from regatta's own index:
/// nothing is sent and no Claude runs.
#[seamux_ipc::command]
pub async fn chat_artifacts() -> Result<Vec<online::Hit>, String> {
    seamux_ipc::async_runtime::spawn_blocking(|| crew_store::read::search("", None, Some("artifact"), 1000).map(|r| online::published(&r)).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
}

/// Stop search `id`: nothing more is sent for it.
#[seamux_ipc::command]
pub async fn chat_online_stop(id: String) {
    unwant(&id);
}

/// The app is quitting: a search that was out leaves no words on disk.
pub fn quit() {
    let _ = std::fs::remove_dir_all(dir());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_listing_says_which_places_need_a_sign_in() {
        let rows = |t: &str| look(&crew_core::bosun::sources::parse_mcp_list(t));
        assert_eq!(rows("claude.ai Notion: https://x - \u{2714} Connected\nclaude.ai Google Drive: https://x - ! Needs authentication\nclaude.ai Slack: https://x - \u{2714} Connected\n"), (vec![Place::Drive], vec![]));
        assert_eq!(rows("claude.ai Notion: https://x - \u{2717} Failed to connect\n"), (vec![Place::Drive, Place::Slack], vec![Place::Notion]), "one that failed is signed in; one not listed is not");
    }

    #[test]
    fn a_stop_holds_even_when_it_is_heard_first() {
        assert!(want("t-a") && wanted("t-a"));
        assert!(want("t-b") && !wanted("t-a"), "a new search takes the old one's place");
        unwant("t-a");
        assert!(wanted("t-b"));
        unwant("t-c");
        assert!(!want("t-c") && wanted("t-b"));
        unwant("t-b");
        assert!(!wanted("t-b"));
    }
}
