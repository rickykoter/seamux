//! The shared workspace's plan and review pages, for guests to read (ADR:
//! pages read from disk, never proxied). Each page is the file the plugin
//! wrote: a plan's working.html (or its review.html before the grade) under
//! deep-plan's PLANS_DIR, a lookout review's <id>.html under REVIEWS_DIR.
//! The plugins' servers inject a write token when they serve these, so
//! they are never asked: the file alone carries no token, and with no boot
//! a review page is a static snapshot and a plan page has no buttons that
//! work. A stamp (mtime and length) tells the guest page when to reload.
//!
//! Only the pages the app lists for the shared workspace are served
//! (`PageList`, from the views frame), and only to an admitted guest.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::Serialize;

/// A page a guest may read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PageRef {
    /// "plan" or "review".
    pub kind: String,
    /// The plan's slug or the review's id.
    pub id: String,
    pub label: String,
    /// Where it stands, as the Dock says it ("working inc 2/5", "3 open").
    pub state: String,
}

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

/// A views-frame page path to a guest page: /plan/<slug> or
/// /plan/<slug>.review.html is a plan, /review/<id> a review; anything else
/// (scenarios, asks) is never shown to guests.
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
    fn only_plans_and_reviews_come_from_the_views() {
        assert_eq!(from_view("plan", "/plan/share-session"), Some(("plan".into(), "share-session".into())));
        assert_eq!(from_view("plan", "/plan/share-session.review.html"), Some(("plan".into(), "share-session".into())));
        assert_eq!(from_view("review", "/review/share-session-inc1"), Some(("review".into(), "share-session-inc1".into())));
        assert_eq!(from_view("scenarios", "/scenarios/share-session"), None);
        assert_eq!(from_view("ask", "/ask/abc"), None);
        assert_eq!(from_view("plan", "/plan/../x"), None);
    }
}
