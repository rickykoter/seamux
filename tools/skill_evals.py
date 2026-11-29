#!/usr/bin/env python3
"""Hold a skill to its recorded eval scores.

`claude plugin eval` scores a plugin's suite, but a score on its own says
nothing about whether an edit to the skill made it better or worse. This keeps
one committed baseline per plugin and model, and refuses a run in which any
case lost more than one run's worth of score against it.

    record  <plugin> --model M [--model M ...]   run the suite, write the baseline
    compare <plugin> --model M [--model M ...]   run the suite, hold it to the baseline
    compare <plugin> --model M ... --arms        run with and without the skill, report

Both take --result FILE to trim or compare a `--json` result that already
exists instead of running the suite (one model per call then).

compare --arms is the one way to see what a skill adds over plain Claude. It
runs `--ablation with-without`, prints each case's score with and without the
skill (mean +/- stddev over its runs), the delta, and each arm's cost and time
per run, and writes that summary to <plugin>/evals/results/arms-<model>.json
(git-ignored) for `audit` to read. It holds nothing and exits 0 unless the run
failed: a two-arm score is not comparable to a one-arm baseline (below), and
it costs about twice a compare. record refuses --arms.

    audit   <plugin>                             name the cases that measure nothing

audit runs no model. It reads the case files, every committed baseline and
any arms summary, and prints one line per finding: only-trigger (every grader
is tool_used), no-quiet-case, flaky (a grader that passed some runs of a
model's baseline), never-passes (failed every run on every model),
measures-nothing (passed every run in both arms) and skill-hurts (passed more
often without the skill). The last two need an arms summary. It always exits
0: it is for a person reading a suite, not a gate.

Why the shape is what it is:

- Record and compare both run with `--ablation none`. Under the default
  two-arm run a `tool_used: Skill` grader is excluded from the score, and
  under one arm it is not, so the two modes give different numbers for the
  same transcript. A baseline is only comparable to a run in its own mode, and
  one arm is half the cost.
- The bar is per case: a case may fall by at most one run's worth of score
  (1/runs -- 1/3 at the default three runs), and only against a baseline with
  the same number of runs, since that is what makes 'one run' mean anything. There is deliberately no overall rule -- any single
  dropped case also drops the overall score, so an overall floor would cancel
  the one-run tolerance it sits beside.
- The baseline is trimmed to per-case numbers. The raw result carries
  absolute paths (scrub_check refuses those in tracked files), the prompts and
  the grader configs, none of which a comparison needs, and all of which would
  make a re-baseline's diff unreadable.
- Each case also keeps `perRun`: mean and stddev of score, cost, seconds and
  turns over its runs. compare ignores it, so it adds fields without a schema
  bump, and a baseline recorded before it holds as it is.

Exit: 0 held (or recorded), 1 a case fell, a case is missing from one side or
the run failed, 2 bad usage.
"""
import argparse
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile

SCHEMA = 1
PER_RUN = (("score", "score"), ("costUsd", "costUsd"), ("durationSeconds", "seconds"), ("turns", "turns"))
# A prompt that tells the model to use the skill skews the without arm: there
# the model is told to use a skill that is not loaded.
NAMES_SKILL = re.compile(r"\buse the [\w:-]+ skill\b", re.I)
# Scores are stored rounded to 4 places, so a one-run drop between two
# rounded scores can read up to 1e-4 past 1/runs; the slack absorbs that and
# nothing more (the next step down is a whole run).
EPS = 1e-3
DEFAULT_CAP_USD = 40.0


def repo_root():
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.dirname(here)


def baseline_path(root, plugin, model):
    return os.path.join(root, plugin, "evals", "baseline", f"{model}.json")


def per_run(runs):
    """{field: [mean, stddev]} over the runs that report it; stddev is the
    sample one, 0 for a single run. A field no run reports is left out."""
    out = {}
    for src, key in PER_RUN:
        vals = [float(r[src]) for r in runs if isinstance(r.get(src), (int, float))]
        if vals:
            sd = statistics.stdev(vals) if len(vals) > 1 else 0.0
            out[key] = [round(statistics.fmean(vals), 4), round(sd, 4)]
    return out


def check_suite(result, plugin, model, ablation):
    if result.get("partial"):
        raise ValueError("the run is partial (cost ceiling or a rejected credential); nothing to record")
    suite = result.get("suite", {})
    if suite.get("ablation") != ablation:
        if ablation == "none":
            raise ValueError("the run was not --ablation none; its scores are not comparable to a one-arm baseline")
        raise ValueError(f"the run was --ablation {suite.get('ablation')}, not {ablation}; it has no without arm")
    ran = suite.get("modelOverride")
    if ran and ran != model:
        raise ValueError(f"the run is {ran}, not {model}; it would land in the wrong baseline")
    names = [p.get("name") for p in suite.get("plugins", []) if p.get("name")]
    if names and plugin not in names:
        raise ValueError(f"the run evaluated {', '.join(names)}, not {plugin}")


def trim(result, plugin, model):
    """The comparable part of a `claude plugin eval --json` result."""
    check_suite(result, plugin, model, "none")
    cases = {}
    for c in result.get("cases", []):
        runs = c.get("arms", {}).get("with", [])
        graders = {}
        for r in runs:
            for g in r.get("graders", []):
                graders.setdefault(g["name"], 0)
                if g.get("passed"):
                    graders[g["name"]] += 1
        errors = sum(1 for r in runs if r.get("error"))
        cases[c["name"]] = {
            "runs": len(runs),
            "score": round(float(c.get("aggregates", {}).get("score", 0.0)), 4),
            "graders": dict(sorted(graders.items())),
            "errors": errors,
        }
        stats = per_run(runs)
        if stats:
            cases[c["name"]]["perRun"] = stats
    if not cases:
        raise ValueError("the run has no cases; nothing was evaluated")
    return {
        "schema": SCHEMA,
        "plugin": plugin,
        "model": model,
        "claudeVersion": result.get("claudeVersion"),
        "costUsd": round(float(result.get("costUsd") or 0.0), 4),
        "cases": dict(sorted(cases.items())),
    }


def compare(baseline, current):
    """Every way `current` fails to hold `baseline`, as one line each."""
    out = []
    if baseline.get("schema") != SCHEMA:
        out.append(f"baseline schema {baseline.get('schema')} is not {SCHEMA}; re-record it")
        return out
    if baseline.get("model") != current.get("model"):
        out.append(f"baseline is for {baseline.get('model')}, the run is {current.get('model')}")
        return out
    b, c = baseline["cases"], current["cases"]
    if not b or not c:
        out.append(f"the {'baseline' if not b else 'run'} has no cases; nothing to hold")
        return out
    for name in sorted(set(b) - set(c)):
        out.append(f"{name}: in the baseline, not in the run")
    for name in sorted(set(c) - set(b)):
        out.append(f"{name}: in the run, not in the baseline -- record it before comparing")
    for name in sorted(set(b) & set(c)):
        runs, now_runs = b[name]["runs"], c[name]["runs"]
        if runs != now_runs or not runs:
            out.append(f"{name}: {now_runs} runs against a {runs}-run baseline -- compare like with like, or re-record")
            continue
        was, now = b[name]["score"], c[name]["score"]
        if now < was - 1 / runs - EPS:
            out.append(f"{name}: {was:.2f} -> {now:.2f} ({now - was:+.2f}), more than one run lost")
    return out


def summary(baseline, current):
    lines = []
    for name in sorted(set(baseline["cases"]) | set(current["cases"])):
        was = baseline["cases"].get(name, {}).get("score")
        now = current["cases"].get(name, {}).get("score")
        fmt = lambda v: "  -  " if v is None else f"{v:.2f}"
        lines.append(f"  {name:<40} {fmt(was)} -> {fmt(now)}")
    return lines


def arm_graders(runs):
    """{grader: passes} over one arm's runs, and the names marked with-only."""
    counts, with_only = {}, set()
    for r in runs:
        for g in r.get("graders", []):
            counts.setdefault(g["name"], 0)
            if g.get("passed"):
                counts[g["name"]] += 1
            if g.get("withOnly"):
                with_only.add(g["name"])
    return counts, with_only


def trim_arms(result, plugin, model):
    """The two-arm summary of a `--ablation with-without` result: per case,
    each arm's runs, per-run stats and grader passes, and the delta. Like
    trim(), it keeps no path and no prompt."""
    check_suite(result, plugin, model, "with-without")
    cases = {}
    for c in result.get("cases", []):
        arms = c.get("arms", {})
        with_runs, without_runs = arms.get("with", []), arms.get("without") or []
        w, w_only = arm_graders(with_runs)
        wo, wo_only = arm_graders(without_runs)
        agg = c.get("aggregates", {})
        graders = {}
        for name in sorted(set(w) | set(wo)):
            graders[name] = {"with": w.get(name, 0), "without": wo.get(name, 0),
                             "withOnly": name in (w_only | wo_only)}
        entry = {
            "runs": {"with": len(with_runs), "without": len(without_runs)},
            "score": round(float(agg.get("score", 0.0)), 4),
            "graders": graders,
            "perRun": {"with": per_run(with_runs), "without": per_run(without_runs)},
            "namesSkill": bool(NAMES_SKILL.search(c.get("promptMarkdown") or "")),
        }
        for src, key in (("scoreWithout", "scoreWithout"), ("delta", "delta")):
            if isinstance(agg.get(src), (int, float)):
                entry[key] = round(float(agg[src]), 4)
        cases[c["name"]] = entry
    if not cases:
        raise ValueError("the run has no cases; nothing was evaluated")
    return {
        "schema": SCHEMA,
        "kind": "arms",
        "plugin": plugin,
        "model": model,
        "claudeVersion": result.get("claudeVersion"),
        "costUsd": round(float(result.get("costUsd") or 0.0), 4),
        "durationSeconds": round(float(result.get("durationSeconds") or 0.0), 1),
        "cases": dict(sorted(cases.items())),
    }


def arms_path(root, plugin, model):
    return os.path.join(root, plugin, "evals", "results", f"arms-{model}.json")


def arms_report(arms):
    """Lines for the --arms table: with and without as mean +/- sd, the delta,
    and each arm's cost and seconds per run."""
    def ms(stats, key, fmt):
        v = stats.get(key)
        return "-" if not v else fmt.format(*v)

    lines = [f"  {'case':<36} {'with':>11} {'without':>11} {'delta':>6}   {'$/run with|without':>19}"
             f"   {'s/run with|without':>18}"]
    notes = set()
    for name, c in arms["cases"].items():
        pw, pwo = c["perRun"]["with"], c["perRun"]["without"]
        delta = c.get("delta")
        mark = ""
        if c["graders"] and all(g["withOnly"] for g in c["graders"].values()):
            mark += "~"
            notes.add("~ every grader is with-only, so two arms score nothing here (see the fired column in record)")
        if c["namesSkill"]:
            mark += "*"
            notes.add("* the prompt tells the model to use the skill, which the without arm does not have")
        cost = f"{ms(pw, 'costUsd', '{:.3f}')}|{ms(pwo, 'costUsd', '{:.3f}')}"
        secs = f"{ms(pw, 'seconds', '{:.0f}')}|{ms(pwo, 'seconds', '{:.0f}')}"
        lines.append(f"  {(name + mark):<36} {ms(pw, 'score', '{:.2f}±{:.2f}'):>11} "
                     f"{ms(pwo, 'score', '{:.2f}±{:.2f}'):>11} "
                     f"{'-' if delta is None else f'{delta:+.2f}':>6}   {cost:>19}   {secs:>18}")
    deltas = [c["delta"] for c in arms["cases"].values() if c.get("delta") is not None]
    if deltas:
        lines.append(f"  mean delta over {len(deltas)} case(s): {statistics.fmean(deltas):+.2f}")
    lines += [f"  {n}" for n in sorted(notes)]
    return lines


def grader_fields(path):
    """The flat `key: value` lines of a grader's frontmatter."""
    out = {}
    with open(path, encoding="utf-8") as fh:
        lines = fh.read().split("\n")
    if not lines or lines[0].strip() != "---":
        return out
    for line in lines[1:]:
        if line.strip() == "---":
            break
        m = re.match(r"^([A-Za-z_]\w*):\s*(.*)$", line)
        if m:
            out[m.group(1)] = m.group(2).strip().strip("'\"")
    return out


def suite_cases(root, plugin):
    """{case: {"graders": {name: fields}, "namesSkill": bool}} for every case
    directory (one holding prompt.md) under <plugin>/evals."""
    evals = os.path.join(root, plugin, "evals")
    cases = {}
    for name in sorted(os.listdir(evals)):
        prompt = os.path.join(evals, name, "prompt.md")
        if not os.path.isfile(prompt):
            continue
        gdir = os.path.join(evals, name, "graders")
        graders = {}
        if os.path.isdir(gdir):
            for g in sorted(os.listdir(gdir)):
                if g.endswith(".md"):
                    graders[g[:-3]] = grader_fields(os.path.join(gdir, g))
        with open(prompt, encoding="utf-8") as fh:
            cases[name] = {"graders": graders, "namesSkill": bool(NAMES_SKILL.search(fh.read()))}
    return cases


def stays_quiet(fields):
    """A grader that requires the Skill tool to stay unused (a quiet-on case)."""
    return fields.get("type") == "tool_used" and fields.get("tool") == "Skill" and fields.get("max") == "0"


def read_json_dir(path, prefix=""):
    """{model: parsed json} for <path>/<prefix><model>.json; unreadable files are skipped."""
    out = {}
    if not os.path.isdir(path):
        return out
    for f in sorted(os.listdir(path)):
        if f.startswith(prefix) and f.endswith(".json"):
            try:
                with open(os.path.join(path, f)) as fh:
                    out[f[len(prefix):-5]] = json.load(fh)
            except (OSError, json.JSONDecodeError):
                continue
    return out


def audit(root, plugin):
    """Lines naming every eval case or grader that can't tell a good skill from
    a bad one, from the case files, the committed baselines and any arms
    summary. Runs no model; the caller prints the lines and exits 0."""
    cases = suite_cases(root, plugin)
    evals = os.path.join(root, plugin, "evals")
    baselines = read_json_dir(os.path.join(evals, "baseline"))
    arms = {m: a for m, a in read_json_dir(os.path.join(evals, "results"), "arms-").items()
            if a.get("kind") == "arms"}
    out = []

    def say(case, grader, flag, detail):
        where = case if grader is None else f"{case}/{grader}"
        out.append(f"  {where}: {flag}: {detail}")

    if not any(stays_quiet(f) for c in cases.values() for f in c["graders"].values()):
        say("(suite)", None, "no-quiet-case", "no grader requires the skill to stay unused, "
            "so nothing checks that it stays quiet off-topic")
    for case, c in cases.items():
        types = {f.get("type") for f in c["graders"].values()}
        if not c["graders"]:
            say(case, None, "no-graders", "the case has no graders/*.md")
        elif types == {"tool_used"} and not all(stays_quiet(f) for f in c["graders"].values()):
            # A quiet-on case's outcome is that the skill stayed unused, so tool_used is its outcome grader.
            say(case, None, "only-trigger", "every grader is tool_used; no grader checks what the reply says")
        for g in c["graders"]:
            counts = {m: (b["cases"][case]["graders"].get(g), b["cases"][case]["runs"])
                      for m, b in baselines.items() if case in b.get("cases", {})}
            for m, (passes, runs) in counts.items():
                if passes is not None and 0 < passes < runs:
                    say(case, g, "flaky", f"{m} passed {passes} of {runs} runs in its baseline")
            seen = [(p, r) for p, r in counts.values() if p is not None]
            if seen and all(p == 0 for p, _ in seen):
                say(case, g, "never-passes", f"failed every run in every baseline ({', '.join(sorted(counts))})")
            for m, a in arms.items():
                ac = a.get("cases", {}).get(case)
                if not ac or g not in ac.get("graders", {}):
                    continue
                ag, runs = ac["graders"][g], ac["runs"]
                if not runs.get("without") or ag.get("withOnly") or stays_quiet(c["graders"][g]):
                    continue  # the without arm can't fire the skill, so these pass or fail there by construction
                skew = " (the prompt names the skill, which the without arm lacks)" if c["namesSkill"] else ""
                if ag["with"] == runs["with"] and ag["without"] == runs["without"]:
                    say(case, g, "measures-nothing",
                        f"{m} passed every run with the skill and every run without it{skew}")
                elif ag["without"] / runs["without"] > ag["with"] / max(runs["with"], 1):
                    say(case, g, "skill-hurts", f"{m} passed {ag['without']}/{runs['without']} without the skill, "
                        f"{ag['with']}/{runs['with']} with it{skew}")
    head = (f"{plugin}: audit, {len(out)} finding(s), no model run "
            f"(baselines: {', '.join(sorted(baselines)) or 'none'}; arms: {', '.join(sorted(arms)) or 'none'})")
    lines = [head] + out
    if not arms:
        lines.append(f"  measures-nothing and skill-hurts need a two-arm run: "
                     f"python3 tools/skill_evals.py compare {plugin} --model <m> --arms")
    return lines


def run_suite(root, plugin, model, cap, runs, concurrency, ablation="none"):
    """Run the suite once for one model; the raw `--json` result."""
    with tempfile.TemporaryDirectory(prefix="skill-evals-") as tmp:
        out = os.path.join(tmp, "result.json")
        cmd = ["claude", "plugin", "eval", os.path.join(root, plugin),
               "--model", model, "--ablation", ablation, "--no-publish", "--trust-plugin",
               "--threshold", "0", "--max-cost-usd", str(cap), "-j", str(concurrency),
               "--json", out]
        if runs:
            cmd += ["--runs", str(runs)]
        print(f"$ {' '.join(cmd)}", file=sys.stderr)
        proc = subprocess.run(cmd, cwd=root)
        if not os.path.exists(out):
            raise RuntimeError(f"claude plugin eval exited {proc.returncode} without a result")
        with open(out) as fh:
            result = json.load(fh)
        if proc.returncode not in (0, 1):
            raise RuntimeError(f"claude plugin eval exited {proc.returncode} (partial or interrupted)")
        return result


def load_result(args, root, model):
    if args.result:
        with open(args.result) as fh:
            return json.load(fh)
    return run_suite(root, args.plugin, model, args.max_cost_usd, args.runs, args.concurrency,
                     "with-without" if args.arms else "none")


def run_arms(args, model):
    """compare --arms for one model: report and write the summary; True on failure."""
    try:
        arms = trim_arms(load_result(args, args.root, model), args.plugin, model)
    except (ValueError, RuntimeError, OSError, json.JSONDecodeError) as e:
        print(f"{args.plugin} {model}: {e}", file=sys.stderr)
        return True
    except (KeyError, TypeError) as e:
        print(f"{args.plugin} {model}: malformed result ({type(e).__name__}: {e})", file=sys.stderr)
        return True
    path = arms_path(args.root, args.plugin, model)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        json.dump(arms, fh, indent=2)
        fh.write("\n")
    print(f"{args.plugin} {model}: arms, held to nothing (${arms['costUsd']:.2f}, "
          f"{arms['durationSeconds']:.0f}s) -> {os.path.relpath(path, args.root)}")
    print("\n".join(arms_report(arms)))
    return False


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("verb", choices=["record", "compare", "audit"])
    ap.add_argument("plugin", help="plugin directory under the repo root, e.g. deep-plan")
    ap.add_argument("--model", action="append", help="record and compare: required, repeatable")
    ap.add_argument("--result", help="trim or compare this --json result instead of running")
    ap.add_argument("--root", default=repo_root(), help="repo root (default: this checkout)")
    ap.add_argument("--max-cost-usd", type=float, default=DEFAULT_CAP_USD, help="per model")
    ap.add_argument("--runs", type=int, help="override every case's runs")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--arms", action="store_true",
                    help="compare only: run with and without the skill and report; holds nothing")
    args = ap.parse_args(argv)
    if args.verb == "audit":
        if args.model or args.result or args.arms:
            ap.error("audit reads the committed files and runs nothing; it takes no --model, --result or --arms")
        if not os.path.isdir(os.path.join(args.root, args.plugin, "evals")):
            ap.error(f"{args.plugin}/evals does not exist under {args.root}")
        print("\n".join(audit(args.root, args.plugin)))
        return 0
    if not args.model:
        ap.error(f"{args.verb} needs at least one --model")
    if args.result and len(args.model) != 1:
        ap.error("--result holds one model's run; pass exactly one --model")
    if args.arms and args.verb != "compare":
        ap.error("--arms goes with compare only: a two-arm run is reported, never recorded")
    if not os.path.isdir(os.path.join(args.root, args.plugin, "evals")):
        ap.error(f"{args.plugin}/evals does not exist under {args.root}")

    failed = False
    if args.arms:
        for model in args.model:
            failed = run_arms(args, model) or failed
        return 1 if failed else 0
    for model in args.model:
        try:
            current = trim(load_result(args, args.root, model), args.plugin, model)
        except (ValueError, RuntimeError, OSError, json.JSONDecodeError) as e:
            print(f"{args.plugin} {model}: {e}", file=sys.stderr)
            failed = True
            continue
        except (KeyError, TypeError) as e:
            print(f"{args.plugin} {model}: malformed result ({type(e).__name__}: {e})", file=sys.stderr)
            failed = True
            continue
        path = baseline_path(args.root, args.plugin, model)
        if args.verb == "record":
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as fh:
                json.dump(current, fh, indent=2)
                fh.write("\n")
            print(f"{args.plugin} {model}: recorded {len(current['cases'])} cases "
                  f"(${current['costUsd']:.2f}) -> {os.path.relpath(path, args.root)}")
            for name, c in current["cases"].items():
                pr = c.get("perRun", {})
                cost = f", ${pr['costUsd'][0]:.3f}/run" if "costUsd" in pr else ""
                secs = f", {pr['seconds'][0]:.0f}s/run" if "seconds" in pr else ""
                print(f"  {name:<40} {c['score']:.2f}  ({c['runs']} runs, {c['errors']} errors{cost}{secs})")
            continue
        try:
            with open(path) as fh:
                baseline = json.load(fh)
        except OSError:
            print(f"{args.plugin} {model}: no baseline at {os.path.relpath(path, args.root)}; record one first",
                  file=sys.stderr)
            failed = True
            continue
        problems = compare(baseline, current)
        verdict = "FELL" if problems else "held"
        print(f"{args.plugin} {model}: {verdict} (${current['costUsd']:.2f})")
        print("\n".join(summary(baseline, current)))
        for p in problems:
            print(f"  x {p}")
        failed = failed or bool(problems)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
