#!/usr/bin/env python3
"""A stand-in for `claude -p` with stream-json both ways, for chat-relay's tests.

It answers initialize, and each user message by its text:

  SLOW    streams "tick N" deltas every 50 ms until interrupted (or 200 ticks)
  PERM    asks permission to run Bash, then finishes when answered
  ASK     asks one AskUserQuestion, then replies "picked: <answer>"
  DIE     exits with code 3 at once
  STATUS  sets a plugin's status line: "a" three times, "b" twice, then
          clears it twice, and replies "echo: STATUS"
  FILL    asks the client to fill its composer (ui_prompt_fill), then
          replies "filled: <true|false>" with the client's answer
  other   replies "echo: <text>" in two deltas and finishes

An interrupt ends the running turn as error_during_execution, withdrawing a
waiting permission request first. A user message with priority "next" while
a turn runs is a steer: a SLOW turn takes it in ("steered: <text>"); any
other turn runs it as the next turn once it ends, as the real claude does
with a steer that came too late, printing command_lifecycle lines (queued,
started, completed) for its uuid. With FAKE_BAND set it draws a band above
the prompt for a client that attached (ui_attach, ui_render): a note with a
Dismiss button (plugin ysk, handle 7) whose ui_press empties the band and
sends ui_invalidate. Without it a ui_render answers the engine's own tree. Content may be a list of blocks (images, then text); the text
block is what it answers. With --log PATH (or FAKE_CLAUDE_LOG), each line
it reads is appended to that file, so a test can see what the relay wrote. Every line it prints is the shape claude
2.1.337 prints (see the recorded fixtures beside this file).
"""
import json
import os
import sys
import threading
import time

out_lock = threading.Lock()
state = {"band": bool(os.environ.get("FAKE_BAND")), "turn": None, "interrupted": threading.Event(), "answers": {}, "got": {}, "n": 0, "steer": [], "late": [], "slow": False}


def lifecycle(uid, st):
    emit({"type": "command_lifecycle", "command_uuid": uid, "state": st, "uuid": f"life-{ids()}", "session_id": "sess-1"})


def turns(text):
    """One turn, then each steer that came too late for it, as turns of their own."""
    turn(text)
    while state["late"]:
        uid, t = state["late"].pop(0)
        lifecycle(uid, "started")
        turn(t)
        lifecycle(uid, "completed")


def emit(obj):
    with out_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def ids():
    state["n"] += 1
    return state["n"]


def init():
    emit({"type": "system", "subtype": "init", "cwd": "/work", "session_id": "sess-1", "tools": ["Bash"],
          "mcp_servers": [], "model": "fake", "permissionMode": "default", "slash_commands": ["compact"],
          "terminal_slash_commands": ["doctor"], "claude_code_version": "2.1.337"})


def message(mid, text_parts):
    emit({"type": "stream_event", "event": {"type": "message_start", "message": {"id": mid}}, "parent_tool_use_id": None})
    emit({"type": "stream_event", "event": {"type": "content_block_start", "index": 0, "content_block": {"type": "text"}}, "parent_tool_use_id": None})
    for p in text_parts:
        emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": p}}, "parent_tool_use_id": None})
    emit({"type": "assistant", "message": {"id": mid, "content": [{"type": "text", "text": "".join(text_parts)}]}, "parent_tool_use_id": None})
    emit({"type": "stream_event", "event": {"type": "content_block_stop", "index": 0}, "parent_tool_use_id": None})
    emit({"type": "stream_event", "event": {"type": "message_stop"}, "parent_tool_use_id": None})


def result(ok=True, reason="completed"):
    emit({"type": "result", "subtype": "success" if ok else "error_during_execution", "is_error": not ok,
          "terminal_reason": reason, "duration_ms": 1, "num_turns": 1, "result": "", "total_cost_usd": 0.0,
          "usage": {"input_tokens": 1, "output_tokens": 1}})


def turn(text):
    state["interrupted"].clear()
    init()
    mid = f"msg_{ids()}"
    state["slow"] = text == "SLOW"
    if text == "SLOW":
        emit({"type": "stream_event", "event": {"type": "message_start", "message": {"id": mid}}, "parent_tool_use_id": None})
        emit({"type": "stream_event", "event": {"type": "content_block_start", "index": 0, "content_block": {"type": "text"}}, "parent_tool_use_id": None})
        for i in range(200):
            if state["interrupted"].wait(0.05):
                emit({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}, "parent_tool_use_id": None})
                result(False, "aborted_streaming")
                return
            while state["steer"]:
                emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": f"steered: {state['steer'].pop(0)} "}}, "parent_tool_use_id": None})
            emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": f"tick {i} "}}, "parent_tool_use_id": None})
        result()
        return
    if text == "AGENT":
        # chat turns: a subagent, as claude -p runs one: a background task the
        # turn waits for, listed while it runs and gone before the result.
        tid = f"toolu_{ids()}"
        task = {"task_id": "afake0000000001", "run_id": "r1", "task_type": "local_agent", "subagent_type": "general-purpose",
                "description": "Run echo from-sub", "start_time": 1}
        emit({"type": "assistant", "message": {"id": mid, "content": [{"type": "tool_use", "id": tid, "name": "Agent", "input": {"prompt": "echo from-sub"}}]}, "parent_tool_use_id": None})
        emit({"type": "system", "subtype": "background_tasks_changed", "tasks": [task], "session_id": "sess-1"})
        emit({"type": "system", "subtype": "task_started", "task_id": task["task_id"], "tool_use_id": tid, "description": task["description"], "session_id": "sess-1"})
        time.sleep(0.2)
        emit({"type": "system", "subtype": "task_notification", "task_id": task["task_id"], "tool_use_id": tid, "status": "completed", "summary": "from-sub", "session_id": "sess-1"})
        emit({"type": "system", "subtype": "background_tasks_changed", "tasks": [], "session_id": "sess-1"})
        emit({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tid, "content": "from-sub"}]}, "parent_tool_use_id": None})
        message(f"msg_{ids()}", ["It said from-sub."])
        result()
        return
    if text == "PERM":
        rid = f"req-{ids()}"
        tid = f"toolu_{ids()}"
        emit({"type": "assistant", "message": {"id": mid, "content": [{"type": "tool_use", "id": tid, "name": "Bash", "input": {"command": "touch x"}}]}, "parent_tool_use_id": None})
        ev = threading.Event()
        state["answers"][rid] = ev
        emit({"type": "control_request", "request_id": rid, "request": {"subtype": "can_use_tool", "tool_name": "Bash",
              "input": {"command": "touch x"}, "description": "touch x", "permission_suggestions": [], "tool_use_id": tid}})
        while not ev.wait(0.05):
            if state["interrupted"].is_set():
                emit({"type": "control_cancel_request", "request_id": rid})
                result(False, "aborted_tools")
                return
        emit({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tid, "content": "ok", "is_error": False}]}, "parent_tool_use_id": None})
        message(f"msg_{ids()}", ["ran ", "it"])
        result()
        return
    if text == "ASK":
        rid = f"req-{ids()}"
        tid = f"toolu_{ids()}"
        qs = [{"question": "Ship it now?", "header": "Ship", "multiSelect": False,
               "options": [{"label": "Yes", "description": "now"}, {"label": "Later", "description": "after review"}]}]
        emit({"type": "assistant", "message": {"id": mid, "content": [{"type": "tool_use", "id": tid, "name": "AskUserQuestion", "input": {"questions": qs}}]}, "parent_tool_use_id": None})
        ev = threading.Event()
        state["answers"][rid] = ev
        emit({"type": "control_request", "request_id": rid, "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion",
              "input": {"questions": qs}, "permission_suggestions": [], "tool_use_id": tid}})
        while not ev.wait(0.05):
            if state["interrupted"].is_set():
                emit({"type": "control_cancel_request", "request_id": rid})
                result(False, "aborted_tools")
                return
        got = state["got"].pop(rid, {})
        answers = got.get("updatedInput", {}).get("answers", {})
        message(f"msg_{ids()}", ["picked: ", answers.get("Ship it now?", "?")])
        result()
        return
    if text == "STATUS":
        for t in ["a", "a", "a", "b", "b", None, None]:
            emit({"type": "system", "subtype": "ui_status", "plugin": "p", "text": t, "session_id": "sess-1"})
    if text == "FILL":
        rid = f"fill-{ids()}"
        ev = threading.Event()
        state["answers"][rid] = ev
        emit({"type": "control_request", "request_id": rid, "request": {"subtype": "ui_prompt_fill", "text": "Tell me more", "mode": "append"}})
        ev.wait(5)
        got = state["got"].pop(rid, {})
        message(mid, ["filled: ", "true" if got.get("filled") else "false"])
        result()
        return
    message(mid, ["echo: ", text])
    result()


def band_tree(working):
    if not state["band"]:
        return {"type": "engine", "ref": 3}
    note = "You should know: the cache is per folder" + (" (working)" if working else "")
    return {"type": "Box", "props": {"flexDirection": "column"}, "children": [
        {"type": "Text", "props": {"bold": True}, "children": [note]},
        {"type": "Button", "props": {"key": "dismiss", "label": "Dismiss", "hotkey": "0", "role": "dismiss"}, "press": {"plugin": "ysk", "handle": 7}},
    ]}


def text_of(content):
    if isinstance(content, str):
        return content
    return " ".join(b.get("text", "") for b in content if b.get("type") == "text")


def main():
    log = os.environ.get("FAKE_CLAUDE_LOG")
    if "--log" in sys.argv[1:-1]:
        log = sys.argv[sys.argv.index("--log") + 1]
    for line in sys.stdin:
        if log:
            with open(log, "a") as f:
                f.write(line if line.endswith("\n") else line + "\n")
        try:
            m = json.loads(line)
        except ValueError:
            continue
        t = m.get("type")
        if t == "control_request":
            sub = m["request"]["subtype"]
            req = m["request"]
            # Remote Control: a link and a connected bridge; the name REFUSE
            # is refused. A permission mode "nope" is refused too.
            if (sub == "remote_control" and req.get("name") == "REFUSE") or (sub == "set_permission_mode" and req.get("mode") == "nope") \
                    or (sub == "remote_control" and not req.get("enabled") and os.environ.get("FAKE_REMOTE_STAYS")):
                emit({"type": "control_response", "response": {"subtype": "error", "request_id": m["request_id"], "error": "not for this account"}})
                continue
            if sub == "ui_render":
                working = bool(req.get("props", {}).get("isWorking"))
                emit({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"],
                      "response": {"tree": band_tree(working), "props": req.get("props", {}), "hooked": True}}})
                continue
            if sub == "ui_press":
                handled = req.get("plugin") == "ysk" and req.get("handle") == 7
                emit({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {"handled": handled}}})
                if handled:
                    state["band"] = False
                    emit({"type": "system", "subtype": "ui_invalidate", "session_id": "sess-1"})
                continue
            if sub == "remote_control" and req.get("enabled"):
                emit({"type": "system", "subtype": "bridge_state", "state": "ready", "session_id": "sess-1"})
                emit({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"],
                      "response": {"session_url": "https://claude.ai/code/session_fake"}}})
                emit({"type": "system", "subtype": "bridge_state", "state": "connected", "session_id": "sess-1"})
                continue
            emit({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"],
                  "response": {"commands": [{"name": "compact"}]} if sub == "initialize" else {}}})
            if sub == "interrupt":
                state["interrupted"].set()
        elif t == "control_response":
            state["got"][m["response"]["request_id"]] = m["response"].get("response", {})
            ev = state["answers"].pop(m["response"]["request_id"], None)
            if ev:
                ev.set()
        elif t == "user":
            text = text_of(m["message"]["content"])
            if m.get("priority") == "next" and state["turn"] and state["turn"].is_alive():
                uid = m.get("uuid", "")
                lifecycle(uid, "queued")
                if text.startswith("LOST"):
                    # A steer claude says it queued, then never runs.
                    continue
                if state["slow"]:
                    lifecycle(uid, "started")
                    state["steer"].append(text)
                else:
                    state["late"].append((uid, text))
                continue
            if text == "DIE":
                sys.exit(3)
            th = threading.Thread(target=turns, args=(text,), daemon=True)
            state["turn"] = th
            th.start()
    if state["turn"]:
        state["turn"].join(5)


if __name__ == "__main__":
    main()
