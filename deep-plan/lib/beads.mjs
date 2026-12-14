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

// A bead id by shape: <prefix>-<base36>, with any .N child parts. The
// prefix takes what bd and crew accept: letters, digits, _ and -.
export const BEAD_SHAPE = /^[A-Za-z0-9_][A-Za-z0-9_-]*-[A-Za-z0-9]+(?:\.\d+)*$/;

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

// ---------------------------------------------------------------- plan sync
// A plan started from a bead names it in its spec, beads: {"epic": "<id>"}.
// go and done mark each increment in Beads after their own state change,
// deep-plan's state being the record: a child bead under the epic, set in
// progress on go and closed on done.

const parse = s => { try { return JSON.parse(String(s || "").trim()); } catch { return undefined; } };

// Who an increment's bead is assigned to: BD_ACTOR, as bd itself reads it,
// else the login.
export const actor = () => process.env.BD_ACTOR || process.env.USER || "deep-plan";

// The spec field's shape; [] when it is unset.
export function specProblems(b) {
  if (b === undefined) return [];
  if (!b || typeof b !== "object" || Array.isArray(b)) return ['beads: an object, {"epic": "<bead id>"}'];
  const errs = Object.keys(b).filter(k => k !== "epic").map(k => `beads.${k}: not a field (beads takes only epic)`);
  if (typeof b.epic !== "string" || !BEAD_SHAPE.test(b.epic)) errs.push('beads.epic: a bead id, <prefix>-<id>, like "repo-xnt"');
  return errs;
}

// With bd installed, the epic must be a bead of the repo at root. With no bd,
// only its shape is checked.
export function prefixProblem(epic, root) {
  if (!installed()) return null;
  const { prefix: p } = prefixOf(root);
  return p && !String(epic).startsWith(p + "-") ? `beads.epic: ${epic} is not a bead of this repo (its Beads prefix is ${p})` : null;
}

const marker = ctx => `deep-plan plan ${ctx.slug}, increment ${ctx.n}`;

// A child an earlier try made (bd created it, but its id never came back) is
// found by its description, so a retry does not make a second one.
function existingChild(b, ctx, cwd) {
  const r = bd(["--readonly", "list", "--parent", b.epic, "--all", "--limit", "0", "--json"], cwd);
  const v = r.status === 0 ? parse(r.stdout) : undefined;
  const hit = Array.isArray(v) && v.find(x => x && typeof x.id === "string" && x.description === marker(ctx));
  return hit ? hit.id : "";
}

function createChild(b, ctx, cwd) {
  const found = existingChild(b, ctx, cwd);
  if (found) return found;
  const args = ["create", `${ctx.planTitle || ctx.slug} · ${ctx.n}. ${ctx.title || "increment " + ctx.n}`.slice(0, 200),
    "--parent", b.epic, "-t", "task", "-d", marker(ctx), "--json"];
  const r = bd(args, cwd);
  const v = parse(r.stdout);
  if (r.status !== 0 || !v || typeof v.id !== "string") throw new Error(fail(args, r));
  return v.id;
}

function statusOf(id, cwd) {
  try { return (show([id], cwd).find(x => x && x.id === id) || {}).status || ""; } catch { return ""; }
}

// One step for increment ctx.n: "go" or "done". {ok, id, said} or
// {ok: false, id?, error, final?}; a child it created is in id either way.
// final: no retry can fix it (the bead is not open), so it is not kept.
export function act(action, b, ctx, cwd = process.cwd()) {
  let id = (b.children || {})[ctx.n] || "";
  try {
    if (!id) id = createChild(b, ctx, cwd);
  } catch (e) { return { ok: false, error: e.message }; }
  if (action === "go") {
    const args = ["update", id, "--status", "in_progress", "--assignee", actor(), "--if-status", "open", "--json"];
    const r = bd(args, cwd);
    if (r.status === 0) return { ok: true, id, said: `${id} in progress` };
    if (r.status === 13) {
      // Not open any more: already ours from an earlier try is done, anything
      // else is reported and left as it is.
      const st = statusOf(id, cwd);
      if (st === "in_progress") return { ok: true, id, said: `${id} already in progress` };
      return { ok: false, id, final: !!st, error: `${id} is ${st || "not open"}, not open: left as it is (bd exit 13)` };
    }
    return { ok: false, id, error: fail(args, r) };
  }
  const args = ["close", id, "--reason", `deep-plan ${ctx.slug}: increment ${ctx.n} done`, "--json"];
  const r = bd(args, cwd);
  if (r.status === 0) return { ok: true, id, said: `${id} closed` };
  return { ok: false, id, error: fail(args, r) };
}
