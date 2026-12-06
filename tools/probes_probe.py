#!/usr/bin/env python3
"""Probe tools/probes.py: its globs match as deep-plan's do, it picks recipes by
word, by changed file and by the quick rule, and a run reports a failure. Also
the section list tools/probe_sections.mjs reads from a probe's source."""
import io
import json
import os
import subprocess
import sys
import tempfile
import time
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import probes as P  # noqa: E402

FAILS = []


def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name + (f" -- {detail}" if detail and not cond else ""))
    if not cond:
        FAILS.append(name)


# Globs: the same answers as deep-plan's globToRegExp, asked of node itself.
cases = [("deep-plan/*.mjs", "deep-plan/probe.mjs"), ("deep-plan/*.mjs", "deep-plan/lib/x.mjs"),
         ("deep-plan/lib/**", "deep-plan/lib/a/b.mjs"), ("**", "README.md"), ("**/x.py", "x.py"),
         ("**/x.py", "a/b/x.py"), ("crew/hooks/seamux-*.sh", "crew/hooks/seamux-a.sh"),
         ("*/SKILL.md", "lookout/SKILL.md"), ("*/SKILL.md", "a/b/SKILL.md"), ("a?c", "abc"),
         ("theme", "theme/everforest.css"), ("theme", "themes/x"), ("app/Cargo.lock", "app/Cargo.lock")]
js = ("import { matchesGlob } from %s; const c = %s; console.log(JSON.stringify(c.map(([g, p]) => matchesGlob(p, g))));"
      % (json.dumps(os.path.join(os.path.dirname(HERE), "deep-plan", "lib", "verify.mjs")), json.dumps(cases)))
r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
theirs = json.loads(r.stdout or "[]")
ours = [P.matches(p, g) for g, p in cases]
check("every glob matches here as it does in deep-plan", ours == theirs, f"{ours} vs {theirs} {r.stderr}")

R = [
    {"id": "a-probe", "run": "node a/probe.mjs", "match": ["a/**"], "default": True},
    {"id": "b-probe", "run": "python3 b/probe.py", "match": ["b/*.py"], "default": True},
    {"id": "b-cargo", "run": "cargo test -p b", "match": ["b/**"], "default": True},
    {"id": "b-live", "run": "bash b/live.sh", "match": ["b/**"], "default": True, "tier": "expensive"},
    {"id": "c-off", "run": "node c.mjs", "match": ["c/**"], "default": False},
]
ids = lambda rs: [r["id"] for r in rs]  # noqa: E731
check("no words: the quick set, leaving out builds, the expensive tier and non-defaults",
      ids(P.select(R)) == ["a-probe", "b-probe"], ids(P.select(R)))
check("--all adds the builds, never the expensive tier", ids(P.select(R, everything=True)) == ["a-probe", "b-probe", "b-cargo"])
check("a word picks by substring, any tier", ids(P.select(R, ["b-"])) == ["b-probe", "b-cargo", "b-live"])
check("an exact id picks only itself", ids(P.select(R, ["a-probe"])) == ["a-probe"])
check("a word that names nothing picks nothing", P.select(R, ["zzz"]) == [])
RS = R + [{"id": "probes", "run": "python3 tools/probes.py", "match": [], "default": False}]
check("a word never picks the runner's own recipe", "probes" not in ids(P.select(RS, ["probe"])))
check("…but its exact id does", ids(P.select(RS, ["probes"])) == ["probes"])
check("changed files pick the recipes whose globs cover them",
      ids(P.select(R, changed=["b/x.py"])) == ["b-probe"], ids(P.select(R, changed=["b/x.py"])))
check("…and a file no glob covers picks nothing", P.select(R, changed=["docs/x.md"]) == [])
check("…and a nested file is not a top-level glob's", P.select(R, changed=["b/sub/x.py"]) == [])

# changed_files: committed, staged, unstaged and untracked since the base.
with tempfile.TemporaryDirectory() as d:
    G = ["git", "-c", "user.email=probe@seamux", "-c", "user.name=probe"]
    sh = lambda *a: subprocess.run([*G, *a], cwd=d, capture_output=True, text=True, check=True)  # noqa: E731
    sh("init", "-q", "-b", "main")
    for f in ("kept", "edited"):
        open(os.path.join(d, f), "w").write("x\n")
    sh("add", "-A"); sh("commit", "-q", "-m", "base")
    sh("checkout", "-q", "-b", "work")
    open(os.path.join(d, "committed"), "w").write("x\n")
    sh("add", "-A"); sh("commit", "-q", "-m", "c")
    open(os.path.join(d, "edited"), "w").write("y\n")
    open(os.path.join(d, "untracked"), "w").write("x\n")
    got = P.changed_files("main", root=d)
    check("changed files: committed, edited and untracked, not the untouched",
          got == ["committed", "edited", "untracked"], got)

    # A run: a passing and a failing recipe, the failure's output printed.
    out = io.StringIO()
    with redirect_stdout(out):
        res = P.run_all([{"id": "good", "run": "echo fine"}, {"id": "bad", "run": "echo broke; exit 3"}],
                        2, False, d, root=d)
    text = out.getvalue()
    check("a run records each exit code", res["good"][0] == 0 and res["bad"][0] == 3, res)
    check("…and prints a failure's output, not a pass's", "broke" in text and "fine" not in text, text)

# The section list a node probe's parent reads.
js = ("import { listSections } from %s; console.log(JSON.stringify(listSections(%s).map(s => s.name)));"
      % (json.dumps(os.path.join(HERE, "probe_sections.mjs")),
         json.dumps('x\nif (want("one")) {\n}\n  if (want("indented")) {\nif (want("it\'s \\"two\\"")) {\n}\n')))
r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
check("sections are the guards at the start of a line, quotes and all",
      json.loads(r.stdout or "[]") == ["one", 'it\'s "two"'], r.stdout + r.stderr)

# A sectioned probe is a job per section, and a section's failure is named.
with tempfile.TemporaryDirectory() as d:
    os.makedirs(os.path.join(d, "tools"))
    os.makedirs(os.path.join(d, "t"))
    with open(os.path.join(HERE, "probe_sections.mjs")) as src, \
            open(os.path.join(d, "tools", "probe_sections.mjs"), "w") as dst:
        dst.write(src.read())
    with open(os.path.join(d, "t", "probe.mjs"), "w") as fh:
        fh.write('import { sections } from "../tools/probe_sections.mjs";\n'
                 'const { want } = await sections(import.meta.url, { label: "t probe" });\n'
                 'let p = 0, f = 0;\n'
                 'if (want("one")) {\n  p += 2;\n}\n'
                 'if (want("two fails")) {\n  p++; f++; console.log("FAIL the second one");\n}\n'
                 'console.log(`${p} passed, ${f} failed`);\nprocess.exit(f ? 1 : 0);\n')
    T = {"id": "t", "run": "node t/probe.mjs"}
    jobs = P.plan([T, {"id": "w", "run": "echo whole"}], {}, root=d)
    check("a sectioned probe is a job per section; any other recipe is one job",
          [(j["key"], j["cmd"]) for j in jobs] == [("t › one", "node t/probe.mjs --section one"),
                                                   ("t › two fails", "node t/probe.mjs --section 'two fails'"),
                                                   ("w", "echo whole")], jobs)
    out = io.StringIO()
    with redirect_stdout(out):
        res, took = P.run_jobs(jobs, 3, False, d, root=d)
    text = out.getvalue()
    check("…its sections' counts add up, and one failing section fails it",
          res["t"][0] != 0 and res["t"][3:] == (3, 1, 2) and res["w"][0] == 0, res)
    check("…the failing section is named, with its report", "FAIL" in text and "t › two fails" in text
          and "the second one" in text and "t › one" not in text, text)
    check("…and each job's time is kept", set(took) == {"t › one", "t › two fails", "w"}, took)

    # A job past its timeout is ended with everything it started.
    pidf = os.path.join(d, "pid")
    out = io.StringIO()
    with redirect_stdout(out):
        res, _ = P.run_jobs([{"rid": "hang", "key": "hang", "section": None, "est": 1, "timeout": 1,
                              "cmd": f"sleep 30 & echo $! > {pidf}; wait"}], 1, False, d, root=d)
    # Killed is enough: on Linux the orphan can stay a zombie (ps state Z)
    # until whatever adopted it reaps it, and a zombie still answers kill 0.
    def running(pid):
        st = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        return bool(st) and not st.startswith("Z")
    pid = int(open(pidf).read())
    for _ in range(20):
        alive = running(pid)
        if not alive:
            break
        time.sleep(0.1)
    check("a job past its timeout fails, and its children go with it", res["hang"][0] == "timeout" and not alive, res)

    # Which probes get the prebuilt seamux: an `import crew_impl`, or node's
    # import of crew_impl.mjs; crew_impl_probe's `import crew_impl as C`
    # (against a stub cargo) is not one.
    for name, body in [("a.py", "import crew_impl  # noqa: E402\n"), ("b.py", "import crew_impl as C\n"),
                       ("c.mjs", 'const c = await import("../tools/crew_impl.mjs");\n'), ("e.py", "x = 1\n")]:
        with open(os.path.join(d, name), "w") as fh:
            fh.write(body)
    got = [P.needs_seamux({"run": f"python3 {n}"}, root=d) for n in ("a.py", "b.py", "c.mjs", "e.py")]
    check("a probe that imports crew_impl gets the one seamux build; the helper's own probe does not",
          got == [True, False, True, False], got)

# --shard: every job in exactly one part, the parts about even.
J = [{"rid": "r", "key": f"j{i}", "section": None, "cmd": "", "timeout": 1, "est": float(e)}
     for i, e in enumerate([90, 60, 50, 40, 30, 20, 10, 10, 5, 5, 1])]
parts = [P.shard(J, k, 3) for k in (1, 2, 3)]
keys = sorted(j["key"] for p in parts for j in p)
check("shards cover every job once", keys == sorted(j["key"] for j in J), keys)
loads = [sum(j["est"] for j in p) for p in parts]
check("…and split the time about evenly", max(loads) - min(loads) <= 90, loads)
check("…the same way every time", [[j["key"] for j in P.shard(J, k, 3)] for k in (1, 2, 3)]
      == [[j["key"] for j in p] for p in parts])

print(f"\nprobes probe: {len(FAILS)} failed" if FAILS else "\nprobes probe: all passed")
sys.exit(1 if FAILS else 0)
