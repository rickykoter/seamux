// A repo's autonomy policy (ADR 0108): how far work on each path may go
// without a person.
//
//   .seamux/policy.json
//   { "default": "auto-go",
//     "paths": [{ "match": "docs/**", "level": "auto-merge", "fix": "off" }],
//     "scenarios": { "require": "auto-pr", "paths": ["app/ui/**"], "threshold": 0.8, "writer": "opus", "judge": "sonnet" },
//     "merge": { "method": "squash" } }
//
// Levels, lowest first:
//   supervised  a person says go to every increment
//   auto-go     increments follow on by themselves (a plan's go: auto); a
//               person opens and merges the PR
//   auto-pr     deep-plan ship opens the PR (or marks a draft ready)
//   auto-merge  deep-plan ship merges it once every gate passes
// Land write approvals stay a person's at every level.
//
// The policy is read from the base branch (origin/<base>, fetched), never
// the worktree, so a change cannot raise its own level: the way CODEOWNERS
// works. A repo with no policy keeps today's behavior, auto-go. A policy that
// cannot be read (the fetch failed, the file is not JSON, or it does not
// validate) falls to supervised, never higher.
//
// A path's level is the lowest of the entries that match it, else the
// default; a change's level is the lowest of its files'. scenarios.require
// is the lowest level at which ship acting alone needs a scenarios check;
// scenarios.paths, when set, limits that to a change touching a matching
// file (the ADR in docs/adr titled "Per-path require lives in
// scenarios.paths", from plan scenarios-true).
//
// `fix` (ship-watch), on the policy or on a paths entry, caps how far the
// watch on a shipped PR may go: off (no watch), diagnose (reruns and labels,
// pushes nothing) or fix (it may push fixes, and answer review comments when
// the plan asks). A plan opts in with its spec's ship.watch; the watch acts
// at the lower of the two. A file's cap is the lowest of its matching
// entries' fix (an entry without one takes the policy's), and a change's is
// the lowest of its files'. Nothing set caps nothing (fix), so only a policy
// entry lowers a plan's opt-in; an unreadable policy caps at diagnose.
//
// `observe` (ship-and-land), on the policy or on a paths entry, names a level
// above its `level` (or `default`) to watch: ship acts at the level and
// records what it would have done at observe, as evidence before raising it.
// A file's observed level is the lowest of its entries' observe-or-level; a
// change's is the lowest of its files'. Taking observe out is the whole undo.
import { spawnSync } from "node:child_process";
import { matchesGlob } from "./verify.mjs";

export const POLICY_REL = ".seamux/policy.json";
export const LEVELS = ["supervised", "auto-go", "auto-pr", "auto-merge"];
export const FIX_LEVELS = ["off", "diagnose", "fix"];
// What a plan's ship.watch may ask for, lowest first: fix+reviews is fix
// that also makes small fixes for review comments.
export const WATCH_LEVELS = ["off", "diagnose", "fix", "fix+reviews"];
export const WATCH_DEFAULT = "diagnose";
// The cap where nothing sets one, and where the policy cannot be read.
export const NO_FIX_CAP = "fix";
export const FALLBACK_FIX = "diagnose";
const fixRank = f => FIX_LEVELS.indexOf(f);
export const lowerFix = (a, b) => (fixRank(b) < fixRank(a) ? b : a);
// The watch's level: the plan's ask under the policy's cap. A cap of fix
// lets fix+reviews through; diagnose and off hold everything above them.
export function watchAt(ask, cap) {
  const want = WATCH_LEVELS.includes(ask) ? ask : WATCH_DEFAULT;
  if (cap === "fix") return want;
  return WATCH_LEVELS.indexOf(want) < WATCH_LEVELS.indexOf(cap) ? want : cap;
}
// A fix value a policy may hold, or why not: draft-pr was this field's old
// name for fix, set by nothing before the watch acted on it.
function fixProblem(at, f) {
  if (f === undefined || FIX_LEVELS.includes(f)) return "";
  if (f === "draft-pr") return `${at}: draft-pr is now fix (the watch pushes its fixes to the PR itself)`;
  return `${at}: one of ${FIX_LEVELS.join(", ")}`;
}
export const MERGE_METHODS = ["merge", "squash", "rebase"];
// Today's behavior, for a repo that has no policy.
export const NO_POLICY_LEVEL = "auto-go";
export const FALLBACK_LEVEL = "supervised";
const FETCH_TIMEOUT_MS = 20000;

export const rank = l => LEVELS.indexOf(l);
export const lowest = ls => ls.reduce((a, b) => (rank(b) < rank(a) ? b : a), LEVELS[LEVELS.length - 1]);
export const atLeast = (l, floor) => rank(l) >= rank(floor);

export function validatePolicy(p) {
  const errs = [];
  if (!p || typeof p !== "object" || Array.isArray(p)) return ["the policy is a JSON object"];
  for (const k of Object.keys(p)) if (!["default", "observe", "fix", "paths", "scenarios", "video", "merge", "proof", "$schema", "note"].includes(k)) errs.push(`${k}: not a policy field (default, observe, fix, paths, scenarios, video, merge, proof)`);
  if (!LEVELS.includes(p.default)) errs.push(`default: one of ${LEVELS.join(", ")}`);
  const fp = fixProblem("fix", p.fix);
  if (fp) errs.push(fp);
  const above = (at, o, l) => {
    if (o === undefined) return;
    if (!LEVELS.includes(o)) errs.push(`${at}: one of ${LEVELS.join(", ")}`);
    else if (LEVELS.includes(l) && rank(o) <= rank(l)) errs.push(`${at}: a level above ${l}, the one ship acts at`);
  };
  above("observe", p.observe, p.default);
  if (p.paths !== undefined) {
    if (!Array.isArray(p.paths)) errs.push("paths: a list of { match, level, fix? }");
    else p.paths.forEach((e, i) => {
      const at = `paths[${i}]`;
      if (!e || typeof e !== "object") { errs.push(`${at}: an object`); return; }
      const m = Array.isArray(e.match) ? e.match : [e.match];
      if (!m.length || m.some(x => typeof x !== "string" || !x.trim())) errs.push(`${at}.match: a glob, or a list of globs`);
      if (!LEVELS.includes(e.level)) errs.push(`${at}.level: one of ${LEVELS.join(", ")}`);
      const ef = fixProblem(`${at}.fix`, e.fix);
      if (ef) errs.push(ef);
      above(`${at}.observe`, e.observe, e.level);
      for (const k of Object.keys(e)) if (!["match", "level", "observe", "fix", "note"].includes(k)) errs.push(`${at}.${k}: not a path field (match, level, observe, fix)`);
    });
  }
  const s = p.scenarios;
  if (s !== undefined) {
    if (!s || typeof s !== "object") errs.push("scenarios: an object");
    else {
      if (s.require !== undefined && typeof s.require !== "boolean" && !LEVELS.includes(s.require))
        errs.push(`scenarios.require: true (at auto-pr and above), false, or the lowest level that needs them`);
      if (s.threshold !== undefined && !(typeof s.threshold === "number" && s.threshold >= 0 && s.threshold <= 1))
        errs.push("scenarios.threshold: a number from 0 to 1");
      for (const k of ["writer", "judge"]) if (s[k] !== undefined && (typeof s[k] !== "string" || !s[k].trim())) errs.push(`scenarios.${k}: a model name`);
      if (s.paths !== undefined && (!Array.isArray(s.paths) || !s.paths.length || s.paths.some(g => typeof g !== "string" || !g.trim())))
        errs.push("scenarios.paths: a list of globs (a change touching one needs a scenarios check), or left out for every path");
    }
  }
  const v = p.video;
  if (v !== undefined) {
    if (!v || typeof v !== "object" || Array.isArray(v)) errs.push("video: an object, { paths: [globs] }");
    else {
      if (!Array.isArray(v.paths) || !v.paths.length || v.paths.some(g => typeof g !== "string" || !g.trim()))
        errs.push("video.paths: a list of globs (a plan touching one waits on a person's look at a video before its delivery review)");
      for (const k of Object.keys(v)) if (!["paths", "note"].includes(k)) errs.push(`video.${k}: not a video field (paths)`);
    }
  }
  errs.push(...proofProblems(p.proof));
  if (p.merge !== undefined && (!p.merge || typeof p.merge !== "object" || (p.merge.method !== undefined && !MERGE_METHODS.includes(p.merge.method))))
    errs.push(`merge.method: one of ${MERGE_METHODS.join(", ")}`);
  return errs;
}

// Where and whether a plan's proof is posted (plan pr-proof-detail):
// proof.attach says whether a post asks a person first (ask, the default)
// or goes when the PR opens and on each push (on-pr); proof.destinations
// lists where it goes, the PR alone when left out.
export const PROOF_ATTACH = ["ask", "on-pr"];
export const DESTINATION_KINDS = ["pr", "shortcut", "jira", "notion", "command"];
const DEST_FIELDS = { pr: [], shortcut: [], jira: [], notion: ["parent"], command: ["run"] };
export function proofProblems(v) {
  if (v === undefined) return [];
  if (!v || typeof v !== "object" || Array.isArray(v)) return ["proof: an object, { attach, destinations }"];
  const errs = [];
  for (const k of Object.keys(v)) if (!["attach", "destinations", "note"].includes(k)) errs.push(`proof.${k}: not a proof field (attach, destinations)`);
  if (v.attach !== undefined && !PROOF_ATTACH.includes(v.attach)) errs.push(`proof.attach: one of ${PROOF_ATTACH.join(", ")}`);
  if (v.destinations !== undefined) {
    if (!Array.isArray(v.destinations) || !v.destinations.length) errs.push("proof.destinations: a list of { kind, ... }, at least one");
    else v.destinations.forEach((d, i) => {
      const at = `proof.destinations[${i}]`;
      if (!d || typeof d !== "object" || !DESTINATION_KINDS.includes(d.kind)) { errs.push(`${at}.kind: one of ${DESTINATION_KINDS.join(", ")}`); return; }
      for (const k of Object.keys(d)) if (!["kind", "note", ...DEST_FIELDS[d.kind]].includes(k)) errs.push(`${at}.${k}: not a ${d.kind} field${DEST_FIELDS[d.kind].length ? ` (${DEST_FIELDS[d.kind].join(", ")})` : ""}`);
      for (const k of DEST_FIELDS[d.kind]) if (typeof d[k] !== "string" || !d[k].trim()) errs.push(`${at}.${k}: required text`);
    });
    // One of each kind: the landing record keeps an entry per kind.
    if (Array.isArray(v.destinations)) for (const k of DESTINATION_KINDS)
      if (v.destinations.filter(d => d && d.kind === k).length > 1) errs.push(`proof.destinations: ${k} at most once`);
  }
  return errs;
}
// The proof setting as ship and proof act on it: { attach, destinations }.
export function proofSetting(pol) {
  const v = (pol && pol.source === "base" && pol.policy && pol.policy.proof) || {};
  return { attach: v.attach || "ask", destinations: v.destinations && v.destinations.length ? v.destinations : [{ kind: "pr" }] };
}

const git = (root, ...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8", timeout: FETCH_TIMEOUT_MS });

// The base branch, as a ref the policy is read from: origin's HEAD, else
// origin/main or origin/master, else a local main or master (a repo with no
// remote). null when there is none.
// One git call for all five (render and status read this on every run): the
// refs that exist and point at a commit, and what origin/HEAD names.
const BASE_REFS = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master",
  "refs/heads/main", "refs/heads/master"];
export function baseOf(root) {
  const r = git(root, "for-each-ref", "--format=%(refname)%00%(symref)%00%(objecttype)", ...BASE_REFS);
  if (r.status !== 0) return null;
  const refs = new Map(r.stdout.split("\n").filter(Boolean).map(l => { const [n, sym, type] = l.split("\0"); return [n, { sym, type }]; }));
  const head = refs.get("refs/remotes/origin/HEAD");
  if (head && head.sym) return head.sym.replace(/^refs\/remotes\//, "");
  for (const n of BASE_REFS.slice(1))
    if (refs.get(n)?.type === "commit") return n.replace(/^refs\/(remotes|heads)\//, "");
  return null;
}

// The policy as the base branch holds it.
// { source: "base" | "none" | "unreadable", ref, policy, why, fallback }
// fetch: false reads the ref as it is locally (status, the board); render and
// ship fetch first, and a failed fetch is unreadable.
export function readPolicy(root, { fetch = true, base } = {}) {
  const ref = base || baseOf(root);
  if (!ref) return { source: "none", ref: "", policy: null, why: "no base branch to read a policy from" };
  if (fetch && ref.startsWith("origin/")) {
    const f = git(root, "fetch", "--quiet", "origin", ref.slice("origin/".length));
    if (f.status !== 0)
      return { source: "unreadable", ref, policy: null, why: `could not fetch ${ref} (${(f.stderr || f.error && f.error.message || "").trim().split("\n").pop() || "git fetch failed"})` };
  }
  const show = git(root, "show", `${ref}:${POLICY_REL}`);
  if (show.status !== 0) {
    const missing = /does not exist|exists on disk, but not in|not in '|path '.*' does not exist/i.test(show.stderr || "");
    if (missing) return { source: "none", ref, policy: null, why: `${ref} has no ${POLICY_REL}` };
    return { source: "unreadable", ref, policy: null, why: `could not read ${ref}:${POLICY_REL} (${(show.stderr || "").trim().split("\n").pop()})` };
  }
  let p;
  try { p = JSON.parse(show.stdout); }
  catch (e) { return { source: "unreadable", ref, policy: null, why: `${ref}:${POLICY_REL} is not JSON (${e.message})` }; }
  const errs = validatePolicy(p);
  if (errs.length) return { source: "unreadable", ref, policy: null, why: `${ref}:${POLICY_REL}: ${errs.join("; ")}`, errors: errs };
  return { source: "base", ref, policy: p, why: `${ref}:${POLICY_REL}` };
}

// One path's level and the entry that set it, and its observed level and the
// entry that set that, and its fix cap and what set it: { level, by, fix,
// fixBy, observe, observeBy }. observe is the level itself where nothing
// observes higher.
export function levelOf(pol, file) {
  if (!pol || pol.source === "none") return { level: NO_POLICY_LEVEL, by: "no policy", fix: NO_FIX_CAP, fixBy: "no policy", observe: NO_POLICY_LEVEL, observeBy: "no policy" };
  if (pol.source !== "base") return { level: FALLBACK_LEVEL, by: pol.why, fix: FALLBACK_FIX, fixBy: pol.why, observe: FALLBACK_LEVEL, observeBy: pol.why };
  const p = pol.policy;
  const top = p.fix || NO_FIX_CAP, topBy = p.fix ? "the policy's fix" : "no fix set";
  const hits = (p.paths || []).filter(e => (Array.isArray(e.match) ? e.match : [e.match]).some(g => matchesGlob(file, g)));
  if (!hits.length) return { level: p.default, by: "default", fix: top, fixBy: topBy, observe: p.observe || p.default, observeBy: "default" };
  const low = hits.reduce((a, b) => (rank(b.level) < rank(a.level) ? b : a));
  const seen = e => e.observe || e.level;
  const lowSeen = hits.reduce((a, b) => (rank(seen(b)) < rank(seen(a)) ? b : a));
  // An entry without fix takes the policy's; the lowest of the entries wins.
  const capOf = e => e.fix || top;
  const lowFix = hits.reduce((a, b) => (fixRank(capOf(b)) < fixRank(capOf(a)) ? b : a));
  return { level: low.level, by: [].concat(low.match).join(", "), fix: capOf(lowFix), fixBy: lowFix.fix ? [].concat(lowFix.match).join(", ") : topBy,
    observe: seen(lowSeen), observeBy: [].concat(lowSeen.match).join(", ") };
}

// A set of files' level: the lowest, and the file that set it. No files is
// the default (or the fallback when the policy is unreadable).
export function changeLevel(pol, files) {
  const list = [...new Set((files || []).filter(Boolean))];
  if (!list.length) {
    const l = levelOf(pol, "");
    const base = pol && pol.source === "base";
    const lv = base ? pol.policy.default : l.level;
    return { level: lv, file: "", by: base ? "default" : l.by,
      observe: base ? (pol.policy.observe || lv) : l.observe, observeFile: "", observeBy: base ? "default" : l.observeBy,
      fix: l.fix, fixFile: "", fixBy: l.fixBy };
  }
  let best = null, seen = null, cap = null;
  for (const f of list) {
    const l = levelOf(pol, f);
    if (!best || rank(l.level) < rank(best.level)) best = { ...l, file: f };
    if (!seen || rank(l.observe) < rank(seen.observe)) seen = { observe: l.observe, observeFile: f, observeBy: l.observeBy };
    if (!cap || fixRank(l.fix) < fixRank(cap.fix)) cap = { fix: l.fix, fixFile: f, fixBy: l.fixBy };
  }
  return { ...best, ...seen, ...cap };
}

// The lowest level at which the policy wants a scenarios check, or null.
export function scenariosRequiredAt(pol) {
  const s = pol && pol.source === "base" && pol.policy.scenarios;
  if (!s || s.require === undefined || s.require === false) return null;
  return s.require === true ? "auto-pr" : s.require;
}

// The globs that limit where scenarios are required, or null for every path.
export function scenariosPaths(pol) {
  const s = pol && pol.source === "base" && pol.policy.scenarios;
  return s && Array.isArray(s.paths) && s.paths.length ? s.paths : null;
}
// The globs under which a plan waits on a person's look at a video before
// its delivery review, or null. From the base branch only, as every field.
export function videoPaths(pol) {
  const v = pol && pol.source === "base" && pol.policy.video;
  return v && Array.isArray(v.paths) && v.paths.length ? v.paths : null;
}
// The video globs a plan of these files touches, or null when it touches
// none (or the policy sets none).
export function videoNeededFor(pol, files) {
  const globs = videoPaths(pol);
  if (!globs || !files || !files.length) return null;
  const hit = globs.filter(g => files.some(f => coversGlob(f, g)));
  return hit.length ? hit : null;
}
// A file matches the glob, or a plan's directory path holds files it would
// match: "app/ui" or "app" against "app/ui/**".
function coversGlob(file, glob) {
  if (matchesGlob(file, glob)) return true;
  // A plan path that is itself a pattern, or the whole repo, may hold a
  // matching file: it counts as matching.
  if (/[*?[{]/.test(String(file)) || /^\.?\/?$/.test(String(file))) return true;
  const dir = String(file).replace(/\/+$/, "");
  if (!dir) return false;
  if (matchesGlob(`${dir}/x`, glob) || glob.startsWith(`${dir}/`)) return true;
  // The glob's fixed part, up to its first wildcard: a directory inside it,
  // or holding it, may hold a matching file (app against app/*/ui/**).
  const k = glob.search(/[*?[{]/);
  const pre = k < 0 ? glob : glob.slice(0, k);
  return pre.startsWith(`${dir}/`) || `${dir}/`.startsWith(pre.replace(/[^/]*$/, ""));
}
// The lowest level that needs a scenarios check for a change of these files:
// scenariosRequiredAt, unless scenarios.paths is set and no file matches it.
// Files that could not be read (null), or none listed, are treated as
// matching: what a plan may change is not narrowed by what it left out.
export function scenariosRequiredFor(pol, files) {
  const at = scenariosRequiredAt(pol);
  const globs = scenariosPaths(pol);
  if (!at || !globs || files == null || !files.length) return at;
  return files.some(f => globs.some(g => coversGlob(f, g))) ? at : null;
}

export const mergeMethod = pol => (pol && pol.source === "base" && pol.policy.merge && pol.policy.merge.method) || "squash";

// The files a branch changes against its base: committed since the merge base.
export function branchFiles(root, ref) {
  const mb = git(root, "merge-base", "HEAD", ref);
  if (mb.status !== 0) return null;
  // --no-renames: a file moved out of a supervised path is its old path too
  // (a delete there), not only its new one.
  const d = git(root, "diff", "--no-renames", "--name-only", mb.stdout.trim(), "HEAD");
  return d.status === 0 ? d.stdout.split("\n").map(s => s.trim()).filter(Boolean) : null;
}

// What `policy show` prints, as lines.
export function describe(pol, files = []) {
  const out = [];
  if (pol.source === "none") out.push(`no policy (${pol.why}): every path is ${NO_POLICY_LEVEL}, as before policies`);
  else if (pol.source === "unreadable") out.push(`policy unreadable: ${pol.why}; every path falls to ${FALLBACK_LEVEL}`);
  else {
    const p = pol.policy;
    out.push(`policy from ${pol.ref}: default ${p.default}${p.observe ? ` (observe ${p.observe})` : ""}` +
      `; the watch's fix cap ${p.fix ? p.fix : `${NO_FIX_CAP} (none set)`}`);
    for (const e of p.paths || []) out.push(`  ${[].concat(e.match).join(", ")}  ${e.level}${e.observe ? ` (observe ${e.observe})` : ""}` +
      `${e.fix ? `  (fix: ${e.fix})` : ""}`);
    const req = scenariosRequiredAt(pol);
    const globs = scenariosPaths(pol);
    if (req) out.push(`  scenarios required at ${req} and above${globs ? ` for a change touching ${globs.join(", ")}` : ""}` +
      `${p.scenarios.threshold !== undefined ? `, threshold ${p.scenarios.threshold}` : ""}`);
    const vg = videoPaths(pol);
    if (vg) out.push(`  a video look before the delivery review for a plan touching ${vg.join(", ")}`);
    out.push(`  merges by ${mergeMethod(pol)}`);
    const ps = proofSetting(pol);
    out.push(`  proof ${ps.attach === "on-pr" ? "posts when the PR opens and on each push" : "asks a person before each post"}, to ${ps.destinations.map(d => d.kind).join(", ")}`);
  }
  for (const f of files) {
    const l = levelOf(pol, f);
    const req = scenariosRequiredFor(pol, [f]);
    out.push(`${f}: ${l.level} (${l.by})${l.observe !== l.level ? `; observed at ${l.observe} (${l.observeBy})` : ""}` +
      `${req && atLeast(l.level, req) ? `; needs a scenarios check (at ${req} and above)` : ""}` +
      `${l.fix !== NO_FIX_CAP ? `; the watch goes no further than ${l.fix} (${l.fixBy})` : ""}`);
  }
  return out;
}
