//! A voyage's page in Notion, kept up to date (plan voyage-connections):
//! what of the voyage goes there, what of it moved, and the turns that send
//! it. Each turn is short and what it made is recorded as soon as it ends,
//! so a sync that breaks off is taken up where it stopped.
//!
//! Something sent and never answered for may have landed. A page like that
//! stops the sync, since only a person can tell. A table or rows are looked
//! for on the page first, and made only when they are not there.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::time::Duration;

use crew_store::places::{self, Making, Placed, PlacedRow, Setup, NOTION};
use serde_json::Value;

use crate::voyage_live::Doc;
use crate::voyage_notion::{self as notion, Call, Fault, Got, Row, ROWS_MAX};
use crate::voyage_session::{Job, Session, Who};

/// What is kept as the hash of a row marked Removed.
const REMOVED_HASH: &str = "removed";
/// How long a turn may take: claude's start, and then each call.
const TURN: Duration = Duration::from_secs(120);
const EACH: Duration = Duration::from_secs(12);

/// The page is there and its table is not.
const NO_TABLE: &str = "Its table is gone from the page. Take it out of Notion's trash to carry on, or delete the page too and make a new one.";

/// The codes a check of the setup keeps, as the Connections page reads them.
pub const SIGNED_OUT: &str = "signed-out";
pub const MISSING: &str = "missing";

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}

fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The first letter in upper case.
fn cap(t: &str) -> String {
    let mut c = t.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

fn plan_status(d: &Value) -> String {
    let word = match s(d, "phase") {
        "done" | "closed" => "Done",
        "implementing" => "Underway",
        "review" | "" => "Planning",
        p => return format!("{}, {} of {}", cap(p), d["done"], d["total"]),
    };
    format!("{word}, {} of {}", d["done"], d["total"])
}

/// A pull request's own id, the same whichever plan or review names it:
/// owner, repo and number, from its link.
fn pr_key(url: &str) -> Option<String> {
    let mut p = url.strip_prefix("https://")?.split(['?', '#']).next()?.split('/').skip(1);
    let (owner, repo, _, n) = (p.next()?, p.next()?, p.next()?, p.next()?);
    n.parse::<u64>().ok()?;
    Some(format!("pr-{owner}-{repo}-{n}").to_lowercase())
}

/// The rows a voyage's documents (voyage_live::docs) come to, as the setup
/// allows. Quiz questions and claude.ai pages never go, nor does the count
/// of a plan's scenarios. `all_prs` is every pull request of its plans
/// (voyage_live::all_prs).
pub fn rows(docs: &[Doc], all_prs: &[Value], contents: &[String]) -> Vec<Row> {
    let goes = |c: &str| contents.iter().any(|x| x == c);
    let mut out: Vec<Row> = Vec::new();
    let mut prs: Vec<Row> = Vec::new();
    let mut pr = |p: &Value| {
        let Some(key) = pr_key(s(p, "url")) else { return };
        let title = s(p, "title");
        let row = Row {
            item: format!("#{} {title}", p["number"]).trim().to_string(),
            kind: "Pull request".into(),
            status: cap(s(p, "state")),
            link: Some(s(p, "url").into()),
            key,
            updated: None,
        };
        // A review knows its PR without a title: a plan's says more.
        match prs.iter_mut().find(|r| r.key == row.key) {
            Some(r) if !title.is_empty() => *r = row,
            Some(_) => {}
            None => prs.push(row),
        }
    };
    all_prs.iter().for_each(&mut pr);
    for d in docs.iter().filter(|d| d.collection == "rows") {
        let v = &d.data;
        let row = |kind: &str, status: String, link: Option<&str>| Row {
            // An open choice and the same one picked are one row.
            key: d.id.replacen("settled-", "decision-", 1),
            item: s(v, "title").into(),
            kind: kind.into(),
            status,
            link: link.filter(|l| !l.is_empty()).map(str::to_string),
            updated: None,
        };
        match s(v, "kind") {
            "plan" if goes("plans") => {
                let proof = v["proof"][0]["url"].as_str().filter(|_| goes("reviews"));
                out.push(row("Plan", plan_status(v), proof));
            }
            "decision" if goes("decisions") => out.push(row("Decision", "Open".into(), v["url"].as_str())),
            "settled" if goes("decisions") => out.push(row("Decision", format!("Picked: {}", s(v, "picked")), v["url"].as_str())),
            "review" => {
                pr(&v["pr"]);
                if goes("reviews") {
                    let open = v["open"].as_u64().unwrap_or(0) as usize;
                    let status = if open == 0 { "Nothing open".into() } else { count(open, "finding open", "findings open") };
                    out.push(row("Review", status, v["pr"]["url"].as_str()));
                }
            }
            _ => {}
        }
    }
    if goes("pull_requests") {
        out.extend(prs);
    }
    // Two that come to one key would trade places at every sync.
    let mut seen = HashSet::new();
    out.retain(|r| seen.insert(r.key.clone()));
    out
}

/// The line on top of the page, from its rows: plain words and numbers, so
/// it is found on the page again as it was written.
pub fn line(rows: &[Row]) -> String {
    let of = |k: &'static str| rows.iter().filter(move |r| r.kind == k);
    let mut out: Vec<String> = Vec::new();
    let plans = of("Plan").count();
    if plans > 0 {
        let done = of("Plan").filter(|r| r.status.starts_with("Done")).count();
        out.push(if done == plans { "Done".into() } else { "Underway".into() });
        out.push(format!("{done} of {} done", count(plans, "plan", "plans")));
    }
    let open = of("Decision").filter(|r| r.status == "Open").count();
    if open > 0 {
        out.push(format!("{} to make", count(open, "decision", "decisions")));
    }
    let prs = of("Pull request").filter(|r| matches!(r.status.as_str(), "Open" | "Draft")).count();
    if prs > 0 {
        out.push(format!("{} open", count(prs, "pull request", "pull requests")));
    }
    if out.is_empty() {
        out.push(if rows.is_empty() { "Nothing here yet".into() } else { format!("{} so far", count(rows.len(), "item", "items")) });
    }
    format!("{}.", out.join(". "))
}

/// What of a voyage's page is not as it should be.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Change {
    pub new: Vec<Row>,
    /// With each one's id in Notion.
    pub moved: Vec<(String, Row)>,
    /// Rows whose item left the voyage: key and id.
    pub removed: Vec<(String, String)>,
    pub title: bool,
    pub line: bool,
}

impl Change {
    pub fn is_empty(&self) -> bool {
        *self == Change::default()
    }

    /// The rows it writes.
    pub fn rows(&self) -> usize {
        self.new.len() + self.moved.len() + self.removed.len()
    }

    /// Whether it should go now: a plan moved on, or something was decided.
    /// The rest waits until it sits still.
    pub fn now(&self) -> bool {
        self.new.iter().chain(self.moved.iter().map(|(_, r)| r)).any(|r| r.kind == "Plan" || r.status.starts_with("Picked"))
    }

    /// One text for it: another when it moved again.
    pub fn print(&self) -> String {
        format!("{self:?}")
    }
}

/// A voyage as it should stand in Notion.
pub struct Want<'a> {
    pub slug: &'a str,
    pub title: &'a str,
    pub rows: &'a [Row],
    pub line: &'a str,
    /// The person asked for a new page should this one be gone, or never
    /// have been answered for.
    pub anew: bool,
}

pub fn change(want: &Want, had: &Placed, known: &[PlacedRow]) -> Change {
    let by: BTreeMap<&str, &PlacedRow> = known.iter().map(|r| (r.key.as_str(), r)).collect();
    let mut c = Change { title: want.title != had.title, line: want.line != had.line, ..Default::default() };
    for r in want.rows {
        match by.get(r.key.as_str()) {
            None => c.new.push(r.clone()),
            Some(k) if k.hash != r.hash() => c.moved.push((k.row_id.clone(), r.clone())),
            Some(_) => {}
        }
    }
    let here: HashSet<&str> = want.rows.iter().map(|r| r.key.as_str()).collect();
    c.removed = known.iter().filter(|k| !here.contains(k.key.as_str()) && k.hash != REMOVED_HASH).map(|k| (k.key.clone(), k.row_id.clone())).collect();
    c
}

/// Whether a page kept in sync has a sync to run: something moved, or was
/// sent and not answered for, or the last sync failed. What failed it may be
/// in Notion (a table that is gone), so only a look there says it is over.
pub fn due(c: &Change, had: &Placed) -> bool {
    !c.is_empty() || had.making.is_some() || had.table_id.is_empty() || !had.sync_error.is_empty()
}

/// How a sync ended, when nothing broke.
#[derive(Debug, PartialEq)]
pub enum End {
    /// The page is as it should be; how many rows were written.
    Synced { rows: usize },
    /// The person said Not now, or it is no longer wanted.
    Held,
}

/// What the sync runs with.
pub struct With<'a> {
    pub session: &'a Session,
    /// Where calls are listed for the guard.
    pub dir: &'a Path,
    pub setup: &'a Setup,
    /// Today, YYYY-MM-DD, for the rows it writes.
    pub today: &'a str,
    /// The card's words, when the person has to be asked.
    pub card: &'a str,
    pub still: &'a dyn Fn() -> bool,
}

fn store(e: crew_store::voyage::Refused) -> String {
    e.to_string()
}

/// A failure in the words the voyage keeps.
fn said(f: &Fault) -> String {
    f.to_string()
}

/// Whether nothing landed for sure.
fn nothing(f: &Fault) -> bool {
    !matches!(f, Fault::Unknown(_))
}

impl With<'_> {
    /// One turn of calls. An error is Claude having no Notion to use, or a
    /// turn in which nothing at all happened.
    fn turn(&self, who: &Who, calls: &[Call]) -> Result<Vec<Result<Value, Fault>>, String> {
        let mut again = true;
        loop {
            let sent = self.session.send(&Job { who, dir: self.dir, calls, limit: TURN + EACH * calls.len() as u32, still: self.still, quit: false, called: &|| {} });
            if sent.got.iter().any(|g| !matches!(g, Got::NotSent(_))) {
                return Ok(sent.got.iter().map(Got::json).collect());
            }
            match self.session.server(notion::SERVER).as_deref() {
                // Still loading when its first turn began, or a turn wasted.
                Some("connected" | "pending") if std::mem::take(&mut again) && (self.still)() => {}
                Some("needs-auth" | "") => {
                    // A sign-in is seen only by a claude that starts after it.
                    self.session.stop();
                    return Err(SIGNED_OUT.into());
                }
                _ => return Err(sent.error.unwrap_or_else(|| "Claude didn't reach Notion".into())),
            }
        }
    }

    fn one(&self, who: &Who, call: Call) -> Result<Result<Value, Fault>, String> {
        Ok(self.turn(who, &[call])?.remove(0))
    }
}

/// Some reads, for the Connections page: as `With::turn`.
pub fn read(session: &Session, dir: &Path, calls: &[Call]) -> Result<Vec<Result<Value, Fault>>, String> {
    let setup = Setup::default();
    With { session, dir, setup: &setup, today: "", card: "", still: &|| true }.turn(&Who::default(), calls)
}

/// Bring a voyage's page in Notion up to date, making it first when there is
/// none. Blocks while the person is asked. What it finds of the page and the
/// setup (gone, signed out) is recorded; the caller records the failure.
pub fn sync(w: &With, want: &Want) -> Result<End, String> {
    let r = run(w, want);
    // It worked, so a check that said Notion couldn't be used is out of date.
    // Whether new pages have a place to go is another matter (run).
    if matches!(r, Ok(End::Synced { .. })) && !matches!(w.setup.error.as_str(), "" | MISSING) {
        places::checked(NOTION, "").map_err(store)?;
    }
    if let Err(why) = &r {
        if why == SIGNED_OUT {
            places::checked(NOTION, SIGNED_OUT).map_err(store)?;
            return Err("Claude isn't signed in to Notion. Sign in from Connections.".into());
        }
    }
    r
}

fn run(w: &With, want: &Want) -> Result<End, String> {
    let slug = want.slug;
    let mut had = places::placed(slug, NOTION).map_err(store)?;
    if had.making == Some(Making::Page) && want.anew {
        had = places::start_over(slug, NOTION).map_err(store)?;
    }
    if had.making == Some(Making::Page) {
        return Err(format!("Notion never said whether the page was made. Look under {} first.", w.setup.parent_title));
    }
    let mut who = Who { slug: slug.into(), title: want.title.into(), url: w.setup.parent_url.clone(), rows: want.rows.len() };
    let mut known = places::rows(slug, NOTION).map_err(store)?;

    // The page as it is, before anything is written: a deleted one stops
    // here, with no card.
    let page = match had.page_id.as_str() {
        "" => None,
        id => match w.one(&who, notion::fetch_call(id))? {
            Ok(v) if !notion::trashed(&v) => Some(v),
            Ok(_) | Err(Fault::Missing) if want.anew => {
                had = places::start_over(slug, NOTION).map_err(store)?;
                known.clear();
                None
            }
            Ok(_) | Err(Fault::Missing) => return gone(slug),
            Err(f) => return Err(said(&f)),
        },
    };
    if let Some(page) = page {
        if had.gone {
            had = places::set_gone(slug, NOTION, false).map_err(store)?;
        }
        if had.making == Some(Making::Table) {
            had = match notion::table(&page) {
                Some((table, source)) => places::made_table(slug, NOTION, &table, &source),
                None => places::not_made(slug, NOTION),
            }
            .map_err(store)?;
        }
        if !had.table_id.is_empty() && !notion::shows_table(&page, &had.table_id) {
            return Err(NO_TABLE.into());
        }
        // A line never answered for: whichever of the two is on the page.
        if had.line.contains('\n') {
            let both: Vec<&str> = had.line.lines().collect();
            let line = both.iter().rev().find(|l| notion::shows_line(&page, l)).unwrap_or(&both[0]).to_string();
            had = places::wrote_page(slug, NOTION, &had.title, &line).map_err(store)?;
        }
        if had.making == Some(Making::Rows) {
            known = adopt(w, &who, slug, &had.source_id, &known)?;
        }
    }

    let c = change(want, &had, &known);
    if c.is_empty() && !had.table_id.is_empty() {
        places::synced(slug, NOTION).map_err(store)?;
        return Ok(End::Synced { rows: 0 });
    }
    who.rows = c.rows();
    if !w.session.permit(&who, w.card, w.still) {
        return Ok(End::Held);
    }

    if had.page_id.is_empty() {
        places::sending(slug, NOTION, Making::Page).map_err(store)?;
        had = match w.one(&who, notion::page_call(&w.setup.parent_id, want.title, want.line)) {
            Ok(Ok(v)) => {
                let (id, url, _) = notion::made(&v).and_then(|mut m| m.pop()).ok_or("Notion's answer didn't name the page")?;
                if !w.setup.error.is_empty() {
                    places::checked(NOTION, "").map_err(store)?;
                }
                places::made_page(slug, NOTION, &id, &url, want.title, want.line).map_err(store)?
            }
            Ok(Err(f)) => {
                if nothing(&f) {
                    places::not_made(slug, NOTION).map_err(store)?;
                }
                if f == Fault::Missing {
                    places::checked(NOTION, MISSING).map_err(store)?;
                    return Err(format!("Notion can't open {}. Pick another page in Connections.", w.setup.parent_title));
                }
                return Err(said(&f));
            }
            Err(why) => {
                places::not_made(slug, NOTION).map_err(store)?;
                return if (w.still)() { Err(why) } else { Ok(End::Held) };
            }
        };
    }
    if had.table_id.is_empty() {
        places::sending(slug, NOTION, Making::Table).map_err(store)?;
        had = match made(w, &who, slug, notion::table_call(&had.page_id))? {
            Some(v) => {
                let (table, source) = notion::table(&v).ok_or("Notion's answer didn't name the table")?;
                places::made_table(slug, NOTION, &table, &source).map_err(store)?
            }
            None => return Ok(End::Held),
        };
    }

    let dated = |r: &Row| Row { updated: Some(w.today.into()), ..r.clone() };
    for some in c.new.chunks(ROWS_MAX) {
        places::sending(slug, NOTION, Making::Rows).map_err(store)?;
        let all: Vec<Row> = some.iter().map(dated).collect();
        let Some(v) = made(w, &who, slug, notion::rows_call(&had.source_id, &all))? else { return Ok(End::Held) };
        let ids = notion::made(&v).unwrap_or_default();
        let landed: Vec<PlacedRow> = some
            .iter()
            .filter_map(|r| ids.iter().find(|(_, _, k)| *k == r.key).map(|(id, _, _)| PlacedRow { key: r.key.clone(), row_id: id.clone(), hash: r.hash() }))
            .collect();
        places::rows_landed(slug, NOTION, &landed, landed.len() == some.len()).map_err(store)?;
        if landed.len() < some.len() {
            return Err(format!("Notion's answer named {} of {} new rows", landed.len(), some.len()));
        }
    }

    // Everything already there: the page's title and line, then its rows.
    enum Is<'a> {
        Title,
        Line,
        Moved(&'a str, &'a Row),
        Removed(&'a str, &'a str),
    }
    let mut calls: Vec<(Is, Call)> = Vec::new();
    // Compared again: a page made just now has both already.
    if want.title != had.title {
        calls.push((Is::Title, notion::title_call(&had.page_id, want.title)));
    }
    if want.line != had.line {
        calls.push((Is::Line, notion::line_call(&had.page_id, &had.line, want.line)));
    }
    calls.extend(c.moved.iter().map(|(id, r)| (Is::Moved(id, r), notion::row_call(id, &dated(r)))));
    calls.extend(c.removed.iter().map(|(k, id)| (Is::Removed(k, id), notion::removed_call(id))));
    // Both lines are kept until Notion answers, so the next sync can tell
    // which one is there (see above).
    let either = format!("{}\n{}", had.line, want.line);
    let (mut title, mut line, mut edited) = (had.title.clone(), had.line.clone(), false);
    if want.line != had.line {
        places::wrote_page(slug, NOTION, &title, &either).map_err(store)?;
        line = either;
    }
    let mut failed: Vec<String> = Vec::new();
    for some in calls.chunks(ROWS_MAX) {
        if !(w.still)() {
            return Ok(End::Held);
        }
        let got = w.turn(&who, &some.iter().map(|(_, c)| c.clone()).collect::<Vec<_>>())?;
        let mut landed: Vec<PlacedRow> = Vec::new();
        for ((is, _), g) in some.iter().zip(got) {
            match (is, g) {
                (Is::Title, Ok(_)) => title = want.title.into(),
                (Is::Line, Ok(_)) => line = want.line.into(),
                (Is::Line, Err(Fault::Edited)) => edited = true,
                (Is::Line, Err(f)) => {
                    if nothing(&f) {
                        line = had.line.clone();
                    }
                    failed.push(said(&f));
                }
                // A row someone deleted stays deleted: it is as good as
                // written, and is tried again only when its item moves.
                (Is::Moved(id, r), Ok(_) | Err(Fault::Missing)) => landed.push(PlacedRow { key: r.key.clone(), row_id: id.to_string(), hash: r.hash() }),
                (Is::Removed(k, id), Ok(_) | Err(Fault::Missing)) => landed.push(PlacedRow { key: k.to_string(), row_id: id.to_string(), hash: REMOVED_HASH.into() }),
                (_, Err(f)) => failed.push(said(&f)),
            }
        }
        places::rows_landed(slug, NOTION, &landed, false).map_err(store)?;
        places::wrote_page(slug, NOTION, &title, &line).map_err(store)?;
    }
    if edited {
        // Someone changed or deleted the line. Theirs stays, and regatta's
        // goes on top again.
        match w.one(&who, notion::line_again_call(&had.page_id, want.line))? {
            Ok(_) => {
                places::wrote_page(slug, NOTION, &title, want.line).map_err(store)?;
            }
            Err(f) => failed.push(said(&f)),
        }
    }
    if let Some(why) = failed.first() {
        if !(w.still)() {
            return Ok(End::Held);
        }
        return Err(format!("{} of {} changes did not land: {why}", failed.len(), calls.len()));
    }
    places::synced(slug, NOTION).map_err(store)?;
    Ok(End::Synced { rows: c.rows() })
}

fn gone(slug: &str) -> Result<End, String> {
    places::set_gone(slug, NOTION, true).map_err(store)?;
    Err("Its page is gone from Notion, or closed to you.".into())
}

/// Make the page's table or some of its rows, already recorded as sent:
/// the answer, or None when it is no longer wanted.
fn made(w: &With, who: &Who, slug: &str, call: Call) -> Result<Option<Value>, String> {
    match w.one(who, call) {
        Ok(Ok(v)) => Ok(Some(v)),
        Ok(Err(f)) => {
            if nothing(&f) {
                places::not_made(slug, NOTION).map_err(store)?;
            }
            if f == Fault::Missing {
                // The page was there a moment ago, so with a table on it, it is the table.
                let table = places::placed(slug, NOTION).map_err(store)?.table_id;
                return if table.is_empty() { gone(slug).map(|_| None) } else { Err(NO_TABLE.into()) };
            }
            Err(said(&f))
        }
        Err(why) => {
            places::not_made(slug, NOTION).map_err(store)?;
            if (w.still)() { Err(why) } else { Ok(None) }
        }
    }
}

/// Read the table's keys and take in every row that did land. What each one
/// holds is not known, so it is written again.
fn adopt(w: &With, who: &Who, slug: &str, source: &str, known: &[PlacedRow]) -> Result<Vec<PlacedRow>, String> {
    let mut seen: HashSet<String> = known.iter().map(|r| r.key.clone()).collect();
    let mut cursor: Option<String> = None;
    loop {
        let v = w.one(who, notion::keys_call(source, cursor.as_deref()))?.map_err(|f| said(&f))?;
        let (rows, next) = notion::keys(&v).ok_or("Notion's answer made no sense")?;
        let new: Vec<PlacedRow> = rows.into_iter().filter(|(k, _)| seen.insert(k.clone())).map(|(key, row_id)| PlacedRow { key, row_id, hash: String::new() }).collect();
        places::rows_landed(slug, NOTION, &new, next.is_none()).map_err(store)?;
        if next.is_none() {
            return places::rows(slug, NOTION).map_err(store);
        }
        cursor = next;
    }
}
