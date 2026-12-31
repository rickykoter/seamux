// The app's build stamps the commit it was built from (SEAMUX_BUILD_SHA),
// which the running app writes to app-build.json at start, so a landing can
// tell that the app now running is the merge (plan landing), and embeds the
// built Vite UI from `app/dist/` so the native Swift WKURLSchemeHandler and
// share guest server can serve it straight from memory.
use std::path::{Path, PathBuf};
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let o = Command::new("git").args(args).output().ok()?;
    o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().to_string())
}

fn mime_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let p = entry.path();
        if p.is_dir() {
            collect_files(root, &p, out);
        } else if p.is_file() {
            if let Ok(rel) = p.strip_prefix(root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                out.push((rel_str, p));
            }
        }
    }
}

fn embed_dist() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let dist = manifest_dir.join("../../dist");
    println!("cargo:rerun-if-changed={}", dist.display());

    let mut files = Vec::new();
    if dist.is_dir() {
        collect_files(&dist, &dist, &mut files);
    }
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let mut code = String::from("pub fn get(path: &str) -> Option<(&'static str, &'static [u8])> {\n");
    code.push_str("    let p = path.trim_start_matches('/');\n");
    code.push_str("    let p = if p.is_empty() { \"index.html\" } else { p };\n");
    code.push_str("    match p {\n");
    for (rel, full) in &files {
        println!("cargo:rerun-if-changed={}", full.display());
        let mime = mime_for(full);
        let abs = std::fs::canonicalize(full).unwrap_or_else(|_| full.clone());
        code.push_str(&format!(
            "        {rel:?} => Some(({mime:?}, include_bytes!({:?}))),\n",
            abs.to_string_lossy()
        ));
    }
    code.push_str("        _ => None,\n    }\n}\n");
    std::fs::write(out_dir.join("embedded_assets.rs"), code).expect("write embedded_assets.rs");
}

fn main() {
    println!("cargo:rerun-if-env-changed=SEAMUX_BUILD_SHA");
    let given = std::env::var("SEAMUX_BUILD_SHA").ok().filter(|s| !s.trim().is_empty());
    if let Some(sha) = given {
        println!("cargo:rustc-env=SEAMUX_BUILD_SHA={}", sha.trim());
    } else {
        let sha = git(&["rev-parse", "HEAD"]).unwrap_or_else(|| "unknown".into());
        let dirty = git(&["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]).is_some_and(|s| !s.is_empty());
        println!("cargo:rustc-env=SEAMUX_BUILD_SHA={sha}{}", if dirty && sha != "unknown" { "-dirty" } else { "" });
    }
    if let Some(dir) = git(&["rev-parse", "--absolute-git-dir"]) {
        for f in ["HEAD", "logs/HEAD", "index"] {
            println!("cargo:rerun-if-changed={dir}/{f}");
        }
    }
    embed_dist();
}
