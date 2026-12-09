// A review's GitHub pull request: which PR it belongs to, what GitHub says
// about it now, and posting findings to it. Every gh call lookout makes is
// here, through LOOKOUT_GH so the probe can stand a fake in.
//
// `sync` writes one block onto the review record, `github`:
//   { repo, pr, url, state, draft, title, headRef, head, reviewed, behind,
//     threads: [{ id, path, line, originalLine, side, outdated, resolved,
//                 comments: [{ id, author, body, at, url }] }],
//     checks: [{ name, workflow, bucket, state, link, startedAt, completedAt }],
//     viewer, stale: { <f#|t#>: why }, error, changedAt }
// and each posted item carries `github: { commentId, url, reviewUrl, postedAt }`.
// The record is rewritten only when that block changes, so a quiet PR never
// redraws an open page. When a sync last ran, and any back-off after a rate
// limit, live in lookout's own state file, not in the record.
//
// Staleness is per line, as GitHub's "outdated" is: an item is stale when
// the code within CONTEXT lines of it changed between the head it was
// reviewed at (its `at`, else the review's head) and the PR's head, or its
// file was deleted there. GitHub threads keep GitHub's own word.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import * as S from "./store.mjs";

export const GH = () => process.env.LOOKOUT_GH || "gh";
export const STATE_FILE = process.env.LOOKOUT_GH_STATE ||
  path.join(os.homedir(), ".claude", "lookout", "gh-sync.json");
// A sync this recent is skipped unless forced: the page server and the app
// both ask, and either may ask twice.
export const MIN_GAP_MS = Number(process.env.LOOKOUT_GH_MIN_GAP_MS) || 45 * 1000;
// A branch with no PR is asked again after this long.
export const NO_PR_GAP_MS = 10 * 60 * 1000;
// After a rate limit, nothing is asked for this long.
export const BACKOFF_MS = 10 * 60 * 1000;
export const CONTEXT = 3;
export const IDLE_MS = 14 * 24 * 3600 * 1000;
const MAX_BODY = 4000;
const TIMEOUT = 60 * 1000;

const clip = (s, n = MAX_BODY) => String(s ?? "").slice(0, n);
const parse = s => { try { return JSON.parse(s); } catch { return null; } };

export function gh(args, { cwd, input } = {}) {
  // A missing cwd fails as ENOENT too: say which is gone.
  if (cwd && !fs.existsSync(cwd)) return { error: `the review's checkout is gone: ${cwd}` };
  const r = spawnSync(GH(), args, { encoding: "utf8", cwd, input, timeout: TIMEOUT,
                                    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  if (r.error && r.error.code === "ENOENT") return { error: `${GH()} is not installed (or not on PATH)` };
  if (r.error) return { error: `${GH()} ${args.slice(0, 2).join(" ")}: ${r.error.message}` };
  return { status: r.status, out: r.stdout || "", err: (r.stderr || "").trim() };
}
// A reply that says GitHub is limiting us: back off rather than ask again.
// A 403 alone is a permission error, not a limit: only the words say so.
export const limited = r => !!r && r.status !== 0 && /rate limit|secondary rate|abuse detection|HTTP 429/i.test(r.err || "");
const fail = (r, what) => r.error || `${what}: ${(r.err || r.out || "").split("\n").filter(Boolean).pop() || "exit " + r.status}`;

function git(root, args) {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: TIMEOUT });
  return r.status === 0 ? r.stdout : null;
}

// ---------------------------------------------------------------- state

export function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {}; } catch { return {}; }
}
export function writeState(st) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = STATE_FILE + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2) + "\n");
    fs.renameSync(tmp, STATE_FILE);
  } catch { /* a state we cannot write costs only an extra sync */ }
}
// The page server and the app both write the file: read-modify-write under
// a lock directory, broken when older than a few seconds.
function withStateLock(fn) {
  const lock = STATE_FILE + ".lock";
  let held = false;
  for (let i = 0; i < 100 && !held; i++) {
    try { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.mkdirSync(lock); held = true; }
    catch {
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmdirSync(lock); } catch { /* raced */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try { return fn(); } finally { if (held) try { fs.rmdirSync(lock); } catch { /* gone */ } }
}
// `key` is a review id, or VIEWER (no review id can start with "_").
export const VIEWER = "_viewer";
function setState(key, patch) {
  return withStateLock(() => {
    const st = readState();
    st[key] = { ...(st[key] || {}), ...patch };
    writeState(st);
    return st[key];
  });
}

// A rate limit is the account's, not one review's: it holds every read back
// (review syncs and `gh prs`) under one key no review id can take.
export const LIMIT = "_limit";
const limitedNow = (st, now) => { const u = (st[LIMIT] || {}).backoffUntil; return !!u && now < u; };
function backOff(id, now) {
  if (id) setState(id, { backoffUntil: now + BACKOFF_MS });
  setState(LIMIT, { backoffUntil: now + BACKOFF_MS });
}

// ---------------------------------------------------------------- linking

// A PR as pasted: 123, #123, owner/repo#123, or a github.com /pull/ URL.
export function parsePrRef(s) {
  const t = String(s || "").trim();
  let m = /^#?(\d+)$/.exec(t);
  if (m) return { repo: "", pr: Number(m[1]) };
  m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(t);
  if (m) return { repo: m[1], pr: Number(m[2]) };
  m = /^(?:https?:\/\/)?github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/pull\/(\d+)/.exec(t);
  if (m) return { repo: m[1], pr: Number(m[2]) };
  return null;
}
const repoOfUrl = u => (/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/.exec(u || "") || [])[1] || "";

const PR_FIELDS = "number,url,state,isDraft,title,headRefName,headRefOid";

// The PR a review belongs to: the one its record already names, the one it
// was opened with (--pr, kept as prRef), else the open PR for its branch.
// A patch review has no branch to ask about. Returns { link } or { none } or
// { error, limited }.
export function findLink(review) {
  const src = review.source || {};
  const root = src.root;
  // A --pr the review was (re-)opened with wins over the PR a sync saved.
  const asked = review.prRef ? parsePrRef(review.prRef) : null;
  const known = review.github && review.github.pr ? { repo: review.github.repo, pr: review.github.pr } : null;
  const ref = asked && !(known && known.pr === asked.pr && (!asked.repo || sameRepo(asked.repo, known.repo))) ? asked : known || asked;
  let r;
  if (ref) r = gh(["pr", "view", String(ref.pr), ...(ref.repo ? ["-R", ref.repo] : []), "--json", PR_FIELDS], { cwd: root });
  else if (src.kind === "patch") return { none: "no branch to find a pull request for" };
  else if (src.branch) r = gh(["pr", "view", src.branch, "--json", PR_FIELDS], { cwd: root });
  if (r && r.error) return { error: r.error };
  if (r && limited(r)) return { error: fail(r, "gh pr view"), limited: true };
  if ((!r || r.status !== 0) && !ref) {
    // No PR by branch name (a detached HEAD, a branch that never had its own
    // PR, a family child merged into its parent's): the PRs holding the
    // reviewed commit.
    const byCommit = prOfCommit(root, src.kind === "range" ? src.newRev : src.head);
    if (byCommit.error || byCommit.limited) return byCommit;
    if (!byCommit.pr) return { none: src.branch ? `no pull request for ${src.branch} or its commit` : "no branch or commit to find a pull request for" };
    r = gh(["pr", "view", String(byCommit.pr), "--json", PR_FIELDS], { cwd: root });
    if (r.error) return { error: r.error };
    if (limited(r)) return { error: fail(r, "gh pr view"), limited: true };
  }
  if (r.status !== 0) return ref ? { error: fail(r, "gh pr view") } : { none: `no pull request for ${src.branch}` };
  const v = parse(r.out);
  if (!v || !v.number) return { error: "gh pr view answered without a PR" };
  return { link: { repo: repoOfUrl(v.url) || (ref && ref.repo) || "", pr: v.number, view: v } };
}

// The PR a commit belongs to, from GitHub's list of PRs that contain it: an
// open one first, else the one merged last; a PR closed without merging is
// never one (findings could be posted to it). { pr } or {} or { error }.
export function prOfCommit(root, sha) {
  if (!root || !/^[0-9a-f]{7,40}$/.test(String(sha || ""))) return {};
  const r = gh(["api", `repos/{owner}/{repo}/commits/${sha}/pulls`], { cwd: root });
  if (r.error) return { error: r.error };
  if (limited(r)) return { error: fail(r, "gh api commits/pulls"), limited: true };
  if (r.status !== 0) return {};
  const list = Array.isArray(parse(r.out)) ? parse(r.out) : [];
  const open = list.filter(p => p && p.state === "open" && p.number);
  if (open.length) return { pr: open[0].number };
  const merged = list.filter(p => p && p.merged_at && p.number).sort((a, b) => String(b.merged_at).localeCompare(String(a.merged_at)));
  return merged.length ? { pr: merged[0].number } : {};
}

// Whether the review was (re-)opened with a --pr other than the one it saved.
export function switching(review) {
  const asked = review.prRef ? parsePrRef(review.prRef) : null;
  const g = review.github || {};
  return !!asked && !!g.pr && (asked.pr !== g.pr || (!!asked.repo && !sameRepo(asked.repo, g.repo)));
}
// GitHub names are case-blind: Owner/Repo and owner/repo are one repository.
export const sameRepo = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

// ---------------------------------------------------------------- reading

// Threads come 100 a page, followed to MAX_THREAD_PAGES; a thread's first
// 100 comments are read and the rest counted (`more`).
export const THREADS_QUERY = `query($owner:String!,$name:String!,$n:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$n){
reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id path line originalLine diffSide isOutdated isResolved
comments(first:100){totalCount nodes{databaseId author{login} body createdAt url}}}}}}}`;
export const MAX_THREAD_PAGES = 10;
const threadsPage = v => (((((v || {}).data || {}).repository || {}).pullRequest || {}).reviewThreads) || null;

export function threadsOf(v) {
  const nodes = (threadsPage(v) || {}).nodes;
  if (!Array.isArray(nodes)) return null;
  return nodes.filter(Boolean).map(t => ({
    id: String(t.id || ""), path: String(t.path || ""),
    line: Number.isInteger(t.line) ? t.line : null,
    originalLine: Number.isInteger(t.originalLine) ? t.originalLine : null,
    side: t.diffSide === "LEFT" ? "old" : "new",
    outdated: !!t.isOutdated, resolved: !!t.isResolved,
    comments: (((t.comments || {}).nodes) || []).filter(Boolean).map(c => ({
      id: c.databaseId, author: (c.author && c.author.login) || "ghost",
      body: clip(c.body), at: c.createdAt || "", url: c.url || "" })),
    more: Math.max(0, ((t.comments || {}).totalCount || 0) - (((t.comments || {}).nodes) || []).length),
  }));
}

export function checksOf(rows) {
  if (!Array.isArray(rows)) return null;
  return rows.map(c => ({ name: String(c.name || ""), workflow: c.workflow || "", bucket: c.bucket || "",
    state: c.state || "", link: c.link || "", startedAt: c.startedAt || "", completedAt: c.completedAt || "" }));
}

function viewer(st, now) {
  const v = st[VIEWER];
  if (v && v.login && now - (v.at || 0) < 24 * 3600 * 1000) return v.login;
  const r = gh(["api", "user", "--jq", ".login"]);
  const login = r.status === 0 ? r.out.trim() : "";
  if (login) setState(VIEWER, { login, at: now });
  return login;
}

// ---------------------------------------------------------------- staleness

// The hunks of `git diff -U0 a b -- file` as old-side ranges [start, end].
export function changedRanges(diff) {
  const out = [];
  for (const m of String(diff || "").matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const start = Number(m[1]), n = m[2] === undefined ? 1 : Number(m[2]);
    // A pure insertion (n = 0) sits after line `start`.
    out.push(n === 0 ? [start, start + 1] : [start, start + n - 1]);
  }
  return out;
}
export const touches = (ranges, line, ctx = CONTEXT) => ranges.some(([a, b]) => line >= a - ctx && line <= b + ctx);

// The head's objects, so it can be diffed: already here (the usual case in a
// session, where the branch is checked out), else fetched from the remote
// whose URL is the PR's repo, into refs/lookout/<id>/head only.
function haveHead(root, id, repo, pr, head) {
  if (git(root, ["cat-file", "-e", head + "^{commit}"]) !== null) return true;
  const remotes = git(root, ["remote", "-v"]) || "";
  const want = repo.toLowerCase();
  let remote = "";
  for (const line of remotes.split("\n")) {
    const [name, url] = line.split(/\s+/);
    if (!name || !url) continue;
    const p = url.toLowerCase().replace(/^(https?:\/\/|ssh:\/\/git@|git@)github\.com[/:]/, "").replace(/\/$/, "").replace(/\.git$/, "");
    if (p === want && (!remote || name === "origin")) remote = name;
  }
  if (!remote) return false;
  git(root, ["fetch", "--quiet", "--no-tags", remote, `+refs/pull/${pr}/head:refs/lookout/${id}/head`]);
  return git(root, ["cat-file", "-e", head + "^{commit}"]) !== null;
}

// { <id>: why } for the review's findings and comment threads on the new
// side. An item whose head is no longer in the checkout (the branch was
// rewritten) is stale too: nothing can say its code is unchanged.
export function staleness(review, head, root) {
  const stale = {};
  const base = (review.source || {}).head || "";
  const cache = new Map();
  const rangesFor = (at, file) => {
    const k = at + "\0" + file;
    if (!cache.has(k)) {
      const d = git(root, ["diff", "-U0", "--no-color", "--no-ext-diff", at, head, "--", file]);
      cache.set(k, d === null ? null : { gone: /^deleted file mode/m.test(d), ranges: changedRanges(d) });
    }
    return cache.get(k);
  };
  for (const x of [...(review.findings || []), ...(review.threads || [])]) {
    if (!x || !x.file || (x.side || "new") !== "new") continue;
    const at = x.at || base;
    if (!at || at === head) continue;
    const r = rangesFor(at, x.file);
    if (!r) {
      if (git(root, ["cat-file", "-e", at + "^{commit}"]) === null)
        stale[x.id] = `the commit it was read on (${at.slice(0, 8)}) is gone, so the branch was rewritten`;
      continue;
    }
    if (r.gone) stale[x.id] = "its file was deleted on the PR's head";
    else if (touches(r.ranges, x.line)) stale[x.id] = `the code around line ${x.line} changed after it was reviewed`;
  }
  return stale;
}

// ---------------------------------------------------------------- sync

const sameBlock = (a, b) => {
  const strip = g => g ? { ...g, changedAt: undefined } : null;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
};

// One look at GitHub for review `id`. Returns { skipped } | { linked: false,
// why } | { changed, github } | { error }.
// `visible`: the page is in view (lookout serve asks so). A closed PR or an
// idle review is then synced anyway, so what is on screen is current; the
// rate floor and a back-off still hold. Unseen, a closed PR is looked at
// again once a day, so one that is reopened is noticed.
export const CLOSED_RECHECK_MS = 24 * 3600 * 1000;
export function sync(id, { force = false, visible = false, now = Date.now() } = {}) {
  if (!S.exists(id)) return { error: "no review " + id };
  const st0 = readState();
  const me = st0[id] || {};
  if (!force && ((me.backoffUntil && now < me.backoffUntil) || limitedNow(st0, now))) return { skipped: "backing off after a GitHub rate limit" };
  if (!force && me.at && now - me.at < MIN_GAP_MS) return { skipped: "synced moments ago" };
  if (!force && me.noPrAt && now - me.noPrAt < NO_PR_GAP_MS) return { skipped: "no pull request, asked recently" };
  const review = S.read(id);
  // A merged or closed PR had its last sync when it was seen so; a review
  // nobody has touched in IDLE_MS is left alone too. Both still sync forced.
  const was = (review.github || {}).state;
  const quiet = !force && !visible;
  if (quiet && was && was !== "OPEN" && !switching(review) && me.at && now - me.at < CLOSED_RECHECK_MS)
    return { skipped: `the pull request is ${was.toLowerCase()}` };
  if (quiet && Date.parse(review.updatedAt || "") < now - IDLE_MS) return { skipped: "the review has been idle for two weeks" };
  setState(id, { at: now });

  const root = (review.source || {}).root;
  const found = findLink(review);
  if (found.limited) { backOff(id, now); return record(id, review, { error: found.error }); }
  if (found.error) return record(id, review, { error: found.error });
  if (found.none) { setState(id, { noPrAt: now }); return { linked: false, why: found.none }; }
  const { repo, pr, view } = found.link;
  const [owner, name] = repo.split("/");

  // -f for the names: -F would send a repo called "123" as a number.
  let tq, threads = [];
  for (let page = 0, after = ""; page < MAX_THREAD_PAGES; page++) {
    tq = gh(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `n=${pr}`,
             ...(after ? ["-f", `after=${after}`] : []), "-f", `query=${THREADS_QUERY}`], { cwd: root });
    const v = tq.status === 0 ? parse(tq.out) : null;
    const got = v ? threadsOf(v) : null;
    if (!got) { threads = null; break; }
    threads.push(...got);
    const info = (threadsPage(v) || {}).pageInfo || {};
    if (!info.hasNextPage || !info.endCursor) break;
    after = info.endCursor;
  }
  const cq = gh(["pr", "checks", String(pr), "-R", repo, "--json", "name,state,bucket,link,workflow,startedAt,completedAt"], { cwd: root });
  if (limited(tq) || limited(cq)) {
    backOff(id, now);
    return record(id, review, { error: "GitHub is rate limiting; lookout waits ten minutes before asking again" });
  }
  // What the last sync saw stands in for a failed read, but only for the same PR.
  const prev = review.github && review.github.pr === pr && sameRepo(review.github.repo, repo) ? review.github : {};
  // gh exits 8 while checks are pending and 1 when one failed; the JSON is
  // the answer either way. None reported yet is an empty list.
  const checks = cq.out && cq.out.trim() ? checksOf(parse(cq.out))
    : /no checks reported/i.test(cq.err || "") ? [] : null;
  const head = view.headRefOid || "";
  const reviewed = (review.source || {}).head || "";
  let behind = null, stale = prev.stale || {};
  if (head && root && haveHead(root, id, repo, pr, head)) {
    if (reviewed && reviewed !== head) {
      const n = git(root, ["rev-list", "--count", `${reviewed}..${head}`]);
      behind = n === null ? null : Number(n.trim());
    } else behind = 0;
    stale = staleness(review, head, root);
  }
  const errors = [threads ? "" : fail(tq, "review threads"), checks ? "" : fail(cq, "gh pr checks")].filter(Boolean);
  const block = {
    repo, pr, url: view.url || "", state: view.state || "", draft: !!view.isDraft, title: view.title || "",
    headRef: view.headRefName || "", head, reviewed, behind,
    threads: threads || prev.threads || [], checks: checks || prev.checks || [],
    viewer: viewer(st0, now) || prev.viewer || "", stale,
    error: errors.join("; ") || null,
  };
  return record(id, review, block);
}

// Write the block (or an error onto the block already there) only when it
// changed.
function record(id, review, block) {
  const next = block.repo ? block : { ...(review.github || {}), error: block.error };
  if (sameBlock(review.github, next)) return { changed: false, github: review.github };
  next.changedAt = new Date().toISOString();
  // Not S.update: what GitHub says is not activity on the review, so
  // updatedAt (the lists' order, the idle rule) stays; the page watches
  // github.changedAt as well.
  const out = S.withLock(id, () => {
    const cur = S.read(id);
    cur.github = next;
    S.writeAtomic(S.paths(id).json, JSON.stringify(cur, null, 2) + "\n");
    return cur;
  });
  return { changed: true, github: out.github, ...(block.repo ? {} : { error: block.error }) };
}

// ---------------------------------------------------------------- posting

export const LOOKOUT_URL = "https://github.com/rickykoter/seamux/tree/main/lookout";

const SEV_META = {
  blocker: { alert: "CAUTION", label: "Blocker" },
  major:   { alert: "WARNING", label: "Major" },
  minor:   { alert: "NOTE",    label: "Minor" },
  nit:     { alert: "TIP",     label: "Nit" },
};
const SEV_ORDER = ["blocker", "major", "minor", "nit"];
const TABLE_FOLD_AT = 6;

const quoteLines = s => String(s ?? "").trim().split("\n").map(l => (l ? "> " + l : ">")).join("\n");
const tableCell = s => String(s ?? "").replace(/\r?\n+/g, " ").replace(/\|/g, "\\|").trim();

// One item as a GitHub comment's Markdown text. Optional `note` is the
// reviewer's own commentary to include with this item.
export function commentText(x, note = "") {
  const extra = String(note || "").trim();
  if (!String(x.id || "").startsWith("f")) {
    const base = String(((x.messages || [])[0] || {}).text || "").trim();
    return clip(extra ? (base ? `${base}\n\n${extra}` : extra) : base);
  }
  const meta = SEV_META[x.severity] || { alert: "NOTE", label: x.severity ? x.severity[0].toUpperCase() + x.severity.slice(1) : "Finding" };
  const cat = x.category || "correctness";
  const verdict = x.verdict === "CONFIRMED" ? " · *confirmed*" : x.verdict === "PLAUSIBLE" ? " · *plausible*" : "";
  const head = `**${meta.label}** · \`${cat}\`${verdict}`;
  const summary = String(x.summary || "").trim();
  const lines = [`> [!${meta.alert}]`, `> ${head}`];
  if (summary) lines.push(">", quoteLines(summary));
  let body = lines.join("\n");
  if (x.failure_scenario) body += `\n\n**Failure scenario:** ${String(x.failure_scenario).trim()}`;
  if (extra) body = `${extra}\n\n${body}`;
  return clip(body);
}

// Top-level review body: optional human commentary first, then a clean GFM
// overview (or folded item sections when GitHub refuses inline lines), and a
// quiet disclaimer linking to Lookout.
export function reviewBody(items, { intro = "", folded = false, notes = {} } = {}) {
  const parts = [];
  const lead = String(intro || "").trim();
  if (lead) parts.push(lead);
  const findings = items.filter(x => String(x.id || "").startsWith("f"));
  const comments = items.filter(x => !String(x.id || "").startsWith("f"));
  if (folded) {
    const sections = items.map(x => `#### \`${x.file}:${x.line || 1}\`\n\n${commentText(x, notes[x.id])}`);
    const note = "> *Included in the review body because GitHub could not attach one or more lines directly to the diff.*";
    parts.push(`### Lookout Review\n\n${note}\n\n${sections.join("\n\n---\n\n")}`);
  } else {
    const counts = [
      ...SEV_ORDER.map(s => [s, findings.filter(f => f.severity === s).length]).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`),
      comments.length ? `${comments.length} comment${comments.length === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    const rows = items.map(x => {
      const isF = String(x.id || "").startsWith("f");
      const meta = isF ? (SEV_META[x.severity] || { label: x.severity || "Finding" }) : { label: "Comment" };
      const raw = isF ? (x.short_summary || x.summary || "") : (((x.messages || [])[0] || {}).text || "");
      const brief = tableCell(raw);
      const shown = brief.length > 90 ? brief.slice(0, 89) + "…" : brief;
      return `| **${meta.label}** | \`${tableCell(x.file)}:${x.line || 1}\` | ${shown} |`;
    });
    const table = `| Severity | Location | Summary |\n| :--- | :--- | :--- |\n${rows.join("\n")}`;
    const summaryLine = counts.length ? counts.join(" · ") : `${items.length} item${items.length === 1 ? "" : "s"}`;
    const body = items.length > TABLE_FOLD_AT
      ? `<details>\n<summary>${items.length} items in this review (${summaryLine})</summary>\n\n${table}\n\n</details>`
      : `${summaryLine}\n\n${table}`;
    parts.push(`### Lookout Review\n\n${body}`);
  }
  const disclaimer = findings.length
    ? `<sub>Reviewed with [Lookout](${LOOKOUT_URL}) — AI-assisted findings were reviewed and curated before posting.</sub>`
    : `<sub>Posted with [Lookout](${LOOKOUT_URL}).</sub>`;
  parts.push(disclaimer);
  return parts.join("\n\n---\n\n");
}

// The body of POST /repos/{o}/{r}/pulls/{n}/reviews, pinned to the commit
// reviewed. `folded` puts every item in the body instead of on its line: the
// retry when GitHub says a line is not in its diff.
export function reviewPayload(items, sha, intro, folded, notes = {}) {
  const body = reviewBody(items, { intro, folded, notes });
  if (folded) return { commit_id: sha, event: "COMMENT", body };
  return { commit_id: sha, event: "COMMENT", body,
    comments: items.map(x => ({ path: x.file, line: x.line || 1, side: x.side === "old" ? "LEFT" : "RIGHT", body: commentText(x, notes[x.id]) })) };
}

// Post items `ids` (findings or comment threads) as one GitHub review and
// save each comment's id on its item. Returns { url, posted, folded }.
// Throws with the reason.
export function post(id, ids, { intro = "", notes = {}, again = false } = {}) {
  let review = S.read(id);
  if (!review.github || !review.github.pr) {
    const r = sync(id, { force: true });
    if (r.error) throw new Error(r.error);
    review = S.read(id);
    if (!review.github || !review.github.pr) throw new Error(r.why || "this review has no pull request to post to");
  }
  const { repo, pr } = review.github;
  const all = [...(review.findings || []), ...(review.threads || [])];
  const items = [];
  for (const i of [...new Set(ids)]) {
    const x = all.find(y => y.id === i);
    if (!x) throw new Error("no finding or comment " + i);
    if (x.github && x.github.postedAt && !again) throw new Error(`${i} is already posted (${x.github.url || x.github.reviewUrl}); pass --again to post it again`);
    items.push(x);
  }
  if (!items.length) throw new Error("name at least one finding or comment to post");
  const cleanNotes = {};
  if (notes && typeof notes === "object" && !Array.isArray(notes)) {
    for (const [k, v] of Object.entries(notes)) {
      const t = String(v ?? "").trim();
      if (t) cleanNotes[k] = t;
    }
  }
  // Each item's line is on the head it was read on, so the items go as one
  // GitHub review per head, pinned there.
  const root = (review.source || {}).root;
  const fallback = (review.source || {}).head || review.github.head;
  const heads = new Map();
  for (const x of items) {
    const at = x.at || fallback;
    if (!heads.has(at)) heads.set(at, []);
    heads.get(at).push(x);
  }
  const path_ = `repos/${repo}/pulls/${pr}/reviews`;
  const byItem = {}, urls = [], foldedIds = new Set();
  const postedAt = new Date().toISOString();
  const save = done => S.update(id, cur => {
    for (const x of [...(cur.findings || []), ...(cur.threads || [])]) {
      if (!done.includes(x.id)) continue;
      x.github = { ...(byItem[x.id] || {}), postedAt, ...(foldedIds.has(x.id) ? { folded: true } : {}) };
    }
    return cur;
  });
  for (const [sha, group] of heads) {
    // The folded retry has no line comments, so it pins the PR's head: the
    // item's own commit may be gone from the PR after a force-push.
    const send = folded => gh(["api", "-X", "POST", path_, "--input", "-"], { cwd: root,
      input: JSON.stringify(reviewPayload(group, folded ? review.github.head || sha : sha, intro, folded, cleanNotes)) });
    let folded = false;
    let r = send(false);
    if (r.status !== 0 && /422|Unprocessable/i.test((r.err || "") + (r.out || ""))) { folded = true; r = send(true); }
    if (r.error || r.status !== 0) {
      // What already went out is saved first, so a retry cannot post it twice.
      if (urls.length) {
        save(Object.keys(byItem));
        throw new Error(`${fail(r, "gh api " + path_)} (after posting ${urls.join(", ")}; those items are marked posted)`);
      }
      throw new Error(fail(r, "gh api " + path_));
    }
    const v = parse(r.out) || {};
    const reviewUrl = v.html_url || "";
    urls.push(reviewUrl);
    for (const x of group) { byItem[x.id] = { reviewUrl }; if (folded) foldedIds.add(x.id); }
    // Which comment is which item: GitHub lists the review's comments, 100
    // a page; match each on path, line and text.
    if (!folded && v.id) {
      for (let page = 1; page <= 10; page++) {
        const c = gh(["api", `${path_}/${v.id}/comments?per_page=100&page=${page}`], { cwd: root });
        const listed = c.status === 0 ? parse(c.out) : null;
        if (!Array.isArray(listed)) break;
        for (const m of listed) {
          const x = group.find(y => !byItem[y.id].commentId && y.file === m.path && (m.line == null || m.line === y.line) && commentText(y, cleanNotes[y.id]) === m.body);
          if (x) byItem[x.id] = { ...byItem[x.id], commentId: m.id, url: m.html_url || "" };
        }
        if (listed.length < 100) break;
      }
    }
  }
  save(Object.keys(byItem));
  return { url: urls[0] || "", urls, posted: items.map(x => x.id), folded: foldedIds.size > 0 };
}

// ---------------------------------------------------------------- many PRs

// `lookout gh prs`: a worktree's pull requests in one GraphQL read per
// PRS_CHUNK of them (crew-sync asks, for the Dock and the Wake). No review
// id: the throttle is per repo, and a rate limit here or in a review's sync
// holds both back (the shared LIMIT key).
export const PRS_CHUNK = 25;
// A check whose name says it waits on a person: amber, never red. Bare
// "review" or "required" is not enough ("required-tests", "lint-review-bot"
// are CI): approval, code owners, or a review that is required.
export const GATE_RE = /approv|code[-_ ]?owners?|reviews?[-_ ]?required|required[-_ ]?reviews?|^reviews?$/i;
// A per-request floor older than this is dropped from the state file.
const FLOOR_KEEP_MS = 24 * 3600 * 1000;
const RUN_STATES = new Set(["", "PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"]);
const PASS_STATES = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

// The repo's own gate check names, from <worktree root>/.seamux/prs.json
// { "gates": ["name", …] }, matched whole and case-blind. A list replaces
// the default pattern; null means there is none. (The file is the
// worktree's own: a branch can name its gates, and only colours a check.)
export function gateNames(cwd) {
  if (!cwd) return null;
  const top = (git(cwd, ["rev-parse", "--show-toplevel"]) || "").trim() || cwd;
  try {
    const g = JSON.parse(fs.readFileSync(path.join(top, ".seamux", "prs.json"), "utf8")).gates;
    return Array.isArray(g) ? g.filter(x => typeof x === "string" && x).map(x => x.toLowerCase()) : null;
  } catch { return null; }
}
const isGate = (name, names) => names ? names.includes(String(name).toLowerCase()) : GATE_RE.test(name);

const PRS_GQL_FIELDS = `number url title state isDraft reviewDecision mergeable updatedAt headRefName baseRefName mergedAt mergeCommit { oid } author { login }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { totalCount nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl }
    ... on StatusContext { context state targetUrl } } } } } } }`;

// The query for one chunk: each PR under its own alias. Numbers are checked
// integers, so they are written into the query; the repo goes as variables.
export function prsQuery(ns) {
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {\n` +
    ns.map(n => `  p${n}: pullRequest(number: ${n}) { ${PRS_GQL_FIELDS} }`).join("\n") + "\n} }";
}

// One check as { name, url, bucket }: fail, run, pass or gate. `gates`
// null: the default pattern. `approved`: no check waits on a person once
// the PR is approved, so a gate that still fails is red.
export function checkBucket(c, gates, approved = false) {
  const run = c.__typename === "CheckRun" || "conclusion" in c;
  const name = (run ? c.name : c.context) || "check";
  const url = (run ? c.detailsUrl : c.targetUrl) || "";
  const v = String((run ? (c.status === "COMPLETED" ? c.conclusion : "") : c.state) || "").toUpperCase();
  const bucket = PASS_STATES.has(v) ? "pass" : !approved && isGate(name, gates) ? "gate" : RUN_STATES.has(v) ? "run" : "fail";
  return { name, url, bucket };
}

// One PR node as the Dock and the Wake read it. Merged and closed PRs carry
// no counts: nothing on them needs doing. A merged one carries its merge
// commit, when it was merged and into what: what the app lands (plan
// landing).
export function prOf(node, gates) {
  const state = node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : node.isDraft ? "draft" : "open";
  const out = { n: node.number, url: node.url || "", title: node.title || "", state,
    review: node.reviewDecision || "", conflict: node.mergeable === "CONFLICTING",
    author: (node.author || {}).login || "", branch: node.headRefName || "", updatedAt: node.updatedAt || "",
    checks: null, failing: [], gating: [] };
  const sha = ((node.mergeCommit || {}).oid || "").toLowerCase();
  if (state === "merged" && /^[0-9a-f]{40}$/.test(sha))
    out.merge = { sha, at: node.mergedAt || "", base: node.baseRefName || "" };
  if (state === "merged" || state === "closed") return out;
  const all = (((((node.commits || {}).nodes || [])[0] || {}).commit || {}).statusCheckRollup || {}).contexts || {};
  const ctx = all.nodes || [];
  // Past the first 100 the checks are not read: say how many, so a reader
  // never takes a partial count for all green.
  const checks = { fail: 0, run: 0, pass: 0, gate: 0, unseen: Math.max(0, (all.totalCount || 0) - ctx.length) };
  const approved = node.reviewDecision === "APPROVED";
  for (const c of ctx) {
    if (!c) continue;
    const b = checkBucket(c, gates, approved);
    checks[b.bucket]++;
    if (b.bucket === "fail") out.failing.push({ name: b.name, url: b.url });
    if (b.bucket === "gate") out.gating.push({ name: b.name, url: b.url });
  }
  out.checks = checks;
  return out;
}

// { repo, at, prs, missing, unread } | { skipped } | { error }. `unread`:
// numbers a rate limit stopped before reading (earlier chunks still count).
// `force` skips the floor, never a back-off. The floor is per repo and set
// of numbers, so another worktree's PRs on the same repo are still read,
// and it starts only on a read that answered.
export function prs(repo, numbers, { cwd, force = false, now = Date.now() } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "")) return { error: `not a repo: ${repo}` };
  const ns = [...new Set(numbers.map(Number))].filter(n => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b);
  if (!ns.length) return { repo, at: now, prs: [], missing: [], unread: [] };
  const st = readState();
  if (limitedNow(st, now)) return { skipped: "backoff" };
  const key = `prs:${repo}:${ns.join(",")}`;
  if (!force && st[key] && st[key].at && now - st[key].at < MIN_GAP_MS) return { skipped: "asked moments ago" };
  const gates = gateNames(cwd);
  const [owner, name] = repo.split("/");
  const got = [], missing = [];
  for (let i = 0; i < ns.length; i += PRS_CHUNK) {
    const chunk = ns.slice(i, i + PRS_CHUNK);
    const r = gh(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${prsQuery(chunk)}`],
                 { cwd: cwd && fs.existsSync(cwd) ? cwd : undefined });
    if (limited(r)) {
      backOff(null, now);
      if (!i) return { skipped: "backoff" };
      floor(key, now);
      return { repo, at: now, prs: got, missing, unread: ns.slice(i) };
    }
    // A PR that is not there (deleted, or another repo's number) is an
    // error beside the data: gh exits non-zero, the rest still stands.
    const v = r.out ? parse(r.out) : null;
    const repoNode = v && v.data && v.data.repository;
    if (!repoNode) {
      if (!i) return { error: fail(r, "gh api graphql") };
      floor(key, now);
      return { repo, at: now, prs: got, missing, unread: ns.slice(i), error: fail(r, "gh api graphql") };
    }
    for (const n of chunk) {
      const node = repoNode["p" + n];
      if (node) got.push(prOf(node, gates)); else missing.push(n);
    }
  }
  floor(key, now);
  return { repo, at: now, prs: got, missing, unread: [] };
}

// Stamp one request's floor, dropping stale ones so the file stays small.
function floor(key, now) {
  withStateLock(() => {
    const st = readState();
    for (const k of Object.keys(st)) if (k.startsWith("prs:") && !(now - ((st[k] || {}).at || 0) < FLOOR_KEEP_MS)) delete st[k];
    st[key] = { at: now };
    writeState(st);
  });
}

// ---------------------------------------------------------------- listen
// `lookout gh listen <pr-url>`: wait on `gh event listen` (gh 2.105+, GitHub
// Event Streams) for the PR's next state change (merged, closed, drafted).
// The app's land watcher runs one per open PR so a merge lands at once
// (plan landing-latency); it re-reads open PRs every minute either way, so
// a listener that cannot run costs nothing but speed. Rules as deep-plan's
// ci.mjs pause (ADR 0004: no plugin imports another's files): a refusal
// that will not pass (an older gh, an account outside the preview, a host
// without Event Streams) is OFF; anything else is ERROR, which the caller
// counts. LOOKOUT_GH_EVENTS=0 turns it off.
export const STATE_EVENT = "com.github.pull_request.state.changed.v1";
export const LISTEN = { EVENT: 0, ERROR: 1, QUIET: 2, OFF: 3, DEAF: 4 };
// gh can't listen anywhere: an older gh, an account outside the preview, a
// GHE host, a token that is refused. Tested first: the preview's refusal
// says HTTP 403 too.
const LISTEN_REFUSED = /unknown command|not enabled|not available|Enterprise|GHE\.com|HTTP 401/i;
// This PR can't be heard (n2b02496e): a bare 403 or 404 is a deleted PR or
// a repo the token can't see, and listening goes on for the others.
const LISTEN_DEAF = /HTTP 40[34]/i;
// A rate limit says 403 too, and passes: a failure, for the caller to count.
const LISTEN_LIMITED = /rate limit|abuse detection|HTTP 429/i;
// gh's own exit when its --timeout ends the listen with no event.
const GH_LISTEN_TIMEOUT = 8;
export const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

// { code, why?, event? }: code is one of LISTEN. Resolves at the first
// event, at gh's own timeout, or 15s past it if gh hangs. OFF: gh can't
// listen here at all; DEAF: not to this PR.
export function listen(url, { timeoutS = 600, cwd } = {}) {
  if (process.env.LOOKOUT_GH_EVENTS === "0") return Promise.resolve({ code: LISTEN.OFF, why: "LOOKOUT_GH_EVENTS=0" });
  if (!PR_URL.test(url || "")) return Promise.resolve({ code: LISTEN.ERROR, why: `not a pull request URL: ${url}` });
  const t = Math.max(1, Math.ceil(Number(timeoutS) || 600));
  return new Promise(resolve => {
    let done = false, errText = "", out = "";
    const child = spawn(GH(), ["event", "listen", "--resource", url, "--event", STATE_EVENT, "--timeout", `${t}s`],
      { cwd: cwd && fs.existsSync(cwd) ? cwd : undefined, stdio: ["ignore", "pipe", "pipe"] });
    const finish = r => {
      if (done) return;
      done = true; clearTimeout(watchdog);
      try { child.kill(); } catch { /* gone */ }
      resolve(r);
    };
    const watchdog = setTimeout(() => finish({ code: LISTEN.QUIET, why: `gh event listen did not end ${t + 15}s in` }), (t + 15) * 1000);
    child.on("error", e => finish(e.code === "ENOENT" ? { code: LISTEN.OFF, why: `${GH()} is not installed` } : { code: LISTEN.ERROR, why: e.message }));
    child.stdout.on("data", d => {
      out += d;
      const line = out.split("\n").find(l => l.trim());
      if (line) finish({ code: LISTEN.EVENT, event: parse(line) || line.trim() });
    });
    child.stderr.on("data", d => { errText += d; });
    child.on("close", code => {
      if (code === 0) return finish({ code: LISTEN.EVENT, event: parse(out.trim()) || null });
      if (code === GH_LISTEN_TIMEOUT) return finish({ code: LISTEN.QUIET });
      // The line that says why: a refusal's own, else gh's last word.
      const lines = errText.split("\n").map(l => l.trim()).filter(Boolean);
      const off = LISTEN_REFUSED.test(errText), deaf = !off && !LISTEN_LIMITED.test(errText) && LISTEN_DEAF.test(errText);
      const why = lines.find(l => (off ? LISTEN_REFUSED : LISTEN_DEAF).test(l)) || lines.pop() || `gh event listen exited ${code === null ? "on a signal" : code}`;
      finish({ code: off ? LISTEN.OFF : deaf ? LISTEN.DEAF : LISTEN.ERROR, why });
    });
  });
}
