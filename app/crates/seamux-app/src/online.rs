//! A search in Notion, Google Drive, Slack or the person's artifacts from
//! the chat's @ menu, made by a held claude through their own connectors. Each search is one the person
//! pressed: it sends their words and nothing else. The app writes the
//! call out in full and the guard (crew_store::places::guard_search) refuses
//! any other. What was found is read from the tool's own answer, never from
//! what Claude says.

use std::path::Path;
use std::time::{Duration, Instant};

use crew_store::places::{SEARCHES, SEARCH_ARTIFACTS, SEARCH_DRIVE, SEARCH_NOTION, SEARCH_SLACK, SEARCH_SLACK_ALL};
use serde_json::{json, Value};

use crate::voyage_notion::{Call, Got};
use crate::voyage_session::{Job, Session, Who};

/// The longest search sent, in characters.
pub const Q_MAX: usize = 200;
/// The most a search answers.
const HITS_MAX: usize = 10;
/// The same for artifacts, whose answers are short.
const ARTIFACTS_MAX: usize = 20;
/// How far one artifact search looks: claude.ai reads its list a stretch at a
/// time, longer for a higher limit, and this is the highest.
const ARTIFACTS_LOOK: usize = 100;
const TITLE_MAX: usize = 120;
const SNIPPET_MAX: usize = 400;
/// Past this many tokens of context the next search starts a new claude.
pub const SHED_AT: u64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Place {
    Notion,
    Drive,
    /// Its public channels.
    Slack,
    /// Its private channels and direct messages too.
    SlackAll,
    Artifact,
}

pub const PLACES: [Place; 5] = [Place::Notion, Place::Drive, Place::Slack, Place::SlackAll, Place::Artifact];

impl Place {
    pub fn of(id: &str) -> Option<Place> {
        PLACES.into_iter().find(|p| p.id() == id)
    }
    pub fn id(self) -> &'static str {
        match self {
            Place::Notion => "notion",
            Place::Drive => "drive",
            Place::Slack => "slack",
            Place::SlackAll => "slack-all",
            Place::Artifact => "artifact",
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Place::Notion => "Notion",
            Place::Drive => "Google Drive",
            Place::Slack | Place::SlackAll => "Slack",
            Place::Artifact => "claude.ai",
        }
    }
    /// Whether it is a connector the person signs in to, which `claude mcp
    /// list` names. Artifacts come with Claude Code itself.
    pub fn connector(self) -> bool {
        self != Place::Artifact
    }
    /// The place whose sign-in this one has: its own, but for a wider search.
    pub fn signs_in_as(self) -> Place {
        if self == Place::SlackAll { Place::Slack } else { self }
    }
    /// Its MCP server, as Claude Code names it.
    pub fn server(self) -> &'static str {
        match self {
            Place::Notion => crate::voyage_notion::SERVER,
            Place::Drive => "claude.ai Google Drive",
            Place::Slack | Place::SlackAll => "claude.ai Slack",
            Place::Artifact => "claude-artifacts",
        }
    }
}

pub(crate) fn line(s: &str, max: usize) -> String {
    let one: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let one = one.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > max {
        format!("{}…", one.chars().take(max).collect::<String>().trim_end())
    } else {
        one
    }
}

/// The first call a search of `place` for `q` makes, and the only one but for
/// several words in artifacts (`calls`).
pub fn call(place: Place, q: &str) -> Call {
    let q: String = q.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(Q_MAX).collect();
    match place {
        Place::Notion => Call { tool: SEARCH_NOTION.into(), input: json!({"query": q, "page_size": HITS_MAX, "max_highlight_length": 200}) },
        Place::Drive => {
            let q = q.replace('\\', "\\\\").replace('\'', "\\'");
            Call { tool: SEARCH_DRIVE.into(), input: json!({"query": format!("fullText contains '{q}'"), "pageSize": HITS_MAX, "snippetVerbosity": "BRIEF"}) }
        }
        Place::Slack | Place::SlackAll => {
            let (keywords, filters) = slack_words(&q);
            let tool = if place == Place::Slack { SEARCH_SLACK } else { SEARCH_SLACK_ALL };
            let mut input = json!({"keywords": keywords, "limit": HITS_MAX, "content_types": "messages", "include_context": false});
            if !filters.is_empty() {
                input["filters"] = json!(filters);
            }
            Call { tool: tool.into(), input }
        }
        Place::Artifact => Call { tool: SEARCH_ARTIFACTS.into(), input: json!({"query": q, "limit": ARTIFACTS_LOOK}) },
    }
}

/// `q` as Slack's search takes it: each word, or quoted phrase, and apart from
/// them its own filters (`from:sam`, `in:#checkout`, `after:2026-12-01`).
fn slack_words(q: &str) -> (Vec<String>, String) {
    const FILTERS: [&str; 9] = ["from:", "in:", "with:", "before:", "after:", "on:", "during:", "has:", "is:"];
    let (mut words, mut filters) = (Vec::new(), Vec::new());
    for (i, piece) in q.split('"').enumerate() {
        // Between a pair of quotes; one left open is not a phrase yet.
        if i % 2 == 1 && q.matches('"').count() > i {
            let p = piece.trim();
            if !p.is_empty() {
                words.push(if p.contains(' ') { format!("\"{p}\"") } else { p.to_string() });
            }
            continue;
        }
        for w in piece.split_whitespace() {
            match FILTERS.iter().find(|f| w.to_lowercase().starts_with(**f) && w.len() > f.len()) {
                // Slack names a channel in a filter without its #.
                Some(f) => filters.push(format!("{f}{}", w[f.len()..].trim_start_matches(['#', '@']))),
                None => words.push(w.to_string()),
            }
        }
    }
    (words, filters.join(" "))
}

/// Every call a search makes. claude.ai finds an artifact only by words in the
/// order they are typed, so several are also looked for by the longest of
/// them, and `search` keeps those whose titles have the rest.
fn calls(place: Place, q: &str) -> Vec<Call> {
    let mut all = vec![call(place, q)];
    let words: Vec<&str> = q.split_whitespace().collect();
    if place == Place::Artifact && words.len() > 1 {
        let long = words.iter().max_by_key(|w| w.chars().count()).expect("words");
        all.extend(Some(call(place, long)).filter(|c| c.input != all[0].input));
    }
    all
}

/// How the search's claude starts: the smallest model, since it only copies a
/// call out, with the tools that search and no other allowed. Connectors
/// load only without --strict-mcp-config, and the artifacts' server only when
/// the Artifact tool is among --tools.
pub fn args(settings: &str) -> Vec<String> {
    [
        "-p", "--model", "haiku", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--permission-prompt-tool", "stdio", "--no-session-persistence", "--settings", settings, "--tools", "ToolSearch", "Artifact", "--allowedTools", "ToolSearch",
    ]
    .iter()
    .chain(&SEARCHES)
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
    /// An artifact's other id, which its older links end in.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub slug: String,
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
        Place::Slack | Place::SlackAll if on("slack.com") => Some(url.to_string()).filter(|u| u.contains(".slack.com/archives/")),
        Place::Artifact if host == "claude.ai" => Some(url.split(['?', '#']).next()?.to_string()).filter(|u| artifact_id(u).is_some()),
        _ => None,
    }
}

/// The id at the end of an artifact's link.
fn artifact_id(url: &str) -> Option<String> {
    let path = url.strip_prefix("https://claude.ai/")?;
    let id = path.strip_prefix("artifact/").or_else(|| path.strip_prefix("code/artifact/"))?.trim_end_matches('/');
    (!id.is_empty() && id.len() <= 100 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')).then(|| id.to_string())
}

/// A title as the words of a Markdown link.
pub(crate) fn words(title: &str) -> String {
    title.replace('[', "(").replace(']', ")").replace(['`', '\\'], "")
}

/// An artifact at `url`: `what` is its type's name, empty for a plain page.
fn artifact(title: String, url: String, what: &str, whose: &str, edited: String, snippet: String) -> Option<Hit> {
    let id = artifact_id(&url)?;
    let kind = match what {
        "" => "Page".to_string(),
        "Docs" => "Doc".into(),
        w => line(w, 40),
    };
    let read = match what {
        "" => "read_artifact from Claude's artifact tools (claude-artifacts)",
        "Docs" => "Claude's Docs connector (read)",
        _ => "list_files and read_file from Claude's artifact tools (claude-artifacts)",
    };
    let text = format!("The claude.ai artifact [{}]({url}): read it with {read}.", words(&title));
    Some(Hit { kind: "artifact", id, slug: String::new(), title, url, detail: format!("{kind} \u{b7} {whose}"), edited, snippet, text })
}

/// The artifacts regatta's own index saw sessions publish from this Mac, with
/// nothing sent: the newest first, each once. `rows` is newest first.
pub fn published(rows: &[crew_store::read::Row]) -> Vec<Hit> {
    let mut out: Vec<Hit> = Vec::new();
    for r in rows {
        let Some(url) = link(Place::Artifact, &r.url) else { continue };
        let title = Some(line(&r.title, TITLE_MAX)).filter(|t| !t.is_empty()).unwrap_or_else(|| "Untitled".into());
        let edited = if r.updated_at.is_empty() { &r.created_at } else { &r.updated_at };
        if let Some(h) = artifact(title, url, "", "yours", edited.clone(), String::new()).filter(|h| out.iter().all(|o| o.id != h.id)) {
            out.push(h);
        }
    }
    out
}

/// Slack's own marks in a message as plain words: links by their labels,
/// people and channels by name where it gives one.
fn slack_plain(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        rest = &rest[i + 1..];
        let Some(end) = rest.find(['>', '\n']).filter(|e| rest.as_bytes()[*e] == b'>') else {
            out.push('<');
            continue;
        };
        let (what, label) = rest[..end].split_once('|').unwrap_or((&rest[..end], ""));
        match (what.chars().next(), label) {
            (Some('@'), "") => out.push_str("@someone"),
            (Some('#'), "") => out.push_str("#a channel"),
            (Some('!'), "") => out.push_str(&format!("@{}", what[1..].split('^').next().unwrap_or(""))),
            (Some(c @ ('@' | '#')), l) => out.push_str(&format!("{c}{}", l.trim_start_matches(c))),
            (_, "") => out.push_str(what),
            (_, l) => out.push_str(l),
        }
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    out.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

/// The messages in Slack's answer, which is Markdown: a `### Result` heading
/// for each, its facts a line each, then its text, quoted. None when it is no
/// search's answer, or not one this can read: when none of its results are, or
/// it has more or fewer headings than it says, since one may then be a line
/// somebody wrote in a message.
fn slack_hits(said: &str) -> Option<Vec<Hit>> {
    if !said.trim_start().starts_with("# Search Results") {
        return None;
    }
    let one = |block: &str| {
        // What a person wrote comes last, so no line of theirs is read as a fact.
        let (facts, text) = block.split_once("\nText:")?;
        let fact = |k: &str| facts.lines().find_map(|l| l.strip_prefix(k)).map(str::trim).unwrap_or("");
        let named = |s: &str| s.split(" (ID:").next().unwrap_or("").trim().to_string();
        let link = link(Place::Slack, fact("Permalink:").split_once("](")?.1.strip_suffix(')')?)?;
        let stamp = |s: &str| !s.is_empty() && s.len() <= 24 && s.chars().all(|c| c.is_ascii_digit() || c == '.');
        let ts = Some(fact("Message_ts:")).filter(|t| stamp(t))?;
        let channel = link.split("/archives/").nth(1)?.split('/').next().filter(|c| !c.is_empty() && c.chars().all(|c| c.is_ascii_alphanumeric()))?.to_string();
        // A reply's thread is read by the message it began with.
        let thread = link.split(['?', '&']).find_map(|p| p.strip_prefix("thread_ts=")).filter(|t| stamp(t)).unwrap_or(ts).to_string();
        let text = text.lines().map(|l| l.strip_prefix("> ").or(l.strip_prefix('>')).unwrap_or(l)).filter(|l| l.trim() != "---").collect::<Vec<_>>().join(" ");
        let text = line(&slack_plain(&text), SNIPPET_MAX);
        let (who, place) = (line(&named(fact("From:")), 60), line(&named(fact("Channel:")), 60));
        let title = Some(line(&text, 80)).filter(|t| !t.is_empty()).unwrap_or_else(|| "A message with no text".into());
        let detail = [place.as_str(), who.as_str()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        let says = format!("The Slack message [{}]({link}) ({}): read its thread with Claude's Slack connector (slack_read_thread, channel_id {channel}, message_ts {thread}).", words(&title), words(&detail));
        Some(Hit { kind: "slack", id: format!("{channel}-{ts}"), slug: String::new(), title, url: link, detail, edited: crew_store::iso(ts.parse().ok()?), snippet: text, text: says })
    };
    let blocks: Vec<&str> = said.split("\n### Result ").skip(1).collect();
    let count = said.lines().find_map(|l| l.strip_prefix("## Messages (")?.split(' ').next()?.parse::<usize>().ok());
    let hits: Vec<Hit> = blocks.iter().filter_map(|b| one(b)).take(HITS_MAX).collect();
    match count {
        Some(n) => (blocks.len() == n && (n == 0 || !hits.is_empty())).then_some(hits),
        // Only its own words for nothing mean nothing.
        None => (blocks.is_empty() && said.contains("No results found")).then_some(hits),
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
        Place::Slack | Place::SlackAll => return slack_hits(v["results"].as_str()?),
        Place::Artifact => &v["artifacts"],
    };
    let one = |r: &Value| {
        let title = Some(line(&s(r, "title"), TITLE_MAX)).filter(|t| !t.is_empty()).unwrap_or_else(|| "Untitled".into());
        let said = words(&title);
        let id = || Some(s(r, "id")).filter(|i| !i.is_empty() && i.len() <= 200 && i.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)));
        match place {
            Place::Slack | Place::SlackAll => None,
            // One the person deleted is still in their list.
            Place::Artifact if r["soft_deleted"] == Value::Bool(true) => None,
            Place::Artifact => {
                let whose = if s(r, "rel") == "mine" { "yours" } else { "shared with you" };
                artifact(title, link(place, &s(r, "url"))?, &s(r, "type_title"), whose, s(r, "updated_at"), line(&s(r, "description"), SNIPPET_MAX)).map(|h| Hit { slug: s(r, "slug"), ..h })
            }
            Place::Notion => {
                let id = id()?;
                let url = link(place, &s(r, "url"))?;
                let what = if s(r, "type").contains("data") { "database" } else { "page" };
                let path = match &r["path"] {
                    Value::Array(a) => a.iter().filter_map(|p| p.as_str().or(p["title"].as_str())).collect::<Vec<_>>().join(" / "),
                    p => p.as_str().unwrap_or("").to_string(),
                };
                let detail = Some(line(&path, TITLE_MAX)).filter(|p| !p.is_empty()).unwrap_or_else(|| if what == "page" { "Page".into() } else { "Database".into() });
                let text = format!("The Notion {what} [{said}]({url}): read it with Claude's Notion connector (notion-fetch).");
                Some(Hit { kind: "notion", id, slug: String::new(), title, url, detail, edited: s(r, "timestamp"), snippet: line(&s(r, "highlight").replace("**", ""), SNIPPET_MAX), text })
            }
            Place::Drive => {
                let id = id()?;
                let url = link(place, &s(r, "viewUrl"))?;
                let what = drive_kind(&s(r, "mimeType"));
                let read = if what == "Folder" { format!("folder id {id}: list it with Claude's Google Drive connector (search_files)") } else { format!("file id {id}: read it with Claude's Google Drive connector (read_file_content)") };
                let text = format!("In Google Drive, [{said}]({url}), {read}.");
                Some(Hit { kind: "drive", id, slug: String::new(), title, url, detail: what.into(), edited: s(r, "modifiedTime"), snippet: line(&s(r, "contentSnippet"), SNIPPET_MAX), text })
            }
        }
    };
    Some(list.as_array()?.iter().filter_map(one).take(if place == Place::Artifact { ARTIFACTS_LOOK } else { HITS_MAX }).collect())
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
    /// It has more than this search looked through.
    pub more: bool,
}

/// What the tool answered, as finds or why not, and whether it stopped
/// before the end of its list.
fn read(place: Place, got: &Got) -> Result<(Vec<Hit>, bool), Why> {
    let name = place.name();
    let (text, failed) = match got {
        Got::NotSent(w) => return Err(Why::Said(format!("The search was not sent: {}", line(w, 200)))),
        Got::NoAnswer => return Err(Why::Said(format!("{name} gave no answer"))),
        Got::Said { text, failed } => (text, *failed),
    };
    // A notice about who wrote what may come before the list.
    let list = if place == Place::Artifact { text.find("{\"").map_or(text.as_str(), |i| &text[i..]) } else { text };
    let v: Value = serde_json::Deserializer::from_str(list.trim()).into_iter().next().and_then(Result::ok).unwrap_or_default();
    let said = v["message"].as_str().or(v["error"].as_str()).or(v["error"]["message"].as_str());
    if failed || said.is_some() {
        return Err(Why::Said(format!("{name} said: {}", line(said.unwrap_or(text), 200))));
    }
    let more = place == Place::Artifact && v["next_cursor"].as_str().is_some_and(|c| !c.is_empty());
    hits(place, &v).map(|h| (h, more)).ok_or_else(|| Why::Said(format!("{name}'s answer made no sense")))
}

/// What a search's answers come to: the first's, then for several words what
/// the longest one found with the rest in its title.
fn read_all(place: Place, q: &str, got: &[Got]) -> Result<(Vec<Hit>, bool), Why> {
    let (mut out, mut more) = read(place, &got[0])?;
    let words: Vec<String> = q.split_whitespace().map(str::to_lowercase).collect();
    for g in &got[1..] {
        // The first is an answer of its own when this one fails.
        let Ok((also, m)) = read(place, g) else {
            more = true;
            continue;
        };
        more |= m;
        for h in also {
            let title = h.title.to_lowercase();
            if words.iter().all(|w| title.contains(w)) && out.iter().all(|o| o.id != h.id) {
                out.push(h);
            }
        }
    }
    if place == Place::Artifact {
        more |= out.len() > ARTIFACTS_MAX;
        out.truncate(ARTIFACTS_MAX);
    }
    Ok((out, more))
}

/// Search `place` for `q`, blocking until it answers, `limit` passes or
/// `still` says no. `called` hears the call go. It is tried again only when
/// the call never left, which is when the connector was still loading.
pub fn search(session: &Session, dir: &Path, place: Place, q: &str, limit: Duration, still: &dyn Fn() -> bool, called: &dyn Fn()) -> Found {
    let calls = calls(place, q);
    let (from, who) = (Instant::now(), Who::default());
    let mut cost = Some(0.0);
    let mut again = true;
    loop {
        let left = limit.saturating_sub(from.elapsed());
        let got = session.send(&Job { who: &who, dir, calls: &calls, limit: left, still, quit: true, called });
        cost = cost.zip(got.cost).map(|(a, b)| a + b);
        let sent = !matches!(got.got[0], Got::NotSent(_));
        let done = |r: Result<(Vec<Hit>, bool), Why>| {
            let more = r.as_ref().is_ok_and(|(_, m)| *m);
            Found { hits: r.map(|(h, _)| h), cost, sent, more }
        };
        if matches!(got.got[0], Got::Said { .. }) {
            return done(read_all(place, q, &got.got));
        }
        if !still() {
            return done(Err(Why::Stopped));
        }
        if from.elapsed() >= limit {
            return done(Err(Why::Slow));
        }
        if sent {
            return done(read_all(place, q, &got.got));
        }
        match session.server(place.server()).as_deref() {
            // Nothing to sign in to: this Claude Code doesn't have them.
            Some("") if !place.connector() => {
                session.stop();
                return done(Err(Why::Said("This Claude Code has no artifact search. Updating it may add one".into())));
            }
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
