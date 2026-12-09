//! The chat's workflow cards (app/ui/chat_cards.ts): the person's own
//! deep-plan levers, run as the person. deep-plan refuses open-gate from a
//! Claude Code session, so each command runs the engine with CLAUDECODE
//! unset and the login PATH, as land_watch.rs runs ship. Claude's own work
//! (amend, note, done) never comes here: the cards put it in the composer.

use serde_json::{json, Value};
use std::path::PathBuf;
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
    let script = crew_core::dp_engine::script().to_string_lossy().into_owned();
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
/// those lines are skipped for the "Error: …" line above them.
fn last_line(out: &str, err: &str, or: &str) -> String {
    let said = |l: &&str| {
        let t = l.trim();
        !t.is_empty() && !t.starts_with("at ") && !t.starts_with("Node.js v") && t != "^"
    };
    let pick = |s: &str| s.lines().rev().find(said).map(|l| l.trim().to_string());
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
#[tauri::command]
pub async fn flow_plan(slug: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || plan_of(&slug, &[])).await.map_err(|e| e.to_string())?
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
#[tauri::command]
pub async fn flow_open_gate(slug: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || open_gate_of(&slug, &[])).await.map_err(|e| e.to_string())?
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
#[tauri::command]
pub async fn flow_check_run(slug: String, n: u32) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || check_run_of(&slug, n, &[])).await.map_err(|e| e.to_string())?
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
#[tauri::command]
pub async fn flow_grade(slug: String, answers: Vec<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || grade_of(&slug, &answers, &[])).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let env = [("NODE", node.as_str()), ("HOME", home.as_str()), ("DEEP_PLAN_PLANS_DIR", ""), ("XDG_CACHE_HOME", home.as_str())];
        let e = plan_of("nope", &env).unwrap_err();
        assert!(e.contains("no plan nope"), "{e}");
        assert!(open_gate_of("nope", &env).is_err());
        let g = grade_of("nope", &["q1=a".into()], &env);
        assert!(g.as_ref().is_ok_and(|v| v["passed"] == false) || g.is_err(), "{g:?}");
        assert!(!dir.join(".claude/plans/nope.key.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
