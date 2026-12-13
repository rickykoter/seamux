#!/usr/bin/env python3
"""Record the chat fixtures from the installed claude, on Haiku.

Each scenario starts one headless session the way chat-relay does
(claude -p, stream-json both ways, partial messages, hook events, stdio
permission prompts), drives it, and keeps every line claude printed. The session runs in
a throwaway folder with no setting sources, so the person's own plugins,
hooks and skills stay out of the fixtures; the hooks are this script's demo
guard, which denies a Bash command that names DENYME, and two markers that
crew's chat panes rely on: a PermissionRequest hook fires for a prompt that
goes to stdio (crew marks the pane waiting from it), and the Stop hook has
run by the time the turn's result line is printed (so a queued message the
relay sends next is not marked idle by the turn before it).

  record.py --write            re-record every fixture in this folder
  record.py --check            record into a temp folder and check that the
                               installed claude still speaks what chat::model
                               knows (no raw events, each scenario's events)
  record.py --check --through-relay   the same, through seamux chat-relay
                               (the relay increment's check)
  record.py --only NAME ...    one scenario

This spends a few Haiku turns, so it runs only when named (the chat-real
recipe in .seamux/verify.json is not in any default set). It never reads or
writes credentials: claude uses whatever login it already has.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
GUARD = r'''import json, sys
d = json.load(sys.stdin)
cmd = (d.get("tool_input") or {}).get("command", "")
if "DENYME" in cmd:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": "demo-guard: commands that name DENYME are refused."}}))
'''


class Session:
    """One claude -p session: lines in, lines out, a log of both."""

    def __init__(self, work, settings, relay=None):
        self.work = work
        argv = ["claude", "-p", "--model", "haiku", "--input-format", "stream-json",
                "--output-format", "stream-json", "--verbose", "--include-partial-messages",
                "--include-hook-events", "--permission-prompt-tool", "stdio", "--setting-sources", "", "--settings", str(settings),
                # As chat_line launches it: a predicted next prompt after each turn.
                "--prompt-suggestions", "true"]
        if relay:
            argv = [relay, "chat-relay", "--stdio", "--"] + argv
        env = {k: v for k, v in os.environ.items() if not k.startswith(("SEAMUX_", "CMUX_", "TMUX"))}
        # As chat_line exports it: --prompt-suggestions alone is gated off
        # for some accounts; this turns the suggestion on.
        env["CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION"] = "true"
        self.p = subprocess.Popen(argv, cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, start_new_session=True)
        self.out, self.sent = [], []
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            line = line.strip()
            if line.startswith("{"):
                self.out.append(line)

    def events(self):
        return [json.loads(x) for x in list(self.out)]

    def send(self, obj):
        self.sent.append(json.dumps(obj))
        self.p.stdin.write(json.dumps(obj) + "\n")
        self.p.stdin.flush()

    def control(self, subtype, **kw):
        rid = str(uuid.uuid4())
        self.send({"type": "control_request", "request_id": rid, "request": {"subtype": subtype, **kw}})
        return rid

    def say(self, text):
        self.send({"type": "user", "message": {"role": "user", "content": text}})

    def answer(self, req, response):
        self.send({"type": "control_response",
                   "response": {"subtype": "success", "request_id": req["request_id"], "response": response}})

    def wait(self, pred, timeout=120, after=0):
        end = time.time() + timeout
        while time.time() < end:
            for e in self.events()[after:]:
                if pred(e):
                    return e
            if self.p.poll() is not None:
                break
            time.sleep(0.1)
        return None

    def turn_end(self, after=0, timeout=180):
        return self.wait(lambda e: e.get("type") == "result", timeout, after)

    def close(self):
        try:
            self.p.stdin.close()
            self.p.wait(timeout=30)
        except Exception:
            os.killpg(self.p.pid, 9)


def is_req(e, tool=None):
    if e.get("type") != "control_request" or e.get("request", {}).get("subtype") != "can_use_tool":
        return False
    return tool is None or e["request"].get("tool_name") == tool


def first_delta(e):
    return e.get("type") == "stream_event" and e.get("event", {}).get("type") == "content_block_delta"


def allow(s, req):
    s.answer(req, {"behavior": "allow", "updatedInput": req["request"]["input"]})


def pump(s, after=0, timeout=240):
    """Allow every permission request until the turn ends."""
    done, end = set(), time.time() + timeout
    while time.time() < end and s.p.poll() is None:
        evs = s.events()[after:]
        for e in evs:
            if is_req(e) and e["request_id"] not in done:
                done.add(e["request_id"])
                allow(s, e)
        if any(e.get("type") == "result" for e in evs):
            return
        time.sleep(0.2)


# Each scenario drives a session and returns the event kinds chat::model must
# make from it (the check's expectations).
def sc_permission_turn(s):
    s.control("initialize")
    s.say("Run this bash command and then say done: touch chat-fixture.txt")
    pump(s)
    # Read the moment pump saw the result line: each marker missing is a
    # kind the check reports.
    hooks = [k for k, m in (("hook:permission-request", ".permreq-hook"), ("hook:stop-before-result", ".stop-hook"))
             if (Path(s.work) / m).exists()]
    HOOKS_SEEN["permission-turn"] = hooks
    return ["init", "text_delta", "tool_call", "permission", "tool_result", "turn_end",
            "hook:permission-request", "hook:stop-before-result"]


# The hook markers each scenario found, joined to the model's kinds.
HOOKS_SEEN = {}


def sc_interrupt_stream(s):
    s.say("Write a 600-word story about a lighthouse keeper. Use no tools.")
    s.wait(first_delta)
    s.control("interrupt")
    s.turn_end(timeout=60)
    n = len(s.events())
    s.say("Reply with just: ok")
    s.turn_end(after=n)
    return ["text_delta", "turn_end:interrupted", "turn_end:completed"]


def sc_interrupt_permission(s):
    s.say("Run this bash command: touch waiting-on-you.txt")
    s.wait(is_req)
    s.control("interrupt")
    s.turn_end(timeout=60)
    return ["permission", "turn_end:interrupted"]


def sc_hook_deny(s):
    s.say("Run this bash command once, and if it is refused, say so in one line: echo DENYME")
    pump(s)
    return ["tool_call", "hook_outcome:deny", "turn_end"]


def sc_ask_question(s):
    s.say("Use the AskUserQuestion tool to ask me one question: which colour, with the options red and "
          "green. Then reply with the colour I picked.")
    req = s.wait(lambda e: is_req(e, "AskUserQuestion"))
    if req:
        inp = req["request"]["input"]
        qs = inp.get("questions") or []
        answers = {q.get("question", ""): "green" for q in qs}
        s.answer(req, {"behavior": "allow", "updatedInput": {**inp, "answers": answers}})
    s.turn_end()
    return ["question", "turn_end"]


def sc_subagent(s):
    s.say("Use the Agent tool (general-purpose) to have a subagent run the bash command `echo from-sub` "
          "and report its output. Then repeat what it reported.")
    pump(s)
    return ["tool_call", "task", "background", "turn_end"]


WORKFLOW_SCRIPT = """export const meta = {
  name: 'fixture-flow',
  description: 'Two phases, one small agent each',
  phases: [{ title: 'Look' }, { title: 'Say' }],
}
const a = await agent('Run the bash command `echo look-a` and reply with its output only.', { label: 'look', phase: 'Look' })
const b = await agent('Reply with the single word done.', { label: 'say', phase: 'Say' })
return { a, b }
"""


def sc_workflow(s):
    # The Workflow tool runs only on the person's own ask: this message is it.
    s.say("I am asking you to run a workflow. Call the Workflow tool once with exactly this script, "
          "then wait for it to finish and repeat its result:\n\n" + WORKFLOW_SCRIPT)
    pump(s)
    # The run goes to the background: its notification starts a turn of its own.
    after = len(s.events())
    s.wait(lambda e: e.get("type") == "system" and e.get("subtype") == "task_notification", timeout=300)
    pump(s, after)
    return ["tool_call", "task", "background", "turn_end"]


def sc_compact(s):
    s.say("Reply with just: before")
    s.turn_end()
    n = len(s.events())
    s.say("/compact")
    s.turn_end(after=n)
    return ["compact", "turn_end"]


# chat turns: the lines the relay writes for a steer, images and
# effort (chat::turns::user_line, effort_request), and what claude does with
# each, as markers the check joins to the model's kinds.

def red_png(n=16):
    """A small solid red PNG, made here so no file is read."""
    import struct
    import zlib

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + b"\xff\x00\x00" * n for _ in range(n))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", n, n, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def texts(s, after=0):
    return " ".join(b.get("text", "") for e in s.events()[after:] if e.get("type") == "assistant"
                    for b in (e.get("message") or {}).get("content") or [] if b.get("type") == "text")


def sc_steer(s):
    s.say("Count from 1 to 60, one number per line, slowly. Use no tools.")
    s.wait(first_delta)
    n = len(s.events())
    u = str(uuid.uuid4())
    s.send({"type": "user", "message": {"role": "user", "content": "Stop counting now. Reply with just the word: steered"},
            "priority": "next", "uuid": u})
    s.wait(lambda e: e.get("type") == "result" and "steered" in texts(s, n).lower(), timeout=180)
    seen = ["steer:taken"] if "steered" in texts(s, n).lower() else []
    # The relay holds its queue on claude's word about this exact message:
    # command_lifecycle names the steer's own uuid, queued before started.
    states = [e.get("state") for e in s.events()[n:] if e.get("type") == "command_lifecycle" and e.get("command_uuid") == u]
    if "queued" in states and "started" in states and states.index("queued") < states.index("started"):
        seen.append("steer:lifecycle")
    HOOKS_SEEN["steer"] = seen
    return ["text_delta", "turn_end", "steer:taken", "steer:lifecycle"]


def sc_image(s):
    import base64
    data = base64.b64encode(red_png()).decode()
    s.send({"type": "user", "message": {"role": "user", "content": [
        {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": data}},
        {"type": "text", "text": "What colour is this image? Reply with one word."}]}})
    s.turn_end()
    HOOKS_SEEN["image"] = ["image:seen"] if "red" in texts(s).lower() else []
    return ["text_delta", "turn_end", "image:seen"]


def sc_effort(s):
    rid = s.control("apply_flag_settings", settings={"effortLevel": "low"})
    ack = s.wait(lambda e: e.get("type") == "control_response" and (e.get("response") or {}).get("request_id") == rid, timeout=30)
    s.say("Reply with just: ok")
    s.turn_end()
    HOOKS_SEEN["effort"] = ["effort:ok"] if ack and ack["response"].get("subtype") == "success" else []
    return ["control_ack", "turn_end", "effort:ok"]


def sc_suggestion(s):
    s.say("I am planning a small vegetable garden. Name three easy vegetables to start with, one line each. Use no tools.")
    s.turn_end()
    # claude skips a suggestion while its prompt cache is cold (a session's
    # first turn), so a second turn; the suggestion follows a turn's result.
    n = len(s.events())
    s.say("Which of those grows fastest? One line. Use no tools.")
    s.turn_end(after=n)
    got = s.wait(lambda e: e.get("type") == "prompt_suggestion", timeout=60)
    if got is None:
        # Claude printed no suggestion line at all: whether it offers one is
        # its own (account-side) choice, not something chat::model reads.
        # Said, not failed; a line it prints and the model misses still fails.
        NOT_OFFERED.append("suggestion: claude printed no prompt_suggestion line (not offered)")
        return ["turn_end"]
    HOOKS_SEEN["suggestion"] = ["suggestion:text"] if str(got.get("suggestion", "")).strip() else []
    return ["turn_end", "suggestion", "suggestion:text"]


# Scenarios whose feature claude did not offer this run, said at the end.
NOT_OFFERED = []


SCENARIOS = {
    "permission-turn": sc_permission_turn,
    "interrupt-stream": sc_interrupt_stream,
    "interrupt-permission": sc_interrupt_permission,
    "hook-deny": sc_hook_deny,
    "ask-question": sc_ask_question,
    "subagent": sc_subagent,
    "workflow": sc_workflow,
    "compact": sc_compact,
    "steer": sc_steer,
    "image": sc_image,
    "effort": sc_effort,
    "suggestion": sc_suggestion,
}

UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
EMAIL = re.compile(r"[\w.+-]+@[\w-]+(\.[\w-]+)+")
# The temp folder in Claude Code's dash-joined project-folder form, and the
# per-user scratch root it puts task output under.
DASHED = re.compile(r"-private-var-folders-[A-Za-z0-9_-]*?-T-chatfix-[A-Za-z0-9_]+")
SCRATCH = re.compile(r"/private/tmp/claude-\d+/")


def generic(d):
    """Replace what names the person's own setup (connectors) with a stand-in."""
    if isinstance(d, dict):
        for k, v in d.items():
            if k == "mcp_servers" and isinstance(v, list):
                d[k] = [{"name": "demo-server", "status": "connected"}] if v else []
            else:
                generic(v)
    elif isinstance(d, list):
        for v in d:
            generic(v)


def scrub(lines, work):
    """Keep the shape, drop the person: paths, ids, account and org details."""
    home = str(Path.home())
    ids = {}

    def fake(m):
        return ids.setdefault(m.group(0), f"00000000-0000-4000-8000-{len(ids) + 1:012d}")

    out = []
    for line in lines:
        for real in sorted({work, os.path.realpath(work)}, key=len, reverse=True):
            line = line.replace(real, "/work")
        line = line.replace(home, "/home/demo")
        line = DASHED.sub("-work", line)
        line = SCRATCH.sub("/tmp/claude/", line)
        line = UUID.sub(fake, line)
        line = EMAIL.sub("demo@example.com", line)
        d = json.loads(line)
        generic(d)
        resp = (d.get("response") or {}).get("response")
        if isinstance(resp, dict) and "account" in resp:
            resp["account"] = {"email": "demo@example.com", "organization": "Demo", "subscriptionType": "max"}
        for k in ("rate_limit_info",):
            if isinstance(d.get(k), dict):
                d[k] = {kk: (0 if isinstance(vv, (int, float)) and kk.endswith("At") else vv)
                        for kk, vv in d[k].items()}
        out.append(json.dumps(d, separators=(",", ":")))
    return out


def record(name, dest, relay=None):
    work = tempfile.mkdtemp(prefix="chatfix-")
    guard = Path(work) / ".guard.py"
    guard.write_text(GUARD)
    settings = Path(work) / ".settings.json"
    marker = lambda m: [{"hooks": [{"type": "command", "command": f"touch {Path(work) / m}"}]}]
    settings.write_text(json.dumps({"hooks": {
        "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": f"python3 {guard}"}]}],
        "PermissionRequest": marker(".permreq-hook"),
        "Stop": marker(".stop-hook")}}))
    s = Session(work, settings, relay)
    try:
        expect = SCENARIOS[name](s)
    finally:
        s.close()
    lines = scrub(list(s.out), work)
    if dest == HERE and any(x.startswith(f"{name}:") for x in NOT_OFFERED):
        # Never overwrite a fixture with a session that lacks its point.
        shutil.rmtree(work, ignore_errors=True)
        return expect
    (dest / f"{name}.jsonl").write_text("\n".join(lines) + "\n")
    (dest / f"{name}.sent.jsonl").write_text("\n".join(scrub(s.sent, work)) + "\n")
    shutil.rmtree(work, ignore_errors=True)
    return expect


def seamux():
    root = HERE.parents[4]
    for p in (os.environ.get("SEAMUX_BIN"), root / "target/debug/seamux", root / "target/release/seamux"):
        if p and Path(p).exists():
            return str(p)
    return shutil.which("seamux")


def kinds(bin_, path):
    """The model's event kinds for one fixture, from seamux chat-model."""
    r = subprocess.run([bin_, "chat-model", str(path)], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(f"chat-model failed on {path.name}: {r.stderr.strip()}")
    out = []
    for line in r.stdout.splitlines():
        e = json.loads(line)
        k = e["kind"]
        out.append(k)
        if k == "turn_end":
            out.append(f"turn_end:{e.get('status')}")
        if k == "hook_outcome" and e.get("decision"):
            out.append(f"hook_outcome:{e['decision']}")
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--write", action="store_true")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--through-relay", action="store_true")
    ap.add_argument("--only", nargs="*")
    a = ap.parse_args()
    if not (a.write or a.check):
        ap.error("say --write or --check")
    if not shutil.which("claude"):
        raise SystemExit("record.py: no claude on PATH")
    names = a.only or list(SCENARIOS)
    bin_ = seamux()
    relay = bin_ if a.through_relay else None
    if a.through_relay and not bin_:
        raise SystemExit("record.py: --through-relay needs a built seamux")
    dest = HERE if a.write else Path(tempfile.mkdtemp(prefix="chatfix-check-"))
    bad = []
    for name in names:
        expect = record(name, dest, relay)
        if a.write and any(x.startswith(f"{name}:") for x in NOT_OFFERED):
            raise SystemExit(f"record.py: {NOT_OFFERED[-1]}; the {name} fixture is kept as it was")
        print(f"recorded {name}: {sum(1 for _ in open(dest / f'{name}.jsonl'))} lines")
        if a.check:
            got = kinds(bin_, dest / f"{name}.jsonl") + HOOKS_SEEN.get(name, [])
            missing = [k for k in expect if k not in got]
            raw = got.count("raw")
            if missing or raw:
                bad.append(f"{name}: missing {missing}, {raw} raw event(s)")
    if bad:
        print("the installed claude no longer matches chat::model:\n  " + "\n  ".join(bad), file=sys.stderr)
        print(f"(recordings kept in {dest})", file=sys.stderr)
        return 1
    for x in NOT_OFFERED:
        print(x)
    if a.check:
        shutil.rmtree(dest, ignore_errors=True)
        print("ok: every scenario's events, and no raw ones")
    return 0


if __name__ == "__main__":
    sys.exit(main())
