#!/usr/bin/env python3
"""cli_probe — the crew CLIs port-cli ported, run from outside in a
throwaway HOME. No app, no network, no real config.

Everything runs on the seamux app's tmux backend (tmux_fixture: a registry,
a tmux server on its own socket, crew's pane files, a stub ps).

Deep cases for the ones no other probe runs black-box:

  - crew-plugin-root: a directory marketplace's folder, an installPath, the
    fallback when the folder is gone, an unknown name, no argument;
  - crew-digest: commits by branch, merged / red / approved PRs from gh,
    sessions waiting (pane files saying needs_input), reclaimable worktrees,
    --notify (a note file), what pinged you, and every section going quiet
    when its source is missing;
  - crew-resume --rows-json: one row per directory, states (live from the
    registry; an unreadable one is live_known false), scope, the query's
    order, a session id prefix.

And a smoke case each for the four whose deeper probes live elsewhere
(family_sync_probe, board_probe, workspaces_probe): crew-sync --dry-run and a
real sync (its description in the registry record), crew-color
assign/show/peek, crew-overlay, crew-sweep --json.

Every tool runs as this branch's `seamux <tool>`. crew-digest gets a crew
tree whose siblings are stubs logging their argv, so nothing real is started.

    python3 crew/tools/cli_probe.py                exit 0 when all hold
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
CREW = os.path.join(REPO, "crew")
results = []


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(f"  {'ok  ' if cond else 'FAIL'} {name}" + (f"\n       {extra}" if extra and not cond else ""))


# --- which implementation runs ----------------------------------------------------
# The one place a tool becomes a command: `seamux <tool>`, told where crew lives
# (CREW_HOME). crew_impl (the family's shared helper) decides; this only adds
# the crew tree.
sys.path.insert(0, HERE)
import crew_impl  # noqa: E402

try:
    crew_impl.seamux_bin()  # builds this checkout's seamux unless SEAMUX_BIN is set
except crew_impl.NotPorted as e:
    sys.exit(f"cli_probe: {e}")


def _cmd(tool, args, env, crew_home):
    try:
        argv = crew_impl.argv(tool)
    except crew_impl.NotPorted as e:
        sys.exit(f"cli_probe: {e}")
    env = crew_impl.env(dict(env, CREW_HOME=crew_home))
    if crew_home != CREW:
        # A stub tree: siblings another crate owns run from it, by path, so
        # the stubs log the call (crew-hooks honors the same).
        env["SEAMUX_TOOLS_BY_PATH"] = "1"
    return argv + list(args), env


def run(tool, *args, env, crew_home=CREW, stdin=None, timeout=60, cwd=None):
    argv, env = _cmd(tool, args, env, crew_home)
    return subprocess.run(argv, env=env, input=stdin, capture_output=True, text=True,
                          timeout=timeout, cwd=cwd)


# --- the throwaway machine ------------------------------------------------------------

# realpath: on macOS the temp dir sits behind /var -> /private/var, and git
# reports worktrees by their real path, so a symlinked T reads as two checkouts.
T = os.path.realpath(tempfile.mkdtemp(prefix="cli-probe-"))
HOME = os.path.join(T, "home")
CACHE = os.path.join(T, "cache")
STUBS = os.path.join(T, "stubs.log")
PATHBIN = os.path.join(T, "pathbin")
for d in (HOME, CACHE, PATHBIN):
    os.makedirs(d)

# Nothing on PATH answers for gh, acli or sbx unless a case puts a stub
# there: a real one would reach the network or a live app.
# Nor does the live seamux app's tmux: run from one of its panes, SEAMUX_* and
# TMUX would point every case at it instead of the fixture.
ENV = {k: v for k, v in os.environ.items()
       if not k.startswith(("CREW_", "CLAUDE_", "SEAMUX_")) and k not in ("TMUX", "TMUX_PANE")}
ENV.update(HOME=HOME, XDG_CACHE_HOME=CACHE,
           CREW_SBX=os.path.join(T, "no-sbx"), CLAUDE_CONFIG_DIR=os.path.join(HOME, ".claude"),
           PATH=PATHBIN + os.pathsep + "/usr/bin:/bin:/usr/sbin:/sbin",
           GIT_CONFIG_GLOBAL=os.path.join(T, "gitconfig"), GIT_CONFIG_NOSYSTEM="1")
for tool in ("gh", "acli", "sbx"):
    with open(os.path.join(PATHBIN, tool), "w") as fh:
        fh.write("#!/bin/sh\nexit 1\n")
    os.chmod(os.path.join(PATHBIN, tool), 0o755)
with open(ENV["GIT_CONFIG_GLOBAL"], "w") as fh:
    fh.write("[user]\n\tname = Probe\n\temail = probe@example.invalid\n"
             "[init]\n\tdefaultBranch = master\n")

# The app's tmux backend (tmux_fixture), for every case: a registry under
# T/state, a tmux server on its own socket, crew's pane files in CACHE.
import tmux_fixture  # noqa: E402  (beside this probe)
M = tmux_fixture.Machine(T)
TENV = dict(ENV)
TENV.update(M.env(cache=CACHE))


def silent_registry(name):
    """A state dir whose registry the backend cannot read: a backend that does not answer."""
    d = os.path.join(T, name)
    os.makedirs(os.path.join(d, "seamux"), exist_ok=True)
    open(os.path.join(d, "seamux", "workspaces.json"), "w").write("{ not a registry")
    return dict(TENV, XDG_STATE_HOME=d)


def reg_ws(ws_id):
    return next((w for w in M.workspaces() if w.get("id") == ws_id), {})


def git(cwd, *argv, **kw):
    return subprocess.run(["git", "-C", cwd, *argv], env=dict(ENV, **kw), check=True,
                          capture_output=True, text=True).stdout


def clear_log():
    if os.path.exists(STUBS):
        os.remove(STUBS)


def stub_calls():
    return [json.loads(l) for l in open(STUBS)] if os.path.exists(STUBS) else []


# A crew tree for crew-digest: the tool under test is seamux, every sibling
# another crate owns a stub that logs its argv and answers what it is asked
# (run by path under SEAMUX_TOOLS_BY_PATH).
STUB = """#!/usr/bin/env python3
import json, os, sys
name = %r
with open(%r, "a") as fh:
    fh.write(json.dumps([name] + sys.argv[1:]) + "\\n")
if name == "crew-board" and sys.argv[1:2] == ["state"]:
    p = %r
    print(open(p).read() if os.path.exists(p) else "{}")
"""
NEWS = os.path.join(T, "news.json")
STUB_HOME = os.path.join(T, "crew")
for sub in ("bin", "board"):
    os.makedirs(os.path.join(STUB_HOME, sub))
for rel in ("bin/crew-plugin-root", "board/crew-board"):
    p = os.path.join(STUB_HOME, rel)
    with open(p, "w") as fh:
        fh.write(STUB % (os.path.basename(rel), STUBS, NEWS))
    os.chmod(p, 0o755)


# --- crew-plugin-root ---------------------------------------------------------------
print("crew-plugin-root (on tmux)")
CFG = ENV["CLAUDE_CONFIG_DIR"]
os.makedirs(os.path.join(CFG, "plugins"))
MKT = os.path.join(T, "market")
os.makedirs(os.path.join(MKT, ".claude-plugin"))
os.makedirs(os.path.join(MKT, "crew"))
json.dump({"plugins": [{"name": "crew", "source": "./crew"},
                       {"name": "moved", "source": "./not-here"}]},
          open(os.path.join(MKT, ".claude-plugin", "marketplace.json"), "w"))
SNAP = os.path.join(T, "plugin-cache")
for name in ("crew", "moved", "remote"):
    os.makedirs(os.path.join(SNAP, name))
json.dump({"plugins": {
    "crew@seamux": [{"installPath": os.path.join(SNAP, "crew")}],
    "moved@seamux": [{"installPath": os.path.join(SNAP, "moved")}],
    "remote@hub": [{"installPath": os.path.join(T, "gone")},
                   {"installPath": os.path.join(SNAP, "remote")}]}},
    open(os.path.join(CFG, "plugins", "installed_plugins.json"), "w"))
json.dump({"seamux": {"source": {"source": "directory", "path": MKT}, "installLocation": MKT},
           "hub": {"source": {"source": "github", "repo": "o/r"}}},
          open(os.path.join(CFG, "plugins", "known_marketplaces.json"), "w"))

r = run("crew-plugin-root", "crew", env=TENV)
check("a directory marketplace's plugin is read from the folder, not the cache",
      r.returncode == 0 and r.stdout == os.path.join(MKT, "crew") + "\n", r.stdout + r.stderr)
r = run("crew-plugin-root", "moved", env=TENV)
check("…and falls back to installPath when the folder has no such source",
      r.returncode == 0 and r.stdout.strip() == os.path.join(SNAP, "moved"), r.stdout + r.stderr)
r = run("crew-plugin-root", "remote", env=TENV)
check("any other marketplace: the first installPath that exists",
      r.returncode == 0 and r.stdout.strip() == os.path.join(SNAP, "remote"), r.stdout + r.stderr)
r = run("crew-plugin-root", "nobody", env=TENV)
check("an unknown plugin prints nothing and exits 1", r.returncode == 1 and r.stdout == "",
      repr((r.returncode, r.stdout)))
r = run("crew-plugin-root", env=TENV)
check("no argument is a usage error (exit 2, on stderr)",
      r.returncode == 2 and r.stdout == "" and "crew-plugin-root <plugin-name>" in r.stderr, r.stderr)


# --- crew-digest ----------------------------------------------------------------------
print("crew-digest (on tmux)")
ORIGIN = os.path.join(T, "origin.git")
MAIN = os.path.join(T, "mono")
subprocess.run(["git", "init", "-q", "--bare", ORIGIN], check=True, env=ENV)
subprocess.run(["git", "clone", "-q", ORIGIN, MAIN], check=True, env=ENV, capture_output=True)
open(os.path.join(MAIN, "a"), "w").write("a\n")
git(MAIN, "add", "a")
# Each commit a minute apart: git log orders by date, and a tie reorders the groups.
at = lambda m: {"GIT_AUTHOR_DATE": "@%d +0000" % (time.time() - 3 * 3600 + 60 * m),
                "GIT_COMMITTER_DATE": "@%d +0000" % (time.time() - 3 * 3600 + 60 * m)}
git(MAIN, "commit", "-qm", "base", **at(0))
git(MAIN, "push", "-q", "origin", "master")
SHIPPED = os.path.join(T, "mono.worktrees", "shipped")
WIP = os.path.join(T, "mono.worktrees", "wip")
git(MAIN, "worktree", "add", "-q", "-b", "dev/shipped", SHIPPED, "origin/master")
git(MAIN, "worktree", "add", "-q", "-b", "dev/wip", WIP, "origin/master")
for n in range(8):
    open(os.path.join(WIP, f"w{n}"), "w").write("w\n")
    git(WIP, "add", f"w{n}")
    git(WIP, "commit", "-qm", f"wip step {n}", **at(n + 1))
git(MAIN, "fetch", "-q")
# On tmux a session waits when its pane's file says needs_input: one waiting
# for 2h 5m, one working (not waiting), each named by its workspace's folder.
WAITING, BUSY = os.path.join(T, "r", "waiting-one"), os.path.join(T, "r", "busy")
M.workspace("W-WAIT", "waiting-one", WAITING)
M.pane("P-WAIT", "W-WAIT", WAITING, jobs=["zsh", "claude"], state="needs_input", session="s-wait",
       cache=CACHE, at=int((time.time() - 2 * 3600 - 300) * 1000))
M.workspace("W-BUSY", "busy", BUSY)
M.pane("P-BUSY", "W-BUSY", BUSY, jobs=["zsh", "claude"], state="working", session="s-run",
       cache=CACHE, at=int(time.time() * 1000))
GH = os.path.join(PATHBIN, "gh")
with open(GH, "w") as fh:
    fh.write("""#!/usr/bin/env python3
import json, sys
a = sys.argv[1:]
if "merged" in a:
    print(json.dumps([{"number": 7, "title": "landed thing", "headRefName": "dev/x"}]))
elif "open" in a:
    print(json.dumps([
        {"number": 8, "title": "red one", "isDraft": False, "reviewDecision": "",
         "statusCheckRollup": [{"name": "unit", "conclusion": "FAILURE"}, {"context": "lint", "state": "ERROR"}]},
        {"number": 9, "title": "approved one", "isDraft": False, "reviewDecision": "APPROVED",
         "statusCheckRollup": [{"name": "unit", "conclusion": "SUCCESS"}]},
        {"number": 10, "title": "waiting one", "isDraft": False, "reviewDecision": "", "statusCheckRollup": []},
        {"number": 11, "title": "a draft", "isDraft": True, "reviewDecision": "", "statusCheckRollup": []}]))
""")
os.chmod(GH, 0o755)
# The notification log under the throwaway HOME: one banner shown, one skipped.
NOTES_DIR = os.path.join(HOME, ".claude", "crew", "notifications")
os.makedirs(NOTES_DIR, exist_ok=True)
_now_ms = int(time.time() * 1000)
NOTES_DAY = os.path.join(NOTES_DIR, time.strftime("%Y-%m-%d", time.gmtime(_now_ms / 1000)) + ".jsonl")
with open(NOTES_DAY, "a") as fh:
    for at, kind, title, shown in ((_now_ms - 3_600_000, "finished", "ui · done", False),
                                   (_now_ms - 600_000, "waiting", "api · needs you", True)):
        fh.write(json.dumps({"at": at, "ws": "W", "pane": "P", "kind": kind, "title": title, "body": "b",
                             "shown": shown, "why": "" if shown else "on screen", "source": "app"}) + "\n")
DENV = dict(TENV, CREW_MONOLITH=MAIN)
clear_log()
r = run("crew-digest", "--hours", "24", "--notify", env=DENV, crew_home=STUB_HOME, timeout=120)
out = r.stdout
plain = __import__("re").sub(r"\033\[[0-9;]*m", "", out)
check("the window it reports on", r.returncode == 0 and "crew digest  the last 24h" in plain, plain[:300])
check("what pinged you: the notification log's last hours, newest first, without asking the board",
      "what pinged you  last 5h" in plain and "api · needs you b" in plain
      and plain.index("api · needs you") < plain.index("ui · done")
      and not any(c[:2] == ["crew-board", "state"] for c in stub_calls()), plain)
check("...and a banner seamux skipped is marked not shown", "ui · done b · not shown" in plain
      and "○" in plain.split("ui · done")[0].splitlines()[-1], plain)
# %D names refs only on a branch's tip, so the commits below dev/wip's tip carry
# none and group as "(no ref)": what the retired Python did, whatever its comment
# said, and so what seamux keeps doing.
check("commits grouped by the ref on each, busiest group first, six shown then a count",
      "✓ 9 commit(s)" in plain and plain.index("(no ref)") < plain.index("dev/wip") < plain.index("master")
      and "wip step 6" in plain and "… 1 more" in plain and "wip step 0" not in plain
      and plain.split("dev/wip")[1].split("master")[0].strip().endswith("wip step 7"), plain)
check("PRs from gh: merged, red with the failing checks, approved, and a count waiting",
      "⇢ merged  #7  landed thing" in plain and "✗ 1 PR(s) red" in plain and "unit, lint" in plain
      and "✓ 1 approved, ready to merge" in plain and "1 open PR(s) awaiting review" in plain, plain)
check("sessions that need you, with how long",
      "⏳ 1 session(s) need you" in plain and "waiting-one" in plain and "2h 5m" in plain, plain)
check("worktrees merged into origin/master and clean are reclaimable; others are not",
      "♻ 1 worktree(s) shipped and reclaimable" in plain and "shipped" in plain.split("♻")[1]
      and "dev/shipped" in plain and "wip " not in plain.split("♻")[1], plain)
NOTE_DIR = os.path.join(HOME, ".cache", "cmux-crew")
notes = [json.load(open(os.path.join(NOTE_DIR, n))) for n in sorted(os.listdir(NOTE_DIR))
         if n.startswith("note-")] if os.path.isdir(NOTE_DIR) else []
check("--notify posts one line as a note file the app's notifier posts: commits, merged, reclaimable",
      [(n.get("kind"), n.get("title"), n.get("body")) for n in notes]
      == [("digest", "crew digest", "9 commits · 1 merged · 1 reclaimable")], str(notes))
os.remove(NOTES_DAY)
os.remove(GH)
M.drop("W-WAIT")
M.drop("W-BUSY")
r = run("crew-digest", "--hours", "24", env=dict(DENV, CREW_MONOLITH=os.path.join(T, "nowhere")),
        crew_home=STUB_HOME, timeout=120)
plain = __import__("re").sub(r"\033\[[0-9;]*m", "", r.stdout)
check("with every source missing, each section goes quiet and the run still succeeds",
      r.returncode == 0 and "no commits the last 24h" in plain and "what pinged you" not in plain
      and "PR(s)" not in plain and "need you" not in plain and "reclaimable" not in plain, plain)


# --- crew-resume --rows-json ------------------------------------------------------------
print("crew-resume --rows-json (on tmux)")
PROJ = os.path.join(HOME, ".claude", "projects")


def transcript(cwd, sid, prompt, mtime, branch=""):
    d = os.path.join(PROJ, cwd.replace("/", "-"))
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, sid + ".jsonl")
    with open(p, "w") as fh:
        fh.write(json.dumps({"type": "user", "cwd": cwd, "gitBranch": branch,
                             "message": {"content": prompt}}) + "\n")
    os.utime(p, (mtime, mtime))


LIVE, PAST, ARCH = os.path.join(T, "repo-live"), os.path.join(T, "repo-past"), os.path.join(T, "repo-arch")
for d in (LIVE, PAST, ARCH):
    os.makedirs(d)
GONE = os.path.join(T, "repo-gone")
base = time.time() - 86400
transcript(LIVE, "aaaa1111-live-old", "older talk", base)
transcript(LIVE, "aaaa2222-live-new", "newest talk", base + 100)
transcript(PAST, "bbbb1111-past", "dock organization work", base + 200, "dev/dock-org")
transcript(GONE, "cccc1111-gone", "gone talk", base + 300)
os.makedirs(os.path.join(CACHE, "cmux-crew"), exist_ok=True)
json.dump({"records": {ARCH: {"cwd": ARCH, "title": "arch-one", "archived_at": base + 50}}},
          open(os.path.join(CACHE, "cmux-crew", "archive.json"), "w"))
M.workspace("w-live", "live-one", LIVE)
r = run("crew-resume", "--rows-json", "--all", env=TENV, cwd=T)
got = json.loads(r.stdout or "{}")
got_all_live_known = got.get("live_known") is True
by = {x["cwd"]: x for x in got.get("rows", [])}
check("one row per directory, however many sessions it has",
      r.returncode == 0 and got.get("total") == 4 and len(by) == 4
      and by[LIVE]["sessions"] == ["aaaa2222-live-new", "aaaa1111-live-old"], r.stdout + r.stderr)
check("a row's state: live, archived, past, gone",
      [by[c]["state"] for c in (LIVE, ARCH, PAST, GONE)] == ["live", "archived", "past", "gone"])
check("a live row is named by its workspace, carries it, and its latest session",
      by[LIVE]["title"] == "live-one" and by[LIVE]["ws"] == "w-live" and by[LIVE]["latest"] == "newest talk")
check("with no query: state first, then recency",
      [x["state"] for x in got["rows"]] == ["live", "archived", "past", "gone"], str(got["rows"]))
r = run("crew-resume", "--rows-json", "--all", "dkorg", env=TENV, cwd=T)
got = json.loads(r.stdout or "{}")
check("a query keeps only what it matches: an abbreviation of the branch",
      [x["cwd"] for x in got["rows"]] == [PAST], r.stdout)
r = run("crew-resume", "--rows-json", "--all", "bbbb1111", env=TENV, cwd=T)
check("a session id prefix finds its row", [x["cwd"] for x in json.loads(r.stdout)["rows"]] == [PAST])
r = run("crew-resume", "--rows-json", "--all", "zzzq", env=TENV, cwd=T)
check("no match, no rows (the total still counts them all)",
      json.loads(r.stdout)["rows"] == [] and json.loads(r.stdout)["total"] == 4)
check("the registry answered, and the JSON says so", got_all_live_known)
r = run("crew-resume", "--rows-json", "--all", "--reindex", env=silent_registry("resume-dead"), cwd=T)
got = json.loads(r.stdout or "{}")
check("--reindex keeps its progress line off stdout; an unreadable registry is live_known false, live rows read past",
      got.get("live_known") is False and "indexed " in r.stderr
      and {x["cwd"]: x["state"] for x in got["rows"]}.get(LIVE) == "past", r.stdout[:300] + r.stderr)
r = run("crew-resume", "--rows-json", env=TENV, cwd=MAIN)
got = json.loads(r.stdout or "{}")
check("without --all the finder scopes to the repo it runs in",
      got.get("scope") == os.path.realpath(MAIN) or got.get("scope") == MAIN, str(got.get("scope")))
M.drop("w-live")


# --- smoke: the four with deeper probes elsewhere ------------------------------------------
print("smoke (on tmux): crew-sync, crew-color, crew-overlay, crew-sweep")
# crew-sync reads the registry's workspaces and writes each one's title,
# description, PR and task list back to its record (see sync/apply.rs).
# A stale phase with no session behind it: what sync would clear, so the
# dry run has a change to report and must not write it.
M.workspace("ws-s", "mono", MAIN, description="phase:working")
reg_before = open(M.reg_path).read()
r = run("crew-sync", "--dry-run", env=dict(TENV, CREW_MONOLITH=MAIN), timeout=120)
check("crew-sync --dry-run reconciles a registry workspace and writes nothing to the registry",
      r.returncode == 0 and "ws-s" in r.stdout and open(M.reg_path).read() == reg_before,
      f"rc={r.returncode} {r.stdout[-300:]} {r.stderr[-300:]}")
M.drop("ws-s")

# A real sync: a worktree on a ticket branch, a live session mid-task: Claude
# runs on the pane's terminal and its pane file says working.
SYNCWT = os.path.join(T, "syncwt")
git(MAIN, "worktree", "add", "-q", "-b", "dev/tidy-proj-3", SYNCWT)
TASKS = os.path.join(HOME, ".claude", "tasks", "SY")
os.makedirs(TASKS)
for i, (st, subj) in enumerate([("completed", "a"), ("in_progress", "b")], 1):
    json.dump({"subject": subj, "status": st, "activeForm": "Doing " + subj}, open(os.path.join(TASKS, f"{i}.json"), "w"))
M.workspace("ws-y", "syncwt", SYNCWT)
M.pane("P-Y", "ws-y", SYNCWT, jobs=["zsh", "claude"], state="working", session="SY", cache=CACHE,
       at=int(time.time() * 1000))
r = run("crew-sync", env=dict(TENV, CREW_GH_INTERVAL="0"), timeout=120)
desc = reg_ws("ws-y").get("description") or ""
hue = run("crew-color", "peek", SYNCWT, env=TENV).stdout.strip()
check("crew-sync publishes a worktree's phase and stamp to its registry record, and colours it",
      r.returncode == 0
      # no gone:merged: the new branch has no commits of its own and was never pushed, so it
      # is a session just starting (contained in origin's main), not a branch that shipped
      and desc == "phase:working" and "gone:" not in desc
      and len(hue) == 7 and hue[0] == "#",
      f"rc={r.returncode} desc={desc!r} color={hue!r}\n       {r.stdout[-600:]}{r.stderr[-300:]}")
check("…the workspace title stays sticky (not overwritten from the branch)", reg_ws("ws-y").get("title") == "syncwt",
      str(reg_ws("ws-y")))
check("…and the session's task list lands in the registry as its todo, in file order",
      reg_ws("ws-y").get("todo") == [{"text": "a", "state": "completed"}, {"text": "b", "state": "in-progress"}],
      str(reg_ws("ws-y")))
check("…said once without renaming", "name ->" not in r.stdout and "  ws-y  todo -> 1/2 · Doing b\n" in r.stdout,
      r.stdout)

# crew's pane files decide working: Claude still runs on the terminal, but the
# pane's own file says the turn ended, so no phase:working is published.
M.pane_file("P-Y", "ws-y", "idle", session="SY", cache=CACHE, at=int(time.time() * 1000))
r = run("crew-sync", env=dict(TENV, CREW_GH_INTERVAL="0", CREW_SYNC_FORCE="1"), timeout=120)
desc = reg_ws("ws-y").get("description") or ""
check("crew-sync takes working from the pane's file, not from Claude running on the terminal",
      r.returncode == 0 and "phase:working" not in desc,
      f"rc={r.returncode} desc={desc!r}\n       {r.stdout[-600:]}{r.stderr[-300:]}")
check("…and an unchanged task list is not written again", "todo ->" not in r.stdout and "name ->" not in r.stdout,
      r.stdout)
# Nothing changed since: the registry file is not written at all, so its
# bytes and its mtime (which wakes the board) stay as they were.
st0 = os.stat(M.reg_path)
reg_before = open(M.reg_path, "rb").read()
r = run("crew-sync", env=dict(TENV, CREW_GH_INTERVAL="0"), timeout=120)
check("…and a sync with nothing new leaves the registry byte for byte, its mtime too",
      r.returncode == 0 and open(M.reg_path, "rb").read() == reg_before and os.stat(M.reg_path).st_mtime_ns == st0.st_mtime_ns,
      f"rc={r.returncode}\n       {r.stdout[-400:]}")
# An older crew-sync's freshness stamp goes in one quiet write, then stays gone.
M.workspace("ws-y", reg_ws("ws-y")["title"], SYNCWT, description="phase:working synced:1700000000",
            todo=reg_ws("ws-y").get("todo"))
run("crew-sync", env=dict(TENV, CREW_GH_INTERVAL="0"), timeout=120)
check("…and an old synced: stamp is dropped", "synced:" not in (reg_ws("ws-y").get("description") or ""), str(reg_ws("ws-y")))

# Workspace titles stay sticky across branch switches and sync runs.
M.workspace("ws-y", "old-folder", SYNCWT, todo=reg_ws("ws-y").get("todo"))
r = run("crew-sync", env=dict(TENV, CREW_GH_INTERVAL="0", CREW_SYNC_FORCE="1"), timeout=120)
check("crew-sync keeps an existing workspace title instead of deriving it from the branch",
      reg_ws("ws-y").get("title") == "old-folder" and "name ->" not in r.stdout, f"{reg_ws('ws-y')}\n       {r.stdout[-400:]}")
# …and the person's title (custom_title) is kept, even the folder's name.
M.workspace("ws-y", "old-folder", SYNCWT, custom_title="syncwt", todo=reg_ws("ws-y").get("todo"))
r = run("crew-sync", env=dict(TENV, CREW_GH_INTERVAL="0", CREW_SYNC_FORCE="1"), timeout=120)
check("…and the person's custom_title is kept, even one that is the folder's name",
      reg_ws("ws-y").get("custom_title") == "syncwt" and "name ->" not in r.stdout, f"{reg_ws('ws-y')}\n       {r.stdout[-400:]}")

# Even a ticket-shaped custom_title stays sticky now that titles are decoupled from branches.
M.workspace("ws-y", "shop", SYNCWT, custom_title="PROJ-9 · old work", todo=reg_ws("ws-y").get("todo"))
r = run("crew-sync", env=dict(TENV, CREW_GH_INTERVAL="0", CREW_SYNC_FORCE="1"), timeout=120)
check("a ticket-shaped custom_title also stays sticky across branch switches",
      reg_ws("ws-y").get("custom_title") == "PROJ-9 · old work" and "name ->" not in r.stdout,
      f"{reg_ws('ws-y')}\n       {r.stdout[-400:]}")

# A title the person gave stays; a session whose tasks are gone clears its todo.
M.workspace("ws-y", "syncwt", SYNCWT, custom_title="my own name", todo=reg_ws("ws-y").get("todo"))
for f in os.listdir(TASKS):
    os.remove(os.path.join(TASKS, f))
r = run("crew-sync", env=dict(TENV, CREW_GH_INTERVAL="0", CREW_SYNC_FORCE="1"), timeout=120)
check("a title the person gave (custom_title) is theirs: crew-sync keeps it",
      reg_ws("ws-y").get("custom_title") == "my own name" and reg_ws("ws-y").get("title") == "syncwt", str(reg_ws("ws-y")))
check("…and with no task list left, the todo is dropped and said",
      "todo" not in reg_ws("ws-y") and "  ws-y  cleared stale todo (no task list)\n" in r.stdout,
      f"{reg_ws('ws-y')}\n       {r.stdout[-400:]}")
M.drop("ws-y")

# Two worktrees of one GitHub repo: gh is asked once for both, and a third
# whose branch pushes elsewhere is asked for on its own, as gh pr view.
ASKREPO, ASKLOG = os.path.join(T, "askrepo"), os.path.join(T, "gh-asked")
subprocess.run(["git", "clone", "-q", MAIN, ASKREPO], check=True)
git(ASKREPO, "remote", "set-url", "origin", "https://github.com/o/r.git")
ASKWT = {b: os.path.join(T, "ask-" + b) for b in ("one", "two", "odd")}
for b, d in ASKWT.items():
    git(ASKREPO, "worktree", "add", "-q", "-b", "dev/" + b, d)
    M.workspace("ws-" + b, "ask-" + b, d)
git(ASKREPO, "config", "branch.dev/odd.pushRemote", "elsewhere")
ASKBIN = os.path.join(T, "askbin")
os.makedirs(ASKBIN)
with open(os.path.join(ASKBIN, "gh"), "w") as fh:
    fh.write("""#!/usr/bin/env python3
import json, os, re, sys
a = sys.argv[1:]
# The merged-worktree list's own question (landed.rs) is counted apart.
kind = "merged x" if "states: MERGED" in " ".join(a) else " ".join(a[:2])
open(os.environ["ASKLOG"], "a").write(kind + " " + os.path.basename(os.getcwd()) + "\\n")
pr = lambda n, c: {"number": n, "state": "OPEN", "isDraft": False, "reviewDecision": None, "mergeable": "MERGEABLE",
                   "mergeStateStatus": "CLEAN", "baseRefName": "main", "url": f"https://github.com/o/r/pull/{n}",
                   "isCrossRepository": False, "closingIssuesReferences": {"nodes": []},
                   "commits": {"nodes": [{"commit": {"statusCheckRollup": {"contexts": {"pageInfo": {"hasNextPage": False},
                               "nodes": [{"name": "unit", "conclusion": c}]}}}}]}}
if a[:2] == ["api", "graphql"]:
    if os.environ.get("ASKFAIL"):
        sys.exit(1)
    q = " ".join(a)
    by = {"dev/one": [pr(21, "FAILURE")], "dev/two": []}
    d = {f"b{i}": {"totalCount": len(by.get(b, [])), "nodes": by.get(b, [])} for i, b in re.findall(r'b(\\d+): pullRequests\\(headRefName: "([^"]*)"', q)}
    print(json.dumps({"data": {"repository": {"defaultBranchRef": {"name": "main"}, **d}}}))
else:
    sys.stderr.write("no pull requests found for branch")
    sys.exit(1)
""".replace("\\\\", "\\"))
os.chmod(os.path.join(ASKBIN, "gh"), 0o755)
def asked(**extra):
    open(ASKLOG, "w").close()
    env = dict(TENV, CREW_GH_INTERVAL="0", CREW_SYNC_FORCE="1", ASKLOG=ASKLOG, **extra)
    env["PATH"] = ASKBIN + os.pathsep + env.get("PATH", os.environ["PATH"])
    r = run("crew-sync", env=env, timeout=120)
    lines = [l.split() for l in open(ASKLOG).read().splitlines()]
    return r, sum(l[0] == "api" for l in lines), sorted(l[2] for l in lines if l[:2] == ["pr", "view"] and l[2].startswith("ask-"))
r, together, alone = asked()
check("crew-sync asks GitHub once for two worktrees of a repo, and alone for one that pushes elsewhere",
      r.returncode == 0 and together == 1 and alone == ["ask-odd"], f"{together} together, alone {alone}\n       {r.stderr[-300:]}")
check("…each worktree gets its own answer: the red PR, and none",
      "ci:fail" in (reg_ws("ws-one").get("description") or "") and (reg_ws("ws-one").get("pr") or {}).get("n") == 21
      and "ci:" not in (reg_ws("ws-two").get("description") or ""), f"{reg_ws('ws-one')}\n       {reg_ws('ws-two')}")
r, together, alone = asked(ASKFAIL="1")
check("…and when that question fails, each is asked for on its own",
      together == 1 and alone == ["ask-odd", "ask-one", "ask-two"], f"{together} together, alone {alone}")
for b in ASKWT:
    M.drop("ws-" + b)

COLOR_ENV = TENV
r = run("crew-color", "peek", MAIN, env=COLOR_ENV)
check("crew-color peek allocates nothing", r.returncode == 0 and r.stdout == "")
r = run("crew-color", "assign", MAIN, env=COLOR_ENV)
hexv = r.stdout.strip()
check("crew-color assign gives a root a #RRGGBB", r.returncode == 0 and len(hexv) == 7 and hexv[0] == "#",
      r.stdout + r.stderr)
r2 = run("crew-color", "assign", MAIN, env=COLOR_ENV)
check("…the same one every time", r2.stdout.strip() == hexv)
r = run("crew-color", "show", MAIN, env=COLOR_ENV)
check("crew-color show names it and says Peacock is not applied",
      r.returncode == 0 and f"  color      {hexv}" in r.stdout and "  peacock    not applied" in r.stdout, r.stdout)

# A family: the parent's colour (Blue, preset), shades on the children, a child's
# Peacock file followed, and leaving puts the colour from before back. The hexes
# are the retired Python's arithmetic (Peacock's HSL lighten/darken), kept.
import hashlib  # noqa: E402
FAM = os.path.join(T, "fam")
PARENT, KID1, KID2 = (os.path.join(FAM, n) for n in ("parent", "kid1", "kid2"))
for d in (PARENT, KID1, os.path.join(KID2, ".vscode")):
    os.makedirs(d)
open(os.path.join(KID2, ".vscode", "settings.json"), "w").write(
    '{\n  "peacock.color": "#C0392B", "editor.fontSize": 13\n}\n')
REG = os.path.join(CACHE, "cmux-crew", "colors")
os.makedirs(REG, exist_ok=True)
open(os.path.join(REG, hashlib.md5(PARENT.encode()).hexdigest()), "w").write(
    f"ROOT={PARENT}\nCOLOR=#1565C0\nNAME=Blue\nCREATED=1\n")
open(os.path.join(REG, hashlib.md5(KID2.encode()).hexdigest()), "w").write(
    f"ROOT={KID2}\nCOLOR=#C0392B\nNAME=Red\nCREATED=2\n")
r = run("crew-color", "family", PARENT, KID1, KID2, env=COLOR_ENV)
check("crew-color family: the parent keeps Blue, the children take its shades",
      r.returncode == 0 and r.stdout == f"{PARENT}\t#1565C0\n{KID1}\t#3D8EEA\n{KID2}\t#0D3E76\n", r.stdout + r.stderr)
k2 = json.loads(open(os.path.join(KID2, ".vscode", "settings.json")).read())
cc = k2.get("workbench.colorCustomizations") or {}
check("…a child already wearing Peacock follows its shade, keeping its own keys",
      k2.get("peacock.color") == "#0D3E76" and k2.get("editor.fontSize") == 13
      and cc.get("activityBar.background") == "#104A8D" and cc.get("activityBarBadge.background") == "#3488E8"
      and cc.get("statusBar.foreground") == "#e7e7e7", str(k2))
check("…and a child with no .vscode gets none", not os.path.exists(os.path.join(KID1, ".vscode")))
K2S = os.path.join(KID2, ".vscode", "settings.json")
kept = open(K2S).read()
JSONC = '{\n  // mine\n  "peacock.color": "#C0392B", "editor.fontSize": 13,\n}\n'
open(K2S, "w").write(JSONC)
r = run("crew-color", "apply", KID2, env=COLOR_ENV)
check("crew-color apply leaves a settings file with comments as it is, and says why",
      r.returncode == 1 and open(K2S).read() == JSONC and "has comments" in r.stderr, r.stdout + r.stderr)
open(K2S, "w").write(kept)
FREE = os.path.join(T, "free-jsonc")
os.makedirs(os.path.join(FREE, ".vscode"))
FREES = os.path.join(FREE, ".vscode", "settings.json")
open(FREES, "w").write('{\n  // mine\n  "editor.fontSize": 13\n}\n')
run("crew-color", "assign", FREE, env=COLOR_ENV)
JSONC_PEACOCK = '{\n  // mine\n  "peacock.color": "#C0392B", "editor.fontSize": 13,\n}\n'
open(FREES, "w").write(JSONC_PEACOCK)
r = run("crew-color", "free", FREE, env=COLOR_ENV)
peek = run("crew-color", "peek", FREE, env=COLOR_ENV)
check("crew-color free releases the color even when the settings file has comments, and leaves the file",
      r.returncode == 0 and "released" in r.stdout and "left colored" in r.stderr
      and open(FREES).read() == JSONC_PEACOCK and peek.stdout == "", r.stdout + r.stderr + peek.stdout)
r = run("crew-color", "list", env=COLOR_ENV)

def color_block(out, hexv):
    """The list's line for one colour and the holder lines under it."""
    lines = out.splitlines()
    for i, l in enumerate(lines):
        if l[4:11] == hexv:
            rest = [x for x in lines[i + 1:]]
            end = next((j for j, x in enumerate(rest) if not x.startswith("        ")), len(rest))
            return l, [x.strip() for x in rest[:end]]
    return "", []


blue, holders = color_block(r.stdout, "#1565C0")
# Another worktree (the crew-sync case above) may hash to Blue too: then the
# line also says (shared), which is the list doing its job.
check("crew-color list marks Blue held and names its holder",
      r.returncode == 0 and blue.startswith("  ● #1565C0  Blue") and "parent" in holders, r.stdout)
r = run("crew-color", "unfamily", "--stale", env=COLOR_ENV)
check("crew-color unfamily --stale gives each member its colour from before",
      r.returncode == 0 and f"{KID2}\t#C0392B\n" in r.stdout and f"{KID1}\t\n" in r.stdout
      and json.loads(open(os.path.join(KID2, ".vscode", "settings.json")).read())["peacock.color"] == "#C0392B",
      r.stdout + r.stderr)
r = run("crew-color", "bogus", env=COLOR_ENV)
check("crew-color: an unknown command fails with exit 1", r.returncode == 1 and r.stdout == "" and "unknown 'bogus'" in r.stderr)

TEMPLATE = """{
  // the template's own docs
  "hosts": ["a", "b"],
  "link": "https://example.invalid//x",
  "controls": [ {"id": "one", "label": "One"}, {"id": "two", "label": "Two", "x": 1} ],
  "nested": { "keep": true, "swap": 1 }
}
"""
OVER = os.path.join(T, "overlay.json")
open(OVER, "w").write('{ /* mine */ "hosts": ["c"], "controls": [{"id": "two", "label": "Mine"},'
                      ' {"id": "three"}], "nested": {"swap": 2}, "extra": null }')
r = run("crew-overlay", OVER, "my-overlay.json", env=TENV, stdin=TEMPLATE)
check("crew-overlay: controls merge by id, lists replace, nested dicts merge, strict JSON out",
      r.returncode == 0 and r.stdout == json.dumps({
          "hosts": ["c"], "link": "https://example.invalid//x",
          "controls": [{"id": "one", "label": "One"}, {"id": "two", "label": "Mine", "x": 1}, {"id": "three"}],
          "nested": {"keep": True, "swap": 2}, "extra": None}, indent=2) + "\n", r.stdout + r.stderr)
open(OVER, "w").write("{ nope")
r = run("crew-overlay", OVER, "my-overlay.json", env=TENV, stdin=TEMPLATE)
check("…an unreadable overlay fails loudly, naming the file it was given",
      r.returncode == 1 and r.stdout == "" and "cannot read overlay my-overlay.json" in r.stderr, r.stderr)

M.drop()
r = run("crew-sweep", "--json", env=dict(TENV, CREW_CLAUDE_PROJECTS=os.path.join(T, "no-projects")), timeout=120)
got = json.loads(r.stdout or "{}")
check("crew-sweep --json on a machine with nothing to sweep: an empty queue",
      r.returncode == 0 and got.get("queue") == [] and "dormant_days" in got, r.stdout + r.stderr)


shutil.rmtree(T, ignore_errors=True)
print(f"\n{sum(results)}/{len(results)} hold")
sys.exit(0 if all(results) else 1)
