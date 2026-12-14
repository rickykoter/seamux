// The chat's lanes block, as pure state: the subagents and Workflow runs one
// assistant message started, one row (lane) per agent, each with a track of
// waymarkers. chat_lanes.ts draws it; chat_lanes_probe.ts tests it.
//
// A track has three layers: a mark per tool call, typed by what the call
// does; larger milestone marks (started, first edit, tests run, needs you,
// finished, failed); and, for a Workflow's agents, the phase each sits in.
// A subagent's calls come from its own tool calls in the feed (its
// children). A Workflow's agents run out of the stream's sight: their state
// comes from the task's workflow progress, and their calls from the run's
// transcripts on disk when the app has read them (chat_run), else as plain
// ticks, one per call Claude counted.
import type { Item, Tool, TurnBodyEntry, WorkflowAgent } from "./chat_model";

/** A call's one-line summary (chat_model's toolSummary, passed in so this
 *  module stays free of runtime imports and Node runs it as it is). */
export type Summarize = (name: string, input: Record<string, unknown>) => string;

/** What a call does, for its glyph. */
export type MarkKind = "read" | "edit" | "run" | "spawn" | "web" | "ask" | "other" | "tick";
/** A larger mark on the track. */
export type Milestone = "start" | "edit" | "tests" | "needs" | "done" | "failed";

export type Mark = {
  /** Stable within its lane: the call's key, or the milestone's name. */
  key: string;
  kind: MarkKind;
  /** A synthetic mark (start, done, failed, needs) has no call. */
  milestone: Milestone | null;
  /** The tool's name, and its one-line summary. */
  name: string;
  text: string;
  /** When it happened (ms since the epoch), if known. */
  at: number | null;
  state: "run" | "ok" | "bad";
};

export type LaneState = "queued" | "running" | "needs" | "done" | "failed" | "stopped";

export type Lane = {
  key: string;
  label: string;
  /** The subagent type or the model, a word or two. */
  type: string;
  state: LaneState;
  start: number | null;
  end: number | null;
  /** The last thing it did, in a line. */
  last: string;
  marks: Mark[];
  /** Calls made, counted (a Workflow agent's count can run ahead of its marks). */
  calls: number;
  tokens: number | null;
  /** The Workflow phase it sits in, 0 for none. */
  phase: number;
  /** Where its marks came from. */
  source: "stream" | "disk" | "count";
  /** The Agent or Workflow call it belongs to. */
  tool: Tool;
  /** A Workflow agent's id (its transcript's name), else "". */
  agentId: string;
};

export type Phase = { index: number; title: string; lanes: number; done: number };

export type Block = {
  /** The first call's key: the block keeps it while calls join. */
  key: string;
  tools: Tool[];
  lanes: Lane[];
  phases: Phase[];
  counts: { queued: number; running: number; needs: number; done: number; failed: number; stopped: number };
  /** Every lane has ended: the block folds to its summary. */
  finished: boolean;
  start: number | null;
  end: number | null;
  /** "3 agents · 2m03s · 2 done, 1 failed". */
  summary: string;
};

/** A step of a Workflow agent's transcript, as chat_run serves it
 *  (crew-board's claude_view). */
export type Step = {
  n: number; kind: string; at: number | null; name?: string; summary?: string; error?: boolean;
  /** When its result came; absent while the call runs. */
  done?: number | null;
  text?: string;
  /** A shell call's command, short (its summary may be its description). */
  command?: string;
};

/** The calls that open a lane block. */
const SPAWNS = new Set(["Agent", "Task", "Workflow"]);

/** Whether a feed entry is a call that spawns agents (a refused one is not:
 *  nothing ran). */
export function isSpawn(it: Item): it is Tool {
  return it.k === "tool" && SPAWNS.has(it.name) && !(it.hook && it.hook.decision !== "allow" && it.hook.decision !== "approve");
}

/** A lanes block's place in a turn's body. */
export type LanesEntry = { k: "lanes"; key: string; tools: Tool[] };

/** A turn's body with each assistant message's spawn calls gathered into one
 *  lanes entry, where the first of them sat. Calls with no message id (an
 *  older relay) gather while they sit next to each other. */
export function blockBody(body: TurnBodyEntry[]): (TurnBodyEntry | LanesEntry)[] {
  const out: (TurnBodyEntry | LanesEntry)[] = [];
  const byMessage = new Map<string, LanesEntry>();
  let prev: LanesEntry | null = null;
  for (const e of body) {
    if (e.k !== "tool" || !isSpawn(e)) {
      // Rows between a message's calls (hooks, a note) do not split it;
      // anything else ends a run of calls without an id.
      if (e.k !== "hooks") prev = null;
      out.push(e);
      continue;
    }
    const join = e.message ? byMessage.get(e.message) : prev && !prev.tools[0].message ? prev : undefined;
    if (join) {
      join.tools.push(e);
      continue;
    }
    const entry: LanesEntry = { k: "lanes", key: `lanes:${e.key}`, tools: [e] };
    if (e.message) byMessage.set(e.message, entry);
    prev = entry;
    out.push(entry);
  }
  return out;
}

const READ = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead", "ToolSearch", "LSP"]);
const EDIT = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const RUN = new Set(["Bash", "BashOutput", "KillShell", "Monitor", "TaskStop"]);
const WEB = new Set(["WebFetch", "WebSearch"]);

/** A tool's mark kind, by its name. */
export function markKind(name: string): MarkKind {
  if (READ.has(name)) return "read";
  if (EDIT.has(name)) return "edit";
  if (RUN.has(name)) return "run";
  if (SPAWNS.has(name)) return "spawn";
  if (WEB.has(name)) return "web";
  if (name === "AskUserQuestion") return "ask";
  return "other";
}

/** A shell command that runs tests or checks: a hint, read from its words. */
const TESTS = /(^|[\s;&|(])(npm (run )?test|npx (jest|vitest|playwright)|pnpm test|yarn test|pytest|jest|vitest|cargo (test|nextest)|go test|make (test|check)|rspec|deep-plan check run|node [^\s]*probe[^\s]*|python3? [^\s]*(probe|test)[^\s]*)\b/;

export function isTestCommand(command: string): boolean {
  return TESTS.test(command);
}

/** When a call began by Claude's latest tool_progress count, for a call
 *  with no time of its own (a resumed session's, an older relay's). */
function progressStart(t: Tool): number | null {
  return t.progress?.at ? t.progress.at - t.progress.s * 1000 : null;
}

/** Milliseconds as the lanes say them: 48s, 1m12s, 1h03m. */
export function took(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

const ENDED = new Set<LaneState>(["done", "failed", "stopped"]);

/** A call's own state, for its mark. */
function callState(t: Tool): Mark["state"] {
  if (t.result?.error || (t.hook && t.hook.decision !== "allow" && t.hook.decision !== "approve")) return "bad";
  if (!t.result) return t.ended ? "bad" : "run";
  return "ok";
}

/** The calls a subagent made, in order: its own children, a nested agent's
 *  call counted as a spawn (its own calls are its own). */
function ownCalls(t: Tool): Tool[] {
  return t.children.filter((x): x is Tool => x.k === "tool");
}

/** Milestone marks around a run of call marks: start first; the first edit
 *  and each test run marked on their calls; needs, done or failed last. */
function withMilestones(calls: Mark[], state: LaneState, start: number | null, end: number | null): Mark[] {
  const marks: Mark[] = [{ key: "m:start", kind: "other", milestone: "start", name: "", text: "started", at: start, state: "ok" }];
  let edited = false;
  for (const m of calls) {
    if (!edited && m.kind === "edit") {
      edited = true;
      marks.push({ ...m, milestone: "edit" });
    } else marks.push(m);
  }
  if (state === "needs") marks.push({ key: "m:needs", kind: "other", milestone: "needs", name: "", text: "waits on you", at: null, state: "run" });
  if (state === "done") marks.push({ key: "m:done", kind: "other", milestone: "done", name: "", text: "finished", at: end, state: "ok" });
  if (state === "failed" || state === "stopped") marks.push({ key: "m:failed", kind: "other", milestone: "failed", name: "", text: state, at: end, state: "bad" });
  return marks;
}

function callMark(t: Tool, summarize: Summarize): Mark {
  const kind = markKind(t.name);
  const text = summarize(t.name, t.input);
  const tests = kind === "run" && t.name === "Bash" && isTestCommand(text);
  return { key: t.key, kind, milestone: tests ? "tests" : null, name: t.name, text, at: t.at ?? null, state: callState(t) };
}

/** An Agent or Task call's state, from its task and its call. */
function agentState(t: Tool, waiting?: Set<string>): LaneState {
  if (t.hook && t.hook.decision !== "allow" && t.hook.decision !== "approve") return "failed";
  // A permission the call itself, or one of its own calls, waits on (the
  // card names the call).
  if (waiting?.size && !t.result && waiting.has(t.id)) return "needs";
  if (waiting?.size && ownCalls(t).some((c) => !c.result && waiting.has(c.id))) return "needs";
  const st = t.task?.status ?? "";
  if (st === "completed") return "done";
  if (st === "failed") return "failed";
  if (st === "killed" || st === "stopped") return "stopped";
  if (t.task) return "running";
  if (!t.result) return t.ended ? "stopped" : "running";
  return t.result.error ? "failed" : "done";
}

function agentLane(t: Tool, summarize: Summarize, waiting?: Set<string>): Lane {
  const state = agentState(t, waiting);
  const calls = ownCalls(t).map((c) => callMark(c, summarize));
  const start = t.task?.startedAt ?? t.at ?? progressStart(t);
  // A call with a task ends with its task: a background agent's call
  // returned at its launch. Failing a time, its own last call's.
  const seen = ownCalls(t).map((c) => c.doneAt ?? c.at).filter((x): x is number => typeof x === "number");
  const lastSeen = seen.length ? Math.max(...seen) : null;
  const end = !ENDED.has(state) ? null : t.task ? (t.task.end ?? lastSeen) : (t.doneAt ?? lastSeen);
  const lastCall = calls.at(-1);
  const summary = t.task?.summary ?? "";
  const last = ENDED.has(state) && summary ? summary.split("\n")[0]
    : lastCall ? `${lastCall.name}${lastCall.text ? ` ${lastCall.text}` : ""}`
    : t.task?.lastTool || (state === "running" ? "starting" : "");
  return {
    key: t.key,
    label: String(t.input.description || t.task?.description || t.input.subagent_type || "Subagent"),
    type: String(t.input.subagent_type || ""),
    state, start, end, last,
    marks: withMilestones(calls, state, start, end),
    calls: Math.max(calls.length, t.task?.usage?.toolUses ?? 0),
    tokens: t.task?.usage?.tokens || null,
    phase: 0,
    source: "stream",
    tool: t,
    agentId: "",
  };
}

/** A Workflow agent's state: Claude's word, and the run's own end. */
function workflowAgentState(a: WorkflowAgent, run: Tool): LaneState {
  if (a.state === "done") return "done";
  if (a.state === "error" || a.error) return "failed";
  const st = run.task?.status ?? "";
  if (["failed", "killed", "stopped"].includes(st) || run.ended) return "stopped";
  if (st === "completed") return "done";
  return "running";
}

/** A read step's mark. A call with no result yet runs, unless its agent
 *  ended (a call cut off by its end counts as over). */
function stepMark(s: Step, agent: string, ended: boolean): Mark {
  const name = s.name ?? "tool";
  const kind = markKind(name);
  const text = s.summary ?? "";
  const tests = kind === "run" && name === "Bash" && isTestCommand(s.command ?? text);
  const state: Mark["state"] = s.error ? "bad" : typeof s.done === "number" || ended ? "ok" : "run";
  return { key: `${agent}:${s.n}`, kind, milestone: tests ? "tests" : null, name, text, at: s.at, state };
}

function workflowLanes(run: Tool, steps?: Map<string, Step[]>): Lane[] {
  const agents = run.task?.workflow?.agents ?? [];
  return agents.map((a) => {
    const state = workflowAgentState(a, run);
    const start = a.startedAt ?? null;
    const end = ENDED.has(state) ? (a.startedAt && a.durationMs !== undefined ? a.startedAt + a.durationMs : a.lastAt ?? null) : null;
    const own = a.id ? steps?.get(a.id) : undefined;
    let calls: Mark[];
    let source: Lane["source"];
    if (own) {
      calls = own.filter((s) => s.kind === "tool").map((s) => stepMark(s, a.id || String(a.index), ENDED.has(state)));
      source = "disk";
    } else {
      calls = Array.from({ length: a.toolCalls }, (_, i) => ({ key: `${a.index}:tick:${i}`, kind: "tick" as const, milestone: null, name: "", text: "", at: null, state: "ok" as const }));
      // The stream names the newest call's tool: that tick is typed by it.
      const newest = calls.at(-1);
      if (newest && a.lastTool) {
        const tests = a.lastTool === "Bash" && isTestCommand(a.lastSummary);
        calls[calls.length - 1] = { ...newest, kind: markKind(a.lastTool), milestone: tests ? "tests" : null, name: a.lastTool, text: a.lastSummary };
      }
      source = "count";
    }
    // Its newest read step says what it did last, when the stream has not.
    const step = own ? [...own].reverse().find((s) => s.kind === "tool" || !!s.text) : undefined;
    const stepSaid = step ? (step.kind === "tool" ? `${step.name ?? "tool"}${step.summary ? ` ${step.summary}` : ""}` : (step.text ?? "").split("\n")[0]) : "";
    const last = ENDED.has(state) && (a.result || a.error) ? (a.error || a.result).split("\n")[0]
      : a.lastTool ? `${a.lastTool}${a.lastSummary ? ` ${a.lastSummary}` : ""}`
      : stepSaid || (state === "running" ? "starting" : "");
    return {
      key: `${run.key}:agent:${a.index}`,
      label: a.label || a.id || `agent ${a.index}`,
      type: a.model.replace(/^claude-/, ""),
      state, start, end, last,
      marks: withMilestones(calls, state, start, end),
      calls: Math.max(a.toolCalls, calls.filter((m) => m.kind !== "tick").length),
      tokens: a.tokens || null,
      phase: a.phase,
      source,
      tool: run,
      agentId: a.id,
    };
  });
}

/** A Workflow call's run, read for its lanes. */
export function isWorkflow(t: Tool): boolean {
  return t.name === "Workflow" || t.task?.type === "local_workflow";
}

/** The block a lanes entry draws, at `now` (ms since the epoch). `steps`
 *  holds Workflow agents' transcript steps by agent id, when read. */
export function lanesOf(
  tools: Tool[],
  now: number,
  opts: {
    summarize: Summarize;
    steps?: Map<string, Step[]>;
    /** Calls a permission card waits on, by tool use id (Chat.pending's). */
    waiting?: Set<string>;
  },
): Block {
  const steps = opts.steps;
  const lanes: Lane[] = [];
  const phases: Phase[] = [];
  for (const t of tools) {
    if (isWorkflow(t)) {
      const ls = workflowLanes(t, steps);
      // A run with no progress yet still holds its place.
      if (!ls.length) {
        const own = agentState(t, opts.waiting);
        const state: LaneState = own === "running" ? "queued" : own;
        const start = t.task?.startedAt ?? t.at ?? progressStart(t);
        lanes.push({
          key: `${t.key}:run`, label: t.task?.workflowName || String(t.input.description || "Workflow"), type: "workflow",
          state, start, end: ENDED.has(state) ? (t.task?.end ?? null) : null,
          last: state === "queued" ? "starting" : t.task?.summary ?? "", marks: withMilestones([], state, start, t.task?.end ?? null),
          calls: 0, tokens: null, phase: 0, source: "count", tool: t, agentId: "",
        });
      }
      lanes.push(...ls);
      for (const p of t.task?.workflow?.phases ?? []) {
        const mine = ls.filter((l) => l.phase === p.index);
        phases.push({ index: p.index, title: p.title, lanes: mine.length, done: mine.filter((l) => l.state === "done").length });
      }
    } else lanes.push(agentLane(t, opts.summarize, opts.waiting));
  }
  const counts = { queued: 0, running: 0, needs: 0, done: 0, failed: 0, stopped: 0 };
  for (const l of lanes) counts[l.state]++;
  const finished = lanes.length > 0 && lanes.every((l) => ENDED.has(l.state));
  const starts = lanes.map((l) => l.start).filter((x): x is number => x !== null);
  const ends = lanes.map((l) => l.end).filter((x): x is number => x !== null);
  const start = starts.length ? Math.min(...starts) : null;
  const end = finished && ends.length ? Math.max(...ends) : null;
  const n = lanes.length;
  // A finished block with no end time known says no span, rather than one
  // that keeps growing.
  const span = start === null || (finished && end === null) ? "" : took((end ?? now) - start);
  const said = (["running", "needs", "done", "failed", "stopped", "queued"] as const)
    .filter((k) => counts[k])
    .map((k) => `${counts[k]} ${k === "needs" ? (counts[k] === 1 ? "needs you" : "need you") : k}`);
  const summary = [`${n} agent${n === 1 ? "" : "s"}`, span, said.join(", ")].filter(Boolean).join(" · ");
  return { key: `lanes:${tools[0]?.key ?? ""}`, tools, lanes, phases, counts, finished, start, end, summary };
}

/** A lane's elapsed time at `now`: from its start to its end, or to now
 *  while it runs; "" when it ended at a time nobody said. */
export function elapsed(l: Lane, now: number): string {
  if (l.start === null) return "";
  if (ENDED.has(l.state) && l.end === null) return "";
  return took((l.end ?? now) - l.start);
}

/** Workflow calls in a block still running: the ones whose steps the page
 *  reads from disk. */
export function runningWorkflows(b: Block): Tool[] {
  return b.tools.filter((t) => isWorkflow(t) && !b.lanes.filter((l) => l.tool === t).every((l) => ENDED.has(l.state)));
}
