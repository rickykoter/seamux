//! Restarting tmux panes lost with their server (docs/adr/0051): a pane
//! lost with its tmux server (a reboot) is offered a restart, `claude
//! --resume` in a new session that keeps the pane's id.
//!
//! (The moves between cmux and tmux that ADR 0051 also described went with
//! the cmux backend.)

use serde_json::{json, Value};

use super::tmux::TmuxBackend;
use crate::status::Pane;

/// What a move does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Move {
    /// A tmux pane lost with its server, started again with its id.
    Restart,
}

/// One session the app can restart.
#[derive(Clone, Debug, PartialEq)]
pub struct Offer {
    pub kind: Move,
    /// The registry's pane id.
    pub pane: String,
    pub ws: String,
    pub title: String,
    pub cwd: String,
    /// The Claude session id from the pane's file, "" when there is none.
    pub claude: String,
    /// The pane file's state: working, needs_input, idle, ended, or "".
    pub state: String,
    /// Working or waiting on an answer: the restart waits.
    pub busy: bool,
    /// Its worktree is tucked: the banner counts it without naming it, and
    /// Restart all brings it back still hidden.
    pub tucked: bool,
    /// What the pane's file says it ran, so the restart runs it again.
    pub harness: Option<String>,
    pub profile: Option<String>,
    pub ungated: bool,
}

impl Move {
    pub fn name(self) -> &'static str {
        match self {
            Move::Restart => "restart",
        }
    }
}

impl Offer {
    /// What the app's page gets.
    pub fn to_json(&self) -> Value {
        json!({"kind": self.kind.name(), "pane": self.pane, "ws": self.ws, "title": self.title, "cwd": self.cwd,
               "claude": self.claude, "state": self.state, "busy": self.busy, "tucked": self.tucked})
    }
}

/// Gone tmux panes to restart: each with a Claude session id to resume.
/// A gone pane runs nothing, so none is busy. `tucked` says, by a pane's
/// cwd, whether its worktree is tucked.
pub fn restart_offers(
    gone: &[(String, String, String)],
    titles: &dyn Fn(&str) -> String,
    pane: &dyn Fn(&str) -> Option<Pane>,
    tucked: &dyn Fn(&str) -> bool,
) -> Vec<Offer> {
    gone.iter()
        .filter_map(|(id, ws, cwd)| {
            let p = pane(id)?;
            (!p.session.is_empty()).then(|| Offer {
                kind: Move::Restart,
                pane: id.clone(),
                ws: ws.clone(),
                title: titles(ws),
                cwd: cwd.clone(),
                claude: p.session.clone(),
                state: String::new(),
                busy: false,
                tucked: tucked(cwd),
                harness: p.harness.clone(),
                profile: p.profile.clone(),
                ungated: p.ungated,
            })
        })
        .collect()
}

/// The marked line that resumes an offer's session on the harness its
/// pane ran, refusing an id that is not one.
pub fn resume_line(o: &Offer) -> Result<String, String> {
    let mut ran = Pane::new(&o.ws, &o.pane);
    ran.harness = o.harness.clone();
    ran.profile = o.profile.clone();
    ran.ungated = o.ungated;
    crate::harness::resume_for(Some(&ran), Some(&o.claude), (!o.cwd.is_empty()).then(|| std::path::Path::new(&o.cwd)))
}

/// Carry out one offer. `t` is the app's tmux backend. A busy session is
/// refused (the caller asks again once it is idle).
pub fn apply(t: &TmuxBackend, o: &Offer) -> Result<String, String> {
    if o.busy {
        return Err(format!("{} is busy ({}): it restarts once it is idle", o.title, o.state));
    }
    match o.kind {
        Move::Restart => {
            t.restart(&o.pane, &resume_line(o)?)?;
            Ok(format!("restarted {}", o.title))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S1: &str = "F78F1E8A-F94E-4422-8F8B-B15387C90726";
    const S2: &str = "0AEE75E6-5F6B-4515-B674-AF22A01CE166";
    const W1: &str = "C2D4A7B2-568F-4F00-9E7D-2370D7200176";
    const C1: &str = "68223d51-cb14-450c-b001-044899829c24";

    fn pane(state: &str) -> Pane {
        Pane::from_json(&json!({"ws": W1, "surface": S1, "session": C1, "state": state})).unwrap()
    }

    #[test]
    fn a_dead_registry_pane_is_offered_a_resume_from_its_pane_file() {
        let gone = vec![(S1.to_string(), W1.to_string(), "/w".to_string()), (S2.to_string(), W1.to_string(), "/w".to_string())];
        let o = restart_offers(&gone, &|_| "shop".into(), &|s| (s == S1).then(|| pane("idle")), &|_| false);
        assert_eq!(o.len(), 1, "S2 has no session id to resume");
        assert_eq!((o[0].kind, o[0].pane.as_str(), o[0].busy), (Move::Restart, S1, false));
        let line = resume_line(&o[0]).unwrap();
        assert!(line.contains("models mark --agent claude --harness claude; "), "{line}");
        assert!(line.ends_with(&format!("; claude --resume {C1}")), "{line}");
        let mut bad = o[0].clone();
        bad.claude = "x; rm -rf /".into();
        assert!(resume_line(&bad).is_err(), "only a session id reaches the command line");
    }

    #[test]
    fn a_tucked_worktree_s_pane_is_offered_marked_tucked() {
        let gone = vec![(S1.to_string(), W1.to_string(), "/w/hidden".to_string()), (S2.to_string(), W1.to_string(), "/w/shown".to_string())];
        let o = restart_offers(&gone, &|_| "shop".into(), &|_| Some(pane("idle")), &|cwd| cwd == "/w/hidden");
        assert_eq!(o.iter().map(|x| (x.pane.as_str(), x.tucked)).collect::<Vec<_>>(), vec![(S1, true), (S2, false)]);
        assert_eq!(o[0].to_json()["tucked"], json!(true), "the page reads it");
    }

    #[test]
    fn a_busy_offer_is_refused_and_nothing_is_written() {
        let gone = vec![(S1.to_string(), W1.to_string(), "/w".to_string())];
        let mut o = restart_offers(&gone, &|_| "shop".into(), &|_| Some(pane("idle")), &|_| false).remove(0);
        o.busy = true;
        o.state = "working".into();
        let dir = std::path::PathBuf::from(format!("/tmp/sx-mig-busy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let t = TmuxBackend::at(dir.clone());
        assert!(apply(&t, &o).unwrap_err().contains("busy"));
        assert!(!dir.join("workspaces.json").exists(), "nothing written");
    }
}
