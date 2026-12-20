//! A voyage's living page (plan voyage-living-page): the documents the
//! app keeps in the page's database, and what moved between two syncs.
//!
//! The page (voyage_page.html) is published once and reads its database
//! live. A sync writes only the documents whose hash moved: meta/page (the
//! title, the owner's progress strip and the counts), meta/activity (the
//! last 20 things that moved, written here in code, never by Claude), and
//! rows/<id>, one a decision, settled decision, review, page, plan or quiz
//! question. Claude writes one field, meta/page's summary, and only when
//! something meaningful moved.
//!
//! Nothing from the sealed folder goes but each plan's count of passing
//! scenarios. Proof is a link: to where pr-proof-detail recorded it landed
//! (<plans>/<slug>.proof-landed.json), else to the PR's Proof heading.
//!
//! `gather` reads the machine; everything after it is pure, so the tests
//! need no store.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

/// The living page as it is published: static, reading its database live.
pub const PAGE: &str = include_str!("voyage_page.html");

/// The shape a page reads; the page refuses a newer one it does not know.
pub const SHAPE: i64 = 1;
/// The most activity lines the page keeps.
pub const ACTIVITY_MAX: usize = 20;
/// The most quiz questions a plan shows.
const QUIZ_MAX: usize = 8;

/// One document of the page: where it lives and what it holds.
#[derive(Clone, Debug, PartialEq)]
pub struct Doc {
    pub collection: String,
    pub id: String,
    pub data: Value,
}

impl Doc {
    /// Its path in the database, as voyage_docs keeps it: "rows/plan-x".
    pub fn path(&self) -> String {
        format!("{}/{}", self.collection, self.id)
    }

    /// A hash of what it holds, the build time left out, so a sync with
    /// nothing new finds every hash where it was.
    pub fn hash(&self) -> String {
        let mut d = self.data.clone();
        if let Value::Object(o) = &mut d {
            o.remove("at");
        }
        fnv(&d.to_string())
    }
}

fn fnv(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// What a voyage's page is built from, read by `gather`.
#[derive(Clone, Debug, Default)]
pub struct Input {
    /// The voyage as voyage_show answers it: its items, plans with their
    /// scenarios' counts and charts with their card.
    pub voyage: Value,
    /// deep-plan status rows, by slug.
    pub plans: HashMap<String, Value>,
    /// Chart cards (crew_board::wake::chart_card), by chart folder.
    pub charts: HashMap<String, Value>,
    /// Lookout review records, by review id.
    pub reviews: HashMap<String, Value>,
    /// Each plan's PRs (crew_core::prs::list of its worktree), by slug.
    pub prs: HashMap<String, Vec<Value>>,
    /// Each plan's quiz.txt, by slug.
    pub quizzes: HashMap<String, String>,
    /// Each plan's proof-landed.json, by slug.
    pub landed: HashMap<String, Value>,
    /// When the page was built (ISO), shown as "synced".
    pub at: String,
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// A link the page may follow: https only.
fn https(u: &str) -> Option<String> {
    u.starts_with("https://").then(|| u.to_string())
}

/// An id a document can have: lower-case letters, digits and dashes, short.
pub fn doc_id(kind: &str, key: &str) -> String {
    let mut out = String::from(kind);
    out.push('-');
    let mut dash = false;
    for c in key.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let t = out.trim_end_matches('-');
    t.chars().take(100).collect()
}

/// GitHub's id for a heading's text: lower case, punctuation dropped,
/// spaces as dashes, behind its user-content- prefix.
pub fn heading_anchor(text: &str) -> String {
    let slug: String = text
        .to_lowercase()
        .chars()
        .filter_map(|c| if c == ' ' { Some('-') } else if c.is_alphanumeric() || c == '-' || c == '_' { Some(c) } else { None })
        .collect();
    format!("user-content-{slug}")
}

/// A plan's quiz.txt as questions: (id, prompt, options). The file holds
/// no answers.
pub fn parse_quiz(txt: &str) -> Vec<(String, String, Vec<String>)> {
    let mut out: Vec<(String, String, Vec<String>)> = Vec::new();
    for line in txt.lines() {
        let t = line.trim_start();
        if let Some(rest) = t.strip_prefix('Q').filter(|_| !line.starts_with(' ')) {
            // "Q1. [q1] prompt"
            let Some((_, after)) = rest.split_once(". [") else { continue };
            let Some((id, prompt)) = after.split_once("] ") else { continue };
            out.push((id.to_string(), prompt.trim().to_string(), Vec::new()));
        } else if line.starts_with("   ") && t.len() > 3 && t.as_bytes()[1] == b')' && t.as_bytes()[0].is_ascii_lowercase() {
            if let Some(q) = out.last_mut() {
                q.2.push(t[3..].trim().to_string());
            }
        }
    }
    out.retain(|q| !q.2.is_empty());
    out
}

/// A plan's proof links: each destination its landing record marks ok, by
/// kind, else its newest PR's Proof heading, else that PR.
fn proof_links(title: &str, landed: Option<&Value>, prs: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for d in landed.and_then(|l| l["destinations"].as_array()).into_iter().flatten() {
        if d["ok"] != Value::Bool(true) {
            continue;
        }
        if let Some(u) = https(s(d, "url")) {
            let kind = match s(d, "kind") {
                "pr" => "PR",
                "shortcut" => "Shortcut",
                "jira" => "Jira",
                "notion" => "Notion",
                _ => "proof",
            };
            out.push(json!({"label": kind, "url": u}));
        }
    }
    if out.is_empty() {
        if let Some(pr) = prs.first() {
            if let Some(u) = https(s(pr, "url")) {
                let heading = if title.is_empty() { "Proof".to_string() } else { format!("Proof: {title}") };
                out.push(json!({"label": "PR", "url": format!("{u}#{}", heading_anchor(&heading))}));
            }
        }
    }
    out
}

fn pr_brief(pr: &Value) -> Value {
    json!({
        "number": pr["number"].as_u64().unwrap_or(0),
        "title": s(pr, "title"),
        "state": s(pr, "state").to_lowercase(),
        "url": https(s(pr, "url")),
    })
}

/// Every document of the page, meta/page first, then rows in page order.
/// meta/activity is built apart (`activity_doc`), from what moved.
pub fn docs(input: &Input) -> Vec<Doc> {
    let v = &input.voyage;
    let items: Vec<&Value> = v["items"].as_array().into_iter().flatten().filter(|i| i["removed_at"].is_null()).collect();
    let of = |k: &str| items.iter().copied().filter(|i| s(i, "kind") == k).collect::<Vec<_>>();
    let title_of = |i: &Value| if s(i, "title").is_empty() { s(i, "locator").to_string() } else { s(i, "title").to_string() };
    let mut rows: Vec<Doc> = Vec::new();
    let mut order = 0i64;
    let mut push = |rows: &mut Vec<Doc>, kind: &str, key: &str, mut data: Value| {
        order += 1;
        let id = doc_id(kind, key);
        if let Value::Object(o) = &mut data {
            o.insert("kind".into(), json!(kind));
            o.insert("order".into(), json!(order));
            o.insert("id".into(), json!(id));
        }
        // Two items that clean to one id: the later is numbered.
        let mut id2 = id.clone();
        let mut n = 2;
        while rows.iter().any(|r| r.id == id2) {
            id2 = format!("{id}-{n}");
            n += 1;
        }
        if id2 != id {
            data["id"] = json!(id2);
        }
        rows.push(Doc { collection: "rows".into(), id: id2, data });
    };

    // Decide and Settled: each chart, open or picked.
    let (mut open, mut settled) = (0, 0);
    for c in of("chart") {
        let path = s(c, "path");
        let card = input.charts.get(path);
        let chosen = card.map(|k| k["chosen"]["label"].as_str().unwrap_or("").to_string())
            .filter(|l| !l.is_empty())
            .or_else(|| c["chart"]["chosen"].as_str().map(str::to_string).filter(|l| !l.is_empty()));
        let decision = card.map(|k| s(k, "decision")).filter(|d| !d.is_empty()).unwrap_or(s(&c["chart"], "decision")).to_string();
        let url = card.and_then(|k| https(s(k, "published")));
        if let Some(picked) = chosen {
            settled += 1;
            push(&mut rows, "settled", &format!("chart {}", s(c, "locator")), json!({"title": title_of(c), "picked": picked, "decision": decision, "url": url}));
        } else {
            open += 1;
            let options: Vec<String> = card
                .and_then(|k| k["latest"]["panes"].as_array())
                .into_iter()
                .flatten()
                .filter(|p| matches!(s(p, "role"), "option" | ""))
                .map(|p| if s(p, "label").is_empty() { s(p, "key").to_string() } else { s(p, "label").to_string() })
                .collect();
            push(&mut rows, "decision", &format!("chart {}", s(c, "locator")), json!({
                "title": title_of(c),
                "purpose": card.map(|k| s(k, "purpose")).unwrap_or(""),
                "options": options,
                "threads": card.and_then(|k| k["open"].as_u64()).unwrap_or(0),
                "url": url,
            }));
        }
    }

    // Review: lookout reviews with their PR, and claude.ai pages to read.
    let mut waiting = 0;
    for r in of("review") {
        let rec = input.reviews.get(s(r, "locator"));
        let findings = rec.and_then(|x| x["findings"].as_array()).cloned().unwrap_or_default();
        let open_f = findings.iter().filter(|f| !matches!(s(f, "status"), "resolved" | "dismissed")).count();
        let gh = rec.map(|x| &x["github"]).filter(|g| g.is_object());
        let pr = gh.map(|g| json!({"number": g["pr"].as_u64().unwrap_or(0), "state": s(g, "state").to_lowercase(), "url": https(s(g, "url"))}));
        let merged = pr.as_ref().is_some_and(|p| p["state"] == "merged" || p["state"] == "closed");
        if !merged {
            waiting += 1;
        }
        let title = rec.map(|x| s(x, "title").to_string()).filter(|t| !t.is_empty()).unwrap_or_else(|| title_of(r));
        push(&mut rows, "review", &format!("review {}", s(r, "locator")), json!({
            "title": title, "open": open_f, "files": rec.and_then(|x| x["files"].as_array()).map_or(0, Vec::len), "pr": pr,
        }));
    }
    for a in of("artifact") {
        if let Some(u) = https(s(a, "url")).filter(|u| u.starts_with("https://claude.ai/")) {
            waiting += 1;
            push(&mut rows, "page", &format!("page {}", s(a, "locator")), json!({"title": title_of(a), "url": u}));
        }
    }

    // Plans: progress, scenarios passing, PRs and proof; their quiz.
    let mut strip = Vec::new();
    let (mut prs_open, mut prs_merged) = (Vec::new(), Vec::new());
    let mut questions = 0;
    for p in of("plan") {
        let slug = s(p, "locator").to_string();
        let st = input.plans.get(&slug);
        let title = st.map(|x| s(x, "title").to_string()).filter(|t| !t.is_empty()).unwrap_or_else(|| title_of(p));
        let phase = st.map(|x| s(x, "phase").to_string()).unwrap_or_default();
        let (done, total) = st.map_or((0, 0), |x| (x["progress"]["done"].as_u64().unwrap_or(0), x["progress"]["total"].as_u64().unwrap_or(0)));
        let next = st
            .and_then(|x| x["progress"]["next"].as_u64())
            .and_then(|n| st.and_then(|x| x["increments"].as_array()).and_then(|a| a.iter().find(|i| i["n"].as_u64() == Some(n))).map(|i| s(i, "title").to_string()))
            .unwrap_or_default();
        let scenarios = p["scenarios"]["items"].as_array().map(|a| json!({"pass": a.iter().filter(|x| x["pass"] == Value::Bool(true)).count(), "total": a.len()}));
        let prs = input.prs.get(&slug).cloned().unwrap_or_default();
        for pr in &prs {
            let n = pr["number"].as_u64().unwrap_or(0);
            match s(pr, "state").to_lowercase().as_str() {
                "merged" => prs_merged.push(n),
                "open" | "draft" => prs_open.push(n),
                _ => {}
            }
        }
        let proof = proof_links(&title, input.landed.get(&slug), &prs);
        strip.push(json!({"title": title, "done": done, "total": total, "phase": phase}));
        push(&mut rows, "plan", &format!("plan {slug}"), json!({
            "title": title, "slug": slug, "phase": phase, "done": done, "total": total, "next": next,
            "scenarios": scenarios, "prs": prs.iter().take(5).map(pr_brief).collect::<Vec<_>>(), "proof": proof,
        }));
        if matches!(phase.as_str(), "done" | "closed") {
            continue;
        }
        let qs = input.quizzes.get(&slug).map(|t| parse_quiz(t)).unwrap_or_default();
        let n = qs.len().min(QUIZ_MAX);
        for (k, (qid, prompt, options)) in qs.into_iter().take(QUIZ_MAX).enumerate() {
            questions += 1;
            push(&mut rows, "quiz", &format!("quiz {slug} {qid}"), json!({
                "plan": title, "n": k + 1, "of": n, "prompt": prompt, "options": options,
            }));
        }
    }
    prs_open.sort_unstable();
    prs_open.dedup();
    prs_merged.sort_unstable();
    prs_merged.dedup();

    let page = Doc {
        collection: "meta".into(),
        id: "page".into(),
        data: json!({
            "shape": SHAPE,
            "title": s(v, "title"),
            "about": s(v, "about"),
            "strip": {"plans": strip, "prs": {"open": prs_open, "merged": prs_merged}},
            "counts": {"decide": open, "settled": settled, "review": waiting, "check": questions},
            "at": input.at,
        }),
    };
    let mut out = vec![page];
    out.extend(rows);
    out
}

/// The activity document: the newest ACTIVITY_MAX lines, newest first.
pub fn activity_doc(lines: &[(String, String)]) -> Doc {
    let items: Vec<Value> = lines.iter().take(ACTIVITY_MAX).map(|(at, text)| json!({"at": at, "text": text})).collect();
    Doc { collection: "meta".into(), id: "activity".into(), data: json!({"shape": SHAPE, "items": items}) }
}

/// What moved between the documents the page holds and the ones built now.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Change {
    /// Documents to write (new or changed) and paths to delete.
    pub write: Vec<Doc>,
    pub delete: Vec<String>,
    /// A row's state moved: the summary is worth rewriting.
    pub meaningful: bool,
    /// An increment finished or a decision was picked: sync now.
    pub now: bool,
    /// What moved, as activity lines, in code's words.
    pub lines: Vec<String>,
}

/// The fields of a row that are its state: a change there is meaningful.
fn state_of(d: &Value) -> Value {
    match s(d, "kind") {
        "plan" => json!([d["phase"], d["done"], d["total"], d["scenarios"], d["prs"].as_array().map(|a| a.iter().map(|p| (p["number"].clone(), p["state"].clone())).collect::<Vec<_>>())]),
        "decision" | "settled" => json!([d["kind"], d["picked"]]),
        "review" => json!([d["open"], d["pr"]["state"]]),
        _ => Value::Null,
    }
}

/// Compare the page's documents (`had`, path to its last data, from the
/// hub folder's record of the last sync) with `now`'s, by hash.
pub fn compare(had: &BTreeMap<String, Value>, hashes: &HashMap<String, String>, now: &[Doc]) -> Change {
    let mut c = Change::default();
    let built: HashMap<String, &Doc> = now.iter().map(|d| (d.path(), d)).collect();
    let title = |d: &Value| s(d, "title").to_string();
    // A chart's two rows (decision, then settled) share the chart's key.
    let key = |p: &str| p.replacen("rows/settled-", "rows/~-", 1).replacen("rows/decision-", "rows/~-", 1);
    let had_by_key: HashMap<String, &Value> = had.iter().map(|(p, d)| (key(p), d)).collect();
    for d in now {
        let p = d.path();
        if hashes.get(&p) != Some(&d.hash()) {
            c.write.push(d.clone());
        }
        if d.collection != "rows" {
            continue;
        }
        let before = had.get(&p).or_else(|| had_by_key.get(&key(&p)).copied());
        let kind = s(&d.data, "kind");
        match before {
            None if kind == "plan" || kind == "decision" || kind == "review" || kind == "settled" => {
                c.meaningful = true;
                c.lines.push(match kind {
                    "plan" => format!("New plan: {}", title(&d.data)),
                    "review" => format!("New review: {}", title(&d.data)),
                    _ => format!("New decision: {}", title(&d.data)),
                });
                if kind == "settled" {
                    c.now = true;
                }
            }
            None => {}
            Some(b) => {
                if state_of(b) == state_of(&d.data) {
                    continue;
                }
                c.meaningful = true;
                match kind {
                    "plan" => {
                        let (was, is) = (b["done"].as_u64().unwrap_or(0), d.data["done"].as_u64().unwrap_or(0));
                        if is > was {
                            c.now = true;
                            c.lines.push(format!("{}: {is} of {} increments done", title(&d.data), d.data["total"]));
                        } else if b["phase"] != d.data["phase"] {
                            c.lines.push(format!("{}: {}", title(&d.data), s(&d.data, "phase")));
                        }
                        let merged = |x: &Value| x["prs"].as_array().into_iter().flatten().filter(|p| p["state"] == "merged").map(|p| p["number"].as_u64().unwrap_or(0)).collect::<Vec<_>>();
                        for n in merged(&d.data).into_iter().filter(|n| !merged(b).contains(n)) {
                            c.lines.push(format!("#{n} merged"));
                        }
                    }
                    "settled" if s(b, "kind") == "decision" || b["picked"] != d.data["picked"] => {
                        c.now = true;
                        c.lines.push(format!("{} picked: {}", title(&d.data), s(&d.data, "picked")));
                    }
                    "decision" => c.lines.push(format!("{} reopened", title(&d.data))),
                    "review" => {
                        if d.data["pr"]["state"] != b["pr"]["state"] && !s(&d.data["pr"], "state").is_empty() {
                            c.lines.push(format!("{}: PR {}", title(&d.data), s(&d.data["pr"], "state")));
                        } else if d.data["open"].as_u64() == Some(0) {
                            c.lines.push(format!("{}: every finding closed", title(&d.data)));
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    for p in had.keys().chain(hashes.keys()) {
        if p.starts_with("rows/") && !built.contains_key(p) && !c.delete.contains(p) {
            c.delete.push(p.clone());
            if let Some(b) = had.get(p) {
                let gone_kind = s(b, "kind");
                let moved = matches!(gone_kind, "decision" | "settled") && built.contains_key(&key(p).replacen("rows/~-", if gone_kind == "decision" { "rows/settled-" } else { "rows/decision-" }, 1));
                if !moved && matches!(gone_kind, "plan" | "decision" | "review" | "settled") {
                    c.meaningful = true;
                    c.lines.push(format!("Removed: {}", title(b)));
                }
            }
        }
    }
    c.delete.sort();
    c
}

/// The plans folder deep-plan writes quiz.txt and proof-landed.json into.
pub fn plans_dir() -> PathBuf {
    crate::share::pages::plans_dir()
}

/// Read what a voyage's page is built from. `v` is the voyage as
/// voyage_show answers it; `plans` deep-plan status rows (crew's kept
/// answer). Missing files leave their part out.
pub fn gather(v: &Value, plans: &[Value], at: &str) -> Input {
    let mut input = Input { voyage: v.clone(), at: at.to_string(), ..Default::default() };
    let dir = plans_dir();
    let read = |p: &Path| std::fs::read_to_string(p).ok();
    for it in v["items"].as_array().into_iter().flatten().filter(|i| i["removed_at"].is_null()) {
        let loc = s(it, "locator").to_string();
        match s(it, "kind") {
            "plan" if crew_board::plans::slug_ok(&loc) => {
                if let Some(row) = plans.iter().find(|r| s(r, "slug") == loc) {
                    input.plans.insert(loc.clone(), row.clone());
                }
                let root = crew_board::plans::plan_root(&loc).unwrap_or_else(|| s(it, "ws").to_string());
                if !root.is_empty() {
                    input.prs.insert(loc.clone(), crew_core::prs::list(&root));
                }
                if let Some(t) = read(&dir.join(format!("{loc}.quiz.txt"))) {
                    input.quizzes.insert(loc.clone(), t);
                }
                if let Some(l) = read(&dir.join(format!("{loc}.proof-landed.json"))).and_then(|t| serde_json::from_str(&t).ok()) {
                    input.landed.insert(loc.clone(), l);
                }
            }
            "chart" => {
                let path = s(it, "path").to_string();
                if !path.is_empty() && it["gone"] != Value::Bool(true) {
                    if let Some(c) = crew_board::wake::chart_card(&path) {
                        input.charts.insert(path, c);
                    }
                }
            }
            "review" => {
                if let Some(p) = crew_board::review::review_path(&loc, ".json") {
                    if let Some(r) = read(&p).and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
                        // Only what a row shows: the rest of a record holds code.
                        let keep: Map<String, Value> = ["title", "findings", "github", "files"]
                            .iter()
                            .filter_map(|k| r.get(*k).map(|x| (k.to_string(), x.clone())))
                            .collect();
                        input.reviews.insert(loc, Value::Object(keep));
                    }
                }
            }
            _ => {}
        }
    }
    input
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> Input {
        let voyage = json!({"slug": "chat-search", "title": "Chat search", "about": "Find anything in a chat", "items": [
            {"kind": "chart", "locator": "room/layout", "path": "/c/room/layout", "title": "Search layout"},
            {"kind": "chart", "locator": "room/bar", "path": "/c/room/bar", "title": "Bar position"},
            {"kind": "review", "locator": "chat-search-inc2", "title": "inc 2"},
            {"kind": "artifact", "locator": "https://claude.ai/artifact/a1", "url": "https://claude.ai/artifact/a1", "title": "Search brief"},
            {"kind": "artifact", "locator": "file:///tmp/x.html", "url": "file:///tmp/x.html", "title": "Local only"},
            {"kind": "plan", "locator": "chat-search", "title": "chat-search",
             "scenarios": {"items": [{"id": "s1", "pass": true}, {"id": "s2", "pass": false, "reason": "SEALED REASON"}]}},
            {"kind": "plan", "locator": "gone-plan", "removed_at": "2026-12-01", "title": "Removed"},
        ]});
        let mut i = Input { voyage, at: "2026-12-20T10:00:00Z".into(), ..Default::default() };
        i.charts.insert("/c/room/layout".into(), json!({"purpose": "Pick the layout", "chosen": null, "open": 2, "published": "javascript:alert(1)",
            "latest": {"n": 2, "panes": [{"key": "a", "label": "Docked bar", "role": "option"}, {"key": "b", "label": "Overlay", "role": "option"}, {"key": "n", "label": "Notes", "role": "context"}]}}));
        i.charts.insert("/c/room/bar".into(), json!({"chosen": {"label": "Top"}, "decision": "Top, under the title"}));
        i.reviews.insert("chat-search-inc2".into(), json!({"title": "chat-search · increment 2", "files": [1, 2, 3],
            "findings": [{"status": "open"}, {"status": "resolved"}, {"status": "dismissed"}],
            "github": {"pr": 421, "state": "OPEN", "url": "https://github.com/o/r/pull/421"}}));
        i.plans.insert("chat-search".into(), json!({"slug": "chat-search", "title": "Add chat search", "phase": "implementing",
            "progress": {"done": 2, "total": 4, "next": 3}, "increments": [{"n": 3, "title": "Waypoints"}]}));
        i.prs.insert("chat-search".into(), vec![json!({"number": 421, "state": "open", "title": "Chat search", "url": "https://github.com/o/r/pull/421"}),
            json!({"number": 400, "state": "merged", "url": "https://github.com/o/r/pull/400"})]);
        i.quizzes.insert("chat-search".into(), "Alignment check — Add chat search\nplan: chat-search\n\nQ1. [q1] Where does the bar dock?\n   a) top\n   b) bottom\n\nQ2. [q2] What does Esc do?\n   a) closes\n   b) nothing\n\nAnswer every question, then run:\n\n  deep-plan grade chat-search q1=<letter>\n".into());
        i
    }

    #[test]
    fn a_voyage_becomes_its_page_documents() {
        let d = docs(&input());
        let page = &d[0];
        assert_eq!(page.path(), "meta/page");
        assert_eq!(page.data["counts"], json!({"decide": 1, "settled": 1, "review": 2, "check": 2}));
        assert_eq!(page.data["strip"]["prs"], json!({"open": [421], "merged": [400]}));
        let row = |id: &str| d.iter().find(|x| x.id == id).unwrap_or_else(|| panic!("{id} in {:?}", d.iter().map(|x| x.id.clone()).collect::<Vec<_>>()));
        let open = row("decision-chart-room-layout");
        assert_eq!(open.data["options"], json!(["Docked bar", "Overlay"]), "options, not context panes");
        assert_eq!(open.data["url"], Value::Null, "only https links");
        assert_eq!(row("settled-chart-room-bar").data["picked"], "Top");
        assert_eq!(row("review-review-chat-search-inc2").data["open"], 1);
        assert_eq!(row("review-review-chat-search-inc2").data["pr"]["state"], "open");
        assert!(row("page-page-https-claude-ai-artifact-a1").data["url"].as_str().unwrap().starts_with("https://claude.ai/"));
        assert!(!d.iter().any(|x| x.data["title"] == "Local only"), "a page off claude.ai is not linked");
        let plan = row("plan-plan-chat-search");
        assert_eq!((plan.data["done"].as_u64(), plan.data["total"].as_u64()), (Some(2), Some(4)));
        assert_eq!(plan.data["next"], "Waypoints");
        assert_eq!(plan.data["scenarios"], json!({"pass": 1, "total": 2}));
        assert_eq!(plan.data["proof"][0]["url"], "https://github.com/o/r/pull/421#user-content-proof-add-chat-search");
        assert_eq!(row("quiz-quiz-chat-search-q2").data["options"], json!(["closes", "nothing"]));
        assert!(!d.iter().any(|x| x.data.to_string().contains("SEALED REASON")), "no sealed text leaves");
        assert!(!d.iter().any(|x| x.data["title"] == "Removed"));
        let orders: Vec<i64> = d[1..].iter().map(|x| x.data["order"].as_i64().unwrap()).collect();
        assert!(orders.windows(2).all(|w| w[0] < w[1]));
    }

    #[test]
    fn proof_links_follow_where_proof_landed() {
        let mut i = input();
        i.landed.insert("chat-search".into(), json!({"slug": "chat-search", "destinations": [
            {"kind": "pr", "ok": true, "url": "https://github.com/o/r/pull/421"},
            {"kind": "jira", "ok": true, "url": "https://acme.atlassian.net/browse/SM-1"},
            {"kind": "notion", "ok": false, "url": "https://notion.so/x", "error": "403"},
            {"kind": "command", "ok": true, "url": "file:///tmp/x"}]}));
        let d = docs(&i);
        let plan = d.iter().find(|x| x.id == "plan-plan-chat-search").unwrap();
        assert_eq!(plan.data["proof"], json!([{"label": "PR", "url": "https://github.com/o/r/pull/421"}, {"label": "Jira", "url": "https://acme.atlassian.net/browse/SM-1"}]));
        i.landed.clear();
        i.prs.clear();
        let d = docs(&i);
        assert_eq!(d.iter().find(|x| x.id == "plan-plan-chat-search").unwrap().data["proof"], json!([]), "no PR, no record: no link");
    }

    #[test]
    fn hashes_ignore_the_build_time() {
        let a = docs(&input());
        let mut i = input();
        i.at = "2026-12-21T00:00:00Z".into();
        let b = docs(&i);
        assert_eq!(a[0].hash(), b[0].hash());
        assert_ne!(a[0].data, b[0].data);
    }

    fn sent(d: &[Doc]) -> (BTreeMap<String, Value>, HashMap<String, String>) {
        (d.iter().map(|x| (x.path(), x.data.clone())).collect(), d.iter().map(|x| (x.path(), x.hash())).collect())
    }

    #[test]
    fn what_moved_decides_the_sync_and_the_summary() {
        let first = docs(&input());
        let c = compare(&BTreeMap::new(), &HashMap::new(), &first);
        assert_eq!(c.write.len(), first.len(), "a first sync writes every document");
        assert!(c.meaningful);
        let (had, hashes) = sent(&first);
        assert_eq!(compare(&had, &hashes, &first), Change::default(), "nothing moved, nothing to do");

        // A CI time moving is not a state: rows go, no summary, no rush.
        let mut i = input();
        i.prs.get_mut("chat-search").unwrap()[0]["title"] = json!("Chat search (rebased)");
        let c = compare(&had, &hashes, &docs(&i));
        assert!(!c.write.is_empty() && !c.meaningful && !c.now);

        // An increment done: now, meaningful, and said.
        let mut i = input();
        i.plans.get_mut("chat-search").unwrap()["progress"]["done"] = json!(3);
        let c = compare(&had, &hashes, &docs(&i));
        assert!(c.meaningful && c.now);
        assert_eq!(c.lines, vec!["Add chat search: 3 of 4 increments done"]);

        // A pick: the decision row goes, a settled row comes, now.
        let mut i = input();
        i.charts.get_mut("/c/room/layout").unwrap()["chosen"] = json!({"label": "Overlay"});
        let c = compare(&had, &hashes, &docs(&i));
        assert!(c.now && c.meaningful);
        assert_eq!(c.lines, vec!["Search layout picked: Overlay"]);
        assert_eq!(c.delete, vec!["rows/decision-chart-room-layout"]);

        // A merge shows; a removed item is deleted and said.
        let mut i = input();
        i.prs.get_mut("chat-search").unwrap()[0]["state"] = json!("merged");
        i.voyage["items"].as_array_mut().unwrap().retain(|x| x["kind"] != "review");
        let c = compare(&had, &hashes, &docs(&i));
        assert!(c.lines.contains(&"#421 merged".to_string()), "{:?}", c.lines);
        assert!(c.lines.contains(&"Removed: chat-search · increment 2".to_string()), "{:?}", c.lines);
        assert!(c.delete.contains(&"rows/review-review-chat-search-inc2".to_string()));
        assert!(!c.now);
    }

    #[test]
    fn quiz_text_parses_without_answers() {
        let q = parse_quiz(&input().quizzes["chat-search"]);
        assert_eq!(q, vec![
            ("q1".into(), "Where does the bar dock?".into(), vec!["top".into(), "bottom".into()]),
            ("q2".into(), "What does Esc do?".into(), vec!["closes".into(), "nothing".into()]),
        ]);
        assert!(parse_quiz("This plan carries no quiz.").is_empty());
    }

    #[test]
    fn ids_and_anchors() {
        assert_eq!(doc_id("plan", "Chat Search!! v2"), "plan-chat-search-v2");
        assert!(doc_id("x", &"a".repeat(300)).len() <= 100);
        assert_eq!(heading_anchor("Proof: Add Voyages: group what sessions made"), "user-content-proof-add-voyages-group-what-sessions-made");
        assert_eq!(activity_doc(&vec![("t".into(), "x".into()); 30]).data["items"].as_array().unwrap().len(), ACTIVITY_MAX);
        assert!(PAGE.starts_with("<!DOCTYPE html>") && PAGE.contains("var SHAPE = 1;") && SHAPE == 1, "the page reads the shape the app writes");
    }
}
