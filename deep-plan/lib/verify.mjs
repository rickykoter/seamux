// .seamux/verify.json — how a project proves a change works.
//
// A recipe is a check the engine can run: a test suite, an e2e run against a
// deployed preview, a query against an observability stack. Recipes live
// beside the code they verify, the way a project owns its package.json or
// go.mod, so a monorepo keeps one file per project and they move with it.
//
//   { "recipes": [
//       { "id": "unit", "kind": "test", "run": "npm test",
//         "match": ["src/**"], "default": true },
//       { "id": "e2e", "kind": "e2e", "tier": "expensive", "steps": [
//           { "acquire": "git push -u origin HEAD", "note": "opens a preview" },
//           { "wait": "scripts/preview-url.sh", "export": "BASE_URL", "timeout": 1200 },
//           { "run": "npx playwright test" } ] } ] }
//
// RESOLUTION. A file lands on the config of its nearest ancestor directory
// holding `.seamux/verify.json`. The root's recipes are inherited unless that
// config redefines the same id; configs in between are not. `match` globs and
// `cwd` are relative to the directory holding the config — the project — so
// `match: ["src/**"]` in apps/web/ means apps/web/src/**.
//
// TRUST. Every step is a shell command read out of the working tree. Running
// a repo's recipes is trusting it the way you trust its Makefile. `verify
// resolve` prints what would apply without running anything.
//
// The glob matcher is copied from restack/lib/config.mjs rather than imported:
// each plugin installs from its own source directory, so deep-plan cannot
// reach restack's lib at runtime (ADR 0004).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { resolveSeamux } from "./host.mjs";

export const VERIFY_REL = path.join(".seamux", "verify.json");
export const RECIPE_KINDS = ["test", "e2e", "observability", "browser", "land"];
// A land recipe is not a check: it runs after a merge, in the repo's kept
// checkout (lib/land.mjs). Plan check resolution never picks one, and its
// steps are run and wait only, each a stage the engine times.
export const LAND_STEP_KINDS = ["run", "wait"];
// The variables every land step sees, beside what earlier steps export.
export const LAND_VARS = ["MERGE_SHA", "PR", "REPO"];
const STAGE_RE = /^[a-z0-9][a-z0-9 ._-]{0,39}$/i;
export const TIERS = ["cheap", "expensive"];
// Order is part of the protocol: acquire steps (a person's) first; then
// claim, wait and run in any order (claim an env, deploy, watch the job);
// then at most one browser step, last. See validateRecipe.
export const STEP_KINDS = ["acquire", "claim", "wait", "run", "browser"];
const LOCK_RE = /^[a-z0-9][a-z0-9:._/-]*$/i;
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const ENV_RE = /^[A-Z_][A-Z0-9_]*$/;
// Seconds. A recipe's timeout bounds each run step; a wait step has its own,
// because a deploy is slower than a test suite and polls rather than runs.
export const DEFAULT_TIMEOUT = 900;
// What a recipe may say it does to the machine, for the agent deciding
// whether to run it and for check list. kills-process needs a scope (what
// it kills), since a broad pkill reaches other worktrees' servers.
export const SIDE_EFFECTS = ["writes-db", "kills-process", "network", "writes-qa", "writes-files"];
export const USE_MODES = ["exclusive", "shared"];
// Every field a recipe may carry. Anything else is a warning, so a typo or a
// field from a newer engine is named rather than dropped without a word.
// Keys starting with $ are comments.
export const RECIPE_FIELDS = ["id", "kind", "name", "tier", "match", "default", "cwd", "timeout", "run", "steps",
  "note", "brief", "scripts", "uses", "env", "prereqs", "sideEffects", "noFix", "evidence", "outputs", "pack", "window"];
// `pack` is "<name>@<version>": the pack that merged the recipe in
// (lib/pack.mjs). It says where a recipe came from and changes nothing that
// runs, so it is never normalized into the recipe or hashed.
const PACK_RE = /^[a-z0-9][a-z0-9._-]*@[0-9A-Za-z][0-9A-Za-z.+-]*$/;
// ${worktree} and ${slot}, expanded by check run before the steps start.
export const ENV_TOKENS = ["worktree", "slot"];
export const DEFAULT_WAIT = { timeout: 1200, interval: 15 };

// -------------------------------------------------------------- globs
// A small matcher rather than a dependency: `**`, `*`, `?`, and a bare
// directory prefix meaning everything under it. Paths are forward-slashed and
// relative to the directory the glob was written in.
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` may match nothing at all, so `**/x` also matches a top-level x.
        if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
        else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
}

// Compiled once per glob: a scope is matched against every file in a repo.
const GLOB_RES = new Map();
export function matchesGlob(p, glob) {
  let re = GLOB_RES.get(glob);
  if (!re) { re = globToRegExp(glob); if (GLOB_RES.size > 4096) GLOB_RES.clear(); GLOB_RES.set(glob, re); }
  if (re.test(p)) return true;
  // A directory named on its own covers its contents: "protobuf" == "protobuf/**".
  if (!glob.includes("*") && p.startsWith(glob.replace(/\/$/, "") + "/")) return true;
  return false;
}

// -------------------------------------------------------------- load

const posix = p => p.split(path.sep).join("/");

// A recipe as the engine runs it: every field present, `run` shorthand
// expanded to one step, `match` always an array. Invalid input is kept as
// written so the error can name it; `validateRecipe` says what is wrong.
function normalizeRecipe(r) {
  const steps = Array.isArray(r.steps) ? r.steps.map(normalizeStep)
    : (r.run !== undefined ? [normalizeStep({ run: r.run })] : []);
  // A browser run drives a page while the Dock watches it, so it runs detached
  // like a remote one: the page's filmstrip fills while the run goes on.
  const remote = steps.some(s => ["acquire", "claim", "wait", "browser"].includes(s.kind));
  return {
    id: r.id === undefined ? "" : String(r.id),
    kind: r.kind || "test",
    name: r.name || String(r.id || ""),
    // A recipe that waits on a deploy can outlast any foreground command, so
    // it runs detached unless the author says otherwise (and validation then
    // refuses that, rather than let an inline run hang).
    tier: r.tier || (remote ? "expensive" : "cheap"),
    match: r.match === undefined ? [] : (Array.isArray(r.match) ? r.match : [r.match]),
    default: r.default === true,
    cwd: r.cwd === undefined ? "." : r.cwd,
    timeout: r.timeout === undefined ? DEFAULT_TIMEOUT : r.timeout,
    steps,
    note: r.note || "",
    // For the agent, not the runner: what the check runs against and how to
    // extend or repair its scripts. Shown by check list and with a failure.
    brief: typeof r.brief === "string" ? r.brief : (r.brief === undefined ? "" : r.brief),
    // The setup files the recipe's steps depend on (a Playwright seed, a Hurl
    // file), so the surfaces can flag edits to them as they flag the script's.
    scripts: r.scripts === undefined ? [] : r.scripts,
    // Shared resources the run needs, locked by check run for its length:
    // [{ resource, mode: exclusive|shared }].
    uses: Array.isArray(r.uses) ? r.uses.map(u => (u && typeof u === "object") ? { resource: u.resource, mode: u.mode === undefined ? "exclusive" : u.mode } : u) : (r.uses === undefined ? [] : r.uses),
    // Env for every step; values may hold ${worktree} and ${slot}.
    env: r.env === undefined ? {} : r.env,
    // What must be up before the run, each probed first: [{ name, probe }].
    prereqs: r.prereqs === undefined ? [] : r.prereqs,
    // What the run does to the machine: names from SIDE_EFFECTS, or
    // { effect, scope } (kills-process needs the scope).
    sideEffects: Array.isArray(r.sideEffects) ? r.sideEffects.map(e => typeof e === "string" ? { effect: e } : e) : (r.sideEffects === undefined ? [] : r.sideEffects),
    // A check that must not rewrite tracked files (a linter run without --fix).
    noFix: r.noFix === undefined ? false : r.noFix,
    // Where the recipe's command was found (CI config, a README): for people.
    // A string, or a list of them as verify init drafts it.
    evidence: r.evidence === undefined ? "" : r.evidence,
    // A land recipe's outputs: { version: { expect, live }, links: [{ label,
    // url }] }, strings that may name $VARS. Present only when given, so
    // every other recipe keeps its hash.
    ...(r.outputs !== undefined ? { outputs: r.outputs } : {}),
    // An observability recipe's window (ship-watch): kept only when given,
    // so every other recipe keeps its hash.
    ...(r.window !== undefined ? { window: r.window } : {}),
    _raw: r,
  };
}

function normalizeStep(s) {
  const kinds = STEP_KINDS.filter(k => s && s[k] !== undefined);
  const kind = kinds.length === 1 ? kinds[0] : "";
  // A claim that only asks a person has no command: `"claim": null` (or "").
  const out = { kind, command: kind ? (kind === "claim" && (s[kind] === null || s[kind] === "") ? "" : s[kind]) : "",
    note: (s && s.note) || "" };
  if (s && s.export !== undefined) out.export = s.export;
  // A land recipe's step: the stage it is drawn as, and whether it writes to
  // an outside system (and so waits for the person's first approval).
  if (s && s.stage !== undefined) out.stage = s.stage;
  if (s && s.writes !== undefined) out.writes = s.writes;
  if (kind === "claim") for (const f of ["ask", "choices", "lock", "release"]) if (s[f] !== undefined) out[f] = s[f];
  if (kind === "wait" || kind === "claim") {
    out.timeout = s.timeout === undefined ? DEFAULT_WAIT.timeout : s.timeout;
    out.interval = s.interval === undefined ? DEFAULT_WAIT.interval : s.interval;
  } else if (s && s.timeout !== undefined) out.timeout = s.timeout;
  if (kinds.length !== 1) out._kinds = kinds;
  return out;
}

// A relative path that stays inside the directory it is read from.
const insideProject = p => typeof p === "string" && !!p.trim() && !path.isAbsolute(p) &&
  !posix(path.normalize(p)).startsWith("..");

function validateRecipe(r, i) {
  const errs = [];
  const label = `recipe ${r.id ? `"${r.id}"` : `#${i + 1}`}`;
  const raw = r._raw;
  if (!r.id) errs.push(`${label}: id is required`);
  else if (!ID_RE.test(r.id)) errs.push(`${label}: id must be letters, digits, dot, dash or underscore`);
  if (!RECIPE_KINDS.includes(r.kind)) errs.push(`${label}: kind must be one of ${RECIPE_KINDS.join("|")}`);
  if (!TIERS.includes(r.tier)) errs.push(`${label}: tier must be cheap|expensive`);
  if (raw.run !== undefined && raw.steps !== undefined) errs.push(`${label}: give run or steps, not both`);
  if (!r.steps.length) errs.push(`${label}: nothing to run — give run or steps`);
  if (r.match.some(g => typeof g !== "string" || !g.trim())) errs.push(`${label}: match must be glob strings`);
  if (raw.default !== undefined && typeof raw.default !== "boolean") errs.push(`${label}: default must be true or false`);
  if (raw.pack !== undefined && !(typeof raw.pack === "string" && PACK_RE.test(raw.pack))) errs.push(`${label}: pack is "<name>@<version>", the pack that added it`);
  if (typeof r.cwd !== "string" || path.isAbsolute(r.cwd) || posix(path.normalize(r.cwd)).startsWith(".."))
    errs.push(`${label}: cwd must be a path inside the project`);
  if (!(typeof r.timeout === "number" && r.timeout > 0)) errs.push(`${label}: timeout must be a positive number of seconds`);
  // Order is the protocol: what the human does (acquire) comes first, so
  // `check run --from wait` resumes right after it; then waits and runs in
  // any order (claim an env, deploy, watch the job); then one browser step,
  // last, because it is what proves the change.
  let pastAcquire = false;
  const browsers = r.steps.filter(s => s.kind === "browser").length;
  if (browsers > 1) errs.push(`${label}: at most one browser step`);
  if (r.kind === "browser" && !browsers) errs.push(`${label}: a browser recipe ends with a browser step`);
  if (browsers && r.kind !== "browser") errs.push(`${label}: a browser step belongs in a recipe of kind browser`);
  if (raw.brief !== undefined && typeof raw.brief !== "string") errs.push(`${label}: brief must be a string`);
  if (raw.scripts !== undefined && !(Array.isArray(raw.scripts) && raw.scripts.every(insideProject)))
    errs.push(`${label}: scripts must be a list of paths inside the project`);
  if (!Array.isArray(r.uses)) errs.push(`${label}: uses must be a list of { resource, mode }`);
  else r.uses.forEach((u, k) => {
    if (!u || typeof u !== "object" || !(typeof u.resource === "string" && LOCK_RE.test(u.resource)))
      errs.push(`${label}: uses ${k + 1} needs a resource named like port:5432 or test-db`);
    else if (!USE_MODES.includes(u.mode)) errs.push(`${label}: uses ${k + 1} mode must be exclusive or shared`);
  });
  if (!r.env || typeof r.env !== "object" || Array.isArray(r.env)) errs.push(`${label}: env must be an object of NAME: value`);
  else for (const [k, v] of Object.entries(r.env)) {
    if (!ENV_RE.test(k)) errs.push(`${label}: env name ${JSON.stringify(k)} must be A-Z, 0-9 and _`);
    else if (typeof v !== "string") errs.push(`${label}: env ${k} must be a string`);
    else for (const m of v.matchAll(/\$\{([^}]*)\}/g))
      if (!ENV_TOKENS.includes(m[1])) errs.push(`${label}: env ${k} uses \${${m[1]}}; the tokens are \${worktree} and \${slot}`);
  }
  if (!Array.isArray(r.prereqs)) errs.push(`${label}: prereqs must be a list of { name, probe }`);
  else r.prereqs.forEach((q, k) => {
    if (!q || typeof q !== "object" || typeof q.name !== "string" || !q.name.trim() || typeof q.probe !== "string" || !q.probe.trim())
      errs.push(`${label}: prereq ${k + 1} needs a name and a probe command`);
  });
  if (!Array.isArray(r.sideEffects)) errs.push(`${label}: sideEffects must be a list`);
  else r.sideEffects.forEach((e, k) => {
    if (!e || typeof e !== "object" || !SIDE_EFFECTS.includes(e.effect))
      errs.push(`${label}: sideEffect ${k + 1} must be one of ${SIDE_EFFECTS.join(", ")}`);
    else if (e.scope !== undefined && (typeof e.scope !== "string" || !e.scope.trim()))
      errs.push(`${label}: sideEffect ${e.effect} scope must be a non-empty string`);
    else if (e.effect === "kills-process" && e.scope === undefined)
      errs.push(`${label}: kills-process needs a scope saying what it kills, e.g. { "effect": "kills-process", "scope": "this worktree's puma" }`);
  });
  if (typeof r.noFix !== "boolean") errs.push(`${label}: noFix must be true or false`);
  if (!(typeof r.evidence === "string" || (Array.isArray(r.evidence) && r.evidence.every(e => typeof e === "string"))))
    errs.push(`${label}: evidence must be a string or a list of strings`);
  r.steps.forEach((s, k) => {
    const at = `${label} step ${k + 1}`;
    if (!s.kind) {
      errs.push(`${at}: needs exactly one of ${STEP_KINDS.join("|")}` +
        (s._kinds && s._kinds.length ? ` (has ${s._kinds.join(" and ")})` : ""));
      return;
    }
    const askOnly = s.kind === "claim" && s.command === "" && typeof s.ask === "string" && !!s.ask.trim();
    if (!askOnly && (typeof s.command !== "string" || !s.command.trim()))
      errs.push(`${at}: ${s.kind} must be a command string` + (s.kind === "claim" ? " (or null with an ask)" : ""));
    if (s.kind === "claim") {
      for (const f of ["ask", "choices", "release"])
        if (s[f] !== undefined && (typeof s[f] !== "string" || !s[f].trim())) errs.push(`${at}: ${f} must be a non-empty string`);
      if (s.lock !== undefined && !(typeof s.lock === "string" && LOCK_RE.test(s.lock)))
        errs.push(`${at}: lock must be a name like port:5432 or qa-env`);
      if (s.ask !== undefined && s.export === undefined) errs.push(`${at}: a claim that asks needs an export to name the answer`);
      if (s.choices !== undefined && s.ask === undefined) errs.push(`${at}: choices are what a person picks from, so they need an ask`);
    }
    if (s.kind === "acquire" && pastAcquire)
      errs.push(`${at}: acquire after ${r.steps[k - 1].kind} — a person's acquire steps come first`);
    if (s.kind !== "acquire") pastAcquire = true;
    if (s.kind === "browser") {
      if (k !== r.steps.length - 1) errs.push(`${at}: the browser step comes last`);
      if (typeof s.command === "string" && s.command.trim() && !(insideProject(s.command) && /\.[cm]?js$/.test(s.command)))
        errs.push(`${at}: browser names a .js script by its path inside the project`);
      if (s.export !== undefined) errs.push(`${at}: a browser step is last, so there is nothing to export to`);
    }
    if (s.export !== undefined) {
      if (s.kind === "acquire") errs.push(`${at}: an acquire step is run by a person, so it cannot export`);
      else if (typeof s.export !== "string" || !ENV_RE.test(s.export))
        errs.push(`${at}: export must be an env var name (A-Z, 0-9, _)`);
    }
    if (s.timeout !== undefined && !(typeof s.timeout === "number" && s.timeout > 0))
      errs.push(`${at}: timeout must be a positive number of seconds`);
    if ((s.kind === "wait" || s.kind === "claim") && !(typeof s.interval === "number" && s.interval > 0))
      errs.push(`${at}: interval must be a positive number of seconds`);
  });
  // On any other kind, outputs, stage and writes mean nothing; load() warns
  // about them (landOnly) rather than refuse the file.
  if (r.kind === "land") errs.push(...validateLand(r, label));
  // How long the watch reruns an observability recipe after its merge
  // lands (ship-watch): whole seconds, on that kind only.
  if (r.window !== undefined) {
    if (r.kind !== "observability") errs.push(`${label}: window is for an observability recipe (how long the watch reruns it after a landing)`);
    else if (!(Number.isInteger(r.window) && r.window > 0)) errs.push(`${label}: window must be a positive whole number of seconds`);
  }
  if (r.steps.length && !r.steps.some(s => s.kind === "run" || s.kind === "browser"))
    errs.push(`${label}: needs a run or browser step — waiting on a deploy proves nothing until something runs against it`);
  if (r.tier === "cheap" && r.steps.some(s => s.kind === "acquire" || s.kind === "wait" || s.kind === "claim"))
    errs.push(`${label}: a recipe with acquire, claim or wait steps must be expensive — a deploy wait outlasts an inline run`);
  return errs;
}

// What a land recipe may hold, past what every recipe is checked for. Its
// steps are run and wait only: a claim's or a lock's hold would end with
// each stage, and nothing after a merge is a person's acquire. It is never a
// default check and takes no uses. Outputs may name only the built-in
// variables and what a step exports.
function validateLand(r, label) {
  const errs = [];
  if (r._raw.default === true) errs.push(`${label}: a land recipe is never a default check`);
  if (Array.isArray(r.uses) && r.uses.length) errs.push(`${label}: a land recipe takes no uses (a lock would end with each stage)`);
  const exported = new Set(LAND_VARS);
  r.steps.forEach((s, k) => {
    const at = `${label} step ${k + 1}`;
    if (s.kind && !LAND_STEP_KINDS.includes(s.kind)) errs.push(`${at}: a land recipe's steps are run or wait, not ${s.kind}`);
    if (s.stage !== undefined && !(typeof s.stage === "string" && STAGE_RE.test(s.stage)))
      errs.push(`${at}: stage must be a short name (letters, digits, space, dot, dash; up to 40)`);
    if (s.writes !== undefined && typeof s.writes !== "boolean") errs.push(`${at}: writes must be true or false`);
    if (typeof s.export === "string") exported.add(s.export);
  });
  const o = r.outputs;
  if (o === undefined) return errs;
  if (!o || typeof o !== "object" || Array.isArray(o)) return [...errs, `${label}: outputs must be { version, links }`];
  for (const k of Object.keys(o)) if (!["version", "links"].includes(k)) errs.push(`${label}: outputs.${k} is not one of version, links`);
  const named = (v, at) => {
    if (typeof v !== "string") { errs.push(`${label}: ${at} must be a string`); return; }
    for (const m of v.matchAll(LAND_VAR_RE))
      if (!exported.has(m[1] || m[2])) errs.push(`${label}: ${at} names $${m[1] || m[2]}, which no step exports (built in: ${LAND_VARS.join(", ")})`);
  };
  if (o.version !== undefined) {
    if (!o.version || typeof o.version !== "object" || Array.isArray(o.version)) errs.push(`${label}: outputs.version must be { expect, live }`);
    else for (const k of Object.keys(o.version)) {
      if (!["expect", "live"].includes(k)) errs.push(`${label}: outputs.version.${k} is not expect or live`);
      else named(o.version[k], `outputs.version.${k}`);
    }
  }
  if (o.links !== undefined) {
    if (!Array.isArray(o.links)) errs.push(`${label}: outputs.links must be a list of { label, url }`);
    else o.links.forEach((l, k) => {
      if (!l || typeof l !== "object" || typeof l.label !== "string" || !l.label.trim()) errs.push(`${label}: outputs.links ${k + 1} needs a label`);
      else named(l.url, `outputs.links ${k + 1} url`);
    });
  }
  return errs;
}
// A non-land recipe carrying a land recipe's fields: warned about and
// ignored, so a file written before land recipes existed still loads.
function landOnly(r, i) {
  if (r.kind === "land") return [];
  const label = `recipe ${r.id ? `"${r.id}"` : `#${i + 1}`}`;
  const out = [];
  if (r.outputs !== undefined) out.push(`${label}: outputs belong to a recipe of kind land, and are ignored here`);
  r.steps.forEach((s, k) => {
    if (s.stage !== undefined || s.writes !== undefined)
      out.push(`${label} step ${k + 1}: stage and writes belong to a recipe of kind land, and are ignored here`);
  });
  return out;
}

// $NAME or ${NAME} in a land recipe's output string.
export const LAND_VAR_RE = /\$(?:\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))/g;

// One config file. Missing is not an error — most directories have none, and
// a repo with none at all still plans; it just infers no checks.
// The file is read where resolveSeamux points (the branch's tracked copy, else
// the main checkout's); `dir` stays the folder its globs and commands are
// relative to.
export function load(dir) {
  const p = resolveSeamux(dir, VERIFY_REL).path;
  let raw;
  try { raw = fs.readFileSync(p, "utf8"); }
  catch { return { present: false, path: p, dir, recipes: [], errors: [], warnings: [] }; }
  let obj;
  try { obj = JSON.parse(raw); }
  catch (e) { return { present: true, path: p, dir, recipes: [], errors: [`not valid JSON: ${e.message}`], warnings: [] }; }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.recipes))
    return { present: true, path: p, dir, recipes: [], errors: ['expected { "recipes": [ … ] }'], warnings: [] };
  const recipes = obj.recipes.map(r => normalizeRecipe(r && typeof r === "object" ? r : {}));
  const errors = recipes.flatMap(validateRecipe);
  const warnings = recipes.flatMap((r, i) => Object.keys(r._raw).filter(k => !k.startsWith("$") && !RECIPE_FIELDS.includes(k))
    .map(k => `recipe ${r.id ? `"${r.id}"` : `#${i + 1}`}: unknown field "${k}" is ignored`))
    .concat(recipes.flatMap(landOnly));
  const ids = recipes.map(r => r.id).filter(Boolean);
  for (const id of new Set(ids.filter((x, k) => ids.indexOf(x) !== k)))
    errors.push(`two recipes share the id "${id}"`);
  return { present: true, path: p, dir, recipes, errors, warnings };
}

// -------------------------------------------------------------- resolve

// What a recipe is, for telling whether it changed: everything that decides
// what runs and where. A check records this at render; a recipe edited after
// the plan was reviewed then no longer matches what was reviewed.
export function recipeHash(r, dir) {
  const { _raw, brief, scripts, uses, env, prereqs, sideEffects, noFix, evidence, ...rest } = r;
  // Fields that arrived after recipes had hashes are left out while unset,
  // so a recipe that has none of them keeps the hash its checks passed under.
  if (brief) rest.brief = brief;
  if (scripts && scripts.length) rest.scripts = scripts;
  if (Array.isArray(uses) ? uses.length : uses !== undefined) rest.uses = uses;
  if (env && typeof env === "object" ? Object.keys(env).length : env !== undefined) rest.env = env;
  if (Array.isArray(prereqs) ? prereqs.length : prereqs !== undefined) rest.prereqs = prereqs;
  if (Array.isArray(sideEffects) ? sideEffects.length : sideEffects !== undefined) rest.sideEffects = sideEffects;
  if (noFix !== false && noFix !== undefined) rest.noFix = noFix;
  // evidence is for people and changes nothing that runs, so it is never
  // hashed: adding it to a recipe whose checks passed keeps them passed.
  const steps = rest.steps.map(({ _kinds, ...s }) => s);
  return crypto.createHash("sha256")
    .update(JSON.stringify({ ...rest, steps, dir })).digest("hex").slice(0, 12);
}

// Where a path sits relative to the root, forward-slashed; null when it is
// outside it (a deliverable naming a file in another repo verifies nothing here).
export function relToRoot(root, file) {
  const rel = path.relative(root, path.resolve(root, file));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return posix(rel);
}

// The nearest directory at or above the file (stopping at the root) whose
// config file exists. The file itself need not exist yet: a plan names files
// it is about to create.
function nearestDir(root, rel) {
  let d = path.dirname(path.join(root, rel));
  for (;;) {
    if (fs.existsSync(resolveSeamux(d, VERIFY_REL, { warn: false }).path)) return d;
    if (path.resolve(d) === path.resolve(root)) return null;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

// A resolver over one root, loading each config once.
// `land`: false (the default) gives every recipe but kind land, for a plan's
// checks; true gives only land recipes, for a merge (lib/land.mjs).
export function resolver(root, { land = false } = {}) {
  root = path.resolve(root);
  const cache = new Map();
  const cfg = dir => {
    if (!cache.has(dir)) cache.set(dir, load(dir));
    return cache.get(dir);
  };

  // Every recipe that can apply to files under `dir`'s config: its own, then
  // the root's not redefined there. Each carries where it came from and its
  // hash; `key` tells two projects' same-named recipes apart.
  const available = dir => {
    const own = cfg(dir);
    const out = own.recipes.filter(r => r.id).map(r => describe(r, dir, false));
    if (dir !== root) {
      const ids = new Set(out.map(r => r.id));
      for (const r of cfg(root).recipes)
        if (r.id && !ids.has(r.id)) out.push(describe(r, root, true));
    }
    return out.filter(r => (r.kind === "land") === land);
  };
  const describe = (r, dir, inherited) => {
    const project = posix(path.relative(root, dir));
    const { _raw, ...clean } = r;
    return { ...clean, steps: clean.steps.map(({ _kinds, ...s }) => s),
      key: project ? `${r.id}@${project}` : r.id,
      project, source: posix(path.relative(root, path.join(dir, VERIFY_REL))),
      inherited, hash: recipeHash(r, project) };
  };

  // One file: the config it lands on, and the recipes whose match covers it
  // (a recipe with no match covers its whole project).
  const file = f => {
    const rel = relToRoot(root, f);
    if (rel === null) return { file: f, rel: null, config: null, recipes: [], outside: true };
    const dir = nearestDir(root, rel);
    if (!dir) return { file: f, rel, config: null, recipes: [] };
    const recipes = available(dir).filter(r => {
      const base = r.project ? path.join(root, r.project) : root;
      const local = posix(path.relative(base, path.join(root, rel)));
      if (local.startsWith("..")) return false;
      return !r.match.length || r.match.some(g => matchesGlob(local, g));
    });
    return { file: f, rel, config: posix(path.relative(root, path.join(dir, VERIFY_REL))), recipes };
  };

  // Config errors anywhere resolution looked, so a broken file is never
  // silently read as "no recipes".
  const errors = () => [...cache.values()].flatMap(c =>
    c.errors.map(e => `${posix(path.relative(root, c.path))}: ${e}`));
  const warnings = () => [...cache.values()].flatMap(c =>
    (c.warnings || []).map(e => `${posix(path.relative(root, c.path))}: ${e}`));

  return { root, file, available, errors, warnings, load: cfg };
}

// The deliverable view: each file's landing, and the distinct recipes across
// them, keyed so apps/web's `unit` and apps/api's `unit` stay two checks.
export function resolveFiles(root, files) {
  const R = resolver(root);
  const rows = files.map(R.file);
  const recipes = new Map();
  for (const row of rows) for (const r of row.recipes) if (!recipes.has(r.key)) recipes.set(r.key, r);
  return { root: R.root, files: rows, recipes: [...recipes.values()], errors: R.errors(), warnings: R.warnings() };
}
