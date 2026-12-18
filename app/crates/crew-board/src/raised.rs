//! Raised findings: the ones a plan's agent was unsure of and put to the
//! person (lookout raise, ADR 0145), counted per plan for the Dock card's
//! chip. lookout's review record (reviews/<id>.json) is the source: a raised
//! finding carries `raised: {why, at}`, and stays raised until the person
//! resolves or dismisses it. A reopen after the raise makes it a fresh
//! finding again (lookout/lib/findings.mjs liveRaise), so it no longer
//! counts here either.
//!
//! The board builds often, so each file is parsed only when its mtime or
//! size moves; the folder itself is listed every build (one readdir).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde_json::{json, Map, Value};

use crate::review::reviews_dir;

/// The chip's colour: amber, the "needs you" role.
pub const AMBER: &str = "#F5A524";

type Key = (SystemTime, u64);
static CACHE: Mutex<Option<HashMap<PathBuf, (Key, Option<(String, usize)>)>>> = Mutex::new(None);

/// A review's plan and how many raised findings it holds open, or None for a
/// review with no plan or none raised.
pub fn of_review(v: &Value) -> Option<(String, usize)> {
    let plan = v.get("source").and_then(|s| s.get("plan")).and_then(Value::as_str).unwrap_or("");
    if plan.is_empty() {
        return None;
    }
    let n = v.get("findings").and_then(Value::as_array).into_iter().flatten().filter(|f| live_raise(f)).count();
    (n > 0).then(|| (plan.to_string(), n))
}

fn live_raise(f: &Value) -> bool {
    let status = f.get("status").and_then(Value::as_str).unwrap_or("open");
    if status == "resolved" || status == "dismissed" {
        return false;
    }
    let Some(at) = f.get("raised").and_then(|r| r.get("at")).and_then(Value::as_str) else { return false };
    // Both are JavaScript toISOString() times (lookout writes every status),
    // one fixed width in UTC, so they order as strings.
    match f.get("statusAt").and_then(Value::as_str) {
        Some(s) if !s.is_empty() => s <= at,
        _ => true,
    }
}

/// Raised findings per plan slug, across every review in `dir`.
pub fn counts_in(dir: &Path) -> HashMap<String, usize> {
    let mut guard = CACHE.lock().unwrap_or_else(|p| p.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    let mut seen: HashMap<PathBuf, (Key, Option<(String, usize)>)> = HashMap::new();
    let mut out: HashMap<String, usize> = HashMap::new();
    let Ok(rd) = std::fs::read_dir(dir) else {
        cache.clear();
        return out;
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Ok(md) = e.metadata() else { continue };
        if !md.is_file() {
            continue;
        }
        let key = (md.modified().unwrap_or(SystemTime::UNIX_EPOCH), md.len());
        let hit = match cache.remove(&p) {
            Some((k, v)) if k == key => v,
            _ => std::fs::read_to_string(&p).ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| of_review(&v)),
        };
        if let Some((plan, n)) = &hit {
            *out.entry(plan.clone()).or_insert(0) += n;
        }
        seen.insert(p, (key, hit));
    }
    // Files gone since the last build drop out with the swap.
    *cache = seen;
    out
}

/// Raised findings per plan slug, in lookout's reviews folder.
pub fn counts() -> HashMap<String, usize> {
    counts_in(&reviews_dir())
}

/// The mark: "⚑ N raised", amber, a status signal with no action. In the
/// app the board draws cards bare and drops every actionable signal
/// (crew/board/render.js, env.app), but it still draws status signals in the
/// card's footer. The plan's working page lists each raised finding with
/// why (its Raised section), on every board; in the app the Wake does too.
pub fn chip(n: usize) -> Value {
    let mut e = Map::new();
    e.insert("t".into(), json!(format!("⚑ {n} raised")));
    e.insert("c".into(), json!(AMBER));
    e.insert("h".into(), json!(format!(
        "{n} finding{} the agent was unsure of and raised for you: the plan's page lists {} with why",
        if n == 1 { "" } else { "s" }, if n == 1 { "it" } else { "them" })));
    Value::Object(e)
}

/// Adds the chip to each row whose plan has raised findings, after its other
/// signals. A row's tier, sort and needs are left alone: the chip is a
/// pointer, and the person reads it at their next check-in.
pub fn mark(rows: &mut [Value], counts: &HashMap<String, usize>) {
    if counts.is_empty() {
        return;
    }
    for r in rows.iter_mut() {
        let slug = r.get("slug").and_then(Value::as_str).unwrap_or("").to_string();
        let Some(&n) = counts.get(&slug).filter(|n| **n > 0) else { continue };
        let Some(obj) = r.as_object_mut() else { continue };
        let sigs = obj.entry("signals").or_insert_with(|| json!([]));
        if let Some(a) = sigs.as_array_mut() {
            a.retain(|s| !s.get("t").and_then(Value::as_str).is_some_and(|t| t.starts_with("⚑ ") && t.ends_with(" raised")));
            a.push(chip(n));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("crew-board-raised-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn review(plan: &str, findings: Value) -> String {
        json!({"id": "r", "source": {"plan": plan}, "findings": findings}).to_string()
    }

    #[test]
    fn counts_open_raised_findings_per_plan() {
        let d = tmp("counts");
        let at = "2026-12-18T12:00:00.000Z";
        std::fs::write(d.join("p-inc1.json"), review("p", json!([
            {"id": "f1", "status": "open", "raised": {"why": "w", "at": at}},
            {"id": "f2", "status": "addressed", "statusAt": "2026-12-18T11:00:00.000Z", "raised": {"why": "w", "at": at}},
            {"id": "f3", "status": "resolved", "raised": {"why": "w", "at": at}},
            {"id": "f4", "status": "open"},
            // Reopened after the raise: a fresh finding, not raised.
            {"id": "f5", "status": "open", "statusAt": "2026-12-18T13:00:00.000Z", "raised": {"why": "w", "at": at}},
        ]))).unwrap();
        std::fs::write(d.join("p-inc2.json"), review("p", json!([{"id": "f1", "raised": {"why": "w", "at": at}}]))).unwrap();
        std::fs::write(d.join("solo.json"), review("", json!([{"id": "f1", "raised": {"why": "w", "at": at}}]))).unwrap();
        std::fs::write(d.join("q-inc1.html"), "<html>").unwrap();
        let c = counts_in(&d);
        assert_eq!(c.get("p"), Some(&3), "{c:?}");
        assert_eq!(c.len(), 1, "a standalone review counts for no plan: {c:?}");
        // A close clears it on the next build.
        std::fs::write(d.join("p-inc2.json"), review("p", json!([{"id": "f1", "status": "dismissed", "raised": {"why": "w", "at": at}}]))).unwrap();
        std::fs::remove_file(d.join("p-inc1.json")).unwrap();
        assert!(counts_in(&d).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn mark_adds_one_amber_plan_chip_and_keeps_the_rest() {
        let mut rows = vec![
            json!({"slug": "p", "tier": "working", "signals": [{"t": "plan →", "c": "#A78BFA", "h": "h", "a": "plan"}]}),
            json!({"slug": "q", "tier": "idle", "signals": []}),
        ];
        let mut c = HashMap::new();
        c.insert("p".to_string(), 2usize);
        mark(&mut rows, &c);
        mark(&mut rows, &c);
        let s = rows[0]["signals"].as_array().unwrap();
        assert_eq!(s.len(), 2, "one chip, however often it is marked: {s:?}");
        assert_eq!(s[1]["t"], "⚑ 2 raised");
        assert_eq!(s[1]["c"], AMBER);
        assert!(s[1].get("a").is_none(), "a status signal: the app's bare cards still draw it");
        assert_eq!(rows[0]["tier"], "working", "the tier is left alone");
        assert!(rows[1]["signals"].as_array().unwrap().is_empty());
    }
}
