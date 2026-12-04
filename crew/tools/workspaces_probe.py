#!/usr/bin/env python3
"""workspaces_probe — `seamux workspaces` and its callers, on the seamux
app's tmux backend (tmux_fixture: a throwaway registry, tmux server, pane
files and stub ps), with a throwaway git origin and throwaway transcripts. No
app, no network, no real cache or state: XDG_CACHE_HOME, XDG_STATE_HOME and
every other path point into a temp dir. What only cmux does (its sessions
list's spellings, sidebar-state, agent names and colors, restore, the board's
triage hook, how crew-reclaim finds cmux) runs against fakecmux, in sections
marked "cmux only", until that code goes (plan remove-cmux).

What is asserted:

  - the transcript index reads title, last prompt and Claude's last words,
    and an unchanged transcript is not re-read;
  - the live list is the registry's workspaces with crew-sync's description,
    and a registry that cannot be read is None, never an empty machine;
  - lifecycle is running, idle, none or unknown: a pane is mid-turn while its
    pane file says working or needs_input and Claude runs on its terminal,
    has no agent once Claude has gone, is unknown when ps does not answer,
    and a pane whose session ended is dropped from the registry;
  - archive refuses a mid-turn or busy agent, closes an idle workspace (its
    sessions and record go) and remembers every pane's session, and puts the
    old record back when the close fails;
  - restore (on cmux) reopens the cwd with its title, color and `claude
    --resume`, and forget drops a record; two writers at once keep both;
  - merged() is true for a landed branch, false for an unlanded one and for
    main; dormant_days() reads integrations.json and defaults to 5;
  - the board's archive chip (triage.py's crew:archive) archives in the hook,
    refuses a mid-turn agent with a banner, and on a slow cmux hands the
    archive to a terminal instead of overrunning the hook's 10s;
  - crew-sweep finds orphaned, merged and dormant workspaces machine-wide,
    leaves out mid-turn, planned and fresh ones, orders by Jev (a mock) or by
    merged-then-idle without it, caches by transcript size, and its wizard
    takes one key a card; sweep_dormant_days renders through options.py;
  - the plan guard: archive and close refuse a workspace `deep-plan protects`
    (a fake here, through CREW_DEEP_PLAN), naming the plan and the family;
    --family-ok is refused without a terminal, and on one asks a y/N naming
    the family and logs the yes; a deep-plan that errs or answers nonsense is
    a refusal, and no deep-plan at all is no guard. The board chip
    refuses with a banner on either path, crew-sweep holds a protected card
    back even when merged, and crew-reclaim makes it a blocker;
  - crew-reclaim reports the mid-turn guard on a dry run and changes nothing,
    refuses a mid-turn agent, stops before deleting when the close fails, and
    refuses to close its own terminal's workspace, blocks on an ignored file
    it would delete (not on node_modules, nor on a copy of the primary
    checkout's), on another registry workspace in the worktree (which
    --fix close-others closes) and on a backend that cannot list, and
    otherwise closes the workspace and removes the worktree;
  - crew-worktree opens its worktree through seamux workspace-open --command
    on the app's tmux, says why and prints the command when that fails, and
    keeps crew-native on cmux;
  - crew-diff opens every source in lookout without cmux: the branch as the
    merge base to HEAD, commits and ranges as ranges, staged and unstaged as
    patch files kept under one name, a turn through the pane file's session.

    python3 crew/tools/workspaces_probe.py      exit 0 when all hold
"""
import glob
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
CREW = os.path.join(REPO, "crew")
FAKE = os.path.join(HERE, "fakecmux.py")
results = []


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(f"  {'ok  ' if cond else 'FAIL'} {name}" + (f"\n       {extra}" if extra and not cond else ""))


def git(cwd, *argv):
    return subprocess.run(["git", "-C", cwd] + list(argv), capture_output=True, text=True,
                          check=True).stdout.strip()


T = os.path.realpath(tempfile.mkdtemp(prefix="workspaces-probe-"))
FAKE_DIR = os.path.join(T, "cmux")
os.makedirs(FAKE_DIR)
ENV = dict(os.environ, CREW_CMUX=FAKE, FAKE_CMUX_DIR=FAKE_DIR,
           XDG_CACHE_HOME=os.path.join(T, "cache"),
           CREW_CLAUDE_PROJECTS=os.path.join(T, "projects"),
           CREW_INTEGRATIONS=os.path.join(T, "integrations.json"),
           GIT_CONFIG_GLOBAL=os.path.join(T, "gitconfig"), GIT_CONFIG_NOSYSTEM="1")
# The seamux app's tmux panes set these for the session running the probe;
# the tmux case below sets its own.
for k in ("SEAMUX_BACKEND", "SEAMUX_PANE_ID", "SEAMUX_WORKSPACE_ID", "TMUX", "TMUX_PANE"):
    ENV.pop(k, None)
    os.environ.pop(k, None)
FAKE_PS = os.path.join(T, "ps")
with open(FAKE_PS, "w") as fh:
    # Foreground leaders per tty: a shell, an idle claude, and a dev server.
    fh.write('#!/bin/sh\ncase "$4" in\n'
             '  ttys-shell) echo " 10 10 10 -zsh" ;;\n'
             '  ttys-agent) echo " 11 11 30 -zsh"; echo " 30 30 30 /opt/bin/claude"; echo " 31 30 30 node" ;;\n'
             '  ttys-busy) echo " 12 12 40 -zsh"; echo " 40 40 40 npm" ;;\nesac\n')
os.chmod(FAKE_PS, 0o755)
ENV["CREW_PS"] = FAKE_PS
# deep-plan, answered from a table: {root: verdict | "error" | "garbage"}. A
# directory at or inside a root gets its verdict; anything else is unprotected.
# Every call is logged, so a check can tell whether a close path asked.
DP_TABLE = os.path.join(T, "protects.json")
DP_LOG = os.path.join(T, "protects.log")
FAKE_DP = os.path.join(T, "deep-plan")
with open(FAKE_DP, "w") as fh:
    fh.write("#!%s\n" % sys.executable + r'''import json, os, sys
TABLE, LOG = %r, %r
if sys.argv[1:2] != ["protects"] or "--json" not in sys.argv:
    sys.exit(2)
here = os.path.realpath(sys.argv[2])
open(LOG, "a").write(here + "\n")
if os.environ.get("FAKE_DP_DELAY"):
    import time
    time.sleep(float(os.environ["FAKE_DP_DELAY"]))
table = json.load(open(TABLE)) if os.path.exists(TABLE) else {}
for root, v in table.items():
    r = os.path.realpath(root)
    if here == r or here.startswith(r.rstrip("/") + "/"):
        if v == "error":
            sys.stderr.write("deep-plan: the state directory is unreadable\n")
            sys.exit(1)
        print("not json" if v == "garbage" else json.dumps(v))
        sys.exit(0)
print(json.dumps({"protected": False}))
''' % (DP_TABLE, DP_LOG))
os.chmod(FAKE_DP, 0o755)
ENV["CREW_DEEP_PLAN"] = FAKE_DP
os.environ.update(ENV)
with open(ENV["GIT_CONFIG_GLOBAL"], "w") as fh:
    fh.write("[user]\n\tname = probe\n\temail = probe@example.com\n[init]\n\tdefaultBranch = main\n")

import crew_impl  # noqa: E402  (beside this probe)
import tmux_fixture  # noqa: E402  (beside this probe)

# The seamux app's tmux backend (plan remove-cmux): what both backends share
# runs here. Its own short temp dir, since a unix socket's path is limited to
# ~104 bytes; crew's pane files share the probe's cache.
MROOT = os.path.realpath(tempfile.mkdtemp(prefix="wsp-"))
M = tmux_fixture.Machine(MROOT)
M.cache = ENV["XDG_CACHE_HOME"]
# For what only cmux does: a state dir with no registry, so the tmux backend
# never stands in for a fakecmux that is meant to answer (or not).
CMUX_STATE = os.path.join(T, "cmux-state")
os.makedirs(CMUX_STATE)


def on_tmux():
    """Every tool from here on runs on the machine's tmux."""
    os.environ.update(M.env())


def on_cmux():
    """Every tool from here on runs on fakecmux (cmux-only behaviour)."""
    os.environ.pop("SEAMUX_BACKEND", None)
    os.environ.update(XDG_STATE_HOME=CMUX_STATE, CREW_PS=FAKE_PS)


def uid(n):
    return "5EED0000-0000-4000-8000-%012d" % n


on_cmux()


class RustW:
    """`seamux workspaces`, wrapped as the in-process API the sections below
    call: one subprocess a call, through its JSON subcommands. INDEX, ARCHIVE
    and CMUX are where the tool reads them (XDG_CACHE_HOME and CREW_CMUX are
    this probe's) and can be reassigned as the probe does; ARCHIVE reaches the
    tool through CREW_WORKSPACES_ARCHIVE. _update(fn) runs fn on a copy here
    and sends the resulting sets and pops, which the tool applies under its
    lock."""

    def __init__(self):
        cache = os.path.join(os.environ["XDG_CACHE_HOME"], "cmux-crew")
        self.INDEX = os.path.join(cache, "resume-index.json")
        self.ARCHIVE = os.path.join(cache, "archive.json")
        self.CMUX = os.environ.get("CREW_CMUX", "")

    def _run(self, *args, stdin=None):
        env = crew_impl.env(os.environ)
        env["CREW_WORKSPACES_ARCHIVE"] = self.ARCHIVE
        return subprocess.run(crew_impl.argv("workspaces") + list(args), input=stdin,
                              env=env, capture_output=True, text=True, timeout=60)

    def _json(self, *args):
        return json.loads(self._run(*args).stdout or "null")

    def build_index(self, force=False):
        d = self._json("index", *(["--force"] if force else []))
        return d["rows"], d["seen"]

    def scan(self, path):
        return self._json("scan", path)

    def live_workspaces(self):
        return self._json("live")

    def busy(self, ws):
        return self._json("busy", ws)

    def lifecycle(self, handle):
        return self._run("lifecycle", handle).stdout.strip()

    def _said(self, *args):
        r = self._run(*args)
        return r.returncode == 0, (r.stdout if r.returncode == 0 else r.stderr).strip()

    def archive(self, handle, family_ok=False):
        return self._said("archive", handle, *(["--family-ok"] if family_ok else []))

    def close(self, handle, family_ok=False):
        return self._said("close", handle, *(["--family-ok"] if family_ok else []))

    def protects(self, cwd):
        return self._json("protects", cwd)

    def restore(self, cwd):
        return self._said("restore", cwd)

    def forget(self, cwd):
        return self._run("forget", cwd).returncode == 0

    def merged(self, cwd):
        return self._run("merged", cwd).returncode == 0

    def dormant_days(self):
        return int(self._run("dormant-days").stdout.strip())

    def load_archive(self):
        return self._json("load-archive")

    def _update(self, fn):
        recs = self.load_archive()
        before = json.loads(json.dumps(recs))
        out = fn(recs)
        ops = {"set": {k: v for k, v in recs.items() if before.get(k) != v},
               "pop": [k for k in before if k not in recs]}
        self._run("update-archive", stdin=json.dumps(ops))
        return out


W = RustW()


def put_rows(rows):
    json.dump(rows, open(os.path.join(FAKE_DIR, "workspaces.json"), "w"))


def rows():
    return json.load(open(os.path.join(FAKE_DIR, "workspaces.json")))


def put_sessions(recs):
    json.dump({"sessions": recs}, open(os.path.join(FAKE_DIR, "sessions.json"), "w"))


def log():
    p = os.path.join(FAKE_DIR, "cmux.log")
    return open(p).read() if os.path.exists(p) else ""


def ws(i, cwd, **kw):
    return dict({"id": i, "ref": "workspace:%s" % i[-1], "title": i, "current_directory": cwd,
                 "custom_color": "#123456", "description": ""}, **kw)


def sess(i, sid, life="idle", pid=True, active=True, at=1.0):
    return {"workspace_id": i, "session_id": sid, "agent_lifecycle": life,
            "stored_pid_exists": pid, "active_for_workspace": active, "updated_at_unix": at,
            "agent": "claude"}


def verdict(root, plan="kid", family="fam", phase="implementing"):
    """What `deep-plan protects --json` says of live work: a plan with
    increment 1 open, and a child of a family that is not done."""
    why = "plan %s is %s with increment 1 not done" % (plan, phase)
    if family:
        why += "; %s is a workstream of the %s family, which is not done" % (plan, family)
    return {"protected": True, "plan": plan, "root": root, "phase": phase, "open": [1],
            "family": {"parent": family, "role": "child", "live": True} if family else None,
            "why": why}


def protect(table):
    json.dump(table, open(DP_TABLE, "w"))
    open(DP_LOG, "w").close()


def asked():
    return open(DP_LOG).read().split() if os.path.exists(DP_LOG) else []


def family_log():
    p = os.path.join(T, "cache", "cmux-crew", "family-ok.log")
    return [json.loads(ln) for ln in open(p)] if os.path.exists(p) else []


def on_tty(argv, answers, env=None, cwd=None, timeout=90):
    """Run argv on a pseudo-terminal, typing answers[i] at the i-th [y/N].
    -> (exit code, what showed, colours stripped)."""
    import pty
    import re
    import select
    m, sl = pty.openpty()
    p = subprocess.Popen(argv, stdin=sl, stdout=sl, stderr=sl, env=env or os.environ, cwd=cwd,
                         close_fds=True)
    os.close(sl)
    out, sent, t0 = b"", 0, time.time()
    while time.time() - t0 < timeout:
        r, _, _ = select.select([m], [], [], 0.2)
        if r:
            try:
                chunk = os.read(m, 4096)
            except OSError:
                chunk = b""
            if not chunk:
                break
            out += chunk
        while sent < len(answers) and out.count(b"[y/N]") > sent:
            os.write(m, (answers[sent] + "\n").encode())
            sent += 1
        if not r and p.poll() is not None:
            break
    else:
        p.kill()
    p.wait()
    os.close(m)
    return p.returncode, re.sub(r"\033\[[0-9;]*m", "", out.decode(errors="replace"))


# --- the transcript index ---------------------------------------------------------
print("transcript index")
proj = os.path.join(T, "projects", "-tmp-a")
os.makedirs(proj)
tx = os.path.join(proj, "11111111-aaaa.jsonl")
with open(tx, "w") as fh:
    for rec in ({"type": "user", "cwd": "/tmp/a", "gitBranch": "dev/a", "timestamp": "t0",
                 "message": {"content": "build the thing"}},
                {"type": "assistant", "message": {"content": [{"type": "text", "text": "first words"}]}},
                {"type": "assistant", "message": {"content": [{"type": "text", "text": "it is done"}]}},
                {"type": "last-prompt", "lastPrompt": "ship it"},
                {"type": "ai-title", "aiTitle": "Build the thing"}):
        fh.write(json.dumps(rec) + "\n")
rows_, seen = W.build_index()
s = rows_[0] if rows_ else {}
check("a transcript yields its cwd, branch, title, last prompt and last words",
      seen == 1 and s.get("cwd") == "/tmp/a" and s.get("branch") == "dev/a"
      and s.get("title") == "Build the thing" and s.get("last") == "ship it"
      and s.get("said") == "it is done", json.dumps(s))
cached = json.load(open(W.INDEX))
cached[tx]["title"] = "from the cache"
json.dump(cached, open(W.INDEX, "w"))
check("an unchanged transcript comes from the cache", W.build_index()[0][0]["title"] == "from the cache")
cached[tx]["v"] = 1
json.dump(cached, open(W.INDEX, "w"))
check("a summary from an older scan() is re-read", W.build_index()[0][0]["title"] == "Build the thing")
mid = os.path.join(proj, "22222222-bbbb.jsonl")
with open(mid, "w") as fh:
    fh.write(json.dumps({"type": "user", "cwd": "/tmp/b", "message": {"content": "go"}}) + "\n")
    fh.write(json.dumps({"type": "assistant", "message": {"content": "early words"}}) + "\n")
    pad = json.dumps({"type": "progress", "pad": "x" * 1000}) + "\n"
    fh.write(pad * 100)                       # ~100 KB: past the head, inside head+tail
    fh.write(json.dumps({"type": "assistant", "message": {"content": "the real last words"}}) + "\n")
side = os.path.join(proj, "11111111-aaaa", "subagents")
os.makedirs(side)
with open(os.path.join(side, "agent-x.jsonl"), "w") as fh:
    fh.write(json.dumps({"type": "user", "cwd": "/tmp/a", "message": {"content": "sidechain"}}) + "\n")
check("a subagent's sidechain transcript is not indexed as a session",
      all("subagents" not in r["path"] for r in W.build_index()[0]))
check("a transcript between the head and head+tail sizes yields its real last words",
      (W.scan(mid) or {}).get("said") == "the real last words", json.dumps(W.scan(mid)))

# --- live list and lifecycle ------------------------------------------------------
print("live list and lifecycle (tmux)")
on_tmux()
A, B = os.path.join(T, "a"), os.path.join(T, "b")
os.makedirs(A)
os.makedirs(B)
WA, WB, WC = uid(1), uid(2), uid(3)
M.clear()
M.workspace(WA, "ws-1", A, description="plan:mode")
M.workspace(WB, "ws-2", B)
PA = M.pane(None, WA, A)
PB = M.pane(None, WB, B)
live = W.live_workspaces()
check("the live list reads every registry workspace", [w["cwd"] for w in live or []] == [A, B], json.dumps(live))
check("…with crew-sync's description from the registry",
      [w["description"] for w in live or []] == ["plan:mode", ""], json.dumps(live))
_reg_text = open(M.reg_path).read()
open(M.reg_path, "w").write("not json")
check("a registry that cannot be read is None, not an empty list", W.live_workspaces() is None)
check("…and lifecycle is unknown", W.lifecycle(A) == "unknown")
check("…even for a ref that no session record could match", W.lifecycle("workspace:9") == "unknown")
check("…and for a workspace id", W.lifecycle(WA) == "unknown")
open(M.reg_path, "w").write(_reg_text)
M.pane_file(PA, WA, "working", session="s-run")
M.set_jobs(PA, ["zsh", "claude"])
check("a working pane with Claude on its terminal is mid-turn", W.lifecycle(WA) == "running")
check("…found by its folder too", W.lifecycle(A) == "running")
M.set_jobs(PA, ["zsh"])
check("a pane file that says working, with no Claude on the terminal, is not mid-turn",
      W.lifecycle(WA) == "none")
check("a workspace with no record has no agent", W.lifecycle(WB) == "none")
M.set_jobs(PA, ["zsh", "claude"])
M.pane_file(PA, WA, "needs_input", session="s-ask")
check("an agent waiting on a permission prompt is mid-turn", W.lifecycle(WA) == "running")
M.pane_file(PA, WA, "idle", session="s-ask")
check("an agent at its prompt is idle", W.lifecycle(WA) == "idle")
os.environ["CREW_PS"] = "/usr/bin/false"
check("a ps that does not answer is unknown, never idle", W.lifecycle(WA) == "unknown")
on_tmux()
M.kill_pane(PA)
check("a pane whose tmux session ended is dropped from the registry when it is read",
      W.lifecycle(WA) == "none" and PA not in [p["id"] for p in M.panes()], json.dumps(M.panes()))

# cmux only: how its sessions list is asked and spelled, and its sidebar.
# remove-cmux: stays on fakecmux — cmux-only, goes with the cmux backend.
print("live list and lifecycle (cmux only)")
on_cmux()
put_rows([ws("ws-1", A), ws("ws-2", B)])
put_sessions([sess("ws-1", "s-ask", "needsInput")])
check("cmux: a session record waiting on a prompt is mid-turn", W.lifecycle("ws-1") == "running")
check("cmux: sessions list is read with --all", "sessions list --json --all" in log())
put_sessions([sess("ws-1", "s-dead", "running", pid=False)])
check("cmux: a running record whose pid is gone is not mid-turn", W.lifecycle("ws-1") == "idle")
put_sessions([{"workspaceId": "ws-1", "sessionId": "s-moved", "lifecycle": "running"}])
check("cmux: camelCase field names still read", W.lifecycle("ws-1") == "running")
os.remove(os.path.join(FAKE_DIR, "sessions.json"))
with open(os.path.join(FAKE_DIR, "sessions.json"), "w") as fh:
    fh.write("not json")
put_rows([ws("ws-1", A, claude="Idle"), ws("ws-2", B)])
check("cmux: an unreadable sessions list falls back to sidebar-state", W.lifecycle("ws-1") == "idle")

# --- archive, restore, forget -----------------------------------------------------
print("archive store (tmux)")
on_tmux()
M.clear()
M.workspace(WA, "alpha", A)
M.workspace(WB, "ws-2", B)
PA1 = M.pane(None, WA, A, jobs=["zsh", "claude"], state="idle", session="s-new")
# Its Claude has gone; the pane file keeps the session for the archive.
PA2 = M.pane(None, WA, A, jobs=["zsh"], state="idle", session="s-old")
PB = M.pane(None, WB, B, jobs=["zsh", "claude"], state="working", session="s-b")
ok, msg = W.archive(WB)
check("archive refuses a mid-turn agent", not ok and "mid-turn" in msg and len(M.workspaces()) == 2
      and M.alive(PB), msg)
check("…and writes no record", B not in W.load_archive())
ok, msg = W.archive(WA)
rec = W.load_archive().get(A) or {}
check("archive closes an idle workspace: its record and its panes' sessions go",
      ok and [w["id"] for w in M.workspaces()] == [WB] and not M.alive(PA1) and not M.alive(PA2)
      and not os.path.exists(os.path.join(M.pane_dir(), f"pane-{PA1}.json")), msg)
check("…and remembers the title, and every pane's session, the live one first",
      rec.get("title") == "alpha" and rec.get("session_id") == "s-new"
      and rec.get("sessions") == ["s-new", "s-old"] and rec.get("workspace_id") == WA, json.dumps(rec))
check("the file carries its version", json.load(open(W.ARCHIVE)).get("version") == 1)
M.workspace(WC, "alpha-2", A)
M.pane(None, WC, A, jobs=["zsh", "claude"], state="idle", session="s-3")
W.archive(WC)
rec = W.load_archive().get(A) or {}
check("a second archive on the same cwd takes the label and keeps the first one's sessions",
      rec.get("title") == "alpha-2" and rec.get("sessions") == ["s-3", "s-new", "s-old"], json.dumps(rec))
# What cmux would have remembered: restore below runs on fakecmux.
W._update(lambda r: r.__setitem__(A, dict(r[A], title="alpha", session_id="s-new", color="#123456",
                                            sessions=["s-new", "s-old"])))
json.dump({"version": 1, "records": ["not", "a", "dict"]}, open(W.ARCHIVE + ".bad", "w"))
_saved, W.ARCHIVE = W.ARCHIVE, W.ARCHIVE + ".bad"
try:
    check("an archive file whose records are not a map reads as empty", W.load_archive() == {})
except Exception as e:
    check("an archive file whose records are not a map reads as empty", False, repr(e))
W.ARCHIVE = _saved



def close_fails(fn):
    """fn() while the registry's folder is read-only: tmux's close cannot
    write the registry without the workspace, so it fails."""
    os.chmod(M.dir, 0o555)
    try:
        return fn()
    finally:
        os.chmod(M.dir, 0o755)


M.clear()
M.workspace(WB, "ws-2", B)
M.pane(None, WB, B)
W._update(lambda r: r.__setitem__(B, {"cwd": B, "title": "older"}))
ok, msg = close_fails(lambda: W.archive(WB))
check("a close that fails is reported", not ok and "did not close" in msg, msg)
check("…and the record from before is put back", W.load_archive().get(B, {}).get("title") == "older")
W.forget(B)
M.clear()
M.workspace(WB, "ws-2", B)
M.pane(None, WB, B)
close_fails(lambda: W.archive(WB))
check("…or none, when there was none", B not in W.load_archive())

# cmux only: its sessions carry an agent name and a workspace a color;
# restore reopens through cmux. remove-cmux: stays on fakecmux — restore on
# tmux shows the workspace with /usr/bin/open seamux://focus, which would
# bring the person's own seamux app forward, and nothing stubs it.
print("archive store (cmux only)")
on_cmux()
put_rows([ws("ws-9", B, process=True, title="beta")])
put_sessions([sess("ws-9", "s-b9"), dict(sess("ws-9", "s-codex", active=False, at=3), agent="codex")])
W.forget(B)
ok, msg = W.archive("ws-9")
rec = W.load_archive().get(B) or {}
check("cmux: archive remembers the color, and only Claude's sessions, since restore runs `claude --resume`",
      ok and rec.get("color") == "#123456" and rec.get("sessions") == ["s-b9"], msg + json.dumps(rec))
W.forget(B)
put_rows([])
open(os.path.join(FAKE_DIR, "cmux.log"), "w").close()
ok, msg = W.restore(A)
new = rows()[0] if rows() else {}
check("restore opens the cwd with the title and `claude --resume`",
      ok and new.get("current_directory") == A and new.get("title") == "alpha"
      and new.get("command") == "claude --resume s-new", json.dumps(new))
check("…sets the color back", new.get("custom_color") == "#123456")
check("…and drops the record", A not in W.load_archive())
check("restore of a cwd with no record refuses", not W.restore(A)[0])
W._update(lambda r: r.__setitem__(os.path.join(T, "gone"), {"cwd": os.path.join(T, "gone")}))
ok, msg = W.restore(os.path.join(T, "gone"))
check("restore of a cwd that is gone refuses", not ok and "no longer exists" in msg, msg)
check("forget drops a record", W.forget(os.path.join(T, "gone"))
      and os.path.join(T, "gone") not in W.load_archive())
check("forget of nothing says so", not W.forget(os.path.join(T, "gone")))

# The tool's own read-modify-write, eight processes at once.
writers = [subprocess.Popen(crew_impl.argv("workspaces") + ["update-archive"],
                            stdin=subprocess.PIPE, env=crew_impl.env(os.environ), text=True)
           for i in range(8)]
for i, p in enumerate(writers):
    p.stdin.write(json.dumps({"set": {"/w/%d" % i: {"cwd": "/w/%d" % i}}}))
    p.stdin.close()
for p in writers:
    p.wait()
check("eight writers at once keep all eight records",
      all("/w/%d" % i in W.load_archive() for i in range(8)))

# --- git: merged, dormant days ----------------------------------------------------
print("merged and dormant days")
origin = os.path.join(T, "origin.git")
subprocess.run(["git", "init", "-q", "--bare", origin], check=True)
main = os.path.join(T, "repo")
subprocess.run(["git", "clone", "-q", origin, main], check=True, capture_output=True)
open(os.path.join(main, "f"), "w").write("1\n")
git(main, "add", "f")
git(main, "commit", "-qm", "one")
git(main, "push", "-q", "origin", "HEAD:main")
git(main, "remote", "set-head", "origin", "main")
landed = os.path.join(T, "repo.worktrees", "landed")
open_ = os.path.join(T, "repo.worktrees", "open")
git(main, "worktree", "add", "-q", "-b", "dev/landed", landed)
open(os.path.join(landed, "g"), "w").write("2\n")
git(landed, "add", "g")
git(landed, "commit", "-qm", "two")
git(landed, "push", "-q", "origin", "HEAD:main")
git(main, "fetch", "-q")
git(main, "worktree", "add", "-q", "-b", "dev/open", open_)
open(os.path.join(open_, "h"), "w").write("3\n")
git(open_, "add", "h")
git(open_, "commit", "-qm", "three")
check("a landed branch is merged", W.merged(landed))
check("an unlanded branch is not", not W.merged(open_))
check("main is never merged", not W.merged(main))
fresh = os.path.join(T, "repo.worktrees", "fresh")
git(main, "worktree", "add", "-q", "-b", "dev/fresh", fresh, "origin/main")
check("a branch cut a moment ago, with no work of its own, is not merged", not W.merged(fresh))
check("dormant days defaults to 5", W.dormant_days() == 5)
json.dump({"sweep": {"dormant_days": 9}}, open(ENV["CREW_INTEGRATIONS"], "w"))
check("dormant days reads integrations.json", W.dormant_days() == 9)
json.dump({"sweep": {"dormant_days": 0}}, open(ENV["CREW_INTEGRATIONS"], "w"))
check("dormant days is at least 1", W.dormant_days() == 1)

# The finder's rows, fuzzy scorer and order were white-box checks on the
# Python crew-resume's functions; crew-cli's resume.rs unit tests hold them
# (rows_one_per_directory_with_their_states, the_fuzzy_scorer,
# scoring_and_order). crew-resume itself runs black-box in cli_probe.

on_tmux()
M.clear()
WS_S, WS_A, WS_B = uid(11), uid(12), uid(13)
B2 = os.path.join(T, "b2")
M.workspace(WS_S, "shell", A)
M.pane(None, WS_S, A, jobs=["-zsh"])
M.workspace(WS_A, "agent", B)
M.pane(None, WS_A, B, jobs=["-zsh", "/opt/bin/claude"], state="idle", session="s-a")
M.workspace(WS_B, "busy", B2)
M.pane(None, WS_B, B2, jobs=["-zsh", "npm"])
check("a terminal at its prompt, or an idle agent, is not busy (tmux)",
      W.busy(WS_S) == [] and W.busy(WS_A) == [], "%s %s" % (W.busy(WS_S), W.busy(WS_A)))
check("a foreground job that is neither is", W.busy(WS_B) == ["npm"], str(W.busy(WS_B)))
ok, msg = W.archive(WS_B)
check("archive refuses a workspace with a job running, naming it",
      not ok and "npm is running" in msg and len(M.workspaces()) == 3, msg)

# --- the plan guard: deep-plan protects --------------------------------------------
print("plan guard (tmux)")
F = os.path.join(T, "f")
os.makedirs(os.path.join(F, "deep"))
WS_CLI = crew_impl.argv("workspaces")
WENV = crew_impl.env(os.environ)
WS_F = uid(21)
PF = None


def guarded():
    global PF
    M.clear()
    M.workspace(WS_F, "kid", F)
    PF = M.pane(None, WS_F, F, jobs=["zsh", "claude"], state="idle", session="s-f")
    W.forget(F)


def still_open():
    return [w["id"] for w in M.workspaces()] == [WS_F] and M.alive(PF)


guarded()
protect({})
check("deep-plan's no is not protected", W.protects(F)["protected"] is False and asked() == [os.path.realpath(F)])
protect({F: verdict(F)})
p_ = W.protects(os.path.join(F, "deep"))
check("…and its yes is, inside the root too, with the plan and the family",
      p_["protected"] and p_["plan"] == "kid" and p_["family"] == "fam", json.dumps(p_))
ok, msg = W.archive(WS_F)
check("archive refuses a workspace deep-plan protects, naming the plan and the family",
      not ok and "kid holds live work" in msg and "plan kid is implementing" in msg
      and "the fam family" in msg, msg)
check("…and closes nothing and remembers nothing", still_open() and F not in W.load_archive(),
      json.dumps(M.registry()))
ok, msg = W.close(WS_F)
check("close refuses it too", not ok and "the fam family" in msg and still_open(), msg)
r = subprocess.run(WS_CLI + ["archive", WS_F, "--family-ok"], env=WENV, capture_output=True,
                   text=True, stdin=subprocess.DEVNULL, timeout=60)
check("--family-ok without a terminal is refused", r.returncode == 1
      and "--family-ok needs a person at a terminal" in r.stderr and still_open(), r.stderr)
rc, out = on_tty(WS_CLI + ["archive", WS_F, "--family-ok"], ["n"], env=WENV)
check("--family-ok at a terminal asks a y/N that names the family",
      "Close kid anyway? The fam family is not done. [y/N]" in out, out)
check("…and a no keeps it open", rc == 1 and "kept — nothing was closed" in out and still_open()
      and not family_log(), out)
rc, out = on_tty(WS_CLI + ["archive", WS_F, "--family-ok"], ["y"], env=WENV)
lg = (family_log() or [{}])[-1]
check("…and a yes archives it, and logs who said so about what",
      rc == 0 and not M.workspaces() and not M.alive(PF) and F in W.load_archive() and lg.get("cwd") == F
      and lg.get("family") == "fam" and lg.get("plan") == "kid" and "fam family" in lg.get("why", ""),
      out + json.dumps(lg))
guarded()
protect({F: verdict(F, plan="solo", family=None)})
rc, out = on_tty(WS_CLI + ["close", WS_F, "--family-ok"], ["n"], env=WENV)
check("a plan with no family is named instead", "Plan solo is live there. [y/N]" in out
      and still_open(), out)
protect({F: "error"})
ok, msg = W.archive(WS_F)
check("a deep-plan that fails is a refusal, with its error",
      not ok and "could not ask deep-plan" in msg and "unreadable" in msg and still_open(), msg)
protect({F: "garbage"})
ok, msg = W.archive(WS_F)
check("…and so is one that answers nonsense", not ok and "could not read" in msg and still_open(), msg)
protect({})
_dp = os.environ["CREW_DEEP_PLAN"]
os.environ["CREW_DEEP_PLAN"] = os.path.join(T, "no-deep-plan")
ok, msg = W.archive(WS_F)
check("…so archive goes ahead without it", ok and not M.workspaces(), msg)
os.environ["CREW_DEEP_PLAN"] = _dp

# --- the board's archive chip: triage.py's crew:archive ---------------------------
# remove-cmux: stays on fakecmux — triage.py's hook and its notifications are
# cmux-only, and go with it.
print("board archive chip (triage.py)")
on_cmux()
import time  # noqa: E402


def tap(ws_id, delay=None, **extra):
    """One crew:archive notification through the hook, as cmux would send it."""
    env = dict(os.environ, CMUX_CLAUDE_HOOK_CMUX_BIN=FAKE, HOME=T, **extra)
    env.pop("FAKE_CMUX_DELAY", None)
    if delay:
        env["FAKE_CMUX_DELAY"] = str(delay)
    policy = {"notification": {"subtitle": "crew:archive", "body": "x", "workspaceId": ws_id},
              "effects": {"desktop": True, "sound": True, "record": True}}
    open(os.path.join(FAKE_DIR, "cmux.log"), "w").close()
    t0 = time.monotonic()
    r = subprocess.run(crew_impl.argv("triage"), input=json.dumps(policy),
                       env=crew_impl.env(env), capture_output=True, text=True, timeout=30)
    return r, time.monotonic() - t0


C = os.path.join(T, "c")
os.makedirs(C)
put_rows([ws("ws-c", C, process=True, title="chip")])
put_sessions([sess("ws-c", "s-c", "idle")])
r, took = tap("ws-c")
out = json.loads(r.stdout or "{}")
check("a tap archives the row's workspace in the hook",
      not rows() and (W.load_archive().get(C) or {}).get("session_id") == "s-c", r.stderr)
check("…and the notification is swallowed: it is an RPC, not a message",
      not any((out.get("effects") or {}).values()), r.stdout)
check("…and says nothing when it worked", "notify" not in log())
before_close = log().split("workspace close")[0].splitlines()
check("…listing the workspaces once before the close: the hook's own list is reused",
      sum(l.startswith("list-windows") for l in before_close) == 1, log())
put_rows([ws("ws-c", C, process=True, title="chip")])
put_sessions([sess("ws-c", "s-c", "running")])
W.forget(C)
r, took = tap("ws-c")
check("a tap on a mid-turn workspace refuses with a banner, and closes nothing",
      len(rows()) == 1 and "notify --title crew --subtitle archive" in log() and "mid-turn" in log()
      and C not in W.load_archive(), log())
put_sessions([sess("ws-c", "s-c", "idle")])
r, took = tap("ws-c")
r, took = tap("ws-c")
check("a second tap on a row that already went is silent", "notify" not in log() and not rows(), log())
put_rows([ws("ws-c", C, process=True, title="chip")])
W.forget(C)
protect({C: verdict(C)})
r, took = tap("ws-c")
check("a tap on a workspace deep-plan protects refuses, the banner naming the plan and the family",
      len(rows()) == 1 and "notify --title crew --subtitle archive" in log() and "plan kid" in log()
      and "the fam family" in log() and "workspace close" not in log() and C not in W.load_archive(), log())
check("…and the chip never passes the override: nothing asks a y/N", "[y/N]" not in log() + r.stderr, r.stderr)
put_rows([ws("ws-c", C, process=True, title="chip"), ws("ws-h", A, selected=True)])
r, took = tap("ws-c", delay=1.0)
check("…and on a cmux slow enough for a terminal, it refuses in the hook instead of handing it off",
      "new-pane" not in log() and "the fam family" in log() and len(rows()) == 2, log())
protect({})
put_rows([ws("ws-c", C, process=True, title="chip"), ws("ws-h", A, selected=True)])
r, took = tap("ws-c", FAKE_DP_DELAY="3", CREW_ARCHIVE_BUDGET="4")
check("a deep-plan slow to answer counts against the hook's budget: the archive goes to a terminal",
      took < 10 and "new-pane --type terminal" in log() and "workspace close" not in log(),
      "%.1fs\n%s" % (took, log()))
put_rows([ws("ws-c", C, process=True, title="chip")])
put_rows([ws("ws-c", C, process=True, title="chip")])
W.forget(C)
r, took = tap("ws-c", delay=0.4)
check("with cmux at 0.4s a call, the archive still happens in the hook, inside 10s",
      not rows() and took < 10 and "new-pane" not in log(), "%.1fs\n%s" % (took, log()))
put_rows([ws("ws-c", C, process=True, title="chip"), ws("ws-h", A, selected=True)])
W.forget(C)
r, took = tap("ws-c", delay=1.0)
check("with cmux at 1s a call, it goes to a terminal elsewhere instead, inside 10s",
      took < 10 and "new-pane --type terminal --direction down --workspace ws-h" in log()
      and "workspaces archive ws-c"
      in log() and "workspace close" not in log(),
      "%.1fs\n%s" % (took, log()))

# The page names a row id and a verb; the server resolves the rest from the
# targets file the collector writes. The id has to survive that trip, or the
# notification reaches triage.py with no workspace on it.
# Black-box: the collector writes the table, a real server takes the tap, and
# the notification it posts is read back from fakecmux.
import socket  # noqa: E402
import urllib.parse  # noqa: E402
import urllib.request  # noqa: E402


def board_tool(name):
    """The argv that runs one board tool: the one place this probe names it,
    through crew_impl like the rest of this probe."""
    return crew_impl.argv(name)


IHOME = os.path.join(T, "intent-home")
IENV = crew_impl.env(dict(ENV, HOME=IHOME))
subprocess.run(board_tool("crew-board") + ["write-targets"], env=IENV, check=True, text=True,
               input=json.dumps({"rows": [{"id": "UUID-1", "ref": "workspace:1", "name": "chip", "cwd": C}]}))
_s = socket.socket()
_s.bind(("127.0.0.1", 0))
IENV["CREW_INTENT_PORT"] = str(_s.getsockname()[1])
_s.close()
_istate = os.path.join(IHOME, ".cache", "cmux-crew")
_srv = subprocess.Popen(board_tool("crew-board-intent"), env=IENV,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
posted, tapped = [], None
try:
    for _ in range(200):
        try:
            _port = open(os.path.join(_istate, "board-intent.port")).read().strip()
            _tok = open(os.path.join(_istate, "board-intent.token")).read().strip()
            urllib.request.urlopen("http://127.0.0.1:%s/health" % _port, timeout=1).read()
            break
        except (OSError, ValueError):
            time.sleep(0.1)
    open(os.path.join(FAKE_DIR, "cmux.jsonl"), "w").close()
    tapped = json.loads(urllib.request.urlopen("http://127.0.0.1:%s/do?a=archive&r=UUID-1&t=%s" % (
        _port, urllib.parse.quote(_tok)), timeout=30).read())
    for line in open(os.path.join(FAKE_DIR, "cmux.jsonl")):
        a = json.loads(line)
        if a[:2] == ["rpc", "notification.create"]:
            p = json.loads(a[2])
            posted.append((p.get("subtitle"), p.get("workspace_id")))
except Exception as exc:  # a server that never came up is a failed check, not a crash
    tapped = {"error": str(exc)}
finally:
    _srv.kill()
check("an archive tap reaches triage.py naming the row's workspace",
      (tapped or {}).get("ok") and posted == [("crew:archive", "UUID-1")], "%s %s" % (tapped, posted))

# --- crew-sweep ---------------------------------------------------------------------
print("crew-sweep (tmux)")
import threading  # noqa: E402
from http.server import BaseHTTPRequestHandler, HTTPServer  # noqa: E402
OLD = time.time() - 30 * 86400


def old_tree(name, branch):
    path = os.path.join(T, "repo.worktrees", name)
    git(main, "worktree", "add", "-q", "-b", branch, path, "origin/main")
    open(os.path.join(path, name), "w").write(name + "\n")
    git(path, "add", name)
    stamp = "@%d +0000" % OLD
    subprocess.run(["git", "-C", path, "commit", "-qm", name], check=True,
                   env=dict(os.environ, GIT_AUTHOR_DATE=stamp, GIT_COMMITTER_DATE=stamp))
    return path


def transcript(cwd, sid, said, mtime):
    d = os.path.join(T, "projects", cwd.replace("/", "-"))
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, sid + ".jsonl")
    with open(p, "w") as fh:
        fh.write(json.dumps({"type": "user", "cwd": cwd, "message": {"content": "do " + sid}}) + "\n")
        fh.write(json.dumps({"type": "assistant", "message": {"content": said}}) + "\n")
    os.utime(p, (mtime, mtime))
    return p


stale = old_tree("stale", "dev/stale")            # dormant, quiet in cmux
spike = old_tree("spike", "dev/spike")            # dormant, not open anywhere
planned = old_tree("planned", "dev/planned")      # dormant but a plan is open
busy_ = old_tree("busy", "dev/busy")              # dormant but mid-turn
transcript(stale, "s-stale", "Done: the endpoint is in and tested.", OLD)
transcript(spike, "s-spike", "That approach will not work here.", OLD + 86400)
kid = os.path.join(T, "repo.worktrees", "kid")  # merged, and a live family's child
git(main, "worktree", "add", "-q", "-b", "dev/kid", kid, "origin/main")
open(os.path.join(kid, "kid"), "w").write("kid\n")
git(kid, "add", "kid")
git(kid, "commit", "-qm", "kid")
git(kid, "push", "-q", "origin", "HEAD:main")
git(main, "fetch", "-q")
protect({planned: verdict(planned, "p", family=None), kid: verdict(kid)})
for i in range(8):
    W.forget("/w/%d" % i)                       # the concurrency test's records
gone_rec = os.path.join(T, "repo.worktrees", "removed")
W._update(lambda r: r.__setitem__(gone_rec, {"cwd": gone_rec, "title": "removed", "archived_at": OLD}))
os.makedirs(os.path.join(stale, "sub"))
plain_dir = os.path.join(T, "not-a-repo")
os.makedirs(plain_dir)
on_tmux()
M.clear()
WS_ST = uid(31)
for wid, title, cwd in ((uid(30), "main", main), (WS_ST, "stale", os.path.join(stale, "sub")),
                        (uid(32), "busy", busy_), (uid(33), "open", open_),
                        (uid(34), "plain", plain_dir), (uid(35), "kid", kid)):
    M.workspace(wid, title, cwd)
M.pane(None, uid(32), busy_, jobs=["zsh", "claude"], state="working", session="s-bz")
M.pane(None, WS_ST, os.path.join(stale, "sub"), jobs=["zsh", "claude"], state="idle", session="s-stale")
SENV = dict(os.environ, XDG_CONFIG_HOME=os.path.join(T, "config"))
SENV.pop("TYPESAFE_API_KEY", None)


def sweep(*argv, stdin="", **env):
    r = subprocess.run(crew_impl.argv("crew-sweep") + list(argv),
                       env=crew_impl.env(dict(SENV, **env)), input=stdin,
                       capture_output=True, text=True, timeout=120)
    return r


r = sweep("--json")
q = json.loads(r.stdout or "{}") if r.returncode == 0 else {}
names = [os.path.basename(c["cwd"]) for c in q.get("queue", [])]
check("the sweep finds the orphaned record, the merged worktree and the dormant ones",
      names[:2] == ["removed", "landed"] and set(names) == {"removed", "landed", "stale", "spike"},
      r.stderr + str(names))
check("…and leaves out a mid-turn workspace, an open plan, fresh work and the primary checkout",
      not {"busy", "planned", "fresh", "open", "repo"} & set(names))
check("a workspace in a worktree's subdirectory is that worktree's one card, and it is open",
      names.count("stale") == 1 and "sub" not in names
      and next((c for c in q.get("queue", []) if c["cwd"] == stale), {}).get("ws") == WS_ST)
check("a directory with no activity on record is not called dormant", "not-a-repo" not in names)
check("with TypeSafe off: orphaned and merged first, then the longest idle",
      q.get("typesafe") is False and names == ["removed", "landed", "stale", "spike"], str(names))
by = {os.path.basename(c["cwd"]): c for c in q.get("queue", [])}
check("each card offers only the keys that apply",
      by.get("removed", {}).get("keys") == ["f", "s", "q"]
      and by.get("stale", {}).get("keys") == ["r", "a", "s", "o", "q"]
      and by.get("spike", {}).get("keys") == ["r", "s", "q"], json.dumps({k: v["keys"] for k, v in by.items()}))
held = {os.path.basename(c["cwd"]): c for c in q.get("held", [])}
check("a merged worktree deep-plan protects is held back like a dormant one, not offered",
      "kid" not in names and set(held) == {"kid", "planned"}
      and "the fam family" in held["kid"]["why"] and held["kid"]["reason"] == "merged", json.dumps(q.get("held")))
check("…and deep-plan is asked only about the cards that would be offered",
      os.path.realpath(kid) in asked() and os.path.realpath(busy_) not in asked()
      and os.path.realpath(open_) not in asked(), str(asked()))
r = sweep("--json", "--family-ok")
qf = json.loads(r.stdout or "{}") if r.returncode == 0 else {}
byf = {os.path.basename(c["cwd"]): c for c in qf.get("queue", [])}
check("--family-ok offers them, each with deep-plan's reason",
      "the fam family" in byf.get("kid", {}).get("protected", "") and "planned" in byf
      and not qf.get("held"), r.stderr + json.dumps(list(byf)))
r = sweep(stdin="q")
check("the wizard says what it held back, and how to see it",
      "2 held back by live plan or family work — --family-ok offers them" in r.stdout
      and " held: kid, planned" in r.stdout,
      r.stdout[-300:])
protect({planned: verdict(planned, "p", family=None), kid: "error"})
q = json.loads(sweep("--json").stdout or "{}")
check("a deep-plan that fails holds the card back too, saying so",
      "could not ask deep-plan" in next((c["why"] for c in q.get("held", []) if c["cwd"] == kid), ""),
      json.dumps(q.get("held")))
protect({planned: verdict(planned, "p", family=None), kid: verdict(kid)})
json.dump({"sweep": {"dormant_days": 60}}, open(ENV["CREW_INTEGRATIONS"], "w"))
names60 = [os.path.basename(c["cwd"]) for c in json.loads(sweep("--json").stdout)["queue"]]
check("dormant_days moves the line", names60 == ["removed", "landed"], str(names60))
json.dump({}, open(ENV["CREW_INTEGRATIONS"], "w"))

ASKED = []


class Jev(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        ASKED.append(body)
        t = body["state"]["workspace_title"]
        f, a = {"stale": (0.9, 0.1), "spike": (0.1, 0.95), "landed": (0.3, 0.2)}.get(t, (0.5, 0.5))
        out = json.dumps({"answers": {"finished": {"noul": f}, "abandoned": {"noul": a}}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


srv = HTTPServer(("127.0.0.1", 0), Jev)
threading.Thread(target=srv.serve_forever, daemon=True).start()
JEV = dict(TYPESAFE_API_KEY="k", TYPESAFE_BASE_URL="http://127.0.0.1:%d" % srv.server_port)
r = sweep("--json", **JEV)
q = json.loads(r.stdout or "{}") if r.returncode == 0 else {}
names = [os.path.basename(c["cwd"]) for c in q.get("queue", [])]
check("with Jev: by the higher of finished and abandoned, the orphan ahead of anything judged",
      names == ["removed", "spike", "stale", "landed"], r.stderr + str(names))
check("…asking both questions per judged card, with the title, prompt and facts",
      len(ASKED) == 3 and all(set(b["questions"]) == {"finished", "abandoned"} for b in ASKED)
      and all({"last_message", "last_prompt", "workspace_title", "branch", "pr_state",
               "idle_days", "plan_phase"} <= set(b["state"]) for b in ASKED), json.dumps(ASKED[:1]))
cache = json.load(open(os.path.join(T, "cache", "cmux-crew", "sweep-judgments.json")))
check("…and caching each answer with its transcript size",
      cache.get(stale, {}).get("finished") == 0.9 and "transcript_size" in cache.get(stale, {}))
ASKED.clear()
sweep("--json", **JEV)
check("a second sweep with nothing new asks nothing", ASKED == [], str(len(ASKED)))
with open(os.path.join(T, "projects", stale.replace("/", "-"), "s-stale.jsonl"), "a") as fh:
    fh.write(json.dumps({"type": "assistant", "message": {"content": "one more thing"}}) + "\n")
os.utime(os.path.join(T, "projects", stale.replace("/", "-"), "s-stale.jsonl"), (OLD, OLD))
sweep("--json", **JEV)
check("…and a transcript that grew is asked about again",
      [b["state"]["workspace_title"] for b in ASKED] == ["stale"], str(ASKED))
srv.shutdown()
r = sweep("--json", TYPESAFE_API_KEY="k", TYPESAFE_BASE_URL="http://127.0.0.1:9")
check("a TypeSafe that does not answer still sweeps, on the cached and fallback order",
      r.returncode == 0 and len(json.loads(r.stdout)["queue"]) == 4, r.stderr)

r = sweep(stdin="fq")
import re  # noqa: E402
plain = [re.sub(r"\033\[[0-9;]*m", "", ln) for ln in r.stdout.splitlines()]
check("the wizard shows one card, takes a key, and moves on",
      any(ln.startswith(" 1/4") for ln in plain) and any(ln.startswith(" 2/4") for ln in plain)
      and not any(ln.startswith(" 3/4") for ln in plain), r.stdout)
check("…f forgets the orphaned record", gone_rec not in W.load_archive())
check("…every card line fits an 80-column pane", all(len(ln) <= 80 for ln in plain),
      max(plain, key=len))
check("…and it says what it did", any("swept: 1 forgot" in ln for ln in plain), r.stdout[-200:])
r = sweep(stdin="rq")
check("r down a pipe does not reach crew-reclaim, which would not ask",
      "needs a terminal" in r.stdout and os.path.isdir(landed), r.stdout[-300:])
# A card line cut to the terminal's width is crew-cli's sweep.rs unit test
# card_lines_fit_and_end_their_colour.
r = sweep(stdin="saq")                          # skip landed, archive stale, quit
check("a archives a live card's workspace, and remembers it",
      WS_ST not in [w["id"] for w in M.workspaces()] and os.path.join(stale, "sub") in W.load_archive()
      and "swept: 1 skipped, 1 archived" in r.stdout, r.stdout[-400:])

OPTS = crew_impl.argv("options")
OPTS_ENV = crew_impl.env
out_ = os.path.join(T, "opts.json")
json.dump({"typesafe": {"enabled": True}}, open(out_, "w"))
subprocess.run(OPTS + ["--out", out_], env=OPTS_ENV(dict(os.environ, CLAUDE_PLUGIN_OPTION_SWEEP_DORMANT_DAYS="9")))
got = json.load(open(out_))
check("the sweep_dormant_days option renders to sweep.dormant_days, keeping other keys",
      got.get("sweep") == {"dormant_days": 9} and got.get("typesafe") == {"enabled": True}, json.dumps(got))
subprocess.run(OPTS + ["--out", out_], env=OPTS_ENV(dict(os.environ, CLAUDE_PLUGIN_OPTION_SWEEP_DORMANT_DAYS="")))
check("…and a blank one drops it, for crew-sweep's default", "sweep" not in json.load(open(out_)))
r = subprocess.run(OPTS + ["--out", out_], capture_output=True,
                   env=OPTS_ENV(dict(os.environ, CLAUDE_PLUGIN_OPTION_SWEEP_DORMANT_DAYS="1e999")))
check("…and one too large to be a number is ignored, not a crash", r.returncode == 0 and not r.stderr, r.stderr)

# --- crew-reclaim's close guard ---------------------------------------------------
print("crew-reclaim (tmux)")
RECLAIM = os.path.join(CREW, "bin", "crew-reclaim")
on_tmux()
# Its own terminal's workspace comes from SEAMUX_WORKSPACE_ID (or cmux's):
# the caller's must not answer for it.
os.environ.pop("CMUX_WORKSPACE_ID", None)


def renv():
    # workspaces through this branch's seamux, never whatever seamux this
    # machine has installed; the backend is the machine's tmux (on_tmux).
    return dict(os.environ, SEAMUX_BIN=crew_impl.seamux_bin())


def reclaim(*argv, **extra):
    r = subprocess.run(["bash", RECLAIM] + list(argv), cwd=T, env=dict(renv(), **extra), capture_output=True,
                       text=True, stdin=subprocess.DEVNULL, timeout=120)
    return r.returncode, r.stdout + r.stderr


WS_L, WS_K = uid(41), uid(42)
PL = None


def put_landed(state="idle"):
    """landed's workspace, alone on the machine, its Claude in `state`."""
    global PL
    M.clear()
    M.workspace(WS_L, "landed", landed)
    PL = M.pane(None, WS_L, landed, jobs=["zsh", "claude"], state=state, session="s-l")


def landed_open():
    return os.path.isdir(landed) and [w["id"] for w in M.workspaces()] == [WS_L]


put_landed()
rc, out = reclaim("--dry-run", WS_L)
check("a dry run reports the idle agent as closed with the workspace",
      rc == 0 and "idle — it is closed with the workspace" in out, out)
check("…and changes nothing", landed_open() and M.alive(PL))


def reclaim_json(*argv):
    rc, out = reclaim("--json", *argv)
    try:
        return rc, json.loads(out), out
    except ValueError:
        return rc, None, out


rc, rep_, out = reclaim_json(WS_L)
check("--json reports a clear worktree as one object: checks, no blockers, what it would remove",
      rc == 0 and rep_ is not None and rep_["blockers"] == 0 and rep_["worktree"] == os.path.realpath(landed)
      and rep_["workspace"]["id"] == WS_L and rep_["workspace"]["name"].startswith("landed")
      and any(c["kind"] == "pass" and "closed with the workspace" in c["text"] for c in rep_["checks"])
      and [r["what"] for r in rep_["remove"]] == ["worktree", "branch", "workspace"], out)
check("…and changes nothing either", landed_open())
# A squash merge: the work reached main as one new commit, so HEAD is not an
# ancestor of it, but merging HEAD into main would change nothing.
squashed = os.path.join(T, "repo.worktrees", "squashed")
git(main, "fetch", "-q")
git(main, "worktree", "add", "-q", "-b", "dev/squashed", squashed, "origin/main")
for name, body in (("s1", "a\n"), ("s2", "b\n")):
    open(os.path.join(squashed, name), "w").write(body)
    git(squashed, "add", name)
    git(squashed, "commit", "-qm", name)
sq = os.path.join(T, "squash-tmp")
git(main, "worktree", "add", "-q", "--detach", sq, "origin/main")
git(sq, "merge", "-q", "--squash", "dev/squashed")
git(sq, "commit", "-qm", "squashed (#1)")
git(sq, "push", "-q", "origin", "HEAD:main")
git(main, "worktree", "remove", "--force", sq)
rc, rep_, out = reclaim_json(squashed)
check("a squash-merged branch passes the merged check, though HEAD is not an ancestor of main",
      rep_ is not None and any(c["kind"] == "pass" and "already in" in c["text"] for c in rep_["checks"])
      and not any("not merged" in c["text"] for c in rep_["checks"]), out)
rc, rep_, out = reclaim_json(open_)
check("…while a branch with work main lacks is still not merged",
      rep_ is not None and any(c["kind"] == "fail" and "not merged" in c["text"] for c in rep_["checks"]), out)
M.pane_file(PL, WS_L, "working", session="s-l")
rc, rep_, out = reclaim_json(WS_L)
check("--json with a blocker: exit 1, the failed check named, nothing to remove",
      rc == 1 and rep_ is not None and rep_["blockers"] >= 1 and rep_["remove"] == []
      and any(c["kind"] == "fail" and "mid-turn" in c["text"] for c in rep_["checks"]), out)
rc, out = reclaim("--yes", WS_L)
check("a mid-turn agent is a blocker", rc == 1 and "mid-turn" in out and landed_open() and M.alive(PL), out)
put_landed()
rc, out = close_fails(lambda: reclaim("--yes", WS_L))
check("a close that fails stops it before anything is removed",
      rc == 1 and "nothing was removed" in out and os.path.isdir(landed), out)
put_landed()
rc, out = reclaim("--yes", WS_L, SEAMUX_WORKSPACE_ID=WS_L)
check("it refuses to close the workspace its own terminal is in",
      rc == 1 and "the workspace it would close" in out and landed_open() and M.alive(PL), out)
protect({landed: verdict(landed)})
rc, out = reclaim("--yes", WS_L)
check("a worktree deep-plan protects is a blocker, even with --yes, naming the plan and the family",
      rc == 1 and "plan kid is implementing" in out and "the fam family" in out
      and "crew-reclaim --family-ok" in out and landed_open(), out)
rc, rep_, out = reclaim_json(WS_L)
check("--json carries a check's hint: the plan blocker says how to get past it",
      rc == 1 and rep_ is not None and rep_["plan"] and "the fam family" in rep_["plan"]
      and any(c["kind"] == "fail" and c["hint"] and "--family-ok" in c["hint"] for c in rep_["checks"]), out)
rc, out = reclaim("--yes", "--family-ok", WS_L)
check("…and --family-ok without a terminal is still one", rc == 1
      and "--family-ok needs a person at a terminal" in out and landed_open(), out)
rc, out = on_tty(["bash", RECLAIM, "--yes", "--family-ok", WS_L], ["n"], env=renv(), cwd=T)
check("…at a terminal, --yes does not answer the family's y/N, and a no removes nothing",
      rc != 0 and "The fam family is not done. [y/N]" in out and "nothing was removed" in out
      and landed_open() and M.alive(PL), out)
M.clear()
rc, out = on_tty(["bash", RECLAIM, "--family-ok", landed], ["y", "n"], env=renv(), cwd=T)
check("…and with no workspace to close, reclaim asks it itself",
      rc == 130 and "Reclaim %s anyway? The fam family is not done. [y/N]" % landed in out
      and "kept — nothing was changed" in out and os.path.isdir(landed), out)
M.workspace(WS_K, "kid", kid)
PK = M.pane(None, WS_K, kid, jobs=["zsh", "claude"], state="idle", session="s-k")
protect({kid: verdict(kid)})
rc, out = on_tty(["bash", RECLAIM, "--yes", "--family-ok", WS_K], ["y"], env=renv(), cwd=T)
lg = (family_log() or [{}])[-1]
check("…and a yes there closes and reclaims it, logged",
      rc == 0 and not os.path.isdir(kid) and not M.workspaces() and not M.alive(PK) and lg.get("cwd") == kid
      and lg.get("family") == "fam", out + json.dumps(lg))
protect({})
put_landed()
# Ignored files: git status does not list them, git worktree remove deletes them.
with open(os.path.join(git(main, "rev-parse", "--path-format=absolute", "--git-common-dir"),
                       "info", "exclude"), "a") as fh:
    fh.write(".env\nnode_modules/\n")
open(os.path.join(landed, ".env"), "w").write("SECRET=1\n")
rc, out = reclaim("--yes", WS_L)
check("an ignored .env is a blocker that names it, and it is kept",
      rc == 1 and "1 ignored file(s) would be deleted with it: .env" in out
      and os.path.isfile(os.path.join(landed, ".env")) and landed_open(), out)
rc, rep_, out = reclaim_json(WS_L)
ign = next((c for c in (rep_ or {}).get("checks", []) if c.get("id") == "ignored"), {})
check("--json names the ignored check, lists its files and offers its fixes",
      rc == 1 and ign.get("kind") == "fail" and ign.get("items") == [".env"]
      and ign.get("fixes") == ["aside", "delete-ignored"], out)
fix_cache = os.path.join(T, "fix-cache")
rc, out = reclaim("--fix", "aside", WS_L, XDG_CACHE_HOME=fix_cache)
aside = glob.glob(os.path.join(fix_cache, "cmux-crew", "reclaimed", "*", ".env"))
check("--fix aside moves the ignored file to the cache, and closes and removes nothing",
      rc == 0 and not os.path.exists(os.path.join(landed, ".env")) and len(aside) == 1
      and open(aside[0]).read() == "SECRET=1\n" and landed_open() and M.alive(PL), out)
open(os.path.join(landed, "scratch.txt"), "w").write("draft\n")
rc, rep_, out = reclaim_json(WS_L)
dirty = next((c for c in (rep_ or {}).get("checks", []) if c.get("id") == "dirty"), {})
check("--json lists the uncommitted changes and offers stash or discard",
      rc == 1 and dirty.get("items") == ["?? scratch.txt"] and dirty.get("fixes") == ["stash", "discard"], out)
rc, out = reclaim("--fix", "stash", WS_L)
check("--fix stash stashes them, untracked too, where the stash outlives the worktree",
      rc == 0 and not os.path.exists(os.path.join(landed, "scratch.txt"))
      and "crew-reclaim: " in git(main, "stash", "list") and os.path.isdir(landed), out)
git(main, "stash", "drop", "-q")
rc, out = reclaim("--fix", "nonsense", WS_L)
check("an unknown fix is refused", rc == 1 and "unknown fix" in out, out)
rc, out = reclaim("--fix", "stash", main)
check("…and no fix touches the primary checkout", rc == 1 and "primary checkout" in out, out)
open(os.path.join(landed, ".env"), "w").write("SECRET=1\n")
open(os.path.join(main, ".env"), "w").write("SECRET=1\n")
rc, out = reclaim("--dry-run", WS_L)
check("…but not one byte-identical to the primary checkout's copy",
      rc == 0 and "no ignored files that would be lost" in out, out)
os.remove(os.path.join(main, ".env"))
os.remove(os.path.join(landed, ".env"))
os.makedirs(os.path.join(landed, "node_modules", "pkg"))
open(os.path.join(landed, "node_modules", "pkg", "index.js"), "w").write("x\n")
rc, out = reclaim("--dry-run", WS_L)
check("an ignored node_modules alone is not a blocker",
      rc == 0 and "no ignored files that would be lost" in out, out)
# A folder named build is build output only when it is ignored itself. Holding
# only an ignored file, docs/build is not in git status either.
os.makedirs(os.path.join(landed, "docs", "build"))
with open(os.path.join(git(main, "rev-parse", "--path-format=absolute", "--git-common-dir"),
                       "info", "exclude"), "a") as fh:
    fh.write("*.md\ndist/\n")
open(os.path.join(landed, "docs", "build", "notes.md"), "w").write("mine\n")
rc, out = reclaim("--dry-run", WS_L)
check("an ignored file in a build folder that is not itself ignored is a blocker",
      rc == 1 and "1 ignored file(s) would be deleted with it: docs/build/notes.md" in out, out)
os.remove(os.path.join(landed, "docs", "build", "notes.md"))
os.makedirs(os.path.join(landed, "dist"))
open(os.path.join(landed, "dist", "app.js"), "w").write("x\n")
rc, out = reclaim("--dry-run", WS_L)
check("…and a wholly ignored dist/ is not", rc == 0 and "no ignored files that would be lost" in out, out)
# A registry that cannot be read: "could not tell", never "no other workspace".
_reg_text = open(M.reg_path).read()
open(M.reg_path, "w").write("not json")
rc, out = reclaim("--dry-run", landed)
open(M.reg_path, "w").write(_reg_text)
check("a backend that cannot list its workspaces is a blocker, not 'no other workspace'",
      rc == 1 and "could not tell whether another workspace is open here" in out
      and "no other workspace is open" not in out and os.path.isdir(landed), out)
# Who else stands in the worktree, from the app's registry.
W1, W2 = "1A000000-0000-4000-8000-000000000001", "1A000000-0000-4000-8000-000000000002"
M.clear()
M.workspace(W1, "landed", landed)
M.workspace(W2, "landed too", landed)
rc, out = reclaim("--dry-run", W1)
check("another registry workspace in the worktree is a blocker",
      rc == 1 and "1 other workspace(s) still open here" in out and W2 in out and os.path.isdir(landed), out)
rc, out = reclaim("--fix", "close-others", W1)
check("--fix close-others closes the other workspace, and keeps the one being reclaimed",
      rc == 0 and [w["id"] for w in M.workspaces()] == [W1] and os.path.isdir(landed), out)
rc, out = reclaim("--dry-run", W1)
check("…and alone in it, the folder comes from the registry and nothing else is open",
      "no other workspace is open here" in out and "no directory for" not in out and os.path.isdir(landed), out)

# remove-cmux: stays on fakecmux — how crew-reclaim finds cmux (CREW_CMUX)
# is cmux-only, and goes with it.
print("crew-reclaim (cmux only)")
on_cmux()
put_rows([ws("ws-l", landed, process=True, title="landed")])
put_sessions([sess("ws-l", "s-l", "idle")])
bare_dir = os.path.join(T, "bare-bin")
os.makedirs(bare_dir)
os.symlink(FAKE, os.path.join(bare_dir, "fakecmux-bare"))
rc, out = reclaim("--dry-run", "ws-l", CREW_CMUX="fakecmux-bare",
                  PATH=bare_dir + os.pathsep + os.environ["PATH"])
check("cmux: CREW_CMUX as a bare name on PATH is found, not 'cmux not found'",
      rc == 0 and "no other workspace is open here" in out and "could not tell whether another" not in out, out)
rc, out = reclaim("--dry-run", landed, CREW_CMUX=os.path.join(T, "no-such-cmux"))
check("cmux: a cmux that cannot be found is a blocker, not 'no other workspace'",
      rc == 1 and "could not tell whether another workspace is open here" in out and "no other workspace is open" not in out
      and os.path.isdir(landed), out)

print("crew-reclaim (tmux)")
on_tmux()
put_landed()
rc, out = reclaim("--yes", WS_L)
check("an idle agent is force-closed and the worktree removed",
      rc == 0 and not M.workspaces() and not M.alive(PL) and not os.path.isdir(landed), out)

# --- crew-worktree, on each backend (plan cmux-shell-tools) -----------------
# A temp repo with a local bare origin, a stub seamux that logs its calls and
# answers `workspaces backend` from STUB_BACKEND, and a stub cmux. HOME is a
# temp dir: nothing here reaches the real stores (L8).
print("crew-worktree")
WTOOL = os.path.join(CREW, "bin", "crew-worktree")
wt_root = os.path.join(T, "wt")
wt_code = os.path.join(wt_root, "code")
wt_origin = os.path.join(wt_root, "shop.git")
os.makedirs(wt_code)
subprocess.run(["git", "init", "-q", "--bare", "-b", "main", wt_origin], check=True, env=ENV)
wt_main = os.path.join(wt_code, "shop")
subprocess.run(["git", "clone", "-q", wt_origin, wt_main], check=True, env=ENV, capture_output=True)
subprocess.run(["git", "-C", wt_main, "-c", "user.name=p", "-c", "user.email=p@example.invalid",
                "commit", "-q", "--allow-empty", "-m", "first"], check=True, env=ENV)
subprocess.run(["git", "-C", wt_main, "push", "-q", "origin", "HEAD:main"], check=True, env=ENV, capture_output=True)
subprocess.run(["git", "-C", wt_main, "remote", "set-head", "origin", "main"], check=True, env=ENV, capture_output=True)
WT_LOG = os.path.join(wt_root, "calls.jsonl")
STUB_SEAMUX = os.path.join(wt_root, "seamux")
with open(STUB_SEAMUX, "w") as fh:
    fh.write("#!%s\n" % sys.executable + r"""import json, os, sys
a = sys.argv[1:]
open(os.environ["WT_LOG"], "a").write(json.dumps(["seamux"] + a) + "\n")
if a[:2] == ["workspaces", "backend"]:
    print(os.environ.get("STUB_BACKEND", "")); sys.exit(0 if os.environ.get("STUB_BACKEND") else 1)
if a[:1] == ["workspace-open"]:
    if os.environ.get("STUB_OPEN_RC", "0") != "0":
        print("workspace-open: tmux refused", file=sys.stderr); sys.exit(1)
    print("opened W9 for %s (tmux)" % a[1]); sys.exit(0)
sys.exit(0)
""")
STUB_CMUX = os.path.join(wt_root, "cmux")
with open(STUB_CMUX, "w") as fh:
    fh.write("#!%s\n" % sys.executable + r"""import json, os, sys
open(os.environ["WT_LOG"], "a").write(json.dumps(["cmux"] + sys.argv[1:]) + "\n")
""")
os.chmod(STUB_SEAMUX, 0o755)
os.chmod(STUB_CMUX, 0o755)


def worktree(branch, *argv, **extra):
    open(WT_LOG, "w").close()
    env = dict(ENV, HOME=os.path.join(wt_root, "home"), CREW_CODE_ROOT=wt_code, SEAMUX_BIN=STUB_SEAMUX,
               CREW_CMUX=STUB_CMUX, CREW_REMOTE="1", WT_LOG=WT_LOG, **extra)
    r = subprocess.run(["bash", WTOOL, "--repo", "shop"] + list(argv) + [branch], cwd=wt_root, env=env,
                       capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=120)
    calls = [json.loads(l) for l in open(WT_LOG) if l.strip()]
    return r.returncode, r.stdout + r.stderr, calls


wt_path = os.path.join(wt_code, "shop.worktrees", "on-tmux")
rc, out, calls = worktree("on-tmux", STUB_BACKEND="tmux")
opens = [c for c in calls if c[1:2] == ["workspace-open"]]
check("on tmux, crew-worktree opens the worktree through seamux workspace-open --command",
      rc == 0 and opens == [["seamux", "workspace-open", wt_path, "--command", 'claude --remote-control "shop/dev/on-tmux"']]
      and os.path.isdir(wt_path) and "dev/on-tmux ready at" in out and "open it yourself" not in out, f"{out}\n{calls}")
check("…and never calls cmux or crew-native there",
      not [c for c in calls if c[0] == "cmux" or c[1:2] == ["crew-native"]], str(calls))
rc, out, calls = worktree("refused", STUB_BACKEND="tmux", STUB_OPEN_RC="1")
check("when workspace-open fails, crew-worktree says why and prints the command to start it with",
      rc == 0 and "did not open it: workspace-open: tmux refused" in out
      and "start it with: cd " in out and 'claude --remote-control "shop/dev/refused"' in out, out)
rc, out, calls = worktree("on-cmux", STUB_BACKEND="cmux")
check("on cmux, crew-worktree still opens a native session through crew-native",
      rc == 0 and any(c[1:3] == ["crew-native", "workspace"] for c in calls)
      and not [c for c in calls if c[1:2] == ["workspace-open"]], f"{out}\n{calls}")

# --- crew-diff, every source as a lookout review (plan cmux-shell-tools) ----
# A stub lookout logs its argv, and for --patch the file's text. No cmux.
print("crew-diff")
DTOOL = os.path.join(CREW, "bin", "crew-diff")
df = os.path.join(T, "df")
df_origin = os.path.join(df, "app.git")
df_repo = os.path.join(df, "app")
os.makedirs(df)
GIT_ID = ["-c", "user.name=p", "-c", "user.email=p@example.invalid"]
subprocess.run(["git", "init", "-q", "--bare", "-b", "main", df_origin], check=True, env=ENV)
subprocess.run(["git", "clone", "-q", df_origin, df_repo], check=True, env=ENV, capture_output=True)
def dgit(*argv):
    return subprocess.run(["git", "-C", df_repo] + GIT_ID + list(argv), check=True, env=ENV,
                          capture_output=True, text=True).stdout.strip()
with open(os.path.join(df_repo, "a.txt"), "w") as fh:
    fh.write("one\n")
dgit("add", "a.txt"); dgit("commit", "-q", "-m", "root")
ROOT_SHA = dgit("rev-parse", "HEAD")
dgit("push", "-q", "origin", "HEAD:main"); dgit("remote", "set-head", "origin", "main")
dgit("checkout", "-q", "-b", "dev/x")
for n, text in ((1, "two\n"), (2, "three\n")):
    with open(os.path.join(df_repo, "a.txt"), "a") as fh:
        fh.write(text)
    dgit("commit", "-q", "-am", f"change {n}")
C2 = dgit("rev-parse", "HEAD")
DF_LOG = os.path.join(df, "lookout.jsonl")
STUB_LOOKOUT = os.path.join(df, "lookout")
with open(STUB_LOOKOUT, "w") as fh:
    fh.write("#!%s\n" % sys.executable + r"""import json, os, sys
a = sys.argv[1:]
rec = {"argv": a}
if "--patch" in a:
    rec["patch"] = open(a[a.index("--patch") + 1]).read()
open(os.environ["DF_LOG"], "a").write(json.dumps(rec) + "\n")
""")
os.chmod(STUB_LOOKOUT, 0o755)


def crew_diff(*argv, **extra):
    open(DF_LOG, "w").close()
    env = dict(ENV, HOME=os.path.join(df, "home"), LOOKOUT_BIN=STUB_LOOKOUT, DF_LOG=DF_LOG,
               CREW_CMUX=os.path.join(df, "no-such-cmux"), **extra)
    env.pop("CLAUDE_CODE_SESSION_ID", None)
    env.update({k: v for k, v in extra.items()})
    r = subprocess.run(["bash", DTOOL] + list(argv), cwd=df_repo, env=env, capture_output=True, text=True,
                       stdin=subprocess.DEVNULL, timeout=60)
    return r.returncode, r.stdout + r.stderr, [json.loads(l) for l in open(DF_LOG) if l.strip()]


rc, out, calls = crew_diff("branch")
check("without cmux, crew-diff branch opens lookout on the merge base to HEAD, committed only",
      rc == 0 and [c["argv"] for c in calls] == [["open", "--range", "origin/main...HEAD", "--title", "dev/x vs origin/main"]], f"{out}\n{calls}")
rc, out, calls = crew_diff("commit", C2)
check("a commit opens as its parent to it",
      rc == 0 and calls and calls[0]["argv"][:3] == ["open", "--range", f"{C2}~1..{C2}"], f"{out}\n{calls}")
rc, out, calls = crew_diff("commit", ROOT_SHA)
check("a root commit, which has no parent, opens as its patch",
      rc == 0 and calls and calls[0]["argv"][1] == "--patch" and "+one" in calls[0].get("patch", ""), f"{out}\n{calls}")
rc, out, calls = crew_diff("range", ROOT_SHA, C2)
check("a range opens as that range", rc == 0 and calls and calls[0]["argv"][:3] == ["open", "--range", f"{ROOT_SHA}..{C2}"], f"{out}\n{calls}")
rc, out, calls = crew_diff("1")
c2s = dgit("rev-parse", "--short", "HEAD")  # the picker lists short shas
check("a picker number opens that commit", rc == 0 and calls and calls[0]["argv"][:3] == ["open", "--range", f"{c2s}~1..{c2s}"], f"{out}\n{calls}")
rc, out, calls = crew_diff("unstaged")
check("a clean tree says so and opens nothing", rc == 1 and "nothing unstaged" in out and not calls, f"{out}\n{calls}")
with open(os.path.join(df_repo, "a.txt"), "a") as fh:
    fh.write("staged line\n")
dgit("add", "a.txt")
with open(os.path.join(df_repo, "a.txt"), "a") as fh:
    fh.write("unstaged line\n")
rc, out, calls = crew_diff("staged")
staged = calls[0] if calls else {}
check("staged opens a patch of the index only, titled for the branch",
      rc == 0 and staged.get("argv", [None])[1:2] == ["--patch"] and staged["argv"][-2:] == ["--title", "staged · dev/x"]
      and "+staged line" in staged.get("patch", "") and "unstaged line" not in staged.get("patch", ""), f"{out}\n{calls}")
rc, out, calls = crew_diff("staged")
check("…and a second run writes the same patch file, so lookout keeps one review",
      calls and calls[0]["argv"][2] == staged.get("argv", [None, None, None])[2]
      and calls[0]["argv"][2].startswith(os.path.join(ENV["XDG_CACHE_HOME"], "cmux-crew", "crew-diff")), f"{calls}")
rc, out, calls = crew_diff("unstaged")
check("unstaged opens a patch of the working tree against the index",
      rc == 0 and calls and "+unstaged line" in calls[0].get("patch", "") and "+staged line" not in calls[0].get("patch", ""), f"{out}\n{calls}")
pane_id = "DF000000-0000-4000-8000-000000000001"
os.makedirs(os.path.join(ENV["XDG_CACHE_HOME"], "cmux-crew"), exist_ok=True)
with open(os.path.join(ENV["XDG_CACHE_HOME"], "cmux-crew", f"pane-{pane_id}.json"), "w") as fh:
    json.dump({"ws": "W", "surface": pane_id, "session": "sess-from-pane", "state": "idle"}, fh)
rc, out, calls = crew_diff("turn", SEAMUX_PANE_ID=pane_id)
check("on tmux, turn finds the pane's Claude session in its pane file",
      rc == 0 and calls and calls[0]["argv"][:3] == ["open", "--turn", "sess-from-pane/last"], f"{out}\n{calls}")
rc, out, calls = crew_diff("turn", SEAMUX_PANE_ID=pane_id, CLAUDE_CODE_SESSION_ID="sess-env")
check("…CLAUDE_CODE_SESSION_ID comes first", calls and calls[0]["argv"][2] == "sess-env/last", f"{calls}")
rc, out, calls = crew_diff("turn")
check("…and with no session known, crew-diff says so and opens nothing",
      rc == 1 and "no Claude session here" in out and not calls, f"{out}\n{calls}")

bad = results.count(False)
print(f"\nworkspaces probe: {len(results) - bad} passed, {bad} failed")
M.close()
subprocess.run(["rm", "-rf", T, MROOT])
sys.exit(1 if bad else 0)
