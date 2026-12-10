#!/usr/bin/env python3
"""A stand-in for `claude -p` with stream-json both ways, for chat-relay's tests.

It answers initialize, and each user message by its text:

  SLOW    streams "tick N" deltas every 50 ms until interrupted (or 200 ticks)
  PERM    asks permission to run Bash, then finishes when answered
  ASK     asks one AskUserQuestion, then replies "picked: <answer>"
  DIE     exits with code 3 at once
  other   replies "echo: <text>" in two deltas and finishes

An interrupt ends the running turn as error_during_execution, withdrawing a
waiting permission request first. Every line it prints is the shape claude
2.1.337 prints (see the recorded fixtures beside this file).
"""
import json
import sys
import threading
import time

out_lock = threading.Lock()
state = {"turn": None, "interrupted": threading.Event(), "answers": {}, "got": {}, "n": 0}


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
    if text == "SLOW":
        emit({"type": "stream_event", "event": {"type": "message_start", "message": {"id": mid}}, "parent_tool_use_id": None})
        emit({"type": "stream_event", "event": {"type": "content_block_start", "index": 0, "content_block": {"type": "text"}}, "parent_tool_use_id": None})
        for i in range(200):
            if state["interrupted"].wait(0.05):
                emit({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}, "parent_tool_use_id": None})
                result(False, "aborted_streaming")
                return
            emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": f"tick {i} "}}, "parent_tool_use_id": None})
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
    message(mid, ["echo: ", text])
    result()


def main():
    for line in sys.stdin:
        try:
            m = json.loads(line)
        except ValueError:
            continue
        t = m.get("type")
        if t == "control_request":
            sub = m["request"]["subtype"]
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
            text = m["message"]["content"]
            if text == "DIE":
                sys.exit(3)
            th = threading.Thread(target=turn, args=(text,), daemon=True)
            state["turn"] = th
            th.start()
    if state["turn"]:
        state["turn"].join(5)


if __name__ == "__main__":
    main()
