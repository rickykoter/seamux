//! phone.json: whether phone access is on, and the phones that are paired.
//! It holds only a hash of each phone's token, so reading the file lets
//! nobody in.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crew_board::server::ct_eq;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Paired {
    pub id: String,
    /// What the phone called itself.
    pub name: String,
    /// SHA-256 of its token, in hex.
    pub hash: String,
    /// Seconds since 1970.
    pub paired_at: u64,
    #[serde(default)]
    pub seen_at: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Saved {
    pub on: bool,
    #[serde(default)]
    pub phones: Vec<Paired>,
}

impl Saved {
    /// The phone `token` belongs to. Every hash is compared, in constant time.
    pub fn phone_of(&self, token: &str) -> Option<&Paired> {
        let h = hash(token);
        self.phones.iter().fold(None, |hit, p| if ct_eq(&h, &p.hash) { Some(p) } else { hit })
    }
}

pub fn hash(token: &str) -> String {
    Sha256::digest(token.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Clone)]
pub struct Store {
    path: PathBuf,
}

impl Store {
    pub fn at(path: impl Into<PathBuf>) -> Store {
        Store { path: path.into() }
    }

    /// The app's own, with this Mac's other crew settings.
    pub fn default_path() -> PathBuf {
        crew_core::home::crew_local().join("phone.json")
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Off and empty when there is no file. One that can't be read is an
    /// error, and is left as it is.
    pub fn load(&self) -> Result<Saved, String> {
        let say = |e: String| format!("{} can't be read: {e}. Fix or delete it to use phone access.", self.path.display());
        match std::fs::read(&self.path) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| say(e.to_string())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Saved::default()),
            Err(e) => Err(say(e.to_string())),
        }
    }

    pub fn save(&self, s: &Saved) -> Result<(), String> {
        use std::os::unix::fs::PermissionsExt;
        let body = serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?;
        crew_core::py::write_atomic(&self.path, &body)
            .and_then(|()| std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600)))
            .map_err(|e| format!("{} could not be written: {e}", self.path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_file_is_off_and_a_broken_one_is_an_error_left_alone() {
        let dir = std::env::temp_dir().join(format!("seamux-phone-store-{}", std::process::id()));
        let s = Store::at(dir.join("phone.json"));
        assert_eq!(s.load().unwrap(), Saved::default());
        let phone = Paired { id: "a".into(), name: "Pixel".into(), hash: hash("secret"), paired_at: 1, seen_at: 0 };
        let saved = Saved { on: true, phones: vec![phone] };
        s.save(&saved).unwrap();
        assert_eq!(s.load().unwrap(), saved);
        assert!(!std::fs::read_to_string(s.path()).unwrap().contains("secret"));
        assert_eq!(saved.phone_of("secret").unwrap().id, "a");
        assert!(saved.phone_of("Secret").is_none() && saved.phone_of("").is_none());
        std::fs::write(s.path(), "{ on").unwrap();
        assert!(s.load().is_err());
        assert_eq!(std::fs::read_to_string(s.path()).unwrap(), "{ on");
        let _ = std::fs::remove_dir_all(dir);
    }
}
