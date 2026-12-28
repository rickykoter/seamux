//! A search in Notion or Google Drive from the chat's @ menu, made by a held
//! claude through the person's own connectors. Each search is one the person
//! pressed: it sends their words and nothing else. The app writes the
//! call out in full and the guard (crew_store::places::guard_search) refuses
//! any other. What was found is read from the tool's own answer, never from
//! what Claude says.

use std::path::Path;
use std::time::{Duration, Instant};

use crew_store::places::{SEARCH_DRIVE, SEARCH_NOTION};
use serde_json::{json, Value};

use crate::voyage_notion::{Call, Got};
use crate::voyage_session::{Job, Session, Who};

/// The longest search sent, in characters.
pub const Q_MAX: usize = 200;
/// The most a search answers.
const HITS_MAX: usize = 10;
const TITLE_MAX: usize = 120;
const SNIPPET_MAX: usize = 400;
/// Past this many tokens of context the next search starts a new claude.
pub const SHED_AT: u64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Place {
    Notion,
    Drive,
}

pub const PLACES: [Place; 2] = [Place::Notion, Place::Drive];

impl Place {
    pub fn of(id: &str) -> Option<Place> {
        PLACES.into_iter().find(|p| p.id() == id)
    }
    pub fn id(self) -> &'static str {
        match self {
            Place::Notion => "notion",
            Place::Drive => "drive",
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Place::Notion => "Notion",
            Place::Drive => "Google Drive",
        }
    }
    /// The connector, as Claude Code lists it.
    pub fn server(self) -> &'static str {
        match self {
            Place::Notion => crate::voyage_notion::SERVER,
            Place::Drive => "claude.ai Google Drive",
        }
    }
}

fn line(s: &str, max: usize) -> String {
    let one: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let one = one.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > max {
        format!("{}…", one.chars().take(max).collect::<String>().trim_end())
    } else {
        one
    }
}

/// The one call a search of `place` for `q` makes.
pub fn call(place: Place, q: &str) -> Call {
    let q: String = q.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(Q_MAX).collect();
    match place {
        Place::Notion => Call { tool: SEARCH_NOTION.into(), input: json!({"query": q, "page_size": HITS_MAX, "max_highlight_length": 200}) },
        Place::Drive => {
            let q = q.replace('\\', "\\\\").replace('\'', "\\'");
            Call { tool: SEARCH_DRIVE.into(), input: json!({"query": format!("fullText contains '{q}'"), "pageSize": HITS_MAX, "snippetVerbosity": "BRIEF"}) }
        }
    }
}

/// How the search's claude starts: the smallest model, since it only copies a
/// call out, with the two tools that search and no other. Connectors load
/// only without --strict-mcp-config.
pub fn args(settings: &str) -> Vec<String> {
    [
        "-p", "--model", "haiku", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--permission-prompt-tool", "stdio", "--no-session-persistence", "--settings", settings, "--tools", "ToolSearch", "--allowedTools", "ToolSearch", SEARCH_NOTION, SEARCH_DRIVE,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// The guard's environment: its mode, and the folder calls are listed in.
pub fn env(dir: &Path) -> Vec<(String, String)> {
    vec![("VOYAGE_GUARD".into(), "search".into()), ("VOYAGE_DIR".into(), dir.to_string_lossy().into_owned())]
}

/// Something found.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Hit {
    /// The place's id: what kind of chip a pick makes.
    pub kind: &'static str,
    pub id: String,
    pub title: String,
    pub url: String,
    /// What it is and where it sits, for its row.
    pub detail: String,
    /// When it was last edited, as the place says it.
    pub edited: String,
    pub snippet: String,
    /// The line a pick adds to the message.
    pub text: String,
}

/// `url` when it is a page of `place`'s own that a browser may open, and
/// nothing in it could end a Markdown link.
fn link(place: Place, url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    if url.chars().any(|c| c.is_whitespace() || c.is_control() || "()<>[]\"'`\\@".contains(c)) {
        return None;
    }
    let host = rest.split(['/', '?', '#']).next()?.to_lowercase();
    let on = |d: &str| host == d || host.ends_with(&format!(".{d}"));
    match place {
        Place::Notion if ["notion.so", "notion.com", "notion.site"].iter().any(|d| on(d)) => Some(url.split('?').next()?.to_string()),
        Place::Drive if on("google.com") => Some(url.to_string()),
        _ => None,
    }
}

fn drive_kind(mime: &str) -> &'static str {
    match mime {
        "application/vnd.google-apps.document" => "Doc",
        "application/vnd.google-apps.spreadsheet" => "Sheet",
        "application/vnd.google-apps.presentation" => "Slides",
        "application/vnd.google-apps.folder" => "Folder",
        "application/pdf" => "PDF",
        m if m.starts_with("image/") => "Image",
        m if m.starts_with("video/") => "Video",
        _ => "File",
    }
}

/// What the tool's answer holds. None when it is no list of finds.
pub fn hits(place: Place, v: &Value) -> Option<Vec<Hit>> {
    let s = |r: &Value, k: &str| r[k].as_str().unwrap_or("").to_string();
    let list = match place {
        Place::Notion => &v["results"],
        // Drive leaves the list out when it is empty.
        Place::Drive if v["files"].is_null() && v.as_object()?.keys().all(|k| k == "nextPageToken") => return Some(vec![]),
        Place::Drive => &v["files"],
    };
    let one = |r: &Value| {
        let title = Some(line(&s(r, "title"), TITLE_MAX)).filter(|t| !t.is_empty()).unwrap_or_else(|| "Untitled".into());
        // As the words of a Markdown link.
        let said = title.replace('[', "(").replace(']', ")").replace(['`', '\\'], "");
        let id = Some(s(r, "id")).filter(|i| !i.is_empty() && i.len() <= 200 && i.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)))?;
        Some(match place {
            Place::Notion => {
                let url = link(place, &s(r, "url"))?;
                let what = if s(r, "type").contains("data") { "database" } else { "page" };
                let path = match &r["path"] {
                    Value::Array(a) => a.iter().filter_map(|p| p.as_str().or(p["title"].as_str())).collect::<Vec<_>>().join(" / "),
                    p => p.as_str().unwrap_or("").to_string(),
                };
                let detail = Some(line(&path, TITLE_MAX)).filter(|p| !p.is_empty()).unwrap_or_else(|| if what == "page" { "Page".into() } else { "Database".into() });
                let text = format!("The Notion {what} [{said}]({url}): read it with Claude's Notion connector (notion-fetch).");
                Hit { kind: "notion", id, title, url, detail, edited: s(r, "timestamp"), snippet: line(&s(r, "highlight").replace("**", ""), SNIPPET_MAX), text }
            }
            Place::Drive => {
                let url = link(place, &s(r, "viewUrl"))?;
                let what = drive_kind(&s(r, "mimeType"));
                let read = if what == "Folder" { format!("folder id {id}: list it with Claude's Google Drive connector (search_files)") } else { format!("file id {id}: read it with Claude's Google Drive connector (read_file_content)") };
                let text = format!("In Google Drive, [{said}]({url}), {read}.");
                Hit { kind: "drive", id, title, url, detail: what.into(), edited: s(r, "modifiedTime"), snippet: line(&s(r, "contentSnippet"), SNIPPET_MAX), text }
            }
        })
    };
    Some(list.as_array()?.iter().filter_map(one).take(HITS_MAX).collect())
}

/// Why a search found nothing to show.
#[derive(Clone, Debug, PartialEq)]
pub enum Why {
    /// Claude has no such connector, or is not signed in to it.
    SignedOut,
    /// No answer in the time a search may take.
    Slow,
    /// The person stopped it.
    Stopped,
    Said(String),
}

pub struct Found {
    pub hits: Result<Vec<Hit>, Why>,
    /// What it used, in US dollars at Claude's list prices; None when it
    /// broke off, since nobody can say then.
    pub cost: Option<f64>,
    /// Whether the words may have reached the place.
    pub sent: bool,
}

/// What the tool answered, as finds or why not.
fn read(place: Place, got: &Got) -> Result<Vec<Hit>, Why> {
    let name = place.name();
    let (text, failed) = match got {
        Got::NotSent(w) => return Err(Why::Said(format!("The search was not sent: {}", line(w, 200)))),
        Got::NoAnswer => return Err(Why::Said(format!("{name} gave no answer"))),
        Got::Said { text, failed } => (text, *failed),
    };
    let v: Value = serde_json::from_str(text.trim()).unwrap_or_default();
    let said = v["message"].as_str().or(v["error"].as_str()).or(v["error"]["message"].as_str());
    if failed || said.is_some() {
        return Err(Why::Said(format!("{name} said: {}", line(said.unwrap_or(text), 200))));
    }
    hits(place, &v).ok_or_else(|| Why::Said(format!("{name}'s answer made no sense")))
}

/// Search `place` for `q`, blocking until it answers, `limit` passes or
/// `still` says no. `called` hears the call go. It is tried again only when
/// the call never left, which is when the connector was still loading.
pub fn search(session: &Session, dir: &Path, place: Place, q: &str, limit: Duration, still: &dyn Fn() -> bool, called: &dyn Fn()) -> Found {
    let calls = [call(place, q)];
    let (from, who) = (Instant::now(), Who::default());
    let mut cost = Some(0.0);
    let mut again = true;
    loop {
        let left = limit.saturating_sub(from.elapsed());
        let got = session.send(&Job { who: &who, dir, calls: &calls, limit: left, still, quit: true, called });
        cost = cost.zip(got.cost).map(|(a, b)| a + b);
        let sent = !matches!(got.got[0], Got::NotSent(_));
        let done = |hits| Found { hits, cost, sent };
        if matches!(got.got[0], Got::Said { .. }) {
            return done(read(place, &got.got[0]));
        }
        if !still() {
            return done(Err(Why::Stopped));
        }
        if from.elapsed() >= limit {
            return done(Err(Why::Slow));
        }
        if sent {
            return done(read(place, &got.got[0]));
        }
        match session.server(place.server()).as_deref() {
            Some("needs-auth" | "") => {
                // A sign-in is seen only by a claude that starts after it.
                session.stop();
                return done(Err(Why::SignedOut));
            }
            Some("connected" | "pending") if got.error.is_none() && std::mem::take(&mut again) => {}
            up => {
                // One that failed to load may load in a new claude; one still
                // loading is nearer to it in this one.
                if up != Some("pending") {
                    session.stop();
                }
                return done(Err(Why::Said(got.error.map_or_else(|| format!("Claude didn't reach {}", place.name()), |e| format!("The search did not run: {}", line(&e, 200))))));
            }
        }
    }
}
