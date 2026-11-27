// The watch on a shipped PR (ship-watch; ADR: the watch is a Claude session
// looping on a deterministic deep-plan watch next). Everything here is rule
// bound: the same PR state gives the same labels and the same words, whatever
// model runs the session. The session only adds judgment (a fix, a merge of
// the base resolved by hand, a reply to a design question).
//
// The labels (ADR: diagnose labels from the checks API). A red check on the
// PR's head is compared by name with main's tip, read from GitHub's checks
// API so any CI counts, and rerun once per commit where its CI allows:
//
//   main's tip      rerun            label
//   red             (none)           main fails too   said, never fixed
//   pending/absent  (none)           wait, then main unknown after the wait
//   green           passed           flaky            said, counted per check
//   green           red again        the PR's own     fixed only at fix and up
//   green           cannot rerun     the PR's own     said not rerun
//
// The comparison is by check name only: a check red on main for another
// reason still reads as main's. Failures are never compared test by test.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as CI from "./ci.mjs";
import { PLANS_DIR } from "./state.mjs";

export const LABELS = {
  main: "main fails too",
  flaky: "flaky",
  own: "the PR's own",
  unknown: "main unknown",
};
// How long a red check waits on main's tip, pending or absent, before it is
// labelled main unknown.
export const BASE_WAIT_MS = 30 * 60 * 1000;

// One red check's label, or the step to take before it has one.
//   base     main's tip: "fail" | "pass" | "pending" | "absent"
//   rerun    this commit's one rerun: "none" (not yet) | "pending" | "pass"
//            | "fail" | "cannot" (its CI is not rerun from here)
//   waited   ms since this check was first seen red with main unsettled
// Returns { label, next, note }: label is a LABELS key or null; next is
// "rerun", "wait" or "" once labelled.
export function classify({ base, rerun = "none", waited = 0 }) {
  if (base === "fail") return { label: "main", next: "", note: "" };
  if (base !== "pass") {
    if (waited < BASE_WAIT_MS) return { label: null, next: "wait", note: `main's tip has ${base === "pending" ? "not finished" : "no"} check of this name` };
    return { label: "unknown", next: "", note: `main's tip still had ${base === "pending" ? "it running" : "no check of this name"} after ${Math.round(BASE_WAIT_MS / 60000)} minutes` };
  }
  if (rerun === "none") return { label: null, next: "rerun", note: "" };
  if (rerun === "pending") return { label: null, next: "wait", note: "its rerun is running" };
  if (rerun === "pass") return { label: "flaky", next: "", note: "it passed on its one rerun" };
  if (rerun === "cannot") return { label: "own", next: "", note: "its CI is not rerun from here, so it was not rerun" };
  return { label: "own", next: "", note: "it failed again on its one rerun, and main's tip is green" };
}

// main's tip as classify reads it, for one check name, from checksAt's rows
// for the tip (null when main's checks could not be read: absent).
export function baseState(baseRows, name) {
  if (!baseRows) return "absent";
  const r = baseRows.find(x => x.check === name);
  return r ? r.bucket : "absent";
}

// ---------------------------------------------------------------- the loop

// The bounds (the person's defaults). Spend is the watch session's own, from
// ccusage by its id: dollars when ccusage priced every entry, else tokens
// (input, cache creation and output; cache reads not counted), since ccusage
// prices only models it knows.
export const BOUNDS = { rounds: 3, hours: 24, usd: 5, tokens: 2000000 };
// Every comment the watch posts starts with this, so it never reads its own
// words back as a stop or a review comment.
export const MARK = "<!-- seamux-watch -->";
export const STOP_RE = /^\s*\/seamux\s+stop\b/im;
// GitHub's author_association values that mean write access to the repo.
export const WRITE_ACCESS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const EXCERPT_MAX = 1500;
const maxS = () => Number(process.env.DEEP_PLAN_WATCH_MAX_S) || 540;
const intervalS = () => process.env.DEEP_PLAN_WATCH_INTERVAL_S !== undefined ? Number(process.env.DEEP_PLAN_WATCH_INTERVAL_S) : 60;
const nowMs = () => Number(process.env.DEEP_PLAN_WATCH_NOW_MS) || Date.now();
const GHB = () => process.env.DEEP_PLAN_GH || "gh";
const git = (root, ...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8", timeout: 30000 });

// The watch's record lives in the plan's ship.json, under watch: read and
// written alone, so ship's own fields are left as they are.
const shipPath = slug => path.join(PLANS_DIR, `${slug}.ship.json`);
const readShipFile = slug => { try { return JSON.parse(fs.readFileSync(shipPath(slug), "utf8")); } catch { return {}; } };
export const readWatch = slug => readShipFile(slug).watch || null;
export function writeWatch(slug, w) {
  const cur = readShipFile(slug);
  fs.mkdirSync(PLANS_DIR, { recursive: true });
  const tmp = shipPath(slug) + `.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...cur, watch: w }, null, 2) + "\n");
  fs.renameSync(tmp, shipPath(slug));
}

export const fixes = level => level === "fix" || level === "fix+reviews";

// A new watch's record. Its session is set by the first watch next it runs,
// so spend is that session's, not the one that started it.
export function newWatch({ pr, branch, level, ask, cap, capBy, at = nowMs() }) {
  return { status: "running", why: "", startedAt: new Date(at).toISOString(), pr, branch, level, ask, cap, capBy, session: "",
    rounds: [], heads: {}, commented: [], seenComments: [], ignoredStops: [], handed: {}, held: "", stoppedBy: "" };
}

// The watch session's spend, from ccusage. {known, usd, tokens, priced} or
// {known: false, why}. priced is whether ccusage priced every entry.
export function spendOf(session) {
  if (!session) return { known: false, why: "the watch has no session id yet" };
  const bin = process.env.DEEP_PLAN_CCUSAGE || "ccusage";
  const r = spawnSync(bin, ["claude", "session", "--id", session, "--json"], { encoding: "utf8", timeout: 60000 });
  if (r.error) return { known: false, why: r.error.code === "ENOENT" ? `${bin} is not installed` : r.error.message };
  let d = null;
  try { d = JSON.parse(r.stdout || ""); } catch { /* below */ }
  const e = d && Array.isArray(d.entries) ? d.entries : null;
  if (!e) return { known: false, why: `${bin} said nothing readable for session ${session.slice(0, 8)}` };
  const tok = x => (x.inputTokens || 0) + (x.cacheCreationTokens || 0) + (x.outputTokens || 0);
  const usd = e.reduce((a, x) => a + (Number(x.costUSD) || 0), 0);
  const priced = e.every(x => !tok(x) || Number(x.costUSD) > 0);
  return { known: true, usd: Math.round(usd * 100) / 100, tokens: e.reduce((a, x) => a + tok(x), 0), priced };
}

// The bound a watch has passed, in words, or "". Rounds are checked where a
// fix would make a fourth.
export function boundHit(w, sp, at = nowMs()) {
  const hours = (at - Date.parse(w.startedAt)) / 3600000;
  if (hours >= BOUNDS.hours) return `it has watched for ${BOUNDS.hours} hours`;
  if (sp.known && sp.priced && sp.usd >= BOUNDS.usd) return `the watch session has spent $${sp.usd.toFixed(2)}, past its $${BOUNDS.usd}`;
  if (sp.known && !sp.priced && sp.tokens >= BOUNDS.tokens) return `the watch session has used ${sp.tokens.toLocaleString("en-US")} tokens, past its ${BOUNDS.tokens.toLocaleString("en-US")} (ccusage could not price every entry, so tokens bound it)`;
  return "";
}
export const spendWords = sp => !sp.known ? `spend unknown (${sp.why})`
  : sp.priced ? `$${sp.usd.toFixed(2)} of $${BOUNDS.usd}` : `${sp.tokens.toLocaleString("en-US")} of ${BOUNDS.tokens.toLocaleString("en-US")} tokens`;

// The words of the watch's PR comments: fixed text, so the same state says
// the same thing.
const STOP_HOW = "A `/seamux stop` comment from someone with write access stops the watch.";
export function labelComment(head, labels, conflict, level) {
  const lines = [MARK, `**seamux watch** on \`${head.slice(0, 8)}\` (${level}):`, ""];
  for (const l of labels) {
    const act = l.label === "own" ? (fixes(level) ? "the watch fixes it" : "reported, not fixed (diagnose)")
      : l.label === "main" ? "not fixed here: main has it too" : l.label === "flaky" ? "nothing to fix" : "reported";
    lines.push(`- \`${l.check}\`: **${LABELS[l.label]}**: ${l.note}; ${act}.`);
  }
  if (conflict) lines.push(`- conflicts with the base: ${fixes(level) ? "the watch merges the base in, each hunk by hand" : "a person merges the base in (diagnose)"}.`);
  lines.push("", STOP_HOW);
  return lines.join("\n");
}
export const endComment = (why, status) => `${MARK}\n**seamux watch ${status === "stopped" ? "stopped" : status === "bound" ? "stopped at a bound" : "ended"}**: ${why}.`;

function ghJson(root, args) {
  const r = spawnSync(GHB(), args, { encoding: "utf8", cwd: root, timeout: 120000 });
  if (r.error || r.status !== 0) return { error: (r.stderr || (r.error && r.error.message) || `exit ${r.status}`).trim().split("\n").pop() };
  try { return { value: JSON.parse(r.stdout || "null") }; } catch { return { error: "no JSON" }; }
}
// The PR's conversation and inline comments since the watch began, with
// who wrote them and their access. The watch's own are left out.
export function commentsSince(root, n, since) {
  const out = [];
  for (const [kind, ep] of [["issue", `repos/{owner}/{repo}/issues/${n}/comments?per_page=100`], ["inline", `repos/{owner}/{repo}/pulls/${n}/comments?per_page=100`]]) {
    const r = ghJson(root, ["api", ep]);
    if (r.error) return { error: `${kind} comments: ${r.error}` };
    for (const c of Array.isArray(r.value) ? r.value : []) {
      if (!c || typeof c.body !== "string" || c.body.startsWith(MARK)) continue;
      if (since && c.created_at && Date.parse(c.created_at) < Date.parse(since)) continue;
      out.push({ id: `${kind}:${c.id}`, kind, author: (c.user && c.user.login) || "", access: c.author_association || "",
        body: c.body, path: c.path || "", line: c.line || c.original_line || null, url: c.html_url || "" });
    }
  }
  return { comments: out };
}

// End the watch: its record says why, and the PR hears it once.
export function endWatch(slug, root, w, why, status) {
  if (w.status !== "running") return w;
  const done = { ...w, status, why, endedAt: new Date(nowMs()).toISOString() };
  if (w.pr && status !== "done") CI.ghAct(["pr", "comment", String(w.pr), "--body", endComment(why, status)], root);
  writeWatch(slug, done);
  return done;
}

// What a red check's rerun has come to on this head, from its rows: the
// check run that replaced the one rerun is newer (a higher id).
function rerunState(rr, row) {
  if (!rr) return "none";
  if (rr.cannot) return "cannot";
  if (!row || row.id === rr.from) return "pending";
  return row.bucket;
}

// One look at the PR, doing every rule-bound step: the stop comments, the
// bounds, a rerun per red check per head, the labels, the label comment.
// Returns the record watch next hands the session; record.status is
// running until the watch ends.
export function look({ slug, root, level, at = nowMs(), session = "" }) {
  let w = readWatch(slug);
  if (!w) return { status: "none", why: `no watch on ${slug}: deep-plan watch start ${slug}` };
  if (w.status !== "running") return { status: w.status, why: w.why, pr: w.pr };
  if (!w.session && session) w.session = session;
  if (level && level !== w.level) w.level = level;
  const end = (why, status) => { w = endWatch(slug, root, w, why, status); return { status: w.status, why: w.why, pr: w.pr }; };
  if (w.level === "off") return end("the fix level for this change is now off", "stopped");
  const pv = CI.prView(root);
  if (pv.error) return { status: "running", wait: `the PR could not be read: ${pv.error}`, pr: w.pr };
  const pr = pv.pr;
  if (!pr) return end("the branch has no PR", "done");
  if (pr.state === "MERGED") return end(`PR #${pr.number} is merged`, "done");
  if (pr.state === "CLOSED") return end(`PR #${pr.number} was closed without merging`, "done");
  const cs = commentsSince(root, pr.number, w.startedAt);
  if (!cs.error) {
    for (const c of cs.comments.filter(c => STOP_RE.test(c.body))) {
      if (WRITE_ACCESS.has(c.access)) { w.stoppedBy = c.author; return end(`stopped by @${c.author}'s /seamux stop`, "stopped"); }
      if (!w.ignoredStops.some(x => x.id === c.id)) w.ignoredStops.push({ id: c.id, author: c.author, access: c.access || "none" });
    }
  }
  const sp = spendOf(w.session);
  const hit = boundHit(w, sp, at);
  if (hit) return end(hit, "bound");
  const head = pr.headRefOid;
  // Where the session's next round starts (roundOf).
  w.lastHead = head;
  const h = w.heads[head] || (w.heads[head] = { firstRed: {}, reruns: {}, labels: {} });
  const checks = CI.checksAt(root, head);
  if (checks.error) { writeWatch(slug, w); return { status: "running", wait: `the PR's checks could not be read: ${checks.error}`, pr: pr.number, head }; }
  const tip = (git(root, "ls-remote", "origin", `refs/heads/${pr.baseRefName}`).stdout || "").split(/\s/)[0];
  const baseRows = tip ? (r => r.error ? null : r.rows)(CI.checksAt(root, tip)) : null;
  let unsettled = 0;
  for (const row of checks.rows) {
    const name = row.check;
    if (h.labels[name] || (row.bucket !== "fail" && !h.reruns[name])) continue;
    if (!h.firstRed[name]) h.firstRed[name] = at;
    const cl = classify({ base: baseState(baseRows, name), rerun: rerunState(h.reruns[name], row), waited: at - h.firstRed[name] });
    if (cl.next === "rerun") {
      const r = CI.rerunCheck(root, row);
      h.reruns[name] = r.ok ? { from: row.id, at, how: r.how } : { cannot: true, why: r.why };
      unsettled++;
      continue;
    }
    if (!cl.label) { unsettled++; continue; }
    h.labels[name] = { label: cl.label, note: cl.note, app: row.app, url: row.url, at: new Date(at).toISOString(),
      excerpt: cl.label === "own" || cl.label === "unknown" ? CI.checkExcerpt(root, row).slice(-EXCERPT_MAX) : "" };
  }
  const labels = Object.entries(h.labels).map(([check, l]) => ({ check, ...l, words: LABELS[l.label] }));
  const conflict = pr.mergeable === "CONFLICTING";
  // One comment per head and label set, once nothing on the head waits.
  const key = `${head}\0${labels.map(l => `${l.check}=${l.label}`).sort().join(",")}\0${conflict}`;
  if (!unsettled && (labels.length || conflict) && !w.commented.includes(key)) {
    const r = CI.ghAct(["pr", "comment", String(pr.number), "--body", labelComment(head, labels, conflict, w.level)], root);
    if (r.ok) w.commented.push(key);
  }
  const fresh = cs.error ? [] : cs.comments.filter(c => !STOP_RE.test(c.body) && !w.seenComments.includes(c.id));
  const todo = [];
  if (fixes(w.level) && labels.some(l => l.label === "own")) todo.push("fix");
  if (fixes(w.level) && conflict) todo.push("merge-base");
  if (w.level === "fix+reviews" && fresh.length) todo.push("review");
  const record = { status: "running", slug, pr: pr.number, url: pr.url, head, base: pr.baseRefName, level: w.level, labels, conflict,
    comments: w.level === "fix+reviews" ? fresh : [], todo, unsettled,
    bounds: { rounds: w.rounds.length, maxRounds: BOUNDS.rounds, spend: spendWords(sp), hours: Math.floor((at - Date.parse(w.startedAt)) / 3600000), maxHours: BOUNDS.hours },
    ignoredStops: w.ignoredStops };
  if (todo.some(t => t !== "review")) {
    if (w.rounds.length >= BOUNDS.rounds) return end(`${BOUNDS.rounds} fix rounds are pushed, and a fourth would pass the bound`, "bound");
    if (!sp.known) return end(`a fix round needs the watch's spend, which is unknown: ${sp.why}`, "bound");
  }
  if (todo.length) {
    const tkey = `${todo.join(",")}\0${key}\0${fresh.map(c => c.id).join(",")}`;
    const dirty = (git(root, "status", "--porcelain", "--untracked-files=no").stdout || "").trim();
    if (dirty) {
      record.todo = [];
      record.held = "the worktree has uncommitted changes: commit them or set them aside, and the watch hands the work over";
      record.handBack = w.held !== `${head}\0dirty`;
      w.held = `${head}\0dirty`;
    } else if (w.handed[head] === tkey) {
      record.todo = []; record.handBack = false;
    } else {
      w.handed[head] = tkey; w.held = "";
      for (const c of fresh) if (!w.seenComments.includes(c.id)) w.seenComments.push(c.id);
      record.handBack = true;
    }
  }
  writeWatch(slug, w);
  return record;
}

// watch next: look, and while there is nothing to hand the session, wait on
// the PR's next event and look again. Returns within maxS (under a Bash
// call's limit), and the session calls it again.
export async function next({ slug, root, level, session, once = false, say = () => {} }) {
  const until = Date.now() + maxS() * 1000;
  for (;;) {
    const r = look({ slug, root, level, session, at: nowMs() });
    if (r.status !== "running" || once || (r.handBack && (r.todo && r.todo.length || r.held))) return r;
    if (Date.now() >= until) return { ...r, idle: true };
    await CI.pause({ url: r.url, cwd: root, maxS: Math.min(intervalS(), Math.max(1, (until - Date.now()) / 1000)), fallbackS: intervalS(),
      events: [...CI.PR_EVENTS, CI.MERGE_CONFLICT_EVENT], say });
  }
}

// ---------------------------------------------------------------- rounds

// A round the session pushed, read from git: the commits from the head the
// watch last looked at (its lastHead) to sha, or sha's own when lastHead is
// not under it; whether sha merges (a merge of the base), the files, and
// the git command that undoes it. {round} or {error}.
export function roundOf(root, w, sha) {
  const full = (git(root, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`).stdout || "").trim();
  if (!full) return { error: `${sha} is not a commit here: push it first, then say watch pushed` };
  const remote = (git(root, "ls-remote", "origin", `refs/heads/${w.branch}`).stdout || "").split(/\s/)[0];
  if (remote !== full) return { error: `origin's ${w.branch} is at ${(remote || "nothing").slice(0, 8)}, not ${full.slice(0, 8)}: push it to origin ${w.branch} first` };
  const under = w.lastHead && w.lastHead !== full && git(root, "merge-base", "--is-ancestor", w.lastHead, full).status === 0;
  const from = under ? w.lastHead : (git(root, "rev-parse", `${full}^`).stdout || "").trim();
  const parents = (git(root, "rev-list", "--parents", "-n", "1", full).stdout || "").trim().split(/\s+/).length - 1;
  const one = (git(root, "rev-parse", `${full}^`).stdout || "").trim() === from;
  const files = (git(root, "diff", "--name-only", from, full).stdout || "").split("\n").filter(Boolean);
  const undo = parents > 1 && one ? `git revert -m 1 ${full.slice(0, 12)}` : one ? `git revert ${full.slice(0, 12)}` : `git revert --no-edit ${from.slice(0, 12)}..${full.slice(0, 12)}`;
  return { round: { n: w.rounds.length + 1, from, sha: full, merge: parents > 1, files, undo } };
}

const FILES_SHOWN = 20;
export function pushComment(r, why, review) {
  const files = r.files.slice(0, FILES_SHOWN).map(f => `\`${f}\``).join(", ") + (r.files.length > FILES_SHOWN ? `, and ${r.files.length - FILES_SHOWN} more` : "");
  return [MARK, `**seamux watch pushed round ${r.n} of ${BOUNDS.rounds}** (\`${r.from.slice(0, 8)}..${r.sha.slice(0, 8)}\`${r.merge ? ", a merge of the base" : ""}):`, "",
    `- why: ${why || "(the session gave no reason)"}`, `- changed: ${files || "no files"}`, `- to undo it: \`${r.undo}\`, then push`,
    review ? `- lookout review \`${review}\` holds ship's own merge until it passes` : "- no lookout review could be opened for it: ship's own merge waits",
    "", STOP_HOW].join("\n");
}
