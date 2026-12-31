//! The phone server's certificates (ADR 0166), and the names they cover.
//!
//! The Mac is its own certificate authority. The person installs the
//! authority's certificate on the phone once; the server's own certificate is
//! signed by it in memory, so nothing on the phone changes when that one is
//! renewed. The authority's key is kept in Keychain and never written to a
//! file. Its certificate is limited to this Mac's .local name and to private
//! addresses, so the key cannot vouch for any other site.

use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rcgen::{
    BasicConstraints, CertificateParams, CidrSubnet, DnType, ExtendedKeyUsagePurpose, GeneralSubtree, IsCa, Issuer, KeyPair, KeyUsagePurpose, NameConstraints, SanType,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::ServerConfig;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The kind of every key here: a saved one is read back as what it was made.
const KEY: &rcgen::SignatureAlgorithm = &rcgen::PKCS_ECDSA_P256_SHA256;
const DAY: Duration = Duration::from_secs(24 * 3600);
/// How long the server's certificate lasts.
pub const LEAF_LIFE: Duration = Duration::from_secs(90 * 24 * 3600);
/// One this old is replaced while it still has a month left.
const LEAF_RENEW: Duration = Duration::from_secs(60 * 24 * 3600);
/// How long the authority lasts: replacing it means installing it again.
const AUTHORITY_LIFE: Duration = Duration::from_secs(3650 * 24 * 3600);

/// Whether a server certificate signed at `signed` is due for a new one. A
/// clock set back past the signing counts as due: nothing says how old it is.
pub(crate) fn due(signed: SystemTime, now: SystemTime) -> bool {
    now.duration_since(signed).map_or(true, |age| age >= LEAF_RENEW)
}

/// What this Mac is called on the local network.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Names {
    /// Its Bonjour name, lower case: "studio.local".
    pub local: String,
    /// Its private IPv4 addresses, Ethernet and Wi-Fi first.
    pub addrs: Vec<Ipv4Addr>,
}

/// This Mac's names now. A VPN's address is left out: its interface is
/// point to point, and the people on it are not on the local network.
pub fn names_now() -> Names {
    Names { local: local_name().map(|n| format!("{}.local", n.to_ascii_lowercase())).unwrap_or_default(), addrs: lan_addrs() }
}

#[cfg(target_os = "macos")]
fn local_name() -> Option<String> {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};
    #[link(name = "SystemConfiguration", kind = "framework")]
    extern "C" {
        fn SCDynamicStoreCopyLocalHostName(store: *const libc::c_void) -> CFStringRef;
    }
    // SAFETY: a null store is allowed; the string is ours to release, which
    // the create rule does, and null means there is no name.
    let name = unsafe {
        let s = SCDynamicStoreCopyLocalHostName(std::ptr::null());
        if s.is_null() {
            return None;
        }
        CFString::wrap_under_create_rule(s).to_string()
    };
    (!name.is_empty()).then_some(name)
}

#[cfg(not(target_os = "macos"))]
fn local_name() -> Option<String> {
    None
}

fn lan_addrs() -> Vec<Ipv4Addr> {
    let mut out: Vec<(bool, Ipv4Addr)> = Vec::new();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills a list that is walked read-only and freed once.
    unsafe {
        if libc::getifaddrs(&mut head) != 0 {
            return Vec::new();
        }
        let mut at = head;
        while !at.is_null() {
            let i = &*at;
            at = i.ifa_next;
            let flags = i.ifa_flags as i32;
            let usable = flags & libc::IFF_UP != 0 && flags & (libc::IFF_LOOPBACK | libc::IFF_POINTOPOINT) == 0;
            if !usable || i.ifa_addr.is_null() || (*i.ifa_addr).sa_family as i32 != libc::AF_INET {
                continue;
            }
            let ip = Ipv4Addr::from(u32::from_be((*(i.ifa_addr as *const libc::sockaddr_in)).sin_addr.s_addr));
            let en = std::ffi::CStr::from_ptr(i.ifa_name).to_bytes().starts_with(b"en");
            if ip.is_private() {
                out.push((!en, ip));
            }
        }
        libc::freeifaddrs(head);
    }
    out.sort();
    out.into_iter().map(|(_, ip)| ip).collect()
}

/// Where the authority is kept: Keychain in the app, memory in a test.
pub trait KeyBox: Send + Sync {
    /// None when nothing was saved yet. An error (Keychain locked, access
    /// refused) is never taken for that: it would replace a good authority.
    fn read(&self) -> Result<Option<Vec<u8>>, String>;
    fn write(&self, secret: &[u8]) -> Result<(), String>;
}

/// The login keychain. The build that made the item reads it without asking.
/// A later build is asked for the login password once: macOS ties an item to
/// the exact build when the app has no Apple team, as a self-signed one has
/// not (ADR 0166). So a read can wait on the person.
#[cfg(target_os = "macos")]
pub struct Keychain {
    pub service: &'static str,
}

#[cfg(target_os = "macos")]
impl Keychain {
    pub const SERVICE: &'static str = "Regatta phone access";
    const ACCOUNT: &'static str = "certificate authority";
    /// errSecItemNotFound.
    const NOT_FOUND: i32 = -25300;
}

#[cfg(target_os = "macos")]
impl KeyBox for Keychain {
    fn read(&self) -> Result<Option<Vec<u8>>, String> {
        match security_framework::passwords::generic_password(security_framework::passwords::PasswordOptions::new_generic_password(self.service, Self::ACCOUNT)) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.code() == Self::NOT_FOUND => Ok(None),
            Err(e) => Err(format!("Keychain did not give the phone certificate's key: {e}")),
        }
    }
    fn write(&self, secret: &[u8]) -> Result<(), String> {
        security_framework::passwords::set_generic_password(self.service, Self::ACCOUNT, secret).map_err(|e| format!("Keychain did not save the phone certificate's key: {e}"))
    }
}

/// A stand-in for Keychain that forgets when it is dropped: tests, and the
/// dev bridge, which must not touch the person's.
#[derive(Default)]
pub struct MemoryBox(Mutex<Option<Vec<u8>>>);

impl KeyBox for MemoryBox {
    fn read(&self) -> Result<Option<Vec<u8>>, String> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn write(&self, secret: &[u8]) -> Result<(), String> {
        *self.0.lock().unwrap() = Some(secret.to_vec());
        Ok(())
    }
}

/// The authority as it is saved: key and certificate together, so one can
/// never be paired with another's.
#[derive(Serialize, Deserialize)]
struct Saved {
    name: String,
    made: u64,
    key: String,
    cert: String,
}

/// This Mac's certificate authority.
pub struct Authority {
    /// The .local name its certificate allows.
    pub name: String,
    made: SystemTime,
    key: Vec<u8>,
    cert: Vec<u8>,
}

/// Why the server did not start, when only a new certificate helps.
pub const UNREADABLE: &str = "The phone certificate saved in Keychain can't be read. Make a new one.";

impl Authority {
    /// The saved authority, or a new one when none was ever saved.
    pub fn load_or_make(keys: &dyn KeyBox, names: &Names) -> Result<Authority, String> {
        let Some(bytes) = keys.read()? else {
            return Authority::make(keys, names);
        };
        let bad = |_| UNREADABLE.to_string();
        let s: Saved = serde_json::from_slice(&bytes).map_err(|_| bad(()))?;
        let a = Authority {
            name: s.name,
            made: SystemTime::UNIX_EPOCH + Duration::from_secs(s.made),
            key: B64.decode(s.key).map_err(|_| bad(()))?,
            cert: B64.decode(s.cert).map_err(|_| bad(()))?,
        };
        // Damaged bytes decode too: they have to be a key and a certificate.
        a.signer().map_err(|_| bad(()))?;
        rustls::RootCertStore::empty().add(CertificateDer::from(a.cert.clone())).map_err(|_| UNREADABLE.to_string())?;
        Ok(a)
    }

    /// A new authority, saved over any old one: phones install it again.
    pub fn make(keys: &dyn KeyBox, names: &Names) -> Result<Authority, String> {
        if names.local.is_empty() {
            return Err("This Mac has no name on the local network. Set one in System Settings, General, Sharing.".into());
        }
        let now = SystemTime::now();
        let pair = KeyPair::generate_for(KEY).map_err(|e| format!("phone certificate: {e}"))?;
        let mut p = authority_params(&names.local);
        p.not_before = (now - DAY).into();
        p.not_after = (now + AUTHORITY_LIFE).into();
        let cert = p.self_signed(&pair).map_err(|e| format!("phone certificate: {e}"))?;
        let a = Authority { name: names.local.clone(), made: now, key: pair.serialize_der(), cert: cert.der().to_vec() };
        let made = now.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs();
        let saved = Saved { name: a.name.clone(), made, key: B64.encode(&a.key), cert: B64.encode(&a.cert) };
        keys.write(&serde_json::to_vec(&saved).map_err(|e| e.to_string())?)?;
        Ok(a)
    }

    /// The certificate a phone installs, DER.
    pub fn cert(&self) -> &[u8] {
        &self.cert
    }

    fn signer(&self) -> Result<KeyPair, rcgen::Error> {
        KeyPair::from_pkcs8_der_and_sign_algo(&PrivatePkcs8KeyDer::from(self.key.as_slice()), KEY)
    }

    /// The certificate's SHA-256, as Android's settings show it.
    pub fn fingerprint(&self) -> String {
        Sha256::digest(&self.cert).iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
    }

    /// Whether it can still vouch for this Mac: the Mac was not renamed, and
    /// it outlasts a server certificate signed now.
    pub fn fits(&self, names: &Names) -> bool {
        self.name == names.local && SystemTime::now() + LEAF_LIFE < self.made + AUTHORITY_LIFE
    }

    /// A TLS setup with a fresh certificate for `names`. A name the authority
    /// does not allow is left out: the addresses still work.
    pub fn server_config(&self, names: &Names) -> Result<Arc<ServerConfig>, String> {
        let (cert, key) = self.sign(&self.leaf_names(names))?;
        tls_config(cert, key)
    }

    fn leaf_names(&self, names: &Names) -> Vec<SanType> {
        let mut out: Vec<SanType> = names.addrs.iter().map(|a| SanType::IpAddress((*a).into())).collect();
        if names.local == self.name {
            if let Ok(n) = names.local.as_str().try_into() {
                out.insert(0, SanType::DnsName(n));
            }
        }
        out
    }

    /// A certificate for `sans`, whatever they are: the phone is what holds
    /// the authority to its limit.
    fn sign(&self, sans: &[SanType]) -> Result<(CertificateDer<'static>, PrivateKeyDer<'static>), String> {
        let say = |e: rcgen::Error| format!("phone certificate: {e}");
        let issuer = Issuer::new(authority_params(&self.name), self.signer().map_err(say)?);
        let now = SystemTime::now();
        let mut p = CertificateParams::default();
        p.distinguished_name.push(DnType::CommonName, "Regatta on this Mac");
        p.subject_alt_names = sans.to_vec();
        p.not_before = (now - DAY).into();
        p.not_after = (now + LEAF_LIFE - DAY).into();
        p.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        p.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        p.use_authority_key_identifier_extension = true;
        let pair = KeyPair::generate_for(KEY).map_err(say)?;
        let cert = p.signed_by(&pair, &issuer).map_err(say)?;
        Ok((cert.der().clone(), PrivateKeyDer::Pkcs8(pair.serialize_der().into())))
    }
}

/// The authority's own certificate, but for its dates. The issuer of a server
/// certificate is rebuilt from these, so they depend on the name alone.
fn authority_params(name: &str) -> CertificateParams {
    let mut p = CertificateParams::default();
    p.distinguished_name.push(DnType::CommonName, format!("Regatta on {name}"));
    p.distinguished_name.push(DnType::OrganizationName, "Regatta");
    p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    p.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let private = [([10, 0, 0, 0], 8), ([172, 16, 0, 0], 12), ([192, 168, 0, 0], 16)];
    let mut allowed = vec![GeneralSubtree::DnsName(name.into())];
    allowed.extend(private.map(|(a, n)| GeneralSubtree::IpAddress(CidrSubnet::from_v4_prefix(a, n))));
    p.name_constraints = Some(NameConstraints { permitted_subtrees: allowed, excluded_subtrees: Vec::new() });
    p
}

fn tls_config(cert: CertificateDer<'static>, key: PrivateKeyDer<'static>) -> Result<Arc<ServerConfig>, String> {
    let mut c = ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| format!("phone server: {e}"))?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .map_err(|e| format!("phone server: {e}"))?;
    c.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(c))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::client::danger::ServerCertVerifier;
    use rustls::client::WebPkiServerVerifier;
    use rustls::pki_types::{ServerName, UnixTime};
    use rustls::RootCertStore;

    fn names(local: &str, a: [u8; 4]) -> Names {
        Names { local: local.into(), addrs: vec![a.into()] }
    }

    /// Whether a client that installed `a` accepts `cert` for `host`.
    fn trusts(a: &Authority, cert: &CertificateDer<'_>, host: &str) -> bool {
        let mut roots = RootCertStore::empty();
        roots.add(CertificateDer::from(a.cert().to_vec())).unwrap();
        let v = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), Arc::new(rustls::crypto::aws_lc_rs::default_provider())).build().unwrap();
        v.verify_server_cert(cert, &[], &ServerName::try_from(host.to_string()).unwrap(), &[], UnixTime::now()).is_ok()
    }

    #[test]
    fn the_authority_is_made_once_and_read_back() {
        let keys = MemoryBox::default();
        let n = names("studio.local", [192, 168, 1, 20]);
        let a = Authority::load_or_make(&keys, &n).unwrap();
        let b = Authority::load_or_make(&keys, &n).unwrap();
        assert_eq!(a.fingerprint(), b.fingerprint());
        assert_eq!(a.fingerprint().len(), 95);
        // One read back still signs what the first one's holder trusts.
        let (leaf, _) = b.sign(&b.leaf_names(&n)).unwrap();
        assert!(trusts(&a, &leaf, "studio.local"));
        assert!(trusts(&a, &leaf, "192.168.1.20"));
        assert!(!trusts(&a, &leaf, "192.168.1.21"));
        let c = Authority::make(&keys, &n).unwrap();
        assert_ne!(a.fingerprint(), c.fingerprint());
        assert!(!trusts(&c, &leaf, "studio.local"));
    }

    #[test]
    fn the_authority_cannot_vouch_for_any_other_site() {
        let a = Authority::make(&MemoryBox::default(), &names("studio.local", [10, 0, 0, 5])).unwrap();
        for host in ["example.com", "other.local"] {
            let (leaf, _) = a.sign(&[SanType::DnsName(host.try_into().unwrap())]).unwrap();
            assert!(!trusts(&a, &leaf, host), "{host}");
        }
        for ip in ["8.8.8.8", "172.32.0.1", "2001:db8::1"] {
            let (leaf, _) = a.sign(&[SanType::IpAddress(ip.parse().unwrap())]).unwrap();
            assert!(!trusts(&a, &leaf, ip), "{ip}");
        }
    }

    #[test]
    fn a_server_certificate_is_due_by_the_calendar() {
        let signed = SystemTime::UNIX_EPOCH + 20_000 * DAY;
        assert!(!due(signed, signed + 59 * DAY));
        assert!(due(signed, signed + 60 * DAY));
        assert!(due(signed, signed - DAY));
    }

    #[test]
    fn a_renamed_mac_keeps_its_addresses_and_is_said_not_to_fit() {
        let keys = MemoryBox::default();
        let a = Authority::make(&keys, &names("studio.local", [10, 0, 0, 5])).unwrap();
        let now = names("studio-2.local", [10, 0, 0, 9]);
        assert!(a.fits(&names("studio.local", [10, 0, 0, 9])));
        assert!(!a.fits(&now));
        let (leaf, _) = a.sign(&a.leaf_names(&now)).unwrap();
        assert!(trusts(&a, &leaf, "10.0.0.9"));
        assert!(!trusts(&a, &leaf, "studio-2.local"));
    }

    #[test]
    fn a_keychain_that_refuses_never_loses_the_authority() {
        struct Locked;
        impl KeyBox for Locked {
            fn read(&self) -> Result<Option<Vec<u8>>, String> {
                Err("locked".into())
            }
            fn write(&self, _: &[u8]) -> Result<(), String> {
                panic!("written over");
            }
        }
        assert_eq!(Authority::load_or_make(&Locked, &names("studio.local", [10, 0, 0, 5])).err().unwrap(), "locked");
        let garbled = MemoryBox::default();
        garbled.write(b"nonsense").unwrap();
        assert!(Authority::load_or_make(&garbled, &names("studio.local", [10, 0, 0, 5])).is_err());
        assert_eq!(garbled.read().unwrap().unwrap(), b"nonsense");
    }
}
