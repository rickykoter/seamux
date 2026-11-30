//! The app's tucked.json (seamux-app's tuck.rs writes it): which worktrees
//! the person quieted, and how. Parsed here so the board (crew-board's
//! tucked.rs, which lays it over rows) and crew-sync (which skips hidden
//! worktrees' PR lists) read it one way. Each reader finds the file itself:
//! it lives in crew's durable dir, which crew-store resolves.

use std::collections::HashMap;

use serde_json::Value;

/// How a worktree is quieted: "mute" (until it needs you) | "snooze" (until
/// `until`, ms since the epoch) | "tuck" (until the person brings it back).
/// A parked tuck also carries `park` ("pending" until its workspaces close,
/// then "closed"), the workspaces it closes, and its name, so a reader can
/// show it once nothing of it is open.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Quiet {
    pub level: String,
    pub until: Option<u64>,
    pub park: Option<String>,
    pub name: String,
    pub workspaces: Vec<String>,
}

impl Quiet {
    /// Hidden from view outright: snoozed or tucked. A muted worktree still
    /// shows when it needs you, so it is not.
    pub fn hidden(&self) -> bool {
        matches!(self.level.as_str(), "snooze" | "tuck")
    }
}

/// worktree root -> its level, from `text` (tucked.json's contents), at
/// `now_ms`: a snooze without an end, or whose end has passed, is left out.
pub fn levels(text: &str, now_ms: u64) -> HashMap<String, Quiet> {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return HashMap::new() };
    v.get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|e| {
            let path = e.get("path")?.as_str()?;
            let level = e.get("level")?.as_str()?;
            let until = match level {
                "mute" | "tuck" => None,
                "snooze" => Some(e.get("until")?.as_u64().filter(|u| *u > now_ms)?),
                _ => return None,
            };
            let park = match (level, e.get("park").and_then(Value::as_str)) {
                ("tuck", Some(p @ ("pending" | "closed"))) => Some(p.to_string()),
                _ => None,
            };
            let workspaces = if park.is_some() {
                e.get("workspaces").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(String::from).collect()
            } else {
                Vec::new()
            };
            let name = e.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            Some((path.to_string(), Quiet { level: level.to_string(), until, park, name, workspaces }))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levels_keep_known_levels_and_live_snoozes() {
        let text = r#"{"version":1,"entries":[{"path":"/w/a","level":"tuck","at":1},{"path":"/w/b","level":"mute","at":1},{"path":"/w/c","level":"loud"},{"path":"/w/d","level":"snooze","until":100},{"path":"/w/e","level":"snooze"},{"path":"/w/f","level":"snooze","until":50}]}"#;
        let lv = levels(text, 50);
        let mut keys: Vec<_> = lv.keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, vec!["/w/a", "/w/b", "/w/d"], "an unknown level, a snooze without an end or past it: left out");
        assert_eq!(lv["/w/d"].until, Some(100));
        assert!(levels("not json", 0).is_empty());
    }

    #[test]
    fn a_park_rides_on_a_tuck_only() {
        let text = r#"{"version":1,"entries":[{"path":"/w/a","level":"tuck","at":1,"name":"a","park":"closed","workspaces":["W1"]},{"path":"/w/b","level":"mute","at":1,"park":"closed"},{"path":"/w/c","level":"tuck","at":1,"park":"odd","workspaces":["W2"]}]}"#;
        let lv = levels(text, 0);
        assert_eq!((lv["/w/a"].park.as_deref(), lv["/w/a"].workspaces.clone(), lv["/w/a"].name.as_str()), (Some("closed"), vec!["W1".to_string()], "a"));
        assert_eq!(lv["/w/b"].park, None, "a mute is never parked");
        assert_eq!((lv["/w/c"].park.clone(), lv["/w/c"].workspaces.len()), (None, 0), "an unknown park word is a plain tuck");
    }

    #[test]
    fn snoozed_and_tucked_are_hidden_and_muted_is_not() {
        let q = |l: &str| Quiet { level: l.into(), ..Default::default() };
        assert!(q("tuck").hidden() && q("snooze").hidden());
        assert!(!q("mute").hidden(), "muted shows when it needs you");
    }
}
