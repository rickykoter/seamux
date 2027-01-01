// Scouting on a model in this Mac's Ollama, for the person who turned it on.
// A fact question that names a search goes to `seamux ask-local` first. Only
// "confirmed" settles one here, and it comes back with the line it cites for
// the session to read: in trials 2 of 13 were not shown by that line. Refuted,
// unconfirmed and failed all stay for a Claude scout (workflows/scout.js).
//
// The setting is the person's, not the repo's: it names a model on their Mac.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const FILE = () => process.env.DEEP_PLAN_SETTINGS || path.join(os.homedir(), ".claude", "deep-plan", "settings.json");
const BIN = () => process.env.SEAMUX_BIN || path.join(os.homedir(), ".local", "bin", "seamux");
const MODEL_OK = /^[A-Za-z0-9][A-Za-z0-9._\/:-]{0,199}$/;
// Past ask-local's own limit: 180 seconds for the answer, a few to get ready.
const WAIT_MS = 200_000;

function settings() {
  let text;
  try { text = fs.readFileSync(FILE(), "utf8"); } catch { return {}; }
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch { /* said below */ }
  throw new Error(`${FILE()} is not a JSON object; fix or remove it`);
}

/** The model facts are checked on first, or "" when it is off. */
export function localModel() {
  const m = settings().scoutLocal;
  return typeof m === "string" && MODEL_OK.test(m) ? m : "";
}

/** Turn it on with a model, or off with "off". Other settings stay. */
export function setLocalModel(model) {
  const v = settings();
  if (model === "off") delete v.scoutLocal;
  else {
    if (!MODEL_OK.test(model)) throw new Error(`${JSON.stringify(model)} is not a model name (as \`ollama list\` prints it)`);
    const r = spawnSync(BIN(), ["--tools"], { encoding: "utf8", timeout: 5000 });
    if (r.error || r.status !== 0) throw new Error(`could not run ${BIN()}: local scouting needs the regatta app's seamux`);
    if (!r.stdout.split("\n").includes("ask-local")) throw new Error(`${BIN()} has no ask-local; update the regatta app (./install.sh --app)`);
    v.scoutLocal = model.replace(/^ollama:/, "");
  }
  const f = FILE(), tmp = `${f}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n");
  fs.renameSync(tmp, f);
}

function ask(q, model, root) {
  const r = spawnSync(BIN(), ["ask-local", "--json", "--model", model, "--dir", root, "--grep", q.grep,
    ...(q.in || []).flatMap(p => ["--in", p]), "--", q.claim], { encoding: "utf8", timeout: WAIT_MS });
  if (r.error) return { down: true, error: r.error.code === "ETIMEDOUT" ? "no answer in time" : `could not run ${BIN()} (${r.error.code || r.error.message})` };
  // 3: the model gave nothing. 1: this question alone went wrong.
  if (r.status !== 0) return { down: r.status !== 1, error: (r.stderr || "").trim().replace(/^ask-local: /, "") || `exit ${r.status}` };
  try { return JSON.parse(r.stdout); } catch { return { error: "seamux printed no answer" }; }
}

const askable = q => q && q.kind === "fact" && typeof q.claim === "string" && q.claim && typeof q.grep === "string" && q.grep &&
  (q.in === undefined || (Array.isArray(q.in) && q.in.every(p => typeof p === "string" && p)));

/**
 * {model, verifiedFacts, questions}: the facts the local model settled, each
 * with the line it cites, and every question still to scout. Once the
 * model itself fails (Ollama is down), the rest are not asked.
 */
export function scoutLocal(questions, root, say = () => {}) {
  const model = localModel();
  const out = { model: model || null, verifiedFacts: [], questions: [] };
  let down = false;
  for (const q of questions) {
    if (!model || down || !askable(q)) { out.questions.push(q); continue; }
    const a = ask(q, model, root);
    if (a.error) { down = !!a.down; say(`${q.id}: ${a.error}; ${down ? "the rest go to Claude scouts" : "left for a Claude scout"}`); }
    const ev = a.verdict === "confirmed" && Array.isArray(a.evidence) ? a.evidence[0] : null;
    if (ev) out.verifiedFacts.push({ id: q.id, claim: q.claim, evidence: `${ev.path}:${ev.line}`, says: ev.says });
    else out.questions.push(q);
    if (!a.error) say(`${q.id}: ${ev ? "confirmed" : `${a.verdict}, left for a Claude scout`}`);
  }
  return out;
}
