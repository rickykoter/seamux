"""tmux_fixture — the seamux app's tmux backend as a probe's throwaway machine.

A probe that tests logic both backends share runs it here, on the backend
that stays (plan remove-cmux, d4): a registry in a temp state dir, a real tmux
server on that dir's own socket for each pane that must be live, crew's pane
files beside them, and a stub `ps` that says what runs on each pane's
terminal. Nothing touches the person's real registry, server or caches.

    m = Machine(T)                       # T: the probe's temp dir
    env = dict(ENV, **m.env())           # XDG_STATE_HOME, SEAMUX_BACKEND, CREW_PS
    m.workspace(W1, "shop", cwd, description="...", pr=None)
    m.pane(P1, W1, cwd, jobs=["claude"], state="idle", session="sess-1")
    ...
    m.registry()                         # the registry as on disk
    m.close()                            # kills the server (also at exit)

`jobs` is what runs on the pane's terminal, foreground last; a name in it of
"claude" makes the pane run Claude for the backend (claude_on), and every
foreground job that is not a shell or an agent shows in busy(). A pane
created with live=False is a record whose session is gone.

Probes clear SEAMUX_BACKEND, SEAMUX_PANE_ID, SEAMUX_WORKSPACE_ID, TMUX and
TMUX_PANE from the caller first (lesson L5); env() sets only what the
machine needs. CI installs tmux; without one, Machine() raises.
"""
import atexit
import json
import os
import shutil
import subprocess
import tempfile
import time
import uuid

_PS = r'''#!/usr/bin/env python3
# A stub ps for tmux_fixture: answers `ps -t <tty> -o <fmt>` from the map.
import json, os, sys
a = sys.argv[1:]
tty = a[a.index("-t") + 1] if "-t" in a else ""
fmt = a[a.index("-o") + 1] if "-o" in a else "comm="
try:
    jobs = json.load(open(os.environ["CREW_PS_MAP"])).get(tty.replace("/dev/", ""), [])
except (OSError, ValueError, KeyError):
    jobs = []
for i, j in enumerate(jobs):
    pid = 100 + i
    fg = i == len(jobs) - 1
    if fmt.replace(" ", "") == "comm=":
        print(j)
    else:
        # pid=,pgid=,tpgid=: the foreground job leads its group and owns the terminal.
        print(f" {pid} {pid if fg else 1} {pid if fg else 0} {j}")
'''


def new_id():
    return str(uuid.uuid4()).upper()


class Machine:
    def __init__(self, root):
        self.tmux = shutil.which("tmux")
        if not self.tmux:
            raise RuntimeError("tmux_fixture needs tmux on PATH")
        self.root = root
        self.state = os.path.join(root, "state")
        self._short = None
        if len(os.path.join(self.state, "seamux", "tmux.sock").encode()) > 100:
            # macOS caps a unix socket path near 104 bytes and $TMPDIR alone is
            # ~50, so a long root keeps its state (registry and socket) in a
            # short folder of its own; env() points XDG_STATE_HOME there.
            self._short = tempfile.mkdtemp(dir="/tmp", prefix="tf-")
            self.state = self._short
        self.dir = os.path.join(self.state, "seamux")
        self.cache = os.path.join(root, "cache")
        os.makedirs(self.dir, exist_ok=True)
        os.makedirs(self.cache, exist_ok=True)
        self.sock = os.path.join(self.dir, "tmux.sock")
        self.reg_path = os.path.join(self.dir, "workspaces.json")
        self.ps = os.path.join(root, "ps-stub")
        self.ps_map = os.path.join(root, "ps-map.json")
        with open(self.ps, "w") as f:
            f.write(_PS)
        os.chmod(self.ps, 0o755)
        self._ps = {}
        self._reg = {"version": 1, "workspaces": [], "panes": []}
        self._flush()
        self._flush_ps()
        atexit.register(self._finish)

    # --- environment ------------------------------------------------------------------

    def env(self, cache=None):
        """What a tool needs to find this machine. `cache` overrides where
        crew's pane files live (XDG_CACHE_HOME/cmux-crew)."""
        return {"XDG_STATE_HOME": self.state, "SEAMUX_BACKEND": "tmux",
                "CREW_PS": self.ps, "CREW_PS_MAP": self.ps_map,
                "XDG_CACHE_HOME": cache or self.cache}

    def pane_dir(self, cache=None):
        return os.path.join(cache or self.cache, "cmux-crew")

    # --- the registry ---------------------------------------------------------------

    def registry(self):
        try:
            with open(self.reg_path) as f:
                return json.load(f)
        except (OSError, ValueError):
            return {"version": 1, "workspaces": [], "panes": []}

    def workspaces(self):
        return self.registry().get("workspaces", [])

    def panes(self):
        return self.registry().get("panes", [])

    def _flush(self):
        tmp = self.reg_path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self._reg, f)
        os.replace(tmp, self.reg_path)

    def _reload(self):
        # A tool may have written the registry since: build on what is there.
        self._reg = self.registry()
        self._reg.setdefault("workspaces", [])
        self._reg.setdefault("panes", [])

    def workspace(self, ws=None, title="", cwd="", **extra):
        """A workspace record; extra fields (description, pr, color, kind,
        todo, ...) go in as given. Returns its id."""
        self._reload()
        ws = ws or new_id()
        rec = {"id": ws, "title": title, "cwd": cwd, "created": int(time.time())}
        rec.update({k: v for k, v in extra.items() if v is not None})
        self._reg["workspaces"] = [w for w in self._reg["workspaces"] if w.get("id") != ws] + [rec]
        self._flush()
        return ws

    def pane(self, pane=None, ws="", cwd="", jobs=None, state=None, session="", live=True,
             cache=None, **pane_file):
        """A pane in `ws`: a tmux session seamux-<id> on this machine's
        socket (unless live=False), its registry record, `jobs` on its
        terminal, and a pane file when `state` is given. Returns its id."""
        self._reload()
        pane = pane or new_id()
        name = f"seamux-{pane}"
        if live:
            os.makedirs(cwd or self.root, exist_ok=True)
            self._t("new-session", "-d", "-s", name, "-c", cwd or self.root, "-x", "120", "-y", "40",
                    "-e", f"SEAMUX_WORKSPACE_ID={ws}", "-e", f"SEAMUX_PANE_ID={pane}",
                    "-e", "SEAMUX_BACKEND=tmux", "sleep 600")
            self.set_jobs(pane, jobs or ["zsh"])
        self._reg["panes"] = [p for p in self._reg["panes"] if p.get("id") != pane] + [
            {"id": pane, "ws": ws, "session": name, "cwd": cwd, "created": int(time.time())}]
        self._flush()
        if state:
            self.pane_file(pane, ws, state, session=session, cache=cache, **pane_file)
        return pane

    def pane_file(self, pane, ws, state, session="", cache=None, **more):
        d = self.pane_dir(cache)
        os.makedirs(d, exist_ok=True)
        rec = {"ws": ws, "surface": pane, "session": session, "state": state, "at": int(time.time() * 1000)}  # ms, as crew writes it
        rec.update(more)
        with open(os.path.join(d, f"pane-{pane}.json"), "w") as f:
            json.dump(rec, f)

    def tty(self, pane):
        out = self._t("display-message", "-p", "-t", f"=seamux-{pane}:", "#{pane_tty}")
        return out.strip().replace("/dev/", "")

    def set_jobs(self, pane, jobs):
        """What runs on `pane`'s terminal from now on, foreground last."""
        self._ps[self.tty(pane)] = list(jobs)
        self._flush_ps()

    def _flush_ps(self):
        with open(self.ps_map, "w") as f:
            json.dump(self._ps, f)

    def kill_pane(self, pane):
        """The pane's session ends outside the app (its record stays)."""
        self._t("kill-session", "-t", f"=seamux-{pane}", check=False)

    def clear(self):
        """Back to an empty machine: no workspaces or panes on record, no
        server, nothing on any terminal. A probe that sets up one case after
        another starts each from here."""
        self._reg = {"version": 1, "workspaces": [], "panes": []}
        self._flush()
        self._ps = {}
        self._flush_ps()
        self.close()

    def drop(self, ws=None):
        """Workspace `ws` (every one when None) leaves the registry with its
        panes, whose sessions are killed: a clean slate between cases."""
        self._reload()
        gone = [p for p in self._reg["panes"] if ws is None or p.get("ws") == ws]
        for p in gone:
            self.kill_pane(p.get("id"))
        self._reg["panes"] = [p for p in self._reg["panes"] if p not in gone]
        self._reg["workspaces"] = [w for w in self._reg["workspaces"] if ws is not None and w.get("id") != ws]
        self._flush()

    def alive(self, pane):
        return subprocess.run([self.tmux, "-S", self.sock, "has-session", "-t", f"=seamux-{pane}"],
                              capture_output=True, env=self._env()).returncode == 0

    # --- tmux ---------------------------------------------------------------------------

    def _env(self):
        e = dict(os.environ)
        for k in list(e):
            if k.startswith("CMUX_") or k in ("TMUX", "TMUX_PANE"):
                e.pop(k)
        return e

    def _t(self, *args, check=True):
        r = subprocess.run([self.tmux, "-S", self.sock] + list(args), capture_output=True, text=True,
                           env=self._env())
        if check and r.returncode != 0:
            raise RuntimeError(f"tmux {args[0]}: {r.stderr.strip()}")
        return r.stdout

    def close(self):
        if os.path.exists(self.sock):
            subprocess.run([self.tmux, "-S", self.sock, "kill-server"], capture_output=True, env=self._env())

    def _finish(self):
        self.close()
        if self._short:
            shutil.rmtree(self._short, ignore_errors=True)
