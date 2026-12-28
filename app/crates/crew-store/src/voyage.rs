//! Voyages: named groups of what sessions made, kept on this machine in the
//! store's v4 tables (schema.rs).
//!
//! An item points at an artifacts row by (ws, kind, locator), the row's own
//! unique key, and keeps a snapshot of it taken when it joined, so the item
//! stays readable after its worktree and row are gone. Only four kinds can
//! join: claude.ai artifacts, chartroom charts, deep-plan plans and lookout
//! reviews.
//!
//! A feed is a session id or a workspace. Reading a voyage first brings in
//! the feed's rows it has not seen (an INSERT OR IGNORE on the item's key),
//! so a removed item, which keeps its row with `removed_at` set, never comes
//! back through a feed. A hand add of a removed item does bring it back.

use crate::paths::{expanduser, realpath, wskey};
use crate::read::Row;
use crate::schema::connect;
use crate::Result;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};

/// The artifacts kinds a voyage holds.
pub const KINDS: [&str; 4] = ["artifact", "chart", "plan", "review"];

/// The feed kinds: a Claude session's id, or a workspace's directory.
pub const FEED_KINDS: [&str; 2] = ["session", "workspace"];

#[derive(Debug, Clone, PartialEq)]
pub struct Voyage {
    pub id: i64,
    pub slug: String,
    pub title: String,
    pub about: String,
    pub created_at: String,
    pub updated_at: String,
    pub hub_url: String,
    pub exported_at: Option<String>,
    /// When the hub page's comments were last pulled.
    pub pulled_at: Option<String>,
    /// Whether the app keeps the living page in sync.
    pub keep_sync: bool,
    /// When a sync last landed.
    pub synced_at: Option<String>,
    /// Why the last sync failed; empty once one lands.
    pub sync_error: String,
    /// When Claude last wrote the page's summary.
    pub summary_at: Option<String>,
}

impl Voyage {
    fn from_sql(r: &rusqlite::Row) -> rusqlite::Result<Voyage> {
        Ok(Voyage {
            id: r.get(0)?,
            slug: r.get(1)?,
            title: r.get(2)?,
            about: r.get(3)?,
            created_at: r.get(4)?,
            updated_at: r.get(5)?,
            hub_url: r.get(6)?,
            exported_at: r.get(7)?,
            pulled_at: r.get(8)?,
            keep_sync: r.get::<_, i64>(9)? != 0,
            synced_at: r.get(10)?,
            sync_error: r.get(11)?,
            summary_at: r.get(12)?,
        })
    }

    pub fn to_json(&self) -> Value {
        json!({
            "slug": self.slug, "title": self.title, "about": self.about,
            "created_at": self.created_at, "updated_at": self.updated_at,
            "hub_url": self.hub_url, "exported_at": self.exported_at, "pulled_at": self.pulled_at,
            "keep_sync": self.keep_sync, "synced_at": self.synced_at, "sync_error": self.sync_error,
            "summary_at": self.summary_at,
        })
    }
}

const VOYAGE_COLS: &str =
    "id, slug, title, about, created_at, updated_at, hub_url, exported_at, pulled_at, keep_sync, synced_at, sync_error, summary_at";
/// How many columns VOYAGE_COLS names: a query that reads more after them
/// starts there.
const VOYAGE_N: usize = 13;

#[derive(Debug, Clone, PartialEq)]
pub struct Feed {
    pub id: i64,
    pub kind: String,
    pub value: String,
    pub started_at: String,
    pub stopped_at: Option<String>,
}

impl Feed {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id, "kind": self.kind, "value": self.value,
            "started_at": self.started_at, "stopped_at": self.stopped_at,
        })
    }
}

/// One item: its key, where it came from, and what it shows. `live` is the
/// artifacts row when it is still there; `snapshot` is the row as it was
/// when the item joined.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub id: i64,
    pub ws: String,
    pub kind: String,
    pub locator: String,
    pub source: String,
    pub added_at: String,
    pub removed_at: Option<String>,
    pub snapshot: Value,
    pub live: Option<Row>,
}

impl Item {
    /// The item as the tab and the CLI read it: the live row's fields, or the
    /// snapshot's when the row is gone (`gone: true`).
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        let shown = match &self.live {
            Some(r) => snapshot_of(r),
            None => self.snapshot.clone(),
        };
        if let Value::Object(o) = shown {
            for (k, v) in o {
                m.insert(k, v);
            }
        }
        m.insert("id".into(), self.id.into());
        m.insert("row_id".into(), self.live.as_ref().map(|r| Value::from(r.id)).unwrap_or(Value::Null));
        m.insert("ws".into(), self.ws.clone().into());
        m.insert("kind".into(), self.kind.clone().into());
        m.insert("locator".into(), self.locator.clone().into());
        m.insert("source".into(), self.source.clone().into());
        m.insert("added_at".into(), self.added_at.clone().into());
        m.insert("removed_at".into(), self.removed_at.clone().map(Value::String).unwrap_or(Value::Null));
        m.insert("gone".into(), self.live.is_none().into());
        Value::Object(m)
    }
}

/// A voyage as read: the voyage, its feeds, and its items, oldest first.
#[derive(Debug, Clone, PartialEq)]
pub struct Shown {
    pub voyage: Voyage,
    pub feeds: Vec<Feed>,
    pub items: Vec<Item>,
}

impl Shown {
    pub fn to_json(&self) -> Value {
        let mut v = self.voyage.to_json();
        v["feeds"] = Value::Array(self.feeds.iter().map(Feed::to_json).collect());
        v["items"] = Value::Array(self.items.iter().map(Item::to_json).collect());
        v
    }
}

/// One line of `list`: a voyage and how much is in it.
#[derive(Debug, Clone, PartialEq)]
pub struct Listed {
    pub voyage: Voyage,
    pub items: i64,
    pub feeds: i64,
}

impl Listed {
    pub fn to_json(&self) -> Value {
        let mut v = self.voyage.to_json();
        v["items"] = self.items.into();
        v["feeds"] = self.feeds.into();
        v
    }
}

/// What `add` did: the item, and whether it was new or came back from removed.
#[derive(Debug, Clone, PartialEq)]
pub struct Added {
    pub item: Item,
    pub new: bool,
    pub restored: bool,
}

impl Added {
    pub fn to_json(&self) -> Value {
        json!({"item": self.item.to_json(), "new": self.new, "restored": self.restored})
    }
}

/// Why a voyage call was refused, in words the CLI and the app can show.
#[derive(Debug)]
pub enum Refused {
    NoVoyage(String),
    NoRow(String),
    Kind(String),
    FeedKind(String),
    FeedValue,
    NoItem(i64),
    Title,
    /// An undo of a new voyage, refused: things were added to it since.
    Grown(String),
    /// No pulled thread of that id.
    NoThread(String),
    /// A reply to a thread nobody sent to Claude: the tool would refuse it.
    NotActivated,
    /// A place set up without a page or anything to send.
    Setup,
    Store(crate::Error),
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refused::NoVoyage(s) => write!(f, "no voyage '{s}'"),
            Refused::NoRow(s) => write!(f, "no row {s} in the store"),
            Refused::Kind(k) => write!(f, "a voyage holds artifacts, charts, plans and reviews, not '{k}'"),
            Refused::FeedKind(k) => write!(f, "a feed is a session or a workspace, not '{k}'"),
            Refused::FeedValue => write!(f, "a feed needs a session id or a workspace directory"),
            Refused::NoItem(n) => write!(f, "no item {n} in this voyage"),
            Refused::Title => write!(f, "a voyage needs a title"),
            Refused::Grown(t) => write!(f, "{t} holds more than it was made with; remove those first"),
            Refused::NoThread(t) => write!(f, "no thread {t} on this voyage's page"),
            Refused::NotActivated => write!(f, "Claude can answer only a thread someone sent to Claude on claude.ai; reply there yourself, or ask them to send it"),
            Refused::Setup => write!(f, "pick a page and at least one thing to send"),
            Refused::Store(e) => write!(f, "{e}"),
        }
    }
}

impl From<crate::Error> for Refused {
    fn from(e: crate::Error) -> Self {
        Refused::Store(e)
    }
}

impl From<rusqlite::Error> for Refused {
    fn from(e: rusqlite::Error) -> Self {
        Refused::Store(crate::Error::Db(e))
    }
}

pub type Res<T> = std::result::Result<T, Refused>;

pub(crate) fn now() -> String {
    crate::iso(crew_core::py::now())
}

/// The fields an item's snapshot keeps: the row without its id and with a
/// short prompt, so a voyage stays small.
pub fn snapshot_of(r: &Row) -> Value {
    let mut v = r.to_json();
    if let Value::Object(o) = &mut v {
        o.remove("id");
        o.insert("prompt".into(), Value::String(crate::py_prefix(&r.prompt, 300).to_string()));
    }
    v
}

/// A title to a slug: lowercase letters and digits joined by single dashes,
/// at most 48 characters. A title with none of those gives "voyage".
pub fn slugify(title: &str) -> String {
    let mut s = String::new();
    for c in title.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            s.push(c);
        } else if !s.is_empty() && !s.ends_with('-') {
            s.push('-');
        }
    }
    let mut s: String = s.trim_end_matches('-').chars().take(48).collect();
    while s.ends_with('-') {
        s.pop();
    }
    if s.is_empty() { "voyage".into() } else { s }
}

fn get_in(db: &Connection, slug: &str) -> Result<Option<Voyage>> {
    Ok(db
        .query_row(&format!("SELECT {VOYAGE_COLS} FROM voyages WHERE slug = ?"), [slug], Voyage::from_sql)
        .optional()?)
}

pub(crate) fn need(db: &Connection, slug: &str) -> Res<Voyage> {
    get_in(db, slug)?.ok_or_else(|| Refused::NoVoyage(slug.to_string()))
}

pub(crate) fn tx<T>(db: &Connection, f: impl FnOnce() -> Res<T>) -> Res<T> {
    db.execute_batch("BEGIN IMMEDIATE")?;
    match f() {
        Ok(v) => {
            db.execute_batch("COMMIT")?;
            Ok(v)
        }
        Err(e) => {
            let _ = db.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

fn touch(db: &Connection, id: i64) -> Res<()> {
    db.execute("UPDATE voyages SET updated_at = ? WHERE id = ?", (now(), id))?;
    Ok(())
}

/// A feed's value as stored: a workspace resolved and keyed the way rows'
/// `ws` is; a session id as given.
pub fn feed_value(kind: &str, value: &str) -> String {
    if kind == "workspace" {
        wskey(&realpath(&expanduser(value)))
    } else {
        value.trim().to_string()
    }
}

/// Make a voyage. The slug is the given one, or the title's, with -2, -3...
/// added until it is free.
pub fn create(title: &str, slug: Option<&str>, about: &str) -> Res<Voyage> {
    let title = title.trim();
    if title.is_empty() {
        return Err(Refused::Title);
    }
    let db = connect()?;
    tx(&db, || {
        let base = slugify(slug.filter(|s| !s.trim().is_empty()).unwrap_or(title));
        let mut s = base.clone();
        let mut n = 2;
        while get_in(&db, &s)?.is_some() {
            s = format!("{base}-{n}");
            n += 1;
        }
        let t = now();
        db.execute(
            "INSERT INTO voyages(slug, title, about, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (&s, title, about.trim(), &t, &t),
        )?;
        Ok(get_in(&db, &s)?.expect("the voyage just written"))
    })
}

pub fn get(slug: &str) -> Result<Option<Voyage>> {
    get_in(&connect()?, slug)
}

/// Every voyage, the most recently changed first, with its live item count
/// (items not removed; a feed's rows not yet read are not counted) and its
/// running feeds.
pub fn list() -> Result<Vec<Listed>> {
    let db = connect()?;
    let mut st = db.prepare(&format!(
        "SELECT {VOYAGE_COLS},
           (SELECT COUNT(*) FROM voyage_items i WHERE i.voyage_id = v.id AND i.removed_at IS NULL),
           (SELECT COUNT(*) FROM voyage_feeds f WHERE f.voyage_id = v.id AND f.stopped_at IS NULL)
         FROM voyages v ORDER BY updated_at DESC, id DESC"
    ))?;
    let v = st
        .query_map([], |r| Ok(Listed { voyage: Voyage::from_sql(r)?, items: r.get(VOYAGE_N)?, feeds: r.get(VOYAGE_N + 1)? }))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

fn feeds_in(db: &Connection, vid: i64) -> Result<Vec<Feed>> {
    let mut st = db.prepare(
        "SELECT id, kind, value, started_at, stopped_at FROM voyage_feeds WHERE voyage_id = ? ORDER BY id",
    )?;
    let v = st
        .query_map([vid], |r| {
            Ok(Feed { id: r.get(0)?, kind: r.get(1)?, value: r.get(2)?, started_at: r.get(3)?, stopped_at: r.get(4)? })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

fn kinds_sql() -> String {
    KINDS.iter().map(|k| format!("'{k}'")).collect::<Vec<_>>().join(", ")
}

/// The rows a feed brings: its session's or workspace's rows of the four
/// kinds, up to when it stopped.
fn fed_rows(db: &Connection, f: &Feed) -> Result<Vec<Row>> {
    let col = if f.kind == "session" { "session_id" } else { "ws" };
    let mut sql = format!("SELECT * FROM artifacts WHERE {col} = ?1 AND kind IN ({})", kinds_sql());
    if f.stopped_at.is_some() {
        sql += " AND created_at <= ?2";
    }
    sql += " ORDER BY created_at, id";
    let mut st = db.prepare(&sql)?;
    let rows = match &f.stopped_at {
        Some(t) => st.query_map((&f.value, t), Row::from_sql)?.collect::<rusqlite::Result<Vec<_>>>()?,
        None => st.query_map([&f.value], Row::from_sql)?.collect::<rusqlite::Result<Vec<_>>>()?,
    };
    Ok(rows)
}

/// Bring in every feed's rows the voyage has not seen. An item already
/// there, removed or not, is left as it is.
fn sync_feeds(db: &Connection, v: &Voyage) -> Res<usize> {
    let mut n = 0;
    let t = now();
    for f in feeds_in(db, v.id)? {
        let source = format!("feed:{}:{}", f.kind, f.value);
        for r in fed_rows(db, &f)? {
            n += db.execute(
                "INSERT OR IGNORE INTO voyage_items(voyage_id, ws, kind, locator, source, added_at, snapshot)
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
                (v.id, &r.ws, &r.kind, &r.locator, &source, &t, snapshot_of(&r).to_string()),
            )?;
        }
    }
    if n > 0 {
        touch(db, v.id)?;
    }
    Ok(n)
}

fn live_row(db: &Connection, ws: &str, kind: &str, locator: &str) -> Result<Option<Row>> {
    Ok(db
        .query_row(
            "SELECT * FROM artifacts WHERE ws = ? AND kind = ? AND locator = ?",
            (ws, kind, locator),
            Row::from_sql,
        )
        .optional()?)
}

fn items_in(db: &Connection, vid: i64, with_removed: bool) -> Result<Vec<Item>> {
    items_where(db, vid, if with_removed { "1" } else { "removed_at IS NULL" }, None)
}

/// A voyage's items matching `cond` (SQL over voyage_items; `?2` is `arg`).
fn items_where(db: &Connection, vid: i64, cond: &str, arg: Option<i64>) -> Result<Vec<Item>> {
    let sql = format!(
        "SELECT id, ws, kind, locator, source, added_at, removed_at, snapshot
         FROM voyage_items WHERE voyage_id = ?1 AND {cond} ORDER BY added_at, id"
    );
    let mut st = db.prepare(&sql)?;
    let params: Vec<i64> = std::iter::once(vid).chain(arg).collect();
    let raw = st
        .query_map(rusqlite::params_from_iter(params), |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out = Vec::with_capacity(raw.len());
    for (id, ws, kind, locator, source, added_at, removed_at, snap) in raw {
        let live = live_row(db, &ws, &kind, &locator)?;
        let snapshot = serde_json::from_str(&snap).unwrap_or_else(|_| json!({}));
        out.push(Item { id, ws, kind, locator, source, added_at, removed_at, snapshot, live });
    }
    Ok(out)
}

/// Every voyage, the most recently changed first, from a connection the
/// caller opened (voyage_brief.rs opens it read-only).
pub(crate) fn voyages_in(db: &Connection) -> Res<Vec<Voyage>> {
    let mut st = db.prepare(&format!("SELECT {VOYAGE_COLS} FROM voyages ORDER BY updated_at DESC, id DESC"))?;
    let v = st.query_map([], Voyage::from_sql)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

/// A voyage's items as `show` would answer them, writing nothing: the kept
/// ones, then the rows its feeds would bring in. A removed item stays out.
pub(crate) fn peek_items(db: &Connection, v: &Voyage) -> Res<Vec<Value>> {
    let kept = items_in(db, v.id, true)?;
    let mut seen: std::collections::HashSet<(String, String, String)> =
        kept.iter().map(|i| (i.ws.clone(), i.kind.clone(), i.locator.clone())).collect();
    let mut out: Vec<Value> = kept.iter().filter(|i| i.removed_at.is_none()).map(Item::to_json).collect();
    for f in feeds_in(db, v.id)? {
        for r in fed_rows(db, &f)? {
            if seen.insert((r.ws.clone(), r.kind.clone(), r.locator.clone())) {
                let mut x = snapshot_of(&r);
                for (k, val) in [("ws", &r.ws), ("kind", &r.kind), ("locator", &r.locator)] {
                    x[k] = val.as_str().into();
                }
                x["gone"] = false.into();
                out.push(x);
            }
        }
    }
    Ok(out)
}

/// Read a voyage: its feeds' new rows brought in first, then every item not
/// removed (or every item, with `with_removed`).
pub fn show(slug: &str, with_removed: bool) -> Res<Shown> {
    let db = connect()?;
    // One transaction, so the voyage, its feeds and its items agree.
    tx(&db, || {
        let v = need(&db, slug)?;
        sync_feeds(&db, &v)?;
        sync_hub(&db, &v)?;
        let voyage = need(&db, slug)?;
        let feeds = feeds_in(&db, voyage.id)?;
        let items = items_in(&db, voyage.id, with_removed)?;
        Ok(Shown { voyage, feeds, items })
    })
}

/// The folder a voyage's hub page is written to before an export:
/// <crew home>/voyages/<slug>. A fixed place, so the index's row for the
/// published index.html names this voyage.
pub fn hub_dir(slug: &str) -> std::path::PathBuf {
    std::path::Path::new(&crate::Paths::from_env().crew_home).join("voyages").join(slug)
}

/// The folder the sync guard reads: <crew home>/voyages/.session-<pid>,
/// whose sync.json lists the one sync under way. One for every voyage, since
/// an app runs one sync at a time, and one per process, since two apps (a
/// dev build beside the installed one) do not share that lock. The leading
/// dot keeps it apart from any slug.
pub fn session_dir() -> std::path::PathBuf {
    hub_dir(&format!(".session-{}", std::process::id()))
}

/// The voyage's hub page in the index, with its latest time: the Artifact
/// row whose file is this voyage's index.html. The newest wins, so a
/// republish that made a new page moves the voyage to it.
pub(crate) fn hub_found(db: &Connection, slug: &str) -> Res<Option<(String, String)>> {
    let index = hub_dir(slug).join("index.html");
    Ok(db
        .query_row(
            // The row's latest time: a republish in place upserts the same row,
            // which keeps its first created_at and moves updated_at.
            "SELECT url, MAX(created_at, updated_at) AS at FROM artifacts WHERE kind = 'artifact' AND path = ? \
             AND url LIKE 'https://claude.ai/%' ORDER BY at DESC LIMIT 1",
            [index.to_string_lossy().as_ref()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// Keep the hub page's URL from the index (hub_found), once an export's
/// publish lands. Once a publish made after the last export lands, the
/// local index.html (and the files.json beside it) goes:
/// it holds scenario titles and check labels, which a building session
/// must not read; the next export writes it again.
fn sync_hub(db: &Connection, v: &Voyage) -> Res<()> {
    let index = hub_dir(&v.slug).join("index.html");
    let found = hub_found(db, &v.slug)?;
    let Some((url, at)) = found else { return Ok(()) };
    if url != v.hub_url {
        db.execute("UPDATE voyages SET hub_url = ? WHERE id = ?", (&url, v.id))?;
        // Another page, another database: the last page's versions go.
        db.execute("DELETE FROM voyage_docs WHERE voyage_id = ?", [v.id])?;
    }
    if v.exported_at.as_deref().is_some_and(|e| at.as_str() >= e) {
        let _ = std::fs::remove_file(&index);
        let _ = std::fs::remove_file(index.with_file_name("files.json"));
    }
    Ok(())
}

/// An export's page landed at `url` (a background publish answered with
/// it): keep the URL and the time, and drop the local page, which the
/// published one replaces. The index (sync_hub) stays a second way in.
pub fn published(slug: &str, url: &str) -> Res<Voyage> {
    let db = connect()?;
    let v = tx(&db, || {
        let v = need(&db, slug)?;
        db.execute("UPDATE voyages SET hub_url = ?, exported_at = ? WHERE id = ?", (url, now(), v.id))?;
        // A page at another URL has a database of its own, empty: nothing
        // the last page held is there to update.
        if url != v.hub_url {
            db.execute("DELETE FROM voyage_docs WHERE voyage_id = ?", [v.id])?;
        }
        need(&db, slug)
    })?;
    let dir = hub_dir(slug);
    let _ = std::fs::remove_file(dir.join("index.html"));
    let _ = std::fs::remove_file(dir.join("files.json"));
    Ok(v)
}

/// Mark an export sent: the time, for the tab's "exported" line.
pub fn exported(slug: &str) -> Res<Voyage> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        db.execute("UPDATE voyages SET exported_at = ? WHERE id = ?", (now(), v.id))?;
        need(&db, slug)
    })
}

fn item_by_key(db: &Connection, vid: i64, ws: &str, kind: &str, locator: &str) -> Res<Item> {
    let id: i64 = db.query_row(
        "SELECT id FROM voyage_items WHERE voyage_id = ? AND ws = ? AND kind = ? AND locator = ?",
        (vid, ws, kind, locator),
        |r| r.get(0),
    )?;
    item_by_id(db, vid, id)
}

fn item_by_id(db: &Connection, vid: i64, id: i64) -> Res<Item> {
    items_where(db, vid, "id = ?2", Some(id))?.into_iter().next().ok_or(Refused::NoItem(id))
}

fn add_in(db: &Connection, v: &Voyage, r: &Row, source: &str) -> Res<Added> {
    if !KINDS.contains(&r.kind.as_str()) {
        return Err(Refused::Kind(r.kind.clone()));
    }
    let t = now();
    let had: Option<Option<String>> = db
        .query_row(
            "SELECT removed_at FROM voyage_items WHERE voyage_id = ? AND ws = ? AND kind = ? AND locator = ?",
            (v.id, &r.ws, &r.kind, &r.locator),
            |x| x.get(0),
        )
        .optional()?;
    let snap = snapshot_of(r).to_string();
    let (new, restored) = match had {
        None => {
            db.execute(
                "INSERT INTO voyage_items(voyage_id, ws, kind, locator, source, added_at, snapshot)
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
                (v.id, &r.ws, &r.kind, &r.locator, source, &t, &snap),
            )?;
            (true, false)
        }
        Some(Some(_)) => {
            db.execute(
                "UPDATE voyage_items SET removed_at = NULL, source = ?, added_at = ?, snapshot = ?
                 WHERE voyage_id = ? AND ws = ? AND kind = ? AND locator = ?",
                (source, &t, &snap, v.id, &r.ws, &r.kind, &r.locator),
            )?;
            (false, true)
        }
        Some(None) => (false, false),
    };
    if new || restored {
        touch(db, v.id)?;
    }
    Ok(Added { item: item_by_key(db, v.id, &r.ws, &r.kind, &r.locator)?, new, restored })
}

/// Add a store row by its id. `source` says where the add came from (cli,
/// wake, chat, tab), so an undo and the tab can name it.
pub fn add_row(slug: &str, row_id: i64, source: &str) -> Res<Added> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        let r = crate::read::row_in(&db, row_id)?.ok_or_else(|| Refused::NoRow(row_id.to_string()))?;
        add_in(&db, &v, &r, source)
    })
}

/// Add a store row by its key. `ws` is the directory the row is filed under
/// (the session's starting directory, as the index keys it), not any
/// directory inside it; it is resolved and keyed the way rows are.
pub fn add_key(slug: &str, ws: &str, kind: &str, locator: &str, source: &str) -> Res<Added> {
    if !KINDS.contains(&kind) {
        return Err(Refused::Kind(kind.to_string()));
    }
    let db = connect()?;
    let ws = wskey(&realpath(&expanduser(ws)));
    tx(&db, || {
        let v = need(&db, slug)?;
        let r = live_row(&db, &ws, kind, locator)?
            .ok_or_else(|| Refused::NoRow(format!("{kind} {locator} in {ws}")))?;
        add_in(&db, &v, &r, source)
    })
}

/// Take an item out. It keeps its row, marked removed, so a feed does not
/// bring it back. Removing a removed item changes nothing.
pub fn remove(slug: &str, item_id: i64) -> Res<Item> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        let n = db.execute(
            "UPDATE voyage_items SET removed_at = ? WHERE voyage_id = ? AND id = ? AND removed_at IS NULL",
            (now(), v.id, item_id),
        )?;
        let it = item_by_id(&db, v.id, item_id)?;
        if n > 0 {
            touch(&db, v.id)?;
        }
        Ok(it)
    })
}

/// Put a removed item back, as it was (its source and snapshot kept).
pub fn restore(slug: &str, item_id: i64) -> Res<Item> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        let n = db.execute(
            "UPDATE voyage_items SET removed_at = NULL WHERE voyage_id = ? AND id = ? AND removed_at IS NOT NULL",
            (v.id, item_id),
        )?;
        let it = item_by_id(&db, v.id, item_id)?;
        if n > 0 {
            touch(&db, v.id)?;
        }
        Ok(it)
    })
}

/// Start a feed (or start a stopped one again). Its rows come in at the
/// next read.
pub fn feed(slug: &str, kind: &str, value: &str) -> Res<Feed> {
    if !FEED_KINDS.contains(&kind) {
        return Err(Refused::FeedKind(kind.to_string()));
    }
    // An empty session id would match every row with no session (reviews
    // among them), and an empty directory would quietly mean this one.
    if value.trim().is_empty() {
        return Err(Refused::FeedValue);
    }
    let value = feed_value(kind, value);
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        db.execute(
            "INSERT INTO voyage_feeds(voyage_id, kind, value, started_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(voyage_id, kind, value) DO UPDATE SET stopped_at = NULL",
            (v.id, kind, &value, now()),
        )?;
        touch(&db, v.id)?;
        Ok(feeds_in(&db, v.id)?.into_iter().find(|f| f.kind == kind && f.value == value).expect("the feed just written"))
    })
}

/// Stop a feed: rows made after now no longer come in. What it brought stays.
pub fn stop_feed(slug: &str, kind: &str, value: &str) -> Res<Option<Feed>> {
    if !FEED_KINDS.contains(&kind) {
        return Err(Refused::FeedKind(kind.to_string()));
    }
    let value = feed_value(kind, value);
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        // Bring in what it has made so far before it stops.
        sync_feeds(&db, &v)?;
        db.execute(
            "UPDATE voyage_feeds SET stopped_at = ? WHERE voyage_id = ? AND kind = ? AND value = ? AND stopped_at IS NULL",
            (now(), v.id, kind, &value),
        )?;
        touch(&db, v.id)?;
        Ok(feeds_in(&db, v.id)?.into_iter().find(|f| f.kind == kind && f.value == value))
    })
}

/// Undo a hand add that made a new item: the item is forgotten, as if it
/// had never been added, so a feed may still bring its row later. (A
/// removal is the other way out: it keeps the item, marked, so no feed
/// brings it back.)
pub fn forget(slug: &str, item_id: i64) -> Res<()> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        let n = db.execute("DELETE FROM voyage_items WHERE voyage_id = ? AND id = ?", (v.id, item_id))?;
        if n == 0 {
            return Err(Refused::NoItem(item_id));
        }
        touch(&db, v.id)?;
        Ok(())
    })
}

/// Whether a feed of this kind and value is running on the voyage now.
pub fn feeding(slug: &str, kind: &str, value: &str) -> Res<bool> {
    let db = connect()?;
    let v = need(&db, slug)?;
    let value = feed_value(kind, value);
    Ok(feeds_in(&db, v.id)?.iter().any(|f| f.kind == kind && f.value == value && f.stopped_at.is_none()))
}

/// The store's clock, as voyage times are written: an undo of a feed
/// passes the time read just before the feed started.
pub fn clock() -> String {
    now()
}

/// Undo a feed started at `since` (a `clock()` read just before it): the
/// items it brought since then go, as if it had not run. A feed that had
/// run before goes back to stopped at `stopped`, its old stop, so its
/// window is what it was and it keeps what it brought then; a feed new at
/// `since` goes whole. Items added by hand stay.
pub fn forget_feed(slug: &str, kind: &str, value: &str, since: &str, stopped: Option<&str>) -> Res<()> {
    if !FEED_KINDS.contains(&kind) {
        return Err(Refused::FeedKind(kind.to_string()));
    }
    let value = feed_value(kind, value);
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        db.execute(
            "DELETE FROM voyage_items WHERE voyage_id = ? AND source = ? AND added_at >= ?",
            (v.id, format!("feed:{kind}:{value}"), since),
        )?;
        db.execute(
            "DELETE FROM voyage_feeds WHERE voyage_id = ? AND kind = ? AND value = ? AND started_at >= ?",
            (v.id, kind, &value, since),
        )?;
        db.execute(
            "UPDATE voyage_feeds SET stopped_at = ? WHERE voyage_id = ? AND kind = ? AND value = ? AND stopped_at IS NULL",
            (stopped.unwrap_or(since), v.id, kind, &value),
        )?;
        touch(&db, v.id)?;
        Ok(())
    })
}

/// Undo a voyage just made: delete it, unless it holds more than it was
/// made with. `item` is the one add the making did (the picker's), and
/// `feed` the feed it started; what any feed brought comes back from the
/// store, so only a hand-added item or another feed counts as more.
pub fn unmake(slug: &str, item: Option<i64>, feed: Option<(&str, &str)>) -> Res<()> {
    let db = connect()?;
    let v = need(&db, slug)?;
    let hand: i64 = db.query_row(
        "SELECT COUNT(*) FROM voyage_items WHERE voyage_id = ? AND source NOT LIKE 'feed:%' AND id != ?",
        (v.id, item.unwrap_or(-1)),
        |r| r.get(0),
    )?;
    let keep = feed.map(|(k, val)| (k.to_string(), feed_value(k, val)));
    let other = feeds_in(&db, v.id)?.into_iter().any(|f| keep.as_ref() != Some(&(f.kind.clone(), f.value.clone())));
    if hand > 0 || other {
        return Err(Refused::Grown(v.title));
    }
    drop(db);
    delete(slug)
}

/// Delete a voyage with its feeds, items and threads. Only `unmake` and a
/// voyage_new whose feed failed call it; nothing else in the app deletes one.
pub fn delete(slug: &str) -> Res<()> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        for t in ["voyage_place_rows", "voyage_places", "voyage_docs", "voyage_threads", "voyage_items", "voyage_feeds"] {
            db.execute(&format!("DELETE FROM {t} WHERE voyage_id = ?"), [v.id])?;
        }
        db.execute("DELETE FROM voyages WHERE id = ?", [v.id])?;
        Ok(())
    })
}

/// One document of a voyage's living page as the last sync left it: its
/// path ("meta/page", "rows/<id>"), the hash of what was written, and the
/// version the page's database gave it, which the next write names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Doc {
    pub path: String,
    pub hash: String,
    pub version: i64,
}

/// Turn the living page's sync on or off. Off stops syncing and leaves the
/// page as it is.
pub fn keep_sync(slug: &str, on: bool) -> Res<Voyage> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        db.execute("UPDATE voyages SET keep_sync = ? WHERE id = ?", (on as i64, v.id))?;
        need(&db, slug)
    })
}

/// The voyages whose page the app keeps in sync: switched on and published.
pub fn keeping() -> Res<Vec<Voyage>> {
    let db = connect()?;
    let mut st = db.prepare(&format!(
        "SELECT {VOYAGE_COLS} FROM voyages WHERE keep_sync = 1 AND hub_url LIKE 'https://claude.ai/%' ORDER BY slug"
    ))?;
    let out = st.query_map([], Voyage::from_sql)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(out)
}

/// The page's documents as the last sync left them, by path.
pub fn docs(slug: &str) -> Res<Vec<Doc>> {
    let db = connect()?;
    let v = need(&db, slug)?;
    let mut st = db.prepare("SELECT path, hash, version FROM voyage_docs WHERE voyage_id = ? ORDER BY path")?;
    let out = st
        .query_map([v.id], |r| Ok(Doc { path: r.get(0)?, hash: r.get(1)?, version: r.get(2)? }))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(out)
}

/// A sync landed: keep each written document's hash and new version, forget
/// the deleted ones, clear the last failure, and stamp the time (and the
/// summary's, when Claude wrote it). A partial write records what landed.
pub fn synced(slug: &str, written: &[Doc], deleted: &[String], summary: bool) -> Res<Voyage> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        for d in written {
            db.execute(
                "INSERT INTO voyage_docs(voyage_id, path, hash, version) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(voyage_id, path) DO UPDATE SET hash = excluded.hash, version = excluded.version",
                rusqlite::params![v.id, d.path, d.hash, d.version],
            )?;
        }
        for p in deleted {
            db.execute("DELETE FROM voyage_docs WHERE voyage_id = ? AND path = ?", (v.id, p))?;
        }
        let t = now();
        db.execute("UPDATE voyages SET synced_at = ?, sync_error = '' WHERE id = ?", (&t, v.id))?;
        if summary {
            db.execute("UPDATE voyages SET summary_at = ? WHERE id = ?", (&t, v.id))?;
        }
        need(&db, slug)
    })
}

/// A sync failed: keep why, for the tab, until one lands.
pub fn sync_failed(slug: &str, why: &str) -> Res<Voyage> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        let why: String = why.chars().take(300).collect();
        db.execute("UPDATE voyages SET sync_error = ? WHERE id = ?", (why, v.id))?;
        need(&db, slug)
    })
}

/// The capabilities the living page declares: its database, which signed-in
/// viewers read and only the owner writes. The publish guard admits this
/// declaration and no other, and the app publishes it.
pub fn page_capabilities() -> Value {
    let rule = |p: &str| json!({"path": p, "read": "view", "write": "owner"});
    json!({"db": {"rules": [rule("meta"), rule("rows")]}})
}

/// The collections a living page's documents live in.
pub const PAGE_COLLECTIONS: [&str; 2] = ["meta", "rows"];

/// One comment of a thread pulled from the hub page.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Comment {
    pub id: String,
    pub author: String,
    pub at: String,
    pub body: String,
}

/// A thread as pulled: its id, where it sits on the page, whether someone
/// sent it to Claude (so a reply can land) and whether it is resolved, and
/// its comments oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Pulled {
    pub id: String,
    pub anchor: String,
    pub activated: bool,
    pub resolved: bool,
    pub comments: Vec<Comment>,
}

/// A thread as the voyage keeps it, with the person's last reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Thread {
    pub id: String,
    pub anchor: String,
    pub activated: bool,
    pub resolved: bool,
    pub comments: Vec<Comment>,
    /// Comments first seen at the last pull.
    pub new: usize,
    pub reply: String,
    pub reply_sent_at: Option<String>,
}

impl Thread {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id, "anchor": self.anchor, "activated": self.activated, "resolved": self.resolved,
            "new": self.new, "reply": self.reply, "reply_sent_at": self.reply_sent_at,
            "comments": self.comments.iter().map(|c| json!({"id": c.id, "author": c.author, "at": c.at, "body": c.body})).collect::<Vec<_>>(),
        })
    }
}

/// Keep what a pull read: each comment once, by its id (a pull that sees
/// it again changes nothing), and each thread's activated and resolved as
/// the page has them now. Marks the voyage pulled. Answers how many
/// comments were new.
pub fn pull(slug: &str, threads: &[Pulled]) -> Res<usize> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        let t = now();
        let mut new = 0;
        for th in threads.iter().filter(|th| !th.id.is_empty()) {
            for c in th.comments.iter().filter(|c| !c.id.is_empty()) {
                new += db.execute(
                    "INSERT OR IGNORE INTO voyage_threads(voyage_id, comment_id, parent_id, author, body, anchor, created_at, pulled_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (v.id, &c.id, &th.id, &c.author, &c.body, &th.anchor, &c.at, &t),
                )?;
            }
            db.execute(
                "UPDATE voyage_threads SET activated = ?, resolved = ? WHERE voyage_id = ? AND parent_id = ?",
                (th.activated as i64, th.resolved as i64, v.id, &th.id),
            )?;
        }
        db.execute("UPDATE voyages SET pulled_at = ? WHERE id = ?", (&t, v.id))?;
        Ok(new)
    })
}

/// The voyage's threads, the newest activity first, each comment oldest first.
pub fn threads(slug: &str) -> Res<Vec<Thread>> {
    let db = connect()?;
    let v = need(&db, slug)?;
    let mut st = db.prepare(
        "SELECT parent_id, comment_id, author, body, anchor, created_at, pulled_at, reply, reply_sent_at, activated, resolved
         FROM voyage_threads WHERE voyage_id = ? ORDER BY created_at, id",
    )?;
    let rows = st
        .query_map([v.id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                Comment { id: r.get(1)?, author: r.get(2)?, body: r.get(3)?, at: r.get(5)? },
                r.get::<_, String>(4)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, i64>(9)? != 0,
                r.get::<_, i64>(10)? != 0,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let last = v.pulled_at.clone().unwrap_or_default();
    let mut out: Vec<Thread> = Vec::new();
    for (tid, c, anchor, pulled, reply, sent, activated, resolved) in rows {
        let i = match out.iter().position(|t| t.id == tid) {
            Some(i) => i,
            None => {
                out.push(Thread { id: tid, anchor, activated, resolved, comments: vec![], new: 0, reply: String::new(), reply_sent_at: None });
                out.len() - 1
            }
        };
        let t = &mut out[i];
        if !last.is_empty() && pulled == last {
            t.new += 1;
        }
        if sent.is_some() && sent >= t.reply_sent_at {
            t.reply = reply;
            t.reply_sent_at = sent;
        }
        t.comments.push(c);
    }
    let latest = |t: &Thread| t.comments.iter().map(|c| c.at.clone()).max().unwrap_or_default().max(t.reply_sent_at.clone().unwrap_or_default());
    out.sort_by_key(|t| std::cmp::Reverse(latest(t)));
    Ok(out)
}

/// Whether a reply to thread `tid` can land: the thread was pulled and
/// someone sent it to Claude. The app asks before it runs the post.
pub fn can_reply(slug: &str, tid: &str) -> Res<()> {
    let db = connect()?;
    let v = need(&db, slug)?;
    let a: Option<i64> = db
        .query_row("SELECT MAX(activated) FROM voyage_threads WHERE voyage_id = ? AND parent_id = ?", (v.id, tid), |r| r.get(0))
        .optional()?
        .flatten();
    match a {
        None => Err(Refused::NoThread(tid.to_string())),
        Some(0) => Err(Refused::NotActivated),
        Some(_) => Ok(()),
    }
}

/// Record a reply the person sent and the page took, on the thread's first
/// comment; a later reply on the thread is kept after the earlier ones.
pub fn replied(slug: &str, tid: &str, text: &str) -> Res<()> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        let n = db.execute(
            "UPDATE voyage_threads SET reply = CASE WHEN COALESCE(reply, '') = '' THEN ?1 ELSE reply || char(10) || char(10) || ?1 END, reply_sent_at = ?2 WHERE id = (SELECT MIN(id) FROM voyage_threads WHERE voyage_id = ? AND parent_id = ?)",
            rusqlite::params![text, now(), v.id, tid],
        )?;
        if n == 0 {
            return Err(Refused::NoThread(tid.to_string()));
        }
        Ok(())
    })
}

/// The PreToolUse guard a run of claude carries (`seamux voyage guard`), as
/// a verdict on one tool call: the hook refuses anything else before it
/// runs, whatever the model was told by a comment. `mode` "read": only
/// ArtifactComments read on `url` (and loading that tool). Mode "reply":
/// only ArtifactComments reply on `url`, to `thread`, with `text` exactly as
/// the person wrote it. Mode "publish": the living page in `dir`, alone.
/// Mode "sync": the writes `dir`/sync.json lists, to the page it names; the
/// run's own `url` is not read, since one session syncs every voyage. Mode
/// "notion": the calls `dir`/notion.json lists (places::guard_notion). Mode
/// "search": the same, of the tools that search (places::guard_search).
pub fn guard(call: &Value, mode: &str, url: &str, thread: &str, text: &str, dir: &str) -> std::result::Result<(), String> {
    let tool = call["tool_name"].as_str().unwrap_or("");
    let inp = &call["tool_input"];
    if mode == "publish" {
        return guard_publish(tool, inp, url, dir);
    }
    if mode == "sync" {
        return guard_sync(tool, inp, dir);
    }
    if mode == "notion" {
        return crate::places::guard_notion(tool, inp, dir);
    }
    if mode == "search" {
        return crate::places::guard_search(tool, inp, dir);
    }
    if tool == "ToolSearch" {
        return if inp["query"].as_str().map(str::trim) == Some("select:ArtifactComments") {
            Ok(())
        } else {
            Err("this run may only load ArtifactComments".into())
        };
    }
    if tool != "ArtifactComments" {
        return Err(format!("this run may not use {tool}"));
    }
    if url.is_empty() || inp["url"].as_str() != Some(url) {
        return Err("this run may only touch the voyage's own page".into());
    }
    let action = inp["action"].as_str().unwrap_or("");
    match mode {
        "read" if action == "read" => Ok(()),
        "read" => Err("this run only reads comments".into()),
        "reply"
            if action == "reply"
                && !thread.is_empty()
                && inp["thread_id"].as_str() == Some(thread)
                && inp["text"].as_str() == Some(text)
                && inp["acknowledge_duplicate"] != Value::Bool(true) =>
        {
            Ok(())
        }
        "reply" => Err("this run only posts the person's reply, as written, to that thread".into()),
        _ => Err("no guard mode".into()),
    }
}

/// A publish run (mode "publish") may read the living page and publish it,
/// alone, with the page's one capabilities declaration: to `url` when the
/// voyage has a page, as a new artifact when not. Updating in place, it may
/// first read that page (the Artifact tool refuses a publish to a page the
/// run has not read), and its `files` may only take an old export's
/// pictures off the page (each media/ path mapped to null). Nothing else
/// is read or sent.
fn guard_publish(tool: &str, inp: &Value, url: &str, dir: &str) -> std::result::Result<(), String> {
    if dir.is_empty() {
        return Err("no hub folder".into());
    }
    let dir = std::path::Path::new(dir);
    let index = dir.join("index.html");
    let same = |a: &str, b: &std::path::Path| std::path::Path::new(a) == b;
    match tool {
        "ToolSearch" if inp["query"].as_str().map(str::trim) == Some("select:Artifact") => Ok(()),
        "Read" if same(inp["file_path"].as_str().unwrap_or(""), &index) => Ok(()),
        "Read" => Err("this run may only read the voyage's page".into()),
        "Artifact" => {
            // No action is a publish: the tool's default.
            match inp["action"].as_str().unwrap_or("") {
                "quickstart" => return Ok(()),
                "read" => {
                    if url.is_empty() || inp["url"].as_str() != Some(url) {
                        return Err("this run reads only the voyage's own page".into());
                    }
                    // The page itself: no files saved, no other paths.
                    if let Some(k) = inp.as_object().and_then(|o| o.keys().find(|k| !["action", "url", "page"].contains(&k.as_str()))) {
                        return Err(format!("this read does not use {k}"));
                    }
                    return Ok(());
                }
                "publish" | "" => {}
                _ => return Err("this run only publishes the voyage's page".into()),
            }
            if !same(inp["file_path"].as_str().unwrap_or(""), &index) {
                return Err("this run only publishes the voyage's page".into());
            }
            let to = inp["url"].as_str().unwrap_or("");
            if to != url {
                return Err(if url.is_empty() { "this voyage has no page yet: publish a new one".into() } else { "this run only updates the voyage's own page".into() });
            }
            // Only the parameters a publish of this page needs; any other
            // (files, assets, copies, types, force) is refused.
            const OK: [&str; 11] = ["action", "file_path", "url", "overwrite_unread", "title", "description", "icon", "label", "capabilities", "contract", "files"];
            if let Some(k) = inp.as_object().and_then(|o| o.keys().find(|k| !OK.contains(&k.as_str()))) {
                return Err(format!("this run does not use {k}"));
            }
            if !inp["files"].is_null() {
                let only_removes = !url.is_empty()
                    && inp["files"].as_object().is_some_and(|m| {
                        !m.is_empty() && m.iter().all(|(k, v)| v.is_null() && k.starts_with("media/") && !k.split('/').any(|p| p.is_empty() || p == "." || p == ".."))
                    });
                if !only_removes {
                    return Err("this run sends no files; it may only take an old export's pictures off the page".into());
                }
            }
            if inp["capabilities"] != page_capabilities() {
                return Err("the page declares its database, as the app built it, and nothing else".into());
            }
            Ok(())
        }
        _ => Err(format!("this run may not use {tool}")),
    }
}

/// One write the app put in sync.json: a document set from a file it wrote,
/// or deleted.
fn listed(sync: &Value) -> Vec<(String, String, String, String)> {
    sync["writes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|w| {
            let s = |k: &str| w[k].as_str().unwrap_or("").to_string();
            (s("op"), s("collection"), s("doc_id"), s("file"))
        })
        .collect()
}

/// The most characters of Claude's summary the page keeps.
pub const SUMMARY_MAX: usize = 600;

/// A sync run (mode "sync") may load the ArtifactData tool, read the listed
/// files and the page's own documents, and write only what `dir`/sync.json
/// lists, to the page it names: each entry's op, collection and doc_id, a
/// set or update from exactly the file the app wrote, a delete by name.
/// Nothing goes as data. With no sync.json, between syncs, every call is
/// refused.
/// ArtifactData's actions are the ops themselves (get, list, query, set,
/// update, delete, batch); the Artifact tool itself is refused.
fn guard_sync(tool: &str, inp: &Value, dir: &str) -> std::result::Result<(), String> {
    if dir.is_empty() {
        return Err("no sync folder".into());
    }
    let sync: Value = std::fs::read_to_string(std::path::Path::new(dir).join("sync.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .ok_or("no sync file")?;
    let url = sync["url"].as_str().filter(|u| u.starts_with("https://claude.ai/")).ok_or("no voyage page to sync")?;
    let writes = listed(&sync);
    match tool {
        "ToolSearch" if inp["query"].as_str().map(str::trim) == Some("select:ArtifactData") => Ok(()),
        "Read" => {
            let f = inp["file_path"].as_str().unwrap_or("");
            if !f.is_empty() && writes.iter().any(|w| w.3 == f) {
                Ok(())
            } else {
                Err("this run may only read the files it writes".into())
            }
        }
        "ArtifactData" => {
            if inp["url"].as_str() != Some(url) {
                return Err("this run only touches the voyage's own page".into());
            }
            // No as_level, out_dir (files saved), str_replace or profiles.
            const OK: [&str; 9] = ["action", "url", "collection", "doc_id", "data", "file_path", "if_version", "writes", "query"];
            if let Some(k) = inp.as_object().and_then(|o| o.keys().find(|k| !OK.contains(&k.as_str()))) {
                return Err(format!("this run does not use {k}"));
            }
            let action = inp["action"].as_str().unwrap_or("");
            match action {
                "get" | "list" | "query" => {
                    let c = inp["collection"].as_str().unwrap_or("");
                    if PAGE_COLLECTIONS.contains(&c) && ["data", "file_path", "writes", "if_version"].iter().all(|k| inp[*k].is_null()) {
                        Ok(())
                    } else {
                        Err("this run reads only the page's own documents".into())
                    }
                }
                "set" | "update" | "delete" | "batch" => {
                    let batch = action == "batch";
                    // A batch carries its documents in its writes, a single
                    // write in its own fields: nothing on the other side.
                    let other: &[&str] = if batch { &["collection", "doc_id", "data", "file_path", "if_version", "query"] } else { &["writes", "query"] };
                    if let Some(k) = other.iter().find(|k| !inp[**k].is_null()) {
                        return Err(format!("this write does not use {k}"));
                    }
                    let entries: Vec<&Value> = if batch {
                        let w = inp["writes"].as_array().ok_or("a batch needs its writes")?;
                        w.iter().collect()
                    } else {
                        vec![inp]
                    };
                    if entries.is_empty() {
                        return Err("a batch needs its writes".into());
                    }
                    for e in entries {
                        sync_entry(e, &writes, batch)?;
                    }
                    Ok(())
                }
                _ => Err("this run only reads and writes the page's documents".into()),
            }
        }
        _ => Err(format!("this run may not use {tool}")),
    }
}

/// One write of a sync, against what the app listed. In a batch the op is
/// the entry's `op`; a single write's op is its action.
fn sync_entry(e: &Value, writes: &[(String, String, String, String)], batch: bool) -> std::result::Result<(), String> {
    let s = |k: &str| e[k].as_str().unwrap_or("");
    let op = if batch { s("op") } else { s("action") };
    let (c, id) = (s("collection"), s("doc_id"));
    let keys: &[&str] = if batch { &["op", "collection", "doc_id", "data", "file_path", "if_version"] } else { &["action", "url", "collection", "doc_id", "data", "file_path", "if_version"] };
    if let Some(k) = e.as_object().and_then(|o| o.keys().find(|k| !keys.contains(&k.as_str()))) {
        return Err(format!("this run does not use {k}"));
    }
    if !e["data"].is_null() {
        return Err("rows go from the files the app wrote, never as data".into());
    }
    let file = s("file_path");
    let ok = writes.iter().any(|(wop, wc, wid, wf)| {
        wop == op
            && wc == c
            && wid == id
            && match op {
                "set" | "update" => !wf.is_empty() && wf == file,
                "delete" => file.is_empty(),
                _ => false,
            }
    });
    if ok {
        Ok(())
    } else {
        Err(format!("{op} {c}/{id} is not a write this sync makes"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(slugify("Chat search, round 2!"), "chat-search-round-2");
        assert_eq!(slugify("  --  "), "voyage");
        assert_eq!(slugify("Ünïcode Ünder"), "n-code-nder");
        assert_eq!(slugify(&"a ".repeat(40)).len(), 47);
        assert!(!slugify(&"ab-".repeat(30)).ends_with('-'));
    }
}
