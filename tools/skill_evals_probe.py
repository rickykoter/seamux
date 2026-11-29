#!/usr/bin/env python3
"""Probe tools/skill_evals.py without calling claude: trim and compare on
fixture results shaped like `claude plugin eval --json`, and the CLI's record
and compare verbs through --result against a throwaway repo root."""
import io
import json
import os
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import skill_evals as se  # noqa: E402

FAILS = []
# Spelled in two pieces so this file never trips scrub_check's home-path rule.
HOME_PATH = "/" + "Users/someone"


def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name + (f" -- {detail}" if detail and not cond else ""))
    if not cond:
        FAILS.append(name)


def result(scores, ablation="none", partial=False, model=None, plugin=None):
    """A --json result: one case per (name, [run passes]) with two graders a run."""
    cases = []
    for name, runs in scores.items():
        arms = []
        for passes in runs:
            arms.append({"score": passes / 2, "error": None, "tracePath": "/private/tmp/e-x/out/trace.jsonl",
                         "graders": [{"name": "skill", "passed": passes >= 1},
                                     {"name": "reply", "passed": passes >= 2}]})
        mean = sum(a["score"] for a in arms) / len(arms)
        cases.append({"name": name, "dir": f"evals/{name}", "promptMarkdown": "a prompt",
                      "arms": {"with": arms}, "aggregates": {"score": mean}})
    return {"schemaVersion": 1, "claudeVersion": "2.1.294", "costUsd": 0.0123, "partial": partial,
            "suite": {"root": HOME_PATH + "/code/seamux/deep-plan", "ablation": ablation,
                      **({"modelOverride": model} if model else {}),
                      **({"plugins": [{"name": plugin}]} if plugin else {})},
            "cases": cases}


def arms_result(cases, ablation="with-without"):
    """A two-arm --json result. cases: {name: (with passes, without passes, prompt)};
    each run has a with-only 'fired' grader and a scored 'reply' grader, and
    carries cost, seconds and turns as plugin eval reports them."""
    out = []
    for name, (w, wo, prompt) in cases.items():
        def runs(passes, arm):
            return [{"score": 1.0 if p else 0.0, "error": None, "costUsd": 0.02 if arm == "with" else 0.01,
                     "durationSeconds": 10.0 + i, "turns": 3, "tracePath": "/private/tmp/e-x/" + arm,
                     "graders": [{"name": "fired", "passed": arm == "with", "withOnly": True},
                                 {"name": "reply", "passed": bool(p), "withOnly": False}]}
                    for i, p in enumerate(passes)]
        sw = sum(w) / len(w)
        swo = sum(wo) / len(wo)
        out.append({"name": name, "dir": f"evals/{name}", "promptMarkdown": prompt,
                    "arms": {"with": runs(w, "with"), "without": runs(wo, "without")},
                    "aggregates": {"score": sw, "passRate": sw, "scoreWithout": swo,
                                   "passRateWithout": swo, "delta": sw - swo}})
    return {"schemaVersion": 1, "claudeVersion": "2.1.332", "costUsd": 0.09, "durationSeconds": 61.5,
            "partial": False, "suite": {"root": HOME_PATH + "/code/seamux/chartroom", "ablation": ablation},
            "cases": out}


def run_cli(argv):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        try:
            code = se.main(argv)
        except SystemExit as e:
            code = e.code
    return code, out.getvalue() + err.getvalue()


# trim keeps numbers, drops paths and prompts
t = se.trim(result({"fires": [2, 2, 2], "quiet": [2, 1, 0]}), "deep-plan", "haiku")
blob = json.dumps(t)
check("trim drops every absolute path", HOME_PATH not in blob and "/private/" not in blob, blob)
check("trim drops prompts", "a prompt" not in blob)
check("trim keeps per-case score", t["cases"]["fires"]["score"] == 1.0 and t["cases"]["quiet"]["score"] == 0.5,
      json.dumps(t["cases"]))
check("trim counts grader passes", t["cases"]["quiet"]["graders"] == {"reply": 1, "skill": 2},
      json.dumps(t["cases"]["quiet"]))
check("trim records runs and model", t["cases"]["fires"]["runs"] == 3 and t["model"] == "haiku")

for bad, why in ((result({"a": [2]}, partial=True), "partial"), (result({"a": [2]}, ablation="with-without"), "two-arm")):
    try:
        se.trim(bad, "p", "m")
        check(f"trim refuses a {why} run", False, "accepted")
    except ValueError:
        check(f"trim refuses a {why} run", True)

base = se.trim(result({"a": [2, 2, 2], "b": [2, 2, 2], "c": [1, 1, 1]}), "p", "opus")


def cmp(scores, model="opus"):
    return se.compare(base, se.trim(result(scores), "p", model))


check("identical scores hold", cmp({"a": [2, 2, 2], "b": [2, 2, 2], "c": [1, 1, 1]}) == [])
check("one case down exactly one run holds",
      cmp({"a": [2, 2, 0], "b": [2, 2, 2], "c": [1, 1, 1]}) == [])
check("one flaky case with the rest equal holds (no overall rule)",
      cmp({"a": [2, 2, 1], "b": [2, 2, 2], "c": [1, 1, 1]}) == [])
p = cmp({"a": [2, 1, 0], "b": [2, 2, 2], "c": [1, 1, 1]})
check("a case down more than one run fails, naming it", len(p) == 1 and p[0].startswith("a:"), str(p))
# Scores are stored rounded: 2/3 -> 0.6667 and 1/3 -> 0.3333 is still one run.
thirds = se.trim(result({"a": [2, 2, 0]}), "p", "opus")
check("a one-run drop between rounded scores holds",
      se.compare(thirds, se.trim(result({"a": [2, 0, 0]}), "p", "opus")) == [],
      str(se.compare(thirds, se.trim(result({"a": [2, 0, 0]}), "p", "opus"))))
check("two runs lost from a rounded score fails",
      len(se.compare(thirds, se.trim(result({"a": [0, 0, 0]}), "p", "opus"))) == 1)
p = se.compare(base, se.trim(result({"a": [2, 2], "b": [2, 2, 2], "c": [1, 1, 1]}), "p", "opus"))
check("a run count that differs from the baseline fails", any("2 runs against a 3-run" in x for x in p), str(p))
for bad, why in ((result({"a": [2]}, model="haiku"), "a run of another model"),
                 (result({"a": [2]}, plugin="lookout"), "a run of another plugin")):
    try:
        se.trim(bad, "p", "opus")
        check(f"trim refuses {why}", False, "accepted")
    except ValueError:
        check(f"trim refuses {why}", True)
check("an improvement holds", cmp({"a": [2, 2, 2], "b": [2, 2, 2], "c": [2, 2, 2]}) == [])
p = cmp({"a": [2, 2, 2], "b": [2, 2, 2]})
check("a case missing from the run fails", any(x.startswith("c:") for x in p), str(p))
p = cmp({"a": [2, 2, 2], "b": [2, 2, 2], "c": [1, 1, 1], "d": [2, 2, 2]})
check("a case missing from the baseline fails", any(x.startswith("d:") for x in p), str(p))
p = cmp({"a": [2, 2, 2], "b": [2, 2, 2], "c": [1, 1, 1]}, model="haiku")
check("a model mismatch fails", len(p) == 1 and "haiku" in p[0], str(p))
try:
    se.trim(result({}), "p", "opus")
    check("trim refuses a run with no cases", False, "accepted")
except ValueError:
    check("trim refuses a run with no cases", True)
empty = dict(base, cases={})
p = se.compare(empty, empty)
check("an empty baseline against an empty run fails", len(p) == 1 and "no cases" in p[0], str(p))
p = se.compare(empty, base)
check("an empty baseline fails", len(p) == 1 and "baseline has no cases" in p[0], str(p))

# per-run stats: kept, ignored by compare
pr = se.trim(result({"q": [2, 1, 0]}), "p", "opus")["cases"]["q"].get("perRun", {})
check("trim keeps score mean and sample stddev per case", pr.get("score") == [0.5, 0.5], json.dumps(pr))
r = result({"q": [2, 2]})
for i, run in enumerate(r["cases"][0]["arms"]["with"]):
    run.update(costUsd=0.1 * (i + 1), durationSeconds=20.0, turns=4)
pr = se.trim(r, "p", "opus")["cases"]["q"]["perRun"]
check("trim keeps cost, seconds and turns per run",
      pr["costUsd"] == [0.15, 0.0707] and pr["seconds"] == [20.0, 0.0] and pr["turns"] == [4.0, 0.0], json.dumps(pr))
old = json.loads(json.dumps(base))
for c in old["cases"].values():
    c.pop("perRun", None)
check("a baseline from before perRun holds against a run with it",
      se.compare(old, se.trim(result({"a": [2, 2, 2], "b": [2, 2, 2], "c": [1, 1, 1]}), "p", "opus")) == [])
bare = result({"q": [2]})
for run in bare["cases"][0]["arms"]["with"]:
    del run["score"]
check("a run with no per-run fields keeps no perRun", "perRun" not in se.trim(bare, "p", "opus")["cases"]["q"])

# two arms
ar = arms_result({"fires": ([1, 1, 1], [0, 0, 0], "Use the chartroom skill. Mock it up."),
                  "quiet": ([1, 1, 1], [1, 1, 1], "What is a wireframe?")})
a = se.trim_arms(ar, "chartroom", "haiku")
blob = json.dumps(a)
check("trim_arms drops paths and prompts",
      HOME_PATH not in blob and "/private/" not in blob and "Mock it up" not in blob, blob)
f = a["cases"]["fires"]
check("trim_arms keeps both arms' run counts", f["runs"] == {"with": 3, "without": 3}, json.dumps(f))
check("trim_arms keeps per-arm grader passes and the with-only mark",
      f["graders"] == {"fired": {"with": 3, "without": 0, "withOnly": True},
                       "reply": {"with": 3, "without": 0, "withOnly": False}}, json.dumps(f["graders"]))
check("trim_arms keeps the delta and the without score", f["delta"] == 1.0 and f["scoreWithout"] == 0.0, json.dumps(f))
check("trim_arms keeps per-arm cost and seconds",
      f["perRun"]["with"]["costUsd"] == [0.02, 0.0] and f["perRun"]["without"]["seconds"] == [11.0, 1.0],
      json.dumps(f["perRun"]))
check("trim_arms marks a prompt that names the skill",
      f["namesSkill"] is True and a["cases"]["quiet"]["namesSkill"] is False)
check("trim_arms keeps the suite's cost and seconds", a["costUsd"] == 0.09 and a["durationSeconds"] == 61.5)
try:
    se.trim_arms(result({"a": [2]}), "chartroom", "haiku")
    check("trim_arms refuses a one-arm run", False, "accepted")
except ValueError as e:
    check("trim_arms refuses a one-arm run", "no without arm" in str(e), str(e))
rep = "\n".join(se.arms_report(a))
check("the arms report shows with, without and delta per case",
      "1.00±0.00" in rep and "0.00±0.00" in rep and "+1.00" in rep and "+0.00" in rep, rep)
check("the arms report footnotes a prompt that names the skill", "fires*" in rep and "* the prompt" in rep, rep)
one = arms_result({"t": ([1], [0], "x")})
for arm in one["cases"][0]["arms"].values():
    for run in arm:
        run["graders"] = [g for g in run["graders"] if g["withOnly"]]
check("the arms report marks a case with only with-only graders",
      "t~" in "\n".join(se.arms_report(se.trim_arms(one, "chartroom", "haiku"))))

# CLI: record then compare through --result, in a throwaway root
with tempfile.TemporaryDirectory() as root:
    os.makedirs(os.path.join(root, "plug", "evals"))
    good = os.path.join(root, "good.json")
    worse = os.path.join(root, "worse.json")
    with open(good, "w") as fh:
        json.dump(result({"a": [2, 2, 2], "b": [1, 1, 1]}), fh)
    with open(worse, "w") as fh:
        json.dump(result({"a": [0, 0, 2], "b": [1, 1, 1]}), fh)
    code, _ = run_cli(["compare", "plug", "--model", "opus", "--result", good, "--root", root])
    check("compare with no baseline fails", code == 1)
    code, out = run_cli(["record", "plug", "--model", "opus", "--result", good, "--root", root])
    path = os.path.join(root, "plug", "evals", "baseline", "opus.json")
    check("record writes evals/baseline/<model>.json", code == 0 and os.path.exists(path), out)
    code, out = run_cli(["compare", "plug", "--model", "opus", "--result", good, "--root", root])
    check("compare against itself holds", code == 0 and "held" in out, out)
    code, out = run_cli(["compare", "plug", "--model", "opus", "--result", worse, "--root", root])
    check("compare against a regression exits 1", code == 1 and "FELL" in out and "a:" in out, out)
    code, out = run_cli(["compare", "plug", "--model", "opus", "--model", "haiku", "--result", good, "--root", root])
    check("--result with two models is refused", code == 2, out)
    code, out = run_cli(["record", "nope", "--model", "opus", "--result", good, "--root", root])
    check("a plugin with no evals/ is refused", code == 2, out)
    nocases = os.path.join(root, "nocases.json")
    with open(nocases, "w") as fh:
        json.dump(result({}), fh)
    code, out = run_cli(["record", "plug", "--model", "opus", "--result", nocases, "--root", root])
    check("record of a run with no cases exits 1", code == 1 and "no cases" in out, out)
    check("record of a run with no cases keeps the baseline",
          json.load(open(path))["cases"].keys() == {"a", "b"})
    code, out = run_cli(["compare", "plug", "--model", "opus", "--result", nocases, "--root", root])
    check("compare of a run with no cases exits 1, not held", code == 1 and "held" not in out, out)
    nameless = os.path.join(root, "nameless.json")
    r = result({"a": [2]})
    del r["cases"][0]["name"]
    with open(nameless, "w") as fh:
        json.dump(r, fh)
    code, out = run_cli(["compare", "plug", "--model", "opus", "--result", nameless, "--root", root])
    check("a malformed result exits 1 with one line, not a traceback",
          code == 1 and "malformed result" in out and "Traceback" not in out, out)

    two = os.path.join(root, "two.json")
    with open(two, "w") as fh:
        json.dump(arms_result({"a": ([1, 1, 1], [0, 1, 0], "Use the plug skill.")}), fh)
    before = open(path).read()
    code, out = run_cli(["compare", "plug", "--model", "opus", "--result", two, "--root", root, "--arms"])
    apath = os.path.join(root, "plug", "evals", "results", "arms-opus.json")
    check("compare --arms exits 0 and writes evals/results/arms-<model>.json",
          code == 0 and os.path.exists(apath) and "held to nothing" in out, out)
    check("compare --arms leaves the baseline alone", open(path).read() == before)
    check("the arms summary on disk has no absolute path",
          HOME_PATH not in open(apath).read() and "/private/" not in open(apath).read())
    code, out = run_cli(["record", "plug", "--model", "opus", "--result", two, "--root", root, "--arms"])
    check("record --arms is refused as usage", code == 2 and "compare only" in out, out)
    code, out = run_cli(["compare", "plug", "--model", "opus", "--result", good, "--root", root, "--arms"])
    check("compare --arms on a one-arm result exits 1", code == 1 and "no without arm" in out, out)
    code, out = run_cli(["compare", "plug", "--model", "opus", "--result", two, "--root", root])
    check("a plain compare still refuses a two-arm result", code == 1 and "not --ablation none" in out, out)

print(f"\n{'all good' if not FAILS else f'{len(FAILS)} failed'}")
sys.exit(1 if FAILS else 0)
