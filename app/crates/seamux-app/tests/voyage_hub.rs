//! The voyage hub page (seamux_app::voyage_hub): escaped, the host's paths
//! cut, every scenario's verdict with its checks, and its media listed,
//! with a file past the cap kept on the machine. Each test works in its own
//! temp folder and reads no real store.

use std::path::{Path, PathBuf};

use seamux_app::voyage_hub::{build, publish_prompt, write, FILES_MAX, FILE_MAX};
use serde_json::{json, Value};

const HOME: &str = "/Users/tester";

fn temp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("voyage-hub-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn put(root: &Path, rel: &str, bytes: u64) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    let f = std::fs::File::create(&p).unwrap();
    f.set_len(bytes).unwrap();
}

/// A voyage as voyage_show answers it: a chart that picked, an artifact, a
/// plan with a verdict, a review, and an item removed.
fn voyage(media: &[&str]) -> Value {
    json!({
        "slug": "coupon-codes", "title": "Coupons <b>at</b> checkout", "about": format!("notes in {HOME}/code/shop & more"),
        "hub_url": "",
        "items": [
            {"kind": "chart", "title": "Coupon field layout", "locator": "r1/coupon-field", "removed_at": null,
             "chart": {"chosen": "Inline field", "decision": "inline, under the total"}},
            {"kind": "chart", "title": "Lookup flow", "locator": "r1/lookup", "removed_at": null},
            {"kind": "artifact", "title": "Release notes", "url": "https://claude.ai/artifact/abc", "removed_at": null},
            {"kind": "artifact", "title": "Elsewhere", "url": "https://evil.example/x", "removed_at": null},
            {"kind": "plan", "title": "Take coupon codes", "locator": "demo-coupons", "removed_at": null,
             "scenarios": {"at": "2026-12-18T10:00:00Z", "pass": false, "full": true, "threshold": 0.8, "items": [
                {"id": "s4", "title": "A percent-off code rounds down", "score": 0.4, "pass": false, "met": 3, "of": 4,
                 "reason": format!("SPRING25 shows $14.9925 in {HOME}/code/shop/total.rs"),
                 "checks": [{"label": "The code applies", "met": true, "cause": ""},
                            {"label": "The total rounds <down>", "met": false, "cause": "unbacked"}],
                 "media": media},
             ]}},
            {"kind": "review", "title": "demo-coupons · increment 1", "removed_at": null},
            {"kind": "plan", "title": "Removed plan", "locator": "gone", "removed_at": "2026-12-18T09:00:00Z"},
        ]
    })
}

#[test]
fn text_is_escaped_and_home_paths_are_cut() {
    let d = temp("esc");
    let hub = build(&voyage(&[]), &d, &[HOME]);
    let h = &hub.html;
    assert!(h.contains("Coupons &lt;b&gt;at&lt;/b&gt; checkout"), "the title is escaped");
    assert!(!h.contains("<b>at</b>"));
    assert!(h.contains("notes in ~/code/shop &amp; more"), "the home folder reads as ~");
    assert!(!h.contains(HOME), "no home path anywhere");
    assert!(h.contains("The total rounds &lt;down&gt;"));
    assert!(!h.contains("Removed plan"), "a removed item stays out");
    assert_eq!(hub.items, 6);
    assert!(!h.contains("<script"), "the page runs no script");
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn decisions_pages_plans_and_reviews_are_listed() {
    let d = temp("lists");
    let h = build(&voyage(&[]), &d, &[HOME]).html;
    assert!(h.contains("<h2>Decisions</h2>") && h.contains("picked: Inline field") && h.contains("inline, under the total"));
    assert!(h.contains("Lookup flow</strong> <span class=\"tag\">still open"));
    assert!(h.contains("<a href=\"https://claude.ai/artifact/abc\">Release notes</a>"));
    assert!(h.contains("<li>Elsewhere</li>"), "a link that is not claude.ai's is not linked");
    assert!(h.contains("1 scenario · failing"));
    assert!(h.contains("<h2>Reviews</h2>") && h.contains("demo-coupons · increment 1"));
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn a_verdict_shows_every_check_and_the_reason() {
    let d = temp("verdict");
    let h = build(&voyage(&[]), &d, &[HOME]).html;
    assert!(h.contains("<h2>Proof</h2>"));
    assert!(h.contains("s4 A percent-off code rounds down<span class=\"tag fail\">3 of 4 checks</span>"));
    assert!(h.contains("aria-label=\"met\"") && h.contains("The code applies"));
    assert!(h.contains("aria-label=\"not met\"") && h.contains("(unbacked)"));
    assert!(h.contains("SPRING25 shows $14.9925 in ~/code/shop/total.rs"));
    assert!(h.contains("last full run judged 2026-12-18 10:00 UTC, threshold 0.8"));
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn media_go_along_and_a_file_past_the_cap_stays() {
    let d = temp("media");
    let run = "demo-coupons/evidence-20261218100000";
    put(&d, &format!("{run}/s4/shots/1.png"), 2048);
    put(&d, &format!("{run}/s4/clip.mp4"), 4096);
    put(&d, &format!("{run}/s4/long.webm"), FILE_MAX + 1);
    put(&d, "secret.png", 10);
    let media = [
        "evidence-20261218100000/s4/shots/1.png",
        "evidence-20261218100000/s4/clip.mp4",
        "evidence-20261218100000/s4/long.webm",
        "evidence-20261218100000/s4/notes.txt",
        "../secret.png",
        "evidence-20261218100000/s4/missing.png",
    ];
    let hub = build(&voyage(&media), &d, &[HOME]);
    let names: Vec<&str> = hub.media.iter().map(|m| m.published.as_str()).collect();
    // Claude publishes only what it has looked at, and it can't watch a
    // recording: recordings stay, said on the page.
    assert_eq!(names, vec!["media/demo-coupons/s4/shots/1.png"]);
    assert!(!hub.media[0].video);
    assert!(hub.html.contains("<img loading=\"lazy\" alt=\"s4 1.png\" src=\"media/demo-coupons/s4/shots/1.png\">"));
    assert!(!hub.html.contains("<video"));
    assert_eq!(hub.kept.len(), 2, "{:?}", hub.kept);
    assert_eq!(hub.recordings, 2);
    assert!(hub.kept[0].starts_with("demo-coupons s4: clip.mp4 (") && hub.kept[0].ends_with("a recording, kept on the owner's machine"));
    assert_eq!(hub.kept[1], "demo-coupons s4: long.webm (15.0 MB), a recording, kept on the owner's machine");
    assert!(hub.html.contains("long.webm (15.0 MB), a recording, kept on the owner&#39;s machine"));
    assert!(!hub.html.contains("secret"), "a path out of the plan's folder is never sent");
    assert_eq!(hub.bytes(), 2048 + hub.html.len() as u64);
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn two_files_that_clean_to_one_name_both_go() {
    let d = temp("clash");
    let run = "demo-coupons/evidence-20261218100000";
    put(&d, &format!("{run}/s4/a b.png"), 10);
    put(&d, &format!("{run}/s4/a!b.png"), 20);
    let hub = build(&voyage(&["evidence-20261218100000/s4/a b.png", "evidence-20261218100000/s4/a!b.png"]), &d, &[HOME]);
    let names: Vec<&str> = hub.media.iter().map(|m| m.published.as_str()).collect();
    assert_eq!(names, vec!["media/demo-coupons/s4/a-b.png", "media/demo-coupons/s4/a-b-2.png"]);
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn the_publish_prompt_is_one_line_and_the_files_map_is_beside_the_page() {
    let d = temp("prompt");
    put(&d, "demo-coupons/evidence-1/s4/shots/1.png", 10);
    let hub = build(&voyage(&["evidence-1/s4/shots/1.png"]), &d, &[HOME]);
    let out = d.join("hub");
    let index = write(&hub, &out).unwrap();
    let files: Value = serde_json::from_str(&std::fs::read_to_string(out.join("files.json")).unwrap()).unwrap();
    assert_eq!(files["media/demo-coupons/s4/shots/1.png"].as_str().unwrap(), hub.media[0].source.to_str().unwrap());
    let first = publish_prompt(&index, hub.media.len(), "");
    assert!(!first.contains('\n'));
    assert!(first.contains(&format!("Publish the page {}", index.display())));
    assert!(first.contains(&format!("Read {}: it maps 1 published paths", out.join("files.json").display())));
    assert!(first.contains("Read each picture it names"), "Claude publishes only what it has seen");
    assert!(!first.contains("Do not read"));
    assert!(first.ends_with("with NOT PUBLISHED: and the reason in one sentence."));
    assert!(!first.contains("in place"));
    let again = publish_prompt(&index, 1, "https://claude.ai/artifact/abc");
    assert!(again.contains("Update the existing artifact at https://claude.ai/artifact/abc in place") && again.contains("overwrite_unread"));
    assert!(!publish_prompt(&index, 0, "https://evil.example/x").contains("in place"), "only a claude.ai page is updated");
    assert!(!publish_prompt(&index, 0, "").contains("files.json"), "no media, no map");
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn the_key_moves_when_the_page_or_its_media_change() {
    let d = temp("key");
    put(&d, "demo-coupons/evidence-1/s4/shots/1.png", 10);
    let one = build(&voyage(&["evidence-1/s4/shots/1.png"]), &d, &[HOME]);
    assert_eq!(one.key(), build(&voyage(&["evidence-1/s4/shots/1.png"]), &d, &[HOME]).key(), "the same voyage, the same key");
    assert_ne!(one.key(), build(&voyage(&[]), &d, &[HOME]).key());
    put(&d, "demo-coupons/evidence-1/s4/shots/1.png", 20);
    assert_ne!(one.key(), build(&voyage(&["evidence-1/s4/shots/1.png"]), &d, &[HOME]).key(), "a file that changed size");
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn past_the_file_count_the_rest_stays() {
    let d = temp("count");
    let names: Vec<String> = (0..FILES_MAX + 3).map(|i| format!("evidence-1/s4/shots/{i}.png")).collect();
    for n in &names {
        put(&d, &format!("demo-coupons/{n}"), 1);
    }
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    let hub = build(&voyage(&refs), &d, &[HOME]);
    assert_eq!(hub.media.len(), FILES_MAX);
    assert_eq!(hub.kept.len(), 3);
    std::fs::remove_dir_all(&d).ok();
}

#[test]
fn a_publish_answer_gives_the_url_or_why_not() {
    use seamux_app::voyage_hub::published_url;
    assert_eq!(published_url("https://claude.ai/artifact/abc\n", "").unwrap(), "https://claude.ai/artifact/abc");
    assert_eq!(published_url("Published: <https://claude.ai/artifact/abc>.", "").unwrap(), "https://claude.ai/artifact/abc");
    assert_eq!(published_url("NOT PUBLISHED: a picture would not load.", "").unwrap_err(), "a picture would not load.");
    assert!(published_url("Done!", "").unwrap_err().starts_with("claude gave no page URL"));
    assert!(published_url("see https://evil.example/x", "").is_err(), "only a claude.ai page");
    assert!(published_url("see https://claude.ai/settings then https://claude.ai/artifact/abc", "").unwrap() == "https://claude.ai/artifact/abc", "an artifact link, not any claude.ai one");
    assert_eq!(published_url("https://claude.ai/artifact/abc", "https://claude.ai/artifact/abc").unwrap(), "https://claude.ai/artifact/abc");
    assert!(published_url("https://claude.ai/artifact/other", "https://claude.ai/artifact/abc").is_err(), "an update lands on its own page");
}
