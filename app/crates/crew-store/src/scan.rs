//! One transcript's rows, collected before the transaction opens:
//! The retired artifacts.py's Scan, Timeline, git facts and commit finding.
//!
//! The transcript is Claude Code's internal format. Every field is read
//! defensively and each extractor is fenced on its own, so a line that moved
//! shape costs that one row, never the run.

use crate::classify::{
    chart_ref_ids, chart_studio_urls, chartroom_cmd_ids, classify, clean_prompt, commit_re, changed_re, gh_create_title_re, gh_link_re,
    gh_pr_create_re, gh_pr_reader_re, git_commit_re, github_re, gs, is_chart_id, media_paths, oneline_re, prompt_of, splitext_ext,
    tmp_redirect_re, truthy, user_text, IMAGE_EXT, MEDIA_SLACK, VIDEO_EXT,
};
use crate::paths::{basename, norm, wskey, Paths};
use crate::{iso, py_isspace};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::time::Duration;

pub const SCRATCH_CAP: usize = 400;
pub const SKIP_DIRS: [&str; 6] = [".git", "node_modules", "__pycache__", ".venv", "venv", ".cache"];

/// What one index pass shares across transcripts: the store's paths, git
/// facts per directory and parent transcripts' timelines (both are asked
/// once per pass, as the Python's module-level caches are).
pub struct Ctx {
    pub paths: Paths,
    git: HashMap<String, (String, String)>,
    git_tops: HashMap<String, String>,
    chart_shared: HashMap<String, bool>,
    chart_rooms: Option<Vec<(String, String, String)>>,
    timelines: HashMap<String, Timeline>,
}

impl Ctx {
    pub fn new(paths: Paths) -> Ctx {
        Ctx {
            paths,
            git: HashMap::new(),
            git_tops: HashMap::new(),
            chart_shared: HashMap::new(),
            chart_rooms: None,
            timelines: HashMap::new(),
        }
    }

    /// (repo toplevel, GitHub web base) for a cwd. Empty strings when the
    /// directory is gone or not a git checkout.
    pub fn git_facts(&mut self, cwd: &str) -> (String, String) {
        if let Some(v) = self.git.get(cwd) {
            return v.clone();
        }
        let (mut top, mut web) = (String::new(), String::new());
        if !cwd.is_empty() && std::path::Path::new(cwd).is_dir() {
            let common = git(cwd, &["rev-parse", "--path-format=absolute", "--git-common-dir"]);
            if !common.is_empty() {
                top = if basename(&common) == ".git" { crate::paths::split(&common).0 } else { common };
            }
            if let Some(m) = github_re().captures(&git(cwd, &["remote", "get-url", "origin"])) {
                web = format!("https://github.com/{}/{}", &m[1], &m[2]);
            }
        }
        self.git.insert(cwd.to_string(), (top.clone(), web.clone()));
        (top, web)
    }

    /// This worktree's own toplevel (`--show-toplevel`), or "" outside git.
    pub fn git_top(&mut self, cwd: &str) -> String {
        if let Some(v) = self.git_tops.get(cwd) {
            return v.clone();
        }
        let top = if is_dir(cwd) {
            git(cwd, &["rev-parse", "--path-format=absolute", "--show-toplevel"])
        } else {
            String::new()
        };
        self.git_tops.insert(cwd.to_string(), top.clone());
        top
    }

    /// Whether `wt_top` uses shared `.chartroom/` (chartroom/lib/store.mjs:
    /// `git config chartroom.share == true` or tracked files under `.chartroom`).
    fn chart_shared(&mut self, wt_top: &str) -> bool {
        if let Some(&v) = self.chart_shared.get(wt_top) {
            return v;
        }
        let shared = !wt_top.is_empty()
            && (git(wt_top, &["config", "--get", "chartroom.share"]) == "true"
                || !git(wt_top, &["ls-files", "--", ".chartroom"]).is_empty());
        self.chart_shared.insert(wt_top.to_string(), shared);
        shared
    }

    /// chartroom's rooms, read once per index pass.
    pub fn chart_rooms(&mut self) -> &[(String, String, String)] {
        if self.chart_rooms.is_none() {
            self.chart_rooms = Some(crate::stores::chart_rooms(&self.paths.chartroom));
        }
        self.chart_rooms.as_deref().unwrap_or(&[])
    }

    /// Resolve chart `id` referenced from `cwd` to `(room_id, chart_folder)`
    /// when `<dir>/<id>/chart.json` exists in a room chartroom lists.
    pub fn resolve_chart(&mut self, cwd: &str, id: &str, room_hint: Option<&str>) -> Option<(String, String)> {
        if !is_chart_id(id) {
            return None;
        }
        let rooms = self.chart_rooms().to_vec();
        if rooms.is_empty() {
            return None;
        }
        let has_chart = |dir: &str| std::path::Path::new(dir).join(id).join("chart.json").is_file();
        let folder_of = |dir: &str| format!("{}/{id}", dir.trim_end_matches('/'));
        if let Some(hint) = room_hint {
            if let Some((rm, dir, _)) = rooms.iter().find(|(r, d, _)| r == hint && has_chart(d)) {
                return Some((rm.clone(), folder_of(dir)));
            }
        }
        let alive = is_dir(cwd);
        if alive {
            let mut cands: Vec<String> = Vec::new();
            let wt_top = self.git_top(cwd);
            let (main, _) = self.git_facts(cwd);
            if !wt_top.is_empty() {
                if let Ok(data) = std::fs::read(std::path::Path::new(&wt_top).join(".chartroom.json")) {
                    if let Some(rel) = parse_line(&data)
                        .and_then(|v| v.get("dir").and_then(Value::as_str).map(|s| s.trim().trim_end_matches('/').to_string()))
                        .filter(|s| !s.is_empty() && !s.starts_with('/') && !s.split('/').any(|p| p == ".."))
                    {
                        cands.push(format!("{}/{rel}", wt_top.trim_end_matches('/')));
                    }
                }
                let wt_dir = format!("{}/.chartroom", wt_top.trim_end_matches('/'));
                let main_dir = if !main.is_empty() && main != wt_top {
                    Some(format!("{}/.chartroom", main.trim_end_matches('/')))
                } else {
                    None
                };
                // Match chartroom/lib/store.mjs resolve(): shared mode uses
                // <wt_top>/.chartroom first; hidden mode uses <main>/.chartroom first.
                if self.chart_shared(&wt_top) {
                    cands.push(wt_dir);
                    if let Some(m) = main_dir {
                        cands.push(m);
                    }
                } else {
                    if let Some(m) = main_dir {
                        cands.push(m);
                    }
                    cands.push(wt_dir);
                }
            } else if !main.is_empty() {
                cands.push(format!("{}/.chartroom", main.trim_end_matches('/')));
            }
            for cand in cands {
                let ck = wskey(&cand);
                if let Some((rm, dir, _)) = rooms.iter().find(|(_, d, _)| wskey(d) == ck && has_chart(d)) {
                    return Some((rm.clone(), folder_of(dir)));
                }
            }
        }
        if !cwd.is_empty() {
            let cw = wskey(cwd);
            let holds = |top: &str| {
                let tw = wskey(top);
                !tw.is_empty() && (cw == tw || cw.starts_with(&format!("{}/", tw.trim_end_matches('/'))))
            };
            if let Some((rm, dir, _)) = rooms.iter().filter(|(_, d, t)| has_chart(d) && holds(t)).max_by_key(|(_, _, t)| t.len()) {
                return Some((rm.clone(), folder_of(dir)));
            }
        }
        if !alive {
            let found: Vec<_> = rooms.iter().filter(|(_, d, _)| has_chart(d)).collect();
            if found.len() == 1 {
                return Some((found[0].0.clone(), folder_of(&found[0].1)));
            }
        }
        None
    }
}

/// `git -C cwd args...`: stdout stripped when it exits 0, else "".
fn git(cwd: &str, args: &[&str]) -> String {
    let mut a = vec!["-C", cwd];
    a.extend_from_slice(args);
    match crew_core::py::run("git", &a, Duration::from_secs(5)) {
        Some((0, out, _)) => out.trim_matches(py_isspace).to_string(),
        _ => String::new(),
    }
}

fn is_dir(p: &str) -> bool {
    !p.is_empty() && std::path::Path::new(p).is_dir()
}

fn full_sha(cwd: &str, sha: &str) -> String {
    if !is_dir(cwd) {
        return String::new();
    }
    git(cwd, &["rev-parse", "--verify", "-q", &format!("{sha}^{{commit}}")])
}

fn commit_time(cwd: &str, sha: &str) -> Option<i64> {
    let out = git(cwd, &["show", "-s", "--format=%ct", &format!("{sha}^{{commit}}")]);
    if !out.is_empty() && out.bytes().all(|b| b.is_ascii_digit()) {
        out.parse().ok()
    } else {
        None
    }
}

/// The commit a `git commit -q` made, which prints no [branch sha] line.
/// First a `<sha> <subject>` line in the same output that names a commit
/// made in the two minutes before the result; else the commit HEAD gained
/// in those two minutes, asked while the worktree exists.
fn quiet_commit(cwd: &str, out: &str, ts: &str) -> Vec<(String, String)> {
    let Some(at) = crate::epoch19(ts) else { return vec![] };
    if !is_dir(cwd) {
        return vec![];
    }
    for line in crew_core::py::splitlines(out) {
        let l = line.trim_matches(py_isspace);
        if let Some(m) = oneline_re().captures(l) {
            if let Some(t) = commit_time(cwd, &m[1]) {
                if at - 120 <= t && t <= at + 5 {
                    return vec![(m[1].to_string(), m[2].trim_matches(py_isspace).to_string())];
                }
            }
        }
    }
    let Some((0, log, _)) = crew_core::py::run(
        "git",
        &["-C", cwd, "log", "-n", "5", "--format=%h%x09%ct%x09%s", "HEAD"],
        Duration::from_secs(5),
    ) else {
        return vec![];
    };
    let mut best: Option<(i64, String, String)> = None;
    for line in crew_core::py::splitlines(&log) {
        let parts: Vec<&str> = line.splitn(3, '\t').collect();
        if parts.len() == 3 && !parts[1].is_empty() && parts[1].bytes().all(|b| b.is_ascii_digit()) {
            let t: i64 = parts[1].parse().unwrap_or(i64::MIN);
            if at - 120 <= t && t <= at + 5 && best.as_ref().is_none_or(|b| t > b.0) {
                best = Some((t, parts[0].to_string(), parts[2].to_string()));
            }
        }
    }
    best.map(|b| vec![(b.1, b.2)]).unwrap_or_default()
}

/// (timestamp, prompt) pairs for one transcript, in order; `at(ts)` is the
/// prompt in flight at that moment.
#[derive(Default, Clone)]
pub struct Timeline {
    v: Vec<(String, String)>,
}

impl Timeline {
    pub fn add(&mut self, ts: &str, text: &str) {
        if !ts.is_empty() && !text.is_empty() {
            let i = self.v.partition_point(|x| x.0.as_str() <= ts);
            self.v.insert(i, (ts.to_string(), text.to_string()));
        }
    }

    pub fn at(&self, ts: &str) -> &str {
        let i = self.v.partition_point(|x| x.0.as_str() <= ts);
        if i > 0 {
            &self.v[i - 1].1
        } else {
            ""
        }
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// `json.loads(raw)` for one transcript line. Python accepts a lone UTF-16
/// surrogate escape (`"\ud83d"`, an emoji cut in half) where serde_json
/// refuses the line, so a line that fails is tried once more with each
/// unpaired surrogate escape replaced by U+FFFD.
pub fn parse_line(raw: &[u8]) -> Option<Value> {
    match serde_json::from_slice::<Value>(raw) {
        Ok(v) => Some(v),
        Err(_) if contains(raw, b"\\u") => serde_json::from_slice(&mend_surrogates(raw)).ok(),
        Err(_) => None,
    }
}

fn hex4(b: &[u8]) -> Option<u16> {
    let s = std::str::from_utf8(b.get(..4)?).ok()?;
    u16::from_str_radix(s, 16).ok()
}

/// Every `\uD800`-`\uDFFF` escape that is not half of a high-low pair
/// becomes `�`. Other escapes (`\\`, `\"`, ...) are stepped over whole,
/// so an escaped backslash before a `u` is never read as an escape.
fn mend_surrogates(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] != b'\\' || i + 1 >= raw.len() {
            out.push(raw[i]);
            i += 1;
            continue;
        }
        if raw[i + 1] != b'u' {
            out.extend_from_slice(&raw[i..i + 2]);
            i += 2;
            continue;
        }
        let Some(u) = hex4(&raw[i + 2..]) else {
            out.extend_from_slice(&raw[i..i + 2]);
            i += 2;
            continue;
        };
        let low_next = |j: usize| {
            raw.get(j) == Some(&b'\\') && raw.get(j + 1) == Some(&b'u')
                && hex4(&raw[(j + 2).min(raw.len())..]).is_some_and(|l| (0xDC00..=0xDFFF).contains(&l))
        };
        if (0xD800..=0xDBFF).contains(&u) && low_next(i + 6) {
            out.extend_from_slice(&raw[i..i + 12]);
            i += 12;
        } else if (0xD800..=0xDFFF).contains(&u) {
            out.extend_from_slice(b"\\ufffd");
            i += 6;
        } else {
            out.extend_from_slice(&raw[i..i + 6]);
            i += 6;
        }
    }
    out
}

/// A file's lines, read as iterating a binary file in Python gives them
/// (split on `\n`, the last one perhaps without it), streamed. `f` returns
/// false to stop reading.
fn each_line(path: &str, mut f: impl FnMut(usize, &[u8]) -> bool) {
    use std::io::BufRead;
    let Ok(file) = std::fs::File::open(path) else { return };
    let mut rd = std::io::BufReader::new(file);
    let mut buf = Vec::new();
    let mut n = 0;
    loop {
        buf.clear();
        match rd.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        if !f(n, &buf) {
            return;
        }
        n += 1;
    }
}

/// Every prompt in a transcript. Only user lines are parsed.
pub fn full_timeline(path: &str) -> Timeline {
    let mut tl = Timeline::default();
    each_line(path, |_, raw| {
        // A byte-level prefilter: only user lines can be prompts.
        if contains(raw, b"\"user\"") && !contains(raw, b"\"tool_result\"") {
            if let Some(d) = parse_line(raw).filter(Value::is_object) {
                if let Some(p) = prompt_of(&d) {
                    tl.add(gs(&d, "timestamp").unwrap_or(""), &p);
                }
            }
        }
        true
    });
    tl
}

/// The first cwd a transcript records, reading at most its first 201 lines.
pub fn first_cwd(path: &str) -> String {
    let mut found = String::new();
    each_line(path, |n, raw| {
        if n > 200 {
            return false;
        }
        if contains(raw, b"\"cwd\"") {
            if let Some(c) = parse_line(raw).as_ref().and_then(|d| gs(d, "cwd")) {
                found = c.to_string();
                return false;
            }
        }
        true
    });
    found
}

/// A row before its prompt is known.
pub struct Draft {
    pub row: Map<String, Value>,
    ts: String,
    prompt: Option<String>,
}

impl Draft {
    pub fn finish(mut self) -> Map<String, Value> {
        self.row.insert("prompt".into(), Value::String(self.prompt.unwrap_or_default()));
        self.row
    }
}

pub struct Scan {
    pub path: String,
    pub rows: Vec<Draft>,
    /// (path, url): Artifact publishes to reconcile.
    pub links: Vec<(String, String)>,
    tl: Timeline,
    complete_tl: bool,
    tools: HashMap<String, (Value, Value)>,
    /// Each Bash call by tool_use id: (command, its timestamp, its cwd).
    bash: HashMap<String, (String, String, String)>,
    /// The chunk starts at the transcript's first byte, so `bash` has every
    /// call a result can name; else the rest are read once, when needed.
    from_start: bool,
    bash_loaded: bool,
    cwd: String,
    session: String,
    branch: String,
    subagent: bool,
    root: String,
    parent: String,
}

/// A tool_use id as a map key; any JSON value works, as any hashable does in
/// the Python.
fn key(v: Option<&Value>) -> String {
    v.map(|v| v.to_string()).unwrap_or_else(|| "null".into())
}

impl Scan {
    pub fn new(path: &str, offset: u64) -> Scan {
        let dir = crate::paths::split(path).0;
        let subagent = basename(&dir) == "subagents";
        // <proj>/<session>/subagents/agent-*.jsonl: the human's prompt is in
        // the parent's transcript, <proj>/<session>.jsonl.
        let parent = if subagent { format!("{}.jsonl", crate::paths::split(&dir).0) } else { String::new() };
        Scan {
            path: path.to_string(),
            rows: vec![],
            links: vec![],
            tl: Timeline::default(),
            complete_tl: offset == 0,
            tools: HashMap::new(),
            bash: HashMap::new(),
            from_start: offset == 0,
            bash_loaded: false,
            cwd: String::new(),
            session: String::new(),
            branch: String::new(),
            subagent,
            // The workspace is where the session started, not wherever a
            // Bash `cd` left it: the first cwd in the transcript.
            root: first_cwd(path),
            parent,
        }
    }

    fn prompt_at(&mut self, ctx: &mut Ctx, ts: &str) -> String {
        if self.subagent {
            let tl = ctx.timelines.entry(self.parent.clone()).or_insert_with(|| full_timeline(&self.parent));
            return tl.at(ts).to_string();
        }
        if !self.complete_tl {
            // The chunk started mid-transcript: the prompt in flight may sit
            // before the offset. Read the whole file's prompts once.
            let mut whole = full_timeline(&self.path);
            for (t, x) in &self.tl.v {
                whole.add(t, x);
            }
            self.tl = whole;
            self.complete_tl = true;
        }
        self.tl.at(ts).to_string()
    }

    #[allow(clippy::too_many_arguments)]
    fn add(&mut self, ctx: &mut Ctx, d: &Value, kind: &str, locator: &str, title: &str, path: &str, url: &str, sha: &str) {
        let cwd = if !self.root.is_empty() {
            self.root.clone()
        } else {
            gs(d, "cwd").map(str::to_string).unwrap_or_else(|| self.cwd.clone())
        };
        let ts = gs(d, "timestamp").unwrap_or("").to_string();
        let (repo, _) = ctx.git_facts(&cwd);
        let mut r = Map::new();
        for (k, v) in [
            ("ws", wskey(&cwd)),
            ("repo", repo),
            ("kind", kind.to_string()),
            ("title", title.to_string()),
            ("locator", locator.to_string()),
            ("path", path.to_string()),
            ("url", url.to_string()),
            ("sha", sha.to_string()),
            ("created_at", ts.clone()),
            ("updated_at", ts.clone()),
            ("session_id", gs(d, "sessionId").map(str::to_string).unwrap_or_else(|| self.session.clone())),
            ("branch", gs(d, "gitBranch").map(str::to_string).unwrap_or_else(|| self.branch.clone())),
            ("source", self.path.clone()),
        ] {
            r.insert(k.into(), Value::String(v));
        }
        self.rows.push(Draft { row: r, ts, prompt: None });
    }

    pub fn line(&mut self, ctx: &mut Ctx, d: &Value) {
        if !d.is_object() {
            return;
        }
        if let Some(c) = gs(d, "cwd") {
            self.cwd = c.to_string();
        }
        if let Some(s) = gs(d, "sessionId") {
            self.session = s.to_string();
        }
        if let Some(b) = gs(d, "gitBranch") {
            self.branch = b.to_string();
        }
        let ts = gs(d, "timestamp").unwrap_or("").to_string();
        if let Some(raw) = user_text(d) {
            let p = clean_prompt(&raw);
            if !p.is_empty() {
                self.tl.add(&ts, &p);
            }
            for id in chart_ref_ids(&raw) {
                self.chart(ctx, d, &id, None);
            }
            if !p.is_empty() {
                return;
            }
        }
        self.tool_uses(ctx, d);
        self.tool_result(ctx, d);
        self.media_written(ctx, d);
    }

    /// The Bash call `id` names: from this chunk, or else, once a scan, from
    /// every Bash call in the whole transcript (the call may sit before the
    /// offset when a pass ran while it was still going, as a long
    /// recording often is).
    fn bash_use(&mut self, id: &str) -> Option<(String, String, String)> {
        if let Some(b) = self.bash.get(id) {
            return Some(b.clone());
        }
        if self.from_start || self.bash_loaded {
            return None;
        }
        self.bash_loaded = true;
        let mut found: HashMap<String, (String, String, String)> = HashMap::new();
        each_line(&self.path, |_, raw| {
            if contains(raw, b"\"tool_use\"") && contains(raw, b"\"Bash\"") {
                if let Some(d) = parse_line(raw) {
                    for (k, b) in bash_calls(&d) {
                        found.insert(k, b);
                    }
                }
            }
            true
        });
        for (k, b) in found {
            self.bash.entry(k).or_insert(b);
        }
        self.bash.get(id).cloned()
    }

    /// Images and videos a Bash command wrote itself (ffmpeg, a playwright
    /// recording, `screencapture -v`, a node script), which no Write or
    /// redirect names. A path the command names counts only if the file is
    /// there and its mtime falls between the call and its result, so a
    /// command that only reads a video (ffprobe in.mp4) adds no row, and
    /// neither does one a later run rewrote. It errs toward missing a file:
    /// the scratchpad walk still finds what lands there.
    fn media_written(&mut self, ctx: &mut Ctx, d: &Value) {
        if d.get("type").and_then(Value::as_str) != Some("user") {
            return;
        }
        // A Bash result is an object with stdout, or an error string.
        let bash_shaped = match d.get("toolUseResult") {
            Some(Value::Object(r)) => r.contains_key("stdout"),
            Some(Value::String(_)) => true,
            _ => false,
        };
        let Some(items) = d.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else { return };
        let Some(end) = gs(d, "timestamp").and_then(crate::epoch19) else { return };
        let ids: Vec<String> = items
            .iter()
            .filter(|c| c.is_object() && c.get("type").and_then(Value::as_str) == Some("tool_result"))
            .map(|c| key(c.get("tool_use_id")))
            .collect();
        for id in ids {
            let known = self.bash.contains_key(&id);
            if !known && !bash_shaped {
                continue;
            }
            let Some((cmd, ts, cwd)) = self.bash_use(&id) else { continue };
            let Some(start) = crate::epoch19(&ts) else { continue };
            // epoch19 drops the fraction: the result's second runs to end + 1.
            let (lo, hi) = (start as f64 - MEDIA_SLACK, (end + 1) as f64 + MEDIA_SLACK);
            for p in media_paths(&cmd, &cwd, &ctx.paths.home) {
                let written = std::fs::metadata(&p).ok().filter(|m| m.is_file()).map(|m| crew_core::py::mtime(&m));
                if written.is_some_and(|t| lo <= t && t <= hi) {
                    self.file(ctx, d, &p);
                }
            }
        }
    }

    fn tool_uses(&mut self, ctx: &mut Ctx, d: &Value) {
        if d.get("type").and_then(Value::as_str) != Some("assistant") {
            return;
        }
        let Some(items) = d.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else {
            return;
        };
        for c in items {
            // The pull requests and issues Claude names in what it says.
            if c.is_object() && c.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(t) = c.get("text").and_then(Value::as_str) {
                    self.gh_links(ctx, d, t, "", false);
                    for (room, id) in chart_studio_urls(t) {
                        self.chart(ctx, d, &id, Some(&room));
                    }
                }
                continue;
            }
            if !(c.is_object() && c.get("type").and_then(Value::as_str) == Some("tool_use")) {
                continue;
            }
            let name = c.get("name").cloned().unwrap_or(Value::Null);
            let inp = match c.get("input") {
                Some(v) if truthy(Some(v)) => v.clone(),
                _ => Value::Object(Map::new()),
            };
            self.tools.insert(key(c.get("id")), (name.clone(), inp.clone()));
            if let Some((k, b)) = bash_call(d, c, &self.cwd) {
                self.bash.insert(k, b);
            }
            let n = name.as_str().unwrap_or("");
            if n != "Write" && n != "Bash" {
                continue;
            }
            // The Python reads input with .get(): an input that is not an
            // object ends this line's extraction there.
            if !inp.is_object() {
                return;
            }
            if n == "Write" {
                if let Some(fp) = inp.get("file_path").and_then(Value::as_str) {
                    self.file(ctx, d, fp);
                }
            } else if let Some(cmd) = inp.get("command").and_then(Value::as_str) {
                let found: Vec<String> =
                    tmp_redirect_re().captures_iter(cmd).map(|m| m[1].to_string()).collect();
                for f in found {
                    self.file(ctx, d, &f);
                }
            }
        }
    }

    /// A row for each GitHub pull request or issue linked in `text`, by its
    /// canonical URL (one row a link, however often it is named). `title` is
    /// given only where the link was made (`gh pr create --title`): a mention
    /// leaves the title alone, so it never replaces the real one. `made`:
    /// the text is a `gh pr create`'s output, so its first pull request is
    /// the one it made (a chained command may print others after it).
    fn gh_links(&mut self, ctx: &mut Ctx, d: &Value, text: &str, title: &str, made: bool) {
        let found: Vec<(String, &str)> = gh_link_re()
            .captures_iter(text)
            .map(|m| (format!("https://github.com/{}/{}/{}/{}", &m[1], &m[2], &m[3], &m[4]), if &m[3] == "pull" { "pr" } else { "issue" }))
            .collect();
        let mut seen = std::collections::HashSet::new();
        let mut first_pr = made;
        for (url, kind) in found {
            if seen.insert(url.clone()) {
                self.add(ctx, d, kind, &url, title, "", &url, "");
                if first_pr && kind == "pr" {
                    first_pr = false;
                    if let Some(r) = self.rows.last_mut() {
                        r.row.insert("made".into(), Value::String("1".into()));
                    }
                }
            }
        }
    }

    fn file(&mut self, ctx: &mut Ctx, d: &Value, raw: &str) {
        let p = norm(raw);
        let cwd = gs(d, "cwd").map(str::to_string).unwrap_or_else(|| self.cwd.clone());
        let root = self.root.clone();
        if let Some(kind) = classify(&ctx.paths, &p, &cwd, &root) {
            self.add(ctx, d, kind, &p, basename(&p), &p, "", "");
        }
    }

    /// Record a chartroom chart made or referenced by this session, when its
    /// folder exists in a room chartroom lists.
    fn chart(&mut self, ctx: &mut Ctx, d: &Value, id: &str, room_hint: Option<&str>) {
        let cwd = if !self.root.is_empty() {
            self.root.clone()
        } else {
            gs(d, "cwd").map(str::to_string).unwrap_or_else(|| self.cwd.clone())
        };
        let Some((room, folder)) = ctx.resolve_chart(&cwd, id, room_hint) else { return };
        let Some(data) = std::fs::read(std::path::Path::new(&folder).join("chart.json")).ok() else { return };
        let Some(c) = parse_line(&data).filter(Value::is_object) else { return };
        let title = c.get("title").and_then(Value::as_str).filter(|t| !t.is_empty()).unwrap_or(id).to_string();
        let url = c
            .get("published")
            .and_then(Value::as_array)
            .and_then(|a| a.iter().rev().find_map(|p| p.get("url").and_then(Value::as_str)))
            .filter(|u| u.starts_with("https://claude.ai/"))
            .unwrap_or("");
        self.add(ctx, d, "chart", &format!("{room}/{id}"), &title, &folder, url, "");
        if let Some(last) = self.rows.last_mut() {
            if let Some(created) = gs(&c, "created") {
                last.row.insert("created_at".into(), Value::String(created.to_string()));
            }
            if let Some(updated) = gs(&c, "updated") {
                last.row.insert("updated_at".into(), Value::String(updated.to_string()));
            }
        }
    }

    /// (url, title) when `d` answers a publish through Claude Code's own
    /// artifact server. Read from the message: a subagent's has nothing in
    /// toolUseResult.
    fn mcp_publish(&self, d: &Value) -> Option<(String, String)> {
        let answer = d.get("message")?.get("content")?.as_array()?.iter().find(|c| gs(c, "type") == Some("tool_result"))?;
        let id = key(answer.get("tool_use_id"));
        // A call an earlier pass read is not known here: only a publish
        // answers with the versions before it.
        let known = self.tools.get(&id).map(|(n, _)| n.as_str().is_some_and(|n| n.starts_with("mcp__claude-artifacts__publish_")));
        if known == Some(false) {
            return None;
        }
        answer.get("content")?.as_array()?.iter().filter(|b| gs(b, "text").is_some_and(|t| t.contains("https://claude.ai/"))).filter_map(|b| serde_json::from_str::<Value>(gs(b, "text")?).ok()).find_map(|v| {
            let url = gs(&v, "url").filter(|u| u.starts_with("https://claude.ai/"))?;
            let title = gs(&v, "title").filter(|t| !t.is_empty()).unwrap_or(url);
            known.unwrap_or_else(|| v.get("history").is_some_and(Value::is_array)).then(|| (url.to_string(), title.to_string()))
        })
    }

    fn tool_result(&mut self, ctx: &mut Ctx, d: &Value) {
        if let Some((url, title)) = self.mcp_publish(d) {
            self.add(ctx, d, "artifact", &url, &title, "", &url, "");
            return;
        }
        let Some(r) = d.get("toolUseResult").filter(|r| r.is_object()) else { return };
        // A page WebFetch read has its link here too, with the HTTP code.
        if let Some(url) = r.get("url").and_then(Value::as_str).filter(|u| u.starts_with("https://claude.ai/") && r.get("code").is_none()) {
            let url = url.to_string();
            let path = r.get("path").and_then(Value::as_str).unwrap_or("").to_string();
            let title = gs(r, "title")
                .map(str::to_string)
                .or_else(|| Some(basename(&path).to_string()).filter(|b| !b.is_empty()))
                .unwrap_or_else(|| url.clone());
            self.add(ctx, d, "artifact", &url, &title, &path, &url, "");
            if !path.is_empty() {
                self.links.push((norm(&path), url));
            }
            return;
        }
        let Some(out) = r.get("stdout").and_then(Value::as_str) else { return };
        let mut use_: Option<(Value, Value)> = None;
        let mut tool_id = String::new();
        let mut is_error = false;
        if let Some(items) = d.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) {
            for c in items {
                if c.is_object() && c.get("type").and_then(Value::as_str) == Some("tool_result") {
                    tool_id = key(c.get("tool_use_id"));
                    is_error = truthy(c.get("is_error"));
                    use_ = self.tools.get(&tool_id).cloned();
                }
            }
        }
        let cmd = match &use_ {
            Some((n, inp)) if n.as_str() == Some("Bash") => {
                if !inp.is_object() {
                    return;
                }
                inp.get("command").and_then(Value::as_str).unwrap_or("").to_string()
            }
            None if !tool_id.is_empty() && !self.from_start => {
                self.bash_use(&tool_id).map(|(c, _, _)| c).unwrap_or_default()
            }
            _ => String::new(),
        };
        if !is_error && !truthy(r.get("interrupted")) {
            let mut seen_charts: Vec<String> = Vec::new();
            for (room, id) in chart_studio_urls(out) {
                if !seen_charts.contains(&id) {
                    seen_charts.push(id.clone());
                }
                self.chart(ctx, d, &id, Some(&room));
            }
            for id in chartroom_cmd_ids(&cmd, out) {
                if !seen_charts.contains(&id) {
                    seen_charts.push(id.clone());
                    self.chart(ctx, d, &id, None);
                }
            }
        }
        // The pull requests and issues a command printed (`gh pr create`
        // prints the new one): titled from --title when it made them.
        let made = gh_create_title_re()
            .captures(&cmd)
            .and_then(|m| m.get(1).or(m.get(2)).or(m.get(3)).map(|t| t.as_str().to_string()))
            .unwrap_or_default();
        // Made here only when the command reads no other PRs: a create that
        // failed beside a `gh pr list` would otherwise mark someone's PR.
        self.gh_links(ctx, d, out, &made, gh_pr_create_re().is_match(&cmd) && !gh_pr_reader_re().is_match(&cmd));
        let committed = git_commit_re().is_match(&cmd);
        if !(committed || (out.contains("] ") && changed_re().is_match(out))) {
            return;
        }
        let cwd = gs(d, "cwd").map(str::to_string).unwrap_or_else(|| self.cwd.clone());
        let mut found: Vec<(String, String)> = commit_re()
            .captures_iter(out)
            .map(|m| (m[2].to_string(), m[3].trim_matches(py_isspace).to_string()))
            .collect();
        if found.is_empty() && committed && !truthy(r.get("interrupted")) {
            found = quiet_commit(&cwd, out, gs(d, "timestamp").unwrap_or(""));
        }
        let (_, web) = ctx.git_facts(&cwd);
        for (short, subject) in found {
            let full = full_sha(&cwd, &short);
            if !committed && full.is_empty() {
                continue; // a [branch sha] line from a test fixture, not this repo's commit
            }
            let sha = if full.is_empty() { short.clone() } else { full };
            let url = if web.is_empty() { String::new() } else { format!("{web}/commit/{sha}") };
            // Seven characters, however many git printed: one commit, one row.
            let loc: String = short.chars().take(7).collect();
            self.add(ctx, d, "commit", &loc, &subject, "", &url, &sha);
        }
    }

    /// Every file in this session's scratchpad, dated by birth time. Files
    /// not touched since the last pass (`since`, the cursor's mtime) are
    /// already rows and are skipped, so an incremental pass stays cheap.
    pub fn scratchpad(&mut self, ctx: &mut Ctx, since: f64) {
        if self.subagent {
            return;
        }
        // The session id is the transcript's own name, so a pass whose chunk
        // had no complete line still knows whose scratchpad to list.
        let session = if self.session.is_empty() {
            let b = basename(&self.path);
            b.strip_suffix(".jsonl").unwrap_or(b).to_string()
        } else {
            self.session.clone()
        };
        let proj = basename(&crate::paths::split(&self.path).0).to_string();
        let root = format!("{}/{}/{}/scratchpad", ctx.paths.scratch_base.trim_end_matches('/'), proj, session);
        if !std::path::Path::new(&root).is_dir() {
            return;
        }
        let root = norm(&root);
        // Lazily, as os.walk is: the walk stops at the cap instead of listing
        // a scratchpad that holds a whole node_modules-less repo.
        let mut files: Vec<(String, std::fs::Metadata)> = Vec::new();
        let mut n = 0;
        walk(&root, &mut |p| {
            if n >= SCRATCH_CAP {
                return false;
            }
            if let Ok(st) = std::fs::metadata(&p) {
                n += 1;
                files.push((p, st));
            }
            true
        });
        for (p, st) in files {
            let mtime = crew_core::py::mtime(&st);
            let born = birth(&st);
            if since != 0.0 && mtime.max(born) < since - 2.0 {
                continue;
            }
            let ext = splitext_ext(basename(&p)).to_lowercase();
            let kind = if IMAGE_EXT.contains(&ext.as_str()) {
                "image"
            } else if VIDEO_EXT.contains(&ext.as_str()) {
                "video"
            } else {
                "temp"
            };
            let d = serde_json::json!({
                "cwd": self.cwd, "timestamp": iso(born), "sessionId": session, "gitBranch": self.branch,
            });
            let rel = p.strip_prefix(&format!("{root}/")).unwrap_or(&p).to_string();
            self.add(ctx, &d, kind, &p, &rel, &p, "", "");
            if let Some(last) = self.rows.last_mut() {
                last.row.insert("updated_at".into(), Value::String(iso(mtime)));
            }
        }
    }

    /// Give every row the prompt in flight at its time.
    pub fn finish(&mut self, ctx: &mut Ctx) {
        let mut drafts = std::mem::take(&mut self.rows);
        for r in drafts.iter_mut() {
            if r.prompt.is_none() {
                let ts = r.ts.clone();
                r.prompt = Some(if ts.is_empty() { String::new() } else { self.prompt_at(ctx, &ts) });
            }
        }
        self.rows = drafts;
    }
}

/// One tool_use item `c` of assistant line `d` as a Bash call, keyed by its
/// id: (command, the line's timestamp, its cwd or `cwd`).
fn bash_call(d: &Value, c: &Value, cwd: &str) -> Option<(String, (String, String, String))> {
    if c.get("type").and_then(Value::as_str) != Some("tool_use") || c.get("name").and_then(Value::as_str) != Some("Bash") {
        return None;
    }
    let cmd = c.get("input").and_then(|i| i.get("command")).and_then(Value::as_str)?;
    let ts = gs(d, "timestamp")?;
    let cwd = gs(d, "cwd").unwrap_or(cwd);
    Some((key(c.get("id")), (cmd.to_string(), ts.to_string(), cwd.to_string())))
}

/// Every Bash call an assistant line makes.
fn bash_calls(d: &Value) -> Vec<(String, (String, String, String))> {
    if d.get("type").and_then(Value::as_str) != Some("assistant") {
        return vec![];
    }
    let Some(items) = d.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else { return vec![] };
    items.iter().filter_map(|c| bash_call(d, c, "")).collect()
}

/// `os.walk(root)` top-down, sorted, SKIP_DIRS pruned, symlinked
/// directories listed but not entered: each non-directory goes to `f`, in
/// walk order, until `f` returns false. Returns false once stopped.
fn walk(dir: &str, f: &mut dyn FnMut(String) -> bool) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else { return true };
    let mut dirs: Vec<(String, bool)> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        // scandir's is_dir(): the entry's own type, followed only for a link.
        let Ok(ft) = e.file_type() else {
            files.push(name);
            continue;
        };
        let link = ft.is_symlink();
        let is_dir = if link { std::fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false) } else { ft.is_dir() };
        if is_dir {
            dirs.push((name, link));
        } else {
            files.push(name);
        }
    }
    files.sort();
    dirs.retain(|d| !SKIP_DIRS.contains(&d.0.as_str()));
    dirs.sort();
    for name in files {
        if !f(format!("{dir}/{name}")) {
            return false;
        }
    }
    for (d, link) in dirs {
        if !link && !walk(&format!("{dir}/{d}"), f) {
            return false;
        }
    }
    true
}

/// `st_birthtime or st_mtime`, as a float the way CPython computes it.
fn birth(st: &std::fs::Metadata) -> f64 {
    #[cfg(target_os = "macos")]
    {
        use std::os::darwin::fs::MetadataExt;
        let b = st.st_birthtime() as f64 + st.st_birthtime_nsec() as f64 * 1e-9;
        if b != 0.0 {
            return b;
        }
    }
    crew_core::py::mtime(st)
}

/// Read complete lines from `offset`; return the scan and the new offset.
pub fn scan_transcript(ctx: &mut Ctx, path: &str, offset: u64) -> std::io::Result<(Scan, u64)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut sc = Scan::new(path, offset);
    let mut f = std::fs::File::open(path)?;
    f.seek(SeekFrom::Start(offset))?;
    let mut data = Vec::new();
    f.read_to_end(&mut data)?;
    let Some(cut) = data.iter().rposition(|b| *b == b'\n') else { return Ok((sc, offset)) };
    let end = offset + cut as u64 + 1;
    for raw in data[..cut].split(|b| *b == b'\n') {
        if raw.iter().all(|b| crate::py_bytes_space(*b)) {
            continue;
        }
        if let Some(d) = parse_line(raw) {
            sc.line(ctx, &d);
        }
    }
    Ok((sc, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// A workspace under a fresh root, and Paths that keep the store's
    /// files there too (no real store is read).
    fn media_fixture(name: &str) -> (String, String, Paths) {
        let base = std::env::temp_dir().canonicalize().unwrap();
        let root = base.join(format!("crew-store-media-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let root = root.to_string_lossy().into_owned();
        let ws = format!("{root}/hm/code/shop");
        std::fs::create_dir_all(format!("{ws}/out")).unwrap();
        let home = format!("{root}/hm");
        let p = Paths {
            crew_home: format!("{home}/.claude/crew"),
            db: format!("{home}/.claude/crew/artifacts.db"),
            lock: format!("{home}/.claude/crew/index.lock"),
            again: format!("{home}/.claude/crew/index.lock.again"),
            kept: format!("{home}/.claude/crew/kept"),
            projects: format!("{home}/.claude/projects"),
            plans: format!("{home}/.claude/plans"),
            dp_state: format!("{home}/.claude/deep-plan/state"),
            chartroom: format!("{home}/.claude/chartroom"),
            scratch_base: format!("{root}/tmp/claude-501"),
            temp_roots: vec![format!("{root}/tmp/")],
            home,
        };
        (root, ws, p)
    }

    fn now() -> f64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs_f64()
    }

    /// A file at `path`, last modified `age` seconds ago.
    fn file_aged(path: &str, age: f64) {
        std::fs::write(path, b"\0\0\0\x18ftypmp42").unwrap();
        let t = UNIX_EPOCH + Duration::from_secs_f64(now() - age);
        std::fs::File::options().write(true).open(path).unwrap().set_modified(t).unwrap();
    }

    fn bash_pair(ws: &str, id: &str, cmd: &str, at: f64, took: f64) -> (Value, Value) {
        let base = json!({"cwd": ws, "sessionId": "s1", "gitBranch": "main"});
        let mut u = base.clone();
        u["type"] = json!("assistant");
        u["timestamp"] = json!(crate::iso(at));
        u["message"] = json!({"content": [{"type": "tool_use", "id": id, "name": "Bash", "input": {"command": cmd}}]});
        let mut r = base;
        r["type"] = json!("user");
        r["timestamp"] = json!(crate::iso(at + took));
        r["toolUseResult"] = json!({"stdout": "", "stderr": "", "interrupted": false});
        r["message"] = json!({"content": [{"type": "tool_result", "tool_use_id": id, "content": ""}]});
        (u, r)
    }

    fn kinds_of(sc: &Scan) -> Vec<(String, String)> {
        sc.rows.iter().map(|d| (d.row["kind"].as_str().unwrap().to_string(), d.row["path"].as_str().unwrap().to_string())).collect()
    }

    #[test]
    fn a_bash_command_that_writes_a_video_leaves_a_row() {
        let (root, ws, p) = media_fixture("written");
        // A recording made by the command (relative to its cwd), the clip it
        // only read, and a picture it named that was written an hour ago.
        file_aged(&format!("{ws}/in.mp4"), 3600.0);
        file_aged(&format!("{ws}/out/walk.webm"), 8.0);
        file_aged(&format!("{ws}/old.png"), 3600.0);
        let tr = format!("{root}/t.jsonl");
        let (u, r) = bash_pair(&ws, "b1", "ffmpeg -y -i in.mp4 out/walk.webm && ffprobe in.mp4 && open old.png", now() - 20.0, 18.0);
        // ffprobe alone: it reads a video and writes none.
        let (u2, r2) = bash_pair(&ws, "b2", "ffprobe -v error out/walk.webm", now() - 0.5, 0.2);
        std::fs::write(&tr, format!("{u}\n{r}\n{u2}\n{r2}\n")).unwrap();
        let mut ctx = Ctx::new(p);
        let (sc, _) = scan_transcript(&mut ctx, &tr, 0).unwrap();
        assert_eq!(kinds_of(&sc), vec![("video".to_string(), norm(&format!("{ws}/out/walk.webm")))]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_recording_still_running_at_one_pass_lands_at_the_next() {
        let (root, ws, p) = media_fixture("split");
        file_aged(&format!("{ws}/out/demo.mp4"), 2.0);
        let tr = format!("{root}/t.jsonl");
        let (u, r) = bash_pair(&ws, "b1", "node record.mjs --out out/demo.mp4", now() - 60.0, 58.0);
        // The pass before read the call: this one starts at its result.
        let first = format!("{u}\n");
        std::fs::write(&tr, format!("{first}{r}\n")).unwrap();
        let mut ctx = Ctx::new(p.clone());
        let (sc, _) = scan_transcript(&mut ctx, &tr, first.len() as u64).unwrap();
        assert_eq!(kinds_of(&sc), vec![("video".to_string(), norm(&format!("{ws}/out/demo.mp4")))]);
        // A failed command's result is a string, and still names its call.
        let (u, mut r) = bash_pair(&ws, "b2", "node record.mjs --out out/demo.mp4 && false", now() - 10.0, 9.0);
        r["toolUseResult"] = json!("Error: Exit code 1");
        std::fs::write(&tr, format!("{u}\n{r}\n")).unwrap();
        let mut ctx = Ctx::new(p);
        let (sc, _) = scan_transcript(&mut ctx, &tr, 0).unwrap();
        assert_eq!(kinds_of(&sc).len(), 1);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_artifact_published_by_an_mcp_tool_is_a_row_and_a_fetched_one_is_not() {
        let (root, ws, p) = media_fixture("mcp-publish");
        let tr = format!("{root}/t.jsonl");
        let pair = |id: &str, name: &str, answer: Value| {
            let (mut u, mut r) = bash_pair(&ws, id, "", now() - 9.0, 1.0);
            u["message"]["content"][0]["name"] = json!(name);
            if answer.is_array() {
                r["message"]["content"][0]["content"] = answer.clone();
            }
            r["toolUseResult"] = answer;
            (u, r)
        };
        let said = |n: &str, more: Value| {
            let mut v = json!({"slug": "s", "title": format!("Page {n}"), "url": format!("https://claude.ai/artifact/{n}")});
            v.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            json!([{"type": "text", "text": "a notice"}, {"type": "text", "text": v.to_string()}])
        };
        let (u1, r1) = pair("m1", "mcp__claude-artifacts__publish_files", said("A1", json!({})));
        let (u2, r2) = pair("m2", "mcp__claude-artifacts__get_artifact", said("A2", json!({"history": []})));
        let (u3, r3) = pair("m3", "WebFetch", json!({"bytes": 9, "code": 200, "result": "", "url": "https://claude.ai/artifact/A3"}));
        // Their calls were read by the pass before.
        let (_, r4) = pair("m4", "", said("A4", json!({"history": ["1-a"]})));
        let (_, r5) = pair("m5", "", said("A5", json!({})));
        // A subagent's answer is only in its message.
        let (u6, mut r6) = pair("m6", "mcp__claude-artifacts__publish_version", said("A6", json!({})));
        r6.as_object_mut().unwrap().remove("toolUseResult");
        std::fs::write(&tr, [u1, r1, u2, r2, u3, r3, r4, r5, u6, r6].iter().map(|v| format!("{v}\n")).collect::<String>()).unwrap();
        let (sc, _) = scan_transcript(&mut Ctx::new(p), &tr, 0).unwrap();
        let got: Vec<_> = sc.rows.iter().map(|d| (d.row["kind"].as_str().unwrap(), d.row["title"].as_str().unwrap(), d.row["url"].as_str().unwrap())).collect();
        assert_eq!(got, [("artifact", "Page A1", "https://claude.ai/artifact/A1"), ("artifact", "Page A4", "https://claude.ai/artifact/A4"), ("artifact", "Page A6", "https://claude.ai/artifact/A6")]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn lone_surrogates_are_mended_like_python_reads_them() {
        let v = parse_line(br#"{"t": "a\ud83d", "u": "\ud83d\ude00", "w": "\\ud83d", "x": "\udc00z"}"#).unwrap();
        assert_eq!(v["t"], "a\u{fffd}");
        assert_eq!(v["u"], "\u{1f600}");
        assert_eq!(v["w"], "\\ud83d");
        assert_eq!(v["x"], "\u{fffd}z");
        assert!(parse_line(b"{not json").is_none());
    }

    #[test]
    fn timeline_is_bisect_right() {
        let mut t = Timeline::default();
        t.add("2020-01-01T10:00:05Z", "b");
        t.add("2020-01-01T10:00:00Z", "a");
        t.add("", "ignored");
        assert_eq!(t.at("2020-01-01T09:00:00Z"), "");
        assert_eq!(t.at("2020-01-01T10:00:00Z"), "a");
        assert_eq!(t.at("2020-01-01T10:00:04Z"), "a");
        assert_eq!(t.at("2099"), "b");
    }
}
