#!/usr/bin/env python3
"""hooks_probe — crew's Claude Code hooks, options, merge_settings and the
status line, in a throwaway HOME. No app, no network.

The hooks run through crew/hooks/seamux-hook.sh and seamux-asked.sh, so the
work is this branch's `seamux crew-hook` and `seamux asked-hook`, from a copy
of the crew tree. In that copy every tool a hook spawns (crew-sync,
crew-feed, crew-color, crew-listen, crew-artifacts, cachefacts, asked,
judgments) is a stub that appends its argv to a spawn log, and
SEAMUX_TOOLS_BY_PATH makes seamux run those stubs, so a detached spawn is
asserted by name rather than run for real.

Logic both backends share runs on the tmux backend (plan remove-cmux):
tmux_fixture's machine, with a registry, a real tmux server on its own
socket and crew's pane files, and each hook run as in an app pane
(SEAMUX_WORKSPACE_ID, SEAMUX_PANE_ID, SEAMUX_BACKEND=tmux). There a hook
writes pane files, markers and the registry, and never cmux. What a hook
writes to cmux alone (the lane and the description's phase tokens, banners,
the tab name and colour, the progress pill, the status line's cmux colour)
and triage keep their checks against fakecmux (`cmux` on PATH and
$CREW_CMUX), marked "cmux only", to go with that code.

What is asserted, per event and tool:

  - the guard: with no workspace, CREW_DISABLED, or the disabled file,
    nothing runs;
  - session: options rendered first (with CLAUDE_PLUGIN_ROOT), the session
    marker (never under CREW_ADOPT), the registry's title from the branch's
    ticket, the worktree pin, crew-color's colour, an idle pane and a history
    line; on cmux the tab name, the colour and crew-listen;
  - pretool: no hold means no binary; a lane marker is released, except for
    AskUserQuestion or a subagent's tool use; a turn-end ask is taken back;
  - ask / answered / notification: the pane's state and question, the lane
    and question markers; on cmux the lane, phase, banner text and crew-feed;
  - task: the pane's progress label; on cmux the bar, checklist and pill;
  - stop: stop_hook_active is a no-op; the review lane only on unreviewed
    work; throttled crew-sync; cachefacts --stop's stdout reaching Claude
    and --sleep detached; crew-artifacts index; the turn-end follow-up only
    with TypeSafe available; on cmux the feed tokens, phase and banner;
  - background work: each task on the pane's list until it ends;
  - end: lane released, the pane ended;
  - asked-hook: a judgment of "asked" marks the pane, lane and asked marker;
    "not asked" only records the ranking; no judgment, or a transcript that
    grew, does nothing;
  - two panes in one workspace: each pane's own state file, and markers that
    are their roll-up, so one Claude's stop, prompt or end never clears
    another's ask;
  - StopFailure: the pane stopped with what limited it, until the next prompt;
  - options, merge_settings and statusline: their files and lines (the
    colour lead from the registry and crew-color on tmux, from cmux on cmux);
  - triage, cmux's notification hook, on fakecmux.

    python3 crew/tools/hooks_probe.py      exit 0 when all hold
"""
import calendar
import colorsys
import datetime
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
SRC = os.environ.get("PROBE_CREW_SRC") or os.path.join(REPO, "crew")
FAKE = os.path.join(HERE, "fakecmux.py")
sys.path.insert(0, HERE)
import crew_impl  # noqa: E402

BASH = shutil.which("bash") or "/bin/bash"
results = []


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(f"  {'ok  ' if cond else 'FAIL'} {name}" + (f"\n       {extra}" if extra and not cond else ""))


T = os.path.realpath(tempfile.mkdtemp(prefix="hooks-probe-"))
HOME = os.path.join(T, "home")
CACHE = os.path.join(HOME, ".cache")
STATE = os.path.join(CACHE, "cmux-crew")
HISTORY = os.path.join(HOME, ".claude", "crew", "history")
NOTES = os.path.join(HOME, ".claude", "crew", "notifications")


def notes():
    """Every notification log line so far, oldest first."""
    if not os.path.isdir(NOTES):
        return []
    return [json.loads(l) for f in sorted(os.listdir(NOTES)) for l in open(os.path.join(NOTES, f)) if l.strip()]
LIVE = os.path.join(T, "live")
SPAWN = os.path.join(T, "spawn.log")
BIN = os.path.join(T, "bin")
NOCC = os.path.join(T, "bin-nocc")
for d in (HOME, LIVE, BIN, NOCC):
    os.makedirs(d)

# --- the crew tree, with stubs where a hook spawns something ----------------------
CREW = os.path.join(T, "crew")
shutil.copytree(SRC, CREW, ignore=shutil.ignore_patterns("node_modules", "__pycache__", "*.pyc"))

STUB = r'''#!/usr/bin/env python3
import os, sys
name = os.path.basename(sys.argv[0])
with open(os.environ["PROBE_SPAWN_LOG"], "a") as fh:
    fh.write(" ".join([name] + sys.argv[1:]) + "\n")
if name == "crew-color" and sys.argv[1:2] == ["assign"]:
    print("#1565C0")
elif name == "asked":
    seen = sys.stdin.read()
    if sys.argv[1:2] == ["judge"] and os.environ.get("PROBE_ASKED_SEEN"):
        # What the stop hook's payload file held when the judge read it.
        with open(os.environ["PROBE_ASKED_SEEN"], "w") as fh:
            fh.write(seen)
    if sys.argv[1:2] == ["available"]:
        sys.exit(int(os.environ.get("PROBE_ASKED_AVAILABLE", "1")))
    out = os.environ.get("PROBE_ASKED_OUT", "")
    if out:
        sys.stdout.write(out + "\n")
    sys.exit(int(os.environ.get("PROBE_ASKED_RC", "2")))
elif name == "judgments":
    with open(os.environ["PROBE_SPAWN_LOG"], "a") as fh:
        fh.write("judgments stdin " + sys.stdin.read() + "\n")
elif name == "cachefacts" and sys.argv[1:2] == ["--stop"]:
    sys.stdout.write(os.environ.get("PROBE_CACHEFACTS_OUT", ""))
'''


def put_exe(path, text):
    with open(path, "w") as fh:
        fh.write(text)
    os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


for rel in ("bin/crew-sync", "bin/crew-feed", "bin/crew-color", "bin/crew-listen",
            "bin/crew-artifacts", "bin/crew-code", "bin/crew-sandbox", "hooks/cachefacts", "hooks/asked", "board/judgments"):
    put_exe(os.path.join(CREW, rel), STUB)

put_exe(os.path.join(BIN, "cmux"), f'#!/bin/sh\nexec "{sys.executable}" "{FAKE}" "$@"\n')
put_exe(os.path.join(NOCC, "cmux"), f'#!/bin/sh\nexec "{sys.executable}" "{FAKE}" "$@"\n')
put_exe(os.path.join(BIN, "ccusage"), f'''#!{sys.executable}
import os, sys
with open(os.environ["PROBE_SPAWN_LOG"], "a") as fh:
    fh.write(" ".join(["ccusage"] + sys.argv[1:]) + "\\n")
sys.stdout.write(open(os.environ["PROBE_CCUSAGE_" + sys.argv[1].upper()]).read())
''')
for d in (BIN, NOCC):
    os.symlink(sys.executable, os.path.join(d, "python3"))
    if crew_impl.seamux_bin():
        # The shims exec `seamux` from PATH: make it the one crew_impl runs.
        os.symlink(os.path.abspath(crew_impl.seamux_bin()), os.path.join(d, "seamux"))
if crew_impl.seamux_bin():
    # ...and from ~/.local/bin, where install.sh links it and the shims look.
    os.makedirs(os.path.join(HOME, ".local", "bin"))
    os.symlink(os.path.abspath(crew_impl.seamux_bin()), os.path.join(HOME, ".local", "bin", "seamux"))

GIT = shutil.which("git")
SYS_PATH = os.pathsep.join(p for p in ("/usr/bin", "/bin", "/usr/sbin", "/sbin",
                                       os.path.dirname(GIT)) if p)


def git(cwd, *argv):
    return subprocess.run([GIT, "-C", cwd] + list(argv), capture_output=True, text=True,
                          check=True).stdout.strip()


# A clone on a ticket branch that tracks its upstream, so "ahead" is countable.
ORIGIN = os.path.join(T, "origin.git")
subprocess.run([GIT, "init", "-q", "--bare", "-b", "main", ORIGIN], check=True)
WT = os.path.join(T, "repo")
subprocess.run([GIT, "clone", "-q", ORIGIN, WT], check=True, capture_output=True)
for k, v in (("user.email", "probe@example.invalid"), ("user.name", "probe"),
             ("commit.gpgsign", "false"), ("core.hooksPath", "/dev/null")):
    git(WT, "config", k, v)
open(os.path.join(WT, "a.txt"), "w").write("a\n")
git(WT, "add", "a.txt")
git(WT, "commit", "-qm", "a")
git(WT, "push", "-q", "origin", "HEAD:main")
BRANCH = "dev/thing-proj-123"
LABEL = "PROJ-123 · thing"
git(WT, "checkout", "-qb", BRANCH)
git(WT, "push", "-q", "-u", "origin", BRANCH)
MAIN_WT = os.path.join(T, "plain")
subprocess.run([GIT, "clone", "-q", ORIGIN, MAIN_WT], check=True, capture_output=True)

TRANSCRIPT = os.path.join(T, "t.jsonl")
open(TRANSCRIPT, "w").write('{"type":"user"}\n')
SIZE = str(os.path.getsize(TRANSCRIPT))

# --- running things -----------------------------------------------------------------
FAKE_DIR = os.path.join(T, "cmux")
os.makedirs(FAKE_DIR)
DB = os.path.join(FAKE_DIR, "workspaces.json")
CLOG = os.path.join(FAKE_DIR, "cmux.log")


def row(desc="", color="", title="thing", ws="ws-1"):
    return {"id": ws, "ref": "workspace:1", "title": title, "current_directory": WT,
            "custom_color": color, "description": desc}


def reset(rows=None, state=True):
    """A fresh fake cmux, spawn log and (by default) crew state."""
    json.dump(rows if rows is not None else [row()], open(DB, "w"))
    open(CLOG, "w").close()
    open(SPAWN, "w").close()
    if state:
        shutil.rmtree(STATE, ignore_errors=True)
        os.makedirs(STATE)
        # Throttled by default: a fresh stamp means no crew-sync spawn.
        open(os.path.join(STATE, "sync-stamp"), "w").write(str(int(time.time())))
        open(os.path.join(STATE, "listen.off"), "w").close()


def env_for(ws="ws-1", path=BIN, **extra):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("CMUX_", "CLAUDE_PLUGIN_", "CREW_", "TYPESAFE", "PROBE_",
                                "XDG_", "SEAMUX_")) and k not in ("TMUX", "TMUX_PANE")}
    env.update(HOME=HOME, XDG_CACHE_HOME=CACHE, FAKE_CMUX_DIR=FAKE_DIR,
               CREW_CMUX=os.path.join(path, "cmux"), PROBE_SPAWN_LOG=SPAWN,
               CREW_LIVE=LIVE, PATH=path + os.pathsep + SYS_PATH)
    # What crew_impl.env adds, with CREW_HOME on the copy under test.
    # SEAMUX_TOOLS_BY_PATH: seamux spawns crew tools from the copy, by path,
    # so the stubs below log each spawn.
    env.update(CREW_CMUX_TRANSPORT="cli", CREW_HOME=CREW,
               SEAMUX_TOOLS_BY_PATH="1")
    if ws:
        env["CMUX_WORKSPACE_ID"] = ws
    env.update({k: v for k, v in extra.items() if v is not None})
    return env


def shim(tool, sh):
    """The shim seamux's `tool` stands behind; refused if seamux lacks it."""
    if not crew_impl.has(tool):
        raise crew_impl.NotPorted("seamux does not register %r" % tool)
    return sh


def hook_argv(event):
    return [BASH, os.path.join(CREW, "hooks", shim("crew-hook", "seamux-hook.sh")), event]


def asked_argv(size):
    return [BASH, os.path.join(CREW, "hooks", shim("asked-hook", "seamux-asked.sh")), size]


def tool_argv(name, *argv):
    """`seamux <name>` and its arguments."""
    return crew_impl.argv(name) + list(argv)


def payload(**kw):
    p = {"session_id": "s-1", "cwd": WT, "transcript_path": TRANSCRIPT}
    p.update(kw)
    return json.dumps(p)


def run(argv, stdin="", env=None, settle=True):
    r = subprocess.run(argv, input=stdin, env=env or env_for(), capture_output=True, text=True,
                       timeout=30, cwd=T)
    if settle:
        quiet()
    return r


def hook(event, stdin=None, **env):
    return run(hook_argv(event), payload() if stdin is None else stdin, env_for(**env))


def quiet():
    """Wait until the detached spawns stop writing, so an absence means absence."""
    last, steady = None, 0
    for _ in range(60):
        now = (os.path.getsize(SPAWN), os.path.getsize(CLOG))
        steady = steady + 1 if now == last else 0
        if steady >= 4:
            return
        last = now
        time.sleep(0.05)


def wait_for(pred, timeout=8.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.05)
    return pred()


def log():
    return open(CLOG).read().splitlines()


def spawns():
    return open(SPAWN).read().splitlines()


def desc(ws="ws-1"):
    return next((w.get("description") for w in json.load(open(DB)) if w["id"] == ws), None)


def color(ws="ws-1"):
    return next((w.get("custom_color") for w in json.load(open(DB)) if w["id"] == ws), None)


def marker(name):
    return os.path.exists(os.path.join(STATE, name))


def touch(name):
    open(os.path.join(STATE, name), "w").close()


# --- the tmux machine ----------------------------------------------------------------
# The backend that stays: a hook here runs as in an app pane, with the
# workspace and pane ids the app gives its sessions. ws-1's pane is P1.
import tmux_fixture  # noqa: E402

# Under /tmp: a unix socket's path must stay short, and $TMPDIR's is long.
MT = tempfile.mkdtemp(prefix="hp-", dir="/tmp")
M = tmux_fixture.Machine(MT)
P = "P1"
M.workspace("ws-1", "thing", WT)
M.pane(P, "ws-1", WT)


def tenv(pane=P, ws="ws-1", **extra):
    """A hook's env in a tmux pane of the app: SEAMUX_* ids, no CMUX_*."""
    env = env_for(ws=None)
    env.update(M.env(cache=CACHE))
    if ws:
        env["SEAMUX_WORKSPACE_ID"] = ws
    if pane:
        env["SEAMUX_PANE_ID"] = pane
    env.update({k: v for k, v in extra.items() if v is not None})
    return env


def thook(event, stdin=None, pane=P, **env):
    return run(hook_argv(event), payload() if stdin is None else stdin, tenv(pane, **env))


def treset(desc="", title="thing", state=True):
    """reset(), and ws-1's registry record afresh."""
    reset([row()], state)
    M.workspace("ws-1", title, WT, description=desc)


def tpane(pane=P):
    f = os.path.join(STATE, f"pane-{pane}.json")
    return json.load(open(f)) if os.path.exists(f) else {}


def tstate(pane=P):
    return tpane(pane).get("state")


def tstamp(pane=P):
    f = os.path.join(STATE, f"pane-{pane}.json")
    return os.stat(f).st_mtime_ns if os.path.exists(f) else None


def rws(ws="ws-1"):
    return next((w for w in M.workspaces() if w.get("id") == ws), {})


print("as seamux (%s): %s" % (crew_impl.seamux_bin(), ", ".join(
    t for t in ("crew-hook", "asked-hook", "options", "merge_settings", "statusline", "triage")
    if crew_impl.has(t))))

# --- the guard ------------------------------------------------------------------------
print("guard")
treset()
r = run(hook_argv("session"), payload(), tenv(ws=None))
check("with no workspace (no SEAMUX_WORKSPACE_ID, no CMUX_WORKSPACE_ID) a hook does nothing",
      r.returncode == 0 and not r.stdout and not log() and not marker("session-s-1")
      and not tpane() and rws().get("title") == "thing", f"{log()} {rws()}")
r = thook("session", CREW_DISABLED="1")
check("CREW_DISABLED makes it a no-op", r.returncode == 0 and not tpane() and not marker("session-s-1")
      and rws().get("title") == "thing", rws())
touch("disabled")
r = thook("stop")
check("…and so does the disabled file", r.returncode == 0 and not tpane() and not spawns(), spawns())

# The seamux shims without a seamux: every event a no-op, whichever way the run goes.
if os.path.exists(os.path.join(CREW, "hooks", "seamux-hook.sh")):
    treset()
    touch("lane-ws-1")
    quiet_all = True
    for ev in ("session", "pretool", "ask", "answered", "task", "notification", "stop", "end"):
        r = run([BASH, os.path.join(CREW, "hooks", "seamux-hook.sh"), ev], payload(),
                tenv(SEAMUX_BIN=os.path.join(T, "no-seamux"), CLAUDE_PLUGIN_ROOT=CREW))
        quiet_all = quiet_all and r.returncode == 0 and not r.stdout and not r.stderr
    r = run([BASH, os.path.join(CREW, "hooks", "seamux-asked.sh"), "1"], payload(),
            tenv(SEAMUX_BIN=os.path.join(T, "no-seamux")))
    check("without seamux, the shims are no-ops: exit 0, nothing printed, nothing written",
          quiet_all and r.returncode == 0 and not r.stdout and not tpane() and not spawns()
          and marker("lane-ws-1") and rws().get("title") == "thing", spawns())

# --- session ---------------------------------------------------------------------------
print("session")
treset("ci:green")
r = thook("session")
check("session exits 0 and prints nothing (SessionStart stdout reaches the model)",
      r.returncode == 0 and r.stdout == "", r.stdout + r.stderr)
check("the session marker is written", marker("session-s-1"))
check("the registry's workspace is named for the branch's ticket", rws().get("title") == LABEL, rws())
pane = tpane()
check("a new session's pane is idle; the workspace is pinned to its worktree in the registry",
      pane.get("state") == "idle" and pane.get("session") == "s-1"
      and rws().get("description") == f"ci:green root:{WT}", f"{pane} {rws()}")
check("…and its idle start is a history line", any(
    json.loads(l).get("state") == "idle" and json.loads(l).get("detail") == "session"
    for f in os.listdir(HISTORY) for l in open(os.path.join(HISTORY, f))), os.listdir(HISTORY))
check("…crew-color assigns the worktree its colour (the app reads it there)",
      f"crew-color assign {WT}" in spawns(), spawns())
check("…and nothing of it goes to cmux, nor starts crew-listen",
      not log() and not any(s.startswith("crew-listen") for s in spawns()), f"{log()} {spawns()}")

treset()
thook("session", CREW_ADOPT="1")
check("CREW_ADOPT replays the session without leaving the marker",
      not marker("session-s-1") and rws().get("title") == LABEL, rws())

treset()
thook("session", stdin=payload(cwd=MAIN_WT))
check("on main there is no ticket: the workspace takes the directory's name",
      rws().get("title") == "plain", rws())

treset()
thook("session", CLAUDE_PLUGIN_ROOT=CREW, CLAUDE_PLUGIN_OPTION_JIRA_SITE="acme.atlassian.net")
got = json.load(open(os.path.join(LIVE, "integrations.json"))) if os.path.exists(
    os.path.join(LIVE, "integrations.json")) else {}
check("with CLAUDE_PLUGIN_ROOT, the plugin's options are rendered at session start",
      got.get("jira") == {"enabled": True, "site": "acme.atlassian.net"}, json.dumps(got))
os.remove(os.path.join(LIVE, "integrations.json"))

# cmux only: the workspace and tab names, the colour and crew-listen are cmux's.
reset([row(desc="ci:green")])
hook("session")
L = log()
check("cmux: the workspace is named for the branch's ticket", f"rename-workspace {LABEL}" in L, L)
check("cmux: the tab is named dir · branch", f"rename-tab repo · {BRANCH}" in L, L)
check("cmux: a blank colour is filled from crew-color assign",
      f"crew-color assign {WT}" in spawns()
      and "workspace-action --action set-color --color #1565C0" in L and color() == "#1565C0",
      "\n".join(L + spawns()))
check("cmux: the description is pinned to the worktree in one write",
      desc() == f"ci:green root:{WT}" and sum("set-description" in l for l in L) == 1, f"{desc()} {L}")
check("cmux: names, then colour, in that order",
      [l.split()[0] for l in L if l.split()[0] in ("rename-workspace", "rename-tab", "sidebar-state")]
      == ["rename-workspace", "rename-tab", "sidebar-state"], L)
check("cmux: listen.off keeps crew-listen from starting", not any(s.startswith("crew-listen") for s in spawns()))

reset([row(color="#922B21")])
hook("session")
check("cmux: a colour already set is left alone",
      not any("set-color" in l for l in log()) and not any("crew-color" in s for s in spawns())
      and color() == "#922B21", "\n".join(log()))

reset()
os.remove(os.path.join(STATE, "listen.off"))
hook("session")
check("cmux: without listen.off, crew-listen is started", wait_for(lambda: "crew-listen" in spawns()), spawns())
reset()
os.remove(os.path.join(STATE, "listen.off"))
open(os.path.join(STATE, "listen.pid"), "w").write(str(os.getpid()))
hook("session")
check("cmux: …but not when listen.pid names a live process", "crew-listen" not in spawns(), spawns())

reset()
hook("session", stdin=payload(cwd=MAIN_WT))
check("cmux: on main the tab is the directory and main",
      "rename-workspace plain" in log() and "rename-tab plain · main" in log(), log())

# --- pretool ----------------------------------------------------------------------------
print("pretool")
treset()
r = thook("pretool", stdin=payload(tool_name="Bash"))
check("no lane marker and no pane file: bash exits, the binary never runs",
      r.returncode == 0 and not tpane() and not log(), log())
touch("lane-ws-1")
thook("pretool", stdin=payload(tool_name="Bash"))
check("a lane marker is released, the pane at work", not marker("lane-ws-1") and tstate() == "working"
      and not log(), f"{tpane()} {log()}")
treset()
touch("lane-ws-1")
thook("pretool", stdin=payload(tool_name="AskUserQuestion"))
check("…except on AskUserQuestion, which is no resumed work", marker("lane-ws-1") and not tpane())
treset()
touch("lane-ws-1")
thook("pretool", stdin=payload(tool_name="Bash", agent_id="a1b2c3", agent_type="general-purpose"))
check("…and a subagent's tool use (agent_id) leaves the main agent's ask alone",
      marker("lane-ws-1") and not tpane())
thook("pretool", stdin=payload(tool_name="Bash", agent_type="general-purpose"))
check("…but a main thread started with --agent (agent_type, no agent_id) takes it back",
      not marker("lane-ws-1") and tstate() == "working")
treset()
touch("lane-ws-1")
thook("pretool", stdin=payload(tool_name="Bash", tool_input={"command": 'echo \'{"agent_id": "x"}\''}))
check("…and so does the main agent when agent_id is only inside its tool input",
      not marker("lane-ws-1") and tstate() == "working")
treset()
touch("lane-ws-1")
touch("asked-ws-1")
thook("pretool", stdin=payload(tool_name="Edit"))
check("an outstanding turn-end ask is taken back: marker and lane go, the pane works",
      not marker("asked-ws-1") and not marker("lane-ws-1") and tstate() == "working", tpane())
treset()
touch("lane-ws-1")
touch("disabled")
thook("pretool", stdin=payload(tool_name="Bash"))
check("the disabled file holds even on the hot path", marker("lane-ws-1") and not tpane())

# cmux only: the lane and the phase token.
reset([row(desc="phase:waiting ci:green")])
touch("lane-ws-1")
touch("asked-ws-1")
hook("pretool", stdin=payload(tool_name="Edit"))
check("cmux: the lane goes back to auto and the phase to working",
      log()[:1] == ["workspace status set auto"] and desc() == "ci:green phase:working", f"{desc()} {log()}")

# --- ask / answered / notification ----------------------------------------------------
print("ask, answered, notification")
treset("ci:green")
thook("ask", stdin=payload(tool_name="AskUserQuestion",
                           tool_input={"questions": [{"question": "Which of the two?"}]}))
pane = tpane()
check("ask marks the question and the lane, the pane needs input and holds",
      marker("question-ws-1") and marker("lane-ws-1") and marker(f"hold-{P}")
      and pane.get("state") == "needs_input", pane)
check("…with the question recorded for the app",
      (pane.get("question") or {}).get("questions", [{}])[0].get("question") == "Which of the two?", pane)
check("…and no cmux call, nor a description write",
      not log() and rws().get("description") == "ci:green", f"{log()} {rws()}")
thook("answered", stdin=payload(tool_name="AskUserQuestion"))
check("answered clears the question, releases the lane and the pane works",
      not marker("question-ws-1") and not marker("lane-ws-1") and tstate() == "working"
      and not tpane().get("question"), tpane())

treset()
thook("notification", stdin=payload(message="Claude needs your permission to use Bash"))
check("notification marks the pane needs_input and pins the lane",
      tstate() == "needs_input" and marker("lane-ws-1") and not log(), f"{tpane()} {log()}")
treset()
thook("notification", stdin=payload(notification_type="idle_prompt", message="Claude is waiting for your input"))
check("Claude Code's idle reminder marks nothing", not tpane() and not marker("lane-ws-1"), tpane())

# cmux only: the lane, the phase, the banners and crew-feed.
reset([row(desc="ci:green")])
hook("ask", stdin=payload(tool_name="AskUserQuestion",
                          tool_input={"questions": [{"question": "Which of the two?"}]}))
L = log()
check("cmux: ask pins needs-attention and publishes phase:waiting",
      "workspace status set needs-attention" in L and desc() == "ci:green phase:waiting", f"{desc()} {L}")
check("cmux: …and raises a blocked banner with the question",
      f"notify --title {LABEL} --subtitle crew:blocked --body Which of the two?" in L, L)
reset()
hook("ask", stdin=payload(tool_name="AskUserQuestion", tool_input={"questions": []}))
check("cmux: an ask with no question text still says something",
      f"notify --title {LABEL} --subtitle crew:blocked --body Claude asked you a question" in log(),
      log())
reset([row(desc="phase:waiting")])
touch("question-ws-1")
touch("lane-ws-1")
hook("answered", stdin=payload(tool_name="AskUserQuestion"))
check("cmux: answered sets the lane to auto and the phase to working",
      "workspace status set auto" in log() and desc() == "phase:working", f"{desc()} {log()}")
reset([row(desc="phase:waiting")])
hook("answered", stdin=payload(tool_name="AskUserQuestion"))
check("cmux: …and with no lane override there is nothing to release",
      not any(l.startswith("workspace status") for l in log()), log())
reset()
hook("notification", stdin=payload(message="Claude needs your permission to use Bash"))
L = log()
check("cmux: notification pins needs-attention and publishes phase:waiting",
      "workspace status set needs-attention" in L and desc() == "phase:waiting", f"{desc()} {L}")
check("cmux: …publishes the pending ask through crew-feed",
      wait_for(lambda: "crew-feed publish ws-1" in spawns()), spawns())
check("cmux: …and banners the message",
      f"notify --title {LABEL} --subtitle crew:blocked --body Claude needs your permission to use Bash"
      in L, L)
reset()
hook("notification", stdin=payload())
check("cmux: a notification with no message says Claude needs attention",
      f"notify --title {LABEL} --subtitle crew:blocked --body Claude needs attention" in log(), log())

# --- task -------------------------------------------------------------------------------
print("task")
TASKS = os.path.join(HOME, ".claude", "tasks", "s-1")
os.makedirs(TASKS)
for n, t in ((1, {"subject": "Do A", "status": "completed"}),
             (2, {"subject": "Do B", "activeForm": "Doing B", "status": "in_progress"}),
             (10, {"subject": "Do C", "status": "pending"})):
    json.dump(dict(t, id=str(n)), open(os.path.join(TASKS, f"{n}.json"), "w"))
open(os.path.join(TASKS, "junk.json"), "w").write("{not json")
treset()
thook("task", stdin=payload(tool_name="TaskUpdate"))
check("the pane's progress is done/total with the task in flight, in numeric file order, and it works",
      tpane().get("progress") == "1/3 · Doing B" and tstate() == "working" and not log(), f"{tpane()} {log()}")
treset()
thook("task", stdin=payload(session_id="s-none", tool_name="TodoWrite"))
check("no tasks directory: working, with no progress", tstate() == "working" and not tpane().get("progress"),
      tpane())

# cmux only: the sidebar's progress bar, checklist and pill.
reset()
hook("task", stdin=payload(tool_name="TaskUpdate"))
L = log()
check("cmux: the progress bar is done/total with the task in flight",
      "set-progress 0.3333 --label 1/3 · Doing B" in L, L)
todo = next((l for l in L if l.startswith("todo set ")), "")
check("cmux: the checklist is set in one call, in numeric file order",
      json.loads(todo[len("todo set "):] or "[]") == [
          {"text": "Do A", "state": "completed"}, {"text": "Do B", "state": "in-progress"},
          {"text": "Do C", "state": "pending"}], todo)
check("cmux: the pill names the in-flight task",
      "set-status claude Doing B --icon list.bullet --color #4C8DFF" in L, L)
check("cmux: …and the phase is working", desc() == "phase:working", desc())

# --- stop -------------------------------------------------------------------------------
print("stop")
FEED = "ci:green phase:working feed:ask feedby:me feedgate:x feedreq:y feedws:z"
treset(FEED)
r = thook("stop", stdin=payload(stop_hook_active=True))
check("a re-entered Stop (stop_hook_active) does nothing", not tpane() and not spawns(), spawns())

r = thook("stop")
check("a clean tree releases rather than pinning review",
      not marker("lane-ws-1") and tstate() == "idle" and not tpane().get("review"), tpane())
check("…the registry's description is crew-sync's: the hook leaves it",
      rws().get("description") == FEED and not log(), f"{rws()} {log()}")
treset()
thook("stop")
check("cachefacts --stop runs with transcript, session and label",
      f"cachefacts --stop {TRANSCRIPT} s-1 {LABEL}" in spawns(), spawns())
check("…and --sleep is detached with session first",
      wait_for(lambda: f"cachefacts --sleep s-1 {TRANSCRIPT} {LABEL}" in spawns()), spawns())
check("the artifact index is kicked", wait_for(lambda: "crew-artifacts index" in spawns()), spawns())
check("a fresh sync stamp holds crew-sync back", "crew-sync" not in spawns(), spawns())
open(os.path.join(STATE, "sync-stamp"), "w").close()
thook("stop")
check("an empty sync stamp counts as 0 and syncs", wait_for(lambda: "crew-sync" in spawns()), spawns())
check("TypeSafe unavailable: no turn-end judgment",
      "asked available" in spawns() and not any(s.startswith("asked judge") for s in spawns()),
      spawns())
check("Stop prints nothing when cachefacts has nothing to say", r.stdout == "", r.stdout)

treset()
r = thook("stop", PROBE_CACHEFACTS_OUT='{"systemMessage":"cache broke"}')
check("cachefacts' systemMessage is the hook's stdout", r.stdout == '{"systemMessage":"cache broke"}',
      r.stdout)

treset()
os.remove(os.path.join(STATE, "sync-stamp"))
thook("stop")
check("with no stamp, crew-sync is spawned and the stamp written",
      wait_for(lambda: "crew-sync" in spawns()) and marker("sync-stamp"), spawns())
treset()
open(os.path.join(STATE, "sync-stamp"), "w").write(str(int(time.time()) - 500))
thook("stop", CREW_SYNC_INTERVAL="120")
check("…and so with a stamp older than CREW_SYNC_INTERVAL", wait_for(lambda: "crew-sync" in spawns()),
      spawns())

treset()
open(os.path.join(WT, "dirty.txt"), "w").write("x\n")
thook("stop")
check("a dirty tree pins the review lane", marker("lane-ws-1") and tpane().get("review") is True, tpane())
os.remove(os.path.join(WT, "dirty.txt"))
open(os.path.join(WT, "b.txt"), "w").write("b\n")
git(WT, "add", "b.txt")
git(WT, "commit", "-qm", "b")
treset()
thook("stop")
check("so does a commit the upstream has not seen", marker("lane-ws-1") and tpane().get("review") is True,
      tpane())
git(WT, "push", "-q")
treset()
touch("lane-ws-1")
thook("stop")
check("pushed and clean again: an outstanding lane is released",
      not marker("lane-ws-1") and not tpane().get("review"), tpane())

treset()
touch("asked-ws-1")
SEEN = os.path.join(T, "asked-seen")
thook("stop", PROBE_ASKED_AVAILABLE="0", PROBE_ASKED_RC="0", PROBE_ASKED_SEEN=SEEN,
      PROBE_ASKED_OUT='0.910\nWhich of the two?\n{"stuck": 0.1}')
check("TypeSafe available: asked-hook judges the turn in the background",
      wait_for(lambda: marker("asked-ws-1") and tstate() == "needs_input"
               and tpane().get("asked") == "Which of the two?"),
      "\n".join(spawns()) + f" {tpane()}")
check("…and the lane follows once the judgment lands", wait_for(lambda: marker("lane-ws-1")))
def judged_payload():
    """What the judge read, without the crew_context the Rust hook adds (the
    workspace's label and tokens it shows Jev; the frozen Python adds none)."""
    seen = open(SEEN).read()
    try:
        d = json.loads(seen)
    except ValueError:
        return seen
    if isinstance(d, dict) and "crew_context" in d:
        d.pop("crew_context")
        return d
    return seen
check("…with this session's payload handed over in a file",
      wait_for(lambda: os.path.exists(SEEN))
      and judged_payload() in (payload(), json.loads(payload())),
      open(SEEN).read() if os.path.exists(SEEN) else "never judged")
check("…which is removed once it was read",
      wait_for(lambda: not [f for f in os.listdir(STATE) if f.startswith("asked-payload-")]),
      os.listdir(STATE))
check("…and no cmux call through it all", not log(), log())

# cmux only: the claude status, the description's tokens and the banners.
reset([row(desc=FEED)])
hook("stop")
L = log()
check("cmux: the claude status is cleared", "clear-status claude" in L, L)
check("cmux: a clean tree sets no lane", not any(l.startswith("workspace status") for l in L), L)
check("cmux: phase and the five feed tokens are dropped in one write, others kept",
      desc() == "ci:green" and sum("set-description" in l for l in L) == 1, f"{desc()} {L}")
check("cmux: the turn banner names the branch",
      f"notify --title {LABEL} --subtitle crew:turn --body Turn complete — {BRANCH}" in L, L)
N = notes()
check("cmux: …and the notification log gets it as a turn, not shown (cmux hides crew:turn)",
      bool(N) and N[-1].get("kind") == "turn" and N[-1].get("shown") is False
      and N[-1].get("why") == "no banner on cmux" and N[-1].get("title") == f"{LABEL} · done"
      and N[-1].get("source") == "hook", N[-1:] if N else N)
open(CLOG, "w").close()
hook("stop")
check("cmux: nothing to clear is nothing to write", not any("description" in l for l in log()), log())
PLAIN = os.path.join(T, "plain-dir")
os.makedirs(PLAIN, exist_ok=True)
reset([row()])
hook("stop", stdin=payload(cwd=PLAIN))
check("cmux: outside a repo the banner has no branch, titled with the directory",
      "notify --title plain-dir --subtitle crew:turn --body Turn complete" in log(), log())
open(os.path.join(WT, "dirty.txt"), "w").write("x\n")
reset()
hook("stop")
check("cmux: a dirty tree sets the review lane", "workspace status set review" in log(), log())
os.remove(os.path.join(WT, "dirty.txt"))
reset([row(desc="phase:working")])
hook("stop", PROBE_ASKED_AVAILABLE="0", PROBE_ASKED_RC="0",
     PROBE_ASKED_OUT='0.910\nWhich of the two?\n{"stuck": 0.1}')
check("cmux: a turn judged asked raises the blocked banner and publishes phase:waiting",
      wait_for(lambda: any("--subtitle crew:blocked" in l for l in log()) and desc() == "phase:waiting"),
      f"{desc()} {log()}")

# --- background work (Stop's background_tasks, SubagentStart, SubagentStop) ------------
# Payloads shaped as Claude Code 2.1.319 sends them: a background agent and a
# workflow are each one task; a workflow's own agents fire SubagentStart and
# SubagentStop (agent_type workflow-subagent) but are not on the list.
print("background work")
AGENT = {"id": "a1", "type": "subagent", "status": "running", "description": "judge", "agent_type": "general-purpose"}
FLOW = {"id": "w1", "type": "workflow", "status": "running", "description": "tiny", "name": "review-changes"}

treset()
thook("stop", stdin=payload(background_tasks=[AGENT, FLOW], last_assistant_message="launched"))
PF = tpane()
check("stop with background tasks keeps the pane working, each task on its list",
      PF["state"] == "working" and PF.get("bg_only") is True
      and [(b["kind"], b["id"], b["label"]) for b in PF.get("background", [])]
      == [("subagent", "a1", "judge"), ("workflow", "w1", "review-changes")], PF)
started = {b["id"]: b["at"] for b in PF["background"]}
at = tstamp()
thook("subagentstop", stdin=payload(agent_id="x9", agent_type="workflow-subagent",
                                    background_tasks=[AGENT, FLOW]))
check("a workflow agent's subagent stop leaves the list alone, with no write",
      tpane() == PF and tstamp() == at, tpane())
thook("subagentstop", stdin=payload(agent_id="a1", agent_type="general-purpose",
                                    background_tasks=[AGENT, FLOW]))
PF = tpane()
check("subagent stop removes its agent; the workflow keeps its start time",
      PF["state"] == "working" and [b["id"] for b in PF["background"]] == ["w1"]
      and PF["background"][0]["at"] == started["w1"], PF)
thook("stop", stdin=payload(background_tasks=[]))
PF = tpane()
check("a later stop with nothing in the background idles it and clears the list",
      PF["state"] == "idle" and "background" not in PF and "bg_only" not in PF, PF)

treset()
thook("stop", stdin=payload(background_tasks=[AGENT]))
thook("subagentstop", stdin=payload(agent_id="a1", agent_type="general-purpose", background_tasks=[AGENT]))
PF = tpane()
check("the last removal keeps the pane working for the turn its finish starts, open to the silent check",
      PF["state"] == "working" and "background" not in PF and "bg_only" not in PF, PF)
thook("stop", stdin=payload(background_tasks=[], last_assistant_message="finished"))
check("…and that turn's stop idles it", tstate() == "idle", tpane())

treset()
thook("stop", stdin=payload(background_tasks=[AGENT]))
thook("subagentstop", stdin=payload(agent_id="a1", agent_type="general-purpose"))
check("an older payload with no list still removes the agent", "background" not in tpane(), tpane())

# A background shell keeps the pane working like an agent does: one the
# main agent started, or one a sub-agent left running when it stopped
# (Claude Code lists only the shell after it, seen with 2.1.319).
SHELL = {"id": "b3", "type": "shell", "status": "running", "description": "Sleep in background", "command": "sleep 20"}
DEV = {"id": "d1", "type": "shell", "status": "running", "description": "npm run dev"}
treset()
thook("stop", stdin=payload(background_tasks=[AGENT]))
thook("subagentstop", stdin=payload(agent_id="a1", agent_type="general-purpose", background_tasks=[AGENT, SHELL]))
PF = tpane()
check("a sub-agent that stops with its own shell running hands the card to that shell",
      PF["state"] == "working" and [(b["kind"], b["id"]) for b in PF.get("background", [])] == [("shell", "b3")], PF)
thook("stop", stdin=payload(background_tasks=[SHELL, DEV]))
PF = tpane()
check("…a stop with the main agent's dev server beside it keeps both, working and background-only",
      PF["state"] == "working" and PF.get("bg_only") is True
      and [(b["id"], b["label"]) for b in PF.get("background", [])] == [("b3", "Sleep in background"), ("d1", "npm run dev")], PF)
thook("stop", stdin=payload(background_tasks=[DEV]))
check("…a stop after one ends keeps the one still running", [b["id"] for b in tpane().get("background", [])] == ["d1"], tpane())
thook("stop", stdin=payload(background_tasks=[{**DEV, "status": "completed"}]))
PF = tpane()
check("…and the stop after the last one ends idles it", PF["state"] == "idle" and "background" not in PF, PF)
H = [json.loads(l) for l in open(os.path.join(HISTORY, sorted(os.listdir(HISTORY))[-1]))] if os.path.isdir(HISTORY) and os.listdir(HISTORY) else []
check("…and crew's history says the background work is done", any(e.get("detail") == "background-done" for e in H), H[-3:])

# A background agent stopped on a permission prompt (PermissionRequest
# carries its agent_id, seen with Claude Code 2.1.319): the pane holds, the
# card needs you, and its next tool use, a PermissionDenied, or its stop
# clears it.
treset()
thook("stop", stdin=payload(background_tasks=[AGENT]))
thook("permreq", stdin=payload(agent_id="a1", agent_type="general-purpose", tool_name="Bash",
                               tool_input={"command": "touch x"}))
PF = tpane()
check("a background agent's permission request marks it waiting and holds the pane",
      PF["background"][0].get("waiting") == ["a1"] and marker(f"hold-{P}"), PF)
thook("pretool", stdin=payload(tool_name="Bash", agent_id="a1", agent_type="general-purpose"))
PF = tpane()
check("its next tool use clears the mark", "waiting" not in PF["background"][0], PF)
check("…the hold goes, and the bgonly marker stays while only background work is left",
      PF.get("bg_only") is True and not marker(f"hold-{P}") and marker(f"bgonly-{P}"), PF)
open(SPAWN, "w").close()
thook("pretool", stdin=payload(tool_name="Bash", agent_id="a1", agent_type="general-purpose"))
check("…so a sub-agent's tool use exits in bash, starting no binary",
      tpane().get("bg_only") is True and not spawns(), spawns())
thook("pretool", stdin=payload(tool_name="Bash", tool_input={"command": "grep agent_id payload.json", "note": '"agent_id": "x"'}))
PF = tpane()
check("…and the main agent's tool use (a turn a background finish started) ends background-only and its marker",
      "bg_only" not in PF and not marker(f"bgonly-{P}"), PF)
thook("stop", stdin=payload(background_tasks=[AGENT]))
thook("permreq", stdin=payload(agent_id="a1", tool_name="Bash"))
thook("permdenied", stdin=payload(agent_id="a1", tool_name="Bash"))
check("a PermissionDenied clears it too", "waiting" not in tpane()["background"][0], tpane())
thook("permreq", stdin=payload(tool_name="Bash"))
check("the main agent's own permission request is the Notification hook's, not marked here",
      "waiting" not in tpane()["background"][0], tpane())

treset()
thook("stop", stdin=payload(background_tasks=[
    {"id": "m1", "type": "monitor", "status": "running", "description": "tail -f log"}]))
check("a monitor alone does not keep the pane working",
      tstate() == "idle" and "background" not in tpane(), tpane())

treset()
thook("stop")
at = tstamp()
thook("subagentstop", stdin=payload(agent_id="f1", agent_type="Explore", background_tasks=[]))
check("a foreground agent's stop on a pane with no list changes nothing",
      tstate() == "idle" and tstamp() == at, tpane())
thook("subagentstart", stdin=payload(agent_id="a2", agent_type="general-purpose"))
check("a sub-agent starting on an idle pane is a turn running: working again", tstate() == "working", tpane())
at = tstamp()
thook("subagentstart", stdin=payload(agent_id="a3", agent_type="general-purpose"))
check("…and one starting on a working pane writes nothing", tstamp() == at, tpane())

treset()
thook("stop", stdin=payload(background_tasks=[AGENT]))
thook("end")
PF = tpane()
check("the session's end drops its background list", PF["state"] == "ended" and "background" not in PF, PF)
check("…and no background step called cmux", not log(), log())

# cmux only: the phase, the claude status and the banners while work runs on.
reset([row(desc="phase:working")])
hook("stop", stdin=payload(background_tasks=[AGENT, FLOW], last_assistant_message="launched"))
L = log()
check("cmux: background work keeps phase:working and the claude status",
      desc() == "phase:working" and "clear-status claude" not in L, f"{desc()} {L}")
check("cmux: …and the turn banner says what still runs",
      any(l.endswith("2 still running in the background") for l in L), L)
hook("permreq", stdin=payload(agent_id="a1", agent_type="general-purpose", tool_name="Bash"))
check("cmux: a background agent's permission prompt raises a banner naming it",
      any("crew:blocked" in l and "judge is waiting on a permission prompt (Bash)" in l for l in log()), log())
open(CLOG, "w").close()
hook("stop", stdin=payload(background_tasks=[]))
check("cmux: a later stop with nothing in the background clears the claude status",
      "clear-status claude" in log(), log())

# --- asked-hook ----------------------------------------------------------------------
print("asked-hook")


def asked(rc, out, size=SIZE, env=None):
    return run(asked_argv(size), payload(),
               (env or tenv)(PROBE_ASKED_RC=str(rc), PROBE_ASKED_OUT=out))


treset()
asked(0, '0.910\nWhich of the two?\n{"stuck": 0.1, "urgency": 2.0}')
check("asked: the pane needs input with the question, the asked marker and the lane",
      tstate() == "needs_input" and tpane().get("asked") == "Which of the two?"
      and marker("asked-ws-1") and marker("lane-ws-1") and not log(), f"{tpane()} {log()}")
def recorded_values():
    """The values judgments --record was given on stdin, as JSON, or None."""
    for s in spawns():
        if s.startswith("judgments stdin "):
            try:
                return json.loads(s[len("judgments stdin "):])
            except ValueError:
                return None
    return None
_rv = recorded_values() or {}
# The hook also names the pane and the workspace, so the board keys the
# judgment by pane.
check("…and the ranking extras are recorded for the board, with the cwd, pane and workspace",
      f"judgments --record {WT} {SIZE} 0.910" in spawns()
      and _rv.get("stuck") == 0.1 and _rv.get("urgency") == 2.0
      and _rv.get("ws") == "ws-1" and _rv.get("surface") == P, spawns())
logged = open(os.path.join(STATE, "asked.log")).read()
check("…and the judgment is logged with the workspace and p",
      "ws-1 p=0.910 extras={\"stuck\": 0.1, \"urgency\": 2.0}" in logged, logged)

treset()
thook("prompt")
asked(1, '0.120\nDone.\n{"stuck": 0.0}')
check("not asked: the ranking is recorded and nothing else moves",
      any(s.startswith("judgments --record") for s in spawns())
      and tstate() == "working" and not marker("asked-ws-1") and not marker("lane-ws-1"),
      "\n".join(spawns()))
treset()
asked(2, "")
check("no judgment: nothing at all", not tpane() and spawns() == ["asked judge"], spawns())
treset()
asked(0, '0.910\nWhich?\n{}', size="1")
check("a transcript that grew since the stop makes the judgment stale",
      not tpane() and not any(s.startswith("judgments") for s in spawns()), spawns())

# cmux only: the lane, the phase and the banner.
reset([row(desc="phase:working")])
asked(0, '0.910\nWhich of the two?\n{"stuck": 0.1, "urgency": 2.0}', env=env_for)
L = log()
check("cmux: asked sets needs-attention, phase:waiting and a banner with the question",
      "workspace status set needs-attention" in L and desc() == "phase:waiting"
      and f"notify --title {LABEL} --subtitle crew:blocked --body Which of the two?" in L, L)
reset([row(desc="phase:working")])
asked(1, '0.120\nDone.\n{"stuck": 0.0}', env=env_for)
check("cmux: not asked moves nothing in cmux", not log() and desc() == "phase:working", log())
reset()
asked(0, '0.910\n\n', env=env_for)
check("cmux: asked with no banner line says Claude is waiting on you",
      f"notify --title {LABEL} --subtitle crew:blocked --body Claude is waiting on you" in log(), log())

# --- end -------------------------------------------------------------------------------
print("end")
treset("ci:green")
thook("prompt")
touch("lane-ws-1")
thook("end")
check("end releases the lane and the pane ends",
      not marker("lane-ws-1") and tstate() == "ended" and not log(), f"{tpane()} {log()}")

# cmux only: the status and the phase.
reset([row(desc="ci:green phase:working")])
touch("lane-ws-1")
hook("end")
check("cmux: end sets the lane to auto, clears the status and drops the phase",
      "workspace status set auto" in log() and "clear-status claude" in log()
      and desc() == "ci:green", f"{desc()} {log()}")

# --- two panes in one workspace --------------------------------------------------------
# Each pane writes its own pane-<pane>.json and the workspace's markers are
# their roll-up.
print("two panes in one workspace")
SA, SB = "SA", "SB"
M.pane(SA, "ws-1", WT)
M.pane(SB, "ws-1", WT)
ASK = payload(tool_name="AskUserQuestion", tool_input={"questions": [{"question": "Which of the two?"}]})
treset("ci:green")
thook("prompt", pane=SA)
thook("ask", stdin=ASK, pane=SB)
thook("stop", pane=SA)
q = json.load(open(os.path.join(STATE, "question-ws-1.json"))) if marker("question-ws-1.json") else {}
check("A's turn ending leaves B's ask: its question and the lane",
      marker("question-ws-1") and q.get("surface") == SB and marker("lane-ws-1"), q)
check("…and only A's pane went idle", tstate(SA) == "idle" and tstate(SB) == "needs_input",
      f"{tstate(SA)} {tstate(SB)}")
check("B holds the pretool marker, A does not", marker(f"hold-{SB}") and not marker(f"hold-{SA}"))

at = tstamp(SA)
r = thook("pretool", stdin=payload(tool_name="Bash"), pane=SA)
check("A's tool use while B waits starts no binary: A's file is untouched, its act marker set",
      r.returncode == 0 and tstamp(SA) == at and tstate(SA) == "idle" and marker(f"act-{SA}"), tpane(SA))

thook("answered", stdin=payload(tool_name="AskUserQuestion"), pane=SB)
check("B answered: the question goes, the lane is released, B works",
      not marker("question-ws-1") and not marker("question-ws-1.json") and not marker("lane-ws-1")
      and tstate(SB) == "working", tpane(SB))

thook("end", pane=SA)
check("A's session ending while B works ends only A", tstate(SA) == "ended" and tstate(SB) == "working",
      f"{tstate(SA)} {tstate(SB)}")
thook("end", pane=SB)
check("…and the last pane ends too, with no lane", tstate(SB) == "ended" and not marker("lane-ws-1"))

# A turn-end ask in B survives A's prompt; B's own tool use takes it back.
treset()
thook("prompt", pane=SA)
thook("prompt", pane=SB)
run(asked_argv(SIZE), payload(), tenv(SB, PROBE_ASKED_RC="0", PROBE_ASKED_OUT='0.910\nShip it?\n{}'))
thook("prompt", pane=SA)
check("A's prompt leaves B's turn-end ask and the lane",
      marker("asked-ws-1") and open(os.path.join(STATE, "asked-ws-1")).read() == "Ship it?"
      and tstate(SB) == "needs_input" and marker("lane-ws-1"), tpane(SB))
thook("pretool", stdin=payload(tool_name="Edit"), pane=SB)
check("B's next tool use takes its ask back: marker, hold and lane go, B works",
      not marker("asked-ws-1") and not marker(f"hold-{SB}") and not marker("lane-ws-1")
      and tstate(SB) == "working", tpane(SB))

# A permission wait in one pane, a review lane left by the other.
treset()
thook("prompt", pane=SA)
thook("notification", stdin=payload(message="Claude needs your permission to use Bash"), pane=SB)
open(os.path.join(WT, "dirty.txt"), "w").write("x\n")
thook("stop", pane=SA)
check("a review left by A waits behind B's permission prompt",
      tpane(SA).get("review") is True and tstate(SB) == "needs_input" and marker("lane-ws-1"),
      f"{tpane(SA)} {tpane(SB)}")
thook("pretool", stdin=payload(tool_name="Bash"), pane=SB)
check("B approved and at work: the lane is released", not marker("lane-ws-1") and tstate(SB) == "working")
thook("stop", pane=SB)
check("…and once nobody works, A's review lane is pinned", marker("lane-ws-1"))
os.remove(os.path.join(WT, "dirty.txt"))

# A pin is set once: a session in another checkout never moves it.
treset("root:/the/pinned/tree")
thook("session", stdin=payload(cwd=MAIN_WT))
check("an existing root: pin is never moved by a later session",
      rws().get("description") == "root:/the/pinned/tree", rws())

# A compaction fires SessionStart mid-turn: the pane keeps working.
treset()
thook("prompt", pane=SA)
thook("session", stdin=payload(source="compact"), pane=SA)
check("a compaction's SessionStart leaves the pane working, and pins the worktree",
      tstate(SA) == "working" and rws().get("description") == f"root:{WT}", f"{tpane(SA)} {rws()}")
check("…and no two-pane step called cmux", not log(), log())

# cmux only: the phase and the claude status follow the roll-up.
def cstate(s):
    f = os.path.join(STATE, f"pane-{s}.json")
    return json.load(open(f)).get("state") if os.path.exists(f) else None

reset([row(desc="ci:green")])
hook("prompt", CMUX_SURFACE_ID="SA")
hook("ask", stdin=ASK, CMUX_SURFACE_ID="SB")
open(CLOG, "w").close()
hook("stop", CMUX_SURFACE_ID="SA")
L = log()
check("cmux: A's turn ending keeps B's waiting phase, lane and claude status",
      desc() == "ci:green phase:waiting" and not any(l == "workspace status set auto" for l in L)
      and "clear-status claude" not in L, f"{desc()} {L}")
hook("answered", stdin=payload(tool_name="AskUserQuestion"), CMUX_SURFACE_ID="SB")
check("cmux: B answered: the lane is set to auto, the phase is working",
      "workspace status set auto" in log() and desc() == "ci:green phase:working", f"{desc()} {log()}")
open(CLOG, "w").close()
hook("end", CMUX_SURFACE_ID="SA")
check("cmux: A's session ending while B works keeps phase:working and B's claude status",
      desc() == "ci:green phase:working" and "clear-status claude" not in log()
      and cstate("SA") == "ended", f"{desc()} {log()}")
hook("end", CMUX_SURFACE_ID="SB")
check("cmux: the last pane ending drops the phase and clears the status",
      desc() == "ci:green" and "clear-status claude" in log(), f"{desc()} {log()}")

# A pane with only SEAMUX_* ids, in its own workspace on the machine: its
# hooks write the pane file and never call cmux or start crew-listen.
print("a pane with no cmux (SEAMUX_* only)")
M.workspace("ws-t", "t", WT)
M.pane("PT", "ws-t", WT)
treset()
os.remove(os.path.join(STATE, "listen.off"))
tmux = dict(pane="PT", ws="ws-t")
r = run(hook_argv("session"), payload(), tenv(**tmux))
check("SessionStart with only SEAMUX_* runs, calls no cmux and starts no crew-listen",
      r.returncode == 0 and not log() and not any("crew-listen" in s for s in spawns())
      and marker("session-s-1"), f"{log()} {spawns()}")
run(hook_argv("prompt"), payload(), tenv(**tmux))
check("…its prompt marks pane-PT.json working", tstate("PT") == "working", tpane("PT"))
run(hook_argv("ask"), ASK, tenv(**tmux))
check("…its ask marks it needs_input and records the question for ws-t",
      tstate("PT") == "needs_input" and marker("question-ws-t") and marker("hold-PT"), tpane("PT"))
r = run(hook_argv("pretool"), payload(tool_name="Bash"), tenv(**tmux))
check("…the pretool fast path finds pane-PT's hold and releases it, with no cmux",
      r.returncode == 0 and tstate("PT") == "working" and not marker("hold-PT") and not log(),
      f"{tpane('PT')} {log()}")
check("…and marks the tool's start as act-PT, from bash", marker("act-PT"))
r = run(hook_argv("posttool"), payload(tool_name="Bash"), tenv(**tmux))
check("…posttool marks its end as done-PT, with no cmux", r.returncode == 0 and marker("done-PT") and not log(), log())
before_notes = len(notes())
run(hook_argv("stop"), payload(), tenv(**tmux))
check("…and its stop marks it idle, still without cmux", tstate("PT") == "idle" and not log(), log())
check("…and writes no notification line: on tmux the app logs what it posts", len(notes()) == before_notes, notes()[before_notes:])
run(hook_argv("prompt"), payload(), tenv(**tmux, CMUX_WORKSPACE_ID="ws-1", CMUX_SURFACE_ID="S9"))
check("a CMUX_WORKSPACE_ID the app inherited is no cmux pane: SEAMUX_* win, still no cmux call",
      tstate("PT") == "working" and not tpane("S9") and not log(), f"{tpane('PT')} {log()}")

# A usage limit ends the turn: Claude Code fires StopFailure, not Stop.
# The payload follows Claude Code 2.1.318's schema (read from its binary:
# hook_event_name, error, error_details, last_assistant_message beside the
# common fields); no rate limit could be forced to capture a live one.
print("a turn stopped by a usage limit (StopFailure)")


def stopfail(error, **kw):
    return payload(hook_event_name="StopFailure", error=error,
                   error_details="You've hit your limit", last_assistant_message="Working on it", **kw)


def limits(**wins):
    json.dump(dict({w: None for w in ("five_hour", "seven_day", "spend_limit")}, **wins, at=1),
              open(os.path.join(STATE, "limits.json"), "w"))


hj = json.load(open(os.path.join(SRC, "hooks", "hooks.json")))["hooks"].get("StopFailure", [])
# Every StopFailure error Claude Code 2.1.322 names (its binary's enum): the
# limits, and the API errors the app retries or shows on the pane.
API_ERRORS = {"overloaded", "server_error", "unknown", "authentication_failed", "oauth_org_not_allowed", "account_on_hold",
              "verification_required", "invalid_request", "model_not_found", "max_output_tokens", "cloud_credential_error"}
check("hooks.json sends every StopFailure error (the limits and the API errors) to seamux-hook.sh stopfail",
      len(hj) == 1 and set(hj[0]["matcher"].split("|")) == {"rate_limit", "billing_error"} | API_ERRORS
      and hj[0]["hooks"][0]["command"].endswith("seamux-hook.sh\" stopfail"), hj)

treset()
thook("prompt")
reset_at = int(time.time()) + 3600
limits(five_hour={"used_percentage": 100, "resets_at": reset_at},
       seven_day={"used_percentage": 40, "resets_at": reset_at + 86400})
r = thook("stopfail", stdin=stopfail("rate_limit"))
lim = tpane().get("limited") or {}
check("a rate_limit stop sets the pane idle with limited: error, session, window and reset",
      r.returncode == 0 and tstate() == "idle" and lim.get("error") == "rate_limit"
      and lim.get("session") == "s-1" and lim.get("window") == "five_hour"
      and lim.get("resets_at") == reset_at * 1000 and lim.get("tries") == 0 and lim.get("next_try") is None,
      tpane())
check("…it holds the pane, with no cmux call", marker(f"hold-{P}") and not log(), log())
check("…and it is a history line", any(
    json.loads(l).get("detail") == "stopfail" and json.loads(l).get("state") == "idle"
    for f in os.listdir(HISTORY) for l in open(os.path.join(HISTORY, f))))
thook("prompt")
check("the next prompt clears limited and its hold", "limited" not in tpane()
      and tstate() == "working" and not marker(f"hold-{P}"), tpane())

thook("stopfail", stdin=stopfail("overloaded"))
lim = tpane().get("limited") or {}
check("an overload stops the pane the same way, with what Claude Code said and no window",
      tstate() == "idle" and lim.get("error") == "overloaded" and lim.get("detail") == "You've hit your limit"
      and lim.get("window") is None and lim.get("resets_at") is None, tpane())
thook("prompt")
thook("stopfail", stdin=stopfail("authentication_failed"))
check("a lost login is recorded", (tpane().get("limited") or {}).get("error") == "authentication_failed", tpane())
thook("prompt")
at = tstamp()
thook("stopfail", stdin=stopfail("teapot"))
check("an error Claude Code does not name is left alone", tstate() == "working" and tstamp() == at, tpane())

os.remove(os.path.join(STATE, "limits.json"))
thook("stopfail", stdin=stopfail("billing_error"))
lim = tpane().get("limited") or {}
check("a spend limit with no limits cache is recorded with no window or reset",
      lim.get("error") == "billing_error" and lim.get("window") is None and lim.get("resets_at") is None, lim)
thook("session")
check("a new session clears it too", "limited" not in tpane(), tpane())

limits(seven_day={"used_percentage": 100, "resets_at": reset_at})
thook("prompt")
thook("stopfail", stdin=stopfail("rate_limit"))
check("a seven-day limit names its window", (tpane().get("limited") or {}).get("window") == "seven_day", tpane())
run([BASH, os.path.join(CREW, "hooks", "seamux-hook.sh"), "pretool"], payload(tool_name="Bash"), tenv())
check("…and pretool's fast path finds its hold and clears it",
      "limited" not in tpane() and tstate() == "working" and not marker(f"hold-{P}"), tpane())
check("…and no StopFailure step called cmux", not log(), log())

# cmux only: the banners and the phase.
reset([row(desc="phase:working")])
hook("prompt")
limits(five_hour={"used_percentage": 100, "resets_at": reset_at},
       seven_day={"used_percentage": 40, "resets_at": reset_at + 86400})
open(CLOG, "w").close()
hook("stopfail", stdin=stopfail("rate_limit"))
note = [l for l in log() if l.startswith("notify ")]
check("cmux: a limit's banner names the window and the reset, and the phase goes",
      len(note) == 1 and "--subtitle crew:limit --body Stopped: 5h limit · resets " in note[0]
      and desc() == "", f"{note} {desc()}")
hook("prompt")
open(CLOG, "w").close()
hook("stopfail", stdin=stopfail("overloaded"))
note = [l for l in log() if l.startswith("notify ")]
check("cmux: an overload's banner says the app will try again",
      len(note) == 1 and "--body Stopped: API overloaded (You've hit your limit) · seamux will try again" in note[0], note)
hook("prompt")
open(CLOG, "w").close()
hook("stopfail", stdin=stopfail("authentication_failed"))
note = [l for l in log() if l.startswith("notify ")]
check("cmux: a lost login's banner promises no retry",
      len(note) == 1 and note[0].endswith("--body Stopped: logged out (You've hit your limit)"), note)
hook("prompt")
open(CLOG, "w").close()
hook("stopfail", stdin=stopfail("teapot"))
check("cmux: an error Claude Code does not name calls no cmux", not log(), log())
os.remove(os.path.join(STATE, "limits.json"))
open(CLOG, "w").close()
hook("stopfail", stdin=stopfail("billing_error"))
check("cmux: a spend limit's banner says so", any("--body Stopped: Spend limit reached" in l for l in log()), log())

# --- options ---------------------------------------------------------------------------
print("options")
OUT = os.path.join(T, "integrations.json")


def options(*argv, **env):
    return run(tool_argv("options", *argv), "", env_for(**env), settle=False)


json.dump({"typesafe": {"enabled": True}, "jira": {"enabled": True, "site": "old"}}, open(OUT, "w"))
before = open(OUT).read()
r = options("--out", OUT, CLAUDE_PLUGIN_OPTION_JIRA_SITE="")
check("defaults on a file options never wrote change nothing", open(OUT).read() == before
      and r.returncode == 0)
r = options("--out", OUT, CLAUDE_PLUGIN_OPTION_JIRA_SITE="acme.atlassian.net",
            CLAUDE_PLUGIN_OPTION_GITHUB_ISSUES="true", CLAUDE_PLUGIN_OPTION_OBSERVABILITY_STACK="datadog")
got = json.load(open(OUT))
check("set options render jira, github_issues and observability, keeping other keys",
      got.get("jira") == {"enabled": True, "site": "acme.atlassian.net"}
      and got.get("github_issues") == {"enabled": True}
      and got.get("observability", {}).get("stack") == "datadog"
      and got.get("typesafe") == {"enabled": True}
      and got.get("managedBy") == "crew plugin options (crew/hooks/options.py)", json.dumps(got))
check("…written as two-space JSON with a trailing newline",
      open(OUT).read() == json.dumps(got, indent=2) + "\n")
m = os.stat(OUT).st_mtime_ns
time.sleep(0.02)
options("--out", OUT, CLAUDE_PLUGIN_OPTION_JIRA_SITE="acme.atlassian.net",
        CLAUDE_PLUGIN_OPTION_GITHUB_ISSUES="true", CLAUDE_PLUGIN_OPTION_OBSERVABILITY_STACK="datadog")
check("unchanged options leave the file untouched", os.stat(OUT).st_mtime_ns == m)
options("--out", OUT, CLAUDE_PLUGIN_OPTION_JIRA_SITE="", CLAUDE_PLUGIN_OPTION_GITHUB_ISSUES="no",
        CLAUDE_PLUGIN_OPTION_OBSERVABILITY_STACK="none")
got = json.load(open(OUT))
check("once managed, cleared options turn the integrations off",
      not {"jira", "github_issues", "observability"} & set(got) and got.get("typesafe"), json.dumps(got))
SETTINGS = os.path.join(T, "settings.json")
json.dump({"pluginConfigs": {"crew@seamux": {"options": {"main_repo": "/x/main",
                                                         "jira_site": "s.example"}}}},
          open(SETTINGS, "w"))
r = options("--from-settings", SETTINGS, "--get", "main_repo")
check("--from-settings --get main_repo prints the option", r.stdout == "/x/main\n", r.stdout)
r = options("--from-settings", SETTINGS, "--get", "nope")
check("…and an unset one prints nothing", r.stdout == "" and r.returncode == 0, r.stdout)
options("--from-settings", SETTINGS, "--out", OUT)
check("--from-settings renders from pluginConfigs", json.load(open(OUT)).get("jira", {}).get("site")
      == "s.example")
r = options("--bogus")
check("an unknown flag is usage on stderr, exit 2", r.returncode == 2 and r.stderr.strip()
      and not r.stdout, r.stderr)
open(OUT, "w").write("{broken")
r = options("--out", OUT, CLAUDE_PLUGIN_OPTION_JIRA_SITE="x")
check("an unreadable file is left as is, exit 0", r.returncode == 0 and open(OUT).read() == "{broken"
      and r.stderr == f"crew options: cannot read {OUT}: Expecting property name enclosed in double quotes: line 1 column 2 (char 1); left as is\n", r.stderr)

os.remove(OUT)
for days, want in (("9.7", 9), ("0", 1), ("-4", 1), ("1_2", 12), ("1e20", 10 ** 20), ("\u0663", 3)):
    r = options("--out", OUT, CLAUDE_PLUGIN_OPTION_SWEEP_DORMANT_DAYS=days)
    got = json.load(open(OUT))
    check(f"sweep_dormant_days {days!r} renders as {want}", got.get("sweep") == {"dormant_days": want}
          and r.returncode == 0, open(OUT).read())
r = options("--out", OUT, CLAUDE_PLUGIN_OPTION_SWEEP_DORMANT_DAYS="1e999")
check("…one too large to be a whole number drops the key, exit 0 and quiet",
      "sweep" not in json.load(open(OUT)) and r.returncode == 0 and not r.stderr, r.stderr)
r = options("--out", OUT, CLAUDE_PLUGIN_OPTION_GITHUB_ISSUES=" YES ")
check("github_issues takes yes/on/1/true in any case and spacing",
      json.load(open(OUT)).get("github_issues") == {"enabled": True})
json.dump({"pluginConfigs": {"other@x": {"options": {"jira_site": "no"}},
                             "crew@local": {"options": {"jira_site": True, "github_issues": 1,
                                                        "sweep_dormant_days": 7.9, "main_repo": False}}}},
          open(SETTINGS, "w"))
options("--from-settings", SETTINGS, "--out", OUT)
got = json.load(open(OUT))
check("settings values that are not strings read as Python's str() of them",
      got.get("jira") == {"enabled": True, "site": "True"} and got.get("github_issues") == {"enabled": True}
      and got.get("sweep") == {"dormant_days": 7}, json.dumps(got))
r = options("--from-settings", SETTINGS, "--get", "main_repo")
check("--get prints a non-string option the way Python prints it", r.stdout == "False\n", r.stdout)
open(SETTINGS, "w").write("[1]")
r = options("--from-settings", SETTINGS, "--get", "main_repo")
check("a settings file that is not an object is a crash, exit 1", r.returncode == 1 and not r.stdout, r.stderr)

# --- merge_settings --------------------------------------------------------------------
print("merge_settings")
# seamux points the status line at itself, through its ~/.local/bin link.
CMD = os.path.join(HOME, ".local", "bin", "seamux") + " statusline"
S = os.path.join(HOME, ".claude", "settings.json")


def merge(*argv):
    return run(tool_argv("merge_settings", "--settings", S, *argv), "", env_for(), settle=False)


def baks():
    d = os.path.dirname(S)
    return sorted(f for f in os.listdir(d) if ".bak" in f) if os.path.isdir(d) else []


r = merge("--dry-run")
check("--dry-run on no file reports and writes nothing",
      r.stdout == ("  statusLine -> seamux statusline\n"
                   "  agentPushNotifEnabled -> true (phone push via Remote Control)\n"
                   "  inputNeededNotifEnabled -> true (phone push via Remote Control)\n"
                   "\n--dry-run: nothing written\n") and not os.path.exists(S), r.stdout)
r = merge()
got = json.load(open(S))
check("with no settings file: the status line and both push flags, no backup",
      got == {"statusLine": {"type": "command", "command": CMD},
              "agentPushNotifEnabled": True, "inputNeededNotifEnabled": True}
      and not baks() and r.stdout.endswith(f"wrote {S}\nNew Claude sessions pick these up; "
                                            "existing ones do not.\n"), r.stdout)
check("…as two-space JSON with a trailing newline", open(S).read() == json.dumps(got, indent=2) + "\n")
r = merge()
check("a second run finds everything set and writes nothing",
      r.stdout == ("  already set: statusLine\n  already set: agentPushNotifEnabled\n"
                   "  already set: inputNeededNotifEnabled\n") and not baks(), r.stdout)
json.dump({"statusLine": {"type": "command", "command": "ccusage statusline"},
           "agentPushNotifEnabled": False}, open(S, "w"))
r = merge()
got = json.load(open(S))
check("someone else's status line and an explicit false are left alone",
      got["statusLine"]["command"] == "ccusage statusline" and got["agentPushNotifEnabled"] is False
      and got["inputNeededNotifEnabled"] is True and "LEFT ALONE" in r.stdout, r.stdout)
check("…and the file is backed up before the write",
      len(baks()) == 1 and baks()[0].startswith("settings.json.pre-crew-dock."), baks())
for b in baks():
    os.remove(os.path.join(os.path.dirname(S), b))
json.dump({"statusLine": {"type": "command", "command": f"python3 {HOME}/.claude/statusline.py",
                          "padding": 1}}, open(S, "w"))
r = merge()
got = json.load(open(S))
check("the old installer's status line is repointed, keeping its other keys",
      got["statusLine"] == {"type": "command", "command": CMD, "padding": 1}
      and "repointed from the old copy" in r.stdout, r.stdout)
for b in baks():
    os.remove(os.path.join(os.path.dirname(S), b))
r = merge("--remove")
got = json.load(open(S))
check("--remove takes out our status line and keeps the push flags",
      "statusLine" not in got and got.get("agentPushNotifEnabled") is True
      and "  removed: statusLine\n" in r.stdout
      and baks() and baks()[0].startswith("settings.json.pre-uninstall."), r.stdout)
r = merge("--remove")
check("…and a second --remove finds nothing of ours",
      r.stdout == f"  nothing of ours found in {S}\n", r.stdout)
for b in baks():
    os.remove(os.path.join(os.path.dirname(S), b))
KEEP = ('{\n  "big": 123456789012345678901234567890,\n  "n": NaN,\n  "f": 1e400,\n'
        '  "x": 0.1,\n  "u": "\\u00e9"\n}\n')
open(S, "w").write(KEEP)
merge()
check("numbers JSON's 64 bits cannot hold come back as Python wrote them",
      open(S).read().startswith('{\n  "big": 123456789012345678901234567890,\n  "n": NaN,\n'
                                '  "f": Infinity,\n  "x": 0.1,\n  "u": "\\u00e9",\n'), open(S).read())
# The retired Python's own command, from before the cutover, counts as
# crew's: a run repoints it to seamux.
for b in baks():
    os.remove(os.path.join(os.path.dirname(S), b))
json.dump({"statusLine": {"type": "command", "command": "python3 /old/checkout/crew/claude/statusline.py"}},
          open(S, "w"))
r = merge()
check("the retired Python's status line is repointed to `seamux statusline`",
      json.load(open(S)).get("statusLine") == {"type": "command", "command": CMD}
      and "repointed from the old copy" in r.stdout, r.stdout)
r = merge("--remove")
check("…and `seamux statusline` counts as crew's own", "  removed: statusLine\n" in r.stdout, r.stdout)
for b in baks():
    os.remove(os.path.join(os.path.dirname(S), b))
open(S, "w").write("{nope")
r = merge()
check("unparseable settings: exit 1, nothing printed, the file untouched",
      r.returncode == 1 and not r.stdout and open(S).read() == "{nope" and not baks(), r.stdout + r.stderr)

# --- statusline ------------------------------------------------------------------------
print("statusline")
FIX = os.path.join(T, "ccusage")
os.makedirs(FIX)
BLOCKS = os.path.join(FIX, "blocks.json")
MONTHLY = os.path.join(FIX, "monthly.json")
COLORS = os.path.join(HOME, ".claude", "cache", "cmux-colors.json")


def blocks(*bs):
    json.dump({"blocks": list(bs)}, open(BLOCKS, "w"))


def statusline(stdin="{}", ws=None, path=BIN, **env):
    # Each case changes ccusage's answer: the Rust line's 45 s cache is off.
    env.setdefault("CREW_CCUSAGE_TTL", "0")
    return run(tool_argv("statusline"), stdin,
               env_for(ws=ws, path=path, PROBE_CCUSAGE_BLOCKS=BLOCKS, PROBE_CCUSAGE_MONTHLY=MONTHLY,
                       **env), settle=False)


def tint(hexcolor, text):
    r_, g_, b_ = (int(hexcolor[i:i + 2], 16) for i in (1, 3, 5))
    h, l, s = colorsys.rgb_to_hls(r_ / 255, g_ / 255, b_ / 255)
    r_, g_, b_ = (int(c * 255) for c in colorsys.hls_to_rgb(h, max(l, 0.62), max(s, 0.45)))
    return f"\033[38;2;{r_};{g_};{b_}m{text}\033[0m"


reset([row(color="#196F3D", title="thing")])
WINDOW = "⏱ 42% of 5h window (420k/1.0M) · 2h 10m left · ↗ 78% by reset"
blocks({"isGap": False, "totalTokens": 1_000_000},
       {"isGap": True, "totalTokens": 9_000_000},
       {"isActive": True, "totalTokens": 420_000,
        "projection": {"remainingMinutes": 130, "totalTokens": 780_000}})
r = statusline()
check("outside cmux: the window line alone", r.stdout == WINDOW + "\n", repr(r.stdout))
check("…asking ccusage for blocks", "ccusage blocks --json" in spawns(), spawns())
r = statusline(ws="ws-1")
check("in cmux: the workspace's colour bar and title lead, lifted for dark terminals",
      r.stdout == tint("#196F3D", "▊") + " " + tint("#196F3D", "thing") + "  " + WINDOW + "\n",
      repr(r.stdout))
cache = json.load(open(COLORS))
check("…and the colour is cached per workspace", cache.get("ws-1", {}).get("color") == "#196F3D"
      and cache["ws-1"].get("title") == "thing", json.dumps(cache))
open(CLOG, "w").close()
statusline(ws="ws-1")
check("a cached colour costs no cmux call", not log(), log())
cache["ws-1"]["at"] = 0
json.dump(cache, open(COLORS, "w"))
statusline(ws="ws-1")
check("a stale one is refreshed", "workspace list --json" in log(), log())

# On the tmux backend the lead is crew-color's colour for the pinned
# worktree and the registry's title, cached the same way.
import hashlib  # noqa: E402
COLREG = os.path.join(STATE, "colors")
os.makedirs(COLREG, exist_ok=True)
open(os.path.join(COLREG, hashlib.md5(WT.encode()).hexdigest()), "w").write(
    f"NAME=forest\nROOT={WT}\nCOLOR=#196F3D\n")
M.workspace("ws-1", "thing", WT, description=f"root:{WT}")
os.remove(COLORS)


def tstatusline(stdin="{}", **env):
    env.setdefault("CREW_CCUSAGE_TTL", "0")
    return run(tool_argv("statusline"), stdin,
               tenv(PROBE_CCUSAGE_BLOCKS=BLOCKS, PROBE_CCUSAGE_MONTHLY=MONTHLY, **env), settle=False)


open(CLOG, "w").close()
r = tstatusline()
check("on tmux: crew-color's colour and the registry's title lead, with no cmux call",
      r.stdout == tint("#196F3D", "▊") + " " + tint("#196F3D", "thing") + "  " + WINDOW + "\n"
      and not log(), repr(r.stdout) + f" {log()}")
cache = json.load(open(COLORS))
check("…cached per workspace", cache.get("ws-1", {}).get("color") == "#196F3D"
      and cache["ws-1"].get("title") == "thing", json.dumps(cache))
M.workspace("ws-1", "renamed", WT, description=f"root:{WT}")
r = tstatusline()
check("…a cached lead is used as it is", tint("#196F3D", "thing") in r.stdout, repr(r.stdout))
cache["ws-1"]["at"] = 0
json.dump(cache, open(COLORS, "w"))
r = tstatusline()
check("…and a stale one is read again from the registry", tint("#196F3D", "renamed") in r.stdout, repr(r.stdout))
M.workspace("ws-1", "thing", WT)
reset([row(color="", title="thing")])
os.remove(COLORS)
r = statusline(ws="ws-1")
check("no colour: no lead", r.stdout == WINDOW + "\n", repr(r.stdout))
r = statusline(CREW_BLOCK_BUDGET="2000000")
check("CREW_BLOCK_BUDGET overrides the largest block", r.stdout.startswith(
    "⏱ 21% of 5h window (420k/2.0M) · 2h 10m left · ↗ 39% by reset"), r.stdout)
blocks({"totalTokens": 1_000_000}, {"isActive": True, "totalTokens": 5_000,
                                    "projection": {"remainingMinutes": 45, "totalTokens": 5_000}})
r = statusline()
check("under an hour left, minutes only, and no projection when it is not above use",
      r.stdout == "⏱ 0% of 5h window (5k/1.0M) · 45m left\n", repr(r.stdout))
blocks({"totalTokens": 1_500_000})
r = statusline()
check("no active block: the window is quiet", r.stdout == "⏱ window quiet · budget 1.5M\n", r.stdout)
blocks()
r = statusline()
check("no blocks at all: no usage history", r.stdout == "⏱ no usage history yet\n", r.stdout)
# The account's limits, for crew's stopfail hook: kept from rate_limits,
# rewritten only when a window changes, and the line is the same.
LIMITS = os.path.join(STATE, "limits.json")
RL = {"five_hour": {"used_percentage": 97, "resets_at": 1893456000},
      "seven_day": {"used_percentage": 40, "resets_at": 1893900000}}
r = statusline(json.dumps({"session_id": "s-1", "rate_limits": RL}))
got = json.load(open(LIMITS)) if os.path.exists(LIMITS) else {}
check("rate_limits are kept in limits.json, each window cut to used_percentage and resets_at",
      {k: got.get(k) for k in ("five_hour", "seven_day", "spend_limit")} == dict(RL, spend_limit=None)
      and isinstance(got.get("at"), int) and got["at"] > 1e12, got)
check("…and the line is unchanged", r.stdout.startswith("⏱ "), r.stdout)
got["at"] = 7
json.dump(got, open(LIMITS, "w"))
statusline(json.dumps({"rate_limits": RL}))
check("the same windows again: no write", json.load(open(LIMITS)).get("at") == 7)
statusline(json.dumps({"rate_limits": dict(RL, five_hour={"used_percentage": 99, "resets_at": 1893456000})}))
check("a window that moved: written again", json.load(open(LIMITS)).get("at") != 7)
os.remove(LIMITS)
statusline("{}")
check("no rate_limits: no file", not os.path.exists(LIMITS))

r = statusline(path=NOCC)
check("no ccusage: says how to get it", r.stdout == "ccusage not installed — npm i -g ccusage\n",
      r.stdout)
open(BLOCKS, "w").write("not json")
r = statusline()
check("unparseable ccusage output names the error", r.stdout == "ccusage: JSONDecodeError\n",
      r.stdout)

now = datetime.datetime.now()
days = calendar.monthrange(now.year, now.month)[1]
json.dump({"monthly": [{"period": now.strftime("%Y-%m"), "totalCost": 1288.4,
                        "modelBreakdowns": [{"missingPricing": True}]}]}, open(MONTHLY, "w"))
r = statusline(CREW_BILLING="usage", CREW_MONTH_BUDGET="3000")
proj = 1288.4 / now.day * days
want = "💰 $1,288+ of $3,000 (43%)"
if now.day > 1 and proj > 1288.4:
    want += f" · {'↗' if proj > 3000 else '→'} {('$%s' % format(proj, ',.0f')) if proj >= 1000 else ('$%.0f' % proj if proj >= 100 else '$%.2f' % proj)} by {now.strftime('%b')} {days}"
check("usage billing: month-to-date against the budget, a floor mark, and the pace",
      r.stdout == want + "\n", f"{r.stdout!r} != {want!r}")
check("…asking ccusage for monthly", "ccusage monthly --json" in spawns(), spawns())
r = statusline(CREW_BILLING="usage")
check("no budget: the figure alone", r.stdout.startswith("💰 $1,288+ this month"), r.stdout)
os.makedirs(os.path.join(HOME, ".config", "cmux", "crew-local"))
json.dump({"billing": "usage", "monthBudget": 5000},
          open(os.path.join(HOME, ".config", "cmux", "crew-local", "config.json"), "w"))
r = statusline()
check("crew-local config.json selects usage billing and the budget",
      r.stdout.startswith("💰 $1,288+ of $5,000 (26%)"), r.stdout)
os.remove(os.path.join(HOME, ".config", "cmux", "crew-local", "config.json"))
json.dump({"monthly": []}, open(MONTHLY, "w"))
r = statusline(CREW_BILLING="usage")
check("nothing billed this month", r.stdout == "💰 nothing billed this month yet\n", r.stdout)

blocks({"totalTokens": 1_500_000})
QUIET = "⏱ window quiet · budget 1.5M"
r = statusline(json.dumps({"session_id": "s-9", "context_window": {"current_usage": {
    "cache_creation_input_tokens": 50_000, "cache_read_input_tokens": 1_000}}}))
check("a cache break in the live payload is named", r.stdout == QUIET + " · 🧊 broke: 50k re-cached\n",
      r.stdout)
FACTS = os.path.join(CACHE, "cmux-crew", "cache-facts")
os.makedirs(FACTS, exist_ok=True)
json.dump({"ttl": 3600, "lastRequestAt": time.time() - 60}, open(os.path.join(FACTS, "s-9.json"), "w"))
r = statusline(json.dumps({"session_id": "s-9"}))
check("warm cache: minutes left", r.stdout in (QUIET + " · 🧊 59m\n", QUIET + " · 🧊 58m\n"), r.stdout)
json.dump({"ttl": 300, "lastRequestAt": time.time() - 250}, open(os.path.join(FACTS, "s-9.json"), "w"))
r = statusline(json.dumps({"session_id": "s-9"}))
check("nearly stale: seconds", r.stdout.startswith(QUIET + " · 🧊 stale in ") and r.stdout.endswith("s\n"),
      r.stdout)
json.dump({"ttl": 300, "lastRequestAt": time.time() - 900}, open(os.path.join(FACTS, "s-9.json"), "w"))
r = statusline(json.dumps({"session_id": "s-9"}))
check("past the TTL: cold", r.stdout == QUIET + " · 🧊 cache cold\n", r.stdout)
r = statusline("not json")
check("an unreadable payload drops the cache segment only", r.stdout == QUIET + "\n", r.stdout)

# Odd values meet Python's rules where Python meets them: `x or 0` first, the
# TypeError only at arithmetic, max() keeping a NaN that comes first.
blocks({"totalTokens": 100}, {"isActive": True, "totalTokens": {},
                              "projection": {"totalTokens": [], "remainingMinutes": -5}})
r = statusline()
check("empty containers count as 0, and a negative minute count prints as is",
      r.stdout == "⏱ 0% of 5h window (0/100) · -5m left\n", r.stdout)
blocks({"totalTokens": 1_500_000})
r = statusline(json.dumps({"context_window": {"current_usage": {
    "cache_creation_input_tokens": 5, "cache_read_input_tokens": "x"}}}))
check("a string the break test never reaches is no error", r.stdout == QUIET + "\n"
      and r.returncode == 0, r.stdout + r.stderr)
open(BLOCKS, "w").write('{"blocks": [{"totalTokens": NaN}]}')
r = statusline()
check("a NaN budget fails as the Python fails: exit 1, no line", r.returncode == 1 and not r.stdout,
      r.stdout)
open(BLOCKS, "w").write('{"blocks": [{"totalTokens": 5}, {"totalTokens": NaN}]}')
r = statusline()
check("…but a NaN after a number never wins max()", r.stdout == "⏱ window quiet · budget 5\n", r.stdout)
open(BLOCKS, "w").write('{"blocks": [{"isActive": true, "totalTokens": 123456789012345678901234567890}]}')
r = statusline()
check("an integer past 64 bits divides as Python's does",
      r.stdout == "⏱ 100% of 5h window (123456789012345685803008.0M/123456789012345685803008.0M)\n",
      r.stdout)

# --- triage (cmux's notification hook) --------------------------------------------------
print("triage")
TLOG = os.path.join(STATE, "triage.log")


def triage(policy, ws_rows=None, raw=None, **env):
    if ws_rows is not None:
        reset(ws_rows)
    else:
        open(CLOG, "w").close()
        open(SPAWN, "w").close()
    stdin = raw if raw is not None else json.dumps(policy)
    return run(tool_argv("triage"), stdin, env_for(ws=None, **env))


def note(sub, ws="ws-1", key="workspaceId", **effects):
    return {"notification": {"title": "t", "subtitle": sub, "body": "b", key: ws},
            "effects": effects or {"desktop": True, "sound": True, "record": True, "markUnread": True}}


def tlog():
    return open(TLOG).read() if os.path.exists(TLOG) else ""


p = {"notification": {"title": "Claude", "subtitle": "other", "body": "é"},
     "effects": {"desktop": True, "sound": True}}
r = triage(p, [row()])
check("a notification without a crew marker is printed back as cmux proposed it",
      r.stdout == json.dumps(p) and r.returncode == 0 and not log(), r.stdout)
p = note("crew:turn")
r = triage(p)
want = json.loads(json.dumps(p))
want["effects"].update(desktop=False, sound=False)
check("crew:turn keeps the sidebar but loses the banner and the sound", r.stdout == json.dumps(want),
      r.stdout)
for raw in ("not json", "[1, 2]", '{"notification": 5}', "{\r\n"):
    r = triage(None, raw=raw)
    check(f"input it cannot read is echoed unchanged: {raw!r}",
          r.stdout == raw.replace("\r\n", "\n") and r.returncode == 0, repr(r.stdout))
r = triage(note("crew:sync-now"))
check("crew:sync-now fires crew-sync and switches every effect off",
      wait_for(lambda: "crew-sync" in spawns()) and r.stdout == json.dumps(dict(
          note("crew:sync-now"), effects={"desktop": False, "sound": False, "record": False,
                                          "markUnread": False})), r.stdout)
check("…and logs the fire to triage.log", "fire: " in tlog() and "crew-sync" in tlog(), tlog())
triage(note("crew:feed-allow"))
check("crew:feed-allow replies once through crew-feed",
      wait_for(lambda: "crew-feed reply once ws-1" in spawns()), spawns())
triage(note("crew:feed-deny", key="workspace_id"))
check("crew:feed-deny replies deny, reading the workspace_id spelling too",
      wait_for(lambda: "crew-feed reply deny ws-1" in spawns()), spawns())
triage(note("crew:code"), [row()])
check("crew:code opens the row's resolved directory",
      wait_for(lambda: f"crew-code {WT}" in spawns()) and "sidebar-state --workspace ws-1" in log(),
      spawns())
triage(note("crew:code", ws="ws-x"), [row()])
check("…and hands over the id when it has no directory",
      wait_for(lambda: "crew-code --workspace ws-x" in spawns()), spawns())
triage(note("crew:sandbox-up"), [row()])
check("crew:sandbox-up builds around the resolved directory",
      wait_for(lambda: f"crew-sandbox up {WT}" in spawns()), spawns())
triage(note("crew:sandbox-down", ws="ws-x"), [row()])
check("crew:sandbox-down without one names the workspace",
      wait_for(lambda: "crew-sandbox --workspace ws-x down" in spawns()), spawns())
host = dict(row(ws="ws-2", title="host"), selected=True)
r = triage(note("crew:reclaim"), [row(), host])
reclaim = os.path.join(CREW, "bin", "crew-reclaim")
check("crew:reclaim opens a terminal in another workspace, runs the dry run there and keeps it",
      "new-pane --type terminal --direction down --workspace ws-2 --focus true" in log()
      and f'respawn-pane --surface surface:900 --command {reclaim} ws-1; exec "${{SHELL:-/bin/zsh}}" -l'
      in log() and "rename-tab --surface surface:900 reclaim" in log() and not spawns(), log())
r = triage(note("crew:reclaim"), [row()])
check("…and with nowhere else to put it, says how to run it, never running it",
      f"notify --title crew --subtitle reclaim --body could not open a terminal — run: crew-reclaim {WT}"
      in log() and "respawn-pane" not in log(), log())
triage(note("crew:plan-go"), [row()])
check("crew:plan-go runs deep-plan's go in a login shell, then crew-sync",
      wait_for(lambda: "crew-sync" in spawns()) and "fire: /bin/sh -lc PATH=" in tlog(), tlog())
triage(note("crew:plan-go", ws="ws-x"), [row()])
check("…and with no directory to name, drops it and says so",
      "plan-go DROPPED: no cwd (ws='ws-x')" in tlog() and not spawns(), tlog())
r = triage(note("crew:archive", ws=""), [row()])
check("crew:archive with no workspace archives nothing", "archive : no workspace" in tlog()
      and "workspace close" not in log(), tlog())
bad = b'{"notification": {"subtitle": "crew:turn", "body": "\xff"}, "effects": {"sound": true}}'
r = subprocess.run(tool_argv("triage"), input=bad, env=env_for(ws=None, LC_ALL="C", LANG="C"),
                   capture_output=True, timeout=30)
check("bytes that are not UTF-8 still get cmux's policy back", r.returncode == 0 and r.stdout
      and b"crew:turn" in r.stdout, r.stdout)
triage(dict(note("crew:feed-allow"), notification={"subtitle": "crew:feed-allow", "workspaceId": 5}))
check("a workspace id that is not a string fails the fire, logged, and runs nothing",
      "fire FAILED:" in tlog() and "not int" in tlog() and not wait_for(lambda: spawns(), 1.0), tlog())
r = triage(dict(note("crew:reclaim"), notification={"subtitle": "crew:reclaim", "workspaceId": 5}), [row()])
check("…and a reclaim for one echoes the input, opening nothing",
      json.loads(r.stdout)["effects"]["desktop"] is True and "new-pane" not in log(), r.stdout)
r = triage(note("crew:turn"), CREW_ARCHIVE_BUDGET="soon")
check("a CREW_ARCHIVE_BUDGET that is not a number fails before reading anything",
      r.returncode == 1 and not r.stdout, r.stdout)

M.close()
shutil.rmtree(MT, ignore_errors=True)
shutil.rmtree(T, ignore_errors=True)
n = len(results)
print(f"\n{sum(results)}/{n} hold" + ("" if all(results) else " — FAILURES above"))
sys.exit(0 if all(results) else 1)
