//! The ranking: who needs you, in five tiers (crew/board/crew-board rank()).
//!
//!   attend   blocked on a human      a question, or a plan gate nobody opened
//!   wilt     broken                  failing CI, conflicts, a blocked increment
//!   running  mid-turn                working; informative, not urgent
//!   done     finished, needs closing merged and unreclaimed
//!   quiet    everything else         ranked last, rendered recessed
//!
//! Rows are built key by key in the Python's order, because `state --json`
//! prints them and a probe compares the bytes.

use serde_json::{json, Map, Value};

use crew_core::{costs, families, pyjson};

use crate::judgments;
use crate::pyval::{get, py_float, py_str, truthy};
use crate::state;

/// What each chip label does, so a signal offering the same verb is dropped.
fn chip_action(c: &str) -> Option<&'static str> {
    Some(match c {
        "jump" => "jump",
        "diff" => "diff",
        "pr" => "pr",
        "checks" => "checks",
        "prs" => "prs",
        "plan" | "take the check" => "plan",
        "reclaim" => "reclaim",
        "close plan" => "close plan",
        "code" => "code",
        _ => return None,
    })
}

/// Drop signals that would repeat a chip, or the meta line.
pub fn dedupe(chips: &[String], sigs: Vec<Value>, has_plan: bool) -> Vec<Value> {
    let mut taken: Vec<(String, Option<String>)> = Vec::new();
    for c in chips {
        if let Some(a) = chip_action(c) {
            taken.push((a.into(), None));
        } else if let Some(n) = c.strip_prefix("go ").or_else(|| c.strip_prefix(PARENT_GOES)) {
            taken.push(("go".into(), Some(n.trim().to_string())));
        }
    }
    sigs.into_iter()
        .filter(|e| {
            if let Some(a) = e.get("a").and_then(Value::as_str).filter(|a| !a.is_empty()) {
                let x = e.get("x").map(py_str);
                if taken.iter().any(|(ta, tx)| ta == a && (tx.is_none() || *tx == x)) {
                    return false;
                }
            }
            !(has_plan && e["t"].as_str().unwrap_or("").starts_with('◈'))
        })
        .collect()
}

/// Take `chip` off every row's chips: a verb this backend cannot carry out.
pub fn drop_chip(rows: &mut [Value], chip: &str) {
    for r in rows {
        if let Some(c) = r.get_mut("chips").and_then(Value::as_array_mut) {
            c.retain(|x| x.as_str() != Some(chip));
        }
    }
}

/// The value half of a `key:value` description token, or "".
pub fn token_value(desc: &str, key: &str) -> String {
    let pre = format!("{key}:");
    desc.split_whitespace()
        .find(|t| t.starts_with(&pre))
        .map(|t| t.split_once(':').map(|(_, v)| v.to_string()).unwrap_or_default())
        .unwrap_or_default()
}

fn has(desc: &str, token: &str) -> bool {
    desc.contains(token)
}

fn jira(state: &str) -> Option<(&'static str, &'static str, &'static str)> {
    Some(match state {
        "blocked" => ("⊘ blocked", "#F97066", "Jira: Blocked"),
        "in-review" => ("⊙ in review", "#F5A524", "Jira: In Review"),
        "in-progress" => ("⊙ in progress", "#60A5FA", "Jira: In Progress"),
        "ready" => ("⊙ ready", "#859289", "Jira: Ready for Development"),
        "done" => ("⊙ done", "#4ADE80", "Jira: Done"),
        _ => return None,
    })
}

/// A bead's chip: icon, colour and the status in words, for each of bd's
/// seven statuses.
fn bead(status: &str) -> Option<(&'static str, &'static str, &'static str)> {
    Some(match status {
        "open" => ("○", "#859289", "open"),
        "in_progress" => ("◐", "#60A5FA", "in progress"),
        "blocked" => ("⊘", "#F97066", "blocked"),
        "deferred" => ("◌", "#8E8E93", "deferred"),
        "closed" => ("●", "#4ADE80", "closed"),
        "pinned" => ("◆", "#A78BFA", "pinned"),
        "hooked" => ("↪", "#F5A524", "hooked"),
        _ => return None,
    })
}

/// `bead:<id>:<status>` split at its last colon.
fn bead_token(d: &str) -> Option<(String, String)> {
    let v = token_value(d, "bead");
    let (id, st) = v.rsplit_once(':')?;
    (!id.is_empty()).then(|| (id.to_string(), st.to_string()))
}

/// [{t,c,h,a?,x?}] for one workspace's description tokens, in reading order.
/// `beads_on` is integrations.json's beads block: off, no bead chip.
pub fn signals(d: &str, has_pr: bool, jira_link: Option<&str>, beads_on: bool) -> Vec<Value> {
    let mut out = Vec::new();
    let mut sig = |t: &str, c: &str, h: &str, a: Option<&str>, x: Option<&str>| {
        let mut e = Map::new();
        e.insert("t".into(), json!(t));
        e.insert("c".into(), json!(c));
        e.insert("h".into(), json!(h));
        if let Some(a) = a.filter(|a| !a.is_empty()) {
            e.insert("a".into(), json!(a));
            if let Some(x) = x {
                e.insert("x".into(), json!(x));
            }
        }
        out.push(Value::Object(e));
    };
    if has_pr {
        if has(d, "ci:fail") {
            sig("✗ CI", "#F97066", "Open the failing checks in your default browser", Some("checks"), None);
        } else if has(d, "ci:run") {
            sig("● CI", "#F5A524", "Open the running checks in your default browser", Some("checks"), None);
        } else if has(d, "ci:pass") {
            sig("✓ CI", "#4ADE80", "Open the passing checks in your default browser", Some("checks"), None);
        }
    }
    if has(d, "review:approved") {
        sig("✓ approved", "#4ADE80", "A reviewer approved this PR", None, None);
    }
    if has(d, "review:changes") {
        sig("↻ changes", "#F97066", "A reviewer asked for changes", None, None);
    }
    if has(d, "pr:conflict") {
        sig("⚠ conflicts", "#F97066", "This branch conflicts with its base", None, None);
    }
    if has(d, "pr:draft") {
        sig("draft", "#859289", "The PR is still a draft", None, None);
    }
    if has(d, "stack:blocked") {
        sig("⇣ parent open", "#F5A524", "Stacked on a branch that has not merged yet", None, None);
    }
    if has(d, "stack:ready") {
        sig("⇣ stacked", "#859289", "Stacked on a branch that has already merged", None, None);
    }
    if let Some(j) = jira(&token_value(d, "jira")) {
        match jira_link {
            Some(key) => {
                let icon = j.0.split(' ').next().unwrap_or("");
                sig(&format!("{icon} {key}"), j.1, &format!("{} — open {key} in Jira", j.2), Some("jira"), Some(key));
            }
            None => sig(j.0, j.1, j.2, None, None),
        }
    }
    if let Some((id, (icon, c, words))) = bead_token(d).filter(|_| beads_on).and_then(|(id, st)| bead(&st).map(|b| (id, b))) {
        sig(&format!("{icon} {id}"), c, &format!("Beads: {id} is {words}"), None, None);
    }
    if has(d, "sandbox:running") {
        sig("▣ sandbox", "#60A5FA", "Running in a Docker sandbox — click to stop it", Some("sandbox-down"), None);
    }
    if has(d, "sandbox:stopped") {
        sig("▢ sandbox", "#8E8E93", "Sandbox is stopped — click to start it", Some("sandbox-up"), None);
    }
    let inc = token_value(d, "planinc");
    if !inc.is_empty() {
        let c = if has(d, "plan:gate") { "#F5A524" } else { "#A78BFA" };
        sig(&format!("◈ {inc}"), c, "Increments done in this plan", None, None);
    }
    let nxt = token_value(d, "plannext");
    if !nxt.is_empty() {
        sig(&format!("go {nxt}"), "#F5A524",
            &format!("Authorize increment {nxt} — until you do, nothing in this worktree can be edited"),
            Some("go"), Some(&nxt));
    }
    if !token_value(d, "planpath").is_empty() {
        sig("plan →", "#A78BFA", "Open this plan's live page", Some("plan"), None);
    }
    out
}

/// The row's place in a deep-plan family, from status --json's `family`.
pub fn fam_fields(plan: Option<&Value>) -> Vec<(String, Value)> {
    let f = plan.map(|p| get(p, "family")).filter(|f| truthy(f));
    match f {
        Some(f) if truthy(get(f, "parent")) => vec![
            ("family".into(), f["parent"].clone()),
            ("famrole".into(), f.get("role").cloned().unwrap_or(json!(""))),
            ("famgo".into(), f.get("go").cloned().unwrap_or(json!(""))),
        ],
        _ => Vec::new(),
    }
}

/// A delegated child's go chip (see crew-board's PARENT_GOES): a person can
/// still press it, and intent.js reads the number off the label.
pub const PARENT_GOES: &str = "parent goes \u{00b7} inc ";

fn family_of(plan: Option<&Value>) -> Option<&Value> {
    plan.map(|p| get(p, "family")).filter(|f| truthy(f))
}

fn parent_goes(plan: Option<&Value>) -> bool {
    family_of(plan).is_some_and(|f| get(f, "go") == "parent")
}

/// The gate-shut row's go chip: `go N`, or `parent goes · inc N` when the
/// family's parent owns this plan's go.
pub fn go_chip(plan: Option<&Value>, n: &str) -> String {
    if parent_goes(plan) { format!("{PARENT_GOES}{n}") } else { format!("go {n}") }
}

/// The gate-shut row's sentence; `why` is None on the plans-only path.
pub fn go_said(plan: Option<&Value>, title: &str, why: Option<&str>) -> String {
    match family_of(plan) {
        Some(f) if get(f, "go") == "parent" => format!(
            "{{{{{title}}}}} waits on its go from the parent, {}. You can still give it.",
            get_s(f, "parent", "?")),
        _ => match why {
            Some(w) => format!("{{{{{title}}}}} needs your go-ahead. {w}"),
            None => format!("{{{{{title}}}}} needs your go-ahead."),
        },
    }
}

/// A parent row's written holds, one meta bit each: `held <child>: <reason>`.
pub fn hold_bits(plan: Option<&Value>) -> Vec<String> {
    let Some(f) = family_of(plan).filter(|f| get(f, "role") == "parent") else { return Vec::new() };
    let mut out: Vec<(String, String)> = get(f, "holds").as_object()
        .map(|m| m.iter().map(|(k, v)| (k.clone(), py_str(v))).collect())
        .unwrap_or_default();
    out.sort();
    out.into_iter().map(|(k, r)| format!("held {k}: {r}")).collect()
}

/// Every increment's checks as status --json lists them: (n, check).
fn check_rows(plan: &Value) -> Vec<(&Value, &Value)> {
    get(plan, "increments").as_array().map(|incs| incs.iter()
        .flat_map(|i| get(i, "checks").as_array().map(|cs| cs.iter().map(|c| (get(i, "n"), c)).collect::<Vec<_>>()).unwrap_or_default())
        .collect()).unwrap_or_default()
}

/// The first check whose claim waits on a person (crew-board's asking_check):
/// parked at needs-value, or running with its question open.
pub fn asking_check(plan: Option<&Value>) -> Option<Value> {
    let plan = plan.filter(|p| truthy(p))?;
    if get(plan, "phase") == "done" {
        return None;
    }
    check_rows(plan).into_iter().find_map(|(n, c)| {
        let st = get(c, "status").as_str().unwrap_or("");
        let ask = get(c, "ask");
        ((st == "needs-value" || st == "running") && truthy(ask)).then(|| json!({
            "n": n.clone(), "id": c.get("id").cloned().unwrap_or(json!("?")),
            "question": ask.get("question").cloned().unwrap_or(json!("")),
            "name": ask.get("name").cloned().unwrap_or(json!("")),
        }))
    })
}

/// The last frame of a failed browser check, as the intent server serves it.
pub fn check_thumb(plan: Option<&Value>, f: &Value) -> String {
    let Some(plan) = plan else { return String::new() };
    for (n, c) in check_rows(plan) {
        if py_str(n) == py_str(get(f, "n")) && get(c, "id") == get(f, "id") {
            let ev = get(c, "evidence");
            let (dir, latest) = (py_str(get(ev, "dir")), py_str(get(ev, "latest")));
            if truthy(get(ev, "dir")) && truthy(get(ev, "latest")) {
                return format!("/plan-evidence/{}/{dir}/{latest}", py_str(get(plan, "slug")));
            }
        }
    }
    String::new()
}

/// The question a needs-value card says.
fn ask_said(a: &Value) -> String {
    let q = py_str(get(a, "question"));
    format!("{{{{Increment {}'s check `{}` asks: {}}}}}", py_str(get(a, "n")), py_str(get(a, "id")),
            if q.is_empty() { "a value".to_string() } else { q })
}

/// The first outstanding check whose verdict is fail or lost.
pub fn failed_check(plan: Option<&Value>) -> Option<&Value> {
    let plan = plan.filter(|p| truthy(p))?;
    if get(plan, "phase") == "done" {
        return None;
    }
    get(plan, "checksOutstanding").as_array()?.iter().find(|c| {
        matches!(c.get("status").and_then(Value::as_str), Some("fail") | Some("lost"))
    })
}

/// The plan's review check still waiting on its reviewer (deep-plan status
/// says `reviewing`): no failure, the verdict is not in yet.
pub fn reviewing_check(plan: Option<&Value>) -> Option<&Value> {
    let plan = plan.filter(|p| truthy(p))?;
    if get(plan, "phase") == "done" {
        return None;
    }
    get(plan, "checksOutstanding").as_array()?.iter().find(|c| c.get("status").and_then(Value::as_str) == Some("reviewing"))
}

/// `d.get(k, default)` printed with %s.
fn get_s(d: &Value, k: &str, default: &str) -> String {
    d.get(k).map(py_str).unwrap_or_else(|| default.to_string())
}

/// `"%d" % x` for a JSON number (Python truncates a float).
fn pct_d(v: &Value) -> String {
    match v {
        Value::Number(n) => n.as_i64().map(|i| i.to_string())
            .unwrap_or_else(|| (n.as_f64().unwrap_or(0.0).trunc() as i64).to_string()),
        Value::Bool(b) => (*b as i64).to_string(),
        other => py_str(other),
    }
}

fn progress(plan: &Value) -> &Value {
    get(plan, "progress")
}

/// done/total as a float, or None when total is 0.
fn frac(plan: Option<&Value>) -> Value {
    let Some(p) = plan else { return Value::Null };
    let total = py_float(get(progress(p), "total")).unwrap_or(0.0);
    if total == 0.0 {
        return Value::Null;
    }
    pyjson::float(py_float(get(progress(p), "done")).unwrap_or(0.0) / total)
}

fn incs(plan: &Value) -> String {
    format!("{}/{} increments", pct_d(get(progress(plan), "done")), pct_d(get(progress(plan), "total")))
}

/// Python's `\b([A-Z][A-Z0-9]+-\d+)\b`, first match.
pub fn jira_key(s: &str) -> Option<String> {
    let c: Vec<char> = s.chars().collect();
    let word = |ch: char| ch.is_alphanumeric() || ch == '_';
    for i in 0..c.len() {
        if !c[i].is_ascii_uppercase() || (i > 0 && word(c[i - 1])) {
            continue;
        }
        let mut j = i + 1;
        while j < c.len() && (c[j].is_ascii_uppercase() || c[j].is_ascii_digit()) {
            j += 1;
        }
        if j == i + 1 || j >= c.len() || c[j] != '-' {
            continue;
        }
        let mut k = j + 1;
        while k < c.len() && c[k].is_ascii_digit() {
            k += 1;
        }
        if k == j + 1 || (k < c.len() && word(c[k])) {
            continue;
        }
        return Some(c[i..k].iter().collect());
    }
    None
}

fn none_blank(v: &Value) -> Value {
    match v.as_str() {
        Some("") | Some("none") => json!(""),
        _ => v.clone(),
    }
}

fn is_none_str(v: &Value) -> bool {
    matches!(v.as_str(), Some("") | Some("none"))
}

struct Ctx {
    /// Per workspace (upper-cased id), its quietest working pane past the
    /// silent threshold: silent (maybe hung), or inside one long tool.
    silent: std::collections::HashMap<String, Quiet>,
    /// Per workspace (upper-cased id), the background sub-agents and
    /// workflows its panes' sessions still run.
    background: std::collections::HashMap<String, Vec<crew_core::status::Background>>,
    /// Per workspace (upper-cased id), the commands bash-guard holds in its
    /// panes for the person (crew_core::held), newest first.
    held: std::collections::HashMap<String, Vec<crew_core::held::Held>>,
    /// Per workspace (upper-cased id), its worktree's latest landing (plan
    /// landing), as crew_core::landing::for_worktree reads it.
    landings: std::collections::HashMap<String, crew_core::landing::View>,
    cost_map: Map<String, Value>,
    jmap: Map<String, Value>,
    /// Every pane file, read once for the whole ranking.
    panes: Vec<crew_core::status::Pane>,
    stuck_t: f64,
    ghi_on: bool,
    beads_on: bool,
    jira_site: String,
    now: i64,
}

impl Ctx {
    fn cost(&self, cwd: &Value) -> (Value, Value) {
        let e = cwd.as_str().and_then(|c| self.cost_map.get(c)).filter(|e| truthy(e));
        let today = e.map(|e| get(e, "today")).filter(|v| truthy(v)).cloned().unwrap_or(json!(0));
        let unpriced = e.map(|e| get(e, "unpricedToday")).filter(|v| truthy(v)).cloned().unwrap_or(json!([]));
        (today, unpriced)
    }

    fn issue_fields(&self, w: &Value) -> Vec<(String, Value)> {
        if !self.ghi_on {
            return Vec::new();
        }
        let n = token_value(get(w, "desc").as_str().unwrap_or(""), "issue");
        if n.is_empty() || !n.chars().all(|c| c.is_ascii_digit()) {
            return Vec::new();
        }
        let cwd = get(w, "cwd").as_str().unwrap_or("");
        let slug = if cwd.is_empty() { String::new() } else { state::remote_slug(cwd) };
        vec![
            ("issue".into(), json!(format!("#{n}"))),
            ("issue_url".into(), json!(if slug.is_empty() { String::new() } else {
                format!("https://github.com/{slug}/issues/{n}") })),
        ]
    }

    fn jira_link(&self, w: &Value) -> Option<String> {
        if self.jira_site.is_empty() {
            return None;
        }
        jira_key(get(w, "title").as_str().unwrap_or(""))
            .or_else(|| jira_key(&get(w, "branch").as_str().unwrap_or("").to_uppercase()))
    }
}

fn integrations() -> Value {
    std::fs::read_to_string(crew_core::workspaces::integrations())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}

/// The plan a workspace works on: the one rooted at its directory, else (a
/// session sitting in a subfolder of the plan's worktree, like `gems/core`) the
/// deepest plan root above it, unless a workspace of its own sits in that root.
fn plan_for<'a>(plans: &'a Map<String, Value>, cwd: &str, all_cwds: &[String]) -> Option<&'a Value> {
    if let Some(p) = plans.get(cwd) {
        return Some(p);
    }
    plans
        .iter()
        .filter(|(root, _)| {
            let r = root.trim_end_matches('/');
            !r.is_empty() && cwd.starts_with(&format!("{r}/")) && !all_cwds.iter().any(|c| c.trim_end_matches('/') == r)
        })
        .max_by_key(|(root, _)| root.len())
        .map(|(_, p)| p)
}

use crew_core::status::Quiet;

/// Each workspace's quietest working pane (crew_core::status::quiet), keyed
/// by the upper-cased workspace id: a silent pane outranks one inside a long
/// tool, and the longer of two of a kind wins.
pub fn quiet_by_ws(panes: &[crew_core::status::Pane], now_ms: u64, threshold_ms: u64,
                   activity: &dyn Fn(&crew_core::status::Pane) -> (u64, u64)) -> std::collections::HashMap<String, Quiet> {
    let rank = |q: &Quiet| match q { Quiet::Silent(a) => (1, *a), Quiet::InTool(a) => (0, *a) };
    let mut out: std::collections::HashMap<String, Quiet> = std::collections::HashMap::new();
    for (p, q) in crew_core::status::quiet(panes, now_ms, threshold_ms, activity) {
        let k = p.ws.to_ascii_uppercase();
        if out.get(&k).is_none_or(|have| rank(&q) > rank(have)) {
            out.insert(k, q);
        }
    }
    out
}

/// Each workspace's background tasks (crew_core::status::Pane::background),
/// across its working panes, keyed by the upper-cased workspace id.
pub fn background_by_ws(panes: &[crew_core::status::Pane]) -> std::collections::HashMap<String, Vec<crew_core::status::Background>> {
    let mut out: std::collections::HashMap<String, Vec<crew_core::status::Background>> = std::collections::HashMap::new();
    for p in panes.iter().filter(|p| p.state == "working" && !p.background.is_empty()) {
        out.entry(p.ws.to_ascii_uppercase()).or_default().extend(p.background.iter().cloned());
    }
    out
}

/// Each workspace's held commands (crew_core::held), across its panes,
/// newest first, keyed by the upper-cased workspace id. A record whose pane
/// has moved on is dropped (and deleted) on the way. `dir` is the folder
/// bash-guard and the app's banner use (crew_core::home::xdg_cache, which
/// follows XDG_CACHE_HOME), so the card and the banner read the same record.
pub fn held_by_ws(dir: &std::path::Path, panes: &[crew_core::status::Pane]) -> std::collections::HashMap<String, Vec<crew_core::held::Held>> {
    let mut out: std::collections::HashMap<String, Vec<crew_core::held::Held>> = std::collections::HashMap::new();
    let (now, hist) = (crew_core::history::now_ms(), crew_core::history::dir());
    for p in panes {
        if let Some(mut h) = crew_core::held::for_pane(dir, p.key(), Some(p)) {
            h.old = crew_core::held::unanswered(&h, p, now, &hist);
            out.entry(p.ws.to_ascii_uppercase()).or_default().push(h);
        }
    }
    for v in out.values_mut() {
        v.sort_by_key(|h| std::cmp::Reverse(h.at));
    }
    out
}

/// Whether a said line is only the quiet default, which a landing may replace.
fn kind_was_quiet(said: &str) -> bool {
    said.is_empty() || said == "Mid-turn."
}

/// One thing that asks for the person, or is broken, on a workspace.
struct Reason {
    kind: &'static str,
    badge: &'static str,
    said: String,
    chips: Vec<String>,
}

impl Reason {
    /// As an "Also" line carries it: the header is the jump already.
    fn to_json(&self) -> Value {
        let chips: Vec<&String> = self.chips.iter().filter(|c| *c != "jump").collect();
        json!({"kind": self.kind, "badge": self.badge, "said": self.said, "chips": chips})
    }
}

/// bash-guard refused a command and holds it for you: run it, copy it or let
/// it go, from the card or the pane's banner.
fn held_reason(h: &crew_core::held::Held) -> Reason {
    let chips: &[&str] = if h.runnable() { &["run held", "copy held", "dismiss held"] } else { &["copy held", "dismiss held"] };
    Reason {
        kind: "attend",
        badge: "held",
        said: format!("bash-guard held a command: {{{{{}}}}}.", h.reason.replace("{{", "{ {").replace("}}", "} }")),
        chips: chips.iter().map(|c| c.to_string()).collect(),
    }
}

/// What a card says of a held command: the reason in its markup, the
/// command for its row, clipped (the pane's banner shows it whole), and what
/// the command would have done, when bash-guard measured it.
pub fn held_row(h: &crew_core::held::Held) -> Value {
    const CLIP: usize = 600;
    let clipped: String = h.command.chars().take(CLIP).collect();
    json!({"pane": h.pane, "at": h.at, "reason": h.reason, "kind": h.kind, "command": clipped,
           "clipped": h.command.chars().count() > CLIP, "lines": h.command.lines().count().max(1),
           "run": h.runnable(), "chat": h.chat(), "effect": h.effect.as_ref().map(|e| e.to_json())})
}

/// A working card's badge while background work runs: short, so it fits
/// the card's head. What is running is named in the said line.
fn background_badge(bg: &[crew_core::status::Background]) -> String {
    match bg {
        [one] if one.kind == "workflow" => "working · 1 run".into(),
        [_] => "working · 1 agent".into(),
        _ => format!("working · {} in background", bg.len()),
    }
}

/// A working card's said line while background work runs: what it is.
fn background_said(bg: &[crew_core::status::Background]) -> String {
    // Inside {{…}} markup a label's own braces would end the span early.
    let name = |b: &crew_core::status::Background| {
        let l: String = b.label.replace("{{", "{ {").replace("}}", "} }").chars().take(60).collect();
        if b.label.chars().count() > 60 { format!("{l}…") } else { l }
    };
    match bg {
        [one] if !one.label.is_empty() => format!("{{{{{}}}}} is still running in the background.", name(one)),
        [one] => format!("One background {} still running.", if one.kind == "workflow" { "run" } else { "task" }),
        [a, b] => format!("{{{{{}}}}} and {{{{{}}}}} are still running in the background.", name(a), name(b)),
        _ => format!("{} background tasks still running.", bg.len()),
    }
}

/// rank(): the tiered rows and the quiet ones, families grouped.
pub fn rank(wss: &[Value], plan_by_root: &Map<String, Value>, screens: bool) -> (Vec<Value>, Vec<Value>) {
    let dir = crate::state::state_dir();
    let panes = crew_core::status::all(&dir);
    let quiet = quiet_by_ws(&panes, (crew_core::py::now() * 1000.0) as u64,
                            crew_core::status::silent_threshold_ms(), &|p| crew_core::status::activity(&dir, p.key()));
    let home = crew_core::landing::home();
    let landings = wss.iter()
        .filter_map(|w| {
            let cwd = get(w, "cwd").as_str().filter(|c| !c.is_empty())?;
            Some((py_str(get(w, "id")).to_ascii_uppercase(), crew_core::landing::for_worktree(&home, cwd)?))
        })
        .collect();
    rank_with_landings(wss, plan_by_root, screens, quiet, background_by_ws(&panes), held_by_ws(&crew_core::home::xdg_cache(), &panes), landings)
}

/// rank() with the quiet panes and background tasks given, so a test needs
/// no state folder.
pub fn rank_with(wss: &[Value], plan_by_root: &Map<String, Value>, screens: bool,
                 silent: std::collections::HashMap<String, Quiet>,
                 background: std::collections::HashMap<String, Vec<crew_core::status::Background>>) -> (Vec<Value>, Vec<Value>) {
    rank_with_held(wss, plan_by_root, screens, silent, background, std::collections::HashMap::new())
}

/// rank_with, and the commands bash-guard holds (held_by_ws).
pub fn rank_with_held(wss: &[Value], plan_by_root: &Map<String, Value>, screens: bool,
                      silent: std::collections::HashMap<String, Quiet>,
                      background: std::collections::HashMap<String, Vec<crew_core::status::Background>>,
                      held: std::collections::HashMap<String, Vec<crew_core::held::Held>>) -> (Vec<Value>, Vec<Value>) {
    rank_with_landings(wss, plan_by_root, screens, silent, background, held, std::collections::HashMap::new())
}

/// rank_with_held, and each workspace's latest landing.
pub fn rank_with_landings(wss: &[Value], plan_by_root: &Map<String, Value>, screens: bool,
                          silent: std::collections::HashMap<String, Quiet>,
                          background: std::collections::HashMap<String, Vec<crew_core::status::Background>>,
                          held: std::collections::HashMap<String, Vec<crew_core::held::Held>>,
                          landings: std::collections::HashMap<String, crew_core::landing::View>) -> (Vec<Value>, Vec<Value>) {
    let cwds: Vec<String> = wss.iter()
        .filter(|w| truthy(get(w, "cwd")))
        .map(|w| py_str(get(w, "cwd")))
        .collect();
    let integ = integrations();
    let gh = get(&integ, "github_issues");
    let j = get(&integ, "jira");
    let ctx = Ctx {
        silent,
        background,
        held,
        landings,
        cost_map: costs::costs_for(&cwds),
        jmap: judgments::fresh_map(None, None),
        panes: crew_core::status::all(&crate::state::state_dir()),
        stuck_t: judgments::stuck_threshold(),
        ghi_on: truthy(get(gh, "enabled")),
        beads_on: truthy(get(get(&integ, "beads"), "enabled")),
        jira_site: if truthy(get(j, "enabled")) { crate::pyval::str_or_empty(get(j, "site")) } else { String::new() },
        now: crew_core::py::now() as i64,
    };

    let (mut rows, mut quiet): (Vec<Value>, Vec<Value>) = (Vec::new(), Vec::new());
    for w in wss {
        let d = get(w, "desc").as_str().unwrap_or("");
        let plan = get(w, "cwd").as_str().and_then(|c| plan_for(plan_by_root, c, &cwds)).filter(|p| truthy(p));
        let failed = failed_check(plan);
        let asking = asking_check(plan);
        let mut thumb = String::new();
        let running = truthy(get(w, "running"));
        let branch = get(w, "branch");
        let pr = get(w, "pr");
        // Every PR this worktree made (crew-sync's list): pills replace the
        // one PR chip once there are two live or any done.
        let prs = crew_core::prs::Summary::of(&get(w, "cwd").as_str().map(crew_core::prs::list).unwrap_or_default());
        // A branch PR the list does not know yet (opened since the last
        // read) keeps today's chip and CI signal until the list catches up.
        let branch_pr = py_str(pr).trim_start_matches('#').parse::<u64>().ok();
        let pills = prs.pills() && branch_pr.is_none_or(|n| prs.has(n));
        let mut kind: Option<&str> = None;
        let mut badge = "";
        let mut said = String::new();
        let mut chips: Vec<String> = Vec::new();
        let mut badge_text = String::new();
        let hush = ctx.silent.get(&py_str(get(w, "id")).to_ascii_uppercase()).cloned();
        let silent_ms = match hush { Some(Quiet::Silent(ms)) => Some(ms), _ => None };
        let in_tool_ms = match hush { Some(Quiet::InTool(ms)) => Some(ms), _ => None };
        let bg = ctx.background.get(&py_str(get(w, "id")).to_ascii_uppercase()).map(Vec::as_slice).unwrap_or(&[]);
        let mut meta_bits = Vec::new();
        if let Some(p) = plan {
            meta_bits.push(incs(p));
            meta_bits.extend(hold_bits(plan));
        }
        let phase = plan.map(|p| get(p, "phase").clone()).unwrap_or(Value::Null);
        let gate_allow = plan.map(|p| truthy(get(get(p, "gate"), "allow"))).unwrap_or(true);
        let blocked = plan.map(|p| get(progress(p), "blocked")).filter(|b| truthy(b));

        let stuck: Vec<&crew_core::status::Background> = bg.iter().filter(|b| !b.waiting.is_empty()).collect();
        let holds = ctx.held.get(&py_str(get(w, "id")).to_ascii_uppercase()).map(Vec::as_slice).unwrap_or(&[]);
        // One nobody answered asks for nobody now (crew_core::held::unanswered).
        let held = holds.iter().find(|h| !h.old);
        let old_held = holds.first().filter(|_| held.is_none());
        let land = ctx.landings.get(&py_str(get(w, "id")).to_ascii_uppercase());
        let land_needs = land.filter(|l| matches!(l.status, "awaiting" | "failed" | "stopped"));
        // Everything that asks for the person or is broken, most pressing
        // first: the card's state is the first, and the rest are named on its
        // "Also" lines, so a question never hides a failed landing.
        let mut reasons: Vec<Reason> = Vec::new();
        let mut because = |kind: &'static str, badge: &'static str, said: String, chips: &[&str]| {
            reasons.push(Reason { kind, badge, said, chips: chips.iter().map(|c| c.to_string()).collect() });
        };
        if has(d, "phase:waiting") {
            because("attend", "asked you", "Waiting on an answer.".into(), &["jump"]);
        }
        if let Some(h) = held {
            let r = held_reason(h);
            because(r.kind, r.badge, r.said, &r.chips.iter().map(String::as_str).collect::<Vec<_>>());
        }
        if !stuck.is_empty() {
            // A background agent stopped on a permission prompt: only you
            // can let it go on.
            let n: usize = stuck.iter().map(|b| b.waiting.len()).sum();
            because("attend", "agent needs you", match (stuck.as_slice(), n) {
                ([one], 1) => format!("{{{{{}}}}} is waiting on a permission prompt.", one.label.replace("{{", "{ {").replace("}}", "} }")),
                (_, n) => format!("{n} background agents are waiting on a permission prompt."),
            }, &["jump"]);
        }
        if let Some(l) = land_needs {
            // A merge's landing waits on the person, failed, or stopped:
            // approve or skip it, or retry it and read its log.
            let pr = if l.pr > 0 { format!("#{}", l.pr) } else { l.merge.chars().take(7).collect() };
            let at = |s: &str| s.replace("{{", "{ {").replace("}}", "} }");
            if l.status == "awaiting" {
                because("attend", "landing needs you",
                        format!("{pr}'s {{{{{}}}}} waits at {{{{{}}}}}: approve or skip it.", at(&l.recipe), at(&l.stage)),
                        &["approve land", "skip land", "land log"]);
            } else {
                let how = if l.status == "failed" { "failed" } else { "stopped" };
                because("attend", if l.status == "failed" { "landing failed" } else { "landing stopped" },
                        format!("{pr}'s {{{{{}}}}} {how} at {{{{{}}}}}.", at(&l.recipe), at(if l.stage.is_empty() { "its start" } else { &l.stage })),
                        &["retry land", "land log", "dismiss land"]);
            }
        }
        if let Some(p) = plan.filter(|_| phase == "review") {
            because("attend", "review", format!("{{{{Alignment check not taken.}}}} {} increments are locked behind it — \
nothing in this worktree can be edited until it passes.", pct_d(get(progress(p), "total"))), &["take the check", "plan"]);
        } else if let Some(p) = plan.filter(|_| !gate_allow) {
            let nxt = get(progress(p), "next");
            let nxt = if truthy(nxt) { nxt.clone() } else { json!({}) };
            because("attend", "gate shut",
                    go_said(plan, &get_s(&nxt, "title", "The next increment"), Some(&py_str(get(get(p, "gate"), "why")))),
                    &[&go_chip(plan, &get_s(&nxt, "n", "?")), "diff", "jump"]);
        }
        if let Some(a) = &asking {
            because("attend", "needs a value", format!("{} Pick it on the plan.", ask_said(a)), &["plan", "jump"]);
        }
        if has(d, "ci:fail") {
            because("wilt", "ci failed", if is_none_str(branch) { "Checks are red.".into() }
                    else { format!("Checks are red on `{}`.", py_str(branch)) }, &["checks", "diff", "jump"]);
        } else if !prs.failing.is_empty() {
            // A red draft or open PR that is not the branch's: name it.
            let nums: Vec<String> = prs.failing.iter().map(|n| format!("#{n}")).collect();
            because("wilt", "ci failed", format!("Checks are red on {}.", nums.join(", ")), &["prs", "jump"]);
        }
        if let Some(f) = failed.filter(|_| bg.is_empty()) {
            // While background agents run, a failed check waits on them: a
            // review with no reviewer yet, or a test an agent is fixing.
            let how = if get(f, "status") == "lost" { "lost its runner" } else { "failed" };
            because("wilt", "check failed", format!("{{{{Increment {}'s check `{}` {}.}}}} It cannot close until the check passes.",
                    py_str(get(f, "n")), py_str(get(f, "id")), how), &["plan", "jump"]);
        }
        if has(d, "pr:conflict") {
            because("wilt", "conflicts", "This branch conflicts with its base.".into(), &["diff", "jump"]);
        }
        if has(d, "review:changes") {
            because("wilt", "changes", "A reviewer asked for changes.".into(), &["pr", "jump"]);
        }
        if let Some(b) = blocked {
            let b = &b[0];
            because("wilt", "blocked", format!("{{{{{}}}}} is blocked: {}", get_s(b, "title", "An increment"),
                    get_s(b, "note", "no reason recorded")), &["jump"]);
        }
        let mut also = reasons.split_off(reasons.len().min(1));
        if let Some(r) = reasons.pop() {
            (kind, badge, said, chips) = (Some(r.kind), r.badge, r.said, r.chips);
            if let Some(f) = failed.filter(|_| badge == "check failed") {
                thumb = check_thumb(plan, f);
            }
        } else if judgments::stuck_for(w, &ctx.jmap, Some(ctx.stuck_t)) {
            (kind, badge) = (Some("wilt"), "stuck");
            said = "Last turn ended on an error the agent could not get past.".into();
            chips = vec!["jump".into(), "diff".into()];
        } else if let Some(ms) = silent_ms {
            // Working, but its hooks have gone quiet: below a question, above
            // the rows that are only running.
            let m = ms / 60_000;
            (kind, badge) = (Some("wilt"), "silent");
            badge_text = format!("silent {m}m");
            said = format!("Working, with no tool running and nothing for {m} minutes: the turn may be hung.");
            chips = vec!["jump".into(), "diff".into()];
        } else if running || has(d, "phase:working") {
            (kind, badge) = (Some("running"), "working");
            // A long test, script or subagent: busy, said so, never silent.
            // Background sub-agents or a workflow: said by name or count.
            if !bg.is_empty() {
                badge_text = background_badge(bg);
            } else if let Some(ms) = in_tool_ms {
                badge_text = format!("in a tool {}m", ms / 60_000);
            }
            // The plan's progress is its owner pane's work: when that pane's
            // own state file says it is not working, another Claude here is,
            // and the increment is not credited with it.
            let owner_idle = plan.is_some_and(|p| {
                let surf = get(get(p, "owner"), "surface").as_str().unwrap_or("");
                !surf.is_empty() && crew_core::status::read(&crate::state::state_dir(), surf).is_some_and(|pane| pane.state != "working")
            });
            let open = plan.filter(|_| !owner_idle).map(|p| get(progress(p), "open")).filter(|o| truthy(o)).and_then(Value::as_array);
            let waits = failed.filter(|_| !bg.is_empty()).map(|f| {
                let n = bg.len();
                format!("{{{{Increment {}'s check `{}`}}}} waits on {} background agent{}.",
                        py_str(get(f, "n")), py_str(get(f, "id")), n, if n == 1 { "" } else { "s" })
            });
            let waits = waits.or_else(|| reviewing_check(plan).map(|c| {
                format!("{{{{Increment {}'s check `{}`}}}} waits on its reviewer.", py_str(get(c, "n")), py_str(get(c, "id")))
            }));
            match open.and_then(|o| o.first()) {
                _ if waits.is_some() => said = waits.unwrap_or_default(),
                Some(o0) => said = format!("{{{{{}}}}} in progress.", py_str(&o0["title"])),
                None if !bg.is_empty() => said = background_said(bg),
                None => said = "Mid-turn.".into(),
            }
            chips = vec!["diff".into(), "jump".into()];
        } else if has(d, "gone:merged") {
            (kind, badge) = (Some("done"), "merged");
            said = "Merged. The worktree can be reclaimed.".into();
            chips = vec!["reclaim".into(), "jump".into()];
        } else if plan.is_some() && phase == "done" {
            (kind, badge) = (Some("done"), "plan done");
            said = "Every increment is done; the gate has retired.".into();
            chips = vec!["close plan".into()];
        }

        let mut live_badge: Option<String> = None;
        // A landing under way, or one that went live in the last hour, says
        // so on a card that has nothing more pressing to say.
        if let Some(l) = land.filter(|_| !matches!(kind, Some("attend") | Some("wilt"))) {
            let recent = l.ended > 0 && crew_core::history::now_ms().saturating_sub(l.ended) < 3_600_000;
            if l.status == "landing" {
                kind = Some("running");
                badge_text = if l.stage.is_empty() { "landing".into() } else { format!("landing · {}", l.stage) };
                if said.is_empty() || kind_was_quiet(&said) {
                    said = format!("Landing {}.", if l.pr > 0 { format!("#{}", l.pr) } else { l.merge.chars().take(7).collect() });
                }
                if chips.is_empty() {
                    chips = vec!["land log".into(), "jump".into()];
                }
            } else if l.status == "done" && recent && matches!(kind, None | Some("done")) {
                badge_text = if l.live { "live ✓".into() } else { "landed".into() };
                live_badge = Some(badge_text.clone());
            }
        }

        // An old hold on a row with nothing going on puts it in the board's
        // "unanswered" section; on any other it is one more "Also" line.
        let unanswered = old_held.is_some() && matches!(kind, None | Some("done"));
        if let Some(h) = old_held.filter(|_| !unanswered) {
            also.push(held_reason(h));
        }
        // When the wait began, where something records it: the oldest open
        // question, the hold, or the landing's end.
        let since = match badge {
            "asked you" => ctx.panes.iter()
                .filter(|p| p.state == "needs_input" && p.ws.eq_ignore_ascii_case(&py_str(get(w, "id"))))
                .map(|p| if p.since > 0 { p.since } else { p.at }).filter(|t| *t > 0).min(),
            "held" => held.map(|h| h.at_ms()),
            "landing failed" | "landing stopped" => land.map(|l| l.ended),
            _ if unanswered => old_held.map(|h| h.at_ms()),
            _ => None,
        }.filter(|t| *t > 0);

        let (cost, unpriced) = ctx.cost(get(w, "cwd"));
        let tail = |r: &mut Map<String, Value>, signals: Vec<Value>| {
            for (k, v) in ctx.issue_fields(w) {
                r.insert(k, v);
            }
            if let Some(h) = held.or(old_held) {
                r.insert("held".into(), held_row(h));
            }
            if unanswered {
                r.insert("unanswered".into(), json!(true));
                // Every pane's, so a dismiss lets all of them go.
                r.insert("holds".into(), holds.iter().map(|h| json!({"pane": h.pane, "at": h.at, "reason": h.reason})).collect());
            }
            if !also.is_empty() {
                r.insert("also".into(), also.iter().map(Reason::to_json).collect());
            }
            if let Some(t) = since {
                r.insert("since".into(), json!(t));
            }
            r.insert("branch".into(), none_blank(branch));
            r.insert("dirty".into(), json!(truthy(get(w, "dirty"))));
            r.insert("pr".into(), none_blank(pr));
            r.insert("pr_state".into(), w.get("pr_state").cloned().unwrap_or(json!("")));
            r.insert("color".into(), w.get("color").cloned().unwrap_or(json!("")));
            r.insert("selected".into(), json!(truthy(get(w, "selected"))));
            r.insert("signals".into(), Value::Array(signals));
            r.insert("ref".into(), w.get("ref").cloned().unwrap_or(json!("")));
            r.insert("cwd".into(), get(w, "cwd").clone());
            r.insert("pr_url".into(), w.get("pr_url").cloned().unwrap_or(json!("")));
            // The speaking session's task list (the app's tmux), for an open card.
            if let Some(t) = w.get("todo").filter(|t| t.as_array().is_some_and(|a| !a.is_empty())) {
                r.insert("todo".into(), t.clone());
            }
            if pills {
                r.insert("prs".into(), prs.to_json());
            }
            r.insert("slug".into(), plan.and_then(|p| p.get("slug")).cloned().unwrap_or(json!("")));
            // A failed browser check's last frame, for the card.
            if !thumb.is_empty() {
                r.insert("thumb".into(), json!(thumb));
            }
            for (k, v) in fam_fields(plan) {
                r.insert(k, v);
            }
        };

        let Some(kind) = kind else {
            let qbadge = if let Some(b) = live_badge.as_deref() { b }
                else if plan.is_some() { "plan idle" }
                else if !is_none_str(pr) { "pr open" }
                else if truthy(get(w, "dirty")) { "uncommitted" }
                else { "idle" };
            let mut qmeta = plan.map(incs).into_iter().collect::<Vec<_>>();
            qmeta.extend(hold_bits(plan));
            let mut qchips = vec!["jump".to_string()];
            if truthy(get(w, "dirty")) {
                qchips.push("diff".into());
            }
            if !is_none_str(pr) {
                qchips.push("pr".into());
            }
            if !running {
                qchips.push("archive".into());
            }
            if let Some(h) = old_held.filter(|_| unanswered) {
                qchips.extend(held_reason(h).chips);
            }
            qchips.push("wake".into());
            let mut r = Map::new();
            r.insert("id".into(), get(w, "id").clone());
            r.insert("name".into(), get(w, "title").clone());
            r.insert("kind".into(), json!("quiet"));
            r.insert("badge".into(), json!(qbadge));
            r.insert("said".into(), json!(""));
            r.insert("chips".into(), json!(qchips));
            r.insert("frac".into(), frac(plan));
            r.insert("meta".into(), json!(qmeta.join(" · ")));
            r.insert("cost".into(), cost);
            r.insert("cost_unpriced".into(), unpriced);
            tail(&mut r, Vec::new());
            // Quiet rows sort by when their panes last did anything (newest
            // first); a row whose panes never wrote carries no time.
            let id = py_str(get(w, "id"));
            let active = ctx.panes.iter().filter(|p| p.ws == id).map(|p| p.at).max().unwrap_or(0);
            if active > 0 {
                r.insert("active".into(), json!(active));
            }
            quiet.push(Value::Object(r));
            continue;
        };

        if let Some(h) = old_held.filter(|_| unanswered) {
            chips.extend(held_reason(h).chips);
        }
        chips.push("wake".into());
        if screens && held.is_none() && matches!(kind, "attend" | "running" | "wilt") {
            let live = state::last_line(&py_str(get(w, "id")));
            if !live.is_empty() {
                said = format!("`{live}`");
            }
        }
        let jl = ctx.jira_link(w);
        // With pills the CI signal is theirs: the branch's alone would mislead.
        let sigs = dedupe(&chips, signals(d, !is_none_str(pr) && !pills, jl.as_deref(), ctx.beads_on), plan.is_some());
        let mut r = Map::new();
        r.insert("id".into(), get(w, "id").clone());
        r.insert("name".into(), get(w, "title").clone());
        r.insert("kind".into(), json!(kind));
        r.insert("badge".into(), json!(if badge_text.is_empty() { badge.to_string() } else { badge_text.clone() }));
        r.insert("said".into(), json!(said));
        if let Some(ms) = silent_ms {
            r.insert("silent_ms".into(), json!(ms));
        }
        r.insert("chips".into(), json!(chips));
        if let Some(l) = land {
            r.insert("landing".into(), json!({"status": l.status, "stage": l.stage, "recipe": l.recipe, "merge": l.merge, "pr": l.pr, "live": l.live}));
        }
        r.insert("frac".into(), frac(plan));
        r.insert("meta".into(), json!(meta_bits.join(" · ")));
        r.insert("urgency".into(), pyjson::float(judgments::urgency_for(w, &ctx.jmap)));
        // The within-tier order (judgments::priority_in); left off a row with
        // nothing known, so such a board ranks as it did before.
        let pri = judgments::priority_in(w, &ctx.jmap, ctx.now as f64, &ctx.panes);
        if pri > 0.0 {
            r.insert("priority".into(), pyjson::float(pri));
        }
        r.insert("cost".into(), cost);
        r.insert("cost_unpriced".into(), unpriced);
        tail(&mut r, sigs);
        rows.push(Value::Object(r));
    }

    sort_tiers(&mut rows, true);
    // Newest activity first; rows with no time keep their gather order, last.
    let mut quiet = quiet;
    quiet.sort_by_key(|r| std::cmp::Reverse(r.get("active").and_then(Value::as_u64).unwrap_or(0)));
    families::group(rows, quiet)
}

fn tier(r: &Value) -> i64 {
    match r.get("kind").and_then(Value::as_str) {
        Some("attend") => 0,
        Some("wilt") => 1,
        Some("running") => 2,
        Some("done") => 3,
        Some("quiet") => 4,
        _ => 9,
    }
}

/// Stable sort by tier, then (with urgency) the higher priority first, then
/// the higher urgency, then the longer wait (a board that knows none of them
/// orders as it always did).
fn sort_tiers(rows: &mut [Value], by_urgency: bool) {
    rows.sort_by(|a, b| {
        let t = tier(a).cmp(&tier(b));
        if !by_urgency {
            return t;
        }
        let f = |r: &Value, k: &str| r.get(k).and_then(py_float).unwrap_or(0.0);
        t.then(f(b, "priority").partial_cmp(&f(a, "priority")).unwrap_or(std::cmp::Ordering::Equal))
            .then(f(b, "urgency").partial_cmp(&f(a, "urgency")).unwrap_or(std::cmp::Ordering::Equal))
            // Of two that ask alike, the one that has waited longer.
            .then_with(|| {
                let at = |r: &Value| r.get("since").and_then(Value::as_u64).filter(|_| tier(r) == 0).unwrap_or(u64::MAX);
                at(a).cmp(&at(b))
            })
    });
}

/// The same tiers from plan state alone, for when no workspace is listed.
pub fn rank_plans_only(plan_by_root: &Map<String, Value>) -> Vec<Value> {
    let mut rows: Vec<Value> = Vec::new();
    for (root, plan) in plan_by_root {
        let pr = progress(plan);
        let total = pct_d(get(pr, "total"));
        let base = root.trim_end_matches('/').rsplit('/').next().unwrap_or("");
        let name = if base.is_empty() { plan["slug"].clone() } else { json!(base) };
        let meta = std::iter::once(format!("{}/{} increments · {}", pct_d(get(pr, "done")), total, py_str(get(plan, "slug"))))
            .chain(hold_bits(Some(plan))).collect::<Vec<_>>().join(" · ");
        let mut r = Map::new();
        r.insert("id".into(), get(plan, "slug").clone());
        r.insert("name".into(), name);
        let mut thumb = String::new();
        let mut put = |kind: &str, badge: &str, said: String, chips: Vec<String>| {
            r.insert("kind".into(), json!(kind));
            r.insert("badge".into(), json!(badge));
            r.insert("said".into(), json!(said));
            r.insert("chips".into(), json!(chips));
            r.insert("frac".into(), frac(Some(plan)));
            r.insert("meta".into(), json!(meta.clone()));
        };
        let phase = get(plan, "phase");
        let blocked = get(pr, "blocked");
        if phase == "review" {
            put("attend", "review", format!("{{{{Alignment check not taken.}}}} {total} increments are locked behind it."),
                vec!["take the check".into(), "plan".into()]);
        } else if !truthy(get(get(plan, "gate"), "allow")) {
            let nxt = get(pr, "next");
            let nxt = if truthy(nxt) { nxt.clone() } else { json!({}) };
            put("attend", "gate shut",
                go_said(Some(plan), &get_s(&nxt, "title", "The next increment"), None),
                vec![go_chip(Some(plan), &get_s(&nxt, "n", "?")), "plan".into()]);
        } else if let Some(a) = asking_check(Some(plan)) {
            put("attend", "needs a value", ask_said(&a), vec!["plan".into()]);
        } else if let Some(f) = failed_check(Some(plan)) {
            put("wilt", "check failed",
                format!("{{{{Increment {}'s check `{}` failed.}}}}", py_str(get(f, "n")), py_str(get(f, "id"))),
                vec!["plan".into()]);
            thumb = check_thumb(Some(plan), f);
        } else if truthy(blocked) {
            let b = &blocked[0];
            put("wilt", "blocked",
                format!("{{{{{}}}}} is blocked: {}", get_s(b, "title", "An increment"), get_s(b, "note", "no reason recorded")),
                vec!["plan".into()]);
        } else if phase == "done" {
            put("done", "plan done", "Every increment is done; the gate has retired.".into(), vec!["close plan".into()]);
        } else {
            let open = get(pr, "open");
            let first = if truthy(open) { open.get(0) } else { None };
            let said = match first {
                Some(o) => format!("{{{{{}}}}} in progress.", py_str(&o["title"])),
                None => "Implementing.".to_string(),
            };
            put("running", "working", said, vec!["plan".into()]);
        }
        for (k, v) in fam_fields(Some(plan)) {
            r.insert(k, v);
        }
        // Python's setdefault chain, in its order: present keys keep their place.
        let defaults: [(&str, Value); 15] = [
            ("slug", r["id"].clone()), ("ref", json!("")), ("cwd", json!("")), ("pr_url", json!("")),
            ("branch", json!("")), ("dirty", json!(false)), ("pr", json!("")), ("pr_state", json!("")),
            ("color", json!("")), ("signals", json!([])),
            ("selected", json!(false)), ("cost", json!(0)), ("cost_unpriced", json!([])),
            ("issue", json!("")), ("issue_url", json!("")),
        ];
        for (k, v) in defaults {
            if !r.contains_key(k) {
                r.insert(k.into(), v);
            }
        }
        // A failed browser check's last frame, last as crew-board puts it.
        if !thumb.is_empty() {
            r.insert("thumb".into(), json!(thumb));
        }
        rows.push(Value::Object(r));
    }
    sort_tiers(&mut rows, false);
    families::group(rows, Vec::new()).0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bead_token_is_a_chip_for_each_status_only_with_beads_on() {
        let colours: Vec<String> = ["open", "in_progress", "blocked", "deferred", "closed", "pinned", "hooked"]
            .iter()
            .map(|st| {
                let got = signals(&format!("phase:working bead:repo-xnt.1:{st}"), false, None, true);
                assert_eq!(got.len(), 1, "{st}: {got:?}");
                assert!(got[0]["t"].as_str().unwrap().ends_with(" repo-xnt.1"), "{st}: {got:?}");
                assert!(got[0]["h"].as_str().unwrap().starts_with("Beads: repo-xnt.1 is "), "{st}");
                got[0]["c"].as_str().unwrap().to_string()
            })
            .collect();
        assert_eq!(colours.iter().collect::<std::collections::HashSet<_>>().len(), 7, "a colour each: {colours:?}");
        assert!(signals("bead:repo-xnt:in_progress", false, None, false).is_empty(), "the beads option off");
        assert!(signals("bead:repo-xnt:weird", false, None, true).is_empty(), "a status bd never gives");
        assert!(signals("bead::open", false, None, true).is_empty());
    }

    #[test]
    fn a_dropped_chip_leaves_every_row_and_the_other_chips() {
        let mut rows = vec![json!({"chips": ["checks", "diff", "jump"]}), json!({"chips": ["diff"]}), json!({"name": "no chips"})];
        drop_chip(&mut rows, "diff");
        assert_eq!(rows, vec![json!({"chips": ["checks", "jump"]}), json!({"chips": []}), json!({"name": "no chips"})]);
    }

    #[test]
    fn many_prs_become_pills_and_a_red_draft_wilts_the_row() {
        let dir = std::env::temp_dir().join(format!("crew-board-prs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("CREW_PRS_DIR", &dir);
        let pr = |n: u64, state: &str, f: u64| json!({"n": n, "state": state, "review": "",
            "checks": if state == "merged" { Value::Null } else { json!({"fail": f, "run": 0, "pass": 2, "gate": 0, "unseen": 0}) }});
        std::fs::write(crew_core::prs::path("/w/many"), json!({"at": 1, "prs": [pr(5, "open", 0), pr(6, "draft", 1), pr(4, "merged", 0)]}).to_string()).unwrap();
        std::fs::write(crew_core::prs::path("/w/one"), json!({"at": 1, "prs": [pr(9, "open", 0)]}).to_string()).unwrap();
        let wss = vec![
            json!({"id": "many", "title": "many", "cwd": "/w/many", "desc": "ci:pass", "running": false, "branch": "b", "pr": "#5"}),
            json!({"id": "one", "title": "one", "cwd": "/w/one", "desc": "ci:pass", "running": false, "branch": "c", "pr": "#9"}),
        ];
        let (rows, quiet) = rank_with(&wss, &Map::new(), false, Default::default(), Default::default());
        std::env::remove_var("CREW_PRS_DIR");
        let _ = std::fs::remove_dir_all(&dir);
        let many = rows.iter().find(|r| r["id"] == "many").expect("a red draft makes the row a card");
        assert_eq!((many["kind"].as_str(), many["badge"].as_str()), (Some("wilt"), Some("ci failed")));
        assert_eq!(many["said"], json!("Checks are red on #6."));
        assert_eq!(many["prs"]["draft"]["fail"], json!(1));
        assert!(many["signals"].as_array().unwrap().iter().all(|s| s["a"] != "checks"), "pills take the CI signal's place");
        let one = quiet.iter().chain(rows.iter()).find(|r| r["id"] == "one").unwrap();
        assert!(one.get("prs").is_none(), "one live PR keeps today's chip");
    }

    #[test]
    fn a_working_workspace_whose_hooks_went_quiet_ranks_silent_below_a_question() {
        let wss = vec![
            json!({"id": "w-ask", "title": "ask", "cwd": "/w/ask", "desc": "phase:waiting", "running": true}),
            json!({"id": "w-hung", "title": "hung", "cwd": "/w/hung", "desc": "phase:working", "running": true}),
            json!({"id": "w-busy", "title": "busy", "cwd": "/w/busy", "desc": "phase:working", "running": true}),
            json!({"id": "w-test", "title": "test", "cwd": "/w/test", "desc": "phase:working", "running": true}),
        ];
        let mut silent = std::collections::HashMap::new();
        silent.insert("W-HUNG".to_string(), Quiet::Silent(14 * 60_000 + 5_000));
        silent.insert("W-TEST".to_string(), Quiet::InTool(20 * 60_000));
        let (rows, _) = rank_with(&wss, &Map::new(), false, silent, Default::default());
        let at = |id: &str| rows.iter().position(|r| r["id"] == id).unwrap();
        let hung = &rows[at("w-hung")];
        assert_eq!(hung["badge"], "silent 14m");
        assert_eq!(hung["kind"], "wilt");
        assert!(hung["said"].as_str().unwrap().contains("nothing for 14 minutes"));
        let test = &rows[at("w-test")];
        assert_eq!((test["kind"].as_str(), test["badge"].as_str()), (Some("running"), Some("in a tool 20m")), "a long tool is busy, not silent");
        assert!(at("w-ask") < at("w-hung") && at("w-hung") < at("w-busy"), "{rows:?}");
        assert_eq!(rows[at("w-busy")]["badge"], "working");
    }

    #[test]
    fn a_workspace_with_background_work_says_how_many_or_which() {
        use crew_core::status::Background;
        let wss = vec![
            json!({"id": "w-three", "title": "three", "cwd": "/w/three", "desc": "phase:working", "running": true}),
            json!({"id": "w-wf", "title": "wf", "cwd": "/w/wf", "desc": "phase:working", "running": true}),
        ];
        let b = |kind: &str, id: &str, label: &str| Background { kind: kind.into(), id: id.into(), label: label.into(), at: 1, ..Default::default() };
        let mut bg = std::collections::HashMap::new();
        bg.insert("W-THREE".to_string(), vec![b("subagent", "a1", "judge"), b("subagent", "a2", "judge"), b("subagent", "a3", "lookout")]);
        bg.insert("W-WF".to_string(), vec![b("workflow", "w1", "review-changes")]);
        // A pane in a long tool beside them: the background work is the word.
        let mut silent = std::collections::HashMap::new();
        silent.insert("W-THREE".to_string(), Quiet::InTool(20 * 60_000));
        let (rows, _) = rank_with(&wss, &Map::new(), false, silent, bg);
        let row = |id: &str| rows.iter().find(|r| r["id"] == id).unwrap();
        assert_eq!((row("w-three")["kind"].as_str(), row("w-three")["badge"].as_str()), (Some("running"), Some("working · 3 in background")));
        assert_eq!(row("w-three")["said"], "3 background tasks still running.");
        assert_eq!(row("w-wf")["badge"], "working · 1 run", "the badge stays short");
        assert_eq!(row("w-wf")["said"], "{{review-changes}} is still running in the background.", "the said line names it");
        assert_eq!(background_badge(&[b("subagent", "a", "Lookout review of hands-on fixes")]), "working · 1 agent");
        assert_eq!(background_said(&[b("subagent", "a", "x"), b("shell", "s", "sleep 20")]), "{{x}} and {{sleep 20}} are still running in the background.");
        let panes = vec![{ let mut p = crew_core::status::Pane::new("w-wf", "S"); p.state = "working".into(); p.background = vec![b("workflow", "w1", "x")]; p },
                         { let mut p = crew_core::status::Pane::new("w-wf", "T"); p.state = "idle".into(); p.background = vec![b("subagent", "a", "y")]; p }];
        assert_eq!(background_by_ws(&panes).get("W-WF").map(Vec::len), Some(1), "an idle pane's stale list does not count");
    }

    #[test]
    fn quiet_by_ws_puts_a_silent_pane_before_a_long_tool() {
        let pane = |s: &str| { let mut p = crew_core::status::Pane::new("w1", s); p.state = "working".into(); p.at = 1; p };
        let marks = |p: &crew_core::status::Pane| if p.surface == "tool" { (2, 1) } else { (0, 0) };
        let m = quiet_by_ws(&[pane("tool"), pane("hung")], 1_200_000, 600_000, &marks);
        assert_eq!(m.get("W1"), Some(&Quiet::Silent(1_199_999)));
        let m = quiet_by_ws(&[pane("tool")], 1_200_000, 600_000, &marks);
        assert_eq!(m.get("W1"), Some(&Quiet::InTool(1_199_998)));
    }

    #[test]
    fn a_background_agent_on_a_permission_prompt_makes_the_card_need_you() {
        use crew_core::status::Background;
        let wss = vec![json!({"id": "w-p", "title": "p", "cwd": "/w/p", "desc": "phase:working", "running": true})];
        let mut bg = std::collections::HashMap::new();
        bg.insert("W-P".to_string(), vec![Background { kind: "subagent".into(), id: "a1".into(), label: "Lookout review".into(), at: 1,
                                                       waiting: vec!["a1".into()] }]);
        let (rows, _) = rank_with(&wss, &Map::new(), false, Default::default(), bg);
        assert_eq!((rows[0]["kind"].as_str(), rows[0]["badge"].as_str()), (Some("attend"), Some("agent needs you")));
        assert_eq!(rows[0]["said"], "{{Lookout review}} is waiting on a permission prompt.");
    }

    #[test]
    fn a_landing_shows_on_its_card() {
        use crew_core::landing::View;
        let ws = |id: &str| json!({"id": id, "title": id, "cwd": format!("/w/{id}"), "desc": "", "running": false});
        let wss = vec![ws("w-a"), ws("w-f"), ws("w-l"), ws("w-v"), ws("w-o")];
        let view = |status: &'static str, stage: &str, ended: u64, live: bool| View { status, stage: stage.into(), recipe: "seamux".into(),
            merge: "a".repeat(40), pr: 231, live, ended };
        let now = crew_core::history::now_ms();
        let mut by = std::collections::HashMap::new();
        by.insert("W-A".to_string(), view("awaiting", "notebook", 0, false));
        by.insert("W-F".to_string(), view("failed", "install", 0, false));
        by.insert("W-L".to_string(), view("landing", "install", 0, false));
        by.insert("W-V".to_string(), view("done", "", now - 60_000, true));
        by.insert("W-O".to_string(), view("done", "", now - 7_200_000, true));
        let (rows, quiet) = rank_with_landings(&wss, &Map::new(), false, Default::default(), Default::default(), Default::default(), by);
        let all: Vec<&Value> = rows.iter().chain(quiet.iter()).collect();
        let row = |id: &str| *all.iter().find(|r| r["id"] == id).unwrap();
        let a = row("w-a");
        assert_eq!((a["kind"].as_str(), a["badge"].as_str()), (Some("attend"), Some("landing needs you")));
        assert_eq!(a["said"], "#231's {{seamux}} waits at {{notebook}}: approve or skip it.");
        assert_eq!(a["chips"].as_array().unwrap()[..2], [json!("approve land"), json!("skip land")]);
        assert_eq!((a["landing"]["merge"].as_str().map(str::len), a["landing"]["recipe"].as_str()), (Some(40), Some("seamux")));
        let f = row("w-f");
        assert_eq!((f["kind"].as_str(), f["badge"].as_str()), (Some("attend"), Some("landing failed")));
        assert_eq!(f["chips"].as_array().unwrap()[0], json!("retry land"));
        let l = row("w-l");
        assert_eq!((l["kind"].as_str(), l["badge"].as_str()), (Some("running"), Some("landing · install")));
        assert_eq!(row("w-v")["badge"], "live ✓", "live for an hour after it lands");
        assert_ne!(row("w-o")["badge"], "live ✓", "and not after that");
    }

    #[test]
    fn a_command_bash_guard_holds_makes_the_card_need_you() {
        use crew_core::held::Held;
        let wss = vec![json!({"id": "w-h", "title": "h", "cwd": "/w/h", "desc": "phase:working", "running": true}),
                       json!({"id": "w-c", "title": "c", "cwd": "/w/c", "desc": "phase:working", "running": true})];
        let held = |kind: &str, reason: &str, command: &str, at: u64| Held {
            pane: "P1".into(), workspace: "w-h".into(), session: "s1".into(), reason: reason.into(), kind: kind.into(),
            command: command.into(), at, ..Default::default()
        };
        let mut by = std::collections::HashMap::new();
        let mut reset = held("run", "git reset --hard", "git reset --hard HEAD~1", 9);
        reset.effect = Some(crew_core::held::Effect {
            summary: "discard uncommitted changes in 2 files".into(), lines: vec![" M a.ts".into(), "M  b.ts".into()],
            more: 0, note: "Nothing brings them back.".into(),
        });
        by.insert("W-H".to_string(), vec![reset]);
        by.insert("W-C".to_string(), vec![held("copy", "curl | sh", &"x".repeat(700), 3)]);
        let (rows, _) = rank_with_held(&wss, &Map::new(), true, Default::default(), Default::default(), by);
        let row = |id: &str| rows.iter().find(|r| r["id"] == id).unwrap();
        let h = row("w-h");
        assert_eq!((h["kind"].as_str(), h["badge"].as_str()), (Some("attend"), Some("held")));
        assert_eq!(h["said"], "bash-guard held a command: {{git reset --hard}}.", "the screen's last line does not replace it");
        assert_eq!(h["chips"].as_array().unwrap()[..3], [json!("run held"), json!("copy held"), json!("dismiss held")]);
        assert_eq!((h["held"]["pane"].as_str(), h["held"]["at"].as_u64(), h["held"]["run"].as_bool()), (Some("P1"), Some(9), Some(true)));
        // What it would have done reaches the card.
        assert_eq!(h["held"]["effect"]["summary"], "discard uncommitted changes in 2 files");
        assert_eq!(h["held"]["effect"]["lines"], json!([" M a.ts", "M  b.ts"]));
        // Copy only: no run chip, and a long command is clipped for the card.
        // Nothing measured: the effect is null.
        let c = row("w-c");
        assert!(!c["chips"].as_array().unwrap().contains(&json!("run held")));
        assert_eq!((c["held"]["clipped"].as_bool(), c["held"]["command"].as_str().map(str::len)), (Some(true), Some(600)));
        assert!(c["held"]["effect"].is_null());
    }

    #[test]
    fn an_old_hold_leaves_needs_you_and_every_other_reason_is_named() {
        use crew_core::held::Held;
        let ws = |id: &str, desc: &str| json!({"id": id, "title": id, "cwd": format!("/w/{id}"), "desc": desc});
        let hold = |old: bool| vec![Held {
            pane: "P1".into(), session: "s1".into(), reason: "git reset --hard".into(), kind: "run".into(),
            command: "git reset --hard".into(), at: 9, old, ..Default::default()
        }];
        let two = || [hold(true), vec![Held { pane: "P2".into(), at: 5, ..hold(true).remove(0) }]].concat();
        let wss = vec![ws("w-idle", ""), ws("w-merged", "gone:merged"), ws("w-asks", "phase:waiting ci:fail"),
                       ws("w-busy", "phase:working"), ws("w-fresh", "")];
        let held = ["W-MERGED", "W-ASKS", "W-BUSY"].iter().map(|k| (k.to_string(), hold(true)))
            .chain([("W-IDLE".to_string(), two()), ("W-FRESH".to_string(), hold(false))]).collect();
        let land = crew_core::landing::View { status: "failed", stage: "install".into(), recipe: "app".into(),
                                              merge: "a".repeat(40), pr: 490, live: false, ended: 77 };
        let lands = std::collections::HashMap::from([("W-ASKS".to_string(), land)]);
        let (rows, quiet) = rank_with_landings(&wss, &Map::new(), false, Default::default(), Default::default(), held, lands);
        let row = |id: &str| rows.iter().chain(&quiet).find(|r| r["id"] == id).unwrap();
        // Nothing else going on: unanswered, in the tier it would have had.
        let idle = row("w-idle");
        assert_eq!((idle["kind"].as_str(), idle["unanswered"].as_bool(), idle["held"]["at"].as_u64()), (Some("quiet"), Some(true), Some(9)));
        assert_eq!(idle["since"], 9000, "since the hold");
        let panes: Vec<_> = idle["holds"].as_array().unwrap().iter().map(|h| (h["pane"].as_str().unwrap(), h["at"].as_u64().unwrap())).collect();
        assert_eq!(panes, [("P1", 9), ("P2", 5)], "both panes' holds, so dismiss clears both");
        assert!(idle["chips"].as_array().unwrap().contains(&json!("dismiss held")));
        let merged = row("w-merged");
        assert_eq!((merged["kind"].as_str(), merged["badge"].as_str(), merged["unanswered"].as_bool()), (Some("done"), Some("merged"), Some(true)));
        assert_eq!(merged["chips"][0], "reclaim");
        // A question wins, and the failed landing, red checks and hold are named.
        let asks = row("w-asks");
        assert_eq!((asks["badge"].as_str(), asks.get("unanswered")), (Some("asked you"), None));
        let also: Vec<_> = asks["also"].as_array().unwrap().iter().map(|r| r["badge"].as_str().unwrap()).collect();
        assert_eq!(also, ["landing failed", "ci failed", "held"]);
        assert_eq!(asks["also"][0]["said"], "#490's {{app}} failed at {{install}}.");
        assert_eq!(asks["also"][1]["chips"], json!(["checks", "diff"]), "no jump: the header is that");
        // Work going on: it says so, and the hold is one line under it.
        let busy = row("w-busy");
        assert_eq!((busy["kind"].as_str(), busy["also"][0]["badge"].as_str()), (Some("running"), Some("held")));
        // A new hold still needs you, says since when, and names nothing else.
        let fresh = row("w-fresh");
        assert_eq!((fresh["kind"].as_str(), fresh["since"].as_u64(), fresh.get("also")), (Some("attend"), Some(9000), None));
    }

    #[test]
    fn of_two_that_need_you_the_longer_wait_comes_first() {
        let r = |id: &str, kind: &str, since: Option<u64>| {
            let mut v = json!({"id": id, "kind": kind});
            if let Some(t) = since { v["since"] = json!(t); }
            v
        };
        let mut rows = vec![r("none", "attend", None), r("new", "attend", Some(50)), r("old", "attend", Some(10)), r("w2", "wilt", Some(9)), r("w1", "wilt", Some(3))];
        sort_tiers(&mut rows, true);
        let ids: Vec<_> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["old", "new", "none", "w2", "w1"]);
    }

    #[test]
    fn a_failed_check_waits_while_background_agents_run_and_shows_once_they_finish() {
        use crew_core::status::Background;
        let wss = vec![json!({"id": "w-p", "title": "p", "cwd": "/w/p", "desc": "phase:working", "running": true})];
        let mut plans = Map::new();
        plans.insert("/w/p".into(), json!({"slug": "p", "phase": "implementing", "gate": {"allow": true},
            "checksOutstanding": [{"n": 2, "id": "review-code-review", "status": "fail"}],
            "progress": {"open": [{"title": "Runs"}]}}));
        let mut bg = std::collections::HashMap::new();
        bg.insert("W-P".to_string(), vec![Background { kind: "subagent".into(), id: "a1".into(), label: "Lookout review".into(), at: 1, ..Default::default() }]);
        let (rows, _) = rank_with(&wss, &plans, false, Default::default(), bg);
        assert_eq!((rows[0]["kind"].as_str(), rows[0]["badge"].as_str()), (Some("running"), Some("working · 1 agent")));
        assert_eq!(rows[0]["said"], "{{Increment 2's check `review-code-review`}} waits on 1 background agent.");
        let (rows, _) = rank_with(&wss, &plans, false, Default::default(), Default::default());
        assert_eq!((rows[0]["kind"].as_str(), rows[0]["badge"].as_str()), (Some("wilt"), Some("check failed")), "the agents are done: it shows");
    }

    #[test]
    fn a_review_check_waiting_on_its_reviewer_is_never_a_failed_check() {
        let mut plans = Map::new();
        plans.insert("/w/p".into(), json!({"slug": "p", "phase": "implementing", "gate": {"allow": true},
            "checksOutstanding": [{"n": 2, "id": "review-code-review", "kind": "review", "status": "reviewing"}],
            "progress": {"open": [{"title": "Runs"}]}}));
        let working = vec![json!({"id": "w-p", "title": "p", "cwd": "/w/p", "desc": "phase:working", "running": true})];
        let (rows, _) = rank_with(&working, &plans, false, Default::default(), Default::default());
        assert_eq!((rows[0]["kind"].as_str(), rows[0]["badge"].as_str()), (Some("running"), Some("working")));
        assert_eq!(rows[0]["said"], "{{Increment 2's check `review-code-review`}} waits on its reviewer.");
        let idle = vec![json!({"id": "w-p", "title": "p", "cwd": "/w/p", "desc": ""})];
        let (rows, _) = rank_with(&idle, &plans, false, Default::default(), Default::default());
        assert!(rows.iter().all(|r| r["badge"] != "check failed"), "the reviewer has not reported: nothing failed");
        // The same plan with the check failed (a major left open) does show it.
        plans["/w/p"]["checksOutstanding"][0]["status"] = json!("fail");
        let (rows, _) = rank_with(&idle, &plans, false, Default::default(), Default::default());
        assert_eq!(rows[0]["badge"], "check failed");
    }

    #[test]
    fn a_workspace_in_a_subfolder_of_a_plans_worktree_works_on_that_plan() {
        let mut plans = Map::new();
        plans.insert("/w/p".into(), json!({"slug": "p"}));
        plans.insert("/w/p/inner".into(), json!({"slug": "inner"}));
        let cwds: Vec<String> = vec!["/w/p/gems/core".into(), "/w/q".into()];
        assert_eq!(plan_for(&plans, "/w/p/gems/core", &cwds).and_then(|p| p["slug"].as_str()), Some("p"));
        assert_eq!(plan_for(&plans, "/w/p/inner/x", &cwds).and_then(|p| p["slug"].as_str()), Some("inner"));
        assert!(plan_for(&plans, "/w/q", &cwds).is_none());
        assert!(plan_for(&plans, "/w/pp/x", &cwds).is_none(), "a sibling folder with the same prefix is not inside");
        // A workspace of its own in the root keeps the plan; a subfolder one does not also claim it.
        let both: Vec<String> = vec!["/w/p".into(), "/w/p/gems/core".into()];
        assert!(plan_for(&plans, "/w/p/gems/core", &both).is_none());
        assert_eq!(plan_for(&plans, "/w/p", &both).and_then(|p| p["slug"].as_str()), Some("p"));
    }

    #[test]
    fn jira_keys_match_pythons_regex() {
        assert_eq!(jira_key("fix PROJ-1039 prelim"), Some("PROJ-1039".into()));
        assert_eq!(jira_key("DEV/PROJ-12-X"), Some("PROJ-12".into()));
        assert_eq!(jira_key("xPROJ-1"), None);
        assert_eq!(jira_key("PROJ-1a"), None);
        assert_eq!(jira_key("P-1"), None);
    }

    #[test]
    fn a_chip_drops_the_signal_with_its_verb() {
        let sigs = vec![json!({"t": "✗ CI", "c": "", "h": "", "a": "checks"}),
                        json!({"t": "go 3", "c": "", "h": "", "a": "go", "x": "3"}),
                        json!({"t": "◈ 2/4", "c": "", "h": ""})];
        let out = dedupe(&["checks".into(), "go 3".into()], sigs, true);
        assert!(out.is_empty());
    }

    #[test]
    fn tokens_read_their_value() {
        assert_eq!(token_value("ci:fail planinc:2/4 jira:in-review", "planinc"), "2/4");
        assert_eq!(token_value("x", "planinc"), "");
    }
}
