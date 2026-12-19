//! The indexer on one fixture: a session in a real git checkout writes a
//! scratchpad note, a doc, source, a file under ~, an image and a /tmp
//! redirect, commits (printed and quiet), publishes, runs a subagent and
//! leaves plan, review and ask records. Every kind lands; then an appended
//! chunk, a run that reads nothing, backfill, and the lock. (The rows were
//! once compared field by field with the retired artifacts.py's; the CLI's bytes are
//! held to goldens in crew/tools/artifacts_probe.py since it was retired.)

use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

static ENV: Mutex<()> = Mutex::new(());

struct Fx {
    root: PathBuf,
    ws: String,
    tr: String,
    sp: String,
}

impl Drop for Fx {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn git(ws: &str, args: &[&str]) -> String {
    let o = Command::new("git").arg("-C").arg(ws).args(args).output().unwrap();
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8(o.stdout).unwrap().trim().to_string()
}

fn jl(path: &str, lines: &[Value]) {
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
    for l in lines {
        writeln!(f, "{l}").unwrap();
    }
}

fn now_iso(offset: i64) -> String {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as f64;
    crew_store::iso(t + offset as f64)
}

fn fixture(name: &str) -> Fx {
    let base = std::env::temp_dir().canonicalize().unwrap();
    let root = base.join(format!("crew-store-ix-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let home = root.join("home");
    let faketmp = root.join("faketmp");
    let scratch = faketmp.join("claude-501");
    std::env::set_var("HOME", &home);
    std::env::set_var("CREW_SCRATCH_BASE", &scratch);
    std::env::set_var("CREW_TEMP_ROOTS", format!("{}/:/private/tmp/", s(&faketmp)));
    std::env::set_var("GIT_CONFIG_GLOBAL", "/dev/null");
    std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    std::env::remove_var("CREW_DURABLE_DIR");
    std::env::remove_var("CREW_HOME");

    let ws = s(&home.join("code/shop"));
    std::fs::create_dir_all(format!("{ws}/docs")).unwrap();
    std::fs::create_dir_all(home.join("notes")).unwrap();
    git(&ws, &["init", "-q", "-b", "main"]);
    git(&ws, &["config", "user.email", "probe@example.com"]);
    git(&ws, &["config", "user.name", "probe"]);
    std::fs::write(format!("{ws}/docs/guide.md"), "# Guide\n").unwrap();
    git(&ws, &["add", "."]);
    git(&ws, &["commit", "-q", "-m", "Add guide"]);
    let sha = git(&ws, &["rev-parse", "HEAD"]);
    git(&ws, &["remote", "add", "origin", "git@github.com:octo/shop.git"]);

    let proj = "-probe-code-shop";
    let sess = "11111111-2222-3333-4444-555555555555";
    let pdir = home.join(".claude/projects").join(proj);
    std::fs::create_dir_all(pdir.join(sess).join("subagents")).unwrap();
    let sp = s(&scratch.join(proj).join(sess).join("scratchpad"));
    std::fs::create_dir_all(format!("{sp}/repo/.git")).unwrap();
    std::fs::write(format!("{sp}/notes.md"), "notes").unwrap();
    std::fs::write(format!("{sp}/stray.py"), "print(1)").unwrap();
    std::fs::write(format!("{sp}/shot.png"), "png").unwrap();
    std::fs::write(format!("{sp}/walkthrough.webm"), "webm").unwrap();
    std::fs::write(format!("{sp}/repo/.git/HEAD"), "ref").unwrap();
    let tr = s(&pdir.join(format!("{sess}.jsonl")));

    let base = json!({"cwd": ws, "sessionId": sess, "gitBranch": "main"});
    let with = |extra: Value| {
        let mut b = base.clone();
        for (k, v) in extra.as_object().unwrap() {
            b[k] = v.clone();
        }
        b
    };
    let user = |ts: &str, text: Value| with(json!({"type": "user", "timestamp": ts, "message": {"role": "user", "content": text}}));
    let use_ = |ts: &str, id: &str, name: &str, inp: Value| {
        with(json!({"type": "assistant", "timestamp": ts, "message": {"role": "assistant",
            "content": [{"type": "tool_use", "id": id, "name": name, "input": inp}]}}))
    };
    let result = |ts: &str, id: &str, tur: Value| {
        with(json!({"type": "user", "timestamp": ts, "toolUseResult": tur, "message": {"role": "user",
            "content": [{"type": "tool_result", "tool_use_id": id, "content": "ok"}]}}))
    };
    let p1 = format!("<system-reminder>secret</system-reminder>Draft the shop guide, notes ✓{}", " word".repeat(200));
    jl(&tr, &[
        user("2020-01-01T10:00:00.000Z", json!(p1)),
        use_("2020-01-01T10:00:01.000Z", "u1", "Write", json!({"file_path": format!("{sp}/notes.md"), "content": "x"})),
        use_("2020-01-01T10:00:02.000Z", "u2", "Write", json!({"file_path": format!("{ws}/docs/guide.md"), "content": "x"})),
        use_("2020-01-01T10:00:03.000Z", "u3", "Write", json!({"file_path": format!("{ws}/src/app.py"), "content": "x"})),
        use_("2020-01-01T10:00:04.000Z", "u4", "Write", json!({"file_path": s(&home.join("notes/todo.txt")), "content": "x"})),
        use_("2020-01-01T10:00:05.000Z", "u5", "Write", json!({"file_path": s(&pdir.join("memo.md")), "content": "x"})),
        use_("2020-01-01T10:00:06.000Z", "u6", "Write", json!({"file_path": format!("{ws}/shot.PNG"), "content": "x"})),
        use_("2020-01-01T10:00:07.000Z", "u7", "Bash", json!({"command": "echo hi > /tmp/ix-out.log; echo x > $S/hidden.txt"})),
        json!("a bare string line"),
        with(json!({"type": "assistant", "timestamp": "2020-01-01T10:00:09.000Z",
            "message": {"content": [{"type": "tool_use", "id": "u8", "name": "Write", "input": "not a dict"}]}})),
        use_("2020-01-01T10:00:10.000Z", "u9", "Bash", json!({"command": "git commit -m 'Add guide'"})),
        result("2020-01-01T10:00:11.000Z", "u9", json!({"stdout": format!("[main {}] Add guide\n 1 file changed, 1 insertion(+)\n", &sha[..7]), "stderr": ""})),
        use_("2020-01-01T10:00:12.000Z", "u10", "Bash", json!({"command": "python3 fixture_probe.py"})),
        result("2020-01-01T10:00:13.000Z", "u10", json!({"stdout": "[main (root-commit) 1a2b3c4] init\n 1 file changed\n", "stderr": ""})),
        user("2099-01-01T10:00:00.000Z", json!([{"type": "text", "text": "<command-name>/publish</command-name><command-args>the guide</command-args>"}])),
        use_("2099-01-01T10:00:01.000Z", "u11", "Artifact", json!({"file_path": format!("{ws}/docs/guide.md")})),
        result("2099-01-01T10:00:02.000Z", "u11", json!({"url": "https://claude.ai/code/artifact/abc-123", "path": format!("{ws}/docs/guide.md"), "title": "Shop guide"})),
    ]);
    // The malformed line, raw.
    std::fs::OpenOptions::new().append(true).open(&tr).unwrap().write_all(b"{not json\n").unwrap();
    jl(&s(&pdir.join(sess).join("subagents/agent-a1.jsonl")), &[
        with(json!({"type": "user", "timestamp": "2020-01-01T10:05:00.000Z", "isSidechain": true, "message": {"content": "subagent task"}})),
        use_("2020-01-01T10:05:01.000Z", "s1", "Write", json!({"file_path": format!("{sp}/summary.txt"), "content": "x"})),
    ]);

    let dp = home.join(".claude/deep-plan/state");
    std::fs::create_dir_all(&dp).unwrap();
    std::fs::write(dp.join("shop-guide.json"), json!({"slug": "shop-guide", "root": ws, "session": sess,
        "log": [{"at": 1600000000123i64}, {"at": 1600000500000i64}, {"what": "no at"}]}).to_string()).unwrap();
    std::fs::write(dp.join("broken.json"), "{oops").unwrap();
    let plans = home.join(".claude/plans");
    std::fs::create_dir_all(plans.join("reviews")).unwrap();
    std::fs::create_dir_all(plans.join("asks")).unwrap();
    std::fs::write(plans.join("shop-guide.md"), "intro\n# Write the shop guide  \n").unwrap();
    std::fs::write(plans.join("reviews/shop-inc1.json"), json!({"title": "shop · 1", "createdAt": "2020-02-01T00:00:00.000Z",
        "source": {"root": ws, "branch": "main"}}).to_string()).unwrap();
    std::fs::write(plans.join("reviews/shop-inc1.html"), "<p>").unwrap();
    std::fs::write(plans.join("reviews/shop-inc1.rows.json"), "{}").unwrap();
    std::fs::write(plans.join("reviews/wake-abcdef1.json"), json!({"source": {"root": ws}}).to_string()).unwrap();
    std::fs::write(plans.join("asks/a1.json"), json!({"cwd": ws, "created": "2020-03-01T00:00:00.000Z",
        "header": "Scope", "question": "Which pages?"}).to_string()).unwrap();
    std::fs::write(plans.join("asks/a2.json"), json!({"cwd": ws, "question": 5}).to_string()).unwrap();

    Fx { root, ws, tr, sp }
}

/// Every row (minus id) and cursor of a database, as comparable JSON.
fn dump(db: &str) -> (Vec<Value>, Vec<Value>) {
    let c = rusqlite::Connection::open(db).unwrap();
    let mut st = c.prepare("SELECT * FROM artifacts ORDER BY ws, kind, locator").unwrap();
    let rows = st
        .query_map([], |r| {
            let mut v = crew_store::Row::from_sql(r)?.to_json();
            v.as_object_mut().unwrap().remove("id");
            Ok(v)
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let mut st = c.prepare("SELECT transcript, offset, size, mtime FROM cursors ORDER BY transcript").unwrap();
    let curs = st
        .query_map([], |r| {
            Ok(json!([r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, f64>(3)?]))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    (rows, curs)
}

fn rs_index(dir: &str) -> usize {
    std::env::set_var("CREW_DURABLE_DIR", dir);
    let n = crew_store::index().unwrap();
    std::env::remove_var("CREW_DURABLE_DIR");
    n
}

#[test]
fn the_index_finds_every_kind() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture("same");
    let pb = s(&f.root.join("rs"));
    let n = rs_index(&pb);
    let (rows, curs) = dump(&format!("{pb}/artifacts.db"));
    assert!(n >= rows.len() && !rows.is_empty(), "index counts every row it wrote ({n} for {})", rows.len());
    assert!(!curs.is_empty(), "the transcript has a cursor");
    let kinds: Vec<&str> = rows.iter().map(|r| r["kind"].as_str().unwrap()).collect();
    for k in ["temp", "doc", "file", "image", "video", "commit", "artifact", "plan", "review", "ask"] {
        assert!(kinds.contains(&k), "no {k} row in {kinds:?}");
    }
    assert!(rows.iter().all(|r| !r["locator"].as_str().unwrap().ends_with("1a2b3c4")), "a fixture's commit line is not a commit");

    // An appended chunk: the prompt in flight before the offset, a quiet
    // commit found by HEAD's time, a kept-then-rewritten temp file.
    std::fs::write(format!("{}/docs/q.md", f.ws), "q").unwrap();
    git(&f.ws, &["add", "."]);
    git(&f.ws, &["commit", "-q", "-m", "Quiet and silent"]);
    let now = now_iso(0);
    let base = json!({"cwd": f.ws, "sessionId": "11111111-2222-3333-4444-555555555555", "gitBranch": "main"});
    let mut a = base.clone();
    a["type"] = json!("assistant");
    a["timestamp"] = json!(now);
    a["message"] = json!({"content": [{"type": "tool_use", "id": "u20", "name": "Bash", "input": {"command": "git -C . commit -q -F -"}}]});
    let mut r = base.clone();
    r["type"] = json!("user");
    r["timestamp"] = json!(now);
    r["toolUseResult"] = json!({"stdout": "", "stderr": ""});
    r["message"] = json!({"content": [{"type": "tool_result", "tool_use_id": "u20"}]});
    let mut w = base.clone();
    w["type"] = json!("assistant");
    w["timestamp"] = json!(now);
    w["message"] = json!({"content": [{"type": "tool_use", "id": "u21", "name": "Write", "input": {"file_path": format!("{}/docs/later.md", f.ws)}}]});
    // A recording a command saved in the workspace, which no Write names.
    std::fs::create_dir_all(format!("{}/docs/demo", f.ws)).unwrap();
    std::fs::write(format!("{}/docs/demo/checkout.mp4", f.ws), "mp4").unwrap();
    let mut rec = base.clone();
    rec["type"] = json!("assistant");
    rec["timestamp"] = json!(now);
    rec["message"] = json!({"content": [{"type": "tool_use", "id": "u22", "name": "Bash", "input": {"command": "node rec.mjs docs/demo/checkout.mp4"}}]});
    let mut recd = base.clone();
    recd["type"] = json!("user");
    recd["timestamp"] = json!(now);
    recd["toolUseResult"] = json!({"stdout": "saved", "stderr": ""});
    recd["message"] = json!({"content": [{"type": "tool_result", "tool_use_id": "u22"}]});
    jl(&f.tr, &[a, r, w, rec, recd]);
    std::fs::write(format!("{}/late.txt", f.sp), "late").unwrap();
    assert!(rs_index(&pb) > 0, "the appended chunk adds rows");
    let (rows, _) = dump(&format!("{pb}/artifacts.db"));
    assert!(rows.iter().any(|r| r["title"] == "Quiet and silent"));
    let mut videos: Vec<&str> = rows.iter().filter(|r| r["kind"] == "video").map(|r| r["title"].as_str().unwrap()).collect();
    videos.sort();
    assert_eq!(videos, vec!["checkout.mp4", "walkthrough.webm"], "a scratchpad video and one saved in the workspace");
    let later = rows.iter().find(|r| r["locator"].as_str().unwrap().ends_with("later.md")).unwrap();
    // Written now, between the 2020 prompt and the 2099 one: the 2020 prompt
    // was in flight, and it sits before the cursor's offset.
    assert!(later["prompt"].as_str().unwrap().starts_with("Draft the shop guide, notes ✓ word"));
    let publish = rows.iter().find(|r| r["kind"] == "artifact").unwrap();
    assert_eq!(publish["prompt"], "/publish the guide");

    // Nothing moved: a second run reads nothing and changes nothing.
    let before = dump(&format!("{pb}/artifacts.db"));
    assert_eq!(rs_index(&pb), 0);
    assert_eq!(dump(&format!("{pb}/artifacts.db")), before);

    // Backfill keeps every row and id.
    let before = dump(&format!("{pb}/artifacts.db")).0;
    std::env::set_var("CREW_DURABLE_DIR", &pb);
    crew_store::backfill().unwrap();
    std::env::remove_var("CREW_DURABLE_DIR");
    assert_eq!(dump(&format!("{pb}/artifacts.db")).0, before);
}

#[test]
fn a_held_lock_makes_index_busy() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture("lock");
    let dir = s(&f.root.join("crew"));
    std::fs::create_dir_all(&dir).unwrap();
    // Another process takes the lock (plain python3's flock) and holds it
    // until stdin closes.
    let mut holder = Command::new("python3")
        .arg("-c")
        .arg("import fcntl, sys; f = open(sys.argv[1], 'a'); fcntl.flock(f, fcntl.LOCK_EX); print('held', flush=True); sys.stdin.read()")
        .arg(format!("{dir}/index.lock"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    std::io::BufRead::read_line(&mut std::io::BufReader::new(holder.stdout.take().unwrap()), &mut line).unwrap();
    assert_eq!(line.trim(), "held");
    std::env::set_var("CREW_DURABLE_DIR", &dir);
    assert!(matches!(crew_store::index(), Err(crew_store::Error::Busy)));
    assert!(Path::new(&format!("{dir}/index.lock.again")).exists());
    drop(holder.stdin.take());
    holder.wait().unwrap();
    // The next run takes the lock and consumes the marker.
    crew_store::index().unwrap();
    assert!(!Path::new(&format!("{dir}/index.lock.again")).exists());
    std::env::remove_var("CREW_DURABLE_DIR");
}

/// Pull requests and issues a session linked: one row a link, made or named,
/// the made one titled from `gh pr create --title`, a later mention leaving
/// that title alone.
#[test]
fn github_links_become_rows() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture("links");
    let db = s(&f.root.join("rs"));
    rs_index(&db);
    let base = json!({"cwd": f.ws, "sessionId": "11111111-2222-3333-4444-555555555555", "gitBranch": "main"});
    let at = |extra: Value| {
        let mut b = base.clone();
        for (k, v) in extra.as_object().unwrap() {
            b[k] = v.clone();
        }
        b
    };
    let said = |ts: &str, text: &str| at(json!({"type": "assistant", "timestamp": ts, "message": {"content": [{"type": "text", "text": text}]}}));
    jl(&f.tr, &[
        said("2030-01-01T10:00:00.000Z", "See https://github.com/acme/shop/pull/7 and https://github.com/acme/shop/pull/7/files, then https://github.com/acme/shop/issues/3#issuecomment-1."),
        at(json!({"type": "assistant", "timestamp": "2030-01-01T10:00:01.000Z", "message": {"content": [{"type": "tool_use", "id": "g1", "name": "Bash",
            "input": {"command": "gh pr create --base main --title \"Add the cart\" --body-file b.md"}}]}})),
        at(json!({"type": "user", "timestamp": "2030-01-01T10:00:02.000Z", "toolUseResult": {"stdout": "https://github.com/acme/shop/pull/8\n", "stderr": ""},
            "message": {"content": [{"type": "tool_result", "tool_use_id": "g1"}]}})),
        said("2030-01-01T10:00:03.000Z", "Opened https://github.com/acme/shop/pull/8 for you; not https://example.com/pull/9."),
    ]);
    rs_index(&db);
    let (rows, _) = dump(&format!("{db}/artifacts.db"));
    let links: Vec<(&str, &str, &str)> = rows
        .iter()
        .filter(|r| r["kind"] == "pr" || r["kind"] == "issue")
        .map(|r| (r["kind"].as_str().unwrap(), r["locator"].as_str().unwrap(), r["title"].as_str().unwrap()))
        .collect();
    assert_eq!(links, vec![
        ("issue", "https://github.com/acme/shop/issues/3", ""),
        ("pr", "https://github.com/acme/shop/pull/7", ""),
        ("pr", "https://github.com/acme/shop/pull/8", "Add the cart"),
    ]);
    let made = rows.iter().find(|r| r["locator"] == "https://github.com/acme/shop/pull/8").unwrap();
    assert_eq!(made["url"], "https://github.com/acme/shop/pull/8");
    assert_eq!(made["path"], "");
}

#[test]
fn gh_pr_create_marks_the_pr_it_made() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture("made");
    let db = s(&f.root.join("rs"));
    rs_index(&db);
    let base = json!({"cwd": f.ws, "sessionId": "11111111-2222-3333-4444-555555555555", "gitBranch": "main"});
    let at = |extra: Value| {
        let mut b = base.clone();
        for (k, v) in extra.as_object().unwrap() {
            b[k] = v.clone();
        }
        b
    };
    let bash = |ts: &str, id: &str, cmd: &str| at(json!({"type": "assistant", "timestamp": ts, "message": {"content": [{"type": "tool_use", "id": id, "name": "Bash", "input": {"command": cmd}}]}}));
    let out = |ts: &str, id: &str, stdout: &str| at(json!({"type": "user", "timestamp": ts, "toolUseResult": {"stdout": stdout, "stderr": ""},
        "message": {"content": [{"type": "tool_result", "tool_use_id": id}]}}));
    let said = |ts: &str, text: &str| at(json!({"type": "assistant", "timestamp": ts, "message": {"content": [{"type": "text", "text": text}]}}));
    jl(&f.tr, &[
        // No --title: still made here.
        bash("2030-02-01T10:00:00.000Z", "m1", "gh pr create --fill"),
        out("2030-02-01T10:00:01.000Z", "m1", "https://github.com/acme/shop/pull/21\n"),
        // A chained command: only the first PR it printed is the one it made.
        bash("2030-02-01T10:01:00.000Z", "m2", "gh pr create -f && echo done && open https://github.com/acme/shop/pull/4"),
        out("2030-02-01T10:01:01.000Z", "m2", "https://github.com/acme/shop/pull/22\nhttps://github.com/acme/shop/pull/4\n"),
        // A create beside a gh pr list: its output is not only its own, so nothing is made.
        bash("2030-02-01T10:01:30.000Z", "m5", "gh pr create -f; gh pr list"),
        out("2030-02-01T10:01:31.000Z", "m5", "https://github.com/acme/shop/pull/40\n"),
        // A PR only viewed is not made here.
        bash("2030-02-01T10:02:00.000Z", "m3", "gh pr view 6"),
        out("2030-02-01T10:02:01.000Z", "m3", "https://github.com/acme/shop/pull/6\n"),
        // An issue a gh issue create printed is not a PR.
        bash("2030-02-01T10:03:00.000Z", "m4", "gh issue create --title x"),
        out("2030-02-01T10:03:01.000Z", "m4", "https://github.com/acme/shop/issues/30\n"),
    ]);
    rs_index(&db);
    // A later mention of a made PR keeps it made.
    jl(&f.tr, &[said("2030-02-01T11:00:00.000Z", "Back to https://github.com/acme/shop/pull/21 now.")]);
    rs_index(&db);
    std::env::set_var("CREW_DURABLE_DIR", &db);
    let made = crew_store::made_prs(&f.ws).unwrap();
    std::env::remove_var("CREW_DURABLE_DIR");
    assert_eq!(made, vec!["https://github.com/acme/shop/pull/22", "https://github.com/acme/shop/pull/21"]);
}

#[test]
fn v2_to_v3_adds_made_and_keeps_every_row() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture("v3");
    let dir = s(&f.root.join("v2"));
    std::fs::create_dir_all(&dir).unwrap();
    // A v2 store: a current one made, then its made column dropped and its
    // version set back, with a derived row, a kept row and a cursor.
    std::env::set_var("CREW_DURABLE_DIR", &dir);
    drop(crew_store::connect().unwrap());
    std::env::remove_var("CREW_DURABLE_DIR");
    {
        let c = rusqlite::Connection::open(format!("{dir}/artifacts.db")).unwrap();
        c.execute_batch(
            "ALTER TABLE artifacts DROP COLUMN made;
             UPDATE meta SET version = 2;
             INSERT INTO artifacts(ws, kind, locator) VALUES ('/w', 'pr', 'https://github.com/a/b/pull/1');
             INSERT INTO artifacts(ws, kind, locator, kept_at) VALUES ('/w', 'temp', '/tmp/x', '2020-01-01');
             INSERT INTO cursors(transcript, offset) VALUES ('/t.jsonl', 10);",
        )
        .unwrap();
    }
    std::env::set_var("CREW_DURABLE_DIR", &dir);
    let c = crew_store::connect().unwrap();
    std::env::remove_var("CREW_DURABLE_DIR");
    let v: i64 = c.query_row("SELECT version FROM meta", [], |r| r.get(0)).unwrap();
    assert_eq!(v, crew_store::VERSION);
    let kinds: Vec<(String, String)> = c
        .prepare("SELECT kind, made FROM artifacts ORDER BY kind").unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
        .collect::<Result<_, _>>().unwrap();
    assert_eq!(kinds, vec![("pr".to_string(), String::new()), ("temp".to_string(), String::new())],
               "every row stays (its transcript may be gone), with made ''");
    let curs: i64 = c.query_row("SELECT COUNT(*) FROM cursors", [], |r| r.get(0)).unwrap();
    assert_eq!(curs, 0, "cursors are dropped so the next index backfills made");
}

#[test]
fn charts_show_only_for_workspaces_that_made_or_referenced_them() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture("charts-ws");
    let home = f.root.join("home");
    let db = s(&f.root.join("charts-db"));
    std::fs::create_dir_all(&db).unwrap();

    // Two git worktrees sharing the main checkout's hidden .chartroom/.
    let wt_a = s(&home.join("code/shop-wt-a"));
    let wt_b = s(&home.join("code/shop-wt-b"));
    git(&f.ws, &["worktree", "add", "-q", "-b", "feat-a", &wt_a]);
    git(&f.ws, &["worktree", "add", "-q", "-b", "feat-b", &wt_b]);

    let cdir = format!("{}/.chartroom", f.ws);
    let cr = s(&home.join(".claude/chartroom"));
    std::fs::create_dir_all(&cr).unwrap();
    for (id, json_body) in [
        ("made-in-a", r#"{"id":"made-in-a","title":"Made in A","created":"2026-11-27T10:00:00.000Z","updated":"2026-11-27T10:00:00.000Z"}"#),
        ("made-in-b", r#"{"id":"made-in-b","title":"Made in B","created":"2026-11-27T10:05:00.000Z","updated":"2026-11-27T10:05:00.000Z"}"#),
        ("kept-in-a", r#"{"id":"kept-in-a","title":"Kept in A","session":"sess-keep-a","created":"2026-11-27T10:10:00.000Z","updated":"2026-11-27T10:10:00.000Z"}"#),
        ("stray-old", r#"{"id":"stray-old","title":"Old stray chart","created":"2026-11-20T10:00:00.000Z","updated":"2026-11-20T10:00:00.000Z"}"#),
    ] {
        std::fs::create_dir_all(format!("{cdir}/{id}")).unwrap();
        std::fs::write(format!("{cdir}/{id}/chart.json"), json_body).unwrap();
    }
    // rooms.json lists the shared .chartroom/ with top = wt_b (as if wt_b last ran `chartroom open`).
    std::fs::write(
        format!("{cr}/rooms.json"),
        json!({"0123456789ab": {"dir": cdir, "top": wt_b, "mode": "hidden"}}).to_string(),
    )
    .unwrap();
    // origins.json records made-in-b as created in wt_b (e.g. from a terminal or chartroom new).
    std::fs::write(
        format!("{cr}/origins.json"),
        json!({"0123456789ab/made-in-b": wt_b}).to_string(),
    )
    .unwrap();

    // Transcript in wt_a makes `made-in-a` via Bash; another session in wt_a has no artifacts
    // except its transcript's cwd so `kept-in-a` (via chart.json session) maps to wt_a.
    let pdir_a = home.join(".claude/projects/-probe-shop-wt-a");
    std::fs::create_dir_all(&pdir_a).unwrap();
    let tr_a = s(&pdir_a.join("sess-a.jsonl"));
    jl(&tr_a, &[
        json!({"cwd": wt_a, "sessionId": "sess-a", "type": "user", "timestamp": "2026-11-27T09:59:00.000Z", "message": {"role": "user", "content": "Make a chart"}}),
        json!({"cwd": wt_a, "sessionId": "sess-a", "type": "assistant", "timestamp": "2026-11-27T10:00:00.000Z",
            "message": {"content": [{"type": "tool_use", "id": "c1", "name": "Bash", "input": {"command": "chartroom new ux \"Made in A\""}}]}}),
        json!({"cwd": wt_a, "sessionId": "sess-a", "type": "user", "timestamp": "2026-11-27T10:00:01.000Z",
            "toolUseResult": {"stdout": "made made-in-a (ux) in .chartroom/made-in-a\n", "stderr": ""},
            "message": {"content": [{"type": "tool_result", "tool_use_id": "c1", "content": "ok"}]}}),
    ]);
    let tr_keep_a = s(&pdir_a.join("sess-keep-a.jsonl"));
    jl(&tr_keep_a, &[
        json!({"cwd": wt_a, "sessionId": "sess-keep-a", "type": "user", "timestamp": "2026-11-27T10:09:00.000Z", "message": {"role": "user", "content": "Draw a visual"}}),
    ]);

    // Transcript in wt_b runs `chartroom list` (must NOT pull in every chart in the room).
    let pdir_b = home.join(".claude/projects/-probe-shop-wt-b");
    std::fs::create_dir_all(&pdir_b).unwrap();
    let tr_b = s(&pdir_b.join("sess-b.jsonl"));
    jl(&tr_b, &[
        json!({"cwd": wt_b, "sessionId": "sess-b", "type": "user", "timestamp": "2026-11-27T10:04:00.000Z", "message": {"role": "user", "content": "Check charts"}}),
        json!({"cwd": wt_b, "sessionId": "sess-b", "type": "assistant", "timestamp": "2026-11-27T10:04:01.000Z",
            "message": {"content": [{"type": "tool_use", "id": "b1", "name": "Bash", "input": {"command": "chartroom list"}}]}}),
        json!({"cwd": wt_b, "sessionId": "sess-b", "type": "user", "timestamp": "2026-11-27T10:04:02.000Z",
            "toolUseResult": {"stdout": "made-in-a\nmade-in-b\nstray-old\n", "stderr": ""},
            "message": {"content": [{"type": "tool_result", "tool_use_id": "b1", "content": "ok"}]}}),
    ]);

    rs_index(&db);
    std::env::set_var("CREW_DURABLE_DIR", &db);
    let charts_of = |w: &str| -> Vec<String> {
        let mut v: Vec<String> = crew_store::search("", Some(w), Some("chart"), 100)
            .unwrap()
            .into_iter()
            .map(|r| r.locator)
            .collect();
        v.sort();
        v
    };
    assert_eq!(charts_of(&wt_a), vec!["0123456789ab/kept-in-a", "0123456789ab/made-in-a"]);
    assert_eq!(charts_of(&wt_b), vec!["0123456789ab/made-in-b"], "wt_b gets only its own chart, not A's or stray-old");
    assert!(charts_of(&f.ws).is_empty(), "main checkout made/referenced no charts");

    // A voyage following wt_b gets only wt_b's chart.
    crew_store::voyage::create("B work", None, "").unwrap();
    crew_store::voyage::feed("b-work", "workspace", &wt_b).unwrap();
    let shown = crew_store::voyage::show("b-work", false).unwrap();
    let vcharts: Vec<String> = shown.items.iter().filter(|i| i.kind == "chart").map(|i| i.locator.clone()).collect();
    assert_eq!(vcharts, vec!["0123456789ab/made-in-b"]);
    std::env::remove_var("CREW_DURABLE_DIR");

    // When wt_b @-references `made-in-a`, it joins wt_b's wake and voyage (stray-old still excluded).
    jl(&tr_b, &[
        json!({"cwd": wt_b, "sessionId": "sess-b", "type": "user", "timestamp": "2026-11-27T11:00:00.000Z",
            "message": {"role": "user", "content": "Compare with this:\nChart made-in-a (Made in A): read it with `chartroom show made-in-a` and its comments with `chartroom threads made-in-a`."}}),
    ]);
    // Publishing `made-in-a` in chart.json refreshes its URL on the next index without rescanning tr_a.
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(
        format!("{cdir}/made-in-a/chart.json"),
        r#"{"id":"made-in-a","title":"Made in A (v2)","created":"2026-11-27T10:00:00.000Z","updated":"2026-11-27T12:00:00.000Z","published":[{"url":"https://claude.ai/artifact/pub-a"}]}"#,
    )
    .unwrap();
    rs_index(&db);
    std::env::set_var("CREW_DURABLE_DIR", &db);
    assert_eq!(charts_of(&wt_b), vec!["0123456789ab/made-in-a", "0123456789ab/made-in-b"]);
    let row_a = crew_store::search("", Some(&wt_a), Some("chart"), 100)
        .unwrap()
        .into_iter()
        .find(|r| r.locator == "0123456789ab/made-in-a")
        .unwrap();
    assert_eq!(row_a.url, "https://claude.ai/artifact/pub-a", "publish URL refreshed from chart.json");
    assert_eq!(row_a.title, "Made in A (v2)");
    let shown2 = crew_store::voyage::show("b-work", false).unwrap();
    let mut vcharts2: Vec<String> = shown2.items.iter().filter(|i| i.kind == "chart").map(|i| i.locator.clone()).collect();
    vcharts2.sort();
    assert_eq!(vcharts2, vec!["0123456789ab/made-in-a", "0123456789ab/made-in-b"]);
    std::env::remove_var("CREW_DURABLE_DIR");
}

#[test]
fn v5_to_v6_clears_stale_chart_rows_and_cursors() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture("v6");
    let dir = s(&f.root.join("v5"));
    std::fs::create_dir_all(&dir).unwrap();
    std::env::set_var("CREW_DURABLE_DIR", &dir);
    drop(crew_store::connect().unwrap());
    std::env::remove_var("CREW_DURABLE_DIR");
    {
        let c = rusqlite::Connection::open(format!("{dir}/artifacts.db")).unwrap();
        c.execute_batch(
            "UPDATE meta SET version = 5;
             INSERT INTO artifacts(ws, kind, locator, title) VALUES ('/w', 'chart', 'r1/stray', 'Stray');
             INSERT INTO artifacts(ws, kind, locator, title) VALUES ('/w', 'doc', '/w/a.md', 'a.md');
             INSERT INTO cursors(transcript, offset) VALUES ('/t.jsonl', 10);",
        )
        .unwrap();
    }
    std::env::set_var("CREW_DURABLE_DIR", &dir);
    let c = crew_store::connect().unwrap();
    std::env::remove_var("CREW_DURABLE_DIR");
    let v: i64 = c.query_row("SELECT version FROM meta", [], |r| r.get(0)).unwrap();
    assert_eq!(v, crew_store::VERSION);
    let kinds: Vec<String> = c
        .prepare("SELECT kind FROM artifacts ORDER BY kind").unwrap()
        .query_map([], |r| r.get(0)).unwrap()
        .collect::<Result<_, _>>().unwrap();
    assert_eq!(kinds, vec!["doc"], "stale chart rows are cleared; non-chart rows stay");
    let curs: i64 = c.query_row("SELECT COUNT(*) FROM cursors", [], |r| r.get(0)).unwrap();
    assert_eq!(curs, 0, "cursors are dropped so transcripts re-index chart references");
}
