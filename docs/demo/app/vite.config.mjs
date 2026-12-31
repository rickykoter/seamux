// The seamux app's pages (app/ui) in a plain browser, against a fake backend.
//
//   app/node_modules/.bin/vite --config docs/demo/app/vite.config.mjs
//   (or node docs/demo/app/shoot.mjs, which starts this itself)
//
// Nothing under app/ changes. This config serves app/ui as is and puts
// mock.js in front of main.ts: Tauri's mockIPC answers every invoke with the
// demo world (world.mjs), and its event mock carries the wall and views
// frames. It also runs a stand-in intent server on a second port, which,
// when the page is opened with ?intent=http://127.0.0.1:PORT, proxies every
// page (plans, reviews, asks, usage) to that server.
//
// DEMO_SHIM=bridge serves the same pages against the real backend instead:
// bridge.js replaces mock.js, and /__bridge is proxied to the seamux bridge
// at SEAMUX_BRIDGE_URL (the app-real harness, docs/demo/app-real).
import fs from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHAT_AGENT } from "./world.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const APP = join(REPO, "app");

/** /scroll-lab's body: two panes side by side, and the flicks that drive them. */
const SCROLL_LAB_BODY = `<body class="lab">
  <style>
    body.lab { margin: 0; height: 100vh; display: flex; flex-direction: column; background: var(--bg); color: var(--fg); font: var(--fs-2)/1.4 -apple-system, system-ui, sans-serif; }
    .lab-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
    .lab-bar h1 { margin: 0; font-size: var(--fs-3, 14px); }
    .lab-bar p { margin: 0; color: var(--muted); flex: 1 1 22em; }
    .lab-bar button, .lab-bar select { font: inherit; color: var(--fg); background: var(--card); border: 1px solid var(--line); border-radius: 7px; padding: 3px 10px; cursor: pointer; }
    .lab-bar button:hover { border-color: var(--accent); }
    .lab-bar label { color: var(--muted); display: inline-flex; gap: 6px; align-items: center; }
    #lab-grid { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 1px; background: var(--line); }
    .lab-side { min-width: 0; min-height: 0; display: flex; background: var(--term); }
    .lab-side .native-term { flex: 1; min-width: 0; }
    @media (max-width: 720px) { #lab-grid { grid-template-columns: 1fr; } }
  </style>
  <header class="lab-bar">
    <h1>Scroll lab</h1>
    <p>Both panes scroll the same fake fullscreen Claude. Scroll each by hand to feel it, or flick one at a time to compare numbers: a flick on both shares one page, so each side's slow frames count the other's too.</p>
    <button id="flick-before" type="button">Flick before</button>
    <button id="flick-after" type="button">Flick after</button>
    <button id="flick-both" type="button">Flick both</button>
    <label>Write delay <select id="lab-ipc"><option value="0">0 ms</option><option value="2" selected>2 ms</option><option value="5">5 ms</option></select></label>
    <label>Lines per report <select id="lab-speed"><option value="1" selected>1</option><option value="3">3</option></select></label>
  </header>
  <main id="lab-grid"></main>
  <script type="module" src="/@fs${join(HERE, "scrolllab-page.mjs")}"></script>
</body>
</html>`;

/** The stand-in intent server: its port, and where it proxies pages to. */
const intent = { port: 0, target: "" };

/** Which stand-in the pages get: the demo world (mock.js), or the bridge. */
const SHIM = process.env.DEMO_SHIM === "bridge" ? "bridge.js" : "mock.js";
const BRIDGE_URL = process.env.SEAMUX_BRIDGE_URL || "";
if (SHIM === "bridge.js" && !BRIDGE_URL) throw new Error("DEMO_SHIM=bridge needs SEAMUX_BRIDGE_URL (the bridge's http://127.0.0.1:PORT)");

/** What a framed seamux page posts for a new-tab link (deep-plan/serve/plan.js
 *  does the same): the app opens it as a pane's link. */
const HANDS_OVER = `<script>document.addEventListener("click",function(e){var a=window.parent!==window&&e.target.closest&&e.target.closest('a[target="_blank"][href]');if(!a)return;e.preventDefault();window.parent.postMessage({seamux:"open",url:a.href,shift:e.shiftKey,meta:e.metaKey},"*");});</script>`;

/** A plan page's links, as a real one has them: its trace (a page on the
 *  intent server outside seamux's page paths), its proof and GitHub. */
function planLinks(path) {
  const slug = path.split("/")[2] ?? "";
  return `<nav class="links"><a target="_blank" href="/plan-evidence/${slug}/inc1">trace</a> · <a target="_blank" href="/plan/${slug}.proof/proof.md">proof.md</a> · <a target="_blank" href="https://github.com/">github</a></nav>${HANDS_OVER}`;
}

/** A page on another origin than the intent server's (the demo's own), that
 *  posts the same message: the app must not take it. */
const POSTER = `<!doctype html><meta charset="utf-8"><title>not the intent server</title>
<body style="font:14px -apple-system,sans-serif;padding:20px"><p>A page on the demo's own origin, not the intent server's.</p>
<p><a target="_blank" href="file:///etc/hosts">open /etc/hosts</a> · <a target="_blank" href="/plan/demo-coupons">a plan</a></p>${HANDS_OVER}</body>`;

function placeholder(path) {
  return `<!doctype html><meta charset="utf-8"><title>demo</title>
<style>:root{color-scheme:dark light}body{margin:0;height:100vh;display:grid;place-items:center;background:#1c1c1e;color:#a1a1a6;font:13px/1.5 -apple-system,system-ui,sans-serif}
@media (prefers-color-scheme: light){body{background:#fbfbfd;color:#6e6e73}}p{max-width:420px;text-align:center}code{font:12px ui-monospace,Menlo,monospace}</style>
<p>${path.replace(/[<>&]/g, "")} comes from the intent server.<br>Open the demo with <code>?intent=http://127.0.0.1:PORT</code> to show it here.</p>${path.startsWith("/plan/") ? planLinks(path) : ""}`;
}

/** crew/board/agent.html for the demo chat's subagent, and its data as
 *  crew-board's agent_page.rs answers it: a made-up transcript of the
 *  fixture's subagent. Any other agent gets the placeholder. */
function agentPage(path) {
  const m = /^\/agent\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)(\/data)?$/.exec(path);
  if (!m || m[1] !== CHAT_AGENT.session || m[2] !== CHAT_AGENT.id) return null;
  if (!m[3]) {
    const boot = JSON.stringify({ t: "demo", session: m[1], id: m[2], title: CHAT_AGENT.label }).replace(/</g, "\\u003c");
    const html = fs.readFileSync(join(HERE, "..", "..", "..", "crew", "board", "agent.html"), "utf8").replace("__BOOT__", () => boot);
    return { type: "text/html; charset=utf-8", body: html };
  }
  const now = Date.now();
  const data = {
    format: "claude-jsonl",
    prompt: "Run the bash command `echo from-sub` and report its output.",
    steps: [
      { n: 0, kind: "text", at: now - 6 * 60_000, text: "I'll run that command." },
      { n: 1, kind: "tool", at: now - 6 * 60_000 + 900, name: "Bash", summary: "echo from-sub", input: "echo from-sub", result: "from-sub" },
      { n: 2, kind: "text", at: now - 5 * 60_000, text: "The command printed: from-sub" },
    ],
    dropped: 0,
    lastText: "from-sub",
    agent: { id: CHAT_AGENT.id, label: CHAT_AGENT.label, phase: null, model: CHAT_AGENT.model, state: "done",
      start: now - 6 * 60_000, end: now - 5 * 60_000, needsYou: false, tokens: 1840, transcript: null, result: null },
    run: { id: CHAT_AGENT.id, kind: "agent", name: CHAT_AGENT.label, source: "claude", status: "done" },
  };
  return { type: "application/json", body: JSON.stringify(data) };
}

/** chat visuals, as the app's regattavisual: scheme keeps and serves
 *  them (chat_turns_app.rs): put by the page's chat_visual_put, served at
 *  /visual/<id>[.slug] with their own policy. */
const VISUALS = new Map();
const VISUAL_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";
const VISUAL_GONE = '<!doctype html><p>This visual is no longer kept.</p><script>parent.postMessage({regattaVisual:1,gone:true},"*")</script>';
function visualPage(path) {
  const c = /^\/visual\/chart\/[^/]+\/([a-z0-9][a-z0-9-]{0,63})\/(\d+)\/([^/]+)$/.exec(path);
  if (c) return chartPage(`${c[1]}/${c[2]}/${decodeURIComponent(c[3])}`);
  const m = /^\/visual\/([0-9a-f]{6,24})(?:\.[^/]*)?$/.exec(path);
  if (!m) return null;
  return VISUALS.get(m[1]) ?? VISUAL_GONE;
}

// Chart panes, by <id>/<n>/<key>, as mock.js posts them; served at
// /visual/chart/<room>/<id>/<n>/<key> the way the app's chart route does
// (chat_turns_app.rs with_anchor): chartroom's anchor before the last
// </body>, then the height reporter.
const CHART_PANES = new Map();
const CHART_GONE = '<!doctype html><p style="font:13px system-ui;color:#888">This chart pane is gone.</p>';
let anchorJs = null;
function chartPage(key) {
  const p = CHART_PANES.get(key);
  if (!p) return CHART_GONE;
  anchorJs ??= fs.readFileSync(join(REPO, "chartroom", "page", "anchor.js"), "utf8");
  const tag = `<script data-chartroom-anchor>\n${anchorJs}\n</script>\n`;
  const at = p.doc.toLowerCase().lastIndexOf("</body");
  const body = at < 0 ? p.doc + tag : p.doc.slice(0, at) + tag + p.doc.slice(at);
  return `${body}\n${p.tail}`;
}

function startIntent() {
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (intent.target) {
      const to = new URL(req.url ?? "/", intent.target);
      const up = http.request(to, { method: req.method, headers: { ...req.headers, host: to.host } }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", (e) => {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(`demo proxy: ${intent.target} did not answer (${e.message})`);
      });
      req.pipe(up);
      return;
    }
    // chat turns: a chat visual, on this server's own origin.
    const vis = visualPage(url.pathname);
    if (vis) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": VISUAL_CSP, "cache-control": "no-store" });
      res.end(vis);
      return;
    }
    // chat turns: the chat's subagent, on crew's own agent page.
    const ag = agentPage(url.pathname);
    if (ag) {
      res.writeHead(200, { "content-type": ag.type, "cache-control": "no-store" });
      res.end(ag.body);
      return;
    }
    // A picture, a video or a page the app keeps, as the phone's pages port
    // serves them (phone/pages.rs).
    const kept = /^\/(media|kept)\/(\d+)$/.exec(url.pathname);
    if (kept) {
      const page = kept[2] === "21";
      res.writeHead(200, { "content-type": page ? "text/html" : "image/svg+xml", "content-security-policy": page ? `sandbox allow-scripts; ${VISUAL_CSP}` : "sandbox" });
      res.end(page ? "<!doctype html><h2>Coupon totals</h2><script>document.body.append(self.origin)</script>" : `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#2d353b"/><text x="40" y="200" fill="#d3c6aa" font-size="28">${kept[1]} ${kept[2]}</text></svg>`);
      return;
    }
    // 200, so the frame loads quietly; intent_page asks status() for the truth.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    // A review with the script crew-board puts in every page, and a link to
    // the plan it is of.
    const nav = url.pathname.startsWith("/review/") ? `<a href="/plan/demo-coupons">Its plan</a>${fs.readFileSync(join(REPO, "app", "crates", "crew-board", "src", "inject", "nav.js"), "utf8")}` : "";
    res.end(placeholder(url.pathname) + nav);
  });
  srv.listen(Number(process.env.DEMO_INTENT_PORT || 0), "127.0.0.1", () => {
    intent.port = srv.address().port;
  });
  return srv;
}

/** What a page path answers on the stand-in (for intent_page). */
function status(path) {
  if (!intent.target) return Promise.resolve(404);
  return new Promise((ok) => {
    const r = http.get(new URL(path, intent.target), (res) => {
      res.resume();
      ok(res.statusCode ?? 0);
    });
    r.on("error", () => ok(0));
    r.setTimeout(3000, () => r.destroy());
  });
}

function demo() {
  let srv = null;
  return {
    name: "seamux-demo",
    configureServer(server) {
      srv = startIntent();
      server.httpServer?.on("close", () => srv?.close());
      server.middlewares.use("/__demo", (req, res) => {
        const url = new URL(req.url ?? "/", "http://x");
        const json = (v) => {
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify(v));
        };
        if (url.pathname === "/intent") {
          // The page says which real intent server to proxy pages to ("" for none).
          intent.target = url.searchParams.get("target") ?? "";
          return json({ port: intent.port, target: intent.target });
        }
        if (url.pathname === "/visual" && req.method === "POST") {
          let body = "";
          req.on("data", (d) => (body += d));
          req.on("end", () => {
            try {
              const { id, doc } = JSON.parse(body);
              if (/^[0-9a-f]{6,24}$/.test(id) && typeof doc === "string") {
                VISUALS.delete(id);
                VISUALS.set(id, doc);
                while (VISUALS.size > 64) VISUALS.delete(VISUALS.keys().next().value);
              }
            } catch {
              /* not a visual */
            }
            json({ ok: true });
          });
          return;
        }
        if (url.pathname === "/chart" && req.method === "POST") {
          let body = "";
          req.on("data", (d) => (body += d));
          req.on("end", () => {
            try {
              const { path, doc, tail } = JSON.parse(body);
              if (/^[a-z0-9][a-z0-9-]{0,63}\/\d+\/[^/]+$/.test(path) && typeof doc === "string") {
                CHART_PANES.set(path, { doc, tail: typeof tail === "string" ? tail : "" });
                while (CHART_PANES.size > 64) CHART_PANES.delete(CHART_PANES.keys().next().value);
              }
            } catch {
              /* not a pane */
            }
            json({ ok: true });
          });
          return;
        }
        if (url.pathname === "/page") return void status(url.searchParams.get("path") ?? "/").then((code) => json({ code }));
        if (url.pathname === "/poster") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          return void res.end(POSTER);
        }
        res.writeHead(404);
        res.end();
      });
      // The scroll lab, side by side (scrolllab-page.mjs): the app's own
      // head (its tokens and styles), its own body.
      server.middlewares.use("/scroll-lab", async (req, res, next) => {
        try {
          const head = fs.readFileSync(join(APP, "ui", "index.html"), "utf8").split("<body>")[0];
          const html = await server.transformIndexHtml(req.originalUrl ?? "/scroll-lab", head + SCROLL_LAB_BODY);
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(html);
        } catch (e) {
          next(e);
        }
      });
    },
    transformIndexHtml(_html, ctx) {
      // The phone's page is a plain web page: it talks to the phone server,
      // not to Tauri (phone_probe.mjs answers it). With ?demo it gets a Mac to
      // talk to (phone_mac.mjs).
      const phone = ctx.path === "/phone.html";
      if (phone && !/[?&]demo\b/.test(ctx.originalUrl ?? "")) return [];
      return [
        { tag: "script", injectTo: "head-prepend", children: `window.__SEAMUX_DEMO__ = ${JSON.stringify({ intentPort: intent.port, phone })};` },
        { tag: "script", injectTo: "head-prepend", attrs: { type: "module", src: `/@fs${join(HERE, SHIM)}` } },
      ];
    },
  };
}

export default {
  root: join(APP, "ui"),
  clearScreen: false,
  logLevel: process.env.DEMO_VITE_LOG || "warn",
  resolve: {
    // mock.js lives outside app/: it gets the app's own copy of the Tauri API.
    alias: { "@tauri-apps/api": join(APP, "node_modules", "@tauri-apps", "api") },
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.DEMO_PORT || 5199),
    strictPort: false,
    fs: { allow: [REPO] },
    // The bridge's /invoke, /events and /health, same-origin for the page.
    ...(BRIDGE_URL ? { proxy: { "/__bridge": { target: BRIDGE_URL, rewrite: p => p.replace(/^\/__bridge/, "") } } } : {}),
  },
  optimizeDeps: { include: ["@xterm/xterm", "@xterm/addon-fit", "@xterm/addon-web-links", "@xterm/addon-clipboard", "@xterm/addon-webgl"] },
  plugins: [demo()],
};
