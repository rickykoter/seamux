#!/usr/bin/env python3
"""core_probe — crew-core's modules with no other probe, black-box.

cachefacts (a transcript with every break cause, the Stop-hook message, the
corpus sweep, TTL derivation), families (grouping), pricing (--doctor,
--args, --merge, --compare) and costs (--attribute, Python float printing),
plus workspaces' list-json and dormant-days on the seamux app's tmux backend
(tmux_fixture's registry).

Each case runs this branch's `seamux <tool>` and checks what it printed.
Cases where spacing or float format is the point are held to golden files
recorded from crew's retired Python (crew/tools/golden/), so a change that
moves one byte fails here. No network, throwaway HOME and state.

    python3 crew/tools/core_probe.py
"""
import datetime
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CREW = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import crew_impl  # noqa: E402
import golden  # noqa: E402  (beside this probe)

results = []


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(f"  {'ok  ' if cond else 'FAIL'} {name}" + (f"\n       {extra}" if extra and not cond else ""))


T = os.path.realpath(tempfile.mkdtemp(prefix="core-probe-"))
SCRUB = ("FORCE_PROMPT_CACHING_5M", "ENABLE_PROMPT_CACHING_1H", "CLAUDE_CODE_PROMPT_CACHE_TTL",
         "CREW_BILLING", "CREW_LOCAL", "XDG_CACHE_HOME", "CLAUDE_CONFIG_DIR", "CREW_INTEGRATIONS",
         "CREW_HOME",
         # Run from one of the app's panes these name the live backend (lesson L5).
         "SEAMUX_BACKEND", "SEAMUX_PANE_ID", "SEAMUX_WORKSPACE_ID", "TMUX", "TMUX_PANE")


def home(tag):
    """A fresh HOME per run, so two implementations never share state."""
    h = os.path.join(T, "home-%s-%d" % (tag, len(os.listdir(T))))
    os.makedirs(h)
    return h


def env_for(h, **kw):
    e = {k: v for k, v in os.environ.items() if k not in SCRUB}
    e.update(HOME=h, CREW_LOCAL=os.path.join(h, "crew-local"))
    e.update(kw)
    return e


def run(tool, args, env, stdin=""):
    """`seamux <tool>` with args, in env."""
    argv = crew_impl.argv(tool)
    return subprocess.run(argv + list(args), input=stdin, capture_output=True, text=True,
                          env=crew_impl.env(env), timeout=60)


def both(tool, args, make_env, stdin="", norm=None):
    """One run in a fresh HOME from make_env -> (result, None). Named for the
    parity runs it replaced; same() holds the result to its golden."""
    return run(tool, args, make_env("impl"), stdin), None




def as_text(r):
    return r.stdout + "\n-- exit %d\n" % r.returncode


def same(name, eq, r, gold=None):
    """Hold r to its golden; a case without one is checked where it runs."""
    if gold:
        ok, want = golden.expect("core/" + gold, as_text(r), {T: "<T>"})
        check(name + " — matches its golden", ok, want[-300:])


def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


# ---------------------------------------------------------------- cachefacts
print("cachefacts")
T0 = time.time() - 1100      # the last break lands ~90 s ago: fresh for --stop


def asst(dt, read, creation, model="m1", version="v1", rid=None, **kw):
    rec = {"type": "assistant", "timestamp": iso(T0 + dt), "version": version,
           "message": {"model": model, "usage": {"cache_read_input_tokens": read,
                                                 "cache_creation_input_tokens": creation}}}
    if rid:
        rec["requestId"] = rid
    rec.update(kw)
    return rec


TX = os.path.join(T, "projects", "-p", "s1.jsonl")
os.makedirs(os.path.dirname(TX))
with open(TX, "w") as fh:
    fh.write("half a line cut by a tail\n")
    for rec in (
        {"type": "user", "message": {"content": "go"}},
        asst(0, 0, 30000, rid="r1"),
        asst(1, 0, 30000, rid="r1"),                       # a retry: same requestId
        asst(10, 30000, 500, rid="r2"),
        asst(20, 1000, 25000, model="m2", rid="r3"),       # model-switch
        {"type": "summary", "isCompactSummary": True},
        asst(30, 100, 5000, model="m2", rid="r4"),         # compaction
        asst(40, 5100, 30000, model="m2", rid="r5"),
        asst(1000, 1000, 30000, model="m2", rid="r6"),     # ttl-gap (> 300 s)
        asst(1005, 10, 10, model="m2", isSidechain=True),  # a subagent: skipped
        asst(1010, 500, 31000, model="m2", version="v2", rid="r7"),  # upgrade
    ):
        fh.write(json.dumps(rec) + "\n")

no_gen = lambda s: "\n".join(l for l in s.splitlines() if '"generatedAt"' not in l)  # noqa: E731
r, eq = both("cachefacts", [TX, "s1"], lambda t: env_for(home(t), CREW_BILLING="usage"), norm=no_gen)
f = json.loads(r.stdout or "{}")
check("every break cause is named, in order",
      [b["cause"] for b in f.get("breaks", [])] == ["model-switch", "compaction", "ttl-gap", "upgrade"],
      r.stdout[-600:] + r.stderr[-300:])
check("the TTL is derived from billing", f.get("ttl") == 300 and f.get("ttlSource") == "billing:usage")
check("the clock runs from the last request", abs(f.get("staleAt", 0) - (T0 + 1010 + 300)) < 0.01
      and f.get("contextTokens") == 31500)
same("cachefacts <transcript> <sid>", eq, r)

r, eq = both("cachefacts", [TX], lambda t: env_for(home(t), CLAUDE_CODE_PROMPT_CACHE_TTL="1h"), norm=no_gen)
f = json.loads(r.stdout or "{}")
check("an explicit TTL wins over billing", f.get("ttl") == 3600
      and f.get("ttlSource") == "CLAUDE_CODE_PROMPT_CACHE_TTL")
check("…which moves the gap that counts as ttl-gap",
      [b["cause"] for b in f.get("breaks", [])] == ["model-switch", "compaction", "unknown", "upgrade"])
same("cachefacts with a 1h TTL", eq, r)

h = home("stop")
e = env_for(h, CREW_BILLING="usage")
r1 = run("cachefacts", ["--stop", TX, "s2", "lbl"], e)
r2 = run("cachefacts", ["--stop", TX, "s2", "lbl"], e)
msg = json.loads(r1.stdout or "{}").get("systemMessage", "")
check("--stop says so on a fresh break", msg == "~31k tokens re-cached last turn [lbl]: Claude Code was updated",
      r1.stdout + r1.stderr)
check("…writes the facts file", os.path.isfile(os.path.join(h, ".cache", "cmux-crew", "cache-facts", "s2.json")))
check("…and is quiet the second time", r2.stdout == "" and r2.returncode == 0, r2.stdout)
CT = os.path.join(T, "compacted.jsonl")
with open(CT, "w") as fh:
    for rec in (asst(0, 0, 90000, rid="c1"), {"type": "summary", "isCompactSummary": True}, asst(9, 100, 30000, rid="c2")):
        fh.write(json.dumps(rec) + "\n")
r = run("cachefacts", ["--stop", CT, "s3", "lbl"], e)
f = json.load(open(os.path.join(h, ".cache", "cmux-crew", "cache-facts", "s3.json")))
check("a compaction is counted and not announced", r.stdout == "" and f["breaks"][-1]["cause"] == "compaction", r.stdout)


# The notice before the cache goes cold. A 4 s lifetime warns for its last 2.
def sleeper(sid, context, later):
    d, tx = os.path.join(h, ".cache", "cmux-crew"), os.path.join(T, sid + ".jsonl")
    now = time.time()
    open(tx, "w").write(json.dumps(asst(0, 0, context)) + "\n")
    json.dump({"ttl": 4, "lastRequestAt": now - 1, "staleAt": now + 3, "generatedAt": now, "contextTokens": context},
              open(os.path.join(d, "cache-facts", sid + ".json"), "w"))
    p = subprocess.Popen(crew_impl.argv("cachefacts") + ["--sleep", sid, tx, sid], env=crew_impl.env(e))
    later["timestamp"] = iso(now + 0.2)
    with open(tx, "a") as fh:
        fh.write(json.dumps(later) + "\n")
    p.wait(20)
    notes = [json.load(open(os.path.join(d, n))) for n in os.listdir(d) if n.startswith("note-")]
    return [n for n in notes if n["title"] == sid]


got = sleeper("big", 240_000, {"type": "system", "subtype": "turn_duration"})
check("an idle big session hears before the cache goes cold, whatever Claude Code appends after the turn",
      len(got) == 1 and got[0]["kind"] == "stale" and got[0]["body"].startswith("cache cold in 1m: ")
      and "240k tokens" in got[0]["body"], got)
check("a session that took another prompt does not", not sleeper("busy", 240_000, {"type": "user"}))
check("a small one does not", not sleeper("small", 90_000, {"type": "system"}))

r, eq = both("cachefacts", ["--scan", os.path.join(T, "projects")], lambda t: env_for(home(t), CREW_BILLING="usage"))
check("--scan tallies the corpus", r.stdout.startswith("1 transcripts, 4 breaks, 0.1M tokens re-cached"), r.stdout)
same("--scan", eq, r)

# ---------------------------------------------------------------- families
print("families")
board = {"rows": [{"id": "a", "kind": "attend", "urgency": 0.5},
                  {"id": "p", "kind": "done", "family": "f", "famrole": "parent"},
                  {"id": "c", "kind": "attend", "urgency": 3, "family": "f", "famrole": "child"},
                  {"id": "x", "kind": "running", "family": "g", "famrole": "child"}],
         "quiet": [{"id": "c2", "kind": "quiet", "family": "f", "famrole": "child"},
                   {"id": "q", "kind": "quiet"}]}
r, eq = both("families", [], lambda t: env_for(home(t)), stdin=json.dumps(board))
d = json.loads(r.stdout or "{}")
check("a family moves as one unit, parent first, at its most urgent member's place",
      [x["id"] for x in d.get("rows", [])] == ["p", "c", "c2", "a", "x"], r.stdout)
check("a family without its parent row is labelled", d["rows"][4].get("famlabel") == "g" if d.get("rows") else False)
same("families", eq, r, gold="families.txt")
flat = {"rows": [{"id": "a", "kind": "done"}], "quiet": []}
r, eq = both("families", [], lambda t: env_for(home(t)), stdin=json.dumps(flat))
check("no family on the board: the same rows back", json.loads(r.stdout or "{}") == flat)
same("families with no family", eq, r, gold="families-flat.txt")

# ---------------------------------------------------------------- pricing
print("pricing")


def pricing_env(t, override=True, bad=False):
    h = home(t)
    local = os.path.join(h, "crew-local")
    os.makedirs(local)
    if override:
        body = "{ not json" if bad else json.dumps({"defaults": {"pricingOverrides": {
            "claude-test-9-9": {"inputCostPerToken": 3e-06, "outputCostPerToken": 1.5e-05,
                                "source": "published", "colour": "blue"},
            "claude-gap-1": {"inputCostPerToken": 1e-06}}}})
        open(os.path.join(local, "ccusage-pricing.json"), "w").write(body)
    cache = os.path.join(h, "xdg", "ccusage", "http-cache")
    os.makedirs(cache)
    with open(os.path.join(cache, "raw.githubusercontent.com-BerriAI-litellm-main-model_prices_x.cache"), "w") as fh:
        fh.write('"etag"\n' + json.dumps({"anthropic/claude-test-9-9": {
            "input_cost_per_token": 3e-06, "output_cost_per_token": 1.2e-05}}))
    claude = os.path.join(h, "claude")
    os.makedirs(claude)
    json.dump({"defaults": {"pricingOverrides": {"claude-test-9-9": {"cacheReadInputTokenCost": 3e-07}}},
               "other": 1}, open(os.path.join(claude, "ccusage.json"), "w"))
    return env_for(h, CREW_LOCAL=local, XDG_CACHE_HOME=os.path.join(h, "xdg"), CLAUDE_CONFIG_DIR=claude)


r, eq = both("pricing", ["--doctor"], lambda t: pricing_env(t))
lines = r.stdout.splitlines()
check("--doctor names the dropped field, the overrides and each comparison",
      any("colour is not a ccusage price field" in l for l in lines)
      and "ok\tccusage pricing overrides: claude-gap-1, claude-test-9-9" in lines
      and any("outputCostPerToken 1.5e-05 (upstream 1.2e-05)" in l for l in lines)
      and any(l.startswith("warn\tclaude-gap-1: upstream has no entry") for l in lines), r.stdout)
same("--doctor", eq, r)
r = run("pricing", ["--doctor"], pricing_env("bad", bad=True))
check("an unreadable local file is a bad line, not a crash",
      r.returncode == 0 and "bad\tcrew-local ccusage-pricing.json is unreadable (" in r.stdout, r.stdout + r.stderr)

ea = pricing_env("args")
r = run("pricing", ["--args"], ea)
a = json.loads(r.stdout or "[]")
check("--args names a generated config", a[:1] == ["--config"] and os.path.isfile(a[1] if len(a) > 1 else ""), r.stdout)
if len(a) > 1:
    # The file's name hashes the overrides, so a config already on disk
    # keeps its name: the golden holds both the name and the bytes.
    ok, want = golden.expect("core/pricing-args.txt", r.stdout + "-- config\n" + open(a[1]).read(),
                             {ea["HOME"]: "<HOME>", T: "<T>"})
    check("--args — names the config and writes it as its golden does", ok, want[-300:])
cfg = json.load(open(a[1])) if len(a) > 1 else {}
check("…crew's fields over the user's, which survive underneath",
      cfg.get("other") == 1 and cfg["defaults"]["pricingOverrides"]["claude-test-9-9"] ==
      {"cacheReadInputTokenCost": 3e-07, "inputCostPerToken": 3e-06, "outputCostPerToken": 1.5e-05}, json.dumps(cfg))

sf, lf = os.path.join(T, "shipped.json"), os.path.join(T, "local.json")
json.dump({"defaults": {"pricingOverrides": {"m1": {"inputCostPerToken": 1}, "m2": {"inputCostPerToken": 2}}}},
          open(sf, "w"))
json.dump({"defaults": {"pricingOverrides": {"m2": {"outputCostPerToken": 0.5, "x": "y"}}}}, open(lf, "w"))
r, eq = both("pricing", ["--merge", sf, lf], lambda t: env_for(home(t)))
check("--merge: a local entry replaces the shipped one wholesale",
      json.loads(r.stdout or "{}") == {"m1": {"inputCostPerToken": 1}, "m2": {"outputCostPerToken": 0.5}}, r.stdout)
same("--merge", eq, r, gold="pricing-merge.txt")
of, uf = os.path.join(T, "ov.json"), os.path.join(T, "up.json")
json.dump({"m": {"inputCostPerToken": 3e-06, "fastMultiplier": 2}, "n": {"inputCostPerToken": 1e-06}}, open(of, "w"))
json.dump({"m": {"input_cost_per_token": 3e-06}}, open(uf, "w"))
r, eq = both("pricing", ["--compare", of, uf], lambda t: env_for(home(t)))
check("--compare lists each model's verdict", len(json.loads(r.stdout or "[]")) == 2, r.stdout)
same("--compare", eq, r, gold="pricing-compare.txt")
r, eq = both("pricing", ["--compare", of, "-"], lambda t: env_for(home(t)))
same("--compare with no upstream", eq, r, gold="pricing-compare-no-upstream.txt")

# ---------------------------------------------------------------- costs
print("costs")
fx = os.path.join(T, "fx.json")
json.dump({"today": "2026-10-21", "projects": {
    "-w-a": [{"date": "2026-10-21", "totalCost": 0.1}, {"date": "2026-10-20", "totalCost": 0.2},
             {"date": "2026-10-19", "totalCost": "bad"},
             {"date": "2026-10-21", "totalCost": 1e-07,
              "modelBreakdowns": [{"modelName": "x-1", "missingPricing": True}]}],
    "-w-b": [{"date": "2026-10-18", "totalCost": 3}]}}, open(fx, "w"))
r, eq = both("costs", ["--attribute", fx, "/w/a", "/w/b"], lambda t: env_for(home(t)))
d = json.loads(r.stdout or "{}")
check("--attribute sums floats as Python does and names unpriced models",
      d.get("/w/a", {}).get("unpricedToday") == ["x-1"] and d.get("/w/b", {}).get("today") == 0.0, r.stdout)
same("--attribute (0.1 + 0.2, 1e-07)", eq, r, gold="costs-attribute.txt")
# Real ccusage costs carry 16-17 significant digits, which a float parser
# that is not round-trip exact reads one ulp off (seeded, so a failure repeats).
import random  # noqa: E402
rng = random.Random(7)
long_rows = [{"date": "2026-10-21", "totalCost": rng.uniform(0, 40)} for _ in range(400)]
fx2 = os.path.join(T, "fx2.json")
json.dump({"today": "2026-10-21", "projects": {"-w-a": long_rows}}, open(fx2, "w"))
r, eq = both("costs", ["--attribute", fx2, "/w/a"], lambda t: env_for(home(t)))
check("--attribute over 400 17-digit costs", '"week"' in r.stdout, r.stdout[:200])
same("--attribute with 17-digit floats", eq, r, gold="costs-attribute-17.txt")
# families echoes every row, so each float is parsed and printed once.
echo = {"rows": [{"id": str(i), "kind": "done", "family": "f", "urgency": x["totalCost"]}
                 for i, x in enumerate(long_rows)], "quiet": []}
r, eq = both("families", [], lambda t: env_for(home(t)), stdin=json.dumps(echo))
same("families echoing 400 17-digit floats", eq, r, gold="families-echo-17.txt")

# ---------------------------------------------------------------- workspaces CLI
# On the app's tmux (tmux_fixture): the registry is the list. A registry the
# backend cannot read is a backend that does not answer.
print("workspaces CLI (on tmux)")
import tmux_fixture  # noqa: E402  (beside this probe)
TX = tmux_fixture.Machine(os.path.join(T, "tmux"))
TX.workspace("W-1", "one·", "/a", description="d")
integ = os.path.join(T, "integ.json")
json.dump({"sweep": {"dormant_days": "7"}}, open(integ, "w"))
mk = lambda t: env_for(home(t), CREW_INTEGRATIONS=integ, **TX.env())  # noqa: E731
r, eq = both("workspaces", ["list-json"], mk)
row = (json.loads(r.stdout or "{}").get("workspaces") or [{}])[0]
check("list-json gives the registry's workspaces in workspace list --json's field names",
      r.returncode == 0 and row.get("id") == "W-1" and row.get("title") == "one·"
      and row.get("current_directory") == "/a" and row.get("description") == "d", r.stdout + r.stderr)
same("list-json", eq, r)
r, eq = both("workspaces", ["dormant-days"], mk)
check("dormant-days reads integrations.json", r.stdout.strip() == "7")
same("dormant-days", eq, r)
DEAD = os.path.join(T, "dead-state")
os.makedirs(os.path.join(DEAD, "seamux"))
open(os.path.join(DEAD, "seamux", "workspaces.json"), "w").write("{ not a registry")
r = run("workspaces", ["list-json"], env_for(home("dead"), **dict(TX.env(), XDG_STATE_HOME=DEAD)))
check("list-json exits 1 when the registry cannot be read", r.returncode == 1 and r.stdout == "",
      repr((r.returncode, r.stdout, r.stderr)))
TX.close()

print(f"\ncore probe: {sum(results)} passed, {len(results) - sum(results)} failed")
sys.exit(0 if all(results) else 1)
