// What each increment landed: its commits, read from git, and the pull
// requests of the branches it was built on, read from gh.
//
// Commits are read from the branch the plan was built on (go records it
// beside the start sha) and given to increments by when they were authored
// (attributeCommits). `deep-plan landed` keeps the last read in the cache,
// so the page still lists them once the branch is deleted after a merge.
//
// Pull requests live in a cache beside the plan's pages,
// <slug>.landed.json, written by `deep-plan landed <slug>`. A render never
// reaches the network: it reads the cache. The served page asks the server
// to refresh it now and then (serve.mjs /plan-landed), and a refresh that
// changed something re-renders the page.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { PLANS_DIR } from "./state.mjs";

const GHB = () => process.env.DEEP_PLAN_GH || "gh";
// One increment's list stops here; the rest are counted, not listed.
export const COMMITS_MAX = 60;

const git = (root, args) => {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 20000 });
  return r.status === 0 ? r.stdout : null;
};

// The branch HEAD is on, or "" when it is detached or there is no repo.
export function branchOf(root) {
  if (!root) return "";
  const b = (git(root, ["rev-parse", "--abbrev-ref", "HEAD"]) || "").trim();
  return b && b !== "HEAD" ? b : "";
}

// The web address of origin on GitHub (https://github.com/<owner>/<repo>),
// from an https or ssh remote, or "" for any other host: a link to a host we
// cannot spell would be a guess.
export function githubWeb(root) {
  const u = root ? (git(root, ["remote", "get-url", "origin"]) || "").trim() : "";
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(u);
  return m ? `https://github.com/${m[1]}/${m[2]}` : "";
}

// Each increment's commits: n -> {commits: [{sha, subject, at}], total}.
//
// A commit belongs to the increment that had started when it was authored
// (handoff used this rule first). Start shas alone cannot say it: under
// auto-go the next increment's go records HEAD before the commit that closes
// the one before, and a rebase can leave them off the branch. Author time
// survives a rebase, where committer time does not.
//
// The commits read are the plan's branch's own: first parent only, past the
// earliest start sha still on it, so a merge from main brings nothing in.
// When no start sha is on it any more (a rebase), every commit authored
// since the first go is read. null when the branch cannot be read (gone
// after a merge, or no repo): the caller keeps what it had.
export function attributeCommits(st) {
  const incs = st.increments || [];
  const began = incs.map(i => ({ n: i.n, t: i.startedAt || i.authorizedAt || 0 })).filter(x => x.t).sort((a, b) => a.t - b.t);
  if (!st.root || !began.length) return null;
  const tip = planTip(st);
  if (!tip) return null;
  // One ancestry check per distinct start sha (increments often share one),
  // then one merge-base over them all: the earliest is the start every
  // other descends from, when there is one. A render runs this, so it stays
  // linear in increments, not quadratic.
  const starts = [...new Set(incs.map(i => i.startSha).filter(Boolean))].filter(s => reaches(st.root, s, tip));
  const base = starts.length > 1 ? (git(st.root, ["merge-base", "--octopus", ...starts]) || "").trim() : starts[0] || "";
  const first = starts.find(s => base && (s === base || s.startsWith(base) || base.startsWith(s)));
  const args = ["log", "--first-parent", "--no-merges", "--reverse", "--format=%H%x09%at%x09%s"];
  if (first) args.push(`${first}..${tip}`);
  else args.push(`--since=@${Math.floor(began[0].t / 1000) - 60}`, tip);
  const out = git(st.root, args);
  if (out === null) return null;
  const by = new Map();
  for (const line of out.split("\n").filter(Boolean)) {
    const [sha, at, ...rest] = line.split("\t");
    const t = Number(at) * 1000;
    // The commit that closes an increment can land just after its done, and
    // its own write can mark the next one working first: a commit within
    // three minutes of an increment's done is that increment's.
    const justDone = incs.filter(i => i.doneAt && i.doneAt <= t + 1000 && t - i.doneAt < 180000).sort((a, b) => b.doneAt - a.doneAt)[0];
    const own = justDone ? { n: justDone.n } : began.filter(x => x.t <= t + 1000).pop() || (first ? began[0] : null);
    if (!own) continue;
    if (!by.has(own.n)) by.set(own.n, []);
    by.get(own.n).push({ sha, at: t, subject: rest.join("\t") });
  }
  const res = new Map();
  for (const [n, all] of by) res.set(n, { commits: all.slice(-COMMITS_MAX), total: all.length });
  return res;
}

const refOk = (root, ref) => spawnSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0;
// Where the plan's commits end: the branch its latest go recorded, while
// that branch is here; an older plan that recorded none reads HEAD's branch.
// "" when the recorded branch is gone (deleted after the merge).
export function planTip(st) {
  const latest = [...(st.increments || [])].filter(i => i.branch).sort((a, b) => (b.authorizedAt || 0) - (a.authorizedAt || 0))[0];
  if (latest) return refOk(st.root, `refs/heads/${latest.branch}`) ? `refs/heads/${latest.branch}` : "";
  return branchOf(st.root) ? "HEAD" : "";
}

const reaches = (root, a, b) => spawnSync("git", ["-C", root, "merge-base", "--is-ancestor", a, b]).status === 0;

// What the page shows for each increment: read from git when the branch is
// here, else what the cache kept from the last read.
export function incCommits(st, landed = null) {
  const live = attributeCommits(st);
  if (live) return live;
  const kept = (landed && landed.commits) || {};
  return new Map(Object.entries(kept).map(([n, v]) => [Number(n), v]));
}

// ---------------------------------------------------------------- the cache

export const landedFile = slug => path.join(PLANS_DIR, slug + ".landed.json");
export function readLanded(slug) {
  try { return JSON.parse(fs.readFileSync(landedFile(slug), "utf8")); } catch { return null; }
}

// A PR's checks as counts, from gh's statusCheckRollup: a check run has a
// conclusion once it finished, a status context has a state.
export function rollupCounts(rollup) {
  const c = { pass: 0, fail: 0, pending: 0 };
  for (const r of rollup || []) {
    const v = String(r.conclusion || r.state || "").toUpperCase();
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(v)) c.pass++;
    else if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(v)) c.fail++;
    else c.pending++;
  }
  return c;
}

// The PRs whose head is one of these branches, newest first, from gh:
// {prs, error}. Nothing is thrown: no gh, no auth or no network is an error
// string, and the caller keeps what it had.
export function fetchPrs(root, branches) {
  const prs = [];
  for (const b of branches) {
    const r = spawnSync(GHB(), ["pr", "list", "--head", b, "--state", "all", "--limit", "5",
      "--json", "number,url,state,isDraft,title,headRefName,statusCheckRollup"], { cwd: root, encoding: "utf8", timeout: 30000 });
    if (r.error || r.status !== 0) return { prs: null, error: ((r.stderr || (r.error && r.error.message) || `gh exit ${r.status}`).trim().split("\n").pop()) };
    let list;
    try { list = JSON.parse(r.stdout || "[]"); } catch { return { prs: null, error: "gh gave no JSON" }; }
    for (const p of list || []) prs.push({ number: p.number, url: p.url, state: String(p.state || "").toLowerCase(),
      draft: !!p.isDraft, title: p.title || "", branch: p.headRefName || b, checks: rollupCounts(p.statusCheckRollup) });
  }
  prs.sort((a, b) => b.number - a.number);
  return { prs, error: "" };
}

// The branches a plan was built on: each increment's, recorded at go, and
// the root's own when none recorded one (an older plan).
export function planBranches(st) {
  const set = new Set((st.increments || []).map(i => i.branch).filter(Boolean));
  if (!set.size) { const b = branchOf(st.root); if (b) set.add(b); }
  return [...set];
}

// Refresh the cache: {changed, rec}. `sig` names what the page shows (the
// PRs and HEAD), so a refresh that found nothing new writes nothing and the
// page is not reloaded.
export function refreshLanded(st, { now = Date.now() } = {}) {
  const prior = readLanded(st.slug) || {};
  const branches = planBranches(st);
  const { prs, error } = branches.length ? fetchPrs(st.root, branches) : { prs: [], error: "" };
  const head = st.root ? (git(st.root, ["rev-parse", "HEAD"]) || "").trim() : "";
  const live = attributeCommits(st);
  const rec = { slug: st.slug, at: now, head, branches, prs: prs || prior.prs || [], error,
    web: githubWeb(st.root) || prior.web || "",
    commits: live ? Object.fromEntries(live) : prior.commits || {} };
  const sig = r => JSON.stringify([r.head, r.prs, r.web, r.error, r.commits]);
  const changed = sig(rec) !== sig(prior);
  fs.mkdirSync(PLANS_DIR, { recursive: true });
  fs.writeFileSync(landedFile(st.slug), JSON.stringify(rec, null, 2) + "\n");
  return { changed, rec };
}

// The PR an increment's commits went out in: the newest open one on its
// branch, else the newest of any state. No branch (a plan from before go
// recorded one) matches only when the cache read a single branch, the
// root's own; in a plan that mixes both, it matches nothing rather than
// some other increment's PR.
export function prFor(landed, branch) {
  const prs = (landed && landed.prs) || [];
  if (!branch && ((landed && landed.branches) || []).length !== 1) return null;
  const mine = prs.filter(p => !branch || p.branch === branch);
  return mine.find(p => p.state === "open") || mine[0] || null;
}
