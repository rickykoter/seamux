// A browser step: a repo script run through Playwright and a headless
// Chromium (ADR 0042).
//
// The run, as runner.mjs calls it: browser/prelude-node.js wraps the script,
// supplies `env`, `step`, `expect`, loads STORAGE_STATE, and records a frame
// a second straight into the check's evidence directory under <slug>.runs/
// (progress.jsonl, frame-NNNN.png, key-NN.png, trace.jsonl), which is its
// cwd. Whoever reads the evidence while it runs sees the frames so far; the
// Dock's watch page (serve/check.js) is one such reader. The verdict is the
// program's exit code, as for a run step.
//
// The driver: Playwright when the package resolves (the repo, the global npm
// root, or npx's cache); otherwise the check needs a variant, and says what
// to install. DEEP_PLAN_PLAYWRIGHT names a stand-in (the probe's fake) that
// runs the program in place of node.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PRELUDE_NODE = path.join(HERE, "..", "browser", "prelude-node.js");
export const PLAYWRIGHT_HINT = "npm i -D playwright && npx playwright install chromium (in the repo), or run it as a manual check";

// Where `playwright` resolves from: a package.json path to createRequire
// against, or "". The repo first (a repo with Playwright seeds has it), then
// the global npm root, then a copy npx already holds.
const pwSeen = new Map();
export function playwrightFrom(root) {
  if (pwSeen.has(root || "")) return pwSeen.get(root || "");
  const found = findPlaywright(root);
  pwSeen.set(root || "", found);
  return found;
}

function findPlaywright(root) {
  const tries = [];
  if (root) tries.push(path.join(root, "package.json"));
  const g = spawnSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 10000 });
  if (g.status === 0 && g.stdout.trim()) tries.push(path.join(g.stdout.trim(), "noop.js"));
  for (const from of tries) {
    try { createRequire(from).resolve("playwright"); return from; } catch { /* not here */ }
  }
  // --offline: npx's cache only. Without it npm asks the registry for the
  // newest playwright on every lookup (--no-install still does), a network
  // call from every doctor, and a cached copy that is not the newest then
  // reads as missing.
  const x = spawnSync("npx", ["--no-install", "--offline", "-p", "playwright", "-c", "echo \"$PATH\""],
    { encoding: "utf8", timeout: 20000, cwd: os.tmpdir() });
  const bin = x.status === 0 && (x.stdout || "").split(":").find(d => /node_modules\/\.bin$/.test(d.trim()) && fs.existsSync(path.join(d.trim(), "..", "playwright")));
  return bin ? path.join(bin.trim(), "..", "noop.js") : "";
}

// Which driver runs a browser step here: { kind: "playwright", from, fake } |
// { kind: "none", why }.
export function browserDriver(root, env = process.env) {
  if (env.DEEP_PLAN_PLAYWRIGHT && env.DEEP_PLAN_PLAYWRIGHT !== "none")
    return { kind: "playwright", from: "", fake: env.DEEP_PLAN_PLAYWRIGHT };
  const from = env.DEEP_PLAN_PLAYWRIGHT === "none" ? "" : playwrightFrom(root);
  if (from) return { kind: "playwright", from };
  return { kind: "none", why: `no browser driver here: playwright does not resolve — ${PLAYWRIGHT_HINT}` };
}

// The Playwright program: prelude-node.js with the env, the script and where
// playwright resolves from.
export function programNode(script, env, from) {
  return fs.readFileSync(PRELUDE_NODE, "utf8")
    .replace("/*__DP_ENV__*/", () => JSON.stringify(env))
    .replace("/*__DP_PLAYWRIGHT__*/", () => JSON.stringify(from))
    .replace("/*__DP_SCRIPT__*/", () => script);
}
export const KEEP_RUNS = 3;

const readJsonl = f => {
  try {
    return fs.readFileSync(f, "utf8").split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
};

// What a run left, as the surfaces read it. `dir` is relative to the runs
// directory; every file named is inside it.
export function readEvidence(runsDir, rel, { live = false } = {}) {
  const dir = path.join(runsDir, rel);
  if (!rel || !fs.existsSync(dir)) return null;
  const events = readJsonl(path.join(dir, "progress.jsonl"));
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* gone */ }
  const frames = names.filter(f => /^frame-\d+\.png$/.test(f)).sort();
  const steps = [];
  for (const e of events) {
    if (e.event === "step") steps.push({ label: e.label, from: e.frame, to: null, status: "running" });
    if (e.event === "done" || e.event === "fail") {
      const s = [...steps].reverse().find(x => x.label === e.label && x.to === null);
      if (s) { s.to = e.frame; s.status = e.event === "done" ? "pass" : "fail"; if (e.key) s.key = e.key; }
    }
    // The failing step's key frame is logged before its fail event.
    if (e.event === "key" && e.key) {
      const s = [...steps].reverse().find(x => x.label === e.label && !x.key);
      if (s) s.key = e.key;
    }
  }
  const end = events.find(e => e.event === "pass" || e.event === "fail");
  const open = [...steps].reverse().find(s => s.status === "running");
  return {
    // Live only for the run in flight: a finished run that never reached its
    // browser step has no pass or fail event either.
    dir: rel, live: !!live && !end,
    frames: frames.length, framesList: frames,
    latest: frames[frames.length - 1] || "",
    label: end && end.event === "fail" ? (end.label || "") : (open ? open.label : (steps.length ? steps[steps.length - 1].label : "")),
    steps,
    result: end ? end.event : "",
    error: end && end.event === "fail" ? end.error || "" : "",
    trace: names.includes("trace.jsonl") ? "trace.jsonl" : "",
  };
}

// The few fields status --json and the board carry; the frame list stays in
// `check evidence --json`.
export function evidenceSummary(ev) {
  if (!ev) return null;
  const { framesList, steps, ...rest } = ev;
  return { ...rest, steps: steps.length };
}

// A fresh evidence directory for one run of one check.
export function newEvidenceDir(runsDir, n, id) {
  const rel = `inc${n}-${String(id).replace(/[^a-z0-9._-]+/gi, "_")}-${Date.now()}`;
  fs.mkdirSync(path.join(runsDir, rel), { recursive: true });
  return rel;
}

// Keep the latest KEEP_RUNS evidence directories of one check.
export function pruneEvidence(runsDir, n, id, keep = KEEP_RUNS) {
  const pre = `inc${n}-${String(id).replace(/[^a-z0-9._-]+/gi, "_")}-`;
  let dirs;
  // Exactly <pre><digits>: a check whose id extends this one's (flow, flow-x)
  // shares the prefix, and its evidence is not this check's to prune.
  try { dirs = fs.readdirSync(runsDir).filter(d => d.startsWith(pre) && /^\d+$/.test(d.slice(pre.length))); } catch { return []; }
  const gone = dirs.sort((a, b) => Number(b.slice(b.lastIndexOf("-") + 1)) - Number(a.slice(a.lastIndexOf("-") + 1))).slice(keep);
  for (const d of gone) {
    const p = path.join(runsDir, d);
    try { if (fs.statSync(p).isDirectory()) fs.rmSync(p, { recursive: true, force: true }); } catch { /* gone */ }
  }
  return gone;
}

// Run one browser step. Returns the shape runner.mjs's sh() does (ok, code,
// timedOut, ms, out, value), plus `evidence`, the run's evidence directory.
export function runBrowser(step, { cwd, env = {}, log = "", timeout = 900, browser = {} } = {}) {
  const started = Date.now();
  const append = s => { if (log) try { fs.appendFileSync(log, s); } catch { /* best effort */ } };
  const fail = (out, code = -1) => {
    append(out + "\n");
    return { command: step.command, ok: false, code, timedOut: false, ms: Date.now() - started, out, value: "" };
  };
  const scriptPath = path.resolve(cwd, step.command);
  append(`\n$ browser ${step.command}\n`);
  if (!fs.existsSync(scriptPath)) return fail(`the browser script ${step.command} does not exist (in ${cwd})`);
  const { runsDir, evidence, root } = browser;
  const driver = browserDriver(root);
  if (driver.kind === "none") {
    append(driver.why + "\n");
    return { command: step.command, ok: false, code: -1, timedOut: false, ms: Date.now() - started, out: driver.why, value: "",
      needsVariant: true };
  }
  if (!runsDir || !evidence) return fail("the browser step was run without an evidence directory");
  const dir = path.join(runsDir, evidence);
  const vars = { ...env, DEEP_PLAN_EVIDENCE: dir };
  // The program's cwd is the evidence directory: a seed's storage state is
  // copied in and the copy is what loads.
  if (vars.STORAGE_STATE) {
    const from = path.resolve(cwd, vars.STORAGE_STATE);
    if (!fs.existsSync(from)) return fail(`STORAGE_STATE ${vars.STORAGE_STATE} does not exist (in ${cwd})`);
    const to = path.join(dir, "storage-state.json");
    fs.copyFileSync(from, to);
    vars.STORAGE_STATE = to;
  }
  return runPlaywright(step, scriptPath, vars, { dir, runsDir, evidence, driver, timeout, append, started });
}

// The Playwright driver: the program is written into the evidence directory
// as run.mjs and run with node (or the probe's stand-in), with the evidence
// directory as its cwd.
function runPlaywright(step, scriptPath, vars, { dir, runsDir, evidence, driver, timeout, append, started }) {
  const prog = path.join(dir, "run.mjs");
  fs.writeFileSync(prog, programNode(fs.readFileSync(scriptPath, "utf8"), { ...vars, DEEP_PLAN_BROWSER_TIMEOUT: String(timeout) }, driver.from));
  const [cmd, args] = driver.fake ? [driver.fake, [prog]] : [process.execPath, [prog]];
  append(`[playwright: ${driver.fake ? driver.fake + " (stand-in)" : "chromium, headless"}]\n`);
  const r = spawnSync(cmd, args, {
    cwd: dir, encoding: "utf8", timeout: (timeout + 30) * 1000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, env: process.env,
  });
  const full = (r.stdout || "") + (r.stderr || "") + (r.error && r.error.code !== "ETIMEDOUT" ? r.error.message : "");
  append(full);
  const timedOut = !!(r.error && r.error.code === "ETIMEDOUT");
  const code = r.status === null ? -1 : r.status;
  append(timedOut ? `\n[timed out after ${timeout}s]\n` : `\n[exit ${code}]\n`);
  const ev = readEvidence(runsDir, evidence);
  const tailLines = full.replace(/\s+$/, "").split("\n").slice(-20).join("\n");
  const where = ev && ev.result === "fail" ? `step "${ev.label || "?"}": ${(ev.error || "").split("\n")[0]}` : "";
  // Playwright is here but its Chromium is not: that is a missing driver,
  // not a failed check.
  if (ev && ev.result === "fail" && ev.label === "setup" && /Executable doesn't exist|playwright install/i.test(ev.error || "")) {
    const why = `Playwright resolves but its Chromium is not installed — ${PLAYWRIGHT_HINT}`;
    append(why + "\n");
    return { command: step.command, ok: false, code, timedOut: false, ms: Date.now() - started, out: why, value: "", needsVariant: true };
  }
  return {
    command: step.command, ok: !timedOut && code === 0, code, timedOut, ms: Date.now() - started,
    out: (where ? where + "\n" : "") + tailLines, value: "", evidence, failedAt: where, workspace: "", driver: "playwright",
  };
}
