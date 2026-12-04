#!/usr/bin/env python3
"""family_sync_probe — a deep-plan family through seamux crew-sync (which colours
through crew-color), on the seamux app's tmux backend (tmux_fixture). No app,
no network, no real plans, colors or registry.

The family comes from deep-plan/tools/family-fixture.sh: a parent checkout and
two worktrees (api, ui), each with a plan. Four workspaces in the backend's
registry sit on them plus a bystander repo. crew-sync writes each one's
description there; a colour lives in crew-color's registry (cmux's sidebar
colour has no tmux side), so the colours from before are seeded in it and
read back with crew-color peek. What is asserted:

  - the first sync tags each member family:/famrole:, keeps the parent's
    color, gives each child a shade of it, and leaves the bystander alone;
  - Peacock follows where it already colors a worktree (api), and only there;
  - a crew-feed ask (feed:*) on the bystander survives the sync;
  - the bystander's sandbox, registered under a path with a space, is found;
  - a second sync sets no color (it is idempotent);
  - after the parent closes, the next sync gives each child its color from
    before (api its teal, ui none) and drops the tokens;
  - two overlapping syncs send one banner (a note file) for one PR transition
    (the run lock);
  - the machine's deep-plan engine pointer is not moved to this checkout.

    python3 crew/tools/family_sync_probe.py      exit 0 when all hold
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crew_impl  # noqa: E402  (beside this probe)
import tmux_fixture  # noqa: E402  (beside this probe)

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
SYNC = crew_impl.argv("crew-sync")
PEEK = crew_impl.argv("crew-color") + ["peek"]
results = []


def check(name, cond, extra=""):
    results.append(cond)
    print(f"  {'ok  ' if cond else 'FAIL'} {name}" + (f"\n       {extra}" if extra and not cond else ""))


# The fixture runs this checkout's engine, and every run refreshes the
# machine-wide engine pointer to the copy that ran unless DEEP_PLAN_ENGINE_FILE
# says otherwise. Run from a worktree, that repointed the machine's deep-plan
# at it. The fixture keeps its pointer in its own dir; this holds it to that.
# What is checked is the leak's own mark, the pointer newly naming this
# checkout's engine: another session may rewrite the pointer to its own copy
# meanwhile, and that is not this run's doing.
POINTER = os.path.join(os.path.expanduser("~"), ".claude", "deep-plan", "engine.json")
ENGINE = os.path.realpath(os.path.join(REPO, "deep-plan"))


def pointer_root():
    try:
        with open(POINTER) as fh:
            root = json.load(fh).get("root") or ""
    except (OSError, ValueError, AttributeError):
        return None
    return os.path.realpath(root) if root else None


root_before = pointer_root()

with tempfile.TemporaryDirectory(prefix="family-sync-") as t:
    t = os.path.realpath(t)
    # The fixture prints the shell it used; let bash evaluate it and hand back
    # the environment, rather than parsing shell here.
    fixture = os.path.join(REPO, "deep-plan", "tools", "family-fixture.sh")
    fx = subprocess.run(["bash", "-c", 'eval "$(bash "$0" "$1")" && env -0', fixture, os.path.join(t, "fx")],
                        capture_output=True, text=True)
    if fx.returncode:
        sys.exit("fixture failed:\n" + fx.stderr)
    env = dict(kv.split("=", 1) for kv in fx.stdout.split("\0") if "=" in kv)
    P, A, U = env["FIX_PARENT"], env["FIX_API"], env["FIX_UI"]
    # A space in the bystander's path, registered as a sandbox the way
    # crew-sandbox writes it (printf %q), so the registry has to be unquoted.
    X = os.path.join(t, "by stander")
    os.makedirs(X)
    subprocess.run(["git", "init", "-q"], cwd=X, check=True)
    reg = os.path.join(t, "cache", "cmux-crew", "sandbox", "roots")
    os.makedirs(reg)
    with open(os.path.join(reg, "bystander"), "w") as fh:
        fh.write("NAME=crew-by-stander\n" + subprocess.run(
            ["bash", "-c", 'printf "ROOT=%q\\n" "$0"', X], capture_output=True, text=True).stdout)
    os.makedirs(os.path.join(A, ".vscode"))
    json.dump({"peacock.color": "#006B6B"}, open(os.path.join(A, ".vscode", "settings.json"), "w"))

    # The app's tmux backend: its registry holds the four workspaces (what
    # crew-sync reads, and writes descriptions to), and a colour lives only in
    # crew-color's registry, so the colours from before are seeded there.
    # A throwaway HOME too: on tmux a banner is a note file under it.
    m = tmux_fixture.Machine(os.path.join(t, "tmux"))
    HOME = os.path.join(t, "home")
    os.makedirs(HOME)
    for k in ("SEAMUX_PANE_ID", "SEAMUX_WORKSPACE_ID", "TMUX", "TMUX_PANE", "CREW_CMUX",
              "CREW_CMUX_TRANSPORT", "FAKE_CMUX_DIR"):
        env.pop(k, None)
    env = {k: v for k, v in env.items() if not k.startswith("CMUX_")}
    env.update(m.env(cache=os.path.join(t, "cache")), CREW_SBX=os.path.join(t, "no-sbx"), HOME=HOME)
    REG = os.path.join(t, "cache", "cmux-crew", "colors")
    os.makedirs(REG)
    for i, (root, hexv, name) in enumerate(((P, "#1565C0", "Blue"), (A, "#006B6B", "Teal"),
                                            (X, "#7D6608", "Amber")), 1):
        with open(os.path.join(REG, hashlib.md5(root.encode()).hexdigest()), "w") as fh:
            fh.write(f"ROOT={root}\nCOLOR={hexv}\nNAME={name}\nCREATED={i}\n")
    for i, cwd in (("ws-parent", P), ("ws-api", A), ("ws-ui", U)):
        m.workspace(i, i, cwd, description="")
    # The bystander carries a pending crew-feed ask: sync must leave it alone.
    m.workspace("ws-x", "ws-x", X, description="feed:perm feedby:9999999999 feedgate:allow")

    def sync():
        subprocess.run(SYNC, env=crew_impl.env(env), capture_output=True, text=True, timeout=180)
        return {w["id"]: w for w in m.workspaces()}

    def colors():
        """crew-color's colour for each root: what the tmux side wears."""
        return {r: subprocess.run(PEEK + [r], env=crew_impl.env(env), capture_output=True,
                                  text=True, timeout=60).stdout.strip() for r in (P, A, U, X)}

    def palette():
        """The colour registry as on disk: file -> (text, mtime)."""
        return {n: (open(os.path.join(REG, n)).read(), os.stat(os.path.join(REG, n)).st_mtime_ns)
                for n in sorted(os.listdir(REG))}

    def notes(kind):
        """The note files of `kind` the app's notifier would post."""
        d = os.path.join(HOME, ".cache", "cmux-crew")
        out = []
        for n in sorted(os.listdir(d)) if os.path.isdir(d) else []:
            if n.startswith("note-"):
                try:
                    if json.load(open(os.path.join(d, n))).get("kind") == kind:
                        out.append(n)
                except (OSError, ValueError):
                    pass
        return out

    def peacock():
        return json.load(open(os.path.join(A, ".vscode", "settings.json"))).get("peacock.color", "")

    def toks(w):
        return {x for x in (w.get("description") or "").split() if x.startswith(("family:", "famrole:"))}

    w = sync()
    check("members are tagged with their family and role (in the registry)",
          toks(w["ws-parent"]) == {"family:example-auth-revamp", "famrole:parent"} and
          toks(w["ws-api"]) == {"family:example-auth-revamp", "famrole:child"} and
          toks(w["ws-ui"]) == {"family:example-auth-revamp", "famrole:child"}, json.dumps(w))
    c = colors()
    check("the parent keeps its color", c[P] == "#1565C0", str(c))
    kids = {c[A], c[U]}
    check("each child wears its own shade, not its old color",
          len(kids) == 2 and "#006B6B" not in kids and "" not in kids and "#1565C0" not in kids, str(kids))
    check("the bystander is untouched", c[X] == "#7D6608" and not toks(w["ws-x"]), str(c))
    check("crew-feed's ask survives the sync",
          {"feed:perm", "feedby:9999999999", "feedgate:allow"} <= set(w["ws-x"]["description"].split()),
          w["ws-x"]["description"])
    check("a sandbox registered under a path with a space is found",
          "sandbox:stopped" in w["ws-x"]["description"].split(), w["ws-x"]["description"])
    check("Peacock follows the shade where it already colored the worktree", peacock() == c[A], peacock())
    check("Peacock is not created where it was not", not os.path.exists(os.path.join(U, ".vscode")))
    before = (palette(), peacock())
    sync()
    check("a second sync sets no color (the colour registry and Peacock are as they were)",
          (palette(), peacock()) == before)

    subprocess.run(["node", os.path.join(REPO, "deep-plan", "deep_plan.mjs"), "close", "example-auth-revamp"],
                   env=env, capture_output=True)
    w = sync()
    c = colors()
    check("a closed family gives each child its color from before",
          c[A] == "#006B6B" and c[U] == "", str(c))
    check("…and Peacock its color from before", peacock() == "#006B6B", peacock())
    check("…and drops the family tokens", not any(toks(x) for x in w.values()), json.dumps(w))

    # Two overlapping syncs (the Stop hook and the listener's tick, say) see one
    # PR transition: one banner, not two. A slow fake gh holds both runs between
    # reading the last-notified signature and writing the new one, which is
    # exactly where they used to race. The cache is seeded stale, so gh is asked.
    gh_bin = os.path.join(t, "bin")
    os.makedirs(gh_bin)
    with open(os.path.join(gh_bin, "gh"), "w") as fh:
        fh.write('#!/bin/sh\n[ "$(pwd -P)" = "$FAKE_GH_CWD" ] || '
                 '{ echo "no pull requests found for branch" >&2; exit 1; }\nsleep 2\n'
                 "echo '" + json.dumps({
                     "number": 7, "url": "https://example.com/pr/7", "baseRefName": "main",
                     "state": "OPEN", "isDraft": False, "reviewDecision": "",
                     "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
                     "statusCheckRollup": [{"name": "build", "conclusion": "FAILURE"}],
                     "closingIssuesReferences": []}) + "'\n")
    os.chmod(os.path.join(gh_bin, "gh"), 0o755)
    with open(os.path.join(env["XDG_CACHE_HOME"], "cmux-crew",
                           "gh-" + hashlib.md5(X.encode()).hexdigest() + ".json"), "w") as fh:
        json.dump({"at": 0, "pr": 7, "notified": {"ci": "pass"}}, fh)
    genv = dict(env, PATH=gh_bin + os.pathsep + env.get("PATH", ""), FAKE_GH_CWD=X)
    seen = set(notes("pr"))
    runs = [subprocess.Popen(SYNC, env=crew_impl.env(genv), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for _ in range(2)]
    for r in runs:
        r.wait(timeout=180)
    # On tmux a banner is a note file the app's notifier posts (ADR 0087).
    banners = [n for n in notes("pr") if n not in seen]
    check("two overlapping syncs send one banner (one note file) for one PR transition, not two",
          len(banners) == 1, "\n       ".join(banners) or "no banner")
    pr = next((x.get("pr") for x in m.workspaces() if x["id"] == "ws-x"), None)
    check("…and the PR is written to the bystander's registry record for the board",
          isinstance(pr, dict) and pr.get("n") == 7 and pr.get("url") == "https://example.com/pr/7", str(pr))
    m.close()

root_after = pointer_root()
check("the machine's engine pointer is not moved to this checkout",
      root_before == ENGINE or root_after != ENGINE, f"{POINTER} now names {root_after}, before {root_before}")

bad = results.count(False)
print(f"\nfamily sync probe: {len(results) - bad} passed, {bad} failed")
sys.exit(1 if bad else 0)
