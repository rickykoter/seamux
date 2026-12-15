// PR proof from passed browser runs: one annotated key frame per step()
// with its label as the caption, and proof.md, markdown a PR description can
// carry. Built under ~/.claude/plans/<slug>.proof/ and never committed:
// `deep-plan proof --attach` puts it on the PR through `gh pr edit --attach`
// (gh 2.99+), which uploads each file and rewrites the markdown's ./file
// references to the uploaded copies.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { clock } from "./scenarios.mjs";

export const OPEN = "<!-- deep-plan proof -->";
export const CLOSE = "<!-- /deep-plan proof -->";

// A step label or a check name is the repo's text: inert in markdown, one line.
const mdText = s => String(s || "").replace(/[\r\n]+/g, " ").replace(/([\\`*_[\]<>#|!])/g, "\\$1");
// Text inside an html tag (a fold's <summary>), where markdown escapes show
// as written.
const htmlText = s => String(s || "").replace(/[\r\n]+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Build the proof directory from runs: [{ n, id, name, dir (abs evidence
// dir), ev (readEvidence) }]. Returns { dir, md, files } — files are the
// names inside dir that proof.md references (what --attach uploads).
export function buildProof(slug, out, runs, { title = "", scenarios = null } = {}) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const files = [];
  const parts = [OPEN, `### Proof${title ? `: ${mdText(title)}` : ""}`, ""];
  for (const r of runs) {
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
  if (scenarios && scenarios.items && scenarios.items.length) parts.push(...scenariosPart(out, scenarios, files));
  parts.push(CLOSE);
  const md = parts.join("\n") + "\n";
  fs.writeFileSync(path.join(out, "proof.md"), md);
  return { dir: out, md, files };
}

// The scenarios' part of the proof (scenarios.mjs proofScenarios): the
// run, a table of every scenario, then each one's reason, its video of the
// session and its screenshots, each captioned with its moment in the video.
// Their steps, acceptance and hint are never in it. Copies the video and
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
export function scenariosPart(out, { v, threshold, items }, files) {
  const at = String(v.head || "").slice(0, 8);
  const th = typeof threshold === "number" ? threshold : v.threshold;
  const passed = items.filter(x => x.passed !== false).length;
  const parts = ["#### Scenarios", "",
    `Judged by ${mdText(v.model || "the judge")} on ${at}: ${passed} of ${items.length} ${items.every(x => Number.isInteger(x.of)) ? "held every check" : items.some(x => Number.isInteger(x.of)) ? `passed (a checklist on every check, the others at or above ${score(th)})` : `at or above ${score(th)}`}.`, "",
    "| | Scenario | Score | Harness |", "|---|---|---|---|",
    ...items.map(x => `| ${mdText(x.id)} | ${mdText(x.title)} | ${score(x)} | ${mdText(x.harness || "default")} |`), ""];
  // Each scenario folds under its title and score, so the table stays the
  // page's summary; one below the threshold starts open. Its title marks
  // what the judge kept, by kind and count.
  for (const x of items) {
    const low = x.passed === false;
    const marks = KIND_MARKS.filter(([k]) => x.kinds && x.kinds[k] > 0).map(([k, m]) => `${m} ${x.kinds[k]}`).join(" ");
    parts.push(`<details${low ? " open" : ""}>`, `<summary>${htmlText(x.id)}: ${htmlText(x.title)} (${score(x)}${low ? (Number.isInteger(x.of) ? ", missed a check" : `, below ${score(th)}`) : ""})${marks ? ` ${marks}` : ""}</summary>`, "");
    if (x.reason) parts.push(mdText(x.reason.length > 1200 ? x.reason.slice(0, 1200) + "…" : x.reason), "");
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
    parts.push("</details>", "");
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
