//! The chat's file finder (what `@` searches): a worktree's files and
//! folders, then every repo's, then the whole Mac's.
//!
//! A checkout's list is git's (tracked and untracked, with ignored ones
//! apart), kept in memory and read again when it is older than a moment. The
//! Mac's is Spotlight's, so nothing walks the home folder: a walk would ask
//! for Documents, Desktop and the rest one permission prompt at a time.

use std::collections::{HashMap, HashSet};
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The most entries one checkout's list keeps.
const FILES_MAX: usize = 300_000;
/// The most entries a folder outside git is walked for.
const WALK_MAX: usize = 20_000;
/// The most entries of one folder a browse reads.
const BROWSE_MAX: usize = 5_000;
/// The most Spotlight answers read for one search.
const SPOTLIGHT_MAX: usize = 20_000;
/// How long one Spotlight search may take: what it found by then is ranked.
const SPOTLIGHT_FOR: Duration = Duration::from_millis(2_500);
/// How long one git call may take.
const GIT_FOR: Duration = Duration::from_secs(20);
/// A list no search used for this long is let go.
const KEEP_FOR: Duration = Duration::from_secs(600);
/// A list read faster than this is read again in the search that finds it
/// old; a slower one, or another repo's, is answered as it is and read again
/// behind it.
const QUICK: Duration = Duration::from_millis(250);
/// The oldest list a search is answered from while it is read again: the
/// chat's own, and another repo's. An older one is waited for.
const OWN_STALE: Duration = Duration::from_secs(15);
const REPO_STALE: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    File,
    Dir,
}

/// One file or folder of a list, its path relative to the list's root.
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub path: Box<str>,
    pub kind: Kind,
    /// git ignores it.
    pub ignored: bool,
    /// git status's letter (M, A, R, U for a conflict), or None.
    pub status: Option<char>,
}

/// A checkout's files as they were `built`.
#[derive(Debug)]
pub struct Index {
    pub root: PathBuf,
    pub entries: Vec<Entry>,
    built: Instant,
    took: Duration,
}

impl Index {
    /// How many files it lists.
    pub fn files(&self) -> usize {
        self.entries.iter().filter(|e| e.kind == Kind::File).count()
    }

    /// Whether it lists `path`, and git does not ignore it.
    pub fn shows(&self, path: &str) -> bool {
        self.entries.binary_search_by(|e| (*e.path).cmp(path)).is_ok_and(|i| !self.entries[i].ignored)
    }

    /// The same list without what git ignores.
    pub fn shown(&self) -> Arc<Index> {
        let entries = self.entries.iter().filter(|e| !e.ignored).cloned().collect();
        Arc::new(Index { root: self.root.clone(), entries, built: self.built, took: self.took })
    }
}

/// One answer: an entry with where it is and why it is here.
#[derive(Clone, Debug)]
pub struct Hit {
    pub root: PathBuf,
    pub entry: Entry,
    pub score: i32,
    /// The matched characters, as UTF-16 offsets into `entry.path`.
    pub at: Vec<usize>,
    /// Picked before in this chat ("picked"), or Claude used it ("claude").
    pub why: Option<&'static str>,
}

// ---- matching ----

/// Where a score starts for each way a query can match. A name beats a
/// path, and a whole or leading match beats letters spread through it.
const EXACT: i32 = 1000;
const PREFIX: i32 = 560;
const NAME_WORD: i32 = 420;
const NAME_PART: i32 = 320;
const NAME_LETTERS: i32 = 160;
const PATH_WORD: i32 = 220;
const PATH_PART: i32 = 130;
const PATH_LETTERS: i32 = 0;

/// Each matched letter, one starting a word, one right after the last.
const LETTER: i32 = 10;
const STARTS: i32 = 12;
const NEXT: i32 = 6;
/// Letters this far apart on average are noise, not a match.
const LEAST_PER_LETTER: i32 = 7;

fn low(b: u8) -> u8 {
    b.to_ascii_lowercase()
}

/// Whether `s[i]` starts a word: first, after a separator, or a capital
/// after a small letter.
fn starts_word(s: &[u8], i: usize) -> bool {
    if i == 0 {
        return true;
    }
    let (p, c) = (s[i - 1], s[i]);
    matches!(p, b'/' | b'_' | b'-' | b'.' | b' ' | b'@' | b'(' | b'[')
        || (p.is_ascii_lowercase() && c.is_ascii_uppercase())
        || (!p.is_ascii_digit() && c.is_ascii_digit())
}

/// The first place `q` (small letters) is in `s`, a word's start first.
fn part(q: &[u8], s: &[u8]) -> Option<(usize, bool)> {
    if q.is_empty() || q.len() > s.len() {
        return None;
    }
    let mut first = None;
    for i in 0..=s.len() - q.len() {
        if s[i..i + q.len()].iter().zip(q).all(|(a, b)| low(*a) == *b) {
            if starts_word(s, i) {
                return Some((i, true));
            }
            first.get_or_insert(i);
        }
    }
    first.map(|i| (i, false))
}

fn in_order(q: &[u8], s: &[u8]) -> bool {
    let mut it = s.iter();
    q.iter().all(|c| it.any(|b| low(*b) == *c))
}

/// `q`'s letters in order in `s`, placed to score best; None when they are
/// too scattered. The places are worked out only when `places` asks.
fn letters(q: &[u8], s: &[u8], places: bool) -> Option<(i32, Vec<usize>)> {
    if !in_order(q, s) {
        return None;
    }
    const NO: i32 = i32::MIN / 2;
    let n = s.len();
    let mut prev = vec![NO; n];
    let mut rows: Vec<Vec<usize>> = Vec::new();
    for (i, c) in q.iter().enumerate() {
        let mut now = vec![NO; n];
        let mut from = vec![usize::MAX; if places { n } else { 0 }];
        // The best earlier place, its distance still to be taken off.
        let (mut far, mut far_at) = (NO, usize::MAX);
        for j in 0..n {
            if i > 0 && j > 0 {
                let v = prev[j - 1] + (j as i32 - 1);
                if prev[j - 1] > NO && v > far {
                    (far, far_at) = (v, j - 1);
                }
            }
            if low(s[j]) != *c {
                continue;
            }
            let here = LETTER + if starts_word(s, j) { STARTS } else { 0 };
            let (best, at) = if i == 0 {
                (0, usize::MAX)
            } else {
                let next = if j > 0 && prev[j - 1] > NO { prev[j - 1] + NEXT } else { NO };
                let gap = if far > NO { far - (j as i32 - 1) } else { NO };
                if next >= gap { (next, j.wrapping_sub(1)) } else { (gap, far_at) }
            };
            if best > NO {
                now[j] = best + here;
                if places {
                    from[j] = at;
                }
            }
        }
        prev = now;
        if places {
            rows.push(from);
        }
    }
    let (end, score) = prev.iter().copied().enumerate().max_by_key(|(i, v)| (*v, std::cmp::Reverse(*i)))?;
    if score < q.len() as i32 * LEAST_PER_LETTER {
        return None;
    }
    let mut at = Vec::new();
    if places {
        let mut j = end;
        for from in rows.iter().rev() {
            at.push(j);
            j = from[j];
        }
        at.reverse();
    }
    Some((score, at))
}

fn name_at(path: &str) -> usize {
    path.rfind('/').map_or(0, |i| i + 1)
}

/// How well `q` (small letters, not empty) matches `path`: its score and the
/// matched bytes, or None.
fn rank(q: &[u8], path: &str, places: bool) -> Option<(i32, Vec<usize>)> {
    let s = path.as_bytes();
    let from = name_at(path);
    let span = |i: usize| if places { (i..i + q.len()).collect() } else { Vec::new() };
    let short = |v: i32| v - (s.len() as i32) / 6 - ((s.len() - from) as i32) / 3;
    let in_name = || {
        if q.contains(&b'/') {
            return None;
        }
        let name = &s[from..];
        let Some((i, word)) = part(q, name) else {
            return letters(q, name, places).map(|(v, at)| (NAME_LETTERS + v, at.into_iter().map(|i| i + from).collect()));
        };
        let whole = i == 0 && (q.len() == name.len() || name[q.len()] == b'.');
        let tier = if whole { EXACT } else if i == 0 { PREFIX } else if word { NAME_WORD } else { NAME_PART };
        Some((tier, span(from + i)))
    };
    let in_path = || {
        let Some((i, word)) = part(q, s) else {
            return letters(q, s, places).map(|(v, at)| (PATH_LETTERS + v, at));
        };
        // A path typed up to its end, or up to the name's extension.
        let end = i + q.len();
        let whole = word && end > from && (end == s.len() || s[end] == b'.');
        Some((if whole { EXACT } else if word { PATH_WORD } else { PATH_PART }, span(i)))
    };
    in_name().or_else(in_path).map(|(v, at)| (short(v), at))
}

/// `rank` for one or more words: each must be somewhere in the path, in any
/// order. Beside another, a word's letters stay together, and one of one or
/// two letters starts a word, so a sentence typed on after the @ soon matches
/// nothing.
fn rank_all(words: &[&[u8]], path: &str, places: bool) -> Option<(i32, Vec<usize>)> {
    let [first, rest @ ..] = words else { return None };
    if rest.is_empty() {
        return rank(first, path, places);
    }
    let mut sum = 0;
    let mut at = Vec::new();
    for w in words {
        let (_, word) = part(w, path.as_bytes())?;
        if !word && w.len() < 3 {
            return None;
        }
        let (v, a) = rank(w, path, places)?;
        sum += v;
        at.extend(a);
    }
    at.sort_unstable();
    at.dedup();
    Some((sum / words.len() as i32, at))
}

/// Byte offsets into `s` as UTF-16 ones, as the page counts.
fn utf16(s: &str, at: &[usize]) -> Vec<usize> {
    if s.is_ascii() {
        return at.to_vec();
    }
    let mut out = Vec::new();
    let mut n = 0;
    for (i, c) in s.char_indices() {
        if at.contains(&i) {
            out.extend(n..n + c.len_utf16());
        }
        n += c.len_utf16();
    }
    out
}

/// What a search leans towards: paths relative to the first root, nearest
/// first.
#[derive(Default)]
pub struct Near {
    /// Files the person picked before.
    pub picked: Vec<String>,
    /// Files Claude read or changed in this chat.
    pub claude: Vec<String>,
}

impl Near {
    fn why(&self) -> HashMap<&str, (i32, &'static str)> {
        let mut m = HashMap::new();
        for (list, most, why) in [(&self.picked, 70, "picked"), (&self.claude, 50, "claude")] {
            for (i, p) in list.iter().enumerate() {
                m.entry(p.as_str()).or_insert(((most - 2 * i as i32).max(20), why));
            }
        }
        m
    }
}

/// The best `limit` entries for `q` over `lists`, and how many matched. The
/// first list is the chat's own: its files lean up a little, and `near`
/// names files there. Words with spaces between them may come in any order;
/// a name that has the whole of `q`, its spaces too, leads.
pub fn search(lists: &[Arc<Index>], q: &str, near: &Near, limit: usize) -> (Vec<Hit>, usize) {
    let ql = q.trim_end_matches('/').to_ascii_lowercase().into_bytes();
    if ql.is_empty() {
        return (Vec::new(), 0);
    }
    let words: Vec<&[u8]> = ql.split(|b| b.is_ascii_whitespace()).filter(|w| !w.is_empty()).collect();
    let ranked = |path: &str, places: bool| {
        let whole = words.len() > 1 && part(&ql, path.as_bytes()).is_some();
        if whole { rank(&ql, path, places) } else { rank_all(&words, path, places) }
    };
    let dirs_only = q.ends_with('/');
    let why = near.why();
    let mut found: Vec<(i32, usize, usize)> = Vec::new();
    for (l, list) in lists.iter().enumerate() {
        for (e, entry) in list.entries.iter().enumerate() {
            if dirs_only && entry.kind != Kind::Dir {
                continue;
            }
            let Some((mut v, _)) = ranked(&entry.path, false) else { continue };
            if l == 0 {
                v += 15 + why.get(&*entry.path).map_or(0, |w| w.0) + if entry.status.is_some() { 25 } else { 0 };
            }
            if entry.kind == Kind::Dir {
                v -= 20;
            }
            // Below every other name that has the letters in a row.
            if entry.ignored {
                v -= 700;
            }
            found.push((v, l, e));
        }
    }
    let total = found.len();
    let order = |a: &(i32, usize, usize), b: &(i32, usize, usize)| {
        let p = |x: &(i32, usize, usize)| &lists[x.1].entries[x.2].path;
        b.0.cmp(&a.0).then_with(|| p(a).len().cmp(&p(b).len())).then_with(|| p(a).cmp(p(b))).then(a.1.cmp(&b.1))
    };
    if found.len() > limit && limit > 0 {
        found.select_nth_unstable_by(limit - 1, order);
        found.truncate(limit);
    }
    found.sort_by(order);
    let hits = found
        .into_iter()
        .take(limit)
        .map(|(score, l, e)| {
            let entry = lists[l].entries[e].clone();
            let at = ranked(&entry.path, true).map(|r| utf16(&entry.path, &r.1)).unwrap_or_default();
            let why = if l == 0 { why.get(&*entry.path).map(|w| w.1) } else { None };
            Hit { root: lists[l].root.clone(), entry, score, at, why }
        })
        .collect();
    (hits, total)
}

fn plain(list: &Index, entry: &Entry, why: Option<&'static str>) -> Hit {
    Hit { root: list.root.clone(), entry: entry.clone(), score: 0, at: Vec::new(), why }
}

/// What a bare `@` offers: files picked before, those Claude used, then the
/// changed ones (newest first), then the top of the tree.
pub fn start(list: &Index, near: &Near, limit: usize) -> Vec<Hit> {
    let by: HashMap<&str, &Entry> = list.entries.iter().map(|e| (&*e.path, e)).collect();
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out: Vec<Hit> = Vec::new();
    for (from, most, why) in [(&near.picked, limit.div_ceil(3), "picked"), (&near.claude, limit.div_ceil(3), "claude")] {
        let mut n = 0;
        for p in from.iter() {
            let Some((k, e)) = by.get_key_value(p.as_str()) else { continue };
            if n < most && seen.insert(k) {
                out.push(plain(list, e, Some(why)));
                n += 1;
            }
        }
    }
    let mut changed: Vec<(std::time::SystemTime, &Entry)> = list
        .entries
        .iter()
        .filter(|e| e.status.is_some() && e.kind == Kind::File && !seen.contains(&*e.path))
        .take(400)
        .map(|e| (std::fs::metadata(list.root.join(&*e.path)).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH), e))
        .collect();
    changed.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));
    for (_, e) in changed {
        seen.insert(&e.path);
        out.push(plain(list, e, None));
    }
    if out.len() < limit {
        out.extend(children(list, "").into_iter().filter(|h| !h.entry.ignored && !seen.contains(&*h.entry.path)));
    }
    out.truncate(limit);
    out
}

/// What folder `dir` ("" for the root) of `list` holds, folders first.
pub fn children(list: &Index, dir: &str) -> Vec<Hit> {
    let lead = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    let mut out: Vec<Hit> = list
        .entries
        .iter()
        .filter(|e| e.path.strip_prefix(lead.as_str()).is_some_and(|r| !r.is_empty() && !r.contains('/')))
        .map(|e| plain(list, e, None))
        .collect();
    out.sort_by_cached_key(|h| (h.entry.ignored, h.entry.kind == Kind::File, h.entry.path.to_lowercase()));
    out
}

/// The folder of `list` that `q` names with its trailing slash, as it is
/// spelled there.
pub fn named_dir<'a>(list: &'a Index, q: &str) -> Option<&'a str> {
    let want = q.strip_suffix('/')?;
    let dirs = || list.entries.iter().filter(|e| e.kind == Kind::Dir);
    dirs().find(|e| &*e.path == want).or_else(|| dirs().find(|e| e.path.eq_ignore_ascii_case(want))).map(|e| &*e.path)
}

// ---- a checkout's list ----

/// A name that can go in a message as it is: no line breaks, control
/// characters or quotes.
fn sayable(p: &str) -> bool {
    !p.is_empty() && !p.chars().any(|c| c.is_control() || c == '"' || c == '\u{fffd}')
}

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let r = root.to_string_lossy();
    // No optional locks: status must not take the index lock Claude's own
    // git commands need.
    let mut a = vec!["--no-optional-locks", "-C", &*r];
    a.extend(args);
    crate::py::run("git", &a, GIT_FOR).filter(|(code, _, _)| *code == 0).map(|(_, out, _)| out)
}

/// What `git status --porcelain -z` says: each path's letter, and the
/// deleted ones. An untracked folder is one path ending in a slash.
fn statuses(text: &str) -> (HashMap<String, char>, HashSet<String>) {
    let (mut marks, mut gone) = (HashMap::new(), HashSet::new());
    let mut it = text.split('\0');
    while let Some(line) = it.next() {
        let Some((xy, path)) = line.split_at_checked(3).filter(|(xy, _)| xy.ends_with(' ')) else { continue };
        let x = &xy[..2];
        if x.contains(['R', 'C']) {
            // The name it had follows on its own.
            it.next();
        }
        let mark = match x {
            "??" => 'A',
            "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU" => 'U',
            _ if x.ends_with('D') || x == "D " => {
                gone.insert(path.to_string());
                continue;
            }
            _ if x.starts_with(['A', 'R', 'C']) => x.chars().next().unwrap_or('M'),
            _ => 'M',
        };
        marks.insert(path.to_string(), mark);
    }
    (marks, gone)
}

/// The list for `files` (paths ending in a slash are folders), with every
/// folder on the way to one.
fn entries(files: Vec<(String, bool)>, marks: &HashMap<String, char>, gone: &HashSet<String>) -> Vec<Entry> {
    let new_dirs: Vec<&String> = marks.keys().filter(|k| k.ends_with('/')).collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut dirs: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for (path, ignored) in files {
        if out.len() >= FILES_MAX {
            break;
        }
        if !sayable(&path) || gone.contains(&path) || !seen.insert(path.clone()) {
            continue;
        }
        let is_dir = path.ends_with('/');
        let bare = path.trim_end_matches('/');
        if !ignored {
            for (i, _) in bare.match_indices('/') {
                if !dirs.contains(&bare[..i]) {
                    dirs.insert(bare[..i].to_string());
                }
            }
        }
        if is_dir && !ignored {
            dirs.insert(bare.to_string());
            continue;
        }
        let status = marks.get(&path).copied().or_else(|| new_dirs.iter().any(|d| path.starts_with(d.as_str())).then_some('A'));
        out.push(Entry { path: bare.into(), kind: if is_dir { Kind::Dir } else { Kind::File }, ignored, status: status.filter(|_| !ignored) });
    }
    out.extend(dirs.into_iter().map(|d| Entry { path: d.into(), kind: Kind::Dir, ignored: false, status: None }));
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// Folders a walk outside git leaves out.
fn heavy(name: &str) -> bool {
    name.starts_with('.') || matches!(name, "node_modules" | "target" | "__pycache__" | "venv" | "Library")
}

/// A folder outside git, walked nearest first. The home folder, or one that
/// holds it, is listed one level deep: walking it would ask for every
/// protected folder in it.
fn walk(root: &Path, home: &Path) -> Vec<Entry> {
    let deep = !home.starts_with(root);
    let mut out = Vec::new();
    let mut next = std::collections::VecDeque::from([root.to_path_buf()]);
    while let Some(dir) = next.pop_front() {
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            if out.len() >= WALK_MAX {
                return out;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            let p = e.path();
            let Some(rel) = p.strip_prefix(root).ok().and_then(Path::to_str).filter(|r| sayable(r)) else { continue };
            // A link is a file here, so a loop of them ends.
            let is_dir = e.file_type().is_ok_and(|t| t.is_dir());
            if is_dir && heavy(&name) {
                continue;
            }
            out.push(Entry { path: rel.into(), kind: if is_dir { Kind::Dir } else { Kind::File }, ignored: false, status: None });
            if is_dir && deep {
                next.push_back(p);
            }
        }
    }
    out
}

/// The list of `root`: with what changed and what git ignores when it is
/// the chat's `own`. The other repos' is one git call each, as there can be
/// a hundred of them.
fn build(root: &Path, own: bool) -> Index {
    let t = Instant::now();
    let listed = |text: String, ignored: bool| text.split('\0').map(|p| (p.to_string(), ignored)).collect::<Vec<_>>();
    let files = || listed(git(root, &["ls-files", "-z", "-co", "--exclude-standard"]).unwrap_or_default(), false);
    let entries = if crate::githead::git_dir(root).is_none() {
        walk(root, &crate::py::home())
    } else if !own {
        entries(files(), &HashMap::new(), &HashSet::new())
    } else {
        std::thread::scope(|s| {
            let st = s.spawn(|| git(root, &["status", "--porcelain=v1", "-z", "-unormal"]).unwrap_or_default());
            let ig = s.spawn(|| git(root, &["ls-files", "-z", "-oi", "--exclude-standard", "--directory"]).unwrap_or_default());
            let mut all = files();
            let (marks, gone) = statuses(&st.join().unwrap_or_default());
            all.extend(listed(ig.join().unwrap_or_default(), true));
            entries(all, &marks, &gone)
        })
    };
    Index { root: root.to_path_buf(), entries, built: Instant::now(), took: t.elapsed() }
}

#[derive(Default)]
struct Slot {
    list: Option<Arc<Index>>,
    refreshing: bool,
}

struct Kept {
    slot: Arc<Mutex<Slot>>,
    used: Instant,
}

/// The lists by root, and whether each is a chat's own.
type Lists = HashMap<(PathBuf, bool), Kept>;

fn kept() -> &'static Mutex<Lists> {
    static K: OnceLock<Mutex<Lists>> = OnceLock::new();
    K.get_or_init(Default::default)
}

/// The list of the chat's own checkout (or folder) `root`, at most about
/// `fresh` old, or OWN_STALE when it is slow to read. Searches that arrive while it is first read wait for that one
/// read.
pub fn index(root: &Path, fresh: Duration) -> Arc<Index> {
    list_of(root, true, fresh)
}

fn list_of(root: &Path, own: bool, fresh: Duration) -> Arc<Index> {
    let slot = {
        let mut k = kept().lock().unwrap_or_else(|p| p.into_inner());
        k.retain(|(r, _), v| r == root || v.used.elapsed() < KEEP_FOR);
        let e = k.entry((root.to_path_buf(), own)).or_insert_with(|| Kept { slot: Default::default(), used: Instant::now() });
        e.used = Instant::now();
        e.slot.clone()
    };
    let mut s = slot.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(list) = s.list.clone() {
        if list.built.elapsed() < fresh {
            return list;
        }
        let stale = if own { OWN_STALE } else { REPO_STALE };
        if (!own || list.took > QUICK) && list.built.elapsed() < stale {
            if !s.refreshing {
                s.refreshing = true;
                let (slot, root) = (slot.clone(), root.to_path_buf());
                std::thread::spawn(move || {
                    let new = Arc::new(build(&root, own));
                    let mut s = slot.lock().unwrap_or_else(|p| p.into_inner());
                    s.list = Some(new);
                    s.refreshing = false;
                });
            }
            return list;
        }
    }
    let list = Arc::new(build(root, own));
    s.list = Some(list.clone());
    list
}

/// The lists of `roots`, read side by side: the first is the chat's own.
pub fn indexes(roots: &[PathBuf], fresh: Duration) -> Vec<Arc<Index>> {
    let mut out = Vec::new();
    for (n, some) in roots.chunks(8).enumerate() {
        std::thread::scope(|s| {
            let jobs: Vec<_> = some.iter().enumerate().map(|(i, r)| s.spawn(move || list_of(r, n + i == 0, fresh))).collect();
            out.extend(jobs.into_iter().filter_map(|j| j.join().ok()));
        });
    }
    out
}

/// `lists` with each repo's file listed once: worktrees of one repo hold
/// mostly the same files, so a later one keeps only what the earlier ones
/// of its repo lack. The first list stays whole.
pub fn once_per_repo(lists: Vec<Arc<Index>>) -> Vec<Arc<Index>> {
    let repo = |l: &Index| crate::githead::git_dir(&l.root).map(|d| crate::githead::common_dir(&d)).map(|d| std::fs::canonicalize(&d).unwrap_or(d));
    let mut seen: HashMap<PathBuf, Vec<Arc<Index>>> = HashMap::new();
    let mut out = Vec::new();
    for l in lists {
        let Some(key) = repo(&l) else {
            out.push(l);
            continue;
        };
        let before = seen.entry(key).or_default();
        if before.is_empty() {
            out.push(l.clone());
        } else {
            // Each list is sorted by path.
            let known = |p: &str| before.iter().any(|b| b.entries.binary_search_by(|e| (*e.path).cmp(p)).is_ok());
            let entries: Vec<Entry> = l.entries.iter().filter(|e| !e.ignored && !known(&e.path)).cloned().collect();
            out.push(Arc::new(Index { root: l.root.clone(), entries, built: l.built, took: l.took }));
        }
        before.push(l);
    }
    out
}

// ---- a path typed out ----

/// Whether `q` is a path to follow (`~/…`, `/…`, `./…`, `../…`), not words
/// to search for.
pub fn is_path(q: &str) -> bool {
    q == "~" || q == ".." || ["~/", "/", "./", "../"].iter().any(|p| q.starts_with(p))
}

/// The folder `q` has reached and what it lists there: its entries that
/// match the last word, those starting with it first. Hidden files show once
/// that word starts with a dot.
pub fn browse(q: &str, cwd: &Path, home: &Path, limit: usize) -> Result<(PathBuf, Vec<Hit>, usize), String> {
    let q = if q == "~" || q == ".." { format!("{q}/") } else { q.to_string() };
    let (head, word) = q.split_at(q.rfind('/').map_or(0, |i| i + 1));
    let dir = match head.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => cwd.join(head),
    };
    let dir = std::fs::canonicalize(&dir).map_err(|_| format!("No folder {head}"))?;
    let read = std::fs::read_dir(&dir).map_err(|e| match e.kind() {
        std::io::ErrorKind::PermissionDenied => format!("macOS does not let the app read {head}"),
        std::io::ErrorKind::NotADirectory => format!("{head} is not a folder"),
        _ => format!("{head}: {e}"),
    })?;
    let w = word.to_ascii_lowercase().into_bytes();
    let mut found: Vec<(i32, Entry, Vec<usize>)> = Vec::new();
    for e in read.flatten().take(BROWSE_MAX) {
        let Ok(name) = e.file_name().into_string() else { continue };
        if !sayable(&name) || name.starts_with('.') != word.starts_with('.') {
            continue;
        }
        let Some((v, at)) = (if w.is_empty() { Some((0, Vec::new())) } else { rank(&w, &name, true) }) else { continue };
        let is_dir = e.file_type().is_ok_and(|t| t.is_dir() || (t.is_symlink() && e.path().is_dir()));
        let at = utf16(&name, &at);
        found.push((v, Entry { path: name.into(), kind: if is_dir { Kind::Dir } else { Kind::File }, ignored: false, status: None }, at));
    }
    found.sort_by_cached_key(|(v, e, _)| (-v, e.kind == Kind::File, e.path.to_lowercase()));
    let total = found.len();
    let hits = found.into_iter().take(limit).map(|(score, entry, at)| Hit { root: dir.clone(), entry, score, at, why: None }).collect();
    Ok((dir, hits, total))
}

// ---- the whole Mac ----

/// Spotlight's query for a name holding each of `words`, or with `any` one of
/// them: quotes, stars and backslashes in one are the letters they are. With
/// `dirs`, only folders.
fn spotlight_query(words: &str, dirs: bool, any: bool) -> String {
    let one = |word: &str| {
        let mut w = String::new();
        for c in word.chars() {
            if matches!(c, '"' | '\\' | '*' | '\'') {
                w.push('\\');
            }
            w.push(c);
        }
        format!("kMDItemFSName == \"*{w}*\"cd")
    };
    let all = words.split_whitespace().map(one).collect::<Vec<_>>().join(if any { " || " } else { " && " });
    let all = if any { format!("({all})") } else { all };
    let only = if dirs { " && kMDItemContentTypeTree == \"public.folder\"" } else { "" };
    format!("{all}{only}")
}

/// Whether a Spotlight answer (relative to home) is one to offer: not the
/// system's, not a dependency's, not a build's.
fn worth(rel: &str) -> bool {
    !rel.starts_with("Library/") && sayable(rel) && !rel.split('/').any(|p| p.starts_with('.') || matches!(p, "node_modules" | "target" | "__pycache__" | "DerivedData"))
}

/// The files and folders under `home` whose name holds `q`'s last part, by
/// Spotlight, as one list to search. The second answer is whether Spotlight
/// had more than was read.
///
/// Of several words, some may be in a folder's name, which Spotlight cannot be
/// asked for: names with one of them are read too, and `search` keeps the paths
/// with the rest. Those with every word come first, so a limit cuts them last.
pub fn spotlight(q: &str, home: &Path) -> Result<(Index, bool), String> {
    let (mut list, cut) = spotlit(q, home, false)?;
    if cut || last_part(q).split_whitespace().count() < 2 {
        return Ok((list, cut));
    }
    let (wider, cut) = spotlit(q, home, true)?;
    let have: std::collections::HashSet<_> = list.entries.iter().map(|e| e.path.clone()).collect();
    list.entries.extend(wider.entries.into_iter().filter(|e| !have.contains(&e.path)));
    list.took += wider.took;
    Ok((list, cut))
}

/// The part of `q` that names what is looked for: after its last slash, or the
/// folder it ends with.
fn last_part(q: &str) -> &str {
    q.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

fn spotlit(q: &str, home: &Path, any: bool) -> Result<(Index, bool), String> {
    // `invoices/` asks for a folder of that name, as in `search`.
    let dirs = q.ends_with('/');
    let word = last_part(q);
    let t = Instant::now();
    let mut child = Command::new("/usr/bin/mdfind")
        .arg("-0")
        .arg("-onlyin")
        .arg(home)
        .arg(spotlight_query(word, dirs, any))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Spotlight's mdfind is not here, so only repos can be searched".to_string())?;
    let out = child.stdout.take().ok_or("Spotlight gave no answer")?;
    let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1024);
    std::thread::spawn(move || {
        for p in std::io::BufReader::new(out).split(0).map_while(Result::ok) {
            if tx.send(p).is_err() {
                return;
            }
        }
    });
    let mut paths: Vec<String> = Vec::new();
    let mut cut = false;
    let mut read = 0;
    loop {
        match rx.recv_timeout(SPOTLIGHT_FOR.saturating_sub(t.elapsed())) {
            Ok(p) => {
                read += 1;
                if let Some(rel) = String::from_utf8(p).ok().and_then(|p| Path::new(&p).strip_prefix(home).ok().and_then(Path::to_str).map(str::to_string)).filter(|r| worth(r)) {
                    paths.push(rel);
                }
                if read >= SPOTLIGHT_MAX {
                    cut = true;
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                cut = true;
                break;
            }
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    let kind = if dirs { Kind::Dir } else { Kind::File };
    let entries = paths.into_iter().map(|p| Entry { path: p.into(), kind, ignored: false, status: None }).collect();
    Ok((Index { root: home.to_path_buf(), entries, built: Instant::now(), took: t.elapsed() }, cut))
}

/// `mac` without what `lists` (each one whole) already hold: files in those
/// checkouts, and another worktree's copies of them.
pub fn beyond(mac: Index, lists: &[Arc<Index>]) -> Index {
    let repo_of = |top: &Path| crate::githead::git_dir(top).map(|d| crate::githead::common_dir(&d)).map(|d| std::fs::canonicalize(&d).unwrap_or(d));
    let known: Vec<(Option<PathBuf>, &Arc<Index>)> = lists.iter().map(|l| (repo_of(&l.root), l)).collect();
    // Many answers share a folder, and many folders a checkout.
    let mut tops: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
    let mut repos: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
    fn top_of(dir: &Path, stop: &Path, tops: &mut HashMap<PathBuf, Option<PathBuf>>) -> Option<PathBuf> {
        if let Some(t) = tops.get(dir) {
            return t.clone();
        }
        let t = if dir.join(".git").exists() && crate::githead::git_dir(dir).is_some() {
            Some(dir.to_path_buf())
        } else if dir == stop {
            None
        } else {
            dir.parent().and_then(|p| top_of(p, stop, tops))
        };
        tops.insert(dir.to_path_buf(), t.clone());
        t
    }
    let Index { root, entries, built, took } = mac;
    let entries = entries
        .into_iter()
        .filter(|e| {
            let abs = root.join(&*e.path);
            let Some(top) = abs.parent().and_then(|d| top_of(d, &root, &mut tops)) else { return true };
            if known.iter().any(|(_, l)| l.root == top) {
                return false;
            }
            let repo = repos.entry(top.clone()).or_insert_with(|| repo_of(&top)).clone();
            let Some(rel) = abs.strip_prefix(&top).ok().and_then(Path::to_str) else { return true };
            repo.is_none() || !known.iter().any(|(r, l)| *r == repo && l.entries.binary_search_by(|x| (*x.path).cmp(rel)).is_ok())
        })
        .collect();
    Index { root, entries, built, took }
}

// ---- a look at one ----

/// The most lines a look gives, and the most characters of each.
pub const PEEK_LINES: usize = 60;
const PEEK_WIDE: usize = 240;
/// How far into a file a look reads.
const PEEK_BYTES: u64 = 24 * 1024 * 1024;

/// What a look at a file shows.
#[derive(Debug, PartialEq)]
pub enum Peek {
    /// Lines from line `from` (1 is the first).
    Text { from: usize, lines: Vec<String> },
    Dir { names: Vec<(String, bool)>, more: usize },
    Binary,
    /// In iCloud and not on this Mac: reading it would download it.
    Away,
}

/// Whether `m` is a placeholder for a file iCloud keeps.
#[cfg(target_os = "macos")]
fn away(m: &std::fs::Metadata) -> bool {
    use std::os::macos::fs::MetadataExt;
    const SF_DATALESS: u32 = 0x4000_0000;
    m.st_flags() & SF_DATALESS != 0
}
#[cfg(not(target_os = "macos"))]
fn away(_: &std::fs::Metadata) -> bool {
    false
}

/// The first lines of `path`, or those from a little above `line`; a
/// folder's names; or why neither.
pub fn peek(path: &Path, line: Option<usize>) -> Result<Peek, String> {
    let m = std::fs::metadata(path).map_err(|_| "It is gone".to_string())?;
    if away(&m) {
        return Ok(Peek::Away);
    }
    if m.is_dir() {
        let mut names: Vec<(String, bool)> = std::fs::read_dir(path)
            .map_err(|e| e.to_string())?
            .flatten()
            .take(BROWSE_MAX)
            .map(|e| (e.file_name().to_string_lossy().into_owned(), e.file_type().is_ok_and(|t| t.is_dir())))
            .filter(|(n, _)| n != ".git" && n != ".DS_Store")
            .collect();
        names.sort_by_cached_key(|(n, d)| (!d, n.to_lowercase()));
        let more = names.len().saturating_sub(PEEK_LINES);
        names.truncate(PEEK_LINES);
        return Ok(Peek::Dir { names, more });
    }
    // A pipe or a device would never end.
    if !m.is_file() {
        return Ok(Peek::Binary);
    }
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut r = std::io::BufReader::new(std::io::Read::take(file, PEEK_BYTES));
    if r.fill_buf().map_err(|e| e.to_string())?.contains(&0) {
        return Ok(Peek::Binary);
    }
    let from = line.unwrap_or(1).saturating_sub(3).max(1);
    let mut lines = Vec::new();
    let mut buf = Vec::new();
    for n in 1..from + PEEK_LINES {
        buf.clear();
        if r.read_until(b'\n', &mut buf).map_err(|e| e.to_string())? == 0 {
            break;
        }
        if n >= from {
            let s = String::from_utf8_lossy(&buf);
            lines.push(s.trim_end_matches(['\n', '\r']).chars().take(PEEK_WIDE).collect());
        }
    }
    Ok(Peek::Text { from, lines })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(paths: &[&str]) -> Arc<Index> {
        let files = paths.iter().map(|p| (p.trim_start_matches('!').to_string(), p.starts_with('!'))).collect();
        Arc::new(Index { root: "/r".into(), entries: entries(files, &HashMap::new(), &HashSet::new()), built: Instant::now(), took: Duration::ZERO })
    }

    fn found(l: &Arc<Index>, q: &str) -> Vec<String> {
        search(std::slice::from_ref(l), q, &Near::default(), 10).0.into_iter().map(|h| h.entry.path.into()).collect()
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("filefind-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::canonicalize(d).unwrap()
    }

    const TREE: [&str; 9] = [
        "app/ui/chat.ts", "app/ui/chat.css", "app/ui/chat_turns_model.ts", "app/ui/palette.ts", "app/crates/core/src/chat/mod.rs",
        "docs/chatter.md", "README.md", "app/ui/ChatBand.tsx", "!dist/chat.js",
    ];

    #[test]
    fn a_name_beats_a_path_and_a_whole_name_beats_a_part() {
        let l = list(&TREE);
        let f = found(&l, "chat");
        assert_eq!(f[0], "app/ui/chat.ts", "{f:?}");
        assert_eq!(f[1], "app/ui/chat.css", "{f:?}");
        let at = |p: &str| f.iter().position(|x| x == p).unwrap();
        assert!(at("docs/chatter.md") < at("dist/chat.js"), "ignored last: {f:?}");
        assert_eq!(found(&l, "chat.css")[0], "app/ui/chat.css");
        assert_eq!(found(&l, "CHATBAND")[0], "app/ui/ChatBand.tsx");
    }

    #[test]
    fn letters_find_words_and_scattered_ones_do_not() {
        let l = list(&TREE);
        assert_eq!(found(&l, "ctm")[0], "app/ui/chat_turns_model.ts");
        assert_eq!(found(&l, "cb")[0], "app/ui/ChatBand.tsx");
        assert_eq!(found(&l, "ui/pal")[0], "app/ui/palette.ts");
        assert_eq!(found(&l, "ui/chat")[0], "app/ui/chat.ts");
        assert!(found(&l, "adsd").is_empty(), "{:?}", found(&l, "adsd"));
        assert!(found(&l, "zebra").is_empty());
    }

    #[test]
    fn words_with_spaces_match_in_any_order() {
        let l = list(&[&TREE[..], &["docs/chat notes.md"]].concat());
        assert_eq!(found(&l, "model chat"), ["app/ui/chat_turns_model.ts"]);
        assert_eq!(found(&l, "ui pal "), ["app/ui/palette.ts"], "a folder's word and a name's, and a space at the end");
        assert_eq!(found(&l, "chat notes")[0], "docs/chat notes.md");
        // A sentence goes on: scattered letters and bits inside words are no match.
        assert!(found(&l, "chat ctm").is_empty() && found(&l, "chat at").is_empty() && found(&l, "chat and then").is_empty());
        let one = |q: &str| search(&[list(&["app/chat_model.ts"])], q, &Near::default(), 1).0[0].at.clone();
        assert_eq!(one("mod app"), [0, 1, 2, 9, 10, 11]);
        assert!(found(&l, "   ").is_empty());
    }

    #[test]
    fn the_matched_letters_are_marked_in_the_pages_units() {
        let one = |p: &str, q: &str| search(&[list(&[p])], q, &Near::default(), 1).0[0].at.clone();
        assert_eq!(one("app/ui/chat.ts", "chat"), [7, 8, 9, 10]);
        assert_eq!(one("app/chat_turns_model.ts", "ctm"), [4, 9, 15]);
        // é is two bytes and one unit; the wave is four bytes and two.
        assert_eq!(one("é🌊/chat.ts", "chat"), [4, 5, 6, 7]);
    }

    #[test]
    fn what_was_picked_or_changed_leans_up() {
        let l = list(&["a/config.ts", "b/config.ts", "c/config.ts"]);
        let near = Near { picked: vec!["c/config.ts".into()], claude: vec!["b/config.ts".into()] };
        let (h, n) = search(&[l], "config", &near, 2);
        assert_eq!(n, 3, "counts what the limit leaves out");
        assert_eq!(h.iter().map(|h| (&*h.entry.path, h.why)).collect::<Vec<_>>(), [("c/config.ts", Some("picked")), ("b/config.ts", Some("claude"))]);
    }

    #[test]
    fn folders_are_found_and_open_to_their_children() {
        let l = list(&TREE);
        assert_eq!(named_dir(&l, "APP/ui/"), Some("app/ui"));
        assert_eq!(named_dir(&l, "app/ui"), None, "no slash: words to search for");
        let c: Vec<String> = children(&l, "app").into_iter().map(|h| h.entry.path.into()).collect();
        assert_eq!(c, ["app/crates", "app/ui"]);
        let f = found(&l, "crat/");
        assert_eq!(f[0], "app/crates");
        assert!(!f.iter().any(|p| p.contains('.')), "a slash keeps folders: {f:?}");
    }

    #[test]
    fn a_bare_at_starts_from_what_is_near() {
        let l = list(&TREE);
        let near = Near { picked: vec!["README.md".into(), "gone.md".into()], claude: vec!["app/ui/palette.ts".into(), "README.md".into()] };
        let s: Vec<(String, Option<&str>)> = start(&l, &near, 6).into_iter().map(|h| (h.entry.path.into(), h.why)).collect();
        assert_eq!(s, [("README.md".into(), Some("picked")), ("app/ui/palette.ts".into(), Some("claude")), ("app".into(), None), ("docs".into(), None)]);
    }

    #[test]
    fn status_reads_new_changed_renamed_and_deleted() {
        let (m, gone) = statuses(" M a.rs\0?? new/\0R  to.rs\0from.rs\0 D dead.rs\0UU both.rs\0A  add.rs\0");
        assert_eq!((m["a.rs"], m["new/"], m["to.rs"], m["both.rs"], m["add.rs"]), ('M', 'A', 'R', 'U', 'A'));
        assert!(gone.contains("dead.rs") && m.len() == 5, "{m:?}");
        let e = entries(vec![("new/x.rs".into(), false), ("dead.rs".into(), false), ("bad\nname".into(), false)], &m, &gone);
        assert_eq!(e.iter().map(|e| (&*e.path, e.status)).collect::<Vec<_>>(), [("new", None), ("new/x.rs", Some('A'))]);
    }

    #[test]
    fn a_checkout_is_listed_with_its_changes_and_a_worktree_adds_only_its_own() {
        let d = tmp("git");
        let (a, b) = (d.join("a"), d.join("b"));
        std::fs::create_dir_all(a.join("src")).unwrap();
        let g = |dir: &Path, args: &[&str]| {
            let o = Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().unwrap();
            assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        };
        g(&a, &["init", "-q"]);
        for (f, t) in [("src/one.rs", "1"), ("src/two.rs", "2"), ("gone.rs", "3"), (".gitignore", "*.log\n")] {
            std::fs::write(a.join(f), t).unwrap();
        }
        g(&a, &["add", "."]);
        g(&a, &["commit", "-qm", "x"]);
        g(&a, &["worktree", "add", "-q", b.to_str().unwrap()]);
        std::fs::write(a.join("src/one.rs"), "changed").unwrap();
        std::fs::remove_file(a.join("gone.rs")).unwrap();
        std::fs::write(a.join("run.log"), "").unwrap();
        std::fs::write(b.join("fresh.rs"), "").unwrap();
        let la = index(&a, Duration::from_secs(60));
        let of = |p: &str| la.entries.iter().find(|e| &*e.path == p);
        assert_eq!(of("src/one.rs").unwrap().status, Some('M'));
        assert_eq!(of("src/two.rs").unwrap().status, None);
        assert_eq!(of("src").unwrap().kind, Kind::Dir);
        assert!(of("gone.rs").is_none(), "a deleted file is not offered");
        assert!(of("run.log").unwrap().ignored);
        assert_eq!(&*start(&la, &Near::default(), 5)[0].entry.path, "src/one.rs", "a bare @ leads with changes");
        let both = once_per_repo(indexes(&[a.clone(), b.clone()], Duration::from_secs(60)));
        // gone.rs is still in b, so b is where it is found.
        assert_eq!(both[1].entries.iter().map(|e| &*e.path).collect::<Vec<_>>(), ["fresh.rs", "gone.rs"]);
        // Spotlight's copies of what those lists hold are left out.
        let c = d.join("c");
        g(&a, &["worktree", "add", "-q", c.to_str().unwrap()]);
        std::fs::write(c.join("only-c.rs"), "").unwrap();
        let spot = ["a/src/one.rs", "b/src/one.rs", "c/src/one.rs", "c/only-c.rs", "loose.txt"];
        let mac = Index { root: d.clone(), entries: spot.iter().map(|p| Entry { path: (*p).into(), kind: Kind::File, ignored: false, status: None }).collect(), built: Instant::now(), took: Duration::ZERO };
        let left = beyond(mac, &indexes(&[a.clone(), b.clone()], Duration::from_secs(60)));
        assert_eq!(left.entries.iter().map(|e| &*e.path).collect::<Vec<_>>(), ["c/only-c.rs", "loose.txt"]);
        // A file made since shows once the list is old.
        std::fs::write(a.join("later.rs"), "").unwrap();
        assert!(!index(&a, Duration::from_secs(60)).entries.iter().any(|e| &*e.path == "later.rs"));
        let l = index(&a, Duration::ZERO);
        assert!(l.took > QUICK || l.entries.iter().any(|e| &*e.path == "later.rs"));
        // A slow list is answered as it is only while it is fairly new.
        let aged = |by: Duration| {
            let old = Index { root: a.clone(), entries: Vec::new(), built: Instant::now().checked_sub(by).unwrap(), took: QUICK * 2 };
            let slot = Arc::new(Mutex::new(Slot { list: Some(Arc::new(old)), refreshing: true }));
            kept().lock().unwrap().insert((a.clone(), true), Kept { slot, used: Instant::now() });
            index(&a, Duration::from_secs(2)).entries.len()
        };
        assert_eq!(aged(OWN_STALE / 2), 0);
        assert!(aged(OWN_STALE * 2) > 0, "an old one is waited for");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_typed_path_lists_its_folder() {
        let d = tmp("browse");
        for f in ["code/zed", "code/api"] {
            std::fs::create_dir_all(d.join(f)).unwrap();
        }
        for f in ["code/notes.md", "code/.env", "code/api/x.rs"] {
            std::fs::write(d.join(f), "").unwrap();
        }
        let b = |q: &str| browse(q, &d.join("code/api"), &d, 10).map(|(at, h, _)| (at, h.into_iter().map(|h| h.entry.path.into()).collect::<Vec<String>>()));
        assert_eq!(b("~/code/").unwrap(), (d.join("code"), vec!["api".into(), "zed".into(), "notes.md".into()]));
        assert_eq!(b("../no").unwrap().1, ["notes.md"]);
        assert_eq!(b("~/code/.").unwrap().1, [".env"]);
        assert_eq!(b("./").unwrap().1, ["x.rs"]);
        assert!(b("~/nope/").unwrap_err().contains("No folder"));
        assert!(is_path("~") && is_path("../x") && is_path("/etc") && !is_path(".github") && !is_path("src/x"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_folder_outside_git_is_walked_but_never_the_home_folder() {
        let d = tmp("walk");
        std::fs::create_dir_all(d.join("me/docs/deep")).unwrap();
        std::fs::create_dir_all(d.join("me/node_modules/x")).unwrap();
        std::fs::write(d.join("me/docs/deep/a.txt"), "").unwrap();
        let w = |root: &Path, home: &Path| walk(root, home).into_iter().map(|e| e.path.into()).collect::<HashSet<String>>();
        assert!(w(&d.join("me"), Path::new("/elsewhere")).contains("docs/deep/a.txt"));
        assert!(!w(&d.join("me"), Path::new("/elsewhere")).iter().any(|p| p.contains("node_modules")));
        assert_eq!(w(&d.join("me"), &d.join("me")), HashSet::from(["docs".to_string()]));
        assert_eq!(w(&d, &d.join("me")), HashSet::from(["me".to_string()]), "nor a folder that holds it");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_look_gives_lines_names_or_says_why_not() {
        let d = tmp("peek");
        let text: String = (1..=200).map(|i| format!("line {i}\r\n")).collect();
        std::fs::write(d.join("t.txt"), text).unwrap();
        std::fs::write(d.join("b.bin"), [1u8, 0, 2]).unwrap();
        std::fs::create_dir(d.join("sub")).unwrap();
        let Peek::Text { from, lines } = peek(&d.join("t.txt"), None).unwrap() else { panic!() };
        assert_eq!((from, lines.len(), lines[0].as_str()), (1, PEEK_LINES, "line 1"));
        let Peek::Text { from, lines } = peek(&d.join("t.txt"), Some(190)).unwrap() else { panic!() };
        assert_eq!((from, lines[0].as_str(), lines.last().unwrap().as_str()), (187, "line 187", "line 200"));
        assert_eq!(peek(&d.join("b.bin"), None).unwrap(), Peek::Binary);
        assert_eq!(peek(&d, None).unwrap(), Peek::Dir { names: vec![("sub".into(), true), ("b.bin".into(), false), ("t.txt".into(), false)], more: 0 });
        assert!(peek(&d.join("no"), None).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn spotlight_is_asked_for_the_letters_typed_and_its_noise_left_out() {
        assert_eq!(spotlight_query("a*b\"c", false, false), "kMDItemFSName == \"*a\\*b\\\"c*\"cd");
        assert_eq!(spotlight_query("bills", true, false), "kMDItemFSName == \"*bills*\"cd && kMDItemContentTypeTree == \"public.folder\"");
        assert_eq!(spotlight_query("tax  2025", false, false), "kMDItemFSName == \"*tax*\"cd && kMDItemFSName == \"*2025*\"cd");
        assert_eq!(spotlight_query("tax 2025", true, true), "(kMDItemFSName == \"*tax*\"cd || kMDItemFSName == \"*2025*\"cd) && kMDItemContentTypeTree == \"public.folder\"");
        assert!(worth("Documents/plan.pdf"));
        assert!(!worth("Library/Caches/x") && !worth("code/x/node_modules/y.js") && !worth("code/.git/config"));
    }
}
