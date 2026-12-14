#!/usr/bin/env python3
"""install_probe — `crew apply`, `crew uninstall` and crew-sandbox's naming and
prune, in a throwaway HOME with a fake seamux and sbx. No app, no
network, no real config, no Keychain (sandboxes run --claude=isolated).

What is asserted:

  - crew-sandbox names a sandbox crew-<base>-<8 hex of the root>, so two
    worktrees with one basename get two sandboxes; a root registered under an
    old basename-only name keeps it; a name two roots are registered to is
    neither reused by `up` (it gets its own) nor destroyed by `rm`;
  - prune keeps every config dir when sbx cannot list its sandboxes, and
    drops only the unreferenced one when it can;
  - apply leaves a cmux.json and the project and global Docks an earlier
    apply rendered byte-identical and says nothing of cmux, drops a link to
    a tool retired with cmux but not a link that is not crew's, keeps the
    newest five live-tree backups, keeps the legacy
    settings.json hooks while the crew plugin is not enabled and strips them
    once it is (atomically: no temp file left), and bounces only the intent
    server listening on the recorded port, not another process whose command
    line names it;
  - uninstall leaves cmux.json and the Docks alone, keeps the sandbox registry and
    transcripts while clearing the rest of the state, does not kill a
    listen.pid that is no longer the reconciler, and claims no removal of a
    thing that was never there;
  - crew status and crew adopt in a regatta app pane read the pane file and
    the app's registry, and a shell outside one says so;
  - crew doctor's context line passes on SEAMUX_WORKSPACE_ID and warns
    without it.

    python3 crew/tools/install_probe.py      exit 0 when all hold
"""
import glob
import json
import os
import re
import shutil
import signal
import socket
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


def write(path, text, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        fh.write(text)
    if mode:
        os.chmod(path, mode)


T = os.path.realpath(tempfile.mkdtemp(prefix="install-probe-"))
HOME = os.path.join(T, "home")
FAKE = os.path.join(T, "fake")
BIN = os.path.join(FAKE, "bin")
STATE = os.path.join(HOME, ".cache", "cmux-crew")
os.makedirs(BIN)
os.makedirs(HOME)
spawned = []          # pids this probe must not leave behind

# --- fakes -------------------------------------------------------------------

SBX_STATE = os.path.join(FAKE, "sbx.json")
write(os.path.join(BIN, "sbx"), f"""#!{sys.executable}
import json, os, sys
p = {SBX_STATE!r}
a = sys.argv[1:]
st = json.load(open(p)) if os.path.exists(p) else {{}}
open(p + ".log", "a").write(" ".join(a) + "\\n")
if a[:2] == ["daemon", "status"]:
    print("running")
elif a[:1] == ["ls"]:
    if "--json" in a:
        if os.path.exists(p + ".broken"):
            print("{{not json")
        else:
            print(json.dumps({{"sandboxes": [dict({{"name": n}}, **(s if isinstance(s, dict) else {{"status": s}}))
                                             for n, s in st.items()]}}))
    else:
        print("ok")
elif a[:1] == ["create"]:
    st[a[a.index("--name") + 1]] = "stopped"
elif a[:1] == ["rm"]:
    st.pop(a[-1], None)
elif a[:1] == ["stop"]:
    st[a[-1]] = "stopped"
json.dump(st, open(p, "w"))
""", 0o755)

# The intent server stand-in: listens on the port in board-intent.port and
# records its pid. Exits on its own after a minute, whatever happens here.
INTENT = os.path.join(FAKE, "intent.py")
write(INTENT, f"""import os, socket, sys, time
port = int(open(os.path.join({STATE!r}, "board-intent.port")).read())
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
for _ in range(50):
    try:
        s.bind(("127.0.0.1", port)); break
    except OSError:
        time.sleep(0.05)
s.listen(5)
open(os.path.join({FAKE!r}, "intent.pids"), "a").write("%d\\n" % os.getpid())
end = time.time() + 60
while time.time() < end:
    time.sleep(0.2)
""")
SEAMUX = os.path.join(BIN, "seamux")
write(SEAMUX, f"""#!/bin/sh
case "$1" in
  --version) echo "seamux 0.0.0-probe" ;;
  --tools) printf '%s\\n' crew-color crew-digest crew-resume crew-sweep crew-sync crew-artifacts crew-board ;;
  crew-plugin-root) exit 1 ;;
  crew-board-intent) exec {sys.executable} {INTENT} crew-board-intent ;;
  workspaces) case "$2" in
      list-json) [ -n "${{FAKE_LIST_FAIL:-}}" ] && {{ echo "registry locked" >&2; exit 1; }}
        cat {os.path.join(FAKE, "ws.json")!r} 2>/dev/null ;;
    esac; exit 0 ;;
  crew-hook) {{ printf '%s ' "$2"; cat; echo; }} >> {os.path.join(FAKE, "hooks.log")!r} ;;
  bosun) [ -n "${{FAKE_BOSUN_FAIL:-}}" ] && {{ echo "bosun.json is not JSON" >&2; exit 1; }}
    [ -n "${{FAKE_NO_BOSUN:-}}" ] && {{ echo 'seamux: no tool named "bosun" (seamux --tools lists them)' >&2; exit 127; }}
    [ "$2 $3" = "report doctor" ] && [ -n "${{FAKE_BOSUN:-}}" ] || {{ echo "usage: seamux bosun ensure|status" >&2; exit 2; }}
    printf '%b' "$FAKE_BOSUN" ;;
  *) exit 0 ;;
esac
""", 0o755)

PATH = ":".join([BIN, os.path.dirname(sys.executable), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])
ENV = {"HOME": HOME, "PATH": PATH, "USER": os.environ.get("USER", "probe"), "TMPDIR": T,
       "SEAMUX_BIN": SEAMUX, "CREW_SBX": os.path.join(BIN, "sbx"),
       "CREW_SANDBOX_CLAUDE": "isolated", "GIT_CONFIG_GLOBAL": os.path.join(T, "gitconfig"),
       "GIT_CONFIG_NOSYSTEM": "1", "LANG": "en_US.UTF-8"}


def run(argv, env=None, timeout=60):
    return subprocess.run(argv, capture_output=True, text=True, timeout=timeout,
                          env=dict(ENV, **(env or {})), cwd=HOME)


def sbx_names():
    return set(json.load(open(SBX_STATE))) if os.path.exists(SBX_STATE) else set()


SANDBOX = os.path.join(CREW, "bin", "crew-sandbox")
REG = os.path.join(STATE, "sandbox", "roots")


def sb(*argv):
    return run(["bash", SANDBOX] + list(argv))


def status(root):
    return json.loads(sb("status", root, "--json").stdout or "{}")


def md5(s):
    import hashlib
    return hashlib.md5(s.encode()).hexdigest()


def register(root, name):
    write(os.path.join(REG, md5(root)), f"NAME={name}\nROOT={root}\nWS=\nTEMPLATE=\nCLAUDE_MODE=isolated\nCREATED=0\n")


# --- crew-sandbox: names -----------------------------------------------------
print("crew-sandbox")
A = os.path.join(T, "a.worktrees", "fix")
B = os.path.join(T, "b.worktrees", "fix")
U1, U2 = os.path.join(T, "w", "foo_bar"), os.path.join(T, "w", "foo-bar")
for d in (A, B, U1, U2):
    os.makedirs(d)
na, nb = status(A).get("name", ""), status(B).get("name", "")
check("two worktrees named fix get two names, crew-fix-<8 hex>",
      na != nb and na == "crew-fix-" + md5(A)[:8] and nb == "crew-fix-" + md5(B)[:8], f"{na} {nb}")
check("foo_bar and foo-bar no longer collide once sanitised",
      status(U1)["name"] != status(U2)["name"], f"{status(U1)} {status(U2)}")
ra, rb = sb("up", A), sb("up", B)
check("up on each creates its own sandbox",
      ra.returncode == 0 and rb.returncode == 0 and {na, nb} <= sbx_names(), ra.stderr + rb.stderr)

C = os.path.join(T, "c.worktrees", "legacy")
os.makedirs(C)
register(C, "crew-legacy")
json.dump(dict(json.load(open(SBX_STATE)), **{"crew-legacy": "stopped", "crew-shared": "stopped"}), open(SBX_STATE, "w"))
before = len(open(SBX_STATE + ".log").read().splitlines())
r = sb("up", C)
log = open(SBX_STATE + ".log").read().splitlines()[before:]
check("a root registered under an old basename name keeps it: up reuses, no create",
      r.returncode == 0 and status(C)["name"] == "crew-legacy" and not any(l.startswith("create") for l in log),
      r.stdout + r.stderr + repr(log))

D, E = os.path.join(T, "d.worktrees", "shared"), os.path.join(T, "e.worktrees", "shared")
for d in (D, E):
    os.makedirs(d)
    register(d, "crew-shared")
r = sb("exec", D, "--", "true")
check("exec refuses a sandbox another root is registered to",
      r.returncode != 0 and "also registered to" in r.stderr, r.stderr)
r = sb("rm", D)
check("rm of a sandbox two roots claim leaves it, drops only that root's entry",
      r.returncode == 0 and "crew-shared" in sbx_names() and not os.path.exists(os.path.join(REG, md5(D)))
      and os.path.exists(os.path.join(REG, md5(E))), r.stdout + r.stderr)
F = os.path.join(T, "f.worktrees", "shared")
os.makedirs(F)
register(F, "crew-shared")
r = sb("up", F)
nf = status(F)["name"]
check("up on a shared name gives that root its own sandbox and says so",
      r.returncode == 0 and nf == "crew-shared-" + md5(F)[:8] and nf in sbx_names()
      and "crew-shared" in sbx_names() and "also registered to" in r.stderr, r.stdout + r.stderr + nf)
r = sb("rm", E)
check("…and once one root is left, rm destroys it",
      r.returncode == 0 and "crew-shared" not in sbx_names(), r.stdout + r.stderr)

G, GONE = os.path.join(T, "g.worktrees", "stale"), os.path.join(T, "gone.worktrees", "stale")
os.makedirs(G)
register(G, "crew-stale")
register(GONE, "crew-stale")       # a legacy entry whose worktree was removed
json.dump(dict(json.load(open(SBX_STATE)), **{"crew-stale": "running"}), open(SBX_STATE, "w"))
r = sb("exec", G, "--", "true")
check("a claimant whose worktree is not there does not block exec, and its entry is left alone",
      r.returncode == 0 and os.path.exists(os.path.join(REG, md5(GONE))), r.stdout + r.stderr)
r = sb("rm", G)
check("…nor keeps rm from destroying the sandbox (the entry still left for prune)",
      r.returncode == 0 and "crew-stale" not in sbx_names() and os.path.exists(os.path.join(REG, md5(GONE))),
      r.stdout + r.stderr)
os.remove(os.path.join(REG, md5(GONE)))


# No registry entry, but a sandbox under the old basename-only name.
def add_sandbox(name, **row):
    json.dump(dict(json.load(open(SBX_STATE)), **{name: dict({"status": "stopped"}, **row)}), open(SBX_STATE, "w"))


H = os.path.join(T, "h.worktrees", "orphaned")
os.makedirs(H)
add_sandbox("crew-orphaned")
r = sb("status", H, "--json")
check("no entry, a legacy-named sandbox with no mount data: not adopted, a note says how to adopt or remove it",
      json.loads(r.stdout or "{}").get("name") == "crew-orphaned-" + md5(H)[:8]
      and "CREW_SANDBOX_NAME=crew-orphaned crew-sandbox up" in r.stderr and "sbx rm crew-orphaned" in r.stderr,
      r.stdout + r.stderr)
r = run(["bash", SANDBOX, "up", H], env={"CREW_SANDBOX_NAME": "crew-orphaned"})
check("…adopting it by hand reuses it and records it",
      r.returncode == 0 and status(H)["name"] == "crew-orphaned" and "crew-orphaned-" + md5(H)[:8] not in sbx_names(),
      r.stdout + r.stderr)
J, J2 = os.path.join(T, "j.worktrees", "mounted"), os.path.join(T, "j2.worktrees", "mounted")
for d in (J, J2):
    os.makedirs(d)
add_sandbox("crew-mounted", workspaces=[J2, J2 + "/../x:ro"])
check("…one sbx says is mounted on another root: not adopted, the hashed name",
      status(J)["name"] == "crew-mounted-" + md5(J)[:8], repr(status(J)))
r = sb("status", J2, "--json")
check("…one sbx says is mounted on this root: adopted, with a note",
      json.loads(r.stdout or "{}").get("name") == "crew-mounted" and "adopting" in r.stderr, r.stdout + r.stderr)

# --- crew-sandbox: prune -----------------------------------------------------
CFG = os.path.join(STATE, "sandbox", "claude")
for n in ("crew-orphan", na):
    os.makedirs(os.path.join(CFG, n, "projects"), exist_ok=True)
for f in os.listdir(REG):          # unregister A: only sbx still knows it
    if open(os.path.join(REG, f)).read().startswith(f"NAME={na}\n"):
        os.remove(os.path.join(REG, f))
open(SBX_STATE + ".broken", "w").close()
r = sb("prune")
check("prune with sbx answering garbage keeps every config dir and says why",
      os.path.isdir(os.path.join(CFG, "crew-orphan")) and os.path.isdir(os.path.join(CFG, na))
      and "did not list" in r.stderr, r.stdout + r.stderr)
r = run(["bash", SANDBOX, "prune"], env={"CREW_SBX": os.path.join(T, "no-sbx")})
check("…and with no sbx at all",
      os.path.isdir(os.path.join(CFG, "crew-orphan")) and "did not list" in r.stderr, r.stdout + r.stderr)
os.remove(SBX_STATE + ".broken")
r = sb("prune")
check("with a real answer, only the dir no entry and no sandbox owns goes",
      not os.path.exists(os.path.join(CFG, "crew-orphan")) and os.path.isdir(os.path.join(CFG, na)),
      r.stdout + r.stderr)

# --- crew apply --------------------------------------------------------------
print("crew apply")
CMUXD = os.path.join(HOME, ".config", "cmux")
GDOCK = os.path.join(CMUXD, "dock.json")
MONO = os.path.join(HOME, "code", "mono")
PDOCK = os.path.join(MONO, ".cmux", "dock.json")
SETTINGS = os.path.join(HOME, ".claude", "settings.json")
os.makedirs(MONO)
subprocess.run(["git", "init", "-q", MONO], check=True, env=ENV)
# What an earlier apply rendered: a cmux.json carrying crew-triage and both
# Docks carrying the board control. Apply now leaves each byte for byte.
CMUX_JSON = os.path.join(CMUXD, "cmux.json")
OLD = {CMUX_JSON: '{ "notifications": { "command": "crew-triage" } }\n',
       GDOCK: '{ "controls": [ { "id": "board" }, { "id": "usage" } ] }\n',
       PDOCK: '{ "controls": [ { "id": "board" } ] }\n',
       # and the sidebar board an apply before the app installed for cmux
       os.path.join(CMUXD, "sidebars", "crew.swift"): "// crew sidebar\n"}
for f, text in OLD.items():
    write(f, text)


def untouched():
    """Each of the old cmux files, byte for byte as written, and no backup of any."""
    same = all(open(f, "rb").read() == text.encode() for f, text in OLD.items())
    baks = [b for f in OLD for b in glob.glob(f + "*.bak")]
    return same and not baks


def says_cmux(out, dock=True):
    """Whether crew's words name cmux (or a Dock), beyond the cmux-named paths
    that stay and this checkout's own path, which may hold the word."""
    rest = out.replace(REPO, "").replace(".config/cmux/", "").replace("cmux-crew", "").replace("hooks/cmux/", "")
    return "cmux" in rest.lower() or (dock and "dock" in rest.lower())


# Links into ~/.local/bin that an older apply made for tools retired with cmux,
# and one of the same kind that is not crew's.
LOCALBIN = os.path.join(HOME, ".local", "bin")
os.makedirs(LOCALBIN)
os.symlink(SEAMUX, os.path.join(LOCALBIN, "crew-listen"))
os.symlink(os.path.join(CMUXD, "crew", "bin", "crew-watch"), os.path.join(LOCALBIN, "crew-watch"))
write(os.path.join(T, "mine-feed"), "#!/bin/sh\n", 0o755)
os.symlink(os.path.join(T, "mine-feed"), os.path.join(LOCALBIN, "crew-feed"))
LEGACY = {"hooks": {"Stop": [{"matcher": "", "hooks": [
    {"type": "command", "command": 'bash "/x/crew-hook.sh" stop'},
    {"type": "command", "command": "other.sh"}]}]}}
write(SETTINGS, json.dumps(LEGACY))
BACKUPS = os.path.join(CMUXD, "crew-backups")
for i in range(6):
    os.makedirs(os.path.join(BACKUPS, "crew.2020010%d-000000" % i))
os.makedirs(os.path.join(CMUXD, "crew", "bin"))          # a live tree to move aside

# A running intent server on the recorded port, and a decoy whose command line
# names crew-board-intent but which listens on nothing.
s = socket.socket(); s.bind(("127.0.0.1", 0)); PORT = s.getsockname()[1]; s.close()
write(os.path.join(STATE, "board-intent.port"), str(PORT))
old = subprocess.Popen([sys.executable, INTENT, "crew-board-intent"], start_new_session=True)
decoy = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "crew-board-intent"],
                         start_new_session=True)
spawned += [old.pid, decoy.pid]


def listening(port):
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.3).close()
        return True
    except OSError:
        return False


for _ in range(50):
    if listening(PORT):
        break
    time.sleep(0.05)
past = time.time() - 3600
os.utime(os.path.join(STATE, "board-intent.port"), (past, past))

APPLY_ENV = {"CREW_MONOLITH": MONO}
r = run(["bash", os.path.join(CREW, "bin", "crew"), "apply", "--dry-run"], env=APPLY_ENV)
check("dry run with the crew plugin not enabled: says the legacy hook would be kept",
      "would keep the 1 legacy" in r.stdout and "to remove" not in r.stdout, r.stdout + r.stderr)
r = run(["bash", os.path.join(CREW, "bin", "crew"), "apply"], env=APPLY_ENV)
out = r.stdout + r.stderr
check("apply runs", "commands into" in out and os.path.isfile(os.path.join(CMUXD, "crew", "bin", "crew")), out)
check("…leaves the cmux.json and both Docks an earlier apply rendered byte-identical, backing up none",
      untouched(), out)
check("…and says nothing of cmux", not says_cmux(out), out)
check("…drops the links an older apply made for tools retired with cmux, keeps one that is not crew's",
      not os.path.lexists(os.path.join(LOCALBIN, "crew-listen"))
      and not os.path.lexists(os.path.join(LOCALBIN, "crew-watch"))
      and os.path.islink(os.path.join(LOCALBIN, "crew-feed")), repr(sorted(os.listdir(LOCALBIN))))
LIVE_T = os.path.join(CMUXD, "crew")
check("the probes' Python stays out of the live tree, the adapters' programs do not",
      not os.path.exists(os.path.join(LIVE_T, "tools", "install_probe.py"))
      and all(os.path.isfile(os.path.join(LIVE_T, "adapters", a, "adapter.py")) for a in ("lookout", "template")),
      repr(sorted(os.listdir(os.path.join(LIVE_T, "adapters"))) if os.path.isdir(os.path.join(LIVE_T, "adapters")) else "no adapters"))
check("five live-tree backups kept, the oldest pruned",
      len(os.listdir(BACKUPS)) == 5 and "crew.20200100-000000" not in os.listdir(BACKUPS)
      and "crew.20200101-000000" not in os.listdir(BACKUPS), repr(sorted(os.listdir(BACKUPS))))
check("crew plugin not enabled: the legacy hook stays, and apply says why",
      "crew-hook.sh" in open(SETTINGS).read() and "not enabled" in out
      and "hooks come from the crew plugin" not in out, out)
old.wait(timeout=5) if old.poll() is None and not listening(PORT) else None
check("the intent server on the recorded port was bounced", old.poll() is not None, out)
check("…a decoy naming crew-board-intent was not touched", decoy.poll() is None)
time.sleep(0.2)
check("…and a new server listens there", listening(PORT), out)

r = run(["bash", os.path.join(HOME, ".config", "cmux", "crew", "bin", "crew"), "apply"], env=APPLY_ENV)
check("a second apply, from the live tree, leaves them byte-identical too",
      r.returncode == 0 and untouched() and not says_cmux(r.stdout + r.stderr), r.stdout + r.stderr)


def newest_backup_kept(out):
    # The backup this apply took is the one its "moved the live tree aside" line names.
    line = next((l for l in out.splitlines() if "moved the live tree aside" in l), "")
    return line and os.path.basename(line.split("-> ")[-1].strip()) in os.listdir(BACKUPS)


for bad_keep in ("0", "abc"):
    time.sleep(1.05)               # a fresh timestamp for the backup name
    r = run(["bash", os.path.join(CREW, "bin", "crew"), "apply"], env=dict(APPLY_ENV, CREW_KEEP_BACKUPS=bad_keep))
    out = r.stdout + r.stderr
    check(f"CREW_KEEP_BACKUPS={bad_keep}: a warning, five kept, the backup just taken among them, apply finishes",
          "not a positive whole number" in out and len(os.listdir(BACKUPS)) == 5 and newest_backup_kept(out)
          and "commands into" in out, out)
time.sleep(1.05)
r = run(["bash", os.path.join(CREW, "bin", "crew"), "apply"], env=dict(APPLY_ENV, CREW_KEEP_BACKUPS="1"))
check("CREW_KEEP_BACKUPS=1 keeps exactly the backup just taken",
      len(os.listdir(BACKUPS)) == 1 and newest_backup_kept(r.stdout), r.stdout + r.stderr)


def intent_pids():
    try:
        return [int(x) for x in open(os.path.join(FAKE, "intent.pids")).read().split()]
    except OSError:
        return []


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


# lsof failing, then missing: the running server is left alone and apply says how to restart it.
BADLSOF = os.path.join(FAKE, "badlsof")
write(os.path.join(BADLSOF, "lsof"), "#!/bin/sh\nexit 2\n", 0o755)
# lsof is /usr/sbin/lsof on macOS and /usr/bin/lsof on Linux. To hide it, the
# directory that holds it gives way to a copy of that directory, as links,
# without it: dropping /usr/bin outright would take bash with it.
REAL_LSOF = shutil.which("lsof", path=PATH) or "/usr/sbin/lsof"


def without(cmd, path):
    out = []
    for d in path.split(":"):
        if d and os.path.isfile(os.path.join(d, cmd)):
            shadow = os.path.join(FAKE, "no-" + cmd + d.replace("/", "_"))
            os.makedirs(shadow, exist_ok=True)
            for name in os.listdir(d):
                link = os.path.join(shadow, name)
                if name != cmd and not os.path.lexists(link):
                    os.symlink(os.path.join(d, name), link)
            d = shadow
        out.append(d)
    return ":".join(out)


NOLSOF = without("lsof", PATH)
for label, path in (("failing", BADLSOF + ":" + PATH), ("missing", NOLSOF)):
    os.utime(os.path.join(STATE, "board-intent.port"), (past, past))
    running, started = [p for p in intent_pids() if alive(p)], len(intent_pids())
    r = run(["bash", os.path.join(CREW, "bin", "crew"), "apply"], env=dict(APPLY_ENV, PATH=path))
    out = r.stdout + r.stderr
    time.sleep(0.3)
    check(f"lsof {label}: the intent server is not killed, apply says how to restart it, and finishes",
          running and all(alive(p) for p in running) and len(intent_pids()) == started
          and "was not restarted" in out and "commands into" in out and listening(PORT), out)

# lsof answers the first time, then fails while apply waits for the port: the
# wait reads that as "can't tell" and moves on, rather than crashing.
FLAKY = os.path.join(FAKE, "flakylsof")
write(os.path.join(FLAKY, "lsof"), f"""#!/bin/sh
if [ -e {FAKE}/lsof.once ]; then exit 2; fi
: > {FAKE}/lsof.once
exec {REAL_LSOF} "$@"
""", 0o755)
os.utime(os.path.join(STATE, "board-intent.port"), (past, past))
running = [p for p in intent_pids() if alive(p)]
r = run(["bash", os.path.join(CREW, "bin", "crew"), "apply"], env=dict(APPLY_ENV, PATH=FLAKY + ":" + PATH))
out = r.stdout + r.stderr
time.sleep(0.3)
check("lsof failing mid-wait: the old server is stopped and a new one started, no traceback",
      "restarted the intent server" in out and "Traceback" not in out and running
      and not any(alive(p) for p in running) and listening(PORT), out)

# No readable port: nothing is killed, one is started (it backs off on the lock), and apply says so.
write(os.path.join(STATE, "board-intent.port"), "garbage")
os.utime(os.path.join(STATE, "board-intent.port"), (past, past))
running, started = [p for p in intent_pids() if alive(p)], len(intent_pids())
r = run(["bash", os.path.join(CREW, "bin", "crew"), "apply"], env=APPLY_ENV, timeout=90)
out = r.stdout + r.stderr
check("no recorded port: says it starts one that backs off on the lock, kills nothing",
      "no recorded port; starting one, which backs off if a server already holds the lock" in out
      and running and all(alive(p) for p in running), out)
write(os.path.join(STATE, "board-intent.port"), str(PORT))

s = json.load(open(SETTINGS))
s["enabledPlugins"] = {"crew@seamux": True}
write(SETTINGS, json.dumps(s))
r = run(["bash", os.path.join(CREW, "bin", "crew"), "apply"], env=APPLY_ENV)
s = json.load(open(SETTINGS))
check("crew plugin enabled: apply strips the legacy hook, keeps the rest",
      "crew-hook.sh" not in json.dumps(s) and "other.sh" in json.dumps(s)
      and s["enabledPlugins"] == {"crew@seamux": True}, r.stdout + r.stderr)
check("…writing settings.json through a temp file it leaves nowhere",
      not [f for f in os.listdir(os.path.dirname(SETTINGS)) if f.startswith(".settings.json.crew-")])

# --- crew uninstall ----------------------------------------------------------
print("crew uninstall")
write(os.path.join(STATE, "sandbox", "roots", "keepme"), f"NAME=crew-k\nROOT={A}\n")
write(os.path.join(STATE, "sandbox", "claude", "crew-k", "projects", "t.jsonl"), "{}\n")
write(os.path.join(STATE, "listen.pid"), str(decoy.pid))
r = run(["bash", os.path.join(CMUXD, "crew", "bin", "crew"), "uninstall"], env=APPLY_ENV)
out = r.stdout + r.stderr
check("uninstall leaves cmux.json and both Docks byte-identical, and says nothing of them",
      untouched() and not says_cmux(out), out)
check("…keeps the sandbox registry and transcripts, clears the rest",
      os.path.isfile(os.path.join(STATE, "sandbox", "roots", "keepme"))
      and os.path.isfile(os.path.join(STATE, "sandbox", "claude", "crew-k", "projects", "t.jsonl"))
      and sorted(os.listdir(STATE)) == ["sandbox"], repr(os.listdir(STATE)) + out)
check("…leaves a listen.pid that is not the reconciler alive", decoy.poll() is None, out)
check("…and claims no removal it did not make",
      "removed sync timer" not in out and "removed event listener" not in out and "removed sidebar" not in out, out)

# --- crew-code: a file at a line, in the worktree's window ---------------------
WT = os.path.join(T, "wt")
write(os.path.join(WT, "src", "a.rs"), "x\n")
CODELOG = os.path.join(T, "code.log")
write(os.path.join(FAKE, "code"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + CODELOG + "\n", 0o755)
CODE_ENV = {"CREW_CODE_BIN": os.path.join(FAKE, "code"), "SEAMUX_BIN": os.path.join(T, "no-seamux")}
at = os.path.join(WT, "src", "a.rs") + ":7"
r = run(["bash", os.path.join(CREW, "bin", "crew-code"), WT, "--goto", at], env=CODE_ENV)
got = open(CODELOG).read().split("\n") if os.path.exists(CODELOG) else []
check("crew-code <worktree> --goto <file>:<line> opens the worktree's window at that file and line",
      r.returncode == 0 and got[:3] == [WT, "--goto", at], repr(got) + r.stdout + r.stderr)
os.remove(CODELOG)
r = run(["bash", os.path.join(CREW, "bin", "crew-code"), WT], env=CODE_ENV)
got = open(CODELOG).read().split("\n") if os.path.exists(CODELOG) else []
check("…and without --goto, only the window", r.returncode == 0 and got[:2] == [WT, ""], repr(got))

# --- crew status and crew adopt in an app pane (plan crew-status-tmux) -------
# The fake seamux answers `workspaces list-json` from ws.json and logs each
# `crew-hook` event with its payload; the pane file sits in the temp HOME.
W1, P1 = "5A000000-0000-4000-8000-000000000001", "5B000000-0000-4000-8000-000000000001"
write(os.path.join(FAKE, "ws.json"), json.dumps({"workspaces": [
    {"id": W1, "ref": W1, "title": "shop", "current_directory": "/w/shop",
     "description": "root:/w/shop ci:pass pr:open"}]}))
os.makedirs(STATE, exist_ok=True)
write(os.path.join(STATE, f"pane-{P1}.json"), json.dumps({"ws": W1, "surface": P1, "session": "sess-app", "state": "working"}))
write(os.path.join(STATE, "session-sess-app"), "")
APP = {"SEAMUX_BACKEND": "tmux", "SEAMUX_WORKSPACE_ID": W1, "SEAMUX_PANE_ID": P1}
CREW_BIN = os.path.join(CREW, "bin", "crew")


def crew(*argv, **env):
    return run(["bash", CREW_BIN] + list(argv), env=env)


r = crew("status", **APP)
out = r.stdout + r.stderr
check("in an app pane, crew status finds the session in the pane file and calls its hooks live",
      "session: sess-app" in out and "live" in out.split("this session")[-1].split("this workspace")[0], out)
check("…and shows the workspace from the registry: title, folder, facts without the root pin, each pane's state",
      "title:  shop" in out and "folder: /w/shop" in out and "facts:  ci:pass pr:open" in out
      and "root:" not in out.split("this workspace")[-1] and f"pane {P1[:8]}: working (session sess-app)" in out, out)
r = crew("status")
out = r.stdout + r.stderr
check("outside an app pane, crew status says so, for the session and the workspace, and names no cmux",
      out.count("not in a regatta app pane") == 2 and not says_cmux(out), out)
r = crew("status", FAKE_LIST_FAIL="1", **APP)
out = r.stdout + r.stderr
check("when list-json fails, this workspace says seamux failed and why, not that the workspace closed",
      "seamux workspaces list-json failed: registry locked" in out and "closed?" not in out, out)
try:
    os.remove(os.path.join(FAKE, "hooks.log"))
except OSError:
    pass
r = crew("adopt", **APP)
hooks = open(os.path.join(FAKE, "hooks.log")).read() if os.path.exists(os.path.join(FAKE, "hooks.log")) else ""
check("crew adopt runs in an app pane and replays the session and task hooks with the pane's session",
      r.returncode == 0 and "session sess-app" in r.stdout
      and "session {" in hooks and "task {" in hooks and '"session_id": "sess-app"' in hooks
      and os.path.exists(os.path.join(STATE, "session-sess-app.adopted")), r.stdout + r.stderr + "\n" + hooks)
r = crew("adopt")
check("…and outside one it refuses, saying so",
      r.returncode == 1 and "not in a regatta app pane" in r.stdout + r.stderr, r.stdout + r.stderr)

# --- crew doctor's context line (plan crew-status-tmux) ----------------------
def doctor_lines(**env):
    r = crew("doctor", **env)
    out = r.stdout + r.stderr
    return out, [l for l in out.splitlines() if "hooks will fire" in l or "hooks no-op" in l]


out, lines = doctor_lines(**APP)
check("in an app pane, doctor's context line passes on SEAMUX_WORKSPACE_ID",
      any("✓" in l and "SEAMUX_WORKSPACE_ID set (hooks will fire)" in l for l in lines), "\n".join(lines) or out[-600:])
check("…and doctor names no cmux: no cmux section, binary, backend, Computer Use or CMUX_WORKSPACE_ID line",
      not says_cmux(out, dock=False), out)
out, lines = doctor_lines()
check("without it, it warns that hooks no-op outside the app's panes",
      any("no SEAMUX_WORKSPACE_ID — hooks no-op outside the regatta app's panes" in l for l in lines), "\n".join(lines))

# --- crew doctor's Bosun lines (plan bosun-gh-tls) ---------------------------
r = crew("doctor", FAKE_BOSUN="ok\\tBosun reports: every section's sources work (1 report)\\n"
         "warn\\tBosun report morning · Pull requests: not checkable yet: api.github.com is not in sandbox.allowedDomains\\n"
         "note\\tdatadog is set up but no report section uses it\\n")
out = r.stdout + r.stderr
bosun = out.split("\x1b[1mbosun\x1b[0m", 1)[-1].split("\x1b[1mcontext", 1)[0]
bosun = re.sub(r"\x1b\[[0-9;]*m", "", bosun)
check("crew doctor shows seamux's Bosun lines under their own heading, each at its level",
      "✓ Bosun reports: every section's sources work" in bosun
      and "! Bosun report morning · Pull requests: not checkable yet: api.github.com" in bosun
      and "· datadog is set up but no report section uses it" in bosun, bosun or out[-800:])
r2 = crew("doctor")
check("…a Bosun warning never fails doctor on its own, and an older seamux without the verb is one note",
      r.returncode == r2.returncode
      and "this seamux CLI has no bosun report doctor: update it" in r2.stdout + r2.stderr, (r2.stdout + r2.stderr)[-800:])
r4 = crew("doctor", FAKE_NO_BOSUN="1")
check("…and so is a seamux from before the Bosun, which has no bosun tool at all",
      "this seamux CLI has no bosun report doctor: update it" in r4.stdout + r4.stderr, (r4.stdout + r4.stderr)[-800:])
r3 = crew("doctor", FAKE_BOSUN_FAIL="1")
check("…and a doctor verb that fails says so with its error, not that seamux is old",
      "seamux bosun report doctor failed (exit 1): bosun.json is not JSON" in r3.stdout + r3.stderr
      and "update it" not in (r3.stdout + r3.stderr).split("context")[0].split("bosun")[-1], (r3.stdout + r3.stderr)[-800:])

# --- crew doctor's Beads line (plan beads-integration) -----------------------
# Beads is never required: on with no bd is a note, never a warning. The
# crew tree is a copy, made the live one, so its integrations.json is the probe's own.
BEADS_CREW = os.path.join(T, "crew-beads")
shutil.copytree(CREW, BEADS_CREW, symlinks=True)
write(os.path.join(BEADS_CREW, "integrations.json"), json.dumps({"beads": {"enabled": True}}))


def beads_lines(**env):
    r = run(["bash", os.path.join(BEADS_CREW, "bin", "crew"), "doctor"], env=dict(env, CREW_LIVE=BEADS_CREW))
    out = re.sub(r"\x1b\[[0-9;]*m", "", r.stdout + r.stderr)
    return [l for l in out.splitlines() if "Beads" in l or "bd " in l]


lines = beads_lines(CREW_BD=os.path.join(T, "no-such-bd"))
check("beads on with no bd: doctor gives a note, not a warning",
      any(l.strip().startswith("·") and "bd is not installed" in l for l in lines)
      and not any(l.strip().startswith("!") for l in lines), "\n".join(lines))
write(os.path.join(BIN, "fake-bd"), "#!/bin/sh\necho 'bd version 1.4.0 (fake)'\n", 0o755)
lines = beads_lines(CREW_BD=os.path.join(BIN, "fake-bd"))
check("…and with bd installed it says so", any("✓" in l and "bd version 1.4.0" in l for l in lines), "\n".join(lines))
write(os.path.join(BEADS_CREW, "integrations.json"), "{}")
lines = beads_lines(CREW_BD=os.path.join(BIN, "fake-bd"))
check("…and with the option off it is one quiet line", any(l.strip().startswith("·") and "Beads integration off" in l
      for l in lines) and not any("✓" in l for l in lines), "\n".join(lines))

# --- cleanup -----------------------------------------------------------------
try:
    spawned += [int(x) for x in open(os.path.join(FAKE, "intent.pids")).read().split()]
except OSError:
    pass
for pid in set(spawned):
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
shutil.rmtree(T, ignore_errors=True)
print(f"\n{sum(results)}/{len(results)} hold")
sys.exit(0 if all(results) else 1)
