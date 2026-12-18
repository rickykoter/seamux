// Findings and threads: what the reviewer reported and what people said.
//
// A finding is the built-in /code-review's ReportFindings shape — file, line,
// summary, failure_scenario, category, verdict CONFIRMED|PLAUSIBLE,
// short_summary — plus what a conversation and a gate need: severity
// (blocker|major|minor|nit), side (old|new), status and a thread. The
// categories default to engineering:code-review's four dimensions.
//
// A thread is a line comment that is not a finding (a human's note on a
// line); it carries the same messages and its own open/resolved status.
//
// Who may do what. The agent may reply, and may mark a finding addressed.
// Only a human closes one — resolve or dismiss — unless the review's policy
// says the agent may (`lookout open --agent-may-close`, or the plan's
// `review.agentMayClose`). A gate that passed on the agent's word about its
// own fixes would be the self-certification ADR 0006 removed.
export const SEVERITIES = ["blocker", "major", "minor", "nit"];
export const BLOCKING = new Set(["blocker", "major"]);
export const CATEGORIES = ["correctness", "security", "performance", "maintainability", "smell", "cross-system"];
// Code smells (duplication, dead code, comments that restate the code,
// needless abstraction, a refactor that removes a branch) are worth saying
// but never hold a gate: a smell finding is minor or nit, and one filed
// higher is refused so the reviewer re-files it.
export const SMELL = "smell";
// A group heading somewhere its plan increment does not say. Always major or
// worse, so it holds the gate until the human closes it (a dismiss is the
// record that the deviation was meant); only a review of a plan has one.
export const DRIFT = "plan-drift";
// A claim about code outside the diff (a consumer, a framework hook, what an
// image copies) that does not hold, or that nobody could check. A note on a
// contract file needs one of these on its files or an assumption cited to a
// line (notes.mjs). Minor or worse: a nit would let an unchecked claim pass
// as noise.
export const CROSS = "cross-system";
export const VERDICTS = ["CONFIRMED", "PLAUSIBLE"];
export const STATUSES = ["open", "addressed", "resolved", "dismissed"];
const CLOSED = new Set(["resolved", "dismissed"]);
export const isOpen = f => !CLOSED.has(f.status || "open");

const MAX_TEXT = 4000;
const clip = (s, n = MAX_TEXT) => String(s ?? "").trim().slice(0, n);
const now = () => new Date().toISOString();
// The commit a finding or comment was made against (lib/github.mjs reads it).
const headOf = review => review.source && review.source.head ? { at: review.source.head } : {};

// A finding's evidence: the code it rests on, quoted (tutorial ch. 8, quote
// before you answer). Checked at ingest against the file on that side: each
// quoted line, its runs of whitespace squashed, must appear in order (the
// first and last may be part of a line, the middle ones whole), within
// EVIDENCE_WINDOW lines of the finding's line. A quote that is not there means
// the reviewer described code it did not read.
export const EVIDENCE_WINDOW = 10;
export const EVIDENCE_MAX_LINES = 12;
const squash = s => String(s).replace(/\s+/g, " ").trim();

// Where a quote sits in a file's lines (a Map of line number to text: the
// whole file, or only the lines a patch shows). Returns the first line of
// each place it matches.
export function findQuote(evidence, lines) {
  const q = String(evidence).split("\n").map(squash).filter(Boolean);
  const src = [...lines.entries()].map(([n, t]) => [n, squash(t)]).filter(([, t]) => t).sort((a, b) => a[0] - b[0]);
  const at = [];
  for (let i = 0; i + q.length <= src.length; i++) {
    let ok = true;
    for (let j = 0; j < q.length && ok; j++) {
      const [n, t] = src[i + j];
      // Blank lines may sit between quoted ones, but no more than a few.
      if (j && n - src[i + j - 1][0] > 3) ok = false;
      else ok = j === 0 || j === q.length - 1 ? t.includes(q[j]) : t === q[j];
    }
    if (ok) at.push(src[i][0]);
  }
  return at;
}

// Checks one finding's evidence. lines is that file's side (a Map), or null
// when nothing could be read, which leaves the quote unchecked. Returns a
// reason to reject, or "".
export function evidenceProblem(x, file, side, line, lines) {
  const ev = String(x.evidence ?? "");
  const where = `${file} on the ${side} side`;
  if (!ev.trim()) return `evidence is required: the line or lines the finding rests on, copied from ${where}`;
  const q = ev.split("\n").map(squash).filter(Boolean);
  if (q.length > EVIDENCE_MAX_LINES) return `evidence: quote at most ${EVIDENCE_MAX_LINES} lines, the ones the finding rests on`;
  if (q.join("").replace(/\s/g, "").length < 3) return "evidence: too short to place; quote the whole line, or the lines around it";
  if (!lines) return "";
  const at = findQuote(ev, lines);
  const n = q.length;
  if (at.some(a => a + n - 1 >= line - EVIDENCE_WINDOW && a <= line + EVIDENCE_WINDOW)) return "";
  if (at.length) {
    const near = at.reduce((b, a) => Math.abs(a - line) < Math.abs(b - line) ? a : b);
    return `evidence: the quote is at line ${near} of ${where}, more than ${EVIDENCE_WINDOW} lines from line ${line}; ` +
      "anchor the finding at the line it is about, or quote the code at its line";
  }
  const here = lines.get(line);
  return `evidence: the quote is not in ${where}; copy the code as it reads there` +
    (here !== undefined ? ` (line ${line} reads: ${JSON.stringify(squash(here).slice(0, 160))})` : ` (it has no line ${line})`);
}

// One finding as a reviewer writes it. The whole output (findings with the
// reviewer's edges and notes) is notes.mjs outputSchema, printed by
// `lookout prompt`.
export const FINDING = {
    type: "object",
    required: ["evidence", "file", "line", "severity", "summary", "failure_scenario"],
    properties: {
      // First, so the reviewer copies the code before it writes the claim.
      evidence: { type: "string", description: `the line or lines the finding rests on, copied exactly from \`file\` on \`side\` (at most ${EVIDENCE_MAX_LINES}); lookout checks the quote is there, within ${EVIDENCE_WINDOW} lines of \`line\`` },
      file: { type: "string", description: "repo-relative path, exactly as the review lists it" },
      line: { type: "integer", minimum: 1, description: "line number on `side`" },
      side: { enum: ["new", "old"], default: "new", description: "old only for a removed line" },
      severity: { enum: SEVERITIES },
      category: { type: "string", default: "correctness", description: CATEGORIES.join(" | ") + " (or another short kebab-case slug)" },
      verdict: { enum: VERDICTS, default: "PLAUSIBLE", description: "CONFIRMED only when you traced it through the code" },
      summary: { type: "string", description: "one sentence: the defect" },
      failure_scenario: { type: "string", description: "concrete inputs or state -> the wrong output or crash" },
      short_summary: { type: "string", maxLength: 60, description: "the claim alone, for a compact list" },
    },
};
export const SCHEMA = { type: "array", items: FINDING };

// A reviewer's output: an object {findings, edges, notes}, or a bare array
// (findings only, as before notes existed), either inside a ```json fence
// with prose around it. Returns { findings, edges, notes }.
export function parseOutput(text) {
  const t = String(text || "").trim();
  const tries = [t];
  const fence = t.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
  if (fence) tries.push(fence[1]);
  // Unfenced JSON in prose: whichever bracket opens first is the outer one,
  // so an array of findings is never read as its first finding.
  const slices = [["{", "}"], ["[", "]"]].map(([o, c]) => [t.indexOf(o), t.lastIndexOf(c)])
    .filter(([a, b]) => a >= 0 && b > a).sort((x, y) => x[0] - y[0]);
  for (const [a, b] of slices) tries.push(t.slice(a, b + 1));
  for (const x of tries) {
    let v;
    try { v = JSON.parse(x); } catch { continue; }
    if (Array.isArray(v)) return { findings: v, edges: [], notes: [] };
    if (v && typeof v === "object") {
      // The findings array is required even when empty: a reviewer that wrote
      // notes and forgot its findings has not said "none". Refused here, not
      // passed over, or a later form would read the notes array as findings.
      if (!Array.isArray(v.findings)) throw new Error('the object has no findings array (write "findings": [] for none)');
      return { findings: v.findings, edges: Array.isArray(v.edges) ? v.edges : [],
               notes: Array.isArray(v.notes) ? v.notes : [] };
    }
  }
  throw new Error("no JSON object or array of findings in the input");
}
export const parseInput = text => parseOutput(text).findings;

// The lines a finding may anchor to, per file and side, from the drawn rows.
export function anchorsFrom(rows) {
  const out = {};
  for (const [file, d] of Object.entries(rows || {})) {
    const a = { old: new Set(), new: new Set() };
    for (const h of d.hunks || []) for (const [, o, n] of h.rows) {
      if (o != null) a.old.add(o);
      if (n != null) a.new.add(n);
    }
    out[file] = a;
  }
  return out;
}

const nextNum = (list, prefix) =>
  1 + Math.max(0, ...list.map(x => parseInt(String(x.id || "").slice(prefix.length), 10)).filter(Number.isFinite));

// Validate and normalize. Returns { accepted, rejected: [{index, why}] }. A
// finding on a file the review does not contain is rejected; one on a line
// the diff does not show is kept, flagged `outside`, and drawn at the top of
// its file — a reviewer may rightly point at context the hunk left out.
// lines(file, side): that side's text as a Map of line number to text, or
// null (the evidence then goes unchecked); omitted, nothing is checked but
// presence and length.
export function validate(review, items, anchors, { lines = () => null } = {}) {
  const files = new Set((review.files || []).map(f => f.path));
  const accepted = [], rejected = [];
  items.forEach((x, index) => {
    const bad = why => rejected.push({ index, why });
    if (!x || typeof x !== "object") return bad("not an object");
    const file = String(x.file || "").replace(/^\.?\//, "");
    if (!files.has(file)) return bad(`file ${JSON.stringify(x.file)} is not in this review`);
    const line = Number(x.line);
    if (!Number.isInteger(line) || line < 1) return bad("line must be a positive integer");
    const severity = String(x.severity || "").toLowerCase();
    if (!SEVERITIES.includes(severity)) return bad(`severity must be one of ${SEVERITIES.join(", ")}`);
    const side = x.side ? String(x.side).toLowerCase() : "new";
    if (side !== "new" && side !== "old") return bad("side must be new or old");
    if (!clip(x.summary)) return bad("summary is required");
    if (!clip(x.failure_scenario)) return bad("failure_scenario is required");
    const verdict = String(x.verdict || "PLAUSIBLE").toUpperCase();
    if (!VERDICTS.includes(verdict)) return bad("verdict must be CONFIRMED or PLAUSIBLE");
    const category = String(x.category || "correctness").toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 40) || "correctness";
    const drift = category === DRIFT;
    if (category === SMELL && BLOCKING.has(severity))
      return bad("a smell is minor or nit at most; file it lower, or as maintainability with the bug it causes");
    if (category === CROSS && severity === "nit")
      return bad("a cross-system finding is minor or worse: an unchecked claim about other code is not a nit");
    if (drift && !(review.source && review.source.plan))
      return bad("plan-drift needs a plan increment to drift from, and this review has none; use another category");
    const summary = clip(x.summary, 1000);
    // Last, so a finding wrong in a plainer way is told that first.
    const ev = evidenceProblem(x, file, side, line, lines(file, side));
    if (ev) return bad(ev);
    const a = anchors && anchors[file];
    accepted.push({
      file, line, side, category, verdict, summary, evidence: clip(x.evidence, 2000),
      severity: drift && !BLOCKING.has(severity) ? "major" : severity,
      short_summary: clip(x.short_summary || summary, 60),
      failure_scenario: clip(x.failure_scenario),
      outside: a ? !a[side].has(line) : false,
    });
  });
  return { accepted, rejected };
}

// Add validated findings to the review (mutates). Exact repeats — same file,
// side, line and summary as one already there — are skipped, so ingesting a
// reviewer's file twice adds nothing. Returns the added findings.
export function ingest(review, accepted, by = "reviewer") {
  review.findings = review.findings || [];
  const key = f => [f.file, f.side, f.line, f.summary].join("\0");
  const have = new Set(review.findings.map(key));
  let n = nextNum(review.findings, "f");
  const added = [];
  for (const x of accepted) {
    if (have.has(key(x))) continue;
    have.add(key(x));
    // `at`: the head it was read on, so a later PR head can say it is stale.
    const f = { id: "f" + n++, ...x, status: "open", by, createdAt: now(), ...headOf(review), thread: [] };
    review.findings.push(f);
    added.push(f);
  }
  review.reviewedAt = now();
  return added;
}

// A finding (f…) or a thread (t…) by id.
export function item(review, id) {
  const f = (review.findings || []).find(x => x.id === id);
  if (f) return { kind: "finding", it: f };
  const t = (review.threads || []).find(x => x.id === id);
  if (t) return { kind: "thread", it: t };
  return null;
}

function message(list, by, text, extra = {}) {
  const msgs = list;
  const n = 1 + Math.max(0, ...msgs.map(m => parseInt(String(m.id || "").slice(1), 10)).filter(Number.isFinite));
  const m = { id: "m" + n, by, at: now(), text: clip(text), ...extra };
  msgs.push(m);
  return m;
}
const msgsOf = (kind, it) => kind === "finding" ? (it.thread = it.thread || []) : (it.messages = it.messages || []);

export function reply(review, id, text, by = "agent") {
  const x = item(review, id);
  if (!x) throw new Error("no finding or thread " + id);
  if (!clip(text)) throw new Error("an empty reply says nothing");
  return message(msgsOf(x.kind, x.it), by, text);
}

// A new line comment (a human's, from the page; or the agent's).
export function comment(review, { file, line, side = "new", text }, by = "human") {
  if (!(review.files || []).some(f => f.path === file)) throw new Error("file is not in this review: " + file);
  if (!Number.isInteger(line) || line < 1) throw new Error("line must be a positive integer");
  if (side !== "new" && side !== "old") throw new Error("side must be new or old");
  if (!clip(text)) throw new Error("an empty comment says nothing");
  review.threads = review.threads || [];
  const t = { id: "t" + nextNum(review.threads, "t"), file, line, side, status: "open", by, createdAt: now(), ...headOf(review), messages: [] };
  message(t.messages, by, text);
  review.threads.push(t);
  return t;
}

// Status changes. `by` is "human" or "agent"; the policy decides whether an
// agent may close. Every change leaves a status message in the thread.
export function setStatus(review, id, to, by, note = "") {
  const x = item(review, id);
  if (!x) throw new Error("no finding or thread " + id);
  const closing = to === "resolved" || to === "dismissed";
  if (closing && by !== "human" && !(review.policy && review.policy.agentMayClose))
    throw new Error(`only the human closes a finding: ${to === "resolved" ? "resolve" : "dismiss"} it on the page. ` +
      "(The agent may reply or `address` it; a review opened with --agent-may-close lets the agent close too.)");
  if (x.kind === "thread" && to !== "resolved" && to !== "open") throw new Error("a comment thread is open or resolved");
  if (to === "addressed" && x.kind === "finding" && !isOpen(x.it)) throw new Error(`${id} is already ${x.it.status}`);
  const from = x.it.status || "open";
  // A fix answers the doubt a raise put to the person: address clears it.
  if (to === "addressed" && x.kind === "finding") delete x.it.raised;
  x.it.status = to;
  x.it.statusBy = by;
  x.it.statusAt = now();
  message(msgsOf(x.kind, x.it), by, note || "", { kind: "status", from, to });
  return x.it;
}

// Raise: the agent is not sure how to dispose of a finding and puts it to
// the person at their next check-in. A field on an open or addressed
// finding, not a status (ADR 0145): every reader that treats anything not
// resolved or dismissed as open keeps working. The person's resolve or
// dismiss takes it off every raised list; an address clears it.
export function raise(review, id, why, by = "agent") {
  const x = item(review, id);
  if (!x) throw new Error("no finding " + id);
  if (x.kind !== "finding") throw new Error(`${id} is a comment thread; only a finding is raised`);
  if (!isOpen(x.it)) throw new Error(`${id} is already ${x.it.status}: a closed finding is not raised`);
  if (!clip(why)) throw new Error("say why you are unsure: the person reads it at their next check-in");
  x.it.raised = { why: clip(why, 600), at: now() };
  message(msgsOf("finding", x.it), by, why, { kind: "status", from: x.it.status || "open", to: "raised" });
  return x.it;
}
// A raise counts until the finding's status moves after it: a reopen (from
// the page, ops.mjs, or the app's review.rs, none of which go through
// setStatus) makes it a fresh finding again, so an old raise must not pass it.
const liveRaise = f => !!f.raised && !(f.statusAt && Date.parse(f.statusAt) > Date.parse(f.raised.at));
export const isRaised = f => isOpen(f) && liveRaise(f);
// Open with nothing done about it: no address, no live raise, no close. Only
// a reply leaves a finding untouched, since a reply decides nothing.
export const isUntouched = f => (f.status || "open") === "open" && !liveRaise(f);

// Re-review rounds. Findings the agent marks addressed wait in a pending
// round; `lookout prompt <id> --round` briefs a fresh reviewer on just their
// hunks and seals the round. After MAX_ROUNDS the agent stops and asks the
// person, as a plan's three failures in a row stop a check.
export const MAX_ROUNDS = 2;
export function pendingRound(review) {
  const sealed = new Set((review.rounds || []).flatMap(r => r.findings));
  return (review.findings || []).filter(f => f.status === "addressed" && !sealed.has(f.id));
}
export function sealRound(review, ids) {
  review.rounds = review.rounds || [];
  const round = { n: review.rounds.length + 1, at: now(), findings: ids };
  review.rounds.push(round);
  return round;
}
// What to tell the agent about re-review now, or "" when nothing waits.
export function roundAdvice(review) {
  const pending = pendingRound(review);
  if (!pending.length) return "";
  const done = (review.rounds || []).length;
  if (done >= MAX_ROUNDS)
    return `${pending.length} addressed finding(s) wait, and this review has had ${done} re-review rounds: stop and ask the person how to go on.`;
  return `${pending.length} addressed finding(s) wait on a re-review (round ${done + 1} of ${MAX_ROUNDS}): once every fix is in, ` +
    "re-open the review so it reads the tree now, then " +
    `spawn ONE fresh reviewer subagent with \`lookout prompt ${review.id} --round\`.`;
}

// The gate's answer. 3: nothing to judge (no review, or no reviewer has run);
// 4: the reviewer wrote assumptions that no claims check has answered yet
// (lib/claims.mjs), so the review is not finished; 1: a blocker or major
// finding is open or only addressed, or, on a plan's review, any finding is
// untouched; 0: pass. 4 comes before 1: the claims check may add the
// blockers.
//
// On a standalone review minor and nit findings never hold the gate (ADR
// 0015). On a plan's review (source.plan set) a finding of any severity the
// agent never touched holds it, so a minor or nit cannot slip past an auto
// go unread (ADR 0144). It passes once addressed, raised or closed; a
// blocker or major still waits on its close, raised or not.
export function gate(review) {
  if (!review) return { code: 3, why: "no review" };
  if (!review.reviewedAt) return { code: 3, why: "no reviewer has reported on this review yet" };
  const owed = (review.notes || []).flatMap(n => (n.assumptions || []).filter(a => !a.verdict).map(a => a.id));
  if (owed.length)
    return { code: 4, why: `${owed.length} assumption(s) wait on the claims check: ${owed.join(", ")}`, claims: owed };
  const open = (review.findings || []).filter(f => isOpen(f));
  const blocking = open.filter(f => BLOCKING.has(f.severity));
  const plan = !!review.source?.plan;
  // Blockers and majors are named in their own list; this one is the rest.
  const untouched = plan ? open.filter(f => isUntouched(f) && !BLOCKING.has(f.severity)) : [];
  const tail = `${open.length} open finding(s)`;
  if (blocking.length || untouched.length) {
    const parts = [];
    if (blocking.length)
      parts.push(`${blocking.length} blocker/major finding(s) open: ` +
        blocking.map(f => `${f.id} ${f.severity} ${f.file}:${f.line}${f.status === "addressed" ? " (addressed, awaiting the human)" : liveRaise(f) ? " (raised, awaiting the human)" : ""}`).join("; "));
    if (untouched.length) {
      const close = review.policy?.agentMayClose ? `, close it if it is not real (\`lookout dismiss ${review.id} <f#> "<why>"\`),` : "";
      parts.push(`${untouched.length} finding(s) untouched: ` +
        untouched.map(f => `${f.id} ${f.severity} ${f.file}:${f.line}`).join("; ") +
        ` (each one: fix it and \`lookout address ${review.id} <f#>\`${close} or, if unsure, \`lookout raise ${review.id} <f#> "<why unsure>"\` for the person)`);
    }
    return { code: 1, why: parts.join("; and "), blocking: blocking.map(f => f.id), untouched: untouched.map(f => f.id), open: open.length };
  }
  const raised = open.filter(liveRaise).length;
  return { code: 0, why: !open.length ? "no open findings"
    : plan ? `no blocker or major open, and every finding is worked (${tail}${raised ? `, ${raised} raised for the person` : ""})`
    : `no blocker or major open (${tail}, minor/nit only)`, open: open.length };
}
