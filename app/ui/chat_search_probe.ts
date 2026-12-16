// node app/ui/chat_search_probe.ts — chat search with no DOM
// (chat_search_model.ts): each entry's searchable text, kind and fold, on
// the recorded sessions' golden events and made-up chats; case, whole word,
// regex and fuzzy matching; the count, the snippet, and which hit stays
// current when a search runs again. A pure module, which Node runs as
// TypeScript.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apply, endText, fresh, groupTurns, noteText, questionsOf, toolSummary, type Chat, type Ev } from "./chat_model.ts";
import {
  countText, docsOf, keepCurrent, nthIndex, readOpts, search, snippet, toggleOpt,
  FUZZY_CAP, HIT_CAP, NO_OPTS, TEXT_CAP, type Doc, type Opts,
} from "./chat_search_model.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "..", "crates", "crew-core", "tests", "fixtures", "chat");
const golden = (name: string): Ev[] =>
  fs.readFileSync(path.join(FIX, `${name}.events.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const play = (events: Ev[], c: Chat = fresh()): Chat => {
  for (const e of events) apply(c, { op: "event", event: { ...e, seq: c.last + 1 } });
  return c;
};
let seq = 0;
const e = (o: Record<string, unknown>): Ev => ({ seq: seq++, kind: "", ...o }) as Ev;
const FMT = { toolSummary, endText, noteText, questionsOf };
const docs = (c: Chat): Doc[] => docsOf(groupTurns(c.items), FMT);
const opts = (o: Partial<Opts> = {}): Opts => ({ ...NO_OPTS, ...o });

/** A made-up chat: a prompt, a closed fold with a Bash call whose output
 *  holds the only "prefer-const", and a reply; then a second turn. */
function lintChat(): Chat {
  return play([
    e({ kind: "sent", id: "u1", text: "Run the lint and the tests" }),
    e({ kind: "message_start", message_id: "m1" }),
    e({ kind: "tool_call", id: "t-lint", name: "Bash", input: { command: "npm run lint" }, message_id: "m1" }),
    e({ kind: "tool_result", tool_use_id: "t-lint", content: "FAIL: route.js:18 prefer-const", is_error: true }),
    e({ kind: "tool_call", id: "t-edit", name: "Edit", input: { file_path: "/work/web/route.js", old_string: "let x", new_string: "const x" }, message_id: "m1" }),
    e({ kind: "tool_result", tool_use_id: "t-edit", content: "The file has been updated." }),
    e({ kind: "message_start", message_id: "m2" }),
    e({ kind: "text", message_id: "m2", index: 0, text: "Lint wanted a const. Auth is fine, and AUTH tokens too." }),
    e({ kind: "turn_end", status: "completed", reason: "completed", result: "" }),
    e({ kind: "sent", id: "u2", text: "Now check auth" }),
    e({ kind: "message_start", message_id: "m3" }),
    e({ kind: "text", message_id: "m3", index: 0, text: "auth auth: the auth module reads authorization headers." }),
    e({ kind: "turn_end", status: "completed", reason: "completed", result: "" }),
  ]);
}

// ---- entries become docs, with their kind, turn and fold ----
{
  const d = docs(lintChat());
  const kinds = d.map((x) => x.kind).join(" ");
  ok("docs: feed order, one per entry", kinds === "you tool tool claude you claude", kinds);
  const lint = d.find((x) => x.key === "tool:t-lint")!;
  ok("docs: a tool call in a fold names its turn as act", lint.act !== "" && lint.act === lint.turn && lint.turnNo === 1, lint);
  ok("docs: a tool's text has its name, command and output", lint.text.includes("Bash") && lint.text.includes("npm run lint") && lint.text.includes("prefer-const"));
  ok("docs: a failed result is an error", lint.error);
  ok("docs: a command counts once", search([lint], "npm run lint", NO_OPTS).hits.length === 1);
  ok("docs: a tool's label is its name and summary", lint.label.startsWith("Bash · npm run lint"), lint.label);
  const edit = d.find((x) => x.key === "tool:t-edit")!;
  ok("docs: an edit names its file", edit.files.includes("/work/web/route.js") && !edit.error, edit.files);
  const you = d.filter((x) => x.kind === "you");
  ok("docs: prompts sit outside any fold, in their own turns", you.every((x) => x.act === "") && you[0].turnNo === 1 && you[1].turnNo === 2);
  ok("docs: a reply targets itself", d.filter((x) => x.kind === "claude").every((x) => x.target === x.key));
}

// ---- recorded sessions: subagents, cards, refusals, compaction ----
{
  const sub = docs(play(golden("subagent")));
  const parent = sub.find((x) => x.kind === "tool" && x.target === x.key && sub.some((y) => y.target === x.key && y.key !== x.key));
  ok("subagent: its own steps are searched, and land on its card", !!parent, sub.map((x) => [x.key, x.target]));
  const perm = docs(play(golden("permission-turn")));
  ok("permission: the card is searchable by its command", perm.some((x) => x.kind === "card" && x.text.includes("touch chat-fixture.txt")), perm.map((x) => x.kind));
  const ask = docs(play(golden("ask-question")));
  ok("question: the card is searchable by its question", ask.some((x) => x.kind === "card" && x.label === "Question" && x.text.length > 0));
  const deny = docs(play(golden("hook-deny")));
  ok("hook-deny: a refused call is an error", deny.some((x) => x.kind === "tool" && x.error), deny.map((x) => [x.kind, x.error]));
  const comp = docs(play(golden("compact")));
  ok("compact: a compaction is a doc outside every turn", comp.some((x) => x.kind === "compact" && x.turnNo === 0));
  ok("compact: empty thinking is not searched", comp.every((x) => x.kind !== "thinking" || x.text.trim() !== ""));
}

// ---- plain, case, whole word, regex ----
{
  const d = docs(lintChat());
  const r = search(d, "prefer-const", opts());
  ok("plain: the only hit is in the folded Bash output", r.hits.length === 1 && r.hits[0].doc.key === "tool:t-lint" && r.hits[0].doc.act !== "", r.hits.map((h) => h.doc.key));
  ok("plain: the span is the matched text", (() => { const [s, z] = r.hits[0].spans[0]; return r.hits[0].doc.text.slice(s, z) === "prefer-const"; })());
  ok("plain: case is ignored by default", search(d, "AUTH", opts()).hits.length === search(d, "auth", opts()).hits.length);
  const cs = search(d, "AUTH", opts({ c: true }));
  ok("match case: only the upper-case copy", cs.hits.length === 1 && cs.hits[0].doc.kind === "claude", cs.hits.length);
  const all = search(d, "auth", opts()).hits.length;
  const word = search(d, "auth", opts({ w: true })).hits.length;
  ok("whole word: 'authorization' no longer counts", word === all - 1, { all, word });
  const re = search(d, "route\\.js:\\d+", opts({ r: true }));
  ok("regex: a pattern finds the line", re.hits.length === 1 && re.hits[0].doc.key === "tool:t-lint");
  ok("regex: without the toggle the pattern is literal", search(d, "route\\.js:\\d+", opts()).hits.length === 0);
  const bad = search(d, "(unclosed", opts({ r: true }));
  ok("regex: an invalid pattern gives its error and no hits", bad.error !== "" && bad.hits.length === 0);
  ok("count: invalid", countText(bad, -1, "(unclosed") === "invalid");
  ok("empty query: nothing", search(d, "", opts()).hits.length === 0 && countText(search(d, "", opts()), -1, "") === "");
  const none = search(d, "zebra", opts());
  ok("count: No results", countText(none, -1, "zebra") === "No results");
  ok("count: n of m", countText(re, 0, "x") === "1 of 1");
}

// ---- n: which copy of the same text a hit is, for painting ----
{
  const d = docs(lintChat());
  const hits = search(d, "auth", opts()).hits.filter((h) => h.doc.key.startsWith("text:m3"));
  ok("n: copies in one entry count up", hits.map((h) => h.n).join(",") === "0,1,2,3", hits.map((h) => h.n));
  const text = hits[0].doc.text;
  ok("nthIndex: the third copy", nthIndex(text, "auth", 2, false) === hits[2].spans[0][0]);
  ok("nthIndex: past the copies is -1", nthIndex(text, "auth", 9, false) === -1);
  ok("nthIndex: case-folded unless asked", nthIndex("A a", "a", 1, false) === 2 && nthIndex("A a", "a", 1, true) === -1);
}

// ---- fuzzy: ranked, prompts and replies first ----
{
  const d = docs(lintChat());
  const r = search(d, "chk ath", opts({ z: true }));
  ok("fuzzy: finds 'check auth' in the prompt", r.hits.length >= 1 && r.hits[0].doc.kind === "you", r.hits.map((h) => h.doc.kind));
  ok("fuzzy: spans are sorted runs", r.hits[0].spans.every((s, i, a) => !i || a[i - 1][0] <= s[0]));
  const tight = search(d, "npmrunlint", opts({ z: true }));
  ok("fuzzy: a run across word starts matches", tight.hits.some((h) => h.doc.key === "tool:t-lint"));
  ok("fuzzy: a match spread too thin is no match", search(d, "pzq", opts({ z: true })).hits.length === 0);
}

// ---- toggles ----
{
  let o = opts({ r: true, w: true });
  o = toggleOpt(o, "z");
  ok("toggle: fuzzy turns regex and whole word off", o.z && !o.r && !o.w);
  o = toggleOpt(o, "r");
  ok("toggle: regex turns fuzzy off", o.r && !o.z);
  ok("readOpts: a bad value starts over", JSON.stringify(readOpts("{nope")) === JSON.stringify(NO_OPTS));
  ok("readOpts: kept values come back", readOpts('{"c":true,"z":1}').c && readOpts('{"c":true,"z":1}').z);
}

// ---- a search run again keeps the current hit ----
{
  const c = lintChat();
  const before = search(docs(c), "auth", opts());
  const cur = before.hits[2];
  play([
    e({ kind: "sent", id: "u3", text: "More auth?" }),
    e({ kind: "message_start", message_id: "m4" }),
    e({ kind: "text", message_id: "m4", index: 0, text: "auth again, auth." }),
    e({ kind: "turn_end", status: "completed", reason: "completed", result: "" }),
  ], c);
  const d2 = docs(c);
  const after = search(d2, "auth", opts());
  const order = new Map(d2.map((x, i) => [x.key, i]));
  const at = keepCurrent(cur, after.hits, order);
  ok("keep: same entry and start stays current", at === 2 && after.hits[at].doc.key === cur.doc.key, { at });
  ok("keep: the count grows around it", countText(after, at, "auth") === `3 of ${before.hits.length + 3}`, countText(after, at, "auth"));
  const gone = { ...cur, doc: { ...cur.doc, key: "text:gone:0" } };
  ok("keep: a vanished entry falls to the next after it", keepCurrent(gone, after.hits, new Map([...order, ["text:gone:0", 1]])) >= 0);
  ok("keep: nothing current stays nothing", keepCurrent(null, after.hits, order) === -1);
}

// ---- snippet ----
{
  const d = docs(lintChat());
  const h = search(d, "prefer-const", opts()).hits[0];
  const s = snippet(h);
  ok("snippet: where says the turn and the tool", s.where === "Turn 1 · Bash · npm run lint", s.where);
  ok("snippet: the match is marked", s.parts.some((p) => p.mark && p.t === "prefer-const"));
  ok("snippet: whitespace is flattened", s.parts.every((p) => !p.t.includes("\n")));
}

// ---- caps and speed ----
{
  const many: Ev[] = [e({ kind: "sent", id: "big", text: "go" }), e({ kind: "message_start", message_id: "mb" })];
  for (let i = 0; i < 1000; i++) {
    many.push(e({ kind: "tool_call", id: `b${i}`, name: "Bash", input: { command: `echo ${i}` }, message_id: "mb" }));
    many.push(e({ kind: "tool_result", tool_use_id: `b${i}`, content: "line x x x\n".repeat(40) }));
  }
  const c = play(many);
  const t0 = performance.now();
  const d = docs(c);
  const r = search(d, "x", opts());
  const ms = performance.now() - t0;
  ok("cap: hits stop at the cap and say so", r.hits.length === HIT_CAP && r.capped && countText(r, 0, "x") === `1 of ${HIT_CAP}+`);
  ok("speed: 1000 tool calls with output, docs and a search, in under 150 ms", ms < 150, Math.round(ms));
  const fz = search(d, "echo", opts({ z: true }));
  ok("fuzzy: keeps the best ranked only", fz.hits.length === FUZZY_CAP && fz.capped);
  const huge = play([e({ kind: "sent", id: "h", text: "y".repeat(TEXT_CAP + 500) })]);
  ok("cap: one entry's text is cut", docs(huge)[0].text.length === TEXT_CAP);
}

console.log(`chat search probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
