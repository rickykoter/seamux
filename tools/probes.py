#!/usr/bin/env python3
"""Run seamux's probes at the same time, from the recipes in .seamux/verify.json.

    python3 tools/probes.py                  every quick probe (see below)
    python3 tools/probes.py deep-plan lookout   recipes whose id contains a word
    python3 tools/probes.py --changed        the recipes whose `match` globs cover
                                             a file changed since main (committed,
                                             staged, unstaged or untracked)
    python3 tools/probes.py --shard 2/3      the second of three even parts (CI)
    python3 tools/probes.py --list           print what would run, run nothing

A quick probe is a default recipe that is not in the expensive tier and needs
no build or outside CLI (cargo, npm, npx, claude). `--all` adds those; a recipe
in the expensive tier runs only when named. Each probe's output goes to a log
file, printed whole when it fails (and with -v when it passes).

The work is shared out in jobs, -j at a time, the longest first. A probe built
on tools/probe_sections.mjs (`node <x>/probe.mjs` with sections) is a job per
section, run as `--section <name>`, so its sections and every other probe share
the machine once; any other recipe is one job. A probe that imports crew_impl
gets this checkout's seamux, built and started once before any job begins
(SEAMUX_BIN), rather than nine probes queueing on cargo's lock.

`--shard K/N` splits the jobs into N parts of about the same time, by the times
in tools/probe_times.json, and runs part K: every CI job reads the same file,
so the parts cover every job once. `--save-times` writes this run's times
there; a local run also remembers its own, which order the next one.
"""
import argparse
import hashlib
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NEEDS_BUILD = re.compile(r"\b(cargo|npm|npx|claude)\b")
SECTIONED_RUN = re.compile(r"^node (\S+\.mjs)$")
# A probe that asks crew_impl for seamux: `import crew_impl` in Python, an
# import of crew_impl.mjs in node. crew_impl_probe imports it `as C` against a
# stub cargo, and needs no build.
USES_SEAMUX = re.compile(r"^import crew_impl\s*(?:#.*)?$|import\([^)]*crew_impl\.mjs[\"']\)|"
                         r"from [\"'][^\"']*crew_impl\.mjs[\"']", re.M)
SUMMARY = re.compile(r"(\d+) passed, (\d+) failed")
TIMES_FILE = os.path.join("tools", "probe_times.json")
SEP = " › "


def glob_re(glob):
    """deep-plan's globToRegExp (deep-plan/lib/verify.mjs), so a recipe matches
    here exactly the files it matches for `deep-plan check run`."""
    out, i = "", 0
    while i < len(glob):
        c = glob[i]
        if c == "*":
            if glob[i + 1:i + 2] == "*":
                if glob[i + 2:i + 3] == "/":
                    out += "(?:.*/)?"
                    i += 2
                else:
                    out += ".*"
                    i += 1
            else:
                out += "[^/]*"
        elif c == "?":
            out += "[^/]"
        else:
            out += re.escape(c)
        i += 1
    return re.compile("^" + out + "$")


def matches(path, glob):
    if glob_re(glob).match(path):
        return True
    # A directory named on its own covers its contents, as in deep-plan.
    return "*" not in glob and path.startswith(glob.rstrip("/") + "/")


def load(root=ROOT):
    with open(os.path.join(root, ".seamux", "verify.json")) as fh:
        return [r for r in json.load(fh)["recipes"] if r.get("kind", "test") == "test"]


def quick(r):
    return r.get("default") and r.get("tier") != "expensive" and not NEEDS_BUILD.search(r["run"])


def changed_files(base, root=ROOT):
    def git(*a):
        p = subprocess.run(["git", *a], cwd=root, capture_output=True, text=True)
        return p.stdout.split("\n") if p.returncode == 0 else []
    mb = (git("merge-base", base, "HEAD") or [""])[0].strip()
    files = set(git("diff", "--name-only", mb) if mb else [])
    files |= set(git("ls-files", "--others", "--exclude-standard"))
    return sorted(f for f in files if f)


def select(recipes, words=(), changed=None, everything=False):
    """The recipes to run, in verify.json's order.

    Named words pick by id (exact, else substring) and may name any recipe;
    `changed` (a list of paths) picks by match globs; otherwise the quick set."""
    if words:
        picked = []
        for w in words:
            exact = [r for r in recipes if r["id"] == w]
            # A recipe that is this runner (verify.json's `probes`) runs only
            # when named exactly: a word must not start the whole suite again.
            picked += exact or [r for r in recipes if w in r["id"] and "tools/probes.py" not in r["run"]]
        ids = {r["id"] for r in picked}
        return [r for r in recipes if r["id"] in ids]
    pool = [r for r in recipes if r.get("default") and r.get("tier") != "expensive"
            and (everything or quick(r))]
    if changed is not None:
        pool = [r for r in pool if any(matches(f, g) for f in changed for g in r.get("match", []))]
    return pool


def _read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def scripts(r, root=ROOT):
    """The files in a recipe's run that exist in the checkout."""
    return [os.path.join(root, w) for w in shlex.split(r["run"], posix=True)
            if re.search(r"\.(py|mjs|sh)$", w) and os.path.isfile(os.path.join(root, w))]


def needs_seamux(r, root=ROOT):
    return any(USES_SEAMUX.search(_read(p)) for p in scripts(r, root))


def sections_of(r, root=ROOT):
    """A sectioned probe's [{name, size}], or None to run the recipe whole."""
    m = SECTIONED_RUN.match(r["run"].strip())
    if not m or "probe_sections.mjs" not in _read(os.path.join(root, m.group(1))):
        return None
    try:
        p = subprocess.run(["node", m.group(1), "--list-sections"], cwd=root, capture_output=True,
                           text=True, timeout=120, stdin=subprocess.DEVNULL)
        secs = json.loads(p.stdout)
        if isinstance(secs, list) and secs:
            return secs
        why = "it listed no sections"
    except (OSError, subprocess.SubprocessError, ValueError) as e:
        why = f"{type(e).__name__}: {e}"
    # The probe still runs whole (it runs its own sections side by side), but
    # as one job: say so, since a shard then holds the whole probe.
    print(f"probes: could not list {m.group(1)}'s sections ({why}); it runs as one job", file=sys.stderr, flush=True)
    return None


def plan(picked, times, root=ROOT):
    """The jobs for the picked recipes, each with its estimated seconds: the
    time it took last, else, for a section, its share of its probe's last time
    by size (a section's source size is a rough cost), else a guess."""
    jobs = []
    for r in picked:
        secs = sections_of(r, root)
        if not secs:
            jobs.append({"rid": r["id"], "key": r["id"], "section": None, "cmd": r["run"],
                         "timeout": r.get("timeout", 1800), "est": times.get(r["id"], 30.0)})
            continue
        total = sum(s["size"] for s in secs) or 1
        whole = times.get(r["id"])
        for s in secs:
            key = r["id"] + SEP + s["name"]
            guess = whole * s["size"] / total if whole else s["size"] / 1000
            jobs.append({"rid": r["id"], "key": key, "section": s["name"],
                         "cmd": r["run"] + " --section " + shlex.quote(s["name"]),
                         "timeout": r.get("timeout", 1800), "est": times.get(key, guess)})
    return jobs


def shard(jobs, k, n):
    """Part k (1-based) of n: the longest job first into the part with the least
    so far. The same jobs and times give every part the same split."""
    parts = [[0.0, []] for _ in range(n)]
    for j in sorted(jobs, key=lambda j: (-j["est"], j["key"])):
        p = min(range(n), key=lambda i: (parts[i][0], i))
        parts[p][0] += j["est"]
        parts[p][1].append(j)
    return parts[k - 1][1]


def prebuild_seamux(picked, root=ROOT):
    """Build and start seamux once, for every probe that would build it itself."""
    if os.environ.get("SEAMUX_BIN") or not any(needs_seamux(r, root) for r in picked):
        return
    sys.path.insert(0, os.path.join(root, "crew", "tools"))
    try:
        import crew_impl
    except ImportError:
        return
    t = time.time()
    try:
        b = crew_impl.build()
    except crew_impl.NotPorted as e:
        print(f"seamux did not build; the probes that need it say so themselves:\n  {e}", flush=True)
        return
    # The first start of a freshly linked binary waits on the system's checks
    # of it; pay that once here, not in nine probes at once with a 10 s limit.
    try:
        subprocess.run([b, "--tools"], capture_output=True, timeout=300, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        pass
    os.environ["SEAMUX_BIN"] = b
    print(f"seamux built and started in {time.time() - t:.1f}s; every probe uses it (SEAMUX_BIN)", flush=True)


def _run(cmd, log, timeout, root):
    """Run cmd in a process group of its own; a timeout ends the whole group."""
    with open(log, "w") as fh:
        p = subprocess.Popen(["bash", "-c", cmd], cwd=root, stdout=fh, stderr=subprocess.STDOUT,
                             stdin=subprocess.DEVNULL, start_new_session=True)
        try:
            return p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            p.wait()
            return "timeout"


def _indent(text):
    return "      " + text.rstrip().replace("\n", "\n      ")


def run_jobs(jobs, n, verbose, logdir, root=ROOT):
    """Run the jobs n at a time, the longest first. Returns ({recipe id: (code,
    seconds, log, passed, failed, sections)}, {job key: seconds})."""
    lock = threading.Lock()
    left = {}
    for j in jobs:
        left[j["rid"]] = left.get(j["rid"], 0) + 1
    acc = {rid: {"code": 0, "start": None, "end": 0.0, "passed": 0, "failed": 0, "sections": 0, "log": None}
           for rid in left}
    results, took = {}, {}
    queue = sorted(jobs, key=lambda j: (-j["est"], j["key"]))

    def one(j):
        name = j["key"] if j["section"] is None else j["rid"] + "--" + re.sub(r"[^A-Za-z0-9]+", "-", j["section"])[:60]
        log = os.path.join(logdir, name + ".log")
        t = time.time()
        code = _run(j["cmd"], log, j["timeout"], root)
        secs = time.time() - t
        body = _read(log)
        sums = SUMMARY.findall(body)
        with lock:
            took[j["key"]] = secs
            a = acc[j["rid"]]
            a["start"] = t if a["start"] is None else min(a["start"], t)
            a["end"] = max(a["end"], t + secs)
            if sums:
                a["passed"] += int(sums[-1][0])
                a["failed"] += int(sums[-1][1])
            if code != 0 and a["code"] == 0:
                a["code"] = code
            if j["section"] is None:
                a["log"] = log
            else:
                a["sections"] += 1
                if code != 0:
                    print(f"FAIL {secs:6.1f}s  {j['key']}", flush=True)
                    print(_indent(body) + f"\n      (exit {code}; log: {log})", flush=True)
                elif verbose:
                    print(f"ok   {secs:6.1f}s  {j['key']}\n" + _indent(body), flush=True)
            left[j["rid"]] -= 1
            if left[j["rid"]]:
                return
            code, span = a["code"], a["end"] - a["start"]
            what = f" ({a['sections']} sections, {a['passed']} passed, {a['failed']} failed)" if a["sections"] else ""
            print(f"{'ok  ' if code == 0 else 'FAIL'} {span:6.1f}s  {j['rid']}{what}", flush=True)
            if a["log"] and (code != 0 or verbose):
                text = _read(a["log"])
                if text.strip():
                    print(_indent(text))
                if code != 0:
                    print(f"      (exit {code}; log: {a['log']})")
            results[j["rid"]] = (code, span, a["log"] or logdir, a["passed"], a["failed"], a["sections"])

    def worker():
        while True:
            with lock:
                if not queue:
                    return
                j = queue.pop(0)
            one(j)

    threads = [threading.Thread(target=worker) for _ in range(max(1, min(n, len(jobs))))]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return results, took


def run_all(picked, jobs, verbose, logdir, root=ROOT, times=None):
    """Every picked recipe, its sections as jobs of their own. Returns {recipe
    id: (code, seconds, log)} as before, for a caller that wants only that."""
    results, _ = run_jobs(plan(picked, times or {}, root), jobs, verbose, logdir, root)
    return {rid: v[:3] for rid, v in results.items()}


# This checkout's own: worktrees and other sessions run probes too, and one
# shared file let a run elsewhere drop this one's times.
LAST_FILE = os.path.join(tempfile.gettempdir(), "seamux-probe-times-%s.json"
                         % hashlib.sha1(ROOT.encode()).hexdigest()[:10])


def _load_json(path):
    try:
        with open(path) as fh:
            d = json.load(fh)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("words", nargs="*", help="recipe ids, or words in them")
    ap.add_argument("--changed", nargs="?", const="main", metavar="BASE",
                    help="run what covers files changed since BASE (default main)")
    ap.add_argument("--all", action="store_true", help="include recipes that build (cargo, npm) or need claude")
    ap.add_argument("-j", "--jobs", type=int, default=os.cpu_count() or 4)
    ap.add_argument("--shard", metavar="K/N", help="run part K of N, split by tools/probe_times.json")
    ap.add_argument("--save-times", action="store_true", help="write this run's times to tools/probe_times.json")
    ap.add_argument("--times-out", metavar="FILE", help="also write this run's times, and only them, to FILE "
                    "(CI uploads it, to refresh tools/probe_times.json from the runners)")
    ap.add_argument("-v", "--verbose", action="store_true", help="print every probe's output, not only failures")
    ap.add_argument("--list", action="store_true", help="print what would run and stop")
    a = ap.parse_args(argv)

    k = n = 1
    if a.shard:
        m = re.fullmatch(r"(\d+)/(\d+)", a.shard)
        if not m or not 1 <= int(m.group(1)) <= int(m.group(2)):
            ap.error("--shard takes K/N with 1 <= K <= N, as in 2/3")
        k, n = int(m.group(1)), int(m.group(2))

    recipes = load()
    changed = changed_files(a.changed) if a.changed else None
    picked = select(recipes, a.words, changed, a.all)
    committed = _load_json(os.path.join(ROOT, TIMES_FILE))
    # A shard reads only the committed times, so every part splits alike.
    times = committed if a.shard else {**committed, **_load_json(LAST_FILE)}
    jobs = plan(picked, times) if picked else []
    if a.shard:
        unknown = sorted({j["rid"] for j in jobs if j["key"] not in committed and j["rid"] not in committed})
        if unknown:
            print(f"probes: no time in {TIMES_FILE} for {', '.join(unknown)}; each counts as 30 s in the split "
                  "(refresh it with --save-times)", file=sys.stderr, flush=True)
    if n > 1:
        jobs = shard(jobs, k, n)
        picked = [r for r in picked if any(j["rid"] == r["id"] for j in jobs)]
    if a.list or not jobs:
        if changed is not None:
            print(f"{len(changed)} changed file(s) since {a.changed}")
        for r in picked:
            mine = [j for j in jobs if j["rid"] == r["id"]]
            secs = f" ({len(mine)} sections)" if mine and mine[0]["section"] is not None else ""
            print(f"  {r['id']:24} {r['run']}{secs}")
        if a.shard:
            print(f"shard {k}/{n}: {len(jobs)} jobs, about {sum(j['est'] for j in jobs):.0f}s of work")
        if not jobs:
            print("nothing to run" + (f": no recipe id contains {' or '.join(a.words)}" if a.words else ""))
        return 0 if jobs or not a.words else 1

    if a.shard:
        print(f"shard {k}/{n}: {len(jobs)} jobs, about {sum(j['est'] for j in jobs):.0f}s of work", flush=True)
    prebuild_seamux(picked)
    # Node's compile cache for every node a job starts: each deep_plan.mjs
    # call compiles 1.3 MB of modules, and the probes make thousands of
    # them. Node checks each entry against its source, so a stale one is
    # never used. About 6% of deep-plan's probe.
    os.environ.setdefault("NODE_COMPILE_CACHE", os.path.join(
        tempfile.gettempdir(), "seamux-probe-node-cache-" + hashlib.sha1(ROOT.encode()).hexdigest()[:10]))
    logdir = tempfile.mkdtemp(prefix="seamux-probes-")
    t = time.time()
    results, took = run_jobs(jobs, max(1, a.jobs), a.verbose, logdir)
    wall = time.time() - t
    failed = [i for i, v in results.items() if v[0] != 0]
    total = sum(took.values())

    # A sectioned probe's whole time too, which a section with no time of its
    # own is guessed from.
    whole = {}
    for j in jobs:
        if j["section"] is not None and j["key"] in took:
            whole[j["rid"]] = whole.get(j["rid"], 0.0) + took[j["key"]]
    mine = {**took, **whole}
    try:
        with open(LAST_FILE, "w") as fh:
            json.dump({**_load_json(LAST_FILE), **mine}, fh)
    except OSError:
        pass
    if a.times_out:
        with open(a.times_out, "w") as fh:
            json.dump({key: round(v, 1) for key, v in sorted(mine.items())}, fh, indent=0, ensure_ascii=False)
            fh.write("\n")
    if a.save_times:
        with open(os.path.join(ROOT, TIMES_FILE), "w") as fh:
            json.dump({key: round(v, 1) for key, v in sorted({**committed, **mine}.items())}, fh, indent=0,
                      ensure_ascii=False)
            fh.write("\n")
    print(f"\n{len(results) - len(failed)} passed, {len(failed)} failed in {wall:.1f}s "
          f"({total:.0f}s one after another, -j {a.jobs})" + (f": {', '.join(failed)}" if failed else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
