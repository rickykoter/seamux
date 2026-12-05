#!/usr/bin/env python3
"""board-preview — the crew board from THIS checkout, on a fixed cast, at Dock width.

    python3 docs/demo/board-preview.py                 write the page, print its path
    python3 docs/demo/board-preview.py --listen 8791   ...wired to a stand-in server that
                                                       prints each click

For design work on board.html / render.js / intent.js. Unlike board-demo.py,
which pushes into the LIVE board through the installed collector, this touches
nothing installed: it inlines the working tree's three files into one static
page with a cast that covers every tier, every signal colour the collector
sends, the current workspace, quiet rows and both kinds of
family. Clicks go nowhere (port 0) unless --listen is given; the red flash on
a pressed button is the fetch failing, which is expected.

--listen PORT stands in for crew-board-intent on 127.0.0.1:PORT: it answers
every /do with ok and prints the action, row id and argument, so you can see
exactly what a click would have asked the real server for. It runs until ^C.
"""

import json
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BOARD = os.path.join(HERE, "..", "..", "crew", "board")
OUT = os.path.join(tempfile.gettempdir(), "crew-board-preview", "index.html")

NOW = int(time.time())


def row(**o):
    o.setdefault("said", "")
    o.setdefault("chips", [])
    o.setdefault("meta", "")
    o.setdefault("frac", None)
    return o


def sig(t, c, h, a=None, x=None):
    e = {"t": t, "c": c, "h": h}
    if a:
        e["a"] = a
    if x is not None:
        e["x"] = x
    return e


CAST = [
    row(id="payments-idem", kind="attend", name="payments-idem", badge="asked you",
        ref="w1", said="Reuse the idempotency table, or a new ledger? The {{plan}} carries the trade-off.",
        branch="dev/payments-idem", cost=1.14, chips=["jump"], color="#7fbbb3"),
    row(id="checkout-flow", kind="attend", name="checkout-flow", badge="gate shut",
        slug="checkout-flow", ref="w2", selected=True,
        said="{{Coupon at capture}} needs your go-ahead. Increment 2 is done and its checks passed.",
        frac=0.5, branch="dev/checkout-flow", dirty=True, pr="#142", pr_state="open",
        cost=4.2, chips=["go 3", "diff", "jump"], meta="2/4 increments", color="#dfa000",
        signals=[sig("● CI", "#F5A524", "Open the running checks", "checks"),
                 sig("✓ approved", "#4ADE80", "A reviewer approved this PR")]),
    row(id="billing-revamp", kind="running", name="billing-revamp", badge="working",
        slug="billing-revamp", ref="w3", said="{{Split the ledger}} in progress.", frac=0.33,
        branch="dev/billing-revamp", chips=["diff", "jump"], meta="1/3 increments",
        family="billing-revamp", famrole="parent", famtier="attend", famkid=False,
        color="#d699b6"),
    row(id="billing-ledger", kind="attend", name="billing-ledger", badge="gate shut",
        slug="billing-ledger", ref="w4", said="{{Ledger schema}} needs your go-ahead.",
        frac=0.25, branch="dev/billing-ledger", chips=["go 2", "diff", "jump"],
        meta="1/4 increments", family="billing-revamp", famrole="child", famtier="attend",
        famkid=True, color="#e69875"),
    row(id="billing-invoices", kind="running", name="billing-invoices", badge="working",
        slug="billing-invoices", ref="w5", said="Mid-turn.", branch="dev/billing-invoices",
        dirty=True, chips=["diff", "jump"], meta="0/2 increments", family="billing-revamp",
        famrole="child", famtier="attend", famkid=True, color="#83c092"),
    row(id="billing-emails", kind="quiet", name="billing-emails", badge="plan idle",
        slug="billing-emails", ref="w6", frac=0, branch="dev/billing-emails",
        chips=["jump"], meta="0/3 increments", family="billing-revamp", famrole="child",
        famtier="attend", famkid=True),
    row(id="rate-limits", kind="wilt", name="rate-limits", badge="ci failed", ref="w7",
        said="Checks are red on `dev/rate-limits`.", frac=0.75, branch="dev/rate-limits",
        pr="#139", pr_state="open", cost=11.87, chips=["checks", "diff", "jump"],
        meta="3/4 increments · contract-aware-interrogation-rate-limits", color="#d699b6", issue="#87",
        signals=[sig("↻ changes", "#F97066", "A reviewer asked for changes"),
                 sig("⚠ conflicts", "#F97066", "This branch conflicts with its base"),
                 sig("⊙ PROJ-1039", "#A78BFA", "Jira: In Review — open PROJ-1039", "jira", "PROJ-1039")]),
    row(id="search-index", kind="running", name="search-index", badge="working", ref="w8",
        said="{{Tokenizer}} in progress.", branch="dev/PROJ-2210-search-index-tokenizer-rewrite",
        dirty=True, cost=0.62, chips=["diff", "jump"], meta="2/4 increments",
        color="#83c092",
        signals=[sig("▣ sandbox", "#60A5FA", "Running in a Docker sandbox — click to stop it", "sandbox-down"),
                 sig("draft", "#859289", "The PR is still a draft"),
                 sig("⇣ parent open", "#F5A524", "Stacked on a branch that has not merged yet")]),
    row(id="login-copy", kind="done", name="login-copy", badge="merged", ref="w9",
        said="Merged. The worktree can be reclaimed.", frac=1, branch="dev/login-copy",
        pr="#137", cost=2.05, chips=["reclaim", "jump"], meta="4/4 increments",
        color="#e69875",
        signals=[sig("▢ sandbox", "#8E8E93", "Sandbox is stopped — click to start it", "sandbox-up")]),
    row(id="docs-site", kind="quiet", name="docs-site — zsh", badge="", ref="w10",
        branch="dev/docs-site", chips=["jump"]),
    row(id="spike-cache", kind="quiet", name="spike-cache — ~/code/seamux.worktrees/spike-cache",
        badge="uncommitted", ref="w11", branch="dev/spike-cache", dirty=True,
        chips=["jump", "diff"], color="#7fbbb3"),
    row(id="api-docs", kind="quiet", name="api-docs", badge="pr open", ref="w12",
        branch="dev/api-docs", pr="#151", pr_state="open", cost=1.3, chips=["jump", "pr"]),
    row(id="search-v2-api", kind="quiet", name="search-v2-api", badge="plan idle",
        slug="search-v2-api", ref="w13", frac=0, family="search-v2", famrole="child",
        famtier="quiet", famkid=True, famlabel="search-v2", chips=["jump"]),
    row(id="search-v2-ui", kind="quiet", name="search-v2-ui", badge="plan idle",
        slug="search-v2-ui", ref="w14", frac=0, family="search-v2", famrole="child",
        famtier="quiet", famkid=True, chips=["jump"]),
]

SNAP = {
    "rows": CAST, "quiet": "", "src": "preview", "stamp": time.strftime("%H:%M:%S"),
    "stale": False,
    "notes": [{"at": int(time.time() * 1000) - 120000, "ws": "checkout-flow", "pane": "", "kind": "waiting",
               "title": "checkout-flow · waiting on you", "body": "Go on to increment 3?", "shown": True,
               "why": "", "source": "app"},
              {"at": int(time.time() * 1000) - 600000, "ws": "rate-limits", "pane": "", "kind": "limit",
               "title": "rate-limits · stopped", "body": "Stopped: 5h limit", "shown": True,
               "why": "", "source": "hook"},
              {"at": int(time.time() * 1000) - 1800000, "ws": "login-copy", "pane": "", "kind": "finished",
               "title": "login-copy · done", "body": "Finished its turn · nothing new to review", "shown": False,
               "why": "on screen", "source": "app"}],
}

def build(path=OUT, port=0):
    def read(name):
        with open(os.path.join(BOARD, name), encoding="utf8") as fh:
            return fh.read()

    page = read("board.html")
    # </script> inside the data cannot close the tag: json.dumps leaves "/" alone.
    data = json.dumps(SNAP, ensure_ascii=False).replace("</", "<\\/")
    inject = ("<script>\n" + read("render.js") + "\n" + read("intent.js") +
              "\nvar SNAP = " + data + ";\n__boardRender(SNAP);\n"
              "__boardIntent({port: %d, token: \"preview\"});\n</script>\n" % port)
    page = page.replace("</body>", inject + "</body>")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf8") as fh:
        fh.write(page)
    return path


def listen(port):
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from urllib.parse import parse_qs, urlparse

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            q = {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}
            print("click  a=%-10s r=%-18s x=%s" % (q.get("a", ""), q.get("r", ""), q.get("x", "")),
                  flush=True)
            body = b'{"ok": true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    print("listening on 127.0.0.1:%d -- every click prints here" % port, flush=True)
    try:
        HTTPServer(("127.0.0.1", port), Handler).serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


def arg(argv, flag, default=None):
    return argv[argv.index(flag) + 1] if flag in argv else default


def main(argv):
    port = int(arg(argv, "--listen", 0))
    path = build(port=port)
    print(path)
    return listen(port) if port else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
