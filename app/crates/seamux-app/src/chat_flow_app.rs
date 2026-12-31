//! The chat's workflow cards (app/ui/chat_cards.ts): the person's own
//! deep-plan levers, run as the person. deep-plan refuses open-gate from a
//! Claude Code session, so each command runs the engine with CLAUDECODE
//! unset and the login PATH, as land_watch.rs runs ship. Claude's own work
//! (amend, note, done) never comes here: the cards put it in the composer.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// A plan's slug as deep-plan makes them; anything else (a flag) is refused.
fn slug_ok(slug: &str) -> Result<(), String> {
    let ok = !slug.is_empty()
        && slug.len() <= 80
        && slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-');
    if ok { Ok(()) } else { Err(format!("not a plan's slug: {slug}")) }
}

/// `node deep_plan.mjs <args>` as the person: CLAUDECODE unset, the login
/// PATH, and `env` added (a test's HOME). A "NODE" entry is not exported:
/// it names the node to run, for a test whose HOME a version manager's
/// shim would not start under. Some((code, stdout, stderr)).
fn dp(args: &[&str], env: &[(&str, &str)], timeout: Duration) -> Result<(i32, String, String), String> {
    let path = format!("PATH={}", crate::shell::login_path());
    // An engine named in `env` first (a test's own checkout copy), so no
    // test leans on another's process-wide DEEP_PLAN_ENGINE.
    let script = match env.iter().find(|(k, _)| *k == "DEEP_PLAN_ENGINE").map(|(_, v)| *v).filter(|v| !v.is_empty()) {
        Some(root) => Path::new(root).join("deep_plan.mjs").to_string_lossy().into_owned(),
        None => crew_core::dp_engine::script().to_string_lossy().into_owned(),
    };
    let node = env.iter().find(|(k, _)| *k == "NODE").map(|(_, v)| *v).unwrap_or("node");
    let sets: Vec<String> = env.iter().filter(|(k, _)| *k != "NODE").map(|(k, v)| format!("{k}={v}")).collect();
    let mut argv: Vec<&str> = vec!["-u", "CLAUDECODE", path.as_str()];
    argv.extend(sets.iter().map(String::as_str));
    argv.extend([node, script.as_str()]);
    argv.extend(args);
    crew_core::py::run("env", &argv, timeout).ok_or_else(|| "deep-plan did not run (no node, or it timed out)".to_string())
}

/// The last line deep-plan wrote to stderr, else stdout: what to say.
/// An uncaught error ends in its stack and node's version, not a message:
/// those lines are skipped for the "Error: …" line above them, and so is
/// the `{ code: …, … }` block node prints after an error's stack when the
/// error carries properties (MODULE_NOT_FOUND).
fn last_line(out: &str, err: &str, or: &str) -> String {
    let said = |t: &str| !t.is_empty() && !t.starts_with("at ") && !t.starts_with("Node.js v") && t != "^";
    let pick = |s: &str| {
        let mut props = false;
        for l in s.lines().rev() {
            let mut t = l.trim();
            if props {
                // Inside the block: up to the line that opened it.
                let Some(head) = t.strip_suffix('{') else { continue };
                props = false;
                t = head.trim_end();
            } else if t == "}" {
                props = true;
                continue;
            }
            if said(t) {
                return Some(t.to_string());
            }
        }
        None
    };
    pick(err).or_else(|| pick(out)).unwrap_or_else(|| or.to_string())
}

/// Where deep-plan keeps a plan's quiz.txt (lib/state.mjs PLANS_DIR).
fn plans_dir(env: &[(&str, &str)]) -> PathBuf {
    let get = |k: &str| env.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string()).or_else(|| std::env::var(k).ok());
    if let Some(d) = get("DEEP_PLAN_PLANS_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    get("HOME").map(PathBuf::from).unwrap_or_else(crew_core::py::home).join(".claude").join("plans")
}

/// The quiz as deep-plan's quiz.txt gives it, in the page's shuffled order:
/// "Q1. [q1] prompt" then "   a) option" lines. Letters are what grade takes.
fn parse_quiz(text: &str) -> Vec<Value> {
    let mut qs: Vec<Value> = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix('Q') {
            let Some((num, after)) = rest.split_once(". [") else { continue };
            if !num.chars().all(|c| c.is_ascii_digit()) { continue }
            let Some((id, prompt)) = after.split_once("] ") else { continue };
            qs.push(json!({ "id": id, "prompt": prompt, "options": [] }));
            continue;
        }
        let t = line.trim_start();
        if line.len() == t.len() { continue }
        let mut cs = t.chars();
        let (Some(l), Some(')'), Some(' ')) = (cs.next(), cs.next(), cs.next()) else { continue };
        if !l.is_ascii_lowercase() { continue }
        if let Some(q) = qs.last_mut() {
            q["options"].as_array_mut().unwrap().push(json!({ "letter": l.to_string(), "text": cs.as_str() }));
        }
    }
    qs
}

/// One plan's row from `deep-plan status --json`, cut to what the cards
/// show: phase, gate, and each increment with its checks.
fn plan_row(all: &Value, slug: &str) -> Option<Value> {
    let r = all.as_array()?.iter().find(|r| r["slug"] == slug)?;
    let incs: Vec<Value> = r["increments"].as_array().map(|v| v.as_slice()).unwrap_or(&[]).iter().map(|i| {
        let checks: Vec<Value> = i["checks"].as_array().map(|v| v.as_slice()).unwrap_or(&[]).iter()
            .map(|c| json!({ "id": c["id"], "kind": c["kind"], "name": c["name"], "status": c["status"], "note": c["note"] }))
            .collect();
        json!({ "n": i["n"], "title": i["title"], "status": i["status"], "checks": checks })
    }).collect();
    Some(json!({ "slug": slug, "title": r["title"], "phase": r["phase"], "gate": r["gate"], "increments": incs }))
}

fn plan_of(slug: &str, env: &[(&str, &str)]) -> Result<Value, String> {
    slug_ok(slug)?;
    let (code, out, err) = dp(&["status", "--json"], env, Duration::from_secs(30))?;
    if code != 0 {
        return Err(last_line(&out, &err, "deep-plan status failed"));
    }
    let all: Value = serde_json::from_str(out.trim()).map_err(|e| format!("deep-plan status was not JSON: {e}"))?;
    let mut row = plan_row(&all, slug).ok_or_else(|| format!("no plan {slug}"))?;
    let quiz = std::fs::read_to_string(plans_dir(env).join(format!("{slug}.quiz.txt"))).map(|t| parse_quiz(&t)).unwrap_or_default();
    row["quiz"] = Value::Array(quiz);
    Ok(row)
}

/// A plan as the cards show it: its phase, gate, increments with their
/// checks, and its quiz (empty when it has none).
#[seamux_ipc::command]
pub async fn flow_plan(slug: String) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || plan_of(&slug, &[])).await.map_err(|e| e.to_string())?
}

fn open_gate_of(slug: &str, env: &[(&str, &str)]) -> Result<String, String> {
    slug_ok(slug)?;
    let (code, out, err) = dp(&["open-gate", slug], env, Duration::from_secs(30))?;
    if code != 0 {
        return Err(last_line(&out, &err, "deep-plan open-gate failed"));
    }
    Ok(last_line("", &out, "the gate is open"))
}

/// The person's Open the gate, from a gate refusal's card: logged as theirs.
#[seamux_ipc::command]
pub async fn flow_open_gate(slug: String) -> Result<String, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || open_gate_of(&slug, &[])).await.map_err(|e| e.to_string())?
}

fn check_run_of(slug: &str, n: u32, env: &[(&str, &str)]) -> Result<Value, String> {
    slug_ok(slug)?;
    let n = n.to_string();
    // Expensive checks detach; the cheap ones run here, a few minutes at most.
    // Past the limit only node is stopped, and a recipe it started may still
    // finish and record its verdict: the card's list says where each stands.
    let (code, out, err) = dp(&["check", "run", slug, &n], env, Duration::from_secs(600))
        .map_err(|_| "deep-plan check run did not finish in 10 minutes, or could not start: the list shows where each check stands".to_string())?;
    let said = last_line("", &out, "");
    if code != 0 && said.is_empty() {
        return Err(last_line(&out, &err, "deep-plan check run failed"));
    }
    // A failed check is an answer, not an error: the list says which.
    Ok(json!({ "ok": code == 0, "said": said }))
}

/// The person's Run checks, from a check card: `deep-plan check run`.
#[seamux_ipc::command]
pub async fn flow_check_run(slug: String, n: u32) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || check_run_of(&slug, n, &[])).await.map_err(|e| e.to_string())?
}

fn grade_of(slug: &str, answers: &[String], env: &[(&str, &str)]) -> Result<Value, String> {
    slug_ok(slug)?;
    if answers.is_empty() {
        return Err("no answers to grade".into());
    }
    for a in answers {
        let ok = a.split_once('=').is_some_and(|(q, l)| {
            !q.is_empty() && q.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') && !q.starts_with('-')
                && l.len() == 1 && l.chars().all(|c| c.is_ascii_lowercase())
        });
        if !ok {
            return Err(format!("an answer looks like q1=a, not {a}"));
        }
    }
    let mut args = vec!["grade", slug];
    args.extend(answers.iter().map(String::as_str));
    let (code, out, err) = dp(&args, env, Duration::from_secs(60))?;
    graded(code, &out, &err)
}

/// grade's answer: a pass, the alignment check failing (its lines say which
/// decision to reopen), or the engine's error (no plan, no key), which no
/// set of answers fixes.
fn graded(code: i32, out: &str, err: &str) -> Result<Value, String> {
    let all = format!("{out}\n{err}");
    if code != 0 && !all.contains("alignment check FAILED") {
        return Err(last_line(out, err, "deep-plan grade failed"));
    }
    let lines: Vec<String> = all.lines().map(str::trim_end).filter(|l| !l.trim().is_empty()).map(str::to_string).collect();
    Ok(json!({ "passed": code == 0, "lines": lines }))
}

/// The person's Grade, from the quiz cards: `deep-plan grade <slug> q1=a …`.
#[seamux_ipc::command]
pub async fn flow_grade(slug: String, answers: Vec<String>) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || grade_of(&slug, &answers, &[])).await.map_err(|e| e.to_string())?
}

// ---- lookout: a review's findings, and the person's ops on them ----

/// A review id as lookout makes them; anything else (a path) is refused.
fn review_id_ok(id: &str) -> Result<(), String> {
    let ok = !id.is_empty() && id.len() <= 120 && !id.starts_with(['-', '.'])
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
        && !id.contains("..");
    if ok { Ok(()) } else { Err(format!("not a review id: {id}")) }
}

/// How many of a finding's thread messages a card shows, the newest.
const THREAD_MAX: usize = 20;

/// A lookout review record cut to what the finding cards show.
fn review_cut(id: &str, r: &Value) -> Value {
    let str_of = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let findings: Vec<Value> = r["findings"].as_array().map(|v| v.as_slice()).unwrap_or(&[]).iter().filter(|f| f.is_object()).map(|f| {
        let thread = f["thread"].as_array().map(|v| v.as_slice()).unwrap_or(&[]);
        let thread: Vec<Value> = thread[thread.len().saturating_sub(THREAD_MAX)..].iter()
            .map(|m| json!({ "by": str_of(m, "by"), "text": str_of(m, "text"), "kind": str_of(m, "kind"), "to": str_of(m, "to") }))
            .collect();
        json!({
            "id": str_of(f, "id"), "severity": str_of(f, "severity"), "file": str_of(f, "file"), "line": f["line"].as_u64().unwrap_or(0),
            "summary": str_of(f, "summary"), "short": str_of(f, "short_summary"),
            "status": f.get("status").and_then(Value::as_str).unwrap_or("open"), "statusBy": str_of(f, "statusBy"),
            "thread": thread,
        })
    }).collect();
    json!({ "id": id, "title": str_of(r, "title"), "findings": findings })
}

fn review_in(dir: &std::path::Path, id: &str) -> Result<Value, String> {
    review_id_ok(id)?;
    let raw = std::fs::read(dir.join(format!("{id}.json"))).map_err(|_| format!("no review {id}"))?;
    let r: Value = serde_json::from_slice(&raw).map_err(|e| format!("review {id} is not JSON: {e}"))?;
    Ok(review_cut(id, &r))
}

/// A lookout review's findings, read from its record (no lookout process).
#[seamux_ipc::command]
pub async fn flow_review(id: String) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || review_in(&crew_board::review::reviews_dir(), &id)).await.map_err(|e| e.to_string())?
}

/// lookout serve's record: LOOKOUT_SERVE_FILE, else ~/.claude/lookout/serve.json.
fn serve_token() -> Result<String, String> {
    let f = std::env::var("LOOKOUT_SERVE_FILE").ok().filter(|s| !s.is_empty()).map(PathBuf::from)
        .unwrap_or_else(|| crew_core::py::home().join(".claude").join("lookout").join("serve.json"));
    let v: Value = serde_json::from_slice(&std::fs::read(&f).map_err(|_| "lookout serve has no record".to_string())?)
        .map_err(|_| "lookout serve's record is not JSON".to_string())?;
    v.get("token").and_then(Value::as_str).filter(|t| !t.is_empty()).map(String::from).ok_or_else(|| "lookout serve's record has no token".into())
}

/// The ops a finding card sends: lookout's page ops, recorded by:human.
const FINDING_OPS: [&str; 4] = ["comment", "resolve", "dismiss", "reopen"];

/// POST lookout's own page op to its server on `port`, as its page does:
/// the page's Origin, JSON, and the token. (status, the JSON answer).
fn post_op(port: u16, token: &str, id: &str, item: &str, op: &str, text: &str) -> Result<(u16, Value), String> {
    use std::io::{Read, Write};
    let body = serde_json::to_vec(&json!({ "t": token, "op": op, "item": item, "text": text })).map_err(|e| e.to_string())?;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(800)).map_err(|e| format!("lookout serve did not answer: {e}"))?;
    s.set_read_timeout(Some(Duration::from_secs(15))).and_then(|_| s.set_write_timeout(Some(Duration::from_secs(10)))).map_err(|e| e.to_string())?;
    let head = format!(
        "POST /review/{id} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    s.write_all(head.as_bytes()).and_then(|_| s.write_all(&body)).map_err(|e| format!("lookout serve: {e}"))?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| format!("lookout serve: {e}"))?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("lookout serve's answer had no header end")?;
    let code: u16 = String::from_utf8_lossy(&raw[..split]).split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or("lookout serve's answer had no status")?;
    let v = serde_json::from_slice(&raw[split + 4..]).unwrap_or(Value::Null);
    Ok((code, v))
}

fn finding_op_at(port: u16, token: &str, id: &str, item: &str, op: &str, text: &str) -> Result<Value, String> {
    review_id_ok(id)?;
    if !FINDING_OPS.contains(&op) {
        return Err(format!("not a finding op: {op}"));
    }
    let item_ok = !item.is_empty() && item.len() <= 16 && item.bytes().all(|b| b.is_ascii_alphanumeric());
    if !item_ok {
        return Err(format!("not a finding: {item}"));
    }
    if op == "comment" && text.trim().is_empty() {
        return Err("an empty reply says nothing".into());
    }
    let (code, v) = post_op(port, token, id, item, op, text)?;
    if code != 200 {
        let why = v.get("error").and_then(Value::as_str).unwrap_or("refused");
        return Err(format!("lookout serve refused it ({code}): {why}"));
    }
    let f = v["review"]["findings"].as_array().and_then(|fs| fs.iter().find(|f| f["id"] == item)).cloned().unwrap_or(Value::Null);
    Ok(json!({ "ok": true, "status": f.get("status").cloned().unwrap_or(Value::Null) }))
}

/// The person's Reply or Close on a finding card: lookout's page op, posted
/// to its server with its token, so lookout records it as the person's.
/// An error means the card opens the review page at the finding instead.
#[seamux_ipc::command]
pub async fn flow_finding_op(id: String, item: String, op: String, text: String) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let port = crew_board::proxy::ensure(crew_board::proxy::Plugin::Lookout)?;
        finding_op_at(port, &serve_token()?, &id, &item, &op, &text)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---- chartroom: a chart's card ----

/// The folder of chart `id`: in the room opened from the worktree `cwd`
/// sits in, else the only room that has it.
fn chart_folder(home: &str, id: &str, cwd: &str) -> Option<String> {
    chart_folder_in(home, id, cwd, false)
}

/// Whether folder `cwd` is chart room top `top` or inside it.
fn room_holds(top: &str, cwd: &str) -> bool {
    !cwd.is_empty() && (cwd == top || cwd.starts_with(&format!("{}/", top.trim_end_matches('/'))))
}

/// Chart `id`'s folder: in the room that holds `cwd`, else (unless
/// `here_only`, as for a share's guest) the only room that has it.
fn chart_folder_in(home: &str, id: &str, cwd: &str, here_only: bool) -> Option<String> {
    // An id is one folder's name, never a path: the same rule as a review id.
    if review_id_ok(id).is_err() {
        return None;
    }
    let rooms = crew_store::stores::chart_rooms(home);
    let has = |dir: &str| std::path::Path::new(dir).join(id).join("chart.json").is_file();
    let here = rooms.iter().filter(|(_, d, t)| has(d) && room_holds(t, cwd)).max_by_key(|(_, _, t)| t.len());
    let found: Vec<_> = rooms.iter().filter(|(_, d, _)| has(d)).collect();
    here.or(if found.len() == 1 && !here_only { found.first().copied() } else { None })
        .map(|(_, d, _)| format!("{}/{id}", d.trim_end_matches('/')))
}

/// Whether chart room `room` (its id, as a chart pane's path names it) is
/// one that holds folder `cwd`: a share's guest reads only those.
pub fn room_serves(room: &str, cwd: &str) -> bool {
    let home = crew_store::paths::Paths::from_env().chartroom;
    crew_store::stores::chart_rooms(&home).iter().any(|(r, _, t)| r == room && room_holds(t, cwd))
}

/// A chart's card, as the Wake's Charts shelf reads it (wake::chart_card),
/// with its Wake row's id for Open in studio (wake_open), 0 before the
/// index has it.
#[seamux_ipc::command]
pub async fn flow_chart(id: String, cwd: String) -> Result<Value, String> {
    flow_chart_in(id, cwd, false).await
}

/// flow_chart for a share's guest: only a chart in a room that holds `cwd`.
pub async fn flow_chart_here(id: String, cwd: String) -> Result<Value, String> {
    flow_chart_in(id, cwd, true).await
}

async fn flow_chart_in(id: String, cwd: String, here_only: bool) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let home = crew_store::paths::Paths::from_env().chartroom;
        let folder = chart_folder_in(&home, &id, &cwd, here_only).ok_or_else(|| format!("no chart {id} in a room chartroom lists"))?;
        let mut card = crew_board::wake::chart_card_in(&home, &folder).ok_or_else(|| format!("chart {id} could not be read"))?;
        // The id's words can match many charts' rows: look far enough for its own folder.
        let row = crew_store::read::search(&id, None, Some("chart"), 500).ok().into_iter().flatten().find(|r| r.path == folder).map(|r| r.id).unwrap_or(0);
        card["row"] = json!(row);
        Ok(card)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The chart news a chat's folder has: `chartroom news --json` (a peek,
/// so nothing is marked heard) in `cwd`, for the Send to Claude chip.
fn chart_news_in(cwd: &str, env: &[(&str, &str)]) -> Result<Value, String> {
    chart_news_run(cwd, &[], env)
}

#[seamux_ipc::command]
pub async fn chat_chart_news(cwd: String) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || chart_news_in(&cwd, &[]))
        .await
        .map_err(|e| e.to_string())?
}

// ---- chartroom: the person's words, news told, a visual kept ----

/// The ops a chart card sends, as the studio sends them (recorded by human).
/// Never a pick: only the studio picks.
const CHART_OPS: [&str; 4] = ["comment", "reply", "resolve", "reopen"];

/// The studio server chartroom recorded: (port, token).
fn chart_serve(home: &str) -> Option<(u16, String)> {
    let v: Value = serde_json::from_slice(&std::fs::read(Path::new(home).join("serve.json")).ok()?).ok()?;
    let port = v.get("port").and_then(Value::as_u64).filter(|p| *p > 0 && *p <= 65535)? as u16;
    let token = v.get("token").and_then(Value::as_str).filter(|t| !t.is_empty())?.to_string();
    Some((port, token))
}

/// Whether chartroom's own server answers on `port` (GET /health says
/// server "chartroom"), so its token never goes to another process that
/// took the port after the studio exited.
fn chart_health(port: u16) -> bool {
    use std::io::{Read, Write};
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(800)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    if write!(s, "GET /health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").is_err() {
        return false;
    }
    let mut raw = Vec::new();
    let _ = s.read_to_end(&mut raw);
    let text = String::from_utf8_lossy(&raw);
    text.split_once("\r\n\r\n").and_then(|(_, b)| serde_json::from_str::<Value>(b).ok())
        .is_some_and(|v| v.get("server").and_then(Value::as_str) == Some("chartroom"))
}

/// The port of chartroom's server for a phone's page, started when none
/// answers in the repo room `room` is of (any room, for "").
pub fn studio_port(room: &str) -> Result<u16, String> {
    let home = crew_store::paths::Paths::from_env().chartroom;
    let live = || chart_serve(&home).map(|(port, _)| port).filter(|p| chart_health(*p));
    if let Some(p) = live() {
        return Ok(p);
    }
    let (_, _, top) = crew_store::stores::chart_rooms(&home).into_iter().find(|(id, _, _)| room.is_empty() || id == room).ok_or("chartroom does not list this room")?;
    let (code, _, err) = crew_board::wake::chartroom_run(Path::new(&top), &["open", "--no-open", "--json"], &[], Duration::from_secs(20))?;
    if code != 0 {
        return Err(format!("chartroom open: {}", err.trim().lines().last().unwrap_or("failed")));
    }
    live().ok_or_else(|| "the studio did not start".into())
}

/// POST `body` to chartroom's server at `path`, as its studio page does:
/// the page's Host and Origin, JSON. Err only when nothing answered.
fn chart_post(port: u16, path: &str, body: &Value) -> Result<(u16, Value), String> {
    use std::io::{Read, Write};
    let body = serde_json::to_vec(body).map_err(|e| e.to_string())?;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(800)).map_err(|e| format!("the studio did not answer: {e}"))?;
    s.set_read_timeout(Some(Duration::from_secs(15))).and_then(|_| s.set_write_timeout(Some(Duration::from_secs(10)))).map_err(|e| e.to_string())?;
    let head = format!(
        "POST {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    s.write_all(head.as_bytes()).and_then(|_| s.write_all(&body)).map_err(|e| format!("the studio: {e}"))?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| format!("the studio: {e}"))?;
    let text = String::from_utf8_lossy(&raw);
    let code = text.split_whitespace().nth(1).and_then(|c| c.parse::<u16>().ok()).ok_or("the studio gave no status")?;
    let json = text.split_once("\r\n\r\n").and_then(|(_, b)| serde_json::from_str::<Value>(b).ok()).unwrap_or(Value::Null);
    Ok((code, json))
}

/// The person's comment, reply, resolve or reopen on chart `id` (found from
/// `cwd` as flow_chart finds it), posted to chartroom's studio server with
/// its token, so chartroom records it as the person's. `ensure` starts the
/// server in the room's worktree when none answers (chartroom open).
fn chart_op_in(home: &str, id: &str, cwd: &str, op: &Value, ensure: &dyn Fn(&str) -> Result<(), String>) -> Result<Value, String> {
    let kind = op.get("op").and_then(Value::as_str).unwrap_or("");
    if !CHART_OPS.contains(&kind) {
        return Err(format!("not an op a chart card sends: {kind}"));
    }
    let folder = chart_folder(home, id, cwd).ok_or_else(|| format!("no chart {id} in a room chartroom lists"))?;
    let dir = Path::new(&folder).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let (room, _, top) = crew_store::stores::chart_rooms(home).into_iter().find(|(_, d, _)| d.trim_end_matches('/') == dir)
        .ok_or("chartroom no longer lists this chart's room")?;
    // Only the fields an op takes, from the card: never a token or a `by`.
    let mut body = json!({ "chart": id, "op": kind });
    for k in ["version", "pane", "pin", "item", "text"] {
        if let Some(v) = op.get(k) {
            body[k] = v.clone();
        }
    }
    let path = format!("/room/{room}/api/op");
    let send = |(port, token): (u16, String)| {
        let mut b = body.clone();
        b["t"] = json!(token);
        chart_post(port, &path, &b)
    };
    // The recorded server, only when chartroom itself answers there; else
    // start it (chartroom open) and read its record again.
    let live = chart_serve(home).filter(|(port, _)| chart_health(*port));
    let serve = match live {
        Some(x) => x,
        None => {
            ensure(&top)?;
            chart_serve(home).filter(|(port, _)| chart_health(*port)).ok_or("the studio did not start")?
        }
    };
    let answer = send(serve)?;
    match answer {
        (200, v) => Ok(v),
        (code, v) => Err(format!("chartroom refused it ({code}): {}", v.get("error").and_then(Value::as_str).unwrap_or("refused"))),
    }
}

/// The card's op: chart_op_in, with chartroom open --no-open to start the studio.
#[seamux_ipc::command]
pub async fn flow_chart_op(id: String, cwd: String, op: Value) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let home = crew_store::paths::Paths::from_env().chartroom;
        let ensure = |top: &str| -> Result<(), String> {
            let (code, _, err) = crew_board::wake::chartroom_run(Path::new(top), &["open", &id, "--no-open", "--json"], &[], Duration::from_secs(20))?;
            if code == 0 { Ok(()) } else { Err(format!("chartroom open: {}", err.trim().lines().last().unwrap_or("failed"))) }
        };
        chart_op_in(&home, &id, &cwd, &op, &ensure)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `chartroom news <args> --json` in the chat's folder `cwd`.
fn chart_news_run(cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<Value, String> {
    let dir = Path::new(cwd);
    if cwd.is_empty() || !dir.is_absolute() || !dir.is_dir() {
        return Err(format!("not a folder: {cwd}"));
    }
    let mut all = vec!["news", "--json"];
    all.extend_from_slice(args);
    let (code, out, err) = crew_board::wake::chartroom_run(dir, &all, env, Duration::from_secs(10))?;
    if code != 0 {
        return Err(format!("chartroom news: {}", err.trim().lines().last().unwrap_or("failed")));
    }
    serde_json::from_str(&out).map_err(|_| "chartroom news gave no JSON".to_string())
}

/// Send to Claude: the news claimed (marked heard, as the hook marks it),
/// with the text the chat sends as the person's turn.
#[seamux_ipc::command]
pub async fn chat_chart_send(cwd: String) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || chart_news_run(&cwd, &["--claim"], &[]))
        .await
        .map_err(|e| e.to_string())?
}

/// A session id as Claude Code makes them, or "".
fn session_ok(s: &str) -> &str {
    let ok = !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    if ok { s } else { "" }
}

/// Keep a visual as a chart: its HTML to a temp file, then chartroom new,
/// add and open --no-open in the chat's folder (open lists the room, which
/// the chat needs to find the chart), the chart tagged with the chat's
/// session. The chart's id and version.
fn chart_keep_in(cwd: &str, html: &str, title: &str, kind: &str, session: &str, env: &[(&str, &str)]) -> Result<Value, String> {
    let dir = Path::new(cwd);
    if cwd.is_empty() || !dir.is_absolute() || !dir.is_dir() {
        return Err(format!("not a folder: {cwd}"));
    }
    if !["ux", "arch", "domain"].contains(&kind) {
        return Err(format!("a chart's kind is ux, arch or domain, not {kind}"));
    }
    let title: String = title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect();
    if title.is_empty() {
        return Err("a chart needs a title".into());
    }
    if let Some(why) = crew_core::chat::visual::refusal(&json!({ "html": html })) {
        return Err(why);
    }
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("regatta-keep-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let file = tmp.join("visual.html");
    let kept = (|| {
        std::fs::write(&file, html).map_err(|e| e.to_string())?;
        let mut env: Vec<(&str, &str)> = env.to_vec();
        env.push(("CLAUDE_CODE_SESSION_ID", session_ok(session)));
        let run = |args: &[&str]| -> Result<Value, String> {
            let (code, out, err) = crew_board::wake::chartroom_run(dir, args, &env, Duration::from_secs(20))?;
            if code != 0 {
                return Err(format!("chartroom {}: {}", args[0], err.trim().lines().last().unwrap_or("failed")));
            }
            serde_json::from_str(&out).map_err(|_| format!("chartroom {} gave no JSON", args[0]))
        };
        let made = run(&["new", kind, "--json", "--", &title])?;
        let id = made["chart"]["id"].as_str().ok_or("chartroom new named no chart")?.to_string();
        // The pane's label is the title, less what a pane argument cannot hold.
        let label: String = title.replace(['=', ':'], " ");
        let pane = format!("a:{label}={}", file.to_string_lossy());
        // A chart with no version is no use: retired through chartroom
        // (the app never deletes chartroom's files), and the add's error said.
        let added = run(&["add", &id, "--json", "--", &pane]).inspect_err(|_| {
            let _ = run(&["status", &id, "superseded", "--decision", "Keep as chart could not add the visual"]);
        })?;
        run(&["open", &id, "--no-open", "--json"])?;
        Ok(json!({ "id": id, "version": added["version"]["n"] }))
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    kept
}

#[seamux_ipc::command]
pub async fn chart_keep(cwd: String, html: String, title: String, kind: String, session: String) -> Result<Value, String> {
    seamux_ipc::async_runtime::spawn_blocking(move || chart_keep_in(&cwd, &html, &title, &kind, &session, &[]))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fake lookout serve on a free port: one connection, answered as
    /// lookout does (Origin and token checked), handing back what it got.
    fn fake_serve(token: &'static str) -> (u16, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut buf = vec![0u8; 8192];
            let mut got = Vec::new();
            loop {
                let n = s.read(&mut buf).unwrap_or(0);
                got.extend_from_slice(&buf[..n]);
                let t = String::from_utf8_lossy(&got).to_string();
                if let Some(at) = t.find("\r\n\r\n") {
                    let len: usize = t.lines().find_map(|l| l.strip_prefix("Content-Length: ")).and_then(|v| v.trim().parse().ok()).unwrap_or(0);
                    if got.len() >= at + 4 + len { break }
                }
                if n == 0 { break }
            }
            let req = String::from_utf8_lossy(&got).to_string();
            let origin_ok = req.contains(&format!("Origin: http://127.0.0.1:{port}\r\n"));
            let body: Value = serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap_or("")).unwrap_or(Value::Null);
            let (code, out) = if !origin_ok {
                (403, json!({ "error": "cross-origin request refused" }))
            } else if body["t"] != token {
                (403, json!({ "error": "bad token" }))
            } else {
                (200, json!({ "ok": true, "item": body["item"], "review": { "findings": [{ "id": body["item"], "status": "resolved", "statusBy": "human" }] } }))
            };
            let b = out.to_string();
            let _ = write!(s, "HTTP/1.0 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{b}", b.len());
            req
        });
        (port, h)
    }

    #[test]
    fn a_finding_op_goes_as_the_page_does() {
        let (port, h) = fake_serve("tok");
        let v = finding_op_at(port, "tok", "chat-workflow-inc3", "f2", "resolve", "").unwrap();
        assert_eq!(v["status"], "resolved");
        let req = h.join().unwrap();
        assert!(req.starts_with("POST /review/chat-workflow-inc3 HTTP/1.0\r\n"), "{req}");
        assert!(req.contains("Content-Type: application/json"));
        assert!(req.contains("\"op\":\"resolve\"") && req.contains("\"item\":\"f2\""), "{req}");
    }

    #[test]
    fn a_refused_op_says_why() {
        let (port, h) = fake_serve("tok");
        let e = finding_op_at(port, "stale", "r1", "f1", "comment", "looks fine").unwrap_err();
        assert!(e.contains("403") && e.contains("bad token"), "{e}");
        h.join().unwrap();
    }

    #[test]
    fn finding_ops_refuse_what_lookout_would_not_take() {
        assert!(finding_op_at(1, "t", "../x", "f1", "resolve", "").is_err());
        assert!(finding_op_at(1, "t", "r1", "f1", "delete", "").is_err());
        assert!(finding_op_at(1, "t", "r1", "f1/../", "resolve", "").is_err());
        assert!(finding_op_at(1, "t", "r1", "f1", "comment", "  ").is_err());
    }

    #[test]
    fn a_review_cut_to_its_cards() {
        let dir = std::env::temp_dir().join(format!("flow-review-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let thread: Vec<Value> = (0..25).map(|i| json!({ "by": "reviewer", "text": format!("m{i}") })).collect();
        std::fs::write(dir.join("r1.json"), json!({ "title": "T", "findings": [
            { "id": "f1", "severity": "major", "file": "a.rs", "line": 3, "summary": "S", "short_summary": "s", "thread": thread, "evidence": "x" },
            { "id": "f2", "severity": "minor", "status": "resolved", "statusBy": "human" } ] }).to_string()).unwrap();
        let r = review_in(&dir, "r1").unwrap();
        assert_eq!(r["findings"][0]["status"], "open");
        assert_eq!(r["findings"][0]["thread"].as_array().unwrap().len(), THREAD_MAX);
        assert_eq!(r["findings"][0]["thread"][0]["text"], "m5");
        assert!(r["findings"][0].get("evidence").is_none());
        assert_eq!(r["findings"][1]["statusBy"], "human");
        assert!(review_in(&dir, "nope").is_err());
        assert!(review_in(&dir, "../r1").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chart_news_is_a_peek_through_the_cli() {
        let root = std::env::temp_dir().join(format!("flow-news-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (home, repo) = (root.join("home"), root.join("repo"));
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let cli = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../chartroom/chartroom.mjs");
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let (h, chome, c) = (s(&home), s(&home.join(".claude/chartroom")), s(&cli));
        let env = [("HOME", h.as_str()), ("CHARTROOM_HOME", chome.as_str()), ("CHARTROOM_CLI", c.as_str()), ("CLAUDE_CODE_SESSION_ID", "")];
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success());
        let run = |args: &[&str]| crew_board::wake::chartroom_run(&repo, args, &env, Duration::from_secs(20)).unwrap();
        assert_eq!(run(&["new", "ux", "Nav"]).0, 0);
        std::fs::write(repo.join("a.html"), "<p>a</p>").unwrap();
        assert_eq!(run(&["add", "nav", "a.html"]).0, 0);
        let none = chart_news_in(&s(&repo), &env).unwrap();
        assert_eq!((none["total"].as_u64(), none["claimed"].as_bool()), (Some(0), Some(false)), "{none}");
        // The person's comment, as the studio stores it.
        std::fs::write(repo.join(".chartroom/nav/threads.json"), json!({ "v": 1, "seq": 1, "picks": [], "threads": [
            { "id": "t1", "version": 1, "pane": "a", "pin": null, "at": "2026-12-13T10:00:00Z", "by": "human", "resolved": false,
              "messages": [{ "id": "m1", "by": "human", "text": "bigger", "at": "2026-12-13T10:00:00Z" }] }] }).to_string()).unwrap();
        let n = chart_news_in(&s(&repo), &env).unwrap();
        assert_eq!((n["total"].as_u64(), n["charts"][0]["id"].as_str(), n["charts"][0]["count"].as_u64()), (Some(1), Some("nav"), Some(1)), "{n}");
        assert_eq!(chart_news_in(&s(&repo), &env).unwrap()["total"], 1, "a peek leaves it new");
        assert!(chart_news_in("relative/dir", &env).is_err() && chart_news_in("", &env).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A fake chartroom studio on a free port: one connection, answered as
    /// chartroom's server does (Host, Origin and token checked), handing back
    /// the request it got.
    fn fake_studio(token: &'static str) -> (u16, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || loop {
            let (mut s, _) = l.accept().unwrap();
            s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut buf = vec![0u8; 8192];
            let mut got = Vec::new();
            loop {
                let n = s.read(&mut buf).unwrap_or(0);
                got.extend_from_slice(&buf[..n]);
                let t = String::from_utf8_lossy(&got).to_string();
                if let Some(at) = t.find("\r\n\r\n") {
                    let len: usize = t.lines().find_map(|l| l.strip_prefix("Content-Length: ")).and_then(|v| v.trim().parse().ok()).unwrap_or(0);
                    if got.len() >= at + 4 + len { break }
                }
                if n == 0 { break }
            }
            let req = String::from_utf8_lossy(&got).to_string();
            // chartroom's /health, then the op the test is about.
            if req.starts_with("GET /health ") {
                let b = if token.is_empty() { json!({ "server": "something-else" }) } else { json!({ "ok": true, "server": "chartroom" }) }.to_string();
                let _ = write!(s, "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{b}", b.len());
                if token.is_empty() { break req }
                continue;
            }
            let body: Value = serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap_or("")).unwrap_or(Value::Null);
            let host_ok = req.contains(&format!("Host: 127.0.0.1:{port}\r\n")) && req.contains(&format!("Origin: http://127.0.0.1:{port}\r\n"));
            let (code, out) = if !host_ok { (403, json!({ "error": "cross-origin request refused" })) }
                else if body["t"] != token { (403, json!({ "error": "bad token" })) }
                else { (200, json!({ "item": "t4" })) };
            let b = out.to_string();
            let _ = write!(s, "HTTP/1.0 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{b}", b.len());
            break req;
        });
        (port, h)
    }

    /// A room with chart `nav` under a fresh home: (root, home, the repo).
    fn chart_room(name: &str) -> (PathBuf, String, PathBuf) {
        let root = std::env::temp_dir().join(format!("flow-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (home, repo) = (root.join("home"), root.join("repo"));
        std::fs::create_dir_all(repo.join(".chartroom/nav")).unwrap();
        std::fs::write(repo.join(".chartroom/nav/chart.json"), "{}").unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("rooms.json"), json!({ "0123456789ab": { "dir": repo.join(".chartroom"), "top": repo } }).to_string()).unwrap();
        (root.clone(), home.to_string_lossy().into_owned(), repo)
    }

    #[test]
    fn a_chart_op_goes_as_the_studio_sends_it() {
        let (root, home, repo) = chart_room("op");
        let (port, h) = fake_studio("tok");
        std::fs::write(Path::new(&home).join("serve.json"), json!({ "port": port, "token": "tok" }).to_string()).unwrap();
        let never = |_: &str| -> Result<(), String> { panic!("the studio answered: no start") };
        let op = json!({ "op": "comment", "version": 2, "pane": "a", "pin": { "path": "body > b", "dx": 1, "dy": 2, "text": "Go" }, "text": "bigger", "by": "agent", "t": "forged" });
        let v = chart_op_in(&home, "nav", &repo.to_string_lossy(), &op, &never).unwrap();
        assert_eq!(v["item"], "t4");
        let req = h.join().unwrap();
        assert!(req.starts_with("POST /room/0123456789ab/api/op HTTP/1.0\r\n"), "{req}");
        let body: Value = serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!((body["t"].as_str(), body["chart"].as_str(), body["pin"]["text"].as_str(), body["version"].as_u64()), (Some("tok"), Some("nav"), Some("Go"), Some(2)));
        assert!(body.get("by").is_none(), "the card never says who: the server records the person");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_chart_op_starts_the_studio_when_none_answers_and_refuses_a_pick() {
        let (root, home, repo) = chart_room("op-start");
        let cwd = repo.to_string_lossy().into_owned();
        let (port, h) = fake_studio("tok");
        let started = std::cell::Cell::new(String::new());
        let home2 = home.clone();
        let ensure = |top: &str| -> Result<(), String> {
            started.set(top.to_string());
            std::fs::write(Path::new(&home2).join("serve.json"), json!({ "port": port, "token": "tok" }).to_string()).map_err(|e| e.to_string())
        };
        let v = chart_op_in(&home, "nav", &cwd, &json!({ "op": "reply", "item": "t1", "text": "ok" }), &ensure).unwrap();
        assert_eq!((v["item"].as_str(), started.take()), (Some("t4"), cwd.clone()), "started in the room's worktree");
        h.join().unwrap();
        let no = |_: &str| -> Result<(), String> { Err("no".into()) };
        assert!(chart_op_in(&home, "nav", &cwd, &json!({ "op": "pick", "version": 1, "pane": "a" }), &no).unwrap_err().contains("not an op"));
        assert!(chart_op_in(&home, "../nav", &cwd, &json!({ "op": "reply" }), &no).is_err());
        // Another process on the recorded port: its token never goes there,
        // and the studio is started instead.
        let (port, h) = fake_studio("");
        std::fs::write(Path::new(&home).join("serve.json"), json!({ "port": port, "token": "tok" }).to_string()).unwrap();
        let e = chart_op_in(&home, "nav", &cwd, &json!({ "op": "reply", "item": "t1", "text": "x" }), &no).unwrap_err();
        assert_eq!(e, "no", "not chartroom's server: started first");
        assert!(h.join().unwrap().starts_with("GET /health "), "only the health check reached it");
        let (port, h) = fake_studio("other");
        std::fs::write(Path::new(&home).join("serve.json"), json!({ "port": port, "token": "tok" }).to_string()).unwrap();
        let e = chart_op_in(&home, "nav", &cwd, &json!({ "op": "resolve", "item": "t1" }), &no).unwrap_err();
        assert!(e.contains("403") && e.contains("bad token"), "{e}");
        h.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Keep as chart and Send to Claude through the real CLI on a temp home.
    #[test]
    fn a_visual_is_kept_as_a_chart_and_news_is_claimed() {
        let root = std::env::temp_dir().join(format!("flow-keep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (home, repo) = (root.join("home"), root.join("repo"));
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let cli = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../chartroom/chartroom.mjs");
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let (h, chome, c, cwd) = (s(&home), s(&home.join(".claude/chartroom")), s(&cli), s(&repo));
        let env = [("HOME", h.as_str()), ("CHARTROOM_HOME", chome.as_str()), ("CHARTROOM_CLI", c.as_str())];
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success());
        let sid = "0d3c2b1a-0000-4000-8000-00000000abcd";
        let k = chart_keep_in(&cwd, "<p>Revenue by month</p>", "Revenue: by month = Q4", "arch", sid, &env).unwrap();
        let id = k["id"].as_str().unwrap().to_string();
        assert_eq!(k["version"], 1, "{k}");
        let chart: Value = serde_json::from_slice(&std::fs::read(repo.join(".chartroom").join(&id).join("chart.json")).unwrap()).unwrap();
        assert_eq!((chart["kind"].as_str(), chart["session"].as_str(), chart["title"].as_str()), (Some("arch"), Some(sid), Some("Revenue: by month = Q4")));
        assert_eq!(chart["versions"][0]["panes"][0]["key"], "a");
        let pane = std::fs::read_to_string(repo.join(".chartroom").join(&id).join("v1/a.html")).unwrap();
        assert_eq!(pane, "<p>Revenue by month</p>");
        let rooms = crew_store::stores::chart_rooms(&chome);
        assert!(rooms.iter().any(|(_, d, _)| d.ends_with("/.chartroom")), "open listed the room: {rooms:?}");
        assert!(chart_keep_in(&cwd, "<p>x</p>", "T", "pie", "", &env).is_err() && chart_keep_in(&cwd, "<p>x</p>", "  ", "ux", "", &env).is_err());
        assert!(chart_keep_in(&cwd, "", "T", "ux", "", &env).is_err(), "an empty visual is refused");
        // The person's comment, then Send to Claude's claim: told once.
        std::fs::write(repo.join(".chartroom").join(&id).join("threads.json"), json!({ "v": 1, "seq": 1, "picks": [], "threads": [
            { "id": "t1", "version": 1, "pane": "a", "pin": null, "at": "2026-12-13T10:00:00Z", "by": "human", "resolved": false,
              "messages": [{ "id": "m1", "by": "human", "text": "add Q1", "at": "2026-12-13T10:00:00Z" }] }] }).to_string()).unwrap();
        let sent = chart_news_run(&cwd, &["--claim"], &env).unwrap();
        assert!(sent["claimed"].as_bool() == Some(true) && sent["text"].as_str().unwrap().contains("\"add Q1\""), "{sent}");
        assert_eq!(chart_news_in(&cwd, &env).unwrap()["total"], 0, "claimed: nothing new is left");
        let _ = crew_board::wake::chartroom_run(&repo, &["serve", "--stop"], &env, Duration::from_secs(10));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_chart_is_found_in_its_room() {
        let root = std::env::temp_dir().join(format!("flow-chart-{}", std::process::id()));
        let (a, b) = (root.join("a/.chartroom"), root.join("b/.chartroom"));
        for d in [&a, &b] {
            std::fs::create_dir_all(d.join("flow")).unwrap();
            std::fs::write(d.join("flow/chart.json"), "{}").unwrap();
        }
        std::fs::create_dir_all(a.join("only-a")).unwrap();
        std::fs::write(a.join("only-a/chart.json"), "{}").unwrap();
        let home = root.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        std::fs::write(home.join("rooms.json"), json!({
            "ra": { "dir": s(&a), "top": s(&root.join("a")) }, "rb": { "dir": s(&b), "top": s(&root.join("b")) } }).to_string()).unwrap();
        let h = s(&home);
        assert_eq!(chart_folder(&h, "flow", &s(&root.join("b/app"))), Some(format!("{}/flow", s(&b))));
        assert_eq!(chart_folder(&h, "flow", "/elsewhere"), None, "two rooms have it and the cwd is in neither");
        assert_eq!(chart_folder(&h, "only-a", "/elsewhere"), Some(format!("{}/only-a", s(&a))));
        // A share's guest never gets the fallback to another workspace's room.
        assert_eq!(chart_folder_in(&h, "only-a", "/elsewhere", true), None);
        assert_eq!(chart_folder_in(&h, "flow", &s(&root.join("b/app")), true), Some(format!("{}/flow", s(&b))));
        assert_eq!(chart_folder(&h, "none", ""), None);
        // A path is never a chart id, even one that leads to a chart.json.
        assert_eq!(chart_folder(&h, "../a/only-a", "/elsewhere"), None);
        assert_eq!(chart_folder(&h, "only-a/..", "/elsewhere"), None);
        assert_eq!(chart_folder(&h, ".", "/elsewhere"), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn slugs_and_flags() {
        assert!(slug_ok("chat-workflow").is_ok());
        assert!(slug_ok("--force").is_err());
        assert!(slug_ok("a b").is_err());
        assert!(slug_ok("../x").is_err());
        assert!(slug_ok("").is_err());
    }

    #[test]
    fn quiz_text_in_page_order() {
        let t = "Alignment check — T\nplan: p\n\nQ1. [q1] What happens when X?\n   a) one) thing\n   b) two\n\nQ2. [q-two] Then?\n   a) yes\n   b) no\n   c) maybe\n\nAnswer every question, then run:\n\n  deep-plan grade p q1=<letter>\n";
        let q = parse_quiz(t);
        assert_eq!(q.len(), 2);
        assert_eq!(q[0]["id"], "q1");
        assert_eq!(q[0]["prompt"], "What happens when X?");
        assert_eq!(q[0]["options"][0]["text"], "one) thing");
        assert_eq!(q[1]["id"], "q-two");
        assert_eq!(q[1]["options"].as_array().unwrap().len(), 3);
        assert_eq!(q[1]["options"][2]["letter"], "c");
        assert!(parse_quiz("This plan carries no quiz.\n").is_empty());
    }

    #[test]
    fn a_status_row_cut_to_the_cards() {
        let all = json!([{ "slug": "other" }, { "slug": "p", "title": "T", "phase": "implementing", "gate": { "allow": true },
            "increments": [{ "n": 1, "title": "one", "status": "done", "obs": "x",
                "checks": [{ "id": "c1", "kind": "test", "name": "probe", "status": "pass", "note": "ok", "recipe": "r", "ran": {} }] }] }]);
        let r = plan_row(&all, "p").unwrap();
        assert_eq!(r["increments"][0]["checks"][0]["status"], "pass");
        assert!(r["increments"][0]["checks"][0].get("recipe").is_none());
        assert!(r["increments"][0].get("obs").is_none());
        assert!(plan_row(&all, "none").is_none());
    }

    #[test]
    fn a_crash_says_its_error_not_its_stack() {
        let crash = "/x/deep_plan.mjs:120\n  throw e;\n  ^\n\nSyntaxError: Unexpected token } in JSON at position 3\n    at JSON.parse (<anonymous>)\n    at readState (/x/lib/state.mjs:40:15)\n    at node:internal/main/run_main_module:28:49\n\nNode.js v26.3.0\n";
        assert_eq!(last_line("", crash, "failed"), "SyntaxError: Unexpected token } in JSON at position 3");
        // deep_plan.mjs's own handler prints e.stack: the message, then frames.
        assert_eq!(last_line("", "Error: state lock is held\n    at lock (/x/lib/state.mjs:9:3)\n    at main (/x/deep_plan.mjs:8230:1)\n", "failed"), "Error: state lock is held");
        assert_eq!(last_line("", "deep-plan: no plan x\n", "failed"), "deep-plan: no plan x");
        // An error with properties: node prints them in a block after the stack.
        let missing = "node:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\nError: Cannot find module '/h/.claude/skills/deep-plan/deep_plan.mjs'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)\n    at node:internal/main/run_main_module:28:49 {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}\n\nNode.js v24.11.0\n";
        assert_eq!(last_line("", missing, "failed"), "Error: Cannot find module '/h/.claude/skills/deep-plan/deep_plan.mjs'");
        // A block opened on the error's own line (no stack) keeps that line.
        assert_eq!(last_line("", "Error: busy {\n  code: 'EBUSY'\n}\n", "failed"), "Error: busy");
        assert_eq!(last_line("done\n", "", "failed"), "done");
        assert_eq!(last_line("", "", "failed"), "failed");
    }

    #[test]
    fn a_failed_grade_is_not_an_engine_error() {
        let f = graded(1, "", "alignment check FAILED — 1 of 2:\n  ✗ q1: why\n    reopen the decision: D1\n").unwrap();
        assert_eq!(f["passed"], false);
        assert!(f["lines"].as_array().unwrap().len() >= 2);
        assert_eq!(graded(0, "alignment check passed\n", "").unwrap()["passed"], true);
        let e = graded(1, "", "deep-plan: no answer key for p\n").unwrap_err();
        assert!(e.contains("no answer key"), "{e}");
    }

    #[test]
    fn bad_answers_never_reach_the_engine() {
        let env = [("HOME", "/nonexistent-home")];
        assert!(grade_of("p", &[], &env).is_err());
        assert!(grade_of("p", &["--force".into()], &env).is_err());
        assert!(grade_of("p", &["q1=ab".into()], &env).is_err());
        assert!(grade_of("--force", &["q1=a".into()], &env).is_err());
        assert!(check_run_of("-x", 1, &env).is_err());
        assert!(open_gate_of("--all", &env).is_err());
    }

    /// The engine itself, on a throwaway HOME (L10): no plan is known
    /// there, so each command says so and touches nothing of the person's.
    #[test]
    fn against_a_temp_home() {
        // node's own binary, found under the real HOME (a shim needs it).
        let Some(node) = crew_core::py::run("node", &["-p", "process.execPath"], Duration::from_secs(10))
            .filter(|(c, _, _)| *c == 0)
            .map(|(_, o, _)| o.trim().to_string())
        else {
            return; // no node here: nothing to run the engine with
        };
        let dir = std::env::temp_dir().join(format!("flow-app-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let home = dir.to_string_lossy().into_owned();
        // This checkout's engine and its own state, all through `env`: no
        // engine under a CI runner's HOME, and another test's process-wide
        // DEEP_PLAN_ENGINE (land_watch) is set only some of the time.
        let engine = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../deep-plan").to_string_lossy().into_owned();
        let state = dir.join("state").to_string_lossy().into_owned();
        let pointer = dir.join("engine.json").to_string_lossy().into_owned();
        let env = [
            ("NODE", node.as_str()),
            ("HOME", home.as_str()),
            ("DEEP_PLAN_ENGINE", engine.as_str()),
            ("DEEP_PLAN_STATE_DIR", state.as_str()),
            ("DEEP_PLAN_ENGINE_FILE", pointer.as_str()),
            ("DEEP_PLAN_PLANS_DIR", ""),
            ("XDG_CACHE_HOME", home.as_str()),
        ];
        let e = plan_of("nope", &env).unwrap_err();
        assert!(e.contains("no plan nope"), "{e}");
        assert!(open_gate_of("nope", &env).is_err());
        let g = grade_of("nope", &["q1=a".into()], &env);
        assert!(g.as_ref().is_ok_and(|v| v["passed"] == false) || g.is_err(), "{g:?}");
        assert!(!dir.join(".claude/plans/nope.key.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
