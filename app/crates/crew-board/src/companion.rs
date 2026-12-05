//! The companion: where the house opens a page beside an agent (an ask, a
//! plan's working page, a lookout review, the Wake). On the seamux app's
//! tmux there is no browser pane to split, so a page goes to the default
//! browser; the app frames its own pages in its Dock.
//!
//! ```text
//! seamux companion open <url> --key <key> [--workspace ws] [--surface s] [--focus]
//! ```

/// A key names a page's tab: lower case, digits, `.`, `_`, `-`, after a letter.
/// `pane` and `fit` were the old pane's keep names, so no tab may take them.
pub fn key_ok(key: &str) -> bool {
    let mut c = key.chars();
    key != "pane" && key != "fit"
        && c.next().is_some_and(|f| f.is_ascii_lowercase())
        && key.len() <= 96
        && key.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ".-_".contains(ch))
}

/// A page the companion may show: one the intent server serves on loopback
/// (`http://127.0.0.1:<port>/…` or `localhost`), or a local file. The host is
/// read up to the path, so `http://127.0.0.1:80@elsewhere/` is refused.
pub fn url_ok(url: &str) -> bool {
    if let Some(rest) = url.strip_prefix("file://") {
        return rest.starts_with('/');
    }
    let Some(rest) = url.strip_prefix("http://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let Some((name, port)) = host.split_once(':') else { return false };
    (name == "127.0.0.1" || name == "localhost") && !port.is_empty() && port.chars().all(|c| c.is_ascii_digit())
}

/// One of this server's own pages (loopback http only), in the default browser.
pub fn open_in_browser(url: &str) -> Result<String, String> {
    let loopback = ["http://127.0.0.1:", "http://localhost:"].iter().any(|p| url.starts_with(p));
    if !loopback || url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\') || url.contains('@') {
        return Err(format!("not one of this server's pages: {url:?}"));
    }
    if crate::act::run_ok("open", &[url], None) {
        Ok("browser".into())
    } else {
        Err("the browser did not open".into())
    }
}

/// Show `url` under `key`: checks the key, then opens the page in the
/// default browser. `ws`, `caller` and `focus` name where the page was asked
/// for; the browser needs none of them. Returns "browser".
pub fn open(url: &str, key: &str, _ws: &str, _caller: &str, _focus: bool) -> Result<String, String> {
    if !key_ok(key) {
        return Err(format!("not a companion key: {key:?}"));
    }
    open_in_browser(url)
}

const USAGE: &str = "usage: seamux companion open <url> --key <key> [--workspace ws] [--surface s] [--focus]";

/// `seamux companion open <url> --key K [--workspace W] [--surface S] [--focus]`.
/// Exit 0 with where it opened; 1 with the reason; 2 on usage.
pub fn main(args: &[String]) -> i32 {
    let mut it = args.iter();
    if it.next().map(String::as_str) != Some("open") {
        eprintln!("{USAGE}");
        return 2;
    }
    let (mut url, mut key, mut ws, mut surface, mut focus) = (String::new(), String::new(), String::new(), String::new(), false);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--key" => key = it.next().cloned().unwrap_or_default(),
            "--workspace" => ws = it.next().cloned().unwrap_or_default(),
            "--surface" => surface = it.next().cloned().unwrap_or_default(),
            "--focus" => focus = true,
            other if url.is_empty() && !other.starts_with("--") => url = other.to_string(),
            _ => {
                eprintln!("{USAGE}");
                return 2;
            }
        }
    }
    if url.is_empty() || key.is_empty() {
        eprintln!("{USAGE}");
        return 2;
    }
    if !url_ok(&url) {
        eprintln!("seamux companion: only loopback pages and local files open in the companion, not {url:?}");
        return 1;
    }
    match open(&url, &key, &ws, &surface, focus) {
        Ok(sid) => {
            println!("{sid}");
            0
        }
        Err(e) => {
            eprintln!("seamux companion: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn companion_keys_name_a_page() {
        for k in ["ask-20261022-031500-ab12", "plan-seamux-views", "review-seamux-views-inc1", "wake", "wake-view"] {
            assert!(key_ok(k), "{k}");
        }
        for k in ["", "Plan-x", "plan/x", "../x", "-x", "plan x", &"x".repeat(97)] {
            assert!(!key_ok(k), "{k}");
        }
        assert!(!key_ok("pane") && !key_ok("fit"), "the old pane's keep names");
    }

    #[test]
    fn companion_cli_refuses_usage_and_remote_urls() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(main(&s(&[])), 2);
        assert_eq!(main(&s(&["open", "--key", "plan-a"])), 2, "no url");
        assert_eq!(main(&s(&["open", "http://127.0.0.1:1/plan/a"])), 2, "no key");
        assert_eq!(main(&s(&["open", "https://evil.example/x", "--key", "plan-a"])), 1);
        assert_eq!(main(&s(&["open", "http://127.0.0.1:80@evil.example/x", "--key", "plan-a"])), 1, "userinfo");
        for ok in ["http://127.0.0.1:7345/plan/a", "http://localhost:1/ask/x?t=1", "file:///tmp/plan.html"] {
            assert!(url_ok(ok), "{ok}");
        }
        for bad in ["http://127.0.0.1.evil.example:80/", "http://127.0.0.1:80@h/", "http://127.0.0.1/", "http://127.0.0.1:x/", "file:relative", "https://127.0.0.1:1/"] {
            assert!(!url_ok(bad), "{bad}");
        }
    }
}
