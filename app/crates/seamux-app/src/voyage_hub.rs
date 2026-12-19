//! A voyage's hub page (plan voyages, increment 4): one self-contained HTML
//! page built from the voyage as the tab reads it, for claude.ai.
//!
//! It shows the voyage's title and what it is about, the decisions its
//! charts picked, the claude.ai pages it holds, its plans and reviews, and
//! a Proof section: each plan's last scenarios verdict, every check with
//! its cause, the judge's reason, and the shots and recordings the run
//! kept. Text is escaped and the host's paths are cut, as the share pages
//! do. Pictures go along as files beside the page, up to the Artifact
//! tool's limits; one past them is named as kept on the owner's machine,
//! and so is every recording, since Claude publishes only what it has
//! looked at and can't watch video.

use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::share::pages::{esc, scrub_with};

/// The Artifact tool's cap on one binary file.
pub const FILE_MAX: u64 = 15 * 1024 * 1024;
/// What one export sends at most, under the tool's 64 MB a publish, with
/// room for the page.
pub const TOTAL_MAX: u64 = 60 * 1024 * 1024;
/// The most media files one export sends, under the tool's 255 a publish
/// with room for the page and its files list.
pub const FILES_MAX: usize = 250;

/// A picture or recording the page shows, published beside it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Media {
    /// Where the page finds it: media/<plan>/<scenario>/<file>.
    pub published: String,
    pub source: PathBuf,
    pub bytes: u64,
    pub video: bool,
}

/// The page and what goes with it.
#[derive(Clone, Debug, Default)]
pub struct Hub {
    pub html: String,
    pub media: Vec<Media>,
    /// Media left on this machine, recordings and files past a size cap:
    /// "<plan> s1: clip.mp4 (22 MB), a recording, kept on the owner's machine".
    pub kept: Vec<String>,
    /// How many of `kept` are recordings, which never go.
    pub recordings: usize,
    pub items: usize,
}

impl Hub {
    pub fn bytes(&self) -> u64 {
        self.media.iter().map(|m| m.bytes).sum::<u64>() + self.html.len() as u64
    }

    /// A key for exactly this page and media set: the ask shows it, and
    /// Send refuses when the voyage built again gives another, so what
    /// leaves is what the person saw.
    pub fn key(&self) -> String {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        self.html.hash(&mut h);
        for m in &self.media {
            (&m.published, &m.source, m.bytes).hash(&mut h);
        }
        format!("{:016x}", h.finish())
    }
}

const CSS: &str = "\
:root{color-scheme:light dark;--bg:#f7f5f0;--fg:#1f2328;--dim:#5f6670;--line:#d9d4c7;--card:#fffdf8;--ok:#2f7d4f;--bad:#b4442c;--acc:#2b6f8a}\
@media (prefers-color-scheme:dark){:root{--bg:#1d2125;--fg:#e8e6e1;--dim:#a3a9b0;--line:#3a4047;--card:#252a2f;--ok:#6cc08d;--bad:#ee8a72;--acc:#7cc0db}}\
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,system-ui,sans-serif}\
main{max-width:920px;margin:0 auto;padding:40px 24px 64px}h1{font-size:30px;margin:0 0 4px}h2{font-size:19px;margin:36px 0 10px;padding-bottom:6px;border-bottom:1px solid var(--line)}\
h3{font-size:16px;margin:0 0 4px}.dim{color:var(--dim)}.about{font-size:17px;margin:6px 0 2px}\
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:10px 0}\
ul.plain{list-style:none;padding:0;margin:0}ul.plain li{padding:6px 0;border-bottom:1px solid var(--line)}ul.plain li:last-child{border:0}\
a{color:var(--acc)}.tag{display:inline-block;font-size:12px;padding:1px 8px;border-radius:99px;border:1px solid var(--line);color:var(--dim);margin-left:6px}\
.pass{color:var(--ok);border-color:var(--ok)}.fail{color:var(--bad);border-color:var(--bad)}\
.checks{list-style:none;padding:0;margin:8px 0}.checks li{display:flex;gap:8px;align-items:flex-start;padding:2px 0}.checks svg{flex:none;margin-top:4px}\
.reason{border-left:3px solid var(--line);padding:2px 10px;margin:8px 0;color:var(--dim)}\
.shots{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}.shots img{max-width:280px;max-height:200px;border:1px solid var(--line);border-radius:6px}\
video{max-width:100%;border-radius:8px;margin-top:8px}footer{margin-top:48px;font-size:13px;color:var(--dim)}";

const TICK: &str = "<svg width=\"14\" height=\"14\" viewBox=\"0 0 14 14\" aria-label=\"met\"><path d=\"M2.5 7.5l3 3 6-7\" fill=\"none\" stroke=\"var(--ok)\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg>";
const CROSS: &str = "<svg width=\"14\" height=\"14\" viewBox=\"0 0 14 14\" aria-label=\"not met\"><path d=\"M3.5 3.5l7 7M10.5 3.5l-7 7\" fill=\"none\" stroke=\"var(--bad)\" stroke-width=\"2\" stroke-linecap=\"round\"/></svg>";

/// Build the hub page for `v`, the voyage as voyage_show answers it (its
/// plans carrying `scenarios` from voyage_app::scenarios_in). `sealed` is
/// deep-plan's sealed folder, where the kept media live; `homes` the
/// folders cut from text as "~".
pub fn build(v: &Value, sealed: &Path, homes: &[&str]) -> Hub {
    let t = |s: &str| esc(&scrub_with(s, homes));
    let items: Vec<&Value> = v["items"].as_array().into_iter().flatten().filter(|i| i["removed_at"].is_null()).collect();
    let of = |k: &str| items.iter().copied().filter(|i| s(&i["kind"]) == k).collect::<Vec<_>>();
    let title = |i: &Value| if s(&i["title"]).is_empty() { s(&i["locator"]).to_string() } else { s(&i["title"]).to_string() };
    let mut hub = Hub { items: items.len(), ..Default::default() };
    let mut total = 0u64;
    let mut out = String::new();
    out.push_str(&format!(
        "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{}</title><style>{CSS}</style></head><body><main>",
        t(s(&v["title"]))
    ));
    out.push_str(&format!("<h1>{}</h1>", t(s(&v["title"]))));
    if !s(&v["about"]).is_empty() {
        out.push_str(&format!("<p class=\"about\">{}</p>", t(s(&v["about"]))));
    }
    out.push_str(&format!("<p class=\"dim\">{} item{}</p>", items.len(), if items.len() == 1 { "" } else { "s" }));

    // Decisions: what each chart picked, or that it is still open.
    let charts = of("chart");
    if !charts.is_empty() {
        out.push_str("<h2>Decisions</h2><ul class=\"plain\">");
        for c in charts {
            let chosen = s(&c["chart"]["chosen"]);
            let decision = s(&c["chart"]["decision"]);
            out.push_str(&format!("<li><strong>{}</strong>", t(&title(c))));
            if !chosen.is_empty() {
                out.push_str(&format!(" <span class=\"tag pass\">picked: {}</span>", t(chosen)));
            } else {
                out.push_str(" <span class=\"tag\">still open</span>");
            }
            if !decision.is_empty() {
                out.push_str(&format!("<div class=\"dim\">{}</div>", t(decision)));
            }
            out.push_str("</li>");
        }
        out.push_str("</ul>");
    }

    // Pages: claude.ai artifacts, linked only when the link is claude.ai's.
    let pages = of("artifact");
    if !pages.is_empty() {
        out.push_str("<h2>Pages</h2><ul class=\"plain\">");
        for p in pages {
            let url = s(&p["url"]);
            if url.starts_with("https://claude.ai/") {
                out.push_str(&format!("<li><a href=\"{}\">{}</a></li>", esc(url), t(&title(p))));
            } else {
                out.push_str(&format!("<li>{}</li>", t(&title(p))));
            }
        }
        out.push_str("</ul>");
    }

    // Plans, with their verdict in a line; reviews by title.
    let plans = of("plan");
    if !plans.is_empty() {
        out.push_str("<h2>Plans</h2><ul class=\"plain\">");
        for p in &plans {
            out.push_str(&format!("<li><strong>{}</strong> <span class=\"dim\">{}</span>", t(&title(p)), t(s(&p["locator"]))));
            if let Some(sc) = p["scenarios"].as_object() {
                let n = sc.get("items").and_then(Value::as_array).map_or(0, Vec::len);
                let pass = sc.get("pass").and_then(Value::as_bool).unwrap_or(false);
                out.push_str(&format!(
                    " <span class=\"tag {}\">{n} scenario{} · {}</span>",
                    if pass { "pass" } else { "fail" },
                    if n == 1 { "" } else { "s" },
                    if pass { "passing" } else { "failing" }
                ));
            }
            out.push_str("</li>");
        }
        out.push_str("</ul>");
    }
    let reviews = of("review");
    if !reviews.is_empty() {
        out.push_str("<h2>Reviews</h2><ul class=\"plain\">");
        for r in reviews {
            out.push_str(&format!("<li>{}</li>", t(&title(r))));
        }
        out.push_str("</ul>");
    }

    // Proof: each plan's scenarios, their checks, and what the judge kept.
    let proved: Vec<&&Value> = plans.iter().filter(|p| p["scenarios"]["items"].as_array().is_some_and(|a| !a.is_empty())).collect();
    if !proved.is_empty() {
        out.push_str("<h2>Proof</h2>");
        for p in proved {
            let slug = s(&p["locator"]);
            let sc = &p["scenarios"];
            out.push_str(&format!(
                "<p class=\"dim\">{}: last {}judged {}, threshold {}</p>",
                t(&title(p)),
                if sc["full"] == Value::Bool(true) { "full run " } else { "" },
                t(&when(s(&sc["at"]))),
                sc["threshold"].as_f64().unwrap_or(0.8)
            ));
            for it in sc["items"].as_array().into_iter().flatten() {
                let pass = it["pass"] == Value::Bool(true);
                let id = s(&it["id"]);
                out.push_str(&format!(
                    "<div class=\"card\"><h3>{} {}<span class=\"tag {}\">{}</span></h3>",
                    t(id),
                    t(s(&it["title"])),
                    if pass { "pass" } else { "fail" },
                    match (it["met"].as_i64(), it["of"].as_i64()) {
                        (Some(m), Some(o)) => format!("{m} of {o} checks"),
                        _ => if pass { "pass".into() } else { "fail".into() },
                    }
                ));
                let checks = it["checks"].as_array().into_iter().flatten().collect::<Vec<_>>();
                if !checks.is_empty() {
                    out.push_str("<ul class=\"checks\">");
                    for c in checks {
                        let met = c["met"] == Value::Bool(true);
                        out.push_str(&format!("<li>{}<span>{}", if met { TICK } else { CROSS }, t(s(&c["label"]))));
                        if !met && !s(&c["cause"]).is_empty() {
                            out.push_str(&format!(" <span class=\"dim\">({})</span>", t(s(&c["cause"]))));
                        }
                        out.push_str("</span></li>");
                    }
                    out.push_str("</ul>");
                }
                if !s(&it["reason"]).is_empty() {
                    out.push_str(&format!("<p class=\"reason\">{}</p>", t(s(&it["reason"]))));
                }
                let (mut shots, mut videos) = (String::new(), String::new());
                for rel in it["media"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                    let Some(mut m) = media_for(sealed, slug, id, rel) else { continue };
                    // Two kept paths can clean to one published name: number the later one.
                    if hub.media.iter().any(|x| x.published == m.published) {
                        let (stem, ext) = match m.published.rsplit_once('.') {
                            Some((a, b)) if !b.contains('/') => (a.to_string(), format!(".{b}")),
                            _ => (m.published.clone(), String::new()),
                        };
                        let mut n = 2;
                        while hub.media.iter().any(|x| x.published == format!("{stem}-{n}{ext}")) {
                            n += 1;
                        }
                        m.published = format!("{stem}-{n}{ext}");
                    }
                    let name = m.published.rsplit('/').next().unwrap_or("").to_string();
                    // Claude publishes only what it has looked at, and it
                    // can't watch a recording: recordings stay here.
                    if m.video {
                        let why = format!("{} {}: {} ({}), a recording, kept on the owner's machine", slug, id, name, size(m.bytes));
                        hub.kept.push(why.clone());
                        hub.recordings += 1;
                        videos.push_str(&format!("<p class=\"dim\">{}</p>", t(&why)));
                        continue;
                    }
                    if m.bytes > FILE_MAX || total + m.bytes > TOTAL_MAX || hub.media.len() >= FILES_MAX {
                        let why = format!("{} {}: {} ({}), kept on the owner's machine", slug, id, name, size(m.bytes));
                        hub.kept.push(why.clone());
                        shots.push_str(&format!("<p class=\"dim\">{}</p>", t(&why)));
                        continue;
                    }
                    total += m.bytes;
                    shots.push_str(&format!("<img loading=\"lazy\" alt=\"{} {}\" src=\"{}\">", t(id), t(&name), esc(&m.published)));
                    hub.media.push(m);
                }
                if !shots.is_empty() {
                    out.push_str(&format!("<div class=\"shots\">{shots}</div>"));
                }
                out.push_str(&videos);
                out.push_str("</div>");
            }
        }
    }
    out.push_str("<footer>Made with regatta from a voyage on its owner's machine.</footer></main></body></html>");
    hub.html = out;
    hub
}

fn s(x: &Value) -> &str {
    x.as_str().unwrap_or("")
}

/// One kept file of a scenario, if it is a plain path under the plan's
/// sealed folder and is there.
fn media_for(sealed: &Path, slug: &str, id: &str, rel: &str) -> Option<Media> {
    if !crew_board::plans::slug_ok(slug)
        || rel.split('/').any(|p| p.is_empty() || p == "." || p == "..")
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    let root = std::fs::canonicalize(sealed.join(slug)).ok()?;
    let real = std::fs::canonicalize(root.join(rel)).ok()?;
    if !real.starts_with(&root) || !real.is_file() {
        return None;
    }
    let mime = crate::share::extras::media_mime(&real)?;
    let name = real.file_name()?.to_string_lossy().into_owned();
    // Two scenario folders may keep files of one name: the path keeps them apart.
    let under = rel.split('/').skip(1).collect::<Vec<_>>().join("/");
    let safe: String = under.chars().map(|c| if c.is_ascii_alphanumeric() || "._-/".contains(c) { c } else { '-' }).collect();
    let published = format!("media/{slug}/{}", if safe.is_empty() { name } else { safe });
    Some(Media { published, bytes: std::fs::metadata(&real).ok()?.len(), source: real, video: mime.starts_with("video/") })
}

/// An ISO time as the page writes it: "2026-12-18 10:00 UTC"; anything
/// else as it came.
fn when(iso: &str) -> String {
    let b = iso.as_bytes();
    if iso.len() >= 16 && iso.is_char_boundary(16) && b[10] == b'T' && iso.ends_with('Z') {
        format!("{} {} UTC", &iso[..10], &iso[11..16])
    } else {
        iso.to_string()
    }
}

/// The page's URL from a publish run's answer, or why it did not publish.
/// An update must answer with the page it updated (`to`); a new page with
/// an artifact link.
pub fn published_url(answer: &str, to: &str) -> Result<String, String> {
    let a = answer.trim();
    if let Some(why) = a.strip_prefix("NOT PUBLISHED:") {
        return Err(why.trim().chars().take(300).collect());
    }
    let found = a
        .split(|c: char| c.is_whitespace() || "<>()[]`\"'".contains(c))
        .map(|w| w.trim_end_matches(|c: char| ".,;:!".contains(c)))
        .find(|w| w.starts_with("https://claude.ai/artifact/") && w.len() > "https://claude.ai/artifact/".len())
        .map(str::to_string)
        .ok_or_else(|| format!("claude gave no page URL: {}", a.chars().take(200).collect::<String>()))?;
    if !to.is_empty() && found != to {
        return Err(format!("claude answered {found}, not the voyage's page {to}"));
    }
    Ok(found)
}

/// A size in KB or MB, for the confirm and the kept notes.
pub fn size(b: u64) -> String {
    if b >= 1024 * 1024 {
        format!("{:.1} MB", b as f64 / (1024.0 * 1024.0))
    } else {
        format!("{} KB", b.div_ceil(1024))
    }
}

/// Write the page into `dir` (the voyage's hub folder), with files.json
/// beside it holding the media map (published path to local file), and
/// give the page's path.
pub fn write(hub: &Hub, dir: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let index = dir.join("index.html");
    std::fs::write(&index, &hub.html)?;
    let files: serde_json::Map<String, Value> =
        hub.media.iter().map(|m| (m.published.clone(), Value::String(m.source.to_string_lossy().into_owned()))).collect();
    std::fs::write(dir.join("files.json"), Value::Object(files).to_string())?;
    Ok(index)
}

/// The prompt the background claude -p gets: publish `index` with the
/// pictures files.json beside it lists, unchanged, in place at `url` when
/// the voyage was exported before. Claude publishes only what it has seen,
/// so it reads each picture first. The map stays in the file, so the prompt
/// is short however many files go. The answer is the URL or NOT PUBLISHED.
pub fn publish_prompt(index: &Path, media: usize, url: &str) -> String {
    let mut p = format!(
        "Publish the page {} to claude.ai with the Artifact tool, exactly as it is: read it first and do not edit or rewrite it.",
        index.display()
    );
    if media > 0 {
        let files = index.with_file_name("files.json");
        p.push_str(&format!(
            " Read {}: it maps {media} published paths to local pictures, screenshots of the voyage's checks. Read each picture it names, then pass that map as the files parameter of the same publish.",
            files.display()
        ));
    }
    if url.starts_with("https://claude.ai/") {
        p.push_str(&format!(" Update the existing artifact at {url} in place (pass it as url), with overwrite_unread listing index.html and every published path in that map."));
    }
    p.push_str(" Then reply with only the URL, or, if you did not publish, with NOT PUBLISHED: and the reason in one sentence.");
    p
}
