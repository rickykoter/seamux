//! The shared workspace's plan and review pages, for guests to read (ADR:
//! pages read from disk, never proxied). Each page is the file the plugin
//! wrote: a plan's working.html (or its review.html before the grade) under
//! deep-plan's PLANS_DIR, a lookout review's <id>.html under REVIEWS_DIR.
//! The plugins' servers inject a write token when they serve these, so
//! they are never asked: the file alone carries no token, and with no boot
//! a review page is a static snapshot and a plan page has no buttons that
//! work. A stamp (mtime and length) tells the guest page when to reload.
//!
//! Claude's open question is deep-plan's ask page, <id>.html in its asks
//! folder: on disk its buttons are disabled (the token comes only when
//! deep-plan serves it), and its .json, which holds paths and a socket, is
//! never served. The PR card is rendered here from the app's PR summary
//! (plan share-guest-pages) and carried in its PageRef.
//!
//! Only the pages the app lists for the shared workspace are served
//! (`PageList`, from the views frame), and only to an admitted guest.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::Serialize;

/// A page a guest may read.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct PageRef {
    /// "plan", "review", "ask" or "pr".
    pub kind: String,
    /// The plan's slug, the review's or ask's id, or "card".
    pub id: String,
    pub label: String,
    /// Where it stands, as the Dock says it ("working inc 2/5", "3 open").
    pub state: String,
    /// A page rendered here rather than read from a file (the PR card).
    #[serde(skip)]
    pub html: Option<String>,
    /// A file the app found for this page (a chart pane, a picture, a
    /// frame), served as `mime`. Never sent to a guest: they get the id.
    #[serde(skip)]
    pub file: Option<PathBuf>,
    #[serde(skip)]
    pub mime: String,
    /// The judge's evidence: which scenario a file belongs to ("<slug>/<id>"),
    /// that group's heading, and a still's moment in the group's video, in
    /// hundredths of a second. Empty and None everywhere else.
    #[serde(skip)]
    pub group: String,
    #[serde(skip)]
    pub group_label: String,
    #[serde(skip)]
    pub at_cs: Option<u32>,
    /// For a chart pane: its chart, version and pane, so the guest page can
    /// lay out every version of a chart.
    #[serde(skip)]
    pub pane: Option<ChartPane>,
}

/// Where a chart pane sits in its chart (chartroom's chart.json).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChartPane {
    /// The chart's id, the same for each of its panes: a hash, never a path.
    pub chart: String,
    pub version: u64,
    /// The pane's label ("Option A", "context").
    pub pane: String,
    /// Whether this is the pane the host picked.
    pub picked: bool,
}

/// The kinds a guest gets only while the host's switch is on.
pub const EXTRA_KINDS: [&str; 5] = ["chart", "media", "evidence", "scenarios", "artifacts"];

/// The headers a picture, a recording or a frame wears: nothing in
/// it can run, even opened on its own (an SVG's script included).
pub fn media_headers() -> &'static str {
    "Content-Security-Policy: sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'\r\nAccept-Ranges: bytes\r\n"
}

/// A Range header's one byte range ("bytes=a-b", "bytes=a-", "bytes=-n")
/// within a file of `len` bytes, as (first, last) inclusive; None when it
/// asks for none, several, or nothing inside the file.
pub fn parse_range(h: &str, len: u64) -> Option<(u64, u64)> {
    let spec = h.trim().strip_prefix("bytes=")?;
    if spec.contains(',') || len == 0 {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let (start, end) = match (a.trim(), b.trim()) {
        ("", n) => {
            let n: u64 = n.parse().ok()?;
            (len.saturating_sub(n), len - 1)
        }
        (s, "") => (s.parse().ok()?, len - 1),
        (s, e) => (s.parse().ok()?, e.parse::<u64>().ok()?.min(len - 1)),
    };
    (start <= end && start < len).then_some((start, end))
}

/// A short id for a file the app found, the same each time for the same
/// path: what a guest names it by, so the path never leaves the host.
pub fn file_id(path: &Path) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut h);
    format!("f{:016x}", h.finish())
}

/// Text made safe inside HTML.
pub fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// What the PR card shows: the app's PR summary (views.rs PrBrief) and the
/// workspace's branch. No title: the summary does not carry one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PrCard {
    pub n: String,
    pub url: String,
    pub state: String,
    pub ci: String,
    pub review: String,
    pub branch: String,
}

/// The PR card's page: number and state, branch, CI and review, and a link
/// to GitHub when the URL is one. Every value is escaped; nothing else of
/// the host's goes in.
pub fn pr_card(c: &PrCard) -> String {
    let words = |s: &str, none: &str| if s.is_empty() { none.to_string() } else { esc(s) };
    let tone = |s: &str| match s {
        "pass" | "approved" | "merged" => "good",
        "fail" | "changes" | "closed" => "bad",
        "run" | "draft" => "wait",
        _ => "none",
    };
    let ci_word = match c.ci.as_str() {
        "pass" => "passing",
        "fail" => "failing",
        "run" => "running",
        _ => "",
    };
    let review_word = match c.review.as_str() {
        "approved" => "approved",
        "changes" => "changes requested",
        _ => "",
    };
    let title = if c.n.is_empty() { "No pull request yet".to_string() } else { format!("#{}", esc(&c.n)) };
    let link = if c.url.starts_with("https://github.com/") && !c.url.contains('"') {
        format!("<a class=\"gh\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\">Open on GitHub ↗</a>", esc(&c.url))
    } else {
        String::new()
    };
    format!(
        "<!doctype html><meta charset=utf-8><title>PR {title}</title><style>{CARD_CSS}</style>\
         <main><h1>{title} <span class=\"st {st}\">{state}</span></h1>\
         <p class=\"br\">{branch}</p>\
         <dl><dt>CI</dt><dd class=\"{ci_tone}\"><i></i>{ci}</dd><dt>Review</dt><dd class=\"{rv_tone}\"><i></i>{review}</dd></dl>{link}</main>",
        st = tone(&c.state),
        state = words(&c.state, "unknown"),
        branch = words(&c.branch, "no branch known"),
        ci_tone = tone(&c.ci),
        ci = words(ci_word, "no checks reported"),
        rv_tone = tone(&c.review),
        review = words(review_word, "no review yet"),
    )
}

const CARD_CSS: &str = ":root{color-scheme:light dark;--fg:#d3c6aa;--muted:#859289;--bg:#272e33;--card:#2e383c;--line:#414b50;--good:#a7c080;--bad:#e67e80;--wait:#dbbc7f}\
@media (prefers-color-scheme:light){:root{--fg:#3e4a51;--muted:#829181;--bg:#f3efda;--card:#fdf6e3;--line:#e0dcc7;--good:#5d6a01;--bad:#ae3b39;--wait:#815d00}}\
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,system-ui,sans-serif}\
main{margin:16px;padding:16px 18px;border:1px solid var(--line);border-radius:10px;background:var(--card);max-width:520px}\
h1{margin:0 0 4px;font-size:18px}.st{font-size:12px;font-weight:600;margin-left:8px;padding:2px 8px;border-radius:10px;border:1px solid var(--line);vertical-align:middle}\
.br{margin:0 0 12px;color:var(--muted);font:12px ui-monospace,Menlo,monospace}\
dl{display:grid;grid-template-columns:70px 1fr;gap:6px 10px;margin:0 0 14px}dt{color:var(--muted)}dd{margin:0}\
dd i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:7px;background:var(--line)}\
.good i{background:var(--good)}.bad i{background:var(--bad)}.wait i{background:var(--wait)}.st.good{color:var(--good)}.st.bad{color:var(--bad)}.st.wait{color:var(--wait)}\
a.gh{color:var(--fg)}";

/// The pages listed for the shared workspace right now.
pub type PageList = Arc<dyn Fn() -> Vec<PageRef> + Send + Sync>;

/// deep-plan's PLANS_DIR (deep-plan/lib/state.mjs), the env override first.
pub fn plans_dir() -> PathBuf {
    dir_or(std::env::var_os("DEEP_PLAN_PLANS_DIR"), || crew_core::py::home().join(".claude/plans"))
}

/// lookout's REVIEWS_DIR (lookout/lib/store.mjs), the env override first.
pub fn reviews_dir() -> PathBuf {
    dir_or(std::env::var_os("LOOKOUT_REVIEWS_DIR"), || plans_dir().join("reviews"))
}

/// A folder override as the plugins read theirs (`process.env.X || default`):
/// unset or empty means the default.
pub fn dir_or(over: Option<std::ffi::OsString>, default: impl FnOnce() -> PathBuf) -> PathBuf {
    over.filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(default)
}

/// lookout's ID_OK and deep-plan's slug rule: a name that can only ever be
/// one file inside its folder.
pub fn id_ok(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 121
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-'))
        && !id.contains("..")
}

/// The file behind page (`kind`, `id`), if it exists inside its folder.
pub fn file_for(kind: &str, id: &str) -> Option<PathBuf> {
    if !id_ok(id) {
        return None;
    }
    let (dir, names) = match kind {
        "plan" => (plans_dir(), vec![format!("{id}.working.html"), format!("{id}.review.html")]),
        "review" => (reviews_dir(), vec![format!("{id}.html")]),
        // The ask's page only, never its .json (paths, a socket), from the
        // folder the views list asks from (crew-board's, under HOME).
        "ask" => (crew_board::ask::asks_dir(), vec![format!("{id}.html")]),
        _ => return None,
    };
    let base = std::fs::canonicalize(&dir).ok()?;
    names.into_iter().map(|n| dir.join(n)).find_map(|p| {
        let real = std::fs::canonicalize(&p).ok()?;
        (real.starts_with(&base) && real.is_file()).then_some(real)
    })
}

/// When the file last changed, as a short string: the guest page reloads
/// when it differs.
pub fn stamp(path: &Path) -> String {
    let Ok(md) = std::fs::metadata(path) else { return String::new() };
    let t = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{t}-{}", md.len())
}

/// Whether page (`kind`, `id`) is one `list` offers.
pub fn listed(list: &[PageRef], kind: &str, id: &str) -> bool {
    list.iter().any(|p| p.kind == kind && p.id == id)
}

/// The headers a served page wears: sandboxed into an origin of its own (so
/// it cannot reach the guest page, its socket, or this server), its own
/// inline scripts and styles allowed and nothing fetched, and framed only by
/// the guest page.
pub fn page_headers() -> &'static str {
    "Content-Security-Policy: sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'\r\n"
}

/// A claude.ai artifact link as chartroom accepts one (store.mjs
/// ARTIFACT_URL): https://claude.ai/[code/]artifact/<id>, nothing more.
pub fn artifact_url_ok(url: &str) -> bool {
    let rest = url.strip_prefix("https://claude.ai/").map(|r| r.strip_prefix("code/").unwrap_or(r));
    let Some(id) = rest.and_then(|r| r.strip_prefix("artifact/")) else { return false };
    let id = id.strip_suffix('/').unwrap_or(id);
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// The Artifacts page: each published link, by its title, opening in a
/// normal window. Only links artifact_url_ok accepts are passed in.
pub fn artifacts_page(links: &[(String, String)]) -> String {
    let items: String = links
        .iter()
        .map(|(title, url)| format!("<li><a href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\">{}</a><span>{}</span></li>", esc(url), esc(title), esc(url.trim_start_matches("https://"))))
        .collect();
    format!(
        "<!doctype html><meta charset=utf-8><title>Artifacts</title><style>{CARD_CSS}ul{{list-style:none;margin:0;padding:0}}li{{padding:8px 0;border-bottom:1px solid var(--line)}}li span{{display:block;color:var(--muted);font:11px ui-monospace,Menlo,monospace}}a{{color:var(--fg);font-weight:600}}</style>\
         <main><h1>Published artifacts</h1><p class=br>Pages Claude published to claude.ai. Each opens only if its owner has shared it with you.</p><ul>{items}</ul></main>"
    )
}

/// A judged score as a person reads it: "4 of 5" for a checklist (met and
/// of, as deep-plan's judge writes them), else the number to two places.
pub(crate) fn score_text(v: &serde_json::Value) -> String {
    match (v["met"].as_u64(), v["of"].as_u64()) {
        (Some(met), Some(of)) => format!("{met} of {of}"),
        _ => format!("{:.2}", v["score"].as_f64().unwrap_or(0.0)),
    }
}

/// Whether a judged score passed: from its pass when the judge wrote one
/// (a checklist passes only when every check held), else its number
/// against the threshold.
fn score_passes(v: &serde_json::Value, threshold: f64) -> bool {
    match v["pass"].as_bool() {
        Some(p) if v["of"].is_u64() || v["checks"].is_array() => p,
        _ => v["score"].as_f64().unwrap_or(0.0) >= threshold,
    }
}

/// The Scenarios page: the plan's sealed scenarios in full, each with the
/// judge's latest score and reason, from scenarios.json and verdicts.json
/// as deep-plan writes them. Never deep-plan's own page, which carries its
/// key and edit controls. Every text is escaped: a writer and a judge wrote
/// it.
/// `groups` are the scenario ids the guest's Evidence tab lists a group
/// for (extras.rs judge_evidence): only those get an evidence link.
pub fn scenarios_page(slug: &str, scenarios: &serde_json::Value, verdicts: &serde_json::Value, groups: &[String]) -> String {
    let last = if verdicts["lastFull"].is_object() { &verdicts["lastFull"] } else { &verdicts["last"] };
    // Paths a writer or judge quoted are cut by scrub() as the page is
    // served (a step of its own here once left "/private~/…" behind).
    let score_of = |id: &str| last["scores"].as_array().and_then(|a| a.iter().find(|s| s["id"] == id)).cloned();
    let threshold = last["threshold"].as_f64().unwrap_or(0.8);
    let rows: String = scenarios["scenarios"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| {
            let id = s["id"].as_str().unwrap_or("");
            let text = |k: &str| esc(s[k].as_str().unwrap_or(""));
            let (score, reason) = match score_of(id) {
                Some(v) => {
                    let tone = if score_passes(&v, threshold) { "good" } else { "bad" };
                    let n = esc(&score_text(&v));
                    // A link to its group in the Evidence tab, when the
                    // guest is sent one (the same files extras.rs lists).
                    let link = if groups.iter().any(|g| g == id) && id_ok(id) { format!(" <a class=ev href=\"#\" data-group=\"{}/{}\">evidence →</a>", esc(slug), esc(id)) } else { String::new() };
                    (format!("<b class=\"st {tone}\">{n}</b>{link}"), format!("<p class=why>{}</p>", esc(v["reason"].as_str().unwrap_or(""))))
                }
                None => ("<b class=\"st\">not judged</b>".to_string(), String::new()),
            };
            // A checklist lists each check, its label and expectation, with
            // met or missed from the judge's answer; else the one expect.
            let met_of = |cid: &str| -> &str {
                match score_of(id).and_then(|v| v["checks"].as_array().and_then(|a| a.iter().find(|c| c["id"] == cid).map(|c| c["met"].as_bool()))) {
                    Some(Some(true)) => " <b class=\"st good\">met</b>",
                    Some(_) => " <b class=\"st bad\">missed</b>",
                    None => "",
                }
            };
            let expect = match s["checks"].as_array() {
                Some(cs) if !cs.is_empty() => format!(
                    "<ol class=ck>{}</ol>",
                    cs.iter()
                        .map(|c| {
                            let cid = c["id"].as_str().unwrap_or("");
                            format!("<li><b>{}</b>{} <span>{}</span></li>", esc(c["label"].as_str().unwrap_or(cid)), met_of(cid), esc(c["expect"].as_str().unwrap_or("")))
                        })
                        .collect::<String>()
                ),
                _ => format!("<p class=ex><span>Expect</span> {}</p>", text("expect")),
            };
            format!("<section><h2>{} {} {score}</h2><p>{}</p>{expect}{reason}</section>", esc(id), text("title"), text("body"))
        })
        .collect();
    let run = match last["at"].as_str() {
        // A run with no scores (it errored or was stopped) judged nothing.
        Some(at) if last["scores"].as_array().is_none_or(|s| s.is_empty()) => format!("The last run, {}, did not finish", esc(at)),
        Some(at) => format!("Last judged {} · {} at {threshold}", esc(at), if last["pass"].as_bool() == Some(true) { "passed" } else { "not passed" }),
        None => "Not judged yet".to_string(),
    };
    format!(
        "<!doctype html><meta charset=utf-8><title>Scenarios · {s}</title><style>{CARD_CSS}main{{max-width:none}}section{{padding:10px 0;border-bottom:1px solid var(--line)}}h2{{font-size:14px;margin:0 0 4px}}p{{margin:4px 0}}.ex span,.why{{color:var(--muted)}}.why{{font-style:italic}}a.ev{{font-size:12px;font-weight:400;margin-left:6px}}ol.ck{{margin:4px 0;padding-left:20px}}ol.ck span{{color:var(--muted)}}ol.ck .st{{font-size:11px}}</style>\
         <main><h1>Scenarios · {s}</h1><p class=br>{run}. These are sealed from the agent building the plan: they are what it is judged by.</p>{rows}</main>\
         <script>document.addEventListener(\"click\",e=>{{const a=e.target.closest(\"a.ev\");if(!a)return;e.preventDefault();parent.postMessage({{evidence:a.dataset.group}},\"*\")}})</script>",
        s = esc(slug),
    )
}

/// The headers a chart pane wears: chartroom's own pane policy (its
/// serve.mjs PANE_CSP), so a pane that draws with a library from one of the
/// CDNs a published Artifact allows draws here too, in the guest's browser
/// as in the host's. Sandboxed, no connections, framed only by the guest
/// page, and, as in chartroom, no windows: a script can't open one to carry
/// anything out.
pub fn chart_headers() -> &'static str {
    "Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src data: https://fonts.gstatic.com; img-src data: blob:; media-src data: blob:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'\r\n"
}

/// The headers the PR card wears: the pages' own, except that its GitHub
/// link opens a normal window rather than one sandboxed like the card.
pub fn card_headers() -> &'static str {
    "Content-Security-Policy: sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'\r\n"
}

/// A stamp for a rendered page: changes when its HTML does.
pub fn stamp_of(html: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    html.hash(&mut h);
    format!("r{:x}-{}", h.finish(), html.len())
}

/// A views-frame page path to a guest page: /plan/<slug> or
/// /plan/<slug>.review.html is a plan, /review/<id> a review, /ask/<id>
/// Claude's open question; anything else (scenarios) is not listed this way.
pub fn from_view(kind: &str, path: &str) -> Option<(String, String)> {
    match kind {
        "plan" => {
            let slug = path.strip_prefix("/plan/")?;
            let slug = slug.strip_suffix(".review.html").unwrap_or(slug);
            id_ok(slug).then(|| ("plan".into(), slug.into()))
        }
        "review" => {
            let id = path.strip_prefix("/review/")?;
            id_ok(id).then(|| ("review".into(), id.into()))
        }
        "ask" => {
            let id = path.strip_prefix("/ask/")?;
            id_ok(id).then(|| ("ask".into(), id.into()))
        }
        _ => None,
    }
}

// ------------------------------------------------------------ scrubbing
// Pages are written for the host: a plan's checks name their commands and
// logs by absolute path, Claude's scratchpad paths carry the session id,
// a link may carry a token. Before a guest reads any page or label, those
// are cut: a home folder reads as ~, a temp path as <tmp>,
// session ids as <id>, and a token= or key= value as "…".

/// Folders whose paths say where things live on the host, cut to the last name.
const SYSTEM_ROOTS: &[&str] = &["/var/", "/bin/", "/sbin/", "/dev/", "/cores/", "/lib/", "/lib64/", "/proc/", "/sys/", "/boot/", "/snap/", "/Network/", "/opt/", "/usr/", "/etc/", "/Applications/", "/Library/", "/System/", "/Volumes/", "/nix/", "/root/", "/srv/", "/mnt/", "/Users/Shared/"];

/// Where a path ends inside HTML or prose.
fn path_end(b: &[u8], from: usize) -> usize {
    b[from..].iter().position(|c| c.is_ascii_whitespace() || b"\"'<>`)]&;,".contains(c)).map_or(b.len(), |n| from + n)
}

fn is_uuid(b: &[u8]) -> bool {
    b.len() >= 36
        && b[..36].iter().enumerate().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { *c == b'-' } else { c.is_ascii_hexdigit() })
}

/// HTML with the host's paths, session ids and tokens cut (see above); the
/// stand-ins are escaped, so a browser shows <tmp> rather than reading a tag.
pub fn scrub_html(text: &str) -> String {
    scrub_in(text, &homes(), true)
}

/// Plain text (a list label, an error) with the same cut.
pub fn scrub(text: &str) -> String {
    scrub_in(text, &homes(), false)
}

fn homes() -> Vec<String> {
    let home = crew_core::py::home().to_string_lossy().trim_end_matches('/').to_string();
    let real = std::fs::canonicalize(&home).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    vec![real, home]
}

/// Plain text cut against the given home folders.
pub fn scrub_with(text: &str, homes: &[&str]) -> String {
    let homes: Vec<String> = homes.iter().map(|h| h.to_string()).collect();
    scrub_in(text, &homes, false)
}

fn scrub_in(text: &str, homes: &[String], html: bool) -> String {
    let (tmp, id) = if html { ("&lt;tmp&gt;", "&lt;id&gt;") } else { ("<tmp>", "<id>") };
    let homes: Vec<&str> = homes.iter().map(|h| h.as_str()).filter(|h| h.len() > 1).collect();
    // The home folder as Claude spells it in a folder name: every / and . as -.
    let spelled: Vec<String> = homes.iter().map(|h| h.replace(['/', '.'], "-")).collect();
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < b.len() {
        let rest = &text[i..];
        let prev = if i > 0 { b[i - 1] } else { b' ' };
        // A path starts where no name character runs into it.
        let starts = !(prev.is_ascii_alphanumeric() || b"._-".contains(&prev));
        if let Some(h) = homes.iter().find(|h| starts && rest.starts_with(**h) && b.get(i + h.len()).is_none_or(|c| *c == b'/' || !(c.is_ascii_alphanumeric() || *c == b'.' || *c == b'_' || *c == b'-'))) {
            out.push('~');
            i += h.len();
            continue;
        }
        if starts && ["/private/", "/tmp/", "/var/folders/"].iter().any(|t| rest.starts_with(t)) {
            out.push_str(tmp);
            i = path_end(b, i);
            continue;
        }
        // A system folder's path, as its last name: /opt/homebrew/bin/node -> …/node.
        if starts && SYSTEM_ROOTS.iter().any(|t| rest.starts_with(t)) {
            let end = path_end(b, i);
            let path = text[i..end].trim_end_matches('/');
            out.push_str("…/");
            out.push_str(path.rsplit('/').next().unwrap_or(""));
            i = end;
            continue;
        }
        // Anyone's home folder, not only this host's: /Users/<name>, /home/<name>.
        if starts {
            if let Some(t) = ["/Users/", "/home/"].iter().find(|t| rest.starts_with(**t)) {
                let n = b[i + t.len()..].iter().take_while(|c| c.is_ascii_alphanumeric() || b"._-".contains(c)).count();
                if n > 0 {
                    out.push('~');
                    i += t.len() + n;
                    continue;
                }
            }
        }
        if let Some(h) = spelled.iter().find(|h| rest.starts_with(h.as_str())) {
            out.push('~');
            i += h.len();
            continue;
        }
        if !prev.is_ascii_alphanumeric() && is_uuid(&b[i..]) && b.get(i + 36).is_none_or(|c| !c.is_ascii_alphanumeric()) && !out.ends_with("/artifact/") && !out.ends_with("/artifacts/") {
            out.push_str(id);
            i += 36;
            continue;
        }
        // A secret's value: after a link's ?, & (or &amp;'s ;) any value of
        // 6 or more; after a dash, underscore or space (--token=, API_KEY=)
        // one of 8 or more with a digit in it. A session id only as a word of
        // its own, long and with a digit. So a chart's `o.key=Object.keys(t)`,
        // `var key=Object` or a `session_manager` is left alone.
        let lower = |n: usize| rest.get(..n).map(|s| s.to_ascii_lowercase());
        let name = ["session_", "token=", "key=", "secret=", "password="].into_iter().find(|t| lower(t.len()).as_deref() == Some(*t));
        if let Some(t) = name {
            let val = &b[i + t.len()..];
            let n = val.iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'-' || **c == b'_').count();
            let digit = val[..n].iter().any(|c| c.is_ascii_digit());
            let cut = if t == "session_" {
                &rest[..t.len()] == "session_" && starts && n >= 16 && digit
            } else {
                (b"?&;".contains(&prev) && n >= 6) || (b"-_ \t\n\"'".contains(&prev) && n >= 8 && digit)
            };
            if cut {
                out.push_str(&rest[..t.len()]);
                out.push('…');
                i += t.len() + n;
                continue;
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_single_names() {
        assert!(id_ok("share-session") && id_ok("share-session-inc1") && id_ok("a.b_c"));
        for bad in ["", "..", "a/b", "../x", "A", ".x", "a..b", "x%2f", &"a".repeat(122)] {
            assert!(!id_ok(bad), "{bad}");
        }
    }

    #[test]
    fn plans_reviews_and_asks_come_from_the_views_never_scenarios() {
        assert_eq!(from_view("plan", "/plan/share-session"), Some(("plan".into(), "share-session".into())));
        assert_eq!(from_view("plan", "/plan/share-session.review.html"), Some(("plan".into(), "share-session".into())));
        assert_eq!(from_view("review", "/review/share-session-inc1"), Some(("review".into(), "share-session-inc1".into())));
        assert_eq!(from_view("scenarios", "/scenarios/share-session"), None);
        assert_eq!(from_view("ask", "/ask/20261205-101010-ab12"), Some(("ask".into(), "20261205-101010-ab12".into())));
        assert_eq!(from_view("ask", "/ask/../x"), None);
        assert_eq!(from_view("plan", "/plan/../x"), None);
    }

    #[test]
    fn scrub_cuts_the_hosts_paths_session_ids_and_tokens() {
        let page = "<code>__HOME__/.asdf/bin/node __HOME__/code/x/judge.mjs</code> \
            log: /private/tmp/claude-501/__SPELLED__-code-x/246d4ee5-6b1d-419a-929a-d4f2592c678e/scratchpad/run.log \
            ~/.claude/projects/__SPELLED__-code-x/246d4ee5-6b1d-419a-929a-d4f2592c678e.jsonl \
            <a href=\"http://127.0.0.1:7345/plan/x?token=abcdef123456\">plan</a> session_0183E982eTghRF8AoaH3gb6a \
            https://claude.ai/artifact/9b3c2a10-1111-4222-8333-444455556666 __HOME__c/other";
        // The home is put together here, so no home path sits in the source.
        let home = format!("/{}/a.b", "Users");
        let page = page.replace("__HOME__", &home).replace("__SPELLED__", &home.replace(['/', '.'], "-"));
        let s = scrub_with(&page, &[&home]);
        for bad in [format!("{home}/"), "claude-501".into(), "246d4ee5".into(), "abcdef123456".into(), "0183E982".into(), home.replace(['/', '.'], "-")] {
            assert!(!s.contains(&bad), "{bad} left in: {s}");
        }
        assert!(s.contains("~/.asdf/bin/node ~/code/x/judge.mjs"), "{s}");
        assert!(s.contains("log: <tmp> "), "{s}");
        assert!(s.contains("~/.claude/projects/~-code-x/<id>.jsonl"), "{s}");
        assert!(s.contains("token=…\"") && s.contains("session_…"), "{s}");
        assert!(s.contains("claude.ai/artifact/9b3c2a10-1111-4222-8333-444455556666"), "an artifact link keeps its id: {s}");
        assert!(s.contains("~/other"), "another user's folder is cut too: {s}");
        let s = scrub_with("root /home/dev/repo/x.rs and /var/folders/q1/T/scn-1/repo/plan.md and /tmp/scn/w and /private/etc but src/tmp/keep and https://x.dev/tmp/keep", &[]);
        assert_eq!(s, "root ~/repo/x.rs and <tmp> and <tmp> and <tmp> but src/tmp/keep and https://x.dev/tmp/keep");
        // The host's home inside its canonical temp path, as a test HOME is.
        let real = format!("/private/var/folders/q1/T/{}", "h");
        let short = &real["/private".len()..];
        let s = scrub_with(&format!("root {real}/world/shop and {short}/x then /opt/homebrew/bin/node and /usr/local/bin/cargo, </p>"), &[&real, short]);
        assert_eq!(s, "root ~/world/shop and ~/x then …/node and …/cargo, </p>");
        let s = scrub_with("cat /var/log/system.log /bin/sh /sbin/ping /usr/bin/env node", &[]);
        assert_eq!(s, "cat …/system.log …/sh …/ping …/env node");
        let s = scrub_in("log /tmp/claude-1/x scratch 246d4ee5-6b1d-419a-929a-d4f2592c678e;", &[], true);
        assert_eq!(s, "log &lt;tmp&gt; scratch &lt;id&gt;;", "in HTML the stand-ins are escaped");
        let unfinished = scenarios_page("x", &serde_json::json!({"scenarios": []}), &serde_json::json!({"last": {"at": "2026-12-05T10:00:00Z", "pass": false, "error": "stopped", "scores": []}}), &[]);
        assert!(unfinished.contains("did not finish") && !unfinished.contains("Last judged"), "{unfinished}");
        let odd = scenarios_page("x", &serde_json::json!({"scenarios": []}), &serde_json::json!({"lastFull": {"at": "t", "pass": true, "threshold": 0.85, "scores": [{"id": "s1", "score": 0.9}]}}), &[]);
        assert!(odd.contains("at 0.85"), "{odd}");
        // A checklist reads "n of m", its tone from pass and not the number,
        // and lists each check with met or missed in place of one expect.
        let ck = scenarios_page(
            "x",
            &serde_json::json!({"scenarios": [{"id": "s1", "title": "T", "body": "B", "checks": [
                {"id": "e1", "label": "row saved", "expect": "one row <only>"}, {"id": "e2", "label": "retried", "expect": "a retry"}, {"id": "e3", "label": "logged", "expect": "a log line"}]}]}),
            &serde_json::json!({"last": {"at": "t", "pass": false, "threshold": 0.5, "scores": [{"id": "s1", "score": 0.67, "met": 2, "of": 3, "pass": false,
                "checks": [{"id": "e1", "met": true}, {"id": "e2", "met": false}, {"id": "e3", "met": true}]}]}}),
            &[],
        );
        assert!(ck.contains("<b class=\"st bad\">2 of 3</b>"), "{ck}");
        assert!(ck.contains("<b>retried</b> <b class=\"st bad\">missed</b> <span>a retry</span>") && ck.contains("one row &lt;only&gt;"), "{ck}");
        assert!(!ck.contains("<span>Expect</span>"), "{ck}");
        let code = "o.key=Object.keys(t);var session_manager=1;monkey=bananas;a.token=tokenize(x)";
        assert_eq!(scrub_with(code, &[]), code, "a chart's own code is left alone");
        assert_eq!(scrub_with("x?a=1&amp;key=abcdef123 y", &[]), "x?a=1&amp;key=… y");
        assert_eq!(scrub_with("run --token=ghp_A1b2C3d4E5 and API_KEY=sk-12345678 then secret=hunter22a var key=Object", &[]), "run --token=… and API_KEY=… then secret=… var key=Object");
        assert_eq!(scrub_with("café — plain", &[&home]), "café — plain");
    }

    #[test]
    fn an_empty_folder_override_means_the_default_as_in_the_plugins() {
        let d = || PathBuf::from("/default");
        assert_eq!(dir_or(None, d), PathBuf::from("/default"));
        assert_eq!(dir_or(Some("".into()), d), PathBuf::from("/default"));
        assert_eq!(dir_or(Some("/x".into()), d), PathBuf::from("/x"));
    }

    #[test]
    fn the_pr_card_escapes_and_links_only_to_github() {
        let c = PrCard { n: "328".into(), url: "https://github.com/o/r/pull/328".into(), state: "open".into(), ci: "fail".into(), review: "approved".into(), branch: "dev/<b>\"x\"".into() };
        let h = pr_card(&c);
        assert!(h.contains("#328") && h.contains("failing") && h.contains("approved") && h.contains("Open on GitHub"));
        assert!(h.contains("dev/&lt;b&gt;&quot;x&quot;") && !h.contains("<b>"), "the branch is escaped");
        let other = pr_card(&PrCard { url: "javascript:alert(1)".into(), ..c.clone() });
        assert!(!other.contains("href"), "only a github.com link");
        let none = pr_card(&PrCard::default());
        assert!(none.contains("No pull request yet") && none.contains("no checks reported"));
        assert_ne!(stamp_of(&h), stamp_of(&other));
    }
}
