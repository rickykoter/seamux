//! The places besides claude.ai a voyage goes to (plan voyage-connections):
//! Notion first. A place's setup holds for every voyage; each voyage then has
//! at most one page in it, and each of the page's rows is known by the id the
//! place gave it (schema v8).
//!
//! A create that was sent and not answered may have landed, so what is about
//! to be made is written down first (`sending`) and cleared by the answer.
//! Until then the page is uncertain and nothing is made again by itself.

use crate::schema::connect;
use crate::voyage::{need, now, tx, Refused, Res, Voyage};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;

pub const NOTION: &str = "notion";

/// What of a voyage can go to a place, as the setup names it.
pub const CONTENTS: [&str; 4] = ["plans", "decisions", "pull_requests", "reviews"];

/// A place's setup: the page new pages go under, and what goes.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Setup {
    pub parent_id: String,
    pub parent_title: String,
    pub parent_url: String,
    pub contents: Vec<String>,
    /// Who is signed in there, as the last check read it.
    pub account: String,
    pub checked_at: Option<String>,
    /// Why the last check failed; empty once one passes.
    pub error: String,
}

impl Setup {
    pub fn to_json(&self) -> Value {
        json!({
            "parent_id": self.parent_id, "parent_title": self.parent_title, "parent_url": self.parent_url,
            "contents": self.contents, "account": self.account, "checked_at": self.checked_at, "error": self.error,
        })
    }
}

/// What a place was asked to make and has not answered for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Making {
    Page,
    Table,
    Rows,
}

impl Making {
    pub fn as_str(self) -> &'static str {
        match self {
            Making::Page => "page",
            Making::Table => "table",
            Making::Rows => "rows",
        }
    }

    fn parse(s: &str) -> Option<Making> {
        [Making::Page, Making::Table, Making::Rows].into_iter().find(|m| m.as_str() == s)
    }
}

/// A voyage's page in a place.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Placed {
    pub page_id: String,
    pub url: String,
    /// The page's table, and the id its rows are made under.
    pub table_id: String,
    pub source_id: String,
    /// The title and summary line as last written: a change of the line
    /// names the old one.
    pub title: String,
    pub line: String,
    pub keep_sync: bool,
    pub synced_at: Option<String>,
    pub sync_error: String,
    /// The page was looked for and is not there: the sync stops.
    pub gone: bool,
    pub making: Option<Making>,
}

impl Placed {
    /// Whether a sync may run by itself: the page is known and still there.
    /// It may still hold a table or rows whose making was never answered
    /// (`making`): read the page for them before making any again.
    pub fn ready(&self) -> bool {
        !self.page_id.is_empty() && !self.gone && self.making != Some(Making::Page)
    }

    pub fn to_json(&self) -> Value {
        json!({
            "page_id": self.page_id, "url": self.url, "keep_sync": self.keep_sync, "synced_at": self.synced_at,
            "sync_error": self.sync_error, "gone": self.gone, "making": self.making.map(Making::as_str),
        })
    }
}

/// One of the page's rows: the voyage's key for it, the place's id, and the
/// hash of what was last written there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlacedRow {
    pub key: String,
    pub row_id: String,
    pub hash: String,
}

const PLACED_COLS: &str = "page_id, url, table_id, source_id, title, line, keep_sync, synced_at, sync_error, gone, making";

fn placed_from(r: &rusqlite::Row, at: usize) -> rusqlite::Result<Placed> {
    Ok(Placed {
        page_id: r.get(at)?,
        url: r.get(at + 1)?,
        table_id: r.get(at + 2)?,
        source_id: r.get(at + 3)?,
        title: r.get(at + 4)?,
        line: r.get(at + 5)?,
        keep_sync: r.get::<_, i64>(at + 6)? != 0,
        synced_at: r.get(at + 7)?,
        sync_error: r.get(at + 8)?,
        gone: r.get::<_, i64>(at + 9)? != 0,
        making: Making::parse(&r.get::<_, String>(at + 10)?),
    })
}

fn short(why: &str) -> String {
    why.chars().take(300).collect()
}

/// The place's setup, or None before the first save.
pub fn setup(place: &str) -> Res<Option<Setup>> {
    let db = connect()?;
    Ok(db
        .query_row(
            "SELECT parent_id, parent_title, parent_url, contents, account, checked_at, error FROM places WHERE place = ?",
            [place],
            |r| {
                Ok(Setup {
                    parent_id: r.get(0)?,
                    parent_title: r.get(1)?,
                    parent_url: r.get(2)?,
                    contents: r.get::<_, String>(3)?.split(',').filter(|c| CONTENTS.contains(c)).map(str::to_string).collect(),
                    account: r.get(4)?,
                    checked_at: r.get(5)?,
                    error: r.get(6)?,
                })
            },
        )
        .optional()?)
}

/// Save the person's choices, just checked: a parent page and at least one
/// thing to send. Pages already made stay where they are.
pub fn save_setup(place: &str, s: &Setup) -> Res<()> {
    // In CONTENTS' order, each once.
    let contents: Vec<&str> = CONTENTS.into_iter().filter(|c| s.contents.iter().any(|x| x == c)).collect();
    if s.parent_id.trim().is_empty() || contents.is_empty() {
        return Err(Refused::Setup);
    }
    let db = connect()?;
    db.execute(
        "INSERT INTO places(place, parent_id, parent_title, parent_url, contents, account, checked_at, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '')
         ON CONFLICT(place) DO UPDATE SET parent_id = excluded.parent_id, parent_title = excluded.parent_title, parent_url = excluded.parent_url,
           contents = excluded.contents, account = excluded.account, checked_at = excluded.checked_at, error = ''",
        rusqlite::params![place, s.parent_id.trim(), s.parent_title, s.parent_url, contents.join(","), s.account, now()],
    )?;
    Ok(())
}

/// A check of a set-up place ended: when, and why it failed ("" for fine).
pub fn checked(place: &str, why: &str) -> Res<()> {
    connect()?.execute("UPDATE places SET checked_at = ?, error = ? WHERE place = ?", (now(), short(why), place))?;
    Ok(())
}

/// Forget the setup and stop every voyage's sync there. The pages stay, and
/// so do their ids: setting the place up again carries on with them.
pub fn disconnect(place: &str) -> Res<()> {
    let db = connect()?;
    tx(&db, || {
        db.execute("DELETE FROM places WHERE place = ?", [place])?;
        db.execute("UPDATE voyage_places SET keep_sync = 0 WHERE place = ?", [place])?;
        Ok(())
    })
}

fn placed_in(db: &Connection, v: &Voyage, place: &str) -> Res<Placed> {
    Ok(db
        .query_row(&format!("SELECT {PLACED_COLS} FROM voyage_places WHERE voyage_id = ? AND place = ?"), (v.id, place), |r| placed_from(r, 0))
        .optional()?
        .unwrap_or_default())
}

/// The voyage's page in a place; an empty one when it has none yet.
pub fn placed(slug: &str, place: &str) -> Res<Placed> {
    let db = connect()?;
    let v = need(&db, slug)?;
    placed_in(&db, &v, place)
}

/// Change the voyage's page in a place, making its row first.
fn change(slug: &str, place: &str, f: impl FnOnce(&Connection, i64) -> Res<()>) -> Res<Placed> {
    let db = connect()?;
    tx(&db, || {
        let v = need(&db, slug)?;
        db.execute("INSERT OR IGNORE INTO voyage_places(voyage_id, place) VALUES (?, ?)", (v.id, place))?;
        f(&db, v.id)?;
        placed_in(&db, &v, place)
    })
}

/// Turn the page's own sync on or off. Off leaves the page as it is.
pub fn keep_sync(slug: &str, place: &str, on: bool) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("UPDATE voyage_places SET keep_sync = ? WHERE voyage_id = ? AND place = ?", (on as i64, v, place))?;
        Ok(())
    })
}

/// The voyages the app keeps in sync with a place that is set up: switched
/// on, with a page that is known and not gone. As with `ready`, look at
/// `making` before making a table or rows.
pub fn keeping(place: &str) -> Res<Vec<(String, Placed)>> {
    let db = connect()?;
    let mut st = db.prepare(&format!(
        "SELECT v.slug, {} FROM voyage_places p JOIN voyages v ON v.id = p.voyage_id
         WHERE p.place = ? AND p.keep_sync = 1 AND EXISTS (SELECT 1 FROM places s WHERE s.place = p.place) ORDER BY v.slug",
        PLACED_COLS.split(", ").map(|c| format!("p.{c}")).collect::<Vec<_>>().join(", ")
    ))?;
    let all = st.query_map([place], |r| Ok((r.get::<_, String>(0)?, placed_from(r, 1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(all.into_iter().filter(|(_, p)| p.ready()).collect())
}

/// Every voyage's page in a place, by the voyage's title: its slug, title
/// and page.
pub fn pages(place: &str) -> Res<Vec<(String, String, Placed)>> {
    let db = connect()?;
    let mut st = db.prepare(&format!(
        "SELECT v.slug, v.title, {} FROM voyage_places p JOIN voyages v ON v.id = p.voyage_id WHERE p.place = ? AND p.page_id != '' ORDER BY v.title COLLATE NOCASE, v.slug",
        PLACED_COLS.split(", ").map(|c| format!("p.{c}")).collect::<Vec<_>>().join(", ")
    ))?;
    let all = st.query_map([place], |r| Ok((r.get(0)?, r.get(1)?, placed_from(r, 2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(all)
}

/// Something is about to be made: until its answer is recorded, it may or
/// may not be there.
pub fn sending(slug: &str, place: &str, what: Making) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("UPDATE voyage_places SET making = ? WHERE voyage_id = ? AND place = ?", (what.as_str(), v, place))?;
        Ok(())
    })
}

/// The place answered that nothing was made.
pub fn not_made(slug: &str, place: &str) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("UPDATE voyage_places SET making = '' WHERE voyage_id = ? AND place = ?", (v, place))?;
        Ok(())
    })
}

/// The page was made: a new one, so nothing known of an earlier page holds.
pub fn made_page(slug: &str, place: &str, page_id: &str, url: &str, title: &str, line: &str) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("DELETE FROM voyage_place_rows WHERE voyage_id = ? AND place = ?", (v, place))?;
        db.execute(
            "UPDATE voyage_places SET page_id = ?, url = ?, title = ?, line = ?, table_id = '', source_id = '', synced_at = NULL, sync_error = '', gone = 0, making = '' WHERE voyage_id = ? AND place = ?",
            (page_id, url, title, line, v, place),
        )?;
        Ok(())
    })
}

pub fn made_table(slug: &str, place: &str, table_id: &str, source_id: &str) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("UPDATE voyage_places SET table_id = ?, source_id = ?, making = '' WHERE voyage_id = ? AND place = ?", (table_id, source_id, v, place))?;
        Ok(())
    })
}

/// The page's title and summary line, as they were just written.
pub fn wrote_page(slug: &str, place: &str, title: &str, line: &str) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("UPDATE voyage_places SET title = ?, line = ? WHERE voyage_id = ? AND place = ?", (title, line, v, place))?;
        Ok(())
    })
}

/// Rows that landed, made or updated, with what they now hold. `answered`
/// says every row asked for is accounted for.
pub fn rows_landed(slug: &str, place: &str, rows: &[PlacedRow], answered: bool) -> Res<Placed> {
    change(slug, place, |db, v| {
        for r in rows {
            db.execute(
                "INSERT INTO voyage_place_rows(voyage_id, place, key, row_id, hash) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(voyage_id, place, key) DO UPDATE SET row_id = excluded.row_id, hash = excluded.hash",
                rusqlite::params![v, place, r.key, r.row_id, r.hash],
            )?;
        }
        if answered {
            db.execute("UPDATE voyage_places SET making = '' WHERE voyage_id = ? AND place = ? AND making = 'rows'", (v, place))?;
        }
        Ok(())
    })
}

/// The page's rows, by key.
pub fn rows(slug: &str, place: &str) -> Res<Vec<PlacedRow>> {
    let db = connect()?;
    let v = need(&db, slug)?;
    let mut st = db.prepare("SELECT key, row_id, hash FROM voyage_place_rows WHERE voyage_id = ? AND place = ? ORDER BY key")?;
    let out = st
        .query_map((v.id, place), |r| Ok(PlacedRow { key: r.get(0)?, row_id: r.get(1)?, hash: r.get(2)? }))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(out)
}

/// A whole sync landed.
pub fn synced(slug: &str, place: &str) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("UPDATE voyage_places SET synced_at = ?, sync_error = '' WHERE voyage_id = ? AND place = ?", (now(), v, place))?;
        Ok(())
    })
}

/// A sync failed: keep why until one lands.
pub fn failed(slug: &str, place: &str, why: &str) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("UPDATE voyage_places SET sync_error = ? WHERE voyage_id = ? AND place = ?", (short(why), v, place))?;
        Ok(())
    })
}

/// Whether the page is gone: its sync stops until the person asks for a new
/// page, or it is found again.
pub fn set_gone(slug: &str, place: &str, gone: bool) -> Res<Placed> {
    change(slug, place, |db, v| {
        db.execute("UPDATE voyage_places SET gone = ? WHERE voyage_id = ? AND place = ?", (gone as i64, v, place))?;
        Ok(())
    })
}

/// The person asked for a new page: forget the old one. Keep in sync stays
/// as they set it.
pub fn start_over(slug: &str, place: &str) -> Res<Placed> {
    made_page(slug, place, "", "", "", "")
}

/// Notion's connector, as Claude names its tools.
pub const NOTION_TOOLS: &str = "mcp__claude_ai_Notion__notion-";
/// The tools a Notion run may use at all, and which of them write.
pub const NOTION_READS: [&str; 4] = ["get-self", "search", "fetch", "query-data-sources"];
pub const NOTION_WRITES: [&str; 3] = ["create-pages", "create-database", "update-page"];
/// The file the app lists a turn's calls in, in the session's folder:
/// {"turn": "<id>", "calls": [{"tool", "input"}]}.
pub const NOTION_CALLS: &str = "notion.json";

/// A Notion run (guard mode "notion") may make only the calls the app wrote
/// out in `dir`/notion.json: the same tool with the same whole input. A
/// listed write goes through once, so a repeated create cannot make a second
/// page. ToolSearch may load the listed tools and no other. With no file,
/// between turns, every call is refused.
///
/// The guard only says what is listed; whether a write may run at all is the
/// person's Approve, which comes before the app lists one.
pub(crate) fn guard_notion(tool: &str, inp: &Value, dir: &str) -> std::result::Result<(), String> {
    guard_listed(tool, inp, dir, |t| {
        let n = t.strip_prefix(NOTION_TOOLS)?;
        if NOTION_WRITES.contains(&n) {
            Some(true)
        } else {
            NOTION_READS.contains(&n).then_some(false)
        }
    })
}

/// The tools a search from the chat's @ menu may use: each only looks.
pub const SEARCH_NOTION: &str = "mcp__claude_ai_Notion__notion-search";
pub const SEARCH_DRIVE: &str = "mcp__claude_ai_Google_Drive__search_files";
pub const SEARCH_SLACK: &str = "mcp__claude_ai_Slack__slack_search_public";
/// Private channels and direct messages too: a press of its own.
pub const SEARCH_SLACK_ALL: &str = "mcp__claude_ai_Slack__slack_search_public_and_private";
/// Claude Code's own, beside tools that publish and delete artifacts.
pub const SEARCH_ARTIFACTS: &str = "mcp__claude-artifacts__list_artifacts";
pub const SEARCHES: [&str; 5] = [SEARCH_NOTION, SEARCH_DRIVE, SEARCH_SLACK, SEARCH_SLACK_ALL, SEARCH_ARTIFACTS];

/// A search the person pressed (guard mode "search") may make only the calls
/// listed in `dir`, in the same file and by the same rules as a Notion run,
/// and only of the tools that search.
pub(crate) fn guard_search(tool: &str, inp: &Value, dir: &str) -> std::result::Result<(), String> {
    guard_listed(tool, inp, dir, |t| SEARCHES.contains(&t).then_some(false))
}

/// `known` says whether a tool the run may use at all writes.
fn guard_listed(tool: &str, inp: &Value, dir: &str, known: impl Fn(&str) -> Option<bool>) -> std::result::Result<(), String> {
    const NOTHING: &str = "nothing is listed to send";
    if dir.is_empty() {
        return Err("no session folder".into());
    }
    let dir = Path::new(dir);
    let file: Value = std::fs::read_to_string(dir.join(NOTION_CALLS)).ok().and_then(|t| serde_json::from_str(&t).ok()).ok_or(NOTHING)?;
    let calls = file["calls"].as_array().ok_or(NOTHING)?;
    if tool == "ToolSearch" {
        let names = inp["query"].as_str().and_then(|q| q.trim().strip_prefix("select:")).unwrap_or("");
        let plain = inp.as_object().is_some_and(|o| o.keys().all(|k| k == "query" || k == "max_results"));
        let listed = |t: &str| known(t).is_some() && calls.iter().any(|c| c["tool"].as_str() == Some(t));
        return if plain && names.split(',').all(|n| listed(n.trim())) {
            Ok(())
        } else {
            Err("this run may only load the tools listed for it".into())
        };
    }
    let writes = known(tool).ok_or_else(|| format!("this run may not use {tool}"))?;
    let same = |c: &Value| c["tool"].as_str() == Some(tool) && c["input"].is_object() && c["input"] == *inp;
    let same: Vec<usize> = calls.iter().enumerate().filter(|(_, c)| same(c)).map(|(i, _)| i).collect();
    if same.is_empty() {
        return Err("this run makes only the calls listed for it, exactly as written".into());
    }
    if !writes {
        return Ok(());
    }
    let turn = file["turn"]
        .as_str()
        .filter(|t| !t.is_empty() && t.len() <= 64 && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .ok_or("this turn has no id")?;
    // Taken by making a file that must not be there yet, so two calls at once
    // cannot both have it.
    for i in same {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(dir.join(format!("notion-sent.{turn}.{i}"))) {
            Ok(_) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("the call can't be marked as sent: {e}")),
        }
    }
    Err("this call was already made; the app reads what came of it".into())
}
