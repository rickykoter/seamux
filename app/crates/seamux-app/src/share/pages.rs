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
    std::env::var_os("DEEP_PLAN_PLANS_DIR").map(PathBuf::from).unwrap_or_else(|| crew_core::py::home().join(".claude/plans"))
}

/// lookout's REVIEWS_DIR (lookout/lib/store.mjs), the env override first.
pub fn reviews_dir() -> PathBuf {
    std::env::var_os("LOOKOUT_REVIEWS_DIR").map(PathBuf::from).unwrap_or_else(|| plans_dir().join("reviews"))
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
