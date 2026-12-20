#!/usr/bin/env python3
"""A stand-in for `agy acp` (JSON-RPC 2.0 over stdio), for chat-relay's ACP tests."""
import json
import sys
import threading
import time

SESSION_ID = "acp-test-session-1"
mode = "default"
model = "gemini-4-neon"
effort = "high"
cancel_flag = threading.Event()
perm_wait = {}
perm_lock = threading.Lock()
out_lock = threading.Lock()

def send(obj):
    with out_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

def config_options():
    return [
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": model,
            "options": [
                {"value": "gemini-4-neon", "name": "Gemini Neon"},
                {"value": "gemini-4-hydrogen", "name": "Gemini Hydrogen"},
            ],
        },
        {
            "id": "thought_level",
            "name": "Thinking Level",
            "category": "thought_level",
            "type": "select",
            "currentValue": effort,
            "options": [
                {"value": "low", "name": "Low"},
                {"value": "medium", "name": "Medium"},
                {"value": "high", "name": "High"},
                {"value": "xhigh", "name": "Extra"},
            ],
        },
        {
            "id": "mode",
            "name": "Mode",
            "category": "mode",
            "type": "select",
            "currentValue": mode,
            "options": [
                {"value": "default", "name": "Default"},
                {"value": "accept-edits", "name": "Accept edits"},
                {"value": "auto", "name": "Auto"},
                {"value": "plan", "name": "Plan"},
            ],
        },
    ]

def run_prompt(rpc_id, prompt):
    cancel_flag.clear()
    text = " ".join(p.get("text", "") for p in prompt if p.get("type") == "text")

    if "need-permission" in text:
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": SESSION_ID,
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call_1",
                    "name": "run_command",
                    "args": {"CommandLine": "echo ok"},
                    "status": "pending",
                    "title": "echo ok",
                },
            },
        })
        ev = threading.Event()
        box = {}
        with perm_lock:
            perm_wait["perm-1"] = (ev, box)
        send({
            "jsonrpc": "2.0",
            "id": "perm-1",
            "method": "session/request_permission",
            "params": {
                "sessionId": SESSION_ID,
                "toolCall": {
                    "toolCallId": "call_1",
                    "name": "run_command",
                    "args": {"CommandLine": "echo ok"},
                    "title": "echo ok",
                },
                "options": [
                    {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
                    {"optionId": "deny", "name": "Deny", "kind": "reject_once"},
                ],
            },
        })
        ev.wait(timeout=10)
        picked = box.get("optionId", "deny")
        status = "completed" if picked == "allow" else "failed"
        out = "ok\n" if picked == "allow" else "denied"
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": SESSION_ID,
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_1",
                    "name": "run_command",
                    "status": status,
                    "rawOutput": {"output": out},
                },
            },
        })
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": SESSION_ID,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "step-1",
                    "content": {"type": "text", "text": f"perm={picked}"},
                },
            },
        })
        send({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {"stopReason": "end_turn", "usage": {"inputTokens": 50, "outputTokens": 10}},
        })
        return

    if "slow-cancel" in text:
        for i in range(40):
            if cancel_flag.is_set():
                send({"jsonrpc": "2.0", "id": rpc_id, "result": {"stopReason": "cancelled"}})
                return
            time.sleep(0.05)
        send({"jsonrpc": "2.0", "id": rpc_id, "result": {"stopReason": "end_turn"}})
        return

    send({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION_ID,
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": "step-1",
                "content": {"type": "text", "text": f"echo:{text}"},
            },
        },
    })
    send({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": SESSION_ID,
            "update": {"sessionUpdate": "usage_update", "used": 1200, "size": 1048576},
        },
    })
    send({
        "jsonrpc": "2.0",
        "id": rpc_id,
        "result": {"stopReason": "end_turn", "usage": {"inputTokens": 100, "outputTokens": 20}},
    })

def main():
    global mode, model, effort
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        # Response to our server-initiated permission request
        if "id" in msg and "method" not in msg:
            rid = str(msg["id"])
            with perm_lock:
                entry = perm_wait.pop(rid, None)
            if entry:
                ev, box = entry
                box["optionId"] = msg.get("result", {}).get("outcome", {}).get("optionId", "deny")
                ev.set()
            continue

        method = msg.get("method")
        rpc_id = msg.get("id")
        params = msg.get("params") or {}

        if method == "initialize":
            send({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "protocolVersion": 1,
                    "agentInfo": {"name": "Fake ACP", "version": "1.6.1"},
                },
            })
        elif method == "session/new":
            send({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "sessionId": SESSION_ID,
                    "modes": {"currentModeId": mode},
                    "configOptions": config_options(),
                },
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": SESSION_ID,
                    "update": {
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": [{"name": "compact", "description": "Compact history"}],
                    },
                },
            })
        elif method == "session/load":
            sid = params.get("sessionId", SESSION_ID)
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": sid, "update": {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "earlier"}}},
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "messageId": "h-1", "content": {"type": "text", "text": "replayed"}}},
            })
            send({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {"sessionId": sid, "modes": {"currentModeId": mode}, "configOptions": config_options()},
            })
        elif method == "session/prompt":
            threading.Thread(target=run_prompt, args=(rpc_id, params.get("prompt", [])), daemon=True).start()
        elif method == "session/cancel":
            cancel_flag.set()
        elif method == "session/set_mode":
            mode = params.get("modeId", mode)
            send({"jsonrpc": "2.0", "id": rpc_id, "result": {}})
        elif method == "session/set_config_option":
            cid = params.get("configId")
            val = params.get("value")
            if cid == "model" and val:
                model = val
            elif cid == "thought_level" and val:
                effort = val
            send({"jsonrpc": "2.0", "id": rpc_id, "result": {"configOptions": config_options()}})

if __name__ == "__main__":
    main()
