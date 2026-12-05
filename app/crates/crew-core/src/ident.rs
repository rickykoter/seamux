//! Which workspace and pane this process belongs to.
//!
//! The app's tmux sets SEAMUX_WORKSPACE_ID and SEAMUX_PANE_ID in every
//! session it starts. A CMUX_* id a process inherited is not read.

/// The workspace: SEAMUX_WORKSPACE_ID.
pub fn workspace_id() -> Option<String> {
    workspace_id_in(&env)
}

/// The pane: SEAMUX_PANE_ID, else "".
pub fn pane_id() -> String {
    pane_id_in(&env)
}

fn env(k: &str) -> Option<String> {
    crate::py::env_or(k)
}

/// `workspace_id`, reading variables through `get` (tests pass a map).
pub fn workspace_id_in(get: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    get("SEAMUX_WORKSPACE_ID")
}

/// `pane_id`, reading variables through `get`.
pub fn pane_id_in(get: &dyn Fn(&str) -> Option<String>) -> String {
    get("SEAMUX_PANE_ID").unwrap_or_default()
}

/// Whether `s` is a UUID in its 8-4-4-4-12 hex form: a workspace, pane or
/// session id. Either case.
pub fn is_uuid(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    let lens = [8, 4, 4, 4, 12];
    parts.len() == 5
        && parts.iter().zip(lens).all(|(p, n)| p.len() == n && p.bytes().all(|b| b.is_ascii_hexdigit()))
}

#[cfg(test)]
mod tests {
    #[test]
    fn is_uuid_takes_the_8_4_4_4_12_form_only() {
        assert!(super::is_uuid("1A000000-0000-4000-8000-00000000000a"));
        assert!(!super::is_uuid("1A000000-0000-4000-8000-00000000000"));
        assert!(!super::is_uuid("workspace:3"));
        assert!(!super::is_uuid("1A000000-0000-4000-8000-00000000000g"));
        assert!(!super::is_uuid(""));
    }

    use super::*;
    use std::collections::HashMap;

    fn with(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k| m.get(k).filter(|v| !v.is_empty()).cloned()
    }

    #[test]
    fn seamux_ids_come_first() {
        let g = with(&[("SEAMUX_WORKSPACE_ID", "W1"), ("SEAMUX_PANE_ID", "P1"), ("CMUX_WORKSPACE_ID", "W2"), ("CMUX_SURFACE_ID", "P2")]);
        assert_eq!(workspace_id_in(&g).as_deref(), Some("W1"));
        assert_eq!(pane_id_in(&g), "P1");
    }

    #[test]
    fn a_cmux_id_alone_is_no_workspace() {
        let g = with(&[("CMUX_WORKSPACE_ID", "W2"), ("CMUX_SURFACE_ID", "P2")]);
        assert_eq!(workspace_id_in(&g), None);
        assert_eq!(pane_id_in(&g), "");
    }

    #[test]
    fn no_ids_is_no_workspace() {
        let g = with(&[("SEAMUX_WORKSPACE_ID", "")]);
        assert_eq!(workspace_id_in(&g), None);
        assert_eq!(pane_id_in(&g), "");
    }
}
