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
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { detectHost } from "./host.mjs";
import * as CI from "./ci.mjs";
import { PLANS_DIR, readState, updateState, log1, checksOf, isDeferred } from "./state.mjs";
import { fileNote } from "./notes.mjs";
import { changedFiles, landPlan, landStatus } from "./land.mjs";
import { resolver } from "./verify.mjs";
import { runExec } from "./runner.mjs";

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
  if (base === "fail") return { label: "main", next: "", note: "the check of the same name is red on main's tip" };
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
// startHead is the PR's head when the watch began: every commit after it is
// a round's, ship's own push, or a push the watch did not make (unrecorded),
// which gets a review of its own before ship merges.
export function newWatch({ pr, branch, level, ask, cap, capBy, startHead = "", at = nowMs() }) {
  return { status: "running", why: "", startedAt: new Date(at).toISOString(), pr, branch, startHead, level, ask, cap, capBy, session: "",
    rounds: [], foreign: [], heads: {}, commented: [], seenComments: [], ignoredStops: [], handed: {}, held: "", stoppedBy: "" };
}

// What bash-guard refused this watch: the lines it wrote to
// watch-held-<slug>.jsonl in crew's state folder (it keeps the last 50) since
// the watch began. { count, last }: last is the newest three, newest first,
// each { at (ms), reason, command }. A count of 50 is 50 or more. A line that
// cannot be read is passed over, and so is a file that is not there; of one
// grown past what the guard keeps, only the end is read.
const HELD_MAX = 128 * 1024;
function refusedOf(slug, startedAt) {
  const none = { count: 0, last: [] };
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,120}$/.test(slug || "")) return none;
  const file = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "cmux-crew", `watch-held-${slug}.jsonl`);
  let text = "";
  let fd = -1;
  try {
    fd = fs.openSync(file, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return none;
    const buf = Buffer.alloc(Math.min(st.size, HELD_MAX));
    const n = fs.readSync(fd, buf, 0, buf.length, Math.max(0, st.size - buf.length));
    text = buf.toString("utf8", 0, n);
  } catch { return none; } finally { if (fd >= 0) fs.closeSync(fd); }
  const since = Date.parse(startedAt || "") || 0;
  const rows = [];
  for (const l of text.split("\n")) {
    let d = null;
    try { d = JSON.parse(l); } catch { continue; }
    if (!d || typeof d.at !== "number" || d.at < since) continue;
    rows.push({ at: d.at, reason: String(d.reason || ""), command: String(d.command || "") });
  }
  return { count: rows.length, last: rows.slice(-3).reverse() };
}

// What the app's Merge stage shows of a watch: its state, level, rounds, its
// spend at the last look, its last act in words, and what bash-guard refused
// it (slug's record). It reads nothing else. null when there is no watch.
export function watchView(w, slug = "") {
  if (!w) return null;
  const at = x => Date.parse(x || "") || 0;
  const rounds = w.rounds || [];
  const acts = [];
  const r = rounds[rounds.length - 1];
  if (r) acts.push({ at: at(r.at), says: `pushed round ${r.n} (${String(r.sha).slice(0, 8)})${r.why ? `: ${r.why}` : ""}` });
  const p = (w.foreign || []).filter(f => f.by !== "ship").pop();
  if (p) acts.push({ at: at(p.at), says: `opened a review of a push it did not make (${String(p.sha).slice(0, 8)})` });
  for (const h of Object.values(w.heads || {}))
    for (const [check, l] of Object.entries(h.labels || {})) acts.push({ at: at(l.at), says: `labelled ${check} ${LABELS[l.label] || l.label}` });
  if (w.status !== "running") acts.push({ at: Infinity, says: w.why || w.status });
  acts.sort((a, b) => a.at - b.at);
  return { status: w.status, why: w.why || "", pr: w.pr, level: w.level, rounds: rounds.length, maxRounds: BOUNDS.rounds,
    spend: w.spend || "", startedAt: w.startedAt, last: acts.length ? acts[acts.length - 1].says : "",
    refused: refusedOf(slug, w.startedAt) };
}

// ---------------------------------------------------------------- coverage

// The first-parent commits of from..to, oldest first: a merge of the base is
// one commit here, not the base's commits it brings in.
function firstParents(root, from, to) {
  const r = git(root, "rev-list", "--first-parent", "--reverse", `${from}..${to}`);
  return r.status === 0 ? (r.stdout || "").split("\n").filter(Boolean) : null;
}
const haveCommit = (root, sha) => git(root, "cat-file", "-e", `${sha}^{commit}`).status === 0;
// The commits on the PR's head since the watch began that no round, no push
// of ship's, no review of an unrecorded push, and not the plan's delivered
// head covers: {commits} (oldest first), or null when the head is not here
// to read even after a fetch. What the plan delivered went through its own
// reviews, and a commit after delivery needs an amend and a new deliver.
export function uncoveredOf(root, w, head, delivered = "") {
  if (!w || !w.startHead || !head || head === w.startHead) return { commits: [] };
  if (!haveCommit(root, head)) git(root, "fetch", "-q", "origin", w.branch);
  if (!haveCommit(root, head) || !haveCommit(root, w.startHead)) return null;
  const all = firstParents(root, w.startHead, head);
  if (!all) return null;
  const covered = new Set();
  if (delivered && haveCommit(root, delivered))
    for (const c of (git(root, "rev-list", `${w.startHead}..${delivered}`).stdout || "").split("\n").filter(Boolean)) covered.add(c);
  for (const r of [...(w.rounds || []), ...(w.foreign || [])])
    if (r.from && r.sha) for (const c of firstParents(root, r.from, r.sha) || []) covered.add(c);
  return { commits: all.filter(c => !covered.has(c)) };
}
// Ship's own push of the plan's head, after the watch began: covered by the
// plan's gates, so it is not an unrecorded push.
export function coverShip(slug, pr, from, sha) {
  const w = readWatch(slug);
  if (!w || w.status !== "running" || w.pr !== pr || !from || !sha || from === sha) return;
  w.foreign = [...(w.foreign || []), { by: "ship", from, sha, at: new Date(nowMs()).toISOString() }];
  writeWatch(slug, w);
}

// What a review of from..sha is built from: the range, or for a single merge
// of the base its remerge diff (git show --remerge-diff) as a patch, so the
// reviewer sees each hunk resolved by hand and not an empty range (found on
// djai: a resolution that kept the PR's side showed no diff at all). kept
// says which side each conflicted hunk kept.
export function reviewSource(root, slug, id, from, sha) {
  const parents = (git(root, "rev-list", "--parents", "-n", "1", sha).stdout || "").trim().split(/\s+/).slice(1);
  if (parents.length < 2 || parents[0] !== (git(root, "rev-parse", from).stdout || "").trim()) return { args: ["--range", `${from}..${sha}`], kept: [] };
  const r = git(root, "show", "--remerge-diff", "--format=", sha);
  if (r.status !== 0) return { args: ["--range", `${from}..${sha}`], kept: [] };
  const dir = path.join(PLANS_DIR, `${slug}.watch`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.patch`);
  fs.writeFileSync(file, r.stdout || "");
  return { args: ["--patch", file], kept: keptSides(r.stdout || ""), patch: file };
}

// Which side each conflicted hunk of a remerge diff kept. git writes the
// conflict as git's own merge would have left it (markers, the PR's side,
// the base's side) and diffs that against the commit: a context line is
// kept, a - line dropped, a + line written by hand.
export function keptSides(patch) {
  const lines = String(patch).split("\n");
  const out = [];
  let file = "";
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("diff --git ")) { file = (/ b\/(.+)$/.exec(l) || [])[1] || ""; continue; }
    if (!/^[-+ ]<{7}( |$)/.test(l)) continue;
    const n = { ours: [0, 0], theirs: [0, 0], added: 0 };
    let part = "ours";
    for (i++; i < lines.length; i++) {
      const b = lines[i];
      if (/^[-+ ]\|{7}( |$)/.test(b)) { part = "base"; continue; }
      if (/^[-+ ]={7}$/.test(b)) { part = "theirs"; continue; }
      if (/^[-+ ]>{7}( |$)/.test(b)) break;
      if (b.startsWith("+")) { n.added++; continue; }
      if (part === "base") continue;
      n[part][1]++;
      if (b.startsWith(" ")) n[part][0]++;
    }
    while (i + 1 < lines.length && lines[i + 1].startsWith("+")) { n.added++; i++; }
    const all = ([k, t]) => k === t, none = ([k]) => k === 0;
    out.push({ file, kept: !n.added && all(n.ours) && none(n.theirs) ? "the PR's side"
      : !n.added && all(n.theirs) && none(n.ours) ? "the base's side" : "both, combined by hand" });
  }
  return out;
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
export function boundHit(w, sp, at = nowMs(), { hours: countHours = true } = {}) {
  const hours = (at - Date.parse(w.startedAt)) / 3600000;
  if (countHours && hours >= BOUNDS.hours) return `it has watched for ${BOUNDS.hours} hours`;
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
      : l.label === "main" ? "not this PR's to fix" : l.label === "flaky" ? "nothing to fix" : "reported";
    lines.push(`- \`${l.check}\`: **${LABELS[l.label]}**: ${l.note}; ${act}.`);
  }
  if (conflict) lines.push(`- conflicts with the base: ${fixes(level) ? "the watch merges the base in, each hunk by hand" : "a person merges the base in (diagnose)"}.`);
  lines.push("", STOP_HOW);
  return lines.join("\n");
}
export const endComment = (why, status) => `${MARK}\n**seamux watch ${status === "stopped" ? "stopped" : status === "bound" ? "stopped at a bound"
  : status === "red" ? "found a red signal after the landing" : status === "unlanded" ? "saw the landing never go live" : "ended"}**: ${why}.`;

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
    // Every page: a /seamux stop or a review comment past the first 100
    // must still be read. --slurp gives one array of pages (gh 2.48+). When
    // that read fails for any reason, the plain one-page read is tried: a
    // gh without --slurp prints usage text last, which ghJson keeps, so the
    // cause cannot be matched (f11). Its error, if it fails too, is the one
    // said.
    let r = ghJson(root, ["api", ep, "--paginate", "--slurp"]);
    if (r.error) r = ghJson(root, ["api", ep]);
    if (r.error) return { error: `${kind} comments: ${r.error}` };
    const rows = !Array.isArray(r.value) ? [] : r.value.length && r.value.every(Array.isArray) ? r.value.flat() : r.value;
    for (const c of rows) {
      if (!c || typeof c.body !== "string" || c.body.startsWith(MARK)) continue;
      if (since && c.created_at && Date.parse(c.created_at) < Date.parse(since)) continue;
      out.push({ id: `${kind}:${c.id}`, kind, author: (c.user && c.user.login) || "", access: c.author_association || "",
        body: c.body, path: c.path || "", line: c.line || c.original_line || null, url: c.html_url || "" });
    }
  }
  return { comments: out };
}

// A banner of kind ship (seamux notify), where seamux can post one: in the
// seamux app, as startWatch opens panes only there. Fixed words,
// "<slug> · <what>" so the app groups several by plan. Best effort.
export function notifyWatch(slug, w, what, body) {
  const host = detectHost().host;
  if (host !== "seamux") return false;
  const bin = process.env.SEAMUX_BIN || path.join(os.homedir(), ".local", "bin", "seamux");
  if (!fs.existsSync(bin)) return false;
  const r = spawnSync(bin, ["notify", "--kind", "ship", "--title", `${slug} · ${what}`, "--body", body, ...(w && w.workspace ? ["--ws", w.workspace] : [])],
    { encoding: "utf8", timeout: 20000 });
  return r.status === 0;
}
const ENDED = { stopped: "watch stopped", bound: "watch stopped at a bound", red: "watch found a red signal after the landing",
  unlanded: "watch saw the landing never go live" };

// End the watch: its record says why, and the PR and a banner hear it once.
export function endWatch(slug, root, w, why, status) {
  if (w.status !== "running") return w;
  const done = { ...w, status, why, endedAt: new Date(nowMs()).toISOString() };
  if (w.pr && status !== "done") CI.ghAct(["pr", "comment", String(w.pr), "--body", endComment(why, status)], root);
  writeWatch(slug, done);
  if (ENDED[status]) notifyWatch(slug, done, `${ENDED[status]} (PR #${w.pr})`, why);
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
// openReview({from, sha, n}) opens a lookout review of a push the watch did
// not make and returns {id} or {error}; deep_plan.mjs passes it in.
export function look({ slug, root, level, at = nowMs(), session = "", openReview = null }) {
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
  if (!pr) {
    // Another branch checked out with no PR of its own is a switch, as below:
    // the watched PR is still there, so the watch waits for its branch.
    const here = (git(root, "rev-parse", "--abbrev-ref", "HEAD").stdout || "").trim();
    if (w.branch && here && here !== w.branch)
      return { status: "running", wait: `the branch here is ${here}, with no PR, but this watch is on PR #${w.pr} (${w.branch}): check out ${w.branch} again, or stop this watch`, pr: w.pr };
    return end("the branch has no PR", "done");
  }
  // The PR is found through the checked-out branch: on another branch it is
  // another PR, and this watch's record (its comments, heads, bounds) is not
  // that PR's (found on djai, a worktree switched from #25 to #26).
  if (w.pr && pr.number !== w.pr)
    return { status: "running", wait: `the branch here has PR #${pr.number}, but this watch is on PR #${w.pr} (${w.branch}): check out ${w.branch} again, or stop this watch and start one on #${pr.number}`, pr: w.pr };
  if (pr.state === "CLOSED") return end(`PR #${pr.number} was closed without merging`, "done");
  const merged = pr.state === "MERGED";
  const cs = commentsSince(root, pr.number, w.startedAt);
  if (!cs.error) {
    for (const c of cs.comments.filter(c => STOP_RE.test(c.body))) {
      if (WRITE_ACCESS.has(c.access)) { w.stoppedBy = c.author; return end(`stopped by @${c.author}'s /seamux stop`, "stopped"); }
      if (!w.ignoredStops.some(x => x.id === c.id)) w.ignoredStops.push({ id: c.id, author: c.author, access: c.access || "none" });
    }
  }
  const sp = spendOf(w.session);
  // Kept for the app's Merge stage, which reads the record and never runs
  // ccusage itself (watchView).
  w.spend = spendWords(sp);
  // After the merge the PR's 24 hours no longer count; spend still does.
  const hit = boundHit(w, sp, at, { hours: !merged });
  if (hit) return end(hit, "bound");
  if (merged) return deployLook({ slug, root, w, pr, at });
  const head = pr.headRefOid;
  // The watch shares the plan's worktree. While it holds changes no commit
  // has (untracked files too, which a fix's commit could sweep in), the
  // watch waits before doing anything: no rerun, no comment, no review, no
  // round. It hands the wait over once per head, and goes on once it is clean.
  const dirty = (git(root, "status", "--porcelain").stdout || "").split("\n").filter(Boolean).map(l => l.slice(3));
  if (dirty.length) {
    const held = `the worktree has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? `, and ${dirty.length - 5} more` : ""}): ` +
      "commit them or set them aside, and the watch goes on";
    const handBack = w.held !== `${head}\0dirty`;
    w.held = `${head}\0dirty`;
    writeWatch(slug, w);
    return { status: "running", wait: held, held, handBack, todo: [], pr: pr.number, url: pr.url, head };
  }
  w.held = "";
  // A push the watch did not make (a /steward session, the built-in /ship,
  // anyone's by hand): its commits get a review of their own, which ship's
  // watch-review gate waits on as on a round's. Once per uncovered head.
  let pushReview = null;
  const un = openReview ? uncoveredOf(root, w, head, ((readState(slug) || {}).deliveredHead) || "") : null;
  if (un && un.commits.length && !(w.foreign || []).some(f => f.sha === head)) {
    const from = (git(root, "rev-parse", `${un.commits[0]}^`).stdout || "").trim();
    const n = (w.foreign || []).filter(f => f.by !== "ship").length + 1;
    const o = openReview({ from, sha: head, n });
    pushReview = { n, from, sha: head, commits: un.commits.length, at: new Date(at).toISOString(), review: o.id || "", reviewError: o.error || "", kept: o.kept || [] };
    w.foreign = [...(w.foreign || []), pushReview];
  }
  // Where the session's next round starts (roundOf).
  w.lastHead = head;
  const h = w.heads[head] || (w.heads[head] = { firstRed: {}, reruns: {}, labels: {} });
  const checks = CI.checksAt(root, head);
  if (checks.error) {
    writeWatch(slug, w);
    // A review just opened is handed over even so: it is opened only once.
    const rv = pushReview && pushReview.review ? { todo: ["review-push"], pushReview, handBack: true, url: pr.url } : pushReview ? { pushReview } : {};
    return { status: "running", wait: `the PR's checks could not be read: ${checks.error}`, pr: pr.number, head, ...rv };
  }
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
  if (pushReview && pushReview.review) todo.push("review-push");
  const record = { status: "running", slug, pr: pr.number, url: pr.url, head, base: pr.baseRefName, level: w.level, labels, conflict,
    comments: w.level === "fix+reviews" ? fresh : [], todo, unsettled, ...(pushReview ? { pushReview } : {}),
    bounds: { rounds: w.rounds.length, maxRounds: BOUNDS.rounds, spend: spendWords(sp), hours: Math.floor((at - Date.parse(w.startedAt)) / 3600000), maxHours: BOUNDS.hours },
    ignoredStops: w.ignoredStops };
  // Only a fix or a merge of the base is a round the bounds count.
  if (todo.some(t => t === "fix" || t === "merge-base")) {
    if (w.rounds.length >= BOUNDS.rounds) return end(`${BOUNDS.rounds} fix rounds are pushed, and a fourth would pass the bound`, "bound");
    if (!sp.known) return end(`a fix round needs the watch's spend, which is unknown: ${sp.why}`, "bound");
  }
  if (todo.length) {
    const tkey = `${todo.join(",")}\0${key}\0${fresh.map(c => c.id).join(",")}`;
    if (w.handed[head] === tkey) {
      record.todo = []; record.handBack = false;
    } else {
      w.handed[head] = tkey;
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
export async function next({ slug, root, level, session, once = false, say = () => {}, openReview = null }) {
  const until = Date.now() + maxS() * 1000;
  for (;;) {
    const r = look({ slug, root, level, session, at: nowMs(), openReview });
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
  // origin's branch must hold sha: at its tip, or under it when someone
  // pushed on top since.
  const remote = (git(root, "ls-remote", "origin", `refs/heads/${w.branch}`).stdout || "").split(/\s/)[0];
  if (remote && remote !== full && !haveCommit(root, remote)) git(root, "fetch", "-q", "origin", w.branch);
  const holds = remote && (remote === full || (haveCommit(root, remote) && git(root, "merge-base", "--is-ancestor", full, remote).status === 0));
  if (!holds) return { error: `origin's ${w.branch} is at ${(remote || "nothing").slice(0, 8)}, which does not hold ${full.slice(0, 8)}: push it to origin ${w.branch} first` };
  if (w.startHead && (full === w.startHead || git(root, "merge-base", "--is-ancestor", full, w.startHead).status === 0))
    return { error: `${full.slice(0, 8)} was on the PR before the watch began, so it is no push of the watch's` };
  const under = w.lastHead && w.lastHead !== full && git(root, "merge-base", "--is-ancestor", w.lastHead, full).status === 0;
  const from = under ? w.lastHead : (git(root, "rev-parse", `${full}^`).stdout || "").trim();
  const parents = (git(root, "rev-list", "--parents", "-n", "1", full).stdout || "").trim().split(/\s+/).length - 1;
  const one = (git(root, "rev-parse", `${full}^`).stdout || "").trim() === from;
  const files = (git(root, "diff", "--name-only", from, full).stdout || "").split("\n").filter(Boolean);
  const undo = parents > 1 && one ? `git revert -m 1 ${full.slice(0, 12)}` : one ? `git revert ${full.slice(0, 12)}` : `git revert --no-edit ${from.slice(0, 12)}..${full.slice(0, 12)}`;
  return { round: { n: w.rounds.length + 1, from, sha: full, merge: parents > 1, files, undo } };
}

// The session's reply to a review comment, as watch replied posts it: the
// marker first, so commentsSince leaves it out.
export const replyBody = text => `${MARK}\n${String(text).trim()}`;

const FILES_SHOWN = 20;
export function pushComment(r, why, review) {
  const files = r.files.slice(0, FILES_SHOWN).map(f => `\`${f}\``).join(", ") + (r.files.length > FILES_SHOWN ? `, and ${r.files.length - FILES_SHOWN} more` : "");
  return [MARK, `**seamux watch pushed round ${r.n} of ${BOUNDS.rounds}** (\`${r.from.slice(0, 8)}..${r.sha.slice(0, 8)}\`${r.merge ? ", a merge of the base" : ""}):`, "",
    `- why: ${why || "(the session gave no reason)"}`, `- changed: ${files || "no files"}`,
    ...(r.kept && r.kept.length ? [`- resolved by hand: ${r.kept.slice(0, FILES_SHOWN).map(k => `\`${k.file}\` kept ${k.kept}`).join("; ")}`] : []),
    `- to undo it: \`${r.undo}\`, then push`,
    review ? `- lookout review \`${review}\` holds ship's own merge until it passes` : "- no lookout review could be opened for it: ship's own merge waits",
    "", STOP_HOW].join("\n");
}

// A push the session made past the round bound, or after the watch ended at
// a bound or a stop: refused as a round. It is held as a push the watch did
// not make is, by a lookout review of its own that ship's merge waits on
// (watchReviewGate), so the watch's end never lets it through unreviewed. A
// running watch ends at its bound; the PR and a banner hear why either way.
export function holdPastEnd(slug, root, w, round, past) {
  const held = { by: "past-end", from: round.from, sha: round.sha, at: round.at, why: round.why,
    review: round.review, reviewError: round.reviewError || "", kept: round.kept || [], undo: round.undo };
  const why = `${round.sha.slice(0, 8)} was pushed ${past}, so it is not a round; ship's merge waits on ` +
    `${round.review ? `its lookout review ${round.review}` : "a lookout review of it, which could not be opened"}, and \`${round.undo}\` undoes it`;
  const cur = { ...w, foreign: [...(w.foreign || []), held] };
  writeWatch(slug, cur);
  if (cur.status === "running") return endWatch(slug, root, cur, why, "bound");
  if (cur.pr) CI.ghAct(["pr", "comment", String(cur.pr), "--body", `${MARK}\n**seamux watch refused a push past its end**: ${why}.`], root);
  notifyWatch(slug, cur, `watch refused a push past its end (PR #${cur.pr})`, why);
  return { ...cur, why };
}

// ---------------------------------------------------------------- after the merge

// The post-deploy watch (ADR: after the landing, observability recipes, then
// the plan's checks, and a draft revert on red). Once the PR merges, the
// watch goes on only when the merge has something to watch: an observability
// recipe matching its files, or an observability check in the plan. It waits
// for the landing (every land recipe done or skipped; at the merge when none
// matches), reruns each recipe every 5 minutes for its window (60 minutes
// unless it sets window), and hands the plan's checks to the session, which
// reports each with watch observed. A red recipe, a check observed failing,
// or a failed landing opens one draft PR reverting the merge, and the watch
// ends red. The merge itself, and any deploy of the revert, stay a person's.
export const WINDOW_S = 3600;
const obsEveryS = () => process.env.DEEP_PLAN_WATCH_OBS_EVERY_S !== undefined ? Number(process.env.DEEP_PLAN_WATCH_OBS_EVERY_S) : 300;

// The plan's observability checks, as render stored them.
function planObsChecks(slug) {
  const st = readState(slug);
  const out = [];
  for (const inc of (st && st.increments) || [])
    for (const [id, c] of Object.entries(inc.checks || {}))
      // An after-merge one is the watch's later list (planLaterChecks), not this.
      if (c && c.kind === "observability" && !c.retired && c.when !== "after-merge") out.push({ inc: inc.n, id, name: c.name || id, system: c.system || "", query: c.query || "", expect: c.expect || "" });
  return out;
}

// The plan's after-merge checks still pending (lib/state.mjs isDeferred):
// what the merge owes. A recipe-backed one carries its stored exec, which the
// watch runs at the merge commit; any other is the session's to walk a person
// through, step by step.
export function planLaterChecks(slug) {
  const st = readState(slug);
  const out = [];
  for (const inc of (st && st.increments) || [])
    for (const [id, c] of Object.entries(checksOf(inc)))
      if (c && !c.retired && isDeferred(c))
        out.push({ inc: inc.n, id, name: c.name || id, kind: c.kind || "", ...(c.steps ? { steps: c.steps } : {}),
          ...(c.recipe && c.exec ? { recipe: c.recipe } : {}) });
  return out;
}

// Record an after-merge check's verdict on its increment, under the plan's
// lock. A fail files a deep-plan note: the fix goes on a new branch off the
// base, and nothing is reverted. Returns {status, note} or {error}.
export function recordLater(slug, n, id, status, seen, by = "watch") {
  let name = id, error = "";
  updateState(slug, st => {
    const inc = (st.increments || []).find(i => i.n === Number(n));
    const v = inc && checksOf(inc)[id];
    if (!v || v.retired || v.when !== "after-merge") { error = `${id} is none of increment ${n}'s after-merge checks`; return false; }
    // Only an owed one: a verdict already recorded (by a person, or an
    // earlier run) changes by check pass|fail, never here.
    if (v.status && v.status !== "pending") { error = `${id} (increment ${n}) is already recorded ${v.status}; change it with deep-plan check pass|fail ${slug} ${n} ${id}`; return false; }
    name = v.name || id;
    const { ran, tree, runner, acquire, ...rest } = v;
    inc.checks[id] = { ...rest, status, at: Date.now(), note: seen, by };
    log1(st, `check ${status}: increment ${n} ${id} after the merge (${by}) — ${seen}`);
  });
  if (error) return { error };
  let note = null;
  if (status === "fail") note = fileNote({ slug, inc: Number(n), by, text:
    `After the merge, the check "${name}" (increment ${n}, ${id}) failed: ${seen}. Fix it on a new branch off the base; the merge is not reverted.` });
  return { status, ...(note ? { note: note.id } : {}) };
}

// Run a stored recipe exec at a commit, in a temporary worktree cut there and
// removed after. The verdict says nothing about the tree the plan's root has
// now, so no tree is recorded. {status, note}.
// A run that reached no verdict (the worktree could not be cut, or the
// recipe needs a person's acquire step or a value) is {status: "unrun"}:
// nothing is recorded, and the check stays owed.
export function runAtCommit(root, sha, exec, { env = {} } = {}) {
  const tmp = path.join(PLANS_DIR, `merge-run-${String(sha).slice(0, 8)}-${process.pid}-${Date.now()}`);
  const r = git(root, "worktree", "add", "-q", "--detach", tmp, sha);
  if (r.status !== 0) {
    git(root, "worktree", "prune");
    return { status: "unrun", note: `could not cut a worktree at ${String(sha).slice(0, 8)}: ${((r.stderr || "") + (r.stdout || "")).trim().split("\n").pop()}` };
  }
  try {
    const x = runExec(exec, { root: tmp, env: { MERGE_SHA: sha, ...env } });
    if (x.status !== "pass" && x.status !== "fail") return { status: "unrun", note: `the recipe needs a person first (${x.status})${x.note ? `: ${String(x.note).slice(0, 300)}` : ""}` };
    return { status: x.status, note: String(x.note || x.status).slice(0, 400) };
  } finally { git(root, "worktree", "remove", "--force", tmp); }
}
// laterRuns and the hand-over key a check by increment and id: two
// increments may each have a check of the same id.
export const laterKey = c => `${c.inc}:${c.id}`;

// What a merge gives the watch to look at: {merge, recipes, checks} or
// {error}. The merge commit is fetched first, since its files are read here.
export function deployOf(slug, root, pr) {
  const v = ghJson(root, ["pr", "view", String(pr.number), "--json", "mergeCommit"]);
  const merge = v.value && v.value.mergeCommit && v.value.mergeCommit.oid;
  if (!merge) return { error: `PR #${pr.number}'s merge commit could not be read${v.error ? `: ${v.error}` : ""}` };
  git(root, "fetch", "-q", "origin", pr.baseRefName);
  const ch = changedFiles(root, merge);
  if (ch.error) return { error: ch.error };
  const R = resolver(root);
  const byKey = new Map();
  for (const f of ch.files) for (const r of R.file(f).recipes) if (r.kind === "observability" && !byKey.has(r.key)) byKey.set(r.key, r);
  return { merge, recipes: [...byKey.values()], checks: planObsChecks(slug), later: planLaterChecks(slug) };
}

// When the landing went live: {live: ms} once every land recipe for the
// merge is done or skipped (the merge's own time when none matches),
// {wait: why} while it runs, {red: why} when a step failed, and {unlanded:
// why} when a wait gave up: the deployment never showed, which says nothing
// against the code, so no revert (found on djai, which never deploys).
const WAIT_GAVE_UP = /\bwait gave up after (\d+)s/;
const REASON_MAX = 160;
function landFailure(e) {
  const stage = (e.stages || []).find(s => s.status === "failed");
  const where = `${e.key}${stage ? `'s ${stage.name} stage` : ""}`;
  const err = String(e.error || "");
  const gave = WAIT_GAVE_UP.exec(err);
  if (gave) return { unlanded: `the landing never went live: ${where} waited ${Math.round(Number(gave[1]) / 60)} minutes and gave up` };
  // The runner's reason starts with the stage and may end with the whole
  // command: the stage is said once, and the reason kept short.
  let why = stage && err.startsWith(`${stage.name}: `) ? err.slice(stage.name.length + 2) : err;
  if (why.length > REASON_MAX) why = why.slice(0, REASON_MAX - 1) + "…";
  return { red: `the landing failed at ${where}: ${why || "no reason recorded"}` };
}
// Only the seamux app starts a landing by itself. When none has started
// this long after the merge, no app is watching: the wait says how to run
// it by hand, so a watch outside the app does not wait on nothing forever.
export const LAND_UNSTARTED_S = 10 * 60;
function landed(root, d, at = Date.now()) {
  const plan = landPlan(root, d.merge);
  if (plan.error || !plan.recipes.length) return { live: d.mergedAt };
  const s = landStatus(root, d.merge);
  const rs = Object.values((s && s.recipes) || {});
  const failed = rs.find(r => r.status === "failed");
  if (failed) return landFailure(failed);
  if (!rs.length && at - d.mergedAt > LAND_UNSTARTED_S * 1000) {
    const keys = plan.recipes.map(r => r.key).join(", ");
    return { wait: `no landing of ${d.merge.slice(0, 8)} has started, so the regatta app is not watching this repo: for each recipe (${keys}) the person runs \`deep-plan land run --repo ${root} --merge ${d.merge} --recipe <key>\`, or \`deep-plan land skip\` with the same flags`, unstarted: true };
  }
  if (rs.length < plan.recipes.length || rs.some(r => r.status !== "done" && r.status !== "skipped"))
    return { wait: `the landing of ${d.merge.slice(0, 8)} is not done yet` };
  return { live: Math.max(...rs.map(r => r.ended || 0), d.mergedAt) };
}

// One observability recipe's run: pass or fail, with a note.
function runObs(root, r, d, pr) {
  if (r.steps.some(s => s.writes)) return { status: "skip", note: "a step marked writes is never run by the watch" };
  const exec = { cwd: path.posix.join(r.project || ".", r.cwd || "."), timeout: r.timeout, steps: r.steps.map(({ writes, ...s }) => s), env: r.env || {} };
  const x = runExec(exec, { root, env: { MERGE_SHA: d.merge, PR: String(pr), REPO: root } });
  return { status: x.status === "pass" ? "pass" : "fail", note: x.status === "pass" ? "" : String(x.note || x.status).slice(0, 400) };
}

// The draft revert: a revert/<slug>-<merge> branch from the base with the
// merge reverted, pushed, and a draft PR. Once per watch. {url} or {error}.
export function openRevert(slug, root, w, why) {
  const d = w.deploy;
  if (d.revert) return d.revert;
  const branch = `revert/${slug}-${d.merge.slice(0, 8)}`;
  const tmp = path.join(PLANS_DIR, `${slug}.runs`, `revert-${d.merge.slice(0, 8)}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  const say = r => ((r.stderr || "") + (r.stdout || "")).trim().split("\n").pop();
  // One revert per merge: a branch origin already holds is an earlier one.
  if ((git(root, "ls-remote", "origin", `refs/heads/${branch}`).stdout || "").trim())
    return { error: `origin already has ${branch}, an earlier revert of this merge: no second one opened` };
  git(root, "fetch", "-q", "origin", d.base);
  // A local branch left by an earlier run, never pushed, is cut again.
  git(root, "branch", "-D", branch);
  let r = git(root, "worktree", "add", "-q", "-b", branch, tmp, `origin/${d.base}`);
  if (r.status !== 0) return { error: `could not cut ${branch}: ${say(r)}` };
  try {
    const parents = (git(tmp, "rev-list", "--parents", "-n", "1", d.merge).stdout || "").trim().split(/\s+/).length - 1;
    r = git(tmp, "revert", "--no-edit", ...(parents > 1 ? ["-m", "1"] : []), d.merge);
    if (r.status !== 0) { git(tmp, "revert", "--abort"); return { error: `git revert of ${d.merge.slice(0, 8)} did not apply cleanly: ${say(r)}` }; }
    r = git(tmp, "push", "-q", "origin", `${branch}:${branch}`);
    if (r.status !== 0) return { error: `could not push ${branch}: ${say(r)}` };
    const body = `${MARK}\nReverts #${w.pr} (${d.merge.slice(0, 8)}), opened as a draft by the seamux watch: ${why}.\n\nA person decides whether to merge it.`;
    const c = CI.ghAct(["pr", "create", "--draft", "--base", d.base, "--head", branch, "--title", `Revert #${w.pr} (${d.merge.slice(0, 8)})`, "--body", body], root);
    if (!c.ok) return { error: `gh pr create failed: ${c.out}` };
    return { url: c.out.split("\n").pop(), branch };
  } finally {
    git(root, "worktree", "remove", "--force", tmp);
    // Pushed or not, the local copy goes: origin's is the revert.
    git(root, "branch", "-D", branch);
  }
}

// An after-merge check's verdict as the plan holds it now: a person may have
// recorded it with check pass or fail, outside the watch.
function laterStatus(slug, c) {
  const st = readState(slug);
  const inc = ((st && st.increments) || []).find(i => i.n === c.inc);
  const v = inc && checksOf(inc)[c.id];
  return v ? v.status || "pending" : "gone";
}
// The merge's after-merge checks nobody has recorded yet.
function laterPending(slug, later) {
  return (later || []).filter(c => laterStatus(slug, c) === "pending");
}
export function laterFailComment(c, seen, noteId) {
  return `${MARK}\n**seamux watch: an after-merge check failed**: ${c.name} (increment ${c.inc}, \`${c.id}\`): ${seen}.\n\n` +
    `The merge is not reverted. The fix goes on a new branch off the base${noteId ? `; deep-plan note ${noteId} holds it` : ""}.`;
}

// One look after the merge. Returns the record, as look does.
export function deployLook({ slug, root, w, pr, at }) {
  const end = (why, status) => { w = endWatch(slug, root, w, why, status); return { status: w.status, why: w.why, pr: w.pr }; };
  if (!w.deploy) {
    const d = deployOf(slug, root, pr);
    if (d.error) { writeWatch(slug, w); return { status: "running", phase: "deploy", wait: d.error, pr: pr.number }; }
    if (!d.recipes.length && !d.checks.length && !d.later.length) return end(`PR #${pr.number} is merged, and nothing in it is watched after the landing`, "done");
    w.deploy = { merge: d.merge, base: pr.baseRefName, mergedAt: at, live: 0, recipes: d.recipes.map(r => r.key), checks: d.checks,
      later: d.later, laterRuns: {}, runs: {}, observed: {}, revert: null };
  }
  const d = w.deploy;
  if (!d.live) {
    const l = landed(root, d, at);
    if (l.unlanded) return end(`${l.unlanded}; no revert, since a landing that never went live says nothing against the code`, "unlanded");
    if (l.red) { const rv = openRevert(slug, root, w, l.red); d.revert = rv; return end(`${l.red}; ${rv.url ? `draft revert PR ${rv.url}` : `no revert opened (${rv.error})`}`, "red"); }
    if (l.wait) { writeWatch(slug, w); return { status: "running", phase: "deploy", wait: l.wait, ...(l.unstarted ? { unstarted: true } : {}), pr: pr.number, merge: d.merge }; }
    d.live = l.live;
  }
  // The recipes as the checkout holds them now, by the keys the merge chose.
  const recipes = new Map();
  const R = resolver(root);
  for (const f of changedFiles(root, d.merge).files || []) for (const r of R.file(f).recipes) if (d.recipes.includes(r.key) && !recipes.has(r.key)) recipes.set(r.key, r);
  let open = 0, red = "";
  for (const key of d.recipes) {
    const r = recipes.get(key);
    const win = ((r && r.window) || WINDOW_S) * 1000;
    if (at - d.live > win) continue;
    open++;
    const last = d.runs[key];
    if (!r || (last && at - last.at < obsEveryS() * 1000)) continue;
    const x = runObs(root, r, d, w.pr);
    d.runs[key] = { at, status: x.status, note: x.note, n: ((last && last.n) || 0) + 1 };
    if (x.status === "fail") { red = `observability recipe ${key} failed ${Math.round((at - d.live) / 60000)} minutes after the landing: ${x.note}`; break; }
  }
  const failedCheck = d.checks.find(c => d.observed[c.id] && d.observed[c.id].status === "fail");
  if (!red && failedCheck) red = `the plan's observability check ${failedCheck.name} was observed failing: ${d.observed[failedCheck.id].seen}`;
  if (red) { const rv = openRevert(slug, root, w, red); d.revert = rv; return end(`${red}; ${rv.url ? `draft revert PR ${rv.url}` : `no revert opened (${rv.error})`}`, "red"); }
  const unobserved = d.checks.filter(c => !d.observed[c.id]);
  const checksOpen = unobserved.length && at - d.live <= WINDOW_S * 1000;
  // The merge's after-merge checks (ADR: a failed one files a note, and the
  // fix goes on a new branch; no revert). A recipe-backed one runs here once,
  // at the merge commit; the rest wait on the session walking the person
  // through them, and on whoever records them, here or by check pass.
  d.later = d.later || []; d.laterRuns = d.laterRuns || {};
  for (const c of d.later) {
    if (!c.recipe || d.laterRuns[laterKey(c)]) continue;
    const st = readState(slug);
    const inc = ((st && st.increments) || []).find(i => i.n === c.inc);
    const v = inc && checksOf(inc)[c.id];
    if (!v || !isDeferred(v) || !v.exec) continue;
    const x = runAtCommit(root, d.merge, v.exec, { env: { PR: String(w.pr), REPO: root } });
    // An unrun one is not retried: it goes to the session with the rest.
    const rec = x.status === "unrun" ? {} : recordLater(slug, c.inc, c.id, x.status, `run at the merge ${d.merge.slice(0, 8)}: ${x.note}`);
    d.laterRuns[laterKey(c)] = { at, status: x.status, note: x.note, ...(rec.note ? { filed: rec.note } : {}) };
    if (x.status === "fail" && w.pr) CI.ghAct(["pr", "comment", String(w.pr), "--body", laterFailComment(c, x.note, rec.note)], root);
  }
  const owedNow = laterPending(slug, d.later);
  const laterOpen = owedNow.length && at - d.live <= WINDOW_S * 1000;
  if (!open && !checksOpen && !laterOpen) {
    const mins = Math.round(Math.max(WINDOW_S, ...[...recipes.values()].map(r => r.window || 0)) / 60);
    const failed = d.later.filter(c => laterStatus(slug, c) === "fail");
    return end(`PR #${pr.number} landed` + (d.recipes.length ? ` and stayed green: ${d.recipes.length} observability recipe(s) over their window (up to ${mins} minutes)` : "") +
      (unobserved.length ? `; ${unobserved.length} of the plan's observability checks were never reported` : "") +
      (failed.length ? `; ${failed.length} after-merge check(s) failed and each has a note for its fix` : "") +
      (owedNow.length ? `; ${owedNow.length} after-merge check(s) are still owed (deep-plan owed ${slug} lists them)` : ""), "done");
  }
  const todo = unobserved.length && w.handed.observe !== d.merge ? ["observe"] : [];
  if (todo.length) w.handed.observe = d.merge;
  const handLater = owedNow.length && w.handed.afterMerge !== d.merge;
  if (handLater) { todo.push("after-merge"); w.handed.afterMerge = d.merge; }
  writeWatch(slug, w);
  return { status: "running", phase: "deploy", slug, pr: pr.number, merge: d.merge, live: new Date(d.live).toISOString(), url: pr.url,
    recipes: d.recipes.map(k => ({ key: k, ...(d.runs[k] || { status: "not run yet" }) })), todo, handBack: !!todo.length,
    checks: todo.includes("observe") ? unobserved : [], later: handLater ? owedNow : [],
    laterRuns: Object.entries(d.laterRuns).map(([k, x]) => { const i = k.indexOf(":"); return i > 0 ? { inc: Number(k.slice(0, i)), id: k.slice(i + 1), ...x } : { id: k, ...x }; }),
    level: w.level, labels: [], conflict: false, comments: [] };
}
