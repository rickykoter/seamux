// Where a plan's proof goes beyond the PR (plan pr-proof-detail): a repo's
// .seamux/policy.json lists destinations under proof.destinations, and this
// posts a built proof's summary to each: a Shortcut story comment (REST), a
// Jira issue comment (acli), a Notion page under a parent page (REST), or a
// repo command given the proof folder. The PR keeps the uploads; a ticket or
// page gets the summary and a link to the PR's proof. Where each one landed
// goes to <slug>.proof-landed.json beside the proof folder, which the voyage
// page reads by slug. A destination that fails is reported and recorded, and
// never stops the others or ship.
//
// Tokens come from the environment, never argv: curl reads its headers from
// a config on stdin. Every API base is an environment override, so the
// probe points each at a mock on 127.0.0.1.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const SHORTCUT_API = () => process.env.DEEP_PLAN_SHORTCUT_API || "https://api.app.shortcut.com/api/v3";
export const NOTION_API = () => process.env.DEEP_PLAN_NOTION_API || "https://api.notion.com/v1";
export const ACLI = () => process.env.DEEP_PLAN_ACLI || "acli";
const CALL_MS = Number(process.env.DEEP_PLAN_DEST_TIMEOUT_MS) || 60000;
const NOTION_VERSION = "2022-06-28";

// The spec's tickets field: { shortcut: "sc-123" | "123", jira: "KEY-1" }.
export function ticketsProblems(v) {
  if (v === undefined) return [];
  if (!v || typeof v !== "object" || Array.isArray(v)) return ['tickets: an object, e.g. { "shortcut": "sc-123", "jira": "KEY-1" }'];
  const errs = [];
  for (const k of Object.keys(v)) if (!["shortcut", "jira"].includes(k)) errs.push(`tickets.${k}: not a tickets field (shortcut, jira)`);
  if (v.shortcut !== undefined && !/^(sc-)?\d+$/i.test(String(v.shortcut))) errs.push("tickets.shortcut: a story id, sc-123 or 123");
  if (v.jira !== undefined && !/^[A-Z][A-Z0-9]+-\d+$/.test(String(v.jira))) errs.push("tickets.jira: an issue key, KEY-1");
  return errs;
}
// A plan's tickets: the spec's tickets field, else the branch name's sc-123
// or KEY-1. { shortcut: "123", jira: "KEY-1" }, each when found.
export function ticketsFor(spec, branch = "") {
  const t = (spec && spec.tickets) || {};
  const out = {};
  const sc = t.shortcut !== undefined ? String(t.shortcut) : (/(?:^|[^a-z0-9])sc-(\d+)(?![0-9])/i.exec(branch) || [])[1];
  if (sc) out.shortcut = sc.replace(/^sc-/i, "");
  // A branch's KEY-1, but not a name that only looks like one (SHA-256).
  const jr = t.jira !== undefined ? String(t.jira) : [...String(branch).matchAll(/(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]+-\d+)(?![0-9])/g)]
    .map(m => m[1]).find(k => !NOT_JIRA.test(k));
  if (jr) out.jira = jr;
  return out;
}

const NOT_JIRA = /^(SHA|UTF|ISO|RFC|MD|AES|RSA|HTTP|HTTPS|TLS|SSL|ES|IPV|CVE|PEP|GPT)-\d+$/;

// curl with its headers on stdin, so no token is on a command line.
function curl(method, url, headers, body) {
  const conf = headers.map(h => `header = "${h.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join("\n") + "\n";
  const args = ["-sS", "--max-time", String(Math.ceil(CALL_MS / 1000)), "-X", method, "-w", "\n%{http_code}", "--config", "-", url,
    ...(body === undefined ? [] : ["--data-binary", "@" + body])];
  const r = spawnSync("curl", args, { input: conf, encoding: "utf8", timeout: CALL_MS + 5000 });
  if (r.error || r.status !== 0) return { ok: false, error: `curl: ${(r.error && r.error.message) || (r.stderr || "").trim().split("\n").pop() || `exit ${r.status}`}` };
  const out = r.stdout || "", i = out.lastIndexOf("\n");
  const code = Number(out.slice(i + 1)), text = out.slice(0, i);
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { ok: code >= 200 && code < 300, code, json, text };
}
const withJson = (dir, name, data) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(data)); return f; };
const httpsOr = u => (typeof u === "string" && /^https:\/\//.test(u) ? u : "");

function shortcut(d, ctx) {
  const tok = ctx.env.SHORTCUT_API_TOKEN;
  if (!ctx.tickets.shortcut) return { ok: false, skipped: true, error: "no Shortcut story for this plan: set the spec's tickets.shortcut, or name sc-<id> in the branch" };
  if (!tok) return { ok: false, error: "SHORTCUT_API_TOKEN is not set" };
  const body = withJson(ctx.dir, ".shortcut-comment.json", { text: ctx.text });
  const r = curl("POST", `${SHORTCUT_API()}/stories/${ctx.tickets.shortcut}/comments`, [`Shortcut-Token: ${tok}`, "Content-Type: application/json"], body);
  fs.rmSync(body, { force: true });
  if (!r.ok) return { ok: false, error: r.error || `Shortcut answered ${r.code}` };
  return { ok: true, url: httpsOr(r.json && r.json.app_url) };
}

function jira(d, ctx) {
  if (!ctx.tickets.jira) return { ok: false, skipped: true, error: "no Jira issue for this plan: set the spec's tickets.jira, or name KEY-1 in the branch" };
  const r = spawnSync(ACLI(), ["jira", "workitem", "comment", "create", "--key", ctx.tickets.jira, "--body", ctx.text],
    { encoding: "utf8", env: ctx.env, timeout: CALL_MS });
  if (r.error && r.error.code === "ENOENT") return { ok: false, error: `${ACLI()} is not installed (or not on PATH)` };
  if (r.error || r.status !== 0) return { ok: false, error: `acli: ${((r.stderr || r.stdout || "").trim().split("\n").pop()) || (r.error && r.error.message) || `exit ${r.status}`}` };
  const site = String(ctx.env.DEEP_PLAN_JIRA_SITE || "").replace(/\/+$/, "");
  return { ok: true, url: site ? httpsOr(`${site}/browse/${ctx.tickets.jira}`) : "" };
}

function notion(d, ctx) {
  const tok = ctx.env.NOTION_TOKEN;
  if (!tok) return { ok: false, error: "NOTION_TOKEN is not set" };
  // One paragraph block a line; Notion caps a text run at 2000 characters.
  const para = t => ({ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: t.slice(0, 2000) } }] } });
  const lines = ctx.text.split("\n").filter(l => l.trim()).slice(0, 90);
  const body = withJson(ctx.dir, ".notion-page.json", { parent: { page_id: d.parent },
    properties: { title: { title: [{ type: "text", text: { content: `Proof: ${ctx.title}`.slice(0, 2000) } }] } }, children: lines.map(para) });
  const r = curl("POST", `${NOTION_API()}/pages`, [`Authorization: Bearer ${tok}`, `Notion-Version: ${NOTION_VERSION}`, "Content-Type: application/json"], body);
  fs.rmSync(body, { force: true });
  if (!r.ok) return { ok: false, error: r.error || `Notion answered ${r.code}${r.json && r.json.message ? `: ${r.json.message}` : ""}` };
  return { ok: true, url: httpsOr(r.json && r.json.url) };
}

// A repo command, run in the plan's root with the proof in its environment;
// its last output line, when an https URL, is where the proof landed.
function command(d, ctx) {
  const r = spawnSync("sh", ["-c", d.run], { cwd: ctx.root, encoding: "utf8", timeout: CALL_MS * 2,
    env: { ...ctx.env, PROOF_SLUG: ctx.slug, PROOF_DIR: ctx.dir, PROOF_MD: path.join(ctx.dir, "proof.md"), PROOF_SUMMARY: ctx.summaryFile, PROOF_PR_URL: ctx.prUrl || "" } });
  if (r.error || r.status !== 0) return { ok: false, error: `command: ${((r.stderr || "").trim().split("\n").pop()) || (r.error && r.error.message) || `exit ${r.status}`}` };
  const last = (r.stdout || "").trim().split("\n").pop() || "";
  return { ok: true, url: httpsOr(last.trim()) };
}

const POST = { shortcut, jira, notion, command };

// The summary a ticket or page gets: plain text, already scrubbed by the
// caller, with the link to the PR's proof for its media.
export function summaryText({ title, head, prUrl, scenarios, runs }) {
  const L = [`Proof for ${title} at ${String(head || "").slice(0, 8)}`];
  if (runs && runs.length) L.push(`Browser checks: ${runs.map(r => r.name || r.id).join(", ")}`);
  if (scenarios && scenarios.items) {
    const j = scenarios.items.filter(x => !x.unjudged);
    L.push(`Scenarios: ${j.filter(x => x.passed).length} of ${j.length} passed${scenarios.fullAtHead ? ", a full run passed at HEAD" : ""}`);
    for (const x of scenarios.items) L.push(`- ${x.id} ${x.title}: ${x.unjudged ? "not judged yet" : x.passed ? "passed" : "not passed"}`);
  }
  L.push(prUrl ? `Screenshots, video and logs: ${prUrl}` : "Screenshots, video and logs are in the PR's proof section.");
  return L.join("\n");
}

// Post to every destination but the PR (the caller's). Returns one result a
// destination: { kind, ok, url, error, skipped, at }. A ticket or page that
// already holds this plan's proof (an ok entry in the landing record) is
// left alone unless ctx.again: each push would otherwise add a comment or a
// page. The PR is the proof that follows the branch.
export function postAll(destinations, ctx) {
  const summaryFile = path.join(ctx.dir, "summary.txt");
  fs.writeFileSync(summaryFile, ctx.text);
  const env = ctx.env || process.env;
  const had = new Map(((ctx.landed && ctx.landed.destinations) || []).filter(e => e.ok).map(e => [e.kind, e]));
  return destinations.filter(d => d.kind !== "pr").map(d => {
    if (!ctx.again && had.has(d.kind)) return { ...had.get(d.kind), kept: true };
    let r;
    try { r = POST[d.kind](d, { ...ctx, env, summaryFile }); } catch (e) { r = { ok: false, error: e.message }; }
    return { kind: d.kind, ok: !!r.ok, url: r.url || "", ...(r.skipped ? { skipped: true } : {}), ...(r.error ? { error: String(r.error).slice(0, 300) } : {}), at: new Date().toISOString() };
  });
}

// Where proof landed, by slug: ~/.claude/plans/<slug>.proof-landed.json,
// { slug, at, head, destinations: [{ kind, ok, url, error, at }] }. A new
// result replaces that kind's entry, except that a failure never hides a
// post that worked: the earlier entry stays, with the failure beside it.
export const landedPath = (plansDir, slug) => path.join(plansDir, `${slug}.proof-landed.json`);
export function readLanded(plansDir, slug) { try { return JSON.parse(fs.readFileSync(landedPath(plansDir, slug), "utf8")); } catch { return null; } }
export function recordLanded(plansDir, slug, head, results) {
  const f = landedPath(plansDir, slug);
  let prev = { destinations: [] };
  try { prev = JSON.parse(fs.readFileSync(f, "utf8")); } catch { /* first post */ }
  const key = r => r.kind;
  const byKind = new Map((prev.destinations || []).map(r => [key(r), r]));
  for (const r of results) {
    const was = byKind.get(key(r));
    const { kept, ...entry } = r;
    if (kept) continue;
    byKind.set(key(r), !entry.ok && was && was.ok ? { ...was, lastError: entry.error || "failed", lastErrorAt: entry.at } : entry);
  }
  const out = { slug, at: new Date().toISOString(), head: head || "", destinations: [...byKind.values()] };
  fs.writeFileSync(f, JSON.stringify(out, null, 2) + "\n");
  return out;
}
