//! Hear of a change instead of looking for one. A caller names what it reads
//! under keys of its own (folders, files, a moment, a process) and blocks on
//! one channel; each Wake says which keys may have changed.
//!
//! What can be missed, and what bounds it:
//! - FSEvents can drop events. It says so, and that wakes everything (Dropped).
//! - One lost without a word, and an in-place write to a file some process
//!   keeps open (FSEvents may tell it only at the close): the sweep wakes
//!   everything every SWEEP. `file` watches one such file directly.
//! - Timers stand still while the machine sleeps. The first wake after it sees
//!   the clock jump and wakes everything (Slept); with nothing else going on
//!   that is the sweep, so a caller that hears of the wake itself (the app
//!   does, from macOS) should `ask`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use notify::{EventKindMask, PathOp, RecursiveMode, WatchPathConfig, Watcher as _};

/// How often everything is read again whatever was heard.
pub const SWEEP: Duration = Duration::from_secs(300);
/// How long a burst of changes is gathered into one wake, from its first.
pub const BURST: Duration = Duration::from_millis(50);
/// A wall clock this far from where the timers put it has slept (or was set).
const JUMP: Duration = Duration::from_secs(5);

/// Why everything should be read again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Full {
    /// SWEEP went by since the last one.
    Sweep,
    /// The system dropped events, or the watcher failed.
    Dropped,
    /// The machine slept.
    Slept,
    /// Somebody asked (`Watch::ask`).
    Asked,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Wake {
    /// The keys that may have changed. With `full`, every key has.
    pub keys: BTreeSet<String>,
    pub full: Option<Full>,
    /// The keys with a folder the system would not watch: a change there is
    /// not heard until a later try takes (each full wake makes one).
    pub deaf: BTreeSet<String>,
}

/// The names that count in a folder.
pub type Keep = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// A folder to hear of: the files in it whose names pass `keep`. It need not
/// exist yet.
#[derive(Clone)]
pub struct Folder {
    pub dir: PathBuf,
    pub keep: Keep,
    /// Files in the folders under it too.
    pub deep: bool,
    /// A file or folder in it that does not count, nor anything under it.
    but: Option<&'static str>,
}

impl Folder {
    pub fn new(dir: impl Into<PathBuf>, keep: impl Fn(&str) -> bool + Send + Sync + 'static) -> Folder {
        Folder { dir: dir.into(), keep: Arc::new(keep), deep: false, but: None }
    }

    pub fn deep(self) -> Folder {
        Folder { deep: true, ..self }
    }

    pub fn but(self, name: &'static str) -> Folder {
        Folder { but: Some(name), ..self }
    }

    /// Whether a change at `path` is one of this folder's.
    fn hears(&self, path: &Path) -> bool {
        let inside = under(path, &self.dir) && (self.deep || path.parent() == Some(&self.dir)) && path != self.dir;
        let left_out = || self.but.is_some_and(|b| under(path, &self.dir.join(b)));
        inside && !left_out() && path.file_name().is_some_and(|n| (self.keep)(&n.to_string_lossy()))
    }
}

/// Whether `path` is `dir` or in it: Path::starts_with, by bytes. A build
/// writes thousands of files, and each is held against every folder.
fn under(path: &Path, dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let (p, d) = (path.as_os_str().as_bytes(), dir.as_os_str().as_bytes());
    p.strip_prefix(d).is_some_and(|rest| rest.is_empty() || rest[0] == b'/' || d.ends_with(b"/"))
}

enum Msg {
    Heard(notify::Result<notify::Event>),
    Folders(Vec<(String, Vec<Folder>)>),
    At(String, Option<SystemTime>),
    Now(String),
    /// The kqueue thread ended: nothing more comes of exits and files.
    Failed,
    Ask,
    Stop,
}

// ---------------------------------------------------------------- the clock

/// When to wake and with what, with no clock or file of its own.
struct Core {
    keys: BTreeSet<String>,
    full: Option<Full>,
    /// When the burst being gathered goes out.
    due: Option<Instant>,
    burst: Duration,
    sweep: Instant,
    every: Duration,
    at: BTreeMap<String, SystemTime>,
    /// The two clocks as last read together.
    last: (Instant, SystemTime),
}

impl Core {
    #[cfg(test)]
    fn new(now: (Instant, SystemTime), every: Duration) -> Core {
        Core::new_with_burst(now, every, BURST)
    }

    fn new_with_burst(now: (Instant, SystemTime), every: Duration, burst: Duration) -> Core {
        Core { keys: BTreeSet::new(), full: None, due: None, burst, sweep: now.0 + every, every, at: BTreeMap::new(), last: now }
    }

    fn mark(&mut self, now: Instant, key: &str) {
        self.keys.insert(key.to_string());
        self.due.get_or_insert(now + self.burst);
    }

    fn mark_full(&mut self, now: Instant, why: Full) {
        self.full.get_or_insert(why);
        self.due.get_or_insert(now + self.burst);
    }

    /// How long until something is due.
    fn wait(&self, now: (Instant, SystemTime)) -> Duration {
        let mut d = self.sweep.saturating_duration_since(now.0);
        if let Some(due) = self.due {
            d = d.min(due.saturating_duration_since(now.0));
        }
        for t in self.at.values() {
            d = d.min(t.duration_since(now.1).unwrap_or_default());
        }
        d
    }

    /// What is due at `now`, if anything is.
    fn take(&mut self, now: (Instant, SystemTime)) -> Option<Wake> {
        let ran = now.0.saturating_duration_since(self.last.0);
        // Forward or back: a deadline may have passed, or moved away.
        let jumped = match now.1.duration_since(self.last.1) {
            Ok(wall) => wall.abs_diff(ran) > JUMP,
            Err(back) => back.duration() > JUMP,
        };
        self.last = now;
        if jumped {
            self.mark_full(now.0, Full::Slept);
        }
        if now.0 >= self.sweep {
            self.mark_full(now.0, Full::Sweep);
            self.due = Some(now.0);
        }
        let passed: Vec<String> = self.at.iter().filter(|(_, t)| **t <= now.1).map(|(k, _)| k.clone()).collect();
        for k in passed {
            self.at.remove(&k);
            self.mark(now.0, &k);
            self.due = Some(now.0);
        }
        if self.due.is_none_or(|d| now.0 < d) {
            return None;
        }
        self.due = None;
        let w = Wake { keys: std::mem::take(&mut self.keys), full: self.full.take(), deaf: BTreeSet::new() };
        // Any full read puts the next sweep a whole period off.
        if w.full.is_some() {
            self.sweep = now.0 + self.every;
        }
        Some(w)
    }
}

// --------------------------------------------------------------- the folders

/// What to watch so that `dir` is heard of: itself, or while it does not
/// exist the nearest folder above it that does.
fn anchor(dir: &Path) -> Option<PathBuf> {
    dir.ancestors().find(|p| p.is_dir()).map(Path::to_path_buf)
}

struct Files {
    watcher: notify::RecommendedWatcher,
    want: BTreeMap<String, Vec<Folder>>,
    /// What is watched now, and whether the folders under it are too.
    on: BTreeMap<PathBuf, bool>,
    /// Each wanted folder as last seen on disk.
    known: BTreeMap<PathBuf, Option<Id>>,
    /// What the last settle could not watch.
    failed: BTreeSet<PathBuf>,
}

/// Which folder is at a path: its device and inode.
type Id = (u64, u64);

fn id(dir: &Path) -> Option<Id> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(dir).ok().filter(|m| m.is_dir()).map(|m| (m.dev(), m.ino()))
}

impl Files {
    /// The keys of the folders that came, went or were replaced since last
    /// looked at. Asked of the disk: FSEvents gives a folder's flags added up,
    /// so a chmod of one made a moment ago still says it was made.
    fn turned(&mut self) -> BTreeSet<String> {
        let mut keys = BTreeSet::new();
        let mut now = BTreeMap::new();
        for (key, folders) in &self.want {
            for f in folders {
                let is = *now.entry(f.dir.clone()).or_insert_with(|| id(&f.dir));
                if self.known.get(&f.dir).is_some_and(|was| *was != is) {
                    keys.insert(key.clone());
                    // Another folder at the same path: watched afresh.
                    self.on.remove(&f.dir);
                }
            }
        }
        self.known = now;
        keys
    }

    /// Watch what `want` needs now, looking again after each change: a folder
    /// made after the look and before the watch on its parent told nobody.
    fn settle(&mut self) -> Result<BTreeSet<String>, String> {
        let mut moved = BTreeSet::new();
        // Bounded: one that cannot be watched is asked for every time.
        for _ in 0..4 {
            let before = self.on.clone();
            moved.extend(self.settle_once()?);
            if self.on == before {
                break;
            }
        }
        Ok(moved)
    }

    /// The keys of the folders that are newly watched, or could not be: their
    /// callers should look.
    fn settle_once(&mut self) -> Result<BTreeSet<String>, String> {
        let mut need: BTreeMap<PathBuf, bool> = BTreeMap::new();
        let mut keys: BTreeMap<PathBuf, BTreeSet<String>> = BTreeMap::new();
        for (key, folders) in &self.want {
            for f in folders {
                let Some(a) = anchor(&f.dir) else { continue };
                // Watching a parent deep to hear of a folder not made yet
                // would hear everything under it.
                *need.entry(a.clone()).or_default() |= f.deep && a == f.dir;
                keys.entry(a).or_default().insert(key.clone());
            }
        }
        let gone: Vec<PathBuf> = self.on.keys().filter(|p| !need.contains_key(*p)).cloned().collect();
        let new: Vec<(PathBuf, bool)> = need.into_iter().filter(|(p, deep)| self.on.get(p) != Some(deep)).collect();
        // Until the batch below says otherwise.
        self.failed = new.iter().map(|(p, _)| p.clone()).collect();
        if gone.is_empty() && new.is_empty() {
            return Ok(BTreeSet::new());
        }
        let mut moved = BTreeSet::new();
        let mut failed = BTreeSet::new();
        for p in gone {
            self.on.remove(&p);
            // A folder that went is no longer watched; unwatching it may fail.
            let _ = self.watcher.unwatch(&p);
        }
        let mut ops: Vec<PathOp> = new
            .iter()
            .map(|(p, deep)| PathOp::Watch(p.clone(), WatchPathConfig::new(if *deep { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive })))
            .collect();
        // One batch is one rebuild of the stream. One that fails is set aside
        // and the rest go on.
        while !ops.is_empty() {
            match self.watcher.update_paths(std::mem::take(&mut ops)) {
                Ok(()) => {}
                Err(e) => {
                    if let Some(PathOp::Watch(p, _)) = &e.origin {
                        failed.insert(p.clone());
                    }
                    ops = e.remaining;
                    if e.origin.is_none() {
                        return Err(e.source.to_string());
                    }
                }
            }
        }
        for (p, deep) in new {
            moved.extend(keys.get(&p).into_iter().flatten().cloned());
            // Not recorded as on, so the next settle tries it again.
            if !failed.contains(&p) {
                self.on.insert(p, deep);
            }
        }
        self.failed = failed;
        Ok(moved)
    }

    /// The keys with a folder that could not be watched.
    fn deaf(&self) -> BTreeSet<String> {
        if self.failed.is_empty() {
            return BTreeSet::new();
        }
        let lost = |f: &Folder| anchor(&f.dir).is_some_and(|a| self.failed.contains(&a));
        self.want.iter().filter(|(_, folders)| folders.iter().any(lost)).map(|(k, _)| k.clone()).collect()
    }

    /// The keys a change at `path` is for, and whether it is at a wanted
    /// folder, or one above it: `turned` says what that came to.
    fn heard(&self, path: &Path) -> (BTreeSet<String>, bool) {
        let mut keys = BTreeSet::new();
        let mut moved = false;
        for (key, folders) in &self.want {
            for f in folders {
                if f.hears(path) {
                    keys.insert(key.clone());
                }
                moved |= under(&f.dir, path);
            }
        }
        (keys, moved)
    }
}

// --------------------------------------------------------------- the watcher

/// A running watcher. Cloned handles drive the same one; it ends when the
/// last is dropped or its receiver is.
#[derive(Clone)]
pub struct Watch {
    tx: Sender<Msg>,
    kq: Arc<kq::Queue>,
    _stop: Arc<Stop>,
}

struct Stop(Sender<Msg>);
impl Drop for Stop {
    fn drop(&mut self) {
        let _ = self.0.send(Msg::Stop);
    }
}

/// Let this process have `n` files open, if it may not already; false when it
/// cannot. An app opened from the Finder gets 256, and macOS opens several for
/// each folder watched: past the limit notify refuses folders for every
/// watcher in the process (it shares limit/12 among them), or crashes.
pub fn allow_files(n: u64) -> bool {
    let mut l = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: both calls only read or fill `l`, which outlives them.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut l) != 0 {
            return false;
        }
        if l.rlim_cur >= n {
            return true;
        }
        l.rlim_cur = n;
        l.rlim_max >= n && libc::setrlimit(libc::RLIMIT_NOFILE, &l) == 0
    }
}

impl Watch {
    pub fn start() -> Result<(Watch, Receiver<Wake>), String> {
        Watch::start_with(SWEEP)
    }

    /// `start`, sweeping every `every` (tests).
    pub fn start_with(every: Duration) -> Result<(Watch, Receiver<Wake>), String> {
        Watch::start_with_burst(every, BURST)
    }

    /// `start`, sweeping every `every` and coalescing bursts over `burst`.
    pub fn start_with_burst(every: Duration, burst: Duration) -> Result<(Watch, Receiver<Wake>), String> {
        let (tx, rx) = std::sync::mpsc::channel();
        let (out, wakes) = std::sync::mpsc::channel();
        let t = tx.clone();
        let config = notify::Config::default().with_event_kinds(EventKindMask::CORE);
        let watcher = notify::RecommendedWatcher::new(move |e| { let _ = t.send(Msg::Heard(e)); }, config).map_err(|e| e.to_string())?;
        let t = tx.clone();
        let kq = kq::Queue::start(move |key| { let _ = t.send(key.map_or(Msg::Failed, Msg::Now)); })?;
        let files = Files { watcher, want: BTreeMap::new(), on: BTreeMap::new(), known: BTreeMap::new(), failed: BTreeSet::new() };
        std::thread::Builder::new().name("watch".into()).spawn(move || {
            crate::macos::set_utility_qos();
            run(files, every, burst, &rx, &out);
        }).map_err(|e| e.to_string())?;
        Ok((Watch { _stop: Arc::new(Stop(tx.clone())), tx, kq: Arc::new(kq) }, wakes))
    }

    /// Hear of `folders` under `key`, in place of what it named before. The
    /// key wakes once they are watched, so a caller that reads on that wake
    /// misses nothing written before.
    pub fn folders(&self, key: &str, folders: Vec<Folder>) {
        self.folders_of(vec![(key.into(), folders)]);
    }

    /// `folders` for many keys at once: the system's watch is set up again
    /// once, not once for each.
    pub fn folders_of(&self, of: Vec<(String, Vec<Folder>)>) {
        let _ = self.tx.send(Msg::Folders(of));
    }

    /// Wake `key` once at `when`, in place of any moment it had; None for none.
    pub fn at(&self, key: &str, when: Option<SystemTime>) {
        let _ = self.tx.send(Msg::At(key.into(), when));
    }

    /// Wake `key` when process `pid` ends (at once if there is none).
    pub fn exit(&self, key: &str, pid: i32) {
        if !self.kq.exit(key, pid) {
            let _ = self.tx.send(Msg::Now(key.into()));
        }
    }

    /// Wake `key` on each write to `file`, even one by a process that keeps it
    /// open, until the file is removed or replaced (a last wake: call again).
    /// False when it cannot be opened, or this platform has no way to.
    pub fn file(&self, key: &str, file: &Path) -> bool {
        self.kq.file(key, file)
    }

    /// Wake `key` now.
    pub fn wake(&self, key: &str) {
        let _ = self.tx.send(Msg::Now(key.into()));
    }

    /// Wake everything.
    pub fn ask(&self) {
        let _ = self.tx.send(Msg::Ask);
    }
}

fn run(mut files: Files, every: Duration, burst: Duration, rx: &Receiver<Msg>, out: &Sender<Wake>) {
    let clock = || (Instant::now(), SystemTime::now());
    let mut core = Core::new_with_burst(clock(), every, burst);
    loop {
        match rx.recv_timeout(core.wait(clock())) {
            Ok(Msg::Stop) | Err(RecvTimeoutError::Disconnected) => return,
            Ok(m) => hear(&mut files, &mut core, m),
            Err(RecvTimeoutError::Timeout) => {}
        }
        if let Some(mut w) = core.take(clock()) {
            // What could not be watched before is tried again.
            if w.full.is_some() {
                settle(&mut files, &mut core);
            }
            w.deaf = files.deaf();
            if out.send(w).is_err() {
                return;
            }
        }
    }
}

fn settle(files: &mut Files, core: &mut Core) {
    files.turned().iter().for_each(|k| core.mark(Instant::now(), k));
    match files.settle() {
        Ok(keys) => keys.iter().for_each(|k| core.mark(Instant::now(), k)),
        Err(e) => {
            eprintln!("seamux: watch: {e}");
            core.mark_full(Instant::now(), Full::Dropped);
        }
    }
}

fn hear(files: &mut Files, core: &mut Core, m: Msg) {
    let now = Instant::now();
    match m {
        Msg::Heard(Ok(e)) => {
            if e.need_rescan() {
                core.mark_full(now, Full::Dropped);
            }
            let mut moved = e.need_rescan();
            for p in &e.paths {
                let (keys, m) = files.heard(p);
                keys.iter().for_each(|k| core.mark(now, k));
                moved |= m;
            }
            if moved {
                settle(files, core);
            }
        }
        Msg::Heard(Err(e)) => {
            eprintln!("seamux: watch: {e}");
            core.mark_full(now, Full::Dropped);
        }
        Msg::Folders(of) => {
            let keys: Vec<String> = of.iter().map(|(k, _)| k.clone()).collect();
            for (key, folders) in of {
                if folders.is_empty() {
                    files.want.remove(&key);
                } else {
                    files.want.insert(key, folders);
                }
            }
            settle(files, core);
            keys.iter().for_each(|k| core.mark(now, k));
        }
        Msg::At(key, None) => {
            core.at.remove(&key);
        }
        Msg::At(key, Some(t)) => {
            core.at.insert(key, t);
        }
        Msg::Now(key) => core.mark(now, &key),
        Msg::Failed => core.mark_full(now, Full::Dropped),
        Msg::Ask => core.mark_full(now, Full::Asked),
        Msg::Stop => {}
    }
}

// ------------------------------------------------------ processes, open files

#[cfg(target_os = "macos")]
mod kq {
    //! One kqueue and a thread blocked on it: process exits, and files watched
    //! by descriptor.
    use std::collections::HashMap;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    /// Who each filter's ident is for; a file's entry keeps it open.
    #[derive(Default)]
    struct Held {
        pids: HashMap<usize, Vec<String>>,
        files: HashMap<usize, (String, OwnedFd)>,
        /// The thread failed: no key given from here on would be heard of.
        dead: bool,
    }

    pub struct Queue {
        fd: Arc<OwnedFd>,
        held: Arc<Mutex<Held>>,
    }

    /// The user event that ends the thread.
    const STOP: usize = 1;
    /// The one a test sends to have its wait fail.
    #[cfg(test)]
    const FAIL: usize = 2;

    fn change(fd: &OwnedFd, ident: usize, filter: i16, flags: u16, fflags: u32) -> bool {
        let ev = libc::kevent { ident, filter, flags, fflags, data: 0, udata: std::ptr::null_mut() };
        // SAFETY: one change from a live kevent, no events asked for.
        unsafe { libc::kevent(fd.as_raw_fd(), &ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) == 0 }
    }

    impl Queue {
        pub fn start(heard: impl Fn(Option<String>) + Send + 'static) -> Result<Queue, String> {
            // SAFETY: kqueue() returns a new descriptor or -1.
            let raw = unsafe { libc::kqueue() };
            if raw < 0 {
                return Err(format!("kqueue: {}", std::io::Error::last_os_error()));
            }
            // SAFETY: `raw` is open and owned by nobody else.
            let fd = Arc::new(unsafe { OwnedFd::from_raw_fd(raw) });
            let held: Arc<Mutex<Held>> = Arc::default();
            if !change(&fd, STOP, libc::EVFILT_USER, libc::EV_ADD | libc::EV_CLEAR, 0) {
                return Err(format!("kqueue: {}", std::io::Error::last_os_error()));
            }
            let (f, h) = (fd.clone(), held.clone());
            std::thread::Builder::new().name("watch-kq".into()).spawn(move || run(&f, &h, heard)).map_err(|e| e.to_string())?;
            Ok(Queue { fd, held })
        }

        pub fn exit(&self, key: &str, pid: i32) -> bool {
            if pid <= 0 {
                return false;
            }
            // Held through the change, so an exit at once finds its key.
            let mut h = self.held.lock().unwrap_or_else(|p| p.into_inner());
            let on = !h.dead && change(&self.fd, pid as usize, libc::EVFILT_PROC, libc::EV_ADD | libc::EV_ONESHOT, libc::NOTE_EXIT);
            if on {
                let keys = h.pids.entry(pid as usize).or_default();
                if !keys.iter().any(|k| k == key) {
                    keys.push(key.into());
                }
            }
            on
        }

        pub fn file(&self, key: &str, file: &Path) -> bool {
            use std::os::unix::fs::OpenOptionsExt;
            let Ok(f) = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_EVTONLY | libc::O_CLOEXEC).open(file) else { return false };
            let fd = OwnedFd::from(f);
            let ident = fd.as_raw_fd() as usize;
            let what = libc::NOTE_WRITE | libc::NOTE_EXTEND | libc::NOTE_DELETE | libc::NOTE_RENAME;
            let mut h = self.held.lock().unwrap_or_else(|p| p.into_inner());
            // One file per key: the one before is closed, which ends its filter.
            h.files.retain(|_, (k, _)| k != key);
            let on = !h.dead && change(&self.fd, ident, libc::EVFILT_VNODE, libc::EV_ADD | libc::EV_CLEAR, what);
            if on {
                h.files.insert(ident, (key.into(), fd));
            }
            on
        }
    }

    #[cfg(test)]
    impl Queue {
        pub fn fail(&self) {
            change(&self.fd, FAIL, libc::EVFILT_USER, libc::EV_ADD | libc::EV_CLEAR, 0);
            change(&self.fd, FAIL, libc::EVFILT_USER, 0, libc::NOTE_TRIGGER);
        }
    }

    impl Drop for Queue {
        fn drop(&mut self) {
            change(&self.fd, STOP, libc::EVFILT_USER, 0, libc::NOTE_TRIGGER);
        }
    }

    /// The thread: its wait failing is told, as is every key it had.
    fn run(fd: &OwnedFd, held: &Mutex<Held>, heard: impl Fn(Option<String>)) {
        let Err(e) = serve(fd, held, &heard) else { return };
        eprintln!("seamux: watch: kqueue: {e}");
        let mut h = held.lock().unwrap_or_else(|p| p.into_inner());
        h.dead = true;
        let files = std::mem::take(&mut h.files).into_values().map(|(k, _)| k);
        let pids = std::mem::take(&mut h.pids).into_values().flatten();
        pids.chain(files).for_each(|k| heard(Some(k)));
        heard(None);
    }

    /// Until STOP, or an error.
    fn serve(fd: &OwnedFd, held: &Mutex<Held>, heard: &impl Fn(Option<String>)) -> std::io::Result<()> {
        loop {
            // SAFETY: an all-zero kevent is valid, and the kernel fills it.
            let mut ev: libc::kevent = unsafe { std::mem::zeroed() };
            // SAFETY: room for the one event asked for; no timeout.
            let n = unsafe { libc::kevent(fd.as_raw_fd(), std::ptr::null(), 0, &mut ev, 1, std::ptr::null()) };
            if n < 0 {
                let e = std::io::Error::last_os_error();
                if e.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(e);
            }
            let mut keys = Vec::new();
            // Copied out: kevent is packed, and a field of it cannot be borrowed.
            let (filter, ident, fflags) = (ev.filter, ev.ident, ev.fflags);
            match filter {
                #[cfg(test)]
                libc::EVFILT_USER if ident == FAIL => return Err(std::io::Error::other("a test's")),
                libc::EVFILT_USER => return Ok(()),
                libc::EVFILT_PROC => {
                    keys = held.lock().unwrap_or_else(|p| p.into_inner()).pids.remove(&ident).unwrap_or_default();
                }
                libc::EVFILT_VNODE => {
                    let mut h = held.lock().unwrap_or_else(|p| p.into_inner());
                    keys.extend(h.files.get(&ident).map(|(k, _)| k.clone()));
                    if fflags & (libc::NOTE_DELETE | libc::NOTE_RENAME) != 0 {
                        h.files.remove(&ident);
                    }
                }
                _ => {}
            }
            keys.into_iter().for_each(|k| heard(Some(k)));
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod kq {
    //! No kqueue: a process's exit and a held-open file wait for the sweep.
    pub struct Queue;
    impl Queue {
        pub fn start(_: impl Fn(Option<String>) + Send + 'static) -> Result<Queue, String> {
            Ok(Queue)
        }
        pub fn exit(&self, _: &str, pid: i32) -> bool {
            crate::status::pid_alive(i64::from(pid))
        }
        pub fn file(&self, _: &str, _: &std::path::Path) -> bool {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    // ---- the clock, pretended

    const S: fn(u64) -> Duration = Duration::from_secs;

    fn keys(k: &[&str]) -> BTreeSet<String> {
        k.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn an_idle_core_wakes_only_to_sweep() {
        let t = (Instant::now(), SystemTime::now());
        let mut c = Core::new(t, SWEEP);
        assert_eq!(c.wait(t), SWEEP, "nothing is due sooner");
        let mut woke = 0;
        // An hour, one second at a time.
        for s in 1..=3600 {
            let now = (t.0 + S(s), t.1 + S(s));
            if let Some(w) = c.take(now) {
                assert_eq!(w, Wake { keys: keys(&[]), full: Some(Full::Sweep), deaf: keys(&[]) });
                woke += 1;
            }
        }
        assert_eq!(woke, 12, "once every five minutes");
    }

    #[test]
    fn a_burst_is_one_wake_and_a_steady_stream_is_not_held_for_ever() {
        let t = (Instant::now(), SystemTime::now());
        let mut c = Core::new(t, SWEEP);
        let at = |ms: u64| (t.0 + Duration::from_millis(ms), t.1 + Duration::from_millis(ms));
        let mut wakes = Vec::new();
        for ms in 0..200 {
            c.mark(at(ms).0, if ms % 2 == 0 { "a" } else { "b" });
            wakes.extend(c.take(at(ms)).map(|w| (ms, w.keys)));
        }
        assert_eq!(wakes.iter().map(|(ms, _)| *ms).collect::<Vec<_>>(), vec![50, 101, 152]);
        assert!(wakes.iter().all(|(_, k)| *k == keys(&["a", "b"])));
    }

    #[test]
    fn a_moment_wakes_its_key_once_and_can_be_moved_or_dropped() {
        let t = (Instant::now(), SystemTime::now());
        let mut c = Core::new(t, SWEEP);
        let now = |s: u64| (t.0 + S(s), t.1 + S(s));
        c.at.insert("snooze".into(), t.1 + S(10));
        c.at.insert("quiet".into(), t.1 + S(20));
        assert_eq!(c.wait(t), S(10));
        assert_eq!(c.take(now(9)), None);
        assert_eq!(c.take(now(10)).unwrap().keys, keys(&["snooze"]));
        c.at.insert("quiet".into(), t.1 + S(40));
        assert_eq!(c.take(now(20)), None, "moved away");
        assert_eq!(c.take(now(40)).unwrap().keys, keys(&["quiet"]));
        assert_eq!(c.take(now(41)), None, "once");
    }

    #[test]
    fn a_sleep_wakes_everything_and_what_came_due_in_it() {
        let t = (Instant::now(), SystemTime::now());
        let mut c = Core::new(t, SWEEP);
        c.at.insert("limit".into(), t.1 + S(600));
        // An hour asleep: the timers moved a second.
        let w = c.take((t.0 + S(1), t.1 + S(3600))).expect("a wake at the first look");
        assert_eq!(w, Wake { keys: keys(&["limit"]), full: Some(Full::Slept), deaf: keys(&[]) });
        // A clock set back is a jump too: its deadlines have moved away.
        let back = (t.0 + S(2), t.1 + S(60));
        assert_eq!(c.take(back), None, "gathered first");
        let w = c.take((back.0 + BURST, back.1 + BURST)).unwrap();
        assert_eq!(w.full, Some(Full::Slept));
    }

    // ---- the real thing

    struct Dir(PathBuf);
    impl Dir {
        fn new(tag: &str) -> Dir {
            let d = std::env::temp_dir().join(format!("sx-watch-{tag}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&d);
            fs::create_dir_all(&d).unwrap();
            Dir(d)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// A process to watch, gone when the test ends, however it ends.
    #[cfg(target_os = "macos")]
    struct Sleeper(std::process::Child);
    #[cfg(target_os = "macos")]
    impl Sleeper {
        fn new() -> Sleeper {
            let null = std::process::Stdio::null;
            Sleeper(std::process::Command::new("/bin/sleep").arg("600").stdin(null()).stdout(null()).stderr(null()).spawn().unwrap())
        }
    }
    #[cfg(target_os = "macos")]
    impl Drop for Sleeper {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// Wakes until `key` is in one, or `wait` goes by.
    fn heard(rx: &Receiver<Wake>, key: &str, wait: Duration) -> bool {
        let end = Instant::now() + wait;
        while let Ok(w) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
            if w.keys.contains(key) {
                return true;
            }
        }
        false
    }

    /// What is in flight from before is let go.
    fn drain(rx: &Receiver<Wake>) {
        while rx.recv_timeout(Duration::from_millis(400)).is_ok() {}
    }

    /// Long enough for a loaded machine; a wake comes in milliseconds.
    const SOON: Duration = Duration::from_secs(20);
    const QUIET: Duration = Duration::from_millis(600);

    fn json(n: &str) -> bool {
        n.ends_with(".json")
    }

    fn watching(d: &Path) -> (Watch, Receiver<Wake>) {
        let (w, rx) = Watch::start().unwrap();
        w.folders("k", vec![Folder::new(d, json)]);
        assert!(heard(&rx, "k", SOON), "a key wakes once it is watched");
        drain(&rx);
        (w, rx)
    }

    #[test]
    fn a_rename_a_write_and_a_removal_are_heard_and_other_names_are_not() {
        let d = Dir::new("kinds");
        let (_w, rx) = watching(&d.0);
        fs::write(d.0.join("x.tmp"), "1").unwrap();
        assert!(!heard(&rx, "k", QUIET), "a name that does not count");
        fs::rename(d.0.join("x.tmp"), d.0.join("x.json")).unwrap();
        assert!(heard(&rx, "k", SOON), "a file renamed into place");
        drain(&rx);
        fs::write(d.0.join("x.json"), "2").unwrap();
        assert!(heard(&rx, "k", SOON), "a file written and closed");
        drain(&rx);
        fs::remove_file(d.0.join("x.json")).unwrap();
        assert!(heard(&rx, "k", SOON), "a file removed");
    }

    #[test]
    fn a_folder_made_later_is_heard_and_so_is_one_made_again() {
        let d = Dir::new("later");
        let sub = d.0.join("a/b");
        let (w, rx) = Watch::start().unwrap();
        w.folders("k", vec![Folder::new(&sub, json)]);
        assert!(heard(&rx, "k", SOON));
        drain(&rx);
        for round in 0..2 {
            fs::create_dir_all(&sub).unwrap();
            assert!(heard(&rx, "k", SOON), "made (round {round})");
            drain(&rx);
            fs::write(sub.join("x.json"), "1").unwrap();
            assert!(heard(&rx, "k", SOON), "a file in it (round {round})");
            drain(&rx);
            fs::remove_dir_all(d.0.join("a")).unwrap();
            assert!(heard(&rx, "k", SOON), "gone (round {round})");
            drain(&rx);
        }
    }

    #[test]
    fn a_second_key_on_a_watched_folder_wakes_too_and_both_hear_it() {
        let d = Dir::new("shared");
        let (w, rx) = watching(&d.0);
        // Nothing new is watched for it, and it must still look once.
        w.folders("second", vec![Folder::new(&d.0, json)]);
        assert!(heard(&rx, "second", SOON), "it wakes once it is watched");
        drain(&rx);
        fs::write(d.0.join("x.json"), "1").unwrap();
        let mut seen = BTreeSet::new();
        while let Ok(w) = rx.recv_timeout(if seen.is_empty() { SOON } else { QUIET }) {
            seen.extend(w.keys);
        }
        assert_eq!(seen, keys(&["k", "second"]));
        // One key let go leaves the other's folder watched.
        w.folders("second", Vec::new());
        drain(&rx);
        fs::write(d.0.join("y.json"), "1").unwrap();
        assert!(heard(&rx, "k", SOON));
    }

    #[test]
    fn only_a_deep_folder_hears_of_the_folders_under_it() {
        let d = Dir::new("deep");
        fs::create_dir_all(d.0.join("repo")).unwrap();
        let (w, rx) = Watch::start().unwrap();
        w.folders("deep", vec![Folder::new(&d.0, json).deep()]);
        w.folders("flat", vec![Folder::new(&d.0, json)]);
        // Each wakes once it is watched: both must have, before what follows
        // counts. Starting a stream can take longer than a drain waits.
        let mut first = BTreeSet::new();
        while first.len() < 2 {
            first.extend(rx.recv_timeout(SOON).expect("both keys wake").keys);
        }
        drain(&rx);
        fs::write(d.0.join("repo/x.json"), "1").unwrap();
        let end = Instant::now() + SOON;
        let mut seen = BTreeSet::new();
        while !seen.contains("deep") && Instant::now() < end {
            seen.extend(rx.recv_timeout(SOON).map(|w| w.keys).unwrap_or_default());
        }
        while let Ok(w) = rx.recv_timeout(QUIET) {
            seen.extend(w.keys);
        }
        assert_eq!(seen, keys(&["deep"]));
    }

    #[test]
    fn a_burst_of_writes_comes_as_few_wakes() {
        let d = Dir::new("burst");
        let (_w, rx) = watching(&d.0);
        for i in 0..500 {
            fs::write(d.0.join(format!("{i}.json")), "1").unwrap();
        }
        let mut n = 0;
        while rx.recv_timeout(Duration::from_secs(1)).is_ok() {
            n += 1;
        }
        assert!((1..100).contains(&n), "500 writes came as {n} wakes");
    }

    #[test]
    fn a_silent_folder_wakes_nobody_and_the_sweep_wakes_everybody() {
        let d = Dir::new("sweep");
        let (w, rx) = Watch::start_with(Duration::from_secs(3)).unwrap();
        w.folders("k", vec![Folder::new(&d.0, json)]);
        assert!(heard(&rx, "k", SOON));
        let mut got = Vec::new();
        while let Ok(w) = rx.recv_timeout(Duration::from_secs(10)) {
            let full = w.full;
            got.push(w);
            if full.is_some() {
                break;
            }
        }
        assert_eq!(got.last().map(|w| w.full), Some(Some(Full::Sweep)), "{got:?}");
        w.ask();
        assert_eq!(rx.recv_timeout(SOON).unwrap().full, Some(Full::Asked));
    }

    #[test]
    fn dropped_events_and_a_failing_watcher_wake_everything() {
        let (tx, rx) = std::sync::mpsc::channel();
        let t = tx.clone();
        let watcher = notify::RecommendedWatcher::new(move |e| { let _ = t.send(Msg::Heard(e)); }, notify::Config::default()).unwrap();
        let mut files = Files { watcher, want: BTreeMap::new(), on: BTreeMap::new(), known: BTreeMap::new(), failed: BTreeSet::new() };
        let mut core = Core::new((Instant::now(), SystemTime::now()), SWEEP);
        let e = notify::Event::new(notify::EventKind::Other).set_flag(notify::event::Flag::Rescan).add_path("/".into());
        hear(&mut files, &mut core, Msg::Heard(Ok(e)));
        assert_eq!(core.full.take(), Some(Full::Dropped), "what FSEvents says when it dropped events");
        hear(&mut files, &mut core, Msg::Heard(Err(notify::Error::generic("gone"))));
        assert_eq!(core.full, Some(Full::Dropped));
        drop((tx, rx));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_killed_process_is_heard_and_one_long_gone_is_heard_at_once() {
        let (w, rx) = Watch::start().unwrap();
        let mut c = Sleeper::new();
        w.exit("server", c.0.id() as i32);
        assert!(!heard(&rx, "server", QUIET), "it runs");
        c.0.kill().unwrap();
        assert!(heard(&rx, "server", SOON), "killed");
        c.0.wait().unwrap();
        w.exit("server", c.0.id() as i32);
        assert!(heard(&rx, "server", SOON), "already gone");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_write_to_a_file_held_open_is_heard_by_file() {
        use std::io::Write;
        let d = Dir::new("held");
        let p = d.0.join("log.jsonl");
        let mut f = fs::File::create(&p).unwrap();
        let (w, rx) = Watch::start().unwrap();
        assert!(w.file("log", &p));
        for i in 0..3 {
            f.write_all(b"line\n").unwrap();
            assert!(heard(&rx, "log", SOON), "write {i}, the file still open");
            drain(&rx);
        }
        fs::remove_file(&p).unwrap();
        assert!(heard(&rx, "log", SOON), "removed: a last wake");
        assert!(!w.file("log", &p), "and there is no file to watch");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_kqueue_that_fails_says_so_and_later_asks_are_not_lost() {
        let d = Dir::new("kqfail");
        let p = d.0.join("log.jsonl");
        fs::write(&p, "").unwrap();
        let (w, rx) = Watch::start().unwrap();
        let c = Sleeper::new();
        w.exit("server", c.0.id() as i32);
        assert!(w.file("log", &p));
        drain(&rx);
        w.kq.fail();
        let end = Instant::now() + SOON;
        let (mut seen, mut full) = (BTreeSet::new(), None);
        while full.is_none() && Instant::now() < end {
            if let Ok(w) = rx.recv_timeout(SOON) {
                seen.extend(w.keys);
                full = full.or(w.full);
            }
        }
        assert_eq!((full, seen), (Some(Full::Dropped), keys(&["log", "server"])));
        drain(&rx);
        // Its process still runs, but nobody would tell of its end: look now.
        w.exit("again", c.0.id() as i32);
        assert!(heard(&rx, "again", SOON));
        assert!(!w.file("log", &p));
    }

    #[cfg(unix)]
    #[test]
    fn a_folders_own_mode_and_times_wake_nobody() {
        use std::os::unix::fs::PermissionsExt;
        let d = Dir::new("itself");
        let sub = d.0.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let (_w, rx) = watching(&sub);
        for mode in [0o700, 0o755] {
            fs::set_permissions(&sub, fs::Permissions::from_mode(mode)).unwrap();
        }
        fs::File::open(&sub).unwrap().set_modified(SystemTime::now() - S(60)).unwrap();
        assert!(!heard(&rx, "k", QUIET));
        fs::rename(&sub, d.0.join("moved")).unwrap();
        assert!(heard(&rx, "k", SOON), "the folder itself moved away");
    }

    #[test]
    fn the_file_limit_is_raised_and_never_past_what_is_allowed() {
        let now = || {
            let mut l = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
            assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut l) }, 0);
            l
        };
        let was = now();
        assert!(allow_files(1) && now().rlim_cur == was.rlim_cur, "enough already: left alone");
        if was.rlim_cur < was.rlim_max {
            assert!(allow_files(was.rlim_cur + 1));
            assert_eq!(now().rlim_cur, was.rlim_cur + 1);
        }
    }

    #[test]
    fn a_folder_that_could_not_be_watched_names_its_keys() {
        let d = Dir::new("deaf");
        let (a, b) = (d.0.join("a"), d.0.join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let watcher = notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let want = [("a", &a), ("b", &b)].map(|(k, p)| (k.to_string(), vec![Folder::new(p, |_| true)]));
        let mut files = Files { watcher, want: want.into(), on: BTreeMap::new(), known: BTreeMap::new(), failed: BTreeSet::new() };
        files.failed = BTreeSet::from([a]);
        assert_eq!(files.deaf(), keys(&["a"]));
        files.settle().unwrap();
        assert_eq!(files.deaf(), keys(&[]), "both are watched now");
    }

    #[test]
    fn a_path_is_under_its_folders_and_not_one_named_alike() {
        let u = |p: &str, d: &str| under(Path::new(p), Path::new(d));
        assert!(u("/a/b", "/a/b") && u("/a/b/c/d", "/a/b") && u("/a", "/"));
        assert!(!u("/a/bc", "/a/b") && !u("/a", "/a/b"));
        let f = Folder::new("/w", |_| true).deep().but(".git");
        let h = |p: &str| f.hears(Path::new(p));
        assert!(h("/w/a") && h("/w/a/b") && h("/w/.gitignore") && h("/w/a/.git"));
        assert!(!h("/w") && !h("/w/.git") && !h("/w/.git/index") && !h("/w2/a"));
        let flat = Folder::new("/w", |_| true);
        assert!(flat.hears(Path::new("/w/a")) && !flat.hears(Path::new("/w/a/b")));
    }

    #[test]
    fn an_event_that_claims_a_folder_was_made_wakes_nobody_unless_it_was() {
        let d = Dir::new("claims");
        let watcher = notify::RecommendedWatcher::new(|_| {}, notify::Config::default()).unwrap();
        let mut files = Files { watcher, want: BTreeMap::new(), on: BTreeMap::new(), known: BTreeMap::new(), failed: BTreeSet::new() };
        let mut core = Core::new((Instant::now(), SystemTime::now()), SWEEP);
        hear(&mut files, &mut core, Msg::Folders(vec![("k".into(), vec![Folder::new(&d.0, json)])]));
        core.keys.clear();
        // What FSEvents sends for a chmod of a folder made a moment before.
        let made = || notify::Event::new(notify::EventKind::Create(notify::event::CreateKind::Folder)).add_path(d.0.clone());
        hear(&mut files, &mut core, Msg::Heard(Ok(made())));
        assert_eq!(core.keys, keys(&[]), "it is the same folder");
        let other = d.0.with_extension("other");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("x.json"), "1").unwrap();
        fs::remove_dir_all(&d.0).unwrap();
        fs::rename(&other, &d.0).unwrap();
        hear(&mut files, &mut core, Msg::Heard(Ok(made())));
        assert_eq!(core.keys, keys(&["k"]), "another folder stands there now");
    }

    #[test]
    fn a_folder_swapped_for_another_is_still_heard() {
        let d = Dir::new("swap");
        let (a, b) = (d.0.join("a"), d.0.join("b"));
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let (_w, rx) = watching(&a);
        fs::rename(&a, d.0.join("old")).unwrap();
        fs::rename(&b, &a).unwrap();
        assert!(heard(&rx, "k", SOON), "swapped");
        drain(&rx);
        fs::write(a.join("x.json"), "1").unwrap();
        assert!(heard(&rx, "k", SOON), "a file in the one there now");
    }

    #[test]
    fn dropping_the_handle_ends_the_watcher() {
        let (w, rx) = Watch::start().unwrap();
        let other = w.clone();
        drop(w);
        other.ask();
        assert_eq!(rx.recv_timeout(SOON).unwrap().full, Some(Full::Asked), "a clone keeps it");
        drop(other);
        assert_eq!(rx.recv_timeout(SOON), Err(RecvTimeoutError::Disconnected));
    }
}
