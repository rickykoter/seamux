//! The whole app from the person's own phone, on the local network (plan
//! phone-access). A paired phone is as good as the keyboard, so everything
//! here is about who gets in:
//!
//! - It is off until the person turns it on, and then listens on 7443 with
//!   TLS (cert.rs, ADR 0166). While it is off nothing listens.
//! - A phone pairs only while the Mac's setup sheet is open, and only when
//!   the person presses Allow beside the code the phone shows (ADR 0167).
//!   It then holds a random token; phone.json (store.rs) holds the hash.
//! - Removing a phone closes its connections before it returns.
//! - setup.rs hands the certificate to a phone over plain HTTP on 7442,
//!   which has to happen before the phone can trust 7443. It too listens
//!   only while the sheet is open.
//!
//! `Phone` owns all of it. The app's commands (phone_app.rs) call it, and
//! server.rs answers phones from it. What a paired phone does once it is in
//! goes through ipc.rs (ADR 0168), and the pages it opens through pages.rs,
//! on 7444 (ADR 0165).

pub mod cert;
pub mod ipc;
pub mod pages;
pub mod server;
pub mod setup;
pub mod store;

use std::collections::HashMap;
use std::net::{IpAddr, Shutdown, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use crew_board::server::{ct_eq, token_urlsafe};
use rustls::ServerConfig;
use serde::Serialize;

use crate::share::invite::clean_name;
use crate::share::server::Assets;
use cert::{Authority, KeyBox, Names};
use ipc::{Host, Out, Wire};
use pages::PageHost;
use server::Listener;
use store::{Paired, Saved, Store};

/// The phone app's port.
pub const PORT: u16 = 7443;
/// The port of the pages the app frames.
pub const PAGES_PORT: u16 = 7444;
/// The plain-HTTP setup page's port.
pub const SETUP_PORT: u16 = 7442;
/// At most this many connections at once, and this many from one address, so
/// one device can't take every place.
pub const MAX_CONNS: usize = 96;
pub const MAX_CONNS_EACH: usize = 32;
/// At most this many phones waiting on the person at once.
pub const MAX_ASKS: usize = 4;
/// How often one address may ask to pair, per ASK_WINDOW.
pub const ASKS_PER_WINDOW: usize = 6;
const ASK_WINDOW: Duration = Duration::from_secs(60);
/// At most this many phones paired.
pub const MAX_PHONES: usize = 10;
/// How long the sheet stays open without the Mac's page renewing it: a page
/// that reloads or crashes with the sheet up must not leave pairing open.
pub const SETUP_LEASE: Duration = Duration::from_secs(180);
/// A connected phone is pinged this often.
const PING_EVERY: Duration = Duration::from_secs(30);
/// How often the watch looks at this Mac's names.
const NAMES_EVERY: Duration = Duration::from_secs(10);
/// "Last seen" is written at most this often.
const SEEN_EVERY: u64 = 600;

pub struct Options {
    pub store: Store,
    pub keys: Arc<dyn KeyBox>,
    /// This Mac's names, asked for again as the network changes.
    pub names: Arc<dyn Fn() -> Names + Send + Sync>,
    /// 0 picks a free port, for tests.
    pub port: u16,
    pub pages_port: u16,
    pub setup_port: u16,
    /// The built UI's files. None serves a placeholder at /.
    pub assets: Option<Assets>,
    /// How long a phone waits for the person's answer.
    pub ask_wait: Duration,
    /// How long a connection has to shake hands and send its request.
    pub hello_wait: Duration,
    /// Called (off every lock) when what `view()` returns may have changed.
    pub on_change: Arc<dyn Fn() + Send + Sync>,
    /// The peer's address and the one it reached, for a test to stand in for
    /// another network.
    pub ends: Arc<dyn Fn(&TcpStream) -> Option<(IpAddr, IpAddr)> + Send + Sync>,
    /// The app, which runs a paired phone's commands.
    pub host: Option<Arc<dyn Host>>,
    /// Where the framed pages come from. None serves none.
    pub pages: Option<Arc<dyn PageHost>>,
}

impl Options {
    pub fn new(store: Store, keys: Arc<dyn KeyBox>) -> Options {
        Options {
            store,
            keys,
            names: Arc::new(cert::names_now),
            port: PORT,
            pages_port: PAGES_PORT,
            setup_port: SETUP_PORT,
            assets: None,
            ask_wait: Duration::from_secs(120),
            hello_wait: Duration::from_secs(10),
            on_change: Arc::new(|| {}),
            ends: Arc::new(|s| Some((s.peer_addr().ok()?.ip(), s.local_addr().ok()?.ip()))),
            host: None,
            pages: None,
        }
    }
}

/// A phone waiting for the person, as the setup sheet shows it.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskView {
    pub id: u64,
    /// The same six digits the phone shows.
    pub code: String,
    pub name: String,
    pub address: String,
    pub waited_s: u64,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PhoneRow {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    pub seen_at: u64,
    pub online: bool,
}

/// An address to open on the phone, and its QR code: rows of 0 and 1.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Link {
    pub url: String,
    pub qr: Vec<String>,
}

/// Everything the setup sheet draws.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// The person's switch.
    pub on: bool,
    /// "off", "starting", "on", or "error" (on, but not running).
    pub status: String,
    pub message: String,
    /// Where a paired phone opens the app.
    pub url: String,
    /// The setup page by name, then by address for a phone that can't find
    /// the name. Empty while the sheet is closed.
    pub setup: Vec<Link>,
    /// The certificate's SHA-256, to hold against Android's settings.
    pub fingerprint: String,
    /// The Mac was renamed since the certificate was made (or it is about to
    /// end): phones reach it only by address until a new one is made. Or the
    /// saved one can't be read, and nothing runs until then.
    pub outdated: bool,
    pub asks: Vec<AskView>,
    pub phones: Vec<PhoneRow>,
}

#[derive(PartialEq)]
enum Answer {
    Waiting,
    Allowed,
    Denied,
}

struct Ask {
    id: u64,
    code: String,
    name: String,
    peer: IpAddr,
    at: Instant,
    /// What the phone that asked proves itself with when it comes back.
    ticket: String,
    answer: Answer,
}

/// What a waiting phone is told.
#[derive(Debug, PartialEq)]
pub(crate) enum Verdict {
    Waiting,
    Denied,
    Gone,
    /// The token, given out this once.
    Paired(String),
}

struct Conn {
    id: u64,
    peer: IpAddr,
    /// The paired phone it turned out to be, once its token was read.
    phone: String,
    sock: TcpStream,
    /// Set for a phone's live socket.
    out: Option<Arc<Wire>>,
}

struct Running {
    listener: Listener,
    pages: Listener,
    config: Arc<ServerConfig>,
    /// Wall-clock time: Instant stops while the Mac sleeps, and a
    /// certificate's days do not.
    signed: SystemTime,
    authority: Arc<Authority>,
}

#[derive(Default)]
struct State {
    /// What phone.json should say. Once the file has been read this is what
    /// counts, not the file: a removal that could not be written stands.
    saved: Saved,
    read: bool,
    names: Names,
    running: Option<Running>,
    starting: bool,
    message: String,
    /// Until when the setup sheet counts as open.
    setup_until: Option<Instant>,
    setup: Option<Listener>,
    asks: Vec<Ask>,
    tries: HashMap<IpAddr, Vec<Instant>>,
    conns: Vec<Conn>,
}

impl State {
    fn pairing(&self) -> bool {
        self.running.is_some() && self.setup_until.is_some_and(|t| Instant::now() < t)
    }

    fn looking(&self) -> bool {
        self.conns.iter().any(|c| c.out.as_ref().is_some_and(|l| l.looking()))
    }
}

pub(crate) struct Inner {
    pub(crate) opts: Options,
    st: Mutex<State>,
    /// Held through a start, a stop or a change of the setup page, so two
    /// never overlap. Taken before `st`, never after: a start waits on
    /// Keychain, and `view()` must not.
    life: Mutex<()>,
    next: AtomicU64,
    /// Whether some phone looked when the app was last told.
    looked: Mutex<bool>,
}

/// Phone access. Dropping it stops the server.
pub struct Phone {
    inner: Arc<Inner>,
}

impl Phone {
    pub fn new(opts: Options) -> Phone {
        let mut st = State::default();
        match opts.store.load() {
            Ok(s) => (st.saved, st.read) = (s, true),
            Err(e) => st.message = e,
        }
        Phone { inner: Arc::new(Inner { opts, st: Mutex::new(st), life: Mutex::new(()), next: AtomicU64::new(1), looked: Mutex::new(false) }) }
    }

    /// At launch: start the server if the person left phone access on.
    pub fn launch(&self) {
        if self.inner.lock().saved.on {
            self.inner.start();
        }
    }

    /// The person's switch. The choice is saved before anything listens; off
    /// stops everything even when it can't be saved.
    pub fn set_on(&self, on: bool) -> Result<(), String> {
        let i = &self.inner;
        if on {
            i.save_switch(true)?;
            i.start();
            return Ok(());
        }
        let saved = i.save_switch(false);
        i.lock().saved.on = false;
        i.stop();
        i.lock().message = saved.as_ref().err().cloned().unwrap_or_default();
        i.changed();
        saved
    }

    /// The Mac's setup sheet opened, or is still open (call it again within
    /// SETUP_LEASE), or closed.
    pub fn setup(&self, open: bool) {
        let i = &self.inner;
        if !open {
            i.close_setup();
            return i.changed();
        }
        i.look_at_names();
        let life = i.life.lock().unwrap();
        let need = {
            let mut st = i.lock();
            if st.running.is_none() {
                return;
            }
            st.setup_until = Some(Instant::now() + SETUP_LEASE);
            st.setup.is_none()
        };
        if need {
            let me = i.clone();
            let made = Listener::open("phone-setup", i.opts.setup_port, Arc::new(move |s| setup::accept(&me, s)));
            let mut st = i.lock();
            match made {
                Ok(l) => {
                    st.setup = Some(l);
                    st.message.clear();
                }
                Err(e) => st.message = e,
            }
        }
        drop(life);
        i.changed();
    }

    /// The person's answer to waiting phone `id`.
    pub fn answer(&self, id: u64, allow: bool) -> Result<(), String> {
        {
            let mut st = self.inner.lock();
            if !st.pairing() {
                return Err("Pairing is closed. Open the phone sheet and ask again from the phone.".into());
            }
            // Those allowed and not yet collected count too.
            let full = st.saved.phones.len() + st.asks.iter().filter(|a| a.answer == Answer::Allowed).count() >= MAX_PHONES;
            let a = st.asks.iter_mut().find(|a| a.id == id && a.answer == Answer::Waiting).ok_or("That phone is no longer waiting.")?;
            if allow && full {
                return Err(format!("{MAX_PHONES} phones are paired already. Remove one first."));
            }
            a.answer = if allow { Answer::Allowed } else { Answer::Denied };
            // The phone has as long again to come for it.
            a.at = Instant::now();
        }
        self.inner.changed();
        Ok(())
    }

    /// Unpair a phone and close its connections. It is out even when the file
    /// can't be written, and the error says it would be back after a restart.
    pub fn remove(&self, id: &str) -> Result<(), String> {
        self.inner.remove(id, None)
    }

    /// Replace the certificate authority. Every phone installs the new one.
    pub fn new_certificate(&self) -> Result<(), String> {
        let i = &self.inner;
        let made = {
            let _life = i.life.lock().unwrap();
            Authority::make(&*i.opts.keys, &(i.opts.names)())
        };
        made?;
        i.stop();
        if i.lock().saved.on {
            i.start();
        }
        Ok(())
    }

    /// Stop the server; the switch stays as it is.
    pub fn stop(&self) {
        self.inner.stop();
    }

    /// Stop for quitting. A start under way may be waiting on Keychain's
    /// password dialog, and nothing listens yet: quitting does not wait on it.
    pub fn quit(&self) {
        if let Ok(life) = self.inner.life.try_lock() {
            self.inner.stop_held(&life);
        }
    }

    pub fn view(&self) -> View {
        self.inner.view()
    }

    /// Tell every connected phone of an event. `payload` is JSON.
    pub fn tell(&self, event: &str, payload: &str) {
        let links: Vec<_> = self.inner.lock().conns.iter().filter_map(|c| c.out.clone()).collect();
        for l in links {
            l.tell(event, payload);
        }
    }

    /// Whether some phone has regatta on its screen.
    pub fn looking(&self) -> bool {
        self.inner.lock().looking()
    }

    /// The ports in use: the app's and the setup page's.
    pub fn ports(&self) -> (Option<u16>, Option<u16>) {
        let st = self.inner.lock();
        (st.running.as_ref().map(|r| r.listener.port()), st.setup.as_ref().map(Listener::port))
    }

    /// The port of the framed pages, or 0 while it is closed.
    pub fn pages_port(&self) -> u16 {
        self.inner.pages_port()
    }
}

impl Drop for Phone {
    fn drop(&mut self) {
        self.inner.stop();
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.st.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Take a phone off the list and end its connections, but for `asked`,
    /// which still carries the answer.
    fn remove(&self, id: &str, asked: Option<u64>) -> Result<(), String> {
        let saved = {
            let mut st = self.lock();
            st.saved.phones.retain(|p| p.id != id);
            for c in st.conns.iter().filter(|c| c.phone == id && Some(c.id) != asked) {
                let _ = c.sock.shutdown(Shutdown::Both);
            }
            self.opts.store.save(&st.saved)
        };
        self.changed();
        saved.map_err(|e| format!("The phone is out until regatta restarts, but not for good: {e}"))
    }

    fn changed(&self) {
        (self.opts.on_change)();
    }

    /// Save the switch, on disk first and then in memory. A file that could
    /// not be read at launch is read now: it is not written over while it
    /// can't be, and once the person mends it its phones are kept.
    fn save_switch(&self, on: bool) -> Result<(), String> {
        let mut st = self.lock();
        if !st.read {
            (st.saved, st.read) = (self.opts.store.load()?, true);
        }
        let next = Saved { on, ..st.saved.clone() };
        self.opts.store.save(&next)?;
        st.saved = next;
        Ok(())
    }

    fn start(self: &Arc<Self>) {
        {
            let _life = self.life.lock().unwrap();
            {
                let mut st = self.lock();
                if st.running.is_some() || !st.saved.on {
                    return;
                }
                st.starting = true;
                st.message.clear();
            }
            self.changed();
            let names = (self.opts.names)();
            let made = self.bring_up(&names);
            let mut st = self.lock();
            st.starting = false;
            st.names = names;
            match made {
                Ok(r) => {
                    st.running = Some(r);
                    let me = self.clone();
                    let _ = std::thread::Builder::new().name("phone-watch".into()).spawn(move || me.watch());
                }
                Err(e) => st.message = e,
            }
        }
        self.changed();
    }

    fn bring_up(self: &Arc<Self>, names: &Names) -> Result<Running, String> {
        let authority = Arc::new(Authority::load_or_make(&*self.opts.keys, names)?);
        let config = authority.server_config(names)?;
        let me = self.clone();
        let listener = Listener::open("phone-server", self.opts.port, Arc::new(move |s| server::accept(&me, s, server::MAX_BODY, server::answer)))?;
        let me = self.clone();
        let pages = match Listener::open("phone-pages", self.opts.pages_port, Arc::new(move |s| server::accept(&me, s, pages::MAX_BODY, pages::answer))) {
            Ok(l) => l,
            Err(e) => {
                listener.close();
                return Err(e);
            }
        };
        Ok(Running { listener, pages, config, signed: SystemTime::now(), authority })
    }

    fn stop(&self) {
        self.stop_held(&self.life.lock().unwrap());
    }

    fn stop_held(&self, life: &MutexGuard<'_, ()>) {
        self.close_setup_held(life);
        let r = {
            let mut st = self.lock();
            st.asks.clear();
            st.running.take()
        };
        // Closed off the lock: it waits for the accept loop, which takes it.
        // After that no new connection can be added, so this ends them all.
        if let Some(r) = r {
            r.listener.close();
            r.pages.close();
        }
        for c in &self.lock().conns {
            let _ = c.sock.shutdown(Shutdown::Both);
        }
    }

    /// No more pairing. A phone already allowed may still collect its token.
    fn close_setup(&self) {
        self.close_setup_held(&self.life.lock().unwrap());
    }

    fn close_setup_held(&self, _life: &MutexGuard<'_, ()>) {
        let l = {
            let mut st = self.lock();
            st.setup_until = None;
            st.asks.retain(|a| a.answer == Answer::Allowed);
            st.setup.take()
        };
        if let Some(l) = l {
            l.close();
        }
    }

    /// Runs while the server does: this Mac's names, the certificate's age,
    /// the sheet's lease, phones nobody answered, and pings.
    fn watch(self: Arc<Self>) {
        crew_core::macos::set_utility_qos();
        let (mut looked, mut pinged) = (Instant::now(), Instant::now());
        // The run this watch belongs to: a later start has a watch of its own.
        let mine = self.lock().running.as_ref().map(|r| r.listener.id());
        loop {
            let busy = self.lock().setup_until.is_some();
            std::thread::sleep(if busy { Duration::from_millis(500) } else { NAMES_EVERY });
            let (lease_over, lapsed) = {
                let mut st = self.lock();
                if st.running.as_ref().map(|r| r.listener.id()) != mine {
                    return;
                }
                let before = st.asks.len();
                let wait = self.opts.ask_wait;
                st.asks.retain(|a| a.at.elapsed() < wait);
                st.tries.retain(|_, t| t.iter().any(|t| t.elapsed() < ASK_WINDOW));
                if pinged.elapsed() >= PING_EVERY {
                    pinged = Instant::now();
                    for c in &st.conns {
                        if let Some(o) = &c.out {
                            o.send(Out::Ping);
                        }
                    }
                }
                (st.setup_until.is_some_and(|t| Instant::now() >= t), before != st.asks.len())
            };
            if lease_over {
                self.close_setup();
            }
            if lease_over || lapsed {
                self.changed();
            }
            if looked.elapsed() >= NAMES_EVERY {
                looked = Instant::now();
                self.look_at_names();
            }
        }
    }

    /// Sign a new server certificate when this Mac's name or addresses
    /// changed, or the current one is old.
    fn look_at_names(&self) {
        let names = (self.opts.names)();
        let authority = {
            let st = self.lock();
            let Some(r) = &st.running else { return };
            if st.names == names && !cert::due(r.signed, SystemTime::now()) {
                return;
            }
            r.authority.clone()
        };
        let made = authority.server_config(&names);
        {
            let mut st = self.lock();
            match (made, st.running.as_mut()) {
                (Ok(c), Some(r)) => {
                    r.config = c;
                    r.signed = SystemTime::now();
                    st.names = names;
                }
                (Err(e), _) => st.message = e,
                _ => {}
            }
        }
        self.changed();
    }

    fn view(&self) -> View {
        let st = self.lock();
        let r = st.running.as_ref();
        let status = match (st.starting, r, st.message.is_empty()) {
            (true, ..) => "starting",
            (_, Some(_), _) => "on",
            (_, None, false) => "error",
            _ => "off",
        };
        let fits = r.is_none_or(|r| r.authority.fits(&st.names));
        // The name first, unless the certificate no longer covers it.
        let named = r.is_some_and(|r| r.authority.name == st.names.local);
        let hosts: Vec<String> = named.then(|| st.names.local.clone()).into_iter().chain(st.names.addrs.iter().map(|a| a.to_string())).collect();
        View {
            on: st.saved.on,
            status: status.into(),
            message: st.message.clone(),
            url: r.zip(hosts.first()).map(|(r, h)| format!("https://{h}:{}/", r.listener.port())).unwrap_or_default(),
            setup: st.setup.as_ref().map(|l| hosts.iter().take(2).map(|h| link(&format!("http://{h}:{}/", l.port()))).collect()).unwrap_or_default(),
            fingerprint: r.map(|r| r.authority.fingerprint()).unwrap_or_default(),
            outdated: !fits || st.message == cert::UNREADABLE,
            asks: st
                .asks
                .iter()
                .filter(|a| a.answer == Answer::Waiting)
                .map(|a| AskView { id: a.id, code: a.code.clone(), name: a.name.clone(), address: a.peer.to_string(), waited_s: a.at.elapsed().as_secs() })
                .collect(),
            phones: st
                .saved
                .phones
                .iter()
                .map(|p| PhoneRow { id: p.id.clone(), name: p.name.clone(), paired_at: p.paired_at, seen_at: p.seen_at, online: st.conns.iter().any(|c| c.out.is_some() && c.phone == p.id) })
                .collect(),
        }
    }

    fn tell_looked(&self) {
        // Held through the telling: two phones' threads never tell it out of order.
        let mut told = self.looked.lock().unwrap_or_else(|p| p.into_inner());
        let on = self.lock().looking();
        if *told != on {
            *told = on;
            if let Some(h) = &self.opts.host {
                h.looks(on);
            }
        }
    }

    // ---- what server.rs and setup.rs ask ----

    /// Take a new connection in, or None to drop it unanswered: a peer that
    /// is not on this Mac's local network, or one too many.
    pub(crate) fn admit(self: &Arc<Self>, sock: &TcpStream) -> Option<Place> {
        let (peer, local) = (self.opts.ends)(sock)?;
        let mut st = self.lock();
        if !on_lan(peer, local, &st.names) || st.conns.len() >= MAX_CONNS || st.conns.iter().filter(|c| c.peer == peer).count() >= MAX_CONNS_EACH {
            return None;
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        st.conns.push(Conn { id, peer, phone: String::new(), sock: sock.try_clone().ok()?, out: None });
        Some(Place { inner: self.clone(), id, peer })
    }

    pub(crate) fn config(&self) -> Option<Arc<ServerConfig>> {
        self.lock().running.as_ref().map(|r| r.config.clone())
    }

    /// The Host header names this Mac at `port`.
    pub(crate) fn own_host(&self, host: &str, port: u16) -> bool {
        let Some((name, p)) = host.rsplit_once(':') else { return false };
        let st = self.lock();
        p == port.to_string() && ((!st.names.local.is_empty() && name.eq_ignore_ascii_case(&st.names.local)) || st.names.addrs.iter().any(|a| a.to_string() == name))
    }

    pub(crate) fn port(&self) -> u16 {
        self.lock().running.as_ref().map(|r| r.listener.port()).unwrap_or_default()
    }

    pub(crate) fn pages_port(&self) -> u16 {
        self.lock().running.as_ref().map(|r| r.pages.port()).unwrap_or_default()
    }

    pub(crate) fn setup_port(&self) -> u16 {
        self.lock().setup.as_ref().map(Listener::port).unwrap_or_default()
    }

    pub(crate) fn authority(&self) -> Option<Arc<Authority>> {
        self.lock().running.as_ref().map(|r| r.authority.clone())
    }

    pub(crate) fn pairing(&self) -> bool {
        self.lock().pairing()
    }

    /// A phone asks to pair: the code to show, and its ticket.
    pub(crate) fn ask(&self, name: &str, peer: IpAddr) -> Result<(String, String), &'static str> {
        let out = {
            let mut st = self.lock();
            if !st.pairing() {
                return Err("closed");
            }
            let tries = st.tries.entry(peer).or_default();
            tries.retain(|t| t.elapsed() < ASK_WINDOW);
            if tries.len() >= ASKS_PER_WINDOW {
                return Err("slow");
            }
            tries.push(Instant::now());
            // One waiting ask for each address: a reloaded page starts over.
            st.asks.retain(|a| a.peer != peer || a.answer != Answer::Waiting);
            if st.asks.len() >= MAX_ASKS {
                return Err("busy");
            }
            let code = loop {
                // SAFETY: takes no pointers and cannot fail.
                let c = format!("{:06}", unsafe { libc::arc4random_uniform(1_000_000) });
                if st.asks.iter().all(|a| a.code != c) {
                    break c;
                }
            };
            let ticket = token_urlsafe(32);
            let name = match clean_name(name) {
                n if n == "Guest" => "Phone".into(),
                n => n,
            };
            let id = self.next.fetch_add(1, Ordering::Relaxed);
            st.asks.push(Ask { id, code: code.clone(), name, peer, at: Instant::now(), ticket: ticket.clone(), answer: Answer::Waiting });
            (code, ticket)
        };
        self.changed();
        Ok(out)
    }

    /// How a phone's ask stands. An allowed one is paired here, when the
    /// phone comes for its token, so a phone that left is never on the list.
    pub(crate) fn verdict(&self, ticket: &str) -> Result<Verdict, String> {
        let token = {
            let mut st = self.lock();
            let Some(n) = st.asks.iter().position(|a| ct_eq(&a.ticket, ticket)) else { return Ok(Verdict::Gone) };
            match st.asks[n].answer {
                Answer::Waiting => return Ok(Verdict::Waiting),
                Answer::Denied => {
                    st.asks.remove(n);
                    return Ok(Verdict::Denied);
                }
                Answer::Allowed => {}
            }
            let name = st.asks.remove(n).name;
            let token = token_urlsafe(32);
            let now = now_s();
            let mut next = st.saved.clone();
            next.phones.push(Paired { id: token_urlsafe(9), name, hash: store::hash(&token), paired_at: now, seen_at: now });
            self.opts.store.save(&next)?;
            st.saved = next;
            token
        };
        self.changed();
        Ok(Verdict::Paired(token))
    }
}

/// A connection's place among the open ones, given up when dropped.
pub(crate) struct Place {
    inner: Arc<Inner>,
    id: u64,
    pub(crate) peer: IpAddr,
}

impl Place {
    /// The paired phone holding `token`. From here removing it ends this
    /// connection: both happen under one lock, so none slips between.
    pub(crate) fn identify(&self, token: &str) -> Option<Paired> {
        let mut st = self.inner.lock();
        let phone = st.saved.phone_of(token)?.clone();
        st.conns.iter_mut().find(|c| c.id == self.id)?.phone = phone.id.clone();
        let now = now_s();
        if now.saturating_sub(phone.seen_at) >= SEEN_EVERY {
            if let Some(p) = st.saved.phones.iter_mut().find(|p| p.id == phone.id) {
                p.seen_at = now;
            }
            // Only "last seen": a failed write is no reason to turn it away.
            let _ = self.inner.opts.store.save(&st.saved);
        }
        Some(phone)
    }

    /// The phone on this connection unpairs itself.
    pub(crate) fn leave(&self, phone: &str) -> Result<(), String> {
        self.inner.remove(phone, Some(self.id))
    }

    /// What is sent on this connection once it is the phone's live socket.
    pub(crate) fn link(&self) -> Arc<Wire> {
        Wire::new(self.id)
    }

    /// This connection is the phone's live socket, until what this returns
    /// is dropped: then what it attached in the app ends too.
    pub(crate) fn live(&self, link: &Arc<Wire>) -> Live {
        if let Some(c) = self.inner.lock().conns.iter_mut().find(|c| c.id == self.id) {
            c.out = Some(link.clone());
        }
        self.looked();
        self.inner.changed();
        Live { inner: self.inner.clone(), link: link.clone() }
    }

    /// The phone on this connection may still use the app.
    pub(crate) fn paired(&self) -> bool {
        let st = self.inner.lock();
        st.running.is_some() && st.conns.iter().any(|c| c.id == self.id && st.saved.phones.iter().any(|p| p.id == c.phone))
    }

    pub(crate) fn host(&self) -> Option<&Arc<dyn Host>> {
        self.inner.opts.host.as_ref()
    }

    /// Tell the app when a first phone looks, or the last one stops.
    pub(crate) fn looked(&self) {
        self.inner.tell_looked();
    }
}

/// A live socket, until dropped.
pub(crate) struct Live {
    inner: Arc<Inner>,
    link: Arc<Wire>,
}

impl Drop for Live {
    fn drop(&mut self) {
        self.link.close();
        if let Some(h) = &self.inner.opts.host {
            h.gone(self.link.id);
        }
        // Its place is given up a moment after this; it looks no more now.
        if let Some(c) = self.inner.lock().conns.iter_mut().find(|c| c.id == self.link.id) {
            c.out = None;
        }
        self.inner.tell_looked();
        self.inner.changed();
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.inner.lock().conns.retain(|c| c.id != self.id);
    }
}

fn now_s() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs()
}

/// A peer on this Mac's own network: a private address that reached one of
/// this Mac's local network addresses (a VPN's is not among them), or this
/// Mac itself.
fn on_lan(peer: IpAddr, local: IpAddr, names: &Names) -> bool {
    match (peer, local) {
        (IpAddr::V4(p), IpAddr::V4(l)) => p.is_loopback() || (p.is_private() && names.addrs.contains(&l)),
        _ => false,
    }
}

/// `url` with its QR code.
fn link(url: &str) -> Link {
    let qr = qrcode::QrCode::new(url).map(|c| {
        let w = c.width();
        c.to_colors().chunks(w).map(|r| r.iter().map(|c| c.select('1', '0')).collect()).collect()
    });
    Link { url: url.into(), qr: qr.unwrap_or_default() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_local_network_is_let_in() {
        let names = Names { local: "studio.local".into(), addrs: vec![[192, 168, 1, 20].into()] };
        let ok = |p: &str, l: &str| on_lan(p.parse().unwrap(), l.parse().unwrap(), &names);
        assert!(ok("192.168.1.7", "192.168.1.20"));
        assert!(ok("10.0.0.7", "192.168.1.20"));
        assert!(ok("127.0.0.1", "127.0.0.1"));
        assert!(!ok("8.8.8.8", "192.168.1.20"));
        assert!(!ok("100.64.0.2", "192.168.1.20"));
        assert!(!ok("172.32.0.1", "192.168.1.20"));
        // Over a VPN: a private peer, but not on an address of this network.
        assert!(!ok("10.8.0.7", "10.8.0.2"));
        assert!(!ok("fe80::1", "fe80::2"));
    }

    #[test]
    fn a_link_carries_a_square_code() {
        let l = link("http://studio.local:7442/");
        assert!(l.qr.len() >= 21 && l.qr.iter().all(|r| r.len() == l.qr.len()));
        assert!(l.qr[0].starts_with("1111111"));
    }
}
