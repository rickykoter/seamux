// Beads (github.com/gastownhall/beads) through its CLI, bd, with --json.
//
// Beads is never a hard dependency: installed() says whether there is a bd to
// run, and every caller checks it before any other Beads step, so a machine
// without bd behaves as it did before. DEEP_PLAN_BD names another binary (the
// probe's tools/fake-bd). Reads run as `bd --readonly`.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const BD = () => process.env.DEEP_PLAN_BD || "bd";
const CALL_MS = Number(process.env.DEEP_PLAN_BD_TIMEOUT_MS) || 30000;

const isExec = p => { try { const s = fs.statSync(p); return s.isFile() && (s.mode & 0o111) !== 0; } catch { return false; } };

// The bd to run, when there is one: DEEP_PLAN_BD as a path, else bd on PATH.
export function binary() {
  const b = BD();
  if (b.includes("/")) return isExec(b) ? b : null;
  for (const d of (process.env.PATH || "").split(path.delimiter)) if (d && isExec(path.join(d, b))) return path.join(d, b);
  return null;
}
export const installed = () => binary() !== null;

// One bd call: {status, stdout, stderr}, or {error} when it could not run.
export function bd(args, cwd = process.cwd(), ms = CALL_MS) {
  const bin = binary();
  if (!bin) return { error: "bd is not installed" };
  const r = spawnSync(bin, args, { encoding: "utf8", cwd, timeout: ms, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) return { error: r.error.code === "ETIMEDOUT" ? `bd ${args.slice(0, 2).join(" ")} took over ${ms / 1000}s` : String(r.error.message || r.error) };
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}
const last = s => String(s || "").trim().split("\n").pop();
const fail = (args, r) => `bd ${args.filter(a => a !== "--readonly").slice(0, 2).join(" ")} failed: ${r.error || last(r.stderr || r.stdout) || `exit ${r.status}`}`;

// A bead id by shape: <prefix>-<base36>, with any .N child parts.
export const BEAD_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]*-[A-Za-z0-9]+(?:\.\d+)*$/;

// The issue prefix of the Beads database cwd reaches, telling "no Beads
// here" ({prefix: null}: "no beads database found", or no bd) from a bd that
// ran and failed ({error}).
export function prefixOf(cwd = process.cwd()) {
  const args = ["--readonly", "config", "get", "issue_prefix"];
  const r = bd(args, cwd, 10000);
  const p = (r.stdout || "").trim();
  if (r.status === 0 && /^[A-Za-z0-9_-]{1,40}$/.test(p)) return { prefix: p };
  if (/no beads database/i.test(`${r.stdout || ""}${r.stderr || ""}`) || r.error === "bd is not installed") return { prefix: null };
  return { prefix: null, error: fail(args, r) };
}

// Whether `s` is a bead id of the repo at cwd: the right shape and its
// prefix. "error" when bd is installed but could not say.
export function isBead(s, cwd = process.cwd()) {
  if (!BEAD_SHAPE.test(s) || !installed()) return false;
  const { prefix: p, error } = prefixOf(cwd);
  if (error) return "error";
  return !!p && s.startsWith(p + "-") && /^[a-z0-9]+(?:\.\d+)*$/.test(s.slice(p.length + 1));
}

// The beads bd knows among ids, as bd show --json gives them (an unknown id
// among known ones is skipped; none known is []). Throws when bd fails.
export function show(ids, cwd = process.cwd()) {
  const args = ["--readonly", "show", ...ids, "--json"];
  const r = bd(args, cwd);
  let v;
  try { v = JSON.parse((r.stdout || "").trim()); } catch { v = undefined; }
  if (r.status !== 0) {
    if (v && typeof v.error === "string" && /no issues found/.test(v.error)) return [];
    throw new Error(fail(args, r));
  }
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") return [v];
  throw new Error(`bd show did not return JSON`);
}
