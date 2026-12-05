//! A share's invites: one token for read-write, one for read-only, both
//! drawn from the kernel's CSPRNG and both ending with the share. A guest
//! names a token in its knock; the token says the level, and the host's
//! Allow says whether they come in (ADR: token and host approval).

use std::time::{Duration, SystemTime};

use crew_board::server::{ct_eq, token_urlsafe};
use serde::Serialize;

/// What a guest may do once in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Level {
    ReadWrite,
    ReadOnly,
}

impl Level {
    pub fn writes(self) -> bool {
        self == Level::ReadWrite
    }
}

/// The two invite tokens and when they stop working. The end is wall-clock
/// time: a monotonic clock stops while the Mac sleeps, and a share must not
/// outlive its 12 hours by the length of a night.
pub struct Invites {
    rw: String,
    ro: String,
    until: SystemTime,
}

/// 32 random bytes each: a token is never guessed, only leaked.
const TOKEN_BYTES: usize = 32;

impl Invites {
    pub fn new(ttl: Duration) -> Invites {
        Invites { rw: token_urlsafe(TOKEN_BYTES), ro: token_urlsafe(TOKEN_BYTES), until: SystemTime::now() + ttl }
    }

    /// Fresh tokens, same expiry: the old links stop working. Guests already
    /// in stay in.
    pub fn renew(&mut self) {
        self.rw = token_urlsafe(TOKEN_BYTES);
        self.ro = token_urlsafe(TOKEN_BYTES);
    }

    pub fn read_write(&self) -> &str {
        &self.rw
    }

    pub fn read_only(&self) -> &str {
        &self.ro
    }

    pub fn expired(&self, now: SystemTime) -> bool {
        now >= self.until
    }

    pub fn until(&self) -> SystemTime {
        self.until
    }

    /// The level `token` grants, if it is one of the two and the invites have
    /// not expired. Both are compared in constant time, whichever matches.
    pub fn check(&self, token: &str, now: SystemTime) -> Option<Level> {
        if self.expired(now) || token.is_empty() {
            return None;
        }
        let rw = ct_eq(token, &self.rw);
        let ro = ct_eq(token, &self.ro);
        if rw {
            Some(Level::ReadWrite)
        } else if ro {
            Some(Level::ReadOnly)
        } else {
            None
        }
    }
}

/// Invisible characters that reorder or hide text (bidirectional overrides
/// and isolates, zero-width marks, the BOM, the soft hyphen, variation
/// selectors, tags) or draw as blanks (Hangul fillers, the braille blank):
/// a name with them could show the host something other than what it says,
/// or nothing at all.
fn invisible(c: char) -> bool {
    matches!(
        c as u32,
        0x00AD | 0x034F | 0x061C | 0x115F | 0x1160 | 0x17B4 | 0x17B5 | 0x180B..=0x180F | 0x200B..=0x200F | 0x202A..=0x202E
            | 0x2060..=0x206F | 0x2800 | 0x3164 | 0xFE00..=0xFE0F | 0xFEFF | 0xFFA0 | 0xFFF0..=0xFFF8 | 0x1D173..=0x1D17A | 0xE0000..=0xE0FFF
    )
}

/// The name a guest typed, made safe to show: control and invisible characters gone,
/// spaces squeezed, at most 40 characters, "Guest" when nothing is left.
/// It is still only what they typed (names are not verified).
pub fn clean_name(raw: &str) -> String {
    let mut out = String::new();
    for c in raw.chars().filter(|c| !c.is_control() && !invisible(*c)) {
        if c.is_whitespace() {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
        } else {
            out.push(c);
        }
        if out.chars().count() >= 40 {
            break;
        }
    }
    let out = out.trim().to_string();
    if out.is_empty() { "Guest".into() } else { out }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_token_grants_its_level_and_nothing_else_does() {
        let inv = Invites::new(Duration::from_secs(60));
        let now = SystemTime::now();
        assert_eq!(inv.check(inv.read_write(), now), Some(Level::ReadWrite));
        assert_eq!(inv.check(inv.read_only(), now), Some(Level::ReadOnly));
        assert_eq!(inv.check("", now), None);
        assert_eq!(inv.check("nope", now), None);
        assert_ne!(inv.read_write(), inv.read_only());
        assert!(inv.read_write().len() >= 43, "32 bytes of base64url");
    }

    #[test]
    fn expired_invites_grant_nothing_and_renewed_ones_drop_the_old_tokens() {
        let mut inv = Invites::new(Duration::from_secs(60));
        let old = inv.read_write().to_string();
        inv.renew();
        assert_eq!(inv.check(&old, SystemTime::now()), None);
        assert_eq!(inv.check(&inv.read_write().to_string(), SystemTime::now()), Some(Level::ReadWrite));
        assert_eq!(inv.check(&inv.read_write().to_string(), inv.until()), None);
    }

    #[test]
    fn names_are_cleaned_and_capped() {
        assert_eq!(clean_name("  Sam \t Lee \u{1b}[31m "), "Sam Lee [31m");
        assert_eq!(clean_name("\n\r"), "Guest");
        assert_eq!(clean_name(&"x".repeat(100)).chars().count(), 40);
        assert_eq!(clean_name("Sam\u{202E}nimda\u{200B}"), "Samnimda");
        assert_eq!(clean_name("\u{3164}\u{115F}\u{2800}"), "Guest", "a name of blanks");
    }
}
