//! When a quick tunnel's name can be looked up. cloudflared prints the URL a
//! few seconds before Cloudflare publishes its DNS record. A lookup in that
//! gap is answered "no such name", and resolvers keep that answer: the zone
//! allows 60 s, and macOS was still giving it 40 s later. So a link opened
//! at once stays broken on that machine after the tunnel is fine.
//!
//! wait() holds the link until the record is out. It asks the zone's own
//! nameservers, never a resolver, because a resolver would keep the very
//! miss this is here to avoid. Some networks answer every DNS query
//! themselves, whoever it was sent to, so it first asks for the zone itself:
//! only a server that answers with authority is asked for the new name. With
//! none to ask, it waits a fixed time instead.

use std::net::{Ipv4Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant};

const ZONE: &str = "trycloudflare.com";
/// ZONE's nameservers. If Cloudflare moves the zone they stop answering for
/// it with authority, and wait() falls back to BLIND_WAIT.
const NAMESERVERS: [&str; 2] = ["kevin.ns.cloudflare.com", "marjory.ns.cloudflare.com"];

/// The longest a link is held for its record, seen at 2 to 4 s.
const BUDGET: Duration = Duration::from_secs(30);
/// How long to hold a link when no nameserver can be asked.
const BLIND_WAIT: Duration = Duration::from_secs(10);
const REPLY_WAIT: Duration = Duration::from_secs(1);
const BETWEEN: Duration = Duration::from_millis(500);

/// How a wait ended. The link is worth showing after any but Stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Waited {
    /// Every nameserver asked has the record.
    Live,
    /// No nameserver could be asked, so the fixed time was waited out.
    Blind,
    /// The record was not seen in time.
    TimedOut,
    /// `go_on` said to give up.
    Stopped,
}

/// Wait until `host`, a quick tunnel's name, can be looked up. `go_on` is
/// asked throughout, so a share stopped meanwhile does not wait it out.
pub fn wait(host: &str, go_on: impl Fn() -> bool) -> Waited {
    let servers: Vec<SocketAddr> = NAMESERVERS
        .iter()
        .filter_map(|n| (*n, 53).to_socket_addrs().ok()?.find(SocketAddr::is_ipv4))
        .collect();
    wait_on(&servers, host, BUDGET, BLIND_WAIT, go_on)
}

/// wait() asking `servers`, for at most `budget`, or `blind` with none to ask.
pub fn wait_on(servers: &[SocketAddr], host: &str, budget: Duration, blind: Duration, go_on: impl Fn() -> bool) -> Waited {
    let start = Instant::now();
    // The ones still to say they have it.
    let mut left: Vec<SocketAddr> = servers.iter().copied().filter(|s| ask(*s, ZONE).is_some_and(|a| a.authority)).collect();
    if left.is_empty() {
        while start.elapsed() < blind {
            if !go_on() {
                return Waited::Stopped;
            }
            std::thread::sleep(BETWEEN.min(blind.saturating_sub(start.elapsed())));
        }
        return Waited::Blind;
    }
    loop {
        if !go_on() {
            return Waited::Stopped;
        }
        left.retain(|s| !ask(*s, host).is_some_and(|a| a.authority && a.found));
        if left.is_empty() {
            return Waited::Live;
        }
        if start.elapsed() >= budget {
            return Waited::TimedOut;
        }
        std::thread::sleep(BETWEEN);
    }
}

struct Answer {
    /// The server speaks for the zone; the answer is not a resolver's.
    authority: bool,
    /// It holds an address for the name.
    found: bool,
}

/// Ask `server` for `name`'s IPv4 address. None: no usable reply in time.
fn ask(server: SocketAddr, name: &str) -> Option<Answer> {
    let s = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    // Connected, so only `server`'s replies are read.
    s.connect(server).ok()?;
    s.set_read_timeout(Some(REPLY_WAIT)).ok()?;
    let id = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_micros() as u16);
    s.send(&query(id, name)?).ok()?;
    let mut buf = [0u8; 1500];
    let n = s.recv(&mut buf).ok()?;
    parse(id, &buf[..n])
}

/// A DNS query for `name`'s A record (RFC 1035 4.1), recursion not asked for.
fn query(id: u16, name: &str) -> Option<Vec<u8>> {
    let mut q = id.to_be_bytes().to_vec();
    q.extend([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    for label in name.split('.') {
        let n = u8::try_from(label.len()).ok().filter(|n| (1..=63).contains(n))?;
        q.push(n);
        q.extend(label.as_bytes());
    }
    q.extend([0, 0, 1, 0, 1]);
    Some(q)
}

/// What a reply's header says: enough here, since one question was asked.
fn parse(id: u16, b: &[u8]) -> Option<Answer> {
    if b.len() < 12 || b[..2] != id.to_be_bytes() || b[2] & 0x80 == 0 {
        return None;
    }
    let ok = b[3] & 0x0f == 0;
    Some(Answer { authority: b[2] & 0x04 != 0, found: ok && u16::from_be_bytes([b[6], b[7]]) > 0 })
}
