//! The Voyages tab's commands: crew-store's voyages (crew_store::voyage), read
//! in this process, with what only the app adds to an item.
//!
//! A plan item carries its scenarios' last verdict from deep-plan's sealed
//! folder (each scenario's pass, checks met of total, the failing checks'
//! labels and causes, and whether a recording and shots were kept), and a
//! chart item its card (status, the option picked). Those are the person's:
//! the `seamux voyage` CLI a Claude session runs never reads the sealed
//! folder, so a building session cannot see scenario text through it.

use std::path::Path;

use serde_json::{json, Value};

fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> impl std::future::Future<Output = Result<T, String>> {
    async move { tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())? }
}

/// Every voyage with its item and feed counts, the most recently changed first.
#[tauri::command]
pub async fn voyage_list() -> Result<Value, String> {
    blocking(|| {
        let v = crew_store::voyage::list().map_err(|e| e.to_string())?;
        Ok(Value::Array(v.iter().map(|l| l.to_json()).collect()))
    })
    .await
}

/// One voyage: its feeds' new rows brought in, then its items, each plan
/// with its scenarios and each chart with its card.
#[tauri::command]
pub async fn voyage_show(slug: String) -> Result<Value, String> {
    blocking(move || {
        let s = crew_store::voyage::show(&slug, false).map_err(|e| e.to_string())?;
        let mut v = s.to_json();
        let sealed = crew_board::scenarios::sealed_dir();
        if let Some(items) = v["items"].as_array_mut() {
            for it in items.iter_mut() {
                enrich(it, &sealed);
            }
        }
        Ok(v)
    })
    .await
}

/// What the app adds to one item, in place.
fn enrich(it: &mut Value, sealed: &Path) {
    match it["kind"].as_str().unwrap_or("") {
        "plan" => {
            let slug = it["locator"].as_str().unwrap_or("").to_string();
            if let Some(s) = scenarios_in(sealed, &slug) {
                it["scenarios"] = s;
            }
        }
        "chart" => {
            let path = it["path"].as_str().unwrap_or("").to_string();
            if !path.is_empty() && it["gone"] != Value::Bool(true) {
                if let Some(c) = crew_board::wake::chart_card(&path) {
                    it["chart"] = json!({
                        "status": c["status"], "decision": c["decision"],
                        "chosen": c["chosen"]["label"], "versions": c["versions"],
                    });
                }
            }
        }
        _ => {}
    }
}

const VIDEO: [&str; 3] = [".mp4", ".webm", ".mov"];
const IMAGE: [&str; 4] = [".png", ".jpg", ".jpeg", ".webp"];

fn ends_any(p: &str, exts: &[&str]) -> bool {
    let l = p.to_ascii_lowercase();
    exts.iter().any(|e| l.ends_with(e))
}

/// A plan's last scenarios verdict as the tab shows it, from `sealed`/<slug>/verdicts.json:
/// the full run's when there is one, else the last. None when the plan has
/// no verdict yet. Each scenario: id, title, score, pass, checks met of
/// total, its failing checks (label and cause), the judge's reason, and how
/// many recordings and shots the run kept.
pub fn scenarios_in(sealed: &Path, slug: &str) -> Option<Value> {
    if !crew_board::plans::slug_ok(slug) {
        return None;
    }
    let dir = sealed.join(slug);
    let verdicts: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("verdicts.json")).ok()?).ok()?;
    let last = if verdicts["lastFull"].is_object() { &verdicts["lastFull"] } else { &verdicts["last"] };
    let scores = last["scores"].as_array()?;
    let threshold = last["threshold"].as_f64().unwrap_or(0.8);
    let items: Vec<Value> = scores
        .iter()
        .filter_map(|sc| {
            let id = sc["id"].as_str()?;
            let checks = sc["checks"].as_array();
            let failing: Vec<Value> = checks
                .into_iter()
                .flatten()
                .filter(|c| c["met"] != Value::Bool(true))
                .map(|c| json!({"label": c["label"].as_str().unwrap_or(""), "cause": c["cause"].as_str().unwrap_or("")}))
                .collect();
            let score = sc["score"].as_f64();
            let pass = match sc["pass"].as_bool() {
                Some(p) => p,
                None => score.is_some_and(|s| s >= threshold),
            };
            // Only what the run kept: a listed file deleted since is not counted.
            let run = sc["evidenceRun"].as_str().filter(|r| r.chars().all(|c| c.is_ascii_digit()));
            let kept = |rel: &str| {
                run.is_some_and(|r| {
                    !rel.split('/').any(|p| p.is_empty() || p == "." || p == "..")
                        && dir.join(format!("evidence-{r}")).join(rel).is_file()
                })
            };
            let paths: Vec<&str> = sc["evidence"].as_array().into_iter().flatten().filter_map(|e| e["path"].as_str()).filter(|p| kept(p)).collect();
            Some(json!({
                "id": id,
                "title": sc["title"].as_str().unwrap_or(id),
                "score": score,
                "pass": pass,
                "met": sc["met"].as_i64(),
                "of": sc["of"].as_i64().or(checks.map(|c| c.len() as i64)),
                "failing": failing,
                "reason": crew_store::py_prefix(sc["reason"].as_str().unwrap_or(""), 400),
                "video": paths.iter().any(|p| ends_any(p, &VIDEO)),
                "shots": paths.iter().filter(|p| ends_any(p, &IMAGE)).count(),
            }))
        })
        .collect();
    Some(json!({
        "at": last["at"].as_str().unwrap_or(""),
        "pass": last["pass"].as_bool().unwrap_or(false),
        "full": verdicts["lastFull"].is_object(),
        "threshold": threshold,
        "items": items,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plans_verdict_reads_as_the_tab_shows_it() {
        let d = std::env::temp_dir().join(format!("voyage-sealed-{}", std::process::id()));
        let p = d.join("chat-search");
        std::fs::create_dir_all(p.join("evidence-20261201101010/s1/shots")).unwrap();
        std::fs::write(p.join("evidence-20261201101010/s1/clip.mp4"), b"x").unwrap();
        std::fs::write(p.join("evidence-20261201101010/s1/shots/1.png"), b"x").unwrap();
        std::fs::write(p.join("evidence-20261201101010/s1/shots/2.png"), b"x").unwrap();
        let v = json!({"lastFull": {"at": "2026-12-01T10:10:10Z", "pass": false, "threshold": 0.8, "scores": [
            {"id": "s1", "title": "Find in a long chat", "score": 0.86, "met": 6, "of": 7, "pass": false,
             "reason": "the tick lands two turns early", "evidenceRun": "20261201101010",
             "evidence": [{"path": "s1/clip.mp4"}, {"path": "s1/shots/1.png"}, {"path": "s1/shots/2.png"},
                          {"path": "s1/shots/gone.png"}, {"path": "../escape.png"}],
             "checks": [{"id": "c1", "label": "The bar docks", "met": true},
                        {"id": "c2", "label": "The tick lands on the matched turn", "met": false, "cause": "unbacked"}]},
            {"id": "s2", "title": "Waypoint jump", "score": 0.95}
        ]}});
        std::fs::write(p.join("verdicts.json"), v.to_string()).unwrap();
        let s = scenarios_in(&d, "chat-search").unwrap();
        assert_eq!(s["pass"], json!(false));
        assert_eq!(s["full"], json!(true));
        let a = &s["items"][0];
        assert_eq!((a["met"].as_i64(), a["of"].as_i64()), (Some(6), Some(7)));
        assert_eq!(a["failing"], json!([{"label": "The tick lands on the matched turn", "cause": "unbacked"}]));
        assert_eq!((a["video"].as_bool(), a["shots"].as_u64()), (Some(true), Some(2)));
        let b = &s["items"][1];
        assert_eq!(b["pass"], json!(true), "a score at or over the threshold passes");
        assert_eq!((b["video"].as_bool(), b["shots"].as_u64()), (Some(false), Some(0)));
        assert!(scenarios_in(&d, "no-such-plan").is_none());
        assert!(scenarios_in(&d, "../chat-search").is_none());
        std::fs::remove_dir_all(&d).ok();
    }
}
