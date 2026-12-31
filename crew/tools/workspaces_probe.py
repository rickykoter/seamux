#!/usr/bin/env python3
"""workspaces_probe — `seamux workspaces` and its callers, on the seamux
app's tmux backend (tmux_fixture: a throwaway registry, tmux server, pane
files and stub ps), with a throwaway git origin and throwaway transcripts. No
app, no network, no real cache or state: XDG_CACHE_HOME, XDG_STATE_HOME and
every other path point into a temp dir.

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
  - restore refuses a cwd with no record or one that is gone, and forget
    drops a record; two writers at once keep both;
  - merged() is true for a landed branch, false for an unlanded one and for
    main; dormant_days() reads integrations.json and defaults to 5;
  - crew-sweep finds orphaned, merged and dormant workspaces machine-wide,
    leaves out mid-turn, planned and fresh ones, orders by Jev (a mock) or by
    merged-then-idle without it, caches by transcript size, and its wizard
    takes one key a card; sweep_dormant_days renders through options.py;
  - the plan guard: archive and close refuse a workspace `deep-plan protects`
    (a fake here, through CREW_DEEP_PLAN), naming the plan and the family;
    --family-ok is refused without a terminal, and on one asks a y/N naming
    the family and logs the yes; a deep-plan that errs or answers nonsense is
    a refusal, and no deep-plan at all is no guard. crew-sweep holds a
    protected card back even when merged, and crew-reclaim makes it a
    blocker;
  - crew-reclaim reports the mid-turn guard on a dry run and changes nothing,
    refuses a mid-turn agent, stops before deleting when the close fails, and
    refuses to close its own terminal's workspace, blocks on an ignored file
    it would delete (not on node_modules, nor on a copy of the primary
    checkout's), on another registry workspace in the worktree (which
    --fix close-others closes) and on a backend that cannot list, and
    otherwise closes the workspace and removes the worktree;
  - it takes GitHub's record of a merged PR (a stand-in gh, a github.com
    remote git reads from a temp folder) as proof the branch landed after main
    edits the same lines, but not with a commit made since, a PR merged into
    another branch, or no answer; it deletes a branch that ends at that PR's
    last commit and keeps any other; and it takes regatta's own agy hooks
    file and tauri's gen/schemas for what they are;
  - --force gets past only the guards it names and keeps what each held (a
    stash, the moved files, the branch, the plan's log line, a manifest); a
    guard it does not name, a copy that fails, an agent's session, and the
    guards no name reaches all leave the worktree where it is;
  - crew-worktree opens its worktree through seamux workspace-open --command
    on the app's tmux, and says why and prints the command when that fails
    or there is no regatta app;
  - crew-diff opens every source in lookout: the branch as the
    merge base to HEAD, commits and ranges as ranges, staged and unstaged as
    patch files kept under one name, a turn through the pane file's session.

    python3 crew/tools/workspaces_probe.py      exit 0 when all hold
"""
import glob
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


def git(cwd, *argv):
    return subprocess.run(["git", "-C", cwd] + list(argv), capture_output=True, text=True,
                          check=True).stdout.strip()


T = os.path.realpath(tempfile.mkdtemp(prefix="workspaces-probe-"))
ENV = dict(os.environ,
           XDG_CACHE_HOME=os.path.join(T, "cache"),
           CREW_CLAUDE_PROJECTS=os.path.join(T, "projects"),
           CREW_INTEGRATIONS=os.path.join(T, "integrations.json"),
           GIT_CONFIG_GLOBAL=os.path.join(T, "gitconfig"), GIT_CONFIG_NOSYSTEM="1")
# The regatta app's tmux panes set these for the session running the probe;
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

# The regatta app's tmux backend (plan remove-cmux). Its own short temp dir, since a unix socket's path is limited to
# ~104 bytes; crew's pane files share the probe's cache.
MROOT = os.path.realpath(tempfile.mkdtemp(prefix="wsp-"))
M = tmux_fixture.Machine(MROOT)
M.cache = ENV["XDG_CACHE_HOME"]
# Before the first on_tmux(): a state dir with no registry.
EMPTY_STATE = os.path.join(T, "empty-state")
os.makedirs(EMPTY_STATE)


def on_tmux():
    """Every tool from here on runs on the machine's tmux."""
    os.environ.update(M.env())


def no_registry():
    """Every tool from here on sees no registry at all."""
    os.environ.pop("SEAMUX_BACKEND", None)
    os.environ.update(XDG_STATE_HOME=EMPTY_STATE, CREW_PS=FAKE_PS)


def uid(n):
    return "5EED0000-0000-4000-8000-%012d" % n


no_registry()


class RustW:
    """`seamux workspaces`, wrapped as the in-process API the sections below
    call: one subprocess a call, through its JSON subcommands. INDEX and
    ARCHIVE are where the tool reads them (XDG_CACHE_HOME is this probe's) and can be reassigned as the probe does; ARCHIVE reaches the
    tool through CREW_WORKSPACES_ARCHIVE. _update(fn) runs fn on a copy here
    and sends the resulting sets and pops, which the tool applies under its
    lock."""

    def __init__(self):
        cache = os.path.join(os.environ["XDG_CACHE_HOME"], "cmux-crew")
        self.INDEX = os.path.join(cache, "resume-index.json")
        self.ARCHIVE = os.path.join(cache, "archive.json")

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
    """Run argv on a pseudo-terminal, typing answers[i] (or what it
    returns, when it is a function) at the i-th [y/N].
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
            a = answers[sent]
            os.write(m, ((a() if callable(a) else a) + "\n").encode())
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

# A successful restore opens a workspace and shows it with /usr/bin/open
# seamux://focus, which would bring the person's own regatta app forward and
# nothing stubs it: only the refusals run here.
print("restore and forget")
on_tmux()
check("restore of a cwd with no record refuses", not W.restore(os.path.join(T, "never"))[0])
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


stale = old_tree("stale", "dev/stale")            # dormant, quiet in its workspace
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
# Its own terminal's workspace comes from SEAMUX_WORKSPACE_ID: the caller's
# must not answer for it.


def renv():
    # workspaces through this branch's seamux, never whatever seamux this
    # machine has installed; the backend is the machine's tmux (on_tmux).
    # Not an agent's session, whoever runs the probe.
    e = {k: v for k, v in os.environ.items() if k not in ("CLAUDECODE", "CLAUDE_CODE_SESSION_ID")}
    return dict(e, CREW_RECLAIM_CONFIRMED="", SEAMUX_BIN=crew_impl.seamux_bin(), CREW_DURABLE_DIR=os.path.join(T, "durable"))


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
fix_dir = os.path.join(T, "fix-durable")
rc, out = reclaim("--fix", "aside", WS_L, CREW_DURABLE_DIR=fix_dir)
aside = glob.glob(os.path.join(fix_dir, "reclaimed", "*", "files", ".env"))
check("--fix aside moves the ignored file to crew's own folder, and closes and removes nothing",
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

put_landed()
rc, out = reclaim("--yes", WS_L)
check("an idle agent is force-closed and the worktree removed",
      rc == 0 and not M.workspaces() and not M.alive(PL) and not os.path.isdir(landed), out)

# --- crew-reclaim: a branch landed by GitHub's record --------------------------
print("crew-reclaim (merged PRs)")
M.clear()
gd = os.path.join(T, "gh")
gmain, gorigin, gbin = os.path.join(gd, "shop"), os.path.join(gd, "shop.git"), os.path.join(gd, "bin")
os.makedirs(gbin)
subprocess.run(["git", "init", "-q", "--bare", "-b", "main", gorigin], check=True)
subprocess.run(["git", "clone", "-q", gorigin, gmain], check=True, capture_output=True)
git(gmain, "remote", "set-url", "origin", "https://github.com/acme/shop.git")
git(gmain, "config", "url.%s.insteadOf" % gorigin, "https://github.com/acme/shop.git")
GH_PRS, GH_LOG = os.path.join(gd, "prs.json"), os.path.join(gd, "gh.log")
with open(os.path.join(gbin, "gh"), "w") as fh:
    fh.write("#!%s\n" % sys.executable + r"""import json, os, re, sys
open(os.environ["GH_LOG"], "a").write("asked\n")
if os.environ.get("GH_DOWN"):
    sys.exit(1)
prs, q = json.load(open(os.environ["GH_PRS"])), " ".join(sys.argv)
assert "states: MERGED" in q
print(json.dumps({"data": {"repository": {k: {"nodes": prs.get(b, [])}
                 for k, b in re.findall(r'(b\d+): pullRequests\(headRefName: "([^"]*)"', q)}}}))
""")
os.chmod(os.path.join(gbin, "gh"), 0o755)
prs = {}


def put(cwd, name, body):
    os.makedirs(os.path.dirname(os.path.join(cwd, name)), exist_ok=True)
    with open(os.path.join(cwd, name), "w") as fh:
        fh.write(body)
    git(cwd, "add", "-A")
    git(cwd, "commit", "-qm", name)
    return git(cwd, "rev-parse", "HEAD")


def pr(branch, n, into="main"):
    """A worktree on `branch` whose PR #n was squash-merged into `into`, and main then edits the same line."""
    wt = os.path.join(gd, "shop.worktrees", branch.replace("/", "-"))
    git(gmain, "worktree", "add", "-q", "-b", branch, wt, "origin/main")
    put(wt, "f%d" % n, "one\n")
    last = put(wt, "f%d" % n, "two\n")
    git(gmain, "fetch", "-q")
    git(gmain, "checkout", "-q", "--detach", "origin/" + into)
    git(gmain, "merge", "-q", "--squash", branch)
    git(gmain, "commit", "-qm", "%s (#%d)" % (branch, n))
    merge = git(gmain, "rev-parse", "HEAD")
    put(gmain, "f%d" % n, "three\n")
    git(gmain, "push", "-q", "origin", "HEAD:" + into)
    prs[branch] = [{"number": n, "url": "https://github.com/acme/shop/pull/%d" % n, "headRefOid": last,
                    "mergeCommit": {"oid": merge}}]
    json.dump(prs, open(GH_PRS, "w"))
    return wt


def gh_reclaim(*argv, **extra):
    """As the app runs it, with no terminal: extra can say otherwise."""
    open(GH_LOG, "w").close()
    extra = dict({"CREW_RECLAIM_CONFIRMED": "app"}, **extra)
    rc, out = reclaim(*argv, PATH=gbin + os.pathsep + os.environ["PATH"], GH_PRS=GH_PRS, GH_LOG=GH_LOG, **extra)
    return rc, out, len(open(GH_LOG).read().split())


def has_branch(b):
    return subprocess.run(["git", "-C", gmain, "show-ref", "-q", "--verify", "refs/heads/" + b]).returncode == 0


put(gmain, "base", "1\n")
git(gmain, "push", "-q", "origin", "HEAD:main", "HEAD:stack")
git(gmain, "fetch", "-q")
git(gmain, "remote", "set-head", "origin", "main")
gone = pr("dev/gone", 7)
rc, out, asked = gh_reclaim("--dry-run", gone, GH_DOWN="1")
check("with no answer from GitHub, a squash merge main has edited since is still not merged",
      rc == 1 and "2 commit(s) not in origin/main" in out and asked == 1, out)
rc, out, asked = gh_reclaim("--dry-run", "--no-fetch", gone)
check("--no-fetch does not ask GitHub", rc == 1 and "not merged" in out and asked == 0, out)
rc, out, asked = gh_reclaim("--dry-run", gone)
check("GitHub's record of its merged PR passes the merged check, and says the branch goes too",
      rc == 0 and "merged: PR #7 landed it in origin/main" in out and "GitHub keeps its last commit, in PR #7" in out
      and asked == 1, out)
rc, out, asked = gh_reclaim("--dry-run", "--no-fetch", gone, GH_DOWN="1")
check("…and a merge once known is not asked about again, with --no-fetch too",
      rc == 0 and "PR #7" in out and asked == 0, out)
put(gone, "later", "1\n")
rc, out, asked = gh_reclaim("--yes", gone)
check("a commit made after the merge is not merged, and nothing goes",
      rc == 1 and "not merged" in out and os.path.isdir(gone) and has_branch("dev/gone"), out)
git(gone, "reset", "-q", "--hard", "HEAD~2")
rc, out, asked = gh_reclaim("--yes", gone)
check("a worktree behind its merged PR goes, and its branch is kept: GitHub has the commit under another's name",
      rc == 0 and "merged: PR #7" in out and not os.path.isdir(gone) and has_branch("dev/gone")
      and "kept branch dev/gone" in out, out)
exact = pr("dev/exact", 8)
git(gmain, "config", "branch.dev/exact.note", "x")
rc, out, asked = gh_reclaim("--yes", exact)
check("a branch that ends at its merged PR's last commit is deleted with its worktree, and its config",
      rc == 0 and not os.path.isdir(exact) and not has_branch("dev/exact")
      and "branch.dev/exact" not in git(gmain, "config", "--list", "--local"), out)
stacked = pr("dev/stacked", 9, into="stack")
rc, out, asked = gh_reclaim("--dry-run", stacked)
check("a PR merged into another branch did not land it", rc == 1 and "not merged" in out and asked == 1, out)
twice = pr("dev/twice", 10)
git(gmain, "worktree", "add", "-q", "--force", os.path.join(gd, "again"), "dev/twice")
# Enough others after it that git is still listing them when a reader stops at the match.
adm = git(gmain, "rev-parse", "--path-format=absolute", "--git-common-dir")
for i in range(400):
    shutil.copytree(os.path.join(adm, "worktrees", "again"), os.path.join(adm, "worktrees", "z%d" % i))
    with open(os.path.join(adm, "worktrees", "z%d" % i, "HEAD"), "w") as fh:
        fh.write("ref: refs/heads/dev/none-%d\n" % i)
rc, out, asked = gh_reclaim("--yes", twice)
check("a branch another worktree has checked out is kept",
      rc == 0 and not os.path.isdir(twice) and has_branch("dev/twice"), out)
for i in range(400):
    shutil.rmtree(os.path.join(adm, "worktrees", "z%d" % i))
# Files regatta and tauri write themselves.
files = pr("dev/files", 11)
with open(os.path.join(git(gmain, "rev-parse", "--path-format=absolute", "--git-common-dir"),
                       "info", "exclude"), "a") as fh:
    fh.write(".agents/hooks.json\n/app/gen/schemas\n/web/gen/schemas\n")


def hooks_file(**others):
    """What agy_hooks_json writes, the path quoted for a space in it, with `others` beside it."""
    def cmd(e):
        return {"type": "command", "command": "'/opt/a b/seamux' crew-hook --agent agy " + e, "timeout": 10}
    d = dict({"seamux": {"Stop": [cmd("Stop")], "PreToolUse": [{"matcher": ".*", "hooks": [cmd("PreToolUse")]}]}}, **others)
    os.makedirs(os.path.join(files, ".agents"), exist_ok=True)
    json.dump(d, open(os.path.join(files, ".agents", "hooks.json"), "w"))
    return d


def lost():
    rc, out, _ = gh_reclaim("--json", files)
    return next(c for c in json.loads(out)["checks"] if c["id"] == "ignored")["items"]


hooks_file()
check("regatta's own agy hooks file is not a file that would be lost", lost() == [], str(lost()))
os.makedirs(os.path.join(files, "sub", ".agents"))
shutil.copy(os.path.join(files, ".agents", "hooks.json"), os.path.join(files, "sub", ".agents", "hooks.json"))
check("…nor is one in the folder below that agy opened in", lost() == [], str(lost()))
hooks_file(mine={"Stop": [{"type": "command", "command": "say done"}]})
check("…but one with somebody's own hooks beside them is", lost() == [".agents/hooks.json"], str(lost()))
d = hooks_file()
d["seamux"]["Stop"].append({"type": "command", "command": "seamux crew-hook --agent agy Stop; say done"})
json.dump(d, open(os.path.join(files, ".agents", "hooks.json"), "w"))
check("…and so is one with another command under regatta's name", lost() == [".agents/hooks.json"], str(lost()))
hooks_file()
for d in ("app", "web"):
    os.makedirs(os.path.join(files, d, "gen", "schemas"))
    open(os.path.join(files, d, "gen", "schemas", "acl.json"), "w").write("{}")
open(os.path.join(files, "app", "tauri.conf.json"), "w").write("{}")
check("an ignored gen/schemas beside a tauri.conf.json is build output, and one without it is not",
      lost() == ["web/gen/schemas/acl.json"], str(lost()))

# --- crew-reclaim --force ------------------------------------------------------
print("crew-reclaim --force")
KEPT = os.path.join(T, "durable", "reclaimed")


def kept():
    """Every folder a force kept something in, oldest first, with its manifest."""
    return [(d, json.load(open(os.path.join(d, "manifest.json")))) for d in sorted(glob.glob(os.path.join(KEPT, "*")))]


def stashes():
    return git(gmain, "stash", "list")


def held_tree(branch, n):
    """A worktree whose PR landed, then a commit, an edit, an untracked file and two ignored ones."""
    wt = pr(branch, n)
    put(wt, "late", "1\n")
    with open(os.path.join(wt, "base"), "w") as fh:
        fh.write("edited\n")
    os.makedirs(os.path.join(wt, "sub"))
    for name, body in (("new file", "n\n"), (".env", "SECRET=1\n"), ("sub/.env", "SECRET=2\n")):
        with open(os.path.join(wt, name), "w") as fh:
            fh.write(body)
    return wt


with open(os.path.join(adm, "info", "exclude"), "a") as fh:
    fh.write(".env\n")
ALL = "dirty,ignored,merged"
WS_F = uid(43)
held = held_tree("dev/held", 20)
rc, out, _ = gh_reclaim("--json", held)
fc = {c["id"]: c["forceable"] for c in json.loads(out)["checks"] if c["kind"] == "fail"}
check("--json says which failed guards --force can get past",
      fc == {"merged": "merged", "dirty": "dirty", "ignored": "ignored"}, json.dumps(fc))
rc, out, _ = gh_reclaim("--force", "dirty,merged", "--yes", held)
check("a guard --force does not name still blocks, and nothing is stashed or moved",
      rc == 1 and "1 blocker" in out and os.path.isfile(os.path.join(held, ".env")) and not stashes() and not kept(), out)
rc, out, _ = gh_reclaim("--force", ALL + ",sandbox", "--yes", held)
check("a guard that cannot be forced is refused by name", rc == 1 and "cannot get past 'sandbox'" in out, out)
rc, out, _ = gh_reclaim("--force", ALL, "--yes", held, CLAUDECODE="1")
check("--force is refused in an agent's session", rc == 1 and "not an agent's" in out and os.path.isdir(held), out)
rc, out, _ = gh_reclaim("--force", ALL, "--yes", held, CREW_RECLAIM_CONFIRMED="")
check("…and with no terminal, when the app did not confirm it: not every agent says it is one",
      rc == 1 and "needs a person at a terminal" in out and os.path.isdir(held) and not stashes() and not kept(), out)
rc, out, _ = gh_reclaim("--force", ALL, "--dry-run", held, CLAUDECODE="1", CREW_RECLAIM_CONFIRMED="")
check("…though a dry run of it says what would be kept, and changes nothing",
      rc == 0 and "forced: stashed first" in out and "branch dev/held is kept" in out and not stashes() and not kept(), out)
blocked = os.path.join(T, "not-a-folder")
open(blocked, "w").close()
rc, out, _ = gh_reclaim("--force", ALL, "--yes", held, CREW_DURABLE_DIR=blocked)
check("with nowhere to keep the copies, nothing is changed",
      rc == 1 and "nothing was changed" in out and not stashes() and os.path.isfile(os.path.join(held, ".env")), out)
os.chmod(os.path.join(held, "sub"), 0o555)   # .env cannot be moved out of it
rc, out, _ = gh_reclaim("--force", ALL, "--yes", held)
os.chmod(os.path.join(held, "sub"), 0o755)
check("a move that fails keeps the worktree, and the manifest says what had moved",
      rc == 1 and "a copy failed" in out and os.path.isdir(held) and len(kept()) == 1
      and kept()[0][1]["files"] == [".env"] and not stashes() and os.path.isfile(os.path.join(held, "new file")), out)
shutil.move(os.path.join(kept()[0][0], "files", ".env"), os.path.join(held, ".env"))
shutil.rmtree(kept()[0][0])
last = git(held, "rev-parse", "HEAD")
with open(os.path.join(held, ".gitignore"), "w") as fh:   # uncommitted: the stash takes it back
    fh.write("*.secret\n")
open(os.path.join(held, "a.secret"), "w").write("S\n")
rc, out, _ = gh_reclaim("--force", ALL, "--yes", held)
k, m = (kept() or [("", {})])[-1]
check("--force removes the worktree and keeps the branch with the commit that did not land",
      rc == 0 and not os.path.isdir(held) and git(gmain, "rev-parse", "dev/held") == last and "kept branch dev/held" in out, out)
check("…the ignored files, by their paths, where only the person can read",
      k and [open(os.path.join(k, "files", f)).read() for f in (".env", "sub/.env")] == ["SECRET=1\n", "SECRET=2\n"]
      and os.stat(k).st_mode & 0o77 == 0, out)
sha = (m.get("stash") or {}).get("commit", "")
check("…the edit and the untracked file, in the stash the manifest names",
      sha and git(gmain, "show", sha + ":base") == "edited" and git(gmain, "show", sha + "^3:new file") == "n", json.dumps(m))
check("…and a manifest of it all", m.get("branch") == "dev/held" and m.get("head") == last and m.get("plans") == []
      and sorted(m.get("files", [])) == [".env", "a.secret", "sub/.env"] and m.get("worktree") == os.path.realpath(held), json.dumps(m))
# Another git holds the index: status still reads, a stash fails.
torn = pr("dev/torn", 24)
open(os.path.join(torn, "base"), "w").write("mine\n")
open(os.path.join(git(torn, "rev-parse", "--absolute-git-dir"), "index.lock"), "w").close()
with open(os.path.join(torn, ".env"), "w") as fh:
    fh.write("SECRET=4\n")
rc, out, _ = gh_reclaim("--force", ALL, "--yes", torn)
k = (kept() or [("", {})])[-1][0]
check("a stash that fails keeps the worktree, and says where the files already moved are",
      rc == 1 and "git stash failed" in out and "1 ignored file(s) from it are in %s/files" % k in out
      and os.path.isfile(os.path.join(k, "files", ".env")) and os.path.isdir(torn), out)
# A build folder only an uncommitted .gitignore hides: the stash takes that back, and the folder is left over.
left = pr("dev/left", 25)
with open(os.path.join(left, ".gitignore"), "w") as fh:
    fh.write("dist/\n")
os.makedirs(os.path.join(left, "dist"))
open(os.path.join(left, "dist", "app.js"), "w").write("x\n")
rc, out, _ = gh_reclaim("--force", ALL, "--yes", left)
k = [d for d, m in kept() if m["branch"] == "dev/left"]
check("files left over after the stash keep the worktree, and it says which stash has the changes",
      rc == 1 and "still holds files that were not kept" in out and k
      and 'are in the stash "crew-reclaim: %s"' % os.path.basename(k[0]) in out
      and os.path.isfile(os.path.join(left, "dist", "app.js")), out)
# Named, but with nothing to hold when it was reported: a file that turns up while it asks is not agreed to.
sudden = pr("dev/sudden", 23)


def appear():
    with open(os.path.join(sudden, ".env"), "w") as fh:
        fh.write("SECRET=3\n")
    return "y"


n_kept = len(kept())
rc, out = on_tty(["bash", RECLAIM, "--force", ALL, sudden], [appear], cwd=T,
                 env=dict(renv(), PATH=gbin + os.pathsep + os.environ["PATH"], GH_PRS=GH_PRS, GH_LOG=GH_LOG))
check("an ignored file that turns up after a report with none is not deleted, though --force names ignored",
      rc == 1 and "picked up ignored files" in out and os.path.isfile(os.path.join(sudden, ".env")) and len(kept()) == n_kept, out)
# A plan, with a workspace to close.
plan_wt = pr("dev/planned", 21)
v = dict(verdict(plan_wt), family=None, plan="shelf", why="plan shelf is delivery")
protect({plan_wt: v})
M.workspace(WS_F, "planned", plan_wt)
PF = M.pane(None, WS_F, plan_wt, jobs=["zsh", "claude"], state="working", session="s-f")
rc, out, _ = gh_reclaim("--force", "plan:shelf", "--yes", WS_F)
check("--force does not get past an agent mid-turn", rc == 1 and "mid-turn" in out and os.path.isdir(plan_wt) and M.alive(PF), out)
M.pane_file(PF, WS_F, "idle", session="s-f")
rc, out, _ = gh_reclaim("--force", "plan:other", "--yes", WS_F)
check("a plan --force does not name still blocks", rc == 1 and "plan shelf is delivery" in out and M.alive(PF), out)
r = subprocess.run([crew_impl.seamux_bin(), "workspaces", "close", "--plan-ok", "other", WS_F], env=renv(), capture_output=True, text=True)
check("…and seamux workspaces close --plan-ok refuses it too", r.returncode == 1 and "plan shelf" in r.stderr and M.alive(PF), r.stderr)
r = subprocess.run([crew_impl.seamux_bin(), "workspaces", "close", "--plan-ok", "shelf", WS_F],
                   env=dict(renv(), CLAUDECODE="1"), capture_output=True, text=True)
check("…as it does the right one in an agent's session", r.returncode == 1 and "not an agent's" in r.stderr and M.alive(PF), r.stderr)
rc, out, _ = gh_reclaim("--force", "plan:shelf", "--yes", WS_F)
lg = (family_log() or [{}])[-1]
check("a plan it names is closed over, logged and in the manifest; the landed branch goes",
      rc == 0 and not os.path.isdir(plan_wt) and not M.alive(PF) and lg.get("plan") == "shelf"
      and any(l.get("by") == "crew-reclaim --force" and l["cwd"] == os.path.realpath(plan_wt) for l in family_log()) and lg.get("cwd") == plan_wt
      and any(m["plans"] == ["shelf"] for _, m in kept()) and not has_branch("dev/planned"), out + json.dumps(lg))
bare = pr("dev/bare", 22)
protect({bare: dict(v, root=bare)})
rc, out, _ = gh_reclaim("--force", "plan:shelf", "--yes", bare)
lg = (family_log() or [{}])[-1]
check("…and with no workspace to close, crew-reclaim logs it itself",
      rc == 0 and not os.path.isdir(bare) and lg.get("cwd") == os.path.realpath(bare) and lg.get("by") == "crew-reclaim --force", out + json.dumps(lg))
# What a stash cannot take is not offered to --force, and stops it before the close.
odd = pr("dev/odd", 26)
M.workspace(WS_F, "odd", odd)
PO = M.pane(None, WS_F, odd, jobs=["zsh", "claude"], state="idle", session="s-o")


def dirty_check():
    _, said, _ = gh_reclaim("--json", WS_F)
    c = next(c for c in json.loads(said)["checks"] if c["id"] == "dirty")
    return c["kind"], c["forceable"], c["fixes"]


subprocess.run(["git", "init", "-q", os.path.join(odd, "notes", "inner")], check=True)
open(os.path.join(odd, "notes", "inner", "x"), "w").write("x\n")
nested = dirty_check()
rc, out, _ = gh_reclaim("--yes", "--force", ALL, WS_F)
check("a git repo nested in the worktree cannot be stashed: --force is not offered, and nothing is closed",
      nested == ("fail", None, ["discard"]) and rc == 1 and "cannot take them all" in out and M.alive(PO)
      and os.path.isfile(os.path.join(odd, "notes", "inner", "x")), json.dumps(nested) + out)
git(os.path.join(odd, "notes", "inner"), "add", "x")
git(os.path.join(odd, "notes", "inner"), "commit", "-qm", "x")
subprocess.run(["git", "-C", odd, "add", "notes/inner"], capture_output=True)
staged = dirty_check()
git(odd, "commit", "-qm", "as a submodule")
clean = git(odd, "status", "--short")
git(os.path.join(odd, "notes", "inner"), "commit", "-q", "--allow-empty", "-m", "y")
check("…nor once it is staged, nor new commits in a submodule",
      (staged, clean, dirty_check()) == (("fail", None, ["discard"]), "", ("fail", None, ["discard"])), json.dumps(staged) + clean)
git(odd, "reset", "-q", "--hard", "HEAD~1")
shutil.rmtree(os.path.join(odd, "notes"), ignore_errors=True)
open(os.path.join(odd, "later"), "w").write("x\n")
git(odd, "add", "-N", "later")
check("…nor a file only marked to be added", dirty_check() == ("fail", None, ["discard"]), git(odd, "status", "--short"))
git(odd, "rm", "-q", "--cached", "-f", "later")
os.remove(os.path.join(odd, "later"))
git(odd, "branch", "-q", "side", "HEAD~1")
open(os.path.join(odd, "f26"), "w").write("mine\n")
git(odd, "commit", "-qam", "mine")
git(odd, "switch", "-q", "side")
open(os.path.join(odd, "f26"), "w").write("theirs\n")
git(odd, "commit", "-qam", "theirs")
subprocess.run(["git", "-C", odd, "merge", "-q", "dev/odd"], capture_output=True)
check("nor is a merge conflict", dirty_check() == ("fail", None, ["discard"]), git(odd, "status", "--short"))
git(odd, "reset", "-q", "--hard")
open(os.path.join(odd, "plain folder.txt"), "w").write("x\n")
os.makedirs(os.path.join(odd, "new folder"))
open(os.path.join(odd, "new folder", "y"), "w").write("y\n")
check("new files and folders are", dirty_check() == ("fail", "dirty", ["stash", "discard"]))
M.clear()
# Two live plans at one folder: each needs its own name, here and in the close.
both = pr("dev/both", 23)
one, two = dict(v, root=both), dict(v, root=both, plan="second", why="plan second is implementing")
protect({both: dict(one, why=one["why"] + "; " + two["why"], plans=[one, two])})
M.workspace(WS_F, "both", both)
PB = M.pane(None, WS_F, both, jobs=["zsh", "claude"], state="idle", session="s-b")
rc, out, _ = gh_reclaim("--json", WS_F)
held = [c for c in json.loads(out)["checks"] if c["id"] == "plan"]
check("--json names each live plan at a folder, each with its reason and its own force",
      [(c["text"], c["forceable"]) for c in held] == [("plan shelf is delivery", "plan:shelf"), ("plan second is implementing", "plan:second")], out)
rc, out, _ = gh_reclaim("--force", "plan:shelf", "--yes", WS_F)
check("…and naming one leaves the other in the way", rc == 1 and "plan second is implementing" in out and M.alive(PB), out)
r = subprocess.run([crew_impl.seamux_bin(), "workspaces", "close", "--plan-ok", "shelf", WS_F], env=renv(), capture_output=True, text=True)
check("…in the close too", r.returncode == 1 and "plan second" in r.stderr and M.alive(PB), r.stderr)
rc, out, _ = gh_reclaim("--yes", "--force", "plan:shelf,plan:second", "--at", gmain, WS_F)
check("--at refuses a workspace that is somewhere else than its caller saw", rc == 1 and "is in %s now" % os.path.realpath(both) in out and M.alive(PB), out)
git(both, "switch", "-qc", "dev/fresh", "origin/main")
rc, out, _ = gh_reclaim("--yes", "--force", "plan:shelf,plan:second", "--at", both, "--on", "dev/both", WS_F)
check("--on refuses a worktree switched to another branch since, even a fresh one with nothing on it",
      rc == 1 and "is on dev/fresh now, not dev/both" in out and M.alive(PB) and has_branch("dev/fresh"), out)
git(both, "switch", "-q", "dev/both")
was = len(family_log())
rc, out, _ = gh_reclaim("--yes", "--force", "plan:shelf,plan:second", "--at", both, "--on", "dev/both", WS_F)
check("both named, it goes: each override is logged, and the manifest has both",
      rc == 0 and not os.path.isdir(both) and not M.alive(PB) and {l["plan"] for l in family_log()[was:]} == {"shelf", "second"}
      and any(m["plans"] == ["shelf", "second"] for _, m in kept()), out)
protect({})
rc, out, _ = gh_reclaim("--json", "--force", ALL, gmain)
check("--force does not get past the primary checkout or a detached HEAD",
      rc == 1 and {"primary", "detached"} <= {c["id"] for c in json.loads(out)["checks"] if c["kind"] == "fail" and not c["forceable"]}, out)

# --- crew-worktree (plan cmux-shell-tools) -----------------------------------
# A temp repo with a local bare origin and a stub seamux that logs its calls.
# HOME is a temp dir: nothing here reaches the real stores (L8).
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
if a[:1] == ["workspace-open"]:
    if os.environ.get("STUB_OPEN_RC", "0") != "0":
        print("workspace-open: tmux refused", file=sys.stderr); sys.exit(1)
    print("opened W9 for %s (tmux)" % a[1]); sys.exit(0)
sys.exit(0)
""")
os.chmod(STUB_SEAMUX, 0o755)


def worktree(branch, *argv, **extra):
    open(WT_LOG, "w").close()
    env = dict(ENV, HOME=os.path.join(wt_root, "home"), CREW_CODE_ROOT=wt_code, SEAMUX_BIN=STUB_SEAMUX,
               CREW_REMOTE="1", WT_LOG=WT_LOG)
    env.update(extra)
    r = subprocess.run(["bash", WTOOL, "--repo", "shop"] + list(argv) + [branch], cwd=wt_root, env=env,
                       capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=120)
    calls = [json.loads(l) for l in open(WT_LOG) if l.strip()]
    return r.returncode, r.stdout + r.stderr, calls


wt_path = os.path.join(wt_code, "shop.worktrees", "on-tmux")
rc, out, calls = worktree("on-tmux")
opens = [c for c in calls if c[1:2] == ["workspace-open"]]
check("on tmux, crew-worktree opens the worktree through seamux workspace-open --command",
      rc == 0 and opens == [["seamux", "workspace-open", wt_path, "--command", 'claude --remote-control "shop/dev/on-tmux"']]
      and os.path.isdir(wt_path) and "dev/on-tmux ready at" in out and "open it yourself" not in out, f"{out}\n{calls}")
rc, out, calls = worktree("refused", STUB_OPEN_RC="1")
check("when workspace-open fails, crew-worktree says why and prints the command to start it with",
      rc == 0 and "did not open it: workspace-open: tmux refused" in out
      and "start it with: cd " in out and 'claude --remote-control "shop/dev/refused"' in out, out)
rc, out, calls = worktree("no-app", SEAMUX_BIN=os.path.join(wt_root, "no-such-seamux"))
check("with no regatta app, crew-worktree says so and prints the command to start it with",
      rc == 0 and "no regatta app here" in out and not calls
      and "start it with: cd " in out and 'claude --remote-control "shop/dev/no-app"' in out
      and os.path.isdir(os.path.join(wt_code, "shop.worktrees", "no-app")), f"{out}\n{calls}")

# --- crew-diff, every source as a lookout review (plan cmux-shell-tools) ----
# A stub lookout logs its argv, and for --patch the file's text.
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
    env = dict(ENV, HOME=os.path.join(df, "home"), LOOKOUT_BIN=STUB_LOOKOUT, DF_LOG=DF_LOG, **extra)
    env.pop("CLAUDE_CODE_SESSION_ID", None)
    env.update({k: v for k, v in extra.items()})
    r = subprocess.run(["bash", DTOOL] + list(argv), cwd=df_repo, env=env, capture_output=True, text=True,
                       stdin=subprocess.DEVNULL, timeout=60)
    return r.returncode, r.stdout + r.stderr, [json.loads(l) for l in open(DF_LOG) if l.strip()]


rc, out, calls = crew_diff("branch")
check("crew-diff branch opens lookout on the merge base to HEAD, committed only",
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
