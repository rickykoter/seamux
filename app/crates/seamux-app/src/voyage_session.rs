//! The sync session (plan voyage-sync-session): one headless `claude -p`,
//! held open over stream-json, that writes every voyage's living page.
//!
//! Claude Code asks a person before a session's first write to an artifact's
//! database, and that yes lasts as long as the process. So the app keeps one
//! process for all syncs, one turn each. The ask arrives here as a
//! `can_use_tool` request; it waits, with no time limit, for the person's
//! click on the page's card (`answer`). Nothing here ever allows a write by
//! itself: a request for anything but the page being synced is denied, and so
//! is a second ask in a turn the person said Not now to.
//!
//! Not now rests the session: no sync starts until `wake` (Sync now) or a
//! restart. The process ends with the app, whose pipe is its stdin.
//!
//! A Notion session (plan voyage-connections) is another one of these. Its
//! turns are calls the app listed (`send`), and what comes back is each
//! tool's own answer. Claude Code asks there once a tool, and not at all when
//! the person's settings allow it, so the app asks first with a card of its
//! own (`permit`): until they approve, no turn that writes starts, and after
//! it Claude Code's asks for the listed writes are answered for them.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::voyage_notion::{prompt as calls_prompt, Call, Got, Listed};

/// The context size past which the session compacts itself. A fresh session
/// holds about 22k tokens, and a sync adds a few thousand.
pub const COMPACT_AT: u64 = 80_000;
/// How long a /compact may take.
const COMPACT_LIMIT: Duration = Duration::from_secs(180);
/// How often a waiting ask looks whether its page is still there.
const LOOK: Duration = Duration::from_secs(5);

/// How the process starts.
#[derive(Clone, Debug, Default)]
pub struct Launch {
    pub bin: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: std::path::PathBuf,
}

/// The arguments of the held session: stream-json both ways, permission
/// requests on its output, nothing kept on disk, only `tools`, and the guard
/// hook in `settings`.
pub fn args(tools: &str, settings: &str) -> Vec<String> {
    let mut a: Vec<String> = [
        "-p", "--model", "sonnet", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--permission-prompt-tool", "stdio", "--strict-mcp-config", "--no-session-persistence", "--settings", settings, "--tools",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    a.extend(tools.split(' ').map(str::to_string));
    a.push("--allowedTools".into());
    a.extend(tools.split(' ').map(str::to_string));
    a
}

/// One sync, as a turn: whose page, what it is told, how many rows go.
pub struct Ask<'a> {
    pub slug: &'a str,
    pub title: &'a str,
    pub url: &'a str,
    pub rows: usize,
    pub prompt: &'a str,
    /// The time the turn may take, not counting time a person is asked.
    pub limit: Duration,
    /// Whether the sync should still go: the page is still the voyage's, and
    /// Keep in sync still on for one it started. A request made or waiting
    /// once it should not is taken back.
    pub still: &'a dyn Fn() -> bool,
}

/// Whose page a card or a turn of listed calls is for.
#[derive(Clone, Debug, Default)]
pub struct Who {
    pub slug: String,
    pub title: String,
    pub url: String,
    pub rows: usize,
}

/// A turn of listed calls.
pub struct Job<'a> {
    pub who: &'a Who,
    /// Where the calls are listed for the guard.
    pub dir: &'a std::path::Path,
    pub calls: &'a [Call],
    pub limit: Duration,
    /// Whether the calls should still go (`Ask::still`).
    pub still: &'a dyn Fn() -> bool,
    /// A person waits on these: the turn ends as soon as it is not wanted,
    /// and its process with it. Else claude ends the turn itself, with its
    /// calls refused.
    pub quit: bool,
    /// Hears each listed call as claude makes it.
    pub called: &'a dyn Fn(),
}

/// What came of a turn of listed calls.
#[derive(Debug, PartialEq)]
pub struct Sent {
    /// One for each call, in the job's order.
    pub got: Vec<Got>,
    /// Why the turn broke off, when it did. What did come is still in `got`.
    pub error: Option<String>,
    /// What the turn used, in US dollars at Claude's list prices. None when
    /// it broke off, since only its end says.
    pub cost: Option<f64>,
}

/// What a turn may do.
enum Work<'a> {
    /// Nothing: a /compact.
    Quiet,
    Page(&'a Ask<'a>),
    Calls(&'a Job<'a>, &'a mut Vec<Got>, &'a Listed),
}

impl Work<'_> {
    fn still(&self) -> bool {
        match self {
            Work::Quiet => true,
            Work::Page(a) => (a.still)(),
            Work::Calls(j, ..) => (j.still)(),
        }
    }
}

/// What a turn came to: claude's answer, and whether the person said Not now.
#[derive(Debug, PartialEq)]
pub struct Turn {
    pub answer: Result<String, String>,
    pub declined: bool,
}

enum Ev {
    Line(Value),
    Eof,
    /// The answer to the request it names, never to a later one.
    Answer(String, bool),
    Withdraw(String),
}

/// The request on the card.
#[derive(Clone)]
struct Asked {
    id: String,
    text: String,
}

/// The app's own card (`permit`), up while no turn runs, or beside one that
/// only reads.
struct Card {
    id: String,
    who: Who,
    text: String,
    tx: Sender<Ev>,
}

#[derive(Default)]
struct Shown {
    asked: Option<Asked>,
    card: Option<Card>,
    /// The person approved this session's writes, until the app restarts.
    approved: bool,
    /// Each MCP server's status, as claude said it when its last turn began.
    servers: Option<std::collections::HashMap<String, String>>,
    slug: String,
    title: String,
    url: String,
    rows: usize,
    running: bool,
    resting: bool,
    /// The live process, by number, and where its turn hears from outside.
    live: Option<u64>,
    tx: Option<Sender<Ev>>,
}

struct Proc {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<Ev>,
    /// The context's size after the last turn.
    tokens: u64,
    /// What its turns used so far, in US dollars, as claude adds it up.
    spent: f64,
}

impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

type Tell = Box<dyn Fn(&Value) + Send + Sync>;
type Start = Box<dyn Fn() -> Result<Launch, String> + Send + Sync>;

pub struct Session {
    start: Start,
    tell: Tell,
    shown: std::sync::Arc<Mutex<Shown>>,
    proc: Mutex<Option<Proc>>,
    made: std::sync::atomic::AtomicU64,
    /// Held while a card of the app's own is up: one at a time.
    asking: Mutex<()>,
}

fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// What claude is told when the sync should no longer go.
const GONE: &str = "this sync is no longer wanted: write nothing, and answer with the error";

/// The ArtifactData actions that write.
const WRITES: [&str; 4] = ["set", "update", "delete", "batch"];

impl Session {
    /// `start` says how to run claude, asked each time a process starts;
    /// `tell` hears the state each time it changes.
    pub fn new(start: Start, tell: Tell) -> Session {
        Session { start, tell, shown: Default::default(), proc: Mutex::new(None), made: Default::default(), asking: Mutex::new(()) }
    }

    /// The session as the tab reads it: {state, slug, title, url, rows, text,
    /// id}. `state` is off, running, waiting (on the person; `text` is Claude
    /// Code's own words, `id` what an answer names), resting (Not now) or
    /// ready.
    pub fn state(&self) -> Value {
        let s = held(&self.shown);
        if let Some(c) = &s.card {
            return json!({"state": "waiting", "slug": c.who.slug, "title": c.who.title, "url": c.who.url, "rows": c.who.rows, "text": c.text, "id": c.id});
        }
        let state = if s.asked.is_some() {
            "waiting"
        } else if s.resting {
            "resting"
        } else if s.running {
            "running"
        } else if s.live.is_some() {
            "ready"
        } else {
            "off"
        };
        let a = s.asked.clone();
        json!({"state": state, "slug": s.slug, "title": s.title, "url": s.url, "rows": s.rows,
               "text": a.as_ref().map(|a| a.text.as_str()).unwrap_or(""), "id": a.as_ref().map(|a| a.id.as_str()).unwrap_or("")})
    }

    pub fn waiting(&self) -> bool {
        let s = held(&self.shown);
        s.asked.is_some() || s.card.is_some()
    }

    /// How the MCP server `name` stood when the last turn began: Claude
    /// Code's own word (connected, pending, needs-auth, failed), or "" for
    /// one it doesn't have. None before any turn.
    pub fn server(&self, name: &str) -> Option<String> {
        held(&self.shown).servers.as_ref().map(|s| s.get(name).cloned().unwrap_or_default())
    }

    /// Whether the person approved this session's writes (`permit`).
    pub fn approved(&self) -> bool {
        held(&self.shown).approved
    }

    pub fn resting(&self) -> bool {
        held(&self.shown).resting
    }

    /// End a rest: the next sync asks again. Answers whether it was resting.
    pub fn wake(&self) -> bool {
        let was = std::mem::replace(&mut held(&self.shown).resting, false);
        if was {
            (self.tell)(&self.state());
        }
        was
    }

    /// The person's answer to the ask `id`. An ask that is gone (answered,
    /// or taken back) refuses it, so a late click allows nothing else.
    pub fn answer(&self, id: &str, allow: bool) -> Result<(), String> {
        {
            let mut s = held(&self.shown);
            if let Some(c) = s.card.take_if(|c| c.id == id) {
                s.approved = allow;
                s.resting = !allow;
                let _ = c.tx.send(Ev::Answer(c.id, allow));
                drop(s);
                (self.tell)(&self.state());
                return Ok(());
            }
            if s.asked.as_ref().is_none_or(|a| a.id != id) {
                return Err("that ask is over; the page shows a new one if it still needs you".into());
            }
            s.tx.as_ref().ok_or("the sync session stopped")?.send(Ev::Answer(id.to_string(), allow)).map_err(|_| "the sync session stopped")?;
            s.asked = None;
            s.resting = !allow;
        }
        (self.tell)(&self.state());
        Ok(())
    }

    /// Take back a waiting ask for `slug` (Keep in sync went off): denied,
    /// with no rest.
    pub fn withdraw(&self, slug: &str) {
        {
            let mut s = held(&self.shown);
            if let Some(c) = s.card.take_if(|c| c.who.slug == slug) {
                let _ = c.tx.send(Ev::Withdraw(c.id));
            } else {
                if s.slug != slug {
                    return;
                }
                let Some(a) = s.asked.take() else { return };
                if let Some(tx) = &s.tx {
                    let _ = tx.send(Ev::Withdraw(a.id));
                }
            }
        }
        (self.tell)(&self.state());
    }

    /// End the process, if one runs: the next sync starts a new one.
    pub fn stop(&self) {
        *held(&self.proc) = None;
        {
            let mut s = held(&self.shown);
            s.live = None;
            s.tx = None;
        }
        (self.tell)(&self.state());
    }

    /// Ask the person, once a run of the app, whether this session may write.
    /// Blocks until they answer, with the session itself free: reads go on
    /// behind the card. False when they say Not now (which rests it), when
    /// the card is taken back, or while it rests.
    pub fn permit(&self, who: &Who, text: &str, still: &dyn Fn() -> bool) -> bool {
        let _one = held(&self.asking);
        let (tx, rx) = channel();
        let n = self.made.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        let id = format!("card-{}-{n}", std::process::id());
        {
            let mut s = held(&self.shown);
            if s.approved || s.resting {
                return s.approved && !s.resting;
            }
            if !still() {
                return false;
            }
            s.card = Some(Card { id: id.clone(), who: who.clone(), text: text.into(), tx });
        }
        (self.tell)(&self.state());
        loop {
            match rx.recv_timeout(LOOK) {
                Ok(Ev::Answer(_, yes)) => return yes && still(),
                Err(RecvTimeoutError::Timeout) if still() => {}
                // Withdrawn, or no longer wanted: an answer that comes in
                // with it finds no card.
                _ => {
                    let mine = held(&self.shown).card.take_if(|c| c.id == id).is_some();
                    if mine {
                        (self.tell)(&self.state());
                    }
                    return false;
                }
            }
        }
    }

    /// Run a turn of listed calls. Writes need the person's approval first
    /// (`permit`). The calls are listed for the guard only while the turn
    /// runs, and each answer is the tool's own.
    pub fn send(&self, job: &Job) -> Sent {
        let none = |why: &str| Sent { got: job.calls.iter().map(|_| Got::NotSent(why.into())).collect(), error: Some(why.into()), cost: Some(0.0) };
        let writes = job.calls.iter().any(Call::writes);
        let mut slot = held(&self.proc);
        if writes && (!self.approved() || self.resting()) {
            return none("the person has not approved writing there");
        }
        if !(job.still)() {
            return none("it is no longer wanted");
        }
        let listed = match Listed::new(job.dir, job.calls) {
            Ok(l) => l,
            Err(e) => return none(&format!("the calls can't be listed: {e}")),
        };
        self.begin(job.who.clone());
        let mut cost = None;
        let mut got: Vec<Got> = job.calls.iter().map(|_| Got::NotSent("claude never made the call".into())).collect();
        let ran = self.ready(&mut slot).and_then(|_| {
            let p = slot.as_mut().expect("a ready session");
            let before = p.spent;
            let v = self.run(p, &calls_prompt(job.calls), job.limit, &mut Work::Calls(job, &mut got, &listed), &mut false)?;
            cost = v["total_cost_usd"].as_f64().map(|_| (p.spent - before).max(0.0));
            Ok(v)
        });
        self.end(&mut slot, ran.is_err());
        for (i, g) in got.iter_mut().enumerate() {
            // The guard's own mark is the last word on whether a write left:
            // one it refused did not, whatever its answer looks like.
            if job.calls[i].writes() && !listed.sent(i) {
                if let Got::Said { text, .. } = g {
                    *g = Got::NotSent(text.chars().take(200).collect());
                } else if *g == Got::NoAnswer {
                    *g = Got::NotSent("the guard never let it through".into());
                }
            }
        }
        let error = ran.and_then(|v| crate::voyage_comments::answer(&v.to_string())).err();
        Sent { got, error, cost }
    }

    fn begin(&self, who: Who) {
        {
            let mut s = held(&self.shown);
            s.slug = who.slug;
            s.title = who.title;
            s.url = who.url;
            s.rows = who.rows;
            s.running = true;
        }
        (self.tell)(&self.state());
    }

    /// Run one sync. Blocks until claude answers, however long the person
    /// takes. A process that is not there is started; one that dies or runs
    /// past the limit is dropped, and the next sync starts another.
    pub fn turn(&self, ask: &Ask) -> Turn {
        let mut slot = held(&self.proc);
        self.begin(Who { slug: ask.slug.into(), title: ask.title.into(), url: ask.url.into(), rows: ask.rows });
        let mut declined = false;
        let ran = self.ready(&mut slot).and_then(|_| self.run(slot.as_mut().expect("a ready session"), ask.prompt, ask.limit, &mut Work::Page(ask), &mut declined));
        self.end(&mut slot, ran.is_err());
        // A result that says it failed (a usage limit, say) is claude's own
        // answer: the process, and the approval with it, stays.
        Turn { answer: ran.and_then(|v| crate::voyage_comments::answer(&v.to_string())), declined }
    }

    /// Compact the context once it is past `at` tokens. Clearing or
    /// restarting would lose the approval; compacting keeps the process.
    pub fn tidy(&self, at: u64) {
        let mut slot = held(&self.proc);
        let Some(p) = slot.as_mut().filter(|p| p.tokens > at) else { return };
        // Measured again after the next sync, so one compaction is one.
        p.tokens = 0;
        let r = self.run(p, "/compact", COMPACT_LIMIT, &mut Work::Quiet, &mut false);
        self.end(&mut slot, r.is_err());
    }

    /// End the process once its context is past `at` tokens, for a session
    /// with no approval to lose: a new one costs less than a long one read
    /// again each turn.
    pub fn shed(&self, at: u64) {
        if held(&self.proc).as_ref().is_some_and(|p| p.tokens > at) {
            self.stop();
        }
    }

    /// Whether a process is up, so the next turn need not start one.
    pub fn live(&self) -> bool {
        held(&self.shown).live.is_some()
    }

    /// Settle after a turn. One that broke off with no result may have left
    /// claude at work on it, so its process goes too.
    fn end(&self, slot: &mut Option<Proc>, broke: bool) {
        if broke {
            *slot = None;
        }
        {
            let mut s = held(&self.shown);
            s.running = false;
            s.asked = None;
            if slot.is_none() {
                s.live = None;
                s.tx = None;
            }
        }
        (self.tell)(&self.state());
    }

    /// A live process in `slot`, its old lines dropped.
    fn ready(&self, slot: &mut Option<Proc>) -> Result<(), String> {
        if let Some(p) = slot.as_mut() {
            while p.rx.try_recv().is_ok() {}
            if matches!(p.child.try_wait(), Ok(None)) {
                return Ok(());
            }
        }
        *slot = None;
        let l = (self.start)()?;
        let mut cmd = Command::new(&l.bin);
        cmd.args(&l.args).current_dir(&l.cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        // The app may itself run under a Claude session or in a pane: the
        // session is neither's.
        for k in ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "SEAMUX_PANE_ID", "SEAMUX_WORKSPACE_ID"] {
            cmd.env_remove(k);
        }
        cmd.envs(l.env.iter().map(|(k, v)| (k, v)));
        let mut child = cmd.spawn().map_err(|e| format!("could not run claude: {e}"))?;
        let (stdin, out) = (child.stdin.take().ok_or("claude takes no input")?, child.stdout.take().ok_or("claude gave no output")?);
        let (tx, rx) = channel();
        let n = self.made.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        {
            let mut s = held(&self.shown);
            s.live = Some(n);
            s.tx = Some(tx.clone());
        }
        let shown = self.shown.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                let Ok(line) = line else { break };
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    if tx.send(Ev::Line(v)).is_err() {
                        return;
                    }
                }
            }
            // It ended, perhaps between syncs: this process is no longer live.
            {
                let mut s = held(&shown);
                if s.live == Some(n) {
                    s.live = None;
                }
            }
            let _ = tx.send(Ev::Eof);
        });
        *slot = Some(Proc { child, stdin, rx, tokens: 0, spent: 0.0 });
        Ok(())
    }

    /// Send `prompt` and read until its result line, with what the turn may
    /// do. An error is a turn with no result.
    fn run(&self, p: &mut Proc, prompt: &str, limit: Duration, work: &mut Work, declined: &mut bool) -> Result<Value, String> {
        send(&mut p.stdin, &json!({"type": "user", "message": {"role": "user", "content": prompt}}))?;
        let mut left = limit;
        // The request on the card: its id and input, sent back unchanged.
        let mut open: Option<(String, Value)> = None;
        // The listed call each tool use makes, by the use's id.
        let mut uses: std::collections::HashMap<String, usize> = Default::default();
        loop {
            // Claude Code asks once a tool, so later calls would go unasked.
            // Whether they are still wanted is looked at after every line and
            // each second between: with the list gone the guard stops them.
            let calls = if let Work::Calls(job, _, listed) = work {
                if !(job.still)() {
                    listed.close();
                    if job.quit {
                        return Err("it is no longer wanted".into());
                    }
                }
                true
            } else {
                false
            };
            let from = Instant::now();
            let ev = p.rx.recv_timeout(if open.is_some() { LOOK } else if calls { left.min(Duration::from_secs(1)) } else { left });
            if open.is_none() {
                left = left.saturating_sub(from.elapsed());
            }
            match ev {
                Err(RecvTimeoutError::Timeout) if open.is_some() => {
                    if !work.still() {
                        self.close_ask();
                        *declined = true;
                        let (id, _) = open.take().expect("an open ask");
                        send(&mut p.stdin, &deny(&id, GONE))?;
                    }
                }
                Err(RecvTimeoutError::Timeout) if !left.is_zero() => {}
                Err(RecvTimeoutError::Timeout) => return Err(format!("claude did not finish in {}s", limit.as_secs())),
                Err(RecvTimeoutError::Disconnected) | Ok(Ev::Eof) => return Err("claude stopped before it answered".into()),
                Ok(Ev::Answer(to, true)) => {
                    if let Some((id, input)) = open.take_if(|(id, _)| *id == to) {
                        send(&mut p.stdin, &respond(&id, json!({"behavior": "allow", "updatedInput": input})))?;
                    }
                }
                Ok(Ev::Answer(to, false) | Ev::Withdraw(to)) => {
                    if let Some((id, _)) = open.take_if(|(id, _)| *id == to) {
                        *declined = true;
                        send(&mut p.stdin, &deny(&id, "the person said not now: write nothing more, and answer with the error"))?;
                    }
                }
                Ok(Ev::Line(v)) => match v["type"].as_str().unwrap_or("") {
                    "system" if v["subtype"] == "init" => {
                        let all = v["mcp_servers"].as_array().into_iter().flatten().filter_map(|s| Some((s["name"].as_str()?.to_string(), s["status"].as_str()?.to_string())));
                        held(&self.shown).servers = Some(all.collect());
                    }
                    "assistant" => {
                        let u = &v["message"]["usage"];
                        let n: u64 = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].iter().filter_map(|k| u[*k].as_u64()).sum();
                        if !matches!(work, Work::Quiet) && n > 0 {
                            p.tokens = n;
                        }
                        if let Work::Calls(job, got, listed) = work {
                            for b in v["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "tool_use") {
                                // The first such call not made yet. One that never left may be
                                // made again (its tool was still loading, say), and so may a read.
                                let same = |i: &usize| b["name"].as_str() == Some(&job.calls[*i].tool) && b["input"] == job.calls[*i].input;
                                let all: Vec<usize> = (0..job.calls.len()).filter(same).collect();
                                let i = all.iter().copied().find(|i| !uses.values().any(|u| u == i)).or(all.first().copied().filter(|i| !job.calls[*i].writes() || !listed.sent(*i)));
                                if let (Some(i), Some(id)) = (i, b["id"].as_str()) {
                                    uses.insert(id.into(), i);
                                    (job.called)();
                                    got[i] = Got::NoAnswer;
                                }
                            }
                        }
                    }
                    "user" => {
                        if let Work::Calls(_, got, _) = work {
                            for b in v["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "tool_result") {
                                let Some(i) = b["tool_use_id"].as_str().and_then(|id| uses.get(id)) else { continue };
                                // One already refused here stays refused.
                                if got[*i] == Got::NoAnswer {
                                    got[*i] = Got::Said { text: said(&b["content"]), failed: b["is_error"] == Value::Bool(true) };
                                }
                            }
                        }
                    }
                    "control_request" => {
                        let id = v["request_id"].as_str().unwrap_or("").to_string();
                        let r = &v["request"];
                        if r["subtype"].as_str() != Some("can_use_tool") {
                            send(&mut p.stdin, &json!({"type": "control_response", "response": {"subtype": "error", "request_id": id, "error": "not supported here"}}))?;
                            continue;
                        }
                        let input = &r["input"];
                        if let Work::Calls(job, got, _) = work {
                            // The person answered on the app's own card. The
                            // rule saves the same ask for the tool's next
                            // call, which the guard holds to the list too.
                            let i = (0..job.calls.len()).find(|i| r["tool_name"].as_str() == Some(&job.calls[*i].tool) && *input == job.calls[*i].input);
                            let writes = i.is_some_and(|i| job.calls[i].writes());
                            let ok = i.is_some() && (job.still)() && (!writes || self.approved() && !self.resting());
                            let reply = if ok && !writes {
                                // The person's own settings ask for it; a read needs no more.
                                json!({"behavior": "allow", "updatedInput": input})
                            } else if ok {
                                json!({"behavior": "allow", "updatedInput": input, "updatedPermissions": [{"type": "addRules", "rules": [{"toolName": r["tool_name"]}], "behavior": "allow", "destination": "session"}]})
                            } else {
                                if let Some(i) = i {
                                    got[i] = Got::NotSent("it is no longer wanted".into());
                                }
                                json!({"behavior": "deny", "message": "this session makes only the calls listed for it, as the person allows: go on to the next"})
                            };
                            send(&mut p.stdin, &respond(&id, reply))?;
                            continue;
                        }
                        let ours = match work {
                            Work::Page(a) => r["tool_name"] == "ArtifactData" && input["url"].as_str() == Some(a.url) && WRITES.contains(&input["action"].as_str().unwrap_or("")),
                            _ => false,
                        };
                        if !ours || *declined || open.is_some() || id.is_empty() {
                            send(&mut p.stdin, &deny(&id, "this session only writes the page it is syncing, as the person allows"))?;
                            continue;
                        }
                        if !work.still() {
                            *declined = true;
                            send(&mut p.stdin, &deny(&id, GONE))?;
                            continue;
                        }
                        open = Some((id.clone(), input.clone()));
                        held(&self.shown).asked = Some(Asked { id, text: r["description"].as_str().unwrap_or("").chars().take(600).collect() });
                        (self.tell)(&self.state());
                    }
                    // Claude took its request back: the card goes.
                    "control_cancel_request" if open.as_ref().is_some_and(|(id, _)| v["request_id"].as_str() == Some(id)) => {
                        open = None;
                        self.close_ask();
                    }
                    "result" => {
                        p.spent = v["total_cost_usd"].as_f64().unwrap_or(p.spent);
                        return Ok(v);
                    }
                    _ => {}
                },
            }
        }
    }

    fn close_ask(&self) {
        held(&self.shown).asked = None;
        (self.tell)(&self.state());
    }
}

/// A tool result's text: a string, or its text blocks joined.
fn said(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        c => c.as_array().into_iter().flatten().filter_map(|b| b["text"].as_str()).collect(),
    }
}

fn send(stdin: &mut ChildStdin, v: &Value) -> Result<(), String> {
    stdin.write_all(format!("{v}\n").as_bytes()).and_then(|_| stdin.flush()).map_err(|_| "claude stopped before it answered".to_string())
}

fn respond(id: &str, response: Value) -> Value {
    json!({"type": "control_response", "response": {"subtype": "success", "request_id": id, "response": response}})
}

fn deny(id: &str, why: &str) -> Value {
    respond(id, json!({"behavior": "deny", "message": why}))
}
