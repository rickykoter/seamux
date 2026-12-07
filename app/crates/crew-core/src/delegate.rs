//! `seamux delegate <harness|profile> [--wait] [--model M] [--ungated] [--dir D] PROMPT`
//!
//! Hands a prompt to another harness from the caller's worktree. With
//! `--wait` it runs that harness headless, in its read-only mode, and prints
//! only the final answer: a Claude session uses it through Bash like a
//! subagent on another vendor. Without it, a child pane opens in the
//! caller's workspace running the harness on the prompt. Both refuse a
//! worktree a live deep-plan guards unless `--ungated` is passed, since the
//! plan's gate is a Claude Code hook no other CLI runs.

use crate::harness::{self, Kind, Registry, Request};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const USAGE: &str = "usage: seamux delegate <harness|profile> [--wait [--timeout SECS]] [--model M] [--ungated] [--dir D] PROMPT";

/// How long `--wait` lets a run go before it kills it, unless --timeout says.
pub const WAIT_SECS: u64 = 600;

#[derive(Debug, Default, PartialEq)]
pub struct Args {
    pub name: String,
    pub prompt: String,
    pub wait: bool,
    pub model: Option<String>,
    pub ungated: bool,
    pub dir: Option<PathBuf>,
    pub timeout: Option<u64>,
}

pub fn parse(args: &[String]) -> Result<Args, String> {
    let mut a = Args::default();
    let mut words = Vec::new();
    let mut it = args.iter();
    while let Some(x) = it.next() {
        match x.as_str() {
            "--wait" => a.wait = true,
            "--ungated" => a.ungated = true,
            "--model" => a.model = Some(it.next().ok_or("--model needs a model")?.clone()),
            "--dir" => a.dir = Some(PathBuf::from(it.next().ok_or("--dir needs a directory")?)),
            "--timeout" => {
                let t = it.next().and_then(|t| t.parse::<u64>().ok()).filter(|t| *t > 0).ok_or("--timeout needs a number of seconds")?;
                a.timeout = Some(t);
            }
            "--" => words.extend(it.by_ref().cloned()),
            f if f.starts_with("--") => return Err(format!("unknown flag {f}")),
            w => words.push(w.to_string()),
        }
    }
    let mut w = words.into_iter();
    a.name = w.next().filter(|n| !n.trim().is_empty()).ok_or(USAGE)?;
    a.prompt = w.collect::<Vec<_>>().join(" ");
    if a.prompt.trim().is_empty() {
        return Err(format!("delegate {} needs a prompt", a.name));
    }
    Ok(a)
}

/// The final answer in a headless run's output, or why there is none.
/// Claude prints one object (`result`, `is_error`); agy one object
/// (`response`, `status` SUCCESS); OpenCode one event a line, whose answer
/// is the text of its last step (a last step with none stopped mid-work).
/// An empty answer is no answer.
pub fn final_answer(kind: Kind, out: &str) -> Result<String, String> {
    let a = answer_of(kind, out)?;
    if a.is_empty() { Err("it wrote no answer".into()) } else { Ok(a) }
}

fn answer_of(kind: Kind, out: &str) -> Result<String, String> {
    let obj = || serde_json::from_str::<Value>(out.trim()).map_err(|_| format!("no answer in its output: {}", head(out)));
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
    match kind {
        Kind::Claude => {
            let v = obj()?;
            if v.get("is_error").and_then(Value::as_bool) == Some(true) {
                return Err(format!("claude failed: {}", head(&text(&v, "result"))));
            }
            Ok(text(&v, "result"))
        }
        Kind::Agy => {
            let v = obj()?;
            match v.get("status").and_then(Value::as_str) {
                Some("SUCCESS") => Ok(text(&v, "response")),
                s => Err(format!("agy ended {}: {}", s.unwrap_or("with no status"), head(&text(&v, "response")))),
            }
        }
        Kind::OpenCode => {
            let mut step = String::new();
            for l in out.lines() {
                let Ok(e) = serde_json::from_str::<Value>(l) else { continue };
                match e.get("type").and_then(Value::as_str) {
                    Some("step_start") => step.clear(),
                    Some("text") => step.push_str(e.get("part").and_then(|p| p.get("text")).and_then(Value::as_str).unwrap_or("")),
                    Some("error") => {
                        let err = e.get("error").cloned().unwrap_or(Value::Null);
                        let ty = err.get("type").and_then(Value::as_str).unwrap_or("error");
                        return Err(format!("opencode failed: {ty}"));
                    }
                    _ => {}
                }
            }
            let last = step.trim().to_string();
            if last.is_empty() { Err("opencode stopped before its last step wrote an answer".into()) } else { Ok(last) }
        }
        Kind::Generic => Err("a generic harness has no headless mode regatta knows".into()),
    }
}

fn head(s: &str) -> String {
    let s = s.trim();
    s.chars().take(300).collect()
}

/// What delegate decided to run: the line, and for `--wait` the kind whose
/// output it reads. Refusals come back as Err.
pub fn plan_run(a: &Args, reg: &Registry, top: &Path, plan: Option<&str>) -> Result<(String, Option<Kind>, Vec<String>), String> {
    let pick = reg.pick(Some(&a.name))?;
    // A sandboxed worktree's files are the sandbox's: no other vendor on
    // the host works on them (D8).
    if let Some(why) = harness::refusal(&pick, harness::sandboxed(top), top, plan, a.ungated) {
        return Err(why);
    }
    if a.wait {
        let l = pick.headless_line(&a.prompt, a.model.as_deref(), true)?;
        // The headless run has no models mark: link a configDir here.
        for n in harness::prepare_notes(&pick) {
            eprintln!("delegate: {n}");
        }
        return Ok((l.line, Some(pick.harness.kind), l.notes));
    }
    let l = pick.launch_line(&Request { prompt: Some(&a.prompt), model: a.model.as_deref(), ..Default::default() });
    Ok((l.marked_line(a.ungated), None, l.notes))
}

/// Run `line` through sh in `dir`, its stdout captured and stderr passed
/// on, for at most `limit`: (exit code, stdout), the code None when the
/// limit stopped it. The run is its own process group, so a stop takes the
/// CLI's children with it.
fn run_for(line: &str, dir: &Path, limit: std::time::Duration) -> Result<(Option<i32>, String), String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    // Not the caller's pane: a hook of the headless CLI (agy's, Claude's)
    // writes the pane file SEAMUX_PANE_ID names, and that is the caller's.
    let mut child = Command::new("/bin/sh").args(["-c", line]).current_dir(dir)
        .env_remove("SEAMUX_PANE_ID").env_remove("SEAMUX_WORKSPACE_ID")
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::inherit())
        .process_group(0).spawn().map_err(|e| e.to_string())?;
    let mut so = child.stdout.take().ok_or("no stdout")?;
    let reader = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = so.read_to_end(&mut b);
        String::from_utf8_lossy(&b).into_owned()
    });
    let start = std::time::Instant::now();
    let code = loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            break Some(st.code().unwrap_or(-1));
        }
        if start.elapsed() >= limit {
            break None;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    };
    // On every path: whatever the CLI left behind in its group (a server,
    // a watcher) would hold stdout open and the read below would never end.
    // SAFETY: kill(2) on our own child's process group; ESRCH once it is empty.
    unsafe {
        libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
    }
    let _ = child.wait();
    let out = reader.join().unwrap_or_default();
    Ok((code, out))
}

pub fn main(args: &[String]) -> i32 {
    let a = match parse(args) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("delegate: {e}");
            return 2;
        }
    };
    let run = || -> Result<String, String> {
        let dir = match &a.dir {
            Some(d) => d.clone(),
            None => std::env::current_dir().map_err(|e| e.to_string())?,
        };
        let (top, _, _) = crate::workspace_open::worktree_facts(&dir)?;
        let reg = Registry::load(Some(&top))?;
        let (line, kind, notes) = plan_run(&a, &reg, &top, harness::guarding_plan(&top).as_deref())?;
        for n in &notes {
            eprintln!("delegate: {n}");
        }
        match kind {
            Some(kind) => {
                let secs = a.timeout.unwrap_or(WAIT_SECS);
                let (code, out) = run_for(&line, &top, std::time::Duration::from_secs(secs))?;
                let code = code.ok_or_else(|| format!("{} ran past {secs}s and was stopped (--timeout sets the limit)", a.name))?;
                let answer = final_answer(kind, &out);
                match (code, answer) {
                    (0, answer) => answer,
                    (c, Ok(said)) => Err(format!("{} exited {c}; it said: {}", a.name, head(&said))),
                    (c, Err(e)) => Err(format!("{} exited {c}: {e}", a.name)),
                }
            }
            None => {
                let (_, b) = crate::backend::pick();
                let b = b?;
                // The caller's own workspace when it runs in one; else the
                // one working in this worktree.
                let (ws, pane) = match crate::ident::workspace_id() {
                    Some(ws) => {
                        let p = b.start_session(&ws, &top.to_string_lossy(), &line)?;
                        (ws, p)
                    }
                    None => {
                        let p = crate::workspace_open::pane_for(b.as_ref(), &top, &line)?;
                        (p.workspace, p.pane)
                    }
                };
                Ok(format!("opened pane {pane} in {ws} running {}", a.name))
            }
        }
    };
    match run() {
        Ok(out) => {
            println!("{out}");
            0
        }
        Err(e) => {
            eprintln!("delegate: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parses_a_name_flags_and_the_prompt() {
        let a = parse(&s(&["opencode", "--wait", "--model", "opencode/x-free", "what", "is", "this?"])).unwrap();
        assert_eq!((a.name.as_str(), a.prompt.as_str(), a.wait, a.model.as_deref()), ("opencode", "what is this?", true, Some("opencode/x-free")));
        let a = parse(&s(&["agy", "--ungated", "--", "--not-a-flag"])).unwrap();
        assert!(a.ungated && a.prompt == "--not-a-flag");
        assert!(parse(&s(&["opencode"])).unwrap_err().contains("needs a prompt"));
        assert!(parse(&s(&[])).is_err());
        assert!(parse(&s(&["agy", "--bogus", "x"])).unwrap_err().contains("--bogus"));
        assert_eq!(parse(&s(&["agy", "--wait", "--timeout", "30", "x"])).unwrap().timeout, Some(30));
        assert!(parse(&s(&["agy", "--timeout", "0", "x"])).is_err());
    }

    #[test]
    fn final_answers_come_from_each_clis_output() {
        assert_eq!(final_answer(Kind::Claude, r#"{"result":" 4 ","is_error":false}"#).unwrap(), "4");
        assert!(final_answer(Kind::Claude, r#"{"result":"boom","is_error":true}"#).unwrap_err().contains("boom"));
        assert_eq!(final_answer(Kind::Agy, r#"{"status":"SUCCESS","response":"hi"}"#).unwrap(), "hi");
        assert!(final_answer(Kind::Agy, r#"{"status":"FAILED","response":""}"#).unwrap_err().contains("FAILED"));
        let oc = [
            r#"{"type":"step_start"}"#,
            r#"{"type":"text","part":{"text":"Let me look."}}"#,
            r#"{"type":"tool_use","part":{"tool":"read"}}"#,
            r#"{"type":"step_finish"}"#,
            r#"{"type":"step_start"}"#,
            r#"{"type":"text","part":{"text":"It is "}}"#,
            r#"{"type":"text","part":{"text":"a README."}}"#,
            r#"{"type":"step_finish"}"#,
        ].join("\n");
        assert_eq!(final_answer(Kind::OpenCode, &oc).unwrap(), "It is a README.");
        let stopped = [r#"{"type":"step_start"}"#, r#"{"type":"text","part":{"text":"Let me look."}}"#, r#"{"type":"step_finish"}"#, r#"{"type":"step_start"}"#, r#"{"type":"tool_use","part":{"tool":"read"}}"#].join("\n");
        assert!(final_answer(Kind::OpenCode, &stopped).is_err(), "an earlier step's narration is no answer");
        assert!(final_answer(Kind::Claude, r#"{"result":"  ","is_error":false}"#).is_err(), "an empty result is no answer");
        assert!(final_answer(Kind::Agy, r#"{"status":"SUCCESS","response":""}"#).is_err());
        assert_eq!(final_answer(Kind::OpenCode, r#"{"type":"error","error":{"type":"provider.quota"}}"#).unwrap_err(), "opencode failed: provider.quota");
        assert!(final_answer(Kind::OpenCode, "").is_err());
        assert!(final_answer(Kind::Claude, "not json").unwrap_err().contains("no answer"));
    }

    #[test]
    fn wait_runs_read_only_and_a_plan_root_needs_ungated() {
        let reg = Registry::load_from(None, None).unwrap();
        let top = Path::new("/w/x");
        let a = parse(&s(&["opencode", "--wait", "why?"])).unwrap();
        let (line, kind, _) = plan_run(&a, &reg, top, None).unwrap();
        assert_eq!((line.as_str(), kind), ("opencode run --format json --agent plan 'why?'", Some(Kind::OpenCode)));
        assert!(plan_run(&a, &reg, top, Some("p")).unwrap_err().contains("--ungated"));
        let u = parse(&s(&["agy", "--wait", "--ungated", "why?"])).unwrap();
        assert_eq!(plan_run(&u, &reg, top, Some("p")).unwrap().0, "agy -p 'why?' --output-format json --mode plan");
        let c = parse(&s(&["claude", "--wait", "why?"])).unwrap();
        assert!(plan_run(&c, &reg, top, Some("p")).unwrap().0.contains("--permission-mode plan"), "Claude runs the gate itself");
        let pane = parse(&s(&["opencode", "fix it"])).unwrap();
        let (line, kind, _) = plan_run(&pane, &reg, top, None).unwrap();
        assert!(kind.is_none() && line.contains(" models mark --agent opencode --harness opencode; opencode --prompt 'fix it'"), "{line}");
        assert!(plan_run(&parse(&s(&["nope", "x"])).unwrap(), &reg, top, None).is_err());
    }

    #[test]
    fn a_wait_run_is_stopped_at_its_limit_with_its_children() {
        let d = std::env::temp_dir();
        let (code, out) = run_for("echo hi; exit 3", &d, std::time::Duration::from_secs(5)).unwrap();
        assert_eq!((code, out.trim()), (Some(3), "hi"));
        let t = std::time::Instant::now();
        let (code, _) = run_for("sleep 30 & sleep 30", &d, std::time::Duration::from_millis(300)).unwrap();
        assert_eq!(code, None);
        assert!(t.elapsed() < std::time::Duration::from_secs(5), "the background sleep held the pipe: the group was not killed");
        let t = std::time::Instant::now();
        let (code, out) = run_for("sleep 30 & echo done", &d, std::time::Duration::from_secs(20)).unwrap();
        assert_eq!((code, out.trim()), (Some(0), "done"));
        assert!(t.elapsed() < std::time::Duration::from_secs(5), "a child left running after the CLI exited held the pipe");
    }

}
