// node app/ui/chat_lanes_probe.ts — the chat's lanes block as pure state
// (chat_lanes_model.ts), against the recorded subagent and workflow sessions'
// golden events (app/crates/crew-core/tests/fixtures/chat) played through the
// chat model. A pure module, which Node runs as TypeScript.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apply, fresh, groupTurns, toolSummary, type Chat, type Ev, type Item, type Tool, type Turn } from "./chat_model.ts";
import { blockBody, elapsed, isSpawn, isTestCommand, lanesOf, markKind, runningWorkflows, took, type LanesEntry, type Step } from "./chat_lanes_model.ts";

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
  for (const e of events) apply(c, { op: "event", event: e });
  return c;
};
const all = (items: Item[]): Item[] => items.flatMap((i) => (i.k === "tool" ? [i, ...all(i.children)] : [i]));
const tools = (c: Chat): Tool[] => all(c.items).filter((i): i is Tool => i.k === "tool");
const opts = { summarize: toolSummary };
/** The lanes entries of a chat's turns, as the feed would group them. */
const entries = (c: Chat): LanesEntry[] =>
  groupTurns(c.items, { breaks: c.turnBreaks, keepOut: isSpawn })
    .filter((u): u is Turn => u.k === "turn")
    .flatMap((t) => blockBody(t.body))
    .filter((e): e is LanesEntry => e.k === "lanes");
const call = (seq: number, id: string, name: string, message?: string, input: Record<string, unknown> = {}): Ev =>
  ({ seq, kind: "tool_call", id, name, input, ...(message ? { message_id: message } : {}) });

// ---- words: kinds, tests, times ----
ok("kind: Read is read", markKind("Read") === "read" && markKind("Grep") === "read");
ok("kind: Edit and Write are edits", markKind("Edit") === "edit" && markKind("Write") === "edit");
ok("kind: Bash runs", markKind("Bash") === "run");
ok("kind: Agent and Workflow spawn", markKind("Agent") === "spawn" && markKind("Workflow") === "spawn");
ok("kind: a web call, a question, anything else", markKind("WebFetch") === "web" && markKind("AskUserQuestion") === "ask" && markKind("mcp__x__y") === "other");
for (const c of ["npm test", "cargo test -p crew-core", "pytest -q", "node app/ui/chat_probe.ts", "cd app && npm run test", "deep-plan check run p 1", "python3 tools/probes.py"])
  ok(`tests: "${c}"`, isTestCommand(c));
for (const c of ["echo hi", "git status", "cat test.txt", "ls tests/"]) ok(`not tests: "${c}"`, !isTestCommand(c));
ok("took: seconds", took(48_400) === "48s");
ok("took: minutes", took(72_000) === "1m12s");
ok("took: hours", took(3_780_000) === "1h03m");

// ---- a subagent: one block, one lane, its call typed, its times from Claude ----
{
  const evs = golden("subagent");
  const c = fresh();
  const upto = (n: number) => { for (const e of evs) if (e.seq <= n) apply(c, { op: "event", event: e }); };
  upto(12);
  const mid = entries(c);
  ok("subagent: its Agent call makes one lanes entry", mid.length === 1 && mid[0].tools.length === 1, mid.map((e) => e.tools.length));
  const b = lanesOf(mid[0].tools, Date.parse("2026-12-09T01:15:52Z"), opts);
  const l = b.lanes[0];
  ok("subagent: running mid-way, its block not finished", l.state === "running" && !b.finished, l.state);
  ok("subagent: its label is what it was asked", l.label === "Run echo from-sub", l.label);
  ok("subagent: its Bash call is a run mark between the start and now", l.marks.map((m) => m.milestone ?? m.kind).join(",") === "start,run", l.marks.map((m) => m.milestone ?? m.kind));
  ok("subagent: the start mark carries the task's start time", l.marks[0].at === l.start && l.start !== null, [l.marks[0].at, l.start]);
  ok("subagent: the last action names the call", l.last.startsWith("Bash"), l.last);
  ok("subagent: elapsed counts to now while it runs", elapsed(l, Date.parse("2026-12-09T01:15:52Z")) === "2s", elapsed(l, Date.parse("2026-12-09T01:15:52Z")));
  upto(Infinity);
  const end = entries(c);
  ok("subagent: still one entry once it finished (it never folds)", end.length === 1, end.length);
  const done = lanesOf(end[0].tools, Date.now(), opts);
  const dl = done.lanes[0];
  ok("subagent: done, and the block is finished", dl.state === "done" && done.finished, dl.state);
  ok("subagent: its marks end in a done milestone", dl.marks.at(-1)?.milestone === "done" && dl.marks.at(-1)?.at === dl.end, dl.marks.map((m) => m.milestone));
  ok("subagent: its end is the task's end time", dl.end === 1796778953323, dl.end);
  ok("subagent: elapsed stops at its end", elapsed(dl, Date.now() + 1e9) === "3s", elapsed(dl, Date.now()));
  ok("subagent: tokens and calls from its usage", dl.tokens === 15919 && dl.calls === 1, [dl.tokens, dl.calls]);
  ok("subagent: the last line is its report", dl.last === "from-sub", dl.last);
  ok("subagent: the summary counts, times and says", done.summary === "1 agent · 3s · 1 done", done.summary);
  const agent = tools(c).find((t) => t.name === "Agent")!;
  ok("subagent: the call keeps its message id and time", !!agent.message && typeof agent.at === "number", [agent.message, agent.at]);
  ok("subagent: its Bash child has its result time", tools(c).find((t) => t.name === "Bash")?.doneAt !== undefined);
  ok("subagent: no workflow to read from disk", runningWorkflows(done).length === 0);
}

// ---- a workflow: its agents are lanes in their phases, counted until read ----
{
  const evs = golden("workflow");
  const c = fresh();
  const seqOf = (pred: (e: Ev) => boolean) => evs.find(pred)?.seq ?? -1;
  const firstProgress = seqOf((e) => e.kind === "task" && e.phase === "progress");
  const counts = seqOf((e) => e.kind === "task" && Array.isArray(e.agent_calls) && (e.agent_calls as unknown[]).length > 0 && JSON.stringify(e.agent_calls) === "[[1,1]]");
  for (const e of evs) if (e.seq <= firstProgress) apply(c, { op: "event", event: e });
  let es = entries(c);
  ok("workflow: the Workflow call makes one lanes entry", es.length === 1 && es[0].tools[0].name === "Workflow", es.map((e) => e.tools.map((t) => t.name)));
  let b = lanesOf(es[0].tools, Date.now(), opts);
  ok("workflow: one agent started, in phase Look", b.lanes.length === 1 && b.lanes[0].label === "look" && b.lanes[0].phase === 1 && b.lanes[0].state === "running", b.lanes.map((l) => [l.label, l.phase, l.state]));
  ok("workflow: both phases known from the start", b.phases.map((p) => p.title).join(",") === "Look,Say", b.phases);
  ok("workflow: the block has a running run to read from disk", runningWorkflows(b).length === 1);
  for (const e of evs) if (e.seq > firstProgress && e.seq <= counts) apply(c, { op: "event", event: e });
  b = lanesOf(entries(c)[0].tools, Date.now(), opts);
  ok("workflow: a count between lists adds a tick", b.lanes[0].marks.filter((m) => m.kind === "tick").length === 1 && b.lanes[0].source === "count", b.lanes[0].marks.map((m) => m.kind));
  for (const e of evs) if (e.seq > counts) apply(c, { op: "event", event: e });
  es = entries(c);
  b = lanesOf(es[0].tools, Date.now(), opts);
  ok("workflow: two lanes, both done, the block finished", b.lanes.length === 2 && b.lanes.every((l) => l.state === "done") && b.finished, b.lanes.map((l) => l.state));
  ok("workflow: each phase holds its agent, done", b.phases.every((p) => p.lanes === 1 && p.done === 1), b.phases);
  const look = b.lanes[0];
  ok("workflow: an agent's last line is its result", look.last === "look-a", look.last);
  ok("workflow: unread, the newest counted call is typed by the tool the stream names", look.source === "count" && look.marks.map((m) => m.milestone ?? m.kind).join(",") === "start,run,done" && look.marks[1].name === "Bash", look.marks.map((m) => [m.kind, m.name]));
  ok("workflow: an agent's end is its start plus its duration", look.end === (look.start ?? 0) + 2603, [look.start, look.end]);
  ok("workflow: the model is the lane's type", look.type === "haiku-5-5", look.type);
  ok("workflow: the summary", b.summary.startsWith("2 agents · ") && b.summary.endsWith("2 done"), b.summary);
  ok("workflow: nothing left to read once it finished", runningWorkflows(b).length === 0);
  // Steps read from disk replace the ticks with typed marks.
  const steps = new Map<string, Step[]>([[look.agentId, [
    { n: 0, kind: "text", at: 1, text: "on it" },
    { n: 1, kind: "tool", at: 1797086915000, name: "Bash", summary: "echo look-a", done: 1797086915100 },
    { n: 2, kind: "tool", at: 1797086915200, name: "Edit", summary: "a.ts", done: 1797086915300 },
    { n: 3, kind: "tool", at: 1797086915400, name: "Bash", summary: "npm test", error: true, done: 1797086915500 },
  ]]]);
  const read = lanesOf(es[0].tools, Date.now(), { ...opts, steps });
  const rl = read.lanes[0];
  ok("workflow: read steps are typed marks", rl.source === "disk" && rl.marks.map((m) => m.milestone ?? m.kind).join(",") === "start,run,edit,tests,done", rl.marks.map((m) => m.milestone ?? m.kind));
  ok("workflow: a failed step is a bad mark", rl.marks.find((m) => m.milestone === "tests")?.state === "bad");
  ok("workflow: an agent with no steps read keeps its count", read.lanes[1].source === "count");
  // A shell step's summary may be its description: the command says tests.
  const described = lanesOf(es[0].tools, Date.now(), { ...opts, steps: new Map([[look.agentId, [
    { n: 0, kind: "tool", at: 1, name: "Bash", summary: "Run the unit tests", command: "npm test", done: 2 },
  ]]]) });
  ok("workflow: a step's command, not its description, marks a test run", described.lanes[0].marks.some((m) => m.milestone === "tests"), described.lanes[0].marks.map((m) => m.milestone ?? m.kind));
  // While its agent runs, a step with no result yet is running; once the
  // agent ended, it is over.
  const live = fresh();
  for (const e of evs) if (e.seq <= firstProgress) apply(live, { op: "event", event: e });
  const liveId = lanesOf(entries(live)[0].tools, Date.now(), opts).lanes[0].agentId;
  const pending = new Map<string, Step[]>([[liveId, [{ n: 0, kind: "tool", at: 1, name: "Read", summary: "a.ts" }]]]);
  const lm = lanesOf(entries(live)[0].tools, Date.now(), { ...opts, steps: pending }).lanes[0].marks.find((m) => m.kind === "read");
  ok("workflow: a running agent's step with no result runs", lm?.state === "run", lm?.state);
  const liveLane = lanesOf(entries(live)[0].tools, Date.now(), { ...opts, steps: pending }).lanes[0];
  ok("workflow: a running agent the stream names no tool for says its newest read step", liveLane.last === "Read a.ts", liveLane.last);
  ok("workflow: with nothing read or named, it is starting", lanesOf(entries(live)[0].tools, Date.now(), opts).lanes[0].last === "starting");
  const om = lanesOf(es[0].tools, Date.now(), { ...opts, steps: new Map([[look.agentId, pending.get(liveId)!]]) }).lanes[0].marks.find((m) => m.kind === "read");
  ok("workflow: an ended agent's step with no result is over", om?.state === "ok", om?.state);
  // The run gone with its relay: an agent still running stops.
  const g = fresh();
  for (const e of evs) if (e.seq <= firstProgress) apply(g, { op: "event", event: e });
  apply(g, { op: "relay_gone" });
  const gb = lanesOf(entries(g)[0].tools, Date.now(), opts);
  ok("workflow: a running agent stops when its relay goes", gb.lanes[0].state === "stopped" && gb.lanes[0].marks.at(-1)?.milestone === "failed" && gb.finished, gb.lanes.map((l) => l.state));
  // A run with no progress yet holds a queued place.
  const q = fresh();
  for (const e of evs) if (e.seq < firstProgress) apply(q, { op: "event", event: e });
  const qb = lanesOf(entries(q)[0].tools, Date.now(), opts);
  const asked = fresh();
  for (const e of evs) if (e.seq <= seqOf((x) => x.kind === "permission")) apply(asked, { op: "event", event: e });
  const askedWaiting = new Set([...asked.pending.values()].map((e) => String(e.tool_use_id ?? "")));
  const ab = lanesOf(entries(asked)[0].tools, Date.now(), { ...opts, waiting: askedWaiting });
  ok("workflow: a Workflow call waiting on its own permission waits on you", ab.lanes[0].state === "needs" && ab.counts.needs === 1, ab.lanes.map((l) => l.state));
  ok("workflow: before its first progress, one queued lane named for the run",qb.lanes.length === 1 && qb.lanes[0].state === "queued" && qb.lanes[0].label === "fixture-flow", qb.lanes.map((l) => [l.label, l.state]));
}

// ---- grouping: one block per assistant message ----
{
  const c = fresh();
  apply(c, { op: "event", event: { seq: 0, kind: "user", id: "u", text: "go" } });
  apply(c, { op: "event", event: call(1, "a1", "Agent", "m1", { description: "one" }) });
  apply(c, { op: "event", event: { seq: 2, kind: "hook", hook_id: "h", name: "x", event: "PreToolUse", outcome: "success" } });
  apply(c, { op: "event", event: call(3, "a2", "Agent", "m1", { description: "two" }) });
  apply(c, { op: "event", event: call(4, "a3", "Task", "m1", { description: "three" }) });
  apply(c, { op: "event", event: { seq: 5, kind: "text", message_id: "m2", index: 0, text: "and more" } });
  apply(c, { op: "event", event: call(6, "a4", "Agent", "m3", { description: "four" }) });
  const es = entries(c);
  ok("group: one message's calls share a block, a hooks row between them", es.length === 2 && es[0].tools.length === 3, es.map((e) => e.tools.map((t) => t.id)));
  ok("group: a later message's call is a block of its own", es[1].tools.map((t) => t.id).join() === "a4");
  ok("group: a block is keyed by its first call", es[0].key === "lanes:tool:a1");
  const b = lanesOf(es[0].tools, Date.now(), opts);
  ok("group: three lanes, all running", b.lanes.length === 3 && b.counts.running === 3 && !b.finished, b.counts);
  ok("group: a running block says so", b.summary.startsWith("3 agents") && b.summary.endsWith("3 running"), b.summary);
  // Calls with no message id gather while next to each other.
  const old = fresh();
  apply(old, { op: "event", event: { seq: 0, kind: "user", id: "u", text: "go" } });
  apply(old, { op: "event", event: call(1, "o1", "Agent") });
  apply(old, { op: "event", event: call(2, "o2", "Agent") });
  apply(old, { op: "event", event: { seq: 3, kind: "text", message_id: "m", index: 0, text: "between" } });
  apply(old, { op: "event", event: call(4, "o3", "Agent") });
  ok("group: no message ids: neighbours gather, text splits", entries(old).map((e) => e.tools.length).join() === "2,1", entries(old).map((e) => e.tools.length));
  // A refused spawn ran nothing: no lane.
  const r = fresh();
  apply(r, { op: "event", event: { seq: 0, kind: "user", id: "u", text: "go" } });
  apply(r, { op: "event", event: call(1, "r1", "Agent", "m1") });
  apply(r, { op: "event", event: { seq: 2, kind: "hook_outcome", tool_use_id: "r1", decision: "deny", reason: "no" } });
  ok("group: a refused Agent call is not a spawn", entries(r).length === 0 && !isSpawn(r.items.find((i) => i.k === "tool")!));
  // A call waiting on a permission puts its lane on you.
  const p = fresh();
  apply(p, { op: "event", event: { seq: 0, kind: "user", id: "u", text: "go" } });
  apply(p, { op: "event", event: call(1, "p1", "Agent", "m1", { description: "asks" }) });
  apply(p, { op: "event", event: { seq: 2, kind: "task", phase: "started", task_id: "t1", tool_use_id: "p1" } });
  apply(p, { op: "event", event: { seq: 3, kind: "tool_call", id: "b1", name: "Bash", input: { command: "rm x" }, message_id: "s1", parent: "p1" } });
  apply(p, { op: "event", event: { seq: 4, kind: "permission", request_id: "q1", tool: "Bash", input: {}, tool_use_id: "b1" } });
  const waiting = new Set([...p.pending.values()].map((e) => String(e.tool_use_id ?? "")));
  const pb = lanesOf(entries(p)[0].tools, Date.now(), { ...opts, waiting });
  ok("needs: a lane whose call waits on a permission waits on you", pb.lanes[0].state === "needs" && pb.lanes[0].marks.at(-1)?.milestone === "needs" && pb.counts.needs === 1, pb.lanes[0].state);
  ok("needs: the summary says it", pb.summary.endsWith("1 waiting on you"), pb.summary);
  ok("needs: without the waiting set it is only running", lanesOf(entries(p)[0].tools, Date.now(), opts).lanes[0].state === "running");
}

// ---- end times: a background agent ends with its task, not its launch ----
{
  const c = fresh();
  apply(c, { op: "event", event: { seq: 0, kind: "user", id: "u", text: "go" } });
  apply(c, { op: "event", event: { ...call(1, "bg", "Agent", "m1", { description: "bg", run_in_background: true }), at: 1000 } });
  apply(c, { op: "event", event: { seq: 2, kind: "task", phase: "started", task_id: "t", tool_use_id: "bg", at: 1000 } });
  // The call returns at its launch.
  apply(c, { op: "event", event: { seq: 3, kind: "tool_result", tool_use_id: "bg", content: "launched", at: 1100 } });
  apply(c, { op: "event", event: { seq: 4, kind: "task", phase: "notification", task_id: "t", status: "completed", summary: "ok", at: 61000 } });
  const l = lanesOf(entries(c)[0].tools, 999_999, opts).lanes[0];
  ok("end: a background agent ends when its task says it completed", l.state === "done" && l.end === 61000 && elapsed(l, 999_999) === "1m00s", [l.end, elapsed(l, 999_999)]);
  // An ended lane with no time at all says no elapsed, and its block no span.
  const n = fresh();
  apply(n, { op: "event", event: { seq: 0, kind: "user", id: "u", text: "go" } });
  apply(n, { op: "event", event: { ...call(1, "x", "Agent", "m1", { description: "x" }), at: 1000 } });
  apply(n, { op: "event", event: { seq: 2, kind: "task", phase: "started", task_id: "t", tool_use_id: "x" } });
  apply(n, { op: "event", event: { seq: 3, kind: "task", phase: "notification", task_id: "t", status: "completed" } });
  const nb = lanesOf(entries(n)[0].tools, 999_999, opts);
  ok("end: no end time known: no elapsed, and the block's span is left out", elapsed(nb.lanes[0], 999_999) === "" && nb.finished && nb.summary === "1 agent · 1 done", [elapsed(nb.lanes[0], 999_999), nb.summary]);
}

// ---- milestones: the first edit only, and tests on a run ----
{
  const c = fresh();
  apply(c, { op: "event", event: { seq: 0, kind: "user", id: "u", text: "go" } });
  apply(c, { op: "event", event: call(1, "a", "Agent", "m1", { description: "builds" }) });
  const kids: [string, string, Record<string, unknown>][] = [["r", "Read", { file_path: "a.ts" }], ["e1", "Edit", { file_path: "a.ts", old_string: "a", new_string: "b" }], ["e2", "Edit", { file_path: "b.ts", old_string: "a", new_string: "b" }], ["t", "Bash", { command: "npm test" }], ["s", "Agent", { description: "nested" }]];
  kids.forEach(([id, name, input], i) => {
    apply(c, { op: "event", event: { seq: 2 + i * 2, kind: "tool_call", id, name, input, message_id: `s${i}`, parent: "a" } });
    apply(c, { op: "event", event: { seq: 3 + i * 2, kind: "tool_result", tool_use_id: id, content: "ok", parent: "a" } });
  });
  const l = lanesOf(entries(c)[0].tools, Date.now(), opts).lanes[0];
  ok("milestones: start, read, first edit, a plain edit, tests, a spawn", l.marks.map((m) => m.milestone ?? m.kind).join(",") === "start,read,edit,edit,tests,spawn", l.marks.map((m) => m.milestone ?? m.kind));
  ok("milestones: only the first edit is a milestone", l.marks.filter((m) => m.milestone === "edit").length === 1);
  ok("milestones: a nested agent's call is one spawn mark, not a lane", entries(c).length === 1 && lanesOf(entries(c)[0].tools, Date.now(), opts).lanes.length === 1);
  ok("milestones: the last action is the last call", l.last.startsWith("Agent nested"), l.last);
}

// A call with no time of its own (an older relay, a resumed session) is
// started by Claude's tool_progress count.
{
  const c = fresh();
  let seq = 0;
  const ev = (e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } as Ev });
  ev({ kind: "message_start", message_id: "m" });
  ev({ kind: "tool_call", id: "a1", name: "Agent", input: { description: "Review" }, message_id: "m" });
  ev({ kind: "tool_call", id: "a2", name: "Agent", input: { description: "Map" }, message_id: "m" });
  ev({ kind: "tool_progress", tool_use_id: "a1", tool_name: "Agent", elapsed_s: 60, heartbeat: true, at: 2_000_000 });
  const tools = c.items.filter((x): x is Tool => x.k === "tool");
  const b = lanesOf(tools, 2_005_000, opts);
  ok("progress: a lane with no time starts where Claude's count puts it", b.lanes[0].start === 1_940_000, b.lanes[0].start);
  ok("progress: its elapsed runs on from there", elapsed(b.lanes[0], 2_005_000) === "1m05s", elapsed(b.lanes[0], 2_005_000));
  ok("progress: a lane Claude has not counted has no start", b.lanes[1].start === null);
  // A line with no time of its own dates nothing: the page's clock would
  // put a late-read (replayed) count's start too late.
  ev({ kind: "tool_progress", tool_use_id: "a2", tool_name: "Agent", elapsed_s: 30, heartbeat: true });
  const late = lanesOf(c.items.filter((x): x is Tool => x.k === "tool"), 2_005_000, opts);
  ok("progress: a count with no time gives no start", late.lanes[1].start === null, late.lanes[1].start);
}

console.log(`chat lanes probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
