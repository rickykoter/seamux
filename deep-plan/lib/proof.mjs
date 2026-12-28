// PR proof from passed browser runs: one annotated key frame per step()
// with its label as the caption, and proof.md, markdown a PR description can
// carry. Built under ~/.claude/plans/<slug>.proof/ and never committed:
// `deep-plan proof --attach` puts it on the PR through `gh pr edit --attach`
// (gh 2.99+), which uploads each file and rewrites the markdown's ./file
// references to the uploaded copies.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { clock, took } from "./scenarios.mjs";
import { scrub, keyLines, machine } from "./scrub.mjs";

export const OPEN = "<!-- deep-plan proof -->";
export const CLOSE = "<!-- /deep-plan proof -->";

// A step label or a check name is the repo's text: inert in markdown, one
// line, and scrubbed before it is escaped (an escape breaks a token's shape).
let M = null;
const clean = s => scrub(s, M || (M = machine()));
const mdText = s => clean(String(s || "")).replace(/[\r\n]+/g, " ").replace(/([\\`*_[\]<>#|!])/g, "\\$1");
// Text inside an html tag (a fold's <summary>), where markdown escapes show
// as written.
const htmlText = s => clean(String(s || "")).replace(/[\r\n]+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Build the proof directory from runs: [{ n, id, name, dir (abs evidence
// dir), ev (readEvidence) }]. Returns { dir, md, files } — files are the
// names inside dir that proof.md references (what --attach uploads).
export function buildProof(slug, out, runs, { title = "", scenarios = null, machine: m = null } = {}) {
  M = m || machine();
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const files = [];
  const parts = [OPEN, `### Proof${title ? `: ${mdText(title)}` : ""}`, ""];
  // A check the spec named leads; one render added because a default
  // recipe's match covered the increment's files (inferred) is a guard run,
  // not this change's proof: a line each in a closed fold, no frames.
  const lead = runs.filter(r => !r.inferred), also = runs.filter(r => r.inferred);
  for (const r of lead) {
    const base = `${r.n}-${String(r.id).replace(/[^a-z0-9._-]+/gi, "_")}`;
    parts.push(`#### ${mdText(r.name || r.id)} — increment ${r.n}`, "");
    let k = 0;
    for (const s of r.ev.steps || []) {
      k++;
      if (!s.key || !fs.existsSync(path.join(r.dir, s.key))) continue;
      const name = `${base}-${String(k).padStart(2, "0")}.png`;
      fs.copyFileSync(path.join(r.dir, s.key), path.join(out, name));
      files.push(name);
      parts.push(`${k}. **${mdText(s.label)}**${s.status === "fail" ? " (failed here)" : ""}`, "",
        `   ![${mdText(s.label)}](./${name})`, "");
    }
  }
  if (also.length) parts.push("<details>", `<summary>Also ran: ${also.length} default browser check(s) whose recipe matched this plan's files</summary>`, "",
    ...also.map(r => `- ${mdText(r.name || r.id)}, increment ${r.n}: recipe ${mdText(r.recipe || r.id)}${r.matched ? `, matched by ${mdText(r.matched)}` : ""}${r.source ? ` (a default in ${mdText(r.source)})` : ""}`),
    "", "</details>", "");
  if (scenarios && scenarios.items && scenarios.items.length) parts.push(...scenariosPart(out, scenarios, files));
  parts.push(CLOSE);
  // A last pass over the whole page: what the parts missed, it catches.
  const md = clean(parts.join("\n")) + "\n";
  fs.writeFileSync(path.join(out, "proof.md"), md);
  return { dir: out, md, files };
}

// The scenarios' part of the proof (scenarios.mjs proofScenarios): a table
// of every scenario with the commit its score came from, then each judged
// one's fold: its run's provenance, the judge's reason, its steps and
// acceptance once it has passed at this wording (never the hint), its video
// of the session and its screenshots, each captioned with its moment in the
// video. A scenario that has not passed keeps its text sealed. Copies the video and
// screenshots into out and adds their names to files. A video past
// PROOF_VIDEO_MAX is left out with a line saying so.
// A checklist scenario reads "4 of 5", one with a free expectation its
// number to two places.
const score = n => (n && Number.isInteger(n.met) && Number.isInteger(n.of) ? `${n.met} of ${n.of}`
  : typeof n === "number" ? n.toFixed(2) : n && typeof n.score === "number" ? n.score.toFixed(2) : "–");
export const PROOF_VIDEO_MAX = 10 * 1024 * 1024;
export { clock };
const mb = n => `${(n / 1024 / 1024).toFixed(1)} MB`;
// A fold's marks for the evidence the judge kept: videos, images, logs,
// and other text (notes, JSON, saved html).
const KIND_MARKS = [["video", "🎬"], ["image", "🖼️"], ["log", "📜"], ["text", "📝"]];
// A block of the repo's text kept as written, newlines and all: inert html.
const pre = t => `<pre>${clean(String(t || "")).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>`;
// The run a scenario's score came from, as one line (plan pr-proof-detail).
export function provenance(run) {
  if (!run) return "";
  const at = String(run.head || "").slice(0, 8);
  return [`Run ${run.id || "?"}`, `on ${at || "an unknown commit"}${run.atHead ? "" : " (not HEAD)"}`,
    `judge ${run.model || "default"}${run.profile ? ` (profile ${run.profile})` : ""}`,
    ...(run.engine ? [run.engine] : []), `scenario revision ${run.sha || "?"}`,
    ...(typeof run.threshold === "number" ? [`threshold ${score(run.threshold)}`] : []),
    ...(run.at ? [run.at] : []), ...(typeof run.took === "number" ? [`took ${took(run.took)}`] : []),
    run.full ? "a full run" : "a retry of some scenarios"].map(mdText).join(" · ");
}
export function scenariosPart(out, { head, threshold, fullAtHead, fullCarried, items }, files) {
  const th = threshold;
  const judgedItems = items.filter(x => !x.unjudged);
  const passed = judgedItems.filter(x => x.passed !== false).length;
  const unjudged = items.length - judgedItems.length;
  const at = String(head || "").slice(0, 8);
  const commit = x => x.unjudged ? "–" : `${String(x.run && x.run.head || "").slice(0, 8)}${x.run && x.run.atHead ? "" : " (not HEAD)"}`;
  const parts = ["#### Scenarios", "",
    `Each scenario shows the newest run that judged it as it reads now. ${fullAtHead ? (fullCarried ? `A full judge run passed on ${String(fullCarried.from || "").slice(0, 8)}, and HEAD ${at} carries the same patch onto a newer base (a rebase), so it holds.` : `A full judge run passed at HEAD ${at}.`) : `No full judge run has passed at HEAD ${at} yet.`} ` +
      `${passed} of ${judgedItems.length} passed${judgedItems.some(x => !Number.isInteger(x.of)) ? ` (a free expectation at or above ${score(th)})` : ""}${unjudged ? `; ${unjudged} not judged at its current text yet` : ""}. ` +
      "A scenario that passed shows its text; one that has not stays sealed.", "",
    "| | Scenario | Score | Commit | Harness |", "|---|---|---|---|---|",
    ...items.map(x => `| ${mdText(x.id)} | ${mdText(x.title)} | ${x.unjudged ? "not judged" : score(x)} | ${mdText(commit(x))} | ${mdText(x.harness || "default")} |`), ""];
  // Each scenario folds under its title and score, so the table stays the
  // page's summary; one below the threshold starts open. Its title marks
  // what the judge kept, by kind and count.
  for (const x of judgedItems) {
    const low = x.passed === false;
    const marks = KIND_MARKS.filter(([k]) => x.kinds && x.kinds[k] > 0).map(([k, m]) => `${m} ${x.kinds[k]}`).join(" ");
    parts.push(`<details${low ? " open" : ""}>`, `<summary>${htmlText(x.id)}: ${htmlText(x.title)} (${score(x)}${low ? (Number.isInteger(x.of) ? ", missed a check" : `, below ${score(th)}`) : ""})${marks ? ` ${marks}` : ""}</summary>`, "");
    if (x.run) parts.push(`<sub>${provenance(x.run)}</sub>`, "");
    if (x.reason) parts.push(mdText(x.reason.length > 1200 ? x.reason.slice(0, 1200) + "…" : x.reason), "");
    // Its text, once it has passed at this wording: steps, then acceptance.
    if (x.text) {
      parts.push("**Steps**", "", pre(x.text.body), "");
      if (x.text.expect) parts.push("**Acceptance**", "", pre(x.text.expect), "");
      if (x.text.checks && x.text.checks.length) parts.push("**Checks**", "", ...x.text.checks.map(c => `- ${mdText(c.label)}: ${mdText(c.expect)}`), "");
    }
    const safe = String(x.id).replace(/[^a-z0-9._-]+/gi, "_");
    // A still's time is shown only beside the video it points into.
    let shown = false;
    if (x.video && fs.existsSync(x.video.abs)) {
      if (x.video.bytes > PROOF_VIDEO_MAX) parts.push(`The video of this session (${mb(x.video.bytes)}) is left out: a PR takes a video of at most ${mb(PROOF_VIDEO_MAX)}.`, "");
      else {
        const name = `scenario-${safe}${path.extname(x.video.abs).toLowerCase()}`;
        fs.copyFileSync(x.video.abs, path.join(out, name));
        files.push(name);
        parts.push(`![](./${name})`, "");
        shown = true;
      }
    } else if (x.noVideo) parts.push("No video of this session was kept.", "");
    let k = 0;
    for (const s of x.shots || []) {
      if (!fs.existsSync(s.abs)) continue;
      k++;
      const name = `scenario-${safe}-${String(k).padStart(2, "0")}${path.extname(s.abs).toLowerCase()}`;
      fs.copyFileSync(s.abs, path.join(out, name));
      files.push(name);
      const cap = s.note || path.basename(s.path);
      parts.push(`${k}. ${shown && typeof s.at === "number" ? `(${clock(s.at)}) ` : ""}${mdText(cap)}`, "", `   ![${mdText(cap)}](./${name})`, "");
    }
    parts.push(...logsPart(out, x, safe, files));
    parts.push("</details>", "");
  }
  return parts;
}

// A scenario's kept logs in its fold: each one's key lines, and the whole
// log scrubbed into the proof folder for the upload (to a secret gist: the
// PR's --attach takes only images and video). A log past LOG_MAX
// keeps its end, where a run says how it finished.
export const LOG_MAX = 1024 * 1024;
function logsPart(out, x, safe, files) {
  const parts = [];
  let k = 0;
  for (const l of x.logs || []) {
    let raw;
    try {
      const size = fs.statSync(l.abs).size;
      const fd = fs.openSync(l.abs, "r");
      const n = Math.min(size, LOG_MAX), buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n); fs.closeSync(fd);
      // Cut at a line: a line cut in two could split a secret out of the
      // shape the scrub finds.
      let body = buf.toString("utf8");
      if (size > n) { const nl = body.indexOf("\n"); body = nl >= 0 ? body.slice(nl + 1) : ""; }
      raw = (size > n ? `[the log's first ${size - Buffer.byteLength(body)} bytes are left out]\n` : "") + body;
    } catch { continue; }
    const text = clean(raw);
    // An empty log has nothing to show or upload: the fold says so.
    if (!text.trim()) { parts.push(`📜 **${mdText(path.basename(l.path))}**: empty`, ""); continue; }
    k++;
    const name = `scenario-${safe}-log-${String(k).padStart(2, "0")}${/\.txt$/i.test(l.path) ? ".txt" : ".log"}`;
    fs.writeFileSync(path.join(out, name), text);
    files.push(name);
    const lines = keyLines(text);
    parts.push(`📜 **${mdText(path.basename(l.path))}**: key lines; the whole log, scrubbed: [${name}](./${name})`, "",
      lines.length ? pre(lines.join("\n")) : "(empty)", "");
  }
  return parts;
}

// The PR body with its proof section replaced, or the section appended.
export function withProof(body, md) {
  const b = String(body || "");
  const i = b.indexOf(OPEN), j = b.indexOf(CLOSE);
  const section = md.trim();
  if (i >= 0 && j > i) return b.slice(0, i) + section + b.slice(j + CLOSE.length);
  return (b.trim() ? b.replace(/\s+$/, "") + "\n\n" : "") + section + "\n";
}

// Does this gh upload files into a PR body? `--attach` arrived in 2.99.
export function ghCanAttach() {
  const r = spawnSync("gh", ["pr", "edit", "--help"], { encoding: "utf8", timeout: 20000 });
  return r.status === 0 && /--attach\b/.test((r.stdout || "") + (r.stderr || ""));
}

export function gh(args, { cwd } = {}) {
  const r = spawnSync("gh", args, { cwd, encoding: "utf8", timeout: 180000 });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

// gh takes at most this many --attach files a command (PR #490 had 62).
export const ATTACH_MAX = 50;

// The proof section a PR body holds, markers included; "" when it has none.
function proofSection(body) {
  const i = body.indexOf(OPEN), j = body.indexOf(CLOSE);
  return i >= 0 && j > i ? body.slice(i, j + CLOSE.length) : "";
}

// Attach every file, in as many commands as that takes. Each later command
// starts from the body the one before left on the PR (read, then write),
// where gh has already turned the sent files' names into their uploaded
// links. It stops at the first failure and puts back the proof section of
// `before`, the body from before the post, so a PR never keeps a half-sent
// proof: gh updates the PR even when only some of a command's files went up.
// The rest of the body stays as it is now, a person's edit included. restored is false when
// the half-sent section could not be taken off.
export function attachAll(files, { before, edit, read, write }) {
  let sent = 0;
  const stop = err => {
    const now = read();
    let restored = now.ok && (now.out === before || !now.out.includes(OPEN));
    if (now.ok && !restored) { write(withProof(now.out, proofSection(before))); restored = edit([]).ok; }
    const last = err.trim().split("\n").pop();
    return { ok: false, out: "", restored, err: (sent ? `${sent} of ${files.length} file(s) went up, then: ${last}` : last) +
      (restored ? "" : " (the PR's description may hold a half-sent proof: post it again)") };
  };
  for (let i = 0; i === 0 || i < files.length; i += ATTACH_MAX) {
    if (i) {
      const now = read();
      if (!now.ok) return stop(now.err || "gh could not read the PR");
      if (!now.out.includes(OPEN)) return stop("the PR's proof section went away between uploads");
      write(now.out);
    }
    const part = files.slice(i, i + ATTACH_MAX);
    const r = edit(part);
    if (!r.ok) return stop(r.err || r.out);
    sent += part.length;
  }
  return { ok: true, out: "", err: "", restored: false };
}
