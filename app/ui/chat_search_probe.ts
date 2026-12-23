// node app/ui/chat_search_probe.ts — chat search with no DOM
// (chat_search_model.ts): each entry's searchable text, kind and fold, on
// the recorded sessions' golden events and made-up chats; case, whole word,
// regex and fuzzy matching; the count, the snippet, and which hit stays
// current when a search runs again. A pure module, which Node runs as
// TypeScript.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apply, endText, fresh, groupTurns, isInFlight, noteText, questionsOf, toolSummary, type Chat, type Ev } from "./chat_model.ts";
import {
  chipOf, find, inScope, parseQuery, withChip, CHIPS,
  fuzzyTok, countText, docsOf, keepCurrent, nthIndex, readOpts, search, snippet, toggleOpt,
  FUZZY_CAP, HIT_CAP, NO_OPTS, TEXT_CAP, type Doc, type Opts,
} from "./chat_search_model.ts";
import { currentRow, filterOutline, outlineOf, jumpKeysApply, marksOf, markLabel, pickPrompt, pinsKey, railY, readPins, togglePin, waypointsOf, type Waypoint } from "./chat_waypoints_model.ts";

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
const FMT = { toolSummary, endText, noteText, questionsOf, isInFlight };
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
  // n counts every copy before the match, so nthIndex lands on the match
  // itself: a whole-word hit after a part-word copy, overlapping regex hits.
  const one = (t: string) => [{ ...d[0], key: "x", target: "x", text: t }];
  const lands = (t: string, q: string, o: Partial<Opts>) =>
    search(one(t), q, { ...opts(), ...o }).hits.map((h) => nthIndex(t, t.slice(h.spans[0][0], h.spans[0][1]), h.n, !!o.c) === h.spans[0][0]);
  const ww = search(one("concat cat Cat"), "cat", { ...opts(), w: true }).hits;
  ok("n: a whole-word hit counts the part-word copy before it", ww.map((h) => h.n).join(",") === "1,2", ww.map((h) => h.n));
  ok("nthIndex: whole-word hits land on themselves", lands("concat cat Cat", "cat", { w: true }).every(Boolean));
  ok("nthIndex: overlapping regex hits land on themselves", lands("aaaa", "aa", { r: true }).every(Boolean) && search(one("aaaa"), "aa", { ...opts(), r: true }).hits.map((h) => h.n).join(",") === "0,2");
  ok("nthIndex: an anchored regex lands on the line start", lands("foo foo\nfoo", "^foo", { r: true }).every(Boolean));
  ok("nthIndex: case-matched hits skip the other case", lands("Cat cat CAT cat", "cat", { c: true }).every(Boolean));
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

// ---- search types: prefixes and chips ----
{
  const p = (q: string) => { const r = parseQuery(q); return [r.scope, r.arg, r.rest]; };
  ok("parse: no prefix", JSON.stringify(p("npm test")) === JSON.stringify([null, "", "npm test"]));
  ok("parse: you: and words", JSON.stringify(p("you: auth")) === JSON.stringify(["you", "", "auth"]), p("you: auth"));
  ok("parse: a word stuck to the prefix is the query", JSON.stringify(p("bash:npm test")) === JSON.stringify(["bash", "", "npm test"]), p("bash:npm test"));
  ok("parse: tool: takes a name", JSON.stringify(p("tool:Read auth")) === JSON.stringify(["tool", "Read", "auth"]), p("tool:Read auth"));
  ok("parse: file: takes a path part", JSON.stringify(p("file:route.js")) === JSON.stringify(["file", "route.js", ""]), p("file:route.js"));
  ok("parse: is:error alone", JSON.stringify(p("is:error")) === JSON.stringify(["error", "", ""]));
  ok("parse: a prefix is case-blind", p("You: x")[0] === "you");
  ok("parse: a prefix later in the query is just words", p("find you: here")[0] === null);

  ok("chip: none is All", chipOf("auth") === "all");
  ok("chip: bash:, file:, web: and tool: light Tools", ["bash: x", "file:a", "web:", "tool:Read"].every((q) => chipOf(q) === "tools"));
  ok("chip: is:error lights Errors", chipOf("is:error lint") === "errors");
  ok("chips: eight, All first, Bosun after Shell", CHIPS.length === 8 && CHIPS[0].id === "all" && CHIPS.findIndex((c) => c.id === "bosun") === CHIPS.findIndex((c) => c.id === "shell") + 1);
  ok("withChip: adds a prefix", withChip("auth", "you") === "you: auth");
  ok("withChip: swaps a prefix", withChip("claude: auth", "errors") === "is:error auth");
  ok("withChip: All takes it away", withChip("bash: npm test", "all") === "npm test");
  ok("withChip: alone leaves room to type", withChip("", "shell") === "shell: ");
  ok("withChip: swaps tool:'s name away too", withChip("tool:Read auth", "claude") === "claude: auth");

  const d = docs(lintChat());
  const kinds = (q: string) => find(d, q, opts()).hits.map((h) => h.doc.kind).join(" ");
  ok("you: only prompts", kinds("you: auth") === "you", kinds("you: auth"));
  ok("claude: only replies", find(d, "claude: auth", opts()).hits.every((h) => h.doc.kind === "claude"));
  ok("bash: only Bash calls", find(d, "bash: lint", opts()).hits.every((h) => h.doc.tool === "Bash") && find(d, "bash: lint", opts()).hits.length === 1);
  ok("tool:Edit lists each edit", find(d, "tool:Edit", opts()).hits.length === 1 && find(d, "tool:edit", opts()).hits.length === 1);
  const fr = find(d, "file:route.js", opts());
  ok("file: lists every call on that file, its path marked", fr.hits.length === 1 && fr.hits[0].doc.key === "tool:t-edit" && fr.hits[0].doc.text.slice(...fr.hits[0].spans[0]) === "route.js", fr.hits.map((h) => h.doc.key));
  ok("file: with words matches inside those calls", find(d, "file:route.js const", opts()).hits.length === 1 && find(d, "file:route.js lint", opts()).hits.length === 0);
  const er = find(d, "is:error", opts());
  ok("is:error lists the failed lint", er.hits.length === 1 && er.hits[0].doc.key === "tool:t-lint");
  ok("a listed entry's snippet is its opening words", snippet(er.hits[0]).parts.length === 1 && !snippet(er.hits[0]).parts[0].mark);
  ok("count: a listed scope counts its entries", countText(er, 0, "is:error") === "1 of 1");
  ok("thinking: and shell: find nothing here", find(d, "thinking:", opts()).hits.length === 0 && find(d, "shell:", opts()).hits.length === 0);
  ok("a scope with options: regex inside you:", find(d, "you: ^now", opts({ r: true })).hits.length === 1);

  const web = play([e({ kind: "sent", id: "w", text: "look it up" }), e({ kind: "message_start", message_id: "mw" }),
    e({ kind: "tool_call", id: "w1", name: "WebFetch", input: { url: "https://example.com/docs", prompt: "find the limit" }, message_id: "mw" }),
    e({ kind: "tool_result", tool_use_id: "w1", content: "The limit is 10." })]);
  ok("web: WebFetch and WebSearch", find(docs(web), "web:", opts()).hits.length === 1 && find(docs(web), "web: limit", opts()).hits.length === 2);
  const sh = { ...docs(web)[0], kind: "shell" as const, error: true };
  ok("inScope: shell and errors", inScope(sh, "shell") && inScope(sh, "error") && !inScope(sh, "you"));
  const sub = docs(play(golden("subagent")));
  ok("tool:<name> reaches a subagent's own steps", sub.filter((x) => x.target !== x.key).every((x) => !inScope(x, "tool", "nope")));
}

// ---- waypoints ----
{
  const c = lintChat();
  const units = groupTurns(c.items);
  const d = docsOf(units, FMT);
  const wp = waypointsOf(d, units, new Set());
  const seq = wp.map((w) => w.kind).join(" ");
  ok("waypoints: prompt, the failed lint, the edit, prompt", seq === "prompt error edit prompt", seq);
  ok("waypoints: a prompt's label is its first line", wp[0].label === "Run the lint and the tests");
  ok("waypoints: an edit names its file", wp[2].label === "Edit · route.js", wp[2].label);
  ok("waypoints: an error says what failed", wp[1].label === "Bash failed · npm run lint", wp[1].label);
  ok("waypoints: a folded step keeps its fold", wp[1].act !== "" && wp[2].act === wp[1].act && wp[0].act === "");
  const reply = d.find((x) => x.kind === "claude")!;
  const pinned = waypointsOf(d, units, new Set([reply.key, "text:gone:0"]));
  ok("waypoints: a pinned reply is a pin, after its turn's steps", pinned.map((w) => w.kind).join(" ") === "prompt error edit pin prompt", pinned.map((w) => w.kind));
  ok("waypoints: a pin's label is its words", pinned[3].label.startsWith("Pinned · Lint wanted a const."), pinned[3].label);
  ok("waypoints: a pin for an entry not in the feed is not drawn", pinned.filter((w) => w.kind === "pin").length === 1);

  const comp = docs(play(golden("compact")));
  const cu = groupTurns(play(golden("compact")).items);
  ok("waypoints: a compaction", waypointsOf(comp, cu, new Set()).some((w) => w.kind === "compact" && w.turnNo === 0));
  const perm = play(golden("permission-turn"));
  ok("waypoints: a permission card", waypointsOf(docs(perm), groupTurns(perm.items), new Set()).some((w) => w.kind === "card" && w.label.startsWith("Permission")));
  const sub = play(golden("subagent"));
  const sw = waypointsOf(docs(sub), groupTurns(sub.items), new Set());
  ok("waypoints: a subagent's own steps are no landmarks", sw.every((w) => !w.key || docs(sub).some((x) => x.key === w.key && x.target === x.key)));

  // A turn's diff card is an edit, after the turn's other landmarks.
  const ck = play([
    e({ kind: "sent", id: "c1", text: "change it" }),
    e({ kind: "checkpoint", turn: "1700000000000-c1", sent_id: "c1", phase: "before", commit: "aaaaaaa1" }),
    e({ kind: "message_start", message_id: "mc" }),
    e({ kind: "text", message_id: "mc", index: 0, text: "Changed." }),
    e({ kind: "turn_end", status: "completed" }),
    e({ kind: "checkpoint", turn: "1700000000000-c1", sent_id: "c1", phase: "after", commit: "bbbbbbb2" }),
  ]);
  const cw = waypointsOf(docs(ck), groupTurns(ck.items), new Set());
  ok("waypoints: a diff card is an edit", cw.map((w) => w.kind).join(" ") === "prompt edit" && cw[1].key.startsWith("ext:checkpoint:"), cw);

  // What is running: a command, an agent, a background command whose call
  // returned. Each stops being a mark once it ends.
  const live = play([
    e({ kind: "sent", id: "r1", text: "build it" }),
    e({ kind: "message_start", message_id: "mr" }),
    e({ kind: "tool_call", id: "r-bash", name: "Bash", input: { command: "npm test" }, message_id: "mr" }),
    e({ kind: "tool_call", id: "r-agent", name: "Agent", input: { description: "Check auth" }, message_id: "mr" }),
    e({ kind: "tool_call", id: "r-read", name: "Read", input: { file_path: "/a.ts" }, message_id: "mr" }),
    e({ kind: "tool_call", id: "r-dev", name: "Bash", input: { command: "npm run dev", run_in_background: true }, message_id: "mr" }),
    e({ kind: "task", task_id: "b1", tool_use_id: "r-dev", status: "started", task_type: "local_bash" }),
    e({ kind: "tool_result", tool_use_id: "r-dev", content: "Command running in background" }),
  ]);
  const runs = (waiting?: Set<string>) => waypointsOf(docs(live), groupTurns(live.items), new Set(), waiting).filter((x) => x.kind === "run");
  ok("waypoints: a command, an agent and a background command run; a file read is no landmark", runs().map((x) => x.key).join() === "tool:r-bash,tool:r-agent,tool:r-dev", runs());
  ok("waypoints: a running mark says what runs", runs()[0].label === "Running · Bash · npm test" && runs()[0].tool === "Bash", runs()[0]);
  ok("waypoints: a call that waits on the person is not running", runs(new Set(["tool:r-bash"])).every((x) => x.key !== "tool:r-bash"));
  play([
    e({ kind: "tool_result", tool_use_id: "r-bash", content: "ok" }),
    e({ kind: "task", task_id: "b1", tool_use_id: "r-dev", status: "completed", task_type: "local_bash" }),
    e({ kind: "turn_end", status: "completed" }),
  ], live);
  ok("waypoints: nothing runs once each has ended or its turn did", runs().length === 0, runs());

  // Marks merge within 4px, the most pressing kind showing.
  const w = (kind: Waypoint["kind"], label = kind): Waypoint => ({ kind, key: label, act: "", turn: "", turnNo: 1, label });
  const m = marksOf([{ y: 10, wp: w("prompt", "a") }, { y: 12, wp: w("error", "b") }, { y: 13, wp: w("edit", "c") }, { y: 40, wp: w("pin", "d") }]);
  ok("marks: three within 4px merge into one", m.length === 2 && m[0].items.length === 3, m.map((x) => x.items.length));
  ok("marks: a merged mark shows its error", m[0].kind === "error");
  ok("marks: and counts what it holds", m[0].label === "1 error, 1 edit, 1 prompt", m[0].label);
  ok("marks: one waypoint keeps its words", m[1].label === "d");
  const busyM = marksOf([{ y: 10, wp: w("error", "x failed") }, { y: 11, wp: w("run", "Running · Bash · npm test") }])[0];
  ok("marks: running shows over an error, and the label names it", busyM.kind === "run" && busyM.label === "Running · Bash · npm test, 1 error", busyM);
  ok("markLabel: many running are named, then counted", markLabel(["a", "b", "c", "d"].map((x) => w("run", `Running · ${x}`))) === "4 running · a, b, c +1");
  ok("markLabel: plural", markLabel([w("edit"), w("edit")]) === "2 edits");
  ok("railY: scaled to the track, kept on it", railY(500, 1000, 204) === 100 && railY(5000, 1000, 204) === 200 && railY(-5, 1000, 204) === 0 && railY(1, 0, 100) === 0);

  // Prompt jumps.
  const tops = [-900, -300, 12, 400, 1200];
  ok("pickPrompt: ⌥↓ goes to the next below the top", pickPrompt(tops, 1) === 3);
  ok("pickPrompt: ⌥↑ goes to the one above", pickPrompt(tops, -1) === 1);
  ok("pickPrompt: none past the last", pickPrompt([-50, 12], 1) === -1 && pickPrompt([12, 300], -1) === -1);
  ok("jump keys: from the feed", jumpKeysApply("feed", "x"));
  ok("jump keys: from an empty composer", jumpKeysApply("composer", ""));
  ok("jump keys: never from a composer with text", !jumpKeysApply("composer", "half a thought"));
  ok("jump keys: never from another text box", !jumpKeysApply("field", ""));

  // Pins kept per session.
  ok("pins: a key per session", pinsKey("abc") === "chat-pins:abc");
  ok("pins: a bad value starts empty", readPins("{x").size === 0 && readPins('{"a":1}').size === 0);
  ok("pins: a list comes back, strings only", [...readPins('["a", 2, "b"]')].join() === "a,b");
  const t1 = togglePin(new Set(["a"]), "b");
  ok("pins: toggling adds, then removes", [...t1].join() === "a,b" && [...togglePin(t1, "a")].join() === "b");
}

// ---- the prompt outline ----
{
  const c = lintChat();
  const units = groupTurns(c.items);
  const d = docsOf(units, FMT);
  const reply = d.find((x) => x.kind === "claude")!;
  const rows = outlineOf(waypointsOf(d, units, new Set([reply.key])));
  ok("outline: a row per prompt, numbered", rows.length === 2 && rows[0].no === 1 && rows[1].no === 2);
  ok("outline: the first turn's edit and error are counted", rows[0].edits === 1 && rows[0].errors === 1 && rows[0].cards === 0, rows[0]);
  ok("outline: a pinned reply stars its prompt's row", rows[0].pinned && !rows[1].pinned);
  ok("outline: the second turn is quiet", rows[1].edits === 0 && rows[1].errors === 0);
  const f = filterOutline(rows, "chk ath", fuzzyTok);
  ok("outline filter: fuzzy, the matched letters given", f.length === 1 && f[0].row.no === 2 && f[0].at.length === 6, f.map((x) => [x.row.no, x.at]));
  ok("outline filter: empty keeps all in order", filterOutline(rows, "  ", fuzzyTok).map((x) => x.row.no).join() === "1,2");
  ok("outline filter: no match, no rows", filterOutline(rows, "zebra", fuzzyTok).length === 0);
  // The recording has no prompt of its own: one is sent first.
  const perm = play(golden("permission-turn"), play([e({ kind: "sent", id: "pp", text: "make the fixture" })]));
  ok("outline: a card is counted on its turn", outlineOf(waypointsOf(docs(perm), groupTurns(perm.items), new Set())).some((r) => r.cards === 1));
  ok("currentRow: the last prompt at or above the top", currentRow([-500, -20, 12, 300]) === 2 && currentRow([40, 300]) === 0 && currentRow([]) === 0);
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

// ---- /btw asides: searched as the Bosun's, and marked on the rail ----
{
  const c = play([
    e({ kind: "sent", id: "u1", text: "fix the retry cap" }),
    e({ kind: "aside", id: "b1", question: "who else edits relay.rs?", state: "answered", answer: "dev/chat-share does, in PR #419.", sources: [{ kind: "url", ref: "https://x/419", label: "PR #419" }] }),
    e({ kind: "aside", id: "b2", question: "is SHOP-12 open?", state: "failed", why: "no answer after 30 minutes" }),
  ]);
  const d = docs(c);
  const b = d.filter((x) => x.kind === "bosun");
  ok("aside: two Bosun docs, labelled by their question", b.length === 2 && b[0].label === "Bosun · who else edits relay.rs?" && b[0].target === "aside:b1", b.map((x) => x.label));
  ok("aside: its answer and source labels are searched", search(d, "chat-share", opts()).hits[0]?.doc.key === "aside:b1" && search(d, "PR #419", opts()).hits.some((h) => h.doc.key === "aside:b1"));
  ok("aside: a failed one is an error", b[1].error && !b[0].error && find(d, "is:error", opts()).hits.some((h) => h.doc.key === "aside:b2"));
  ok("bosun: lists every aside, and narrows", find(d, "bosun:", opts()).hits.length === 2 && find(d, "bosun: SHOP", opts()).hits.length === 1 && find(d, "bosun: retry", opts()).hits.length === 0);
  ok("bosun: the chip and the prefix agree", chipOf("bosun: x") === "bosun" && withChip("x", "bosun") === "bosun: x" && parseQuery("bosun: x").scope === "bosun" && inScope(b[0], "bosun") && !inScope(b[0], "shell"));
  const wp = waypointsOf(d, groupTurns(c.items), new Set());
  ok("waypoints: each aside is a Bosun mark, a failed one an error too", wp.filter((w) => w.kind === "bosun").length === 2 && wp.some((w) => w.kind === "error" && w.key === "aside:b2"), wp.map((w) => [w.kind, w.key]));
  ok("waypoints: merged marks name Bosun asides", markLabel(wp.filter((w) => w.kind === "bosun")) === "2 Bosun asides");
}

console.log(`chat search probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
