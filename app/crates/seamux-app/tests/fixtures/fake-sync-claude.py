#!/usr/bin/env python3
"""A stand-in for the sync session's `claude -p` (stream-json both ways).

Each user message is a sync: it takes the page's url and the first JSON
array of writes from the prompt, and calls ArtifactData batch with them. Like
Claude Code 2.1.346, it asks before the process's first write and not again
once allowed, so a new process asks anew. /compact answers with an empty
result and keeps the approval. FAKE_DO changes what it does:

  other   first asks for a write to another page, then for its own
  bash    first asks to run Bash
  twice   asks again in the same turn after a no
  cancel  takes its request back, then answers
  hang    never answers
  die     exits in the middle of the turn
  error   the turn's result is an error

A PreToolUse hook in --settings runs before the call, as in Claude Code: an
exit of 2 refuses it, with no ask.

Each start, message and permission answer is a line in FAKE_LOG.
"""
import json
import os
import re
import subprocess
import sys

DO = os.environ.get("FAKE_DO", "")
TOKENS = int(os.environ.get("FAKE_TOKENS", "22000"))
state = {"allowed": False, "n": 0}


def log(kind, **kw):
    with open(os.environ["FAKE_LOG"], "a") as f:
        f.write(json.dumps({"kind": kind, "pid": os.getpid(), **kw}) + "\n")


def emit(o):
    sys.stdout.write(json.dumps(o) + "\n")
    sys.stdout.flush()


def request(tool, inp):
    state["n"] += 1
    rid = f"req-{os.getpid()}-{state['n']}"
    emit({"type": "control_request", "request_id": rid, "request": {
        "subtype": "can_use_tool", "tool_name": tool, "input": inp, "requires_user_interaction": True, "suppress_always_allow_rule": True,
        "description": "Claude wants to edit this artifact's data. Approving covers data edits this session to artifacts that aren't public or known to reach people outside your organization."}})
    return rid


def ask(tool, inp):
    request(tool, inp)
    m = json.loads(sys.stdin.readline())
    r = m["response"]["response"]
    log("answer", tool=tool, url=inp.get("url"), behavior=r["behavior"], same=r.get("updatedInput") == inp)
    return r["behavior"] == "allow"


def hooked(tool, inp):
    """Whether the settings' PreToolUse hooks let the call through."""
    hooks = json.loads(sys.argv[sys.argv.index("--settings") + 1]).get("hooks", {}).get("PreToolUse", [])
    for cmd in [h["command"] for g in hooks for h in g["hooks"]]:
        r = subprocess.run(cmd, shell=True, input=json.dumps({"tool_name": tool, "tool_input": inp}), text=True, capture_output=True)
        log("hook", code=r.returncode, said=r.stderr.strip())
        if r.returncode == 2:
            return False
    return True


def result(text, error=False):
    emit({"type": "assistant", "message": {"content": [{"type": "text", "text": text}],
          "usage": {"input_tokens": 10, "cache_read_input_tokens": TOKENS, "cache_creation_input_tokens": 0}}})
    emit({"type": "result", "subtype": "success", "is_error": error, "result": text, "permission_denials": []})


log("start", args=sys.argv[1:], guard=os.environ.get("VOYAGE_GUARD"), dir=os.environ.get("VOYAGE_DIR"), pane=os.environ.get("SEAMUX_PANE_ID"), workspace=os.environ.get("SEAMUX_WORKSPACE_ID"))
for line in iter(sys.stdin.readline, ""):
    m = json.loads(line)
    if m.get("type") != "user":
        continue
    text = m["message"]["content"]
    log("turn", text=text)
    if text == "/compact":
        emit({"type": "system", "subtype": "compact_boundary"})
        emit({"type": "result", "subtype": "success", "is_error": False, "result": "", "permission_denials": []})
        continue
    url = re.search(r"https://claude\.ai/\S+?(?=[:,]? )", text).group(0)
    writes = json.loads(re.search(r"^\[\{.*\]$", text, re.M).group(0))
    call = {"action": "batch", "url": url, "writes": writes}
    if not hooked("ArtifactData", call):
        result('{"error": "the guard refused the batch"}')
        continue
    call["__artifactConsentPin"] = {"action": "write_db"}
    if DO == "hang":
        continue
    if DO == "die":
        sys.exit(3)
    if DO == "error":
        result("out of credit", True)
        continue
    if DO == "other":
        ask("ArtifactData", {**call, "url": "https://claude.ai/artifact/other"})
    if DO == "bash":
        ask("Bash", {"command": "ls"})
    if DO == "cancel":
        rid = request("ArtifactData", call)
        emit({"type": "control_cancel_request", "request_id": rid})
        result('{"error": "withdrawn"}')
        continue
    ok = state["allowed"] or ask("ArtifactData", call) or (DO == "twice" and ask("ArtifactData", call))
    if not ok:
        result('{"error": "The batch write was not approved"}')
        continue
    state["allowed"] = True
    log("wrote", url=url, n=len(writes))
    result(json.dumps({"versions": {f"{w['collection']}/{w['doc_id']}": 1 for w in writes if w["op"] != "delete"},
                       "deleted": [f"{w['collection']}/{w['doc_id']}" for w in writes if w["op"] == "delete"], "failed": {}}))
log("eof")
