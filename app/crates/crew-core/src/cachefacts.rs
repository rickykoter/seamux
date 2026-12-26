//! Cache facts from a Claude Code transcript: breaks, causes, and a
//! staleness clock (the former crew/hooks/cachefacts.py).
//!
//! A break is visible after the fact: the read figure collapses while the
//! creation figure re-writes most of the prior context. This adds the why
//! (compaction, model switch, TTL gap, upgrade) and the when-next (staleAt,
//! from a TTL that is configured, or else the one the last request wrote). Facts land in
//! ~/.cache/cmux-crew/cache-facts/<session_id>.json, written atomically.
//!
//!   seamux cachefacts <transcript.jsonl> [session_id]   write facts, print JSON
//!   seamux cachefacts --scan <projects_dir>             corpus sweep, cause table
//!   seamux cachefacts --stop <transcript> <session_id> [label]
//!   seamux cachefacts --sleep <session_id> <transcript> [label]

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::home::{crew_local, home_cache};
use crate::py::{self, expand_user, home, iso_timestamp, splitlines};
use crate::pyjson;
use crate::typesafe::is_falsy;

const TAIL_BYTES: u64 = 512 * 1024;
const MIN_CONTEXT: f64 = 20_000.0;
const READ_COLLAPSE: f64 = 0.5;
const CREATION_SPIKE: f64 = 0.4;
const FIVE_MIN: i64 = 5 * 60;
const ONE_HOUR: i64 = 60 * 60;
/// How long before the cache goes cold it is worth saying (half the lifetime,
/// for a shorter one), and the context a session must hold for the notice:
/// the chat's Compact button keeps the same two (app/ui/chat_model.ts).
const COLD_LEAD: f64 = 600.0;
const NOTICE_FROM: f64 = 200_000.0;
const FRESH_WINDOW: f64 = 600.0;

pub fn facts_dir() -> PathBuf {
    home_cache().join("cache-facts")
}

/// A JSON number that remembers whether Python would hold an int or a float.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Num {
    I(i64),
    F(f64),
}

impl Num {
    fn of(v: Option<&Value>) -> Num {
        match v {
            Some(Value::Number(n)) => n.as_i64().map(Num::I).unwrap_or_else(|| Num::F(n.as_f64().unwrap_or(0.0))),
            Some(Value::Bool(true)) => Num::I(1),
            _ => Num::I(0),
        }
    }
    fn f(self) -> f64 {
        match self {
            Num::I(i) => i as f64,
            Num::F(f) => f,
        }
    }
    fn add(self, o: Num) -> Num {
        match (self, o) {
            (Num::I(a), Num::I(b)) => Num::I(a + b),
            _ => Num::F(self.f() + o.f()),
        }
    }
    fn json(self) -> Value {
        match self {
            Num::I(i) => json!(i),
            Num::F(f) => pyjson::float(f),
        }
    }
}

fn crew_local_config() -> Map<String, Value> {
    std::fs::read_to_string(crew_local().join("config.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// '5m' / '1h' / seconds-as-number -> seconds, else 0.
fn parse_ttl(raw: Option<&Value>) -> i64 {
    match raw {
        Some(Value::Number(n)) if n.as_f64().map(|f| f > 0.0).unwrap_or(false) => {
            n.as_i64().unwrap_or_else(|| n.as_f64().unwrap() as i64)
        }
        Some(Value::Bool(true)) => 1,
        Some(Value::String(s)) => parse_ttl_str(s),
        Some(Value::Number(n)) => parse_ttl_str(&n.to_string()),
        _ => 0,
    }
}

fn parse_ttl_str(s: &str) -> i64 {
    match s.trim().to_lowercase().as_str() {
        "5m" | "300" => FIVE_MIN,
        "1h" | "60m" | "3600" => ONE_HOUR,
        _ => 0,
    }
}

fn settings_ttl() -> i64 {
    let raw = std::fs::read_to_string(home().join(".claude/settings.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    parse_ttl(raw.as_ref().and_then(|v| v.get("promptCacheTtl")))
}

/// (seconds, source): force-5m > enable-1h > explicit TTL (env, then
/// settings) > billing mode; 5m when nothing says otherwise.
pub fn derive_ttl() -> (i64, String) {
    let set = |k: &str| std::env::var(k).map(|v| !v.is_empty()).unwrap_or(false);
    if set("FORCE_PROMPT_CACHING_5M") {
        return (FIVE_MIN, "FORCE_PROMPT_CACHING_5M".into());
    }
    if set("ENABLE_PROMPT_CACHING_1H") {
        return (ONE_HOUR, "ENABLE_PROMPT_CACHING_1H".into());
    }
    let env = std::env::var("CLAUDE_CODE_PROMPT_CACHE_TTL").ok().map(Value::String);
    let e = parse_ttl(env.as_ref());
    if e != 0 {
        return (e, "CLAUDE_CODE_PROMPT_CACHE_TTL".into());
    }
    let st = settings_ttl();
    if st != 0 {
        return (st, "promptCacheTtl".into());
    }
    let billing = py::env_or("CREW_BILLING")
        .or_else(|| {
            crew_local_config().get("billing").filter(|v| !is_falsy(v)).map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
        })
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if billing == "usage" {
        return (FIVE_MIN, "billing:usage".into());
    }
    if !billing.is_empty() {
        return (ONE_HOUR, format!("billing:{billing}"));
    }
    (FIVE_MIN, "default".into())
}

fn records(path: &Path, whole: bool) -> std::io::Result<Vec<Value>> {
    let text = if whole {
        String::from_utf8_lossy(&std::fs::read(path)?).into_owned()
    } else {
        py::read_tail(path, TAIL_BYTES)?
    };
    Ok(splitlines(&text).into_iter().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect())
}

/// Python's `_epoch`: an ISO-8601 timestamp, or int 0 when it does not parse.
fn epoch(ts: Option<&Value>) -> Num {
    let s = match ts {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => "None".into(),
        Some(other) => other.to_string(),
    };
    iso_timestamp(&s).map(Num::F).unwrap_or(Num::I(0))
}

fn truthy(n: Num) -> bool {
    n.f() != 0.0
}

/// How long before a cache with this lifetime goes cold to say so.
fn cold_lead(ttl: f64) -> f64 {
    COLD_LEAD.min(ttl / 2.0)
}

/// The cache clock's words, the same everywhere it shows: `cache 42m`, then
/// `cache cold in 8m` near the end, then `cache cold`. The seamux-mods status
/// entry and the chat's Compact button spell them out again in TypeScript.
pub fn clock_words(left: f64, ttl: f64) -> String {
    if left <= 0.0 {
        return "cache cold".into();
    }
    let m = (left / 60.0).ceil() as i64;
    if left <= cold_lead(ttl) {
        format!("cache cold in {m}m")
    } else {
        format!("cache {m}m")
    }
}

/// The lifetime one record's cache write asked for, in seconds. None for a
/// subagent's record, and for one that wrote nothing.
pub fn record_ttl(r: &Value) -> Option<i64> {
    if !is_falsy(r.get("isSidechain").unwrap_or(&Value::Null)) {
        return None;
    }
    let c = r.pointer("/message/usage/cache_creation")?;
    let n = |k: &str| c.get(k).and_then(Value::as_u64).unwrap_or(0);
    if n("ephemeral_1h_input_tokens") > 0 {
        return Some(ONE_HOUR);
    }
    (n("ephemeral_5m_input_tokens") > 0).then_some(FIVE_MIN)
}

/// The newest time (seconds) of a main-thread record that `want` takes near
/// the end of a transcript, or 0. The file's own time is no guide: Claude
/// Code appends bookkeeping after a turn ends.
fn last_record_at(path: &Path, tail: u64, want: impl Fn(&Value) -> bool) -> f64 {
    let Ok(text) = py::read_tail(path, tail) else { return 0.0 };
    let main = |k: &str, r: &Value| is_falsy(r.get(k).unwrap_or(&Value::Null));
    splitlines(&text)
        .into_iter()
        .rev()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|r| want(r) && main("isSidechain", r) && main("isMeta", r))
        .map_or(0.0, |r| epoch(r.get("timestamp")).f())
}

fn is(r: &Value, ty: &str) -> bool {
    r.get("type").and_then(Value::as_str) == Some(ty)
}

/// When a session's newest request ran, for a turn still going: the facts
/// know only up to the last turn's end. A picture or a long tool result can
/// fill the short tail, so it looks further back until it finds one. A reply
/// Claude Code wrote itself (a local command's) used no cache and is no request.
pub fn last_request_at(path: &Path) -> f64 {
    let asked = |r: &Value| {
        let n = |k: &str| r.pointer("/message/usage").and_then(|u| u.get(k)).and_then(Value::as_u64).unwrap_or(0);
        is(r, "assistant") && n("cache_read_input_tokens") + n("cache_creation_input_tokens") > 0
    };
    [64 * 1024, 1024 * 1024, 16 * 1024 * 1024].into_iter().map(|n| last_record_at(path, n, asked)).find(|t| *t > 0.0).unwrap_or(0.0)
}

/// The lifetime of the newest cache write in `recs` (the usage's
/// `cache_creation`), or None when none was split by lifetime.
fn written_ttl(recs: &[Value]) -> Option<i64> {
    recs.iter().rev().find_map(record_ttl)
}

/// When `session`'s prompt cache goes cold: (its newest request's time, the
/// time it goes cold), in ms since the epoch. The lifetime is from the facts
/// its last finished turn wrote; `transcript` has the requests of a turn that
/// was stopped since. None with no facts yet.
pub fn stale_ms(session: &str, transcript: Option<&Path>) -> Option<(i64, i64)> {
    if session.is_empty() || !session.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return None;
    }
    let f = read_prior(session)?;
    let n = |k: &str| f.get(k).and_then(Value::as_f64).filter(|v| *v > 0.0);
    let (told, ttl) = (n("lastRequestAt")?, n("ttl")?);
    let asked = told.max(transcript.map_or(0.0, last_request_at));
    Some(((asked * 1000.0) as i64, ((asked + ttl) * 1000.0) as i64))
}

/// One pass over a transcript -> the facts (not yet written). Sidechain
/// records are skipped: their small contexts read as false breaks.
pub fn read_facts(path: &Path, ttl: Option<i64>, whole: bool) -> std::io::Result<Map<String, Value>> {
    let recs = records(path, whole)?;
    let (ttl_s, ttl_source) = match ttl {
        Some(t) if t != 0 => (t, "caller".to_string()),
        _ => match derive_ttl() {
            // Nothing configured says: the API's own count of what the last
            // request wrote does.
            (t, src) if src == "default" => written_ttl(&recs).map_or((t, src), |w| (w, "transcript".into())),
            known => known,
        },
    };
    let mut prev_total = Num::I(0);
    // A set, as the Python's: transcripts hold tens of thousands of requests.
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut prev_model: Option<Value> = None;
    let mut prev_version: Option<Value> = None;
    let mut prev_at = Num::F(0.0);
    let mut compact_pending = false;
    let mut breaks: Vec<Value> = Vec::new();
    let mut last_at = Num::F(0.0);
    let mut context = Num::I(0);

    for rec in recs {
        let Some(o) = rec.as_object() else { continue };
        if !is_falsy(o.get("isSidechain").unwrap_or(&Value::Null)) {
            continue;
        }
        let ty = match o.get("type") {
            Some(Value::String(s)) => s.clone(),
            None => String::new(),
            Some(other) => other.to_string(),
        };
        if !is_falsy(o.get("isCompactSummary").unwrap_or(&Value::Null))
            || !is_falsy(o.get("compactMetadata").unwrap_or(&Value::Null))
            || ty.to_lowercase().contains("compact")
        {
            compact_pending = true;
            continue;
        }
        if o.get("type").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let msg = o.get("message").filter(|m| !is_falsy(m)).cloned().unwrap_or_else(|| json!({}));
        let usage = msg.get("usage").filter(|u| !is_falsy(u)).cloned().unwrap_or_else(|| json!({}));
        let read = Num::of(usage.get("cache_read_input_tokens"));
        let creation = Num::of(usage.get("cache_creation_input_tokens"));
        let total = read.add(creation);
        if total.f() <= 0.0 {
            continue;
        }
        if let Some(req) = o.get("requestId").filter(|r| !is_falsy(r)) {
            // JSON text as the key: "1" and 1 stay distinct, as in Python.
            if !seen.insert(req.to_string()) {
                continue;
            }
        }
        let at = epoch(o.get("timestamp"));
        let model = msg.get("model").filter(|m| !m.is_null()).cloned();
        let version = o.get("version").filter(|v| !v.is_null()).cloned();
        let present = |v: &Option<Value>| v.as_ref().map(|x| !is_falsy(x)).unwrap_or(false);

        if prev_total.f() > MIN_CONTEXT
            && read.f() < prev_total.f() * READ_COLLAPSE
            && (compact_pending || creation.f() > prev_total.f() * CREATION_SPIKE)
        {
            let cause = if compact_pending {
                "compaction"
            } else if present(&prev_model) && present(&model) && model != prev_model {
                "model-switch"
            } else if truthy(prev_at) && truthy(at) && (at.f() - prev_at.f()) > ttl_s as f64 {
                "ttl-gap"
            } else if present(&prev_version) && present(&version) && version != prev_version {
                "upgrade"
            } else {
                "unknown"
            };
            breaks.push(json!({"ts": o.get("timestamp").cloned().unwrap_or(Value::Null),
                               "recachedTokens": creation.json(), "cause": cause}));
            prev_total = total;
        } else if total.f() > prev_total.f() {
            prev_total = total;
        }
        compact_pending = false;
        context = total;
        if present(&model) {
            prev_model = model;
        }
        if present(&version) {
            prev_version = version;
        }
        if truthy(at) {
            prev_at = at;
            last_at = at;
        }
    }

    let stale_at = if truthy(last_at) { Num::F(last_at.f() + ttl_s as f64) } else { Num::I(0) };
    let mut out = Map::new();
    out.insert("ttl".into(), json!(ttl_s));
    out.insert("ttlSource".into(), json!(ttl_source));
    out.insert("lastRequestAt".into(), last_at.json());
    out.insert("staleAt".into(), stale_at.json());
    out.insert("contextTokens".into(), context.json());
    out.insert("breaks".into(), Value::Array(breaks));
    Ok(out)
}

/// Atomic write; the sleeper and /usage read these. Never fails loudly.
pub fn write_facts(session_id: &str, facts: &Map<String, Value>) -> String {
    let path = facts_dir().join(format!("{session_id}.json"));
    match py::write_atomic(&path, pyjson::dumps(&Value::Object(facts.clone())).as_bytes()) {
        Ok(()) => path.display().to_string(),
        Err(_) => String::new(),
    }
}

fn read_prior(session_id: &str) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(facts_dir().join(format!("{session_id}.json"))).ok()?).ok()
}

fn fmt_tokens(n: &Value) -> String {
    let n = match n {
        Value::Number(x) => x.as_i64().unwrap_or_else(|| x.as_f64().unwrap_or(0.0) as i64),
        _ => 0,
    };
    if n >= 1000 {
        format!("{:.0}k", n as f64 / 1000.0)
    } else {
        n.to_string()
    }
}

/// Write facts; the hook's systemMessage JSON only on a fresh break, and not
/// for a compaction, which the person asked for or was already told of.
pub fn stop_mode(transcript: &Path, session_id: &str, label: &str) -> std::io::Result<String> {
    let prior = read_prior(session_id);
    let mut facts = read_facts(transcript, None, false)?;
    facts.insert("generatedAt".into(), pyjson::float(py::now()));
    // A break in these facts is one this hook's message told of.
    facts.insert("atStop".into(), json!(true));
    if !label.is_empty() {
        facts.insert("label".into(), json!(label));
    }
    write_facts(session_id, &facts);
    let breaks = facts["breaks"].as_array().cloned().unwrap_or_default();
    let Some(last) = breaks.last() else { return Ok(String::new()) };
    let prior_breaks = prior.as_ref().and_then(|p| p.get("breaks")).filter(|b| !is_falsy(b));
    if let Some(pb) = prior_breaks.filter(|_| prior.as_ref().map(|p| !is_falsy(p)).unwrap_or(false)) {
        let prior_ts = pb.as_array().and_then(|a| a.last()).and_then(|b| b.get("ts")).cloned().unwrap_or(Value::Null);
        if last.get("ts").cloned().unwrap_or(Value::Null) == prior_ts {
            return Ok(String::new());
        }
    } else if py::now() - epoch(last.get("ts")).f() > FRESH_WINDOW {
        return Ok(String::new());
    }
    let why = match last.get("cause").and_then(Value::as_str).unwrap_or("") {
        "compaction" => return Ok(String::new()),
        "ttl-gap" => ": the cache had gone cold",
        "model-switch" => ": the model changed",
        "upgrade" => ": Claude Code was updated",
        _ => "",
    };
    let place = if label.is_empty() { String::new() } else { format!(" [{label}]") };
    let msg = format!("~{} tokens re-cached last turn{place}{why}", fmt_tokens(last.get("recachedTokens").unwrap_or(&Value::Null)));
    Ok(pyjson::dumps(&json!({"systemMessage": msg})))
}

/// Wake when the cache nears cold; notify only if still idle, and only for a
/// context worth compacting. A newer sleeper (the pid token) or a turn begun
/// since cancels it.
pub fn sleep_mode(session_id: &str, transcript: &Path, label: &str) -> i32 {
    let facts = read_prior(session_id).filter(|f| !is_falsy(f)).unwrap_or_else(|| json!({}));
    let stale_at = facts.get("staleAt").and_then(Value::as_f64).unwrap_or(0.0);
    let ttl = facts.get("ttl").and_then(Value::as_f64).unwrap_or(0.0);
    let context = facts.get("contextTokens").cloned().unwrap_or(Value::Null);
    let wake_at = stale_at - cold_lead(ttl);
    let now = py::now();
    if stale_at == 0.0 || wake_at <= now || context.as_f64().unwrap_or(0.0) < NOTICE_FROM {
        return 0;
    }
    let token = facts_dir().join(format!("{session_id}.sleeper"));
    let me = std::process::id().to_string();
    if std::fs::create_dir_all(facts_dir()).and_then(|_| std::fs::write(&token, &me)).is_err() {
        return 0;
    }
    let ended = facts.get("generatedAt").and_then(Value::as_f64).unwrap_or(now);
    std::thread::sleep(std::time::Duration::from_secs_f64(wake_at - now));
    if py::now() > stale_at {
        return 0;
    }
    match std::fs::read_to_string(&token) {
        Ok(t) if t.trim() == me => {}
        _ => return 0,
    }
    if !transcript.exists() || last_record_at(transcript, TAIL_BYTES, |r| is(r, "user") || is(r, "assistant")) > ended {
        return 0;
    }
    let title: String = if label.is_empty() { session_id.chars().take(8).collect() } else { label.to_string() };
    // A note file for the app's notifier (ADR 0087).
    let body = format!("{}: after that your next message re-reads all {} tokens. Compact now, or let it lapse if you're done.",
        clock_words(stale_at - py::now(), ttl), fmt_tokens(&context));
    let _ = crate::notifications::post("stale", &title, &body, "");
    0
}

/// Corpus sweep: every transcript whole, cause distribution to stdout.
fn scan(projects_dir: &Path) {
    let mut causes: Vec<(String, u64)> = Vec::new();
    let (mut n_breaks, mut n_files, mut tokens) = (0u64, 0u64, 0f64);
    let mut paths: Vec<PathBuf> = Vec::new();
    for d in std::fs::read_dir(projects_dir).into_iter().flatten().flatten() {
        if d.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        for f in std::fs::read_dir(d.path()).into_iter().flatten().flatten() {
            let n = f.file_name().to_string_lossy().into_owned();
            if n.ends_with(".jsonl") && !n.starts_with('.') {
                paths.push(f.path());
            }
        }
    }
    for path in paths {
        n_files += 1;
        let Ok(facts) = read_facts(&path, None, true) else { continue };
        for b in facts["breaks"].as_array().into_iter().flatten() {
            let cause = b["cause"].as_str().unwrap_or("").to_string();
            match causes.iter_mut().find(|(c, _)| *c == cause) {
                Some((_, n)) => *n += 1,
                None => causes.push((cause, 1)),
            }
            tokens += b["recachedTokens"].as_f64().unwrap_or(0.0);
            n_breaks += 1;
        }
    }
    println!("{n_files} transcripts, {n_breaks} breaks, {:.1}M tokens re-cached", tokens / 1e6);
    // Counter.most_common: count descending, ties in first-seen order.
    causes.sort_by_key(|x| std::cmp::Reverse(x.1));
    for (cause, count) in causes {
        println!("  {cause:14} {count}");
    }
}

pub fn main(args: &[String]) -> i32 {
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    if a.len() >= 2 && a[0] == "--scan" {
        scan(&expand_user(a[1]));
        return 0;
    }
    if a.len() >= 3 && a[0] == "--stop" {
        return match stop_mode(&expand_user(a[1]), a[2], a.get(3).copied().unwrap_or("")) {
            Ok(out) => {
                if !out.is_empty() {
                    println!("{out}");
                }
                0
            }
            Err(e) => {
                eprintln!("cachefacts: {e}");
                1
            }
        };
    }
    if a.len() >= 3 && a[0] == "--sleep" {
        return sleep_mode(a[1], &expand_user(a[2]), a.get(3).copied().unwrap_or(""));
    }
    if a.is_empty() {
        eprintln!("Cache facts from a Claude Code transcript: breaks, causes, and a staleness clock.");
        return 2;
    }
    let mut facts = match read_facts(&expand_user(a[0]), None, false) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("cachefacts: {e}");
            return 1;
        }
    };
    facts.insert("generatedAt".into(), pyjson::float(py::now()));
    if let Some(sid) = a.get(1).filter(|s| !s.is_empty()) {
        write_facts(sid, &facts);
    }
    println!("{}", pyjson::dumps_indent(&Value::Object(facts), 2));
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wrote(side: bool, m5: u64, h1: u64) -> Value {
        json!({"type": "assistant", "isSidechain": side,
               "message": {"usage": {"cache_creation": {"ephemeral_5m_input_tokens": m5, "ephemeral_1h_input_tokens": h1}}}})
    }

    #[test]
    fn the_newest_main_write_says_the_lifetime() {
        assert_eq!(written_ttl(&[wrote(false, 9, 0), wrote(false, 0, 9)]), Some(ONE_HOUR));
        assert_eq!(written_ttl(&[wrote(false, 0, 9), wrote(false, 9, 0)]), Some(FIVE_MIN));
        // A subagent's write, and a request that wrote nothing, say nothing.
        assert_eq!(written_ttl(&[wrote(false, 0, 9), wrote(true, 9, 0), wrote(false, 0, 0)]), Some(ONE_HOUR));
        assert_eq!(written_ttl(&[json!({"type": "user"})]), None);
    }

    #[test]
    fn the_clock_reads_the_same_everywhere() {
        let h = 3600.0;
        assert_eq!(clock_words(h, h), "cache 60m");
        assert_eq!(clock_words(601.0, h), "cache 11m");
        assert_eq!(clock_words(600.0, h), "cache cold in 10m");
        assert_eq!(clock_words(1.0, h), "cache cold in 1m");
        assert_eq!(clock_words(0.0, h), "cache cold");
        // A five-minute cache warns in its last half.
        assert_eq!(clock_words(151.0, 300.0), "cache 3m");
        assert_eq!(clock_words(150.0, 300.0), "cache cold in 3m");
    }

    #[test]
    fn a_session_id_never_leaves_the_facts_folder() {
        assert_eq!(stale_ms("../x", None), None);
        assert_eq!(stale_ms("", None), None);
    }

    #[test]
    fn only_a_reply_that_used_the_cache_is_a_request() {
        let p = std::env::temp_dir().join(format!("cachefacts-asked-{}.jsonl", std::process::id()));
        let at = |m: u8, read: u64| json!({"type": "assistant", "timestamp": format!("2026-12-23T10:{m:02}:00Z"), "message": {"usage": {"cache_read_input_tokens": read}}});
        // A stopped turn's request, then a local command's own reply.
        std::fs::write(&p, format!("{}\n{}\n{}\n", at(5, 900), json!({"type": "user"}), at(50, 0))).unwrap();
        assert_eq!(last_request_at(&p), iso_timestamp("2026-12-23T10:05:00Z").unwrap());
        let _ = std::fs::remove_file(&p);
    }
}
