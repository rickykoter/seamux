//! The Connections page's settings, changed through stand-ins for `claude
//! plugin configure` and `seamux options` that keep the real ones' files, in
//! a temp folder: nothing here reads or writes the person's settings.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use seamux_app::connections::{clean, read, set, state, Env};
use serde_json::{json, Value};

const MARK: &str = "crew plugin options (crew/hooks/options.py)";

struct Rig {
    env: Env,
    dir: PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn script(p: &Path, body: &str) -> String {
    std::fs::write(p, format!("#!/usr/bin/env python3\n{body}")).unwrap();
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p.to_string_lossy().into_owned()
}

/// claude: merges string values into settings.json, as the real one does
/// (booleans kept as booleans). seamux: renders them.
const CLAUDE: &str = r#"
import json,os,sys
assert sys.argv[1:3]==["plugin","configure"] and sys.argv[4]=="--values-stdin", sys.argv
p=os.path.join(os.environ["CLAUDE_CONFIG_DIR"],"settings.json"); d=json.load(open(p)); v=json.load(sys.stdin)
assert all(isinstance(x,str) for x in v.values()), v
o=d.setdefault("pluginConfigs",{}).setdefault(sys.argv[3],{}).setdefault("options",{})
o.update({k:(x=="true" if k in("beads","github_issues") else x) for k,x in v.items()})
json.dump(d,open(p,"w")); print("Configuration saved. Restart Claude Code to apply it.")
"#;
const SEAMUX: &str = r#"
import json,os,sys
a=sys.argv; assert a[1:3]==["options","--from-settings"] and a[4]=="--out" and a[6]=="--adopt", a
o=json.load(open(a[3]))["pluginConfigs"]["crew@seamux"]["options"]; c=json.load(open(a[5])) if os.path.exists(a[5]) else {}
def put(k,on,**m):
    c.pop(k,None)
    if on: c[k]=dict(enabled=True,**m)
put("jira",o.get("jira_site"),site=o.get("jira_site")); put("shortcut",o.get("shortcut_workspace"),workspace=o.get("shortcut_workspace"))
put("github_issues",o.get("github_issues")); put("beads",o.get("beads"))
c["managedBy"]="crew plugin options (crew/hooks/options.py)"; json.dump(c,open(a[5],"w"))
"#;

fn rig(claude: &str, seamux: &str) -> Rig {
    static N: AtomicU32 = AtomicU32::new(0);
    let dir = std::env::temp_dir().join(format!("connections-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("settings.json"), r#"{"model":"opus","enabledPlugins":{"deep-plan@seamux":true,"crew@seamux":true}}"#).unwrap();
    let env = Env {
        claude: script(&dir.join("claude"), claude),
        path: String::new(),
        seamux: script(&dir.join("seamux"), seamux),
        config: dir.clone(),
        integrations: dir.join("integrations.json"),
    };
    Rig { env, dir }
}

fn entry(v: &Value, id: &str) -> Value {
    v.as_array().unwrap().iter().find(|e| e["id"] == id).unwrap().clone()
}

#[test]
fn a_pasted_link_becomes_the_setting() {
    assert_eq!(clean("jira", " https://Acme.atlassian.net/browse/AB-1?x=1 "), Ok("acme.atlassian.net".into()));
    assert_eq!(clean("jira", "acme.atlassian.net"), Ok("acme.atlassian.net".into()));
    assert_eq!(clean("jira", "  "), Ok("".into()));
    for bad in ["acme", "acme atlassian.net", "a..b", "-a.net", "https://"] {
        assert!(clean("jira", bad).unwrap_err().contains("yourco.atlassian.net"), "{bad}");
    }
    assert_eq!(clean("shortcut", "https://app.shortcut.com/acme/story/12/x"), Ok("acme".into()));
    assert_eq!(clean("shortcut", "acme"), Ok("acme".into()));
    assert!(clean("shortcut", "ac me").is_err());
    assert_eq!(clean("beads", ""), Ok("false".into()));
    assert!(clean("beads", "maybe").is_err());
    assert!(clean("main_repo", "/x").is_err(), "only the page's four");
}

#[test]
fn the_state_is_a_list_that_says_what_is_missing() {
    let v = json!({"jira": {"enabled": true, "site": "a.net"}, "shortcut": {"enabled": false, "workspace": "old"}, "beads": {"enabled": true}});
    let s = state(&v, false);
    assert_eq!(entry(&s, "jira"), json!({"id": "jira", "on": true, "value": "a.net", "missing": ""}));
    assert_eq!(entry(&s, "shortcut"), json!({"id": "shortcut", "on": false, "value": "", "missing": ""}));
    assert_eq!(entry(&s, "beads"), json!({"id": "beads", "on": true, "value": "", "missing": "bd"}));
    assert_eq!(entry(&state(&v, true), "beads")["missing"], "");
    assert_eq!(entry(&state(&Value::Null, false), "beads"), json!({"id": "beads", "on": false, "value": "", "missing": ""}));
}

#[test]
fn a_change_keeps_every_other_setting() {
    let r = rig(CLAUDE, SEAMUX);
    set(&r.env, "jira", "https://acme.atlassian.net/").unwrap();
    set(&r.env, "beads", "true").unwrap();
    let now = set(&r.env, "jira", "").unwrap();
    assert!(!entry(&state(&now, true), "jira")["on"].as_bool().unwrap());
    assert!(entry(&state(&now, true), "beads")["on"].as_bool().unwrap());
    let s: Value = serde_json::from_str(&std::fs::read_to_string(r.dir.join("settings.json")).unwrap()).unwrap();
    assert_eq!(s["model"], "opus", "the rest of Claude's settings stays");
}

#[test]
fn the_old_installers_answers_go_along_with_the_first_change() {
    let r = rig(CLAUDE, SEAMUX);
    std::fs::write(&r.env.integrations, r#"{"jira":{"enabled":true,"site":"old.net"},"typesafe":{"enabled":true},"observability":{"enabled":true,"stack":"datadog"},"sweep":{"dormant_days":9}}"#).unwrap();
    let now = set(&r.env, "shortcut", "acme").unwrap();
    assert_eq!(now["jira"]["site"], "old.net");
    assert_eq!(now["shortcut"]["workspace"], "acme");
    assert_eq!(now["typesafe"]["enabled"], true);
    assert_eq!(now["managedBy"], MARK);
    let s: Value = serde_json::from_str(&std::fs::read_to_string(r.dir.join("settings.json")).unwrap()).unwrap();
    let o = &s["pluginConfigs"]["crew@seamux"]["options"];
    assert_eq!((o["observability_stack"].as_str(), o["sweep_dormant_days"].as_str()), (Some("datadog"), Some("9")), "the ones this page does not show, too");
    assert!(set(&r.env, "jira", "").unwrap()["jira"].is_null(), "and off stays off after that");
}

#[test]
fn a_failure_says_why_and_changes_nothing() {
    let r = rig("import sys; sys.stderr.write('Plugin not found\\n'); sys.exit(1)", SEAMUX);
    assert_eq!(set(&r.env, "beads", "true").unwrap_err(), "Claude didn't save it: Plugin not found");
    assert_eq!(read(&r.env), Value::Null);

    let r = rig(CLAUDE, "import sys; sys.stderr.write('crew options: cannot write x: denied\\n')");
    assert!(set(&r.env, "beads", "true").unwrap_err().ends_with("crew options: cannot write x: denied"));

    let r = rig(CLAUDE, "");
    assert!(set(&r.env, "beads", "true").unwrap_err().contains("crew apply"), "a save the file does not show is not called saved");

    let r = rig(CLAUDE, SEAMUX);
    std::fs::write(r.dir.join("settings.json"), r#"{"enabledPlugins":{"crew@seamux":false}}"#).unwrap();
    assert!(set(&r.env, "beads", "true").unwrap_err().contains("install.sh"));
}

#[test]
fn claude_is_found_where_only_the_login_shell_looks() {
    let mut r = rig(CLAUDE, SEAMUX);
    script(&r.dir.join("claude-only-here"), CLAUDE);
    r.env.claude = "claude-only-here".into();
    assert!(set(&r.env, "beads", "true").unwrap_err().contains("could not run"));
    r.env.path = format!("{}:{}", r.dir.display(), std::env::var("PATH").unwrap());
    set(&r.env, "beads", "true").unwrap();
}
