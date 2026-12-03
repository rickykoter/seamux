#!/usr/bin/env node
// lookout — review a diff in a browser pane beside the terminal.
//
// A review is a source (a base, a range, the working tree, a patch file), the
// diff it yields, and what people say about it. `lookout open` builds the diff
// without touching the real git index, stores the review under
// ~/.claude/plans/reviews/<id>.json, draws the page, and puts it in a browser
// tab beside the terminal. The page is VS Code's Source Control layout: the
// changed files on the left, one file's split or unified diff on the right,
// highlighted whole-file so a hunk inside a block comment still reads right.
//
// deep-plan reaches lookout only through this CLI and its exit codes; it never
// reads the store (ADR 0004: a plugin cannot import another's libs).
//
// Exit codes:
//   0  done (gate: pass)
//   1  refused or failed, the reason on stderr (gate: a blocker or major is open)
//   3  gate only: no review, or no reviewer has reported on it yet
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import * as V from "./lib/vendor.mjs";
import * as S from "./lib/store.mjs";
import { resolveSource, buildPatch, parsePatch, sideText, hunkSide, buildRows, looksGenerated,
         generatedByAttr, LARGE_LINES, repoInfo, moved, git } from "./lib/patch.mjs";
import * as TU from "./lib/turns.mjs";
import * as SC from "./lib/score.mjs";
import * as GR from "./lib/group.mjs";
import { repoConfig } from "./lib/typesafe.mjs";
import * as FD from "./lib/findings.mjs";
import * as N from "./lib/notes.mjs";
import * as CT from "./lib/contracts.mjs";
import { brief, claimsBrief, DIMENSIONS } from "./lib/prompt.mjs";
import * as CL from "./lib/claims.mjs";
import * as SM from "./lib/summary.mjs";
import { detectHost, sessionIds } from "./lib/host.mjs";
import * as SV from "./lib/serve.mjs";
import * as AR from "./lib/artifact.mjs";
import * as GH from "./lib/github.mjs";
import { comparePlan } from "./lib/planmap.mjs";
import { installRepo, checkRepo, targetRoot } from "./lib/install.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- argv
const argv = process.argv.slice(2);
const verb = argv.includes("--help") || argv.includes("-h") ? "help"
  : argv.find(a => !a.startsWith("-")) || "help";
const rest = argv.slice(argv.indexOf(verb) + 1);
const flag = n => rest.includes("--" + n);
const opt = (n, d = null) => {
  const i = rest.indexOf("--" + n);
  return i >= 0 && rest[i + 1] !== undefined && !rest[i + 1].startsWith("--") ? rest[i + 1] : d;
};
// Options that take a value; every other --flag stands alone.
// The most of a --context-file a review keeps for its reviewer brief.
const CONTEXT_CAP = 8000;
// The most BPMN XML one page carries, both sides of every diagram together
// (each side is already capped by sideText). Past it, a diagram shows as XML.
const BPMN_BUDGET = Number(process.env.LOOKOUT_BPMN_BUDGET) || 6_000_000;   // the override is for the probe
const VALUED = new Set(["--base", "--range", "--patch", "--id", "--title", "--plan", "--inc", "--at", "--file", "--context-file", "--plan-map", "--url", "--root", "--session", "--turn", "--pr", "--intro", "--dimension", "--reviewer", "--cwd", "--timeout"]);
const positional = () => rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && VALUED.has(rest[i - 1])));

const say = s => process.stdout.write(s + "\n");
// Who reviews: one fresh agent, or a panel (lookout/workflows/review.js).
const REVIEWERS = ["agent", "panel"];
// A reader that stopped early (`lookout show … | head`) is not a failure: stop
// writing, and keep whatever exit code the verb already set (gate's verdict).
process.stdout.on("error", e => {
  if (e.code === "EPIPE") process.exit(process.exitCode ?? 0);
  throw e;
});
function die(msg, code = 1) { process.stderr.write("lookout: " + msg + "\n"); process.exit(code); }

// ---------------------------------------------------------------- page

const pageTitle = id => "lookout · " + id;

// JSON inside a <script> element: nothing in it may close the element or open
// a comment, whatever the diff contains.
const scriptJson = v => JSON.stringify(v).replace(/</g, "\\u003c")
  .replace(/[\u2028\u2029]/g, c => "\\u" + c.charCodeAt(0).toString(16));

// The page is one self-contained file: template, styles, script and data
// inlined, so it opens from disk as well as from the intent server.
export function renderPage(id) {
  const r = S.read(id);
  const p = S.paths(id);
  let rows = {};
  try { rows = JSON.parse(fs.readFileSync(p.rows, "utf8")); } catch { /* drawn without rows */ }
  const tpl = fs.readFileSync(path.join(HERE, "page", "review.html"), "utf8");
  const css = fs.readFileSync(path.join(HERE, "page", "review.css"), "utf8");
  const js = fs.readFileSync(path.join(HERE, "page", "review.js"), "utf8");
  // The Map view's renderer: a copy of shared/plan-map.js (tools/map_sync.py).
  let mapJs = "";
  try { mapJs = fs.readFileSync(path.join(HERE, "page", "plan-map.js"), "utf8"); } catch { /* the view says it is missing */ }
  // bpmn-js only for a review with a diagram: it is most of the page's weight.
  // The layout too when a side stores no positions (a Flowable .bpmn20.xml).
  const diagrams = Object.values(rows).filter(d => d && d.bpmn);
  const layout = diagrams.some(d => d.bpmn.bare);
  const bpmn = diagrams.length ? V.bpmnAssets({ layout }) : {};
  const noScriptEnd = s => (s || "").replace(/<\/script/gi, "<\\/script");
  const noStyleEnd = s => (s || "").replace(/<\/style/gi, "<\\/style");
  // One pass over the template, so a placeholder that appears INSIDE the
  // substituted content (a review of this very file does) is never rescanned.
  const fill = {
    "__TITLE__": () => V.escapeHtml(pageTitle(id)),
    "/*__CSS__*/": () => css,
    "__DATA__": () => scriptJson({ review: r, rows, bpmnWhy: bpmn.why || "", bpmnLayoutWhy: bpmn.layoutWhy || "",
      planView: r.planMap ? comparePlan(r.planMap, r.files, (r.source || {}).inc) : null }),
    "/*__JS__*/": () => js.replace(/<\/script/gi, "<\\/script"),
    "/*__MAP_JS__*/": () => mapJs.replace(/<\/script/gi, "<\\/script"),
    "/*__BPMN_JS__*/": () => noScriptEnd(bpmn.js),
    "/*__BPMN_CSS__*/": () => noStyleEnd(bpmn.css),
  };
  const html = tpl.replace(/__TITLE__|\/\*__CSS__\*\/|__DATA__|\/\*__JS__\*\/|\/\*__MAP_JS__\*\/|\/\*__BPMN_JS__\*\/|\/\*__BPMN_CSS__\*\//g, m => fill[m]());
  S.writeAtomic(p.html, html);
  return p.html;
}

// ---------------------------------------------------------------- arrange

// Risk per file and the groups, from what the review already holds: the
// cached Jev scores, the stored text edges, the reviewer's edges and the
// findings as they are now; then each note finds its group. Called on every
// open and whenever findings or notes change. Mutates and returns.
// The edge providers a review runs: the repo's own edgeProviders list as it
// was when the review opened, else the default. A review opened before the
// reviewer provider existed stored the old default, and gets it added; only a
// list the repo chose can leave it out.
export function providerNames(review) {
  const sc = review.scoring || {};
  if (sc.providersFromConfig && Array.isArray(sc.providers)) return sc.providers;
  return [...new Set([...(Array.isArray(sc.providers) ? sc.providers : GR.DEFAULT_PROVIDERS), "reviewer"])];
}

export function arrange(review) {
  const files = review.files || [];
  SC.rank(files, review.findings || [], review.scoring);
  const names = providerNames(review);
  const live = GR.edges(files, { text: () => "", findings: review.findings || [], reviewerEdges: review.reviewerEdges || [] },
    GR.LIVE_PROVIDERS.filter(n => names.includes(n))).edges;
  review.groups = GR.group(files, [...(review.edges || []), ...live]);
  for (const g of review.groups) g.band = SC.bandOf(g.risk);
  return N.attach(review);
}

// ---------------------------------------------------------------- open

// The workspace to put the page in: the caller's own (SEAMUX_WORKSPACE_ID,
// else cmux's), else the one the board lists for this directory.
function workspaceFor(cwd) {
  const own = sessionIds().workspace;
  if (own) return own;
  try {
    const t = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".cache", "cmux-crew", "board-targets.json"), "utf8"));
    const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    return Object.keys(t).find(k => t[k] && t[k].cwd && real(t[k].cwd) === real(cwd)) || "";
  } catch { return ""; }
}

// The review's served URL when crew's intent server is up and serves it,
// else "". Served, the page takes comments and polls for replies; from a file
// it is read-only.
function servedUrl(id) {
  if (process.env.LOOKOUT_REVIEWS_DIR && !process.env.LOOKOUT_INTENT_DIR) return "";
  return SV.crewReviewUrl(id, process.env.LOOKOUT_INTENT_DIR || path.join(os.homedir(), ".cache", "cmux-crew"));
}

// The workspace's companion pane (crew-board companion.rs): one tab per
// review beside the chat. false when seamux is missing or refuses.
function companionOpen(url, id, ws) {
  const bin = process.env.SEAMUX_BIN || path.join(os.homedir(), ".local", "bin", "seamux");
  if (!ws || !fs.existsSync(bin)) return false;
  const key = ("review-" + id).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 96);
  const args = ["companion", "open", url, "--key", key, "--workspace", ws];
  if (process.env.CMUX_SURFACE_ID) args.push("--surface", process.env.CMUX_SURFACE_ID);
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 20000, env: { ...process.env, CMUX_QUIET: "1" } });
  return r.status === 0;
}

// Best-effort, never a failure: a tab already showing this review is pointed
// at the page again (a re-open refreshes, it does not stack tabs); otherwise a
// new browser tab opens beside the terminal without taking focus.
function showPage(id, file, cwd, { onlyIfOpen = false } = {}) {
  const host = detectHost().host;
  // seamux: the Dock lists the workspace's reviews beside its terminal, so
  // nothing opens; crew's served link is all there is to say.
  if (host === "seamux") {
    if (onlyIfOpen || flag("no-open")) return "";
    const served = servedUrl(id);
    return served ? `served at ${served} (host: seamux); the Dock shows it beside this workspace's terminal`
                  : "read-only: crew's intent server is not serving reviews (the seamux app starts it) (host: seamux)";
  }
  // Every other host but cmux: lookout's own server, and the caller prints
  // the URL. A served page polls for changes itself, so a refresh has nothing
  // to do. Nobody can reach a remote sandbox's localhost, so remote gets no URL.
  if (host !== "cmux") {
    if (onlyIfOpen || flag("no-open")) return "";
    if (host === "remote") return "no live page on this host (host: remote)";
    if (process.env.LOOKOUT_REVIEWS_DIR && !process.env.LOOKOUT_SERVE_FILE) return "";
    const rec = SV.ensureServer({ cli: path.join(HERE, "lookout.mjs"), root: HERE });
    return rec ? `served at ${SV.urlFor(rec, "/review/" + id)} (host: ${host})`
               : `lookout serve did not start (see ${SV.LOG_FILE}) (host: ${host})`;
  }
  if (process.env.LOOKOUT_REVIEWS_DIR || flag("no-open")) return "";
  const ws = workspaceFor(cwd);
  if (!ws) return "";
  const served = servedUrl(id);
  const url = served || "file://" + encodeURI(file);
  // A fresh open goes beside the chat, in the workspace's companion; a
  // refresh of a tab already open keeps the path below.
  if (!onlyIfOpen && companionOpen(url, id, ws)) {
    return "opened beside the terminal" + (served ? `, served at ${served}` : ", read-only: crew's intent server is not serving reviews") + " (host: cmux)";
  }
  const env = { ...process.env, CMUX_QUIET: "1" };
  try {
    const r = spawnSync("cmux", ["list-panels", "--workspace", ws, "--json"], { encoding: "utf8", env, timeout: 10000 });
    const tab = (JSON.parse(r.stdout || "{}").surfaces || [])
      .find(s => s.type === "browser" && s.title === pageTitle(id));
    if (tab) {
      // A served tab polls for changes itself; only a file tab needs a reload.
      // Asked by URL, not by whether a server answers now: a live tab must
      // never be navigated back to the read-only file.
      if (onlyIfOpen) {
        const u = spawnSync("cmux", ["browser", "--surface", tab.ref, "url"], { encoding: "utf8", env, timeout: 10000 });
        if (/^https?:/.test((u.stdout || "").trim())) return "live";
      }
      const n = spawnSync("cmux", ["browser", "--surface", tab.ref, "navigate", url], { encoding: "utf8", env, timeout: 10000 });
      if (n.status === 0) return "refreshed the open tab" + (served ? "" : ", read-only: crew's intent server is not serving reviews");
    }
  } catch { /* fall through to a new tab */ }
  if (onlyIfOpen) return "";
  const o = spawnSync("cmux", ["open", served || file, "--workspace", ws, "--focus", "false"], { encoding: "utf8", env, timeout: 10000 });
  return o.status === 0 ? "opened beside the terminal" + (served ? "" : ", read-only: crew's intent server is not serving reviews") : "";
}

function cmdOpen() {
  const cwd = path.resolve(opt("at", process.cwd()));
  const o = { base: opt("base"), range: opt("range"), patch: opt("patch"), worktree: flag("worktree"),
              turn: opt("turn"), sincePrompt: flag("since-prompt"), session: opt("session"),
              plan: opt("plan"), inc: opt("inc") };
  if (flag("turn") && !o.turn) die("--turn wants N, last, SESSION/N or SESSION/last");
  if ([o.base, o.range, o.patch, o.worktree || null, o.turn, o.sincePrompt || null].filter(Boolean).length > 1)
    die("pick one of --base, --range, --patch, --worktree, --turn, --since-prompt");
  let src;
  try { src = resolveSource(o, cwd); } catch (e) { die(e.message); }
  if (src.kind === "turn") {
    // The prompt that began the turn, from the turn log, names it on the page.
    const e = TU.readLog(src.session).find(x => x.n === src.n && x.start === src.oldRev);
    let open = null;   // a running turn has no log line yet: its open marker holds the prompt
    try { open = JSON.parse(fs.readFileSync(path.join(TU.TURNS_DIR, src.session + ".open.json"), "utf8")); } catch { /* none */ }
    const prompt = e ? e.prompt : open && open.n === src.n && open.start === src.oldRev ? open.prompt : "";
    if (prompt) src.label += " · " + prompt;
  }
  const id = opt("id") || S.defaultId(src, o);
  if (!S.ID_OK.test(id)) die("not a usable review id: " + id + " (lowercase letters, digits, . _ -)");

  const text = buildPatch(src);
  const files = parsePatch(text);
  const gen = src.kind === "patch" ? new Set() : generatedByAttr(src.root, files.map(f => f.path));
  const plain = flag("plain") || !!V.hljsMissing();
  const rows = {}, texts = {}, hunks = {};
  let bpmnBytes = 0;
  const meta = files.map(f => {
    const changed = f.adds + f.dels;
    const generated = looksGenerated(f.path) || gen.has(f.path);
    const large = changed > LARGE_LINES;
    // A file the page starts collapsed is drawn plain: nobody reads a lockfile
    // for its colors, and highlighting thousands of rows is the slow part.
    const skip = generated || large || f.binary;
    const newText = skip ? null : sideText(src, "new", f);
    const drawn = buildRows(f, skip ? null : sideText(src, "old", f), newText, { plain: plain || skip });
    // A BPMN diagram travels whole, both sides, so the page can draw it
    // before and after even when the XML diff starts collapsed.
    if (V.isBpmn(f.path) && !f.binary) {
      // A patch file has no full sides, but an added or deleted file's
      // hunks hold the whole of it.
      const bp = { old: sideText(src, "old", f) ?? hunkSide(f, "old"), new: newText ?? sideText(src, "new", f) ?? hunkSide(f, "new") };
      const size = (bp.old || "").length + (bp.new || "").length;
      // Each side the change has must be here: a side past sideText's cap
      // would read as an added or deleted diagram. A patch-file review has
      // a changed file's sides only in part, so draws it as XML, and a page
      // past its budget takes no more.
      const whole = (f.status === "A" || bp.old != null) && (f.status === "D" || bp.new != null);
      // bare: a side stores no positions, so the page needs the layout for it.
      bp.bare = [bp.old, bp.new].some(x => x != null && !V.hasBpmnDiagram(x));
      if (whole && size && bpmnBytes + size <= BPMN_BUDGET) { drawn.bpmn = bp; bpmnBytes += size; }
    }
    rows[f.path] = drawn;
    // What the edge providers read: the new side, or (from a patch file) the
    // lines the hunks carry. Collapsed files are read by nobody.
    texts[f.path] = skip ? "" : newText ?? f.hunks.flatMap(h => h.lines.filter(r => r[0] !== "-").map(r => r[3])).join("\n");
    hunks[f.path] = f.hunks.map(h => h.lines.filter(r => r[0] !== " ").map(r => r[0] + r[3]).join("\n")).join("\n");
    // What a note remembers of each file it covers: a changed hunk makes it
    // stale. A binary file has no hunks, so its blob ids stand in.
    const hash = S.patchHash(f.binary ? "binary " + (f.blobs || "") : hunks[f.path]);
    return { path: f.path, oldPath: f.oldPath, status: f.status, adds: f.adds, dels: f.dels, hash,
             binary: f.binary, generated, large, hunks: f.hunks.length, lang: drawn.lang || "",
             collapsed: f.binary || generated || large || !!drawn.note };
  });

  // Risk and relatedness. Jev answers are reused while the patch is the same.
  const prior = S.exists(id) ? S.read(id) : null;
  const hash = S.patchHash(text);
  const cfg = repoConfig(src.root);
  // Contract files, by the built-in rules and the repo's own globs. Marked on
  // the file (risk ranks it; the brief lists it), and for a review that covers
  // part of its branch, the ones the branch changed outside it.
  const globs = CT.repoGlobs(cfg);
  for (const m of meta) { const k = CT.contractKind(m.path, texts[m.path], globs); if (k) m.contract = k; }
  const outside = CT.outside(src, meta.map(m => m.path), globs);
  let scoring;
  if (prior && prior.scoring && prior.scoring.patchHash === hash && prior.scoring.ok && !flag("rescore")) scoring = prior.scoring;
  else if (flag("no-jev")) scoring = { ok: false, jev: {}, why: "Jev scoring was turned off (--no-jev)" };
  else scoring = SC.jevScores(meta, { cfg, hunkText: p => hunks[p] });
  scoring = { ...scoring, patchHash: hash, at: scoring.at || new Date().toISOString() };
  const names = Array.isArray(cfg.edgeProviders) ? cfg.edgeProviders : GR.DEFAULT_PROVIDERS;
  // Edges that need file text are found now, while the text is in hand, and
  // kept; shared-finding and reviewer edges are recomputed on every arrange.
  const found = GR.edges(meta, { text: q => texts[q] || "", findings: [] }, names.filter(n => !GR.LIVE_PROVIDERS.includes(n)));
  scoring.providers = names;
  scoring.providersFromConfig = Array.isArray(cfg.edgeProviders);
  if (found.unknown.length) scoring.unknownProviders = found.unknown;

  // Context the opener wants the reviewer to read beside the plan, such as a
  // deep-plan family's contracts for a review of one member's work. Taken in
  // at open, so the brief reads what the review was opened with.
  let context;
  if (opt("context-file")) {
    try {
      const all = fs.readFileSync(path.resolve(opt("context-file")), "utf8");
      context = all.length > CONTEXT_CAP ? all.slice(0, CONTEXT_CAP) + `\n[… cut: the context ran to ${all.length} characters; the rest is in ${opt("context-file")}]\n` : all;
    }
    catch (e) { die(`--context-file: cannot read ${opt("context-file")} (${e.code || e.message})`); }
  }
  // A deep-plan End state map (deep-plan's <slug>.map.json): the files the
  // plan named, for the page's Map view to hold against the diff. Read once
  // at open and kept in the review, like --context-file; a re-open without
  // it keeps the one the review has.
  // --no-plan-map: the plan has no map any more, so the review drops its old one.
  let planMap = flag("no-plan-map") ? null : undefined;
  if (opt("plan-map")) {
    try { planMap = JSON.parse(fs.readFileSync(path.resolve(opt("plan-map")), "utf8")); }
    catch (e) { die(`--plan-map: cannot read ${opt("plan-map")} as JSON (${e.code || e.message})`); }
    if (!planMap || typeof planMap !== "object" || !Array.isArray(planMap.cards))
      die(`--plan-map: ${opt("plan-map")} is not a deep-plan map (no cards list)`);
  }
  const p = S.paths(id);
  // The workspace and pane that opened the review, so the seamux Dock finds
  // it in that pane when the pane works outside the review's root. A re-open
  // without an id (a plain shell) keeps the one the review has; the earlier
  // pane is kept only while the workspace is the same.
  const ids = sessionIds();
  const was = (prior && prior.source) || {};
  const sameWs = !ids.workspace || ids.workspace === was.workspace;
  const opener = { workspace: ids.workspace || was.workspace || "",
                   pane: ids.pane || (sameWs ? was.pane || "" : "") };
  const fresh = {
    id, title: opt("title") || (o.plan ? (o.inc === "all" ? `${o.plan} · the full delivery` : `${o.plan} · increment ${o.inc}`) : src.label),
    source: { ...src, plan: o.plan || undefined, inc: o.inc === "all" ? "all" : o.inc ? Number(o.inc) : undefined,
              workspace: opener.workspace || undefined, pane: opener.pane || undefined },
    patchHash: hash,
    ...(context !== undefined ? { context } : {}),
    ...(planMap ? { planMap } : planMap === null ? { planMap: undefined } : {}),
    // --pr: the pull request this review belongs to, for `lookout gh sync`
    // (else it is found from the branch). Kept across re-opens without it.
    ...(opt("pr") ? { prRef: opt("pr") } : {}),
    // Always set, so a re-open that finds nothing outside clears the last one.
    contractsOutside: outside.files && outside.files.length ? outside : null,
    stats: { files: meta.length, adds: meta.reduce((x, f) => x + f.adds, 0), dels: meta.reduce((x, f) => x + f.dels, 0) },
    files: meta,
    edges: found.edges,
    scoring,
    highlight: plain ? (flag("plain") ? "off" : V.hljsMissing()) : "highlight.js " + V.HLJS_VERSION,
  };
  // Who may close findings is decided when a review is created, never on a
  // later open: otherwise the agent the policy restrains could re-open its
  // own review with the flag and grant itself the right.
  if (opt("pr") && !GH.parsePrRef(opt("pr"))) die(`--pr: cannot read "${opt("pr")}" (123, owner/repo#123 or a github.com /pull/ URL)`);
  if (flag("agent-may-close")) {
    if (S.exists(id) && !(S.read(id).policy || {}).agentMayClose)
      die(`review ${id} was created without --agent-may-close, and that is not changed on a re-open. ` +
          "Only the human closes its findings, on the page.");
    fresh.policy = { agentMayClose: true };
  }
  // The quiz too: --quiz or the repo's default, fixed at creation, so a
  // re-open (with or without the flag) neither starts nor stops it.
  const quizAsked = flag("quiz") || cfg.quiz === true;
  const reviewerAsked = opt("reviewer");
  if (rest.includes("--reviewer") && !REVIEWERS.includes(reviewerAsked))
    die(`--reviewer wants ${REVIEWERS.join(" or ")}`);
  let quizNote = "";
  if (!S.exists(id)) fresh.policy = { ...(fresh.policy || {}), quiz: quizAsked };
  else if (flag("quiz") && !(S.read(id).policy || {}).quiz)
    quizNote = `review ${id} was created without the quiz, and a re-open does not add it; open a new review (--id) to quiz`;
  const review = S.update(id, cur => {
    // Items made before findings kept `at` were read on the head this
    // re-open replaces: stamp it, so staleness measures from there.
    const was = cur && cur.source && cur.source.head;
    if (was && was !== fresh.source.head)
      for (const x of [...(cur.findings || []), ...(cur.threads || [])]) if (x && !x.at) x.at = was;
    const m = S.merge(cur, fresh);
    m.policy = { agentMayClose: false, quiz: false, ...(m.policy || {}) };
    // Who reviews (one agent, or a panel) grants nothing, so unlike the two
    // above a re-open may change it. Unset, it is the repo's default.
    if (reviewerAsked) m.policy.reviewer = reviewerAsked;
    else if (!REVIEWERS.includes(m.policy.reviewer)) m.policy.reviewer = REVIEWERS.includes(cfg.reviewer) ? cfg.reviewer : "agent";
    return arrange(m);
  });
  S.writeAtomic(p.patch, text);
  S.writeAtomic(p.rows, JSON.stringify(rows));
  const page = renderPage(id);
  const shown = showPage(id, page, src.root || cwd);
  // --link (deep-plan passes it): a review not yet linked to its PR syncs in
  // the background now, instead of on the first sync from the page or the
  // app. An ordinary sync, so its rate limit and no-PR back-off still hold.
  let linking = false;
  if (flag("link") && src.kind !== "patch" && !(review.github && review.github.pr)) {
    try {
      const child = spawn(process.execPath, [path.join(HERE, "lookout.mjs"), "gh", "sync", id],
        { cwd: src.root || cwd, detached: true, stdio: "ignore", env: process.env });
      child.unref();
      linking = true;
    } catch { /* the page or the app links it later */ }
  }
  if (flag("json")) {
    process.stdout.write(JSON.stringify({ id, page, store: p.json, patch: p.patch, files: meta.length,
      shown: shown || null, highlight: review.highlight,
      contracts: { inDiff: review.files.filter(f => f.contract).map(f => f.path),
                   outside: ((review.contractsOutside && review.contractsOutside.files) || []).map(f => f.path) }, quiz: !!review.policy.quiz, reviewer: review.policy.reviewer, linking,
      scoring: { ok: review.scoring.ok, content: !!review.scoring.content, why: review.scoring.why || "" } }, null, 2) + "\n");
    return;
  }
  say(`lookout ${id}: ${review.title}`);
  say(`  ${meta.length} file(s), +${review.stats.adds} −${review.stats.dels}` +
      (plain ? `  (no highlighting: ${review.highlight})` : ""));
  const bands = SC.BANDS.map(([b]) => `${review.files.filter(f => f.band === b).length} ${b}`).join(", ");
  say(`  risk:  ${bands}; ${review.groups.filter(g => g.files.length > 1).length} related group(s)` +
      (review.scoring.ok ? `  (Jev${review.scoring.content ? " with hunk text" : ", paths and counts only"})`
                         : `  (signals only: ${review.scoring.why})`));
  const inDiff = review.files.filter(f => f.contract).length;
  const out = (review.contractsOutside && review.contractsOutside.files) || [];
  if (inDiff || out.length)
    say(`  contracts: ${inDiff} in the diff` + (out.length ? `, ${out.length} the branch changed outside it (the brief lists them)` : ""));
  say(`  page:  ${page}${shown ? "  (" + shown + ")" : ""}`);
  if (review.policy.quiz) say("  quiz:  on (a question on each high group before its note)");
  if (quizNote) say("  note:  " + quizNote);
  say(`  store: ${p.json}`);
  // --view-only: someone only wants to look (deep-plan diff); no reviewer hint.
  if (!flag("view-only") && !review.reviewedAt)
    say(review.policy.reviewer === "panel"
      ? `  next:  run the review panel: the /lookout:review workflow with args {"reviews": ["${id}"], "ingest": "agent"}` +
        // A cloud session loads the repo's copy as skills, not as a plugin,
        // so the workflow's name may not resolve there: name its script too.
        (detectHost().host === "remote" ? `\n         (in a cloud session, by scriptPath: ${path.join(HERE, "workflows", "review.js")})` : "")
      : `  next:  brief ONE reviewer subagent with \`lookout prompt ${id}\``);
}

// ---------------------------------------------------------------- findings

// Change a review under its lock, re-rank (findings move risk and groups),
// redraw the page, and refresh a tab already showing it.
function mutate(id, fn) {
  let out;
  const r = S.update(id, cur => { out = fn(cur); return arrange(cur); });
  const page = renderPage(id);
  showPage(id, page, (r.source && r.source.root) || process.cwd(), { onlyIfOpen: true });
  return { review: r, out };
}

function readInput(arg) {
  if (!arg || arg === "-") return fs.readFileSync(0, "utf8");
  return fs.readFileSync(path.resolve(arg), "utf8");
}

// The text of a reply or note: the words after the ids, else --file, else stdin
// when it is not a terminal.
function textArg(words) {
  if (opt("file")) return fs.readFileSync(path.resolve(opt("file")), "utf8");
  if (words.length) return words.join(" ");
  if (!process.stdin.isTTY) { try { return fs.readFileSync(0, "utf8"); } catch { return ""; } }
  return "";
}

function cmdPrompt() {
  const id = reviewArg();
  const r = S.read(id);
  const p = S.paths(id);
  // The reviewer writes its JSON outside ~/.claude: Claude Code refuses agent
  // writes there as a sensitive path, so an incoming file beside the store
  // could never be saved.
  const inbox = path.join(os.tmpdir(), "lookout");
  fs.mkdirSync(inbox, { recursive: true });
  // A panel's finders and skeptics (lookout/workflows/review.js). A round is
  // one reviewer's brief: sealing it once per agent would spend both rounds.
  const dimension = opt("dimension"), skeptic = flag("skeptic");
  if (rest.includes("--dimension") && !DIMENSIONS.includes(dimension))
    die(`--dimension wants one of ${DIMENSIONS.join(", ")}`);
  if (dimension && skeptic) die("--dimension and --skeptic are two different briefs; pick one");
  if ((dimension || skeptic) && flag("round")) die("--round is one reviewer's brief; it takes no --dimension or --skeptic");
  if (flag("claims") && (dimension || skeptic || flag("round"))) die("--claims is the claims check's own brief; it takes no --dimension, --skeptic or --round");
  // The brief is built from the stored patch, so a source that has moved on
  // since the review was opened would describe a tree nobody can see. Refused
  // before a round is sealed, so a stale print cannot spend the round.
  const now = moved(r.source);
  if (now) {
    const src = r.source || {};
    const how = src.plan ? (src.inc === "all" ? `deep-plan deliver ${src.plan}` : `deep-plan review ${src.plan} ${src.inc}`)
      : "lookout open with the same target";
    die(`${id} was opened on tree ${String(src.newRev).slice(0, 8)}, and the working tree is now ${now.slice(0, 8)}: ` +
      `re-open it first (${how}), then print the brief`);
  }
  if (flag("claims")) {
    // The claims check (lib/claims.mjs): every assumption still owed a verdict.
    if (!CL.pending(r).length) die(`${id} has no assumptions waiting on the claims check`);
    process.stdout.write(claimsBrief(r, { patchPath: p.patch, outPath: path.join(inbox, id + ".claims.json"), reply: flag("reply") }));
    return;
  }
  let round = null;
  if (flag("round")) {
    const pending = FD.pendingRound(r);
    const last = (r.rounds || []).slice(-1)[0];
    if (!pending.length && last) {
      // Nothing new waits: the last sealed round's brief again, for a
      // reviewer that never got it. It seals nothing.
      process.stderr.write(`lookout: nothing new waits on a re-review; printing round ${last.n} again\n`);
      round = { n: last.n, findings: (r.findings || []).filter(f => last.findings.includes(f.id)) };
    } else {
      if (!pending.length) die(`${id} has no addressed findings waiting on a re-review`);
      if ((r.rounds || []).length >= FD.MAX_ROUNDS)
        die(`${id} has had ${FD.MAX_ROUNDS} re-review rounds: stop and ask the person how to go on`);
      const { out } = mutate(id, cur => FD.sealRound(cur, pending.map(f => f.id)));
      round = { n: out.n, findings: pending };
    }
  }
  process.stdout.write(brief(r, { patchPath: p.patch, plansDir: path.dirname(S.REVIEWS_DIR),
                                  outPath: path.join(inbox, id + ".incoming.json"), reply: flag("reply"), round,
                                  dimension, skeptic }));
}

// The check behind a note assumption's enforced_at (notes.mjs validateNotes):
// the file at that side's revision and its line count. A patch-file review
// has no repo to look in, so its citations stay unverified.
export function citer(src) {
  if (!src || src.kind === "patch" || !src.root) return () => null;
  const seen = new Map();
  return (p, side) => {
    const rev = side === "old" ? src.oldRev : src.newRev;
    if (!rev) return null;
    const key = side + "\0" + p;
    if (!seen.has(key)) {
      // cat-file blob: a folder's path is not a line anyone can cite.
      const buf = git(src.root, ["cat-file", "blob", `${rev}:${p}`], { allowFail: true, buffer: true });
      seen.set(key, buf == null
        ? { missing: `does not exist on the ${side} side (${String(rev).slice(0, 8)})` }
        : { lines: buf.toString("utf8").replace(/\n$/, "").split("\n").length });
    }
    return seen.get(key);
  };
}

// The text a finding's evidence is checked against (findings.mjs
// evidenceProblem), per file and side: the whole file at that side's
// revision, or, for a patch review or a file git cannot show, the lines the
// stored patch has for it. null when neither has the file.
export function liner(src, patchFile) {
  const seen = new Map();
  let fromPatch = null;
  const patchLines = () => {
    if (fromPatch) return fromPatch;
    fromPatch = {};
    try {
      for (const f of parsePatch(fs.readFileSync(patchFile, "utf8"))) {
        const m = { old: new Map(), new: new Map() };
        for (const h of f.hunks || []) for (const [, o, n, t] of h.lines) {
          if (o != null) m.old.set(o, t);
          if (n != null) m.new.set(n, t);
        }
        fromPatch[f.path] = m;
      }
    } catch { /* no patch: nothing to check against */ }
    return fromPatch;
  };
  return (p, side) => {
    const key = side + "\0" + p;
    if (seen.has(key)) return seen.get(key);
    let out = null;
    const rev = src && src.kind !== "patch" && src.root ? (side === "old" ? src.oldRev : src.newRev) : null;
    if (rev) {
      const buf = git(src.root, ["cat-file", "blob", `${rev}:${p}`], { allowFail: true, buffer: true });
      if (buf != null) out = new Map(buf.toString("utf8").split("\n").map((t, i) => [i + 1, t]));
    }
    if (!out) { const m = patchLines()[p]; out = m ? m[side] : null; }
    seen.set(key, out);
    return out;
  };
}

function cmdFindings() {
  const sub = positional()[0];
  const id = positional()[1];
  if (!id || !S.ID_OK.test(id) || !S.exists(id)) die(`findings ${sub || "add|list"} wants a review id (lookout list)`);
  if (sub === "add") {
    let input;
    try { input = FD.parseOutput(readInput(positional()[2])); } catch (e) { die(e.message); }
    const items = input.findings;
    let rows = {};
    try { rows = JSON.parse(fs.readFileSync(S.paths(id).rows, "utf8")); } catch { /* no rows: nothing is outside */ }
    const anchors = FD.anchorsFrom(rows);
    // A reviewer that answered [] has reviewed; one whose every finding was
    // rejected has not, and must not turn the gate's "no verdict" into a
    // pass, whatever notes came with them.
    const lines = liner(S.read(id).source, S.paths(id).patch);
    const peek = FD.validate(S.read(id), items, anchors, { lines });
    if (items.length && !peek.accepted.length) {
      for (const r of peek.rejected) say(`  rejected item ${r.index}: ${r.why}`);
      die(`nothing accepted: all ${items.length} finding(s) were rejected; the review is unchanged`);
    }
    let fv, ev, nv, edgesAdded = 0, notesIn = { added: 0, replaced: 0 }, owed = [];
    const { out, review } = mutate(id, cur => {
      fv = FD.validate(cur, items, anchors, { lines });
      const added = FD.ingest(cur, fv.accepted, "reviewer");
      // Edges first, then a re-arrange, so each note is checked against the
      // groups the reviewer's own links produced (a quiz is owed by a group
      // that is high once they are in).
      ev = N.validateEdges(cur, input.edges);
      edgesAdded = N.ingestEdges(cur, ev.accepted);
      arrange(cur);
      nv = N.validateNotes(cur, input.notes, anchors, { cite: citer(cur.source) });
      notesIn = N.ingestNotes(cur, nv.accepted, "reviewer");
      arrange(cur);
      owed = N.missing(cur);
      return added;
    });
    const dup = fv.accepted.length - out.length;
    say(`lookout ${id}: ${out.length} finding(s) added` + (dup ? `, ${dup} already there` : "") +
        (fv.rejected.length ? `, ${fv.rejected.length} rejected` : "") +
        `; ${edgesAdded} edge(s)` + (ev.rejected.length ? ` (${ev.rejected.length} rejected)` : "") +
        `; ${notesIn.added} note(s) added` + (notesIn.replaced ? `, ${notesIn.replaced} replaced` : "") +
        (nv.rejected.length ? `, ${nv.rejected.length} rejected` : ""));
    for (const f of out) say(`  ${f.id} ${f.severity.padEnd(7)} ${f.file}:${f.line}${f.outside ? " (outside the diff)" : ""}  ${f.short_summary}`);
    for (const r of fv.rejected) say(`  rejected item ${r.index}: ${r.why}`);
    for (const r of ev.rejected) say(`  rejected edge ${r.index}: ${r.why}`);
    if (ev.accepted.length && !providerNames(review).includes("reviewer"))
      say("  the edges are stored but not drawn: this repo's .seamux/lookout.json edgeProviders leaves out reviewer");
    for (const r of nv.rejected) say(`  rejected note ${r.index}: ${r.why}`);
    for (const d of nv.dropped) say(`  ${d}`);
    for (const n of review.notes || [])
      say(`  ${n.id} ${String(n.group || "-").padEnd(4)} ${n.files.join(", ")}` +
          (n.quiz ? "  [quiz]" : "") + (n.partial ? "  (partial: its files are split)" : "") + (n.stale ? "  (stale)" : ""));
    for (const a of N.assumptionsOf(review)) {
      const e = a.enforced_at;
      say(`    ${a.id} assumes: ${a.text.slice(0, 80)}${a.text.length > 80 ? "…" : ""}  @ ${e.path}:${e.line}` +
          (e.side === "old" ? " (old)" : "") + (a.verified ? "" : "  (unverified: a patch review cannot check it)"));
    }
    for (const m of owed) say(`  still owed: ${m}`);
    return;
  }
  if (sub === "list") {
    const r = S.read(id);
    let fs_ = r.findings || [];
    if (flag("open")) fs_ = fs_.filter(FD.isOpen);
    if (flag("json")) { process.stdout.write(JSON.stringify({ findings: fs_, threads: r.threads || [], notes: r.notes || [] }, null, 2) + "\n"); return; }
    if (!fs_.length && !(r.threads || []).length) { say("no findings"); return; }
    for (const f of fs_) {
      say(`${f.id} [${f.status}] ${f.severity} ${f.category} ${f.verdict} ${f.file}:${f.line}${f.side === "old" ? " (old)" : ""}`);
      say(`   ${f.summary}`);
      for (const m of f.thread || []) say(`   ${m.by}: ${m.kind === "status" ? `→ ${m.to}` + (m.text ? " — " + m.text : "") : m.text}`);
    }
    for (const t of r.threads || []) {
      say(`${t.id} [${t.status}] comment ${t.file}:${t.line}${t.side === "old" ? " (old)" : ""}`);
      for (const m of t.messages || []) say(`   ${m.by}: ${m.kind === "status" ? `→ ${m.to}` : m.text}`);
    }
    return;
  }
  die("findings add <id> <file|-> | findings list <id> [--open] [--json]");
}

// reply / address / resolve / dismiss / reopen <id> <finding-or-thread> [text]
// `lookout claims add <id> <file|->`: the claims check's verdicts, validated
// and stored. A broken or unchecked claim files its cross-system finding.
function cmdClaims() {
  const sub = positional()[0];
  const id = positional()[1];
  if (sub !== "add") die("claims add <id> <file|->");
  if (!id || !S.ID_OK.test(id) || !S.exists(id)) die("claims add wants a review id (lookout list)");
  let items;
  try { items = CL.parse(readInput(positional()[2])); } catch (e) { die(e.message); }
  let rows = {};
  try { rows = JSON.parse(fs.readFileSync(S.paths(id).rows, "utf8")); } catch { /* no rows: nothing is outside */ }
  const anchors = FD.anchorsFrom(rows);
  let v, res;
  const { review } = mutate(id, cur => {
    v = CL.validate(cur, items, { anchors, cite: citer(cur.source), lines: liner(cur.source, S.paths(id).patch) });
    res = CL.ingest(cur, v.accepted, "claims");
    return res;
  });
  const by = s => v.accepted.filter(x => x.status === s).length;
  say(`lookout ${id}: ${v.accepted.length} verdict(s) stored (${by("held")} held, ${by("broken")} broken, ${by("unchecked")} unchecked)` +
      (v.repeats ? `, ${v.repeats} already there` : "") +
      (v.rejected.length ? `, ${v.rejected.length} rejected` : "") + `; ${res.findings.length} finding(s) filed`);
  for (const f of res.findings) say(`  ${f.id} ${f.severity.padEnd(7)} ${f.file}:${f.line}  ${f.short_summary}`);
  for (const r of v.rejected) say(`  rejected item ${r.index}: ${r.why}`);
  const left = CL.pending(review);
  if (left.length) say(`  still owed a verdict: ${left.map(a => a.id).join(", ")}`);
  if (items.length && !v.accepted.length && !v.repeats) process.exitCode = 1;
}

function cmdThread(op) {
  const [id, fid, ...words] = positional();
  if (!id || !fid) die(`${op} <review-id> <finding-or-thread-id> [text]`);
  if (!S.ID_OK.test(id) || !S.exists(id)) die("no review " + id);
  const text = textArg(words);
  try {
    const { out } = mutate(id, cur => {
      if (op === "reply") return FD.reply(cur, fid, text, "agent");
      const to = { address: "addressed", resolve: "resolved", dismiss: "dismissed", reopen: "open" }[op];
      return FD.setStatus(cur, fid, to, "agent", text);
    });
    say(op === "reply" ? `replied on ${fid} (${out.id})` : `${fid} is now ${out.status}`);
    if (op === "address") { const a = FD.roundAdvice(S.read(id)); if (a) say(a); }
  } catch (e) { die(e.message); }
}

// The gate deep-plan's review check runs. Exit 0 pass, 1 blocker/major open,
// 3 nothing to judge.
function cmdGate() {
  let id = positional()[0];
  if (!id && opt("plan")) id = S.planId(opt("plan"), opt("inc"));
  if (!id) die("gate <id> | gate --plan SLUG --inc N");
  const r = S.ID_OK.test(id) && S.exists(id) ? S.read(id) : null;
  const g = FD.gate(r);
  if (flag("json")) process.stdout.write(JSON.stringify({ id, ...g }) + "\n");
  else say(`lookout gate ${id}: ${g.code === 0 ? "pass" : g.code === 1 ? "blocked" : g.code === 4 ? "claims unchecked" : "no verdict"} — ${g.why}` +
           (g.code === 4 ? `\n  brief ONE fresh agent, not the reviewer, with: lookout prompt ${id} --claims` : "") +
           (g.code === 3 && !r ? `\n  open one: lookout open${opt("plan") ? ` --plan ${opt("plan")} --inc ${opt("inc")}` : ""}, then run its reviewer (lookout prompt <id>)` : "") +
           (g.code === 3 && r ? `\n  brief a reviewer subagent with: lookout prompt ${id}` : ""));
  process.exit(g.code);
}

// ---------------------------------------------------------------- the rest

function cmdSetup() {
  say(`  ok    engine pointer -> ${V.ENGINE_FILE} (root ${HERE})`);
  say("  " + V.installShim());
  if (!(process.env.PATH || "").split(":").includes(V.SHIM_DIR))
    say(`  warn  ${V.SHIM_DIR} is not on PATH; add it to call \`lookout\` from your own shell`);
  const h = V.fetchHljs();
  if (h.ok) say(`  ok    highlight.js ${V.HLJS_VERSION}: ${h.how} (${V.HLJS_HOME})`);
  else { say(`  FAIL  highlight.js: ${h.why}`); process.exitCode = 1; }
}

function reviewArg() {
  const id = positional()[0];
  if (!id) die(`${verb} wants a review id (lookout list)`);
  if (!S.ID_OK.test(id) || !S.exists(id)) die("no review " + id);
  return id;
}

function cmdShow() {
  const r = S.read(reviewArg());
  if (flag("json")) { process.stdout.write(JSON.stringify(r, null, 2) + "\n"); return; }
  say(`${r.id}: ${r.title}`);
  for (const f of r.files)
    say(`  ${(f.band || "").padEnd(6)} ${f.status} ${f.path}${f.oldPath ? " (from " + f.oldPath + ")" : ""}  +${f.adds} −${f.dels}` +
        (f.collapsed ? "  [collapsed" + (f.binary ? ": binary" : f.generated ? ": generated" : f.large ? ": large" : "") + "]" : ""));
}

// `--root DIR` keeps the reviews of that worktree. With --json each review
// also carries its state (lib/summary.mjs): stage, gate, round, open findings
// by severity, claims, whether the person must close a finding, and past.
function cmdList() {
  const root = opt("root");
  if (flag("root") && !root) die("list --root wants a directory");
  const all = root ? SM.underRoot(S.list(), root) : S.list();
  if (flag("json")) {
    process.stdout.write(JSON.stringify(all.map(r => ({ ...SM.summarize(r), files: r.stats?.files })), null, 2) + "\n");
    return;
  }
  if (!all.length) { say("no reviews yet (lookout open)"); return; }
  for (const r of all) say(`  ${r.id}  ${r.title}  (${r.stats?.files ?? 0} files, ${r.updatedAt})`);
}

function usage() {
  say(`lookout — review a diff in a browser pane beside the terminal

  lookout open [--base REF | --worktree | --range A..B | --patch FILE |
                --turn [SESSION/]N|last | --since-prompt]
               [--id ID] [--title T] [--plan SLUG --inc N|all] [--agent-may-close] [--quiz]
               [--pr N|owner/repo#N|URL] (the pull request it belongs to; else found from the branch)
               [--context-file F] (text the reviewer brief prints beside the plan)
               [--plan-map F | --no-plan-map] (a deep-plan End state map for the page's Map view, or drop the one kept)
               [--plain] [--no-jev] [--rescore] [--view-only] [--no-open] [--json]
        build the diff, store the review, draw the page and show it.
        Default: --base <origin's default branch, else main/master>, which
        compares the merge base with the working tree (uncommitted included).
        --turn diffs one agent turn's snapshots (start against end, or against
        the working tree while it runs); --since-prompt diffs the latest
        prompt's snapshot against the working tree. Both read this session's
        turns (CLAUDE_CODE_SESSION_ID) unless SESSION/ or --session names one.
        Files are ranked by risk (signals + one Jev score per file; hunk text
        is sent only to a loopback endpoint or with .seamux/lookout.json
        sendContent: true) and grouped by how they relate. --quiz (or
        .seamux/lookout.json quiz: true) puts a question before each high
        group's note; it never gates, and is fixed when the review is created.
        --link starts a background gh sync of a review not yet linked to its
        pull request (deep-plan passes it).
        --reviewer agent|panel (or .seamux/lookout.json reviewer) says who
        reviews: ONE fresh subagent, or the /lookout:review panel; a re-open
        may change it.
  lookout prompt <id>       the reviewer brief: give it to ONE fresh subagent
        --reply: the reviewer answers with its JSON instead of writing a file,
        and the caller pipes that to findings add (for a reviewer that has
        no file-writing tool).
        --round: a re-review of the addressed findings; prints the last
        sealed round again when nothing new waits.
        --dimension correctness|security|performance, --skeptic: a panel
        finder's and a panel skeptic's brief (lookout/workflows/review.js).
        --claims: the claims check's brief, every assumption still owed a
        verdict; with --reply the caller pipes the answer to claims add.
        Refused while the working tree has moved past the review: re-open it.
  lookout claims add <id> <file|->       store the claims check's verdicts:
                            {verdicts: [{id, status: held|broken|unchecked, why, at|finding}]}
  lookout findings add <id> <file|->     validate and ingest a reviewer's JSON:
                            {findings, edges, notes}, or a bare array of findings
  lookout findings list <id> [--open] [--json]
  lookout reply <id> <f#|t#> <text>      answer in a finding's or comment's thread
  lookout address <id> <f#> [note]       say a finding is fixed; the human closes it
  lookout resolve|dismiss <id> <f#> [note]  refused unless opened --agent-may-close
  lookout reopen <id> <f#|t#> [note]
  lookout gate <id> | --plan SLUG --inc N   exit 0 pass, 1 blocker/major open, 3 no review,
                            4 assumptions wait on the claims check
  lookout gh link <id> [--pr REF]   find (or set) the review's pull request and sync it
  lookout gh sync <id> [--force]    read the PR's head, review threads and checks; mark stale items
  lookout gh post <id> <f#|t#>… [--intro TEXT] [--again]
                            post those items as one GitHub review and keep each comment's id.
                            This sends text to GitHub: only when the person asks.
  lookout gh status <id> [--json]   what the last sync saw
  lookout bench run|record|compare [--case NAME] [--runs N] [--model M] [--effort E] [--engine DIR]
                            for developing lookout: run the brief headless on lookout/bench's
                            planted defects and traps, and score it (record writes the baseline,
                            compare exits 1 when a case does worse). Real model spend.
  lookout gh listen <pr-url> [--timeout S] [--cwd DIR] [--json]
                            wait for the PR's next state change (gh event listen, gh 2.105+):
                            exit 0 changed, 2 no change by the timeout (600s), 3 gh cannot listen here,
                            4 it cannot listen to this PR (HTTP 403 or 404: deleted, or a repo the token can't see)
  lookout gh prs <owner/repo> <n>… [--cwd DIR] [--force] [--json]
                            those PRs' state and checks (fail, running, pass, gate) in one read;
                            a gate is a check waiting on people (.seamux/prs.json gates)
  lookout render <id>       redraw the page from the store
  lookout sync <id>         re-rank and redraw (the page's server runs it after a page edit)
  lookout show <id> [--json]
  lookout list [--json] [--root DIR]
  lookout setup             engine pointer, ~/.local/bin shim, pinned highlight.js
  lookout engine            print the engine pointer and the detected host
  lookout export-artifact <id> [--json]
                            the review as a page to publish with the Artifact tool (remote hosts)
  lookout pull <id> <rows.json|dir> [--json]
                            replay the published page's comments and closes into the review
  lookout install-repo [--root DIR] [--check]
                            copy the plugin into a repo's .claude/ for cloud sessions
  lookout serve [--url PATH] [--status|--stop]
                            start lookout's review server if needed and print a page's URL
  lookout turns [--session ID] [--json]
                            this repo's turn snapshots (refs/seamux/turns/<session>/<n>/start,end),
                            taken at each prompt and stop; the session defaults to this one

  store: ${S.REVIEWS_DIR}/<id>.json`);
}

// `lookout export-artifact <id> [--json]`: the review as a page to publish
// with the Artifact tool, its comments and closes kept in the page's db.
function cmdExportArtifact() {
  const id = reviewArg();
  const meta = AR.exportPage(id, renderPage(id));
  if (flag("json")) { process.stdout.write(JSON.stringify(meta, null, 2) + "\n"); return; }
  say(`exported ${meta.path}`);
  say(`  publish it with the Artifact tool, capabilities ${JSON.stringify(meta.capabilities)}, only after the person agrees`);
  say(`  then, to bring their comments and closes back: lookout pull ${id} <rows.json>`);
}

// `lookout pull <id> <rows.json>`: replay the published page's rows (an
// ArtifactData list of "annotations", saved to a file) into the review.
function cmdPull() {
  const [id, file] = positional();
  if (!id || !file) die("pull <id> <rows.json|dir>  (the rows: an ArtifactData list of the page's annotations collection, or its out_dir folder)");
  if (!S.exists(id)) die("no review " + id);
  let rows;
  try { rows = AR.readRows(path.resolve(file)); } catch (e) { die(`cannot read ${file}: ${e.message}`); }
  const { applied, skipped } = AR.pull(id, rows);
  S.update(id, cur => arrange(cur));
  renderPage(id);
  if (flag("json")) { process.stdout.write(JSON.stringify({ id, applied, skipped }, null, 2) + "\n"); return; }
  say(`pulled ${applied.length} row(s) into ${id}` + (skipped.length ? `, skipped ${skipped.length}` : ""));
  for (const a of applied) say(`  ${a.op}${a.item ? " " + a.item : ""}`);
  for (const k of skipped) say(`  skipped ${k.rid}: ${k.why}`);
}

// `lookout install-repo [--root DIR] [--check]`: the plugin into a repo's own
// .claude/, for cloud sessions (lib/install.mjs). highlight.js ships inside it.
function cmdInstallRepo() {
  const root = targetRoot(opt("root"));
  const opts = { pluginRoot: HERE, name: "lookout", version: V.engineVersion(HERE), root };
  if (flag("check")) {
    const c = checkRepo(opts);
    say(c.ok ? `lookout in ${root}/.claude/skills/lookout matches this plugin (${opts.version})` : c.lines.join("\n"));
    if (!c.ok) process.exitCode = 1;
    return;
  }
  let r;
  try { r = installRepo(opts); } catch (e) { die(e.message); }
  say(`installed lookout ${r.version} into ${r.dest} (${r.files} files)`);
  say(`  hooks merged into ${r.settings}; they run on the remote host (CLAUDE_CODE_REMOTE=true) or with SEAMUX_REPO_HOOKS=1`);
  say("  commit .claude/ yourself; lookout install-repo --check reports drift later");
}

// `lookout turns [--session ID] [--json]`: the session's turn snapshots in
// this repo, oldest first, with what the log knows of each (lib/turns.mjs).
function cmdTurns() {
  let root;
  try { ({ root } = repoInfo(process.cwd())); } catch { die("not inside a git repository"); }
  const sid = TU.sessionKey(opt("session") || process.env.CLAUDE_CODE_SESSION_ID || "");
  if (!sid) die("no session: pass --session ID (CLAUDE_CODE_SESSION_ID is not set)");
  const log = new Map(TU.readLog(sid).map(e => [e.n, e]));
  const turns = new Map();
  for (const r of TU.turnRefs(root, sid)) {
    const t = turns.get(r.n) || { n: r.n, session: sid, start: "", end: "", files: null, prompt: "", at: "" };
    t[r.side] = r.sha;
    turns.set(r.n, t);
  }
  const out = [...turns.values()].sort((a, b) => a.n - b.n).map(t => {
    const e = log.get(t.n);
    return e && e.start === t.start ? { ...t, files: e.files, prompt: e.prompt, at: e.at } : t;
  });
  if (flag("json")) { process.stdout.write(JSON.stringify(out, null, 2) + "\n"); return; }
  if (!out.length) { say(`no turns for session ${sid} in ${root}`); return; }
  for (const t of out)
    say(`${String(t.n).padStart(3)}  ${t.start.slice(0, 8)}..${t.end ? t.end.slice(0, 8) : "(open)  "}  ` +
        `${t.files == null ? "  ?" : String(t.files).padStart(3)} files  ${t.prompt}`);
}

// `lookout serve`: start the server if needed and print a page's URL, run it
// in the foreground (what the detached start runs), or stop it.
// A review's pull request on GitHub (lib/github.mjs): link, sync, post, status.
function cmdGh() {
  const [sub, id, ...more] = positional();
  if (sub === "prs") return cmdGhPrs(id, more);
  if (sub === "listen") return cmdGhListen(id);
  if (!["link", "sync", "post", "status"].includes(sub || "")) die("gh link|sync|post|status <review-id> …, gh prs <owner/repo> <n>…, or gh listen <pr-url>");
  if (!id || !S.ID_OK.test(id) || !S.exists(id)) die(`gh ${sub} wants a review id (lookout list)`);
  const json = flag("json");
  const out = v => { if (json) process.stdout.write(JSON.stringify(v, null, 2) + "\n"); };
  if (sub === "link" || sub === "sync") {
    if (sub === "link" && opt("pr")) {
      if (!GH.parsePrRef(opt("pr"))) die(`--pr: cannot read "${opt("pr")}"`);
      S.update(id, cur => { cur.prRef = opt("pr"); if (cur.github) cur.github = { ...cur.github, pr: null }; return cur; });
    }
    const r = GH.sync(id, { force: sub === "link" || flag("force"), visible: flag("visible") });
    if (r.changed) renderPage(id);
    out(r);
    if (json) { if (r.error) process.exitCode = 1; return; }
    if (r.skipped) return say(`lookout gh ${id}: skipped (${r.skipped})`);
    if (r.linked === false) return say(`lookout gh ${id}: not linked (${r.why})`);
    if (r.error && !(r.github && r.github.pr)) die(r.error);
    return say(ghSummary(id, r.changed));
  }
  if (sub === "status") {
    const g = S.read(id).github;
    out(g || null);
    if (!json) say(g && g.pr ? ghSummary(id, null) : `lookout gh ${id}: not linked (lookout gh link ${id} [--pr N])`);
    return;
  }
  // Every word must name an item: a typo must not post less than was named.
  // (positional() has already set aside --intro's text.)
  const bad = more.filter(x => !/^[ft]\d+$/.test(x));
  if (bad.length) die(`gh post: not a finding or comment id: ${bad.join(", ")} (f1, t2, …)`);
  const ids = more;
  if (!ids.length) die("gh post <review-id> <f#|t#> … (the findings or comments to post)");
  try {
    const r = GH.post(id, ids, { intro: opt("intro") || "", again: flag("again") });
    renderPage(id);
    out(r);
    if (!json) say(`posted ${r.posted.join(", ")}${r.folded ? " (in one body: GitHub refused a line)" : ""}: ${r.url || "(no URL returned)"}`);
  } catch (e) { die(e.message); }
}

// `lookout gh listen <pr-url>`: wait for the PR's next state change (lib/
// github.mjs listen). Exit 0 on an event (with --json, the event as one
// line), 2 when none came before --timeout (600s), 3 when gh cannot listen
// here for good, 4 when it cannot listen to this PR (a bare HTTP 403 or 404:
// a deleted PR, or a repo the token can't see), 1 on any other failure. The
// reason goes to stderr.
async function cmdGhListen(url) {
  if (!url || !GH.PR_URL.test(url)) die("gh listen <https://github.com/owner/repo/pull/N> [--timeout S] [--cwd DIR] [--json]");
  const r = await GH.listen(url, { timeoutS: Number(opt("timeout")) || 600, cwd: opt("cwd") || undefined });
  if (r.code === GH.LISTEN.EVENT) {
    if (flag("json")) say(JSON.stringify({ url, event: r.event ?? null }));
    else say(`lookout gh listen: ${url} changed state`);
  } else if (r.why) process.stderr.write(`lookout gh listen: ${r.why}\n`);
  process.exit(r.code);
}

// `lookout gh prs <owner/repo> <n>…`: those PRs' state and checks in one
// read (crew-sync's, for the Dock). --cwd names the worktree whose
// .seamux/prs.json lists the repo's gate checks.
function cmdGhPrs(repo, ns) {
  if (!repo || !ns.length) die("gh prs <owner/repo> <n>… [--cwd DIR] [--force] [--json]");
  const bad = ns.filter(n => !/^\d+$/.test(n));
  if (bad.length) die(`gh prs: not a PR number: ${bad.join(", ")}`);
  const r = GH.prs(repo, ns.map(Number), { cwd: opt("cwd") || process.cwd(), force: flag("force") });
  if (flag("json")) {
    process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    if (r.error) process.exitCode = 1;
    return;
  }
  if (r.error) die(r.error);
  if (r.skipped) return say(`lookout gh prs ${repo}: skipped (${r.skipped})`);
  for (const p of r.prs) {
    const c = p.checks;
    say(`#${p.n} ${p.state.padEnd(6)} ${c ? `✗${c.fail} ◐${c.run} ✓${c.pass} ⧗${c.gate}${c.unseen ? ` +${c.unseen} unread` : ""}` : "".padEnd(12)}  ${p.title}`);
  }
  if (r.missing.length) say(`not found: ${r.missing.map(n => "#" + n).join(" ")}`);
  if (r.unread.length) say(`not read (${r.error || "rate limited"}): ${r.unread.map(n => "#" + n).join(" ")}`);
}

function ghSummary(id, changed) {
  const g = S.read(id).github || {};
  const by = b => (g.checks || []).filter(c => c.bucket === b).length;
  const stale = Object.keys(g.stale || {});
  return [`lookout gh ${id}: ${g.repo}#${g.pr} ${String(g.state || "").toLowerCase()}${g.draft ? " (draft)" : ""}` +
            (changed === false ? "  (no change)" : ""),
          `  head  ${String(g.head || "").slice(0, 12)}${g.behind ? `, ${g.behind} commit${g.behind === 1 ? "" : "s"} past the review` : g.behind === 0 ? ", the reviewed head" : ""}`,
          `  threads ${(g.threads || []).length} on GitHub; checks ${by("pass")} passed, ${by("fail") + by("cancel")} failed, ${by("pending")} pending`,
          stale.length ? `  stale ${stale.join(", ")}` : "",
          g.error ? `  note  ${g.error}` : ""].filter(Boolean).join("\n");
}

function cmdServe() {
  if (flag("foreground")) { SV.serveForeground({ version: V.engineVersion(HERE), root: HERE }); return; }
  if (flag("stop")) { say(SV.stopServer() ? "stopped lookout serve" : "lookout serve was not running"); return; }
  if (flag("status")) {
    const rec = SV.liveServer(HERE);
    say(rec ? `lookout serve on 127.0.0.1:${rec.port} (pid ${rec.pid}${rec.foreign ? ", from another copy: " + rec.root : ""})` : "lookout serve is not running");
    return;
  }
  const rec = SV.ensureServer({ cli: path.join(HERE, "lookout.mjs"), root: HERE });
  if (!rec) die(`lookout serve did not start — see ${SV.LOG_FILE}`);
  say(SV.urlFor(rec, opt("url") || "/health"));
}

// ---------------------------------------------------------------- dispatch
// A run refreshes the pointer only when it names this copy or names nothing
// usable; `lookout setup` moves it. Another copy (a worktree's) says so and
// leaves it, so a probe or a check cannot move every session onto itself.
// Never at the cost of the command itself.
let pointerBody = null;
try {
  pointerBody = V.writeEnginePointer(HERE, { force: verb === "setup" });
  if (pointerBody === null)
    process.stderr.write(`lookout: running ${HERE}, but the engine pointer names ${V.pointedRoot()}; ` +
      "left it (lookout setup here moves it)\n");
} catch { /* read-only home */ }

switch (verb) {
  case "open":   cmdOpen(); break;
  case "render": say(renderPage(reviewArg())); break;
  case "sync": {
    // After the intent server stores a comment or a close: re-rank and redraw.
    const id = reviewArg();
    S.update(id, cur => arrange(cur));
    renderPage(id);
    break;
  }
  case "prompt": cmdPrompt(); break;
  case "findings": cmdFindings(); break;
  case "claims": cmdClaims(); break;
  case "reply": case "address": case "resolve": case "dismiss": case "reopen": cmdThread(verb); break;
  case "gate":   cmdGate(); break;
  case "show":   cmdShow(); break;
  case "list":   cmdList(); break;
  case "setup":  cmdSetup(); break;
  case "serve":  cmdServe(); break;
  case "export-artifact": cmdExportArtifact(); break;
  case "pull":   cmdPull(); break;
  case "install-repo": cmdInstallRepo(); break;
  case "turns":  cmdTurns(); break;
  case "gh":     cmdGh(); break;
  case "engine": {
    // The pointer as written by this run, plus the host it detected (not
    // stored in the pointer: the host belongs to the session, not the copy).
    // A pointer left to another copy says which one it names.
    let o = null; try { o = JSON.parse(pointerBody); } catch { /* not written */ }
    if (!o) o = { root: HERE, pointer: "not written", ...(V.pointedRoot() ? { names: V.pointedRoot() } : {}) };
    process.stdout.write(JSON.stringify({ ...o, ...detectHost() }, null, 2) + "\n");
    break;
  }
  case "bench": {
    // For developing lookout (lib/bench.mjs): spends real model tokens.
    const B = await import("./lib/bench.mjs");
    process.exitCode = await B.cli(rest);
    break;
  }
  case "help":   usage(); break;
  default:       usage(); die("unknown verb: " + verb);
}
