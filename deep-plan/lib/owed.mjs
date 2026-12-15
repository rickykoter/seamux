// What is still owed on increments already done: the checks nobody has
// recorded since their increment closed. One reading for every reader:
// `deep-plan owed`, status --json's `owed`, ship's PR body, deliver, and the
// news hook at SessionStart. It reads state and never writes it.
//
// A check on a done increment that has not passed is one of:
//   after-merge  declared when "after-merge": done deferred it (lib/state.mjs)
//   failed       recorded as failed after its increment closed
//   forced       done --force went past it (the done line in the log names it)
//   unknown      no done line is left in the log (it keeps 200 entries)
// A check added after done (addedAfterDone, or for an older plan one its
// done line did not name as outstanding) is not owed: the increment was
// proven without it. Nor is a pass a later recipe change sent back to
// pending. Both are returned apart, as `aside`, with how to clear them.
import fs from "node:fs";
import path from "node:path";
import { checksOf, isAfterMerge, PLANS_DIR } from "./state.mjs";

const DONE_RE = n => new RegExp(`^done: increment ${n}(?:\\b|$)`);

// The last done line the log still holds for increment n, or null.
function doneLine(st, n) {
  const re = DONE_RE(n);
  const log = Array.isArray(st.log) ? st.log : [];
  for (let k = log.length - 1; k >= 0; k--) if (re.test(String(log[k] && log[k].what || ""))) return String(log[k].what);
  return null;
}

// Does a forced done line name this id among its outstanding checks? Each is
// "<id> [<kind>] <status>", after "checks outstanding: " or ", ", so an id
// that ends another one never matches it.
function namesOutstanding(line, id) {
  const esc = String(id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:checks outstanding: |, )${esc} \\[`).test(line);
}

// Which PR merged the plan, when ship recorded it (PLANS_DIR/<slug>.ship.json).
function mergedPr(slug) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(PLANS_DIR, slug + ".ship.json"), "utf8"));
    return r && r.status === "merged" && Number.isInteger(r.pr) ? r.pr : null;
  } catch { return null; }
}

// The command that records one owed check.
export function recordCommand(slug, n, id, v) {
  return v.recipe
    ? (v.when === "after-merge" ? `deep-plan check run ${slug} ${n} ${id} --merge <the merge commit>` : `deep-plan check run ${slug} ${n} ${id}`)
    : `deep-plan check pass|fail ${slug} ${n} ${id} "<what you saw>"`;
}

// {owed: [...rows], aside: [...rows]} for one plan's state.
export function owedOf(st) {
  const owed = [], aside = [];
  if (!st || !Array.isArray(st.increments)) return { owed, aside };
  // Read once, and only for a plan with a check to show.
  let pr;
  const prOf = () => (pr === undefined ? (pr = mergedPr(st.slug) || null) : pr);
  for (const inc of st.increments) {
    if (inc.status !== "done") continue;
    let line;
    for (const [id, v] of Object.entries(checksOf({ ...inc, checks: inc.checks }))) {
      if (!v || v.retired || v.status === "pass") continue;
      const row = { slug: st.slug, n: inc.n, title: inc.title || "", id, kind: v.kind || "", name: v.name || id,
        status: v.status || "pending", ...(v.steps ? { steps: v.steps } : {}), ...(v.recipe ? { recipe: v.recipe } : {}),
        ...(prOf() ? { pr: prOf() } : {}), record: recordCommand(st.slug, inc.n, id, v) };
      if (isAfterMerge(v)) { owed.push({ ...row, label: v.status === "fail" ? "failed" : "after-merge" }); continue; }
      if (v.status === "fail") { owed.push({ ...row, label: "failed" }); continue; }
      if (v.addedAfterDone) { aside.push({ ...row, label: "added after done" }); continue; }
      // A pass a later recipe change sent back to pending (reconcileChecks):
      // the increment was proven, against the recipe as it was then.
      if (/\(recipe changed since/.test(String(v.note || ""))) { aside.push({ ...row, label: "recipe changed after done" }); continue; }
      if (line === undefined) line = doneLine(st, inc.n);
      if (line === null) { owed.push({ ...row, label: "unknown" }); continue; }
      // A forced done names each check it went past: "<id> [<kind>] <status>".
      if (/overridden with --force/.test(line) && namesOutstanding(line, id)) owed.push({ ...row, label: "forced" });
      else aside.push({ ...row, label: "added after done" });
    }
  }
  return { owed, aside };
}

// Every plan's, in slug order: {owed, aside} flattened.
export function owedAll(states, slug = "") {
  const owed = [], aside = [];
  for (const st of [...states].sort((a, b) => String(a.slug).localeCompare(String(b.slug)))) {
    if (slug && st.slug !== slug) continue;
    const r = owedOf(st);
    owed.push(...r.owed); aside.push(...r.aside);
  }
  return { owed, aside };
}

const LABEL_WORDS = {
  "after-merge": "owed after the merge",
  failed: "failed after its increment closed",
  forced: "forced past with done --force",
  unknown: "pending; the log no longer says why",
};

// The plain-text listing `deep-plan owed` prints. The rows set aside are
// many on an old machine and owe nothing, so only the first few are named.
const ASIDE_SHOWN = 10;
export function owedLines({ owed, aside }) {
  const out = [];
  if (!owed.length) out.push("nothing owed: every check on a done increment has a verdict");
  let last = "";
  for (const r of owed) {
    if (r.slug !== last) { out.push(`${r.slug}${r.pr ? `  (PR #${r.pr} merged)` : ""}`); last = r.slug; }
    out.push(`  increment ${r.n} ${r.id}  [${r.kind}] ${r.name} — ${LABEL_WORDS[r.label] || r.label}`);
    (r.steps || []).forEach((s, k) => out.push(`      ${k + 1}. ${s}`));
    out.push(`      record: ${r.record}`);
  }
  if (aside.length) {
    out.push("", `not owed (${aside.length}): checks a later re-render added to an increment already done, or a pass a recipe change sent back to pending.`);
    for (const r of aside.slice(0, ASIDE_SHOWN)) out.push(`  ${r.slug} increment ${r.n} ${r.id}  [${r.kind}] ${r.name} — ${r.label}`);
    if (aside.length > ASIDE_SHOWN) out.push(`  …and ${aside.length - ASIDE_SHOWN} more (deep-plan owed --json lists every one)`);
    out.push("  each is cleared by a run, or by a hand pass naming where it was proven: deep-plan check pass <slug> <n> <id> \"<where>\" --force");
  }
  return out;
}

// The PR body's section (deep_plan.mjs shipBody): each after-merge check the
// plan's done increments deferred, with its walkthrough, so a reader sees what
// the merge still owes before merging. [] when there is none.
// A step is written by the spec's author: one line in the PR body, clipped.
const STEP_MAX = 200;
const oneLine = t => { const s = String(t).replace(/\s+/g, " ").trim(); return s.length > STEP_MAX ? s.slice(0, STEP_MAX - 1) + "…" : s; };
export function owedBodyLines(st, clip = t => t) {
  const owed = owedOf(st).owed.filter(r => r.label === "after-merge");
  if (!owed.length) return [];
  return ["### Owed after the merge", "",
    ...owed.flatMap(r => [`- ${r.n}. ${clip(r.name)} (${r.kind})`, ...(r.steps || []).map((x, k) => `  ${k + 1}. ${oneLine(x)}`)]), "",
    "The watch hands these over once the PR merges; until each is recorded, `deep-plan owed` lists it.", ""];
}
