#!/usr/bin/env python3
"""What the running seamux app costs: CPU, wakeups and memory, per process.

  python3 tools/app_bench.py [--seconds 60] [--label idle-visible] [--out FILE] [--spawns]

--spawns also lists the processes the app and the board server started, by
command: launches a minute, and the CPU each was last seen to have used, which
is a floor (what a child spent after the last look, or one too short to be
seen, is in `children` only). Looking costs the machine CPU of its own, none
of it charged to the app, so take totals from a run without it.

Reads only; macOS only. Covers the app, the WebKit processes it is responsible
for, the board's intent server and the plugins' page servers. `children` is
the CPU of the short processes each one started and reaped (node, git, tmux),
from proc_pid_rusage; a child still running at the end is not in it, and one
reaped from before the start is. Percentages are of one core. Says whether the
window was on screen at the start and the end: a run that mixes both proves
nothing about either.
"""
import argparse, ctypes, json, os, subprocess, sys, time

LIB = ctypes.CDLL("/usr/lib/libSystem.B.dylib") if sys.platform == "darwin" else None


class Usage(ctypes.Structure):  # rusage_info_v4, <sys/resource.h>
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(n, ctypes.c_uint64) for n in (
        "user system idle_wk int_wk pageins wired resident footprint start exit "
        "c_user c_system c_idle_wk c_int_wk c_pageins c_elapsed diskr diskw "
        "qos_default qos_maint qos_bg qos_util qos_legacy qos_ui qos_inter "
        "billed_sys serviced_sys logical_w peak_footprint instr cycles "
        "billed_energy serviced_energy interval_peak runnable").split()]


class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


def usage(pid):
    u = Usage()
    return u if LIB.proc_pid_rusage(pid, 4, ctypes.byref(u)) == 0 else None


def targets(app_name):
    rows = {}
    for line in subprocess.run(["ps", "-axo", "pid=,args="], capture_output=True, text=True, errors="replace").stdout.splitlines():
        pid, _, args = line.strip().partition(" ")
        rows[int(pid)] = args
    apps = [p for p, a in rows.items() if os.path.basename(a.split(" ")[0]) == app_name]
    if len(apps) != 1:
        sys.exit(f"expected one {app_name}, found {apps}")
    app, out = apps[0], {apps[0]: "app"}
    bundle = rows[app].split("/Contents/MacOS/")[0]
    for p, a in rows.items():
        if "com.apple.WebKit." in a and LIB.responsibility_get_pid_responsible_for_pid(p) == app:
            out[p] = a.split("com.apple.WebKit.")[1].split(".")[0]
        # Only this app's own board server: a probe's stray one is not its cost.
        elif a.startswith(bundle + "/") and "crew-board-intent" in a:
            out[p] = "board server"
        elif os.path.basename(a.split(" ")[0]) == "node" and a.endswith("serve --foreground") and ".mjs" in a:
            out[p] = os.path.basename(a.split(".mjs")[0]) + " server"
    return app, out


def children(pid):
    buf = (ctypes.c_int * 1024)()
    n = LIB.proc_listchildpids(pid, buf, ctypes.sizeof(buf))
    return buf[:max(0, n)]


def argv(pid):
    mib, n, buf = (ctypes.c_int * 3)(1, 49, pid), ctypes.c_size_t(1 << 18), ctypes.create_string_buffer(1 << 18)
    if LIB.sysctl(mib, 3, buf, ctypes.byref(n), None, 0):  # KERN_PROCARGS2
        return []
    argc, rest = int.from_bytes(buf.raw[:4], sys.byteorder), buf.raw[4:n.value]
    parts = rest.split(b"\0", 1)[1].lstrip(b"\0").split(b"\0") if b"\0" in rest else []
    return [x.decode("utf8", "replace") for x in parts[:argc]]


def command(args):
    """The program and the words that say what it does: no flags, paths or ids."""
    if not args:
        return "?"
    words = [os.path.basename(args[0])]
    skip = False
    for w in args[1:]:
        if skip:
            skip = False
        elif w in ("-C", "-S", "-c", "-f", "-t", "-T"):
            skip = True
        elif w.endswith((".mjs", ".py", ".sh")):
            words.append(os.path.basename(w))
        elif w.isascii() and w.replace("-", "").isalpha() and not w.startswith("-"):
            words.append(w)
        if len(words) > 3:
            break
    return " ".join(words)


def watch(roots, seconds):
    """Sample the roots' direct children for `seconds`: {pid, start: [root, argv, cpu]}."""
    seen, end = {}, time.monotonic() + seconds
    while time.monotonic() < end:
        for root in roots:
            for pid in children(root):
                u = usage(pid)
                if not u:
                    continue
                cpu = u.user + u.system + u.c_user + u.c_system
                args = argv(pid)
                was = seen.setdefault((pid, u.start), [root, args, cpu])
                was[2] = max(was[2], cpu)
                # Between fork and exec a child still has its parent's argv.
                if args:
                    was[1] = args
        time.sleep(0.001)
    return seen


def on_screen(app):
    js = ('ObjC.import("CoreGraphics");JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject('
          "$.CGWindowListCopyWindowInfo(1,0))).filter(w=>w.kCGWindowOwnerPID==%d&&w.kCGWindowLayer==0).length)" % app)
    r = subprocess.run(["osascript", "-l", "JavaScript", "-e", js], capture_output=True, text=True)
    return None if r.returncode else int(r.stdout) > 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--seconds", type=float, default=60)
    ap.add_argument("--label", default="")
    ap.add_argument("--out", help="append the result here, one JSON line")
    ap.add_argument("--app", default="seamux-app")
    ap.add_argument("--spawns", action="store_true", help="also price the processes started, by command")
    a = ap.parse_args()
    if not LIB:
        sys.exit("macOS only")
    tb = Timebase()
    LIB.mach_timebase_info(ctypes.byref(tb))
    secs = lambda t: t * tb.numer / tb.denom / 1e9
    app, procs = targets(a.app)
    seen0 = on_screen(app)
    t0, before = time.monotonic(), {p: usage(p) for p in procs}
    started = {}
    if a.spawns:
        started = watch([p for p, n in procs.items() if n in ("app", "board server")], a.seconds)
    else:
        time.sleep(a.seconds)
    dt, after = time.monotonic() - t0, {p: usage(p) for p in procs}
    seen1 = on_screen(app)
    rows = []
    for p, name in procs.items():
        x, y = before[p], after[p]
        if not x or not y or x.start != y.start:
            print(f"  {name} ({p}) ended during the run: left out", file=sys.stderr)
            continue
        own = secs(y.user + y.system - x.user - x.system)
        kids = secs(y.c_user + y.c_system - x.c_user - x.c_system)
        wk = (y.idle_wk + y.int_wk) - (x.idle_wk + x.int_wk)
        rows.append({"process": name, "pid": p, "cpu": round(100 * own / dt, 2), "children": round(100 * kids / dt, 2),
                     "wakeups_s": round(wk / dt, 1), "footprint_mb": round(y.footprint / 2**20, 1)})
    total = {k: round(sum(r[k] for r in rows), 2) for k in ("cpu", "children", "wakeups_s", "footprint_mb")}
    says = {True: "on screen", False: "hidden", None: "unknown"}
    print(f"{a.label or 'run'}: {dt:.0f}s, window {says[seen0]} -> {says[seen1]}")
    print(f"  {'process':18}{'cpu %':>8}{'children %':>12}{'wakeups/s':>11}{'MB':>8}")
    for r in rows + [{"process": "total", **total}]:
        print(f"  {r['process']:18}{r['cpu']:8.2f}{r['children']:12.2f}{r['wakeups_s']:11.1f}{r['footprint_mb']:8.1f}")
    spawns = {}
    for root, args, cpu in started.values():
        s = spawns.setdefault((procs[root], command(args)), [0, 0.0])
        s[0] += 1
        s[1] += secs(cpu)
    spawned = [{"by": by, "command": c, "a_minute": round(n * 60 / dt, 1), "cpu": round(100 * t / dt, 2)}
               for (by, c), (n, t) in sorted(spawns.items(), key=lambda kv: -kv[1][1])]
    if a.spawns:
        print(f"  {'started by':14}{'a minute':>9}{'cpu % >=':>10}  command")
        for s in spawned[:25]:
            print(f"  {s['by']:14}{s['a_minute']:9.1f}{s['cpu']:10.2f}  {s['command']}")
    if a.out:
        with open(a.out, "a") as f:
            f.write(json.dumps({"label": a.label, "seconds": round(dt, 1), "window": [seen0, seen1], "at": time.time(), "rows": rows, "total": total, "spawns": spawned}) + "\n")


if __name__ == "__main__":
    main()
