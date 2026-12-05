#!/usr/bin/env node
// The app-real harness, end to end, as the scenarios judge runs it: its
// setup and start from .seamux/scenarios.json in the judge's sandbox
// environment (deep-plan/lib/judge.mjs sandboxEnv, a temp HOME), then the
// page in headless Chromium on the real backend:
//
//   1. the page connects (#conn.good) through bridge.js and the bridge;
//   2. the Lookout tab opens, and its rows come from the real landing_prs
//      (PR #42 from the world);
//   3. a second pane added to the backend reaches the page as a wall:frame
//      over /events;
//   4. the real land watcher asks lookout, and lookout's gh calls land in
//      the fake gh's log (the watcher starts 25 s after the app);
//   5. a screenshot of the Lookout tab is saved.
//
//   node docs/demo/app-real/smoke.mjs [screenshot.png]
//
// The first run builds the bridge (several minutes); later runs reuse the
// build in the harness cache. Exit 0 when every step held.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const { sandboxEnv, harnessCache } = await import(path.join(REPO, "deep-plan", "lib", "judge.mjs"));
const { scenariosConfig, harnessOf, harnessStep } = await import(path.join(REPO, "deep-plan", "lib", "scenarios.mjs"));
const SHOT = path.resolve(process.argv[2] || path.join(os.tmpdir(), "app-real-smoke.png"));

const cfg = scenariosConfig(REPO);
if (cfg.errors.length) { console.error(cfg.errors.join("\n")); process.exit(2); }
const h = harnessOf(cfg, "app-real");
if (!h) { console.error("no app-real harness in .seamux/scenarios.json"); process.exit(2); }

const freePort = () => new Promise(res => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});
const expand = (s, env) => String(s).replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/g, (m, k) => env[k] ?? m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dp-judge-"));
const log = path.join(tmp, "harness.log");
const port = await freePort();
const cache = harnessCache(REPO);
fs.mkdirSync(cache, { recursive: true });
const env = sandboxEnv(tmp, { PORT: String(port), DEEP_PLAN_JUDGE: "1", HARNESS_CACHE: cache, HARNESS_NAME: "app-real" });
const limit = (h.timeout || 180) * 1000;
// Each step as the judge runs it: a shell command, or a recipe's run.
const [setup, start, ready, teardown] = ["setup", "start", "ready", "teardown"].map(k => harnessStep(h[k], REPO));
const sh = (st, timeout = limit) => spawnSync("sh", ["-c", `(\n${st.command}\n) >> '${log}' 2>&1`], { cwd: REPO, env: { ...env, ...st.env }, timeout, killSignal: "SIGKILL" });
const exp = Object.fromEntries(Object.entries(h.export || {}).map(([k, v]) => [k, expand(v, env)]));
const t0 = Date.now();
const steps = [];
const step = (ok, what) => { steps.push({ ok, what }); console.log(`${ok ? "ok  " : "FAIL"} ${what}`); return ok; };
let server = null, browser = null, code = 1;

try {
  console.log(`app-real smoke: setup (log ${log})`);
  const s = sh(setup);
  if (!step(s.status === 0, `setup exited ${s.status} in ${Math.round((Date.now() - t0) / 1000)}s`)) throw new Error("setup");
  const board = path.join(env.HOME, ".config", "cmux", "crew", "board");
  step(["board.html", "render.js", "intent.js"].every(f => fs.existsSync(path.join(board, f))),
    "setup installed the board's page files (board.html, render.js, intent.js) in the temp HOME's crew folder");
  const fd = fs.openSync(log, "a");
  server = spawn("sh", ["-c", start.command], { cwd: REPO, env: { ...env, ...start.env }, detached: true, stdio: ["ignore", fd, fd] });
  fs.closeSync(fd);
  const until = Date.now() + limit;
  let up = false;
  while (!up && Date.now() < until && server.exitCode === null) {
    up = spawnSync("sh", ["-c", ready.command], { cwd: REPO, env: { ...env, ...ready.env }, timeout: 30000, stdio: "ignore" }).status === 0;
    if (!up) await sleep(500);
  }
  const started = Date.now();
  if (!step(up, "the bridge and vite came up (ready)")) throw new Error("ready");

  process.env.PLAYWRIGHT_BROWSERS_PATH = exp.PLAYWRIGHT_BROWSERS_PATH;
  const { chromium } = createRequire(path.join(REPO, "docs", "demo", "reel", "package.json"))("playwright-core");
  browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" })).newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(exp.BASE_URL);
  await page.locator("#conn.good").waitFor({ timeout: 30000 });
  step(true, "the page connected (#conn.good) through the bridge");
  await page.waitForFunction(() => window.__seamuxBridge && window.__seamuxBridge.connected, null, { timeout: 15000 });

  // 3. A second pane: the Desk gains a tile, and the wall says so.
  const world = exp.APP_REAL_WORLD, state = exp.XDG_STATE_HOME;
  const reg = path.join(state, "seamux", "workspaces.json");
  const r = JSON.parse(fs.readFileSync(reg, "utf8"));
  const pane = "7A1E0000-0000-4000-8000-0000000000B2", ws = r.workspaces[0];
  spawnSync("tmux", ["-S", path.join(state, "seamux", "tmux.sock"), "new-session", "-d", "-s", `seamux-${pane}`, "-c", ws.cwd,
    "-e", `SEAMUX_WORKSPACE_ID=${ws.id}`, "-e", `SEAMUX_PANE_ID=${pane}`, "-e", "SEAMUX_BACKEND=tmux", "/bin/sh"], { env });
  r.panes.push({ id: pane, ws: ws.id, session: `seamux-${pane}`, cwd: ws.cwd, created: Math.floor(Date.now() / 1000) });
  fs.writeFileSync(reg, JSON.stringify(r, null, 2));
  // Any frame will not do: the first pane's may already have come. The one
  // that counts lists the new pane among its tiles.
  const wall = await page.waitForFunction(p => {
    const f = window.__seamuxBridge.last["wall:frame"];
    return !!f && (f.tiles || []).some(t => String(t.surface).toUpperCase() === p);
  }, pane, { timeout: 30000 }).then(() => true, () => false);
  step(wall, "a wall:frame listing the new pane reached the page over /events");

  // 2. The Lookout tab, with the world's PR from the real landing_prs.
  await page.locator("#strip .tab", { hasText: "Lookout" }).first().click();
  const prs = await page.waitForFunction(() => (window.__seamuxBridge.invokes.landing_prs || 0) > 0, null, { timeout: 15000 }).then(() => true, () => false);
  const shown = prs && await page.getByText("Add the feature").first().waitFor({ timeout: 15000 }).then(() => true, () => false);
  step(prs && shown, "the Lookout tab asked the bridge for landing_prs and shows PR #42 (Add the feature)");

  // 4. The real land watcher, through lookout, to the fake gh.
  const ghLog = path.join(world, "gh.log");
  const heard = () => { try { return fs.readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  const by = started + 90000;
  while (Date.now() < by && !heard().some(c => c.argv[0] === "event" && c.argv[1] === "listen")) await sleep(1000);
  const calls = heard();
  step(calls.some(c => c.argv[0] === "event" && c.argv[1] === "listen" && c.argv.includes("https://github.com/demo-shop/shop/pull/42")),
    `the land watcher's lookout gh listen reached the fake gh (${calls.length} call(s) logged in gh.log)`);

  await page.screenshot({ path: SHOT });
  step(fs.existsSync(SHOT), `screenshot saved: ${SHOT}`);
  step(!errors.length, errors.length ? `page errors: ${errors.slice(0, 3).join(" | ")}` : "no page errors");
  code = steps.every(s => s.ok) ? 0 : 1;
} catch (e) {
  if (!steps.length || steps[steps.length - 1].ok) step(false, `stopped: ${e.message}`);
  try { console.log(fs.readFileSync(log, "utf8").trim().split("\n").slice(-20).map(l => `  | ${l}`).join("\n")); } catch { /* no log */ }
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server && server.pid) {
    try { process.kill(-server.pid, "SIGTERM"); } catch { /* gone */ }
    await sleep(300);
    try { process.kill(-server.pid, "SIGKILL"); } catch { /* gone */ }
  }
  if (teardown) sh(teardown, 60000);
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`app-real smoke: ${code === 0 ? "passed" : "failed"} in ${Math.round((Date.now() - t0) / 1000)}s`);
process.exit(code);
