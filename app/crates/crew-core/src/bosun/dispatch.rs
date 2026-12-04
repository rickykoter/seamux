//! `seamux bosun dispatch <repo> <branch> --brief-text TEXT`: hand work found in
//! the Bosun to a new workspace. It is the New workspace form's steps
//! (worktree::create) on the app's tmux backend, with the brief as Claude's
//! first message.
//!
//! It is the person's: the Bosun's settings deny it (the bosun-unattended
//! plan's outbox ADR). The Bosun writes each dispatch to its outbox
//! (outbox.rs), and a person sends it from the app's rail or with
//! `seamux bosun outbox send`, which calls `run` here with the brief they
//! read. The brief is given inline, never as a file, so what runs is what
//! was typed or shown.

use std::path::Path;

use serde_json::{json, Value};

use crate::backend::Backend;
use crate::worktree::{self, Request, Settings};

/// What the CLI was asked for.
#[derive(Debug, Default, PartialEq)]
pub struct Args {
    pub repo: String,
    pub branch: String,
    pub brief: String,
    pub json: bool,
}

pub fn parse(args: &[String]) -> Result<Args, String> {
    let mut a = Args::default();
    let mut words = Vec::new();
    let mut it = args.iter();
    while let Some(x) = it.next() {
        match x.as_str() {
            "--brief-text" => a.brief = it.next().ok_or("--brief-text wants the brief")?.clone(),
            "--brief" => return Err("--brief <file> is gone here: pass the brief inline with --brief-text. The Bosun's dispatches take a file through seamux bosun outbox add --brief <file>".into()),
            "--json" => a.json = true,
            f if f.starts_with("--") => return Err(format!("unknown flag {f}")),
            w => words.push(w.to_string()),
        }
    }
    match words.as_slice() {
        [repo, branch] => {
            a.repo = repo.clone();
            a.branch = branch.clone();
        }
        _ => return Err("dispatch <repo> <branch> --brief-text TEXT".into()),
    }
    if a.brief.trim().is_empty() {
        return Err("--brief-text TEXT: the new session's first message".into());
    }
    Ok(a)
}

/// A step's error, with the cause named when a sandbox refused it.
fn explain(e: String) -> String {
    if e.contains("Operation not permitted") {
        format!("{e}\nThis ran inside the Bosun's sandbox, which can't make a worktree. The Bosun writes a dispatch to its outbox (seamux bosun outbox add), and a person sends it.")
    } else {
        e
    }
}

/// Make the worktree and open its workspace with the brief: {path, branch, workspace}.
pub fn run(a: &Args) -> Result<Value, String> {
    let brief = a.brief.clone();
    let s = Settings::from_env();
    let r = Request { repo: a.repo.clone(), branch: a.branch.clone(), prompt: Some(brief), ..Default::default() };
    let t = crate::backend::tmux::TmuxBackend::default();
    let open = |cwd: &Path, cmd: &str| t.open_workspace(cwd, cmd);
    let made = worktree::create(&s, &r, &open, &mut |step, phase, note| {
        eprintln!("dispatch: {} {phase:?}{}", step.key(), if note.is_empty() { String::new() } else { format!(": {note}") });
    })
    .map_err(explain)?;
    Ok(json!({"path": made.path.to_string_lossy(), "branch": made.branch, "workspace": made.workspace_id.unwrap_or(made.workspace_ref)}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn it_takes_a_repo_a_branch_and_a_brief() {
        let a = parse(&v(&["shop", "fix-x", "--json", "--brief-text", "From the Bosun, log a1.\nDo x."])).unwrap();
        assert_eq!((a.repo.as_str(), a.branch.as_str(), a.brief.as_str(), a.json), ("shop", "fix-x", "From the Bosun, log a1.\nDo x.", true));
        assert!(parse(&v(&["shop", "fix-x"])).is_err(), "no brief");
        assert!(parse(&v(&["shop", "fix-x", "--brief", "/t/b.md"])).is_err(), "a brief file is refused: the prompt must show it");
        assert!(parse(&v(&["shop", "--brief-text", "b"])).is_err(), "no branch");
        assert!(parse(&v(&["shop", "x", "--brief-text", "b", "--nope"])).is_err());
    }

    #[test]
    fn a_brief_is_text_and_a_sandboxed_run_says_where_dispatch_belongs() {
        assert!(parse(&v(&["shop", "x", "--brief-text", "From the Bosun, log a1.\nRun `make test`, then $(date)."])).is_ok(), "the person's shell runs no sandbox to keep it in");
        assert!(explain("fetch failed: cannot open '.git/FETCH_HEAD': Operation not permitted".into()).contains("outbox add"));
        assert_eq!(explain("no repo shop".into()), "no repo shop");
    }
}
