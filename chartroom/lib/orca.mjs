// Open a served page in an Orca browser tab beside the terminal (ADR 0138).
//
// The same file is in deep-plan/lib, lookout/lib and chartroom/lib: ADR 0004
// keeps the plugins from importing each other, so each carries a copy, and
// each probe checks its copy matches the others byte for byte. Change all
// three together.
//
// One tab per kind of page (plan, review, ask, chart), found by the path of
// the URL each tab shows: a later page of the same kind loads in that tab and
// brings it forward, and a kind with no tab gets one split right of the
// terminal. Sealed scenarios never open here: the agent can read every Orca
// tab (its URL, key included, and its text), and the judge holds those back.
//
// Best effort. Every call has a timeout, and anything that goes wrong leaves
// the page served and its link printed, as on the terminal host.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const KINDS = { "/plan/": "plan", "/review/": "review", "/ask/": "ask", "/room/": "chart" };
const SEALED = ["/scenarios/", "/scenarios-edit/"];

// The kind of page a URL is: plan, review, ask or chart; "sealed" for the
// scenarios pages; "" for anything else (another host, another path).
export function pageKind(url) {
  let u;
  try { u = new URL(url); } catch { return ""; }
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1") return "";
  if (SEALED.some(p => u.pathname.startsWith(p))) return "sealed";
  for (const [p, kind] of Object.entries(KINDS)) if (u.pathname.startsWith(p)) return kind;
  return "";
}

// The orca binary: SEAMUX_ORCA_BIN (the probes' stub), else Orca's own
// ORCA_CLI_BIN_DIR, else orca on PATH. Under a probe's state override only
// SEAMUX_ORCA_BIN counts, so a probe never reaches the person's Orca.
export function orcaBin(env = process.env) {
  if (env.SEAMUX_ORCA_BIN) return env.SEAMUX_ORCA_BIN;
  if (env.DEEP_PLAN_STATE_DIR || env.LOOKOUT_REVIEWS_DIR || env.CHARTROOM_HOME) return "";
  const dirs = [env.ORCA_CLI_BIN_DIR || "", ...(env.PATH || "").split(path.delimiter)];
  for (const d of dirs) {
    if (!d) continue;
    const f = path.join(d, "orca");
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* not here */ }
  }
  return "";
}

// Open url in its kind's tab. Returns { opened, kind, reused, why }.
export function openInOrca(url, env = process.env) {
  const kind = pageKind(url);
  if (kind === "sealed") return { opened: false, kind, why: "sealed scenarios never open in Orca" };
  if (!kind) return { opened: false, kind, why: "not a page Orca tabs hold" };
  const bin = orcaBin(env);
  if (!bin) return { opened: false, kind, why: "no orca CLI found" };
  // Always one worktree: with no selector tab list covers every worktree, so
  // a forced SEAMUX_HOST=orca names the one holding this directory.
  const where = ["--worktree", env.ORCA_WORKTREE_ID ? "id:" + env.ORCA_WORKTREE_ID : "current"];
  const run = args => {
    // A short timeout each: a verb waits on at most three calls, and a page
    // that does not open is still served and its link printed.
    const r = spawnSync(bin, [...args, ...where, "--json"], { encoding: "utf8", timeout: 5000, env });
    if (r.status !== 0) return null;
    try { const j = JSON.parse(r.stdout); return j && j.ok ? j.result || {} : null; } catch { return null; }
  };
  const list = run(["tab", "list"]);
  const tab = list && (list.tabs || []).find(t => t && t.browserPageId && pageKind(t.url) === kind);
  // A tab that went away between the list and the goto: a new one instead.
  if (tab && run(["goto", "--page", tab.browserPageId, "--url", url])) {
    run(["tab", "switch", "--page", tab.browserPageId, "--focus"]);
    return { opened: true, kind, reused: true };
  }
  if (!run(["tab", "create", "--url", url, "--split", "right", "--focus"])) return { opened: false, kind, why: "orca tab create failed" };
  return { opened: true, kind, reused: false };
}

// One line for the verb's output, under its "served at" line.
export function orcaLine(r) {
  if (r.opened) return `  ${r.reused ? "loaded in" : "opened beside the terminal in"} Orca's ${r.kind} tab`;
  return `  not opened in Orca (${r.why}): open the link`;
}
